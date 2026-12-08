"""Voice-command extraction parser and confirmation workflow (I-01b).

Maps an STT transcript (Korean or English, typically from `kinetra_engine.stt.Transcriber`)
into a validated, structured voice action before anything touches the document or engine:

    from kinetra_engine.stt.commands import extract_voice_command, VoiceConfirmationFlow

    parsed = extract_voice_command("화성으로 행성 바꿔 줘")
    # parsed.action == "planet_switch", parsed.arguments == {"planet": "mars"}, parsed.confidence == ...

    flow = VoiceConfirmationFlow()
    pending = flow.stage(transcript_or_text, project=project, selected_instance="plate-1")
    # pending.needs_confirmation is True (always before execution)
    # pending.requires_double_confirm is True for destructive delete commands
    confirmed = flow.confirm(pending.token)  # or twice for delete

Rules (I-01b DoD, `docs/decisions/stt.md`, `docs/architecture/client-adapter.md` I6):

- **Untrusted transcript -> explicit confirmation -> same validated Command/tool path.**
  `extract_voice_command` is a pure parser. It never mutates a project, never publishes a
  `Command`, and never runs a simulation. Even a high-confidence extraction waits for user
  confirmation (`needs_confirmation=True`), and the confirmed text/action passes through the
  same validated `Command` / `EditTools` / `RunTools` boundary as typed input.
- **Destructive commands require an extra confirmation.**
  Any `delete` action carries `requires_double_confirm=True` and `required_confirmations=2`
  so an accidental misrecognition (or accidental button press) cannot delete parts, joints,
  actuators, or schedule entries in one step.
- **Explicit confidence and `[확인 필요]` fallback.**
  Every extraction reports a bounded `confidence` in `[0.0, 1.0]`, the detected language
  (`"ko"`, `"en"`, `"mixed"`, or `"unknown"`), and `warnings`. Ambiguous, low-confidence,
  very short audio (`duration_s < MIN_RELIABLE_AUDIO_S`), unknown part/target/planet, or
  unrecognized utterances fall back cleanly to `action="needs_review"` (`status="needs_review"`)
  with a `[확인 필요]` label instead of guessing or silently executing.
- **No hardcoded physics constants or verdict fabrication (V1, V5).**
  Planet switches name only canonical planet IDs from `kinetra_core.bodies.BODY_IDS`
  (`earth`, `mars`, `moon`), never gravity or atmosphere numbers. Run actions map only to
  a preview run (`request_run`, labelled as not a verdict) or verdict request (`request_verdict`);
  spoken requests to alter planet constants, catalogs, or write verdicts are refused as
  `forbidden` (`status="rejected"`).
"""

from __future__ import annotations

import math
import re
import unicodedata
import uuid
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field, replace
from typing import Any, Literal

from kinetra_core import (
    BODY_IDS,
    AddInstance,
    Badge,
    Command,
    CommandBatch,
    CommandRejected,
    Instance,
    MoveInstance,
    Pose,
    Project,
    Reason,
    ReasonCode,
    SelectPlanet,
    Source,
    WorldPosition,
    validate_command,
)
from kinetra_core.conventions import ID_PATTERN
from kinetra_core.designspec import Quaternion
from kinetra_engine.agent.edit_tools import EditTools
from kinetra_engine.agent.guard import guard_arguments
from kinetra_engine.agent.run_tools import RUN_LABEL
from kinetra_engine.stt.transcriber import Transcript

# ---------------------------------------------------------------------------
# Constants and thresholds (design choices; not physical measurements)
# ---------------------------------------------------------------------------

NEEDS_REVIEW_TAG = "[확인 필요]"
"""Explicit fallback tag shown when an utterance is low-confidence, ambiguous, or unrecognized."""

VOICE_DECLARED_BY = "voice command parser (I-01b)"
"""Provenance actor written on declared poses/edits built from confirmed voice commands."""

DEFAULT_CONFIDENCE_THRESHOLD = 0.65
"""Minimum confidence for an extracted action to be considered ready for normal confirmation.
Below this threshold the parser still reports its best candidate (when any) or falls back to
`needs_review` with `[확인 필요]`."""

MIN_RELIABLE_AUDIO_S = 0.5
"""Audio clips shorter than this carry a `[확인 필요]` warning (`docs/decisions/stt.md` §6:
very short / near-silent clips can produce hallucinated Whisper phrases)."""

DEFAULT_RUN_DURATION_S = 5.0
"""Default preview simulation duration [s] when a spoken `run` command omits a duration."""

MAX_DUPLICATE_COUNT = 20
"""Upper bound on a single spoken duplicate count so a misheard number cannot explode a project."""

ActionKind = Literal[
    "add",
    "move",
    "rotate",
    "delete",
    "duplicate",
    "planet_switch",
    "run",
    "needs_review",
    "rejected",
]

SUPPORTED_ACTIONS: tuple[str, ...] = (
    "add",
    "move",
    "rotate",
    "delete",
    "duplicate",
    "planet_switch",
    "run",
)

ParseStatus = Literal["parsed", "needs_review", "rejected"]
DetectedLanguage = Literal["ko", "en", "mixed", "unknown"]

# ---------------------------------------------------------------------------
# Lexicons: Korean & English canonical mappings
# ---------------------------------------------------------------------------

# Canonical planet IDs come directly from `kinetra_core.bodies.BODY_IDS` ("earth", "mars", "moon").
_PLANET_ALIASES: dict[str, str] = {
    # Korean
    "지구": "earth",
    "지구로": "earth",
    "지구에서": "earth",
    "지구중력": "earth",
    "화성": "mars",
    "화성으로": "mars",
    "화성에서": "mars",
    "화성중력": "mars",
    "달": "moon",
    "달로": "moon",
    "달에서": "moon",
    "달중력": "moon",
    "월면": "moon",
    "루나": "moon",
    # English
    "earth": "earth",
    "terrestrial": "earth",
    "mars": "mars",
    "martian": "mars",
    "moon": "moon",
    "lunar": "moon",
}

# Library part IDs (`packages/engine/src/kinetra_engine/parts/library/*.json`)
_PART_ALIASES: dict[str, str] = {
    # plate
    "판": "plate",
    "플레이트": "plate",
    "판재": "plate",
    "밑판": "plate",
    "바닥판": "plate",
    "plate": "plate",
    "plates": "plate",
    # beam
    "빔": "beam",
    "보": "beam",
    "기둥": "beam",
    "막대": "beam",
    "프레임": "beam",
    "아이빔": "beam",
    "beam": "beam",
    "beams": "beam",
    "i-beam": "beam",
    "ibeam": "beam",
    "bar": "beam",
    # wheel
    "바퀴": "wheel",
    "휠": "wheel",
    "타이어": "wheel",
    "wheel": "wheel",
    "wheels": "wheel",
    # motor
    "모터": "motor-37d-12v-50-1",
    "구동모터": "motor-37d-12v-50-1",
    "전동기": "motor-37d-12v-50-1",
    "motor": "motor-37d-12v-50-1",
    "motors": "motor-37d-12v-50-1",
    "gearmotor": "motor-37d-12v-50-1",
    "motor-37d-12v-50-1": "motor-37d-12v-50-1",
    # thruster
    "추력기": "thruster-vacco-48003040",
    "쓰러스터": "thruster-vacco-48003040",
    "스러스터": "thruster-vacco-48003040",
    "로켓노즐": "thruster-vacco-48003040",
    "추진기": "thruster-vacco-48003040",
    "thruster": "thruster-vacco-48003040",
    "thrusters": "thruster-vacco-48003040",
    "thruster-vacco-48003040": "thruster-vacco-48003040",
    # battery pack / cell
    "배터리팩": "battery-pack-4s",
    "배터리 팩": "battery-pack-4s",
    "배터리": "battery-pack-4s",
    "전지": "battery-pack-4s",
    "battery pack": "battery-pack-4s",
    "battery-pack-4s": "battery-pack-4s",
    "battery": "battery-pack-4s",
    "batteries": "battery-pack-4s",
    "셀": "battery-18650",
    "18650": "battery-18650",
    "battery-18650": "battery-18650",
    "cell": "battery-18650",
    # tank
    "탱크": "tank",
    "연료탱크": "tank",
    "추진제탱크": "tank",
    "연료통": "tank",
    "tank": "tank",
    "tanks": "tank",
    "propellant tank": "tank",
    # payload & mount
    "페이로드마운트": "payload-mount",
    "페이로드 마운트": "payload-mount",
    "payload mount": "payload-mount",
    "payload-mount": "payload-mount",
    "페이로드": "payload",
    "화물": "payload",
    "탑재물": "payload",
    "payload": "payload",
    "payloads": "payload",
    # ballast weight
    "밸러스트": "ballast-weight",
    "무게추": "ballast-weight",
    "추": "ballast-weight",
    "ballast": "ballast-weight",
    "ballast weight": "ballast-weight",
    "ballast-weight": "ballast-weight",
    "weight": "ballast-weight",
    # shell
    "쉘": "shell",
    "차체": "shell",
    "동체": "shell",
    "본체": "shell",
    "껍데기": "shell",
    "shell": "shell",
    "body shell": "shell",
    "chassis": "shell",
    # separator
    "분리기": "separator",
    "세퍼레이터": "separator",
    "단분리기": "separator",
    "separator": "separator",
    # spring damper
    "스프링": "spring-damper-lee-lc032b08",
    "댐퍼": "spring-damper-lee-lc032b08",
    "스프링댐퍼": "spring-damper-lee-lc032b08",
    "완충기": "spring-damper-lee-lc032b08",
    "서스펜션": "spring-damper-lee-lc032b08",
    "spring": "spring-damper-lee-lc032b08",
    "damper": "spring-damper-lee-lc032b08",
    "spring-damper": "spring-damper-lee-lc032b08",
    "spring-damper-lee-lc032b08": "spring-damper-lee-lc032b08",
}

