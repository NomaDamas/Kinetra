import {
  XR_ALL_VERIFICATION_TRANSPORTS,
  XR_CHECK_CATEGORIES,
  XR_CHECK_STATUSES,
  XR_HARDWARE_RUN_MODES,
  XR_HEADSET_MODELS,
  XR_INPUT_MODES,
  XR_ISSUE_SEVERITIES,
  XR_OVERALL_HARDWARE_STATUSES,
  XR_REQUIRED_HARDWARE_TARGETS,
  XR_VERIFICATION_CHECK_IDS,
  XR_VERIFICATION_SCHEMA_VERSION,
  XR_VERIFICATION_UNVERIFIED_TAG,
  type XRCheckCategory,
  type XRCheckStatus,
  type XRHardwareRunMode,
  type XRHardwareVerificationEvidence,
  type XRHeadsetModelId,
  type XRIssueSeverity,
  type XROverallHardwareStatus,
  type XRVerificationCheckId,
  type XRVerificationCheckRecord,
  type XRVerificationCheckSpec,
  type XRVerificationInputMode,
  type XRVerificationSummary,
  type XRVerificationTransport,
  type XRVerificationValidationIssue,
  type XRVerificationValidationResult,
} from "./contract.ts";

/**
 * Canonical XR-07 Physical Headset Verification Matrix, Template Builder & Validator.
 *
 * Implements the executable contract backing `docs/process/xr-hardware-verification.md`
 * and `apps/studio/src/xr/verification/evidence.schema.json`.
 */

const CAPTURE_ID_RE = /^[A-Za-z0-9._-]{3,80}$/;
const GIT_SHA_RE = /^[0-9a-f]{7,40}$/;
const SHA256_RE = /^(sha256:)?[0-9a-f]{64}$/;

const VALID_TLS_MODES: Readonly<Record<string, true>> = {
  "mkcert-lan-ca": true,
  "trusted-tunnel-tls": true,
  "adb-loopback-http": true,
  "self-signed-exception": true,
};

const VALID_MEASUREMENT_BADGES: Readonly<Record<string, true>> = {
  "measured-hardware": true,
  unverified: true,
  estimate: true,
};

const VALID_ARTIFACT_KINDS: Readonly<Record<string, true>> = {
  video: true,
  screenshot: true,
  "diagnostics-json": true,
  "console-log": true,
  "adb-logcat": true,
};

const VALID_ISSUE_IDS: Readonly<Record<string, true>> = {
  "XR-07": true,
  "XR-07a": true,
  "XR-07b": true,
};

function hasOwnKey(table: Readonly<Record<string, true>>, value: unknown): value is string {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(table, value);
}

export const XR_HEADSET_MODEL_DISPLAY_NAMES: Readonly<Record<XRHeadsetModelId, string>> = Object.freeze({
  "meta-quest-3": "Meta Quest 3",
  "meta-quest-pro": "Meta Quest Pro",
  "meta-quest-3s": "Meta Quest 3S",
  "apple-vision-pro": "Apple Vision Pro",
  "android-xr": "Android XR",
  other: "Other WebXR Headset",
});

/**
 * Ordered required check specifications for XR-07 physical hardware sign-off.
 * Every check links directly to the implemented Studio XR module and `docs/process/xr-hardware-verification.md`.
 */
