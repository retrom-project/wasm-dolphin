// SPDX-License-Identifier: GPL-2.0-or-later

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

  // GPFifo bulk burst re-checks capability per iteration and respects HiWatermark & FIFO span.
  assert.match(
    patch,
    /while \(pipe_count >= GATHER_PIPE_SIZE && command_processor\.CanBulkGatherPipeBurst\(\)\)/
  );
  assert.match(
    patch,
    /chunk > fifo_span \|\| rwd \+ chunk > fifo_span \|\|\s*\n\+\s*\(fifo\.bFF_HiWatermarkInt\.load/
  );

  // Cross-block gather pipe flush before non-WASM MMIO / FP / interpreter transitions.
  assert.match(patch, /CachedInterpreter::Interpret\([\s\S]*?FlushGatherPipeIfPending/);
  assert.match(patch, /CachedInterpreter::InterpretAndCheckExceptions\([\s\S]*?FlushGatherPipeIfPending/);
  assert.match(patch, /CachedInterpreter::HLEFunction\([\s\S]*?FlushGatherPipeIfPending/);
  assert.match(patch, /DolphinWeb_CachedInterpreterLfs\([\s\S]*?FlushGatherPipeIfPending/);
  assert.match(patch, /DolphinWeb_CachedInterpreterStfs\([\s\S]*?FlushGatherPipeIfPending/);
  assert.match(patch, /DolphinWeb_CachedInterpreterLfd\([\s\S]*?FlushGatherPipeIfPending/);
  assert.match(patch, /DolphinWeb_CachedInterpreterFctiwz\([\s\S]*?FlushGatherPipeIfPending/);

  // Paired-single scalar mul/madd snapshots FC[scalar_lane] before writing FD.ps0.
  assert.match(
    patch,
    /EmitStateLoadF64\(body, PsOffset\(layout, inst\.FC, scalar_lane\)\);\s*\n\+\s*EmitLocalSet\(body, 6\);/
  );

  // CFG region compiler scopes cyclic loops to SCC(0), promotes super-hot acyclic DAGs via
  // Kahn topological sort with duplicate-edge guards, and gates cold acyclic short blocks.
  assert.match(patch, /const bool root_on_cycle = \(on_cycle_mask & u64\{1\}\) != 0;/);
  assert.match(patch, /else if \(short_promoted \|\| prefix_count >= MIN_WASM_PREFIX_INSTRUCTIONS\)/);
  assert.match(patch, /raw_blocks\[i\]\.taken_idx != raw_blocks\[i\]\.fall_idx/);

  // Extended CFG instruction safety: OPCD 19 bclr uses BO_2/BI_2/LK_3; lmw/stmw track RD/RS..31.
  assert.match(patch, /\(inst\.BO_2 & \(BO_DONT_CHECK_CONDITION \| BO_DONT_DECREMENT_FLAG\)\)/);
  assert.match(patch, /if \(op\.inst\.OPCD == 46 \|\| op\.inst\.OPCD == 47\)/);
  assert.match(patch, /const u32 first_r = op\.inst\.OPCD == 46 \? op\.inst\.RD : op\.inst\.RS;/);

  // Direct-to-batch & 3-tier hot tables clear cleanly on Init() and ResetWasmBatches(), and
  // consume-once raw_pc_targets verify 64-bit content hash before binding & erasing.
  assert.match(patch, /struct HotSlot/);
  assert.match(patch, /short_block_hot\.fill\(\{\}\);/);
  assert.match(patch, /super_hot_table\.fill\(\{\}\);/);
  assert.match(patch, /void CachedInterpreter::Init\(\)[\s\S]*?ResetWasmBatches\(true\);/);
  assert.match(patch, /raw_pc_targets\.clear\(\);\s*\n\+\s*ClearPreBatch\(\);/);
  assert.match(
    patch,
    /raw_hash = WasmTemplatePool::HashBytes64\(extracted_instructions\);[\s\S]*?it->second\.content_hash == raw_hash[\s\S]*?pool->raw_pc_targets\.erase\(it\);/
  );

  // Strictly generic: no GameCube title IDs in the perf patch.
  for (const gameId of ['GM8E01', 'GSAE01', 'PZLE01', 'GXXE01', 'GALE01', 'G4QE01']) {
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
  assert.match(workflow, /tests\/retrom-jit-perf-invariants\.test\.mjs/);
});
