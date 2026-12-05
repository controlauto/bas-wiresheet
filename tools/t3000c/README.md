# T3000 Control Basic toolchain (Linux build source)

This directory is the source used to build the three binaries shipped in
`custom_components/bas_wiresheet/bin/`:

| Binary | What it is | Built from |
|---|---|---|
| `t3000c` | Control Basic compiler / decompiler | `vendor/.../CM5/BacNetProgram_transplant.cpp` (patched at build time) + `driver/driver.inc` |
| `t3000vm` | Single-run interpreter harness | `driver/vm.cpp` + `vendor/.../T3000/decode.c` (via `VirtualProgramEngine.cpp` excerpts) |
| `t3000sim` | Persistent virtual-controller scan engine | `driver/vmserve.cpp` + the same interpreter |

## Layout

- `vendor/e2cc801d/` — unmodified files from upstream
  [temcocontrols/T3000_Building_Automation_System](https://github.com/temcocontrols/T3000_Building_Automation_System)
  at commit `e2cc801d6f81150ed895f3bd80a04033e968a0d2`, with its `LICENSE.txt`. Every file is
  byte-identical to upstream at that commit (same git blob SHA).
- `shim/` — Linux compatibility headers replacing the Windows/MFC headers the upstream code
  includes (`stdafx.h`, `windows.h`, BACnet/alarm/user-data structures).
- `driver/` — the C++ entry points (`driver.inc` for the compiler, `vm.cpp`, `vmserve.cpp`).
- `build.sh` — the build script. Build-only patches are applied with `sed` into `build/src/`
  (path separator, removal of MFC syntax-highlighting code, a NULL assignment MSVC accepts);
  the vendor files are never modified. Constants are extracted from `global_define.h` into
  `build/src/gen_constants.h`.

## Toolchain and flags

- Compiler: Zig 0.17.1 (`ziglang==0.17.1` from PyPI), used as `python -m ziglang c++`.
- Target: `x86-linux-musl` (32-bit, same type sizes as T3000), static.
- Flags: `-std=gnu++14 -fpermissive -fms-extensions -Os -fsanitize=undefined
  -fno-sanitize=alignment -fsanitize-trap=undefined -s -w -ferror-limit=0`.

## Reproduce

From the repository root:

```bash
python3 -m venv .venv-toolchain
.venv-toolchain/bin/pip install --require-hashes -r tools/t3000c/requirements.txt
bash tools/t3000c/build.sh        # writes build/ and installs into custom_components/bas_wiresheet/bin/
git status --short custom_components/bas_wiresheet/bin/   # empty: the rebuilt binaries are identical
```

Expected git blob SHAs (`git hash-object`):

| Binary | Blob SHA |
|---|---|
| `t3000c` | `6c439407bb63b4dcb2ea56e3e387d015878dcf7e` |
| `t3000vm` | `fb9ac19b77e94db44eccf2d9ef5c3a219acb400a` |
| `t3000sim` | `cc4897f6b863f879a8011f37448814c81437bd84` |

`build/` and `.venv-toolchain/` are build outputs and are not committed. `build.sh` uses `T3000_PYTHON` when set,
otherwise `.venv-toolchain/bin/python`.

## CI

- `.github/workflows/toolchain.yml` rebuilds the three binaries on every change to this directory or to `bin/` and
  fails if they differ from the committed files.
- `.github/workflows/release.yml` runs on every published release: it deletes the committed binaries, builds them from
  this source, checks they are identical, and attaches `bas_wiresheet.zip` plus `SHA256SUMS` to the release. HACS
  installs that zip (`zip_release` in `hacs.json`).
