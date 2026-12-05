#!/bin/bash
# Builds T3000's own Control Basic compiler (vendor pin e2cc801d) for Linux x86 (32-bit, same type sizes as T3000).
set -eu
H=$(cd "$(dirname "$0")" && pwd)
# Python with ziglang==0.17.1 installed (CI sets T3000_PYTHON; local default is the repo venv).
PY=${T3000_PYTHON:-$H/../../.venv-toolchain/bin/python}
 V=$H/vendor/e2cc801d/T3000/CM5; B=$H/build; mkdir -p "$B/src"
export ZIG_GLOBAL_CACHE_DIR=${ZIG_GLOBAL_CACHE_DIR:-$B/.zig-g} ZIG_LOCAL_CACHE_DIR=${ZIG_LOCAL_CACHE_DIR:-$B/.zig-l}
for f in PARSER.H ROUTER.H T3000DEF.H; do cp "$V/$f" "$B/src/$f"; done
cp "$B/src/PARSER.H" "$B/src/parser.h"
G="$V/../global_define.h"
{ sed -n '293,310p' "$G" | grep -E '^const int TYPE_'; sed -n '441,475p' "$G" | grep -E '^const int BAC_'; sed -n '2105,2155p' "$G" | grep -E '^#define +(BAC_|MAX_FUNCTION_COUNT)'; awk 'NR>=2860 && NR<=2913' "$G" | awk '/typedef (struct|union)/{f=1;b=""} f{b=b $0 "\n"} /}[[:space:]]*Str_points;/{printf "%s",b; exit}'; } > "$B/src/gen_constants.h"
# Build-only patches (vendor files stay untouched): path separator, drop MFC syntax-highlight code, NULL assignment MSVC accepts.
sed -e 's#"\.\.\\global_define\.h"#"global_define.h"#' -e '9023,9130d' -e '8851,9014d' -e '8521,8532d' -e "s/^\\([[:space:]]*\\)temp = '\\\\0' ;/\\1temp = 0 ;/" "$V/BacNetProgram_transplant.cpp" > "$B/src/transplant.cpp"
cat "$B/src/transplant.cpp" "$H/driver/driver.inc" > "$B/src/t3000c.cpp"
"$PY" -m ziglang c++ -target x86-linux-musl -std=gnu++14 -fpermissive -fms-extensions -Os -fsanitize=undefined -fno-sanitize=alignment -fsanitize-trap=undefined -s -w -ferror-limit=0 -I"$H/shim" -I"$B/src" "$B/src/t3000c.cpp" -o "$B/t3000c"
# Interpreter harness (T3000 decode.c)
T=$H/vendor/e2cc801d/T3000
sed -n '30,141p' "$T/VirtualProgramEngine.cpp" > "$B/src/vm_prelude.inc"
sed -n '204,272p' "$T/VirtualProgramEngine.cpp" | grep -v '^S16_T get_point' > "$B/src/vm_globals.inc"
"$PY" -m ziglang c++ -target x86-linux-musl -std=gnu++14 -fpermissive -fms-extensions -Os -fsanitize=undefined -fno-sanitize=alignment -fsanitize-trap=undefined -s -w -ferror-limit=0 -I"$H/shim/vm" -I"$T" -I"$B/src" "$H/driver/vm.cpp" -o "$B/t3000vm"
# Virtual controller scan engine: the same interpreter as a persistent process (16 slots, shared point tables)
"$PY" -m ziglang c++ -target x86-linux-musl -std=gnu++14 -fpermissive -fms-extensions -Os -fsanitize=undefined -fno-sanitize=alignment -fsanitize-trap=undefined -s -w -ferror-limit=0 -I"$H/shim/vm" -I"$T" -I"$B/src" "$H/driver/vmserve.cpp" -o "$B/t3000sim"
install -d "$H/../../custom_components/bas_wiresheet/bin"
install -m 755 "$B/t3000c" "$B/t3000vm" "$B/t3000sim" "$H/../../custom_components/bas_wiresheet/bin/"
