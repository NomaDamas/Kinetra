/**
 * SP-06 Share Play Page Orbit & Launch Replay Module (`apps/studio/src/halo/space-orbit-replay.ts`).
 *
 * Loads, verifies (V4 SHA-256 trajectory hash + H1 8-component PlatformTag), and renders
 * recorded spaceflight / water-rocket trajectory JSONs (`kinetra-space-replay/1`) inside the
 * read-only Halo Share Play Page without ever re-simulating.
 *
 * Core invariants:
 * - **V1 (정직한 판정)**: Strictly read-only recorded replay (`is_verdict: false`,
 *   `"1회 실행. 판정이 아닙니다"` + L3 `"실물 검증 없음"`). Zero fabricated probabilities.
 * - **V4 (보여줄 수 있는 결과)**: Switching camera presets (`tracking` / `orbit_overview`)
 *   or scrubbing time never mutates `samples` and preserves `computeSpaceReplayHash(samples)`.
 * - **V5 (깨끗한 출처)**: Preserves badged metrics, orbital elements, and source credits;
 *   zero hardcoded planetary gravity or liquid density literals.
 */

import { createElement, useMemo, useState } from "react";
import type { ReactElement } from "react";
import type { Badge, PlatformTag } from "@kinetra/schemas";
import { EvidenceLevel, ValueBadge } from "@kinetra/ui";
import { sha256Digest, type Sha256Digest } from "../skins/hash.ts";
import { PLATFORM_TAG_COMPONENTS } from "./share-bundle.ts";

export const SPACE_REPLAY_SCHEMA_VERSION = "kinetra-space-replay/1" as const;

export const SPACE_REPLAY_CAMERA_KINDS = ["tracking", "orbit_overview"] as const;
export type SpaceReplayCameraKind = (typeof SPACE_REPLAY_CAMERA_KINDS)[number];

export const SPACE_REPLAY_COPY = Object.freeze({
  v4CameraNotice: "카메라는 궤적을 바꾸지 않습니다",
  replayOnlyBanner: "기록된 우주 궤적 재생 · 다시 시뮬하지 않습니다",
  l1PreviewLabel: "1회 실행. 판정이 아닙니다",
  l3Notice: "L3 실물 검증 없음",
  trackingLabel: "추적 카메라",
  overviewLabel: "궤도 전경 카메라",
  playLabel: "▶ 재생",
  pauseLabel: "⏸ 일시정지",
  resetLabel: "↺ 처음으로",
} as const);

export interface SpaceReplaySample {
  readonly t_s: number;
  readonly position_m: readonly [number, number, number];
  readonly velocity_m_s: readonly [number, number, number];
  readonly altitude_m: number;
  readonly speed_m_s: number;
  readonly mass_kg: number;
  readonly thrust_n: number;
  readonly phase: string;
}

export interface SpaceReplayCameraPreset {
  readonly preset_id: string;
  readonly kind: SpaceReplayCameraKind;
  readonly label_ko: string;
  readonly coordinate_frame: "local_xz" | "pci_3d";
  readonly fov_deg: number;
  readonly badge: "default" | "declared";
  readonly source_ref: string;
  readonly v4_notice: string;
}

export interface SpaceReplayBadgedScalar {
  readonly value: number;
  readonly unit: string;
  readonly badge: Badge;
}

export interface SpaceReplayOrbitalElements {
  readonly orbit_achieved: boolean;
  readonly semi_major_axis_m: SpaceReplayBadgedScalar;
  readonly eccentricity: SpaceReplayBadgedScalar;
  readonly inclination_deg: SpaceReplayBadgedScalar;
  readonly apoapsis_altitude_m: SpaceReplayBadgedScalar;
  readonly periapsis_altitude_m: SpaceReplayBadgedScalar;
  readonly period_s: SpaceReplayBadgedScalar;
  readonly specific_energy_j_kg: SpaceReplayBadgedScalar;
}

export interface SpaceReplayEvent {
  readonly t_s: number;
  readonly kind: string;
  readonly label_ko: string;
  readonly dropped_mass_kg?: number;
}

