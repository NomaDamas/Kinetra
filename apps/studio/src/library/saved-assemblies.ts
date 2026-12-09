/**
 * "내 것" saved assembly manager (`L-01b`, issue #180).
 *
 * Save a selected sub-assembly from one project, keep it in the user's library, and insert it into another
 * project with every internal joint, actuator, schedule entry, material, parameter override and bound
 * assumption preserved (`docs/research/benchmarks/kerbal-space-program.md` A12: saving as a sub-assembly must
 * not lose the struts between parts).
 *
 * Contract:
 * - Selection reuses `selectSubassembly` (`B-12`): internal joints are kept, boundary joints are dropped and
 *   counted (`droppedBoundaryJointCount`), an actuator supply outside the selection is cleared and counted
 *   (`droppedSupplyLinkCount`). Nothing is dropped silently.
 * - V5: every `PartDef`, `Material`, pose and joint value keeps its original badge and `Source` verbatim. The
 *   saved record itself is a `declared` value (`declared_by` / `declared_at`). Import refuses any value whose
 *   badge and source disagree (`cite` without locator/url, `license` off `cite`, `declared_*` off `declared`).
 * - Export is canonical JSON (sorted keys, every collection sorted by its id/name/key, ECMAScript number text,
 *   same rules as `kinetra_core.canonical`) with a `sha256:` hash of the bundle. A file whose hash does not
 *   match its bundle is refused.
 * - Insertion emits ONE atomic `Command` / `CommandBatch` (one undo). It never edits a project directly and
 *   refuses to overwrite a part or material of the target project that has the same id but another definition.
 * - Share links carry the canonical file in the URL fragment (no server, "공유 마켓·검색 서버" is out of scope).
 * - No gravity, density or other physical constant is introduced here.
 */

import type {
  Actuator,
  AddActuator,
  AddAssumption,
  AddControlEntry,
  AddInstance,
  AddJoint,
  AddMaterialDef,
  AddPartDef,
  Assumption,
  Command,
  EditCommand,
  Instance,
  Joint,
  Material,
  Origin,
  PartDef,
  Project,
  Publish,
  ScheduleEntry,
  Source,
  WorldPosition,
} from "@kinetra/schemas";
import { allocateDeterministicId } from "../assembly/ops.ts";
import { buildAtomicCommand, buildPublishMessage } from "../gizmo/commands.ts";
import {
  allocateDeterministicNameKey,
  computeProjectMassSummary,
  selectSubassembly,
  type SubassemblyClosureMode,
} from "../subassembly/index.ts";

// ---------------------------------------------------------------------------
// 1. Types
// ---------------------------------------------------------------------------

export const SAVED_ASSEMBLY_FORMAT = "kinetra-assembly" as const;
export const SAVED_ASSEMBLY_VERSION = 1 as const;
export const SAVED_ASSEMBLY_HASH_PREFIX = "sha256:" as const;
export const SAVED_ASSEMBLY_SHARE_PARAM = "kinetra-assembly" as const;
export const DEFAULT_SAVED_ASSEMBLIES_STORAGE_KEY = "kinetra.studio.saved-assemblies" as const;
export const SAVED_ASSEMBLY_NAME_MAX_LENGTH = 100;

export type SavedAssemblyErrorCode =
  | "empty_name"
  | "name_too_long"
  | "name_taken"
  | "empty_selection"
  | "not_found"
  | "not_json"
  | "not_an_assembly_file"
  | "unsupported_version"
  | "invalid_assembly"
  | "invalid_provenance"
  | "hash_mismatch"
  | "bad_share_link"
  | "definition_conflict"
  | "storage_corrupt";

export class SavedAssemblyError extends Error {
  readonly code: SavedAssemblyErrorCode;
  constructor(code: SavedAssemblyErrorCode, message: string) {
    super(`[${code}] ${message}`);
    this.name = "SavedAssemblyError";
    this.code = code;
  }
}

/** Everything needed to rebuild the sub-assembly in another project. */
export interface AssemblyBundle {
  readonly parts: readonly PartDef[];
  readonly materials: readonly Material[];
  readonly instances: readonly Instance[];
  readonly joints: readonly Joint[];
  readonly actuators: readonly Actuator[];
  readonly schedule_entries: readonly ScheduleEntry[];
  readonly assumptions: readonly Assumption[];
  /** The instances the user selected (closure seeds); the first one is the anchor when placing. */
  readonly root_instance_ids: readonly string[];
}

/** The saved record is a user declaration (`사용자 선언`): who saved it, when, from what. */
export interface SavedAssemblyProvenance {
  readonly badge: "declared";
  readonly source: Source;
}

