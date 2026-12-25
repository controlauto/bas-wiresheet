# Recovering a program that lost its code

A TEMCO controller keeps a record of each program (name, size, ON/OFF) apart from the code itself. The code can be lost while
the record stays. The slot then reports a size, often still says ON, and returns only zeros. BAS Wire Sheet calls this an
**inconsistent readback**. It is not an empty slot, and nothing is loaded into it automatically.

*Recover Last Good Program* puts back the last complete copy that Program Watch stored. It needs a person at every decision.

## Where to find it

- **Project tree:** each program carries a sign and a word. Right-click it for *Recover Last Good Program…*, *Stored Copies and
  Versions…* and *Program and Slot Details*. The tree filter *Program recovery* shows only what needs attention.
- **Program and Slot Details:** the warning, the facts, and *Check Readback, View Last Good Copy, Compare Versions, Recover Last Good
  Program, Export Recovery Backup*.
- **Tools > Program Recovery Center:** every program of every controller, with filters and the recovery history.

| Sign | State | Meaning |
|---|---|---|
| ✓ green | Verified | The controller returned this program at the last read |
| ? yellow | Verification Pending | Not read yet, stale, changed outside the panel, or the last read failed |
| ≠ orange | Inconsistent Readback | A size without code, not confirmed yet |
| ✖ red | Code Lost / Recovery Required | *Check Readback* found the code missing in every read |
| ⟲ blue | Recovery Available | A complete copy is stored (shown beside the state) |
| ○ gray | Empty Slot | Size 0 and no code |

## The five steps

1. **Diagnose.** Identity, slot, reported size and readable code. *Check Readback* reads the slot three times, two seconds apart. Recovery goes on
   only when every read agrees that the code is missing. The result is valid for 10 minutes.
2. **Select Source.** The newest complete copy is chosen, first among those with the size the controller still reports. Seed,
   empty, incomplete and damaged copies are listed with the reason, and cannot be chosen.
3. **Validate.** T3000's compiler compiles the listing, and the result must have the same logic digest and list the same lines
   again. The step also checks size, controller, slot, digests, and equipment and safety locks, and lists the outputs and variables the program writes.
4. **Preview.** What the slot holds now, what it will hold, and what is written. The operator types `RECOVER PROGRAM` and the slot number.
5. **Verification.** The slot is read again: code, SHA-256, logic, size, and that the program is stopped.

The program **stays stopped**. Starting it is a separate decision, after a look at the equipment.

| Result | What it means | What to do |
|---|---|---|
| RECOVERY VERIFIED | Loaded and read back exactly | Check the equipment, then start the program |
| RECOVERY FAILED | Nothing was written, or the slot was put back as it was | Read the reason, run *Check Readback*, start again |
| STATE UNKNOWN | Something was written and could not be verified, or Home Assistant stopped meanwhile | Do not start the program. Run *Check Readback* first |

## What is loaded

The stored byte code, not a sheet and not text. A running program keeps data inside its own code: timer counts, `INTERVAL` countdowns and
values of local variables. Only those places go back to the value a new program has, so that a delay does not start already elapsed.
Every instruction stays byte for byte. The comparison of logic leaves the same places out.

Only the selected program is written: OFF, code, size. Other programs, points, schedules, PID loops, network settings and alarms are not touched.

## What counts as what

| Record | Meaning |
|---|---|
| Current controller state | The last answer of the controller |
| Last successful read | When code was last returned |
| Last good copy | The newest complete copy, the source of a recovery |
| Previous deployed version | What the panel kept before it replaced a program. *Restore Previous Version* uses it, and it may be a seed |
| Seed program | Up to three constants and `END`, loaded to prepare a slot. Never a recovery |
| Recovery history | Every recovery with its source, checks and result |

Empty, inconsistent and failed reads never replace a good copy, and the newest control program is never dropped from the history.

## Troubleshooting

| You see | Reason | What to do |
|---|---|---|
| *Run Check Readback* | The loss is not confirmed yet | Run it from the details of the program |
| *Communication with the controller is not reliable* | The three reads differ, or one failed | Check network, router and address. Recovery stays blocked until three reads agree |
| *The last Check Readback is older than 10 minutes* | It expired | Run it again |
| *There is no complete copy of this program* | Program Watch never read it, or only seeds and damaged copies exist | Load it from its sheet with *Send to Controller*, or from a T3000 file |
| *This program slot is not enabled for writing* | Access settings | An administrator enables the slot |
| *The listing does not compile back to the same logic* | T3000's own listing loses brackets or does not support an instruction | The copy itself is intact. Use *Export Recovery Backup*; it cannot be loaded from here |
| *It is another version* (warning) | The reported size is not the one of this copy | Compare versions before you continue |
| *The preview expired…* | 10 minutes passed, it was used, or Home Assistant restarted | Preview again |
| *Program changed on the controller since the plan* | Somebody loaded something meanwhile | Nothing was written. Diagnose again |
| The code is lost again after a recovery | The controller does not keep its memory | Look at power, battery and firmware before you recover once more |

## Backups

*Export Recovery Backup* (one program) and *Export Verified Copies* (a controller) make a ZIP file with the T3000 listing, the exact byte code
and `recovery.json` with times, SHA-256 and logic digests. They work while the controller returns no code. *Export Stored Programs* also
uses the last good copy now, and says so in its README.

## Through MCP

Clients can diagnose and prepare: `bas_get_recovery_status`, `bas_list_recovery_versions`, `bas_check_program_readback`, `bas_validate_recovery`,
`bas_preview_program_recovery`, `bas_get_recovery_result`. No tool recovers a program. The final step exists only in the panel, for an editor in an interactive session.