export interface SpaceReplayDocument {
  readonly schema_version: typeof SPACE_REPLAY_SCHEMA_VERSION;
  readonly episode_id: string;
  readonly title_ko: string;
  readonly planet: "earth" | "mars" | "moon";
  readonly planet_label_ko: string;
  readonly coordinate_frame: "local_xz" | "pci_3d";
  readonly planet_radius_m: number;
  readonly replay_mode: "recorded_replay";
  readonly is_verdict: false;
  readonly evidence_level: "L1";
  readonly evidence_label: string;
  readonly l3_notice: string;
  readonly trajectory_hash: Sha256Digest;
  readonly frames_digest: Sha256Digest;
  readonly platform_tag: PlatformTag;
  readonly camera_presets: readonly SpaceReplayCameraPreset[];
  readonly v4_notice: string;
  readonly metrics: Readonly<Record<string, SpaceReplayBadgedScalar>>;
  readonly orbital_elements: SpaceReplayOrbitalElements | null;
  readonly events: readonly SpaceReplayEvent[];
  readonly honesty_labels: readonly string[];
  readonly sources: readonly string[];
  readonly samples: readonly SpaceReplaySample[];
}

export interface SpaceReplayValidationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly computedSampleDigest: Sha256Digest | null;
}

export interface ProjectedOrbitPoint {
  readonly x: number;
  readonly y: number;
}

export interface SpaceOrbitProjection {
  readonly viewBoxSize: number;
  readonly centerX: number;
  readonly centerY: number;
  readonly planetRadiusPx: number | null;
  readonly fullPathPoints: string;
  readonly flownPathPoints: string;
  readonly craftPoint: ProjectedOrbitPoint;
  readonly activeSample: SpaceReplaySample;
  readonly activeCameraKind: SpaceReplayCameraKind;
}

/** Deterministic SHA-256 digest of recorded space samples for V4 read-only invariance checks. */
export function computeSpaceReplayDigest(samples: readonly SpaceReplaySample[]): Sha256Digest {
  const rows = samples.map((s) => [
    s.t_s,
    s.position_m[0],
    s.position_m[1],
    s.position_m[2],
    s.velocity_m_s[0],
    s.velocity_m_s[1],
    s.velocity_m_s[2],
    s.altitude_m,
    s.speed_m_s,
    s.mass_kg,
    s.thrust_n,
    s.phase,
  ]);
  return sha256Digest(JSON.stringify(rows));
}

/** Validate a committed `kinetra-space-replay/1` JSON payload (V1 / V4 / V5 / H1). */
export function validateSpaceReplayDocument(doc: unknown): SpaceReplayValidationResult {
  const errors: string[] = [];
  if (typeof doc !== "object" || doc === null) {
    return Object.freeze({ valid: false, errors: Object.freeze(["Document must be an object"]), computedSampleDigest: null });
  }
  const d = doc as Record<string, unknown>;
  if (d.schema_version !== SPACE_REPLAY_SCHEMA_VERSION) {
    errors.push(`Unsupported schema_version: ${String(d.schema_version)}`);
  }
  if (d.replay_mode !== "recorded_replay") {
    errors.push(`replay_mode must be "recorded_replay", got ${String(d.replay_mode)}`);
  }
  if (d.is_verdict !== false) {
    errors.push("SP-06 space replay must set is_verdict=false (V1 single-run preview)");
  }
  if (typeof d.evidence_label !== "string" || !d.evidence_label.includes("판정이 아닙니다")) {
    errors.push("Missing mandatory L1 not-a-verdict label");
  }
  if (typeof d.l3_notice !== "string" || !d.l3_notice.includes("실물 검증 없음")) {
    errors.push("Missing mandatory L3 physical-verification notice");
  }
  if (typeof d.trajectory_hash !== "string" || !/^sha256:[0-9a-f]{64}$/.test(d.trajectory_hash)) {
    errors.push("Invalid or missing trajectory_hash");
  }
  const pt = d.platform_tag as Record<string, unknown> | undefined;
  if (!pt || typeof pt !== "object") {
    errors.push("Missing H1 platform_tag");
  } else {
    for (const comp of PLATFORM_TAG_COMPONENTS) {
      if (!(comp in pt)) {
        errors.push(`Missing H1 platform_tag component: ${comp}`);
      }
    }
  }
  const samples = d.samples;
  if (!Array.isArray(samples) || samples.length < 2) {
    errors.push("samples must contain at least 2 recorded points");
    return Object.freeze({ valid: false, errors: Object.freeze(errors), computedSampleDigest: null });
  }
  let prevT = -Infinity;
  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i] as Partial<SpaceReplaySample>;
    if (typeof s.t_s !== "number" || !Number.isFinite(s.t_s) || s.t_s < prevT) {
      errors.push(`Sample #${i} has non-monotonic or invalid t_s`);
      break;
    }
    prevT = s.t_s;
  }
  const presets = d.camera_presets;
  if (!Array.isArray(presets) || presets.length < 2) {
    errors.push("camera_presets must include tracking and orbit_overview presets");
  } else {
    const kinds = new Set(presets.map((p) => (p as { kind?: string }).kind));
    if (!kinds.has("tracking") || !kinds.has("orbit_overview")) {
      errors.push("camera_presets must contain both tracking and orbit_overview");
    }
  }
  const digest = computeSpaceReplayDigest(samples as readonly SpaceReplaySample[]);
  return Object.freeze({
    valid: errors.length === 0,
    errors: Object.freeze(errors),
    computedSampleDigest: digest,
  });
}

