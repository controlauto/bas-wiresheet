# MCP access (Claude and other Model Context Protocol clients)

Optional and off by default. MCP clients use the same backend as the panel: the same validation, permissions, locks,
compiler, audit and recovery. Every write needs a person's approval in the panel.

## How it works

```
Claude / MCP client --HTTPS--> Home Assistant "Model Context Protocol Server" integration (/api/mcp)
                                  -> LLM API "BAS Wire Sheet" (registered only while MCP is enabled)
                                       -> one tool per operation -> the panel's own command handlers
Operator (browser) --> BAS Wire Sheet > MCP Approvals --> approve / reject
```

- Tool calls run under the identity of the Home Assistant user whose token the client uses.
- There is no tool that runs an arbitrary command.
- Supported Home Assistant versions: 2026.2 and later (tested with 2026.2.3 and 2026.11.2).

## Setup (administrator)

1. **Create the agent account.** *Settings > People > Users > Add user*, **not** an administrator. Use it for nothing
   else.
2. **BAS Wire Sheet > Configure > MCP access** (or YAML below): turn MCP on, choose the operation families that may
   write, and choose the agent account under *MCP agent accounts*. For write operations the account also needs the Wire
   Sheet editor role (*General and access > Other editors*, its user id).
3. **Settings > Devices & services > Add integration > Model Context Protocol Server.** Expose **only the "BAS Wire Sheet"
   API** to this agent. On Home Assistant 2026.11 and later open the integration's *Configure* dialog and:
   - turn off *All LLM APIs* and select *BAS Wire Sheet* (otherwise the agent also gets the Assist home-control tools);
   - turn off *Require administrator* (the agent must not be an administrator);
   - leave *Read only* off if writes with approval are wanted (turning it on offers only reading tools).
4. Log in once as the agent account and create a **long-lived access token** (profile page). Then log out.

```yaml
bas_wiresheet:
  editors: ["<agent user id>"]
  mcp:
    enabled: true
    families: [sheets, programs]       # sheets, runtime, points, programs, operations, backups, nodered, configuration
    agent_users: ["<agent user id>"]
```

With `families: []` (the default) a client can read, simulate, validate and compile only.

## Connect Claude

**Claude Code** (Streamable HTTP):

```bash
claude mcp add --transport http bas-wiresheet https://<your-home-assistant>/api/mcp \
  --header "Authorization: Bearer <agent long-lived token>"
```

**Claude Desktop** (through the `mcp-proxy` bridge):

```json
{"mcpServers": {"bas-wiresheet": {"command": "mcp-proxy",
  "args": ["--transport", "streamablehttp", "--stateless", "https://<your-home-assistant>/api/mcp"],
  "env": {"API_ACCESS_TOKEN": "<agent long-lived token>"}}}}
```

Keep the token out of repositories and chat. Use HTTPS or a private network; do not expose Home Assistant to the
internet for this.

## What the agent account can and cannot do

- Write families work only for accounts declared as agents, which must not be administrators.
- An agent account **cannot** use the panel's write commands (they refuse it), adjust exposed parameters through
  Home Assistant, or approve operations.
- Approvals are accepted only from an interactive Home Assistant session of an editor who is not an agent. Long-lived
  access tokens, an administrator's included, cannot approve.
- **Limit to understand:** Home Assistant does not restrict which *services* a non-administrator token may call. A
  program that holds the agent's token and makes its own HTTP requests could control Home Assistant entities (including
  writable BACnet entities) outside BAS Wire Sheet. The approval guarantee covers BAS Wire Sheet operations. Give the
  token only to the MCP client, and do not let an assistant with shell access read it.
- Integration settings (access, editors, MCP families, credentials) are not available through MCP.

## Writing: preview, approval, apply, read back

1. Call the write tool (for example `bas_send_program`). Nothing is written. The reply has an `operation_id`, the exact
   arguments and the preview (destination, differences, points written, warnings) and expires in 15 minutes.
2. An operator opens **BAS Wire Sheet > MCP Approvals**, reviews that exact change and approves or rejects it.
   Requests that change only labels and descriptions can be approved together from one list; each keeps its own fingerprint and record.
   A name that would make a point protected, and every value, unit or program, is decided alone.
3. The client calls `bas_apply_operation` once. Permissions, the approver's role and the target are checked again; if
   anything changed since the preview, nothing is written and a new preview is needed.
4. The outcome is one of:

| Outcome | Meaning |
|---|---|
| `verified` | Written and confirmed by reading back |
| `partial` | Some of it is confirmed (for example loaded but not started, or a Node-RED tab that differs) |
| `failed` | Nothing changed, or the previous content was put back and verified |
| `state_unknown` | It cannot be told: read the target again; backups are kept; for programs use `bas_reconcile_slot` |

Calling `bas_apply_operation` again (for example after a client timeout) returns the recorded outcome; it never writes a
second time. Long operations (backup, restore) return a job; follow them with `bas_get_job` / `bas_get_operation`.
History records who asked, who approved and what the read-back confirmed. Pending previews do not survive a restart of
Home Assistant; an interrupted transfer is shown as *not verified* after the restart.

## Lost programs

`bas_get_recovery_status`, `bas_list_recovery_versions`, `bas_check_program_readback`, `bas_validate_recovery`, `bas_preview_program_recovery` and
`bas_get_recovery_result` diagnose a program whose code the controller lost and prepare its recovery. They write nothing. The preview has
no token, and there is no operation to approve: an operator recovers the program in *Program Recovery Center* with the typed
confirmation. The panel command refuses MCP requests, agent accounts and access tokens. See [program-recovery.md](program-recovery.md).

## Example session

Ask Claude, for instance:

1. *"List the sheets and controllers."* - `bas_list_sheets`, `bas_list_controllers`.
2. *"Run the VAV + AHU demo and tell me how the static pressure setpoint behaves."* - `bas_simulation_start` with the
   demo sheet and the scenario `vav-ahu-static-reset`.
3. *"Create a VAV reheat sheet for controller 123456 on program 3 with the damper on OUT13."* -
   `bas_check_template_values`, `bas_create_sheets_from_template`, `bas_compile_t3000`.
4. *"Send it."* - `bas_send_program` returns a preview. Approve it in the panel. Then *"Apply it."* -
   `bas_apply_operation`, then `bas_read_program` to show what the controller holds.

## Data quality and commissioning

Readings come with their quality. Equipment declared Commissioning Pending is reported as such; its invalid readings
are not faults, and its locks apply to every tool.

## Testing

- `tests/test_mcp_contract.py`, `tests/test_mcp_tools.py`: every tool against the simulated controller and Node-RED.
- `python tests/integration/mcp_e2e.py`: a real MCP client against a real, isolated Home Assistant with the Model Context
  Protocol Server integration (needs `homeassistant` and that integration's requirements installed).