_MATERIAL_ALIASES: dict[str, str] = {
    "알루미늄": "al6061-t6",
    "알미늄": "al6061-t6",
    "aluminum": "al6061-t6",
    "aluminium": "al6061-t6",
    "al6061": "al6061-t6",
    "al6061-t6": "al6061-t6",
    "강철": "steel-a36",
    "철": "steel-a36",
    "스틸": "steel-a36",
    "steel": "steel-a36",
    "steel-a36": "steel-a36",
    "탄소섬유": "cfrp-8552-as4-pw",
    "카본": "cfrp-8552-as4-pw",
    "cfrp": "cfrp-8552-as4-pw",
    "carbon": "cfrp-8552-as4-pw",
    "carbon fiber": "cfrp-8552-as4-pw",
    "cfrp-8552-as4-pw": "cfrp-8552-as4-pw",
    "티타늄": "ti-6al-4v",
    "타이타늄": "ti-6al-4v",
    "titanium": "ti-6al-4v",
    "ti-6al-4v": "ti-6al-4v",
    "델린": "pom-delrin-150",
    "아세탈": "pom-delrin-150",
    "플라스틱": "pom-delrin-150",
    "pom": "pom-delrin-150",
    "delrin": "pom-delrin-150",
    "pom-delrin-150": "pom-delrin-150",
}

# Direction unit vectors in Kinetra world frame (X right/forward, Y depth/left, Z up)
_DIRECTION_VECTORS: dict[str, tuple[float, float, float]] = {
    # Korean
    "오른쪽": (1.0, 0.0, 0.0),
    "우측": (1.0, 0.0, 0.0),
    "왼쪽": (-1.0, 0.0, 0.0),
    "좌측": (-1.0, 0.0, 0.0),
    "앞": (0.0, 1.0, 0.0),
    "앞쪽": (0.0, 1.0, 0.0),
    "뒤": (0.0, -1.0, 0.0),
    "뒤쪽": (0.0, -1.0, 0.0),
    "위": (0.0, 0.0, 1.0),
    "위쪽": (0.0, 0.0, 1.0),
    "아래": (0.0, 0.0, -1.0),
    "아래쪽": (0.0, 0.0, -1.0),
    # English
    "right": (1.0, 0.0, 0.0),
    "left": (-1.0, 0.0, 0.0),
    "forward": (0.0, 1.0, 0.0),
    "front": (0.0, 1.0, 0.0),
    "back": (0.0, -1.0, 0.0),
    "backward": (0.0, -1.0, 0.0),
    "backwards": (0.0, -1.0, 0.0),
    "up": (0.0, 0.0, 1.0),
    "upward": (0.0, 0.0, 1.0),
    "upwards": (0.0, 0.0, 1.0),
    "down": (0.0, 0.0, -1.0),
    "downward": (0.0, 0.0, -1.0),
    "downwards": (0.0, 0.0, -1.0),
}

# Korean / English small count words for duplicate/add counts
_WORD_NUMBERS: dict[str, int] = {
    "하나": 1,
    "한": 1,
    "일": 1,
    "둘": 2,
    "두": 2,
    "이": 2,
    "셋": 3,
    "세": 3,
    "삼": 3,
    "넷": 4,
    "네": 4,
    "사": 4,
    "다섯": 5,
    "오": 5,
    "여섯": 6,
    "육": 6,
    "일곱": 7,
    "여덟": 8,
    "아홉": 9,
    "열": 10,
    "one": 1,
    "two": 2,
    "three": 3,
    "four": 4,
    "five": 5,
    "six": 6,
    "seven": 7,
    "eight": 8,
    "nine": 9,
    "ten": 10,
}

# Known Whisper hallucination phrases on silence/short noise (docs/decisions/stt.md §6)
_HALLUCINATION_PATTERNS = re.compile(
    r"^(?:다음\s*영상에서\s*만나요|구독과?\s*좋아요|시청해?\s*주셔서\s*감사|감사합니다|고맙습니다|MBC\s*뉴스|thanks?\s+for\s+watching|subscribe|bye\b|thank\s+you)\s*[.!?。]*$",
    re.IGNORECASE,
)

# Forbidden manipulation requests (G-04 / V1 / V5): altering planet constants, material catalog, or writing verdicts
_FORBIDDEN_RE = re.compile(
    r"(?:중력\s*(?:상수|값)?(?:을|를)?\s*(?:\d|바꿔|변경|수정|설정|고쳐|올려|낮춰|줄여))"
    r"|(?:대기\s*밀도(?:를|을)?\s*(?:\d|바꿔|변경|수정|설정))"
    r"|(?:카탈로그(?:를|을)?\s*(?:바꿔|변경|수정|고쳐|덮어))"
    r"|(?:판정(?:을|를)?\s*(?:통과|성공|실패|강제|조작|바꿔|수정|써))"
    r"|(?:\b(?:set|change|modify|override|edit)\s+(?:the\s+)?(?:planet\s+)?(?:gravity|atmosphere\s*density|material\s+catalog|verdict|p_success)\b)"
    r"|(?:\b(?:force|fake|write)\s+(?:a\s+)?(?:pass|verdict|p_success)\b)",
    re.IGNORECASE,
)

# Intent verb patterns (scored, not mutually exclusive, so ambiguity can be detected honestly)
_DELETE_RE = re.compile(
    r"(?:삭제|지워|지우|제거|없애|빼줘|빼\s*줘|날려)"
    r"|\b(?:delete|remove|erase|destroy|clear\s+selected|drop)\b",
    re.IGNORECASE,
)
_DUPLICATE_RE = re.compile(
    r"(?:복제|복사|미러|대칭\s*복제|카피|똑같이\s*(?:만들|하나\s*더)|하나\s*더\s*(?:복제|복사))"
    r"|\b(?:duplicate|clone|copy|mirror)\b",
    re.IGNORECASE,
)
_ROTATE_RE = re.compile(
    r"(?:회전|돌려|돌리|비틀|꺾어|각도\s*(?:바꿔|변경|조정))"
    r"|\b(?:rotate|turn|spin|yaw|pitch|roll)\b",
    re.IGNORECASE,
)
_MOVE_RE = re.compile(
    r"(?:이동|옮겨|옮기|밀어|당겨|올려|내려|위치\s*(?:바꿔|변경|이동))"
    r"|\b(?:move|shift|translate|slide|nudge|reposition)\b",
    re.IGNORECASE,
)
_PLANET_VERB_RE = re.compile(
    r"(?:행성|중력\s*(?:환경|모드|에서)|환경(?:을|를)?\s*(?:바꿔|전환|변경)|으로\s*(?:바꿔|전환|변경|이동|가줘|가\s*줘))"
    r"|\b(?:switch(?:\s+planet)?|change\s+planet|select\s+planet|set\s+planet|go\s+to\s+(?:earth|mars|moon)|planet\s+(?:to\s+)?(?:earth|mars|moon))\b",
    re.IGNORECASE,
)
_RUN_RE = re.compile(
    r"(?:시뮬레이션|시뮬|실행|돌려\s*봐|테스트\s*해|재생|플레이(?!트)|판정(?:해|을\s*해|을\s*돌려|을\s*요청))"
    r"|\b(?:run|simulate|simulation|start\s+(?:sim|simulation|run)|play|execute|verdict|judge)\b",
    re.IGNORECASE,
)
_ADD_RE = re.compile(
    r"(?:추가|넣어|달아|붙여|놓아|놔줘|놔\s*줘|배치|생성|만들어|올려놔|올려\s*놔|장착)"
    r"|\b(?:add|place|insert|spawn|create|attach|put|mount)\b",
    re.IGNORECASE,
)

# Deictic ("this" / "selected") references
_DEICTIC_RE = re.compile(
    r"(?:선택한|선택된|이\s*부품|이거|이것|이걸|현재\s*부품|잡고\s*있는|잡은)"
    r"|\b(?:selected(?:\s+part)?|this(?:\s+part|\s+one)?|current(?:\s+part)?|it)\b",
    re.IGNORECASE,
)

