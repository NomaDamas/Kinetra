export {
  computeInstanceMassKg,
  computePartNetVolumeM3,
  computeProjectMassSummary,
  selectSubassembly,
  type InstanceMassBreakdown,
  type SelectSubassemblyOptions,
  type SubassemblyBoundaryJoint,
  type SubassemblyClosureMode,
  type SubassemblyMassSummary,
  type SubassemblySelection,
} from "./closure.ts";

export {
  allocateDeterministicNameKey,
  DEFAULT_SUBASSEMBLY_SOURCE_REF,
  planDuplicateSubtree,
  SubassemblyController,
  type DuplicateSubtreeOptions,
  type DuplicateSubtreeResult,
  type RigidTransform3D,
  type SubassemblyAttachSpec,
  type SubassemblyControllerOptions,
} from "./clone.ts";
