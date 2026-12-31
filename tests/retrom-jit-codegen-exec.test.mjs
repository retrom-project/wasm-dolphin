// SPDX-License-Identifier: GPL-2.0-or-later

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const directory = dirname(fileURLToPath(import.meta.url));
let root = directory;
while (!existsSync(join(root, "package.json")) && dirname(root) !== root) root = dirname(root);
assert.ok(existsSync(join(root, "package.json")), "repository root exists");

const dolphinCoreDir = join(root, "vendor/dolphin/Source/Core");
const dolphinFmtDir = join(root, "vendor/dolphin/Externals/fmt/fmt/include");
const ciSourcePath = join(dolphinCoreDir, "Core/PowerPC/CachedInterpreter/CachedInterpreter.cpp");
const gpFifoPath = join(dolphinCoreDir, "Core/HW/GPFifo.cpp");
const cpPath = join(dolphinCoreDir, "VideoCommon/CommandProcessor.cpp");
const fifoPath = join(dolphinCoreDir, "VideoCommon/Fifo.cpp");
const coreTimingPath = join(dolphinCoreDir, "Core/CoreTiming.cpp");
const webGpuGfxPath = join(dolphinCoreDir, "VideoBackends/WebGPU/WebGPUGfx.cpp");
const webCorePath = join(root, "core/upstream/dolphin_web_core.cpp");
const hashPath = join(dolphinCoreDir, "Common/Hash.cpp");

const compilerCandidates = [
  process.env.CXX,
  process.platform === "win32"
    ? join(process.env.USERPROFILE ?? "", "emsdk/upstream/bin/clang++.exe")
    : "clang++",
  "g++",
].filter(Boolean);

const compiler = compilerCandidates.find((candidate) => {
  const probe = spawnSync(candidate, ["--version"], { encoding: "utf8", timeout: 10000 });
  return probe.status === 0;
});

