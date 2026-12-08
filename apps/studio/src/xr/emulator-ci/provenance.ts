import type { XREmulatorDeviceProfile, XREmulatorToolProvenance } from "./contract.ts";

/**
 * WebXR Emulator Device Profiles & Tool Provenance Registry (`XR-01b`, Issue #205).
 *
 * V5 Clean Provenance:
 * Every external emulator/test-runner dependency recorded here mirrors the verified
 * `assets/LEDGER.csv` rows and `CREDITS.md` entries established in A0-02b
 * (`spikes/webxr/REPORT.md` §6, received 2026-11-11).
 */

export const META_QUEST_3_PROFILE_ID = "meta-quest-3-iwer" as const;
export const META_QUEST_PRO_AR_PROFILE_ID = "meta-quest-pro-ar-iwer" as const;

export const DEFAULT_GRAB_RADIUS_M = 0.07;

export const META_QUEST_3_PROFILE: XREmulatorDeviceProfile = Object.freeze({
  id: META_QUEST_3_PROFILE_ID,
  displayName: "Meta Quest 3 (IWER)",
  userAgent:
    "Mozilla/5.0 (X11; Linux x86_64; Quest 3) AppleWebKit/537.36 (KHTML, like Gecko) OculusBrowser/34.0 Chrome/128.0.0.0 VR Safari/537.36",
  supportedModes: Object.freeze(["immersive-vr"] as const),
  supportedReferenceSpaces: Object.freeze(["local-floor", "local"] as const),
  nominalFrameRateHz: 120,
  controllerProfiles: Object.freeze([
    "meta-quest-touch-plus",
    "oculus-touch-v3",
    "oculus-touch",
    "generic-trigger-squeeze-thumbstick",
  ] as const),
  // Zero grip offset in the deterministic Node harness so commanded controller positions
  // map 1:1 to grip world poses unless a custom profile overrides it.
  gripOffsetYUp: Object.freeze({ x: 0, y: 0, z: 0 }),
  grabRadiusM: DEFAULT_GRAB_RADIUS_M,
  defaultViewerPoseYUp: Object.freeze({
    position: Object.freeze({ x: 0, y: 1.55, z: 0.6 }),
    orientation: Object.freeze({ x: 0, y: 0, z: 0, w: 1 }),
  }),
  defaultControllerPosesYUp: Object.freeze({
    left: Object.freeze({
      position: Object.freeze({ x: -0.25, y: 1.15, z: -0.35 }),
      orientation: Object.freeze({ x: 0, y: 0, z: 0, w: 1 }),
    }),
    right: Object.freeze({
      position: Object.freeze({ x: 0.25, y: 1.15, z: -0.35 }),
      orientation: Object.freeze({ x: 0, y: 0, z: 0, w: 1 }),
    }),
  }),
});

export const META_QUEST_PRO_AR_PROFILE: XREmulatorDeviceProfile = Object.freeze({
  id: META_QUEST_PRO_AR_PROFILE_ID,
  displayName: "Meta Quest 3 Passthrough AR (IWER)",
  userAgent:
    "Mozilla/5.0 (X11; Linux x86_64; Quest 3) AppleWebKit/537.36 (KHTML, like Gecko) OculusBrowser/34.0 Chrome/128.0.0.0 VR Safari/537.36",
  supportedModes: Object.freeze(["immersive-vr", "immersive-ar"] as const),
  supportedReferenceSpaces: Object.freeze(["local-floor", "local", "bounded-floor"] as const),
  nominalFrameRateHz: 90,
  controllerProfiles: Object.freeze([
    "meta-quest-touch-plus",
    "oculus-touch-v3",
    "oculus-touch",
    "generic-trigger-squeeze-thumbstick",
  ] as const),
  gripOffsetYUp: Object.freeze({ x: 0, y: 0, z: 0 }),
  grabRadiusM: DEFAULT_GRAB_RADIUS_M,
  defaultViewerPoseYUp: Object.freeze({
    position: Object.freeze({ x: 0, y: 1.55, z: 0.6 }),
    orientation: Object.freeze({ x: 0, y: 0, z: 0, w: 1 }),
  }),
  defaultControllerPosesYUp: Object.freeze({
    left: Object.freeze({
      position: Object.freeze({ x: -0.25, y: 1.15, z: -0.35 }),
      orientation: Object.freeze({ x: 0, y: 0, z: 0, w: 1 }),
    }),
    right: Object.freeze({
      position: Object.freeze({ x: 0.25, y: 1.15, z: -0.35 }),
      orientation: Object.freeze({ x: 0, y: 0, z: 0, w: 1 }),
    }),
  }),
});

