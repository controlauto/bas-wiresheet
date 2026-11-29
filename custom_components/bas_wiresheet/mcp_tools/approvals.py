"""Preview -> operator approval -> apply, for everything that writes to a controller, changes production, restores,
deletes or widens access.

A preview is bound to the requesting user, the operation, its exact arguments and the state it was made from. It
expires, is used once, and its outcome is kept so that a retry returns the recorded result instead of writing again.
"""
from __future__ import annotations

import hashlib
import json
import secrets
import time
from dataclasses import dataclass, field
from typing import Any

TTL_S = 900           # to approve
APPLY_TTL_S = 900     # to apply, after approval
KEEP = 200

PENDING, APPROVED, REJECTED, APPLYING, DONE, EXPIRED, STALE = "pending_approval", "approved", "rejected", "applying", "done", "expired", "stale"
OUTCOMES = ("verified", "partial", "failed", "state_unknown")


def digest(value: Any) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, default=str).encode()).hexdigest()


@dataclass
class Operation:
    id: str
    tool: str
    args: dict
    user_id: str
    user_name: str
    target: str
    summary: dict
    state: Any                       # what the approval was given for
    created: float
    expires: float
    status: str = PENDING
    decided_by: str | None = None
    decided_by_id: str | None = None
    decided_at: float | None = None
    outcome: str | None = None
    result: dict | None = None
    job: str | None = None
    history: list = field(default_factory=list)

    def public(self) -> dict:
        return {"operation_id": self.id, "tool": self.tool, "target": self.target, "status": self.status, "requested_by": self.user_name,
                "arguments": self.args, "preview": self.summary, "fingerprint": digest([self.tool, self.args, self.state])[:16],
                "expires_in_s": max(0, int(self.expires - time.time())), "approved_by": self.decided_by if self.status != REJECTED else None,
                "rejected_by": self.decided_by if self.status == REJECTED else None, "outcome": self.outcome, "result": self.result}


class Approvals:
    def __init__(self) -> None:
        self.items: dict[str, Operation] = {}

    def create(self, tool: str, args: dict, user, target: str, summary: dict, state: Any) -> Operation:
        now = time.time()
        op = Operation("op_" + secrets.token_urlsafe(12), tool, args, user.id, user.name or user.id, target, summary, state, now, now + TTL_S)
        self.items[op.id] = op
        for old in list(self.items)[:-KEEP]:
            if self.items[old].status != APPLYING:
                del self.items[old]
        return op

    def get(self, op_id: str) -> Operation | None:
        op = self.items.get(op_id)
        if op and op.status in (PENDING, APPROVED) and time.time() > op.expires:
            op.status = EXPIRED
        return op

    def pending(self) -> list[Operation]:
        return [o for o in (self.get(i) for i in list(self.items)) if o.status == PENDING]

    def decide(self, op_id: str, approve: bool, user) -> Operation:
        op = self.get(op_id)
        if op is None:
            raise ValueError("Unknown operation")
        if op.status != PENDING:
            raise ValueError(f"This operation is {op.status}, not waiting for approval")
        op.decided_by, op.decided_by_id, op.decided_at = user.name or user.id, user.id, time.time()
        op.status = APPROVED if approve else REJECTED
        op.expires = time.time() + APPLY_TTL_S
        return op

    def claim(self, op_id: str, user) -> Operation:
        """Take an approved operation for execution, once. Checked and changed without awaiting in between."""
        op = self.get(op_id)
        if op is None or op.user_id != user.id:
            raise ValueError("Unknown operation for this user (previews do not survive a restart of Home Assistant)")
        if op.status == APPROVED:
            op.status = APPLYING
            return op
        raise ValueError({PENDING: "Waiting for an operator to approve it in BAS Wire Sheet > MCP Approvals", REJECTED: "The operator rejected it",
                          APPLYING: "It is being applied now: check its status, do not send it again",
                          DONE: "Already applied: check its status for the recorded result", EXPIRED: "Expired: make a new preview",
                          STALE: "The target changed after the preview: make a new one"}[op.status])
