// SPDX-License-Identifier: GPL-2.0-or-later

import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('discio worker guards batched IDB JIT cache flushes across identity resets', () => {
  const workerSrc = readFileSync(join(root, 'src/upstream-discio-worker.js'), 'utf8');
  assert.match(workerSrc, /let dolphinJitIdbGeneration = 0;/);
  assert.match(workerSrc, /const gen = dolphinJitIdbGeneration;/);
  assert.match(workerSrc, /if \(gen !== dolphinJitIdbGeneration\)/);
  assert.match(
    workerSrc,
    /if \(identity\.reset\)\s*\{[\s\S]*?dolphinJitIdbGeneration \+= 1;[\s\S]*?dolphinJitIdbWriteQueue\.length = 0;[\s\S]*?dolphinJitIdbWritesPending = 0;/
  );
});

test('retrom PPC WASM JIT perf overlay preserves safety invariants and stays strictly generic', () => {
  const patch = readFileSync(
    join(root, 'patches/dolphin-wasm/retrom/0002-retrom-ppc-wasm-jit-perf.patch'),
    'utf8'
  );

  // GPFifo bulk burst re-checks capability per iteration, checks wp >= cp_base, and guards overflow.
  assert.match(
    patch,
    /while \(pipe_count >= GATHER_PIPE_SIZE && command_processor\.CanBulkGatherPipeBurst\(\)\)/
  );
  assert.match(patch, /wp < cp_base \|\| wp > cp_end \|\|/);
  assert.match(
    patch,
    /rwd > fifo_span \|\| chunk > static_cast<size_t>\(fifo_span - rwd\) \|\|\s*\n\+\s*\(fifo\.bFF_HiWatermarkInt\.load/
  );
  assert.match(
    patch,
    /const u32 next_wp = \(burst_bytes > cp_end - wp\) \? cp_base : wp \+ burst_bytes;/
  );

  // Cross-block gather pipe flush before non-WASM MMIO / FP / interpreter transitions.
  assert.match(patch, /CachedInterpreter::Interpret\([\s\S]*?FlushGatherPipeIfPending/);
  assert.match(patch, /CachedInterpreter::InterpretAndCheckExceptions\([\s\S]*?FlushGatherPipeIfPending/);
  assert.match(patch, /CachedInterpreter::HLEFunction\([\s\S]*?FlushGatherPipeIfPending/);
  assert.match(patch, /DolphinWeb_CachedInterpreterLfs\([\s\S]*?FlushGatherPipeIfPending/);
  assert.match(patch, /DolphinWeb_CachedInterpreterStfs\([\s\S]*?FlushGatherPipeIfPending/);
  assert.match(patch, /DolphinWeb_CachedInterpreterLfd\([\s\S]*?FlushGatherPipeIfPending/);
  assert.match(patch, /DolphinWeb_CachedInterpreterFctiwz\([\s\S]*?FlushGatherPipeIfPending/);

  // Paired-single scalar mul/madd broadcasts FC[scalar_lane] via SIMD128 before writing FD (FD==FC safe).
  assert.match(
    patch,
    /void EmitPairedSingleScalarMulAdd[\s\S]*?EmitLoadPsV128\(body, layout, inst\.FC\);[\s\S]*?EmitSimdOp\(body, 0x0du\);[\s\S]*?EmitStorePsV128Suffix\(body, layout, inst\.FD\);/
  );
  // Bug 1/2 correctness invariants: CR forwarding on CTR+CR branches & back-edge cold-exit CR liveness.
  assert.match(patch, /void EmitCrBit\([\s\S]*?std::optional<u32> cr_field = std::nullopt\)/);
  assert.match(patch, /const auto edge_live_with_exits = \[&\]\(s32 tidx, s32 src_bi\)/);
  // Fast-chaining return_call_indirect & full v128 FPR register cache + SIMD128 quantized psq_l.
  assert.match(patch, /void EmitFastChainTailCall\([\s\S]*?0x13\);  \/\/ return_call_indirect/);
  assert.match(patch, /void CancelWasmFastChainBudget\(\)/);
  // Inline mtmsr/rfi fast-chain hazard safety: never tail-chain across MSR/feature_flags mutations.
  assert.match(patch, /bool IsWasmFastChainHazardOp\(const PPCAnalyst::CodeOp& op\)/);
  assert.match(
    patch,
    /if \(layout\.fast_chain_budget_addr != 0\)[\s\S]*?0x80000000u[\s\S]*?layout\.fast_chain_budget_addr/
  );
  assert.match(patch, /const bool block_chain_safe = internal_downcount_amount != 0 && !has_chain_hazard;/);
  assert.match(patch, /if \(!block_chain_safe\)\s*\n\+\s*body\.push_back\(0x0f\);/);
  assert.match(patch, /if \(!is_cyclic_loop && fast_chain_enabled && fuse_end_block_pre &&/);
  assert.match(
    patch,
    /DolphinWeb_CachedInterpreterFastOsInterruptCall\([\s\S]*?\{\s*\n\+\s*CancelWasmFastChainBudget\(\);/
  );
  assert.match(patch, /!IsWasmFastChainHazardOp\(m_code_buffer\[0\]\)/);
  assert.match(patch, /constexpr u32 WASM_F64_SCRATCH_LOCAL = WASM_SIMD_SCRATCH_LOCAL \+ 1;/);
  assert.match(patch, /void EmitQuantizedLoadPairedFromLocal3\(/);
  assert.match(patch, /void EmitQuantizedStorePairedToLocal3\(/);
  assert.match(patch, /void EmitPsqGenericQuantized\(/);
  assert.match(patch, /constexpr u32 WASM_XER_CA_LOCAL = 5;/);
  assert.match(patch, /const bool allow_hot_single_op_chain =/);
  assert.match(patch, /std::vector<bool> block_has_self_edge\(n, false\);/);
  assert.match(patch, /if \(dispatch_targets\.size\(\) == 2\)/);
  assert.match(patch, /u64 rpo_vis = u64\{1\};/);
  assert.match(patch, /bool try_ram_float_fallback = false\)/);

  // mcrf (OPCD 19, SUBOP10 0) copies full 64-bit CR field directly (never falls into EmitCrLogical).
  assert.match(
    patch,
    /case 0:  \/\/ mcrf\s*\n\+\s*EmitStateStoreU32Prefix\(body\);\s*\n\+\s*EmitStateLoadI64\(body, CrFieldOffset\(layout, inst\.CRFS\)\);\s*\n\+\s*EmitStateStoreI64Suffix\(body, CrFieldOffset\(layout, inst\.CRFD\)\);\s*\n\+\s*return true;/
  );

  // OSInterrupt inline cache resets across Init/Shutdown/ClearCache/policy reset and re-verifies guest bytes.
  assert.match(patch, /void ResetOsInterruptCache\(\)/);
  assert.match(patch, /DolphinWeb_GetWasmCacheResetGeneration\(\)/);
  assert.match(patch, /GetOsInterruptInlineTarget\(u32 destination\)[\s\S]*?MatchOsInterruptFunctionAt\(destination\)/);

  // Indexed paired-single quantized load/store (psq_lx/psq_stx/psq_lux/psq_stux).
  assert.match(patch, /bool IsPairedQuantizedIndexedCandidate\(UGeckoInstruction inst\)/);
  assert.match(patch, /void EmitPairedQuantizedIndexedFloatMemory\(/);

  // CFG region compiler scopes cyclic loops to SCC(0), promotes super-hot acyclic DAGs via
  // Kahn topological sort with duplicate-edge guards, guards perfmon_off against MMCR0/1 writes,
  // and gates cold acyclic short blocks.
  assert.match(patch, /const bool root_on_cycle = \(on_cycle_mask & u64\{1\}\) != 0;/);
  assert.match(patch, /else if \(short_promoted \|\| prefix_count >= MIN_WASM_PREFIX_INSTRUCTIONS\)/);
  assert.match(patch, /raw_blocks\[i\]\.taken_idx != raw_blocks\[i\]\.fall_idx/);
  assert.match(patch, /spr == SPR_MMCR0 \|\| spr == SPR_MMCR1/);

  // Extended CFG instruction safety: OPCD 19 bclr uses BO_2/BI_2/LK_3; lmw/stmw track RD/RS..31;
  // WasmFpAddressCache resets across CFG entry/abort/exit and single-block abort/exit so Wii MEM2
  // EmitFpRamPaths never clobbers live GPR locals with borrowed slots from a prior block.
  assert.match(patch, /\(inst\.BO_2 & \(BO_DONT_CHECK_CONDITION \| BO_DONT_DECREMENT_FLAG\)\)/);
  assert.match(patch, /if \(op\.inst\.OPCD == 46 \|\| op\.inst\.OPCD == 47\)/);
  assert.match(patch, /const u32 first_r = op\.inst\.OPCD == 46 \? op\.inst\.RD : op\.inst\.RS;/);
  const addrResets = patch.match(/\+\s*s_fp_state_locals\.addresses = \{\};/g) ?? [];
  assert.ok(addrResets.length >= 5, `expected >= 5 s_fp_state_locals.addresses resets in 0002, got ${addrResets.length}`);

  // Direct-to-batch & 3-tier hot tables clear cleanly on Init() and ResetWasmBatches(), and
  // consume-once raw_pc_targets + prebatch_raw_seen verify 64-bit content hash and bound size.
  assert.match(patch, /struct HotSlot/);
  assert.match(patch, /struct PreBatchRawEntry/);
  assert.match(patch, /short_block_hot\.fill\(\{\}\);/);
  assert.match(patch, /super_hot_table\.fill\(\{\}\);/);
  assert.match(patch, /void CachedInterpreter::Init\(\)[\s\S]*?ResetWasmBatches\(true\);/);
  assert.match(patch, /void ClearPreBatch\(\)[\s\S]*?raw_pc_targets\.clear\(\);/);
  assert.match(patch, /if \(pool->raw_pc_targets\.size\(\) >= 8192\)/);
  assert.match(
    patch,
    /raw_hash = WasmTemplatePool::HashBytes64\(extracted_instructions\);[\s\S]*?it->second\.content_hash == raw_hash[\s\S]*?pool->raw_pc_targets\.erase\(it\);/
  );
  assert.match(patch, /rit->second\.content_hash == raw_hash/);

  // Strictly generic: no GameCube/Wii/VC title IDs in the perf patch.
  for (const gameId of [
    'GM8E01', 'GSAE01', 'PZLE01', 'GXXE01', 'GALE01', 'G4QE01',
    'R3IJ01', 'R3ME01', 'R3MJ01', 'RM3E01', 'RM3J01', 'NAJ8', 'NAAE',
  ]) {
    assert.equal(patch.includes(gameId), false, `patch must not branch on game ID ${gameId}`);
  }
});

test('candidate build script and quality workflow enforce deterministic patch ordering and invariant tests', () => {
  const buildScript = readFileSync(join(root, '.github/rpg-runtime/build-candidate.sh'), 'utf8');
  const workflow = readFileSync(join(root, '.github/workflows/retrom-quality.yml'), 'utf8');

  assert.match(
    buildScript,
    /LC_ALL=C find "\$root\/patches\/dolphin-wasm\/retrom" -maxdepth 1 -type f -name '\*\.patch' -print0 \| LC_ALL=C sort -z/
  );
  assert.match(buildScript, /tests\/retrom-jit-perf-invariants\.test\.mjs/);
  assert.match(
    buildScript,
    /RETROM_REQUIRE_NATIVE_TESTS=1 "\$node_bin" --test "\$root\/tests\/retrom-jit-codegen-exec\.test\.mjs"/
  );
  assert.match(workflow, /tests\/retrom-jit-perf-invariants\.test\.mjs/);
  assert.match(workflow, /apt-get install[^\n]*\sg\+\+\s+ninja-build\b/);
});

test('dual-core FIFO sync patch synchronizes GPReadEnable disable cleanly with seq_cst ordering', () => {
  const jitPatch = readFileSync(
    join(root, 'patches/dolphin-wasm/retrom/0002-retrom-ppc-wasm-jit-perf.patch'),
    'utf8'
  );
  assert.match(jitPatch, /diff --git a\/Source\/Core\/VideoCommon\/CommandProcessor\.h b\/Source\/Core\/VideoCommon\/CommandProcessor\.h/);
  assert.match(jitPatch, /\+\s*bool CanBulkGatherPipeBurst\(\) const/);
  assert.match(jitPatch, /\+\s*void GatherPipeBurstedBytes\(u32 burst_bytes\);/);

  const patch = readFileSync(
    join(root, 'patches/dolphin-wasm/retrom/0003-retrom-dualcore-fifo-sync.patch'),
    'utf8'
  );
  assert.match(patch, /const bool disabling_gp_read =/);
  assert.match(patch, /bFF_GPReadEnable\.store\(m_cp_ctrl_reg\.GPReadEnable, std::memory_order_seq_cst\)/);
  assert.match(patch, /bFF_GPReadEnable\.load\(std::memory_order_seq_cst\)/);
  assert.match(
    patch,
    /if \(disabling_gp_read && m_system\.IsDualCoreMode\(\) &&\s*\n\+\s*!m_system\.GetFifo\(\)\.UseDeterministicGPUThread\(\)\)\s*\n\+\s*\{[\s\S]*?m_system\.GetFifo\(\)\.RunGpu\(\);\s*\n\+\s*m_system\.GetFifo\(\)\.FlushGpu\(\);/
  );
  assert.match(patch, /if \(cp\.m_cp_ctrl_reg\.GPReadEnable\)\s*\n\+\s*system_\.GetFifo\(\)\.RunGpu\(\);/);
  assert.match(patch, /if \(fifo_\.bFF_GPReadEnable\.load\(std::memory_order_relaxed\)\)\s*\n\+\s*system_\.GetFifo\(\)\.RunGpu\(\);/);
  for (const gameId of ['GM8E01', 'GSAE01', 'PZLE01', 'GXXE01', 'GALE01', 'G4QE01']) {
    assert.equal(patch.includes(gameId), false, `FIFO patch must not branch on game ID ${gameId}`);
  }
});

test('WASM SIMD128 texture hash, SyncOnSkipIdle, and global SafeTextureCacheColorSamples=0 stay strictly generic', () => {
  const hashPatch = readFileSync(
    join(root, 'patches/dolphin-wasm/retrom/0004-retrom-wasm-simd128-texture-hash.patch'),
    'utf8'
  );
  const coreSrc = readFileSync(join(root, 'core/upstream/dolphin_web_core.cpp'), 'utf8');

  assert.match(hashPatch, /#include <wasm_simd128\.h>/);
  assert.match(hashPatch, /static u64 GetHash64_WasmSimd128\(const u8\* src, u32 len, u32 samples\)/);
  assert.match(hashPatch, /if \(samples != 0 && \(len \/ 8\) > samples\)\s*\n\+\s*return GetMurmurHash3\(src, len, samples\);/);
  assert.match(hashPatch, /wasm_v128_load\(p \+ 48\)/);
  assert.match(hashPatch, /#if defined\(__wasm_simd128__\)\s*\n\+\s*s_texture_hash_func = &GetHash64_WasmSimd128;/);
  assert.match(coreSrc, /Config::SetBase\(Config::GFX_SAFE_TEXTURE_CACHE_COLOR_SAMPLES, 0\);/);
  // Dual-core idle skipping must flush the GPU FIFO (matching upstream Dolphin's default)
  // so VI does not race past in-flight GPU work and drop presented frames.
  assert.match(coreSrc, /Config::SetBase\(Config::MAIN_SYNC_ON_SKIP_IDLE, true\);/);
  assert.doesNotMatch(
    coreSrc,
    /Config::Set(?:Base|BaseOrCurrent|Current)\(Config::MAIN_SYNC_ON_SKIP_IDLE,\s*false\)/
  );

  // No Retrom patch may override MAIN_SYNC_ON_SKIP_IDLE back to false, and the JIT perf
  // overlay must keep branchIsIdleLoop / CheckIdle exclusions intact on every loop, CFG,
  // and short-block promotion path so CheckIdle -> CoreTiming::Idle() -> FlushGpu() always runs.
  const retromPatchDir = join(root, 'patches/dolphin-wasm/retrom');
  for (const name of readdirSync(retromPatchDir).filter((f) => f.endsWith('.patch'))) {
    const patchText = readFileSync(join(retromPatchDir, name), 'utf8');
    assert.doesNotMatch(
      patchText,
      /MAIN_SYNC_ON_SKIP_IDLE,\s*false/,
      `${name} must not disable MAIN_SYNC_ON_SKIP_IDLE`
    );
  }
  const jitPatch = readFileSync(
    join(retromPatchDir, '0002-retrom-ppc-wasm-jit-perf.patch'),
    'utf8'
  );
  assert.match(
    jitPatch,
    /callback != AnyCallbackCast\(FastBranch\) && callback != AnyCallbackCast\(CheckIdle\)/
  );
  assert.match(jitPatch, /if \(term\.skip \|\| term\.inst\.OPCD != 16 \|\| term\.inst\.LK_2 \|\| term\.branchIsIdleLoop\)/);
  assert.match(jitPatch, /if \(lterm\.skip \|\| lterm\.branchIsIdleLoop\)/);
  assert.match(jitPatch, /if \(term\.skip \|\| term\.branchIsIdleLoop\)/);

  for (const gameId of ['GM8E01', 'GSAE01', 'PZLE01', 'GXXE01', 'GALE01', 'G4QE01']) {
    assert.equal(hashPatch.includes(gameId), false, `hash patch must not branch on game ID ${gameId}`);
    assert.equal(coreSrc.includes(gameId), false, `dolphin_web_core.cpp must not branch on game ID ${gameId}`);
  }
});

test('discio worker caps pre-warmed JIT warmup cleanly without raising shorter warmups', () => {
  const workerSrc = readFileSync(join(root, 'src/upstream-discio-worker.js'), 'utf8');
  assert.match(
    workerSrc,
    /const effectiveWarmup = dolphinJitCachePreWarmed\s*\?\s*Math\.min\(ppcWasmJitWarmupFrames, MINIMUM_PRE_JIT_FRAMES\)\s*:\s*ppcWasmJitWarmupFrames;/
  );
  assert.equal(
    workerSrc.includes('JIT warmup gate will be skipped on this session'),
    false,
    'pre-warmed log message must accurately describe capping rather than skipping'
  );
});

test('WebGPU async shader translation and GX pipeline compilation stay thread-safe, utility-synchronous, and strictly generic', () => {
  const asyncPatch = readFileSync(
    join(root, 'patches/dolphin-wasm/retrom/0005-retrom-webgpu-async-shader-pipeline.patch'),
    'utf8'
  );
  const coreSrc = readFileSync(join(root, 'core/upstream/dolphin_web_core.cpp'), 'utf8');
  const workerSrc = readFileSync(join(root, 'src/upstream-discio-worker.js'), 'utf8');

  // C++ patch invariants: background compiling enabled for WebGPU, Emscripten AsyncShaderCompiler
  // gated on bSupportsBackgroundCompiling, thread-safe glslang init & error tracking, deferred
  // video-thread-only cmd_stream emission, and WPL3 word-6 bit 1 GX usage flag.
  assert.match(asyncPatch, /g_backend_info\.bSupportsBackgroundCompiling = true;/);
  assert.match(asyncPatch, /if \(!g_backend_info\.bSupportsBackgroundCompiling\)\s*\n\+\s*return true;/);
  assert.match(asyncPatch, /static std::mutex s_glslang_init_mutex;/);
  assert.match(asyncPatch, /thread_local bool t_in_webgpu_async_compiler = false;/);
  assert.match(asyncPatch, /bool translated = false;/);
  assert.match(asyncPatch, /g_gfx->PrepareAsyncPipeline\(entry\.first\.get\(\)\);/);
  assert.match(
    asyncPatch,
    /const u32 pcfg_flags = cull_all \| \(cfg\.usage == AbstractPipelineUsage::GX \? 0x2u : 0u\);/
  );

  // Runtime config: SetVideoBackend("WebGPU-Real") normalizes s_video_backend to "WebGPU",
  // and EnsureRuntime enables AsynchronousSkipRendering + 2 compiler threads strictly for "WebGPU".
  assert.match(coreSrc, /if \(requested == "WebGPU-Real"\)\s*\n\s*\{\s*\n\s*s_video_backend = "WebGPU";/);
  assert.match(coreSrc, /const bool async_webgpu_shaders = \(s_video_backend == "WebGPU"\);/);
  assert.match(
    coreSrc,
    /Config::SetBase\(Config::GFX_SHADER_COMPILATION_MODE,\s*\n\s*async_webgpu_shaders \? ShaderCompilationMode::AsynchronousSkipRendering\s*\n\s*: ShaderCompilationMode::Synchronous\);/
  );
  assert.match(
    coreSrc,
    /Config::SetBase\(Config::GFX_SHADER_COMPILER_THREADS, async_webgpu_shaders \? 2 : 0\);/
  );

  // JS consumer: GX pipelines use createRenderPipelineAsync with WGPU_PIPELINE_PENDING sentinel;
  // Utility pipelines remain synchronous; passPipePending handles bind-group sampling switches.
  assert.match(workerSrc, /const WGPU_PIPELINE_PENDING = Symbol\("wgpu-pipeline-pending"\);/);
  assert.match(workerSrc, /const pcfgFlags = u\[6\];\s*\n\s*const isGx = \(pcfgFlags & 2\) !== 0;/);
  assert.match(
    workerSrc,
    /if \(tpl\.isGx && typeof renderGpu\.device\.createRenderPipelineAsync === "function"\)/
  );
  assert.match(workerSrc, /if \(pass && p === WGPU_PIPELINE_PENDING\)/);
  assert.match(workerSrc, /if \(passHasPipe \|\| passPipePending\)/);

  for (const gameId of ['GM8E01', 'GSAE01', 'PZLE01', 'GXXE01', 'GALE01', 'G4QE01']) {
    assert.equal(asyncPatch.includes(gameId), false, `async shader patch must not branch on game ID ${gameId}`);
    assert.equal(workerSrc.includes(gameId), false, `discio worker must not branch on game ID ${gameId}`);
  }
});

test('Wii region-free WAD fallback and Wii JIT perf patches stay strictly generic and preserve invariants', () => {
  const wadPatch = readFileSync(
    join(root, 'patches/dolphin-wasm/retrom/0007-retrom-wii-wad-region-fallback.patch'),
    'utf8'
  );
  const jitWiiPatch = readFileSync(
    join(root, 'patches/dolphin-wasm/retrom/0002-retrom-ppc-wasm-jit-perf.patch'),
    'utf8'
  );
  const discBridgeSrc = readFileSync(join(root, 'retrom/disc-bridge.mjs'), 'utf8');

  // 0007: Region-free WAD/NAND titles derive TV region from TMD title ID country byte before fallback.
  assert.match(wadPatch, /if \(\*region == DiscIO::Region::Unknown\)/);
  assert.match(
    wadPatch,
    /DiscIO::CountryCodeToRegion\(static_cast<u8>\(tmd\.GetTitleId\(\) & 0xff\),\s*\n\+\s*DiscIO::Platform::WiiWAD\)/
  );

  // 0008: Position-independent inline mftb, Wii MEM2 dcbz, byte-swap/logical ops, scaled Wii hot tables,
  // and perfmon guard on ExecuteOneBlock hot path.
  assert.match(jitWiiPatch, /u32 core_timing_globals_delta = 0;/);
  assert.match(jitWiiPatch, /void EmitMftb\(/);
  assert.match(jitWiiPatch, /if \(UseMem2Direct\(layout, 32\)\)/);
  assert.match(jitWiiPatch, /if \(inst\.SUBOP10 == 790\)\s*\/\/ lhbrx/);
  assert.match(jitWiiPatch, /if \(inst\.SUBOP10 == 918\)\s*\/\/ sthbrx/);
  assert.match(jitWiiPatch, /if \(inst\.SUBOP10 == 534\)\s*\/\/ lwbrx/);
  assert.match(jitWiiPatch, /if \(inst\.SUBOP10 == 662\)\s*\/\/ stwbrx/);
  assert.match(jitWiiPatch, /case 284:\s*\/\/ eqvx/);
  assert.match(jitWiiPatch, /case 412:\s*\/\/ orcx/);
  assert.match(jitWiiPatch, /SUPER_HOT_TABLE_SIZE = 32768;/);
  assert.match(jitWiiPatch, /SUPER_HOT_PROMOTE_CAP = 12288;/);
  assert.match(jitWiiPatch, /struct L1DispatchCache/);
  assert.match(jitWiiPatch, /s_super_sample_cd = 61u;/);
  assert.match(jitWiiPatch, /bool has_leaf_return = false;/);
  assert.match(jitWiiPatch, /if \(\(ppc_state\.feature_flags & FEATURE_FLAG_PERFMON\) != 0\) \[\[unlikely\]\]/);

  // Waves 1b-5 generic JIT perf invariants: SIMD128 lfd/stfd/paired-psq, CTR/XER.SO locals,
  // CFG/self-loop CR liveness & deferred/fused compare, byte-capped batching, 128-op self-loops,
  // and self-loop hoisting unblocked under allow_interpret_fallback.
  assert.match(jitWiiPatch, /constexpr u32 WASM_XER_SO_LOCAL =/);
  assert.match(jitWiiPatch, /constexpr u32 WASM_CTR_LOCAL =/);
  assert.match(jitWiiPatch, /constexpr u32 WASM_SIMD_SCRATCH_LOCAL =/);
  assert.match(jitWiiPatch, /void EmitSimdBswap64\(/);
  assert.match(jitWiiPatch, /void EmitSimdBswap32x2\(/);
  assert.match(jitWiiPatch, /void EmitMaterializeDeferredCr\(/);
  assert.match(jitWiiPatch, /bool fused_bool_cr = false;/);
  assert.match(jitWiiPatch, /if \(write_npc \|\| ops\.size\(\) < 2 \|\| ops\.size\(\) > 128\)/);
  assert.match(jitWiiPatch, /WASM_BATCH_MAX_FN_BYTES = 16384;/);
  assert.match(jitWiiPatch, /bool loop_fp_state_hazard = !self_loop && allow_interpret_fallback;/);

  // Disc bridge read-ahead slab cache for synchronous worker preads.
  assert.match(discBridgeSrc, /SLAB_BYTES = 256 \* 1024/);
  assert.match(discBridgeSrc, /MAX_SLABS = 16/);

  // 0008: WebGPU texture blit/resolve flushes any open staged pass before PushBlitTexture,
  // and WebGPU skips redundant XFB-to-RAM encode passes (matching upstream default).
  const blitPatch = readFileSync(
    join(root, 'patches/dolphin-wasm/retrom/0008-retrom-webgpu-blit-pass-flush.patch'),
    'utf8'
  );
  const coreSrc = readFileSync(join(root, 'core/upstream/dolphin_web_core.cpp'), 'utf8');
  assert.match(blitPatch, /void FlushOpenPassForBlit\(\) \{ EndPassIfOpen\(\); \}/);
  const flushCalls = blitPatch.match(/FlushOpenPassForBlit\(\);/g) ?? [];
  assert.equal(flushCalls.length, 2, `expected 2 FlushOpenPassForBlit calls, got ${flushCalls.length}`);
  assert.match(
    coreSrc,
    /Config::SetBase\(Config::GFX_HACK_SKIP_XFB_COPY_TO_RAM,\s*\n\s*s_video_backend == "OGL" \|\| s_video_backend == "WebGPU"\);/
  );

  // 0009: WebGPU reverse-Z depth convention keeps fast-depth zCoord, per-pixel depth,
  // EFB depth copies, and clear depth aligned with bSupportsReversedDepthRange=false
  // (rawpos.z = 1 - z_gx; near=1.0, far=0.0, matching depthClearValue=0.0 and flipped compares).
  const revZPatch = readFileSync(
    join(root, 'patches/dolphin-wasm/retrom/0009-retrom-webgpu-reverse-z-depth-fog.patch'),
    'utf8'
  );
  assert.match(revZPatch, /\+    if \(!host_config\.backend_reversed_depth_range\)\n       out\.Write\("\\tint zCoord = int\(\(1\.0 - rawpos\.z\) \* 16777216\.0\);\\n"\);/);
  assert.match(revZPatch, /\+    if \(!host_config\.backend_reversed_depth_range\)\n       out\.Write\("  int zCoord = int\(\(1\.0 - rawpos\.z\) \* 16777216\.0\);\\n"\);/);
  assert.match(revZPatch, /\+    if \(!g_backend_info\.bSupportsReversedDepthRange\)\n       code\.Write\("  tex_sample\.x = 1\.0 - tex_sample\.x;\\n"\);/);
  assert.match(revZPatch, /\+    if \(!g_backend_info\.bSupportsReversedDepthRange\)\n       out\.Write\("  tex_sample\.x = 1\.0 - tex_sample\.x;\\n"\);/);

  // Dispatch caches stay hot across transient exception-vector feature_flags flips (0002).
  assert.match(jitWiiPatch, /struct L1DispatchSlot[\s\S]*?u32 features = 0;/);
  assert.match(jitWiiPatch, /u32 feature_mismatch_streak = 0;/);
  assert.match(jitWiiPatch, /--s_wasm_fast_chain\.feature_mismatch_streak;/);
  assert.match(jitWiiPatch, /if \(s_deferred_wasm_queues\.empty\(\)\)/);

  // 0010: Korean Wii disc region fallback when 0x4E000 header is stamped NTSC_J/Unknown.
  const korRegionPatch = readFileSync(
    join(root, 'patches/dolphin-wasm/retrom/0010-retrom-wii-korean-disc-region-fallback.patch'),
    'utf8'
  );
  assert.match(korRegionPatch, /if \(region == Region::NTSC_J \|\| region == Region::Unknown\)/);
  assert.match(
    korRegionPatch,
    /CountryCodeToRegion\(static_cast<u8>\(game_id\[3\]\), Platform::WiiDisc\) == Region::NTSC_K/
  );

  // 0011: STM devices return IPC_EINVAL (-4) for unknown ioctls (matching real Wii IOS).
  const stmPatch = readFileSync(
    join(root, 'patches/dolphin-wasm/retrom/0011-retrom-ios-stm-einval-on-unknown-ioctl.patch'),
    'utf8'
  );
  assert.match(stmPatch, /\+    return_value = IPC_EINVAL;/);
  assert.match(stmPatch, /\+    return IPCReply\(IPC_EINVAL\);/);
  assert.equal(stmPatch.includes('NOTICE_LOG_FMT'), false, '0011 must not contain temporary debug logs');

  // 0012: Wii BS2 direct boot clears initial DICVR.CVRINT left by disc insertion.
  const cvrintPatch = readFileSync(
    join(root, 'patches/dolphin-wasm/retrom/0012-retrom-wii-bs2-clear-boot-cvrint.patch'),
    'utf8'
  );
  assert.match(
    cvrintPatch,
    /system\.GetDVDInterface\(\)\.ClearInterrupt\(DVD::DIInterruptType::CVRINT\);/
  );

  // Core standalone MotionPlus mode, Wii NAND directory creation, and bounded WebGPU present backpressure.
  const workerSrc = readFileSync(join(root, 'src/upstream-discio-worker.js'), 'utf8');
  assert.match(coreSrc, /constexpr int WIIMOTE_MODE_MOTIONPLUS = 7;/);
  assert.match(coreSrc, /CreateDirectoryIfNeeded\(File::GetUserPath\(D_WIIROOT_IDX\) \+ nand_dir \+ "\/"\);/);
  assert.match(coreSrc, /CreateDirectoryIfNeeded\(File::GetUserPath\(D_USER_IDX\) \+ "WiiSession\/"\);/);
  assert.match(workerSrc, /const WGPU_DEFAULT_MAX_IN_FLIGHT_PRESENTS = 1;/);
  assert.match(workerSrc, /wgpuMaxInFlightPresents > 0 && typeof q\?\.onSubmittedWorkDone === "function"/);
  assert.equal(workerSrc.includes('wgpuRecentOps'), false, 'temporary wgpuRecentOps debug buffer must be removed');

  for (const gameId of [
    'GM8E01', 'GSAE01', 'PZLE01', 'GXXE01', 'GALE01', 'G4QE01',
    'JADE', 'NAJ8', 'RMCP01', 'RMCE01', 'SF8P01', 'SF8E01', 'R3ME01', 'R3IJ01', 'SB4E01', 'SMNE01',
    'RODK01', 'SEKJ99', 'RZTW01', 'REVJ8P', 'RMVE69', 'RMGJ01', 'RNVW01', 'SB4W01'
  ]) {
    assert.equal(wadPatch.includes(gameId), false, `0007 patch must not branch on game ID ${gameId}`);
    assert.equal(jitWiiPatch.includes(gameId), false, `0002 patch must not branch on game ID ${gameId}`);
    assert.equal(blitPatch.includes(gameId), false, `0008 patch must not branch on game ID ${gameId}`);
    assert.equal(revZPatch.includes(gameId), false, `0009 patch must not branch on game ID ${gameId}`);
    assert.equal(korRegionPatch.includes(gameId), false, `0010 patch must not branch on game ID ${gameId}`);
    assert.equal(stmPatch.includes(gameId), false, `0011 patch must not branch on game ID ${gameId}`);
    assert.equal(cvrintPatch.includes(gameId), false, `0012 patch must not branch on game ID ${gameId}`);
    assert.equal(coreSrc.includes(gameId), false, `dolphin_web_core.cpp must not branch on game ID ${gameId}`);
    assert.equal(workerSrc.includes(gameId), false, `discio worker must not branch on game ID ${gameId}`);
    assert.equal(discBridgeSrc.includes(gameId), false, `disc-bridge.mjs must not branch on game ID ${gameId}`);
  }
});