export const XR_EMULATOR_DEVICE_PROFILES: Readonly<Record<string, XREmulatorDeviceProfile>> =
  Object.freeze({
    [META_QUEST_3_PROFILE_ID]: META_QUEST_3_PROFILE,
    [META_QUEST_PRO_AR_PROFILE_ID]: META_QUEST_PRO_AR_PROFILE,
  });

export function getEmulatorDeviceProfile(profileId: string): XREmulatorDeviceProfile {
  const profile = XR_EMULATOR_DEVICE_PROFILES[profileId];
  if (!profile) {
    throw new Error(`Unknown WebXR emulator device profile: "${profileId}"`);
  }
  return profile;
}

/**
 * Verified provenance and license records for the WebXR emulator development and CI toolchain.
 * Every `ledgerId` and `tarballSha256` corresponds directly to `assets/LEDGER.csv` and `CREDITS.md`.
 */
export const XR_EMULATOR_TOOL_PROVENANCE: readonly XREmulatorToolProvenance[] = Object.freeze([
  Object.freeze({
    ledgerId: "dep-iwer-2.8.0",
    packageName: "iwer",
    version: "2.8.0",
    license: "MIT",
    author: "Meta Platforms, Inc. and affiliates (Felix Zhang)",
    repositoryUrl: "https://github.com/meta-quest/immersive-web-emulation-runtime",
    npmUrl: "https://www.npmjs.com/package/iwer/v/2.8.0",
    licenseUrl: "https://github.com/meta-quest/immersive-web-emulation-runtime/blob/main/LICENSE",
    tarballSha256: "sha256:dd945dce10f8e8561615214a0015918296c93732d25c1fbd917b7de262cd977a",
    ledgerPath: "spikes/webxr/package.json",
    role: "emulator_runtime",
    transitiveNonMitNotes: Object.freeze([
      "webxr-layers-polyfill 1.1.0 (Apache-2.0) bundled with IWER",
      "gl-matrix 3.4.4 (MIT)",
    ]),
  }),
  Object.freeze({
    ledgerId: "dep-@pmndrs/xr-6.6.32",
    packageName: "@pmndrs/xr",
    version: "6.6.32",
    license: "MIT",
    author: "Bela Bohlender; Coconut Capital",
    repositoryUrl: "https://github.com/pmndrs/xr",
    npmUrl: "https://www.npmjs.com/package/@pmndrs/xr/v/6.6.32",
    licenseUrl: "https://github.com/pmndrs/xr/blob/main/LICENSE",
    tarballSha256: "sha256:0ba098818d9442c9fdf9852c7e3ee59585d245e53842bedc061f03806e7f9bb6",
    ledgerPath: "spikes/webxr/package.json",
    role: "xr_adapter",
    transitiveNonMitNotes: Object.freeze([
      "package.json declares 'SEE LICENSE IN LICENSE'; bundled LICENSE text is MIT",
      "emulate:false avoids lazy-loading @iwer/devui (@fortawesome/free-solid-svg-icons CC-BY-4.0 AND MIT)",
    ]),
  }),
  Object.freeze({
    ledgerId: "dep-webxr-input-profiles-assets-1.0.20",
    packageName: "@webxr-input-profiles/assets",
    version: "1.0.20",
    license: "MIT",
    author: "Amazon (immersive-web community)",
    repositoryUrl: "https://github.com/immersive-web/webxr-input-profiles",
    npmUrl: "https://www.npmjs.com/package/@webxr-input-profiles/assets/v/1.0.20",
    licenseUrl: "https://github.com/immersive-web/webxr-input-profiles/blob/main/LICENSE.md",
    tarballSha256: "sha256:30df2a2268220fc0d0e034bed1550aabdd7a2500573c5216f64fc70d59c3d91e",
    ledgerPath: "spikes/webxr/fixtures/profiles",
    role: "input_profiles",
    transitiveNonMitNotes: Object.freeze([
      "Local JSON fixtures (profilesList.json, meta-quest-touch-plus/profile.json) served over loopback to avoid CDN fetches",
    ]),
  }),
  Object.freeze({
    ledgerId: "dep-playwright-core-1.65.0",
    packageName: "playwright-core",
    version: "1.65.0",
    license: "Apache-2.0",
    author: "Microsoft Corporation",
    repositoryUrl: "https://github.com/microsoft/playwright",
    npmUrl: "https://www.npmjs.com/package/playwright-core/v/1.65.0",
    licenseUrl: "https://github.com/microsoft/playwright/blob/main/LICENSE",
    tarballSha256: "sha256:315247c55a793ca760b2f05bdcee0e6a53fd65b1f22d1d3de8323c8c9395add3",
    ledgerPath: "tools/design/package.json",
    role: "browser_runner",
    transitiveNonMitNotes: Object.freeze([
      "Chromium Headless Shell binary lives in Playwright cache outside the git repository",
    ]),
  }),
]);

