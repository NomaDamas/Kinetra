"""Korean & English spoken number and SI unit normalization and voice-vs-text parity (I-01e).

Architectural decision (I-01e, `docs/decisions/stt.md` conclusion 3):
- **STT (`transcriber.py`) NEVER rewrites numbers or units.** `Transcriber.transcribe` returns
  verbatim recognition text as an untrusted string, regardless of whether an STT backend wrote
  `"2킬로그램"`, `"2kg"`, `"이 킬로그램"`, `"네 개"`, `"4개"`, `"500뉴턴"`, or `"500N"`.
- **Normalization lives in one place on the text/command parser path** (this module, used ahead
  of or alongside `kinetra_engine.stt.commands.extract_voice_command` and downstream text parsers).
- **SI-only conversion, honest ambiguity handling (V1/V2/V3).**
  `normalize_spoken_quantities` converts spoken Sino-Korean, native Korean, and English numerals
  plus SI/non-SI unit spellings into canonical SI quantities (`kg`, `m`, `N`, `s`, `rad`, `deg`,
  `%` -> dimensionless ratio, counts `개`). When a number has **no unit** in a quantity-bearing
  context (for example, `"지붕 질량을 2로 바꿔 줘"` or `"오른쪽으로 2 이동해 줘"`), it does **not**
  guess a unit; it records an explicit `AmbiguousQuantity` entry with a `[확인 필요]` prompt so
  the caller asks the user back.
"""

from __future__ import annotations

import math
import re
import unicodedata
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal

from kinetra_core import Project
from kinetra_core.conventions import Unit
from kinetra_engine.agent.edit_tools import EditTools
from kinetra_engine.stt.commands import (
    NEEDS_REVIEW_TAG,
    VoiceAction,
    build_command,
    extract_voice_command,
)
from kinetra_engine.stt.transcriber import Transcript

# ---------------------------------------------------------------------------
# Architectural boundary constant (I-01e DoD)
# ---------------------------------------------------------------------------

NORMALIZATION_BOUNDARY = "text_command_parser"
"""Single owner of spoken number/unit normalization: the text/command parser path, never `transcriber.py`."""

# ---------------------------------------------------------------------------
# Korean (Sino-Korean & native) and English numeral lexicons
# ---------------------------------------------------------------------------

_SINO_DIGITS: dict[str, int] = {
    "영": 0,
    "공": 0,
    "일": 1,
    "이": 2,
    "삼": 3,
    "사": 4,
    "오": 5,
    "육": 6,
    "륙": 6,
    "칠": 7,
    "팔": 8,
    "구": 9,
}

_SINO_SMALL_UNITS: dict[str, int] = {
    "십": 10,
    "백": 100,
    "천": 1000,
}

_SINO_LARGE_UNITS: dict[str, int] = {
    "만": 10_000,
    "억": 100_000_000,
}

# Native Korean cardinal & determiner forms (1..99)
_NATIVE_ONES: dict[str, int] = {
    "하나": 1,
    "한": 1,
    "둘": 2,
    "두": 2,
    "셋": 3,
    "세": 3,
    "석": 3,
    "넷": 4,
    "네": 4,
    "넉": 4,
    "다섯": 5,
    "여섯": 6,
    "일곱": 7,
    "여덟": 8,
    "여덜": 8,
    "아홉": 9,
}

_NATIVE_TENS: dict[str, int] = {
    "열": 10,
    "스물": 20,
    "스무": 20,
    "서른": 30,
    "마흔": 40,
    "쉰": 50,
    "예순": 60,
    "일흔": 70,
    "여든": 80,
    "아흔": 90,
}

_ENGLISH_NUMBERS: dict[str, int] = {
    "zero": 0,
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
    "eleven": 11,
    "twelve": 12,
    "thirteen": 13,
    "fourteen": 14,
    "fifteen": 15,
    "sixteen": 16,
    "seventeen": 17,
    "eighteen": 18,
    "nineteen": 19,
    "twenty": 20,
    "thirty": 30,
    "forty": 40,
    "fifty": 50,
    "sixty": 60,
    "seventy": 70,
    "eighty": 80,
    "ninety": 90,
    "hundred": 100,
}

# ---------------------------------------------------------------------------
# Unit specifications -> canonical SI target
# ---------------------------------------------------------------------------

QuantityKind = Literal[
    "mass",
    "length",
    "force",
    "time",
    "angle",
    "ratio",
    "count",
    "speed",
    "pressure",
    "torque",
    "energy",
    "power",
    "voltage",
    "current",
]


@dataclass(frozen=True)
class UnitSpec:
    """Conversion rule from a spoken/typed unit token to a canonical SI unit."""

    kind: QuantityKind
    si_unit: Unit
    scale: float
    canonical_symbol: str
    # For angles, `extract_voice_command` consumes degrees in text (e.g. "90도") while SI stores radians.
    # `text_symbol` and `text_scale` format the canonical normalized text sent to text parsers.
    text_symbol: str | None = None
    text_scale: float | None = None


_MASS_KG = UnitSpec(kind="mass", si_unit=Unit.KG, scale=1.0, canonical_symbol="kg")
_MASS_G = UnitSpec(kind="mass", si_unit=Unit.KG, scale=1e-3, canonical_symbol="kg")
_MASS_MG = UnitSpec(kind="mass", si_unit=Unit.KG, scale=1e-6, canonical_symbol="kg")
_MASS_T = UnitSpec(kind="mass", si_unit=Unit.KG, scale=1e3, canonical_symbol="kg")

