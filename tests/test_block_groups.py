"""Functions drawn on a sheet are a name on its blocks ("group"): validating and compiling must not depend on it."""
import copy

import pytest

from test_hvac_package import compiled, component, t


@pytest.mark.parametrize("typ", ["vav_reheat", "pump_dp_control", "filter_dp_alarm"])
def test_a_group_does_not_change_the_program(typ):
    sheet = component(typ)[0]
    grouped = copy.deepcopy(sheet)
    for b in grouped["blocks"][:3]:
        b["group"] = "Pump status"
    assert t.validation.validate_sheet(sheet) == t.validation.validate_sheet(grouped)
    assert compiled(sheet) == compiled(grouped)
