"""The tools as a Home Assistant LLM API, served to MCP clients by the Model Context Protocol Server integration."""
from __future__ import annotations

import voluptuous as vol
from homeassistant.core import HomeAssistant
from homeassistant.helpers import llm

from ..const import DOMAIN
from .catalog import TOOLS
from .policy import BASE
from .server import OPERATION_TOOLS, call_tool

API_ID = "bas_wiresheet"
PROMPT = (
    "BAS Wire Sheet: building automation logic for TEMCO controllers and Home Assistant. Read, simulate, validate and compile freely. "
    "Every tool that writes to a controller, changes production, restores, deletes or widens access only returns a preview with an "
    "operation_id: show it to the person, wait until they approve it in BAS Wire Sheet > MCP Approvals, then call apply_operation once. "
    "You cannot approve operations. Report the outcome exactly: verified, partial, failed or state_unknown. Never retry a write after "
    "state_unknown: read the target again first. Readings of equipment in Commissioning Pending are not faults."
)


class BasTool(llm.Tool):
    # Home Assistant 2026.11+ records which integration provides each tool (required from 2027.10)
    integration = DOMAIN

    def __init__(self, name: str, description: str, params: dict, read_only: bool = False, destructive: bool = False) -> None:
        if hasattr(llm, "ToolAnnotations"):  # Home Assistant 2026.11+: hints for clients and its read-only option
            self.annotations = llm.ToolAnnotations(read_only=read_only, destructive=destructive, idempotent=read_only, open_world=False)
        self.name, self.description = f"bas_{name}", description
        self.parameters = vol.Schema(params)
        self._tool = name

    async def async_call(self, hass: HomeAssistant, tool_input: llm.ToolInput, llm_context: llm.LLMContext):
        user_id = llm_context.context.user_id if llm_context.context else None
        result = await call_tool(hass, user_id, self._tool, dict(tool_input.tool_args or {}))
        # Home Assistant 2026.11+ expects a ToolResult (a plain dict is deprecated, refused from 2027.11); older releases take the dict
        tool_result = getattr(llm, "ToolResult", None)
        return tool_result(data=result) if tool_result is not None else result


def tools() -> list[llm.Tool]:
    out = [BasTool(t.name, t.description + (" Requires operator approval." if t.approval else ""), t.params,
                   read_only=t.family == BASE, destructive=t.approval) for t in TOOLS]
    out += [BasTool(name, desc, {vol.Required(k): v for k, v in params.items()}, read_only=name in ("get_operation", "list_operations"),
                    destructive=name == "apply_operation") for name, (_fn, desc, params) in OPERATION_TOOLS.items()]
    return out


class BasWireSheetApi(llm.API):
    def __init__(self, hass: HomeAssistant) -> None:
        super().__init__(hass=hass, id=API_ID, name="BAS Wire Sheet")

    async def async_get_api_instance(self, llm_context: llm.LLMContext) -> llm.APIInstance:
        return llm.APIInstance(api=self, api_prompt=PROMPT, llm_context=llm_context, tools=tools())