_LEN_M = UnitSpec(kind="length", si_unit=Unit.M, scale=1.0, canonical_symbol="m")
_LEN_CM = UnitSpec(kind="length", si_unit=Unit.M, scale=1e-2, canonical_symbol="m")
_LEN_MM = UnitSpec(kind="length", si_unit=Unit.M, scale=1e-3, canonical_symbol="m")
_LEN_KM = UnitSpec(kind="length", si_unit=Unit.M, scale=1e3, canonical_symbol="m")

_FORCE_N = UnitSpec(kind="force", si_unit=Unit.N, scale=1.0, canonical_symbol="N")
_FORCE_KN = UnitSpec(kind="force", si_unit=Unit.N, scale=1e3, canonical_symbol="N")

_TIME_S = UnitSpec(kind="time", si_unit=Unit.S, scale=1.0, canonical_symbol="s")
_TIME_MS = UnitSpec(kind="time", si_unit=Unit.S, scale=1e-3, canonical_symbol="s")
_TIME_MIN = UnitSpec(kind="time", si_unit=Unit.S, scale=60.0, canonical_symbol="s")

_ANGLE_DEG = UnitSpec(
    kind="angle",
    si_unit=Unit.RAD,
    scale=math.pi / 180.0,
    canonical_symbol="rad",
    text_symbol="도",
    text_scale=1.0,
)
_ANGLE_RAD = UnitSpec(
    kind="angle",
    si_unit=Unit.RAD,
    scale=1.0,
    canonical_symbol="rad",
    text_symbol="도",
    text_scale=180.0 / math.pi,
)

_RATIO_PCT = UnitSpec(
    kind="ratio",
    si_unit=Unit.ONE,
    scale=0.01,
    canonical_symbol="1",
    text_symbol="%",
    text_scale=1.0,
)

_COUNT_EA = UnitSpec(
    kind="count",
    si_unit=Unit.ONE,
    scale=1.0,
    canonical_symbol="1",
    text_symbol="개",
    text_scale=1.0,
)

_SPEED_MPS = UnitSpec(kind="speed", si_unit=Unit.M_PER_S, scale=1.0, canonical_symbol="m/s")
_PRESSURE_PA = UnitSpec(kind="pressure", si_unit=Unit.PA, scale=1.0, canonical_symbol="Pa")
_PRESSURE_KPA = UnitSpec(kind="pressure", si_unit=Unit.PA, scale=1e3, canonical_symbol="Pa")
_TORQUE_NM = UnitSpec(kind="torque", si_unit=Unit.N_M, scale=1.0, canonical_symbol="N*m")
_ENERGY_J = UnitSpec(kind="energy", si_unit=Unit.J, scale=1.0, canonical_symbol="J")
_POWER_W = UnitSpec(kind="power", si_unit=Unit.W, scale=1.0, canonical_symbol="W")
_VOLT_V = UnitSpec(kind="voltage", si_unit=Unit.V, scale=1.0, canonical_symbol="V")
_AMP_A = UnitSpec(kind="current", si_unit=Unit.A, scale=1.0, canonical_symbol="A")

# Unit token map (case-insensitive lookup for ASCII; exact for Korean).
# Longer aliases always take precedence when compiled into regex.
UNIT_ALIASES: dict[str, UnitSpec] = {
    # Mass -> kg
    "킬로그램": _MASS_KG,
    "키로그램": _MASS_KG,
    "킬로그람": _MASS_KG,
    "키로그람": _MASS_KG,
    "킬로": _MASS_KG,
    "키로": _MASS_KG,
    "kilograms": _MASS_KG,
    "kilogram": _MASS_KG,
    "kg": _MASS_KG,
    "밀리그램": _MASS_MG,
    "밀리그람": _MASS_MG,
    "milligrams": _MASS_MG,
    "milligram": _MASS_MG,
    "mg": _MASS_MG,
    "그램": _MASS_G,
    "그람": _MASS_G,
    "grams": _MASS_G,
    "gram": _MASS_G,
    "g": _MASS_G,
    "톤": _MASS_T,
    "tonnes": _MASS_T,
    "tonne": _MASS_T,
    # Length -> m
    "킬로미터": _LEN_KM,
    "키로미터": _LEN_KM,
    "kilometers": _LEN_KM,
    "kilometer": _LEN_KM,
    "kilometres": _LEN_KM,
    "kilometre": _LEN_KM,
    "km": _LEN_KM,
    "밀리미터": _LEN_MM,
    "미리미터": _LEN_MM,
    "밀리": _LEN_MM,
    "미리": _LEN_MM,
    "millimeters": _LEN_MM,
    "millimeter": _LEN_MM,
    "millimetres": _LEN_MM,
    "millimetre": _LEN_MM,
    "mm": _LEN_MM,
    "센티미터": _LEN_CM,
    "센치미터": _LEN_CM,
    "센티": _LEN_CM,
    "센치": _LEN_CM,
    "centimeters": _LEN_CM,
    "centimeter": _LEN_CM,
    "centimetres": _LEN_CM,
    "centimetre": _LEN_CM,
    "cm": _LEN_CM,
    "미터": _LEN_M,
    "메타": _LEN_M,
    "meters": _LEN_M,
    "meter": _LEN_M,
    "metres": _LEN_M,
    "metre": _LEN_M,
    "m": _LEN_M,
    # Force -> N
    "킬로뉴턴": _FORCE_KN,
    "킬로뉴톤": _FORCE_KN,
    "kilonewtons": _FORCE_KN,
    "kilonewton": _FORCE_KN,
    "kn": _FORCE_KN,
    "뉴턴": _FORCE_N,
    "뉴톤": _FORCE_N,
    "newtons": _FORCE_N,
    "newton": _FORCE_N,
    "n": _FORCE_N,
    # Time -> s
    "밀리초": _TIME_MS,
    "milliseconds": _TIME_MS,
    "millisecond": _TIME_MS,
    "ms": _TIME_MS,
    "초": _TIME_S,
    "seconds": _TIME_S,
    "second": _TIME_S,
    "secs": _TIME_S,
    "sec": _TIME_S,
    "s": _TIME_S,
    "분": _TIME_MIN,
    "minutes": _TIME_MIN,
    "minute": _TIME_MIN,
    "min": _TIME_MIN,
    # Angle -> rad (canonical SI; text formatted as degrees for commands.py compatibility)
    "라디안": _ANGLE_RAD,
    "radians": _ANGLE_RAD,
    "radian": _ANGLE_RAD,
    "rad": _ANGLE_RAD,
    "도": _ANGLE_DEG,
    "°": _ANGLE_DEG,
    "degrees": _ANGLE_DEG,
    "degree": _ANGLE_DEG,
    "deg": _ANGLE_DEG,
    # Ratio / percent -> dimensionless Unit.ONE (0.30 for 30%)
    "퍼센트": _RATIO_PCT,
    "프로": _RATIO_PCT,
    "percent": _RATIO_PCT,
    "%": _RATIO_PCT,
    # Count -> dimensionless Unit.ONE
    "개": _COUNT_EA,
    # Compound / derived SI units
    "미터퍼세크": _SPEED_MPS,
    "m/s": _SPEED_MPS,
    "킬로파스칼": _PRESSURE_KPA,
    "kpa": _PRESSURE_KPA,
    "파스칼": _PRESSURE_PA,
    "pa": _PRESSURE_PA,
    "뉴턴미터": _TORQUE_NM,
    "n*m": _TORQUE_NM,
    "nm": _TORQUE_NM,
    "줄": _ENERGY_J,
    "joules": _ENERGY_J,
    "joule": _ENERGY_J,
    "와트": _POWER_W,
    "watts": _POWER_W,
    "watt": _POWER_W,
    "볼트": _VOLT_V,
    "volts": _VOLT_V,
    "volt": _VOLT_V,
    "암페어": _AMP_A,
    "amperes": _AMP_A,
    "ampere": _AMP_A,
}

