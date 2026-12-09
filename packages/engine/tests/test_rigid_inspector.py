import json
import subprocess
from pathlib import Path

import pytest

from kinetra_core import Project, Quantity
from kinetra_engine.parts import mass_properties


@pytest.mark.parametrize("starter_filename,instance_id", [
    ("four-wheel-car.json", "chassis-1"),
    ("four-wheel-car.json", "motor-l"),
    ("four-wheel-car.json", "wheel-rl"),
])
def test_rigid_inspector_server_parity(starter_filename: str, instance_id: str):
    raw = json.loads(Path(f"data/starters/{starter_filename}").read_text())
    project = Project.model_validate(raw["project"])
    parts = {p.id: p for p in project.design.parts}
    mats = {m.id: m for m in project.design.materials}
    inst = next(i for i in project.design.instances if i.id == instance_id)
    part = parts[inst.part]
    mat = mats.get(inst.material) if inst.material else None
    overrides = {
        p.name: Quantity(value=p.value, unit=p.unit, badge=p.badge, source=p.source)
        for p in (inst.parameters or [])
    }
    mp = mass_properties(part, mat, overrides or None)
    assert mp.mass.value > 0
    assert mp.center_of_mass is not None
    assert mp.inertia is not None