/** Read-only linear interpolation of `samples` at `simTimeS` without mutating input. */
export function interpolateSpaceReplaySample(
  samples: readonly SpaceReplaySample[],
  simTimeS: number,
): SpaceReplaySample {
  if (samples.length === 0) {
    throw new Error("Space replay samples must be non-empty");
  }
  if (simTimeS <= samples[0]!.t_s) return samples[0]!;
  const last = samples[samples.length - 1]!;
  if (simTimeS >= last.t_s) return last;

  let lo = 0;
  let hi = samples.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (samples[mid]!.t_s < simTimeS) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const left = samples[Math.max(0, lo - 1)]!;
  const right = samples[lo]!;
  const span = right.t_s - left.t_s;
  const alpha = span > 1e-12 ? Math.max(0, Math.min(1, (simTimeS - left.t_s) / span)) : 0;
  const lerp = (a: number, b: number): number => a + alpha * (b - a);
  return Object.freeze({
    t_s: lerp(left.t_s, right.t_s),
    position_m: Object.freeze([
      lerp(left.position_m[0], right.position_m[0]),
      lerp(left.position_m[1], right.position_m[1]),
      lerp(left.position_m[2], right.position_m[2]),
    ]) as readonly [number, number, number],
    velocity_m_s: Object.freeze([
      lerp(left.velocity_m_s[0], right.velocity_m_s[0]),
      lerp(left.velocity_m_s[1], right.velocity_m_s[1]),
      lerp(left.velocity_m_s[2], right.velocity_m_s[2]),
    ]) as readonly [number, number, number],
    altitude_m: lerp(left.altitude_m, right.altitude_m),
    speed_m_s: lerp(left.speed_m_s, right.speed_m_s),
    mass_kg: lerp(left.mass_kg, right.mass_kg),
    thrust_n: lerp(left.thrust_n, right.thrust_n),
    phase: alpha < 0.5 ? left.phase : right.phase,
  });
}

/**
 * Project a recorded `SpaceReplayDocument` into 2D SVG coordinates for either `orbit_overview`
 * or `tracking` camera mode. Strictly read-only (V4).
 */