# Context clues that imply a physical dimension was intended, so a bare unitless number is ambiguous
_DIMENSION_CONTEXT_HINTS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"질량|무게|mass|weight", re.IGNORECASE), "질량 단위(예: kg, g)를 명시해 주세요."),
    (re.compile(r"이동|옮겨|옮기|밀어|당겨|올려|내려|거리|간격|길이|두께|반지름|높이|너비|move|shift|distance|length", re.IGNORECASE), "길이 단위(예: m, cm, mm)를 명시해 주세요."),
    (re.compile(r"하중|힘|추력|force|load|thrust", re.IGNORECASE), "힘 단위(예: N, kN)를 명시해 주세요."),
    (re.compile(r"회전|돌려|돌리|각도|rotate|turn|angle", re.IGNORECASE), "각도 단위(예: 도, rad)를 명시해 주세요."),
    (re.compile(r"시뮬레이션|시뮬|실행|동안|시간|duration|run\s+for", re.IGNORECASE), "시간 단위(예: 초, s)를 명시해 주세요."),
)

# Bare numbers that are legitimately dimensionless (instance IDs, seeds, dates, scores, coordinates)
_ALLOWED_BARE_NUMBER_RE = re.compile(
    r"(?:(?:시드|seed)\s*(?:=|:)?\s*[+-]?\d+)"
    r"|(?:[a-z][a-z0-9_-]*-\d+)"
    r"|(?:\d+\s*(?:년|월|일|세트|번|회|차|단계|시)(?=$|[\s,.!?)\]}]|에|에서|부터|까지|까지이|까지다|동안|으로|로|을|를|은|는|이|가|의|도|만|과|와))"
    r"|(?:\(\s*[+-]?\d+(?:\.\d+)?\s*,\s*[+-]?\d+(?:\.\d+)?(?:\s*,\s*[+-]?\d+(?:\.\d+)?)?\s*\))"
    r"|(?:[xyz]\s*(?:=|:)\s*[+-]?\d+(?:\.\d+)?)"
    r"|(?:\d+\s*(?:대|-)\s*\d+)",
    re.IGNORECASE,
)

# ---------------------------------------------------------------------------
# Result dataclasses
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class NormalizedQuantity:
    """One recognized spoken or typed quantity converted to canonical SI."""

    raw: str
    raw_number: str
    raw_unit: str
    kind: QuantityKind
    si_value: float
    si_unit: Unit
    canonical_text: str
    span: tuple[int, int]


@dataclass(frozen=True)
class AmbiguousQuantity:
    """A unitless number in a quantity-bearing utterance that must not be guessed."""

    raw_number: str
    numeric_value: float
    span: tuple[int, int]
    prompt: str


