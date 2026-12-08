"""Hardware-class and Software-only Defense Physical AI Leaderboard with JSON and Markdown export.

Separates fair comparison tracks (plan section 4):
- Overall
- Hardware-class tracks: MCU, SBC, Edge AI, Host
- Software-only track (Fixed-latency Sim)
"""

from __future__ import annotations

import json
from collections.abc import Sequence
from enum import StrEnum
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from .hil import ExecutionMode, HardwareClass
from .runner import BenchmarkReport, MIN_MONTE_CARLO_RUNS
from .scenarios import ScenarioTier


class LeaderboardTrack(StrEnum):
    OVERALL = "overall"
    HARDWARE_MCU = "hardware_mcu"
    HARDWARE_SBC = "hardware_sbc"
    HARDWARE_EDGE_AI = "hardware_edge_ai"
    HARDWARE_HOST = "hardware_host"
    SOFTWARE_ONLY = "software_only"


def classify_track(report: BenchmarkReport) -> LeaderboardTrack:
    if report.execution_mode is ExecutionMode.SOFTWARE_FIXED and report.hardware_profile.hardware_class is HardwareClass.SOFTWARE_SIM:
        return LeaderboardTrack.SOFTWARE_ONLY
    mapping = {
        HardwareClass.MCU: LeaderboardTrack.HARDWARE_MCU,
        HardwareClass.SBC: LeaderboardTrack.HARDWARE_SBC,
        HardwareClass.EDGE_AI: LeaderboardTrack.HARDWARE_EDGE_AI,
        HardwareClass.HOST: LeaderboardTrack.HARDWARE_HOST,
        HardwareClass.SOFTWARE_SIM: LeaderboardTrack.SOFTWARE_ONLY,
    }
    return mapping[report.hardware_profile.hardware_class]


class LeaderboardEntry(BaseModel):
    """One verified Monte Carlo benchmark row on the leaderboard."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    entry_id: str
    track: LeaderboardTrack
    scenario_id: str
    tier: ScenarioTier
    agent_name: str
    hardware_class: HardwareClass
    hardware_name: str
    execution_mode: ExecutionMode
    seed: int
    n_runs: int = Field(ge=MIN_MONTE_CARLO_RUNS)
    success_rate: float = Field(ge=0.0, le=1.0)
    ci_low: float = Field(ge=0.0, le=1.0)
    ci_high: float = Field(ge=0.0, le=1.0)
    latency_p50_ms: float = Field(ge=0.0)
    latency_p95_ms: float = Field(ge=0.0)
    latency_p99_ms: float = Field(ge=0.0)
    deadline_miss_rate: float = Field(ge=0.0, le=1.0)
    sensor_degradation_delta: float | None
    composite_score: float = Field(ge=0.0, le=100.0)
    score_per_watt: float = Field(ge=0.0)
    score_per_usd: float = Field(ge=0.0)
    efficiency_badge_ko: Literal["[추정]", "[실측]", "[인용]"]
    latency_badge: Literal["sim", "measured", "estimate"]
    badge: Literal["sim"] = "sim"
    reproducibility_hash: str
    replay_ref: str

    @classmethod
    def from_report(cls, report: BenchmarkReport, *, replay_ref: str | None = None) -> "LeaderboardEntry":
        short_hash = report.reproducibility_hash.removeprefix("sha256:")[:12]
        entry_id = f"{report.scenario_id}:{report.hardware_profile.profile_id}:{report.agent_name}:{short_hash}"
        return cls(
            entry_id=entry_id,
            track=classify_track(report),
            scenario_id=report.scenario_id,
            tier=report.tier,
            agent_name=report.agent_name,
            hardware_class=report.hardware_profile.hardware_class,
            hardware_name=report.hardware_profile.name,
            execution_mode=report.execution_mode,
            seed=report.seed,
            n_runs=report.n_runs,
            success_rate=report.success_rate,
            ci_low=report.ci_low,
            ci_high=report.ci_high,
            latency_p50_ms=report.latency.p50_ms,
            latency_p95_ms=report.latency.p95_ms,
            latency_p99_ms=report.latency.p99_ms,
            deadline_miss_rate=report.latency.deadline_miss_rate,
            sensor_degradation_delta=report.sensor_degradation_delta,
            composite_score=report.efficiency.composite_score,
            score_per_watt=report.efficiency.score_per_watt,
            score_per_usd=report.efficiency.score_per_usd,
            efficiency_badge_ko=report.efficiency.efficiency_badge_ko,
            latency_badge=report.latency.measurement_badge,
            reproducibility_hash=report.reproducibility_hash,
            replay_ref=replay_ref or f"halo://bench/{report.scenario_id}/{short_hash}",
        )


def _sort_key(entry: LeaderboardEntry) -> tuple[float, float, float, float, str]:
    # Higher composite score, higher conservative lower CI bound, lower p95 latency, lower deadline miss rate
    return (
        -entry.composite_score,
        -entry.ci_low,
        entry.latency_p95_ms,
        entry.deadline_miss_rate,
        entry.entry_id,
    )


class LeaderboardSnapshot(BaseModel):
    """Serializable snapshot of overall, per-hardware-class, and software-only leaderboard tracks."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    badge: Literal["sim"] = "sim"
    min_monte_carlo_runs: int = MIN_MONTE_CARLO_RUNS
    overall: tuple[LeaderboardEntry, ...]
    by_track: dict[LeaderboardTrack, tuple[LeaderboardEntry, ...]]