export interface SavedAssemblyFile {
  readonly format: typeof SAVED_ASSEMBLY_FORMAT;
  readonly version: typeof SAVED_ASSEMBLY_VERSION;
  readonly name: string;
  readonly provenance: SavedAssemblyProvenance;
  readonly bundle: AssemblyBundle;
  readonly bundle_hash: string;
}

/** Counts shown on the SC-05 S8 save card; the mass is an engine-style analytic sum (`시뮬`). */
export interface SavedAssemblySummary {
  readonly instanceCount: number;
  readonly jointCount: number;
  readonly actuatorCount: number;
  readonly totalMassKg: number;
  /** `false` when some instance has no computable mass (the sum is then a lower bound, not a total). */
  readonly massComplete: boolean;
  readonly massBadge: "sim";
  readonly droppedBoundaryJointCount: number;
  readonly droppedSupplyLinkCount: number;
}

export interface SavedAssembly {
  readonly id: string;
  /** `saved` from this project session, `imported` from a file or share link. */
  readonly origin: "saved" | "imported";
  readonly file: SavedAssemblyFile;
  readonly summary: SavedAssemblySummary;
}

export interface StringStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface SavedAssembliesOptions {
  readonly storage?: StringStorage;
  readonly storageKey?: string;
  /** ISO-8601 UTC clock (default `new Date().toISOString()`). */
  readonly now?: () => string;
}

export interface SaveAssemblyParams {
  readonly project: Project;
  readonly name: string;
  readonly rootInstanceId?: string;
  readonly seedInstanceIds?: readonly string[];
  readonly mode?: SubassemblyClosureMode;
  readonly declaredBy?: string;
}

export interface InsertAssemblyParams {
  readonly project: Project;
  /** Rigid translation [m] applied to every instance (default none: poses are kept verbatim). */
  readonly offsetM?: WorldPosition;
  /** Suffix used only when an id is already taken in the target project (default `"mine"`). */
  readonly idSuffix?: string;
  readonly commandId?: string;
  readonly baseRevision?: number;
  readonly origin?: Origin;
}

export interface InsertAssemblyResult {
  readonly instanceIdMap: Readonly<Record<string, string>>;
  readonly jointIdMap: Readonly<Record<string, string>>;
  readonly actuatorIdMap: Readonly<Record<string, string>>;
  readonly scheduleEntryIdMap: Readonly<Record<string, string>>;
  readonly assumptionKeyMap: Readonly<Record<string, string>>;
  readonly addedPartIds: readonly string[];
  readonly addedMaterialIds: readonly string[];
  readonly commands: readonly EditCommand[];
  readonly command: Command | null;
  readonly publish: Publish | null;
}

// ---------------------------------------------------------------------------
// 2. Canonical JSON (mirrors `kinetra_core.canonical`) and sha256
// ---------------------------------------------------------------------------

type SortKey = (item: unknown) => string | number | readonly [string, number];

function field(name: string): SortKey {
  return (item) => String((item as Record<string, unknown>)[name]);
}

const byId = field("id");
const byName = field("name");

/** Collection field name to the key that names its items (a field not listed keeps its order). */
const COLLECTION_ORDER: Readonly<Record<string, SortKey>> = {
  parts: byId,
  materials: byId,
  instances: byId,
  joints: byId,
  actuators: byId,
  schedule_entries: byId,
  assumptions: field("key"),
  parameters: byName,
  specs: byName,
  curves: byName,
  snap_points: byId,
  components: byId,
  accepts: (item) => String(item),
  root_instance_ids: (item) => String(item),
  terms: (item) => {
    const t = item as { param: string; factor: number };
    return [t.param, t.factor] as const;
  },
  points: (item) => (item as { x: number }).x,
};

function compareKeys(a: ReturnType<SortKey>, b: ReturnType<SortKey>): number {
  if (typeof a === "object" && typeof b === "object") {
    if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
    return a[1] - b[1];
  }
  if (typeof a === "number" && typeof b === "number") return a - b;
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function serialize(value: unknown, fieldName: string | undefined): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new SavedAssemblyError("invalid_assembly", `number is not finite: ${String(value)}`);
    }
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const key = fieldName === undefined ? undefined : COLLECTION_ORDER[fieldName];
    const items = key ? [...value].sort((a, b) => compareKeys(key(a), key(b))) : value;
    return `[${items.map((i) => serialize(i, undefined)).join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${keys.map((k) => `${JSON.stringify(k)}:${serialize(record[k], k)}`).join(",")}}`;
  }
  throw new SavedAssemblyError("invalid_assembly", `no canonical form for a ${typeof value}`);
}