@dataclass(frozen=True)
class QuantityNormalizationResult:
    """Output of `normalize_spoken_quantities` on one text/transcript string."""

    original: str
    normalized_text: str
    quantities: tuple[NormalizedQuantity, ...] = ()
    ambiguous: tuple[AmbiguousQuantity, ...] = ()

    @property
    def needs_clarification(self) -> bool:
        return len(self.ambiguous) > 0

    @property
    def clarification_prompt(self) -> str:
        if not self.ambiguous:
            return ""
        return " ".join(a.prompt for a in self.ambiguous)

    def to_json(self) -> dict[str, Any]:
        return {
            "original": self.original,
            "normalized_text": self.normalized_text,
            "quantities": [
                {
                    "raw": q.raw,
                    "kind": q.kind,
                    "si_value": q.si_value,
                    "si_unit": q.si_unit.value,
                    "canonical_text": q.canonical_text,
                }
                for q in self.quantities
            ],
            "ambiguous": [
                {
                    "raw_number": a.raw_number,
                    "numeric_value": a.numeric_value,
                    "prompt": a.prompt,
                }
                for a in self.ambiguous
            ],
            "needs_clarification": self.needs_clarification,
        }


# ---------------------------------------------------------------------------
# Number parsing: Sino-Korean, native Korean, Arabic, mixed, decimals
# ---------------------------------------------------------------------------


def _parse_sino_integer(token: str) -> int | None:
    """Parse a Sino-Korean integer such as `'오백'`, `'이십오'`, `'일만'`, `'삼천이백'`, `'구십'`, `'영'`."""
    s = token.strip()
    if not s:
        return None
    if s in ("영", "공"):
        return 0

    # Mixed Arabic + Korean scale unit, e.g. "1만", "5백", "2천5백"
    if re.fullmatch(r"(?:\d+(?:[십백천만억])?)+", s):
        return _parse_mixed_arabic_korean(s)

    total = 0
    section = 0
    current = 0
    seen_any = False

    for ch in s:
        if ch in _SINO_DIGITS:
            current = _SINO_DIGITS[ch]
            seen_any = True
        elif ch in _SINO_SMALL_UNITS:
            unit_val = _SINO_SMALL_UNITS[ch]
            section += (current if current != 0 else 1) * unit_val
            current = 0
            seen_any = True
        elif ch in _SINO_LARGE_UNITS:
            unit_val = _SINO_LARGE_UNITS[ch]
            section += current
            total += (section if section != 0 else 1) * unit_val
            section = 0
            current = 0
            seen_any = True
        else:
            return None

    if not seen_any:
        return None
    return total + section + current


def _parse_mixed_arabic_korean(token: str) -> int | None:
    """Parse hybrid forms seen in Korean STT such as `'1만'`, `'5백'`, `'2천5백'`."""
    parts = re.findall(r"(\d+)|([십백천만억])", token)
    if not parts or "".join(a + b for a, b in parts) != token:
        return None
    total = 0
    section = 0
    current = 0
    has_current = False
    for num_s, unit_s in parts:
        if num_s:
            current = int(num_s)
            has_current = True
        elif unit_s in _SINO_SMALL_UNITS:
            section += (current if has_current else 1) * _SINO_SMALL_UNITS[unit_s]
            current = 0
            has_current = False
        elif unit_s in _SINO_LARGE_UNITS:
            section += current if has_current else 0
            total += (section if section != 0 else 1) * _SINO_LARGE_UNITS[unit_s]
            section = 0
            current = 0
            has_current = False
        else:
            return None
    return total + section + (current if has_current else 0)


def _parse_native_integer(token: str) -> int | None:
    """Parse native Korean numbers 1..99 such as `'네'`, `'세'`, `'스물다섯'`, `'열두'`."""
    s = re.sub(r"\s+", "", token.strip())
    if not s:
        return None
    if s in _NATIVE_ONES:
        return _NATIVE_ONES[s]
    if s in _NATIVE_TENS:
        return _NATIVE_TENS[s]
    for ten_word, ten_val in sorted(_NATIVE_TENS.items(), key=lambda kv: len(kv[0]), reverse=True):
        if s.startswith(ten_word):
            rest = s[len(ten_word) :]
            if rest in _NATIVE_ONES:
                return ten_val + _NATIVE_ONES[rest]
    return None


def _parse_english_number(token: str) -> float | None:
    """Parse simple English number words (e.g. `'two'`, `'forty five'`, `'one point five'`)."""
    cleaned = token.strip().lower().replace("-", " ")
    if not cleaned:
        return None
    if " point " in cleaned:
        int_s, frac_s = cleaned.split(" point ", 1)
        int_v = _parse_english_integer(int_s)
        if int_v is None:
            return None
        frac_digits: list[str] = []
        for w in frac_s.split():
            if w in _ENGLISH_NUMBERS and _ENGLISH_NUMBERS[w] < 10:
                frac_digits.append(str(_ENGLISH_NUMBERS[w]))
            else:
                return None
        if not frac_digits:
            return None
        return float(f"{int_v}.{''.join(frac_digits)}")
    val = _parse_english_integer(cleaned)
    return float(val) if val is not None else None


def _parse_english_integer(text: str) -> int | None:
    words = text.strip().split()
    if not words:
        return None
    total = 0
    current = 0
    for w in words:
        if w == "and":
            continue
        if w not in _ENGLISH_NUMBERS:
            return None
        val = _ENGLISH_NUMBERS[w]
        if val == 100:
            current = (current if current != 0 else 1) * 100
        else:
            current += val
    total += current
    return total


def _parse_spoken_decimal_digits(frac_text: str) -> str | None:
    """Parse spoken fractional digits after `'점'` or `'.'`, e.g. `'오'` -> `'5'`, `'이오'` -> `'25'`."""
    s = re.sub(r"\s+", "", frac_text.strip())
    if not s:
        return None
    if re.fullmatch(r"\d+", s):
        return s
    digits: list[str] = []
    for ch in s:
        if ch.isdigit():
            digits.append(ch)
        elif ch in _SINO_DIGITS:
            digits.append(str(_SINO_DIGITS[ch]))
        else:
            return None
    return "".join(digits)