const _XR_VERIFICATION_CHECK_SPECS: readonly XRVerificationCheckSpec[] = [
  Object.freeze({
    id: "conn_lan_https_secure_context",
    category: "connection",
    titleKo: "LAN HTTPS 보안 컨텍스트 및 WebXR API 노출 확인",
    moduleRef: "apps/studio/src/xr/headset/",
    requiredTransports: Object.freeze(["lan-https"] as const),
    requiredInputModes: Object.freeze(["hand-tracking", "tracked-controllers"] as const),
    acceptanceCriteriaKo:
      "mkcert 또는 신뢰 TLS 인증서로 LAN HTTPS 접속 시 window.isSecureContext === true, navigator.xr 존재, 혼합 콘텐츠 차단 없음",
    blockingForGo: true,
  }),
  Object.freeze({
    id: "conn_adb_reverse_loopback",
    category: "connection",
    titleKo: "USB adb reverse 루프백 접속 확인",
    moduleRef: "apps/studio/src/xr/headset/",
    requiredTransports: Object.freeze(["adb-reverse"] as const),
    requiredInputModes: Object.freeze(["hand-tracking", "tracked-controllers"] as const),
    acceptanceCriteriaKo:
      "adb reverse tcp:5173 tcp:5173 및 tcp:8799 tcp:8799 후 http://localhost:5173 에서 WebXR 보안 컨텍스트 및 Core Hub 연결 성공",
    blockingForGo: true,
  }),
  Object.freeze({
    id: "conn_core_hub_hello_sync",
    category: "connection",
    titleKo: "Core Hub WebSocket 핸드셰이크 및 데스크톱-헤드셋 실시간 동기화",
    moduleRef: "apps/studio/src/xr/sharedScene.ts",
    requiredTransports: Object.freeze(["lan-https", "adb-reverse"] as const),
    requiredInputModes: Object.freeze(["hand-tracking", "tracked-controllers"] as const),
    acceptanceCriteriaKo:
      "HeadsetConnectionPanel 진단에서 Studio·Core Hub(hello v1) reachable, 동일 프로젝트 개정 번호 표시 및 데스크톱↔헤드셋 편집 양방향 반영",
    blockingForGo: true,
  }),
  Object.freeze({
    id: "session_enter_exit_recovery",
    category: "session",
    titleKo: "immersive-vr 세션 진입·종료 및 데스크톱 복귀",
    moduleRef: "apps/studio/src/xr/sessionManager.ts",
    requiredTransports: Object.freeze(["lan-https", "adb-reverse"] as const),
    requiredInputModes: Object.freeze(["hand-tracking", "tracked-controllers"] as const),
    acceptanceCriteriaKo:
      "VR 들어가기 버튼으로 스테레오 몰입 세션 진입, 세션 종료 또는 헤드셋 벗기 시 오류 없이 데스크톱 뷰와 상태 복귀",
    blockingForGo: true,
  }),
  Object.freeze({
    id: "interaction_grab_direct_and_ray",
    category: "grab",
    titleKo: "부품 직접 잡기(근접) 및 레이 잡기(원거리) · 추적 끊김 롤백",
    moduleRef: "apps/studio/src/xr/grab/",
    requiredTransports: Object.freeze(["lan-https", "adb-reverse"] as const),
    requiredInputModes: Object.freeze(["hand-tracking", "tracked-controllers"] as const),
    acceptanceCriteriaKo:
      "손 핀치와 컨트롤러 그립 모두 직접·레이 잡기 성공, 이동 중 불필요한 커맨드 미발행, 놓을 때 origin:'xr' 단일 Publish 발행, 추적 끊김 시 원위치 복구",
    blockingForGo: true,
  }),
  Object.freeze({
    id: "interaction_move_workbench_scale",
    category: "move",
    titleKo: "작업대 배율(테이블탑↔1:1) 이동 및 SI 좌표 정합성",
    moduleRef: "apps/studio/src/xr/workbench/",
    requiredTransports: Object.freeze(["lan-https", "adb-reverse"] as const),
    requiredInputModes: Object.freeze(["hand-tracking", "tracked-controllers"] as const),
    acceptanceCriteriaKo:
      "테이블탑과 1:1 실물 배율 전환 및 작업대 이동 후 부품을 옮겨도 프로젝트 SI 치수·좌표(+Z-up)가 왜곡 없이 정확히 저장됨",
    blockingForGo: true,
  }),
  Object.freeze({
    id: "interaction_rotate_wrist_and_two_hand",
    category: "rotate",
    titleKo: "한 손 손목 비틀기·양손 회전 및 각도 스냅(15°/45°/90°)",
    moduleRef: "apps/studio/src/xr/rotate/",
    requiredTransports: Object.freeze(["lan-https", "adb-reverse"] as const),
    requiredInputModes: Object.freeze(["hand-tracking", "tracked-controllers"] as const),
    acceptanceCriteriaKo:
      "한 손 비틀기와 양손 회전이 자연스럽게 전환되고, 각도 스냅 적용 시 정확한 증분으로 단일 move_instance 발행",
    blockingForGo: true,
  }),
  Object.freeze({
    id: "interaction_snap_ghost_and_haptics",
    category: "snap",
    titleKo: "스냅 결합 고스트·한글 거부 사유·햅틱 피드백",
    moduleRef: "apps/studio/src/xr/snap-feedback/",
    requiredTransports: Object.freeze(["lan-https", "adb-reverse"] as const),
    requiredInputModes: Object.freeze(["hand-tracking", "tracked-controllers"] as const),
    acceptanceCriteriaKo:
      "호환 스냅 근접 시 반투명 고스트+체크 표시 및 놓기 시 원자적 CommandBatch(move+add_joint), 비호환 시 색 외 텍스트 사유와 경고 펄스, 놓기 시 0건 발행",
    blockingForGo: true,
  }),
  Object.freeze({
    id: "interaction_delete_confirm_and_undo",
    category: "delete",
    titleKo: "손목 메뉴/버튼 삭제 확인·복제·되돌리기/다시하기",
    moduleRef: "apps/studio/src/xr/actions/",
    requiredTransports: Object.freeze(["lan-https", "adb-reverse"] as const),
    requiredInputModes: Object.freeze(["hand-tracking", "tracked-controllers"] as const),
    acceptanceCriteriaKo:
      "삭제 시 확인 단계를 거친 뒤 고아 관절 정리 포함 단일 Publish, 되돌리기 한 번으로 삭제/결합 원복, 데스크톱과 동일 이력 공유",
    blockingForGo: true,
  }),
  Object.freeze({
    id: "interaction_voice_ptt_confirm_and_delete",
    category: "voice",
    titleKo: "누르고 말하기(PTT) → 로컬 STT → 공간 확인 → 에이전트/명령 실행",
    moduleRef: "apps/studio/src/xr/voice/",
    requiredTransports: Object.freeze(["lan-https", "adb-reverse"] as const),
    requiredInputModes: Object.freeze(["hand-tracking", "tracked-controllers"] as const),
    acceptanceCriteriaKo:
      "상시 청취 없이 PTT 녹음 → 인식문 공간 카드 표시 → 확인 전 무실행, 확인 후 명령 실행, 삭제 음성 명령은 2중 확인 필수, 모호 발화는 [확인 필요] 표시",
    blockingForGo: true,
  }),
  Object.freeze({
    id: "e2e_four_wheel_car_assembly_and_voice_edit",
    category: "assembly-e2e",
    titleKo: "통합 시연: 헤드셋 내 4륜차 조립 및 음성 수정 1건",
    moduleRef: "docs/plan/studio-plan.md (XR-07 / XR-07a)",
    requiredTransports: Object.freeze(["lan-https", "adb-reverse"] as const),
    requiredInputModes: Object.freeze(["hand-tracking", "tracked-controllers", "mixed"] as const),
    acceptanceCriteriaKo:
      "창업자가 실기 헤드셋에서 차체+바퀴 4개 조립(잡기·이동·회전·스냅)을 완료하고 음성으로 수정 1건을 실행, 전 과정 영상과 소요 시간 기록",
    blockingForGo: true,
  }),
  Object.freeze({
    id: "perf_frame_rate_and_comfort",
    category: "performance",
    titleKo: "실기 스테레오 프레임률·지연·손 추적 안정성 측정",
    moduleRef: "docs/decisions/engine.md (3.4절, 3.5절)",
    requiredTransports: Object.freeze(["lan-https", "adb-reverse"] as const),
    requiredInputModes: Object.freeze(["hand-tracking", "tracked-controllers", "mixed"] as const),
    acceptanceCriteriaKo:
      "실기 mean FPS, p50/p99 프레임 시간, 드롭 프레임, 손 추적 이탈 횟수, Core Hub 왕복 지연을 실측 기록(에뮬레이터 rAF 값 혼용 금지)",
    blockingForGo: true,
  }),
];