/** Canonical JSON text of any assembly value: key order, collection order and whitespace do not matter. */
export function canonicalAssemblyJson(value: unknown): string {
  return serialize(value, undefined);
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Synchronous SHA-256 of the UTF-8 bytes of `text`, as lowercase hex. */
export function sha256Hex(text: string): string {
  const data = new TextEncoder().encode(text);
  const padded = new Uint8Array((((data.length + 9 + 63) >> 6) << 6));
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor((data.length * 8) / 0x100000000));
  view.setUint32(padded.length - 4, (data.length * 8) >>> 0);

  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));

  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = [h[0]!, h[1]!, h[2]!, h[3]!, h[4]!, h[5]!, h[6]!, h[7]!];
    for (let i = 0; i < 64; i += 1) {
      const t1 =
        (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + SHA256_K[i]! + w[i]!) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0]! + a) >>> 0;
    h[1] = (h[1]! + b) >>> 0;
    h[2] = (h[2]! + c) >>> 0;
    h[3] = (h[3]! + d) >>> 0;
    h[4] = (h[4]! + e) >>> 0;
    h[5] = (h[5]! + f) >>> 0;
    h[6] = (h[6]! + g) >>> 0;
    h[7] = (h[7]! + hh) >>> 0;
  }
  return Array.from(h, (x) => x.toString(16).padStart(8, "0")).join("");
}

/** `sha256:<hex>` of the canonical text of `value`. */
export function assemblyHash(value: unknown): string {
  return SAVED_ASSEMBLY_HASH_PREFIX + sha256Hex(canonicalAssemblyJson(value));
}

// ---------------------------------------------------------------------------
// 3. Validation (structure and V5 provenance)
// ---------------------------------------------------------------------------

