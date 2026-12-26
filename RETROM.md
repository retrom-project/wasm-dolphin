# Retrom browser integration

The upstream mirror is `main`. The pinned maintenance branch and upstream commits are recorded in
`retrom-fork.json`; feature work branches from that baseline. Retrom changes are not merged into
the upstream mirror. Candidate builds are explicit through `.github/rpg-runtime/build-candidate.sh`.

`retrom/dolphin-retrom.mjs` exports the host-independent `dolphin-host-v1` interface for Nintendo
GameCube (`dolphin-gamecube`). A fresh same-origin blank frame owns one dedicated Dolphin worker
(`dolphin-worker.mjs`) hosting the Emscripten pthread WASM core (`dolphin-core-upstream.{js,wasm}`),
a 2D presentation canvas receiving detached WebGPU `ImageBitmap` frames (or detached CPU software
renderer frames when WebGPU is unavailable or explicitly disabled), Web Audio Worklet output
(`dolphin-audio-worklet.mjs`) with automatic scheduled-buffer fallback and host volume control,
1:1 W3C Standard Gamepad + independent keyboard input, and a SharedArrayBuffer Content I/O bridge
(`CONTENTIOFS`) connected directly to Retrom Content I/O v1 (`ContentReaderV1`).

Checkpoints use `dolphin-state-v1`: an uncompressed content-bound envelope (`DLPNCHK1`) containing
a native Dolphin save state written with `CompressionType::Uncompressed` (`SaveStateFileRaw`) plus
GameCube `MemoryCardFolder` / SRAM files under `/dolphin-user/GC`, compressed once at
`retrom-runtime`'s public storage boundary. Capture pauses the core cleanly; restore seeds GC
memory card files before `BootDisc` and loads the instant state via `LoadStateFileChecked` once the
core and WebGPU command ring are live.

Minimal C++ fork overlay (`patches/dolphin-wasm/retrom/0001-retrom-uncompressed-state-and-gc-sys.patch`
and `core/upstream/dolphin_web_core.cpp`):
- `SaveStateFileRaw` / `GetSaveStateOpStatus`: synchronous uncompressed state capture with atomic
  completion status.
- `LoadStateFileChecked` / `GetLoadStateOpStatus`: checked state restore preserving the WebGPU ring
  after-load resync callback, freeing the undo buffer after load, and reporting pass/fail atomically.
- Embeds Dolphin's open-source GameCube replacement IPL fonts and free DSP ROMs
  (`Data/Sys/GC@/dolphin-sys/GC`).

Run `node --test retrom/*.test.mjs` and `python3 -B -m unittest discover -s .github/rpg-runtime -p 'test_*.py'`
for bridge, checkpoint, input, surface, and release metadata regressions.