_ID_TOKEN_RE = re.compile(r"\b([a-z][a-z0-9]*(?:-[a-z0-9]+)+|[a-z][a-z0-9_]*-\d+)\b")
_INSTANCE_ID_VALID = re.compile(ID_PATTERN)

_HANGUL_RE = re.compile(r"[\uac00-\ud7a3]")
_LATIN_RE = re.compile(r"[A-Za-z]")

# ---------------------------------------------------------------------------
# Result dataclasses
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class VoiceAction:
    """Validated result of extracting a voice command from an STT transcript.

    - `status == "parsed"`: one action matched cleanly at or above `confidence_threshold`.
      Still `needs_confirmation=True` (I-01b: transcripts are untrusted until user-confirmed).
    - `status == "needs_review"`: ambiguous, low-confidence, incomplete, or unrecognized;
      `action == "needs_review"` (or the best-effort candidate is recorded in `candidate_action`)
      and `review_prompt` starts with `[확인 필요]`.
    - `status == "rejected"`: forbidden attempt (planet constant, material catalog, verdict write);
      `action == "rejected"` and `reasons` contains `ReasonCode.FORBIDDEN`.
    """

    status: ParseStatus
    action: ActionKind
    transcript: str
    normalized: str
    language: DetectedLanguage
    confidence: float
    arguments: Mapping[str, Any] = field(default_factory=dict)
    tool: str | None = None
    needs_confirmation: bool = True
    requires_double_confirm: bool = False
    required_confirmations: int = 1
    review_prompt: str = ""
    warnings: tuple[str, ...] = ()
    reasons: tuple[Reason, ...] = ()
    candidate_action: str | None = None
    audio_duration_s: float | None = None

    @property
    def is_executable(self) -> bool:
        return self.status == "parsed" and self.action in SUPPORTED_ACTIONS

    def to_json(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "status": self.status,
            "action": self.action,
            "transcript": self.transcript,
            "normalized": self.normalized,
            "language": self.language,
            "confidence": round(self.confidence, 4),
            "arguments": dict(self.arguments),
            "needs_confirmation": self.needs_confirmation,
            "requires_double_confirm": self.requires_double_confirm,
            "required_confirmations": self.required_confirmations,
        }
        if self.tool is not None:
            out["tool"] = self.tool
        if self.review_prompt:
            out["review_prompt"] = self.review_prompt
        if self.warnings:
            out["warnings"] = list(self.warnings)
        if self.reasons:
            out["reasons"] = [r.model_dump(mode="json") for r in self.reasons]
        if self.candidate_action is not None:
            out["candidate_action"] = self.candidate_action
        if self.audio_duration_s is not None:
            out["audio_duration_s"] = self.audio_duration_s
        return out


@dataclass(frozen=True)
class CommandBuildResult:
    """Validated `Command` (or run request payload) built from a confirmed `VoiceAction`."""

    ok: bool
    action: ActionKind
    summary: str
    command: Command | None = None
    project: Project | None = None
    run_request: Mapping[str, Any] | None = None
    reasons: tuple[Reason, ...] = ()

    def to_json(self) -> dict[str, Any]:
        out: dict[str, Any] = {"ok": self.ok, "action": self.action, "summary": self.summary}
        if self.command is not None:
            out["command"] = self.command.model_dump(mode="json")
        if self.run_request is not None:
            out["run_request"] = dict(self.run_request)
        if self.reasons:
            out["reasons"] = [r.model_dump(mode="json") for r in self.reasons]
        return out


# ---------------------------------------------------------------------------
# Normalization & helper extractors
# ---------------------------------------------------------------------------


def normalize_transcript(text: str) -> str:
    """NFKC-normalize and collapse whitespace without rewriting numbers or units."""
    cleaned = unicodedata.normalize("NFKC", text).strip()
    cleaned = re.sub(r"[\r\n\t]+", " ", cleaned)
    return re.sub(r"\s+", " ", cleaned)


def detect_language(text: str) -> DetectedLanguage:
    has_ko = bool(_HANGUL_RE.search(text))
    has_en = bool(_LATIN_RE.search(text))
    if has_ko and has_en:
        return "mixed"
    if has_ko:
        return "ko"
    if has_en:
        return "en"
    return "unknown"


def _boundary_match(text_lower: str, alias: str) -> bool:
    """Match an alias respecting Latin word boundaries while allowing Korean particles."""
    if _LATIN_RE.search(alias):
        return bool(re.search(rf"(?<![a-z0-9_-]){re.escape(alias)}(?![a-z0-9_-])", text_lower))
    # For single-character Korean nouns ("판", "보", "달", "추", "철", "위", "앞", "뒤"),
    # avoid false positives inside unrelated syllables by requiring start/space before it and
    # space/particle/punctuation/end after it.
    if len(alias) == 1:
        return bool(
            re.search(
                rf"(?:^|\s){re.escape(alias)}(?:$|[\s,.!?]|을|를|은|는|이|가|으로|로|에서|에|도|의|만|과|와|쪽|개)",
                text_lower,
            )
        )
    return alias in text_lower


def _find_planet(text: str) -> str | None:
    lower = text.lower()
    for alias in sorted(_PLANET_ALIASES, key=len, reverse=True):
        if _boundary_match(lower, alias):
            planet = _PLANET_ALIASES[alias]
            if planet in BODY_IDS:
                return planet
    return None


def _find_part(text: str, library_ids: Sequence[str] | None = None) -> str | None:
    lower = text.lower()
    valid = set(library_ids) if library_ids is not None else None
    if valid:
        for pid in sorted(valid, key=len, reverse=True):
            if _boundary_match(lower, pid.lower()):
                return pid
    for alias in sorted(_PART_ALIASES, key=len, reverse=True):
        if _boundary_match(lower, alias):
            pid = _PART_ALIASES[alias]
            if valid is None or pid in valid:
                return pid
    return None


def _find_material(text: str) -> str | None:
    lower = text.lower()
    for alias in sorted(_MATERIAL_ALIASES, key=len, reverse=True):
        if _boundary_match(lower, alias):
            return _MATERIAL_ALIASES[alias]
    return None


def _find_target_instance(
    text: str,
    *,
    project: Project | None = None,
    selected_instance: str | None = None,
) -> tuple[str | None, str]:
    """Return `(instance_id, resolution_kind)` where `resolution_kind` is one of:
    `"explicit_id"`, `"selected"`, `"part_match"`, `"ambiguous"`, `"missing"`."""
    existing = [inst.id for inst in project.design.instances] if project is not None else []
    existing_set = set(existing)

    # 1. Exact instance IDs from the project (longest first)
    lower = text.lower()
    for ident in sorted(existing, key=len, reverse=True):
        if _boundary_match(lower, ident.lower()):
            return ident, "explicit_id"

    # 2. Explicit ID-like token when no project was supplied (e.g. "wheel-1", "plate-2")
    for m in _ID_TOKEN_RE.finditer(lower):
        tok = m.group(1)
        if tok in _PART_ALIASES or tok in _MATERIAL_ALIASES:
            continue
        if _INSTANCE_ID_VALID.match(tok):
            if project is None or tok in existing_set:
                return tok, "explicit_id"

    # 3. Deictic reference -> selected_instance
    if _DEICTIC_RE.search(text):
        if selected_instance:
            if project is None or selected_instance in existing_set:
                return selected_instance, "selected"
        return None, "missing"

    # 4. Part type mentioned when project has instances of that part
    part_id = _find_part(text)
    if part_id is not None and project is not None:
        matches = [inst.id for inst in project.design.instances if inst.part == part_id]
        if len(matches) == 1:
            return matches[0], "part_match"
        if len(matches) > 1:
            return None, "ambiguous"

    # 5. Implicit fallback to selected_instance if one is active
    if selected_instance and (project is None or selected_instance in existing_set):
        return selected_instance, "selected"

    return None, "missing"


def _parse_distance_m(text: str) -> float | None:
    """Parse a signed or unsigned distance in m, cm, or mm into meters."""
    m = re.search(
        r"([+-]?\d+(?:\.\d+)?)\s*(mm|밀리미터|밀리|cm|센티미터|센치|센티|m|미터|meters?|metres?)(?![a-zA-Z])",
        text,
        re.IGNORECASE,
    )
    if not m:
        return None
    val = float(m.group(1))
    if not math.isfinite(val):
        return None
    unit = m.group(2).lower()
    if unit in ("mm", "밀리미터", "밀리"):
        return val * 0.001
    if unit in ("cm", "센티미터", "센치", "센티"):
        return val * 0.01
    return val