const ID_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const BADGES: ReadonlySet<string> = new Set(["sim", "cite", "default", "declared", "estimate"]);
const PLACEHOLDER_SOURCE_TEXT: ReadonlySet<string> = new Set([
  "n a", "na", "none", "null", "nil", "unknown", "not available", "no source", "source missing",
  "missing", "없음", "모름", "미정", "출처 없음", "출처 미정", "해당 없음",
]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function sourceTextProblem(text: unknown): string | null {
  if (typeof text !== "string") return "must be text";
  const norm = text.toLowerCase().replace(/[\W_]+/gu, " ").trim();
  if (norm.length === 0) return "must contain a letter or digit";
  if (PLACEHOLDER_SOURCE_TEXT.has(norm) || /^(tbd|tba|todo|fixme|xxx|미정)(\s|$)/u.test(norm)) {
    return "is a placeholder";
  }
  return null;
}

/** Every `{badge, source}` pair in the tree must follow `kinetra_core.provenance.Provenance`. */
function collectProvenanceProblems(value: unknown, path: string, out: string[]): void {
  if (Array.isArray(value)) {
    value.forEach((item, i) => collectProvenanceProblems(item, `${path}[${i}]`, out));
    return;
  }
  if (!isRecord(value)) return;
  if ("badge" in value && "source" in value) {
    const badge = value["badge"];
    const source = value["source"];
    if (typeof badge !== "string" || !BADGES.has(badge)) {
      out.push(`${path}.badge: unknown badge ${JSON.stringify(badge)}`);
    } else if (!isRecord(source)) {
      out.push(`${path}.source: missing`);
    } else {
      const refProblem = sourceTextProblem(source["ref"]);
      if (refProblem) out.push(`${path}.source.ref ${refProblem}`);
      if (badge === "cite" && !source["locator"] && !source["url"]) {
        out.push(`${path}: a cited (인용) value needs source.locator or source.url`);
      }
      if (source["license"] != null && badge !== "cite") {
        out.push(`${path}: source.license is only for cited (인용) values`);
      }
      if ((source["declared_by"] != null || source["declared_at"] != null) && badge !== "declared") {
        out.push(`${path}: source.declared_by / declared_at are only for declared (사용자 선언) values`);
      }
    }
  }
  for (const [k, v] of Object.entries(value)) collectProvenanceProblems(v, `${path}.${k}`, out);
}

function duplicateIds(items: readonly { readonly id: string }[]): string[] {
  const seen = new Set<string>();
  const dup: string[] = [];
  for (const it of items) {
    if (seen.has(it.id)) dup.push(it.id);
    seen.add(it.id);
  }
  return dup;
}

function invalid(message: string): never {
  throw new SavedAssemblyError("invalid_assembly", message);
}

function validateBundleStructure(bundle: AssemblyBundle): void {
  const lists: readonly [string, readonly { readonly id: string }[]][] = [
    ["parts", bundle.parts],
    ["materials", bundle.materials],
    ["instances", bundle.instances],
    ["joints", bundle.joints],
    ["actuators", bundle.actuators],
    ["schedule_entries", bundle.schedule_entries],
  ];
  for (const [label, items] of lists) {
    for (const item of items) {
      if (typeof item.id !== "string" || !ID_RE.test(item.id)) invalid(`${label}: bad id ${JSON.stringify(item.id)}`);
    }
    const dup = duplicateIds(items);
    if (dup.length > 0) invalid(`${label}: duplicate id ${dup[0]}`);
  }
  if (bundle.instances.length === 0) invalid("an assembly needs at least one instance");

  const partById = new Map(bundle.parts.map((p) => [p.id, p]));
  const materialIds = new Set(bundle.materials.map((m) => m.id));
  const instanceIds = new Set(bundle.instances.map((i) => i.id));

  for (const inst of bundle.instances) {
    if (!partById.has(inst.part)) invalid(`instance ${inst.id}: part ${inst.part} is not in the file`);
    if (inst.material != null && !materialIds.has(inst.material)) {
      invalid(`instance ${inst.id}: material ${inst.material} is not in the file`);
    }
  }
  for (const id of bundle.root_instance_ids) {
    if (!instanceIds.has(id)) invalid(`root_instance_ids: ${id} is not an instance of the file`);
  }
  const snapOf = (instanceId: string, snapId: string): boolean => {
    const inst = bundle.instances.find((i) => i.id === instanceId);
    const part = inst ? partById.get(inst.part) : undefined;
    return (part?.snap_points ?? []).some((s) => s.id === snapId);
  };
  const jointIds = new Set(bundle.joints.map((j) => j.id));
  for (const joint of bundle.joints) {
    for (const end of [joint.a, joint.b]) {
      if (!instanceIds.has(end.instance)) invalid(`joint ${joint.id}: instance ${end.instance} is not in the file`);
      if (!snapOf(end.instance, end.snap_point)) {
        invalid(`joint ${joint.id}: snap point ${end.instance}/${end.snap_point} does not exist`);
      }
    }
  }
  const actuatorIds = new Set(bundle.actuators.map((a) => a.id));
  for (const act of bundle.actuators) {
    if (!instanceIds.has(act.instance)) invalid(`actuator ${act.id}: instance ${act.instance} is not in the file`);
    if (act.joint != null && !jointIds.has(act.joint)) invalid(`actuator ${act.id}: joint ${act.joint} is not in the file`);
    if (act.supply != null && !instanceIds.has(act.supply)) {
      invalid(`actuator ${act.id}: supply ${act.supply} is not in the file`);
    }
  }
  for (const entry of bundle.schedule_entries) {
    if (entry.type === "actuate" ? !actuatorIds.has(entry.actuator) : !instanceIds.has(entry.separator)) {
      invalid(`schedule entry ${entry.id}: target is not in the file`);
    }
  }
  for (const a of bundle.assumptions) {
    if (a.binding?.kind === "instance_parameter" && !instanceIds.has(a.binding.instance)) {
      invalid(`assumption ${a.key}: instance ${a.binding.instance} is not in the file`);
    }
  }
}

function validateName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0) throw new SavedAssemblyError("empty_name", "이름을 입력해야 저장할 수 있습니다");
  if (trimmed.length > SAVED_ASSEMBLY_NAME_MAX_LENGTH) {
    throw new SavedAssemblyError("name_too_long", `이름은 ${SAVED_ASSEMBLY_NAME_MAX_LENGTH}자 이하여야 합니다`);
  }
  return trimmed;
}

/** Parse and fully validate assembly file text (format, version, structure, V5 provenance, bundle hash). */
export function parseSavedAssemblyFile(text: string): SavedAssemblyFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SavedAssemblyError("not_json", "text is not JSON");
  }
  return validateSavedAssemblyFile(raw);
}