def parse_spoken_number(text: str) -> float | None:
    """Parse an Arabic, Sino-Korean, native Korean, hybrid, or English spoken numeral into a float.

    Examples:
        `'2'` -> `2.0`
        `'2.5'` -> `2.5`
        `'이 점 오'` / `'이점오'` -> `2.5`
        `'영점오'` / `'영 점 오'` -> `0.5`
        `'오백'` -> `500.0`
        `'네'` -> `4.0`
        `'스물다섯'` -> `25.0`
        `'1만'` / `'일만'` -> `10000.0`
        `'마이너스 영점오'` -> `-0.5`
    """
    s = unicodedata.normalize("NFKC", text).strip()
    if not s:
        return None

    sign = 1.0
    neg_m = re.match(r"^(?:마이너스|음수|-)\s*", s)
    if neg_m:
        sign = -1.0
        s = s[neg_m.end() :].strip()
    elif s.startswith("+"):
        s = s[1:].strip()

    if not s:
        return None

    # Plain Arabic decimal/integer (with optional thousands commas like 1,000)
    compact = s.replace(",", "")
    if re.fullmatch(r"\d+(?:\.\d+)?", compact):
        val = float(compact)
        return sign * val if math.isfinite(val) else None

    # Spoken decimal with "점" (e.g., "이 점 오", "영점오", "2점5", "이점5")
    if "점" in s:
        parts = s.split("점", 1)
        int_part = re.sub(r"\s+", "", parts[0])
        frac_part = re.sub(r"\s+", "", parts[1])
        if not int_part or not frac_part:
            return None
        if re.fullmatch(r"\d+", int_part):
            int_val: int | None = int(int_part)
        else:
            int_val = _parse_sino_integer(int_part)
            if int_val is None:
                int_val = _parse_native_integer(int_part)
        frac_digits = _parse_spoken_decimal_digits(frac_part)
        if int_val is None or frac_digits is None:
            return None
        return sign * float(f"{int_val}.{frac_digits}")

    # Compact Korean integer (Sino-Korean, hybrid, or native)
    no_space = re.sub(r"\s+", "", s)
    if no_space:
        sino = _parse_sino_integer(no_space)
        if sino is not None:
            return sign * float(sino)
        native = _parse_native_integer(no_space)
        if native is not None:
            return sign * float(native)

    # English number words
    en = _parse_english_number(s)
    if en is not None:
        return sign * en

    return None


# ---------------------------------------------------------------------------
# Regex construction for quantity matching
# ---------------------------------------------------------------------------

_SINO_CHARS = "영공일이삼사오육륙칠팔구십백천만억"
_SINO_WORD = rf"[{_SINO_CHARS}]+"

_NATIVE_TEN_ALT = "|".join(sorted(_NATIVE_TENS, key=len, reverse=True))
_NATIVE_ONE_ALT = "|".join(sorted(_NATIVE_ONES, key=len, reverse=True))
_NATIVE_WORD = rf"(?:(?:{_NATIVE_TEN_ALT})\s*(?:{_NATIVE_ONE_ALT})?|{_NATIVE_ONE_ALT})"

_EN_WORD_ALT = "|".join(sorted(_ENGLISH_NUMBERS, key=len, reverse=True))
_EN_NUMBER_EXPR = rf"(?:{_EN_WORD_ALT})(?:[\s-]+(?:and\s+)?(?:{_EN_WORD_ALT}|point))*"

# Number expressions allowed right before a unit token
_ARABIC_OR_HYBRID = r"(?:[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?|[+-]?\d+(?:\.\d+)?(?:[십백천만억](?:\d+[십백천만억]?)*)?)"
_KOREAN_DECIMAL = rf"(?:(?:마이너스\s*)?(?:\d+|{_SINO_WORD})\s*점\s*(?:\d+|[{_SINO_CHARS}]+))"
_KOREAN_INT = rf"(?:(?:마이너스\s*)?(?:{_NATIVE_WORD}|{_SINO_WORD}))"

_NUMBER_EXPR = rf"(?:{_KOREAN_DECIMAL}|{_ARABIC_OR_HYBRID}|{_KOREAN_INT}|{_EN_NUMBER_EXPR})"

# Sort unit tokens longest-first so "킬로그램" matches before "그램", "밀리미터" before "미터", "cm" before "m"
_UNIT_TOKENS_SORTED = sorted(UNIT_ALIASES, key=len, reverse=True)
_ASCII_UNITS = [u for u in _UNIT_TOKENS_SORTED if re.fullmatch(r"[A-Za-z/*]+", u)]
_NON_ASCII_UNITS = [u for u in _UNIT_TOKENS_SORTED if u not in _ASCII_UNITS]

_ASCII_UNIT_ALT = "|".join(re.escape(u) for u in _ASCII_UNITS)
_NON_ASCII_UNIT_ALT = "|".join(re.escape(u) for u in _NON_ASCII_UNITS)

# ASCII units require a right boundary that isn't another ASCII letter (so "5m" doesn't eat "5meters" partially,
# and "2n" doesn't match inside "2nd"). Korean units allow Korean particles after them ("2킬로그램으로", "500뉴턴을").
# Special care for single-char Korean units ("도", "초", "분", "개", "줄"): must not be followed by a Hangul syllable
# that forms another word (e.g., "2도" + "로" is particle ok, "2개" + "를" ok; avoid matching inside "이도류" unless valid).
_KO_PARTICLE_AFTER = r"(?=$|[\s,.!?)\]}]|으로|로|을|를|은|는|이|가|에|에서|의|도|만|과|와|부터|까지|쯤|씩|씩이나|짜리|정도|이나|나|이며|이고|인데|씩|더)"