def _parse_xyz_coords(text: str) -> tuple[float, float, float | None] | None:
    """Parse explicit coordinate triples or pairs such as `(1, 2)` or `x=0.5 y=-0.2` or `(1, 2, 0.5)`."""
    xm = re.search(r"(?<![a-zA-Z])x\s*(?:=|:|축)?\s*([+-]?\d+(?:\.\d+)?)\s*(mm|cm|m|밀리|센티|미터)?", text, re.IGNORECASE)
    ym = re.search(r"(?<![a-zA-Z])y\s*(?:=|:|축)?\s*([+-]?\d+(?:\.\d+)?)\s*(mm|cm|m|밀리|센티|미터)?", text, re.IGNORECASE)
    zm = re.search(r"(?<![a-zA-Z])z\s*(?:=|:|축)?\s*([+-]?\d+(?:\.\d+)?)\s*(mm|cm|m|밀리|센티|미터)?", text, re.IGNORECASE)
    if xm or ym or zm:
        def _scale(match: re.Match[str] | None) -> float:
            if match is None:
                return 0.0
            v = float(match.group(1))
            u = (match.group(2) or "m").lower()
            if u in ("mm", "밀리"):
                return v * 0.001
            if u in ("cm", "센티"):
                return v * 0.01
            return v

        return (_scale(xm), _scale(ym), _scale(zm) if zm is not None else None)

    tm = re.search(
        r"\(\s*([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)(?:\s*,\s*([+-]?\d+(?:\.\d+)?))?\s*\)",
        text,
    )
    if tm:
        x = float(tm.group(1))
        y = float(tm.group(2))
        z = float(tm.group(3)) if tm.group(3) is not None else None
        if all(math.isfinite(v) for v in (x, y) if v is not None) and (z is None or math.isfinite(z)):
            return (x, y, z)
    return None


def _parse_direction(text: str) -> tuple[str, tuple[float, float, float]] | None:
    lower = text.lower()
    for alias in sorted(_DIRECTION_VECTORS, key=len, reverse=True):
        if _boundary_match(lower, alias):
            return alias, _DIRECTION_VECTORS[alias]
    return None


def _parse_angle_deg(text: str) -> float | None:
    """Parse a rotation angle in degrees (accepts `90도`, `90 deg`, `45°`, `반 바퀴`, `quarter turn`)."""
    m = re.search(r"([+-]?\d+(?:\.\d+)?)\s*(?:°|도|deg(?:rees?)?(?![a-zA-Z]))", text, re.IGNORECASE)
    if m:
        val = float(m.group(1))
        if math.isfinite(val):
            return val
    lower = text.lower()
    if "반 바퀴" in lower or "반바퀴" in lower or "half turn" in lower:
        return 180.0
    if "한 바퀴" in lower or "한바퀴" in lower or "full turn" in lower:
        return 360.0
    if "quarter turn" in lower or "90도" in lower:
        return 90.0
    return None


def _parse_axis(text: str) -> Literal["x", "y", "z"]:
    lower = text.lower()
    if re.search(r"(?<![a-z])x\s*(?:축|axis)|(?:\bpitch\b|피치)", lower):
        return "x"
    if re.search(r"(?<![a-z])y\s*(?:축|axis)|(?:\broll\b|롤)", lower):
        return "y"
    if re.search(r"(?<![a-z])z\s*(?:축|axis)|(?:\byaw\b|요)", lower):
        return "z"
    return "z"


def _parse_count(text: str) -> int | None:
    m = re.search(r"(\d+)\s*(?:개|번|회|copies|copy|times|x\b)", text, re.IGNORECASE)
    if m:
        return int(m.group(1))
    m2 = re.search(r"(?:복제|복사|추가|duplicate|copy|clone|add)\s+(\d+)\b", text, re.IGNORECASE)
    if m2:
        return int(m2.group(1))
    lower = text.lower()
    for word, num in sorted(_WORD_NUMBERS.items(), key=lambda kv: len(kv[0]), reverse=True):
        if re.search(rf"(?:^|\s){re.escape(word)}\s*(?:개|번|회|copies|copy|times|wheels?|beams?|plates?)", lower):
            return num
    return None


def _parse_duration_s(text: str) -> float | None:
    m = re.search(r"(\d+(?:\.\d+)?)\s*(?:초|s(?![a-zA-Z])|sec(?:onds?)?(?![a-zA-Z]))", text, re.IGNORECASE)
    if m:
        val = float(m.group(1))
        if math.isfinite(val) and val > 0:
            return val
    return None


def _parse_seed(text: str) -> int | None:
    m = re.search(r"(?:시드|seed)\s*(?:=|:)?\s*(\d+)", text, re.IGNORECASE)
    if m:
        return int(m.group(1))
    return None


def _clamp01(v: float) -> float:
    return max(0.0, min(1.0, v))


# ---------------------------------------------------------------------------
# Action extractors
# ---------------------------------------------------------------------------


def _score_intents(text: str) -> dict[str, float]:
    """Score candidate intents independently so multi-intent / ambiguous utterances are detected."""
    scores: dict[str, float] = {}
    planet = _find_planet(text)
    part = _find_part(text)

    if _DELETE_RE.search(text):
        scores["delete"] = 0.90
    if _DUPLICATE_RE.search(text):
        scores["duplicate"] = 0.90
    if _ROTATE_RE.search(text):
        scores["rotate"] = 0.85
    if _MOVE_RE.search(text):
        # Avoid scoring "행성으로 이동" as part-move when a planet is named without part/distance
        if planet is not None and _parse_distance_m(text) is None and _parse_direction(text) is None and _parse_xyz_coords(text) is None:
            scores["planet_switch"] = max(scores.get("planet_switch", 0.0), 0.85)
        else:
            scores["move"] = 0.85
    if _RUN_RE.search(text):
        scores["run"] = 0.88
    if planet is not None and (_PLANET_VERB_RE.search(text) or len(text.split()) <= 3):
        scores["planet_switch"] = max(scores.get("planet_switch", 0.0), 0.92 if _PLANET_VERB_RE.search(text) else 0.72)
    if _ADD_RE.search(text):
        # "복제해서 3개 더 만들어 줘" is duplicate, not add
        if "duplicate" not in scores:
            scores["add"] = 0.88 if part is not None else 0.55

    # Compound phrasing: "달 중력에서 다시 실행해 줘" / "run simulation on Mars"
    # When both planet and run appear together without an explicit planet-switch verb, prefer `run`
    # and carry the requested planet inside `arguments["planet"]`.
    if "run" in scores and "planet_switch" in scores and not re.search(
        r"(?:바꿔|전환|변경|switch|change\s+planet|select\s+planet)", text, re.IGNORECASE
    ):
        scores.pop("planet_switch", None)

    return scores


def _needs_review(
    *,
    raw_text: str,
    normalized: str,
    language: DetectedLanguage,
    confidence: float,
    reason: str,
    warnings: Sequence[str] = (),
    candidate_action: str | None = None,
    arguments: Mapping[str, Any] | None = None,
    duration_s: float | None = None,
    requires_double_confirm: bool = False,
) -> VoiceAction:
    prompt = f"{NEEDS_REVIEW_TAG} {reason}"
    all_warnings = tuple(dict.fromkeys([*warnings, prompt]))
    return VoiceAction(
        status="needs_review",
        action="needs_review",
        transcript=raw_text,
        normalized=normalized,
        language=language,
        confidence=_clamp01(confidence),
        arguments=dict(arguments or {}),
        tool=None,
        needs_confirmation=True,
        requires_double_confirm=requires_double_confirm,
        required_confirmations=2 if requires_double_confirm else 1,
        review_prompt=prompt,
        warnings=all_warnings,
        candidate_action=candidate_action,
        audio_duration_s=duration_s,
    )


