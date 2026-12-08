import {
  OPENXR_ADAPTER_DEFAULT_PROVENANCE,
  OPENXR_INTERACTION_PROFILES,
  type OpenXRActionBindingPath,
  type OpenXRActionDescriptor,
  type OpenXRActionGroup,
  type OpenXRActionMapDescriptor,
  type OpenXRInteractionProfile,
  type OpenXRReferenceSpace,
  type OpenXRSemanticAction,
} from "./contract.ts";

/**
 * OpenXR 1.0/1.1 Action-Map Descriptor for Kinetra Studio (`GD-04`, Issue #252).
 *
 * Maps Khronos OpenXR interaction profiles (Meta/Oculus Touch, Touch Pro, Valve Index,
 * HTC Vive, KHR Simple Controller, and EXT Hand Interaction) onto Kinetra's canonical
 * XR interaction grammar (`grab`, `rotate`, `menu`, `voice`, `pose`, `haptic`).
 *
 * Design invariants (`docs/architecture/client-adapter.md` G2, I1, I2):
 * - All bindings target standard OpenXR paths (`/user/hand/{left,right}/input/...` or `/output/...`).
 * - Every action declares its canonical Core target so WebXR and OpenXR emit the exact same
 *   Core Hub `Command` (`move_instance`, `CommandBatch`, `undo`, `redo`, etc.) with `origin: "xr"`.
 */

export const OPENXR_ACTION_SET_NAME = "kinetra_assembly" as const;
export const OPENXR_ACTION_SET_LOCALIZED_NAME = "Kinetra Assembly" as const;
export const OPENXR_HAND_SUBACTION_PATHS = Object.freeze([
  "/user/hand/left",
  "/user/hand/right",
] as const);

const OPENXR_BINDING_PATH_RE = /^\/user\/hand\/(left|right)\/(input|output)\/[a-z0-9_/]+$/;

const REQUIRED_ACTION_GROUPS: readonly OpenXRActionGroup[] = ["grab", "rotate", "menu"];

function createBinding(
  profile: OpenXRInteractionProfile,
  hand: "left" | "right" | "both",
  path: string,
): OpenXRActionBindingPath {
  return Object.freeze({ profile, hand, path });
}