_UNIT_EXPR = (
    rf"(?:"
    rf"(?:{_ASCII_UNIT_ALT})(?![A-Za-z])"
    rf"|(?:{_NON_ASCII_UNIT_ALT}){_KO_PARTICLE_AFTER}"
    rf")"
)

# Left boundary: start of string, whitespace, punctuation, or Korean/Latin boundary (so we don't match "이" inside "다리의" or "팔" inside "팔꿈치")
_QUANTITY_RE = re.compile(
    rf"(?P<prefix>^|[\s(\[{{=:,])"
    rf"(?P<number>{_NUMBER_EXPR})\s*"
    rf"(?P<unit>{_UNIT_EXPR})",
    re.IGNORECASE,
)

# Extra pass for attached particle/word before Arabic digits without space, e.g. "x=0.5m" or "질량2kg" or "바퀴4개"
_ATTACHED_ARABIC_QUANTITY_RE = re.compile(
    rf"(?<![0-9A-Za-z._-])"
    rf"(?P<number>{_ARABIC_OR_HYBRID})\s*"
    rf"(?P<unit>{_UNIT_EXPR})",
    re.IGNORECASE,
)

# Detect standalone unitless Arabic or spoken numbers in quantity-bearing sentences
_BARE_ARABIC_RE = re.compile(r"(?<![A-Za-z0-9_.\-])([+-]?\d+(?:\.\d+)?)(?![A-Za-z0-9_.])")


def _format_number(val: float) -> str:
    """Format a float cleanly without scientific notation noise or trailing `.0`."""
    rounded = round(val, 9)
    if abs(rounded) < 1e-12:
        rounded = 0.0
    if rounded == int(rounded):
        return str(int(rounded))
    text = f"{rounded:.9f}".rstrip("0").rstrip(".")
    return text


def _format_canonical_text(value_in_raw_unit: float, spec: UnitSpec) -> str:
    """Render the canonical replacement token for text command parsers."""
    if spec.text_symbol is not None and spec.text_scale is not None:
        scaled = value_in_raw_unit * spec.text_scale
        return f"{_format_number(scaled)}{spec.text_symbol}"
    si_val = value_in_raw_unit * spec.scale
    return f"{_format_number(si_val)}{spec.canonical_symbol}"


def _lookup_unit(unit_token: str) -> UnitSpec | None:
    if unit_token in UNIT_ALIASES:
        return UNIT_ALIASES[unit_token]
    low = unit_token.lower()
    return UNIT_ALIASES.get(low)


def _is_false_positive_korean_word(num_token: str, unit_token: str, full_text: str, start: int) -> bool:
    """Guard against common Korean words accidentally matching `<korean-num><1-char-unit>`.

    Examples:
    - `"이 도"` / `"이 분"` / `"한 번"` / `"이 초"` in non-quantity prose
    - `"이"` ("this") immediately before a Korean noun like `"이 개"`, `"이 도"` -> only avoid
      `"이"` + `"도"` / `"분"` when `"이"` is demonstrative, while `"이 킬로그램"` / `"이 미터"` / `"이 초"` / `"이 뉴턴"`
      remain valid spoken numbers.
    """
    nt = num_token.strip()
    ut = unit_token.strip()
    # Native Korean determiner "한" + "분" is polite "one person", not 1 minute;
    # "이" + "개" is demonstrative; "이" + "분" is polite "this person" unless in time/simulation context.
    if nt == "이" and ut == "개":
        return True
    if nt == "이" and ut == "분":
        if not re.search(r"시뮬레이션|시뮬|실행|동안|시간|대기|지연|duration|run|sim", full_text, re.IGNORECASE):
            return True
    if nt == "한" and ut == "분":
        return True
    # "사" + "도" etc. inside compound words is already blocked by left-boundary check,
    # but guard single-syllable Sino "일/이/사/오" + "도" ("일도 없다", "이도 저도")
    if nt in ("일", "이") and ut == "도":
        # Check if rotation/angle context exists in the sentence
        if not re.search(r"회전|돌려|돌리|각도|기울|축|rotate|angle|yaw|pitch|roll", full_text, re.IGNORECASE):
            return True
    return False


def _find_dimension_hint(text: str) -> str | None:
    for pat, hint in _DIMENSION_CONTEXT_HINTS:
        if pat.search(text):
            return hint
    return None


def _overlaps(span: tuple[int, int], occupied: Sequence[tuple[int, int]]) -> bool:
    a, b = span
    return any(not (b <= s or a >= e) for s, e in occupied)


