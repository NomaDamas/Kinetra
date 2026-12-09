/**
 * Barrel entrypoint for the Joint Inspector (`B-06c`, issue #117).
 *
 * Re-exports the `JointInspector` React panel alongside the joint inspector domain contract,
 * view-model builders, validators, and `ReplaceJoint` command factories.
 */

export {
  BREAK_THRESHOLD_DISCLAIMER,
  BREAK_THRESHOLD_MODEL_LABEL,
  DEFAULT_JOINT_AXIS_VECTOR,
  FORBIDDEN_JOINT_INSPECTOR_TERMS,
  JOINT_AXIS_FRAME_PREFIX,
  JOINT_AXIS_NORM_TOLERANCE,
  JOINT_KIND_LABELS,
  JOINT_KIND_OPTIONS,
  buildJointViewModel,
  buildJointViewModelFromProject,
  createClearBreakThresholdCommand,
  createClearJointLimitsCommand,
  createResetJointAxisCommand,
  createSetBreakThresholdCommand,
  createSetJointAxisCommand,
  createSetJointKindCommand,
  createSetJointLimitsCommand,
  degToRad,
  formatAngularSpeedRadPerS,
  formatJointLimitValue,
  formatJointLimitsRange,
  formatJointNumber,
  jointLimitDisplayUnit,
  radToDeg,
  validateBreakThresholdInputN,
  validateJointAxisInput,
  validateJointKindChange,
  validateJointLimitsInput,
  type ActuatorMetricViewModel,
  type AngleDisplayUnit,
  type BreakThresholdValidationResult,
  type BuildJointViewModelInput,
  type JointActuatorLimitsViewModel,
  type JointAxisValidationResult,
  type JointAxisViewModel,
  type JointBodyEndpointViewModel,
  type JointBreakThresholdViewModel,
  type JointKindChangeValidationResult,
  type JointLimitsValidationResult,
  type JointLimitsViewModel,
  type JointValueEvidence,
  type JointViewModel,
} from "./joint-contract.ts";

export {
  JointInspector,
  type JointAccordionSection,
  type JointInspectorProps,
} from "./JointInspector.tsx";