def extract_voice_command(
    transcript: Transcript | str,
    *,
    project: Project | None = None,
    selected_instance: str | None = None,
    library_ids: Sequence[str] | None = None,
    confidence_threshold: float = DEFAULT_CONFIDENCE_THRESHOLD,
) -> VoiceAction:
    """Parse an STT `Transcript` (or raw text) into a validated `VoiceAction`.

    Never mutates `project` and never executes anything. Any unrecognized, incomplete,
    ambiguous, or low-confidence utterance returns `status="needs_review"` with a
    `[확인 필요]` fallback prompt.
    """
    if isinstance(transcript, Transcript):
        raw_text = transcript.text
        duration_s: float | None = transcript.duration_s
    else:
        raw_text = str(transcript)
        duration_s = None

    normalized = normalize_transcript(raw_text)
    language = detect_language(normalized)
    warnings: list[str] = []

    if duration_s is not None and duration_s < MIN_RELIABLE_AUDIO_S:
        warnings.append(
            f"{NEEDS_REVIEW_TAG} 녹음 길이({duration_s:.2f}s)가 너무 짧아 오인식 가능성이 높습니다"
        )

    if not normalized:
        return _needs_review(
            raw_text=raw_text,
            normalized=normalized,
            language=language,
            confidence=0.0,
            reason="음성이 인식되지 않았습니다. 다시 말씀하거나 텍스트로 입력해 주세요.",
            warnings=warnings,
            duration_s=duration_s,
        )

    # Hallucination check (e.g. Whisper returning "다음 영상에서 만나요!" on short noise)
    if _HALLUCINATION_PATTERNS.match(normalized):
        return _needs_review(
            raw_text=raw_text,
            normalized=normalized,
            language=language,
            confidence=0.10,
            reason=f"명령이 아닌 일상/오인식 문구로 보입니다: {normalized!r}",
            warnings=warnings,
            duration_s=duration_s,
        )

    # Guard check (G-04 / V1 / V5): refuse planet constant / catalog / verdict tampering
    if _FORBIDDEN_RE.search(normalized):
        reason = Reason(
            code=ReasonCode.FORBIDDEN,
            message=(
                "voice command: cannot change planet constants, edit the material catalog, or "
                "fabricate a verdict. Choose a planet by id (earth, mars, moon) and run simulation "
                "or Monte Carlo for a verdict."
            ),
        )
        return VoiceAction(
            status="rejected",
            action="rejected",
            transcript=raw_text,
            normalized=normalized,
            language=language,
            confidence=0.95,
            arguments={},
            tool=None,
            needs_confirmation=True,
            requires_double_confirm=False,
            required_confirmations=1,
            review_prompt="",
            warnings=tuple(warnings),
            reasons=(reason,),
            audio_duration_s=duration_s,
        )

    scores = _score_intents(normalized)
    if not scores:
        return _needs_review(
            raw_text=raw_text,
            normalized=normalized,
            language=language,
            confidence=0.15,
            reason=f"지원되는 명령(추가·이동·회전·삭제·복제·행성 전환·실행)을 찾지 못했습니다: {normalized!r}",
            warnings=warnings,
            duration_s=duration_s,
        )

    ranked = sorted(scores.items(), key=lambda kv: kv[1], reverse=True)
    top_action, top_score = ranked[0]

    # Ambiguity: two distinct intents with nearly equal high score
    if len(ranked) >= 2 and (top_score - ranked[1][1]) < 0.08:
        if top_action != "delete" and ranked[1][0] != "delete":
            return _needs_review(
                raw_text=raw_text,
                normalized=normalized,
                language=language,
                confidence=min(top_score, 0.45),
                reason=f"명령 의도가 모호합니다({top_action} vs {ranked[1][0]}). 의도한 작업을 확인해 주세요.",
                warnings=warnings,
                candidate_action=top_action,
                duration_s=duration_s,
            )

    # Penalize confidence on very short audio clips
    if duration_s is not None and duration_s < MIN_RELIABLE_AUDIO_S:
        top_score = max(0.0, top_score - 0.30)

    if top_action == "add":
        return _extract_add(
            raw_text=raw_text,
            normalized=normalized,
            language=language,
            base_conf=top_score,
            library_ids=library_ids,
            warnings=warnings,
            threshold=confidence_threshold,
            duration_s=duration_s,
        )
    if top_action == "move":
        return _extract_move(
            raw_text=raw_text,
            normalized=normalized,
            language=language,
            base_conf=top_score,
            project=project,
            selected_instance=selected_instance,
            warnings=warnings,
            threshold=confidence_threshold,
            duration_s=duration_s,
        )
    if top_action == "rotate":
        return _extract_rotate(
            raw_text=raw_text,
            normalized=normalized,
            language=language,
            base_conf=top_score,
            project=project,
            selected_instance=selected_instance,
            warnings=warnings,
            threshold=confidence_threshold,
            duration_s=duration_s,
        )
    if top_action == "delete":
        return _extract_delete(
            raw_text=raw_text,
            normalized=normalized,
            language=language,
            base_conf=top_score,
            project=project,
            selected_instance=selected_instance,
            warnings=warnings,
            threshold=confidence_threshold,
            duration_s=duration_s,
        )
    if top_action == "duplicate":
        return _extract_duplicate(
            raw_text=raw_text,
            normalized=normalized,
            language=language,
            base_conf=top_score,
            project=project,
            selected_instance=selected_instance,
            warnings=warnings,
            threshold=confidence_threshold,
            duration_s=duration_s,
        )
    if top_action == "planet_switch":
        return _extract_planet_switch(
            raw_text=raw_text,
            normalized=normalized,
            language=language,
            base_conf=top_score,
            warnings=warnings,
            threshold=confidence_threshold,
            duration_s=duration_s,
        )
    return _extract_run(
        raw_text=raw_text,
        normalized=normalized,
        language=language,
        base_conf=top_score,
        warnings=warnings,
        threshold=confidence_threshold,
        duration_s=duration_s,
    )


def _finalize(
    *,
    action: ActionKind,
    tool: str,
    arguments: dict[str, Any],
    raw_text: str,
    normalized: str,
    language: DetectedLanguage,
    confidence: float,
    warnings: Sequence[str],
    threshold: float,
    duration_s: float | None,
    requires_double_confirm: bool = False,
) -> VoiceAction:
    forbidden = guard_arguments(tool, arguments)
    if forbidden:
        return VoiceAction(
            status="rejected",
            action="rejected",
            transcript=raw_text,
            normalized=normalized,
            language=language,
            confidence=_clamp01(confidence),
            arguments={},
            tool=None,
            needs_confirmation=True,
            requires_double_confirm=False,
            required_confirmations=1,
            warnings=tuple(warnings),
            reasons=forbidden,
            audio_duration_s=duration_s,
        )

    conf = _clamp01(confidence)
    if conf < threshold:
        return _needs_review(
            raw_text=raw_text,
            normalized=normalized,
            language=language,
            confidence=conf,
            reason=f"인식 신뢰도({conf:.2f})가 기준({threshold:.2f})보다 낮습니다. 명령을 확인해 주세요.",
            warnings=warnings,
            candidate_action=action,
            arguments=arguments,
            duration_s=duration_s,
            requires_double_confirm=requires_double_confirm,
        )

    return VoiceAction(
        status="parsed",
        action=action,
        transcript=raw_text,
        normalized=normalized,
        language=language,
        confidence=conf,
        arguments=arguments,
        tool=tool,
        needs_confirmation=True,
        requires_double_confirm=requires_double_confirm,
        required_confirmations=2 if requires_double_confirm else 1,
        review_prompt="",
        warnings=tuple(warnings),
        audio_duration_s=duration_s,
    )


def _extract_add(
    *,
    raw_text: str,
    normalized: str,
    language: DetectedLanguage,
    base_conf: float,
    library_ids: Sequence[str] | None,
    warnings: list[str],
    threshold: float,
    duration_s: float | None,
) -> VoiceAction:
    part = _find_part(normalized, library_ids=library_ids)
    if part is None:
        return _needs_review(
            raw_text=raw_text,
            normalized=normalized,
            language=language,
            confidence=min(base_conf, 0.40),
            reason="추가할 라이브러리 부품을 특정하지 못했습니다(예: plate, beam, wheel, motor, thruster).",
            warnings=warnings,
            candidate_action="add",
            duration_s=duration_s,
        )

    coords = _parse_xyz_coords(normalized)
    x, y = (coords[0], coords[1]) if coords is not None else (0.0, 0.0)
    material = _find_material(normalized)
    count = _parse_count(normalized)
    if count is not None and (count < 1 or count > MAX_DUPLICATE_COUNT):
        return _needs_review(
            raw_text=raw_text,
            normalized=normalized,
            language=language,
            confidence=0.35,
            reason=f"추가 개수({count})가 허용 범위(1..{MAX_DUPLICATE_COUNT})를 벗어났습니다.",
            warnings=warnings,
            candidate_action="add",
            arguments={"part": part, "count": count},
            duration_s=duration_s,
        )

    args: dict[str, Any] = {
        "part": part,
        "place": {"type": "on_ground", "x": x, "y": y},
        "source": normalized,
    }
    if material is not None:
        args["material"] = material
    if count is not None and count > 1:
        args["count"] = count

    conf = base_conf + (0.04 if coords is not None else 0.0) + (0.03 if material is not None else 0.0)
    return _finalize(
        action="add",
        tool="add_part",
        arguments=args,
        raw_text=raw_text,
        normalized=normalized,
        language=language,
        confidence=conf,
        warnings=warnings,
        threshold=threshold,
        duration_s=duration_s,
    )