def normalize_spoken_quantities(text: str) -> QuantityNormalizationResult:
    """Normalize Korean/English spoken numbers and SI units into canonical SI representations.

    - Converts Sino-Korean (`오백 뉴턴`, `이 점 오 킬로그램`, `구십 도`), native Korean
      (`네 개`, `세 개`, `스물다섯 개`), hybrid (`1만 년`, `5백 뉴턴`), English (`two kg`),
      and Arabic + Korean/SI unit spellings (`2킬로그램`, `500뉴턴`, `30퍼센트`, `500밀리미터`,
      `50센티미터`, `2kg`, `500N`, `30%`, `0.5m`) to canonical SI quantities.
    - Leaves non-quantity text untouched (punctuation, verbs, part names, planet names).
    - **Never guesses missing units:** if a bare unitless number appears in a quantity-bearing
      utterance (e.g. `"지붕 질량을 2로 바꿔 줘"`, `"plate-1 오른쪽으로 2 이동해 줘"`), records
      an `AmbiguousQuantity` with a `[확인 필요]` clarification prompt instead of fabricating a unit.
    """
    cleaned = unicodedata.normalize("NFKC", text).strip()
    cleaned = re.sub(r"[\r\n\t]+", " ", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned)

    if not cleaned:
        return QuantityNormalizationResult(original=text, normalized_text="")

    # Collect non-overlapping quantity matches from primary boundary-aware pass and attached-Arabic pass
    candidates: list[tuple[int, int, str, str, UnitSpec, float]] = []
    occupied: list[tuple[int, int]] = []

    for m in _QUANTITY_RE.finditer(cleaned):
        prefix = m.group("prefix")
        start = m.start() + len(prefix)
        end = m.end()
        num_raw = m.group("number").strip()
        unit_raw = m.group("unit").strip()
        spec = _lookup_unit(unit_raw)
        if spec is None:
            continue
        if _is_false_positive_korean_word(num_raw, unit_raw, cleaned, start):
            continue
        val = parse_spoken_number(num_raw)
        if val is None or not math.isfinite(val):
            continue
        # Reject single-letter ASCII "n"/"s"/"g"/"m" matched on bare English words unless number was numeric
        if re.fullmatch(r"[A-Za-z]", unit_raw) and not re.search(r"\d", num_raw):
            # e.g. allow "two m" / "five s" only if unit is explicit lowercase/uppercase SI and num is English/Korean
            pass
        candidates.append((start, end, num_raw, unit_raw, spec, val))
        occupied.append((start, end))

    for m in _ATTACHED_ARABIC_QUANTITY_RE.finditer(cleaned):
        start, end = m.start(), m.end()
        if _overlaps((start, end), occupied):
            continue
        num_raw = m.group("number").strip()
        unit_raw = m.group("unit").strip()
        spec = _lookup_unit(unit_raw)
        if spec is None:
            continue
        val = parse_spoken_number(num_raw)
        if val is None or not math.isfinite(val):
            continue
        candidates.append((start, end, num_raw, unit_raw, spec, val))
        occupied.append((start, end))

    candidates.sort(key=lambda item: item[0])

    # Build normalized string and NormalizedQuantity records
    out_parts: list[str] = []
    quantities: list[NormalizedQuantity] = []
    cursor = 0
    matched_spans: list[tuple[int, int]] = []

    for start, end, num_raw, unit_raw, spec, raw_val in candidates:
        if start < cursor:
            continue
        out_parts.append(cleaned[cursor:start])
        canon = _format_canonical_text(raw_val, spec)
        out_parts.append(canon)
        si_val = round(raw_val * spec.scale, 12)
        if abs(si_val) < 1e-15:
            si_val = 0.0
        quantities.append(
            NormalizedQuantity(
                raw=cleaned[start:end],
                raw_number=num_raw,
                raw_unit=unit_raw,
                kind=spec.kind,
                si_value=si_val,
                si_unit=spec.si_unit,
                canonical_text=canon,
                span=(start, end),
            )
        )
        matched_spans.append((start, end))
        cursor = end

    out_parts.append(cleaned[cursor:])
    normalized_text = "".join(out_parts)

    # Check for ambiguous bare (unitless) numbers when the utterance implies a physical quantity
    ambiguous: list[AmbiguousQuantity] = []
    dim_hint = _find_dimension_hint(cleaned)
    if dim_hint is not None:
        allowed_spans = [m.span() for m in _ALLOWED_BARE_NUMBER_RE.finditer(cleaned)]
        # Also detect standalone Korean spoken number without unit before Korean particles like "2로", "이으로", "둘로"
        for m in _BARE_ARABIC_RE.finditer(cleaned):
            sp = m.span(1)
            if _overlaps(sp, matched_spans) or _overlaps(sp, allowed_spans):
                continue
            num_s = m.group(1)
            val = float(num_s)
            ambiguous.append(
                AmbiguousQuantity(
                    raw_number=num_s,
                    numeric_value=val,
                    span=sp,
                    prompt=f"{NEEDS_REVIEW_TAG} 단위 없는 숫자 {num_s!r}가 모호합니다. {dim_hint}",
                )
            )
        # Also catch bare Sino/native Korean number followed directly by particle "로/으로/을/를" without a unit
        # e.g., "질량을 이로 바꿔 줘" or "오른쪽으로 둘 옮겨 줘"
        bare_ko_re = re.compile(
            rf"(?:^|\s)({_NATIVE_WORD}|{_SINO_WORD})(?:으로|로|만큼)(?=$|[\s,.!?])"
        )
        for m in bare_ko_re.finditer(cleaned):
            sp = m.span(1)
            if _overlaps(sp, matched_spans) or _overlaps(sp, allowed_spans):
                continue
            word = m.group(1)
            val_opt = parse_spoken_number(word)
            if val_opt is None:
                continue
            ambiguous.append(
                AmbiguousQuantity(
                    raw_number=word,
                    numeric_value=val_opt,
                    span=sp,
                    prompt=f"{NEEDS_REVIEW_TAG} 단위 없는 숫자 {word!r}가 모호합니다. {dim_hint}",
                )
            )

    return QuantityNormalizationResult(
        original=text,
        normalized_text=normalized_text,
        quantities=tuple(quantities),
        ambiguous=tuple(ambiguous),
    )


# ---------------------------------------------------------------------------
# Unified text/voice command path & parity comparison helper
# ---------------------------------------------------------------------------