export const DEFAULT_OPENXR_ACTIONS: readonly OpenXRActionDescriptor[] = Object.freeze([
  Object.freeze({
    id: "grab_grip",
    openxrName: "grab_grip",
    localizedName: "Grab (Grip Squeeze)",
    group: "grab",
    valueType: "float",
    subactionPaths: OPENXR_HAND_SUBACTION_PATHS,
    coreTarget: "move_instance",
    bindings: Object.freeze([
      createBinding("/interaction_profiles/oculus/touch_controller", "left", "/user/hand/left/input/squeeze/value"),
      createBinding("/interaction_profiles/oculus/touch_controller", "right", "/user/hand/right/input/squeeze/value"),
      createBinding("/interaction_profiles/meta/touch_pro_controller", "left", "/user/hand/left/input/squeeze/value"),
      createBinding("/interaction_profiles/meta/touch_pro_controller", "right", "/user/hand/right/input/squeeze/value"),
      createBinding("/interaction_profiles/valve/index_controller", "left", "/user/hand/left/input/squeeze/value"),
      createBinding("/interaction_profiles/valve/index_controller", "right", "/user/hand/right/input/squeeze/value"),
      createBinding("/interaction_profiles/htc/vive_controller", "left", "/user/hand/left/input/squeeze/click"),
      createBinding("/interaction_profiles/htc/vive_controller", "right", "/user/hand/right/input/squeeze/click"),
      createBinding("/interaction_profiles/khr/simple_controller", "left", "/user/hand/left/input/select/click"),
      createBinding("/interaction_profiles/khr/simple_controller", "right", "/user/hand/right/input/select/click"),
      createBinding("/interaction_profiles/ext/hand_interaction_ext", "left", "/user/hand/left/input/grasp_ext/value"),
      createBinding("/interaction_profiles/ext/hand_interaction_ext", "right", "/user/hand/right/input/grasp_ext/value"),
    ]),
  }),
  Object.freeze({
    id: "grab_trigger",
    openxrName: "grab_trigger",
    localizedName: "Grab / Pinch (Primary Trigger)",
    group: "grab",
    valueType: "float",
    subactionPaths: OPENXR_HAND_SUBACTION_PATHS,
    coreTarget: "snap_joint_batch",
    bindings: Object.freeze([
      createBinding("/interaction_profiles/oculus/touch_controller", "left", "/user/hand/left/input/trigger/value"),
      createBinding("/interaction_profiles/oculus/touch_controller", "right", "/user/hand/right/input/trigger/value"),
      createBinding("/interaction_profiles/meta/touch_pro_controller", "left", "/user/hand/left/input/trigger/value"),
      createBinding("/interaction_profiles/meta/touch_pro_controller", "right", "/user/hand/right/input/trigger/value"),
      createBinding("/interaction_profiles/valve/index_controller", "left", "/user/hand/left/input/trigger/value"),
      createBinding("/interaction_profiles/valve/index_controller", "right", "/user/hand/right/input/trigger/value"),
      createBinding("/interaction_profiles/htc/vive_controller", "left", "/user/hand/left/input/trigger/value"),
      createBinding("/interaction_profiles/htc/vive_controller", "right", "/user/hand/right/input/trigger/value"),
      createBinding("/interaction_profiles/khr/simple_controller", "left", "/user/hand/left/input/select/click"),
      createBinding("/interaction_profiles/khr/simple_controller", "right", "/user/hand/right/input/select/click"),
      createBinding("/interaction_profiles/ext/hand_interaction_ext", "left", "/user/hand/left/input/pinch_ext/value"),
      createBinding("/interaction_profiles/ext/hand_interaction_ext", "right", "/user/hand/right/input/pinch_ext/value"),
    ]),
  }),
  Object.freeze({
    id: "rotate_twist",
    openxrName: "rotate_twist",
    localizedName: "Rotate (Thumbstick / Wrist Axis)",
    group: "rotate",
    valueType: "vector2",
    subactionPaths: OPENXR_HAND_SUBACTION_PATHS,
    coreTarget: "move_instance",
    bindings: Object.freeze([
      createBinding("/interaction_profiles/oculus/touch_controller", "left", "/user/hand/left/input/thumbstick"),
      createBinding("/interaction_profiles/oculus/touch_controller", "right", "/user/hand/right/input/thumbstick"),
      createBinding("/interaction_profiles/meta/touch_pro_controller", "left", "/user/hand/left/input/thumbstick"),
      createBinding("/interaction_profiles/meta/touch_pro_controller", "right", "/user/hand/right/input/thumbstick"),
      createBinding("/interaction_profiles/valve/index_controller", "left", "/user/hand/left/input/thumbstick"),
      createBinding("/interaction_profiles/valve/index_controller", "right", "/user/hand/right/input/thumbstick"),
      createBinding("/interaction_profiles/htc/vive_controller", "left", "/user/hand/left/input/trackpad"),
      createBinding("/interaction_profiles/htc/vive_controller", "right", "/user/hand/right/input/trackpad"),
    ]),
  }),
  Object.freeze({
    id: "rotate_snap_toggle",
    openxrName: "rotate_snap_toggle",
    localizedName: "Toggle Angle Snap (15/45/90 deg)",
    group: "rotate",
    valueType: "boolean",
    subactionPaths: OPENXR_HAND_SUBACTION_PATHS,
    coreTarget: "rotate_snap_step",
    bindings: Object.freeze([
      createBinding("/interaction_profiles/oculus/touch_controller", "right", "/user/hand/right/input/thumbstick/click"),
      createBinding("/interaction_profiles/meta/touch_pro_controller", "right", "/user/hand/right/input/thumbstick/click"),
      createBinding("/interaction_profiles/valve/index_controller", "right", "/user/hand/right/input/thumbstick/click"),
      createBinding("/interaction_profiles/htc/vive_controller", "right", "/user/hand/right/input/trackpad/click"),
    ]),
  }),
  Object.freeze({
    id: "menu_toggle",
    openxrName: "menu_toggle",
    localizedName: "Toggle XR Action Menu",
    group: "menu",
    valueType: "boolean",
    subactionPaths: Object.freeze(["/user/hand/left"] as const),
    coreTarget: "menu_visibility",
    bindings: Object.freeze([
      createBinding("/interaction_profiles/oculus/touch_controller", "left", "/user/hand/left/input/menu/click"),
      createBinding("/interaction_profiles/meta/touch_pro_controller", "left", "/user/hand/left/input/menu/click"),
      createBinding("/interaction_profiles/valve/index_controller", "left", "/user/hand/left/input/system/click"),
      createBinding("/interaction_profiles/htc/vive_controller", "left", "/user/hand/left/input/menu/click"),
      createBinding("/interaction_profiles/khr/simple_controller", "left", "/user/hand/left/input/menu/click"),
    ]),
  }),
  Object.freeze({
    id: "menu_duplicate",
    openxrName: "menu_duplicate",
    localizedName: "Duplicate Selected Instance",
    group: "menu",
    valueType: "boolean",
    subactionPaths: Object.freeze(["/user/hand/right"] as const),
    coreTarget: "duplicate",
    bindings: Object.freeze([
      createBinding("/interaction_profiles/oculus/touch_controller", "right", "/user/hand/right/input/a/click"),
      createBinding("/interaction_profiles/meta/touch_pro_controller", "right", "/user/hand/right/input/a/click"),
      createBinding("/interaction_profiles/valve/index_controller", "right", "/user/hand/right/input/a/click"),
    ]),
  }),
  Object.freeze({
    id: "menu_delete",
    openxrName: "menu_delete",
    localizedName: "Delete Selected Instance",
    group: "menu",
    valueType: "boolean",
    subactionPaths: Object.freeze(["/user/hand/right"] as const),
    coreTarget: "delete",
    bindings: Object.freeze([
      createBinding("/interaction_profiles/oculus/touch_controller", "right", "/user/hand/right/input/b/click"),
      createBinding("/interaction_profiles/meta/touch_pro_controller", "right", "/user/hand/right/input/b/click"),
      createBinding("/interaction_profiles/valve/index_controller", "right", "/user/hand/right/input/b/click"),
    ]),
  }),
  Object.freeze({
    id: "menu_undo",
    openxrName: "menu_undo",
    localizedName: "Undo Last Command",
    group: "menu",
    valueType: "boolean",
    subactionPaths: Object.freeze(["/user/hand/left"] as const),
    coreTarget: "undo",
    bindings: Object.freeze([
      createBinding("/interaction_profiles/oculus/touch_controller", "left", "/user/hand/left/input/x/click"),
      createBinding("/interaction_profiles/meta/touch_pro_controller", "left", "/user/hand/left/input/x/click"),
      createBinding("/interaction_profiles/valve/index_controller", "left", "/user/hand/left/input/a/click"),
    ]),
  }),
  Object.freeze({
    id: "menu_redo",
    openxrName: "menu_redo",
    localizedName: "Redo Command",
    group: "menu",
    valueType: "boolean",
    subactionPaths: Object.freeze(["/user/hand/left"] as const),
    coreTarget: "redo",
    bindings: Object.freeze([
      createBinding("/interaction_profiles/oculus/touch_controller", "left", "/user/hand/left/input/y/click"),
      createBinding("/interaction_profiles/meta/touch_pro_controller", "left", "/user/hand/left/input/y/click"),
      createBinding("/interaction_profiles/valve/index_controller", "left", "/user/hand/left/input/b/click"),
    ]),
  }),
  Object.freeze({
    id: "voice_push_to_talk",
    openxrName: "voice_push_to_talk",
    localizedName: "Voice Push-to-Talk",
    group: "voice",
    valueType: "boolean",
    subactionPaths: Object.freeze(["/user/hand/left"] as const),
    coreTarget: "voice_transcribe",
    bindings: Object.freeze([
      createBinding("/interaction_profiles/oculus/touch_controller", "left", "/user/hand/left/input/thumbstick/click"),
      createBinding("/interaction_profiles/meta/touch_pro_controller", "left", "/user/hand/left/input/thumbstick/click"),
      createBinding("/interaction_profiles/valve/index_controller", "left", "/user/hand/left/input/thumbstick/click"),
      createBinding("/interaction_profiles/htc/vive_controller", "left", "/user/hand/left/input/trackpad/click"),
    ]),
  }),
  Object.freeze({
    id: "grip_pose",
    openxrName: "grip_pose",
    localizedName: "Hand Grip Pose",
    group: "pose",
    valueType: "pose",
    subactionPaths: OPENXR_HAND_SUBACTION_PATHS,
    coreTarget: "pose_tracking",
    bindings: Object.freeze([
      createBinding("/interaction_profiles/oculus/touch_controller", "left", "/user/hand/left/input/grip/pose"),
      createBinding("/interaction_profiles/oculus/touch_controller", "right", "/user/hand/right/input/grip/pose"),
      createBinding("/interaction_profiles/meta/touch_pro_controller", "left", "/user/hand/left/input/grip/pose"),
      createBinding("/interaction_profiles/meta/touch_pro_controller", "right", "/user/hand/right/input/grip/pose"),
      createBinding("/interaction_profiles/valve/index_controller", "left", "/user/hand/left/input/grip/pose"),
      createBinding("/interaction_profiles/valve/index_controller", "right", "/user/hand/right/input/grip/pose"),
      createBinding("/interaction_profiles/htc/vive_controller", "left", "/user/hand/left/input/grip/pose"),
      createBinding("/interaction_profiles/htc/vive_controller", "right", "/user/hand/right/input/grip/pose"),
      createBinding("/interaction_profiles/khr/simple_controller", "left", "/user/hand/left/input/grip/pose"),
      createBinding("/interaction_profiles/khr/simple_controller", "right", "/user/hand/right/input/grip/pose"),
      createBinding("/interaction_profiles/ext/hand_interaction_ext", "left", "/user/hand/left/input/grip/pose"),
      createBinding("/interaction_profiles/ext/hand_interaction_ext", "right", "/user/hand/right/input/grip/pose"),
    ]),
  }),
  Object.freeze({
    id: "aim_pose",
    openxrName: "aim_pose",
    localizedName: "Hand Aim Ray Pose",
    group: "pose",
    valueType: "pose",
    subactionPaths: OPENXR_HAND_SUBACTION_PATHS,
    coreTarget: "pose_tracking",
    bindings: Object.freeze([
      createBinding("/interaction_profiles/oculus/touch_controller", "left", "/user/hand/left/input/aim/pose"),
      createBinding("/interaction_profiles/oculus/touch_controller", "right", "/user/hand/right/input/aim/pose"),
      createBinding("/interaction_profiles/meta/touch_pro_controller", "left", "/user/hand/left/input/aim/pose"),
      createBinding("/interaction_profiles/meta/touch_pro_controller", "right", "/user/hand/right/input/aim/pose"),
      createBinding("/interaction_profiles/valve/index_controller", "left", "/user/hand/left/input/aim/pose"),
      createBinding("/interaction_profiles/valve/index_controller", "right", "/user/hand/right/input/aim/pose"),
      createBinding("/interaction_profiles/htc/vive_controller", "left", "/user/hand/left/input/aim/pose"),
      createBinding("/interaction_profiles/htc/vive_controller", "right", "/user/hand/right/input/aim/pose"),
      createBinding("/interaction_profiles/khr/simple_controller", "left", "/user/hand/left/input/aim/pose"),
      createBinding("/interaction_profiles/khr/simple_controller", "right", "/user/hand/right/input/aim/pose"),
      createBinding("/interaction_profiles/ext/hand_interaction_ext", "left", "/user/hand/left/input/aim/pose"),
      createBinding("/interaction_profiles/ext/hand_interaction_ext", "right", "/user/hand/right/input/aim/pose"),
    ]),
  }),
  Object.freeze({
    id: "haptic_pulse",
    openxrName: "haptic_pulse",
    localizedName: "Snap & Grab Haptic Feedback",
    group: "haptic",
    valueType: "haptic",
    subactionPaths: OPENXR_HAND_SUBACTION_PATHS,
    coreTarget: "haptic_feedback",
    bindings: Object.freeze([
      createBinding("/interaction_profiles/oculus/touch_controller", "left", "/user/hand/left/output/haptic"),
      createBinding("/interaction_profiles/oculus/touch_controller", "right", "/user/hand/right/output/haptic"),
      createBinding("/interaction_profiles/meta/touch_pro_controller", "left", "/user/hand/left/output/haptic"),
      createBinding("/interaction_profiles/meta/touch_pro_controller", "right", "/user/hand/right/output/haptic"),
      createBinding("/interaction_profiles/valve/index_controller", "left", "/user/hand/left/output/haptic"),
      createBinding("/interaction_profiles/valve/index_controller", "right", "/user/hand/right/output/haptic"),
      createBinding("/interaction_profiles/htc/vive_controller", "left", "/user/hand/left/output/haptic"),
      createBinding("/interaction_profiles/htc/vive_controller", "right", "/user/hand/right/output/haptic"),
      createBinding("/interaction_profiles/khr/simple_controller", "left", "/user/hand/left/output/haptic"),
      createBinding("/interaction_profiles/khr/simple_controller", "right", "/user/hand/right/output/haptic"),
    ]),
  }),
]);