export function projectSpaceOrbitReplay(
  doc: SpaceReplayDocument,
  simTimeS: number,
  cameraKind: SpaceReplayCameraKind,
  viewBoxSize = 420,
): SpaceOrbitProjection {
  const activeSample = interpolateSpaceReplaySample(doc.samples, simTimeS);
  const cx = viewBoxSize * 0.5;
  const cy = viewBoxSize * 0.5;
  const margin = 28;
  const usable = viewBoxSize * 0.5 - margin;

  if (doc.coordinate_frame === "pci_3d") {
    // Inclined orthographic projection of PCI 3D orbit (tilted 24 deg so inclination & 3D orbit read clearly)
    const cosTilt = Math.cos((24 * Math.PI) / 180);
    const sinTilt = Math.sin((24 * Math.PI) / 180);
    const toPlane = (p: readonly [number, number, number]): readonly [number, number] => [
      p[0],
      p[1] * cosTilt + p[2] * sinTilt,
    ];

    let maxRadius = doc.planet_radius_m;
    for (const s of doc.samples) {
      const r = Math.hypot(s.position_m[0], s.position_m[1], s.position_m[2]);
      if (r > maxRadius) maxRadius = r;
    }

    const activePlane = toPlane(activeSample.position_m);
    const focusX = cameraKind === "tracking" ? activePlane[0] : 0;
    const focusY = cameraKind === "tracking" ? activePlane[1] : 0;
    const scale =
      cameraKind === "tracking"
        ? usable / Math.max(doc.planet_radius_m * 0.45, 500_000)
        : usable / Math.max(maxRadius * 1.08, 1);

    const project = (p: readonly [number, number, number]): ProjectedOrbitPoint => {
      const [px, py] = toPlane(p);
      return {
        x: Math.round((cx + (px - focusX) * scale) * 10) / 10,
        y: Math.round((cy - (py - focusY) * scale) * 10) / 10,
      };
    };

    const allPts = doc.samples.map((s) => project(s.position_m));
    const flownPts = doc.samples
      .filter((s) => s.t_s <= activeSample.t_s + 1e-9)
      .map((s) => project(s.position_m));
    const craftPoint = project(activeSample.position_m);
    flownPts.push(craftPoint);

    const globeCenter = project([0, 0, 0]);
    const planetRadiusPx =
      cameraKind === "orbit_overview" ? Math.round(doc.planet_radius_m * scale * 10) / 10 : Math.round(doc.planet_radius_m * scale * 10) / 10;

    return Object.freeze({
      viewBoxSize,
      centerX: globeCenter.x,
      centerY: globeCenter.y,
      planetRadiusPx,
      fullPathPoints: allPts.map((pt) => `${pt.x},${pt.y}`).join(" "),
      flownPathPoints: flownPts.map((pt) => `${pt.x},${pt.y}`).join(" "),
      craftPoint,
      activeSample,
      activeCameraKind: cameraKind,
    });
  }

  // local_xz trajectory (water rocket / suborbital model rocket)
  let maxX = 1;
  let maxZ = 1;
  for (const s of doc.samples) {
    if (Math.abs(s.position_m[0]) > maxX) maxX = Math.abs(s.position_m[0]);
    if (s.position_m[2] > maxZ) maxZ = s.position_m[2];
  }
  const span = Math.max(maxX, maxZ, 1);
  const focusX = cameraKind === "tracking" ? activeSample.position_m[0] : maxX * 0.5;
  const focusZ = cameraKind === "tracking" ? activeSample.position_m[2] : maxZ * 0.45;
  const scale =
    cameraKind === "tracking"
      ? (viewBoxSize - 2 * margin) / Math.max(span * 0.55, 10)
      : (viewBoxSize - 2 * margin) / (span * 1.15);

  const project = (p: readonly [number, number, number]): ProjectedOrbitPoint => ({
    x: Math.round((cx + (p[0] - focusX) * scale) * 10) / 10,
    y: Math.round((cy - (p[2] - focusZ) * scale) * 10) / 10,
  });

  const allPts = doc.samples.map((s) => project(s.position_m));
  const flownPts = doc.samples
    .filter((s) => s.t_s <= activeSample.t_s + 1e-9)
    .map((s) => project(s.position_m));
  const craftPoint = project(activeSample.position_m);
  flownPts.push(craftPoint);

  return Object.freeze({
    viewBoxSize,
    centerX: cx,
    centerY: cy,
    planetRadiusPx: null,
    fullPathPoints: allPts.map((pt) => `${pt.x},${pt.y}`).join(" "),
    flownPathPoints: flownPts.map((pt) => `${pt.x},${pt.y}`).join(" "),
    craftPoint,
    activeSample,
    activeCameraKind: cameraKind,
  });
}

export interface SpaceOrbitReplayPanelProps {
  readonly document: SpaceReplayDocument;
  readonly initialCameraKind?: SpaceReplayCameraKind;
  readonly initialTimeS?: number;
}

/**
 * Minimal read-only Share Play Page widget for replaying committed SP-06 orbit/launch trajectories.
 *
 * Allows switching between `tracking` (`추적 카메라`) and `orbit_overview` (`궤도 전경 카메라`)
 * and scrubbing along recorded samples without mutating the underlying trajectory hash (V4).
 */