export const XR_VERIFICATION_CHECK_SPECS: readonly XRVerificationCheckSpec[] = Object.freeze(
  _XR_VERIFICATION_CHECK_SPECS,
);

export const XR_VERIFICATION_CHECK_SPEC_MAP: Readonly<
  Record<XRVerificationCheckId, XRVerificationCheckSpec>
> = Object.freeze(
  Object.fromEntries(XR_VERIFICATION_CHECK_SPECS.map((spec) => [spec.id, spec])) as Record<
    XRVerificationCheckId,
    XRVerificationCheckSpec
  >,
);

export interface CreateUnverifiedEvidenceOptions {
  readonly captureId: string;
  readonly modelId?: XRHeadsetModelId;
  readonly transport?: XRVerificationTransport;
  readonly issueId?: "XR-07" | "XR-07a" | "XR-07b";
  readonly issueNumber?: number;
  readonly hardwareMode?: XRHardwareRunMode;
  readonly gitCommitSha?: string | null;
  readonly operator?: string | null;
  readonly capturedAtIso?: string | null;
}

/**
 * Creates a clean, honest `[확인 필요]` evidence capture template pre-populated with all 12
 * required XR-07 checks and null measured hardware metrics (zero fabricated numbers).
 */
export function createUnverifiedHardwareEvidenceTemplate(
  options: CreateUnverifiedEvidenceOptions,
): XRHardwareVerificationEvidence {
  const modelId: XRHeadsetModelId = options.modelId ?? XR_REQUIRED_HARDWARE_TARGETS[0];
  const transport: XRVerificationTransport = options.transport ?? "lan-https";
  const hardwareMode: XRHardwareRunMode = options.hardwareMode ?? "physical-headset";
  const issueId = options.issueId ?? "XR-07";
  const issueNumber =
    options.issueNumber ?? (issueId === "XR-07a" ? 223 : issueId === "XR-07b" ? 224 : 222);

  const tlsMode =
    transport === "adb-reverse"
      ? "adb-loopback-http"
      : transport === "tunnel-https"
        ? "trusted-tunnel-tls"
        : "mkcert-lan-ca";

  const checks: XRVerificationCheckRecord[] = XR_VERIFICATION_CHECK_SPECS.map((spec) => ({
    id: spec.id,
    category: spec.category,
    titleKo: spec.titleKo,
    status: "unverified",
    statusTag: `${XR_VERIFICATION_UNVERIFIED_TAG} 실기 헤드셋 미측정 (A0-07 확보 대기)`,
    transportUsed: null,
    inputModeUsed: null,
    verifiedOnHardware: false,
    observedLatencyMs: null,
    observedFps: null,
    notes: `${XR_VERIFICATION_UNVERIFIED_TAG} ${spec.acceptanceCriteriaKo}`,
    blockerIssueNumber: 58,
    artifactRefs: [],
  }));

  return {
    schemaVersion: XR_VERIFICATION_SCHEMA_VERSION,
    issueId,
    issueNumber,
    captureId: options.captureId,
    capturedAtIso: options.capturedAtIso ?? null,
    operator: options.operator ?? null,
    hardwareMode,
    overallHardwareStatus: "unverified",
    honestyBannerKo:
      `${XR_VERIFICATION_UNVERIFIED_TAG} A0-07 실기 헤드셋 미확보 상태(docs/decisions/headset.md) — ` +
      "에뮬레이터 통과는 실기 검증을 대체하지 않으며, 모든 실기 항목과 수치는 헤드셋 확보 후 실측하여 채웁니다.",
    headset: {
      modelId,
      modelDisplayName: XR_HEADSET_MODEL_DISPLAY_NAMES[modelId],
      osVersion: null,
      browserName: null,
      browserVersion: null,
      userAgent: null,
      webXrSupported: null,
      handTrackingSupported: null,
      nominalRefreshRateHz: null,
    },
    host: {
      hostOs: null,
      gitCommitSha: options.gitCommitSha ?? null,
      studioOrigin: null,
      coreHubUrl: null,
      transport,
      tlsMode,
      sttBackend: null,
    },
    checks,
    metrics: {
      assemblyDurationS: null,
      voiceEditCount: null,
      meanFps: null,
      p50FrameTimeMs: null,
      p99FrameTimeMs: null,
      droppedFrameCount: null,
      handTrackingDropCount: null,
      coreHubRoundTripMs: null,
      sttEndToEndMs: null,
      badge: "unverified",
      honestyNoteKo:
        `${XR_VERIFICATION_UNVERIFIED_TAG} 실기 미측정 상태. 에뮬레이터 requestAnimationFrame 수치를 실기 프레임률에 기입하지 않습니다.`,
    },
    artifacts: [],
    observedIssues: [],
    goDecisionNoteKo:
      `${XR_VERIFICATION_UNVERIFIED_TAG} 실기 헤드셋 미확보로 XR-07a/XR-07b 미완료. ` +
      "S1 Go(V-05) 시점까지 헤드셋 미확보 시 에뮬레이터 결과만 존재함을 한계로 명시합니다.",
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isNullableBoolean(value: unknown): value is boolean | null {
  return value === null || typeof value === "boolean";
}

function isPositiveFiniteOrNull(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value) && value > 0);
}

function isNonNegativeFiniteOrNull(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0);
}