export function validateSavedAssemblyFile(raw: unknown): SavedAssemblyFile {
  if (!isRecord(raw) || raw["format"] !== SAVED_ASSEMBLY_FORMAT) {
    throw new SavedAssemblyError("not_an_assembly_file", `format must be "${SAVED_ASSEMBLY_FORMAT}"`);
  }
  if (raw["version"] !== SAVED_ASSEMBLY_VERSION) {
    throw new SavedAssemblyError("unsupported_version", `version ${String(raw["version"])} is not readable here`);
  }
  const bundleRaw = raw["bundle"];
  if (!isRecord(bundleRaw) || typeof raw["name"] !== "string" || !isRecord(raw["provenance"])) {
    invalid("name, provenance and bundle are required");
  }
  const listFields = [
    "parts", "materials", "instances", "joints", "actuators", "schedule_entries", "assumptions", "root_instance_ids",
  ] as const;
  for (const f of listFields) {
    if (!Array.isArray(bundleRaw[f])) invalid(`bundle.${f} must be a list`);
  }
  const name = validateName(raw["name"]);

  const problems: string[] = [];
  const provenance = raw["provenance"];
  if (provenance["badge"] !== "declared") problems.push("provenance.badge must be declared (사용자 선언)");
  collectProvenanceProblems(provenance, "provenance", problems);
  collectProvenanceProblems(bundleRaw, "bundle", problems);
  if (problems.length > 0) {
    throw new SavedAssemblyError("invalid_provenance", problems.slice(0, 5).join("; "));
  }

  const bundle = bundleRaw as unknown as AssemblyBundle;
  validateBundleStructure(bundle);

  const hash = raw["bundle_hash"];
  const actual = assemblyHash(bundle);
  if (hash !== actual) {
    throw new SavedAssemblyError("hash_mismatch", `bundle_hash ${String(hash)} does not match the bundle (${actual})`);
  }
  return {
    format: SAVED_ASSEMBLY_FORMAT,
    version: SAVED_ASSEMBLY_VERSION,
    name,
    provenance: provenance as unknown as SavedAssemblyProvenance,
    bundle,
    bundle_hash: actual,
  };
}

// ---------------------------------------------------------------------------
// 4. Build a bundle from a project selection
// ---------------------------------------------------------------------------

function clone<T>(value: T): T {
  return structuredClone(value);
}

function summarizeBundle(
  bundle: AssemblyBundle,
  droppedBoundaryJointCount: number,
  droppedSupplyLinkCount: number,
): SavedAssemblySummary {
  const mass = computeProjectMassSummary(
    {
      // Only `design` is read by the mass sum; the world is a structural placeholder for the `Project` type.
      world: { planet: "", terrain_props: [] },
      design: {
        materials: [...bundle.materials],
        parts: [...bundle.parts],
        instances: [...bundle.instances],
      },
    },
    bundle.instances.map((i) => i.id),
  );
  return {
    instanceCount: bundle.instances.length,
    jointCount: bundle.joints.length,
    actuatorCount: bundle.actuators.length,
    totalMassKg: mass.totalMassKg,
    massComplete: mass.complete,
    massBadge: "sim",
    droppedBoundaryJointCount,
    droppedSupplyLinkCount,
  };
}

interface BuiltBundle {
  readonly bundle: AssemblyBundle;
  readonly droppedBoundaryJointCount: number;
  readonly droppedSupplyLinkCount: number;
}

function buildBundle(params: SaveAssemblyParams): BuiltBundle {
  const selection = selectSubassembly({
    project: params.project,
    rootInstanceId: params.rootInstanceId,
    seedInstanceIds: params.seedInstanceIds,
    mode: params.mode,
  });
  if (selection.instances.length === 0) {
    throw new SavedAssemblyError("empty_selection", "선택한 조립체가 없습니다");
  }
  const memberIds = new Set(selection.instanceIds);
  const design = params.project.design;
  const partIds = new Set(selection.instances.map((i) => i.part));
  const materialIds = new Set(
    selection.instances.map((i) => i.material).filter((m): m is string => m != null),
  );
  const parts = (design?.parts ?? []).filter((p) => partIds.has(p.id));
  const materials = (design?.materials ?? []).filter((m) => materialIds.has(m.id));
  for (const id of partIds) {
    if (!parts.some((p) => p.id === id)) invalid(`project does not carry part ${id} (missing definition)`);
  }
  for (const id of materialIds) {
    if (!materials.some((m) => m.id === id)) invalid(`project does not carry material ${id} (missing definition)`);
  }

  let droppedSupplyLinkCount = 0;
  const actuators = selection.internalActuators.map((a) => {
    const copy = clone(a);
    if (copy.supply != null && !memberIds.has(copy.supply)) {
      droppedSupplyLinkCount += 1;
      return { ...copy, supply: null };
    }
    return copy;
  });
  const actuatorIds = new Set(actuators.map((a) => a.id));

  const bundle: AssemblyBundle = {
    parts: clone(parts),
    materials: clone(materials),
    instances: clone(selection.instances),
    joints: clone(selection.internalJoints),
    actuators,
    schedule_entries: clone(
      selection.internalScheduleEntries.filter((e) =>
        e.type === "actuate" ? actuatorIds.has(e.actuator) : memberIds.has(e.separator),
      ),
    ),
    assumptions: clone(selection.boundAssumptions),
    root_instance_ids: [...selection.rootInstanceIds],
  };
  return {
    bundle,
    droppedBoundaryJointCount: selection.externalBoundaryJoints.length,
    droppedSupplyLinkCount,
  };
}