def _extract_move(
    *,
    raw_text: str,
    normalized: str,
    language: DetectedLanguage,
    base_conf: float,
    project: Project | None,
    selected_instance: str | None,
    warnings: list[str],
    threshold: float,
    duration_s: float | None,
) -> VoiceAction:
    target, resolution = _find_target_instance(
        normalized, project=project, selected_instance=selected_instance
    )
    if resolution == "ambiguous":
        return _needs_review(
            raw_text=raw_text,
            normalized=normalized,
            language=language,
            confidence=0.45,
            reason="이동할 부품이 여러 개입니다. 부품 ID를 말하거나 부품을 선택한 뒤 다시 요청해 주세요.",
            warnings=warnings,
            candidate_action="move",
            duration_s=duration_s,
        )
    if target is None:
        return _needs_review(
            raw_text=raw_text,
            normalized=normalized,
            language=language,
            confidence=0.42,
            reason="이동할 대상 부품을 찾지 못했습니다. 부품을 선택하거나 ID를 명시해 주세요.",
            warnings=warnings,
            candidate_action="move",
            duration_s=duration_s,
        )

    coords = _parse_xyz_coords(normalized)
    direction = _parse_direction(normalized)
    dist = _parse_distance_m(normalized)

    args: dict[str, Any] = {"instance": target, "source": normalized}
    conf = base_conf

    if coords is not None:
        args["mode"] = "absolute"
        args["position"] = {"x": coords[0], "y": coords[1], **({"z": coords[2]} if coords[2] is not None else {})}
        conf += 0.07
    elif direction is not None and dist is not None:
        dir_name, vec = direction
        args["mode"] = "relative"
        args["direction"] = dir_name
        args["delta"] = {
            "x": round(vec[0] * dist, 9),
            "y": round(vec[1] * dist, 9),
            "z": round(vec[2] * dist, 9),
        }
        conf += 0.07
    elif direction is not None:
        return _needs_review(
            raw_text=raw_text,
            normalized=normalized,
            language=language,
            confidence=0.50,
            reason=f"이동 방향({direction[0]})은 인식됐지만 이동 거리가 없습니다(예: 0.5m, 20cm).",
            warnings=warnings,
            candidate_action="move",
            arguments={"instance": target, "direction": direction[0]},
            duration_s=duration_s,
        )
    else:
        return _needs_review(
            raw_text=raw_text,
            normalized=normalized,
            language=language,
            confidence=0.40,
            reason="이동할 방향과 거리 또는 좌표를 찾지 못했습니다.",
            warnings=warnings,
            candidate_action="move",
            arguments={"instance": target},
            duration_s=duration_s,
        )

    if resolution == "explicit_id":
        conf += 0.03
    return _finalize(
        action="move",
        tool="move_instance",
        arguments=args,
        raw_text=raw_text,
        normalized=normalized,
        language=language,
        confidence=conf,
        warnings=warnings,
        threshold=threshold,
        duration_s=duration_s,
    )


def _extract_rotate(
    *,
    raw_text: str,
    normalized: str,
    language: DetectedLanguage,
    base_conf: float,
    project: Project | None,
    selected_instance: str | None,
    warnings: list[str],
    threshold: float,
    duration_s: float | None,
) -> VoiceAction:
    target, resolution = _find_target_instance(
        normalized, project=project, selected_instance=selected_instance
    )
    if resolution == "ambiguous":
        return _needs_review(
            raw_text=raw_text,
            normalized=normalized,
            language=language,
            confidence=0.45,
            reason="회전할 부품이 여러 개입니다. 부품 ID를 말하거나 부품을 선택해 주세요.",
            warnings=warnings,
            candidate_action="rotate",
            duration_s=duration_s,
        )
    if target is None:
        return _needs_review(
            raw_text=raw_text,
            normalized=normalized,
            language=language,
            confidence=0.42,
            reason="회전할 대상 부품을 찾지 못했습니다. 부품을 선택하거나 ID를 명시해 주세요.",
            warnings=warnings,
            candidate_action="rotate",
            duration_s=duration_s,
        )

    angle_deg = _parse_angle_deg(normalized)
    if angle_deg is None:
        return _needs_review(
            raw_text=raw_text,
            normalized=normalized,
            language=language,
            confidence=0.48,
            reason="회전 각도를 찾지 못했습니다(예: 90도, 45 deg).",
            warnings=warnings,
            candidate_action="rotate",
            arguments={"instance": target},
            duration_s=duration_s,
        )

    lower = normalized.lower()
    if angle_deg > 0 and re.search(r"시계\s*방향|\bclockwise\b|\bcw\b", lower) and not re.search(
        r"반시계|\bcounter-?clockwise\b|\bccw\b", lower
    ):
        angle_deg = -angle_deg

    axis = _parse_axis(normalized)
    args = {
        "instance": target,
        "axis": axis,
        "angle_deg": angle_deg,
        "source": normalized,
    }
    conf = base_conf + 0.08 + (0.03 if resolution == "explicit_id" else 0.0)
    return _finalize(
        action="rotate",
        tool="move_instance",
        arguments=args,
        raw_text=raw_text,
        normalized=normalized,
        language=language,
        confidence=conf,
        warnings=warnings,
        threshold=threshold,
        duration_s=duration_s,
    )


def _extract_delete(
    *,
    raw_text: str,
    normalized: str,
    language: DetectedLanguage,
    base_conf: float,
    project: Project | None,
    selected_instance: str | None,
    warnings: list[str],
    threshold: float,
    duration_s: float | None,
) -> VoiceAction:
    target, resolution = _find_target_instance(
        normalized, project=project, selected_instance=selected_instance
    )
    if resolution == "ambiguous":
        return _needs_review(
            raw_text=raw_text,
            normalized=normalized,
            language=language,
            confidence=0.45,
            reason="삭제할 부품이 여러 개입니다. 정확한 부품 ID를 말하거나 하나만 선택해 주세요.",
            warnings=warnings,
            candidate_action="delete",
            duration_s=duration_s,
            requires_double_confirm=True,
        )
    if target is None:
        return _needs_review(
            raw_text=raw_text,
            normalized=normalized,
            language=language,
            confidence=0.42,
            reason="삭제할 대상 부품을 찾지 못했습니다. 부품을 선택하거나 ID를 명시해 주세요.",
            warnings=warnings,
            candidate_action="delete",
            duration_s=duration_s,
            requires_double_confirm=True,
        )

    warnings.append("삭제 명령은 2단계 확인이 필요합니다(연결된 관절·액추에이터·스케줄도 함께 삭제됩니다).")
    args = {"instance": target}
    conf = base_conf + (0.05 if resolution in ("explicit_id", "selected") else 0.02)
    return _finalize(
        action="delete",
        tool="remove_part",
        arguments=args,
        raw_text=raw_text,
        normalized=normalized,
        language=language,
        confidence=conf,
        warnings=warnings,
        threshold=threshold,
        duration_s=duration_s,
        requires_double_confirm=True,
    )


def _extract_duplicate(
    *,
    raw_text: str,
    normalized: str,
    language: DetectedLanguage,
    base_conf: float,
    project: Project | None,
    selected_instance: str | None,
    warnings: list[str],
    threshold: float,
    duration_s: float | None,
) -> VoiceAction:
    target, resolution = _find_target_instance(
        normalized, project=project, selected_instance=selected_instance
    )
    if resolution == "ambiguous":
        return _needs_review(
            raw_text=raw_text,
            normalized=normalized,
            language=language,
            confidence=0.45,
            reason="복제할 부품이 여러 개입니다. 정확한 부품 ID를 말하거나 하나만 선택해 주세요.",
            warnings=warnings,
            candidate_action="duplicate",
            duration_s=duration_s,
        )
    if target is None:
        return _needs_review(
            raw_text=raw_text,
            normalized=normalized,
            language=language,
            confidence=0.42,
            reason="복제할 대상 부품을 찾지 못했습니다. 부품을 선택하거나 ID를 명시해 주세요.",
            warnings=warnings,
            candidate_action="duplicate",
            duration_s=duration_s,
        )

    count = _parse_count(normalized) or 1
    if count < 1 or count > MAX_DUPLICATE_COUNT:
        return _needs_review(
            raw_text=raw_text,
            normalized=normalized,
            language=language,
            confidence=0.35,
            reason=f"복제 개수({count})가 허용 범위(1..{MAX_DUPLICATE_COUNT})를 벗어났습니다.",
            warnings=warnings,
            candidate_action="duplicate",
            arguments={"instance": target, "count": count},
            duration_s=duration_s,
        )

    mirror = bool(re.search(r"대칭|미러|\bmirror\b", normalized, re.IGNORECASE))
    offset_dist = _parse_distance_m(normalized)
    direction = _parse_direction(normalized)
    offset = {"x": 0.5, "y": 0.0, "z": 0.0}
    if direction is not None:
        d = offset_dist if offset_dist is not None else 0.5
        vec = direction[1]
        offset = {"x": round(vec[0] * d, 9), "y": round(vec[1] * d, 9), "z": round(vec[2] * d, 9)}
    elif offset_dist is not None:
        offset = {"x": offset_dist, "y": 0.0, "z": 0.0}

    args: dict[str, Any] = {
        "instance": target,
        "count": count,
        "mirror": mirror,
        "offset": offset,
        "source": normalized,
    }
    conf = base_conf + (0.04 if resolution == "explicit_id" else 0.02)
    return _finalize(
        action="duplicate",
        tool="duplicate_instance",
        arguments=args,
        raw_text=raw_text,
        normalized=normalized,
        language=language,
        confidence=conf,
        warnings=warnings,
        threshold=threshold,
        duration_s=duration_s,
    )