function locateEmsdkRoot() {
  for (const envDir of [process.env.EMSDK, process.env.EMSDK_ROOT]) {
    if (envDir && existsSync(join(envDir, "upstream/bin/clang++"))) return envDir;
  }
  let probe = root;
  for (let i = 0; i < 6; i++) {
    const cand = join(probe, "tools/emsdk-5.0.7-linux-x64");
    if (existsSync(join(cand, "upstream/bin/clang++"))) return cand;
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  return null;
}

const emsdkRoot = locateEmsdkRoot();
const wasmClang = emsdkRoot ? join(emsdkRoot, "upstream/bin/clang++") : null;
const wasmSysrootInclude = emsdkRoot ? join(emsdkRoot, "upstream/emscripten/cache/sysroot/include") : null;

const requireNative = process.env.RETROM_REQUIRE_NATIVE_TESTS === "1";
const nativeSkip = !existsSync(ciSourcePath)
  ? (requireNative ? false : "patched Dolphin vendor sources are unavailable")
  : !compiler
    ? (requireNative ? false : "native C++ compiler (clang++/g++) is unavailable")
    : false;
const wasmSimdSkip = !existsSync(hashPath)
  ? (requireNative ? false : "patched Dolphin vendor sources are unavailable")
  : !wasmClang
    ? (requireNative && (process.env.EMSDK || process.env.EMSDK_ROOT) ? false : "Emscripten wasm32 clang++ is unavailable")
    : false;

function between(source, first, next) {
  const start = source.indexOf(first);
  assert.ok(start >= 0, `missing start seam: ${first}`);
  const end = source.indexOf(next, start + first.length);
  assert.ok(end > start, `missing end seam: ${next} after ${first}`);
  return source.slice(start, end);
}

function compileAndRun(name, source, extraFlags = []) {
  assert.ok(compiler, "native C++ compiler is required");
  assert.ok(existsSync(ciSourcePath), "patched CachedInterpreter.cpp is required");
  const temporaryRoot = resolve(tmpdir());
  const work = mkdtempSync(join(temporaryRoot, "wasm-dolphin-codegen-"));
  const input = join(work, `${name}.cpp`);
  const executable = join(work, process.platform === "win32" ? `${name}.exe` : name);
  try {
    writeFileSync(input, source);
    const compile = spawnSync(
      compiler,
      [
        "-std=c++20",
        "-O1",
        "-I",
        dolphinCoreDir,
        "-I",
        dolphinFmtDir,
        ...extraFlags,
        input,
        "-o",
        executable,
      ],
      { cwd: root, encoding: "utf8", timeout: 120000 }
    );
    assert.equal(
      compile.status,
      0,
      [compile.error?.message, compile.stderr, compile.stdout].filter(Boolean).join("\n")
    );
    const run = spawnSync(executable, [], { cwd: root, encoding: "utf8", timeout: 30000 });
    assert.equal(
      run.status,
      0,
      [run.error?.message, run.stderr, run.stdout].filter(Boolean).join("\n")
    );
    return run.stdout;
  } finally {
    assert.equal(dirname(resolve(work)), temporaryRoot);
    assert.ok(basename(work).startsWith("wasm-dolphin-codegen-"));
    rmSync(work, { recursive: true, force: true });
  }
}

function makeTestInstance(bytes, memory, customImports = {}) {
  const module = new WebAssembly.Module(Uint8Array.from(bytes));
  const env = { memory };
  for (const { kind, name } of WebAssembly.Module.imports(module)) {
    if (kind === "function") {
      env[name] = customImports[name] ?? (() => assert.fail(`unexpected WASM import call: ${name}`));
    } else if (kind === "table" && customImports[name]) {
      env[name] = customImports[name];
    }
  }
  return new WebAssembly.Instance(module, { env }).exports.f;
}

test(
  "actual WASM JIT emitter compiles and executes mcrf, CFG cyclic/acyclic+bclr+LeafCall+lmw/stmw, and psq_lx/stx/lux/stux in V8",
  { skip: nativeSkip },
  () => {
    const src = readFileSync(ciSourcePath, "utf8").replaceAll("\r\n", "\n");
    const disableBlock = between(
      src,
      "std::atomic<u32> s_dolphin_web_disable_mask{0};",
      "u32 s_wasm_block_compile_count = 0;"
    );
    const emitterBody = between(
      src,
      "void EmitU32Leb(std::vector<u8>& bytes, u32 value)",
      "std::vector<u8> BuildWasmCachedInterpreterBlockBody("
    );
    const blockBodyFn = between(
      src,
      "std::vector<u8> BuildWasmCachedInterpreterBlockBody(",
      "\nint CompileWasmCachedInterpreterBlockForTest("
    );

    const driver = String.raw`
#include <algorithm>
#include <array>
#include <atomic>
#include <bit>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <functional>
#include <initializer_list>
#include <limits>
#include <optional>
#include <span>
#include <unordered_map>
#include <utility>
#include <vector>

#include "Common/BitSet.h"
#include "Common/CommonTypes.h"
#include "Core/PowerPC/ConditionRegister.h"
#include "Core/PowerPC/Gekko.h"

#define DOLPHIN_WEB_STATIC_EXIT_LINKS 1
#define DOLPHIN_WEB_STATIC_EXIT_LINK_STATS 0
#define DOLPHIN_WASM_MEMORY_PAGES 16
#define EM_ASM(...) ((void)0)

namespace GPFifo {
constexpr u32 GATHER_PIPE_PHYSICAL_ADDRESS = 0x0C008000;
constexpr u32 GATHER_PIPE_SIZE = 32;
constexpr u32 GATHER_PIPE_EXTRA_SIZE = GATHER_PIPE_SIZE * 16;
struct Write8 {};
}

namespace PowerPC {
struct PairedSingle {
  u64 ps0 = 0;
  u64 ps1 = 0;
};
}

namespace CoreTiming {
struct Globals {
  s64 global_timer = 0;
  int slice_length = 0;
  u64 fake_TB_start_value = 0;
  u64 fake_TB_start_ticks = 0;
  float last_OC_factor_inverted = 0.0f;
};
}

namespace SystemTimers {
enum { TIMER_RATIO = 12 };
}

constexpr u64 FL_USE_FPU = (1ull << 18);
constexpr u64 FL_LOADSTORE = (1ull << 19);
constexpr u32 MSR_EE_MASK = 0x8000;
constexpr u32 OS_INTERRUPT_DISABLE = 0;
constexpr u32 OS_INTERRUPT_ENABLE = 1;
constexpr u32 OS_INTERRUPT_RESTORE = 2;
constexpr u32 OS_INTERRUPT_RESTORE_R3 = 3;

struct GekkoOPInfo {
  const char* opname = "op";
  u64 flags = 0;
  u32 num_cycles = 1;
};

namespace PPCAnalyst {
struct CodeOp {
  UGeckoInstruction inst{};
  const GekkoOPInfo* opinfo = nullptr;
  u32 address = 0;
  BitSet32 regsIn;
  BitSet32 regsOut;
  BitSet32 fregsIn;
  int fregOut = -1;
  BitSet32 gprDiscardable;
  bool canEndBlock = false;
  bool skip = false;
  bool branchIsIdleLoop = false;
  u32 branchTo = 0xFFFFFFFFu;
};
}

struct OsInterruptInlineTarget {
  u32 mode = 0;
  u32 cycles_primary = 5;
  u32 cycles_secondary = 5;
};

static inline u64 SaturatingAddU64(u64 a, u64 b) {
  return (std::numeric_limits<u64>::max() - a < b) ? std::numeric_limits<u64>::max() : (a + b);
}

static u32 s_wasm_regalloc_dead_store_skip_count = 0;
static u32 s_wasm_block_reject_log_count = 0;
static u32 s_wasm_block_emit_fail_count = 0;
static std::unordered_map<u32, u32> s_wasm_emit_fail_key_counts;
static std::unordered_map<u32, u32> s_wasm_emit_fail_sample_pcs;
static u32 s_wasm_emit_state_load_u32_count = 0;
static u32 s_wasm_emit_state_store_u32_count = 0;
static u32 s_wasm_emit_state_load_f64_count = 0;
static u32 s_wasm_emit_state_store_f64_count = 0;
static u32 s_wasm_emit_state_load_i64_count = 0;
static u32 s_wasm_emit_state_store_i64_count = 0;
static u64 s_fmh_hoistable_groups = 0;
static u64 s_fmh_covered_accesses = 0;
static u64 s_fmh_total_dform_accesses = 0;
static u64 s_fmh_xform_accesses = 0;
static u64 s_fmh_blocks_with_hoist = 0;
static u64 s_fmh_fire_groups = 0;
static u64 s_fmh_fire_fast = 0;
static u64 s_fmh_fire_slow = 0;

static constexpr u32 MELEE_INPUT_STATUS_PC = 0x8037699c;
static constexpr u32 MELEE_STATUS_FN_PC = 0x80339b4c;
static constexpr u32 MELEE_SERVICE_POLL_PC = 0x800195d0;

static inline u32 DecodeMtsprIndex(UGeckoInstruction inst) {
  return ((inst.hex >> 16) & 0x1f) | (((inst.hex >> 11) & 0x1f) << 5);
}
static inline u32 DecodeMfsprIndex(UGeckoInstruction inst) {
  return DecodeMtsprIndex(inst);
}
static inline bool IsDirectBranchLinkTo(UGeckoInstruction, u32, u32) { return false; }
static inline std::optional<OsInterruptInlineTarget> GetDirectBranchOsInterruptTarget(
    UGeckoInstruction, u32) {
  return std::nullopt;
}

${disableBlock}
${emitterBody}
${blockBodyFn}

static void DumpHex(const char* tag, const std::vector<u8>& mod) {
  std::printf("%s:", tag);
  for (u8 b : mod) std::printf("%02x", b);
  std::printf("\n");
}

static WasmStateLayout MakeTestLayout() {
  // Memory layout inside 1 MiB shared WASM memory:
  // 0x00000..0x01FFF: guest PPCState (8 KiB)
  // 0x02000..0x020FF: dequantize float[64]
  // 0x02100..0x021FF: quantize float[64]
  // 0x10000..0x50000: MEM1 (256 KiB)
  WasmStateLayout l{};
  l.gpr_offset = 0x0000;            // 32 * 4 = 0x80
  l.ps_offset = 0x0100;             // 32 * 16 = 0x200
  l.cr_offset = 0x0300;             // 8 * 8 = 0x40
  l.npc_offset = 0x0344;
  l.msr_offset = 0x0348;
  l.fpscr_offset = 0x034c;
  l.xer_ca_offset = 0x0350;
  l.xer_stringctrl_offset = 0x0354;
  l.xer_so_ov_offset = 0x0358;
  l.exceptions_offset = 0x035c;
  l.downcount_offset = 0x0360;
  l.feature_flags_offset = 0x0364;
  l.pagetable_update_pending_offset = 0x0368;
  l.dcache_enabled_offset = 0x036c;
  l.gather_pipe_ptr_offset = 0x0370;
  l.gather_pipe_base_ptr_offset = 0x0374;
  l.spr_offset = 0x0400;            // 1024 * 4 = 0x1000 -> ends at 0x1400
  l.ram_base = 0x10000;
  l.ram_size_real = 0x40000;
  l.dequantize_table_base = 0x2000;
  l.quantize_table_base = 0x2100;
  return l;
}

static GekkoOPInfo kIntOp{"int", 0, 1};
static GekkoOPInfo kLsOp{"ls", FL_LOADSTORE, 1};
static GekkoOPInfo kFpOp{"fp", FL_USE_FPU, 1};
static GekkoOPInfo kFpLsOp{"fpls", FL_USE_FPU | FL_LOADSTORE, 1};

static PPCAnalyst::CodeOp MakeOp(u32 hex, u32 addr, const GekkoOPInfo* info,
                                 BitSet32 in = {}, BitSet32 out = {}, bool end = false) {
  PPCAnalyst::CodeOp op{};
  op.inst.hex = hex;
  op.opinfo = info;
  op.address = addr;
  op.regsIn = in;
  op.regsOut = out;
  op.canEndBlock = end;
  return op;
}

int main() {
  // Compact CR lookup embeds the host process pointer to ConditionRegister::s_crTable,
  // which is outside the standalone V8 WebAssembly.Memory used by this test harness.
  s_dolphin_web_disable_mask.store(DOLPHIN_WEB_DISABLE_WASM_COMPACT_CR);
  const WasmStateLayout layout = MakeTestLayout();

  // 1) mcrf cr3, cr1 (OPCD=19, CRFD=3, CRFS=1, SUBOP10=0)
  // Encoding: (19<<26) | (3<<23) | (1<<18) | (0<<1) = 0x4d840000
  {
    std::vector<PPCAnalyst::CodeOp> ops = {
      MakeOp(0x4d840000u, 0x80001000u, &kIntOp),
    };
    auto mod = BuildWasmCachedInterpreterBlock(ops, layout, 0x80001004u, true, false, false);
    if (mod.empty()) return 11;
    DumpHex("MCRF", mod);
  }

  // 2) Cyclic CFG loop with FP state locals (ps_add), downcount cache, and perfmon_off:
  // Block 0 (0x80002000): addi r3, r3, 1; ps_add f1, f1, f2; cmpwi cr0, r3, 5; blt 0x80002000 (taken=0, fall=-1)
  // Block 1 (0x80002010): addi r4, r3, 10; b 0x80002000 -> wait: make 2-block cyclic loop!
  //   Block 0 (0x80002000): ps_add f1, f1, f2; addi r3, r3, 1; cmpwi cr0, r3, 4; bge exit(0x80002020) else fall Block 1
  //   Block 1 (0x80002010): addi r4, r4, 10; b Block 0 (0x80002000)
  {
    WasmCfgRegionPlan plan{};
    plan.has_cycle = true;
    plan.needs_dispatch_table = false;
    plan.perfmon_off = true;

    WasmCfgBlock b0{};
    b0.start_pc = 0x80002000u;
    b0.term_kind = WasmCfgBlock::TermKind::Bc;
    b0.taken_idx = -1;
    b0.taken_pc = 0x80002020u;
    b0.fall_idx = 1;
    b0.fall_pc = 0x80002010u;
    b0.cycles = 4;
    // ps_add f1, f1, f2: OPCD=4, RD=1, RA=1, RB=2, SUBOP5=21 -> (4<<26)|(1<<21)|(1<<16)|(2<<11)|(21<<1) = 0x1021102a
    b0.ops.push_back(MakeOp(0x1021102au, 0x80002000u, &kFpOp));
    // addi r3, r3, 1: (14<<26)|(3<<21)|(3<<16)|1 = 0x38630001
    b0.ops.push_back(MakeOp(0x38630001u, 0x80002004u, &kIntOp, BitSet32{3}, BitSet32{3}));
    // cmpwi cr0, r3, 4: (11<<26)|(3<<16)|4 = 0x2c030004
    b0.ops.push_back(MakeOp(0x2c030004u, 0x80002008u, &kIntOp, BitSet32{3}, {}));
    // bge cr0, +0x14 (BO=4=00100 branch if false, BI=0 LT): (16<<26)|(4<<21)|(0<<16)|0x14 = 0x40800014
    b0.ops.push_back(MakeOp(0x40800014u, 0x8000200cu, &kIntOp, {}, {}, true));

    WasmCfgBlock b1{};
    b1.start_pc = 0x80002010u;
    b1.term_kind = WasmCfgBlock::TermKind::B;
    b1.taken_idx = 0;
    b1.taken_pc = 0x80002000u;
    b1.cycles = 2;
    // addi r4, r4, 10: (14<<26)|(4<<21)|(4<<16)|10 = 0x3884000a
    b1.ops.push_back(MakeOp(0x3884000au, 0x80002010u, &kIntOp, BitSet32{4}, BitSet32{4}));
    // b -0x14: 0x4bffffec
    b1.ops.push_back(MakeOp(0x4bffffecu, 0x80002014u, &kIntOp, {}, {}, true));

    plan.blocks.push_back(std::move(b0));
    plan.blocks.push_back(std::move(b1));
    auto mod = BuildWasmCfgRegionModule(plan, layout);
    if (mod.empty()) return 12;
    DumpHex("CFG_LOOP", mod);
  }

  // 3) Acyclic CFG DAG with BcLr + LeafCall + stmw/lmw (verifying RD/RS..31 GPR cache coherence):
  //   Block 0 (0x80003000): cmpwi r3, 0; beqlr (BO=12, BI=2 EQ -> if r3==0 return to LR) else fall Block 1
  //   Block 1 (0x80003008): bl leaf (leaf adds 7 to r3 and returns) -> fall Block 2
  //   Block 2 (0x8000300c): stmw r29, 0(r5); addi r29, r29, 99; lmw r29, 0(r5); b exit(0x80003020)
  {
    WasmCfgRegionPlan plan{};
    plan.has_cycle = false;
    plan.needs_dispatch_table = false;
    plan.perfmon_off = true;

    WasmCfgBlock b0{};
    b0.start_pc = 0x80003000u;
    b0.term_kind = WasmCfgBlock::TermKind::BcLr;
    b0.fall_idx = 1;
    b0.fall_pc = 0x80003008u;
    b0.cycles = 2;
    b0.ops.push_back(MakeOp(0x2c030000u, 0x80003000u, &kIntOp, BitSet32{3}, {}));
    // beqlr: OPCD=19, BO_2=12, BI_2=2, SUBOP10=16, LK_3=0 -> (19<<26)|(12<<21)|(2<<16)|(16<<1) = 0x4d820020
    b0.ops.push_back(MakeOp(0x4d820020u, 0x80003004u, &kIntOp, {}, {}, true));

    WasmCfgBlock b1{};
    b1.start_pc = 0x80003008u;
    b1.term_kind = WasmCfgBlock::TermKind::LeafCall;
    b1.fall_idx = 2;
    b1.fall_pc = 0x8000300cu;
    b1.cycles = 1;
    b1.ops.push_back(MakeOp(0x48000101u, 0x80003008u, &kIntOp, {}, {}, true));
    WasmCfgLeafBlock lb0{};
    lb0.start_pc = 0x80003108u;
    lb0.kind = WasmCfgLeafBlock::Kind::Ret;
    lb0.cycles = 2;
    // addi r3, r3, 7
    lb0.ops.push_back(MakeOp(0x38630007u, 0x80003108u, &kIntOp, BitSet32{3}, BitSet32{3}));
    // blr
    lb0.ops.push_back(MakeOp(0x4e800020u, 0x8000310cu, &kIntOp, {}, {}, true));
    b1.leaf_blocks.push_back(std::move(lb0));

    WasmCfgBlock b2{};
    b2.start_pc = 0x8000300cu;
    b2.term_kind = WasmCfgBlock::TermKind::B;
    b2.taken_idx = -1;
    b2.taken_pc = 0x80003020u;
    b2.cycles = 4;
    // stmw r29, 0(r5): (47<<26)|(29<<21)|(5<<16)|0 = 0xbfa50000
    b2.ops.push_back(MakeOp(0xbfa50000u, 0x8000300cu, &kLsOp, BitSet32{5}, {}));
    // addi r29, r29, 99: (14<<26)|(29<<21)|(29<<16)|99 = 0x3bbd0063
    b2.ops.push_back(MakeOp(0x3bbd0063u, 0x80003010u, &kIntOp, BitSet32{29}, BitSet32{29}));
    // lmw r29, 0(r5): (46<<26)|(29<<21)|(5<<16)|0 = 0xbba50000
    b2.ops.push_back(MakeOp(0xbba50000u, 0x80003014u, &kLsOp, BitSet32{5}, {}));
    // b +0x8
    b2.ops.push_back(MakeOp(0x48000008u, 0x80003018u, &kIntOp, {}, {}, true));

    plan.blocks.push_back(std::move(b0));
    plan.blocks.push_back(std::move(b1));
    plan.blocks.push_back(std::move(b2));
    auto mod = BuildWasmCfgRegionModule(plan, layout);
    if (mod.empty()) return 13;
    DumpHex("CFG_DAG", mod);
  }

  // 4) psq_lx / psq_stx / psq_lux / psq_stux (OPCD=4):
  //   a) psq_lx f1, r3, r4, Wx=0, Ix=1: (4<<26)|(1<<21)|(3<<16)|(4<<11)|(0<<10)|(1<<7)|(6<<1)
  //   b) psq_lux f2, r3, r4, Wx=1, Ix=1: (4<<26)|(2<<21)|(3<<16)|(4<<11)|(1<<10)|(1<<7)|(38<<1)
  //   c) psq_stx f1, r5, r4, Wx=0, Ix=2: (4<<26)|(1<<21)|(5<<16)|(4<<11)|(0<<10)|(2<<7)|(7<<1)
  //   d) psq_stux f2, r5, r4, Wx=1, Ix=2: (4<<26)|(2<<21)|(5<<16)|(4<<11)|(1<<10)|(2<<7)|(39<<1)
  {
    const u32 psq_lx = (4u << 26) | (1u << 21) | (3u << 16) | (4u << 11) | (0u << 10) | (1u << 7) | (6u << 1);
    const u32 psq_lux = (4u << 26) | (2u << 21) | (3u << 16) | (4u << 11) | (1u << 10) | (1u << 7) | (38u << 1);
    const u32 psq_stx = (4u << 26) | (1u << 21) | (5u << 16) | (4u << 11) | (0u << 10) | (2u << 7) | (7u << 1);
    const u32 psq_stux = (4u << 26) | (2u << 21) | (5u << 16) | (4u << 11) | (1u << 10) | (2u << 7) | (39u << 1);
    std::vector<PPCAnalyst::CodeOp> ops = {
      MakeOp(psq_lx,   0x80004000u, &kFpLsOp, BitSet32{3, 4}, {}),
      MakeOp(psq_lux,  0x80004004u, &kFpLsOp, BitSet32{3, 4}, BitSet32{3}),
      MakeOp(psq_stx,  0x80004008u, &kFpLsOp, BitSet32{5, 4}, {}),
      MakeOp(psq_stux, 0x8000400cu, &kFpLsOp, BitSet32{5, 4}, BitSet32{5}),
    };
    auto mod = BuildWasmCachedInterpreterBlock(ops, layout, 0x80004010u, true, false, false);
    if (mod.empty()) return 14;
    DumpHex("PSQ_X", mod);
  }

  // 5) Wii MEM2 (exram_base != 0): single block using WasmFpAddressCache followed immediately
  // by a CFG region using both the same base GPR (r3) and the borrowed spare GPR local (r0).
  // A leaked s_fp_state_locals.addresses.bases[3].local would clobber live r0 inside CFG!
  {
    s_dolphin_web_disable_mask.store(0);
    WasmStateLayout wii_layout = layout;
    wii_layout.exram_base = 0x20000u;
    wii_layout.exram_size_real = 0x10000u;

    // 5a: Single block with two lfs off r3 (r0 unused -> WasmFpAddressCache borrows local 8 = r0)
    const u32 lfs_f1_0_r3 = (48u << 26) | (1u << 21) | (3u << 16) | 0u;
    const u32 lfs_f2_4_r3 = (48u << 26) | (2u << 21) | (3u << 16) | 4u;
    std::vector<PPCAnalyst::CodeOp> single_ops = {
      MakeOp(lfs_f1_0_r3, 0x80005000u, &kFpLsOp, BitSet32{3}, {}),
      MakeOp(lfs_f2_4_r3, 0x80005004u, &kFpLsOp, BitSet32{3}, {}),
    };
    auto single_mod = BuildWasmCachedInterpreterBlock(single_ops, wii_layout, 0x80005008u, true, false, false);
    if (single_mod.empty()) return 15;

    // 5b: 2-block CFG region that uses r3 for lfs AND keeps live r0 across the lfs into r5.
    WasmCfgRegionPlan cfg{};
    cfg.has_cycle = false;
    cfg.needs_dispatch_table = false;
    cfg.perfmon_off = true;
    WasmCfgBlock cb0{};
    cb0.start_pc = 0x80005100u;
    cb0.term_kind = WasmCfgBlock::TermKind::Fallthrough;
    cb0.fall_idx = 1;
    cb0.fall_pc = 0x80005108u;
    cb0.cycles = 2;
    // lfs f1, 0(r3)
    cb0.ops.push_back(MakeOp(lfs_f1_0_r3, 0x80005100u, &kFpLsOp, BitSet32{3}, {}));
    // or r5, r0, r0 -> (31<<26)|(0<<21)|(5<<16)|(0<<11)|(444<<1)
    cb0.ops.push_back(MakeOp((31u << 26) | (0u << 21) | (5u << 16) | (0u << 11) | (444u << 1),
                             0x80005104u, &kIntOp, BitSet32{0}, BitSet32{5}));

    WasmCfgBlock cb1{};
    cb1.start_pc = 0x80005108u;
    cb1.term_kind = WasmCfgBlock::TermKind::B;
    cb1.taken_idx = -1;
    cb1.taken_pc = 0x80005120u;
    cb1.cycles = 2;
    // lfs f2, 4(r3)
    cb1.ops.push_back(MakeOp(lfs_f2_4_r3, 0x80005108u, &kFpLsOp, BitSet32{3}, {}));
    // b +0x14
    cb1.ops.push_back(MakeOp(0x48000014u, 0x8000510cu, &kIntOp, {}, {}, true));

    cfg.blocks.push_back(std::move(cb0));
    cfg.blocks.push_back(std::move(cb1));
    auto cfg_mod = BuildWasmCfgRegionModule(cfg, wii_layout);
    if (cfg_mod.empty()) return 16;
    DumpHex("WII_MEM2_CFG_FP", cfg_mod);
    s_dolphin_web_disable_mask.store(DOLPHIN_WEB_DISABLE_WASM_COMPACT_CR);
  }

  // 6) Inline mftb (OPCD 31, SUBOP10 371, TBL=268 / TBU=269) with CoreTiming::Globals
  // Use a negative mod-2^32 delta (-0x200) matching Core::System::Impl member order.
  {
    WasmStateLayout tb_layout = layout;
    tb_layout.core_timing_globals_delta = static_cast<u32>(-0x200);
    // mftb r3, 268 (TBR encoded as ((268 & 0x1f)<<5) | (268>>5) = (12<<5)|8 = 0x188)
    const u32 tbr_tl = ((268u & 0x1fu) << 5) | (268u >> 5);
    const u32 tbr_tu = ((269u & 0x1fu) << 5) | (269u >> 5);
    const u32 mftb_r3_tl = (31u << 26) | (3u << 21) | (tbr_tl << 11) | (371u << 1);
    const u32 mftb_r4_tu = (31u << 26) | (4u << 21) | (tbr_tu << 11) | (371u << 1);
    std::vector<PPCAnalyst::CodeOp> ops = {
      MakeOp(mftb_r3_tl, 0x80006000u, &kIntOp, {}, BitSet32{3}),
      MakeOp(mftb_r4_tu, 0x80006004u, &kIntOp, {}, BitSet32{4}),
    };
    auto mod = BuildWasmCachedInterpreterBlock(ops, tb_layout, 0x80006008u, true, false, false);
    if (mod.empty()) return 17;
    DumpHex("WII_MFTB_INLINE", mod);
  }

  // 7) Wii MEM2 dcbz (OPCD 31, SUBOP10 1014) zeros 32 bytes directly in exram without system call
  {
    WasmStateLayout wii_layout = layout;
    wii_layout.exram_base = 0x20000u;
    wii_layout.exram_size_real = 0x10000u;
    const u32 dcbz_r3_r4 = (31u << 26) | (3u << 16) | (4u << 11) | (1014u << 1);
    std::vector<PPCAnalyst::CodeOp> ops = {
      MakeOp(dcbz_r3_r4, 0x80007000u, &kIntOp, BitSet32{3, 4}, {}),
    };
    auto mod = BuildWasmCachedInterpreterBlock(ops, wii_layout, 0x80007004u, true, false, false);
    if (mod.empty()) return 18;
    DumpHex("WII_MEM2_DCBZ", mod);
  }

  // 8) orc. (31/412), eqv (31/284), lhbrx (31/790), sthbrx (31/918), lwbrx (31/534), stwbrx (31/662)
  {
    WasmStateLayout wii_layout = layout;
    wii_layout.exram_base = 0x20000u;
    wii_layout.exram_size_real = 0x10000u;
    const u32 orc_rc  = (31u << 26) | (3u << 21) | (5u << 16) | (4u << 11) | (412u << 1) | 1u;
    const u32 eqv_op  = (31u << 26) | (3u << 21) | (6u << 16) | (4u << 11) | (284u << 1);
    const u32 lhbrx   = (31u << 26) | (7u << 21) | (8u << 16) | (9u << 11) | (790u << 1);
    const u32 sthbrx  = (31u << 26) | (7u << 21) | (8u << 16) | (10u << 11) | (918u << 1);
    const u32 lwbrx   = (31u << 26) | (11u << 21) | (8u << 16) | (12u << 11) | (534u << 1);
    const u32 stwbrx  = (31u << 26) | (11u << 21) | (8u << 16) | (13u << 11) | (662u << 1);
    std::vector<PPCAnalyst::CodeOp> ops = {
      MakeOp(orc_rc,  0x80008000u, &kIntOp, BitSet32{3, 4}, BitSet32{5}),
      MakeOp(eqv_op,  0x80008004u, &kIntOp, BitSet32{3, 4}, BitSet32{6}),
      MakeOp(lhbrx,   0x80008008u, &kIntOp, BitSet32{8, 9}, BitSet32{7}),
      MakeOp(sthbrx,  0x8000800cu, &kIntOp, BitSet32{7, 8, 10}, {}),
      MakeOp(lwbrx,   0x80008010u, &kIntOp, BitSet32{8, 12}, BitSet32{11}),
      MakeOp(stwbrx,  0x80008014u, &kIntOp, BitSet32{11, 8, 13}, {}),
    };
    auto mod = BuildWasmCachedInterpreterBlock(ops, wii_layout, 0x80008018u, true, false, false);
    if (mod.empty()) return 19;
    DumpHex("WII_INT_BSWAP_LOGICAL", mod);
  }

  // 9) Single-base-address stmw/lmw on Wii MEM2 (OPCD 47 / 46)
  {
    WasmStateLayout wii_layout = layout;
    wii_layout.exram_base = 0x20000u;
    wii_layout.exram_size_real = 0x10000u;
    // stmw r28, 0x10(r3)  -> (47<<26)|(28<<21)|(3<<16)|0x10
    const u32 stmw_r28 = (47u << 26) | (28u << 21) | (3u << 16) | 0x10u;
    // lmw  r28, 0x10(r4)  -> (46<<26)|(28<<21)|(4<<16)|0x10
    const u32 lmw_r28  = (46u << 26) | (28u << 21) | (4u << 16) | 0x10u;
    std::vector<PPCAnalyst::CodeOp> st_ops = {
      MakeOp(stmw_r28, 0x80009000u, &kLsOp, BitSet32{3}, {}),
    };
    std::vector<PPCAnalyst::CodeOp> ld_ops = {
      MakeOp(lmw_r28, 0x80009004u, &kLsOp, BitSet32{4}, {}),
    };
    auto st_mod = BuildWasmCachedInterpreterBlock(st_ops, wii_layout, 0x80009004u, true, false, false);
    auto ld_mod = BuildWasmCachedInterpreterBlock(ld_ops, wii_layout, 0x80009008u, true, false, false);
    if (st_mod.empty() || ld_mod.empty()) return 20;
    DumpHex("WII_MEM2_STMW", st_mod);
    DumpHex("WII_MEM2_LMW", ld_mod);
  }

  // 10) Cyclic CFG region with partial early-return leaf call (beqlr fast return + cold external exit)
  {
    WasmCfgRegionPlan cfg{};
    cfg.has_cycle = true;
    cfg.needs_dispatch_table = false;
    cfg.perfmon_off = true;
    // Block 0: addi r5, r5, 1; bl 0x80081000 (LeafCall -> fall_idx = 1)
    WasmCfgBlock b0{};
    b0.start_pc = 0x8000a000u;
    b0.term_kind = WasmCfgBlock::TermKind::LeafCall;
    b0.fall_idx = 1;
    b0.fall_pc = 0x8000a008u;
    b0.cycles = 2;
    b0.ops.push_back(MakeOp(0x38a50001u, 0x8000a000u, &kIntOp, BitSet32{5}, BitSet32{5}));
    b0.ops.push_back(MakeOp(0x48077001u, 0x8000a004u, &kIntOp, {}, {}, true));

    // Partial leaf:
    //   lb0: cmpwi r3, 0; beqlr (fast return when r3 == 0; else fall_idx = 1)
    //   lb1: b 0x80099900 (cold tail-call -> taken_idx = -1, external exit!)
    WasmCfgLeafBlock lb0{};
    lb0.start_pc = 0x80081000u;
    lb0.kind = WasmCfgLeafBlock::Kind::BcLr;
    lb0.fall_idx = 1;
    lb0.fall_pc = 0x80081008u;
    lb0.cycles = 2;
    lb0.ops.push_back(MakeOp(0x2c030000u, 0x80081000u, &kIntOp, BitSet32{3}, {}));
    lb0.ops.push_back(MakeOp(0x4d820020u, 0x80081004u, &kIntOp, {}, {}, true));

    WasmCfgLeafBlock lb1{};
    lb1.start_pc = 0x80081008u;
    lb1.kind = WasmCfgLeafBlock::Kind::B;
    lb1.taken_idx = -1;
    lb1.taken_pc = 0x80099900u;
    lb1.cycles = 1;
    lb1.ops.push_back(MakeOp(0x480188f8u, 0x80081008u, &kIntOp, {}, {}, true));

    b0.leaf_blocks.push_back(std::move(lb0));
    b0.leaf_blocks.push_back(std::move(lb1));
    b0.leaf_cycles = 3;
    b0.leaf_ops_count = 3;

    // Block 1: b 0x8000a000 (back-edge to block 0!)
    WasmCfgBlock b1{};
    b1.start_pc = 0x8000a008u;
    b1.term_kind = WasmCfgBlock::TermKind::B;
    b1.taken_idx = 0;
    b1.taken_pc = 0x8000a000u;
    b1.cycles = 1;
    b1.ops.push_back(MakeOp(0x4bfffff8u, 0x8000a008u, &kIntOp, {}, {}, true));

    cfg.blocks.push_back(std::move(b0));
    cfg.blocks.push_back(std::move(b1));
    auto mod = BuildWasmCfgRegionModule(cfg, layout);
    if (mod.empty()) return 21;
    DumpHex("WII_CFG_PARTIAL_LEAF_EARLY_RET", mod);
  }

  return 0;
}
`;

    const stdout = compileAndRun("emitter_exec", driver, [
      join(dolphinCoreDir, "Core/PowerPC/ConditionRegister.cpp"),
    ]);
    const modules = {};
    for (const line of stdout.trim().split("\n")) {
      const idx = line.indexOf(":");
      if (idx > 0) {
        modules[line.slice(0, idx)] = Buffer.from(line.slice(idx + 1), "hex");
      }
    }

    const memory = new WebAssembly.Memory({ initial: 16, maximum: 16, shared: true });
    const dv = new DataView(memory.buffer);
    const u8 = new Uint8Array(memory.buffer);

    // Offsets matching MakeTestLayout()
    const GPR = (r) => r * 4;
    const PS = (f, lane) => 0x0100 + (f * 2 + lane) * 8;
    const CR = (f) => 0x0300 + f * 8;
    const NPC = 0x0344;
    const MSR = 0x0348;
    const EXC = 0x035c;
    const DC = 0x0360;
    const SPR = (idx) => 0x0400 + idx * 4;
    const RAM = 0x10000;
    const DEQUANT = 0x2000;
    const QUANT = 0x2100;

    // Populate Dolphin dequantize/quantize tables (scale 0..31 = 2^-s / 2^+s, 32..63 = 2^(64-s) / 2^-(64-s))
    for (let s = 0; s < 64; s++) {
      const deq = s < 32 ? Math.pow(2, -s) : Math.pow(2, 64 - s);
      const q = s < 32 ? Math.pow(2, s) : Math.pow(2, -(64 - s));
      dv.setFloat32(DEQUANT + s * 4, deq, true);
      dv.setFloat32(QUANT + s * 4, q, true);
    }

    // --- 1. Verify mcrf cr3, cr1 validates in V8 and copies exact 64-bit CR field ---
    {
      u8.fill(0, 0, 0x1500);
      const fn = makeTestInstance(modules.MCRF, memory);
      const sentinel = 0x123456789abcdef0n;
      dv.setBigUint64(CR(1), sentinel, true);
      dv.setBigUint64(CR(3), 0xdeadbeefcafebaben, true);
      dv.setBigUint64(CR(2), 0x1111222233334444n, true);
      assert.equal(fn(0), 0);
      assert.equal(dv.getBigUint64(CR(3), true), sentinel, "mcrf copies full 64-bit CR field");
      assert.equal(dv.getBigUint64(CR(2), true), 0x1111222233334444n, "neighboring CR untouched");
      assert.equal(dv.getUint32(NPC, true), 0x80001004);
    }

    // --- 2. Verify cyclic CFG loop (FP state locals + FPR regcache + downcount cache + perfmon_off) ---
    {
      u8.fill(0, 0, 0x1500);
      const fn = makeTestInstance(modules.CFG_LOOP, memory);
      dv.setUint32(MSR, 0x00002000, true); // MSR.FP = 1, LE = 0
      dv.setUint32(GPR(3), 0, true);
      dv.setUint32(GPR(4), 0, true);
      dv.setFloat64(PS(1, 0), 1.5, true);
      dv.setFloat64(PS(1, 1), 2.5, true);
      dv.setFloat64(PS(2, 0), 3.0, true);
      dv.setFloat64(PS(2, 1), 4.0, true);
      dv.setInt32(DC, 100, true);
      dv.setUint32(EXC, 0, true);
      assert.equal(fn(0), 0);
      // 4 iterations of b0 (r3: 0->1->2->3->4), 3 iterations of b1 (r4: 0->10->20->30)
      assert.equal(dv.getUint32(GPR(3), true), 4);
      assert.equal(dv.getUint32(GPR(4), true), 30);
      assert.equal(dv.getFloat64(PS(1, 0), true), 1.5 + 4 * 3.0);
      assert.equal(dv.getFloat64(PS(1, 1), true), 2.5 + 4 * 4.0);
      assert.equal(dv.getInt32(DC, true), 100 - (4 * 4 + 3 * 2));
      assert.equal(dv.getUint32(NPC, true), 0x80002020);

      // Early exit when downcount runs out mid-loop:
      dv.setUint32(GPR(3), 0, true);
      dv.setUint32(GPR(4), 0, true);
      dv.setInt32(DC, 5, true); // after b0(4) + b1(2) = 6 -> dc=-1 <= 0 -> exits back to 0x80002000!
      assert.equal(fn(0), 0);
      assert.equal(dv.getUint32(GPR(3), true), 1);
      assert.equal(dv.getUint32(GPR(4), true), 10);
      assert.equal(dv.getInt32(DC, true), -1);
      assert.equal(dv.getUint32(NPC, true), 0x80002000);
    }

    // --- 3. Verify acyclic CFG DAG (BcLr + LeafCall + stmw/lmw GPR cache coherence) ---
    {
      u8.fill(0, 0, 0x1500);
      const fn = makeTestInstance(modules.CFG_DAG, memory);
      // Case A: r3 == 0 -> beqlr taken -> returns directly to LR & ~3
      dv.setUint32(GPR(3), 0, true);
      dv.setUint32(SPR(8), 0x80009997, true); // LR with low bits set
      dv.setInt32(DC, 50, true);
      assert.equal(fn(0), 0);
      assert.equal(dv.getUint32(NPC, true), 0x80009994);
      assert.equal(dv.getInt32(DC, true), 48);

      // Case B: r3 == 5 -> falls through -> LeafCall (+7 -> r3=12, sets LR=0x8000300c) ->
      // stmw r29..31 to 0x80000200 -> clobber r29 (+99) -> lmw r29..31 restores original r29..31!
      dv.setUint32(GPR(3), 5, true);
      dv.setUint32(GPR(5), 0x80000200, true);
      dv.setUint32(GPR(29), 0x11223344, true);
      dv.setUint32(GPR(30), 0x55667788, true);
      dv.setUint32(GPR(31), 0x99aabbcc, true);
      dv.setInt32(DC, 50, true);
      assert.equal(fn(0), 0);
      assert.equal(dv.getUint32(GPR(3), true), 12);
      assert.equal(dv.getUint32(SPR(8), true), 0x8000300c);
      assert.equal(dv.getUint32(GPR(29), true), 0x11223344, "lmw restores r29 over cached clobber");
      assert.equal(dv.getUint32(GPR(30), true), 0x55667788);
      assert.equal(dv.getUint32(GPR(31), true), 0x99aabbcc);
      assert.equal(dv.getUint32(RAM + 0x200, false), 0x11223344, "stmw wrote big-endian r29");
      assert.equal(dv.getUint32(RAM + 0x208, false), 0x99aabbcc, "stmw wrote big-endian r31");
      assert.equal(dv.getUint32(NPC, true), 0x80003020);
    }

    // --- 4. Verify psq_lx / psq_lux / psq_stx / psq_stux (float type=0 AND quantized U8/S16) ---
    {
      u8.fill(0, 0, 0x1500);
      const fn = makeTestInstance(modules.PSQ_X, memory);
      dv.setUint32(MSR, 0x00002000, true); // MSR.FP = 1
      dv.setUint32(SPR(920), 1 << 29, true); // HID2.PSE = 1 (bit 29) — note LSQE=0!

      // Subcase A: Float type=0 (GQR1=0, GQR2=0)
      dv.setUint32(SPR(912 + 1), 0, true);
      dv.setUint32(SPR(912 + 2), 0, true);
      dv.setUint32(GPR(3), 0x80000400, true);
      dv.setUint32(GPR(4), 0x10, true);
      dv.setUint32(GPR(5), 0x80000500, true);
      // MEM1[0x410] = { -2.25f, 7.5f } (big-endian)
      dv.setFloat32(RAM + 0x410, -2.25, false);
      dv.setFloat32(RAM + 0x414, 7.5, false);
      assert.equal(fn(0), 0);
      assert.equal(dv.getFloat64(PS(1, 0), true), -2.25);
      assert.equal(dv.getFloat64(PS(1, 1), true), 7.5);
      assert.equal(dv.getFloat64(PS(2, 0), true), -2.25);
      assert.equal(dv.getFloat64(PS(2, 1), true), 1.0, "psq_lux Wx=1 sets ps1 = 1.0");
      assert.equal(dv.getUint32(GPR(3), true), 0x80000410, "psq_lux updates RA");
      assert.equal(dv.getUint32(GPR(5), true), 0x80000510, "psq_stux updates RA");
      // psq_stx wrote (-2.25, 7.5) to 0x510, then psq_stux overwrote lane 0 only (-2.25) leaving lane 1 = 7.5!
      assert.equal(dv.getFloat32(RAM + 0x510, false), -2.25);
      assert.equal(dv.getFloat32(RAM + 0x514, false), 7.5);

      // Subcase B: Quantized S16 load (GQR1: ld_type=7 S16, ld_scale=2 -> *0.25)
      //            and U8 store (GQR2: st_type=4 U8, st_scale=1 -> *2, clamped [0,255])
      dv.setUint32(SPR(912 + 1), (2 << 24) | (7 << 16), true);
      dv.setUint32(SPR(912 + 2), (1 << 8) | 4, true);
      dv.setUint32(GPR(3), 0x80000600, true);
      dv.setUint32(GPR(4), 0x08, true);
      dv.setUint32(GPR(5), 0x80000700, true);
      dv.setInt16(RAM + 0x608, 40, false);   // 40 * 0.25 = 10.0 -> *2 = 20
      dv.setInt16(RAM + 0x60a, 600, false);  // 600 * 0.25 = 150.0 -> *2 = 300 -> clamp 255
      assert.equal(fn(0), 0);
      assert.equal(dv.getFloat64(PS(1, 0), true), 10.0);
      assert.equal(dv.getFloat64(PS(1, 1), true), 150.0);
      assert.equal(dv.getFloat64(PS(2, 0), true), 10.0);
      assert.equal(dv.getFloat64(PS(2, 1), true), 1.0);
      assert.equal(dv.getUint8(RAM + 0x708), 20);
      assert.equal(dv.getUint8(RAM + 0x709), 255);
      assert.equal(dv.getUint32(GPR(3), true), 0x80000608);
      assert.equal(dv.getUint32(GPR(5), true), 0x80000708);
    }

    // --- 5. Verify Wii MEM2 CFG region does not inherit leaked WasmFpAddressCache locals ---
    {
      const EXRAM = 0x20000;
      u8.fill(0, 0, 0x1500);
      const fn = makeTestInstance(modules.WII_MEM2_CFG_FP, memory);
      dv.setUint32(MSR, 0x00002000, true); // MSR.FP = 1, LE = 0
      dv.setUint32(GPR(0), 0x90001234, true); // live r0 must NOT be clobbered by leaked bases[3].local
      dv.setUint32(GPR(3), 0x90000100, true); // MEM2 address
      dv.setUint32(GPR(5), 0, true);
      dv.setInt32(DC, 100, true);
      dv.setUint32(EXC, 0, true);
      dv.setFloat32(EXRAM + 0x100, 3.25, false);
      dv.setFloat32(EXRAM + 0x104, -6.5, false);
      assert.equal(fn(0), 0);
      assert.equal(dv.getFloat64(PS(1, 0), true), 3.25, "CFG lfs from Wii MEM2 loads f1");
      assert.equal(dv.getFloat64(PS(2, 0), true), -6.5, "CFG lfs from Wii MEM2 loads f2");
      assert.equal(dv.getUint32(GPR(0), true), 0x90001234, "live r0 preserved across CFG lfs");
      assert.equal(dv.getUint32(GPR(5), true), 0x90001234, "r5 copied intact live r0 (not masked FP offset)");
      assert.equal(dv.getUint32(NPC, true), 0x80005120);
    }

    // --- 6. Verify inline mftb computes exact 64-bit timebase without system import call ---
    {
      const SB = 0x2600;
      const CT = SB - 0x200; // matches negative mod-2^32 core_timing_globals_delta (-0x200)
      u8.fill(0, CT, SB + 0x1500);
      let sysCalls = 0;
      const fn = makeTestInstance(modules.WII_MFTB_INLINE, memory, {
        system: () => { sysCalls++; return 0; },
      });
      // global_timer = 1_000_000_000_000n, slice_length = 20000, downcount = 5000, oc_inv = 1.0
      // ticks = 1_000_000_000_000n + (20000 - 5000) = 1_000_000_015_000n
      // fake_tb_start_ticks = 1_000_000n, fake_tb_start_value = 0x00000002_00000100n
      // tb = 0x2_00000100n + (999_999_015_000n / 12n)
      const globalTimer = 1_000_000_000_000n;
      const sliceLength = 20000;
      const downcount = 5000;
      const fakeStartVal = 0x0000000200000100n;
      const fakeStartTicks = 1_000_000n;
      dv.setBigInt64(CT + 0, globalTimer, true);
      dv.setInt32(CT + 8, sliceLength, true);
      dv.setBigUint64(CT + 16, fakeStartVal, true);
      dv.setBigUint64(CT + 24, fakeStartTicks, true);
      dv.setFloat32(CT + 32, 1.0, true);
      dv.setInt32(SB + DC, downcount, true);
      assert.equal(fn(SB), 0);
      assert.equal(sysCalls, 0, "inline mftb must not invoke system import");
      const expectedTb = fakeStartVal + ((globalTimer + BigInt(sliceLength - downcount) - fakeStartTicks) / 12n);
      assert.equal(dv.getUint32(SB + GPR(3), true), Number(expectedTb & 0xffffffffn));
      assert.equal(dv.getUint32(SB + GPR(4), true), Number((expectedTb >> 32n) & 0xffffffffn));
      assert.equal(dv.getBigUint64(SB + SPR(268), true), expectedTb);
    }

    // --- 7. Verify Wii MEM2 dcbz zeros 32 bytes directly in EXRAM without system import call ---
    {
      const EXRAM = 0x20000;
      u8.fill(0, 0, 0x1500);
      u8.fill(0xaa, EXRAM + 0x200, EXRAM + 0x260);
      let sysCalls = 0;
      const fn = makeTestInstance(modules.WII_MEM2_DCBZ, memory, {
        system: () => { sysCalls++; return 0; },
      });
      dv.setUint32(SPR(1008), 1 << 14, true); // HID0.DCE = 1
      dv.setUint8(0x036c, 0); // m_enable_dcache = 0
      dv.setUint32(GPR(3), 0x90000220, true); // MEM2 address
      dv.setUint32(GPR(4), 0x0000000f, true); // unaligned +15 -> clears [0x220..0x23f]
      assert.equal(fn(0), 0);
      assert.equal(sysCalls, 0, "Wii MEM2 dcbz must not invoke system import");
      assert.equal(u8[EXRAM + 0x21f], 0xaa, "byte before cache line untouched");
      for (let i = 0; i < 32; i++) assert.equal(u8[EXRAM + 0x220 + i], 0, `MEM2 dcbz byte ${i}`);
      assert.equal(u8[EXRAM + 0x240], 0xaa, "byte after cache line untouched");
    }

    // --- 8. Verify orc., eqv, lhbrx, sthbrx, lwbrx, stwbrx (incl. Wii MEM2) ---
    {
      const EXRAM = 0x20000;
      u8.fill(0, 0, 0x1500);
      const fn = makeTestInstance(modules.WII_INT_BSWAP_LOGICAL, memory);
      dv.setUint32(GPR(3), 0x0f0f00ff, true);
      dv.setUint32(GPR(4), 0x00ff0f0f, true);
      // Put little-endian 0x3412 at MEM2+0x300 (bytes 0x12, 0x34) -> lhbrx loads 0x3412!
      u8[EXRAM + 0x300] = 0x12;
      u8[EXRAM + 0x301] = 0x34;
      // Put little-endian 0x78563412 at MEM2+0x310 -> lwbrx loads 0x78563412!
      u8[EXRAM + 0x310] = 0x12;
      u8[EXRAM + 0x311] = 0x34;
      u8[EXRAM + 0x312] = 0x56;
      u8[EXRAM + 0x313] = 0x78;
      dv.setUint32(GPR(8), 0x90000300, true);
      dv.setUint32(GPR(9), 0, true);
      dv.setUint32(GPR(10), 4, true);
      dv.setUint32(GPR(12), 0x10, true);
      dv.setUint32(GPR(13), 0x14, true);
      assert.equal(fn(0), 0);
      const expectedOrc = (0x0f0f00ff | (~0x00ff0f0f)) >>> 0;
      const expectedEqv = (~(0x0f0f00ff ^ 0x00ff0f0f)) >>> 0;
      assert.equal(dv.getUint32(GPR(5), true), expectedOrc, "orc.");
      assert.equal(dv.getUint32(GPR(6), true), expectedEqv, "eqv");
      assert.equal(dv.getUint32(GPR(7), true), 0x3412, "lhbrx from MEM2");
      assert.equal(u8[EXRAM + 0x304], 0x12, "sthbrx byte 0");
      assert.equal(u8[EXRAM + 0x305], 0x34, "sthbrx byte 1");
      assert.equal(dv.getUint32(GPR(11), true), 0x78563412, "lwbrx from MEM2");
      assert.equal(u8[EXRAM + 0x314], 0x12, "stwbrx byte 0");
      assert.equal(u8[EXRAM + 0x315], 0x34, "stwbrx byte 1");
      assert.equal(u8[EXRAM + 0x316], 0x56, "stwbrx byte 2");
      assert.equal(u8[EXRAM + 0x317], 0x78, "stwbrx byte 3");
    }

    // --- 9. Verify hoisted-address stmw & lmw on Wii MEM2 ---
    {
      const EXRAM = 0x20000;
      u8.fill(0, 0, 0x1500);
      u8.fill(0, EXRAM + 0x400, EXRAM + 0x440);
      let sysCalls = 0;
      const stFn = makeTestInstance(modules.WII_MEM2_STMW, memory, {
        system: () => { sysCalls++; return 0; },
      });
      const ldFn = makeTestInstance(modules.WII_MEM2_LMW, memory, {
        system: () => { sysCalls++; return 0; },
      });
      dv.setUint32(GPR(3), 0x90000400, true);
      dv.setUint32(GPR(28), 0x11223344, true);
      dv.setUint32(GPR(29), 0x55667788, true);
      dv.setUint32(GPR(30), 0x99aabbcc, true);
      dv.setUint32(GPR(31), 0xddeeff00, true);
      assert.equal(stFn(0), 0);
      assert.equal(sysCalls, 0, "Wii MEM2 stmw must not call system import");
      // Verify big-endian bytes written at EXRAM + 0x410..0x41f
      assert.equal(dv.getUint32(EXRAM + 0x410, false), 0x11223344);
      assert.equal(dv.getUint32(EXRAM + 0x414, false), 0x55667788);
      assert.equal(dv.getUint32(EXRAM + 0x418, false), 0x99aabbcc);
      assert.equal(dv.getUint32(EXRAM + 0x41c, false), 0xddeeff00);
      // Clear r28..r31 and reload via lmw from 0x90000400 + 0x10
      for (let r = 28; r <= 31; r++) dv.setUint32(GPR(r), 0, true);
      dv.setUint32(GPR(4), 0x90000400, true);
      assert.equal(ldFn(0), 0);
      assert.equal(sysCalls, 0, "Wii MEM2 lmw must not call system import");
      assert.equal(dv.getUint32(GPR(28), true), 0x11223344);
      assert.equal(dv.getUint32(GPR(29), true), 0x55667788);
      assert.equal(dv.getUint32(GPR(30), true), 0x99aabbcc);
      assert.equal(dv.getUint32(GPR(31), true), 0xddeeff00);
    }

    // --- 10. Verify cyclic CFG with partial early-return leaf (fast loop + cold exit) ---
    {
      u8.fill(0, 0, 0x1500);
      const fn = makeTestInstance(modules.WII_CFG_PARTIAL_LEAF_EARLY_RET, memory);
      // Case A: r3 == 0 -> beqlr taken every iteration -> runs 5 iterations inside WASM (5 cycles/iter)!
      dv.setUint32(GPR(3), 0, true);
      dv.setUint32(GPR(5), 0, true);
      dv.setInt32(DC, 25, true);
      assert.equal(fn(0), 0);
      assert.equal(dv.getUint32(GPR(5), true), 5, "fast early-return loop runs 5 iterations inline");
      assert.equal(dv.getInt32(DC, true), 0, "downcount exhausted exactly");
      assert.equal(dv.getUint32(NPC, true), 0x8000a000, "loop pauses at block 0");
      assert.equal(dv.getUint32(SPR(8), true), 0x8000a008, "LR set to call_pc + 4");

      // Case B: r3 == 1 -> beqlr NOT taken -> cold tail-call external exit to 0x80099900!
      dv.setUint32(GPR(3), 1, true);
      dv.setUint32(GPR(5), 10, true);
      dv.setInt32(DC, 25, true);
      assert.equal(fn(0), 0);
      assert.equal(dv.getUint32(GPR(5), true), 11, "caller op executed once before cold exit");
      assert.equal(dv.getInt32(DC, true), 20, "exact 5 cycles charged (2+2+1)");
      assert.equal(dv.getUint32(NPC, true), 0x80099900, "cold tail-call target written to NPC");
      assert.equal(dv.getUint32(SPR(8), true), 0x8000a008, "LR preserved for cold tail-call");
    }
  }
);

test(
  "actual GetOsInterruptInlineTarget & WasmTemplatePool reject stale multi-DOL / icbi code and bound raw_pc_targets",
  { skip: nativeSkip },
  () => {
    const src = readFileSync(ciSourcePath, "utf8").replaceAll("\r\n", "\n");
    const osIntSlice = between(
      src,
      "struct OsInterruptFunctionSlot",
      "u32 GetOsInterruptTargetPc(u32 mode)"
    );
    const poolSlice = between(
      src,
      "struct CachedInterpreter::WasmTemplatePool",
      "\n#endif\n\nCachedInterpreter::CachedInterpreter("
    );

    const driver = String.raw`
#include <array>
#include <cassert>
#include <cstddef>
#include <cstdint>
#include <initializer_list>
#include <optional>
#include <span>
#include <unordered_map>
#include <vector>

#include "Common/CommonTypes.h"
#include "Core/PowerPC/Gekko.h"

#define __EMSCRIPTEN__ 1

constexpr u32 OS_INTERRUPT_DISABLE = 0;
constexpr u32 OS_INTERRUPT_ENABLE = 1;
constexpr u32 OS_INTERRUPT_RESTORE = 2;
constexpr u32 OS_INTERRUPT_RESTORE_R3 = 3;
constexpr std::size_t WASM_BATCH_BODY_CAP = 1u << 16;
constexpr std::size_t WASM_BATCH_MIN = 16;

struct WasmBodyTemplate {
  std::array<u32, 16> words{};
};

struct OsInterruptInlineTarget {
  u32 mode;
  u32 cycles_primary;
  u32 cycles_secondary;
};

static u32 s_fast_os_interrupt_verified_modes = 0;
void MarkOsInterruptModeVerified(u32 mode) {
  if (mode <= OS_INTERRUPT_RESTORE_R3) s_fast_os_interrupt_verified_modes |= 1u << mode;
}

struct MockOpInfo { u32 num_cycles = 1; };
namespace PPCTables {
const MockOpInfo* GetOpInfo(UGeckoInstruction, u32) {
  static MockOpInfo info{1};
  return &info;
}
}

struct MockReadResult { bool valid = false; u32 hex = 0; };
struct MockMMU {
  std::unordered_map<u32, u32> mem;
  MockReadResult TryReadInstruction(u32 addr) const {
    auto it = mem.find(addr);
    if (it == mem.end()) return {false, 0};
    return {true, it->second};
  }
};
namespace Core {
struct System {
  MockMMU mmu;
  MockMMU& GetMMU() { return mmu; }
  static System& GetInstance() { static System s; return s; }
};
}

struct CachedInterpreter {
  struct WasmTemplatePool;
};

u64 DolphinWeb_GetWasmCacheResetGeneration();

${poolSlice}

${osIntSlice}

int main() {
  auto& mem = Core::System::GetInstance().GetMMU().mem;
  auto write_os_disable = [&](u32 base) {
    mem[base + 0x00] = 0x7c6000a6u;  // mfmsr r3
    mem[base + 0x04] = 0x5464045eu;  // rlwinm r4, r3, 0, 17, 15
    mem[base + 0x08] = 0x7c800124u;  // mtmsr r4
    mem[base + 0x0c] = 0x54638ffeu;  // rlwinm r3, r3, 17, 31, 31
    mem[base + 0x10] = 0x4e800020u;  // blr
  };

  // DOL 1 installs OSDisableInterrupts at 0x80010000
  write_os_disable(0x80010000u);
  auto t1 = GetOsInterruptInlineTarget(0x80010000u);
  assert(t1.has_value() && t1->mode == OS_INTERRUPT_DISABLE);
  assert((s_fast_os_interrupt_verified_modes & 1u) != 0);

  // A second distinct copy while DOL 1 is still live does not hijack slot 0
  write_os_disable(0x80020000u);
  assert(!GetOsInterruptInlineTarget(0x80020000u).has_value());

  // Multi-DOL / icbi overwrites 0x80010000 with unrelated code (addi r3, r3, 1):
  // GetOsInterruptInlineTarget MUST reject 0x80010000 and clear stale slot!
  mem[0x80010000u] = 0x38630001u;
  assert(!GetOsInterruptInlineTarget(0x80010000u).has_value());
  assert((s_fast_os_interrupt_verified_modes & 1u) == 0);

  // Now DOL 2's relocated OSDisableInterrupts at 0x80020000 succeeds cleanly!
  auto t2 = GetOsInterruptInlineTarget(0x80020000u);
  assert(t2.has_value() && t2->mode == OS_INTERRUPT_DISABLE);
  assert(s_os_interrupt_functions[OS_INTERRUPT_DISABLE].pc == 0x80020000u);

  // Reset generation bump invalidates cached OSInterrupt slots cleanly
  ++CachedInterpreter::WasmTemplatePool::reset_generation;
  mem[0x80020000u] = 0x60000000u;  // nop
  assert(!GetOsInterruptInlineTarget(0x80020000u).has_value());
  assert(s_os_interrupt_functions[OS_INTERRUPT_DISABLE].pc == 0);

  // WasmTemplatePool hash + PreBatchRawEntry + ClearPreBatch invariants
  CachedInterpreter::WasmTemplatePool pool;
  std::vector<u8> code_a = {0x41, 0x01, 0x0b};
  std::vector<u8> code_b = {0x41, 0x02, 0x0b};
  const u64 ha = CachedInterpreter::WasmTemplatePool::HashBytes64(code_a);
  const u64 hb = CachedInterpreter::WasmTemplatePool::HashBytes64(code_b);
  assert(ha != hb);
  pool.prebatch_raw_seen[0x80001234u] = {1, ha};
  pool.raw_pc_targets[0x80001234u] = {{7, 0}, ha};
  assert(pool.prebatch_raw_seen.at(0x80001234u).content_hash != hb);
  pool.ClearPreBatch();
  assert(pool.prebatch_raw_seen.empty());
  assert(pool.raw_pc_targets.empty());
  return 0;
}
`;
    compileAndRun("osint_pool_exec", driver);
  }
);

test(
  "actual GPFifo bulk burst guards and CommandProcessor wraparound reject wp < cp_base and u32 overflow",
  { skip: nativeSkip },
  () => {
    const gpSrc = readFileSync(gpFifoPath, "utf8").replaceAll("\r\n", "\n");
    const cpSrc = readFileSync(cpPath, "utf8").replaceAll("\r\n", "\n");

    const gpGuard = between(
      gpSrc,
      "      const u32 wp = processor_interface.m_fifo_cpu_write_pointer;",
      "      memory.CopyToEmu(wp, m_gather_pipe + processed, chunk);"
    );
    const cpWrapLine = cpSrc
      .split("\n")
      .find((l) => l.includes("const u32 next_wp ="));
    assert.ok(cpWrapLine, "CommandProcessor next_wp line exists");

    const driver = String.raw`
#include <algorithm>
#include <atomic>
#include <cassert>
#include <cstddef>
#include <cstdint>

using u32 = std::uint32_t;
constexpr size_t GATHER_PIPE_SIZE = 32;

struct MockFifo {
  std::atomic<u32> CPWritePointer{0};
  std::atomic<u32> CPEnd{0};
  std::atomic<u32> CPBase{0};
  std::atomic<u32> CPReadWriteDistance{0};
  std::atomic<bool> bFF_HiWatermarkInt{false};
  u32 CPHiWatermark = 0;
};
struct MockPI {
  u32 m_fifo_cpu_write_pointer = 0;
  u32 m_fifo_cpu_end = 0;
  u32 m_fifo_cpu_base = 0;
};

static size_t RunGpGuard(MockPI& processor_interface, MockFifo& fifo, size_t pipe_count) {
  size_t result = 0;
  while (true) {
${gpGuard}
    result = chunk;
    break;
  }
  return result;
}

static u32 RunCpWrap(u32 wp, u32 cp_end, u32 cp_base, u32 burst_bytes) {
  ${cpWrapLine}
  return next_wp;
}

int main() {
  MockPI pi;
  MockFifo fifo;

  // 1) Normal burst succeeds
  pi = {0x00100020u, 0x00100100u, 0x00100000u};
  fifo.CPWritePointer = pi.m_fifo_cpu_write_pointer;
  fifo.CPEnd = pi.m_fifo_cpu_end;
  fifo.CPBase = pi.m_fifo_cpu_base;
  fifo.CPReadWriteDistance = 0x40u;
  fifo.bFF_HiWatermarkInt = true;
  fifo.CPHiWatermark = 0x80u;
  assert(RunGpGuard(pi, fifo, 64) == 64);

  // 2) wp < cp_base MUST be rejected (would underflow / wrap)
  pi.m_fifo_cpu_write_pointer = 0x000fffe0u;
  fifo.CPWritePointer = pi.m_fifo_cpu_write_pointer;
  assert(RunGpGuard(pi, fifo, 64) == 0);

  // 3) rwd near u32::MAX MUST NOT overflow rwd + chunk <= fifo_span
  pi = {0x00100020u, 0x00100100u, 0x00100000u};
  fifo.CPWritePointer = pi.m_fifo_cpu_write_pointer;
  fifo.CPReadWriteDistance = 0xffffffe0u;
  fifo.bFF_HiWatermarkInt = false;
  assert(RunGpGuard(pi, fifo, 64) == 0);

  // 4) rwd > CPHiWatermark MUST be rejected without underflow
  fifo.CPReadWriteDistance = 0x000000a0u;
  fifo.bFF_HiWatermarkInt = true;
  fifo.CPHiWatermark = 0x80u;
  assert(RunGpGuard(pi, fifo, 32) == 0);

  // 5) CommandProcessor next_wp wraps cleanly at cp_end near u32::MAX without overflow
  assert(RunCpWrap(0xffffffc0u, 0xffffffe0u, 0x00100000u, 32) == 0xffffffe0u);
  assert(RunCpWrap(0xffffffe0u, 0xffffffe0u, 0x00100000u, 32) == 0x00100000u);
  assert(RunCpWrap(0xffffffc0u, 0xffffffe0u, 0x00100000u, 64) == 0x00100000u);
  return 0;
}
`;
    compileAndRun("gpfifo_bounds_exec", driver);
  }
);

test(
  "actual CommandProcessor SetCpControlRegister + Fifo BlockingLoop sync prevents dual-core CPReadPointer clobber and CPReadWriteDistance underflow",
  { skip: nativeSkip },
  () => {
    const cpSrc = readFileSync(cpPath, "utf8").replaceAll("\r\n", "\n");
    const fifoSrc = readFileSync(fifoPath, "utf8").replaceAll("\r\n", "\n");

    const setCpCtrlBody = between(
      cpSrc,
      "void CommandProcessorManager::SetCpControlRegister()\n{",
      "\n  DEBUG_LOG_FMT(COMMANDPROCESSOR,"
    );
    const fifoWhileCond = between(
      fifoSrc,
      "          // check if we are able to run this buffer\n          while (",
      "\n          {"
    );
    assert.match(fifoWhileCond, /fifo\.bFF_GPReadEnable\.load\(std::memory_order_seq_cst\)/);
    assert.match(setCpCtrlBody, /bFF_GPReadEnable\.store\(m_cp_ctrl_reg\.GPReadEnable, std::memory_order_seq_cst\)/);

    const driver = String.raw`
#include <atomic>
#include <cassert>
#include <chrono>
#include <cstdint>
#include <thread>

#include "Common/BlockingLoop.h"
#include "Common/CommonTypes.h"

struct MockFifoData {
  std::atomic<u32> CPBase{0x00140000u};
  std::atomic<u32> CPEnd{0x0017ffe0u};
  std::atomic<u32> CPReadPointer{0};
  std::atomic<u32> SafeCPReadPointer{0};
  std::atomic<u32> CPWritePointer{0};
  std::atomic<u32> CPReadWriteDistance{0};
  std::atomic<bool> bFF_GPReadEnable{false};
  std::atomic<bool> bFF_BPInt{false};
  std::atomic<bool> bFF_BPEnable{false};
  std::atomic<bool> bFF_HiWatermarkInt{false};
  std::atomic<bool> bFF_LoWatermarkInt{false};
  std::atomic<bool> bFF_GPLinkEnable{false};
};

struct MockCtrlReg {
  bool GPReadEnable = false;
  bool BPInt = false;
  bool BPEnable = false;
  bool FifoOverflowIntEnable = false;
  bool FifoUnderflowIntEnable = false;
  bool GPLinkEnable = false;
};

struct MockFifoManager {
  Common::BlockingLoop m_gpu_mainloop;
  bool deterministic = false;
  std::atomic<u32> run_gpu_calls{0};
  bool UseDeterministicGPUThread() const { return deterministic; }
  void SyncGPUForRegisterAccess() {}
  void RunGpu() {
    run_gpu_calls.fetch_add(1, std::memory_order_relaxed);
    if (!deterministic)
      m_gpu_mainloop.Wakeup();
  }
  void FlushGpu() {
    if (!deterministic)
      m_gpu_mainloop.Wait();
  }
};

struct MockSystem {
  MockFifoManager fifo_mgr;
  bool IsDualCoreMode() const { return true; }
  MockFifoManager& GetFifo() { return fifo_mgr; }
};

struct CommandProcessorManager {
  MockSystem& m_system;
  MockFifoData m_fifo;
  MockCtrlReg m_cp_ctrl_reg;
  void SetCpControlRegister();
};

${setCpCtrlBody}
}

int main() {
  // Verify deterministic GPU thread mode does not spuriously invoke RunGpu() on disable.
  {
    MockSystem det_sys;
    det_sys.fifo_mgr.deterministic = true;
    CommandProcessorManager det_cp{det_sys, {}, {}};
    det_cp.m_fifo.bFF_GPReadEnable.store(true, std::memory_order_seq_cst);
    det_cp.m_cp_ctrl_reg.GPReadEnable = false;
    det_cp.SetCpControlRegister();
    assert(det_sys.fifo_mgr.run_gpu_calls.load(std::memory_order_relaxed) == 0);
  }

  MockSystem sys;
  CommandProcessorManager cp{sys, {}, {}};

  std::atomic<bool> gpu_in_chunk{false};
  std::atomic<u32> underflows{0};
  std::atomic<u32> chunks_decoded{0};
  std::atomic<u32> in_flight_catches{0};

  // Start GPU thread and exercise all three BlockingLoop states (STATE_DONE busy-loop,
  // STATE_NEED_EXECUTION load-only Wakeup fast path, and STATE_SLEEPING via AllowSleep).
  sys.fifo_mgr.m_gpu_mainloop.Prepare();
  std::thread gpu_thread([&] {
    sys.fifo_mgr.m_gpu_mainloop.Run([&] {
      auto& fifo = cp.m_fifo;
      while (fifo.bFF_GPReadEnable.load(std::memory_order_seq_cst) &&
             fifo.CPReadWriteDistance.load(std::memory_order_relaxed)) {
        u32 readPtr = fifo.CPReadPointer.load(std::memory_order_relaxed);
        if (readPtr == fifo.CPEnd.load(std::memory_order_relaxed))
          readPtr = fifo.CPBase.load(std::memory_order_relaxed);
        else
          readPtr += 32u;

        // Simulate slow Naga SPIR-V -> WGSL shader compilation inside RunFifo().
        gpu_in_chunk.store(true, std::memory_order_release);
        std::this_thread::sleep_for(std::chrono::microseconds(600));
        gpu_in_chunk.store(false, std::memory_order_release);

        fifo.CPReadPointer.store(readPtr, std::memory_order_relaxed);
        const u32 prev = fifo.CPReadWriteDistance.fetch_sub(32u, std::memory_order_seq_cst);
        if (prev < 32u)
          underflows.fetch_add(1, std::memory_order_relaxed);
        fifo.SafeCPReadPointer.store(readPtr, std::memory_order_relaxed);
        chunks_decoded.fetch_add(1, std::memory_order_relaxed);
      }
    });
  });

  // Exercise 30 FIFO disable + reprogram cycles across STATE_DONE, STATE_NEED_EXECUTION, and STATE_SLEEPING.
  for (u32 cycle = 0; cycle < 30; ++cycle) {
    if (cycle % 3 == 2) {
      sys.fifo_mgr.m_gpu_mainloop.AllowSleep();
      std::this_thread::sleep_for(std::chrono::microseconds(200));
    }
    const u32 old_rd = 0x0016b800u + (cycle * 32u);
    cp.m_fifo.CPReadPointer.store(old_rd, std::memory_order_relaxed);
    cp.m_fifo.SafeCPReadPointer.store(old_rd, std::memory_order_relaxed);
    cp.m_fifo.CPWritePointer.store(old_rd + 0x2000u, std::memory_order_relaxed);
    cp.m_fifo.CPReadWriteDistance.store(0x2000u, std::memory_order_relaxed);

    cp.m_cp_ctrl_reg.GPReadEnable = true;
    cp.SetCpControlRegister();
    sys.fifo_mgr.RunGpu();

    // Wait until GPU is actively mid-chunk (simulating shader-compile stall).
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(500);
    while (!gpu_in_chunk.load(std::memory_order_acquire) &&
           std::chrono::steady_clock::now() < deadline) {
      std::this_thread::yield();
    }
    if (gpu_in_chunk.load(std::memory_order_acquire))
      in_flight_catches.fetch_add(1, std::memory_order_relaxed);

    // On every 3rd cycle, force m_running_state into STATE_NEED_EXECUTION right before disable
    // (simulating GatherPipeBursted) to exercise Wakeup()'s load-only fast path.
    if (cycle % 3 == 1)
      sys.fifo_mgr.RunGpu();

    // CPU disables GPReadEnable via actual CommandProcessorManager::SetCpControlRegister().
    cp.m_cp_ctrl_reg.GPReadEnable = false;
    cp.SetCpControlRegister();

    // Immediately reprogram FIFO registers (as GXSetGPFifo does during Zelda intro->menu transition).
    const u32 new_base = 0x0015d1c0u;
    cp.m_fifo.CPReadPointer.store(new_base, std::memory_order_relaxed);
    cp.m_fifo.SafeCPReadPointer.store(new_base, std::memory_order_relaxed);
    cp.m_fifo.CPWritePointer.store(new_base + 32u, std::memory_order_relaxed);
    cp.m_fifo.CPReadWriteDistance.store(32u, std::memory_order_relaxed);

    // Wait longer than a GPU shader-compile chunk to catch any late stale writeback.
    std::this_thread::sleep_for(std::chrono::microseconds(1200));

    assert(cp.m_fifo.CPReadPointer.load(std::memory_order_relaxed) == new_base);
    assert(cp.m_fifo.SafeCPReadPointer.load(std::memory_order_relaxed) == new_base);
    assert(cp.m_fifo.CPReadWriteDistance.load(std::memory_order_relaxed) == 32u);
    assert(underflows.load(std::memory_order_relaxed) == 0);
  }

  sys.fifo_mgr.m_gpu_mainloop.Stop();
  gpu_thread.join();

  assert(chunks_decoded.load(std::memory_order_relaxed) >= 30);
  assert(in_flight_catches.load(std::memory_order_relaxed) >= 18);
  assert(underflows.load(std::memory_order_relaxed) == 0);
  return 0;
}
`;
    compileAndRun("dualcore_fifo_sync_exec", driver, ["-pthread"]);
  }
);

test(
  "actual CoreTimingManager::Idle + FifoManager::FlushGpu syncs dual-core GPU FIFO before idle-skipping VI and lets BlockingLoop sleep",
  { skip: nativeSkip },
  () => {
    const coreTimingSrc = readFileSync(coreTimingPath, "utf8").replaceAll("\r\n", "\n");
    const fifoSrc = readFileSync(fifoPath, "utf8").replaceAll("\r\n", "\n");
    const webCoreSrc = readFileSync(webCorePath, "utf8").replaceAll("\r\n", "\n");

    const syncMatch = /Config::SetBase\(Config::MAIN_SYNC_ON_SKIP_IDLE,\s*(true|false)\);/.exec(
      webCoreSrc
    );
    assert.ok(syncMatch, "dolphin_web_core.cpp must configure Config::MAIN_SYNC_ON_SKIP_IDLE");
    const configuredSyncOnSkipIdle = syncMatch[1];

    const idleBody = between(
      coreTimingSrc,
      "void CoreTimingManager::Idle()\n{",
      "\n}\n\nstd::string CoreTimingManager::GetScheduledEventsSummary()"
    );
    const flushBody = between(
      fifoSrc,
      "void FifoManager::FlushGpu()\n{",
      "\n}\n\nvoid FifoManager::GpuMaySleep()"
    );

    const driver = String.raw`
#include <atomic>
#include <cassert>
#include <chrono>
#include <cstdint>
#include <thread>

#include "Common/BlockingLoop.h"
#include "Common/CommonTypes.h"

namespace PowerPC {
struct PowerPCState {
  int downcount = 0;
};
static void UpdatePerformanceMonitor(int, int, int, PowerPCState&) {}
}

struct MockSystem;

struct FifoManager {
  MockSystem& m_system;
  Common::BlockingLoop m_gpu_mainloop;
  bool m_use_deterministic_gpu_thread = false;
  void FlushGpu();
  void RunGpu() { m_gpu_mainloop.Wakeup(); }
};

struct MockSystem {
  bool dual_core = true;
  PowerPC::PowerPCState ppc_state{};
  FifoManager fifo{*this};
  bool IsDualCoreMode() const { return dual_core; }
  FifoManager& GetFifo() { return fifo; }
  PowerPC::PowerPCState& GetPPCState() { return ppc_state; }
};

${flushBody}
}

struct CoreTimingManager {
  MockSystem& m_system;
  bool m_config_sync_on_skip_idle = ${configuredSyncOnSkipIdle};
  s64 m_idled_cycles = 0;
  static int DowncountToCycles(int dc) { return dc; }
  void Idle();
};

${idleBody}
}

int main() {
  // 1) Configured SyncOnSkipIdle (from dolphin_web_core.cpp) MUST flush the dual-core GPU
  //    FIFO before zeroing downcount / advancing VI, so PE_FINISH completes before VBlank
  //    and BlockingLoop sleeps cleanly between frames instead of busy-spinning.
  {
    MockSystem sys;
    CoreTimingManager ct{sys};
    assert(ct.m_config_sync_on_skip_idle == true);

    std::atomic<bool> work_pending{false};
    std::atomic<bool> pe_finish_done{false};
    std::atomic<u64> idle_payload_calls{0};

    sys.fifo.m_gpu_mainloop.Prepare();
    std::thread gpu_thread([&] {
      sys.fifo.m_gpu_mainloop.Run([&] {
        if (work_pending.exchange(false, std::memory_order_acq_rel)) {
          std::this_thread::sleep_for(std::chrono::milliseconds(2));
          pe_finish_done.store(true, std::memory_order_release);
        } else {
          idle_payload_calls.fetch_add(1, std::memory_order_relaxed);
        }
      }, 100);
    });

    for (int frame = 0; frame < 20; ++frame) {
      pe_finish_done.store(false, std::memory_order_release);
      work_pending.store(true, std::memory_order_release);
      sys.ppc_state.downcount = 50000;
      sys.fifo.RunGpu();
      ct.Idle();
      // GPU burst must have finished before Idle() returned and zeroed downcount.
      assert(pe_finish_done.load(std::memory_order_acquire) == true);
      assert(sys.ppc_state.downcount == 0);
    }
    assert(ct.m_idled_cycles == 20 * 50000);

    // Let BlockingLoop sit idle for 15ms: because FlushGpu()->Wait() set m_may_sleep,
    // the GPU thread sleeps instead of busy-spinning hundreds of thousands of times.
    const u64 idle_before = idle_payload_calls.load(std::memory_order_relaxed);
    std::this_thread::sleep_for(std::chrono::milliseconds(15));
    const u64 idle_after = idle_payload_calls.load(std::memory_order_relaxed);
    assert(idle_after - idle_before <= 4);

    sys.fifo.m_gpu_mainloop.Stop();
    gpu_thread.join();
  }

  // 2) Control case (SyncOnSkipIdle == false): proves Idle() returns while GPU FIFO
  //    work is still in flight (reproducing the missed-VBlank / duplicate-XFB drop).
  {
    MockSystem sys;
    CoreTimingManager ct{sys};
    ct.m_config_sync_on_skip_idle = false;

    std::atomic<bool> work_pending{false};
    std::atomic<bool> pe_finish_done{false};
    std::atomic<bool> gpu_started{false};

    sys.fifo.m_gpu_mainloop.Prepare();
    std::thread gpu_thread([&] {
      sys.fifo.m_gpu_mainloop.Run([&] {
        if (work_pending.exchange(false, std::memory_order_acq_rel)) {
          gpu_started.store(true, std::memory_order_release);
          std::this_thread::sleep_for(std::chrono::milliseconds(20));
          pe_finish_done.store(true, std::memory_order_release);
        }
      }, 100);
    });

    work_pending.store(true, std::memory_order_release);
    sys.ppc_state.downcount = 50000;
    sys.fifo.RunGpu();
    while (!gpu_started.load(std::memory_order_acquire))
      std::this_thread::yield();
    ct.Idle();
    // Without SyncOnSkipIdle, Idle() returns immediately while GPU work is still in flight.
    assert(pe_finish_done.load(std::memory_order_acquire) == false);
    assert(sys.ppc_state.downcount == 0);

    sys.fifo.m_gpu_mainloop.Stop();
    gpu_thread.join();
    assert(pe_finish_done.load(std::memory_order_acquire) == true);
  }

  // 3) Single-core and deterministic GPU thread modes must return without blocking
  //    even when the BlockingLoop worker thread is not running.
  {
    MockSystem sys;
    sys.dual_core = false;
    CoreTimingManager ct{sys};
    sys.ppc_state.downcount = 1234;
    ct.Idle();
    assert(sys.ppc_state.downcount == 0);
    assert(ct.m_idled_cycles == 1234);

    sys.dual_core = true;
    sys.fifo.m_use_deterministic_gpu_thread = true;
    sys.ppc_state.downcount = 5678;
    ct.Idle();
    assert(sys.ppc_state.downcount == 0);
    assert(ct.m_idled_cycles == 1234 + 5678);
  }

  return 0;
}
`;
    compileAndRun("coretiming_sync_on_skip_idle_exec", driver, ["-pthread"]);
  }
);

test(
  "actual WebGPU async shader/pipeline deferred emission keeps SPSC cmd_stream strictly video-thread-only and deduplicates shared shaders",
  { skip: nativeSkip },
  () => {
    const wgpuGfxSrc = readFileSync(webGpuGfxPath, "utf8").replaceAll("\r\n", "\n");
    const shaderStateDef = between(
      wgpuGfxSrc,
      "struct WebGPUShaderState\n{",
      "\n// Day-24: a real shader."
    );
    const patchU32Def = between(
      wgpuGfxSrc,
      "static void PatchU32(",
      "\nu32 WebGPUGfx::EnsurePipelineEmitted("
    );
    const ensureShaderDef = between(
      wgpuGfxSrc,
      "u32 WebGPUGfx::EnsureShaderEmitted(WebGPUShaderState* state)\n{",
      "\nstd::unique_ptr<AbstractShader>\nWebGPUGfx::CreateShaderFromSource("
    );
    const ensurePipelineDef = between(
      wgpuGfxSrc,
      "u32 WebGPUGfx::EnsurePipelineEmitted(const WebGPUPipeline* pipeline)\n{",
      "\nstd::unique_ptr<AbstractPipeline>\nWebGPUGfx::CreatePipeline("
    );

    const driver = String.raw`
#include <atomic>
#include <cassert>
#include <cstdint>
#include <cstring>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

using u8 = std::uint8_t;
using u32 = std::uint32_t;

enum class ShaderStage { Vertex = 0, Geometry = 1, Pixel = 2, Compute = 3 };
enum class AbstractPipelineUsage { GX = 0, GXUber = 1, Utility = 2 };

#define EM_ASM(...) do {} while (0)
namespace DolphinWeb::WgpuDeepDiagnostics { static bool IsEnabled() { return false; } }
static std::string LastShaderTranslateError() { return ""; }

static thread_local bool t_in_webgpu_async_compiler = false;

${shaderStateDef}

struct MockCmdStream {
  std::thread::id owner_thread;
  bool is_ready = true;
  u32 next_shader_id = 100;
  u32 next_pipe_id = 1000;
  u32 shader_push_count = 0;
  u32 pipe_push_count = 0;
  std::vector<std::vector<u32>> emitted_pcfg_words;

  void EnsureRing() {
    assert(std::this_thread::get_id() == owner_thread);
  }
  bool ready() const {
    assert(std::this_thread::get_id() == owner_thread);
    return is_ready;
  }
  u32 PushCreateShader(const char* data, size_t len, u32 stage) {
    assert(std::this_thread::get_id() == owner_thread);
    assert(data != nullptr && len > 0);
    (void)stage;
    ++shader_push_count;
    return next_shader_id++;
  }
  u32 PushCreatePipelineCfg(const u8* data, size_t len) {
    assert(std::this_thread::get_id() == owner_thread);
    assert(data != nullptr && len >= 104 && (len % 4) == 0);
    std::vector<u32> words(len / 4);
    std::memcpy(words.data(), data, len);
    assert(words[0] == 0x57504C33u);
    assert(words[1] >= 100u && words[2] >= 100u);
    emitted_pcfg_words.push_back(std::move(words));
    ++pipe_push_count;
    return next_pipe_id++;
  }
};

struct WebGPUPipeline {
  AbstractPipelineUsage usage = AbstractPipelineUsage::GX;
  std::shared_ptr<WebGPUShaderState> m_vs_state;
  std::shared_ptr<WebGPUShaderState> m_fs_state;
  mutable std::vector<u8> m_deferred_blob;
  mutable u32 m_bridge_id = 0;

  u32 GetBridgeId() const { return m_bridge_id; }
  void SetBridgeId(u32 id) const { m_bridge_id = id; }
  const std::shared_ptr<WebGPUShaderState>& GetVsState() const { return m_vs_state; }
  const std::shared_ptr<WebGPUShaderState>& GetFsState() const { return m_fs_state; }
  std::vector<u8>& MutableDeferredBlob() const { return m_deferred_blob; }
};

struct WebGPUGfx {
  MockCmdStream m_cmd_stream;
  u32 m_shader_ok = 0;
  u32 m_shader_fail = 0;
  u32 m_test_vs_id = 0;
  u32 m_test_fs_id = 0;

  u32 EnsureShaderEmitted(WebGPUShaderState* state);
  u32 EnsurePipelineEmitted(const WebGPUPipeline* pipeline);
};

${patchU32Def}
${ensureShaderDef}
${ensurePipelineDef}

static std::vector<u8> MakeWpl3Blob(u32 cull_all, AbstractPipelineUsage usage) {
  std::vector<u8> b(104, 0);
  PatchU32(b, 0, 0x57504C33u);
  const u32 flags = cull_all | (usage == AbstractPipelineUsage::GX ? 0x2u : 0u);
  PatchU32(b, 24, flags);
  return b;
}

int main() {
  WebGPUGfx gfx;
  gfx.m_cmd_stream.owner_thread = std::this_thread::get_id();

  // Create 8 shared VS and 8 shared FS on 2 concurrent background compiler threads
  // (plus 1 failed shader) while video thread concurrently creates utility pipelines
  // and drains completed GX pipelines.
  std::vector<std::shared_ptr<WebGPUShaderState>> vs_pool(8);
  std::vector<std::shared_ptr<WebGPUShaderState>> fs_pool(8);
  std::atomic<int> shaders_done{0};

  auto build_shaders = [&](int start, int end) {
    t_in_webgpu_async_compiler = true;
    for (int i = start; i < end; ++i) {
      auto vs = std::make_shared<WebGPUShaderState>();
      vs->stage = ShaderStage::Vertex;
      vs->wgsl = "@vertex fn main() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); } //" + std::to_string(i);
      vs->translated = true;
      // Calling EnsureShaderEmitted off-thread must be a strict no-op without touching cmd_stream.
      assert(gfx.EnsureShaderEmitted(vs.get()) == 0);
      vs_pool[i] = std::move(vs);

      auto fs = std::make_shared<WebGPUShaderState>();
      fs->stage = ShaderStage::Pixel;
      fs->wgsl = "@fragment fn main() -> @location(0) vec4<f32> { return vec4<f32>(1.0); } //" + std::to_string(i);
      fs->translated = true;
      assert(gfx.EnsureShaderEmitted(fs.get()) == 0);
      fs_pool[i] = std::move(fs);
      shaders_done.fetch_add(1, std::memory_order_release);
    }
    t_in_webgpu_async_compiler = false;
  };

  std::thread t1(build_shaders, 0, 4);
  std::thread t2(build_shaders, 4, 8);
  t1.join();
  t2.join();
  assert(shaders_done.load() == 8);
  assert(gfx.m_cmd_stream.shader_push_count == 0);

  // Now spawn 2 background threads creating 64 GX pipelines sharing those 8 VS + 8 FS,
  // while the video thread concurrently emits already-completed pipelines AND utility pipelines!
  std::mutex completed_mu;
  std::vector<std::unique_ptr<WebGPUPipeline>> completed;
  std::atomic<int> workers_finished{0};

  auto build_pipes = [&](int start, int end) {
    t_in_webgpu_async_compiler = true;
    for (int idx = start; idx < end; ++idx) {
      auto vs = vs_pool[idx / 8];
      auto fs = fs_pool[idx % 8];
      // Background threads only inspect immutable translated flag (never wgsl or bridge_id!).
      assert(vs->translated && fs->translated);
      auto p = std::make_unique<WebGPUPipeline>();
      p->usage = AbstractPipelineUsage::GX;
      p->m_vs_state = vs;
      p->m_fs_state = fs;
      p->m_deferred_blob = MakeWpl3Blob(idx & 1u, AbstractPipelineUsage::GX);
      assert(gfx.EnsurePipelineEmitted(p.get()) == 0);
      {
        std::lock_guard lock(completed_mu);
        completed.push_back(std::move(p));
      }
    }
    t_in_webgpu_async_compiler = false;
    workers_finished.fetch_add(1, std::memory_order_release);
  };

  std::thread p1(build_pipes, 0, 32);
  std::thread p2(build_pipes, 32, 64);

  // Concurrently emit completed GX pipelines on the video thread AND 2 sync Utility pipelines.
  std::vector<std::unique_ptr<WebGPUPipeline>> live_pipes;
  for (int u = 0; u < 2; ++u) {
    auto uvs = std::make_shared<WebGPUShaderState>();
    uvs->stage = ShaderStage::Vertex;
    uvs->wgsl = "@vertex fn main() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }";
    uvs->translated = true;
    auto ufs = std::make_shared<WebGPUShaderState>();
    ufs->stage = ShaderStage::Pixel;
    ufs->wgsl = "@fragment fn main() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }";
    ufs->translated = true;
    auto up = std::make_unique<WebGPUPipeline>();
    up->usage = AbstractPipelineUsage::Utility;
    up->m_vs_state = uvs;
    up->m_fs_state = ufs;
    up->m_deferred_blob = MakeWpl3Blob(0, AbstractPipelineUsage::Utility);
    const u32 uid = gfx.EnsurePipelineEmitted(up.get());
    assert(uid != 0);
    assert(up->GetBridgeId() == uid);
    assert(up->MutableDeferredBlob().empty());
    live_pipes.push_back(std::move(up));
  }

  while (workers_finished.load(std::memory_order_acquire) < 2 || [&] {
    std::lock_guard lock(completed_mu);
    return !completed.empty();
  }()) {
    std::vector<std::unique_ptr<WebGPUPipeline>> batch;
    {
      std::lock_guard lock(completed_mu);
      batch.swap(completed);
    }
    for (auto& gp : batch) {
      const u32 id1 = gfx.EnsurePipelineEmitted(gp.get());
      const u32 id2 = gfx.EnsurePipelineEmitted(gp.get());
      assert(id1 != 0 && id1 == id2);
      assert(gp->MutableDeferredBlob().empty());
      live_pipes.push_back(std::move(gp));
    }
  }
  p1.join();
  p2.join();

  // Verify exact deduplication: 8 shared VS + 8 shared FS + 2 utility VS + 2 utility FS = 20 shaders total!
  assert(gfx.m_cmd_stream.shader_push_count == 20);
  assert(gfx.m_shader_ok == 20);
  assert(gfx.m_shader_fail == 0);
  // 64 GX + 2 Utility = 66 pipelines emitted!
  assert(gfx.m_cmd_stream.pipe_push_count == 66);
  // Check WPL3 flags word[6]: first 2 are Utility (bit 1 == 0), remaining 64 are GX (bit 1 == 2).
  assert((gfx.m_cmd_stream.emitted_pcfg_words[0][6] & 2u) == 0u);
  assert((gfx.m_cmd_stream.emitted_pcfg_words[1][6] & 2u) == 0u);
  for (size_t i = 2; i < gfx.m_cmd_stream.emitted_pcfg_words.size(); ++i) {
    assert((gfx.m_cmd_stream.emitted_pcfg_words[i][6] & 2u) == 2u);
  }

  // Failed shader translation must fail cleanly without emitting or double-counting.
  auto bad_vs = std::make_shared<WebGPUShaderState>();
  bad_vs->stage = ShaderStage::Vertex;
  bad_vs->translated = false;
  assert(gfx.EnsureShaderEmitted(bad_vs.get()) == 0);
  assert(gfx.EnsureShaderEmitted(bad_vs.get()) == 0);
  assert(gfx.m_shader_fail == 1);
  assert(gfx.m_cmd_stream.shader_push_count == 20);

  return 0;
}
`;
    compileAndRun("webgpu_async_shader_pipeline_exec", driver, ["-pthread"]);
  }
);

let hostSimdRefHashes = null;

test(
  "actual Common::GetHash64_WasmSimd128 full-hashes all bytes, catches glyph/position edits, handles all tails and unaligned inputs, and respects sampled fallback",
  { skip: nativeSkip },
  () => {
    const hashSrc = readFileSync(hashPath, "utf8").replaceAll("\r\n", "\n");
    const simdBody = between(
      hashSrc,
      "static inline u64 MixHash64Final(u64 k)",
      "\n#endif\n\nusing TextureHashFunction"
    );

    const driver = String.raw`
#include <array>
#include <bit>
#include <cassert>
#include <cstdint>
#include <cstring>
#include <unordered_set>
#include <vector>

#include "Common/CommonTypes.h"

// Exact portable C++20 shim for the WASM SIMD128 intrinsics used by GetHash64_WasmSimd128.
struct v128_t {
  std::array<u32, 4> u{};
};
static inline v128_t wasm_i32x4_splat(int32_t v) {
  const u32 uv = static_cast<u32>(v);
  return {{uv, uv, uv, uv}};
}
static inline v128_t wasm_i32x4_make(int32_t a, int32_t b, int32_t c, int32_t d) {
  return {{static_cast<u32>(a), static_cast<u32>(b), static_cast<u32>(c), static_cast<u32>(d)}};
}
static inline v128_t wasm_v128_load(const void* ptr) {
  v128_t out;
  std::memcpy(out.u.data(), ptr, 16);
  return out;
}
static inline v128_t wasm_v128_xor(v128_t a, v128_t b) {
  return {{a.u[0] ^ b.u[0], a.u[1] ^ b.u[1], a.u[2] ^ b.u[2], a.u[3] ^ b.u[3]}};
}
static inline v128_t wasm_i32x4_mul(v128_t a, v128_t b) {
  return {{a.u[0] * b.u[0], a.u[1] * b.u[1], a.u[2] * b.u[2], a.u[3] * b.u[3]}};
}
static inline v128_t wasm_u32x4_shr(v128_t a, u32 shift) {
  const u32 s = shift & 31u;
  return {{a.u[0] >> s, a.u[1] >> s, a.u[2] >> s, a.u[3] >> s}};
}
static inline u64 wasm_u64x2_extract_lane(v128_t a, int lane) {
  const u64 lo = a.u[lane * 2 + 0];
  const u64 hi = a.u[lane * 2 + 1];
  return lo | (hi << 32);
}

static u32 s_murmur_fallback_calls = 0;
static u64 GetMurmurHash3(const u8*, u32 len, u32 samples) {
  ++s_murmur_fallback_calls;
  return (static_cast<u64>(len) << 32) | samples;
}

${simdBody}

int main() {
  // 1) Empty buffer (including nullptr) must be deterministic and safe
  const u64 h_empty_null = GetHash64_WasmSimd128(nullptr, 0, 0);
  const u8 dummy = 0x5a;
  const u64 h_empty_ptr = GetHash64_WasmSimd128(&dummy, 0, 0);
  assert(h_empty_null == h_empty_ptr);

  // 2) Every tail length 0..191 must be immune to surrounding sentinel bytes (no OOB reads)
  for (u32 len = 1; len < 192; ++len) {
    std::vector<u8> a(len + 32, 0xaa);
    std::vector<u8> b(len + 32, 0x55);
    for (u32 i = 0; i < len; ++i) {
      const u8 val = static_cast<u8>((i * 37u + 13u) & 0xffu);
      a[16 + i] = val;
      b[16 + i] = val;
    }
    const u64 ha = GetHash64_WasmSimd128(a.data() + 16, len, 0);
    const u64 hb = GetHash64_WasmSimd128(b.data() + 16, len, 0);
    assert(ha == hb);

    // Changing the very last byte must change the hash
    b[16 + len - 1] ^= 0x01u;
    assert(GetHash64_WasmSimd128(b.data() + 16, len, 0) != ha);
  }

  // 3) Unaligned pointers produce identical hashes
  std::vector<u8> aligned_buf(512, 0);
  for (u32 i = 0; i < 257; ++i) aligned_buf[i] = static_cast<u8>(i * 19u + 7u);
  const u64 h_base_align = GetHash64_WasmSimd128(aligned_buf.data(), 257, 0);
  for (u32 off = 1; off < 16; ++off) {
    std::vector<u8> shifted(512, 0xcc);
    std::memcpy(shifted.data() + off, aligned_buf.data(), 257);
    assert(GetHash64_WasmSimd128(shifted.data() + off, 257, 0) == h_base_align);
  }

  // 4) Single-bit glyph edits anywhere in a 128 KiB dynamic text texture must all produce distinct hashes
  std::vector<u8> tex(128 * 1024, 0x00);
  const u64 h_zero = GetHash64_WasmSimd128(tex.data(), static_cast<u32>(tex.size()), 0);
  std::unordered_set<u64> seen{h_zero};
  const u32 probe_offsets[] = {0, 1, 7, 15, 16, 31, 32, 48, 63, 64, 128, 1023, 32768, 65536, 98304, 131071};
  for (u32 off : probe_offsets) {
    tex[off] ^= 0x80u;
    const u64 h = GetHash64_WasmSimd128(tex.data(), static_cast<u32>(tex.size()), 0);
    assert(seen.insert(h).second);
    tex[off] ^= 0x80u;
  }

  // 5) Lane-swap and 64-byte block-swap sensitivity (non-commutative)
  std::vector<u8> order_a(128, 0);
  for (u32 i = 0; i < 64; ++i) order_a[i] = static_cast<u8>(i + 1);
  for (u32 i = 64; i < 128; ++i) order_a[i] = static_cast<u8>(200 - i);
  std::vector<u8> swap64(128, 0);
  std::memcpy(swap64.data(), order_a.data() + 64, 64);
  std::memcpy(swap64.data() + 64, order_a.data(), 64);
  std::vector<u8> swap16 = order_a;
  std::memcpy(swap16.data(), order_a.data() + 16, 16);
  std::memcpy(swap16.data() + 16, order_a.data(), 16);
  const u64 hoa = GetHash64_WasmSimd128(order_a.data(), 128, 0);
  const u64 hs64 = GetHash64_WasmSimd128(swap64.data(), 128, 0);
  const u64 hs16 = GetHash64_WasmSimd128(swap16.data(), 128, 0);
  assert(hoa != hs64 && hoa != hs16 && hs64 != hs16);

  // 6) Sampled fallback contract: samples > 0 skips to GetMurmurHash3 iff (len / 8) > samples
  s_murmur_fallback_calls = 0;
  (void)GetHash64_WasmSimd128(tex.data(), 1024, 128);  // 1024 / 8 == 128 -> full SIMD path
  assert(s_murmur_fallback_calls == 0);
  (void)GetHash64_WasmSimd128(tex.data(), 1032, 128);  // 1032 / 8 == 129 > 128 -> sampled fallback
  assert(s_murmur_fallback_calls == 1);
  (void)GetHash64_WasmSimd128(tex.data(), static_cast<u32>(tex.size()), 0);  // samples == 0 -> full SIMD path
  assert(s_murmur_fallback_calls == 1);

  printf("%llx %llx %llx\n",
         static_cast<unsigned long long>(h_empty_null),
         static_cast<unsigned long long>(h_base_align),
         static_cast<unsigned long long>(hoa));
  return 0;
}
`;
    const hostOut = compileAndRun("wasm_simd128_hash_exec", `#include <cstdio>\n${driver}`);
    const [hostEmpty, hostAlign, hostOrderA] = hostOut.trim().split(/\s+/);
    assert.ok(hostEmpty && hostAlign && hostOrderA, "host reference hashes emitted");
    hostSimdRefHashes = {
      empty: BigInt(`0x${hostEmpty}`),
      align: BigInt(`0x${hostAlign}`),
      orderA: BigInt(`0x${hostOrderA}`),
    };
  }
);

test(
  "actual Common::GetHash64_WasmSimd128 compiled to wasm32 -msimd128 executes in V8 with exact bit-for-bit parity and avalanche",
  { skip: wasmSimdSkip },
  () => {
    assert.ok(wasmClang && wasmSysrootInclude, "Emscripten wasm32 clang++ is required");
    const hashSrc = readFileSync(hashPath, "utf8").replaceAll("\r\n", "\n");
    const simdBody = between(
      hashSrc,
      "static inline u64 MixHash64Final(u64 k)",
      "\n#endif\n\nusing TextureHashFunction"
    );

    const wasmCpp = String.raw`
#include <stddef.h>
#include <stdint.h>
#include <wasm_simd128.h>

using u8 = uint8_t;
using u32 = uint32_t;
using u64 = uint64_t;

namespace std {
static inline u64 rotl(u64 x, int r) noexcept {
  return (x << r) | (x >> (64 - r));
}
static inline void* memcpy(void* dst, const void* src, size_t n) noexcept {
  return __builtin_memcpy(dst, src, n);
}
}  // namespace std

static u32 s_murmur_fallback_calls = 0;
static u64 GetMurmurHash3(const u8*, u32 len, u32 samples) {
  ++s_murmur_fallback_calls;
  return (static_cast<u64>(len) << 32) | samples;
}

${simdBody}

alignas(16) static u8 g_arena[256 * 1024];

extern "C" {
__attribute__((export_name("arena_ptr"))) u32 arena_ptr() {
  return static_cast<u32>(reinterpret_cast<uintptr_t>(g_arena));
}
__attribute__((export_name("hash64"))) u64 hash64(u32 ptr, u32 len, u32 samples) {
  return GetHash64_WasmSimd128(reinterpret_cast<const u8*>(static_cast<uintptr_t>(ptr)), len, samples);
}
__attribute__((export_name("fallback_calls"))) u32 fallback_calls() {
  return s_murmur_fallback_calls;
}
__attribute__((export_name("reset_fallback_calls"))) void reset_fallback_calls() {
  s_murmur_fallback_calls = 0;
}
}
`;
    const temporaryRoot = resolve(tmpdir());
    const work = mkdtempSync(join(temporaryRoot, "wasm-dolphin-simd128-"));
    const input = join(work, "hash_simd128.cpp");
    const output = join(work, "hash_simd128.wasm");
    try {
      writeFileSync(input, wasmCpp);
      const compile = spawnSync(
        wasmClang,
        [
          "--target=wasm32",
          "-std=c++20",
          "-O3",
          "-msimd128",
          "-fno-exceptions",
          "-fno-rtti",
          "-nostdlib",
          "-isystem",
          wasmSysrootInclude,
          "-Wl,--no-entry",
          input,
          "-o",
          output,
        ],
        { cwd: root, encoding: "utf8", timeout: 60000 }
      );
      assert.equal(
        compile.status,
        0,
        [compile.error?.message, compile.stderr, compile.stdout].filter(Boolean).join("\n")
      );
      const wasmBytes = readFileSync(output);
      // Confirm real SIMD128 prefix opcode (0xfd) is present in the compiled binary
      assert.ok(wasmBytes.includes(0xfd), "compiled wasm32 binary must contain SIMD128 (0xfd) instructions");
      const mod = new WebAssembly.Module(wasmBytes);
      assert.equal(WebAssembly.Module.imports(mod).length, 0);
      const inst = new WebAssembly.Instance(mod, {});
      const { memory, arena_ptr, hash64, fallback_calls, reset_fallback_calls } = inst.exports;
      const base = arena_ptr();
      const mem = new Uint8Array(memory.buffer);
      const u64 = (v) => BigInt.asUintN(64, v);

      // 1) Empty / nullptr parity with deterministic constant
      const hNull = u64(hash64(0, 0, 0));
      mem[base] = 0x5a;
      assert.equal(u64(hash64(base, 0, 0)), hNull);

      // 2) All lengths 1..191 with surrounding OOB sentinel guards
      const slotA = base;
      const slotB = base + 512;
      for (let len = 1; len < 192; len++) {
        mem.fill(0xaa, slotA, slotA + len + 32);
        mem.fill(0x55, slotB, slotB + len + 32);
        for (let i = 0; i < len; i++) {
          const val = (i * 37 + 13) & 0xff;
          mem[slotA + 16 + i] = val;
          mem[slotB + 16 + i] = val;
        }
        const ha = u64(hash64(slotA + 16, len, 0));
        const hb = u64(hash64(slotB + 16, len, 0));
        assert.equal(ha, hb, `sentinel guard mismatch at len=${len}`);
        mem[slotB + 16 + len - 1] ^= 0x01;
        assert.notEqual(u64(hash64(slotB + 16, len, 0)), ha, `last byte flip missed at len=${len}`);
      }

      // 3) Unaligned pointer offsets +1..+15 (validates real v128.load unaligned lowering)
      for (let i = 0; i < 257; i++) mem[slotA + i] = (i * 19 + 7) & 0xff;
      const hAlign = u64(hash64(slotA, 257, 0));
      if (hostSimdRefHashes) {
        assert.equal(hNull, hostSimdRefHashes.empty, "wasm32 -msimd128 empty hash must match host C++20 reference");
        assert.equal(hAlign, hostSimdRefHashes.align, "wasm32 -msimd128 257B hash must match host C++20 reference");
      }
      for (let off = 1; off < 16; off++) {
        mem.fill(0xcc, slotB, slotB + 512);
        mem.set(mem.subarray(slotA, slotA + 257), slotB + off);
        assert.equal(u64(hash64(slotB + off, 257, 0)), hAlign, `unaligned mismatch at off=${off}`);
      }

      // 4) Exhaustive 1024-bit single-bit flip collision + avalanche check on 128B buffer
      for (let i = 0; i < 128; i++) mem[slotA + i] = (i * 73 + 11) & 0xff;
      const hBase = u64(hash64(slotA, 128, 0));
      const seen = new Set([hBase]);
      let totalHamming = 0;
      for (let bit = 0; bit < 1024; bit++) {
        const byteIdx = bit >> 3;
        const mask = 1 << (bit & 7);
        mem[slotA + byteIdx] ^= mask;
        const h = u64(hash64(slotA, 128, 0));
        assert.equal(seen.has(h), false, `collision on bit ${bit}`);
        seen.add(h);
        let diff = h ^ hBase;
        while (diff) {
          totalHamming += Number(diff & 1n);
          diff >>= 1n;
        }
        mem[slotA + byteIdx] ^= mask;
      }
      const meanHamming = totalHamming / 1024;
      assert.ok(meanHamming >= 28 && meanHamming <= 36, `expected ~32-bit avalanche, got ${meanHamming}`);

      // 5) 128 KiB dynamic texture single-bit glyph edits + sampled fallback boundary
      const texBase = base + 4096;
      const texLen = 128 * 1024;
      mem.fill(0, texBase, texBase + texLen);
      const texSeen = new Set([u64(hash64(texBase, texLen, 0))]);
      for (const off of [0, 1, 7, 15, 16, 31, 32, 48, 63, 64, 128, 1023, 32768, 65536, 98304, 131071]) {
        mem[texBase + off] ^= 0x80;
        const h = u64(hash64(texBase, texLen, 0));
        assert.equal(texSeen.has(h), false, `128 KiB glyph edit collision at offset ${off}`);
        texSeen.add(h);
        mem[texBase + off] ^= 0x80;
      }

      reset_fallback_calls();
      hash64(texBase, 1024, 128);
      assert.equal(fallback_calls(), 0);
      hash64(texBase, 1032, 128);
      assert.equal(fallback_calls(), 1);
      hash64(texBase, texLen, 0);
      assert.equal(fallback_calls(), 1);
    } finally {
      assert.equal(dirname(resolve(work)), temporaryRoot);
      rmSync(work, { recursive: true, force: true });
    }
  }
);

test(
  "actual WASM JIT Wave 1-5 perf optimizations (SIMD128 lfd/stfd/psq, FP guard elision, CR liveness/defer/fusion, XER.SO/CTR locals, large self-loops) execute bit-identically in V8",
  { skip: nativeSkip },
  () => {
    const src = readFileSync(ciSourcePath, "utf8").replaceAll("\r\n", "\n");
    const disableBlock = between(
      src,
      "std::atomic<u32> s_dolphin_web_disable_mask{0};",
      "u32 s_wasm_block_compile_count = 0;"
    );
    const emitterBody = between(
      src,
      "void EmitU32Leb(std::vector<u8>& bytes, u32 value)",
      "std::vector<u8> BuildWasmCachedInterpreterBlockBody("
    );
    const blockBodyFn = between(
      src,
      "std::vector<u8> BuildWasmCachedInterpreterBlockBody(",
      "\nint CompileWasmCachedInterpreterBlockForTest("
    );

    const driver = String.raw`
#include <algorithm>
#include <array>
#include <atomic>
#include <bit>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <functional>
#include <initializer_list>
#include <limits>
#include <optional>
#include <span>
#include <unordered_map>
#include <utility>
#include <vector>

#include "Common/BitSet.h"
#include "Common/CommonTypes.h"
#include "Core/PowerPC/ConditionRegister.h"
#include "Core/PowerPC/Gekko.h"

#define DOLPHIN_WEB_STATIC_EXIT_LINKS 1
#define DOLPHIN_WEB_STATIC_EXIT_LINK_STATS 0
#define DOLPHIN_WASM_MEMORY_PAGES 16
#define EM_ASM(...) ((void)0)

namespace GPFifo {
constexpr u32 GATHER_PIPE_PHYSICAL_ADDRESS = 0x0C008000;
constexpr u32 GATHER_PIPE_SIZE = 32;
constexpr u32 GATHER_PIPE_EXTRA_SIZE = GATHER_PIPE_SIZE * 16;
struct Write8 {};
}

namespace PowerPC {
struct PairedSingle {
  u64 ps0 = 0;
  u64 ps1 = 0;
};
}

namespace CoreTiming {
struct Globals {
  s64 global_timer = 0;
  int slice_length = 0;
  u64 fake_TB_start_value = 0;
  u64 fake_TB_start_ticks = 0;
  float last_OC_factor_inverted = 0.0f;
};
}

namespace SystemTimers {
enum { TIMER_RATIO = 12 };
}

constexpr u64 FL_USE_FPU = (1ull << 18);
constexpr u64 FL_LOADSTORE = (1ull << 19);
constexpr u32 MSR_EE_MASK = 0x8000;
constexpr u32 OS_INTERRUPT_DISABLE = 0;
constexpr u32 OS_INTERRUPT_ENABLE = 1;
constexpr u32 OS_INTERRUPT_RESTORE = 2;
constexpr u32 OS_INTERRUPT_RESTORE_R3 = 3;

struct GekkoOPInfo {
  const char* opname = "op";
  u64 flags = 0;
  u32 num_cycles = 1;
};

namespace PPCAnalyst {
struct CodeOp {
  UGeckoInstruction inst{};
  const GekkoOPInfo* opinfo = nullptr;
  u32 address = 0;
  BitSet32 regsIn;
  BitSet32 regsOut;
  BitSet32 fregsIn;
  int fregOut = -1;
  BitSet32 gprDiscardable;
  bool canEndBlock = false;
  bool skip = false;
  bool branchIsIdleLoop = false;
  u32 branchTo = 0xFFFFFFFFu;
};
}

struct OsInterruptInlineTarget {
  u32 mode = 0;
  u32 cycles_primary = 5;
  u32 cycles_secondary = 5;
};

static inline u64 SaturatingAddU64(u64 a, u64 b) {
  return (std::numeric_limits<u64>::max() - a < b) ? std::numeric_limits<u64>::max() : (a + b);
}

static u32 s_wasm_regalloc_dead_store_skip_count = 0;
static u32 s_wasm_block_reject_log_count = 0;
static u32 s_wasm_block_emit_fail_count = 0;
static std::unordered_map<u32, u32> s_wasm_emit_fail_key_counts;
static std::unordered_map<u32, u32> s_wasm_emit_fail_sample_pcs;
static u32 s_wasm_emit_state_load_u32_count = 0;
static u32 s_wasm_emit_state_store_u32_count = 0;
static u32 s_wasm_emit_state_load_f64_count = 0;
static u32 s_wasm_emit_state_store_f64_count = 0;
static u32 s_wasm_emit_state_load_i64_count = 0;
static u32 s_wasm_emit_state_store_i64_count = 0;
static u64 s_fmh_hoistable_groups = 0;
static u64 s_fmh_covered_accesses = 0;
static u64 s_fmh_total_dform_accesses = 0;
static u64 s_fmh_xform_accesses = 0;
static u64 s_fmh_blocks_with_hoist = 0;
static u64 s_fmh_fire_groups = 0;
static u64 s_fmh_fire_fast = 0;
static u64 s_fmh_fire_slow = 0;

static constexpr u32 MELEE_INPUT_STATUS_PC = 0x8037699c;
static constexpr u32 MELEE_STATUS_FN_PC = 0x80339b4c;
static constexpr u32 MELEE_SERVICE_POLL_PC = 0x800195d0;

static inline u32 DecodeMtsprIndex(UGeckoInstruction inst) {
  return ((inst.hex >> 16) & 0x1f) | (((inst.hex >> 11) & 0x1f) << 5);
}
static inline u32 DecodeMfsprIndex(UGeckoInstruction inst) {
  return DecodeMtsprIndex(inst);
}
static inline bool IsDirectBranchLinkTo(UGeckoInstruction, u32, u32) { return false; }
static inline std::optional<OsInterruptInlineTarget> GetDirectBranchOsInterruptTarget(
    UGeckoInstruction, u32) {
  return std::nullopt;
}

${disableBlock}
${emitterBody}
${blockBodyFn}

static void DumpHex(const char* tag, const std::vector<u8>& mod) {
  std::printf("%s:", tag);
  for (u8 b : mod) std::printf("%02x", b);
  std::printf("\n");
}

static WasmStateLayout MakeWiiLayout() {
  WasmStateLayout l{};
  l.gpr_offset = 0x0000;
  l.ps_offset = 0x0100;
  l.cr_offset = 0x0300;
  l.npc_offset = 0x0344;
  l.msr_offset = 0x0348;
  l.fpscr_offset = 0x034c;
  l.xer_ca_offset = 0x0350;
  l.xer_stringctrl_offset = 0x0354;
  l.xer_so_ov_offset = 0x0358;
  l.exceptions_offset = 0x035c;
  l.downcount_offset = 0x0360;
  l.feature_flags_offset = 0x0364;
  l.pagetable_update_pending_offset = 0x0368;
  l.dcache_enabled_offset = 0x036c;
  l.gather_pipe_ptr_offset = 0x0370;
  l.gather_pipe_base_ptr_offset = 0x0374;
  l.spr_offset = 0x0400;
  l.ram_base = 0x10000;
  l.ram_size_real = 0x10000;
  l.exram_base = 0x20000;
  l.exram_size_real = 0x10000;
  l.l1_base = 0x30000;
  l.l1_size = 0x4000;
  l.dequantize_table_base = 0x2000;
  l.quantize_table_base = 0x2100;
  return l;
}

static GekkoOPInfo kIntOp{"int", 0, 1};
static GekkoOPInfo kFpOp{"fp", FL_USE_FPU, 1};
static GekkoOPInfo kFpLsOp{"fpls", FL_USE_FPU | FL_LOADSTORE, 1};

static PPCAnalyst::CodeOp MakeOp(u32 hex, u32 addr, const GekkoOPInfo* info,
                                 BitSet32 in = {}, BitSet32 out = {}, bool end = false) {
  PPCAnalyst::CodeOp op{};
  op.inst.hex = hex;
  op.opinfo = info;
  op.address = addr;
  op.regsIn = in;
  op.regsOut = out;
  op.canEndBlock = end;
  return op;
}

int main() {
  // Enable ALL optimizations (including compact CR, FP guard elision, FP address reuse, SIMD128).
  s_dolphin_web_disable_mask.store(0);
  const WasmStateLayout layout = MakeWiiLayout();

  // Export host s_crTable low-32 address and 16 u64 entries so JS maps it into linear memory @ 0x3000.
  const u32 cr_table_u32 =
      static_cast<u32>(reinterpret_cast<std::uintptr_t>(PowerPC::ConditionRegister::s_crTable.data()));
  std::printf("CR_TABLE_ADDR:%08x\n", cr_table_u32);
  std::printf("CR_TABLE_DATA:");
  for (u64 entry : PowerPC::ConditionRegister::s_crTable)
  {
    for (int b = 0; b < 8; ++b)
      std::printf("%02x", static_cast<unsigned>((entry >> (b * 8)) & 0xffu));
  }
  std::printf("\n");

  // 1) SIMD128 lfd / stfd + paired psq_l / psq_st (both !s_fpr_rc.active single-op & s_fpr_rc.active multi-op,
  //    plus ExtractWasmBlockInstructions(0x08) & ScanWasmBody(0xfd) template roundtrip).
  {
    const u32 lfd_f1_0_r3   = (50u << 26) | (1u << 21) | (3u << 16) | 0u;
    const u32 stfd_f1_0_r4  = (54u << 26) | (1u << 21) | (4u << 16) | 0u;
    const u32 psq_l_f2_0_r5 = (56u << 26) | (2u << 21) | (5u << 16) | 0u;  // W=0, I=0
    const u32 psq_st_f2_0_r6 = (60u << 26) | (2u << 21) | (6u << 16) | 0u; // W=0, I=0
    const u32 psq_lu_f3_8_r5 = (57u << 26) | (3u << 21) | (5u << 16) | 8u; // W=0, I=0, update
    const u32 psq_stu_f3_8_r6 = (61u << 26) | (3u << 21) | (6u << 16) | 8u;

    // 1a: Multi-FP block (s_fpr_rc.active == true -> uses 0x08 locals header & WASM_SIMD_SCRATCH_LOCAL)
    std::vector<PPCAnalyst::CodeOp> multi_ops = {
      MakeOp(lfd_f1_0_r3,     0x80010000u, &kFpLsOp, BitSet32{3}, {}),
      MakeOp(stfd_f1_0_r4,    0x80010004u, &kFpLsOp, BitSet32{4}, {}),
      MakeOp(psq_l_f2_0_r5,   0x80010008u, &kFpLsOp, BitSet32{5}, {}),
      MakeOp(psq_st_f2_0_r6,  0x8001000cu, &kFpLsOp, BitSet32{6}, {}),
      MakeOp(psq_lu_f3_8_r5,  0x80010010u, &kFpLsOp, BitSet32{5}, BitSet32{5}),
      MakeOp(psq_stu_f3_8_r6, 0x80010014u, &kFpLsOp, BitSet32{6}, BitSet32{6}),
    };
    auto multi_mod = BuildWasmCachedInterpreterBlock(multi_ops, layout, 0x80010018u, true, false, false);
    if (multi_mod.empty()) return 31;
    // Verify ExtractWasmBlockInstructions accepts 0x08 header and ScanWasmBody accepts 0xfd SIMD128 ops.
    std::vector<u8> extracted;
    if (!ExtractWasmBlockInstructions(multi_mod, &extracted)) return 32;
    std::vector<u8> single_extracted;
    std::vector<PPCAnalyst::CodeOp> tmpl_ops = {
      MakeOp(lfd_f1_0_r3, 0x80010000u, &kFpLsOp, BitSet32{3}, {}),
      MakeOp(psq_l_f2_0_r5, 0x80010004u, &kFpLsOp, BitSet32{5}, {}),
    };
    auto tmpl_mod = BuildWasmCachedInterpreterBlock(tmpl_ops, layout, 0x80010008u, true, false, false);
    if (tmpl_mod.empty() || !ExtractWasmBlockInstructions(tmpl_mod, &single_extracted)) return 32;
    WasmBodyTemplate tmpl;
    if (!ScanWasmBody(single_extracted, nullptr, &tmpl) || tmpl.count == 0) return 33;
    DumpHex("SIMD_MULTI", multi_mod);

    // 1b: Single-FP psq_l & psq_st (!s_fpr_rc.active -> uses v128.store / v128.load directly without v128 local)
    std::vector<PPCAnalyst::CodeOp> single_ld = {
      MakeOp(psq_l_f2_0_r5, 0x80010100u, &kFpLsOp, BitSet32{5}, {}),
    };
    std::vector<PPCAnalyst::CodeOp> single_st = {
      MakeOp(psq_st_f2_0_r6, 0x80010104u, &kFpLsOp, BitSet32{6}, {}),
    };
    auto sld_mod = BuildWasmCachedInterpreterBlock(single_ld, layout, 0x80010108u, true, false, false);
    auto sst_mod = BuildWasmCachedInterpreterBlock(single_st, layout, 0x80010108u, true, false, false);
    if (sld_mod.empty() || sst_mod.empty()) return 34;
    DumpHex("SIMD_SINGLE_PSQL", sld_mod);
    DumpHex("SIMD_SINGLE_PSQST", sst_mod);
  }

  // 2) CFG block-0 fp_known_set dominance + MSR.FP=0 immediate trap flushing dirty GPR
  {
    WasmCfgRegionPlan cfg{};
    cfg.has_cycle = false;
    cfg.needs_dispatch_table = false;
    cfg.perfmon_off = true;
    WasmCfgBlock b0{};
    b0.start_pc = 0x80011000u;
    b0.term_kind = WasmCfgBlock::TermKind::Fallthrough;
    b0.fall_idx = 1;
    b0.fall_pc = 0x80011008u;
    b0.cycles = 2;
    // addi r3, r3, 42
    b0.ops.push_back(MakeOp((14u << 26) | (3u << 21) | (3u << 16) | 42u, 0x80011000u, &kIntOp, BitSet32{3}, BitSet32{3}));
    // ps_add f1, f1, f2
    b0.ops.push_back(MakeOp((4u << 26) | (1u << 21) | (1u << 16) | (2u << 11) | (21u << 1), 0x80011004u, &kFpOp));

    WasmCfgBlock b1{};
    b1.start_pc = 0x80011008u;
    b1.term_kind = WasmCfgBlock::TermKind::B;
    b1.taken_idx = -1;
    b1.taken_pc = 0x80011020u;
    b1.cycles = 2;
    // ps_mul f3, f1, f2 (SUBOP5=25, FC=2 -> bits 6..10)
    b1.ops.push_back(MakeOp((4u << 26) | (3u << 21) | (1u << 16) | (2u << 6) | (25u << 1), 0x80011008u, &kFpOp));
    b1.ops.push_back(MakeOp(0x48000014u, 0x8001100cu, &kIntOp, {}, {}, true));

    cfg.blocks.push_back(std::move(b0));
    cfg.blocks.push_back(std::move(b1));
    auto mod_elided = BuildWasmCfgRegionModule(cfg, layout);
    s_dolphin_web_disable_mask.store(DOLPHIN_WEB_DISABLE_WASM_FP_GUARD_ELISION);
    auto mod_full = BuildWasmCfgRegionModule(cfg, layout);
    s_dolphin_web_disable_mask.store(0);
    if (mod_elided.empty() || mod_full.empty()) return 35;
    if (mod_elided.size() >= mod_full.size()) return 36;  // elision must shrink emitted bytecode
    DumpHex("FP_GUARD_ELIDE", mod_elided);
  }

  // 3) Wave 4B True Branch-Only Compare Fusion + Dead Compare/Rc=1 Skip + Intervening ALU preservation:
  //    Diamond CFG:
  //      b0: cmpwi cr0, r3, 99 (DEAD pure cmp -> skipped!)
  //          add. r4, r3, r5   (DEAD Rc=1 CR0 -> ALU kept, CR0 skipped!)
  //          cmpwi cr0, r4, 10 (FUSED branch-only compare into local 7!)
  //          addi r6, r4, 1    (intervening non-CR op!)
  //          blt b1 else b2    (both forward internal edges where cr0 is dead!)
  //      b1: addi r7, r0, 111; cmpwi cr0, r6, 0; b exit(0x80012100)
  //      b2: addi r7, r0, 222; cmpwi cr0, r6, 0; b exit(0x80012200)
  {
    WasmCfgRegionPlan cfg{};
    cfg.has_cycle = false;
    cfg.needs_dispatch_table = false;
    cfg.perfmon_off = true;
    WasmCfgBlock b0{};
    b0.start_pc = 0x80012000u;
    b0.term_kind = WasmCfgBlock::TermKind::Bc;
    b0.taken_idx = 1;
    b0.taken_pc = 0x80012020u;
    b0.fall_idx = 2;
    b0.fall_pc = 0x80012030u;
    b0.cycles = 5;
    // cmpwi cr0, r3, 99
    b0.ops.push_back(MakeOp((11u << 26) | (3u << 16) | 99u, 0x80012000u, &kIntOp, BitSet32{3}, {}));
    // add. r4, r3, r5: (31<<26)|(4<<21)|(3<<16)|(5<<11)|(266<<1)|1
    b0.ops.push_back(MakeOp((31u << 26) | (4u << 21) | (3u << 16) | (5u << 11) | (266u << 1) | 1u,
                            0x80012004u, &kIntOp, BitSet32{3, 5}, BitSet32{4}));
    // cmpwi cr0, r4, 10
    b0.ops.push_back(MakeOp((11u << 26) | (4u << 16) | 10u, 0x80012008u, &kIntOp, BitSet32{4}, {}));
    // addi r6, r4, 1
    b0.ops.push_back(MakeOp((14u << 26) | (6u << 21) | (4u << 16) | 1u, 0x8001200cu, &kIntOp, BitSet32{4}, BitSet32{6}));
    // blt cr0, +0x10 (BO=12, BI=0 LT)
    b0.ops.push_back(MakeOp((16u << 26) | (12u << 21) | (0u << 16) | 0x10u, 0x80012010u, &kIntOp, {}, {}, true));

    WasmCfgBlock b1{};
    b1.start_pc = 0x80012020u;
    b1.term_kind = WasmCfgBlock::TermKind::B;
    b1.taken_idx = -1;
    b1.taken_pc = 0x80012100u;
    b1.cycles = 3;
    b1.ops.push_back(MakeOp((14u << 26) | (7u << 21) | (0u << 16) | 111u, 0x80012020u, &kIntOp, {}, BitSet32{7}));
    b1.ops.push_back(MakeOp((11u << 26) | (6u << 16) | 0u, 0x80012024u, &kIntOp, BitSet32{6}, {}));
    b1.ops.push_back(MakeOp(0x480000d8u, 0x80012028u, &kIntOp, {}, {}, true));

    WasmCfgBlock b2{};
    b2.start_pc = 0x80012030u;
    b2.term_kind = WasmCfgBlock::TermKind::B;
    b2.taken_idx = -1;
    b2.taken_pc = 0x80012200u;
    b2.cycles = 3;
    b2.ops.push_back(MakeOp((14u << 26) | (7u << 21) | (0u << 16) | 222u, 0x80012030u, &kIntOp, {}, BitSet32{7}));
    b2.ops.push_back(MakeOp((11u << 26) | (6u << 16) | 0u, 0x80012034u, &kIntOp, BitSet32{6}, {}));
    b2.ops.push_back(MakeOp(0x480001c8u, 0x80012038u, &kIntOp, {}, {}, true));

    cfg.blocks.push_back(std::move(b0));
    cfg.blocks.push_back(std::move(b1));
    cfg.blocks.push_back(std::move(b2));
    auto mod = BuildWasmCfgRegionModule(cfg, layout);
    if (mod.empty()) return 37;
    DumpHex("CFG_FUSED_CMP", mod);
  }

  // 4) Self-loop deferred CR + WASM_XER_SO_LOCAL + downcount exit materialization (with allow_interpret_fallback=true!)
  {
    std::vector<PPCAnalyst::CodeOp> ops = {
      // addi r3, r3, 1
      MakeOp((14u << 26) | (3u << 21) | (3u << 16) | 1u, 0x80013000u, &kIntOp, BitSet32{3}, BitSet32{3}),
      // cmpwi cr0, r3, 5
      MakeOp((11u << 26) | (3u << 16) | 5u, 0x80013004u, &kIntOp, BitSet32{3}, {}),
      // addi r4, r4, 10 (intervening non-CR op between cmpwi and blt!)
      MakeOp((14u << 26) | (4u << 21) | (4u << 16) | 10u, 0x80013008u, &kIntOp, BitSet32{4}, BitSet32{4}),
      // blt cr0, -12 (0x80013000): BO=12, BI=0, BD=-3 -> (16<<26)|(12<<21)|((-12)&0xfffc)
      MakeOp((16u << 26) | (12u << 21) | (static_cast<u32>(-12) & 0xfffcu), 0x8001300cu, &kIntOp, {}, {}, true),
    };
    auto mod = BuildWasmCachedInterpreterBlock(ops, layout, 0x80013010u, false, true, false);
    if (mod.empty()) return 38;
    DumpHex("SELF_LOOP_DEFER_CR", mod);
  }

  // 5) Large (>36 ops: 44 ops!) pure self-loop with paired-single psq_l/ps_madd/psq_st + bdnz + allow_interpret_fallback=true
  //    Verifies IsPureSelfLoopBlock >36 cap, WASM_CTR_LOCAL caching, and hoisted MSR/HID2/GQR0 locals.
  {
    std::vector<PPCAnalyst::CodeOp> ops;
    u32 pc = 0x80014000u;
    // 10 iterations of: psq_l f1, 0(r3); ps_add f1, f1, f2; psq_st f1, 0(r4); addi r3, r3, 8 (40 ops)
    // + 3 nops (ori r0,r0,0) + bdnz 0x80014000 = 44 ops total (> old 36-op cap!)
    for (u32 k = 0; k < 10; ++k) {
      const u32 disp = (k * 8u) & 0xfffu;
      ops.push_back(MakeOp((56u << 26) | (1u << 21) | (3u << 16) | disp, pc, &kFpLsOp, BitSet32{3}, {})); pc += 4;
      ops.push_back(MakeOp((4u << 26) | (1u << 21) | (1u << 16) | (2u << 11) | (21u << 1), pc, &kFpOp)); pc += 4;
      ops.push_back(MakeOp((60u << 26) | (1u << 21) | (4u << 16) | disp, pc, &kFpLsOp, BitSet32{4}, {})); pc += 4;
      ops.push_back(MakeOp((24u << 26), pc, &kIntOp)); pc += 4; // nop
    }
    ops.push_back(MakeOp((14u << 26) | (3u << 21) | (3u << 16) | 80u, pc, &kIntOp, BitSet32{3}, BitSet32{3})); pc += 4;
    ops.push_back(MakeOp((14u << 26) | (4u << 21) | (4u << 16) | 80u, pc, &kIntOp, BitSet32{4}, BitSet32{4})); pc += 4;
    ops.push_back(MakeOp((24u << 26), pc, &kIntOp)); pc += 4;
    // bdnz 0x80014000 (BO=16, BI=0, BD=(0x80014000 - pc))
    const u32 rel = static_cast<u32>(0x80014000u - pc) & 0xfffcu;
    ops.push_back(MakeOp((16u << 26) | (16u << 21) | rel, pc, &kIntOp, {}, {}, true));
    if (!IsPureSelfLoopBlock(ops, false)) return 39;
    auto mod = BuildWasmCachedInterpreterBlock(ops, layout, pc + 4, false, true, false);
    if (mod.empty()) return 40;
    DumpHex("LARGE_SELF_LOOP_PSQ", mod);
  }

  // 6) Regression reproducer A: self-loop deferred CR + CTR-decrementing conditional branch (bdnzf cr0.eq)
  //    Previously std::exchange(s_wasm_cr_field, std::nullopt) cleared s_wasm_cr_field before
  //    EmitBcCondition -> EmitCrBit read STALE cr.fields[0] from memory while cmpwi deferred the write!
  {
    std::vector<PPCAnalyst::CodeOp> ops = {
      // addi r3, r3, 1
      MakeOp((14u << 26) | (3u << 21) | (3u << 16) | 1u, 0x80015000u, &kIntOp, BitSet32{3}, BitSet32{3}),
      // cmpwi cr0, r3, 3
      MakeOp((11u << 26) | (3u << 16) | 3u, 0x80015004u, &kIntOp, BitSet32{3}, {}),
      // bdnzf cr0.eq, -8 (0x80015000): BO=0 (dec CTR, branch if CTR!=0 && CR[BI]==0), BI=2 (cr0.eq)
      MakeOp((16u << 26) | (0u << 21) | (2u << 16) | (static_cast<u32>(-8) & 0xfffcu), 0x80015008u, &kIntOp, {}, {}, true),
    };
    auto mod = BuildWasmCachedInterpreterBlock(ops, layout, 0x8001500cu, false, true, false);
    if (mod.empty()) return 41;
    DumpHex("SELF_LOOP_BDNZF_DEFER_CR", mod);
  }

  // 7) Regression reproducer B: CFG backward CR liveness across downstream back-edge cold exit!
  //    B0: cmpwi cr0, r3, 0; beq B1 else B2 (both B1 & B2 forward internal)
  //    B1: addi r4, r4, 1; b B0 (BACK-EDGE! exits on downcount<=0 WITHOUT rewriting cr0!)
  //    B2: cmpwi cr0, r5, 0; b exit(0x80016200)
  //    When B1 exits on downcount<=0, ppc_state.cr.fields[0] MUST contain B0's CR_EQ (not stale CR_GT)!
  {
    WasmCfgRegionPlan cfg{};
    cfg.has_cycle = true;
    cfg.needs_dispatch_table = false;
    cfg.perfmon_off = true;

    WasmCfgBlock b0{};
    b0.start_pc = 0x80016000u;
    b0.term_kind = WasmCfgBlock::TermKind::Bc;
    b0.taken_idx = 1;
    b0.taken_pc = 0x80016010u;
    b0.fall_idx = 2;
    b0.fall_pc = 0x80016020u;
    b0.cycles = 2;
    // cmpwi cr0, r3, 0
    b0.ops.push_back(MakeOp((11u << 26) | (3u << 16) | 0u, 0x80016000u, &kIntOp, BitSet32{3}, {}));
    // beq cr0, +0x0c (BO=12, BI=2 EQ)
    b0.ops.push_back(MakeOp((16u << 26) | (12u << 21) | (2u << 16) | 0x0cu, 0x80016004u, &kIntOp, {}, {}, true));

    WasmCfgBlock b1{};
    b1.start_pc = 0x80016010u;
    b1.term_kind = WasmCfgBlock::TermKind::B;
    b1.taken_idx = 0;  // back-edge to b0!
    b1.taken_pc = 0x80016000u;
    b1.cycles = 2;
    b1.ops.push_back(MakeOp((14u << 26) | (4u << 21) | (4u << 16) | 1u, 0x80016010u, &kIntOp, BitSet32{4}, BitSet32{4}));
    b1.ops.push_back(MakeOp(0x4bffffecu, 0x80016014u, &kIntOp, {}, {}, true));

    WasmCfgBlock b2{};
    b2.start_pc = 0x80016020u;
    b2.term_kind = WasmCfgBlock::TermKind::B;
    b2.taken_idx = -1;
    b2.taken_pc = 0x80016200u;
    b2.cycles = 2;
    b2.ops.push_back(MakeOp((11u << 26) | (5u << 16) | 0u, 0x80016020u, &kIntOp, BitSet32{5}, {}));
    b2.ops.push_back(MakeOp(0x480001dcu, 0x80016024u, &kIntOp, {}, {}, true));

    cfg.blocks.push_back(std::move(b0));
    cfg.blocks.push_back(std::move(b1));
    cfg.blocks.push_back(std::move(b2));
    auto mod = BuildWasmCfgRegionModule(cfg, layout);
    if (mod.empty()) return 42;
    DumpHex("CFG_BACKEDGE_EXIT_CR_LIVE", mod);
  }

  // 8) Direct WASM-to-WASM return_call_indirect fast chaining:
  //    Block A (0x80001000): addi r3, r3, 1; b 0x80002000 (internal_downcount=3)
  //    Block B (0x80002000): addi r4, r4, 10; b 0x80001000 (internal_downcount=3)
  //    Block C (0x80003000): lfs f0, 0(r5); b 0x80001000 (traps when MSR.FP=0)
  //    Block W (0x80004000): fallthrough write_npc=0xffffffff (wild npc vs empty slot guard)
  //    Also verifies ScanWasmBody accepts 0x13 (return_call_indirect) for both hints & templating!
  {
    WasmStateLayout fc_layout = layout;
    fc_layout.pc_offset = 0x0340;
    fc_layout.fast_chain_slots_addr = 0x40000;   // 64 KiB table in linear memory
    fc_layout.fast_chain_budget_addr = 0x3f000;  // u32 hop_budget in linear memory

    std::vector<PPCAnalyst::CodeOp> opsA = {
      MakeOp((14u << 26) | (3u << 21) | (3u << 16) | 1u, 0x80001000u, &kIntOp, BitSet32{3}, BitSet32{3}),
      MakeOp((18u << 26) | (0x0ffcu & 0x03fffffcu), 0x80001004u, &kIntOp, {}, {}, true), // b +0xffc -> 0x80002000
    };
    std::vector<PPCAnalyst::CodeOp> opsB = {
      MakeOp((14u << 26) | (4u << 21) | (4u << 16) | 10u, 0x80002000u, &kIntOp, BitSet32{4}, BitSet32{4}),
      MakeOp((18u << 26) | (static_cast<u32>(-0x1004) & 0x03fffffcu), 0x80002004u, &kIntOp, {}, {}, true), // b -0x1004 -> 0x80001000
    };
    std::vector<PPCAnalyst::CodeOp> opsC = {
      // lfs f0, 0(r5) -> OPCD=48, RD=0, RA=5, SIMM=0
      MakeOp((48u << 26) | (0u << 21) | (5u << 16) | 0u, 0x80003000u, &kFpLsOp, BitSet32{5}, {}),
      MakeOp((18u << 26) | (static_cast<u32>(-0x2004) & 0x03fffffcu), 0x80003004u, &kIntOp, {}, {}, true),
    };
    std::vector<PPCAnalyst::CodeOp> opsW = {
      MakeOp((14u << 26) | (3u << 21) | (3u << 16) | 7u, 0x80004000u, &kIntOp, BitSet32{3}, BitSet32{3}),
    };
    auto modA = BuildWasmCachedInterpreterBlock(opsA, fc_layout, 0x80001008u, false, false, false, 3);
    auto modB = BuildWasmCachedInterpreterBlock(opsB, fc_layout, 0x80002008u, false, false, false, 3);
    auto modC = BuildWasmCachedInterpreterBlock(opsC, fc_layout, 0x80003008u, false, false, false, 2);
    auto modW = BuildWasmCachedInterpreterBlock(opsW, fc_layout, 0xffffffffu, true, false, false, 1);
    if (modA.empty() || modB.empty() || modC.empty() || modW.empty()) return 43;
    std::vector<u8> extA;
    if (!ExtractWasmBlockInstructions(modA, &extA)) return 44;
    WasmBodyTemplate tmplA;
    if (!ScanWasmBody(extA, nullptr, &tmplA)) return 45;
    // Only addi immediate (1) and branch target (0x80002000) should be lifted; fast-chain memarg offsets must lift 0 literals!
    if (tmplA.count != 2 || tmplA.words[0] != 1u || tmplA.words[1] != 0x80002000u) return 46;
    DumpHex("FAST_CHAIN_A", modA);
    DumpHex("FAST_CHAIN_B", modB);
    DumpHex("FAST_CHAIN_C", modC);
    DumpHex("FAST_CHAIN_W", modW);
  }

  // 9) Full v128 (f64x2) FPR register cache + vectorized paired-single arithmetic & quantized psq_l:
  //    Tests ps_add, ps_sub, ps_mul, ps_madd, ps_msub, ps_nmadd, ps_nmsub, ps_muls0/1, ps_madds0/1,
  //    ps_sum0/1 (incl. FD==FC aliasing), ps_merge00/01/10/11, ps_mr/neg/abs/nabs (bit-exact sNaN/qNaN),
  //    ps_div, ps_res, ps_rsqrte, ps_sel (-0.0 & NaN), lfd preserving PS1, and paired quantized psq_l (S16/U16/S8/U8).
  {
    auto ps5 = [](u32 fd, u32 fa, u32 fb, u32 fc, u32 sub5) -> u32 {
      return (4u << 26) | (fd << 21) | (fa << 16) | (fb << 11) | (fc << 6) | (sub5 << 1);
    };
    auto ps10 = [](u32 fd, u32 fa, u32 fb, u32 sub10) -> u32 {
      return (4u << 26) | (fd << 21) | (fa << 16) | (fb << 11) | (sub10 << 1);
    };
    std::vector<PPCAnalyst::CodeOp> ps_ops = {
      MakeOp(ps5(3, 1, 2, 0, 21), 0x80020000u, &kFpOp),  // ps_add f3, f1, f2
      MakeOp(ps5(4, 1, 2, 0, 20), 0x80020004u, &kFpOp),  // ps_sub f4, f1, f2
      MakeOp(ps5(5, 1, 0, 2, 25), 0x80020008u, &kFpOp),  // ps_mul f5, f1, f2
      MakeOp(ps5(6, 1, 3, 2, 29), 0x8002000cu, &kFpOp),  // ps_madd f6, f1, f2, f3  (f1*f2 + f3)
      MakeOp(ps5(7, 1, 3, 2, 28), 0x80020010u, &kFpOp),  // ps_msub f7, f1, f2, f3  (f1*f2 - f3)
      MakeOp(ps5(8, 1, 3, 2, 31), 0x80020014u, &kFpOp),  // ps_nmadd f8, f1, f2, f3 (-(f1*f2 + f3))
      MakeOp(ps5(9, 1, 3, 2, 30), 0x80020018u, &kFpOp),  // ps_nmsub f9, f1, f2, f3 (-(f1*f2 - f3))
      MakeOp(ps5(10, 1, 0, 2, 12), 0x8002001cu, &kFpOp), // ps_muls0 f10, f1, f2
      MakeOp(ps5(11, 1, 0, 2, 13), 0x80020020u, &kFpOp), // ps_muls1 f11, f1, f2
      // Aliasing test: FD == FC in ps_madds0 and ps_sum0!
      MakeOp(ps5(12, 1, 3, 12, 14), 0x80020024u, &kFpOp), // ps_madds0 f12, f1, f12, f3
      MakeOp(ps5(13, 1, 3, 2, 15), 0x80020028u, &kFpOp),  // ps_madds1 f13, f1, f2, f3
      MakeOp(ps5(14, 1, 2, 14, 10), 0x8002002cu, &kFpOp), // ps_sum0 f14, f1, f14, f2
      MakeOp(ps5(15, 1, 2, 14, 11), 0x80020030u, &kFpOp), // ps_sum1 f15, f1, f14, f2
      MakeOp(ps10(16, 1, 2, 528), 0x80020034u, &kFpOp),   // ps_merge00 f16, f1, f2
      MakeOp(ps10(17, 1, 2, 560), 0x80020038u, &kFpOp),   // ps_merge01 f17, f1, f2
      MakeOp(ps10(18, 1, 2, 592), 0x8002003cu, &kFpOp),   // ps_merge10 f18, f1, f2
      MakeOp(ps10(19, 1, 2, 624), 0x80020040u, &kFpOp),   // ps_merge11 f19, f1, f2
      MakeOp(ps10(20, 0, 25, 72), 0x80020044u, &kFpOp),   // ps_mr f20, f25 (sNaN/qNaN)
      MakeOp(ps10(21, 0, 25, 40), 0x80020048u, &kFpOp),   // ps_neg f21, f25
      MakeOp(ps10(22, 0, 25, 264), 0x8002004cu, &kFpOp),  // ps_abs f22, f25
      MakeOp(ps10(23, 0, 25, 136), 0x80020050u, &kFpOp),  // ps_nabs f23, f25
      MakeOp(ps5(24, 1, 2, 0, 18), 0x80020054u, &kFpOp),  // ps_div f24, f1, f2
      MakeOp(ps5(26, 0, 2, 0, 24), 0x80020058u, &kFpOp),  // ps_res f26, f2
      MakeOp(ps5(27, 0, 28, 0, 26), 0x8002005cu, &kFpOp), // ps_rsqrte f27, f28
      MakeOp(ps5(29, 30, 2, 1, 23), 0x80020060u, &kFpOp), // ps_sel f29, f30, f1, f2
      // lfd f31, 0(r3) must overwrite PS0 and preserve PS1 (even when cached in v128!)
      MakeOp((50u << 26) | (31u << 21) | (3u << 16) | 0u, 0x80020064u, &kFpLsOp, BitSet32{3}, {}),
    };
    auto ps_body = BuildWasmCachedInterpreterBlockBody(ps_ops, layout, 0x80020068u, true, false, false);
    if (ps_body.empty()) return 47;
    std::vector<u32> ps_hints;
    if (!ScanWasmBody(ps_body, &ps_hints)) return 49;  // ScanWasmBody accepts every emitted SIMD128 op!
    auto ps_mod = WrapWasmBlockModule(ps_body);
    std::vector<u8> ps_ext;
    if (!ExtractWasmBlockInstructions(ps_mod, &ps_ext)) return 48;
    DumpHex("SIMD_PS_ARITH_ALL", ps_mod);

    // Paired quantized loads (S16 via GQR1, U16 via GQR2, S8 via GQR3, U8 via GQR4)
    std::vector<PPCAnalyst::CodeOp> q_ops = {
      MakeOp((56u << 26) | (1u << 21) | (3u << 16) | (1u << 12) | 0u, 0x80021000u, &kFpLsOp, BitSet32{3}, {}), // psq_l f1, 0(r3), 0, 1
      MakeOp((56u << 26) | (2u << 21) | (3u << 16) | (2u << 12) | 4u, 0x80021004u, &kFpLsOp, BitSet32{3}, {}), // psq_l f2, 4(r3), 0, 2
      MakeOp((56u << 26) | (3u << 21) | (3u << 16) | (3u << 12) | 8u, 0x80021008u, &kFpLsOp, BitSet32{3}, {}), // psq_l f3, 8(r3), 0, 3
      MakeOp((56u << 26) | (4u << 21) | (3u << 16) | (4u << 12) | 12u, 0x8002100cu, &kFpLsOp, BitSet32{3}, {}), // psq_l f4, 12(r3), 0, 4
    };
    auto q_body = BuildWasmCachedInterpreterBlockBody(q_ops, layout, 0x80021010u, true, false, false);
    if (q_body.empty()) return 50;
    std::vector<u32> q_hints;
    if (!ScanWasmBody(q_body, &q_hints)) return 51;
    auto q_mod = WrapWasmBlockModule(q_body);
    DumpHex("SIMD_PSQ_QUANT_LOAD", q_mod);
  }

  // 10a. EmitPsqGenericQuantized + SIMD128 paired quantized psq_st (S16, U16, S8, U8, clamp/NaN/Inf, update)
  {
    std::vector<PPCAnalyst::CodeOp> qs_ops = {
      MakeOp((60u << 26) | (1u << 21) | (3u << 16) | (1u << 12) | 0u, 0x80022000u, &kFpLsOp, BitSet32{3}, {}), // psq_st f1, 0(r3), 0, 1 (S16)
      MakeOp((60u << 26) | (2u << 21) | (3u << 16) | (2u << 12) | 4u, 0x80022004u, &kFpLsOp, BitSet32{3}, {}), // psq_st f2, 4(r3), 0, 2 (U16)
      MakeOp((60u << 26) | (3u << 21) | (3u << 16) | (3u << 12) | 8u, 0x80022008u, &kFpLsOp, BitSet32{3}, {}), // psq_st f3, 8(r3), 0, 3 (S8)
      MakeOp((61u << 26) | (4u << 21) | (3u << 16) | (4u << 12) | 12u, 0x8002200cu, &kFpLsOp, BitSet32{3}, BitSet32{3}), // psq_stu f4, 12(r3), 0, 4 (U8 + update)
    };
    auto qs_body = BuildWasmCachedInterpreterBlockBody(qs_ops, layout, 0x80022010u, true, false, false);
    if (qs_body.empty()) return 52;
    std::vector<u32> qs_hints;
    if (!ScanWasmBody(qs_body, &qs_hints)) return 53;
    auto qs_mod = WrapWasmBlockModule(qs_body);
    std::vector<u8> qs_ext;
    if (!ExtractWasmBlockInstructions(qs_mod, &qs_ext) || qs_ext.empty()) return 54;
    DumpHex("SIMD_PSQ_QUANT_STORE", qs_mod);
  }

  // 10b. Pre-loop MSR.FP trap hoist in self_loop starting with specialized FPU op 0
  {
    auto ps5 = [](u32 fd, u32 fa, u32 fb, u32 fc, u32 sub5) -> u32 {
      return (4u << 26) | (fd << 21) | (fa << 16) | (fb << 11) | (fc << 6) | (sub5 << 1);
    };
    std::vector<PPCAnalyst::CodeOp> fp_loop = {
      MakeOp(ps5(1, 1, 2, 0, 21), 0x80023000u, &kFpOp),  // ps_add f1, f1, f2 (op 0!)
      MakeOp((14u << 26) | (3u << 21) | (3u << 16) | 1u, 0x80023004u, &kIntOp, BitSet32{3}, BitSet32{3}), // addi r3, r3, 1
      MakeOp((16u << 26) | (16u << 21) | (0u << 16) | (0xfff8u & 0xfffcu), 0x80023008u, &kIntOp, {}, {}, true), // bdnz -8
    };
    auto fpl_mod = BuildWasmCachedInterpreterBlock(fp_loop, layout, 0x8002300cu, false, true, false);
    if (fpl_mod.empty()) return 56;
    DumpHex("PRELOOP_FP_HOIST", fpl_mod);
  }

  // 10c. 64-bit i64.add carry ops (addc, adde with RD==RA, subfc, subfe) + s_xer_ca_rc in cyclic CFG loop
  {
    auto x31 = [](u32 rd, u32 ra, u32 rb, u32 sub10, u32 rc = 0) -> u32 {
      return (31u << 26) | (rd << 21) | (ra << 16) | (rb << 11) | (sub10 << 1) | rc;
    };
    WasmCfgRegionPlan cplan;
    cplan.has_cycle = true;
    cplan.needs_dispatch_table = true;
    cplan.perfmon_off = true;
    // B0: addc r3, r3, r4; adde r5, r5, r6 (RD==RA!); bdnz B0 (back-edge) else B1
    WasmCfgBlock b0;
    b0.start_pc = 0x80024000u;
    b0.ops = {
      MakeOp(x31(3, 3, 4, 10), 0x80024000u, &kIntOp, BitSet32{3, 4}, BitSet32{3}),  // addc r3, r3, r4
      MakeOp(x31(5, 5, 6, 138), 0x80024004u, &kIntOp, BitSet32{5, 6}, BitSet32{5}), // adde r5, r5, r6 (RD==RA!)
      MakeOp((16u << 26) | (16u << 21) | (0u << 16) | (0xfff8u & 0xfffcu), 0x80024008u, &kIntOp, {}, {}, true), // bdnz B0
    };
    b0.cycles = 3;
    b0.term_kind = WasmCfgBlock::TermKind::Bc;
    b0.taken_idx = 0; b0.taken_pc = 0x80024000u;
    b0.fall_idx = 1;  b0.fall_pc = 0x8002400cu;
    // B1: subfc r7, r8, r9; subfe r10, r11, r12; b exit
    WasmCfgBlock b1;
    b1.start_pc = 0x8002400cu;
    b1.ops = {
      MakeOp(x31(7, 8, 9, 8), 0x8002400cu, &kIntOp, BitSet32{8, 9}, BitSet32{7}),     // subfc r7, r8, r9 (r9 - r8)
      MakeOp(x31(10, 11, 12, 136), 0x80024010u, &kIntOp, BitSet32{11, 12}, BitSet32{10}), // subfe r10, r11, r12 (~r11 + r12 + CA)
      MakeOp((18u << 26) | 4u, 0x80024014u, &kIntOp, {}, {}, true),
    };
    b1.cycles = 3;
    b1.term_kind = WasmCfgBlock::TermKind::B;
    b1.taken_idx = -1; b1.taken_pc = 0x80024018u;
    cplan.blocks = {b0, b1};
    auto cmod = BuildWasmCfgRegionModule(cplan, layout);
    if (cmod.empty()) return 57;
    DumpHex("CARRY_I64_LOOP", cmod);
  }

  // 11a. Cyclic CFG with inner local self-loop (B1->B1) + K=2 direct br_if outer back-edges (B2->B0, B2->B1; NO br_table!)
  {
    WasmCfgRegionPlan p2;
    p2.has_cycle = true;
    p2.needs_dispatch_table = true;
    p2.perfmon_off = true;
    // B0: r3 += 100; fallthrough -> B1
    WasmCfgBlock b0;
    b0.start_pc = 0x80025000u;
    b0.ops = {
      MakeOp((14u << 26) | (3u << 21) | (3u << 16) | 100u, 0x80025000u, &kIntOp, BitSet32{3}, BitSet32{3}),
    };
    b0.cycles = 1;
    b0.term_kind = WasmCfgBlock::TermKind::Fallthrough;
    b0.fall_idx = 1; b0.fall_pc = 0x80025004u;
    // B1 (inner self-loop!): r3 += 1; r4 -= 1; cmpwi r4, 0; bgt B1 (self!) else B2
    WasmCfgBlock b1;
    b1.start_pc = 0x80025004u;
    b1.ops = {
      MakeOp((14u << 26) | (3u << 21) | (3u << 16) | 1u, 0x80025004u, &kIntOp, BitSet32{3}, BitSet32{3}),
      MakeOp((14u << 26) | (4u << 21) | (4u << 16) | 0xffffu, 0x80025008u, &kIntOp, BitSet32{4}, BitSet32{4}),
      MakeOp((11u << 26) | (4u << 16) | 0u, 0x8002500cu, &kIntOp, BitSet32{4}, {}), // cmpwi cr0, r4, 0
      MakeOp((16u << 26) | (12u << 21) | (1u << 16) | (0xfff4u & 0xfffcu), 0x80025010u, &kIntOp, {}, {}, true), // bgt B1
    };
    b1.cycles = 4;
    b1.term_kind = WasmCfgBlock::TermKind::Bc;
    b1.taken_idx = 1; b1.taken_pc = 0x80025004u;
    b1.fall_idx = 2;  b1.fall_pc = 0x80025014u;
    // B2: r5 -= 1; cmpwi r5, 1; bgt B0 (outer back-edge to 0) else B3
    WasmCfgBlock b2;
    b2.start_pc = 0x80025014u;
    b2.ops = {
      MakeOp((14u << 26) | (5u << 21) | (5u << 16) | 0xffffu, 0x80025014u, &kIntOp, BitSet32{5}, BitSet32{5}),
      MakeOp((11u << 26) | (5u << 16) | 1u, 0x80025018u, &kIntOp, BitSet32{5}, {}), // cmpwi cr0, r5, 1
      MakeOp((16u << 26) | (12u << 21) | (1u << 16) | (0xffe8u & 0xfffcu), 0x8002501cu, &kIntOp, {}, {}, true), // bgt B0
    };
    b2.cycles = 3;
    b2.term_kind = WasmCfgBlock::TermKind::Bc;
    b2.taken_idx = 0; b2.taken_pc = 0x80025000u;
    b2.fall_idx = 3;  b2.fall_pc = 0x80025020u;
    // B3: if r5 == 1 -> r4 = 2; b B1 (outer back-edge to 1, giving K=2 targets [0, 1]!) else exit
    WasmCfgBlock b3;
    b3.start_pc = 0x80025020u;
    b3.ops = {
      MakeOp((14u << 26) | (4u << 21) | (0u << 16) | 2u, 0x80025020u, &kIntOp, {}, BitSet32{4}), // li r4, 2
      MakeOp((11u << 26) | (5u << 16) | 1u, 0x80025024u, &kIntOp, BitSet32{5}, {}), // cmpwi cr0, r5, 1
      MakeOp((16u << 26) | (12u << 21) | (2u << 16) | (0xffdcu & 0xfffcu), 0x80025028u, &kIntOp, {}, {}, true), // beq B1
    };
    b3.cycles = 3;
    b3.term_kind = WasmCfgBlock::TermKind::Bc;
    b3.taken_idx = 1; b3.taken_pc = 0x80025004u;
    b3.fall_idx = -1; b3.fall_pc = 0x8002502cu;
    p2.blocks = {b0, b1, b2, b3};
    auto m2 = BuildWasmCfgRegionModule(p2, layout);
    if (m2.empty()) return 58;
    DumpHex("CFG_SELF_AND_K2", m2);
  }

  // 11b. Cyclic CFG with K=5 compact br_table over 7 blocks (back-edge targets [0,1,2,3,4], non-headers [5,6])
  {
    WasmCfgRegionPlan p5;
    p5.has_cycle = true;
    p5.needs_dispatch_table = true;
    p5.perfmon_off = true;
    for (u32 bi = 0; bi < 6; ++bi)
    {
      WasmCfgBlock b;
      b.start_pc = 0x80026000u + bi * 8u;
      // r3 += (1 << bi)
      b.ops = {
        MakeOp((14u << 26) | (3u << 21) | (3u << 16) | (1u << bi), b.start_pc, &kIntOp, BitSet32{3}, BitSet32{3}),
        MakeOp((18u << 26) | (4u * (6u - bi)), b.start_pc + 4u, &kIntOp, {}, {}, true), // b B6 (forward)
      };
      b.cycles = 2;
      b.term_kind = WasmCfgBlock::TermKind::B;
      b.taken_idx = 6; b.taken_pc = 0x80026030u;
      p5.blocks.push_back(std::move(b));
    }
    // B6 dispatcher chain using r4 (countdown 4->3->2->1->0->exit) via extra helper blocks?
    // Even simpler: B0..B4 each add (1<<bi) and branch to B5 if r4==bi else fallthrough to bi+1;
    // B5 checks r4 and jumps back to B4/B3/B2/B1/B0 via 5 tail blocks? Let's make 6 blocks:
    // B0..B4: r3 += (1<<bi), r4 -= 1, cmpwi r4, 0, beq exit else fallthrough;
    // and B5..B9 each jump back to B0..B4 when r5 matches. Total 10 blocks, K=5 back targets [0,1,2,3,4]!
    p5.blocks.clear();
    for (u32 bi = 0; bi < 5; ++bi)
    {
      WasmCfgBlock b;
      b.start_pc = 0x80026000u + bi * 8u;
      b.ops = {
        MakeOp((14u << 26) | (3u << 21) | (3u << 16) | (1u << bi), b.start_pc, &kIntOp, BitSet32{3}, BitSet32{3}),
        MakeOp((18u << 26) | 4u, b.start_pc + 4u, &kIntOp, {}, {}, true),
      };
      b.cycles = 2;
      b.term_kind = WasmCfgBlock::TermKind::B;
      b.taken_idx = 5; b.taken_pc = 0x80026028u;
      p5.blocks.push_back(std::move(b));
    }
    // B5: r4 -= 1; cmpwi r4, 4; beq B4 else B6
    // B6: cmpwi r4, 3; beq B3 else B7
    // B7: cmpwi r4, 2; beq B2 else B8
    // B8: cmpwi r4, 1; beq B1 else B9
    // B9: cmpwi r4, 0; beq B0 else exit
    for (u32 k = 0; k < 5; ++k)
    {
      const u32 target = 4u - k;
      WasmCfgBlock b;
      b.start_pc = 0x80026028u + k * 12u;
      if (k == 0)
        b.ops.push_back(MakeOp((14u << 26) | (4u << 21) | (4u << 16) | 0xffffu, b.start_pc, &kIntOp, BitSet32{4}, BitSet32{4}));
      b.ops.push_back(MakeOp((11u << 26) | (4u << 16) | target, b.start_pc + 4u, &kIntOp, BitSet32{4}, {}));
      b.ops.push_back(MakeOp((16u << 26) | (12u << 21) | (2u << 16) | 4u, b.start_pc + 8u, &kIntOp, {}, {}, true)); // beq target
      b.cycles = 2;
      b.term_kind = WasmCfgBlock::TermKind::Bc;
      b.taken_idx = static_cast<s32>(target); b.taken_pc = 0x80026000u + target * 8u;
      b.fall_idx = (k < 4) ? static_cast<s32>(5 + k + 1) : -1;
      b.fall_pc = (k < 4) ? (0x80026028u + (k + 1) * 12u) : 0x80026064u;
      p5.blocks.push_back(std::move(b));
    }
    auto m5 = BuildWasmCfgRegionModule(p5, layout);
    if (m5.empty()) return 59;
    DumpHex("CFG_K5_COMPACT_BRTABLE", m5);
  }

  // 11c. GQR1..7 quantized-first psq_l/psq_st (including float type-0 fallback on MEM1+MEM2 and unpaired W=1 store!)
  {
    std::vector<PPCAnalyst::CodeOp> qf_ops = {
      // psq_st f1, 0(r3), 1, 5 (unpaired W=1, GQR5 -> tests float type-0 fallback using local 7 without clobbering local 3!)
      MakeOp((60u << 26) | (1u << 21) | (3u << 16) | (1u << 15) | (5u << 12) | 0u, 0x80027000u, &kFpLsOp, BitSet32{3}, {}),
      // psq_l f2, 0(r3), 1, 5 (unpaired W=1, GQR5 -> reads back float into f2.ps0, sets f2.ps1=1.0)
      MakeOp((56u << 26) | (2u << 21) | (3u << 16) | (1u << 15) | (5u << 12) | 0u, 0x80027004u, &kFpLsOp, BitSet32{3}, {}),
      // psq_st f3, 8(r3), 0, 6 (paired W=0, GQR6 -> quantized S16 on MEM1 or float on MEM2)
      MakeOp((60u << 26) | (3u << 21) | (3u << 16) | (6u << 12) | 8u, 0x80027008u, &kFpLsOp, BitSet32{3}, {}),
      // psq_l f4, 8(r3), 0, 6 (paired W=0, GQR6)
      MakeOp((56u << 26) | (4u << 21) | (3u << 16) | (6u << 12) | 8u, 0x8002700cu, &kFpLsOp, BitSet32{3}, {}),
    };
    auto qf_body = BuildWasmCachedInterpreterBlockBody(qf_ops, layout, 0x80027010u, true, false, false);
    if (qf_body.empty()) return 60;
    std::vector<u32> qf_hints;
    if (!ScanWasmBody(qf_body, &qf_hints)) return 61;
    DumpHex("PSQ_GQR_QUANT_FIRST", WrapWasmBlockModule(qf_body));
  }

  // 11d. GQR0 self_loop with WasmFpAddressCache base reuse (psq_l 0(r3), psq_l 8(r3), ps_add, addi r3, r3, 16, bdnz)
  {
    auto ps5 = [](u32 fd, u32 fa, u32 fb, u32 fc, u32 sub5) -> u32 {
      return (4u << 26) | (fd << 21) | (fa << 16) | (fb << 11) | (fc << 6) | (sub5 << 1);
    };
    std::vector<PPCAnalyst::CodeOp> sl_ops = {
      MakeOp((56u << 26) | (1u << 21) | (3u << 16) | 0u, 0x80028000u, &kFpLsOp, BitSet32{3}, {}),
      MakeOp((56u << 26) | (2u << 21) | (3u << 16) | 8u, 0x80028004u, &kFpLsOp, BitSet32{3}, {}),
      MakeOp(ps5(1, 1, 2, 0, 21), 0x80028008u, &kFpOp),  // ps_add f1, f1, f2
      MakeOp(ps5(3, 3, 1, 0, 21), 0x8002800cu, &kFpOp),  // ps_add f3, f3, f1
      MakeOp((14u << 26) | (3u << 21) | (3u << 16) | 16u, 0x80028010u, &kIntOp, BitSet32{3}, BitSet32{3}),
      MakeOp((16u << 26) | (16u << 21) | (0u << 16) | (0xffecu & 0xfffcu), 0x80028014u, &kIntOp, {}, {}, true), // bdnz
    };
    auto sl_mod = BuildWasmCachedInterpreterBlock(sl_ops, layout, 0x80028018u, false, true, false);
    if (sl_mod.empty()) return 62;
    DumpHex("SELF_LOOP_FP_ADDR_CACHE", sl_mod);
  }

  // 12. Inline mtmsr / rfi fast-chain safety:
  //     mtmsr (OPCD=31, SUBOP10=146) and rfi (OPCD=19, SUBOP10=50) mutate ppc_state.msr and
  //     ppc_state.feature_flags inline without calling a C++ helper, so they MUST NOT tail-chain
  //     into s_wasm_fast_chain.slots (neither standalone, batched via br_table, templated, nor
  //     via acyclic/cyclic CFG ExitBranch).
  {
    WasmStateLayout fc_layout = layout;
    fc_layout.pc_offset = 0x0340;
    fc_layout.fast_chain_slots_addr = 0x40000;
    fc_layout.fast_chain_budget_addr = 0x3f000;

    const auto ends_with_ret0 = [](const std::vector<u8>& code) {
      return code.size() >= 4 && code[code.size() - 2] == 0x41 && code.back() == 0x00;
    };

    // 12a: Standalone mtmsr & rfi with fast_chain_slots/budget enabled must suppress
    // EmitFastChainTailCall, emit trailing 0x41 0x00 0x0f, and cancel hop_budget bit 31 inline.
    const u32 inst_mtmsr_r3 = (31u << 26) | (3u << 21) | (146u << 1);
    const u32 inst_rfi = (19u << 26) | (50u << 1);
    std::vector<PPCAnalyst::CodeOp> mtmsr_ops = {
      MakeOp((14u << 26) | (6u << 21) | (6u << 16) | 1u, 0x80030000u, &kIntOp, BitSet32{6}, BitSet32{6}),
      MakeOp(inst_mtmsr_r3, 0x80030004u, &kIntOp, BitSet32{3}, {}, true),
    };
    std::vector<PPCAnalyst::CodeOp> rfi_ops = {
      MakeOp((14u << 26) | (7u << 21) | (7u << 16) | 1u, 0x80031000u, &kIntOp, BitSet32{7}, BitSet32{7}),
      MakeOp(inst_rfi, 0x80031004u, &kIntOp, {}, {}, true),
    };
    auto mod_mtmsr_fc = BuildWasmCachedInterpreterBlock(mtmsr_ops, fc_layout, 0x80030008u, false, false, false, 2);
    auto mod_rfi_fc = BuildWasmCachedInterpreterBlock(rfi_ops, fc_layout, 0x80031008u, false, false, false, 2);
    if (mod_mtmsr_fc.empty() || mod_rfi_fc.empty()) return 63;
    std::vector<u8> ext_mtmsr_fc, ext_rfi_fc;
    if (!ExtractWasmBlockInstructions(mod_mtmsr_fc, &ext_mtmsr_fc) ||
        !ExtractWasmBlockInstructions(mod_rfi_fc, &ext_rfi_fc))
      return 64;
    if (ends_with_ret0(ext_mtmsr_fc) || ext_mtmsr_fc.back() != 0x0f) return 65;
    if (ends_with_ret0(ext_rfi_fc) || ext_rfi_fc.back() != 0x0f) return 66;
    DumpHex("FC_HAZARD_STANDALONE_MTMSR", mod_mtmsr_fc);
    DumpHex("FC_HAZARD_STANDALONE_RFI", mod_rfi_fc);

    // 12b: Non-cyclic blocks (fast_chain_slots_addr == 0, production batch / >16 KiB path):
    // both raw extracted instructions and ScanWasmBody templates must fail ends_with_ret0!
    std::vector<PPCAnalyst::CodeOp> norm_ops = {
      MakeOp((14u << 26) | (5u << 21) | (5u << 16) | 1u, 0x80032000u, &kIntOp, BitSet32{5}, BitSet32{5}),
      MakeOp((18u << 26) | (static_cast<u32>(-0x2004) & 0x03fffffcu), 0x80032004u, &kIntOp, {}, {}, true), // b 0x80030000
    };
    auto mod_norm = BuildWasmCachedInterpreterBlock(norm_ops, layout, 0x80032008u, false, false, false, 2);
    auto mod_mtmsr_nc = BuildWasmCachedInterpreterBlock(mtmsr_ops, layout, 0x80030008u, false, false, false, 2);
    auto mod_rfi_nc = BuildWasmCachedInterpreterBlock(rfi_ops, layout, 0x80031008u, false, false, false, 2);
    if (mod_norm.empty() || mod_mtmsr_nc.empty() || mod_rfi_nc.empty()) return 67;
    std::vector<u8> ext_norm, ext_mtmsr_nc, ext_rfi_nc;
    if (!ExtractWasmBlockInstructions(mod_norm, &ext_norm) ||
        !ExtractWasmBlockInstructions(mod_mtmsr_nc, &ext_mtmsr_nc) ||
        !ExtractWasmBlockInstructions(mod_rfi_nc, &ext_rfi_nc))
      return 68;
    if (!ends_with_ret0(ext_norm)) return 69;
    if (ends_with_ret0(ext_mtmsr_nc) || ext_mtmsr_nc.back() != 0x0f) return 70;
    if (ends_with_ret0(ext_rfi_nc) || ext_rfi_nc.back() != 0x0f) return 71;
    WasmBodyTemplate tmpl_mtmsr;
    if (!ScanWasmBody(ext_mtmsr_nc, nullptr, &tmpl_mtmsr) || ends_with_ret0(tmpl_mtmsr.code) ||
        tmpl_mtmsr.code.back() != 0x0f)
      return 72;

    // 12b-extra: Partial/non-internal-dc blocks (internal_downcount_amount == 0) and non-MSR
    // hazard ops (dcbf, non-simple mtspr HID0) must ALSO fail ends_with_ret0 and omit env.tbl.
    auto mod_partial_nc = BuildWasmCachedInterpreterBlock(norm_ops, fc_layout, 0x80032008u, false, false, false, 0);
    const u32 inst_dcbf = (31u << 26) | (3u << 16) | (4u << 11) | (86u << 1);
    const u32 inst_mtspr_hid0 = (31u << 26) | (3u << 21) | ((1008u & 31u) << 16) | (((1008u >> 5) & 31u) << 11) | (467u << 1);
    std::vector<PPCAnalyst::CodeOp> dcbf_ops = {
      MakeOp(inst_dcbf, 0x80032100u, &kIntOp, BitSet32{3, 4}, {}, false),
      MakeOp((18u << 26) | (0x10u & 0x03fffffcu), 0x80032104u, &kIntOp, {}, {}, true),
    };
    std::vector<PPCAnalyst::CodeOp> mtspr_hid0_ops = {
      MakeOp(inst_mtspr_hid0, 0x80032200u, &kIntOp, BitSet32{3}, {}, true),
    };
    auto mod_dcbf_fc = BuildWasmCachedInterpreterBlock(dcbf_ops, fc_layout, 0x80032108u, false, false, false, 2);
    auto mod_mtspr_hid0_fc = BuildWasmCachedInterpreterBlock(mtspr_hid0_ops, fc_layout, 0x80032204u, false, false, false, 2);
    if (mod_partial_nc.empty() || mod_dcbf_fc.empty() || mod_mtspr_hid0_fc.empty()) return 78;
    std::vector<u8> ext_partial_nc, ext_dcbf_fc, ext_mtspr_hid0_fc;
    if (!ExtractWasmBlockInstructions(mod_partial_nc, &ext_partial_nc) ||
        !ExtractWasmBlockInstructions(mod_dcbf_fc, &ext_dcbf_fc) ||
        !ExtractWasmBlockInstructions(mod_mtspr_hid0_fc, &ext_mtspr_hid0_fc))
      return 79;
    if (ends_with_ret0(ext_partial_nc) || ext_partial_nc.back() != 0x0f) return 80;
    if (ends_with_ret0(ext_dcbf_fc) || ext_dcbf_fc.back() != 0x0f) return 81;
    if (ends_with_ret0(ext_mtspr_hid0_fc) || ext_mtspr_hid0_fc.back() != 0x0f) return 82;
    DumpHex("FC_HAZARD_PARTIAL_NODC", mod_partial_nc);
    DumpHex("FC_HAZARD_DCBF", mod_dcbf_fc);
    DumpHex("FC_HAZARD_MTSPR_HID0", mod_mtspr_hid0_fc);

    // 12c: Acyclic CFG regions with ExitBranch = mtmsr / rfi (extracted for batching)
    auto make_cfg_exit_hazard = [&](u32 term_hex, u32 b0_pc, u32 b1_pc, bool has_cycle,
                                    const WasmStateLayout& use_layout) -> std::vector<u8> {
      WasmCfgRegionPlan p{};
      p.has_cycle = has_cycle;
      p.needs_dispatch_table = false;
      p.perfmon_off = true;
      WasmCfgBlock b0{};
      b0.start_pc = b0_pc;
      b0.ops = {
        MakeOp((11u << 26) | (4u << 16) | 0u, b0_pc, &kIntOp, BitSet32{4}, {}),  // cmpwi cr0, r4, 0
        MakeOp((16u << 26) | (12u << 21) | (2u << 16) | 8u, b0_pc + 4u, &kIntOp, {}, {}, true), // beq b1
      };
      b0.cycles = 2;
      b0.term_kind = WasmCfgBlock::TermKind::Bc;
      b0.taken_idx = 1; b0.taken_pc = b1_pc;
      b0.fall_idx = has_cycle ? 0 : -1; b0.fall_pc = has_cycle ? b0_pc : (b0_pc + 8u);

      WasmCfgBlock b1{};
      b1.start_pc = b1_pc;
      b1.ops = {
        MakeOp((14u << 26) | (8u << 21) | (8u << 16) | 1u, b1_pc, &kIntOp, BitSet32{8}, BitSet32{8}),
        MakeOp(term_hex, b1_pc + 4u, &kIntOp, term_hex == inst_mtmsr_r3 ? BitSet32{3} : BitSet32{}, {}, true),
      };
      b1.cycles = 2;
      b1.term_kind = WasmCfgBlock::TermKind::ExitBranch;
      b1.taken_pc = term_hex == inst_mtmsr_r3 ? (b1_pc + 8u) : 0u;
      p.blocks = {std::move(b0), std::move(b1)};
      return BuildWasmCfgRegionModule(p, use_layout);
    };
    auto mod_cfg_mtmsr = make_cfg_exit_hazard(inst_mtmsr_r3, 0x80033000u, 0x80033010u, false, layout);
    auto mod_cfg_rfi = make_cfg_exit_hazard(inst_rfi, 0x80034000u, 0x80034010u, false, layout);
    auto mod_cyc_cfg_mtmsr = make_cfg_exit_hazard(inst_mtmsr_r3, 0x80035000u, 0x80035010u, true, fc_layout);
    auto mod_cyc_cfg_rfi = make_cfg_exit_hazard(inst_rfi, 0x80036000u, 0x80036010u, true, fc_layout);
    if (mod_cfg_mtmsr.empty() || mod_cfg_rfi.empty() || mod_cyc_cfg_mtmsr.empty() || mod_cyc_cfg_rfi.empty()) return 73;
    std::vector<u8> ext_cfg_mtmsr, ext_cfg_rfi, ext_cyc_cfg_mtmsr, ext_cyc_cfg_rfi;
    if (!ExtractWasmBlockInstructions(mod_cfg_mtmsr, &ext_cfg_mtmsr) ||
        !ExtractWasmBlockInstructions(mod_cfg_rfi, &ext_cfg_rfi) ||
        !ExtractWasmBlockInstructions(mod_cyc_cfg_mtmsr, &ext_cyc_cfg_mtmsr) ||
        !ExtractWasmBlockInstructions(mod_cyc_cfg_rfi, &ext_cyc_cfg_rfi))
      return 74;
    if (ends_with_ret0(ext_cfg_mtmsr) || ext_cfg_mtmsr.back() != 0x0f) return 75;
    if (ends_with_ret0(ext_cfg_rfi) || ext_cfg_rfi.back() != 0x0f) return 76;
    if (ends_with_ret0(ext_cyc_cfg_mtmsr) || ext_cyc_cfg_mtmsr.back() != 0x0f) return 77;
    if (ends_with_ret0(ext_cyc_cfg_rfi) || ext_cyc_cfg_rfi.back() != 0x0f) return 83;
    DumpHex("FC_HAZARD_CYCLIC_CFG_MTMSR", mod_cyc_cfg_mtmsr);
    DumpHex("FC_HAZARD_CYCLIC_CFG_RFI", mod_cyc_cfg_rfi);

    // 12d: Assemble a mixed br_table batch function mirroring MaybeBuildWasmBatch:
    //   slot 0: normal block (b 0x80030000 -> chains via EmitFastChainTailCall!)
    //   slot 1: mtmsr block (must return 0 directly, bypassing EmitFastChainTailCall)
    //   slot 2: rfi block (must return 0 directly, bypassing EmitFastChainTailCall)
    //   slot 3: acyclic CFG ExitBranch mtmsr (must return 0 directly)
    //   slot 4: acyclic CFG ExitBranch rfi (must return 0 directly)
    const std::vector<std::vector<u8>> batch_cases = {
      ext_norm, ext_mtmsr_nc, ext_rfi_nc, ext_cfg_mtmsr, ext_cfg_rfi, ext_partial_nc,
    };
    auto build_batch_mod = [&](const std::vector<std::vector<u8>>& cases, bool has_templated) -> std::vector<u8> {
      const u32 bsize = static_cast<u32>(cases.size());
      const bool has_chain_exit = std::any_of(cases.begin(), cases.end(),
                                              [&](const std::vector<u8>& c) { return ends_with_ret0(c); });
      std::vector<u8> b = {
        0x08, 0x03, 0x7f, 0x02, 0x7e, 0x01, 0x7c, 0x01, 0x7f, 0x20, 0x7f,
        static_cast<u8>(0x05 + WASM_FP_STATE_SLOTS), 0x7f, 0x21, 0x7b, 0x01, 0x7c,
      };
      if (bsize == 1)
      {
        if (has_templated)
        {
          EmitLocalGet(b, 0);
          EmitI32Const(b, ~63u);
          b.push_back(0x71);
          EmitLocalSet(b, WasmBodyTemplate::LOCAL);
        }
        EmitI32Const(b, 0);
        EmitLocalSet(b, 0);
        const auto& code = cases[0];
        if (has_chain_exit)
        {
          b.insert(b.end(), code.begin(), code.end() - 2);
          EmitFastChainTailCall(b, fc_layout.pc_offset, fc_layout.npc_offset,
                                fc_layout.downcount_offset, fc_layout.fast_chain_slots_addr,
                                fc_layout.fast_chain_budget_addr);
          EmitI32Const(b, 0);
        }
        else
        {
          b.insert(b.end(), code.begin(), code.end());
        }
        b.push_back(0x0b);
        return WrapWasmBlockModule(b, has_chain_exit);
      }
      if (has_chain_exit)
        b.insert(b.end(), {0x02, 0x40});  // block $chain_exit
      for (u32 i = 0; i < bsize; ++i)
        b.insert(b.end(), {0x02, 0x40});
      EmitLocalGet(b, 0);  // slot selector (or row|slot) passed in arg
      if (has_templated)
      {
        EmitI32Const(b, ~63u);
        b.push_back(0x71);
        EmitLocalSet(b, WasmBodyTemplate::LOCAL);
        EmitLocalGet(b, 0);
        EmitI32Const(b, 63);
        b.push_back(0x71);
      }
      EmitI32Const(b, 0);  // state_ptr = 0 in linear memory
      EmitLocalSet(b, 0);
      b.push_back(0x0e);  // br_table
      EmitU32Leb(b, bsize - 1);
      for (u32 i = 0; i + 1 < bsize; ++i)
        EmitU32Leb(b, i);
      EmitU32Leb(b, bsize - 1);
      for (u32 idx = 0; idx < bsize; ++idx)
      {
        b.push_back(0x0b);
        const auto& code = cases[idx];
        if (has_chain_exit && ends_with_ret0(code))
        {
          b.insert(b.end(), code.begin(), code.end() - 2);
          if (idx + 1 < bsize)
          {
            b.push_back(0x0c);  // br $chain_exit
            EmitU32Leb(b, bsize - 1 - idx);
          }
        }
        else
        {
          b.insert(b.end(), code.begin(), code.end());
          if (code.empty() || code.back() != 0x0f)
            b.push_back(0x0f);
        }
      }
      if (has_chain_exit)
      {
        b.push_back(0x0b);  // end $chain_exit
        EmitFastChainTailCall(b, fc_layout.pc_offset, fc_layout.npc_offset,
                              fc_layout.downcount_offset, fc_layout.fast_chain_slots_addr,
                              fc_layout.fast_chain_budget_addr);
        EmitI32Const(b, 0);
      }
      b.push_back(0x0b);
      return WrapWasmBlockModule(b, has_chain_exit);
    };
    DumpHex("FC_HAZARD_MIXED_BATCH", build_batch_mod(batch_cases, false));
    // Templated mtmsr (slot 0) before normal fallthrough-to-$chain_exit (slot 1)
    DumpHex("FC_HAZARD_TMPL_FIRST_BATCH", build_batch_mod({tmpl_mtmsr.code, ext_norm}, true));
    {
      const auto* wptr = reinterpret_cast<const u8*>(tmpl_mtmsr.words.data());
      DumpHex("FC_HAZARD_TMPL_WORDS", std::vector<u8>(wptr, wptr + tmpl_mtmsr.words.size() * sizeof(u32)));
    }
    // All-hazard multi-case batch (has_chain_exit == false, size == 2) and single-case hazard batch (size == 1)
    DumpHex("FC_HAZARD_ALL_BATCH", build_batch_mod({ext_mtmsr_nc, ext_rfi_nc}, false));
    DumpHex("FC_HAZARD_SINGLE_BATCH", build_batch_mod({ext_mtmsr_nc}, false));
  }

  return 0;
}
`;

    const stdout = compileAndRun("wave15_exec", driver, [
      join(dolphinCoreDir, "Core/PowerPC/ConditionRegister.cpp"),
    ]);
    const parsed = {};
    for (const line of stdout.trim().split("\n")) {
      const idx = line.indexOf(":");
      if (idx > 0) parsed[line.slice(0, idx)] = line.slice(idx + 1);
    }

    const crTableAddr = parseInt(parsed.CR_TABLE_ADDR, 16) >>> 0;
    const crTableBytes = Buffer.from(parsed.CR_TABLE_DATA, "hex");
    assert.equal(crTableBytes.length, 16 * 8, "16 s_crTable u64 entries");

    function encodeUlebFixed(val, width) {
      const out = new Uint8Array(width);
      let v = val >>> 0;
      for (let i = 0; i < width; i++) {
        let b = v & 0x7f;
        v >>>= 7;
        if (i + 1 < width) b |= 0x80;
        out[i] = b;
      }
      assert.equal(v, 0, "target offset fits in fixed LEB width");
      return out;
    }

    function encodeUlebMin(val) {
      const out = [];
      let v = val >>> 0;
      do {
        let b = v & 0x7f;
        v >>>= 7;
        if (v) b |= 0x80;
        out.push(b);
      } while (v);
      return Uint8Array.from(out);
    }

    // Rewrite embedded host s_crTable offset (0x29 0x03 <uleb(crTableAddr)>) to 0x3000 in linear memory.
    const CR_TABLE_MEM = 0x3000;
    function remapCrTable(hexStr) {
      const buf = Uint8Array.from(Buffer.from(hexStr, "hex"));
      const srcLeb = encodeUlebMin(crTableAddr);
      assert.ok(srcLeb.length >= 2, "host s_crTable address must be >= 2 LEB bytes");
      const dstLeb = encodeUlebFixed(CR_TABLE_MEM, srcLeb.length);
      let replacements = 0;
      for (let i = 0; i + 2 + srcLeb.length <= buf.length; i++) {
        if (buf[i] === 0x29 && buf[i + 1] === 0x03) {
          let match = true;
          for (let j = 0; j < srcLeb.length; j++) {
            if (buf[i + 2 + j] !== srcLeb[j]) { match = false; break; }
          }
          if (match) {
            buf.set(dstLeb, i + 2);
            replacements++;
            i += 1 + srcLeb.length;
          }
        }
      }
      return { bytes: buf, crTableLoads: replacements };
    }

    const memory = new WebAssembly.Memory({ initial: 16, maximum: 16, shared: true });
    const dv = new DataView(memory.buffer);
    const u8 = new Uint8Array(memory.buffer);
    u8.set(crTableBytes, CR_TABLE_MEM);
    const crTableU64 = new BigUint64Array(crTableBytes.buffer, crTableBytes.byteOffset, 16);

    const GPR = (r) => r * 4;
    const PS = (f, lane) => 0x0100 + (f * 2 + lane) * 8;
    const CR = (f) => 0x0300 + f * 8;
    const NPC = 0x0344;
    const MSR = 0x0348;
    const XER_SO_OV = 0x0358;
    const EXC = 0x035c;
    const DC = 0x0360;
    const SPR = (idx) => 0x0400 + idx * 4;
    const RAM = 0x10000;
    const EXRAM = 0x20000;

    // --- 1. SIMD128 lfd/stfd (sNaN/qNaN/-0/subnormal bit-exact) + paired psq_l/st/lu/stu on MEM1 & MEM2 ---
    {
      const fnMulti = makeTestInstance(Buffer.from(parsed.SIMD_MULTI, "hex"), memory);
      const fnSingleLd = makeTestInstance(Buffer.from(parsed.SIMD_SINGLE_PSQL, "hex"), memory);
      const fnSingleSt = makeTestInstance(Buffer.from(parsed.SIMD_SINGLE_PSQST, "hex"), memory);

      // Test both MEM1 (0x8000xxxx) and Wii MEM2 (0x9000xxxx)
      for (const [baseAddr, hostBase] of [[0x80000400, RAM + 0x400], [0x90000400, EXRAM + 0x400]]) {
        for (const bits of [
          0x7ff0000000000001n, // signaling NaN (must NOT be quieted!)
          0x7ff8000012345678n, // quiet NaN with payload
          0x8000000000000000n, // -0.0
          0x0000000000000001n, // smallest subnormal
          0xc00921fb54442d18n, // -pi
        ]) {
          u8.fill(0, 0, 0x1500);
          dv.setUint32(MSR, 0x00002000, true);
          dv.setUint32(SPR(920), 0x80000000, true); // HID2.LSQE = 1
          dv.setUint32(SPR(912), 0, true);          // GQR0 = float
          dv.setUint32(GPR(3), baseAddr, true);
          dv.setUint32(GPR(4), baseAddr + 0x20, true);
          dv.setUint32(GPR(5), baseAddr + 0x40, true);
          dv.setUint32(GPR(6), baseAddr + 0x60, true);
          dv.setBigUint64(hostBase, bits, false);
          dv.setFloat32(hostBase + 0x40, -13.25, false);
          dv.setFloat32(hostBase + 0x44, 42.5, false);
          dv.setFloat32(hostBase + 0x48, 0.125, false);
          dv.setFloat32(hostBase + 0x4c, -0.5, false);
          assert.equal(fnMulti(0), 0);
          assert.equal(dv.getBigUint64(PS(1, 0), true), bits, `SIMD lfd bit-exact @ ${baseAddr.toString(16)}`);
          assert.equal(dv.getBigUint64(hostBase + 0x20, false), bits, `SIMD stfd bit-exact @ ${baseAddr.toString(16)}`);
          assert.equal(dv.getFloat64(PS(2, 0), true), -13.25);
          assert.equal(dv.getFloat64(PS(2, 1), true), 42.5);
          assert.equal(dv.getFloat32(hostBase + 0x60, false), -13.25);
          assert.equal(dv.getFloat32(hostBase + 0x64, false), 42.5);
          assert.equal(dv.getFloat64(PS(3, 0), true), 0.125);
          assert.equal(dv.getFloat64(PS(3, 1), true), -0.5);
          assert.equal(dv.getFloat32(hostBase + 0x68, false), 0.125);
          assert.equal(dv.getFloat32(hostBase + 0x6c, false), -0.5);
          assert.equal(dv.getUint32(GPR(5), true), baseAddr + 0x48, "psq_lu RA updated");
          assert.equal(dv.getUint32(GPR(6), true), baseAddr + 0x68, "psq_stu RA updated");
        }

        // Single-op (!s_fpr_rc.active) v128.store / v128.load path
        u8.fill(0, 0, 0x1500);
        dv.setUint32(MSR, 0x00002000, true);
        dv.setUint32(SPR(920), 0x80000000, true);
        dv.setUint32(SPR(912), 0, true);
        dv.setUint32(GPR(5), baseAddr + 0x80, true);
        dv.setUint32(GPR(6), baseAddr + 0x90, true);
        dv.setFloat32(hostBase + 0x80, 9.75, false);
        dv.setFloat32(hostBase + 0x84, -3.5, false);
        assert.equal(fnSingleLd(0), 0);
        assert.equal(dv.getFloat64(PS(2, 0), true), 9.75);
        assert.equal(dv.getFloat64(PS(2, 1), true), -3.5);
        assert.equal(fnSingleSt(0), 0);
        assert.equal(dv.getFloat32(hostBase + 0x90, false), 9.75);
        assert.equal(dv.getFloat32(hostBase + 0x94, false), -3.5);
      }
    }

    // --- 2. Dead FP guard elision + MSR.FP=0 trap flushing dirty GPR ---
    {
      let fpTrapPc = 0;
      let fpTrapR3 = 0;
      const fn = makeTestInstance(Buffer.from(parsed.FP_GUARD_ELIDE, "hex"), memory, {
        fp: (state, instHex, pc) => {
          fpTrapPc = pc >>> 0;
          fpTrapR3 = dv.getUint32(state + GPR(3), true);
          return 1; // halt on FP-unavailable
        },
      });
      // MSR.FP=1: both blocks run without trapping
      u8.fill(0, 0, 0x1500);
      dv.setUint32(MSR, 0x00002000, true);
      dv.setUint32(GPR(3), 10, true);
      dv.setFloat64(PS(1, 0), 2.0, true);
      dv.setFloat64(PS(1, 1), 3.0, true);
      dv.setFloat64(PS(2, 0), 4.0, true);
      dv.setFloat64(PS(2, 1), 5.0, true);
      dv.setInt32(DC, 50, true);
      assert.equal(fn(0), 0);
      assert.equal(dv.getUint32(GPR(3), true), 52);
      assert.equal(dv.getFloat64(PS(1, 0), true), 6.0);
      assert.equal(dv.getFloat64(PS(3, 0), true), 24.0);
      assert.equal(dv.getFloat64(PS(3, 1), true), 40.0);

      // MSR.FP=0: traps at block 0 ps_add (0x80011004) with dirty r3=52 flushed BEFORE trap!
      u8.fill(0, 0, 0x1500);
      dv.setUint32(MSR, 0, true);
      dv.setUint32(GPR(3), 10, true);
      dv.setFloat64(PS(3, 0), 99.0, true);
      dv.setInt32(DC, 50, true);
      assert.equal(fn(0), 1, "MSR.FP=0 must halt block");
      assert.equal(fpTrapPc, 0x80011004, "trap PC must be first FPU instruction");
      assert.equal(fpTrapR3, 52, "dirty GPR r3 must flush before FPU trap");
      assert.equal(dv.getFloat64(PS(3, 0), true), 99.0, "dominated block 1 must not execute after trap");
    }

    // --- 3. Wave 4B True Branch-Only Compare Fusion + Dead Compare/Rc=1 Skip ---
    {
      const { bytes, crTableLoads } = remapCrTable(parsed.CFG_FUSED_CMP);
      // Only b1 and b2 materialize cr0 before exit -> exactly 2 s_crTable loads (0 in b0: dead cmp, dead add., AND fused cmp!).
      assert.equal(crTableLoads, 2, `expected 2 s_crTable loads (b1/b2 only, 0 in b0), got ${crTableLoads}`);
      const fn = makeTestInstance(bytes, memory);
      for (const [r3, r5, expectLt] of [
        [3, 6, true],          // 9 < 10
        [4, 6, false],         // 10 !< 10
        [5, 6, false],         // 11 !< 10
        [0x80000000, 0, true], // signed INT_MIN < 10
        [0x7fffffff, 0, false],// signed INT_MAX !< 10
        [0xffffffff, 0, true], // signed -1 < 10
      ]) {
        u8.fill(0, 0, 0x1500);
        dv.setUint32(GPR(3), r3 >>> 0, true);
        dv.setUint32(GPR(5), r5 >>> 0, true);
        dv.setInt32(DC, 100, true);
        assert.equal(fn(0), 0);
        const sum = (r3 + r5) | 0;
        assert.equal(dv.getInt32(GPR(4), true), sum, "add. ALU result kept despite dead CR0 skip");
        assert.equal(dv.getInt32(GPR(6), true), (sum + 1) | 0, "intervening addi preserved");
        assert.equal(dv.getUint32(GPR(7), true), expectLt ? 111 : 222);
        assert.equal(dv.getUint32(NPC, true), expectLt ? 0x80012100 : 0x80012200);
      }
    }

    // --- 4. Self-loop deferred CR + WASM_XER_SO_LOCAL + downcount exit materialization ---
    {
      const { bytes, crTableLoads } = remapCrTable(parsed.SELF_LOOP_DEFER_CR);
      // 2 cold exit materializations (back-edge downcount exit + fallthrough exit), 0 inside hot loop body!
      assert.equal(crTableLoads, 2, `expected 2 exit-only s_crTable loads, got ${crTableLoads}`);
      const fn = makeTestInstance(bytes, memory);
      for (const xerSo of [0, 2]) {
        // 4a: Normal completion (5 iterations: r3=0..5, exits fallthrough with CR_EQ | SO)
        u8.fill(0, 0, 0x1500);
        dv.setUint8(XER_SO_OV, xerSo);
        dv.setUint32(GPR(3), 0, true);
        dv.setUint32(GPR(4), 0, true);
        dv.setInt32(DC, 100, true);
        assert.equal(fn(0), 0);
        assert.equal(dv.getUint32(GPR(3), true), 5);
        assert.equal(dv.getUint32(GPR(4), true), 50);
        assert.equal(dv.getUint32(NPC, true), 0x80013010);
        const eqIdx = 2 | (xerSo ? 1 : 0); // CR_EQ=2, CR_SO=1
        assert.equal(dv.getBigUint64(CR(0), true), crTableU64[eqIdx], `normal exit CR0 xerSo=${xerSo}`);

        // 4b: Early downcount exit after 1 iteration (r3=1 < 5 -> back-edge exit with CR_LT | SO)
        u8.fill(0, 0, 0x1500);
        dv.setUint8(XER_SO_OV, xerSo);
        dv.setUint32(GPR(3), 0, true);
        dv.setUint32(GPR(4), 0, true);
        dv.setInt32(DC, 4, true); // 1 iteration consumes 4 cycles -> dc=0 -> exits loop!
        assert.equal(fn(0), 0);
        assert.equal(dv.getUint32(GPR(3), true), 1);
        assert.equal(dv.getUint32(GPR(4), true), 10);
        assert.equal(dv.getUint32(NPC, true), 0x80013000);
        const ltIdx = 8 | (xerSo ? 1 : 0); // CR_LT=8, CR_SO=1
        assert.equal(dv.getBigUint64(CR(0), true), crTableU64[ltIdx], `downcount exit CR0 xerSo=${xerSo}`);
      }
    }

    // --- 5. Large 44-op (>36) pure self-loop with paired-single + bdnz + allow_interpret_fallback=true ---
    {
      const bytes = Buffer.from(parsed.LARGE_SELF_LOOP_PSQ, "hex");
      // Verify MSR (offset=0x0348 -> LEB 0xc8 0x06) is loaded ONLY ONCE (hoisted before the loop, not inside!).
      let msrLoads = 0;
      for (let i = 0; i + 4 <= bytes.length; i++) {
        if (bytes[i] === 0x28 && bytes[i + 1] === 0x02 && bytes[i + 2] === 0xc8 && bytes[i + 3] === 0x06) {
          msrLoads++;
        }
      }
      assert.equal(msrLoads, 1, `expected MSR loaded once before 44-op self-loop, got ${msrLoads}`);

      const fn = makeTestInstance(bytes, memory);
      u8.fill(0, 0, 0x1500);
      dv.setUint32(MSR, 0x00002000, true);
      dv.setUint32(SPR(920), 0x80000000, true);
      dv.setUint32(SPR(912), 0, true);
      dv.setUint32(SPR(9), 3, true); // SPR_CTR = 3 iterations (30 paired floats = 60 floats!)
      dv.setUint32(GPR(3), 0x80001000, true);
      dv.setUint32(GPR(4), 0x80002000, true);
      dv.setFloat64(PS(2, 0), 10.0, true);
      dv.setFloat64(PS(2, 1), 100.0, true);
      dv.setInt32(DC, 10000, true);
      for (let i = 0; i < 30; i++) {
        dv.setFloat32(RAM + 0x1000 + i * 8, i * 1.5, false);
        dv.setFloat32(RAM + 0x1000 + i * 8 + 4, -i * 0.5, false);
      }
      assert.equal(fn(0), 0);
      assert.equal(dv.getUint32(SPR(9), true), 0, "WASM_CTR_LOCAL flushed final CTR=0");
      assert.equal(dv.getUint32(GPR(3), true), 0x80001000 + 240);
      assert.equal(dv.getUint32(GPR(4), true), 0x80002000 + 240);
      for (let i = 0; i < 30; i++) {
        assert.equal(dv.getFloat32(RAM + 0x2000 + i * 8, false), i * 1.5 + 10.0);
        assert.equal(dv.getFloat32(RAM + 0x2000 + i * 8 + 4, false), -i * 0.5 + 100.0);
      }

      // Early downcount exit after 1 iteration: CTR must flush as 2!
      dv.setUint32(SPR(9), 3, true);
      dv.setUint32(GPR(3), 0x80001000, true);
      dv.setUint32(GPR(4), 0x80002000, true);
      dv.setInt32(DC, 44, true); // exact 1 iteration (44 cycles) -> dc=0 -> exits!
      assert.equal(fn(0), 0);
      assert.equal(dv.getUint32(SPR(9), true), 2, "WASM_CTR_LOCAL flushed CTR=2 on early downcount exit");
      assert.equal(dv.getUint32(NPC, true), 0x80014000, "early exit loops back to 0x80014000");
    }

    // --- 6. Self-loop deferred CR + bdnzf cr0.eq (CTR-decrementing conditional branch) ---
    {
      const { bytes } = remapCrTable(parsed.SELF_LOOP_BDNZF_DEFER_CR);
      const fn = makeTestInstance(bytes, memory);
      u8.fill(0, 0, 0x1500);
      // Pre-seed CR0 with CR_EQ (2) in memory! If EmitCrBit reads stale memory instead of
      // local 7, iteration 1 (r3=1 != 3 -> CR_LT) will erroneously see CR_EQ==1 and exit early!
      dv.setBigUint64(CR(0), crTableU64[2], true);
      dv.setUint32(GPR(3), 0, true);
      dv.setUint32(SPR(9), 10, true); // CTR=10 (> 3)
      dv.setInt32(DC, 100, true);
      assert.equal(fn(0), 0);
      assert.equal(dv.getUint32(GPR(3), true), 3, "bdnzf cr0.eq must loop 3 times until r3==3");
      assert.equal(dv.getUint32(SPR(9), true), 7, "CTR must decrement 3 times (10->7)");
      assert.equal(dv.getUint32(NPC, true), 0x8001500c);
      assert.equal(dv.getBigUint64(CR(0), true), crTableU64[2], "final CR0 must be materialized CR_EQ");
    }

    // --- 7. CFG backward CR liveness across downstream back-edge cold exit ---
    {
      const { bytes } = remapCrTable(parsed.CFG_BACKEDGE_EXIT_CR_LIVE);
      const fn = makeTestInstance(bytes, memory);
      u8.fill(0, 0, 0x1500);
      // Pre-seed CR0 with CR_GT (4). B0 runs cmpwi cr0, r3(0), 0 -> CR_EQ (2), branches to B1.
      // B1 runs addi r4, r4, 1 and exits its back-edge to B0 because dc=4 runs out (2+2=4 -> dc=0).
      // Architectural CR0 at the cold back-edge exit MUST be CR_EQ (2), never stale CR_GT (4)!
      dv.setBigUint64(CR(0), crTableU64[4], true);
      dv.setUint32(GPR(3), 0, true);
      dv.setUint32(GPR(4), 0, true);
      dv.setInt32(DC, 4, true);
      assert.equal(fn(0), 0);
      assert.equal(dv.getUint32(GPR(4), true), 1);
      assert.equal(dv.getUint32(NPC, true), 0x80016000);
      assert.equal(
        dv.getBigUint64(CR(0), true),
        crTableU64[2],
        "CR0 must be CR_EQ (not stale CR_GT) when downstream back-edge exits on downcount<=0"
      );
    }

    // --- 8. Direct WASM-to-WASM return_call_indirect fast chaining ---
    {
      const PC = 0x0340;
      const SLOTS_BASE = 0x40000;
      const BUDGET_ADDR = 0x3f000;
      const tbl = new WebAssembly.Table({ initial: 16, element: "anyfunc" });
      let lfsTrapPc = 0;
      let lfsTrapStatePc = 0;
      const fnA = makeTestInstance(Buffer.from(parsed.FAST_CHAIN_A, "hex"), memory, { tbl });
      const fnB = makeTestInstance(Buffer.from(parsed.FAST_CHAIN_B, "hex"), memory, { tbl });
      const fnC = makeTestInstance(Buffer.from(parsed.FAST_CHAIN_C, "hex"), memory, {
        tbl,
        lfs: (state, _addr, _fd, pc) => {
          lfsTrapPc = pc >>> 0;
          lfsTrapStatePc = dv.getUint32(state + PC, true);
          return 1; // halt on MSR.FP=0
        },
      });
      const fnW = makeTestInstance(Buffer.from(parsed.FAST_CHAIN_W, "hex"), memory, { tbl });
      tbl.set(1, fnA);
      tbl.set(2, fnB);
      tbl.set(3, fnC);
      tbl.set(4, fnW);

      const clearFastSlots = () => {
        for (let i = 0; i < 8192; i++) {
          const off = SLOTS_BASE + i * 16;
          dv.setUint32(off, 0xffffffff, true);
          dv.setUint32(off + 4, 0, true);
          dv.setUint32(off + 8, 0, true);
        }
      };
      const setFastSlot = (pc, handle, arg = 0) => {
        const idx = (((pc >>> 2) ^ (pc >>> 13)) & 8191);
        const off = SLOTS_BASE + idx * 16;
        dv.setUint32(off, pc >>> 0, true);
        dv.setUint32(off + 4, handle >>> 0, true);
        dv.setUint32(off + 8, arg >>> 0, true);
      };

      // 8a: Ping-pong A <-> B with hop_budget=5 (6 total block executions: A,B,A,B,A,B)
      u8.fill(0, 0, 0x1500);
      clearFastSlots();
      setFastSlot(0x80001000, 1, 0);
      setFastSlot(0x80002000, 2, 0);
      dv.setUint32(PC, 0x80001000, true);
      dv.setInt32(DC, 100, true);
      dv.setUint32(BUDGET_ADDR, 5, true);
      assert.equal(fnA(0), 0);
      assert.equal(dv.getUint32(GPR(3), true), 3, "A must execute 3 times");
      assert.equal(dv.getUint32(GPR(4), true), 30, "B must execute 3 times");
      assert.equal(dv.getInt32(DC, true), 100 - 18, "6 blocks * 3 cycles subtracted");
      assert.equal(dv.getUint32(BUDGET_ADDR, true), 0, "hop_budget decremented 5 -> 0");
      assert.equal(dv.getUint32(PC, true), 0x80002000, "pc tracks last chained block B");
      assert.equal(dv.getUint32(NPC, true), 0x80001000, "npc points to next block A");

      // 8b: Downcount exhaustion mid-chain (dc=7, 3 cycles/block -> A(4) -> B(1) -> A(-2) STOP!)
      u8.fill(0, 0, 0x1500);
      dv.setUint32(PC, 0x80001000, true);
      dv.setInt32(DC, 7, true);
      dv.setUint32(BUDGET_ADDR, 50, true);
      assert.equal(fnA(0), 0);
      assert.equal(dv.getUint32(GPR(3), true), 2, "A executes twice before dc<=0");
      assert.equal(dv.getUint32(GPR(4), true), 10, "B executes once before dc<=0");
      assert.equal(dv.getInt32(DC, true), -2, "exact downcount 7 - 9 = -2");
      assert.equal(dv.getUint32(BUDGET_ADDR, true), 48, "exact 2 hops consumed");
      assert.equal(dv.getUint32(PC, true), 0x80001000);
      assert.equal(dv.getUint32(NPC, true), 0x80002000);

      // 8c: Helper bit-31 cancel (hop_budget = 0x80000005 -> signed < 0 -> 0 hops!)
      u8.fill(0, 0, 0x1500);
      dv.setUint32(PC, 0x80001000, true);
      dv.setInt32(DC, 100, true);
      dv.setUint32(BUDGET_ADDR, 0x80000005, true);
      assert.equal(fnA(0), 0);
      assert.equal(dv.getUint32(GPR(3), true), 1, "only A runs when bit 31 set");
      assert.equal(dv.getUint32(GPR(4), true), 0, "B must not run when helper cancelled budget");
      assert.equal(dv.getUint32(BUDGET_ADDR, true), 0x80000005, "remaining budget bits preserved");

      // 8d: Wild npc=0xffffffff must NOT match empty slot (pc=0xffffffff, handle=0)
      u8.fill(0, 0, 0x1500);
      dv.setUint32(PC, 0x80004000, true);
      dv.setInt32(DC, 100, true);
      dv.setUint32(BUDGET_ADDR, 10, true);
      assert.equal(fnW(0), 0);
      assert.equal(dv.getUint32(GPR(3), true), 7);
      assert.equal(dv.getUint32(NPC, true), 0xffffffff);
      assert.equal(dv.getUint32(BUDGET_ADDR, true), 10, "0 hops on empty slot");

      // 8e: Chained target C halts on MSR.FP=0 -> return 1 propagates, pc committed before entry!
      u8.fill(0, 0, 0x1500);
      clearFastSlots();
      setFastSlot(0x80002000, 3, 0); // map A's target 0x80002000 to fnC (testing trap propagation)
      dv.setUint32(PC, 0x80001000, true);
      dv.setUint32(MSR, 0, true); // FP=0 -> lfs traps!
      dv.setInt32(DC, 100, true);
      dv.setUint32(BUDGET_ADDR, 10, true);
      assert.equal(fnA(0), 1, "halt return value 1 must propagate directly through return_call_indirect");
      assert.equal(dv.getUint32(GPR(3), true), 1, "A executed before chaining to C");
      assert.equal(dv.getInt32(DC, true), 97, "A subtracted its 3 cycles before chaining");
      assert.equal(lfsTrapPc, 0x80003000, "C's lfs helper received C's instruction PC");
      assert.equal(lfsTrapStatePc, 0x80002000, "ppc_state.pc committed to target PC BEFORE entering C");
      assert.equal(dv.getUint32(BUDGET_ADDR, true), 9, "1 hop consumed");
    }

    // --- 9. Full v128 (f64x2) FPR cache + vectorized paired-single ops + SIMD quantized psq_l ---
    {
      const fnPs = makeTestInstance(Buffer.from(parsed.SIMD_PS_ARITH_ALL, "hex"), memory);
      u8.fill(0, 0, 0x1500);
      dv.setUint32(MSR, 0x00002000, true);
      dv.setUint32(GPR(3), 0x80001000, true);
      dv.setFloat64(RAM + 0x1000, -77.125, false); // big-endian double for lfd f31
      dv.setFloat64(PS(1, 0), 6.0, true);   dv.setFloat64(PS(1, 1), -2.0, true);
      dv.setFloat64(PS(2, 0), 2.0, true);   dv.setFloat64(PS(2, 1), 4.0, true);
      dv.setFloat64(PS(12, 0), 3.0, true);  dv.setFloat64(PS(12, 1), 5.0, true);
      dv.setFloat64(PS(14, 0), 11.0, true); dv.setFloat64(PS(14, 1), 22.0, true);
      // sNaN & -qNaN in f25 for bit-exact ps_mr/neg/abs/nabs
      const snan = 0x7ff0000000000001n;
      const nqnan = 0xfff8000000000042n;
      dv.setBigUint64(PS(25, 0), snan, true);
      dv.setBigUint64(PS(25, 1), nqnan, true);
      dv.setFloat64(PS(28, 0), 4.0, true);  dv.setFloat64(PS(28, 1), 16.0, true);
      // ps_sel: lane 0 = -0.0 (>= 0 -> select f1=6.0), lane 1 = NaN (false -> select f2=4.0)
      dv.setBigUint64(PS(30, 0), 0x8000000000000000n, true);
      dv.setBigUint64(PS(30, 1), 0x7ff8000000000000n, true);
      // f31 pre-seeded with PS1 = sNaN to verify lfd preserves PS1 bit-identically!
      dv.setFloat64(PS(31, 0), 1.0, true);
      dv.setBigUint64(PS(31, 1), snan, true);
      assert.equal(fnPs(0), 0);
      assert.deepEqual([dv.getFloat64(PS(3, 0), true), dv.getFloat64(PS(3, 1), true)], [8.0, 2.0], "ps_add");
      assert.deepEqual([dv.getFloat64(PS(4, 0), true), dv.getFloat64(PS(4, 1), true)], [4.0, -6.0], "ps_sub");
      assert.deepEqual([dv.getFloat64(PS(5, 0), true), dv.getFloat64(PS(5, 1), true)], [12.0, -8.0], "ps_mul");
      assert.deepEqual([dv.getFloat64(PS(6, 0), true), dv.getFloat64(PS(6, 1), true)], [20.0, -6.0], "ps_madd");
      assert.deepEqual([dv.getFloat64(PS(7, 0), true), dv.getFloat64(PS(7, 1), true)], [4.0, -10.0], "ps_msub");
      assert.deepEqual([dv.getFloat64(PS(8, 0), true), dv.getFloat64(PS(8, 1), true)], [-20.0, 6.0], "ps_nmadd");
      assert.deepEqual([dv.getFloat64(PS(9, 0), true), dv.getFloat64(PS(9, 1), true)], [-4.0, 10.0], "ps_nmsub");
      assert.deepEqual([dv.getFloat64(PS(10, 0), true), dv.getFloat64(PS(10, 1), true)], [12.0, -4.0], "ps_muls0");
      assert.deepEqual([dv.getFloat64(PS(11, 0), true), dv.getFloat64(PS(11, 1), true)], [24.0, -8.0], "ps_muls1");
      assert.deepEqual([dv.getFloat64(PS(12, 0), true), dv.getFloat64(PS(12, 1), true)], [26.0, -4.0], "ps_madds0 FD==FC");
      assert.deepEqual([dv.getFloat64(PS(13, 0), true), dv.getFloat64(PS(13, 1), true)], [32.0, -6.0], "ps_madds1");
      assert.deepEqual([dv.getFloat64(PS(14, 0), true), dv.getFloat64(PS(14, 1), true)], [10.0, 22.0], "ps_sum0 FD==FC");
      assert.deepEqual([dv.getFloat64(PS(15, 0), true), dv.getFloat64(PS(15, 1), true)], [10.0, 10.0], "ps_sum1");
      assert.deepEqual([dv.getFloat64(PS(16, 0), true), dv.getFloat64(PS(16, 1), true)], [6.0, 2.0], "ps_merge00");
      assert.deepEqual([dv.getFloat64(PS(17, 0), true), dv.getFloat64(PS(17, 1), true)], [6.0, 4.0], "ps_merge01");
      assert.deepEqual([dv.getFloat64(PS(18, 0), true), dv.getFloat64(PS(18, 1), true)], [-2.0, 2.0], "ps_merge10");
      assert.deepEqual([dv.getFloat64(PS(19, 0), true), dv.getFloat64(PS(19, 1), true)], [-2.0, 4.0], "ps_merge11");
      assert.equal(dv.getBigUint64(PS(20, 0), true), snan, "ps_mr sNaN");
      assert.equal(dv.getBigUint64(PS(20, 1), true), nqnan, "ps_mr -qNaN");
      assert.equal(dv.getBigUint64(PS(21, 0), true), snan | 0x8000000000000000n, "ps_neg sNaN");
      assert.equal(dv.getBigUint64(PS(21, 1), true), nqnan & 0x7fffffffffffffffn, "ps_neg -qNaN");
      assert.equal(dv.getBigUint64(PS(22, 0), true), snan, "ps_abs sNaN");
      assert.equal(dv.getBigUint64(PS(22, 1), true), nqnan & 0x7fffffffffffffffn, "ps_abs -qNaN");
      assert.equal(dv.getBigUint64(PS(23, 0), true), snan | 0x8000000000000000n, "ps_nabs sNaN");
      assert.equal(dv.getBigUint64(PS(23, 1), true), nqnan, "ps_nabs -qNaN");
      assert.deepEqual([dv.getFloat64(PS(24, 0), true), dv.getFloat64(PS(24, 1), true)], [3.0, -0.5], "ps_div");
      assert.deepEqual([dv.getFloat64(PS(26, 0), true), dv.getFloat64(PS(26, 1), true)], [0.5, 0.25], "ps_res");
      assert.deepEqual([dv.getFloat64(PS(27, 0), true), dv.getFloat64(PS(27, 1), true)], [0.5, 0.25], "ps_rsqrte");
      assert.deepEqual([dv.getFloat64(PS(29, 0), true), dv.getFloat64(PS(29, 1), true)], [6.0, 4.0], "ps_sel -0.0/NaN");
      assert.equal(dv.getFloat64(PS(31, 0), true), -77.125, "lfd PS0");
      assert.equal(dv.getBigUint64(PS(31, 1), true), snan, "lfd must preserve PS1 sNaN");

      // Paired quantized psq_l (S16, U16, S8, U8)
      const fnQ = makeTestInstance(Buffer.from(parsed.SIMD_PSQ_QUANT_LOAD, "hex"), memory);
      u8.fill(0, 0, 0x1500);
      // Populate dequantize_table @ 0x2000: scale s -> 2^(-s) for s<32, 2^(64-s) for s>=32
      for (let s = 0; s < 64; s++) {
        dv.setFloat32(0x2000 + s * 4, Math.pow(2, s < 32 ? -s : 64 - s), true);
      }
      dv.setUint32(MSR, 0x00002000, true);
      dv.setUint32(SPR(920), 0x80000000, true); // HID2.LSQE=1
      dv.setUint32(SPR(912 + 1), (2 << 24) | (7 << 16), true); // GQR1: S16, scale=2 (*0.25)
      dv.setUint32(SPR(912 + 2), (1 << 24) | (5 << 16), true); // GQR2: U16, scale=1 (*0.5)
      dv.setUint32(SPR(912 + 3), (1 << 24) | (6 << 16), true); // GQR3: S8, scale=1 (*0.5)
      dv.setUint32(SPR(912 + 4), (2 << 24) | (4 << 16), true); // GQR4: U8, scale=2 (*0.25)
      dv.setUint32(GPR(3), 0x80001000, true);
      dv.setInt16(RAM + 0x1000, -100, false);  dv.setInt16(RAM + 0x1002, 32767, false);
      dv.setUint16(RAM + 0x1004, 65535, false); dv.setUint16(RAM + 0x1006, 400, false);
      dv.setInt8(RAM + 0x1008, -128);          dv.setInt8(RAM + 0x1009, 127);
      dv.setUint8(RAM + 0x100c, 255);          dv.setUint8(RAM + 0x100d, 16);
      assert.equal(fnQ(0), 0);
      assert.deepEqual([dv.getFloat64(PS(1, 0), true), dv.getFloat64(PS(1, 1), true)], [-25.0, 8191.75], "psq_l S16 paired");
      assert.deepEqual([dv.getFloat64(PS(2, 0), true), dv.getFloat64(PS(2, 1), true)], [32767.5, 200.0], "psq_l U16 paired");
      assert.deepEqual([dv.getFloat64(PS(3, 0), true), dv.getFloat64(PS(3, 1), true)], [-64.0, 63.5], "psq_l S8 paired");
      assert.deepEqual([dv.getFloat64(PS(4, 0), true), dv.getFloat64(PS(4, 1), true)], [63.75, 4.0], "psq_l U8 paired");
    }

    // --- 10. EmitPsqGenericQuantized + SIMD128 quantized psq_st, pre-loop MSR.FP hoist, and 64-bit carry + xer_ca cache ---
    {
      // 10a: SIMD128 paired quantized psq_st (S16, U16, S8, U8) including clamp, NaN, +/-Inf, scale, and RA update
      const fnQS = makeTestInstance(Buffer.from(parsed.SIMD_PSQ_QUANT_STORE, "hex"), memory);
      for (const [baseAddr, hostBase] of [[0x80001000, RAM + 0x1000], [0x90001000, EXRAM + 0x1000]]) {
        u8.fill(0, 0, 0x1500);
        // quantize_table @ 0x2100: scale s -> 2^(s) for s<32, 2^(s-64) for s>=32
        for (let s = 0; s < 64; s++) {
          dv.setFloat32(0x2100 + s * 4, Math.pow(2, s < 32 ? s : s - 64), true);
        }
        dv.setUint32(MSR, 0x00002000, true);
        dv.setUint32(SPR(920), 0x80000000, true); // HID2.LSQE=1
        dv.setUint32(SPR(912 + 1), (2 << 8) | 7, true); // GQR1 store: S16, scale=2 (*4)
        dv.setUint32(SPR(912 + 2), (1 << 8) | 5, true); // GQR2 store: U16, scale=1 (*2)
        dv.setUint32(SPR(912 + 3), (0 << 8) | 6, true); // GQR3 store: S8, scale=0 (*1)
        dv.setUint32(SPR(912 + 4), (0 << 8) | 4, true); // GQR4 store: U8, scale=0 (*1)
        dv.setUint32(GPR(3), baseAddr, true);
        // f1 (S16 *4): -25.175 -> -100.7 -> -100 (0xff9c), +10000.0 -> 40000 -> clamp 32767 (0x7fff)
        dv.setFloat64(PS(1, 0), -25.175, true); dv.setFloat64(PS(1, 1), 10000.0, true);
        // f2 (U16 *2): -5.0 -> clamp 0 (0x0000), NaN -> 0 (0x0000)
        dv.setFloat64(PS(2, 0), -5.0, true);    dv.setFloat64(PS(2, 1), Number.NaN, true);
        // f3 (S8 *1): -Infinity -> clamp -128 (0x80), 127.9 -> 127 (0x7f)
        dv.setFloat64(PS(3, 0), -Infinity, true); dv.setFloat64(PS(3, 1), 127.9, true);
        // f4 (U8 *1): 256.5 -> clamp 255 (0xff), 42.9 -> 42 (0x2a)
        dv.setFloat64(PS(4, 0), 256.5, true);   dv.setFloat64(PS(4, 1), 42.9, true);
        assert.equal(fnQS(0), 0);
        assert.equal(dv.getInt16(hostBase + 0, false), -100, "psq_st S16 lane 0");
        assert.equal(dv.getInt16(hostBase + 2, false), 32767, "psq_st S16 lane 1 clamp");
        assert.equal(dv.getUint16(hostBase + 4, false), 0, "psq_st U16 lane 0 clamp 0");
        assert.equal(dv.getUint16(hostBase + 6, false), 0, "psq_st U16 lane 1 NaN -> 0");
        assert.equal(dv.getInt8(hostBase + 8), -128, "psq_st S8 lane 0 -Inf -> -128");
        assert.equal(dv.getInt8(hostBase + 9), 127, "psq_st S8 lane 1");
        assert.equal(dv.getUint8(hostBase + 12), 255, "psq_stu U8 lane 0 clamp 255");
        assert.equal(dv.getUint8(hostBase + 13), 42, "psq_stu U8 lane 1");
        assert.equal(dv.getUint32(GPR(3), true), baseAddr + 12, "psq_stu RA updated");
      }

      // 10b: Pre-loop MSR.FP=0 trap hoist in self_loop
      let fpTrapCount = 0;
      let fpTrapPc = 0;
      const fnFpLoop = makeTestInstance(Buffer.from(parsed.PRELOOP_FP_HOIST, "hex"), memory, {
        fp: (_state, _inst, pc) => {
          fpTrapCount++;
          fpTrapPc = pc >>> 0;
          return 1;
        },
      });
      u8.fill(0, 0, 0x1500);
      dv.setUint32(MSR, 0, true); // MSR.FP = 0 -> pre-loop trap!
      dv.setUint32(GPR(3), 99, true);
      dv.setUint32(SPR(9), 5, true); // CTR = 5
      dv.setInt32(DC, 100, true);
      dv.setFloat64(PS(1, 0), 1.0, true); dv.setFloat64(PS(1, 1), 2.0, true);
      dv.setFloat64(PS(2, 0), 3.0, true); dv.setFloat64(PS(2, 1), 4.0, true);
      assert.equal(fnFpLoop(0), 1, "MSR.FP=0 must halt via pre-loop hoisted trap");
      assert.equal(fpTrapCount, 1);
      assert.equal(fpTrapPc, 0x80023000);
      assert.equal(dv.getUint32(GPR(3), true), 99, "GPR untouched on pre-loop FP trap");
      assert.equal(dv.getUint32(SPR(9), true), 5, "CTR untouched on pre-loop FP trap");
      assert.equal(dv.getInt32(DC, true), 100, "downcount untouched on pre-loop FP trap");

      // Now with MSR.FP=1 -> executes all 5 iterations cleanly!
      dv.setUint32(MSR, 0x00002000, true);
      assert.equal(fnFpLoop(0), 0);
      assert.equal(fpTrapCount, 1, "no FP traps when MSR.FP=1");
      assert.equal(dv.getUint32(GPR(3), true), 104);
      assert.equal(dv.getUint32(SPR(9), true), 0);
      assert.deepEqual([dv.getFloat64(PS(1, 0), true), dv.getFloat64(PS(1, 1), true)], [16.0, 22.0]);

      // 10c: 64-bit i64.add carry ops (addc, adde with RD==RA, subfc, subfe) + s_xer_ca_rc in cyclic CFG
      const XER_CA = 0x0350;
      const fnCarry = makeTestInstance(Buffer.from(parsed.CARRY_I64_LOOP, "hex"), memory);
      u8.fill(0, 0, 0x1500);
      // 3 iterations of 64-bit add: (r5:r3) += (r6:r4) where r3=0xffffffff, r4=2 -> carries into r5!
      // iter1: r3=1 (CA=1), r5=0x10+0+1=0x11 (CA=0)
      // iter2: r3=3 (CA=0), r5=0x11+0+0=0x11 (CA=0)
      // iter3: r3=5 (CA=0), r5=0x11+0+0=0x11 (CA=0)
      // Wait: make r4=0x80000001 so carries happen on iter1 (0x80000000, CA=1) and iter2 (1, CA=1)!
      // Start: (0x0000000a, 0xffffffff) + 3 * (0x00000001, 0x80000001)
      //   = 0x0000000a_ffffffff + 0x00000004_80000003 = 0x0000000f_80000002!
      dv.setUint32(GPR(3), 0xffffffff, true);
      dv.setUint32(GPR(4), 0x80000001, true);
      dv.setUint32(GPR(5), 0x0000000a, true);
      dv.setUint32(GPR(6), 0x00000001, true);
      // B1: subfc r7, r8(0), r9(0) -> r7 = 0, CA = 1; then subfe r10, r11(0xffffffff), r12(0xffffffff) -> ~0xffffffff+0xffffffff+1 = 0x1_00000000 -> r10 = 0, CA = 1!
      dv.setUint32(GPR(8), 0, true);
      dv.setUint32(GPR(9), 0, true);
      dv.setUint32(GPR(11), 0xffffffff, true);
      dv.setUint32(GPR(12), 0xffffffff, true);
      dv.setUint32(SPR(9), 3, true); // CTR = 3
      dv.setInt32(DC, 100, true);
      assert.equal(fnCarry(0), 0);
      assert.equal(dv.getUint32(GPR(3), true), 0x80000002, "64-bit addc low word");
      assert.equal(dv.getUint32(GPR(5), true), 0x0000000f, "64-bit adde high word with RD==RA");
      assert.equal(dv.getUint32(GPR(7), true), 0, "subfc 0 - 0 = 0");
      assert.equal(dv.getUint32(GPR(10), true), 0, "subfe 0xffffffff - 0xffffffff + CA(1) = 0");
      assert.equal(dv.getUint8(XER_CA), 1, "cached s_xer_ca_rc flushed final CA=1");

      // Also test borrow (CA=0): subfc r7, r8(5), r9(2) -> r7=0xfffffffd, CA=0; subfe r10, r11(1), r12(1) -> ~1+1+0 = 0xffffffff, CA=0
      u8.fill(0, 0, 0x1500);
      dv.setUint32(GPR(3), 0, true); dv.setUint32(GPR(4), 1, true);
      dv.setUint32(GPR(5), 0, true); dv.setUint32(GPR(6), 0, true);
      dv.setUint32(GPR(8), 5, true); dv.setUint32(GPR(9), 2, true);
      dv.setUint32(GPR(11), 1, true); dv.setUint32(GPR(12), 1, true);
      dv.setUint32(SPR(9), 1, true);
      dv.setUint8(XER_CA, 1); // pre-seed CA=1 to verify flush writes 0!
      dv.setInt32(DC, 100, true);
      assert.equal(fnCarry(0), 0);
      assert.equal(dv.getUint32(GPR(7), true), 0xfffffffd, "subfc 2 - 5 = -3");
      assert.equal(dv.getUint32(GPR(10), true), 0xffffffff, "subfe 1 - 1 + CA(0) = -1");
      assert.equal(dv.getUint8(XER_CA), 0, "cached s_xer_ca_rc flushed final CA=0");
    }

    // --- 11. Cyclic CFG inner self-loops + K=2/K=5 minimal dispatchers + GQR1..7 quantized-first + self_loop FP addr cache ---
    {
      // 11a: Inner local self-loop (B1->B1) + K=2 direct br_if dispatcher (NO br_table!)
      const modK2 = remapCrTable(parsed.CFG_SELF_AND_K2).bytes;
      const fnK2 = makeTestInstance(modK2, memory);
      u8.fill(0, 0, 0x1500);
      // Start: r3=0, r4=3, r5=3 ->
      //  B0: r3=100; B1 runs 3x (r3=103, r4=0); B2: r5=2 (>1) -> B0!
      //  B0: r3=203; B1 runs 1x (r4=-1, r3=204); B2: r5=1 (not >1) -> B3!
      //  B3: r4=2, r5==1 -> B1 (via K=2 direct br_if)!
      //  B1 runs 2x (r3=206, r4=0); B2: r5=0 (not >1) -> B3!
      //  B3: r4=2, r5!=1 -> exit (0x8002502c)!
      dv.setUint32(GPR(3), 0, true);
      dv.setUint32(GPR(4), 3, true);
      dv.setUint32(GPR(5), 3, true);
      dv.setInt32(DC, 200, true);
      assert.equal(fnK2(0), 0);
      assert.equal(dv.getUint32(GPR(3), true), 206, "K=2 inner self-loop + outer [0,1] dispatch exact r3");
      assert.equal(dv.getUint32(GPR(5), true), 0);
      assert.equal(dv.getUint32(NPC, true), 0x8002502c, "K=2 normal exit npc");

      // Mid-self-loop downcount exhaustion: r4=10, DC=8 -> runs B0 (1), B1 (4, dc=3>0), B1 (4, dc=-1<=0) -> exits to B1 PC!
      u8.fill(0, 0, 0x1500);
      dv.setUint32(GPR(3), 0, true);
      dv.setUint32(GPR(4), 10, true);
      dv.setUint32(GPR(5), 2, true);
      dv.setInt32(DC, 8, true);
      assert.equal(fnK2(0), 0);
      assert.equal(dv.getUint32(GPR(3), true), 102, "mid-self-loop downcount exit stops after 2 iterations");
      assert.equal(dv.getUint32(GPR(4), true), 8);
      assert.equal(dv.getUint32(NPC, true), 0x80025004, "mid-self-loop downcount exit preserves B1 npc");

      // 11b: K=5 compact br_table over 10 blocks (targets [0,1,2,3,4])
      const fnK5 = makeTestInstance(remapCrTable(parsed.CFG_K5_COMPACT_BRTABLE).bytes, memory);
      u8.fill(0, 0, 0x1500);
      // Start at B0 with r3=0, r4=5:
      //  B0 (r3|=1) -> B5: r4=4 -> B4 (r3|=16) -> B5: r4=3 -> B3 (r3|=8) -> B5: r4=2 -> B2 (r3|=4) -> B5: r4=1 -> B1 (r3|=2) -> B5: r4=0 -> B0 (r3+=1) -> B5: r4=-1 -> exit!
      //  Total r3 = 1 + 16 + 8 + 4 + 2 + 1 = 32!
      dv.setUint32(GPR(3), 0, true);
      dv.setUint32(GPR(4), 5, true);
      dv.setInt32(DC, 200, true);
      assert.equal(fnK5(0), 0);
      assert.equal(dv.getUint32(GPR(3), true), 32, "K=5 compact br_table hits all 5 headers [0..4] accurately");
      assert.equal(dv.getUint32(NPC, true), 0x80026064, "K=5 normal exit npc");

      // 11c: GQR1..7 quantized-first psq_l/psq_st (both quantized S16 and float type-0 fallback on MEM1 & MEM2, paired & unpaired!)
      const fnQf = makeTestInstance(Buffer.from(parsed.PSQ_GQR_QUANT_FIRST, "hex"), memory);
      const runQf = (baseEa, gqr5, gqr6, hostOff) => {
        u8.fill(0, 0, 0x1500);
        u8.fill(0, hostOff, hostOff + 32);
        dv.setUint32(MSR, 0x00002000, true);
        dv.setUint32(SPR(920), 0xa0000000, true); // HID2.LSQE | HID2.PSE
        dv.setUint32(SPR(912 + 5), gqr5, true);
        dv.setUint32(SPR(912 + 6), gqr6, true);
        dv.setUint32(GPR(3), baseEa, true);
        // Dequant (0x2000) and quant (0x2100) scale tables (scale 0 = 1.0, scale 1 = 0.5 / 2.0)
        dv.setFloat32(0x2000, 1.0, true); dv.setFloat32(0x2004, 0.5, true);
        dv.setFloat32(0x2100, 1.0, true); dv.setFloat32(0x2104, 2.0, true);
        dv.setFloat64(PS(1, 0), -7.25, true); dv.setFloat64(PS(1, 1), 99.0, true);
        dv.setFloat64(PS(3, 0), 123.5, true); dv.setFloat64(PS(3, 1), -45.5, true);
        assert.equal(fnQf(0), 0);
      };
      // MEM1: GQR5 = float type 0 (unpaired W=1 store+load!), GQR6 = S16 scale 1 (paired store+load!)
      runQf(0x80000400, 0x00000000, 0x01070107, RAM + 0x400);
      assert.equal(dv.getFloat64(PS(2, 0), true), -7.25, "GQR5 unpaired float fallback round-trip on MEM1");
      assert.equal(dv.getFloat64(PS(2, 1), true), 1.0, "GQR5 unpaired load sets ps1=1.0");
      assert.equal(dv.getFloat64(PS(4, 0), true), 123.5, "GQR6 paired S16 scale=1 round-trip on MEM1 ps0");
      assert.equal(dv.getFloat64(PS(4, 1), true), -45.5, "GQR6 paired S16 scale=1 round-trip on MEM1 ps1");

      // MEM2: GQR5 = float type 0 (unpaired W=1), GQR6 = float type 0 (paired W=0)
      runQf(0x90000400, 0x00000000, 0x00000000, EXRAM + 0x400);
      assert.equal(dv.getFloat64(PS(2, 0), true), -7.25, "GQR5 unpaired float fallback on Wii MEM2");
      assert.equal(dv.getFloat64(PS(4, 0), true), 123.5, "GQR6 paired float fallback on Wii MEM2 ps0");
      assert.equal(dv.getFloat64(PS(4, 1), true), -45.5, "GQR6 paired float fallback on Wii MEM2 ps1");

      // 11d: GQR0 self_loop with WasmFpAddressCache base reuse
      const fnSl = makeTestInstance(Buffer.from(parsed.SELF_LOOP_FP_ADDR_CACHE, "hex"), memory);
      u8.fill(0, 0, 0x1500);
      dv.setUint32(MSR, 0x00002000, true);
      dv.setUint32(SPR(920), 0xa0000000, true);
      dv.setUint32(SPR(912 + 0), 0, true); // GQR0 = float
      dv.setUint32(GPR(3), 0x80000500, true);
      dv.setUint32(SPR(9), 3, true); // CTR = 3 iterations (48 bytes = 12 floats)
      dv.setInt32(DC, 200, true);
      for (let k = 0; k < 12; k++) {
        dv.setFloat32(RAM + 0x500 + k * 4, k + 1, false); // big-endian float!
      }
      assert.equal(fnSl(0), 0);
      // ps0 sums: (1+3) + (5+7) + (9+11) = 36; ps1 sums: (2+4) + (6+8) + (10+12) = 42
      assert.equal(dv.getFloat64(PS(3, 0), true), 36.0, "self_loop WasmFpAddressCache ps0 sum");
      assert.equal(dv.getFloat64(PS(3, 1), true), 42.0, "self_loop WasmFpAddressCache ps1 sum");
      assert.equal(dv.getUint32(GPR(3), true), 0x80000530, "self_loop r3 advanced 3*16");
      assert.equal(dv.getUint32(SPR(9), true), 0, "self_loop CTR=0");
    }

    // --- 12. Inline mtmsr / rfi MUST NOT tail-chain into stale s_wasm_fast_chain slots ---
    {
      const PC = 0x0340;
      const FEAT = 0x0364;
      const SLOTS_BASE = 0x40000;
      const BUDGET_ADDR = 0x3f000;
      const tbl = new WebAssembly.Table({ initial: 16, element: "anyfunc" });
      let poisonCalls = 0;

      // Poison target: calls env.system import so any accidental tail-chain immediately trips!
      const poisonBytes = Buffer.from(parsed.FAST_CHAIN_C, "hex");
      const fnPoison = makeTestInstance(poisonBytes, memory, {
        tbl,
        lfs: () => {
          poisonCalls++;
          return 1;
        },
      });
      const modMtmsrStandalone = Uint8Array.from(Buffer.from(parsed.FC_HAZARD_STANDALONE_MTMSR, "hex"));
      const modRfiStandalone = Uint8Array.from(Buffer.from(parsed.FC_HAZARD_STANDALONE_RFI, "hex"));
      const modCycCfgMtmsr = Uint8Array.from(Buffer.from(parsed.FC_HAZARD_CYCLIC_CFG_MTMSR, "hex"));
      const modCycCfgRfi = Uint8Array.from(Buffer.from(parsed.FC_HAZARD_CYCLIC_CFG_RFI, "hex"));
      const modPartialNoDc = Uint8Array.from(Buffer.from(parsed.FC_HAZARD_PARTIAL_NODC, "hex"));
      const modDcbf = Uint8Array.from(Buffer.from(parsed.FC_HAZARD_DCBF, "hex"));
      const modMtsprHid0 = Uint8Array.from(Buffer.from(parsed.FC_HAZARD_MTSPR_HID0, "hex"));
      const modAllHazardBatch = Uint8Array.from(Buffer.from(parsed.FC_HAZARD_ALL_BATCH, "hex"));
      const modSingleHazardBatch = Uint8Array.from(Buffer.from(parsed.FC_HAZARD_SINGLE_BATCH, "hex"));

      // Standalone hazard / partial-no-dc / all-hazard batch modules must not even import env.tbl!
      for (const [label, modBytes] of [
        ["standalone mtmsr", modMtmsrStandalone],
        ["standalone rfi", modRfiStandalone],
        ["cyclic CFG mtmsr", modCycCfgMtmsr],
        ["cyclic CFG rfi", modCycCfgRfi],
        ["partial internal_dc=0 block", modPartialNoDc],
        ["standalone dcbf hazard", modDcbf],
        ["standalone mtspr HID0 hazard", modMtsprHid0],
        ["all-hazard batch (size=2)", modAllHazardBatch],
        ["single-hazard batch (size=1)", modSingleHazardBatch],
      ]) {
        const imports = WebAssembly.Module.imports(new WebAssembly.Module(modBytes));
        assert.equal(
          imports.some((imp) => imp.kind === "table"),
          false,
          `${label} must not import env.tbl`
        );
      }

      const fnMtmsrStandalone = makeTestInstance(modMtmsrStandalone, memory);
      const fnRfiStandalone = makeTestInstance(modRfiStandalone, memory);
      const fnCycCfgMtmsr = makeTestInstance(remapCrTable(parsed.FC_HAZARD_CYCLIC_CFG_MTMSR).bytes, memory);
      const fnCycCfgRfi = makeTestInstance(remapCrTable(parsed.FC_HAZARD_CYCLIC_CFG_RFI).bytes, memory);
      const fnMixedBatch = makeTestInstance(remapCrTable(parsed.FC_HAZARD_MIXED_BATCH).bytes, memory, { tbl });
      const fnTmplFirstBatch = makeTestInstance(Buffer.from(parsed.FC_HAZARD_TMPL_FIRST_BATCH, "hex"), memory, { tbl });
      const fnAllHazardBatch = makeTestInstance(modAllHazardBatch, memory);
      const fnSingleHazardBatch = makeTestInstance(modSingleHazardBatch, memory);
      tbl.set(1, fnMixedBatch);
      tbl.set(2, fnPoison);
      tbl.set(3, fnTmplFirstBatch);

      const clearFastSlots = () => {
        for (let i = 0; i < 8192; i++) {
          const off = SLOTS_BASE + i * 16;
          dv.setUint32(off, 0xffffffff, true);
          dv.setUint32(off + 4, 0, true);
          dv.setUint32(off + 8, 0, true);
        }
      };
      const setFastSlot = (pc, handle, arg = 0) => {
        const idx = (((pc >>> 2) ^ (pc >>> 13)) & 8191);
        const off = SLOTS_BASE + idx * 16;
        dv.setUint32(off, pc >>> 0, true);
        dv.setUint32(off + 4, handle >>> 0, true);
        dv.setUint32(off + 8, arg >>> 0, true);
      };

      // 12a: Standalone mtmsr (changes DR/IR -> feature_flags 3->0 and enables MSR.EE)
      u8.fill(0, 0, 0x1500);
      clearFastSlots();
      setFastSlot(0x80030008, 2, 0); // poison next_pc
      dv.setUint32(PC, 0x80030000, true);
      dv.setUint32(MSR, 0x00002030, true); // FP=1, DR=1, IR=1, EE=0, PR=0
      dv.setUint32(FEAT, 0x3, true);
      dv.setUint32(GPR(3), 0x00008000, true); // EE=1, DR=0, IR=0
      dv.setInt32(DC, 100, true);
      dv.setUint32(BUDGET_ADDR, 10, true);
      assert.equal(fnMtmsrStandalone(0), 0);
      assert.equal(poisonCalls, 0, "standalone mtmsr must never chain into stale slot");
      assert.equal(dv.getUint32(MSR, true), 0x00008000);
      assert.equal(dv.getUint32(FEAT, true), 0x0, "mtmsr updates feature_flags inline");
      assert.equal(dv.getUint32(NPC, true), 0x80030008);
      assert.equal(dv.getUint32(GPR(6), true), 1);
      assert.equal(dv.getUint32(BUDGET_ADDR, true), 0x8000000a, "EmitApplyMsrFromLocal cancels hop_budget bit 31 inline");

      // 12b: Standalone rfi (changes DR/IR -> feature_flags 0->3 and enables MSR.EE)
      u8.fill(0, 0, 0x1500);
      clearFastSlots();
      setFastSlot(0x80039000, 2, 0); // poison SRR0 target
      dv.setUint32(PC, 0x80031000, true);
      dv.setUint32(MSR, 0x00000000, true);
      dv.setUint32(FEAT, 0x0, true);
      dv.setUint32(SPR(26), 0x80039000, true); // SRR0
      dv.setUint32(SPR(27), 0x0000b032, true); // SRR1: EE=1, FP=1, DR=1, IR=1, RI=1
      dv.setInt32(DC, 100, true);
      dv.setUint32(BUDGET_ADDR, 10, true);
      assert.equal(fnRfiStandalone(0), 0);
      assert.equal(poisonCalls, 0, "standalone rfi must never chain into stale slot");
      assert.equal(dv.getUint32(FEAT, true), 0x3, "rfi updates feature_flags inline");
      assert.equal(dv.getUint32(NPC, true), 0x80039000);
      assert.equal(dv.getUint32(GPR(7), true), 1);
      assert.equal(dv.getUint32(BUDGET_ADDR, true), 0x8000000a, "rfi cancels hop_budget bit 31 inline");

      // 12c: Mixed br_table batch — normal slot 0 chains INTO mtmsr slot 1 (1 hop), then slot 1 MUST stop!
      u8.fill(0, 0, 0x1500);
      clearFastSlots();
      setFastSlot(0x80030000, 1, 1); // slot 0 target -> batch slot 1 (mtmsr)
      setFastSlot(0x80030008, 2, 0); // mtmsr next_pc -> POISON (stale feature_flags slot!)
      dv.setUint32(PC, 0x80032000, true);
      dv.setUint32(MSR, 0x00002030, true);
      dv.setUint32(FEAT, 0x3, true);
      dv.setUint32(GPR(3), 0x00008000, true);
      dv.setInt32(DC, 100, true);
      dv.setUint32(BUDGET_ADDR, 10, true);
      assert.equal(fnMixedBatch(0), 0);
      assert.equal(poisonCalls, 0, "batched mtmsr must NOT tail-chain into poisoned slot");
      assert.equal(dv.getUint32(GPR(5), true), 1, "normal slot 0 ran before chaining");
      assert.equal(dv.getUint32(GPR(6), true), 1, "chained mtmsr slot 1 ran");
      assert.equal(dv.getUint32(PC, true), 0x80030000, "pc committed on normal->mtmsr hop");
      assert.equal(dv.getUint32(NPC, true), 0x80030008, "mtmsr wrote next npc");
      assert.equal(dv.getUint32(FEAT, true), 0x0, "mtmsr updated feature_flags");
      assert.equal(dv.getUint32(BUDGET_ADDR, true), 9, "exactly 1 hop (normal->mtmsr), 0 hops after mtmsr");

      // 12d: Mixed br_table batch — rfi slot 2 returns directly without chaining
      u8.fill(0, 0, 0x1500);
      clearFastSlots();
      setFastSlot(0x8003a000, 2, 0); // poison SRR0
      dv.setUint32(MSR, 0x00000000, true);
      dv.setUint32(FEAT, 0x0, true);
      dv.setUint32(SPR(26), 0x8003a000, true);
      dv.setUint32(SPR(27), 0x0000b032, true);
      dv.setInt32(DC, 100, true);
      dv.setUint32(BUDGET_ADDR, 10, true);
      assert.equal(fnMixedBatch(2), 0);
      assert.equal(poisonCalls, 0, "batched rfi must NOT tail-chain into poisoned slot");
      assert.equal(dv.getUint32(FEAT, true), 0x3);
      assert.equal(dv.getUint32(NPC, true), 0x8003a000);
      assert.equal(dv.getUint32(BUDGET_ADDR, true), 10, "0 hops consumed after batched rfi");

      // 12e: Mixed br_table batch — acyclic CFG ExitBranch mtmsr (slot 3) & rfi (slot 4)
      u8.fill(0, 0, 0x1500);
      clearFastSlots();
      setFastSlot(0x80033018, 2, 0); // poison CFG mtmsr exit
      dv.setUint32(MSR, 0x00002030, true);
      dv.setUint32(FEAT, 0x3, true);
      dv.setUint32(GPR(4), 0, true); // branch taken -> b1 (mtmsr ExitBranch)
      dv.setUint32(GPR(3), 0x00008000, true);
      dv.setInt32(DC, 100, true);
      dv.setUint32(BUDGET_ADDR, 10, true);
      assert.equal(fnMixedBatch(3), 0);
      assert.equal(poisonCalls, 0, "batched acyclic CFG ExitBranch mtmsr must NOT tail-chain");
      assert.equal(dv.getUint32(GPR(8), true), 1);
      assert.equal(dv.getUint32(FEAT, true), 0x0);
      assert.equal(dv.getUint32(NPC, true), 0x80033018);
      assert.equal(dv.getUint32(BUDGET_ADDR, true), 10);

      u8.fill(0, 0, 0x1500);
      clearFastSlots();
      setFastSlot(0x8003b000, 2, 0); // poison CFG rfi exit
      dv.setUint32(MSR, 0x00000000, true);
      dv.setUint32(FEAT, 0x0, true);
      dv.setUint32(GPR(4), 0, true); // branch taken -> b1 (rfi ExitBranch)
      dv.setUint32(SPR(26), 0x8003b000, true);
      dv.setUint32(SPR(27), 0x0000b032, true);
      dv.setInt32(DC, 100, true);
      dv.setUint32(BUDGET_ADDR, 10, true);
      assert.equal(fnMixedBatch(4), 0);
      assert.equal(poisonCalls, 0, "batched acyclic CFG ExitBranch rfi must NOT tail-chain");
      assert.equal(dv.getUint32(GPR(8), true), 1);
      assert.equal(dv.getUint32(FEAT, true), 0x3);
      assert.equal(dv.getUint32(NPC, true), 0x8003b000);
      assert.equal(dv.getUint32(BUDGET_ADDR, true), 10);

      // 12f: Cyclic CFG ExitBranch mtmsr & rfi (standalone with fast_chain_slots/budget enabled)
      u8.fill(0, 0, 0x1500);
      clearFastSlots();
      setFastSlot(0x80035018, 2, 0); // poison cyclic CFG mtmsr exit
      dv.setUint32(MSR, 0x00002030, true);
      dv.setUint32(FEAT, 0x3, true);
      dv.setUint32(GPR(4), 0, true);
      dv.setUint32(GPR(3), 0x00008000, true);
      dv.setInt32(DC, 100, true);
      dv.setUint32(BUDGET_ADDR, 10, true);
      assert.equal(fnCycCfgMtmsr(0), 0);
      assert.equal(poisonCalls, 0, "cyclic CFG ExitBranch mtmsr must NOT tail-chain");
      assert.equal(dv.getUint32(GPR(8), true), 1);
      assert.equal(dv.getUint32(FEAT, true), 0x0);
      assert.equal(dv.getUint32(NPC, true), 0x80035018);
      assert.equal(dv.getUint32(BUDGET_ADDR, true), 0x8000000a);

      u8.fill(0, 0, 0x1500);
      clearFastSlots();
      setFastSlot(0x8003c000, 2, 0); // poison cyclic CFG rfi exit
      dv.setUint32(MSR, 0x00000000, true);
      dv.setUint32(FEAT, 0x0, true);
      dv.setUint32(GPR(4), 0, true);
      dv.setUint32(SPR(26), 0x8003c000, true);
      dv.setUint32(SPR(27), 0x0000b032, true);
      dv.setInt32(DC, 100, true);
      dv.setUint32(BUDGET_ADDR, 10, true);
      assert.equal(fnCycCfgRfi(0), 0);
      assert.equal(poisonCalls, 0, "cyclic CFG ExitBranch rfi must NOT tail-chain");
      assert.equal(dv.getUint32(GPR(8), true), 1);
      assert.equal(dv.getUint32(FEAT, true), 0x3);
      assert.equal(dv.getUint32(NPC, true), 0x8003c000);
      assert.equal(dv.getUint32(BUDGET_ADDR, true), 0x8000000a);

      // 12g: Partial / internal_downcount_amount==0 block in mixed batch (slot 5) must NOT chain!
      u8.fill(0, 0, 0x1500);
      clearFastSlots();
      setFastSlot(0x80030000, 2, 0); // poison target of norm_ops
      dv.setInt32(DC, 100, true);
      dv.setUint32(BUDGET_ADDR, 10, true);
      assert.equal(fnMixedBatch(5), 0);
      assert.equal(poisonCalls, 0, "partial internal_dc=0 block in mixed batch must NOT tail-chain");
      assert.equal(dv.getUint32(GPR(5), true), 1);
      assert.equal(dv.getInt32(DC, true), 100, "internal_dc=0 block leaves downcount untouched");
      assert.equal(dv.getUint32(BUDGET_ADDR, true), 10, "0 hops consumed on partial internal_dc=0 block");

      // 12h: Templated mtmsr (slot 0, row in WasmBodyTemplate::LOCAL) BEFORE normal fallthrough-to-$chain_exit (slot 1)
      const ROW_ADDR = 0x38000; // 64-byte aligned literal row
      const tmplWords = Buffer.from(parsed.FC_HAZARD_TMPL_WORDS, "hex");
      u8.set(tmplWords, ROW_ADDR);
      u8.fill(0, 0, 0x1500);
      clearFastSlots();
      setFastSlot(0x80030000, 3, ROW_ADDR | 0); // slot 1 (normal) chains into templated mtmsr slot 0
      setFastSlot(0x80030008, 2, 0);            // mtmsr next_pc -> POISON
      dv.setUint32(MSR, 0x00002030, true);
      dv.setUint32(FEAT, 0x3, true);
      dv.setUint32(GPR(3), 0x00008000, true);
      dv.setInt32(DC, 100, true);
      dv.setUint32(BUDGET_ADDR, 10, true);
      assert.equal(fnTmplFirstBatch(1), 0); // normal slot 1 (last case, falls through to $chain_exit) -> chains to slot 0 (templated mtmsr) -> stops!
      assert.equal(poisonCalls, 0, "templated mtmsr in mixed batch must NOT tail-chain");
      assert.equal(dv.getUint32(GPR(5), true), 1);
      assert.equal(dv.getUint32(GPR(6), true), 1);
      assert.equal(dv.getUint32(FEAT, true), 0x0);
      assert.equal(dv.getUint32(NPC, true), 0x80030008);
      assert.equal(dv.getUint32(BUDGET_ADDR, true), 9, "1 hop into templated mtmsr, 0 hops out");

      // 12i: All-hazard multi-case batch (has_chain_exit=false, size=2) & single-case hazard batch (size=1)
      u8.fill(0, 0, 0x1500);
      clearFastSlots();
      setFastSlot(0x80030008, 2, 0);
      setFastSlot(0x8003d000, 2, 0);
      dv.setUint32(MSR, 0x00002030, true);
      dv.setUint32(FEAT, 0x3, true);
      dv.setUint32(GPR(3), 0x00008000, true);
      dv.setInt32(DC, 100, true);
      dv.setUint32(BUDGET_ADDR, 10, true);
      assert.equal(fnAllHazardBatch(0), 0);
      assert.equal(poisonCalls, 0);
      assert.equal(dv.getUint32(FEAT, true), 0x0);
      assert.equal(dv.getUint32(NPC, true), 0x80030008);

      dv.setUint32(SPR(26), 0x8003d000, true);
      dv.setUint32(SPR(27), 0x0000b032, true);
      assert.equal(fnAllHazardBatch(1), 0);
      assert.equal(poisonCalls, 0);
      assert.equal(dv.getUint32(FEAT, true), 0x3);
      assert.equal(dv.getUint32(NPC, true), 0x8003d000);

      dv.setUint32(GPR(3), 0x00008000, true);
      assert.equal(fnSingleHazardBatch(0), 0);
      assert.equal(poisonCalls, 0);
      assert.equal(dv.getUint32(FEAT, true), 0x0);
      assert.equal(dv.getUint32(NPC, true), 0x80030008);
    }
  }
);
