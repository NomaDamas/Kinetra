"""Electrical wiring harness extraction and validation for Kinetra hardware kits (HW-07).

    extract_wiring_harness(project, *, fuse_margin=FUSE_MARGIN, voltage_drop_limit_fraction=VOLTAGE_DROP_LIMIT_FRACTION)
        -> WiringHarness
    validate_wiring_harness(harness, *, voltage_drop_limit_fraction=...) -> tuple[WiringIssue, ...]
    wiring_to_json(harness) -> str
    wiring_to_csv(harness) -> str

Derives a deterministic 배선표 (wiring table) and 전력 예산 (power budget) from a `Project`:

1. **Power bus (`buses`)**: one bus per battery instance that supplies at least one motor actuator
   (`Actuator.supply`). Carries the battery nominal voltage, the summed stall current of its branches,
   the peak (stall) power, an estimated continuous current and the run time the battery energy gives at it.
2. **Battery -> driver -> motor connections (`wires`)**: for each supplied motor the harness has a feed wire
   (bus -> driver), a motor lead (driver -> motor) and a control signal wire (controller -> driver); a motor
   whose part names an encoder also gets an encoder signal wire (controller -> motor). A single main wire
   joins the battery to the bus. The driver and controller are not `PartDef`s in the project: they are
   placeholder nodes (`modeled=False`) that say what the part must be able to do, never a chosen product.
3. **Stall-current fuse sizing (`fuses`)**: a branch fuse per motor and a main fuse per bus. A fuse is the
   smallest standard rating at or above `fuse_margin * stall current` (at the bus voltage, scaled up when
   the battery is above the motor's rated voltage). A stalled motor is the worst case for the wire, so the
   fuse is sized on it.
4. **AWG wire gauge and voltage drop**: a wire gauge is the thinnest one whose chassis-wiring ampacity is at
   least its fuse rating (the fuse must protect the wire), thickened until the round-trip copper voltage drop
   at the design current is within `voltage_drop_limit_fraction` of the bus voltage. Lengths come from the
   instance poses (straight-line distance, times a routing slack plus a service loop).
5. **Connector keying (`connectors`)**: each connector has a family from a small declared catalog (smallest
   continuous rating at or above the fuse rating), polarity protection, and a mating key that is unique per net
   so two nets cannot be plugged into each other.

**V1 / V5 honesty**: part specs keep their own badge (stall current, voltages, capacity). Everything the model
derives that no datasheet gives (fuse margin, ampacity table, routing slack, driver and controller placement,
connector catalog, estimated continuous current) is `Badge.ESTIMATE` and carries `[추정]` and `[확인 필요]`.
Nothing here is a build instruction: `UNVERIFIED_KIT_LABEL` is on every harness. Thruster valves have no
electrical spec in `PartDef`, motors without a supply or a stall current cannot be sized: each is reported as
a `WiringIssue` instead of being invented.

Zero hardcoded planet/liquid constants: nothing here depends on gravity or on a liquid density.
"""

from __future__ import annotations

import csv
import io
import json
import math
from collections.abc import Iterable
from enum import StrEnum

from kinetra_core import (
    BADGE_LABEL_KO,
    Badge,
    BlockedOperation,
    Instance,
    PartDef,
    PartRole,
    Project,
    canonical_order,
    project_hash,
    require_complete,
)
from kinetra_core.partdef import BATTERY_ENERGY_CAPACITY, BATTERY_NOMINAL_VOLTAGE, MOTOR_RATED_VOLTAGE
from pydantic import BaseModel, ConfigDict, Field

from ..statics.twr import weakest
from .bom import BADGE_ESTIMATE_TAG, BADGE_VERIFY_TAG, UNVERIFIED_KIT_LABEL, _order_badges, _v5_tags_for_badges

WIRING_SCHEMA_VERSION = "1.0.0"

SPEC_STALL_CURRENT = "stall_current"
SPEC_NO_LOAD_CURRENT = "no_load_current"
SPEC_STALL_TORQUE = "stall_torque"
SPEC_CONTINUOUS_TORQUE = "continuous_torque_limit"

FUSE_MARGIN = 1.25
"""[추정] Fuse rating over the design (stall) current, so a motor that stalls briefly does not blow its fuse."""
VOLTAGE_DROP_LIMIT_FRACTION = 0.03
"""[추정] Largest round-trip copper voltage drop of a power wire, as a fraction of the bus voltage."""
ROUTING_SLACK = 1.3
"""[추정] Factor on the straight-line pose distance for a real cable route."""
SERVICE_LOOP_M = 0.05
"""[추정] Extra length [m] at the ends of a run for strain relief and connectors."""
DRIVER_RUN_M = 0.1
"""[추정] Length [m] of the short runs next to the (unplaced) driver and controller boards."""
COPPER_RESISTIVITY_OHM_M = 1.72e-8
"""Annealed copper resistivity at 20 C [ohm*m] (handbook value; `[추정]` for a warm real harness)."""
MIN_SIGNAL_AWG = 26
"""[추정] Gauge of signal wires (no design current is modelled for them)."""
ENCODER_CONDUCTORS = 4
"""[추정] Encoder supply, ground and two quadrature channels."""
MOTOR_CONDUCTORS = 2