function isNonNegativeIntOrNull(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isInteger(value) && value >= 0);
}

function isPositiveIntOrNull(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isInteger(value) && value >= 1);
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

/**
 * Computes an aggregate verification summary from a list of check records and observed issues.
 */
export function summarizeHardwareVerification(
  evidence: Pick<
    XRHardwareVerificationEvidence,
    "hardwareMode" | "overallHardwareStatus" | "checks" | "observedIssues"
  >,
): XRVerificationSummary {
  let passed = 0;
  let failed = 0;
  let blocked = 0;
  let unverified = 0;
  let blockingFailures = 0;

  for (const check of evidence.checks) {
    const spec = XR_VERIFICATION_CHECK_SPEC_MAP[check.id];
    if (check.status === "pass") {
      passed += 1;
    } else if (check.status === "fail") {
      failed += 1;
      if (spec?.blockingForGo) blockingFailures += 1;
    } else if (check.status === "blocked") {
      blocked += 1;
      if (spec?.blockingForGo) blockingFailures += 1;
    } else {
      unverified += 1;
    }
  }

  const p0IssueCount = evidence.observedIssues.filter((issue) => issue.severity === "P0").length;
  const hardwareVerified =
    evidence.hardwareMode === "physical-headset" &&
    evidence.overallHardwareStatus === "verified" &&
    passed === XR_VERIFICATION_CHECK_IDS.length &&
    failed === 0 &&
    blocked === 0 &&
    unverified === 0;

  const statusTag = hardwareVerified
    ? "실기 검증 완료"
    : `${XR_VERIFICATION_UNVERIFIED_TAG} 실기 검증 미완료 (통과 ${passed}/${XR_VERIFICATION_CHECK_IDS.length}, 미확인 ${unverified}, 실패 ${failed}, 차단 ${blocked})`;

  return {
    totalChecks: evidence.checks.length,
    passed,
    failed,
    blocked,
    unverified,
    blockingFailures,
    p0IssueCount,
    hardwareVerified,
    statusTag,
  };
}

/**
 * Validates an arbitrary JSON object against the XR-07 evidence schema AND honesty invariants:
 * 1. All 12 canonical required checks must be present exactly once.
 * 2. Every `"unverified"` check and every non-verified evidence record must explicitly carry `"[확인 필요]"`.
 * 3. `hardwareMode: "emulator-baseline"` can NEVER claim `overallHardwareStatus: "verified"` or
 *    `verifiedOnHardware: true` on any check.
 * 4. `overallHardwareStatus: "verified"` requires `hardwareMode === "physical-headset"`, all 12 checks
 *    passing with `verifiedOnHardware === true`, at least one video artifact, measured non-null
 *    `meanFps` + `assemblyDurationS`, and zero unresolved assembly-blocking P0 issues.
 */
