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

  // CFG region compiler scopes cyclic loops to SCC(0) and gates cold acyclic short blocks.
  assert.match(patch, /const bool root_on_cycle = \(on_cycle_mask & 1u\) != 0;/);
  assert.match(patch, /else if \(short_promoted \|\| prefix_count >= MIN_WASM_PREFIX_INSTRUCTIONS\)/);

  // Strictly generic: no GameCube title IDs in the perf patch.
  for (const gameId of ['GM8E01', 'GSAE01', 'PZLE01', 'GXXE01', 'GALE01', 'G4QE01']) {
    assert.equal(patch.includes(gameId), false, `patch must not branch on game ID ${gameId}`);
  }
});
