export {
  AXIAL_FLEXIBLE_SNAP_KINDS,
  checkJointKindCompatibility,
  checkSnapKindCompatibility,
  createAxisMisalignedRejection,
  createBelowGroundRejection,
  createClosedLoopRejection,
  createDistanceRejection,
  createMissingSnapRejection,
  createOccupiedSnapRejection,
  createOverlapRejection,
  createSelfSnapRejection,
  DEFAULT_SNAP_MATCH_CONFIG,
  formatDegreesKo,
  formatMetresKo,
  jointKindLabelKo,
  OPPOSED_ONLY_SNAP_KINDS,
  resolveSnapFacingRule,
  suggestJointKindForSnapPair,
  type SnapFacing,
  type SnapFacingRule,
  type SnapMatchConfig,
  type SnapRejection,
  type SnapRejectionCode,
} from "./rules.ts";

export {
  areBodiesSeparated,
  bodySupport,
  buildInstanceWorldBodies,
  buildPartWorldBodies,
  doBodySetsOverlap,
  lowestWorldZ,
  type ConvexBody,
} from "./geometry.ts";

export {
  computeAlignedSnapPose,
  computeClosestSnapRollRad,
  evaluateAxisAlignment,
  evaluateInstanceWorldSnapFrames,
  evaluateLocalSnapFrame,
  evaluatePartWorldSnapFrames,
  evaluateWorldSnapFrame,
  QUAT_RX_PI,
  wrapAngleRad,
  type AlignedSnapPose,
  type AxisAlignmentEvaluation,
  type LocalSnapFrame,
  type WorldSnapFrame,
} from "./alignment.ts";

export {
  buildOccupiedSnapMap,
  collectConnectedInstances,
  findSnapCandidates,
  validateSnapPair,
  type MovingPartInput,
  type SnapCandidate,
  type SnapPairValidationResult,
  type SnapSearchOptions,
  type SnapSearchResult,
} from "./matcher.ts";

export {
  buildAddJointCommand,
  buildJointAxis,
  buildSnapMoveAndJoinCommand,
  buildSnapPlacePartCommand,
  createComputedSnapPoseProvenance,
  DEFAULT_SNAP_SOURCE_REF_PREFIX,
  nextUniqueJointId,
  type SnapCommitResult,
  type SnapJointOptions,
} from "./commands.ts";

export {
  commitSnapPreview,
  createInitialSnapPreviewState,
  evaluateSnapPreview,
  SnapController,
  type SnapCommitOutcome,
  type SnapControllerOptions,
  type SnapPreviewState,
  type SnapSessionStatus,
} from "./session.ts";

export {
  SnapOverlay,
  type SnapOverlayProps,
} from "./SnapOverlay.tsx";