def extract_normalized_command(
    transcript_or_text: Transcript | str,
    *,
    project: Project | None = None,
    selected_instance: str | None = None,
    library_ids: Sequence[str] | None = None,
) -> tuple[QuantityNormalizationResult, VoiceAction]:
    """Run spoken-quantity normalization on the text path, then parse via `extract_voice_command`.

    If the utterance contains an ambiguous unitless number (e.g. `"plate-1 오른쪽으로 2 이동해 줘"`),
    returns a `needs_review` `VoiceAction` asking the user for the missing unit instead of guessing.
    """
    if isinstance(transcript_or_text, Transcript):
        raw_text = transcript_or_text.text
        norm = normalize_spoken_quantities(raw_text)
        forwarded: Transcript | str = Transcript(
            text=norm.normalized_text,
            language=transcript_or_text.language,
            duration_s=transcript_or_text.duration_s,
            model=transcript_or_text.model,
        )
    else:
        raw_text = str(transcript_or_text)
        norm = normalize_spoken_quantities(raw_text)
        forwarded = norm.normalized_text

    action = extract_voice_command(
        forwarded,
        project=project,
        selected_instance=selected_instance,
        library_ids=library_ids,
    )

    if norm.needs_clarification and action.status == "parsed":
        # Never execute an action when a unitless number was ambiguous
        from kinetra_engine.stt.commands import _needs_review  # local import avoids expanding public API

        action = _needs_review(
            raw_text=raw_text,
            normalized=norm.normalized_text,
            language=action.language,
            confidence=min(action.confidence, 0.45),
            reason=norm.clarification_prompt.removeprefix(NEEDS_REVIEW_TAG).strip(),
            warnings=action.warnings,
            candidate_action=action.action,
            arguments=action.arguments,
            duration_s=action.audio_duration_s,
            requires_double_confirm=action.requires_double_confirm,
        )

    return norm, action


def strip_source_fields(payload: Mapping[str, Any]) -> dict[str, Any]:
    """Strip display-only `source` text from parsed command arguments when comparing SI parity."""
    return {k: v for k, v in payload.items() if k != "source"}


def commands_have_si_parity(
    voice_text: Transcript | str,
    typed_text: str,
    *,
    project: Project | None = None,
    selected_instance: str | None = None,
    tools: EditTools | None = None,
    rel_tol: float = 1e-9,
    abs_tol: float = 1e-9,
) -> bool:
    """Return True iff `voice_text` and `typed_text` normalize to identical SI quantities and Commands."""
    v_norm, v_act = extract_normalized_command(
        voice_text, project=project, selected_instance=selected_instance
    )
    t_norm, t_act = extract_normalized_command(
        typed_text, project=project, selected_instance=selected_instance
    )

    if len(v_norm.quantities) != len(t_norm.quantities):
        return False
    for vq, tq in zip(v_norm.quantities, t_norm.quantities):
        if vq.kind != tq.kind or vq.si_unit is not tq.si_unit:
            return False
        if not math.isclose(vq.si_value, tq.si_value, rel_tol=rel_tol, abs_tol=abs_tol):
            return False

    if v_act.status != t_act.status or v_act.action != t_act.action or v_act.tool != t_act.tool:
        return False

    v_args = strip_source_fields(v_act.arguments)
    t_args = strip_source_fields(t_act.arguments)
    if v_args.keys() != t_args.keys():
        return False
    for k in v_args:
        if not _values_close(v_args[k], t_args[k], rel_tol=rel_tol, abs_tol=abs_tol):
            return False

    if project is not None and v_act.is_executable:
        v_built = build_command(project, v_act, tools=tools)
        t_built = build_command(project, t_act, tools=tools)
        if v_built.ok != t_built.ok:
            return False
        if v_built.command is not None and t_built.command is not None:
            v_dump = _strip_source_refs(v_built.command.model_dump(mode="json"))
            t_dump = _strip_source_refs(t_built.command.model_dump(mode="json"))
            if not _values_close(v_dump, t_dump, rel_tol=rel_tol, abs_tol=abs_tol):
                return False
        if v_built.run_request != t_built.run_request:
            return False

    return True


def _strip_source_refs(obj: Any) -> Any:
    """Recursively remove `source.ref` strings so structural Command equality checks SI values."""
    if isinstance(obj, dict):
        return {
            k: ("<source>" if k == "ref" else _strip_source_refs(v))
            for k, v in obj.items()
        }
    if isinstance(obj, list):
        return [_strip_source_refs(v) for v in obj]
    return obj


def _values_close(a: Any, b: Any, *, rel_tol: float, abs_tol: float) -> bool:
    if isinstance(a, bool) or isinstance(b, bool):
        return a is b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return math.isclose(float(a), float(b), rel_tol=rel_tol, abs_tol=abs_tol)
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(
            _values_close(a[k], b[k], rel_tol=rel_tol, abs_tol=abs_tol) for k in a
        )
    if isinstance(a, (list, tuple)) and isinstance(b, (list, tuple)):
        return len(a) == len(b) and all(
            _values_close(x, y, rel_tol=rel_tol, abs_tol=abs_tol) for x, y in zip(a, b)
        )
    return a == b


__all__ = [
    "NORMALIZATION_BOUNDARY",
    "UNIT_ALIASES",
    "AmbiguousQuantity",
    "NormalizedQuantity",
    "QuantityKind",
    "QuantityNormalizationResult",
    "UnitSpec",
    "commands_have_si_parity",
    "extract_normalized_command",
    "normalize_spoken_quantities",
    "parse_spoken_number",
    "strip_source_fields",
]
