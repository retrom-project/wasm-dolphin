// SPDX-License-Identifier: GPL-2.0-or-later

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_DISPLAY_ASPECT_RATIO,
  RETROM_DOLPHIN_ABI,
  RETROM_DOLPHIN_CHECKPOINT_MAX_BYTES,
  computeSurfaceSize,
  contentAbi,
  contractSha256,
  createRetromDolphin,
} from './dolphin-retrom.mjs';

test('exports stable Retrom dolphin-host-v1 metadata and 4:3 surface sizing', () => {
  assert.equal(RETROM_DOLPHIN_ABI, 'dolphin-host-v1');
  assert.equal(contentAbi, 'content-io-v1');
  assert.equal(contractSha256, 'e1f59c8e5e6c1175444a09c0e8c8c4095a3be6d6c3d836a1c594e4f67f026e21');
  assert.equal(RETROM_DOLPHIN_CHECKPOINT_MAX_BYTES, 268435456);
  assert.equal(DEFAULT_DISPLAY_ASPECT_RATIO, 4 / 3);

  assert.deepEqual(computeSurfaceSize(1280, 720, 1), { width: 960, height: 720, dpr: 1 });
  assert.deepEqual(computeSurfaceSize(400, 720, 1), { width: 400, height: 300, dpr: 1 });
  assert.deepEqual(computeSurfaceSize(640, 480, 2), { width: 1280, height: 960, dpr: 2 });
});

test('createRetromDolphin rejects invalid content ABI and non-blob assets fail-closed', async () => {
  await assert.rejects(
    () => createRetromDolphin({}),
    /CONTENT_IO_ABI_MISMATCH/
  );
  await assert.rejects(
    () => createRetromDolphin({
      disc: { sha256: 'a'.repeat(64), sizeBytes: 1024 },
      content: { abi: contentAbi, contractSha256, disc: { abi: contentAbi, sizeBytes: 1024, readInto: async () => 0 } },
      assets: { 'dolphin-worker.mjs': 'https://example.com/bad.mjs' },
      target: { ownerDocument: { defaultView: { crossOriginIsolated: true } } },
    }),
    /DOLPHIN_ASSET_INVALID/
  );
});