export function validateHardwareVerificationEvidence(
  input: unknown,
): XRVerificationValidationResult {
  const issues: XRVerificationValidationIssue[] = [];

  if (!isPlainObject(input)) {
    return {
      valid: false,
      issues: [
        {
          path: "$",
          code: "invalid_root",
          message: "Evidence payload must be a JSON object.",
        },
      ],
      summary: {
        totalChecks: 0,
        passed: 0,
        failed: 0,
        blocked: 0,
        unverified: XR_VERIFICATION_CHECK_IDS.length,
        blockingFailures: 0,
        p0IssueCount: 0,
        hardwareVerified: false,
        statusTag: `${XR_VERIFICATION_UNVERIFIED_TAG} 유효하지 않은 증거 객체`,
      },
    };
  }

  if (input.schemaVersion !== XR_VERIFICATION_SCHEMA_VERSION) {
    issues.push({
      path: "$.schemaVersion",
      code: "invalid_schema_version",
      message: `schemaVersion must equal "${XR_VERIFICATION_SCHEMA_VERSION}".`,
    });
  }

  if (!hasOwnKey(VALID_ISSUE_IDS, input.issueId)) {
    issues.push({
      path: "$.issueId",
      code: "invalid_enum",
      message: 'issueId must be one of "XR-07", "XR-07a", "XR-07b".',
    });
  }

  if (
    typeof input.issueNumber !== "number" ||
    !Number.isInteger(input.issueNumber) ||
    input.issueNumber < 1
  ) {
    issues.push({
      path: "$.issueNumber",
      code: "invalid_number",
      message: "issueNumber must be a positive integer.",
    });
  }

  if (typeof input.captureId !== "string" || !CAPTURE_ID_RE.test(input.captureId)) {
    issues.push({
      path: "$.captureId",
      code: "invalid_type",
      message: "captureId must match /^[A-Za-z0-9._-]{3,80}$/.",
    });
  }

  if (input.capturedAtIso !== null) {
    if (typeof input.capturedAtIso !== "string" || Number.isNaN(Date.parse(input.capturedAtIso))) {
      issues.push({
        path: "$.capturedAtIso",
        code: "invalid_type",
        message: "capturedAtIso must be null or a valid ISO-8601 date-time string.",
      });
    }
  }

  if (input.operator !== null && !isNonEmptyString(input.operator)) {
    issues.push({
      path: "$.operator",
      code: "invalid_type",
      message: "operator must be null or a non-empty string.",
    });
  }

  const hardwareMode: XRHardwareRunMode = isOneOf(input.hardwareMode, XR_HARDWARE_RUN_MODES)
    ? input.hardwareMode
    : "physical-headset";
  if (!isOneOf(input.hardwareMode, XR_HARDWARE_RUN_MODES)) {
    issues.push({
      path: "$.hardwareMode",
      code: "invalid_enum",
      message: `hardwareMode must be one of: ${XR_HARDWARE_RUN_MODES.join(", ")}.`,
    });
  }

  const overallHardwareStatus: XROverallHardwareStatus = isOneOf(
    input.overallHardwareStatus,
    XR_OVERALL_HARDWARE_STATUSES,
  )
    ? input.overallHardwareStatus
    : "unverified";
  if (!isOneOf(input.overallHardwareStatus, XR_OVERALL_HARDWARE_STATUSES)) {
    issues.push({
      path: "$.overallHardwareStatus",
      code: "invalid_enum",
      message: `overallHardwareStatus must be one of: ${XR_OVERALL_HARDWARE_STATUSES.join(", ")}.`,
    });
  }

  if (!isNonEmptyString(input.honestyBannerKo)) {
    issues.push({
      path: "$.honestyBannerKo",
      code: "missing_field",
      message: "honestyBannerKo must be a non-empty string.",
    });
  } else if (
    overallHardwareStatus === "unverified" &&
    !input.honestyBannerKo.includes(XR_VERIFICATION_UNVERIFIED_TAG)
  ) {
    issues.push({
      path: "$.honestyBannerKo",
      code: "unverified_tag_missing",
      message: `honestyBannerKo must contain "${XR_VERIFICATION_UNVERIFIED_TAG}" when overallHardwareStatus is "unverified".`,
    });
  }

  if (!isNonEmptyString(input.goDecisionNoteKo)) {
    issues.push({
      path: "$.goDecisionNoteKo",
      code: "missing_field",
      message: "goDecisionNoteKo must be a non-empty string.",
    });
  }

  if (hardwareMode === "emulator-baseline" && overallHardwareStatus === "verified") {
    issues.push({
      path: "$.overallHardwareStatus",
      code: "emulator_cannot_verify_hardware",
      message: 'Emulator baseline runs can never set overallHardwareStatus to "verified".',
    });
  }

  // Headset profile validation
  if (!isPlainObject(input.headset)) {
    issues.push({
      path: "$.headset",
      code: "missing_field",
      message: "headset object is required.",
    });
  } else {
    const h = input.headset;
    if (!isOneOf(h.modelId, XR_HEADSET_MODELS)) {
      issues.push({
        path: "$.headset.modelId",
        code: "invalid_enum",
        message: `headset.modelId must be one of: ${XR_HEADSET_MODELS.join(", ")}.`,
      });
    }
    if (!isNonEmptyString(h.modelDisplayName)) {
      issues.push({
        path: "$.headset.modelDisplayName",
        code: "missing_field",
        message: "headset.modelDisplayName must be a non-empty string.",
      });
    }
    if (!isNullableString(h.osVersion)) {
      issues.push({ path: "$.headset.osVersion", code: "invalid_type", message: "osVersion must be string | null." });
    }
    if (!isNullableString(h.browserName)) {
      issues.push({ path: "$.headset.browserName", code: "invalid_type", message: "browserName must be string | null." });
    }
    if (!isNullableString(h.browserVersion)) {
      issues.push({ path: "$.headset.browserVersion", code: "invalid_type", message: "browserVersion must be string | null." });
    }
    if (!isNullableString(h.userAgent)) {
      issues.push({ path: "$.headset.userAgent", code: "invalid_type", message: "userAgent must be string | null." });
    }
    if (!isNullableBoolean(h.webXrSupported)) {
      issues.push({ path: "$.headset.webXrSupported", code: "invalid_type", message: "webXrSupported must be boolean | null." });
    }
    if (!isNullableBoolean(h.handTrackingSupported)) {
      issues.push({ path: "$.headset.handTrackingSupported", code: "invalid_type", message: "handTrackingSupported must be boolean | null." });
    }
    if (!isPositiveFiniteOrNull(h.nominalRefreshRateHz)) {
      issues.push({ path: "$.headset.nominalRefreshRateHz", code: "invalid_number", message: "nominalRefreshRateHz must be positive number | null." });
    }
  }

  // Host environment validation
  if (!isPlainObject(input.host)) {
    issues.push({
      path: "$.host",
      code: "missing_field",
      message: "host object is required.",
    });
  } else {
    const host = input.host;
    if (!isNullableString(host.hostOs)) {
      issues.push({ path: "$.host.hostOs", code: "invalid_type", message: "hostOs must be string | null." });
    }
    if (
      host.gitCommitSha !== null &&
      (typeof host.gitCommitSha !== "string" || !GIT_SHA_RE.test(host.gitCommitSha))
    ) {
      issues.push({ path: "$.host.gitCommitSha", code: "invalid_type", message: "gitCommitSha must be null or 7-40 hex chars." });
    }
    if (!isNullableString(host.studioOrigin)) {
      issues.push({ path: "$.host.studioOrigin", code: "invalid_type", message: "studioOrigin must be string | null." });
    }
    if (!isNullableString(host.coreHubUrl)) {
      issues.push({ path: "$.host.coreHubUrl", code: "invalid_type", message: "coreHubUrl must be string | null." });
    }
    if (!isOneOf(host.transport, XR_ALL_VERIFICATION_TRANSPORTS)) {
      issues.push({
        path: "$.host.transport",
        code: "invalid_enum",
        message: `host.transport must be one of: ${XR_ALL_VERIFICATION_TRANSPORTS.join(", ")}.`,
      });
    }
    if (!hasOwnKey(VALID_TLS_MODES, host.tlsMode)) {
      issues.push({
        path: "$.host.tlsMode",
        code: "invalid_enum",
        message: "host.tlsMode must be a valid TLS mode.",
      });
    }
    if (!isNullableString(host.sttBackend)) {
      issues.push({ path: "$.host.sttBackend", code: "invalid_type", message: "sttBackend must be string | null." });
    }
  }

  // Artifacts validation
  const artifactIds = new Set<string>();
  let hasVideoArtifact = false;
  if (!Array.isArray(input.artifacts)) {
    issues.push({ path: "$.artifacts", code: "invalid_type", message: "artifacts must be an array." });
  } else {
    input.artifacts.forEach((rawArtifact, idx) => {
      const base = `$.artifacts[${idx}]`;
      if (!isPlainObject(rawArtifact)) {
        issues.push({ path: base, code: "invalid_type", message: "artifact entry must be an object." });
        return;
      }
      if (!isNonEmptyString(rawArtifact.id)) {
        issues.push({ path: `${base}.id`, code: "missing_field", message: "artifact.id must be non-empty string." });
      } else {
        artifactIds.add(rawArtifact.id);
      }
      if (!hasOwnKey(VALID_ARTIFACT_KINDS, rawArtifact.kind)) {
        issues.push({ path: `${base}.kind`, code: "invalid_enum", message: "artifact.kind is invalid." });
      } else if (rawArtifact.kind === "video") {
        hasVideoArtifact = true;
      }
      if (!isNonEmptyString(rawArtifact.pathOrUrl)) {
        issues.push({ path: `${base}.pathOrUrl`, code: "missing_field", message: "artifact.pathOrUrl must be non-empty string." });
      }
      if (
        rawArtifact.sha256 !== null &&
        (typeof rawArtifact.sha256 !== "string" || !SHA256_RE.test(rawArtifact.sha256))
      ) {
        issues.push({ path: `${base}.sha256`, code: "invalid_type", message: "artifact.sha256 must be null or 64-hex digest." });
      }
      if (
        rawArtifact.capturedAtIso !== null &&
        (typeof rawArtifact.capturedAtIso !== "string" || Number.isNaN(Date.parse(rawArtifact.capturedAtIso)))
      ) {
        issues.push({ path: `${base}.capturedAtIso`, code: "invalid_type", message: "artifact.capturedAtIso must be null or ISO-8601." });
      }
      if (!isNonEmptyString(rawArtifact.descriptionKo)) {
        issues.push({ path: `${base}.descriptionKo`, code: "missing_field", message: "artifact.descriptionKo must be non-empty string." });
      }
    });
  }

  // Checks validation
  const parsedChecks: XRVerificationCheckRecord[] = [];
  const seenCheckIds = new Set<XRVerificationCheckId>();
  if (!Array.isArray(input.checks)) {
    issues.push({ path: "$.checks", code: "invalid_type", message: "checks must be an array." });
  } else {
    input.checks.forEach((rawCheck, idx) => {
      const base = `$.checks[${idx}]`;
      if (!isPlainObject(rawCheck)) {
        issues.push({ path: base, code: "invalid_type", message: "check entry must be an object." });
        return;
      }
      const checkId = isOneOf(rawCheck.id, XR_VERIFICATION_CHECK_IDS) ? rawCheck.id : null;
      if (checkId === null) {
        issues.push({ path: `${base}.id`, code: "invalid_enum", message: `Unknown check id: ${String(rawCheck.id)}` });
      } else if (seenCheckIds.has(checkId)) {
        issues.push({ path: `${base}.id`, code: "duplicate_check_id", message: `Duplicate check id: ${checkId}` });
      } else {
        seenCheckIds.add(checkId);
      }

      if (!isOneOf(rawCheck.category, XR_CHECK_CATEGORIES)) {
        issues.push({ path: `${base}.category`, code: "invalid_enum", message: "Invalid check category." });
      }
      if (!isNonEmptyString(rawCheck.titleKo)) {
        issues.push({ path: `${base}.titleKo`, code: "missing_field", message: "titleKo must be non-empty string." });
      }
      const statusValid = isOneOf(rawCheck.status, XR_CHECK_STATUSES);
      if (!statusValid) {
        issues.push({ path: `${base}.status`, code: "invalid_enum", message: "Invalid check status." });
      }
      if (!isNonEmptyString(rawCheck.statusTag)) {
        issues.push({ path: `${base}.statusTag`, code: "missing_field", message: "statusTag must be non-empty string." });
      } else if (rawCheck.status === "unverified" && !rawCheck.statusTag.includes(XR_VERIFICATION_UNVERIFIED_TAG)) {
        issues.push({
          path: `${base}.statusTag`,
          code: "unverified_tag_missing",
          message: `Check ${String(rawCheck.id)} has status "unverified" so statusTag must include "${XR_VERIFICATION_UNVERIFIED_TAG}".`,
        });
      }

      if (rawCheck.transportUsed !== null && !isOneOf(rawCheck.transportUsed, XR_ALL_VERIFICATION_TRANSPORTS)) {
        issues.push({ path: `${base}.transportUsed`, code: "invalid_enum", message: "Invalid transportUsed." });
      }
      if (rawCheck.inputModeUsed !== null && !isOneOf(rawCheck.inputModeUsed, XR_INPUT_MODES)) {
        issues.push({ path: `${base}.inputModeUsed`, code: "invalid_enum", message: "Invalid inputModeUsed." });
      }
      if (typeof rawCheck.verifiedOnHardware !== "boolean") {
        issues.push({ path: `${base}.verifiedOnHardware`, code: "invalid_type", message: "verifiedOnHardware must be boolean." });
      } else {
        if (hardwareMode === "emulator-baseline" && rawCheck.verifiedOnHardware) {
          issues.push({
            path: `${base}.verifiedOnHardware`,
            code: "emulator_cannot_verify_hardware",
            message: `Check ${String(rawCheck.id)} cannot set verifiedOnHardware=true under emulator-baseline mode.`,
          });
        }
        if (rawCheck.status === "unverified" && rawCheck.verifiedOnHardware) {
          issues.push({
            path: `${base}.verifiedOnHardware`,
            code: "verified_status_mismatch",
            message: `Check ${String(rawCheck.id)} is unverified and cannot set verifiedOnHardware=true.`,
          });
        }
      }

      if (!isNonNegativeFiniteOrNull(rawCheck.observedLatencyMs)) {
        issues.push({ path: `${base}.observedLatencyMs`, code: "invalid_number", message: "observedLatencyMs must be non-negative number | null." });
      }
      if (!isPositiveFiniteOrNull(rawCheck.observedFps)) {
        issues.push({ path: `${base}.observedFps`, code: "invalid_number", message: "observedFps must be positive number | null." });
      }
      if (typeof rawCheck.notes !== "string") {
        issues.push({ path: `${base}.notes`, code: "invalid_type", message: "notes must be string." });
      }
      if (!isPositiveIntOrNull(rawCheck.blockerIssueNumber)) {
        issues.push({ path: `${base}.blockerIssueNumber`, code: "invalid_number", message: "blockerIssueNumber must be positive integer | null." });
      }
      if (!Array.isArray(rawCheck.artifactRefs) || !rawCheck.artifactRefs.every(isNonEmptyString)) {
        issues.push({ path: `${base}.artifactRefs`, code: "invalid_type", message: "artifactRefs must be string[]." });
      } else {
        for (const ref of rawCheck.artifactRefs) {
          if (artifactIds.size > 0 && !artifactIds.has(ref)) {
            issues.push({
              path: `${base}.artifactRefs`,
              code: "missing_verified_artifact",
              message: `Check ${String(rawCheck.id)} references unknown artifact id "${ref}".`,
            });
          }
        }
      }

      if (checkId !== null && statusValid) {
        parsedChecks.push({
          id: checkId,
          category: (isOneOf(rawCheck.category, XR_CHECK_CATEGORIES)
            ? rawCheck.category
            : XR_VERIFICATION_CHECK_SPEC_MAP[checkId].category) as XRCheckCategory,
          titleKo: typeof rawCheck.titleKo === "string" ? rawCheck.titleKo : "",
          status: rawCheck.status as XRCheckStatus,
          statusTag: typeof rawCheck.statusTag === "string" ? rawCheck.statusTag : "",
          transportUsed: (rawCheck.transportUsed ?? null) as XRVerificationTransport | null,
          inputModeUsed: (rawCheck.inputModeUsed ?? null) as XRVerificationInputMode | null,
          verifiedOnHardware: rawCheck.verifiedOnHardware === true,
          observedLatencyMs: typeof rawCheck.observedLatencyMs === "number" ? rawCheck.observedLatencyMs : null,
          observedFps: typeof rawCheck.observedFps === "number" ? rawCheck.observedFps : null,
          notes: typeof rawCheck.notes === "string" ? rawCheck.notes : "",
          blockerIssueNumber: typeof rawCheck.blockerIssueNumber === "number" ? rawCheck.blockerIssueNumber : null,
          artifactRefs: Array.isArray(rawCheck.artifactRefs)
            ? rawCheck.artifactRefs.filter((r): r is string => typeof r === "string")
            : [],
        });
      }
    });

    for (const requiredId of XR_VERIFICATION_CHECK_IDS) {
      if (!seenCheckIds.has(requiredId)) {
        issues.push({
          path: "$.checks",
          code: "missing_required_check",
          message: `Missing required XR-07 verification check: "${requiredId}".`,
        });
      }
    }
  }

  // Metrics validation
  let meanFpsMeasured = false;
  let assemblyDurationMeasured = false;
  if (!isPlainObject(input.metrics)) {
    issues.push({ path: "$.metrics", code: "missing_field", message: "metrics object is required." });
  } else {
    const m = input.metrics;
    if (!isPositiveFiniteOrNull(m.assemblyDurationS)) {
      issues.push({ path: "$.metrics.assemblyDurationS", code: "invalid_number", message: "assemblyDurationS must be positive number | null." });
    } else if (m.assemblyDurationS !== null) {
      assemblyDurationMeasured = true;
    }
    if (!isNonNegativeIntOrNull(m.voiceEditCount)) {
      issues.push({ path: "$.metrics.voiceEditCount", code: "invalid_number", message: "voiceEditCount must be non-negative integer | null." });
    }
    if (!isPositiveFiniteOrNull(m.meanFps)) {
      issues.push({ path: "$.metrics.meanFps", code: "invalid_number", message: "meanFps must be positive number | null." });
    } else if (m.meanFps !== null) {
      meanFpsMeasured = true;
    }
    if (!isPositiveFiniteOrNull(m.p50FrameTimeMs)) {
      issues.push({ path: "$.metrics.p50FrameTimeMs", code: "invalid_number", message: "p50FrameTimeMs must be positive number | null." });
    }
    if (!isPositiveFiniteOrNull(m.p99FrameTimeMs)) {
      issues.push({ path: "$.metrics.p99FrameTimeMs", code: "invalid_number", message: "p99FrameTimeMs must be positive number | null." });
    }
    if (!isNonNegativeIntOrNull(m.droppedFrameCount)) {
      issues.push({ path: "$.metrics.droppedFrameCount", code: "invalid_number", message: "droppedFrameCount must be non-negative integer | null." });
    }
    if (!isNonNegativeIntOrNull(m.handTrackingDropCount)) {
      issues.push({ path: "$.metrics.handTrackingDropCount", code: "invalid_number", message: "handTrackingDropCount must be non-negative integer | null." });
    }
    if (!isNonNegativeFiniteOrNull(m.coreHubRoundTripMs)) {
      issues.push({ path: "$.metrics.coreHubRoundTripMs", code: "invalid_number", message: "coreHubRoundTripMs must be non-negative number | null." });
    }
    if (!isNonNegativeFiniteOrNull(m.sttEndToEndMs)) {
      issues.push({ path: "$.metrics.sttEndToEndMs", code: "invalid_number", message: "sttEndToEndMs must be non-negative number | null." });
    }
    if (!hasOwnKey(VALID_MEASUREMENT_BADGES, m.badge)) {
      issues.push({ path: "$.metrics.badge", code: "invalid_enum", message: "metrics.badge must be a valid measurement badge." });
    }
    if (!isNonEmptyString(m.honestyNoteKo)) {
      issues.push({ path: "$.metrics.honestyNoteKo", code: "missing_field", message: "metrics.honestyNoteKo must be a non-empty string." });
    }
  }

  // Observed issues validation
  const parsedObservedIssues: XRHardwareVerificationEvidence["observedIssues"][number][] = [];
  if (!Array.isArray(input.observedIssues)) {
    issues.push({ path: "$.observedIssues", code: "invalid_type", message: "observedIssues must be an array." });
  } else {
    input.observedIssues.forEach((rawIssue, idx) => {
      const base = `$.observedIssues[${idx}]`;
      if (!isPlainObject(rawIssue)) {
        issues.push({ path: base, code: "invalid_type", message: "observedIssues entry must be an object." });
        return;
      }
      if (!isNonEmptyString(rawIssue.id)) {
        issues.push({ path: `${base}.id`, code: "missing_field", message: "issue.id must be non-empty string." });
      }
      const severityValid = isOneOf(rawIssue.severity, XR_ISSUE_SEVERITIES);
      if (!severityValid) {
        issues.push({ path: `${base}.severity`, code: "invalid_enum", message: "issue.severity must be P0, P1, or P2." });
      }
      const checkIdValid = isOneOf(rawIssue.checkId, XR_VERIFICATION_CHECK_IDS);
      if (!checkIdValid) {
        issues.push({ path: `${base}.checkId`, code: "invalid_enum", message: "issue.checkId is not a valid XR-07 check id." });
      }
      if (!isNonEmptyString(rawIssue.summaryKo)) {
        issues.push({ path: `${base}.summaryKo`, code: "missing_field", message: "issue.summaryKo must be non-empty string." });
      }
      if (!isNonEmptyString(rawIssue.reproStepsKo)) {
        issues.push({ path: `${base}.reproStepsKo`, code: "missing_field", message: "issue.reproStepsKo must be non-empty string." });
      }
      if (typeof rawIssue.blocksAssembly !== "boolean") {
        issues.push({ path: `${base}.blocksAssembly`, code: "invalid_type", message: "issue.blocksAssembly must be boolean." });
      }
      if (!isPositiveIntOrNull(rawIssue.linkedIssueNumber)) {
        issues.push({ path: `${base}.linkedIssueNumber`, code: "invalid_number", message: "issue.linkedIssueNumber must be positive integer | null." });
      }
      if (!isPositiveIntOrNull(rawIssue.linkedPrNumber)) {
        issues.push({ path: `${base}.linkedPrNumber`, code: "invalid_number", message: "issue.linkedPrNumber must be positive integer | null." });
      }

      if (rawIssue.severity === "P0" && rawIssue.blocksAssembly === true && rawIssue.linkedIssueNumber === null) {
        issues.push({
          path: `${base}.linkedIssueNumber`,
          code: "p0_blocker_unlinked",
          message: "P0 assembly-blocking issues must link a GitHub issue number for XR-07b tracking.",
        });
      }

      if (severityValid && checkIdValid) {
        parsedObservedIssues.push({
          id: typeof rawIssue.id === "string" ? rawIssue.id : `issue-${idx}`,
          severity: rawIssue.severity as XRIssueSeverity,
          checkId: rawIssue.checkId as XRVerificationCheckId,
          summaryKo: typeof rawIssue.summaryKo === "string" ? rawIssue.summaryKo : "",
          reproStepsKo: typeof rawIssue.reproStepsKo === "string" ? rawIssue.reproStepsKo : "",
          blocksAssembly: rawIssue.blocksAssembly === true,
          linkedIssueNumber: typeof rawIssue.linkedIssueNumber === "number" ? rawIssue.linkedIssueNumber : null,
          linkedPrNumber: typeof rawIssue.linkedPrNumber === "number" ? rawIssue.linkedPrNumber : null,
        });
      }
    });
  }

  // Strict cross-field honesty checks when claiming overallHardwareStatus === "verified"
  if (overallHardwareStatus === "verified") {
    const allPassOnHardware =
      parsedChecks.length === XR_VERIFICATION_CHECK_IDS.length &&
      parsedChecks.every((check) => check.status === "pass" && check.verifiedOnHardware);
    if (!allPassOnHardware) {
      issues.push({
        path: "$.overallHardwareStatus",
        code: "verified_status_mismatch",
        message: 'overallHardwareStatus "verified" requires all 12 checks to pass with verifiedOnHardware=true.',
      });
    }
    if (!meanFpsMeasured || !assemblyDurationMeasured) {
      issues.push({
        path: "$.metrics",
        code: "missing_verified_metrics",
        message: 'overallHardwareStatus "verified" requires measured non-null meanFps and assemblyDurationS.',
      });
    }
    if (!hasVideoArtifact) {
      issues.push({
        path: "$.artifacts",
        code: "missing_verified_artifact",
        message: 'overallHardwareStatus "verified" requires at least one recorded video artifact (4-wheel car assembly).',
      });
    }
    const unresolvedP0 = parsedObservedIssues.some(
      (issue) => issue.severity === "P0" && issue.blocksAssembly && issue.linkedPrNumber === null,
    );
    if (unresolvedP0) {
      issues.push({
        path: "$.observedIssues",
        code: "verified_status_mismatch",
        message: 'overallHardwareStatus "verified" cannot have unresolved P0 assembly blockers without a linked fix PR.',
      });
    }
  }

  const summary = summarizeHardwareVerification({
    hardwareMode,
    overallHardwareStatus,
    checks: parsedChecks,
    observedIssues: parsedObservedIssues,
  });

  return {
    valid: issues.length === 0,
    issues,
    summary,
  };
}
