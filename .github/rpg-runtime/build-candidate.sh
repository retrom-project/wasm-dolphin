#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
output=${1:?absolute empty output directory required}

python3 "$root/.github/rpg-runtime/candidate_descriptor.py" prepare "$output"

# Locate shared host tools when running inside a retrom-project workspace, or accept explicit CI env overrides.
workspace_tools=""
probe="$root"
for _ in 1 2 3 4 5 6; do
  if [[ -d "$probe/tools/emsdk-5.0.7-linux-x64" ]]; then
    workspace_tools="$probe/tools"
    break
  fi
  parent=$(dirname "$probe")
  [[ "$parent" == "$probe" ]] && break
  probe="$parent"
done

emsdk_root="${EMSDK_ROOT:-${workspace_tools:+$workspace_tools/emsdk-5.0.7-linux-x64}}"
if [[ -z "$emsdk_root" || ! -f "$emsdk_root/emsdk_env.sh" ]]; then
  echo "EMSDK_ROOT (Emscripten 5.0.7) not found" >&2
  exit 1
fi

# shellcheck source=/dev/null
source "$emsdk_root/emsdk_env.sh" >/dev/null

cmake_bin="${CMAKE_BIN:-${workspace_tools:+$workspace_tools/cmake-4.4.4-linux-x64/bin/cmake}}"
if [[ -n "$cmake_bin" && -x "$cmake_bin" ]]; then
  cmake_dir=$(dirname "$cmake_bin")
  export PATH="$cmake_dir:$PATH"
fi

rustup_home="${RUSTUP_HOME:-${workspace_tools:+$workspace_tools/rustup-dolphin-nightly-linux-x64}}"
if [[ -z "$rustup_home" || ! -d "$rustup_home/toolchains" ]]; then
  echo "RUSTUP_HOME (Rust nightly-2026-05-15) not found" >&2
  exit 1
fi
export RUSTUP_HOME="$rustup_home"
export CARGO_HOME="${CARGO_HOME:-$rustup_home/cargo-home}"
mkdir -p "$CARGO_HOME"

rust_toolchain_bin=""
for candidate in "$rustup_home"/toolchains/nightly-2026-05-15-*/bin "$rustup_home"/toolchains/nightly-*/bin; do
  if [[ -x "$candidate/rustc" && -x "$candidate/cargo" ]]; then
    rust_toolchain_bin="$candidate"
    break
  fi
done
if [[ -z "$rust_toolchain_bin" ]]; then
  echo "Rust nightly toolchain binary directory not found under $rustup_home" >&2
  exit 1
fi
export PATH="$rust_toolchain_bin:$PATH"
export RUSTC="$rust_toolchain_bin/rustc"
export CARGO="$rust_toolchain_bin/cargo"