class Leaderboard:
    """In-memory leaderboard aggregator with deterministic ranking, JSON, and Markdown export."""

    def __init__(self, reports: Sequence[BenchmarkReport] = ()) -> None:
        self._entries: list[LeaderboardEntry] = []
        for report in reports:
            self.add_report(report)

    def add_report(self, report: BenchmarkReport, *, replay_ref: str | None = None) -> LeaderboardEntry:
        entry = LeaderboardEntry.from_report(report, replay_ref=replay_ref)
        self._entries.append(entry)
        return entry

    def ranked(
        self,
        *,
        track: LeaderboardTrack = LeaderboardTrack.OVERALL,
        scenario_id: str | None = None,
        tier: ScenarioTier | None = None,
    ) -> tuple[LeaderboardEntry, ...]:
        filtered = [
            e
            for e in self._entries
            if (track is LeaderboardTrack.OVERALL or e.track is track)
            and (scenario_id is None or e.scenario_id == scenario_id)
            and (tier is None or e.tier is tier)
        ]
        return tuple(sorted(filtered, key=_sort_key))

    def snapshot(self) -> LeaderboardSnapshot:
        by_track: dict[LeaderboardTrack, tuple[LeaderboardEntry, ...]] = {}
        for tr in LeaderboardTrack:
            if tr is LeaderboardTrack.OVERALL:
                continue
            by_track[tr] = self.ranked(track=tr)
        return LeaderboardSnapshot(
            overall=self.ranked(track=LeaderboardTrack.OVERALL),
            by_track=by_track,
        )

    def to_json(self, *, indent: int = 2) -> str:
        return json.dumps(self.snapshot().model_dump(mode="json"), indent=indent, ensure_ascii=False)

    def to_markdown(self) -> str:
        snap = self.snapshot()
        lines: list[str] = [
            "# Kinetra Defense Physical AI & HIL Leaderboard (`sim`)",
            "",
            f"- **V1 Policy:** Monte Carlo multi-run verdicts only (`N >= {MIN_MONTE_CARLO_RUNS}`, 95% Wilson CI).",
            "- **Safety Line:** Abstract simulation evaluation only.",
            "",
        ]

        def _render_table(title: str, entries: Sequence[LeaderboardEntry]) -> None:
            lines.append(f"## {title}")
            lines.append("")
            if not entries:
                lines.append("_No entries._")
                lines.append("")
                return
            lines.append(
                "| Rank | Scenario | Agent | Hardware | Mode | Success (95% Wilson CI) | N | Latency p50/p95/p99 (ms) | Miss Rate | Deg. Delta | Score | Score/W | Score/$ | Hash |"
            )
            lines.append(
                "|---:|---|---|---|---|---|---:|---|---:|---:|---:|---|---|---|"
            )
            for idx, e in enumerate(entries, start=1):
                sr = f"{e.success_rate * 100:.1f}% [{e.ci_low * 100:.1f}%, {e.ci_high * 100:.1f}%]"
                lat = f"{e.latency_p50_ms:.2f}/{e.latency_p95_ms:.2f}/{e.latency_p99_ms:.2f} (`{e.latency_badge}`)"
                dd = "n/a" if e.sensor_degradation_delta is None else f"{e.sensor_degradation_delta * 100:+.1f}pp"
                spw = f"{e.score_per_watt:.2f} {e.efficiency_badge_ko}"
                spd = f"{e.score_per_usd:.4f} {e.efficiency_badge_ko}"
                h = f"`{e.reproducibility_hash.removeprefix('sha256:')[:10]}`"
                lines.append(
                    f"| {idx} | `{e.scenario_id}` | {e.agent_name} | {e.hardware_name} (`{e.hardware_class.value}`) | `{e.execution_mode.value}` | {sr} | {e.n_runs} | {lat} | {e.deadline_miss_rate * 100:.2f}% | {dd} | {e.composite_score:.2f} | {spw} | {spd} | {h} |"
                )
            lines.append("")

        _render_table("Overall", snap.overall)
        track_titles = {
            LeaderboardTrack.HARDWARE_MCU: "Hardware Track — MCU (Arduino / STM32)",
            LeaderboardTrack.HARDWARE_SBC: "Hardware Track — SBC (Raspberry Pi)",
            LeaderboardTrack.HARDWARE_EDGE_AI: "Hardware Track — Edge AI (NVIDIA Jetson)",
            LeaderboardTrack.HARDWARE_HOST: "Hardware Track — Host Workstation",
            LeaderboardTrack.SOFTWARE_ONLY: "Software-Only Track (Fixed-Latency Sim)",
        }
        for tr, title in track_titles.items():
            entries = snap.by_track.get(tr, ())
            if entries:
                _render_table(title, entries)

        return "\n".join(lines).rstrip() + "\n"
