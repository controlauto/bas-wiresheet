"""Node-RED deploy and rollback against a simulated Admin API: the whole tab is verified, nothing else is touched."""
import asyncio
import contextlib

import aiohttp
import pytest

import ha_harness as h
from fake_nodered import FakeNodeRed

bws = h.bws


def run(tmp_path, scenario):
    """scenario(lab, nodered)"""
    with h.sim.SimController(instance=h.INSTANCE) as controller:
        async def main():
            async with FakeNodeRed() as nr:
                lab = await h.build(tmp_path, controller)
                session = aiohttp.ClientSession()
                client = bws.NodeRedClient(session, {"url": nr.url, "ha_server_id": "server1", "auth": "none", "verify_ssl": True, "timeout": 2})
                lab.data["nodered"] = {bws.TARGET_TEST: client}
                try:
                    await sheet_revision(lab)
                    await scenario(lab, nr)
                finally:
                    await session.close()
                    with contextlib.suppress(Exception):
                        await lab.hass.async_stop(force=True)

        asyncio.run(main())


async def sheet_revision(lab, name="moni"):
    exists = any(s["id"] == "moni" for s in lab.repo.all_sheets())
    (await lab.call("save_draft", sheet=h.moni(name=name), create=not exists)).result
    return (await lab.call("commit", sheet_id="moni")).result["rev"]


async def deploy(lab, rev=1, user=h.ADMIN):
    preview = (await lab.call("deploy_preview", sheet_id="moni", revision=rev)).result
    return await lab.call("deploy", user=user, token=preview["token"])


TAB = bws.tab_id("moni")


def records(lab):
    return lab.repo.get("moni")["deployments"]


def test_verified_deploy_and_rollback_keep_foreign_tabs(tmp_path):
    async def scenario(lab, nr):
        foreign = nr.foreign()
        r = (await deploy(lab)).result
        assert r["status"] == "deployed", r
        await sheet_revision(lab, "moni renamed")
        assert (await deploy(lab, 2)).result["status"] == "deployed"
        assert (await lab.call("rollback", sheet_id="moni")).code == "confirm"
        r = (await lab.call("rollback", sheet_id="moni", confirm="ROLLBACK")).result
        assert r["verified"] and r["restored_rev"] == 1, r
        assert nr.tab(TAB)["label"] == "BAS WS - moni"
        r = (await lab.call("rollback", sheet_id="moni", confirm="ROLLBACK")).result
        assert r["verified"] and r["removed"] and nr.tab(TAB) is None
        assert nr.foreign() == foreign

    run(tmp_path, scenario)


@pytest.mark.parametrize("change", ["func", "wires", "repeat", "type", "env"])
def test_same_ids_with_different_content_is_not_deployed(tmp_path, change):
    async def scenario(lab, nr):
        def mutate(nodes):
            node = next(n for n in nodes if n["type"] == ("inject" if change == "repeat" else "function"))
            if change == "func":
                node["func"] = "return null;"
            elif change == "wires":
                node["wires"] = [[]]
            elif change == "repeat":
                node["repeat"] = "3600"
            elif change == "type":
                node["type"] = "comment"
            else:
                next(n for n in nr.flows if n["id"] == TAB)["env"] = [{"name": "BAS_WS_REVISION", "value": "9", "type": "str"}]

        nr.mutate = mutate
        r = (await deploy(lab)).result
        assert r["status"] == "verify_failed", r
        assert "read-back differs" in r["detail"] and "return null" not in r["detail"]  # names, never contents
        assert records(lab)[-1]["status"] == "verify_failed"

    run(tmp_path, scenario)


def test_timeout_after_the_put_applied_is_verified_by_reading_back(tmp_path):
    async def scenario(lab, nr):
        (await deploy(lab)).result
        await sheet_revision(lab, "moni 2")
        nr.hang_after_write = 5
        r = (await deploy(lab, 2)).result
        assert r["status"] == "deployed", r

    run(tmp_path, scenario)


def test_unreadable_after_the_put_is_uncertain_with_a_recoverable_record(tmp_path):
    async def scenario(lab, nr):
        (await deploy(lab)).result
        old = nr.tab(TAB)
        await sheet_revision(lab, "moni 2")
        preview = (await lab.call("deploy_preview", sheet_id="moni", revision=2)).result
        real = nr._after_write

        async def then_fail(tid):
            await real(tid)
            nr.fail_reads = True

        nr._after_write = then_fail
        r = (await lab.call("deploy", token=preview["token"])).result
        assert r["status"] == "uncertain", r
        assert records(lab)[-1]["backup"]["flow"]["label"] == old["label"]
        assert (await lab.call("delete_sheet", sheet_id="moni", confirm="moni")).code == "not_allowed"
        nr.fail_reads, nr._after_write = False, real
        r = (await lab.call("rollback", sheet_id="moni", confirm="ROLLBACK")).result
        assert r["verified"] and nr.tab(TAB)["label"] == old["label"], (r, nr.tab(TAB)["label"], old["label"])

    run(tmp_path, scenario)


def test_refused_write_changes_nothing(tmp_path):
    async def scenario(lab, nr):
        (await deploy(lab)).result
        await sheet_revision(lab, "moni 2")
        preview = (await lab.call("deploy_preview", sheet_id="moni", revision=2)).result
        nr.reject_writes = True
        r = (await lab.call("deploy", token=preview["token"])).result
        assert r["status"] == "not_applied", r
        nr.reject_writes = False
        r = (await lab.call("rollback", sheet_id="moni", confirm="ROLLBACK")).result
        assert r["verified"] and r["removed"]  # the last verified deployment is the first one

    run(tmp_path, scenario)


@pytest.mark.parametrize("change", ["expired", "other_user", "replaced", "revoked", "role"])
def test_deploy_revalidates(tmp_path, change):
    async def scenario(lab, nr):
        (await deploy(lab)).result
        await sheet_revision(lab, "moni 2")
        preview = (await lab.call("deploy_preview", user=h.EDITOR, sheet_id="moni", revision=2)).result
        user, writes = h.EDITOR, nr.writes
        if change == "expired":
            lab.data["previews"][preview["token"]]["expires"] = 0
        elif change == "other_user":
            user = h.ADMIN
        elif change == "replaced":
            nr.tab(TAB)
            next(n for n in nr.flows if n.get("z") == TAB and n["type"] == "function")["func"] = "// edited in Node-RED"
        elif change == "revoked":
            (await lab.call("sheet_access", sheet_id="moni", editors=[h.ADMIN.id])).result
        else:
            user = h.OPERATOR
        r = await lab.call("deploy", user=user, token=preview["token"])
        assert not r.ok and nr.writes == writes, r
        assert not (await lab.call("deploy", user=h.EDITOR, token=preview["token"])).ok or change in ("role", "other_user")

    run(tmp_path, scenario)


def test_rollback_refuses_a_tab_changed_outside(tmp_path):
    async def scenario(lab, nr):
        (await deploy(lab)).result
        next(n for n in nr.flows if n.get("z") == TAB and n["type"] == "function")["func"] = "// edited in Node-RED"
        writes = nr.writes
        r = await lab.call("rollback", sheet_id="moni", confirm="ROLLBACK")
        assert r.code == "conflict" and nr.writes == writes and nr.tab(TAB) is not None

    run(tmp_path, scenario)
