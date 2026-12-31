// SPDX-License-Identifier: GPL-2.0-or-later

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeCheckpoint,
  encodeCheckpoint,
  isAllowedCheckpointPath,
} from './checkpoint.mjs';

const digestA = 'a'.repeat(64);
const digestB = 'b'.repeat(64);

test('encodeCheckpoint and decodeCheckpoint round-trip uncompressed state + GC memcard files', () => {
  const files = new Map([
    ['state.sav', new Uint8Array([1, 2, 3, 4, 5])],
    ['gc/USA/Card A/01-GALE-SuperSmashBros0110290334.gci', new Uint8Array([0xaa, 0xbb, 0xcc])],
    ['gc/SRAM.raw', new Uint8Array(64).fill(0x55)],
  ]);
  const encoded = encodeCheckpoint(files, digestA);
  // Raw uncompressed envelope begins with DLPNCHK1, not gzip magic 0x1f 0x8b.
  assert.equal(new TextDecoder().decode(encoded.subarray(0, 8)), 'DLPNCHK1');
  const decoded = decodeCheckpoint(encoded, digestA);
  assert.deepEqual([...decoded.keys()].sort(), [
    'gc/SRAM.raw',
    'gc/USA/Card A/01-GALE-SuperSmashBros0110290334.gci',
    'state.sav',
  ]);
  assert.deepEqual([...decoded.get('state.sav')], [1, 2, 3, 4, 5]);
  assert.deepEqual([...decoded.get('gc/USA/Card A/01-GALE-SuperSmashBros0110290334.gci')], [0xaa, 0xbb, 0xcc]);
  assert.equal(decoded.get('gc/SRAM.raw').byteLength, 64);
});

test('decodeCheckpoint rejects wrong disc digest, traversal paths, missing state.sav, and truncation', () => {
  const valid = encodeCheckpoint(new Map([['state.sav', new Uint8Array([9, 8, 7])]]), digestA);
  assert.throws(() => decodeCheckpoint(valid, digestB), /DOLPHIN_CHECKPOINT_INVALID/);
  assert.throws(() => decodeCheckpoint(valid.subarray(0, valid.byteLength - 1), digestA), /DOLPHIN_CHECKPOINT_INVALID/);
  assert.throws(() => encodeCheckpoint(new Map([['gc/SRAM.raw', new Uint8Array([1])]]), digestA), /DOLPHIN_CHECKPOINT_INVALID/);
  assert.throws(() => encodeCheckpoint(new Map([
    ['state.sav', new Uint8Array([1])],
    ['gc/../escape.gci', new Uint8Array([2])],
  ]), digestA), /DOLPHIN_CHECKPOINT_INVALID/);
  assert.equal(isAllowedCheckpointPath('state.sav'), true);
  assert.equal(isAllowedCheckpointPath('gc/USA/Card A/save.gci'), true);
  assert.equal(isAllowedCheckpointPath('wii/00010000/524d4345/data/rksys.dat'), true);
  assert.equal(isAllowedCheckpointPath('wii/../bad'), false);
  assert.equal(isAllowedCheckpointPath('gc/../bad'), false);
  assert.equal(isAllowedCheckpointPath('/etc/passwd'), false);
});