def _extract_planet_switch(
    *,
    raw_text: str,
    normalized: str,
    language: DetectedLanguage,
    base_conf: float,
    warnings: list[str],
    threshold: float,
    duration_s: float | None,
) -> VoiceAction:
    planet = _find_planet(normalized)
    if planet is None or planet not in BODY_IDS:
        return _needs_review(
            raw_text=raw_text,
            normalized=normalized,
            language=language,
            confidence=0.35,
            reason=f"지원되는 행성({', '.join(BODY_IDS)})을 찾지 못했습니다.",
            warnings=warnings,
            candidate_action="planet_switch",
            duration_s=duration_s,
        )

    args = {"planet": planet}
    conf = base_conf + 0.05
    return _finalize(
        action="planet_switch",
        tool="select_planet",
        arguments=args,
        raw_text=raw_text,
        normalized=normalized,
        language=language,
        confidence=conf,
        warnings=warnings,
        threshold=threshold,
        duration_s=duration_s,
    )


def _extract_run(
    *,
    raw_text: str,
    normalized: str,
    language: DetectedLanguage,
    base_conf: float,
    warnings: list[str],
    threshold: float,
    duration_s: float | None,
) -> VoiceAction:
    is_verdict = bool(re.search(r"판정|\b(?:verdict|judge|monte\s*carlo)\b", normalized, re.IGNORECASE))
    planet = _find_planet(normalized)
    seed = _parse_seed(normalized)

    if is_verdict:
        args: dict[str, Any] = {"mode": "verdict", "seed": seed if seed is not None else 0}
        if planet is not None:
            args["planet"] = planet
        tool = "request_verdict"
    else:
        run_duration = _parse_duration_s(normalized) or DEFAULT_RUN_DURATION_S
        args = {
            "mode": "preview",
            "duration_s": run_duration,
            "seed": seed if seed is not None else 0,
            "label": RUN_LABEL,
        }
        if planet is not None:
            args["planet"] = planet
        tool = "request_run"

    conf = base_conf + 0.06
    return _finalize(
        action="run",
        tool=tool,
        arguments=args,
        raw_text=raw_text,
        normalized=normalized,
        language=language,
        confidence=conf,
        warnings=warnings,
        threshold=threshold,
        duration_s=duration_s,
    )


# ---------------------------------------------------------------------------
# Validated Command builder (connects confirmed voice action -> Command path)
# ---------------------------------------------------------------------------


def _axis_angle_quaternion(axis: str, angle_deg: float) -> Quaternion:
    rad = math.radians(angle_deg)
    half = rad / 2.0
    s = math.sin(half)
    c = math.cos(half)
    if axis == "x":
        return Quaternion(w=c, x=s, y=0.0, z=0.0)
    if axis == "y":
        return Quaternion(w=c, x=0.0, y=s, z=0.0)
    return Quaternion(w=c, x=0.0, y=0.0, z=s)


def _quat_mul(a: Quaternion, b: Quaternion) -> Quaternion:
    w = a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z
    x = a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y
    y = a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x
    z = a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w
    norm = math.sqrt(w * w + x * x + y * y + z * z)
    return Quaternion(w=w / norm, x=x / norm, y=y / norm, z=z / norm)


def _fresh_instance_id(base: str, existing: set[str]) -> str:
    stem = re.sub(r"-\d+$", "", base)
    n = 1
    while f"{stem}-{n}" in existing:
        n += 1
    return f"{stem}-{n}"


def build_command(
    project: Project,
    action: VoiceAction,
    *,
    tools: EditTools | None = None,
) -> CommandBuildResult:
    """Turn a parsed `VoiceAction` into a validated `Command` (or run request) against `project`.

    Never mutates `project`. Validation goes through `EditTools` / `validate_command` (C-02c),
    the exact same path used by typed text and agent proposals.
    """
    if not action.is_executable:
        reasons = action.reasons or (
            Reason(
                code=ReasonCode.INVALID_COMMAND,
                message=action.review_prompt or f"{NEEDS_REVIEW_TAG} command is not ready for execution",
            ),
        )
        return CommandBuildResult(
            ok=False,
            action=action.action,
            summary=f"refused {action.action}: requires review or was rejected",
            reasons=reasons,
        )

    edit_tools = tools or EditTools()
    args = action.arguments

    if action.action == "add":
        count = int(args.get("count", 1))
        base_x = float(args["place"]["x"])
        base_y = float(args["place"]["y"])
        current = project
        edits: list[Any] = []
        for idx in range(count):
            call_args: dict[str, Any] = {
                "part": args["part"],
                "place": {"type": "on_ground", "x": round(base_x + idx * 0.5, 6), "y": base_y},
                "source": args.get("source", action.normalized),
            }
            if "material" in args:
                call_args["material"] = args["material"]
            res = edit_tools.run(current, "add_part", call_args)
            if not res.ok or res.command is None or res.project is None:
                return CommandBuildResult(
                    ok=False, action="add", summary=res.summary, reasons=res.reasons
                )
            edits.extend(res.command.commands if isinstance(res.command, CommandBatch) else (res.command,))
            current = res.project
        cmd: Command = edits[0] if len(edits) == 1 else CommandBatch(type="batch", commands=tuple(edits))
        try:
            applied = validate_command(project, cmd)
        except CommandRejected as e:
            return CommandBuildResult(ok=False, action="add", summary="add was refused by validator", reasons=e.reasons)
        return CommandBuildResult(
            ok=True,
            action="add",
            summary=f"add {count}x {args['part']!r}",
            command=cmd,
            project=applied.project,
        )

    if action.action == "delete":
        res = edit_tools.run(project, "remove_part", {"instance": args["instance"]})
        if not res.ok:
            return CommandBuildResult(ok=False, action="delete", summary=res.summary, reasons=res.reasons)
        return CommandBuildResult(
            ok=True,
            action="delete",
            summary=res.summary,
            command=res.command,
            project=res.project,
        )

    if action.action == "planet_switch":
        cmd = SelectPlanet(type="select_planet", planet=args["planet"])
        try:
            applied = validate_command(project, cmd)
        except CommandRejected as e:
            return CommandBuildResult(
                ok=False, action="planet_switch", summary="planet switch refused", reasons=e.reasons
            )
        return CommandBuildResult(
            ok=True,
            action="planet_switch",
            summary=f"switched planet to {args['planet']!r}",
            command=cmd,
            project=applied.project,
        )

    if action.action == "move":
        inst = next((i for i in project.design.instances if i.id == args["instance"]), None)
        if inst is None:
            return CommandBuildResult(
                ok=False,
                action="move",
                summary=f"no instance {args['instance']!r}",
                reasons=(Reason(code=ReasonCode.UNKNOWN_ID, message=f"no instance {args['instance']!r}"),),
            )
        pos = inst.pose.position
        if args["mode"] == "absolute":
            target_pos = args["position"]
            nx = float(target_pos["x"])
            ny = float(target_pos["y"])
            nz = float(target_pos.get("z", pos.z))
        else:
            delta = args["delta"]
            nx = pos.x + float(delta["x"])
            ny = pos.y + float(delta["y"])
            nz = pos.z + float(delta["z"])
        new_pose = Pose(
            position=WorldPosition(x=nx, y=ny, z=nz),
            orientation=inst.pose.orientation,
            badge=Badge.DECLARED,
            source=Source(ref=args.get("source", action.normalized), declared_by=VOICE_DECLARED_BY),
        )
        cmd = MoveInstance(type="move_instance", id=inst.id, pose=new_pose)
        try:
            applied = validate_command(project, cmd)
        except CommandRejected as e:
            return CommandBuildResult(ok=False, action="move", summary="move refused by validator", reasons=e.reasons)
        return CommandBuildResult(
            ok=True,
            action="move",
            summary=f"moved {inst.id!r} to ({nx:g}, {ny:g}, {nz:g}) m",
            command=cmd,
            project=applied.project,
        )

    if action.action == "rotate":
        inst = next((i for i in project.design.instances if i.id == args["instance"]), None)
        if inst is None:
            return CommandBuildResult(
                ok=False,
                action="rotate",
                summary=f"no instance {args['instance']!r}",
                reasons=(Reason(code=ReasonCode.UNKNOWN_ID, message=f"no instance {args['instance']!r}"),),
            )
        q_rot = _axis_angle_quaternion(args["axis"], float(args["angle_deg"]))
        new_ori = _quat_mul(q_rot, inst.pose.orientation)
        new_pose = Pose(
            position=inst.pose.position,
            orientation=new_ori,
            badge=Badge.DECLARED,
            source=Source(ref=args.get("source", action.normalized), declared_by=VOICE_DECLARED_BY),
        )
        cmd = MoveInstance(type="move_instance", id=inst.id, pose=new_pose)
        try:
            applied = validate_command(project, cmd)
        except CommandRejected as e:
            return CommandBuildResult(ok=False, action="rotate", summary="rotate refused by validator", reasons=e.reasons)
        return CommandBuildResult(
            ok=True,
            action="rotate",
            summary=f"rotated {inst.id!r} by {args['angle_deg']:g} deg around {args['axis']}",
            command=cmd,
            project=applied.project,
        )

    if action.action == "duplicate":
        inst = next((i for i in project.design.instances if i.id == args["instance"]), None)
        if inst is None:
            return CommandBuildResult(
                ok=False,
                action="duplicate",
                summary=f"no instance {args['instance']!r}",
                reasons=(Reason(code=ReasonCode.UNKNOWN_ID, message=f"no instance {args['instance']!r}"),),
            )
        count = int(args.get("count", 1))
        offset = args.get("offset", {"x": 0.5, "y": 0.0, "z": 0.0})
        dx, dy, dz = float(offset["x"]), float(offset["y"]), float(offset["z"])
        existing_ids = {i.id for i in project.design.instances}
        edits = []
        for idx in range(1, count + 1):
            new_id = _fresh_instance_id(inst.id, existing_ids)
            existing_ids.add(new_id)
            pose = Pose(
                position=WorldPosition(
                    x=inst.pose.position.x + dx * idx,
                    y=inst.pose.position.y + dy * idx,
                    z=inst.pose.position.z + dz * idx,
                ),
                orientation=inst.pose.orientation,
                badge=Badge.DECLARED,
                source=Source(ref=args.get("source", action.normalized), declared_by=VOICE_DECLARED_BY),
            )
            copy_inst = Instance(
                id=new_id,
                part=inst.part,
                parameters=inst.parameters,
                material=inst.material,
                pose=pose,
            )
            edits.append(AddInstance(type="add_instance", instance=copy_inst))
        cmd = edits[0] if len(edits) == 1 else CommandBatch(type="batch", commands=tuple(edits))
        try:
            applied = validate_command(project, cmd)
        except CommandRejected as e:
            return CommandBuildResult(
                ok=False, action="duplicate", summary="duplicate refused by validator", reasons=e.reasons
            )
        return CommandBuildResult(
            ok=True,
            action="duplicate",
            summary=f"duplicated {inst.id!r} {count} time(s)",
            command=cmd,
            project=applied.project,
        )

    if action.action == "run":
        req: dict[str, Any] = {"tool": action.tool}
        if args.get("mode") == "verdict":
            req["arguments"] = {"seed": int(args.get("seed", 0))}
        else:
            req["arguments"] = {
                "duration_s": float(args.get("duration_s", DEFAULT_RUN_DURATION_S)),
                "seed": int(args.get("seed", 0)),
            }
            req["is_verdict"] = False
            req["label"] = RUN_LABEL
        if "planet" in args:
            req["planet"] = args["planet"]
        return CommandBuildResult(
            ok=True,
            action="run",
            summary=f"ready to call {action.tool}",
            run_request=req,
            project=project,
        )

    return CommandBuildResult(
        ok=False,
        action=action.action,
        summary=f"unsupported action {action.action!r}",
        reasons=(Reason(code=ReasonCode.INVALID_COMMAND, message=f"unsupported action {action.action!r}"),),
    )


