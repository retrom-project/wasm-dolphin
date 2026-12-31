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

test('createRetromDolphin configures WebGPU and Software JIT/disable defaults cleanly', async () => {
  for (const renderer of ['webgpu', 'software']) {
    const loadPayloads = [];
    let terminated = false;
    class FakeWorker {
      constructor() {
        this.listeners = new Map();
      }
      addEventListener(type, fn) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      emit(type, data) {
        for (const fn of this.listeners.get(type) ?? []) {
          fn({ data });
        }
      }
      postMessage(msg) {
        if (msg.type === 'load') {
          loadPayloads.push(msg.payload);
        }
        if (msg.id) {
          queueMicrotask(() => {
            this.emit('message', { id: msg.id, ok: true });
            if (msg.type === 'waitForCoreReady') {
              this.emit('message', {
                type: 'detachedWgpuFrame',
                bitmap: { width: 640, height: 480, close() {} },
              });
            }
          });
        }
      }
      terminate() {
        terminated = true;
      }
    }
    const canvas = {
      id: '',
      width: 0,
      height: 0,
      tabIndex: 0,
      style: { cssText: '' },
      setAttribute() {},
      addEventListener() {},
      removeEventListener() {},
      focus() {},
      remove() {},
      getContext() {
        return { drawImage() {}, clearRect() {}, fillRect() {}, fillStyle: '#000' };
      },
    };
    const win = {
      crossOriginIsolated: true,
      Worker: FakeWorker,
      navigator: {
        gpu: {
          async requestAdapter() {
            return renderer === 'webgpu' ? {} : null;
          },
        },
        getGamepads() { return []; },
      },
      addEventListener() {},
      removeEventListener() {},
      setInterval() { return 0; },
      clearInterval() {},
      requestAnimationFrame() { return 0; },
      cancelAnimationFrame() {},
    };
    const doc = {
      defaultView: win,
      visibilityState: 'visible',
      createElement() { return canvas; },
      addEventListener() {},
      removeEventListener() {},
    };
    win.document = doc;
    const target = {
      ownerDocument: doc,
      append() {},
    };
    const gczHeader = new Uint8Array([0x01, 0xc0, 0x0b, 0xb1, ...new Array(60).fill(0)]);
    const handle = await createRetromDolphin({
      disc: { sha256: 'b'.repeat(64), sizeBytes: gczHeader.length },
      content: {
        abi: contentAbi,
        contractSha256,
        disc: {
          abi: contentAbi,
          sizeBytes: gczHeader.length,
          async readInto(offset, out) {
            const slice = gczHeader.subarray(offset, offset + out.byteLength);
            out.set(slice);
            return slice.byteLength;
          },
        },
      },
      assets: {
        'dolphin-worker.mjs': 'blob:https://example.invalid/worker',
        'dolphin-core-upstream.js': 'blob:https://example.invalid/core',
        'dolphin-core-upstream.wasm': 'blob:https://example.invalid/wasm',
        'dolphin-audio-worklet.mjs': 'blob:https://example.invalid/audio',
      },
      target,
      options: { renderer },
    });
    assert.equal(loadPayloads.length, 1);
    const cfg = loadPayloads[0];
    assert.equal(cfg.cachedInterpreterDisableMask, (1 << 17) | (1 << 21));
    assert.equal(cfg.ppcWasmJit, true);
    assert.equal(cfg.ppcWasmJitTier, 'mixed');
    if (renderer === 'webgpu') {
      assert.equal(cfg.videoBackend, 'WebGPU-Real');
      assert.equal(cfg.ppcWasmJitForce, true);
      assert.equal(cfg.ppcWasmJitWarmupFrames, 8);
      assert.equal(cfg.wgpuDetachedPresenter, true);
      assert.equal(cfg.wgpuUboPack, true);
      assert.equal(cfg.wgpuGeometryPack, true);
      assert.equal(cfg.wgpuStateCache, true);
      assert.equal(cfg.wgpuUboCache, true);
      assert.equal(cfg.wgpuMaxInFlightPresents, 1);
    } else {
      assert.equal(cfg.videoBackend, 'Software Renderer');
      assert.equal(cfg.ppcWasmJitForce, false);
      assert.equal(cfg.ppcWasmJitWarmupFrames, 300);
      assert.equal(cfg.detachedSoftware, true);
      assert.equal(cfg.wgpuUboPack, false);
      assert.equal(cfg.wgpuGeometryPack, false);
      assert.equal(cfg.wgpuStateCache, false);
      assert.equal(cfg.wgpuUboCache, false);
      assert.equal(cfg.wgpuMaxInFlightPresents, 0);
    }
    await handle.stop();
    assert.equal(terminated, true);
  }
});