node_bin="${EMSDK_NODE:-$(command -v node)}"
"$node_bin" --test "$root"/retrom/*.test.mjs "$root/tests/retrom-jit-perf-invariants.test.mjs"
python3 -B -m unittest discover -s "$root/.github/rpg-runtime" -p 'test_*.py'

# Prepare pinned upstream Dolphin source + locked upstream patches + Retrom overlay patches.
dolphin_dir="${DOLPHIN_SOURCE_DIR:-$root/vendor/dolphin}"
if [[ ! -f "$dolphin_dir/CMakeLists.txt" ]]; then
  (cd "$root" && "$node_bin" tools/fetch-dolphin.mjs && "$node_bin" tools/patch-upstream-wasm.mjs)
fi
if [[ -d "$root/patches/dolphin-wasm/retrom" ]]; then
  while IFS= read -r -d '' retrom_patch; do
    if ! git -C "$dolphin_dir" apply --reverse --check "$retrom_patch" >/dev/null 2>&1; then
      git -C "$dolphin_dir" apply "$retrom_patch"
    fi
  done < <(LC_ALL=C find "$root/patches/dolphin-wasm/retrom" -maxdepth 1 -type f -name '*.patch' -print0 | LC_ALL=C sort -z)
fi

RETROM_REQUIRE_NATIVE_TESTS=1 "$node_bin" --test "$root/tests/retrom-jit-codegen-exec.test.mjs"

# Build the pinned Naga SPIR-V -> WGSL static library for wasm32-unknown-emscripten.
naga_dir="$root/tools/naga-spirv-wgsl"
(
  cd "$naga_dir"
  "$CARGO" build --locked --release --target wasm32-unknown-emscripten \
    --config "target.wasm32-unknown-emscripten.rustflags=[\"-C\",\"target-feature=+atomics,+bulk-memory,+mutable-globals\",\"--remap-path-prefix=${naga_dir}=/naga\",\"--remap-path-prefix=${CARGO_HOME}=/cargo\"]"
)
naga_lib="$naga_dir/target/wasm32-unknown-emscripten/release/libnaga_spirv_wgsl.a"
if [[ ! -f "$naga_lib" ]]; then
  echo "Missing built Naga static library: $naga_lib" >&2
  exit 1
fi

export SOURCE_DATE_EPOCH=1700000000
build_dir="${DOLPHIN_WASM_BUILD_DIR:-$root/.retrom-build/dolphin-wasm}"
stage_out="${DOLPHIN_WASM_OUTPUT_DIR:-$root/.retrom-build/out}"
mkdir -p "$build_dir" "$stage_out"

wasm_flags="-O3 -pthread -msimd128 -flto -ffile-prefix-map=${root}=/src -fdebug-prefix-map=${root}=/src -ffile-prefix-map=${dolphin_dir}=/dolphin -fdebug-prefix-map=${dolphin_dir}=/dolphin -ffile-prefix-map=${build_dir}=/build -fdebug-prefix-map=${build_dir}=/build -DXXH_VECTOR=0 -DDOLPHIN_WEB_HOT_COUNTERS=0 -DDOLPHIN_WEB_INLINE_FAST_BRANCH=1 -DDOLPHIN_WEB_FALLBACK_MAP_DIAGNOSTICS=0 -DDOLPHIN_WEB_FALLBACK_MAP_BITS=20 -DDOLPHIN_WEB_DIRECT_WASM_BLOCK_DISPATCH=0"

emcmake cmake -S "$dolphin_dir" -B "$build_dir" -GNinja \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_TRY_COMPILE_CONFIGURATION=Debug \
  -DUSE_SYSTEM_LIBS=OFF \
  -DENABLE_GENERIC=ON \
  -DENABLE_QT=OFF \
  -DENABLE_NOGUI=OFF \
  -DENABLE_CLI_TOOL=OFF \
  -DENABLE_HEADLESS=OFF \
  -DENABLE_ALSA=OFF \
  -DENABLE_PULSEAUDIO=OFF \
  -DENABLE_CUBEB=OFF \
  -DENABLE_X11=OFF \
  -DENABLE_EGL=OFF \
  -DENABLE_SDL=OFF \
  -DENABLE_VULKAN=OFF \
  -DENABLE_LLVM=OFF \
  -DENABLE_TESTS=OFF \
  -DUSE_UPNP=OFF \
  -DUSE_DISCORD_PRESENCE=OFF \
  -DUSE_MGBA=OFF \
  -DUSE_RETRO_ACHIEVEMENTS=OFF \
  -DENABLE_AUTOUPDATE=OFF \
  -DENABLE_ANALYTICS=OFF \
  -DENCODE_FRAMEDUMPS=OFF \
  -DWITH_OPTIM=OFF \
  -DWITH_SSE2=OFF \
  -DWITH_SSSE3=OFF \
  -DWITH_SSE41=OFF \
  -DWITH_SSE42=OFF \
  -DWITH_PCLMULQDQ=OFF \
  -DWITH_AVX2=OFF \
  -DWITH_AVX512=OFF \
  -DWITH_AVX512VNNI=OFF \
  -DWITH_VPCLMULQDQ=OFF \
  -DDOLPHIN_WC_REVISION=e22551eae1c84a7e4d0b6a5c519ef4ed4ef69df1 \
  -DDOLPHIN_WC_DESCRIBE=retrom-dolphin-e22551ea \
  -DDOLPHIN_WC_BRANCH=retrom \
  -DCMAKE_C_FLAGS:STRING="$wasm_flags" \
  -DCMAKE_CXX_FLAGS:STRING="$wasm_flags" \
  -DCMAKE_C_FLAGS_DEBUG:STRING="-O0 -fno-lto" \
  -DCMAKE_CXX_FLAGS_DEBUG:STRING="-O0 -fno-lto" \
  -DDOLPHIN_WASM_NAGA_WGSL_LIB="$naga_lib" \
  -DDOLPHIN_WASM_JIT_CACHE_PRE_JS="$root/tools/jit-cache-prejs.js" \
  -DDOLPHIN_WASM_MEMORY_PAGES=24576 \
  -DDOLPHIN_WASM_PROJECT_ROOT="$root" \
  -DDOLPHIN_WASM_BRIDGE_SOURCE="$root/core/upstream/dolphin_web_discio.cpp" \
  -DDOLPHIN_WASM_SHARED_SOURCE_DIR="$root/core/upstream" \
  -DDOLPHIN_WASM_CORE_SOURCE="$root/core/upstream/dolphin_web_core.cpp" \
  -DDOLPHIN_WASM_OUTPUT_DIR="$stage_out"

cmake --build "$build_dir" --target dolphin_web_core --parallel "${BUILD_PARALLELISM:-$(nproc)}" 2>&1 | tee "$build_dir/build.log"
if grep -n "signature mismatch" "$build_dir/build.log"; then
  echo "ERROR: wasm-ld reported signature mismatches" >&2
  exit 1
fi

esbuild_bin="${ESBUILD_BIN:-}"
if [[ -z "$esbuild_bin" && -n "$workspace_tools" ]]; then
  ws_root="$(dirname "$workspace_tools")"
  candidate_esbuild="$ws_root/project/retrom-runtime/node_modules/.bin/esbuild"
  if [[ -x "$candidate_esbuild" && "$("$candidate_esbuild" --version 2>/dev/null || true)" == "0.27.0" ]]; then
    esbuild_bin="$candidate_esbuild"
  fi
fi
if [[ -z "$esbuild_bin" || ! -x "$esbuild_bin" ]]; then
  bundler_dir="$root/.retrom-build/bundler"
  mkdir -p "$bundler_dir"
  if [[ ! -x "$bundler_dir/node_modules/.bin/esbuild" ]]; then
    cp "$root/.github/rpg-runtime/bundler/package.json" "$bundler_dir/"
    npm install --prefix "$bundler_dir" --cache "$root/.retrom-build/npm-cache" --no-audit --no-fund
  fi
  esbuild_bin="$bundler_dir/node_modules/.bin/esbuild"
fi

(
  cd "$root"
  "$esbuild_bin" retrom/dolphin-retrom.mjs \
    --bundle --format=esm --platform=browser --target=es2022 \
    --outfile="$output/dolphin-retrom.mjs"
  "$esbuild_bin" retrom/dolphin-worker.mjs \
    --bundle --format=esm --platform=browser --target=es2022 \
    --outfile="$output/dolphin-worker.mjs"
  "$esbuild_bin" src/audio-worklet-processor.js \
    --bundle --format=esm --platform=browser --target=es2022 \
    --outfile="$output/dolphin-audio-worklet.mjs"
)

cp "$stage_out/dolphin-core-upstream.js" "$stage_out/dolphin-core-upstream.wasm" "$output/"
python3 "$root/.github/rpg-runtime/licenses.py" "$root" "$output/LICENSE" "$dolphin_dir" "$emsdk_root/upstream/emscripten/LICENSE"
python3 "$root/.github/rpg-runtime/candidate_descriptor.py" finalize "$output" --core-id dolphin