// ---------------------------------------------------------------------------
// 5. Share links
// ---------------------------------------------------------------------------

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(encoded: string): string {
  if (!/^[A-Za-z0-9_-]*$/.test(encoded)) throw new SavedAssemblyError("bad_share_link", "payload is not base64url");
  const padded = encoded.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((encoded.length + 3) % 4);
  try {
    const bin = atob(padded);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new SavedAssemblyError("bad_share_link", "payload is not valid base64url UTF-8");
  }
}

/** Build a self-contained share link: the canonical file lives in the URL fragment (never sent to a server). */
export function buildAssemblyShareLink(file: SavedAssemblyFile, baseUrl: string): string {
  const hashIndex = baseUrl.indexOf("#");
  const base = hashIndex === -1 ? baseUrl : baseUrl.slice(0, hashIndex);
  return `${base}#${SAVED_ASSEMBLY_SHARE_PARAM}=${toBase64Url(canonicalAssemblyJson(file))}`;
}

/** Read and fully validate the file carried by a share link built by `buildAssemblyShareLink`. */
export function parseAssemblyShareLink(link: string): SavedAssemblyFile {
  const hashIndex = link.indexOf("#");
  if (hashIndex === -1) throw new SavedAssemblyError("bad_share_link", "link has no fragment");
  const params = new URLSearchParams(link.slice(hashIndex + 1));
  const payload = params.get(SAVED_ASSEMBLY_SHARE_PARAM);
  if (payload === null) throw new SavedAssemblyError("bad_share_link", `fragment has no ${SAVED_ASSEMBLY_SHARE_PARAM}`);
  return parseSavedAssemblyFile(fromBase64Url(payload));
}

// ---------------------------------------------------------------------------
// 6. Insertion into a project (one atomic command)
// ---------------------------------------------------------------------------

function sameDefinition(a: unknown, b: unknown): boolean {
  return canonicalAssemblyJson(a) === canonicalAssemblyJson(b);
}