export function createDefaultOpenXRActionMap(options?: {
  readonly referenceSpace?: OpenXRReferenceSpace;
  readonly priority?: number;
}): OpenXRActionMapDescriptor {
  return Object.freeze({
    schemaVersion: "1.0.0",
    actionSetName: OPENXR_ACTION_SET_NAME,
    localizedActionSetName: OPENXR_ACTION_SET_LOCALIZED_NAME,
    priority: options?.priority ?? 0,
    referenceSpace: options?.referenceSpace ?? "STAGE",
    supportedProfiles: OPENXR_INTERACTION_PROFILES,
    actions: DEFAULT_OPENXR_ACTIONS,
    provenance: OPENXR_ADAPTER_DEFAULT_PROVENANCE,
  });
}

export interface OpenXRActionMapValidationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
}

export function validateOpenXRActionMap(
  actionMap: OpenXRActionMapDescriptor,
): OpenXRActionMapValidationResult {
  const errors: string[] = [];

  if (!/^[a-z0-9_]+$/.test(actionMap.actionSetName)) {
    errors.push(`Invalid OpenXR actionSetName "${actionMap.actionSetName}"`);
  }
  if (!Number.isInteger(actionMap.priority) || actionMap.priority < 0) {
    errors.push(`Action set priority must be a non-negative integer, got ${actionMap.priority}`);
  }

  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  const coveredGroups = new Set<OpenXRActionGroup>();

  for (const action of actionMap.actions) {
    if (seenIds.has(action.id)) {
      errors.push(`Duplicate semantic action id "${action.id}"`);
    }
    seenIds.add(action.id);

    if (seenNames.has(action.openxrName)) {
      errors.push(`Duplicate OpenXR action name "${action.openxrName}"`);
    }
    seenNames.add(action.openxrName);

    if (!/^[a-z0-9_]+$/.test(action.openxrName)) {
      errors.push(`Invalid OpenXR action name "${action.openxrName}"`);
    }
    if (action.subactionPaths.length === 0) {
      errors.push(`Action "${action.id}" must declare at least one subaction path`);
    }
    if (action.bindings.length === 0) {
      errors.push(`Action "${action.id}" must declare at least one interaction profile binding`);
    }

    for (const binding of action.bindings) {
      if (!OPENXR_BINDING_PATH_RE.test(binding.path)) {
        errors.push(`Action "${action.id}" has invalid OpenXR binding path "${binding.path}"`);
      }
      if (action.valueType === "haptic" && !binding.path.includes("/output/")) {
        errors.push(`Haptic action "${action.id}" must bind to an /output/ path, got "${binding.path}"`);
      }
      if (action.valueType !== "haptic" && !binding.path.includes("/input/")) {
        errors.push(`Input action "${action.id}" must bind to an /input/ path, got "${binding.path}"`);
      }
    }

    coveredGroups.add(action.group);
  }

  for (const requiredGroup of REQUIRED_ACTION_GROUPS) {
    if (!coveredGroups.has(requiredGroup)) {
      errors.push(`Action map is missing required group "${requiredGroup}"`);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

export function findOpenXRAction(
  actionMap: OpenXRActionMapDescriptor,
  id: OpenXRSemanticAction,
): OpenXRActionDescriptor | null {
  return actionMap.actions.find((action) => action.id === id) ?? null;
}

export function getOpenXRProfileBindings(
  actionMap: OpenXRActionMapDescriptor,
  profile: OpenXRInteractionProfile,
): readonly {
  readonly actionId: OpenXRSemanticAction;
  readonly openxrName: string;
  readonly group: OpenXRActionGroup;
  readonly path: string;
}[] {
  const result: {
    readonly actionId: OpenXRSemanticAction;
    readonly openxrName: string;
    readonly group: OpenXRActionGroup;
    readonly path: string;
  }[] = [];

  for (const action of actionMap.actions) {
    for (const binding of action.bindings) {
      if (binding.profile === profile) {
        result.push({
          actionId: action.id,
          openxrName: action.openxrName,
          group: action.group,
          path: binding.path,
        });
      }
    }
  }
  return result;
}

export interface OpenXRRuntimeProfileSuggestion {
  readonly interactionProfile: OpenXRInteractionProfile;
  readonly suggestedBindings: readonly {
    readonly action: string;
    readonly binding: string;
  }[];
}

/**
 * Group an `OpenXRActionMapDescriptor` into Khronos `xrSuggestInteractionProfileBindings`
 * payloads (one per interaction profile, referencing `<actionSet>/<openxrName>`).
 */
export function buildOpenXRInteractionProfileSuggestions(
  actionMap: OpenXRActionMapDescriptor,
): readonly OpenXRRuntimeProfileSuggestion[] {
  const suggestions: OpenXRRuntimeProfileSuggestion[] = [];

  for (const profile of actionMap.supportedProfiles) {
    const bindings = getOpenXRProfileBindings(actionMap, profile).map((entry) => ({
      action: `${actionMap.actionSetName}/${entry.openxrName}`,
      binding: entry.path,
    }));
    if (bindings.length > 0) {
      suggestions.push({
        interactionProfile: profile,
        suggestedBindings: bindings,
      });
    }
  }

  return suggestions;
}