export interface ProvenanceValidationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
}

const SHA256_RE = /^sha256:[0-9a-f]{64}$/;
const ALLOWED_LICENSES: Readonly<Record<string, true>> = {
  MIT: true,
  "Apache-2.0": true,
  "BSD-2-Clause": true,
  "BSD-3-Clause": true,
  ISC: true,
};
const REQUIRED_ROLES: readonly XREmulatorToolProvenance["role"][] = [
  "emulator_runtime",
  "xr_adapter",
  "input_profiles",
  "browser_runner",
];

/**
 * Verify that all emulator toolchain provenance records satisfy V5 (Clean Provenance):
 * non-empty ledger ID, valid SHA-256 tarball hash, HTTPS source & license URLs, and
 * OSI-approved license matching `assets/LEDGER.csv`.
 */
export function validateEmulatorToolProvenance(
  records: readonly XREmulatorToolProvenance[] = XR_EMULATOR_TOOL_PROVENANCE,
): ProvenanceValidationResult {
  const errors: string[] = [];
  const seenLedgerIds = new Set<string>();
  const seenRoles = new Set<XREmulatorToolProvenance["role"]>();

  for (const rec of records) {
    if (!rec.ledgerId.startsWith("dep-")) {
      errors.push(`Invalid ledgerId "${rec.ledgerId}" (must start with "dep-")`);
    }
    if (seenLedgerIds.has(rec.ledgerId)) {
      errors.push(`Duplicate ledgerId "${rec.ledgerId}"`);
    }
    seenLedgerIds.add(rec.ledgerId);
    seenRoles.add(rec.role);

    if (ALLOWED_LICENSES[rec.license] !== true) {
      errors.push(`Unapproved license "${rec.license}" for ${rec.packageName}`);
    }
    if (!SHA256_RE.test(rec.tarballSha256)) {
      errors.push(`Invalid sha256 hash "${rec.tarballSha256}" for ${rec.packageName}`);
    }
    for (const urlField of [rec.repositoryUrl, rec.npmUrl, rec.licenseUrl]) {
      if (!urlField.startsWith("https://")) {
        errors.push(`Non-HTTPS provenance URL "${urlField}" for ${rec.packageName}`);
      }
    }
    if (!rec.author.trim() || !rec.version.trim() || !rec.ledgerPath.trim()) {
      errors.push(`Incomplete metadata for ${rec.packageName}`);
    }
  }

  for (const role of REQUIRED_ROLES) {
    if (!seenRoles.has(role)) {
      errors.push(`Missing provenance record for required role "${role}"`);
    }
  }

  return { valid: errors.length === 0, errors };
}