function planInsert(assembly: SavedAssembly, params: InsertAssemblyParams): InsertAssemblyResult {
  const { bundle, name } = assembly.file;
  const design = params.project.design;
  const suffix = params.idSuffix ?? "mine";
  const offset = params.offsetM ?? { x: 0, y: 0, z: 0 };
  const translated = offset.x !== 0 || offset.y !== 0 || offset.z !== 0;

  const existingParts = new Map((design?.parts ?? []).map((p) => [p.id, p]));
  const existingMaterials = new Map((design?.materials ?? []).map((m) => [m.id, m]));
  const edits: EditCommand[] = [];

  const addedMaterialIds: string[] = [];
  for (const material of bundle.materials) {
    const existing = existingMaterials.get(material.id);
    if (existing) {
      if (!sameDefinition(existing, material)) {
        throw new SavedAssemblyError(
          "definition_conflict",
          `material ${material.id} exists in the project with another definition`,
        );
      }
      continue;
    }
    addedMaterialIds.push(material.id);
    const cmd: AddMaterialDef = { type: "add_material_def", material: clone(material) };
    edits.push(cmd);
  }
  const addedPartIds: string[] = [];
  for (const part of bundle.parts) {
    const existing = existingParts.get(part.id);
    if (existing) {
      if (!sameDefinition(existing, part)) {
        throw new SavedAssemblyError(
          "definition_conflict",
          `part ${part.id} exists in the project with another definition`,
        );
      }
      continue;
    }
    addedPartIds.push(part.id);
    const cmd: AddPartDef = { type: "add_part_def", part: clone(part) };
    edits.push(cmd);
  }

  const takenInstances = new Set((design?.instances ?? []).map((i) => i.id));
  const takenJoints = new Set((design?.joints ?? []).map((j) => j.id));
  const takenActuators = new Set((design?.actuators ?? []).map((a) => a.id));
  const takenEntries = new Set((design?.schedule?.entries ?? []).map((e) => e.id));
  const takenKeys = new Set((params.project.assumptions?.assumptions ?? []).map((a) => a.key));

  const keepOrAllocate = (id: string, taken: Set<string>, fallback: string): string => {
    if (!taken.has(id)) {
      taken.add(id);
      return id;
    }
    return allocateDeterministicId(id, suffix, taken, fallback);
  };

  const instanceIdMap: Record<string, string> = {};
  const jointIdMap: Record<string, string> = {};
  const actuatorIdMap: Record<string, string> = {};
  const scheduleEntryIdMap: Record<string, string> = {};
  const assumptionKeyMap: Record<string, string> = {};

  for (const src of bundle.instances) {
    const id = keepOrAllocate(src.id, takenInstances, "part");
    instanceIdMap[src.id] = id;
    const instance = clone(src);
    instance.id = id;
    if (translated) {
      instance.pose = {
        badge: "declared",
        source: { ref: `Kinetra Studio saved assembly insert (L-01b): ${name}`.slice(0, 500) },
        position: {
          x: src.pose.position.x + offset.x,
          y: src.pose.position.y + offset.y,
          z: src.pose.position.z + offset.z,
        },
        orientation: clone(src.pose.orientation),
      };
    }
    const cmd: AddInstance = { type: "add_instance", instance };
    edits.push(cmd);
  }
  for (const src of bundle.joints) {
    const id = keepOrAllocate(src.id, takenJoints, "joint");
    jointIdMap[src.id] = id;
    const joint = clone(src);
    joint.id = id;
    joint.a = { instance: instanceIdMap[src.a.instance]!, snap_point: src.a.snap_point };
    joint.b = { instance: instanceIdMap[src.b.instance]!, snap_point: src.b.snap_point };
    const cmd: AddJoint = { type: "add_joint", joint };
    edits.push(cmd);
  }
  for (const src of bundle.actuators) {
    const id = keepOrAllocate(src.id, takenActuators, "actuator");
    actuatorIdMap[src.id] = id;
    const actuator = clone(src);
    actuator.id = id;
    actuator.instance = instanceIdMap[src.instance]!;
    actuator.joint = src.joint != null ? jointIdMap[src.joint]! : null;
    actuator.supply = src.supply != null ? instanceIdMap[src.supply]! : null;
    const cmd: AddActuator = { type: "add_actuator", actuator };
    edits.push(cmd);
  }
  for (const src of bundle.schedule_entries) {
    const id = keepOrAllocate(src.id, takenEntries, "sched");
    scheduleEntryIdMap[src.id] = id;
    const entry = clone(src);
    entry.id = id;
    if (entry.type === "actuate" && src.type === "actuate") entry.actuator = actuatorIdMap[src.actuator]!;
    if (entry.type === "separate" && src.type === "separate") entry.separator = instanceIdMap[src.separator]!;
    const cmd: AddControlEntry = { type: "add_control_entry", entry };
    edits.push(cmd);
  }
  for (const src of bundle.assumptions) {
    if (src.binding?.kind !== "instance_parameter") continue;
    const key = takenKeys.has(src.key)
      ? allocateDeterministicNameKey(src.key, suffix, takenKeys, "assumption")
      : (takenKeys.add(src.key), src.key);
    assumptionKeyMap[src.key] = key;
    const assumption = clone(src);
    assumption.key = key;
    assumption.binding = {
      kind: "instance_parameter",
      instance: instanceIdMap[src.binding.instance]!,
      parameter: src.binding.parameter,
    };
    const cmd: AddAssumption = { type: "add_assumption", assumption };
    edits.push(cmd);
  }

  const command = buildAtomicCommand(edits);
  const publish =
    command && params.commandId !== undefined
      ? buildPublishMessage({
          id: params.commandId,
          baseRevision: params.baseRevision ?? 0,
          command,
          origin: params.origin ?? "mouse",
        })
      : null;

  return {
    instanceIdMap,
    jointIdMap,
    actuatorIdMap,
    scheduleEntryIdMap,
    assumptionKeyMap,
    addedPartIds,
    addedMaterialIds,
    commands: edits,
    command,
    publish,
  };
}

// ---------------------------------------------------------------------------
// 7. The manager
// ---------------------------------------------------------------------------

interface StoredEntry {
  readonly id: string;
  readonly origin: "saved" | "imported";
  readonly file: SavedAssemblyFile;
}

/**
 * The "내 것" assembly list: save, load, rename, delete, export/import canonical JSON, share links, and
 * atomic insertion into any project. Optionally persisted through a `StringStorage` (e.g. `localStorage`).
 */
export class SavedAssemblies {
  private readonly entries: SavedAssembly[] = [];
  private readonly storage: StringStorage | undefined;
  private readonly storageKey: string;
  private readonly now: () => string;

  constructor(options: SavedAssembliesOptions = {}) {
    this.storage = options.storage;
    this.storageKey = options.storageKey ?? DEFAULT_SAVED_ASSEMBLIES_STORAGE_KEY;
    this.now = options.now ?? ((): string => new Date().toISOString());
    this.restore();
  }

  list(): readonly SavedAssembly[] {
    return [...this.entries];
  }

  get(id: string): SavedAssembly | null {
    return this.entries.find((e) => e.id === id) ?? null;
  }

  /** Load a saved assembly; throws `not_found` instead of returning a stand-in. */
  load(id: string): SavedAssembly {
    const found = this.get(id);
    if (!found) throw new SavedAssemblyError("not_found", `no saved assembly ${id}`);
    return found;
  }