# AWG -> chassis-wiring ampacity [A] (a conservative table for short copper runs; `[추정]`, not a standard's value).
AMPACITY_BY_AWG: dict[int, float] = {10: 55.0, 12: 41.0, 14: 32.0, 16: 22.0, 18: 16.0, 20: 11.0, 22: 7.0, 24: 3.5, 26: 2.2}
AWG_THICK_TO_THIN = tuple(sorted(AMPACITY_BY_AWG))
"""Supported gauges, thickest (smallest number) first."""
STANDARD_FUSE_RATINGS_A = (1.0, 2.0, 3.0, 5.0, 7.5, 10.0, 15.0, 20.0, 25.0, 30.0, 35.0, 40.0, 50.0, 60.0)

ESTIMATE_NOTE = (
    f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 퓨즈 여유율, 허용전류표, 배선 길이, 드라이버·제어기 위치, 커넥터 계열은 "
    "Kinetra의 추정이다. 데이터시트 값은 부품 배지를 그대로 따른다. 제작 전 확인이 필요하다."
)
UNMODELED_BOARDS_NOTE = (
    f"{BADGE_VERIFY_TAG} 모터 드라이버와 제어기는 PartDef로 모델되지 않았다. 노드는 요구 전류·전압만 적은 자리표시이며 "
    "제품을 고른 것이 아니다."
)


class WiringError(ValueError):
    """Raised when a wiring table cannot be derived or serialized."""


class NodeKind(StrEnum):
    BATTERY = "battery"
    BUS = "bus"
    DRIVER = "driver"
    CONTROLLER = "controller"
    MOTOR = "motor"


class NetKind(StrEnum):
    POWER_MAIN = "power_main"
    POWER_FEED = "power_feed"
    MOTOR_LEAD = "motor_lead"
    CONTROL_SIGNAL = "control_signal"
    ENCODER_SIGNAL = "encoder_signal"


POWER_NETS = frozenset({NetKind.POWER_MAIN, NetKind.POWER_FEED, NetKind.MOTOR_LEAD})


class IssueSeverity(StrEnum):
    ERROR = "error"
    WARNING = "warning"
    UNVERIFIED = "unverified"


class ConnectorFamily(BaseModel):
    """One declared connector family: continuous rating, positions, and whether its housing is polarized."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    name: str
    continuous_rating_a: float
    positions: int
    polarized: bool
    keyed: bool


CONNECTOR_CATALOG: tuple[ConnectorFamily, ...] = (
    ConnectorFamily(name="JST-XH", continuous_rating_a=3.0, positions=4, polarized=True, keyed=True),
    ConnectorFamily(name="Molex-Micro-Fit-3.0", continuous_rating_a=8.5, positions=2, polarized=True, keyed=True),
    ConnectorFamily(name="JST-VH", continuous_rating_a=10.0, positions=2, polarized=True, keyed=True),
    ConnectorFamily(name="XT30", continuous_rating_a=15.0, positions=2, polarized=True, keyed=True),
    ConnectorFamily(name="XT60", continuous_rating_a=30.0, positions=2, polarized=True, keyed=True),
    ConnectorFamily(name="XT90", continuous_rating_a=40.0, positions=2, polarized=True, keyed=True),
)
"""[추정] [확인 필요] Declared catalog, smallest rating first. Ratings are the families' usual published ones, not cited here."""
_SIGNAL_FAMILY = CONNECTOR_CATALOG[0]