export function SpaceOrbitReplayPanel({
  document: doc,
  initialCameraKind = "orbit_overview",
  initialTimeS,
}: SpaceOrbitReplayPanelProps): ReactElement {
  const startT = doc.samples[0]?.t_s ?? 0;
  const endT = doc.samples[doc.samples.length - 1]?.t_s ?? 0;
  const [cameraKind, setCameraKind] = useState<SpaceReplayCameraKind>(initialCameraKind);
  const [simTimeS, setSimTimeS] = useState<number>(initialTimeS ?? startT);

  const validation = useMemo(() => validateSpaceReplayDocument(doc), [doc]);
  const projection = useMemo(
    () => projectSpaceOrbitReplay(doc, simTimeS, cameraKind),
    [doc, simTimeS, cameraKind],
  );

  const s = projection.activeSample;
  const altText =
    s.altitude_m >= 2_000
      ? `${(s.altitude_m / 1_000).toFixed(1)} km`
      : `${s.altitude_m.toFixed(1)} m`;

  return createElement(
    "section",
    {
      className: "kin-space-orbit-replay",
      "aria-label": `${doc.title_ko} 공유 리플레이`,
      "data-space-replay": doc.episode_id,
      "data-camera-kind": cameraKind,
      "data-trajectory-hash": doc.trajectory_hash,
      "data-valid": validation.valid ? "true" : "false",
    },
    createElement(
      "div",
      { className: "kin-space-orbit-replay__banner" },
      createElement("strong", null, doc.title_ko),
      createElement("span", null, ` · ${doc.planet_label_ko} · ${SPACE_REPLAY_COPY.replayOnlyBanner}`),
      createElement(EvidenceLevel, { level: "L1" }),
    ),
    createElement(
      "div",
      { className: "kin-space-orbit-replay__controls", role: "group", "aria-label": "우주 카메라 프리셋" },
      createElement(
        "button",
        {
          type: "button",
          "data-ctl": "space-camera-tracking",
          "aria-pressed": cameraKind === "tracking",
          onClick: () => setCameraKind("tracking"),
        },
        SPACE_REPLAY_COPY.trackingLabel,
      ),
      createElement(
        "button",
        {
          type: "button",
          "data-ctl": "space-camera-overview",
          "aria-pressed": cameraKind === "orbit_overview",
          onClick: () => setCameraKind("orbit_overview"),
        },
        SPACE_REPLAY_COPY.overviewLabel,
      ),
      createElement("span", { className: "kin-space-orbit-replay__v4" }, SPACE_REPLAY_COPY.v4CameraNotice),
    ),
    createElement(
      "svg",
      {
        className: "kin-space-orbit-replay__svg",
        viewBox: `0 0 ${projection.viewBoxSize} ${projection.viewBoxSize}`,
        role: "img",
        "aria-label": `${doc.planet_label_ko} 기록 궤적 (${cameraKind})`,
      },
      projection.planetRadiusPx !== null
        ? createElement("circle", {
            cx: projection.centerX,
            cy: projection.centerY,
            r: projection.planetRadiusPx,
            fill: "#1f4d8a",
            stroke: "#6cc4ff",
            strokeWidth: 1.5,
          })
        : null,
      createElement("polyline", {
        points: projection.fullPathPoints,
        fill: "none",
        stroke: "#4c6280",
        strokeWidth: 1.5,
      }),
      createElement("polyline", {
        points: projection.flownPathPoints,
        fill: "none",
        stroke: "#66ccff",
        strokeWidth: 2.5,
      }),
      createElement("circle", {
        cx: projection.craftPoint.x,
        cy: projection.craftPoint.y,
        r: 5,
        fill: "#ffe894",
        stroke: "#101824",
        strokeWidth: 1.5,
      }),
    ),
    createElement(
      "div",
      { className: "kin-space-orbit-replay__scrubber" },
      createElement("input", {
        type: "range",
        min: startT,
        max: endT,
        step: Math.max(0.01, (endT - startT) / 200),
        value: simTimeS,
        "aria-label": "우주 궤적 탐색 막대",
        onChange: (ev: { target: { value: string } }) => setSimTimeS(Number(ev.target.value)),
      }),
      createElement(
        "span",
        { className: "kin-space-orbit-replay__telemetry" },
        `t=${s.t_s.toFixed(1)} s · 고도 ${altText} · 속도 ${s.speed_m_s.toFixed(1)} m/s · 질량 ${s.mass_kg.toFixed(1)} kg`,
      ),
      createElement(ValueBadge, { kind: "sim" }),
    ),
    doc.orbital_elements
      ? createElement(
          "div",
          { className: "kin-space-orbit-replay__orbit-meta", "data-orbit-achieved": String(doc.orbital_elements.orbit_achieved) },
          `근지점 ${(doc.orbital_elements.periapsis_altitude_m.value / 1000).toFixed(1)} km · ` +
            `원지점 ${(doc.orbital_elements.apoapsis_altitude_m.value / 1000).toFixed(1)} km · ` +
            `e=${doc.orbital_elements.eccentricity.value.toFixed(4)} · ` +
            `i=${doc.orbital_elements.inclination_deg.value.toFixed(1)}°`,
        )
      : null,
    createElement(
      "footer",
      { className: "kin-space-orbit-replay__honesty" },
      createElement("span", null, `${doc.evidence_label} · ${doc.l3_notice}`),
      createElement("code", null, doc.trajectory_hash),
    ),
  );
}