  /** Check a name the way `save` does (S8: empty and duplicate names are refused, the input is kept). */
  checkName(name: string, ignoreId?: string): string {
    const trimmed = validateName(name);
    if (this.entries.some((e) => e.id !== ignoreId && e.file.name === trimmed)) {
      throw new SavedAssemblyError("name_taken", "내 것에 같은 이름이 있습니다. 다른 이름을 쓰세요");
    }
    return trimmed;
  }

  /** Save the selected sub-assembly of `params.project` under `params.name`. */
  save(params: SaveAssemblyParams): SavedAssembly {
    const name = this.checkName(params.name);
    const built = buildBundle(params);
    const provenance: SavedAssemblyProvenance = {
      badge: "declared",
      source: {
        ref: `Kinetra Studio saved assembly (L-01b): ${name}`.slice(0, 500),
        declared_by: params.declaredBy?.trim() || "studio-user",
        declared_at: this.now(),
      },
    };
    const file: SavedAssemblyFile = {
      format: SAVED_ASSEMBLY_FORMAT,
      version: SAVED_ASSEMBLY_VERSION,
      name,
      provenance,
      bundle: built.bundle,
      bundle_hash: assemblyHash(built.bundle),
    };
    // Same gate as import: nothing is stored that the importer would refuse.
    validateSavedAssemblyFile(JSON.parse(canonicalAssemblyJson(file)));
    return this.add(
      "saved",
      file,
      summarizeBundle(built.bundle, built.droppedBoundaryJointCount, built.droppedSupplyLinkCount),
    );
  }

  rename(id: string, name: string): SavedAssembly {
    const current = this.load(id);
    const next = this.checkName(name, id);
    const file: SavedAssemblyFile = { ...current.file, name: next };
    const updated: SavedAssembly = { ...current, file };
    this.entries[this.entries.indexOf(current)] = updated;
    this.persist();
    return updated;
  }

  /** Delete from "내 것". Parts already inserted into a project are untouched. Returns whether it existed. */
  remove(id: string): boolean {
    const index = this.entries.findIndex((e) => e.id === id);
    if (index === -1) return false;
    this.entries.splice(index, 1);
    this.persist();
    return true;
  }

  /** Canonical JSON text of the saved file (`*.kinetra-assembly.json`). */
  exportJson(id: string): string {
    return `${canonicalAssemblyJson(this.load(id).file)}\n`;
  }

  /** Import file text; validated like a project file (format, version, provenance, hash, references). */
  importJson(text: string): SavedAssembly {
    return this.addImported(parseSavedAssemblyFile(text));
  }

  shareLink(id: string, baseUrl: string): string {
    return buildAssemblyShareLink(this.load(id).file, baseUrl);
  }

  importShareLink(link: string): SavedAssembly {
    return this.addImported(parseAssemblyShareLink(link));
  }

  /** Plan one atomic command inserting the assembly into `params.project` with every joint preserved. */
  planInsert(id: string, params: InsertAssemblyParams): InsertAssemblyResult {
    return planInsert(this.load(id), params);
  }

  private addImported(file: SavedAssemblyFile): SavedAssembly {
    this.checkName(file.name);
    return this.add("imported", file, summarizeBundle(file.bundle, 0, 0));
  }

  private add(origin: "saved" | "imported", file: SavedAssemblyFile, summary: SavedAssemblySummary): SavedAssembly {
    const taken = new Set(this.entries.map((e) => e.id));
    const id = allocateDeterministicId("assembly", "", taken, "assembly");
    const entry: SavedAssembly = { id, origin, file, summary };
    this.entries.push(entry);
    this.persist();
    return entry;
  }

  private persist(): void {
    if (!this.storage) return;
    const stored: StoredEntry[] = this.entries.map((e) => ({ id: e.id, origin: e.origin, file: e.file }));
    this.storage.setItem(this.storageKey, canonicalAssemblyJson({ version: 1, entries: stored }));
  }

  private restore(): void {
    const text = this.storage?.getItem(this.storageKey);
    if (text == null) return;
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new SavedAssemblyError("storage_corrupt", `${this.storageKey} is not JSON`);
    }
    if (!isRecord(raw) || raw["version"] !== 1 || !Array.isArray(raw["entries"])) {
      throw new SavedAssemblyError("storage_corrupt", `${this.storageKey} has an unknown shape`);
    }
    for (const item of raw["entries"] as unknown[]) {
      if (!isRecord(item) || typeof item["id"] !== "string" || (item["origin"] !== "saved" && item["origin"] !== "imported")) {
        throw new SavedAssemblyError("storage_corrupt", "an entry has an unknown shape");
      }
      const file = validateSavedAssemblyFile(item["file"]);
      this.entries.push({
        id: item["id"],
        origin: item["origin"],
        file,
        summary: summarizeBundle(file.bundle, 0, 0),
      });
    }
  }
}