class HarnessNode(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    node_id: str
    kind: NodeKind
    instance_id: str | None
    part_id: str | None
    label: str
    modeled: bool
    voltage_v: float | None = None
    required_current_a: float | None = None
    status_tags: tuple[str, ...]


class HarnessWire(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    wire_id: str
    net: NetKind
    from_node: str
    to_node: str
    awg: int
    conductors: int = Field(ge=1)
    length_m: float = Field(ge=0.0)
    design_current_a: float | None
    bus_voltage_v: float | None
    ampacity_a: float
    round_trip_resistance_ohm: float | None
    voltage_drop_v: float | None
    voltage_drop_fraction: float | None
    fuse_id: str | None
    connector_id: str | None
    input_badges: tuple[Badge, ...]
    weakest_badge: Badge
    status_tags: tuple[str, ...]


class HarnessFuse(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    fuse_id: str
    location_node: str
    rating_a: float = Field(gt=0.0)
    basis_current_a: float = Field(gt=0.0)
    margin: float = Field(ge=1.0)
    protects_wire_ids: tuple[str, ...]
    input_badges: tuple[Badge, ...]
    status_tags: tuple[str, ...]


class HarnessConnector(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    connector_id: str
    family: str
    net: NetKind
    mating_key: str
    positions: int
    continuous_rating_a: float
    polarized: bool
    keyed: bool
    node_id: str
    wire_ids: tuple[str, ...]
    status_tags: tuple[str, ...]


class PowerBus(BaseModel):
    """Power budget of one battery and the motors it feeds."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    bus_id: str
    battery_instance_id: str
    battery_part_id: str
    nominal_voltage_v: float
    actuator_ids: tuple[str, ...]
    motor_instance_ids: tuple[str, ...]
    stall_current_total_a: float
    peak_stall_power_w: float
    continuous_current_total_a: float | None
    continuous_power_w: float | None
    battery_energy_j: float | None
    runtime_at_continuous_s: float | None
    main_fuse_id: str | None
    input_badges: tuple[Badge, ...]
    status_tags: tuple[str, ...]


class WiringIssue(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    code: str
    severity: IssueSeverity
    subject_ids: tuple[str, ...]
    message: str


class WiringHarness(BaseModel):
    """Deterministic wiring table, fuse schedule, connector list and power budget for a `Project`."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    schema_version: str = WIRING_SCHEMA_VERSION
    project_hash: str
    planet: str
    fuse_margin: float
    voltage_drop_limit_fraction: float
    nodes: tuple[HarnessNode, ...]
    wires: tuple[HarnessWire, ...]
    fuses: tuple[HarnessFuse, ...]
    connectors: tuple[HarnessConnector, ...]
    buses: tuple[PowerBus, ...]
    issues: tuple[WiringIssue, ...]
    labels: tuple[str, ...]
    notes: tuple[str, ...]

    @property
    def ok(self) -> bool:
        """No `error` issue (warnings and unverified items remain visible)."""
        return not any(i.severity is IssueSeverity.ERROR for i in self.issues)


# --- gauge, fuse and connector selection ---------------------------------------------------------------------


def awg_area_m2(awg: int) -> float:
    """Copper cross-section [m^2] of AWG `awg` from the AWG diameter formula d = 0.127 mm * 92^((36 - n) / 39)."""
    if awg not in AMPACITY_BY_AWG:
        raise WiringError(f"unsupported AWG {awg}; supported: {AWG_THICK_TO_THIN}")
    diameter_m = 0.127e-3 * 92.0 ** ((36 - awg) / 39.0)
    return math.pi * diameter_m * diameter_m / 4.0


def wire_resistance_ohm(awg: int, length_m: float) -> float:
    """Resistance [ohm] of `length_m` of one conductor of AWG `awg`."""
    return COPPER_RESISTIVITY_OHM_M * length_m / awg_area_m2(awg)


def select_fuse_rating(current_a: float, margin: float = FUSE_MARGIN) -> float | None:
    """Smallest standard fuse at or above `margin * current_a`; `None` when none is large enough."""
    need = current_a * margin
    return next((r for r in STANDARD_FUSE_RATINGS_A if r >= need), None)


def select_connector_family(current_a: float) -> ConnectorFamily | None:
    """Smallest catalog family whose continuous rating is at least `current_a`; `None` when none is."""
    return next((f for f in CONNECTOR_CATALOG if f.continuous_rating_a >= current_a), None)


def _gauge_for(fuse_rating_a: float, current_a: float, length_m: float, bus_v: float, limit: float) -> tuple[int, bool]:
    """Thinnest gauge whose ampacity covers the fuse and whose drop at `current_a` is within `limit` of `bus_v`.

    Returns `(awg, within_drop_limit)`; when even the thickest gauge fails the drop, gives it with `False`."""
    candidates = [g for g in reversed(AWG_THICK_TO_THIN) if AMPACITY_BY_AWG[g] >= fuse_rating_a]
    if not candidates:
        return AWG_THICK_TO_THIN[0], False
    for awg in candidates:
        drop = current_a * MOTOR_CONDUCTORS * wire_resistance_ohm(awg, length_m)
        if drop <= limit * bus_v:
            return awg, True
    return candidates[-1], False


# --- extraction ----------------------------------------------------------------------------------------------


def _clean(v: float) -> float:
    return 0.0 if float(v) == 0.0 else float(v)


def _tags(badges: Iterable[Badge]) -> tuple[str, ...]:
    return _v5_tags_for_badges(badges, needs_verification=True)


def _spec(part: PartDef, name: str):
    return next((s for s in part.specs if s.name == name), None)


def _has_encoder(part: PartDef) -> bool:
    texts = [part.name, *(s.source.ref for s in part.specs), *(p.default.source.ref for p in part.parameters)]
    return any("encoder" in t.casefold() for t in texts)


def _distance_m(a: Instance, b: Instance) -> float:
    pa, pb = a.pose.position, b.pose.position
    return math.dist((pa.x, pa.y, pa.z), (pb.x, pb.y, pb.z))


def _run_length_m(a: Instance, b: Instance) -> float:
    return _distance_m(a, b) * ROUTING_SLACK + SERVICE_LOOP_M


def extract_wiring_harness(
    project: Project,
    *,
    fuse_margin: float = FUSE_MARGIN,
    voltage_drop_limit_fraction: float = VOLTAGE_DROP_LIMIT_FRACTION,
) -> WiringHarness:
    """Extract a deterministic wiring harness from `project`.

    Refuses incomplete projects (`ProjectIncomplete`). Output is invariant to the order of the project's
    collections (`canonical_order`).
    """
    if not (math.isfinite(fuse_margin) and fuse_margin >= 1.0):
        raise WiringError(f"fuse_margin must be at least 1, got {fuse_margin}")
    if not (math.isfinite(voltage_drop_limit_fraction) and 0.0 < voltage_drop_limit_fraction < 1.0):
        raise WiringError(f"voltage_drop_limit_fraction must be in (0, 1), got {voltage_drop_limit_fraction}")

    require_complete(project, BlockedOperation.COMPILE)
    ordered = canonical_order(project)
    digest = project_hash(ordered)
    design = ordered.design
    parts = {p.id: p for p in design.parts}
    instances = {i.id: i for i in design.instances}

    nodes: dict[str, HarnessNode] = {}
    wires: list[HarnessWire] = []
    fuses: list[HarnessFuse] = []
    connectors: list[HarnessConnector] = []
    buses: list[PowerBus] = []
    issues: list[WiringIssue] = []

    motors_by_supply: dict[str, list] = {}
    for act in sorted(design.actuators, key=lambda a: a.id):
        part = parts[instances[act.instance].part]
        if act.kind.value == "motor":
            if act.supply is None:
                issues.append(
                    WiringIssue(
                        code="motor_without_supply",
                        severity=IssueSeverity.WARNING,
                        subject_ids=(act.id, act.instance),
                        message=f"{BADGE_VERIFY_TAG} 모터 {act.instance!r}에 전원(supply)이 선언되지 않아 전원 버스와 배선을 만들지 않았다.",
                    )
                )
            else:
                motors_by_supply.setdefault(act.supply, []).append(act)
        else:
            issues.append(
                WiringIssue(
                    code="thruster_valve_electrical_unspecified",
                    severity=IssueSeverity.UNVERIFIED,
                    subject_ids=(act.id, act.instance),
                    message=(
                        f"{BADGE_VERIFY_TAG} 추력기 {part.id!r}의 밸브 전압·전류가 PartDef 사양에 없어 배선과 퓨즈를 "
                        "산정하지 않았다."
                    ),
                )
            )

    def add_node(node: HarnessNode) -> None:
        nodes.setdefault(node.node_id, node)

    def add_connector(
        cid: str, family: ConnectorFamily, net: NetKind, node_id: str, wire_ids: tuple[str, ...]
    ) -> None:
        connectors.append(
            HarnessConnector(
                connector_id=cid,
                family=family.name,
                net=net,
                mating_key=f"{family.name}:{net.value}",
                positions=family.positions,
                continuous_rating_a=family.continuous_rating_a,
                polarized=family.polarized,
                keyed=family.keyed,
                node_id=node_id,
                wire_ids=wire_ids,
                status_tags=_tags((Badge.ESTIMATE,)),
            )
        )

    controller_needed = False
    for battery_id in sorted(motors_by_supply):
        battery_inst = instances[battery_id]
        battery_part = parts[battery_inst.part]
        v_spec = _spec(battery_part, BATTERY_NOMINAL_VOLTAGE)
        e_spec = _spec(battery_part, BATTERY_ENERGY_CAPACITY)
        assert v_spec is not None  # PartDef checks a battery has it
        bus_v = _clean(v_spec.value)
        bus_id = f"bus:{battery_id}"
        bus_node_id = f"node:bus:{battery_id}"
        battery_node_id = f"node:{battery_id}"
        bus_badges: list[Badge] = [v_spec.badge, Badge.ESTIMATE]
        if e_spec is not None:
            bus_badges.append(e_spec.badge)

        branches: list[tuple[str, str, float, float | None, tuple[Badge, ...]]] = []
        # (actuator id, motor instance id, branch design current, continuous current, badges)
        for act in motors_by_supply[battery_id]:
            motor_inst = instances[act.instance]
            motor_part = parts[motor_inst.part]
            stall = _spec(motor_part, SPEC_STALL_CURRENT)
            rated = _spec(motor_part, MOTOR_RATED_VOLTAGE)
            assert rated is not None  # PartDef checks a motor has it
            if stall is None:
                issues.append(
                    WiringIssue(
                        code="motor_stall_current_missing",
                        severity=IssueSeverity.ERROR,
                        subject_ids=(act.id, motor_inst.id, motor_part.id),
                        message=(
                            f"{BADGE_VERIFY_TAG} 모터 부품 {motor_part.id!r}에 '{SPEC_STALL_CURRENT}' 사양이 없어 "
                            "퓨즈와 전선 굵기를 산정하지 않았다. 스톨 전류를 사양에 넣어야 한다."
                        ),
                    )
                )
                continue
            overvolt = bus_v / rated.value
            if overvolt > 1.0:
                issues.append(
                    WiringIssue(
                        code="motor_overvoltage",
                        severity=IssueSeverity.WARNING,
                        subject_ids=(act.id, motor_inst.id, battery_id),
                        message=(
                            f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 전원 공칭 {bus_v:g} V가 모터 정격 {rated.value:g} V보다 높다. "
                            f"드라이버 PWM 듀티를 {rated.value / bus_v:.3f} 이하로 제한해야 하며, 스톨 전류는 "
                            f"전원 전압 비례({overvolt:.3f}배)로 잡았다."
                        ),
                    )
                )
            current = _clean(stall.value * max(1.0, overvolt))
            no_load = _spec(motor_part, SPEC_NO_LOAD_CURRENT)
            t_stall = _spec(motor_part, SPEC_STALL_TORQUE)
            t_cont = _spec(motor_part, SPEC_CONTINUOUS_TORQUE)
            cont: float | None = None
            badges = [stall.badge, rated.badge, v_spec.badge]
            if no_load is not None and t_stall is not None and t_cont is not None and t_stall.value > 0.0:
                # DC motor: torque is proportional to current above the no-load current. [추정]
                cont = _clean(no_load.value + (stall.value - no_load.value) * t_cont.value / t_stall.value)
                badges.extend((Badge.ESTIMATE, no_load.badge, t_stall.badge, t_cont.badge))
            branches.append((act.id, motor_inst.id, current, cont, tuple(badges)))

        if not branches:
            continue

        controller_needed = True
        total = _clean(math.fsum(b[2] for b in branches))
        add_node(
            HarnessNode(
                node_id=battery_node_id,
                kind=NodeKind.BATTERY,
                instance_id=battery_id,
                part_id=battery_part.id,
                label=battery_part.name,
                modeled=True,
                voltage_v=bus_v,
                status_tags=_tags((v_spec.badge,)),
            )
        )
        add_node(
            HarnessNode(
                node_id=bus_node_id,
                kind=NodeKind.BUS,
                instance_id=None,
                part_id=None,
                label=f"Power bus of {battery_id}",
                modeled=False,
                voltage_v=bus_v,
                required_current_a=total,
                status_tags=_tags((Badge.ESTIMATE,)),
            )
        )

        # main wire, fuse, connector
        main_rating = select_fuse_rating(total, fuse_margin)
        main_wire_id = f"wire:{bus_id}:main"
        main_fuse_id: str | None = None
        if main_rating is None:
            issues.append(
                WiringIssue(
                    code="fuse_rating_unavailable",
                    severity=IssueSeverity.ERROR,
                    subject_ids=(bus_id,),
                    message=f"{BADGE_VERIFY_TAG} 버스 {bus_id}의 스톨 전류 합 {total:.2f} A에 맞는 표준 퓨즈가 카탈로그에 없다.",
                )
            )
        else:
            main_fuse_id = f"fuse:{bus_id}:main"
            main_awg, main_ok = _gauge_for(main_rating, total, DRIVER_RUN_M, bus_v, voltage_drop_limit_fraction)
            fam = select_connector_family(main_rating)
            main_conn_id = f"conn:{bus_id}:battery"
            wires.append(_power_wire(main_wire_id, NetKind.POWER_MAIN, battery_node_id, bus_node_id, main_awg, DRIVER_RUN_M, total, bus_v, main_fuse_id, main_conn_id if fam else None, bus_badges))
            fuses.append(
                HarnessFuse(
                    fuse_id=main_fuse_id,
                    location_node=battery_node_id,
                    rating_a=main_rating,
                    basis_current_a=total,
                    margin=fuse_margin,
                    protects_wire_ids=(main_wire_id,),
                    input_badges=_order_badges(bus_badges),
                    status_tags=_tags(bus_badges),
                )
            )
            if fam is None:
                issues.append(
                    WiringIssue(
                        code="connector_rating_unavailable",
                        severity=IssueSeverity.ERROR,
                        subject_ids=(main_wire_id,),
                        message=f"{BADGE_VERIFY_TAG} {main_rating:g} A 퓨즈 회로에 맞는 커넥터 계열이 카탈로그에 없다.",
                    )
                )
            else:
                add_connector(main_conn_id, fam, NetKind.POWER_MAIN, battery_node_id, (main_wire_id,))
            if not main_ok:
                issues.append(_drop_issue(main_wire_id, voltage_drop_limit_fraction))

        for act_id, motor_id, current, cont, badges in branches:
            motor_inst = instances[motor_id]
            motor_part = parts[motor_inst.part]
            motor_node_id = f"node:{motor_id}"
            driver_node_id = f"node:driver:{motor_id}"
            add_node(
                HarnessNode(
                    node_id=motor_node_id,
                    kind=NodeKind.MOTOR,
                    instance_id=motor_id,
                    part_id=motor_part.id,
                    label=motor_part.name,
                    modeled=True,
                    voltage_v=_spec(motor_part, MOTOR_RATED_VOLTAGE).value,  # type: ignore[union-attr]
                    required_current_a=current,
                    status_tags=_tags(badges),
                )
            )
            add_node(
                HarnessNode(
                    node_id=driver_node_id,
                    kind=NodeKind.DRIVER,
                    instance_id=None,
                    part_id=None,
                    label=f"Motor driver for {motor_id}",
                    modeled=False,
                    voltage_v=bus_v,
                    required_current_a=current,
                    status_tags=_tags((Badge.ESTIMATE,)),
                )
            )
            run_badges = [*badges, Badge.ESTIMATE]
            branch_rating = select_fuse_rating(current, fuse_margin)
            if branch_rating is None:
                issues.append(
                    WiringIssue(
                        code="fuse_rating_unavailable",
                        severity=IssueSeverity.ERROR,
                        subject_ids=(act_id, motor_id),
                        message=f"{BADGE_VERIFY_TAG} 모터 {motor_id!r}의 스톨 전류 {current:.2f} A에 맞는 표준 퓨즈가 카탈로그에 없다.",
                    )
                )
                continue
            fuse_id = f"fuse:{motor_id}:branch"
            feed_id, lead_id = f"wire:{motor_id}:feed", f"wire:{motor_id}:lead"
            feed_len, lead_len = DRIVER_RUN_M, _run_length_m(battery_inst, motor_inst)
            feed_awg, feed_ok = _gauge_for(branch_rating, current, feed_len, bus_v, voltage_drop_limit_fraction)
            lead_awg, lead_ok = _gauge_for(branch_rating, current, lead_len, bus_v, voltage_drop_limit_fraction)
            fam = select_connector_family(branch_rating)
            lead_conn_id = f"conn:{motor_id}:motor"
            wires.append(_power_wire(feed_id, NetKind.POWER_FEED, bus_node_id, driver_node_id, feed_awg, feed_len, current, bus_v, fuse_id, None, run_badges))
            wires.append(_power_wire(lead_id, NetKind.MOTOR_LEAD, driver_node_id, motor_node_id, lead_awg, lead_len, current, bus_v, fuse_id, lead_conn_id if fam else None, run_badges))
            fuses.append(
                HarnessFuse(
                    fuse_id=fuse_id,
                    location_node=bus_node_id,
                    rating_a=branch_rating,
                    basis_current_a=current,
                    margin=fuse_margin,
                    protects_wire_ids=(feed_id, lead_id),
                    input_badges=_order_badges(run_badges),
                    status_tags=_tags(run_badges),
                )
            )
            if fam is None:
                issues.append(
                    WiringIssue(
                        code="connector_rating_unavailable",
                        severity=IssueSeverity.ERROR,
                        subject_ids=(lead_id,),
                        message=f"{BADGE_VERIFY_TAG} {branch_rating:g} A 퓨즈 회로에 맞는 커넥터 계열이 카탈로그에 없다.",
                    )
                )
            else:
                add_connector(lead_conn_id, fam, NetKind.MOTOR_LEAD, motor_node_id, (lead_id,))
            for wid, ok in ((feed_id, feed_ok), (lead_id, lead_ok)):
                if not ok:
                    issues.append(_drop_issue(wid, voltage_drop_limit_fraction))

            # control signal (controller -> driver)
            ctrl_id = f"wire:{motor_id}:control"
            wires.append(_signal_wire(ctrl_id, NetKind.CONTROL_SIGNAL, "node:controller", driver_node_id, DRIVER_RUN_M, MOTOR_CONDUCTORS + 1))
            add_connector(f"conn:{motor_id}:control", _SIGNAL_FAMILY, NetKind.CONTROL_SIGNAL, driver_node_id, (ctrl_id,))
            wires[-1] = wires[-1].model_copy(update={"connector_id": f"conn:{motor_id}:control"})
            if _has_encoder(motor_part):
                enc_id = f"wire:{motor_id}:encoder"
                wires.append(_signal_wire(enc_id, NetKind.ENCODER_SIGNAL, "node:controller", motor_node_id, lead_len, ENCODER_CONDUCTORS))
                add_connector(f"conn:{motor_id}:encoder", _SIGNAL_FAMILY, NetKind.ENCODER_SIGNAL, motor_node_id, (enc_id,))
                wires[-1] = wires[-1].model_copy(update={"connector_id": f"conn:{motor_id}:encoder"})

        conts = [b[3] for b in branches]
        cont_total = _clean(math.fsum(c for c in conts if c is not None)) if all(c is not None for c in conts) else None
        cont_power = None if cont_total is None else _clean(cont_total * bus_v)
        energy = None if e_spec is None else _clean(e_spec.value)
        runtime = None if energy is None or not cont_power else _clean(energy / cont_power)
        bus_all = [*bus_badges, *(b for br in branches for b in br[4])]
        buses.append(
            PowerBus(
                bus_id=bus_id,
                battery_instance_id=battery_id,
                battery_part_id=battery_part.id,
                nominal_voltage_v=bus_v,
                actuator_ids=tuple(b[0] for b in branches),
                motor_instance_ids=tuple(b[1] for b in branches),
                stall_current_total_a=total,
                peak_stall_power_w=_clean(total * bus_v),
                continuous_current_total_a=cont_total,
                continuous_power_w=cont_power,
                battery_energy_j=energy,
                runtime_at_continuous_s=runtime,
                main_fuse_id=main_fuse_id,
                input_badges=_order_badges(bus_all),
                status_tags=_tags(bus_all),
            )
        )

    if controller_needed:
        add_node(
            HarnessNode(
                node_id="node:controller",
                kind=NodeKind.CONTROLLER,
                instance_id=None,
                part_id=None,
                label="Controller board (MCU)",
                modeled=False,
                status_tags=_tags((Badge.ESTIMATE,)),
            )
        )

    node_list = tuple(sorted(nodes.values(), key=lambda n: n.node_id))
    wire_list = tuple(sorted(wires, key=lambda w: w.wire_id))
    fuse_list = tuple(sorted(fuses, key=lambda f: f.fuse_id))
    conn_list = tuple(sorted(connectors, key=lambda c: c.connector_id))
    bus_list = tuple(sorted(buses, key=lambda b: b.bus_id))

    harness = WiringHarness(
        project_hash=digest,
        planet=ordered.world.planet,
        fuse_margin=fuse_margin,
        voltage_drop_limit_fraction=voltage_drop_limit_fraction,
        nodes=node_list,
        wires=wire_list,
        fuses=fuse_list,
        connectors=conn_list,
        buses=bus_list,
        issues=(),
        labels=(UNVERIFIED_KIT_LABEL, f"배선·전력 예산 {BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG}"),
        notes=(ESTIMATE_NOTE, UNMODELED_BOARDS_NOTE) if node_list else (ESTIMATE_NOTE,),
    )
    found = [*issues, *validate_wiring_harness(harness)]
    deduped = {(i.code, i.subject_ids, i.message): i for i in found}
    final = tuple(sorted(deduped.values(), key=lambda i: (i.severity.value, i.code, i.subject_ids, i.message)))
    return harness.model_copy(update={"issues": final})


def _power_wire(
    wire_id: str,
    net: NetKind,
    a: str,
    b: str,
    awg: int,
    length_m: float,
    current_a: float,
    bus_v: float,
    fuse_id: str,
    connector_id: str | None,
    badges: Iterable[Badge],
) -> HarnessWire:
    resistance = MOTOR_CONDUCTORS * wire_resistance_ohm(awg, length_m)
    drop = current_a * resistance
    ordered = _order_badges((*badges, Badge.ESTIMATE))
    return HarnessWire(
        wire_id=wire_id,
        net=net,
        from_node=a,
        to_node=b,
        awg=awg,
        conductors=MOTOR_CONDUCTORS,
        length_m=_clean(length_m),
        design_current_a=current_a,
        bus_voltage_v=bus_v,
        ampacity_a=AMPACITY_BY_AWG[awg],
        round_trip_resistance_ohm=resistance,
        voltage_drop_v=drop,
        voltage_drop_fraction=drop / bus_v,
        fuse_id=fuse_id,
        connector_id=connector_id,
        input_badges=ordered,
        weakest_badge=weakest(ordered),
        status_tags=_tags(ordered),
    )


def _signal_wire(wire_id: str, net: NetKind, a: str, b: str, length_m: float, conductors: int) -> HarnessWire:
    ordered = _order_badges((Badge.ESTIMATE,))
    return HarnessWire(
        wire_id=wire_id,
        net=net,
        from_node=a,
        to_node=b,
        awg=MIN_SIGNAL_AWG,
        conductors=conductors,
        length_m=_clean(length_m),
        design_current_a=None,
        bus_voltage_v=None,
        ampacity_a=AMPACITY_BY_AWG[MIN_SIGNAL_AWG],
        round_trip_resistance_ohm=None,
        voltage_drop_v=None,
        voltage_drop_fraction=None,
        fuse_id=None,
        connector_id=None,
        input_badges=ordered,
        weakest_badge=weakest(ordered),
        status_tags=_tags(ordered),
    )


def _drop_issue(wire_id: str, limit: float) -> WiringIssue:
    return WiringIssue(
        code="voltage_drop_exceeds_limit",
        severity=IssueSeverity.ERROR,
        subject_ids=(wire_id,),
        message=f"{BADGE_VERIFY_TAG} 전선 {wire_id}: 지원하는 가장 굵은 AWG로도 전압강하가 한도({limit:.1%})를 넘는다. 배선 길이나 전원 구성을 바꿔야 한다.",
    )


# --- validation ----------------------------------------------------------------------------------------------


def validate_wiring_harness(
    harness: WiringHarness, *, voltage_drop_limit_fraction: float | None = None
) -> tuple[WiringIssue, ...]:
    """Check a harness against its own rules; returns the issues found (empty: none).

    Rules: every power wire is protected by a fuse that is at least `margin * design current` and at most the
    wire's ampacity; the round-trip voltage drop is within the limit; every power connector is polarized and
    keyed and rated for its fuse; two connectors of different nets never share a mating key; every wire that
    depends on an estimate carries `[추정]` and `[확인 필요]`.
    """
    limit = harness.voltage_drop_limit_fraction if voltage_drop_limit_fraction is None else voltage_drop_limit_fraction
    fuses = {f.fuse_id: f for f in harness.fuses}
    conns = {c.connector_id: c for c in harness.connectors}
    out: list[WiringIssue] = []

    def issue(code: str, severity: IssueSeverity, subjects: tuple[str, ...], message: str) -> None:
        out.append(WiringIssue(code=code, severity=severity, subject_ids=subjects, message=message))

    for w in harness.wires:
        if w.ampacity_a != AMPACITY_BY_AWG.get(w.awg):
            issue("ampacity_mismatch", IssueSeverity.ERROR, (w.wire_id,), f"전선 {w.wire_id}의 허용전류 {w.ampacity_a:g} A가 AWG {w.awg} 표와 다르다.")
        if not (BADGE_ESTIMATE_TAG in w.status_tags and BADGE_VERIFY_TAG in w.status_tags):
            issue("missing_estimate_badge", IssueSeverity.ERROR, (w.wire_id,), f"전선 {w.wire_id}에 {BADGE_ESTIMATE_TAG}/{BADGE_VERIFY_TAG} 표기가 없다.")
        if w.net not in POWER_NETS:
            continue
        fuse = fuses.get(w.fuse_id) if w.fuse_id else None
        if fuse is None:
            issue("wire_unfused", IssueSeverity.ERROR, (w.wire_id,), f"전원 전선 {w.wire_id}를 보호하는 퓨즈가 없다.")
        else:
            if w.wire_id not in fuse.protects_wire_ids:
                issue("fuse_not_protecting_wire", IssueSeverity.ERROR, (w.wire_id, fuse.fuse_id), f"퓨즈 {fuse.fuse_id}가 전선 {w.wire_id}를 보호 대상으로 갖지 않는다.")
            if w.design_current_a is not None and fuse.rating_a < fuse.margin * w.design_current_a:
                issue(
                    "fuse_below_stall_current",
                    IssueSeverity.ERROR,
                    (w.wire_id, fuse.fuse_id),
                    f"퓨즈 {fuse.fuse_id} {fuse.rating_a:g} A가 스톨 전류 {w.design_current_a:.2f} A x 여유율 {fuse.margin:g}보다 작다.",
                )
            if fuse.rating_a > w.ampacity_a:
                issue(
                    "fuse_exceeds_wire_ampacity",
                    IssueSeverity.ERROR,
                    (w.wire_id, fuse.fuse_id),
                    f"퓨즈 {fuse.fuse_id} {fuse.rating_a:g} A가 AWG {w.awg} 전선의 허용전류 {w.ampacity_a:g} A를 넘어 전선을 보호하지 못한다.",
                )
        if w.voltage_drop_fraction is not None and w.voltage_drop_fraction > limit:
            issue(
                "voltage_drop_exceeds_limit",
                IssueSeverity.ERROR,
                (w.wire_id,),
                f"{BADGE_VERIFY_TAG} 전선 {w.wire_id}: 전압강하 {w.voltage_drop_fraction:.2%}가 한도 {limit:.1%}를 넘는다.",
            )
        c = conns.get(w.connector_id) if w.connector_id else None
        if w.net is not NetKind.POWER_FEED and c is None:
            issue("wire_without_connector", IssueSeverity.WARNING, (w.wire_id,), f"{BADGE_VERIFY_TAG} 전원 전선 {w.wire_id}에 커넥터가 지정되지 않았다.")
        if c is not None and fuse is not None and c.continuous_rating_a < fuse.rating_a:
            issue(
                "connector_below_fuse_rating",
                IssueSeverity.ERROR,
                (w.wire_id, c.connector_id),
                f"커넥터 {c.connector_id}({c.family}) 연속 정격 {c.continuous_rating_a:g} A가 퓨즈 {fuse.rating_a:g} A보다 작다.",
            )

    for c in harness.connectors:
        if c.net in POWER_NETS and not (c.polarized and c.keyed):
            issue(
                "connector_not_keyed",
                IssueSeverity.ERROR,
                (c.connector_id,),
                f"전원 커넥터 {c.connector_id}({c.family})가 극성 방지·키잉(역삽입 방지) 구조가 아니다.",
            )

    by_key: dict[str, list[HarnessConnector]] = {}
    for c in harness.connectors:
        by_key.setdefault(c.mating_key, []).append(c)
    for key, group in sorted(by_key.items()):
        if len({c.net for c in group}) > 1:
            issue(
                "connector_keying_collision",
                IssueSeverity.ERROR,
                tuple(sorted(c.connector_id for c in group)),
                f"서로 다른 회로의 커넥터가 같은 짝 키 {key!r}를 써서 잘못 꽂을 수 있다. 계열·성별·색으로 키를 구분해야 한다.",
            )

    for f in harness.fuses:
        if f.rating_a not in STANDARD_FUSE_RATINGS_A:
            issue("fuse_not_standard", IssueSeverity.WARNING, (f.fuse_id,), f"{BADGE_VERIFY_TAG} 퓨즈 {f.fuse_id}의 {f.rating_a:g} A는 표준 정격 목록에 없다.")
    return tuple(out)


# --- serialization -------------------------------------------------------------------------------------------


def wiring_to_json(harness: WiringHarness) -> str:
    """Canonical deterministic JSON (sorted keys, UTF-8, trailing newline)."""
    return json.dumps(harness.model_dump(mode="json"), indent=2, sort_keys=True, ensure_ascii=False) + "\n"


def wiring_to_csv(harness: WiringHarness) -> str:
    """The wiring table (one row per wire) as deterministic CSV."""
    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\n")
    writer.writerow(
        [
            "wire_id", "net", "from_node", "to_node", "awg", "conductors", "length_m", "design_current_a",
            "voltage_drop_v", "voltage_drop_fraction", "fuse_id", "fuse_rating_a", "connector_id", "connector_family",
            "weakest_badge", "status_tags",
        ]
    )  # fmt: skip
    fuses = {f.fuse_id: f for f in harness.fuses}
    conns = {c.connector_id: c for c in harness.connectors}

    def cell(v: object) -> str:
        return "" if v is None else repr(v) if isinstance(v, float) else str(v)

    for w in harness.wires:
        fuse = fuses.get(w.fuse_id) if w.fuse_id else None
        conn = conns.get(w.connector_id) if w.connector_id else None
        writer.writerow(
            [
                w.wire_id, w.net.value, w.from_node, w.to_node, w.awg, w.conductors, cell(w.length_m),
                cell(w.design_current_a), cell(w.voltage_drop_v), cell(w.voltage_drop_fraction), w.fuse_id or "",
                "" if fuse is None else cell(fuse.rating_a), w.connector_id or "", "" if conn is None else conn.family,
                BADGE_LABEL_KO[w.weakest_badge], " | ".join(w.status_tags),
            ]
        )  # fmt: skip
    return buf.getvalue()
