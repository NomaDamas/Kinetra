/**
 * Barrel entrypoint for the Actuator & Control Schedule Inspector (`B-06d`, issue #118).
 *
 * Re-exports the `ActuatorInspector` React panel alongside the actuator inspector domain contract,
 * view-model builders, curve & schedule validators, and protocol command factories.
 */

export {
  ACTUATOR_KIND_LABELS,
  DRAFT_SCHEDULE_NOTE,
  FORBIDDEN_ACTUATOR_INSPECTOR_TERMS,
  MOTOR_MODEL_NOTE,
  OUT_OF_CATALOG_MODIFIER,
  OUT_OF_CATALOG_THRUST_NOTE,
  SCHEDULE_ID_PATTERN,
  THRUSTER_CATALOG_RANGE_N,
  THRUSTER_MODEL_NOTE,
  buildActuatorViewModel,
  buildActuatorViewModelFromProject,
  commandFractionToPercent,
  createAcceptDraftScheduleCommands,
  createAddScheduleEntryCommand,
  createRemoveScheduleEntryCommand,
  createReplaceScheduleEntryCommand,
  createSetSupplyFractionCommand,
  createSetThrusterRatedThrustCommand,
  createUpdateActuatorCurveCommand,
  estimateIntervalPropellantKg,
  evaluateCurveAt,
  formatActuatorNumber,
  formatActuatorUnit,
  formatThrustDisplay,
  generateScheduleEntryId,
  isThrustOutOfCatalog,
  percentToCommandFraction,
  validateCurvePointsInput,
  validateRatedThrustInput,
  validateScheduleEntryInput,
  validateSupplyFractionInput,
  type ActuatorAttachmentViewModel,
  type ActuatorCurveViewModel,
  type ActuatorSpecMetricViewModel,
  type ActuatorSupplyViewModel,
  type ActuatorValueEvidence,
  type ActuatorViewModel,
  type AgentScheduleDraft,
  type BuildActuatorViewModelInput,
  type CurveEditValidationResult,
  type RatedThrustValidationResult,
  type ScheduleEntryValidationResult,
  type ScheduleEntryViewModel,
  type SupplyFractionValidationResult,
} from "./actuator-contract.ts";

export {
  ActuatorInspector,
  type ActuatorAccordionSection,
  type ActuatorInspectorProps,
} from "./ActuatorInspector.tsx";