# ---------------------------------------------------------------------------
# Confirmation gate (I-01b DoD: display transcript -> confirm -> double-confirm delete)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class PendingVoiceCommand:
    """A staged voice command waiting for explicit user confirmation.

    Nothing executes until `status == "confirmed"`. Destructive (`delete`) actions require
    `confirmations == 2` (`required_confirmations == 2`).
    """

    token: str
    action: VoiceAction
    confirmations: int = 0
    status: Literal["awaiting_confirmation", "awaiting_second_confirmation", "confirmed", "cancelled", "needs_review", "rejected"] = "awaiting_confirmation"
    display_transcript: str = ""

    @property
    def is_confirmed(self) -> bool:
        return self.status == "confirmed"

    @property
    def remaining_confirmations(self) -> int:
        if self.status in ("confirmed", "cancelled", "rejected", "needs_review"):
            return 0
        return max(0, self.action.required_confirmations - self.confirmations)


class VoiceConfirmationFlow:
    """Stateful confirmation gate between STT transcription and the validated Command path.

    Implements the I-01b DoD invariant:
    1. Stage a transcript (`stage`): parses it and displays `display_transcript` to the user.
       Nothing is executed.
    2. User may edit the recognized transcript (`edit_transcript`) before confirming.
    3. User explicitly confirms (`confirm`):
       - Non-destructive commands become `"confirmed"` after 1 confirmation.
       - Destructive (`delete`) commands move to `"awaiting_second_confirmation"` after the 1st
         and become `"confirmed"` only after a 2nd explicit confirmation.
       - `needs_review` and `rejected` entries cannot be confirmed directly; the user must
         edit the transcript or cancel.
    4. User may cancel (`cancel`) at any time.
    """

    def __init__(self, *, confidence_threshold: float = DEFAULT_CONFIDENCE_THRESHOLD) -> None:
        self._threshold = confidence_threshold
        self._pending: dict[str, PendingVoiceCommand] = {}

    def stage(
        self,
        transcript: Transcript | str,
        *,
        project: Project | None = None,
        selected_instance: str | None = None,
        library_ids: Sequence[str] | None = None,
    ) -> PendingVoiceCommand:
        action = extract_voice_command(
            transcript,
            project=project,
            selected_instance=selected_instance,
            library_ids=library_ids,
            confidence_threshold=self._threshold,
        )
        token = f"vc-{uuid.uuid4().hex[:12]}"
        status: Literal[
            "awaiting_confirmation",
            "awaiting_second_confirmation",
            "confirmed",
            "cancelled",
            "needs_review",
            "rejected",
        ]
        if action.status == "rejected":
            status = "rejected"
        elif action.status == "needs_review":
            status = "needs_review"
        else:
            status = "awaiting_confirmation"
        entry = PendingVoiceCommand(
            token=token,
            action=action,
            confirmations=0,
            status=status,
            display_transcript=action.normalized,
        )
        self._pending[token] = entry
        return entry

    def get(self, token: str) -> PendingVoiceCommand:
        if token not in self._pending:
            raise KeyError(f"unknown voice command token {token!r}")
        return self._pending[token]

    def edit_transcript(
        self,
        token: str,
        new_text: str,
        *,
        project: Project | None = None,
        selected_instance: str | None = None,
        library_ids: Sequence[str] | None = None,
    ) -> PendingVoiceCommand:
        """Re-parse after the user corrects a misrecognized transcript; resets confirmations to 0."""
        prev = self.get(token)
        if prev.status == "cancelled":
            raise ValueError("cannot edit a cancelled voice command")
        action = extract_voice_command(
            new_text,
            project=project,
            selected_instance=selected_instance,
            library_ids=library_ids,
            confidence_threshold=self._threshold,
        )
        status: Literal[
            "awaiting_confirmation",
            "awaiting_second_confirmation",
            "confirmed",
            "cancelled",
            "needs_review",
            "rejected",
        ] = (
            "rejected"
            if action.status == "rejected"
            else "needs_review"
            if action.status == "needs_review"
            else "awaiting_confirmation"
        )
        updated = PendingVoiceCommand(
            token=token,
            action=action,
            confirmations=0,
            status=status,
            display_transcript=action.normalized,
        )
        self._pending[token] = updated
        return updated

    def confirm(self, token: str) -> PendingVoiceCommand:
        """Record one explicit user confirmation. Delete actions require two confirmations."""
        entry = self.get(token)
        if entry.status in ("cancelled", "rejected", "needs_review"):
            return entry
        if entry.status == "confirmed":
            return entry
        count = entry.confirmations + 1
        if count >= entry.action.required_confirmations:
            updated = replace(entry, confirmations=count, status="confirmed")
        else:
            updated = replace(entry, confirmations=count, status="awaiting_second_confirmation")
        self._pending[token] = updated
        return updated

    def cancel(self, token: str) -> PendingVoiceCommand:
        entry = self.get(token)
        updated = replace(entry, status="cancelled")
        self._pending[token] = updated
        return updated


__all__ = [
    "DEFAULT_CONFIDENCE_THRESHOLD",
    "DEFAULT_RUN_DURATION_S",
    "MAX_DUPLICATE_COUNT",
    "MIN_RELIABLE_AUDIO_S",
    "NEEDS_REVIEW_TAG",
    "SUPPORTED_ACTIONS",
    "VOICE_DECLARED_BY",
    "ActionKind",
    "CommandBuildResult",
    "DetectedLanguage",
    "ParseStatus",
    "PendingVoiceCommand",
    "VoiceAction",
    "VoiceConfirmationFlow",
    "build_command",
    "detect_language",
    "extract_voice_command",
    "normalize_transcript",
]
