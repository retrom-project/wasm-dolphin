// SPDX-License-Identifier: GPL-2.0-or-later

import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import {
  DATA_CAPACITY_BYTES,
  attachContentBridge,
  createContentIoFs,
  detectDiscExtension,
} from './disc-bridge.mjs';

test('detectDiscExtension identifies GC formats strictly from magic bytes', () => {
  assert.equal(detectDiscExtension(new Uint8Array([0x01, 0xc0, 0x0b, 0xb1])), 'gcz');
  assert.equal(detectDiscExtension(new Uint8Array([0x57, 0x42, 0x46, 0x53])), 'wbfs');
  assert.equal(detectDiscExtension(new Uint8Array([0x00, 0x00, 0x00, 0x20, 0x49, 0x73, 0x00, 0x00])), 'wad');
  assert.equal(detectDiscExtension(new Uint8Array([0x52, 0x56, 0x5a, 0x01])), 'rvz');
  assert.equal(detectDiscExtension(new Uint8Array([0x57, 0x49, 0x41, 0x01])), 'wia');
  assert.equal(detectDiscExtension(new Uint8Array([0x43, 0x49, 0x53, 0x4f])), 'ciso');
  assert.equal(detectDiscExtension(new Uint8Array([0x7f, 0x45, 0x4c, 0x46])), 'elf');

  const gcIso = new Uint8Array(64);
  gcIso.set([0xc2, 0x33, 0x9f, 0x3d], 0x1c);
  assert.equal(detectDiscExtension(gcIso), 'iso');

  const dol = new Uint8Array(256);
  const view = new DataView(dol.buffer);
  view.setUint32(0x00, 0x0100, false);
  view.setUint32(0x90, 0x2000, false);
  view.setUint32(0xe0, 0x80003100, false);
  assert.equal(detectDiscExtension(dol), 'dol');

  assert.throws(() => detectDiscExtension('not-bytes'), /DOLPHIN_DISC_HEADER_INVALID/);
});

test('attachContentBridge serves synchronous cross-thread reads including >1 MiB spans and EOF', async () => {
  const sizeBytes = DATA_CAPACITY_BYTES + 12345;
  const backing = new Uint8Array(sizeBytes);
  for (let i = 0; i < backing.length; i += 1) {
    backing[i] = (i * 31 + 7) & 0xff;
  }
  let readCalls = 0;
  const reader = {
    sizeBytes,
    async readInto(offset, target) {
      readCalls += 1;
      assert.equal(target.buffer instanceof SharedArrayBuffer, false);
      target.set(backing.subarray(offset, offset + target.byteLength));
      return target.byteLength;
    },
  };
  let fatalError = null;
  const bridge = attachContentBridge(reader, (err) => { fatalError = err; });
  try {
    const workerCode = `
      import { parentPort, workerData } from 'node:worker_threads';
      import { createWorkerContentReader } from ${JSON.stringify(new URL('./disc-bridge.mjs', import.meta.url).href)};
      const r = createWorkerContentReader(workerData.sab, workerData.sizeBytes);
      const big = new Uint8Array(workerData.sizeBytes);
      const got = r.readSync(0, big, 0, big.byteLength);
      const eof = r.readSync(workerData.sizeBytes, new Uint8Array(16), 0, 16);
      const tail = new Uint8Array(32);
      const tailGot = r.readSync(workerData.sizeBytes - 10, tail, 0, 32);
      parentPort.postMessage({ got, eof, tailGot, sample0: big[0], sampleMid: big[1048576], sampleEnd: big[workerData.sizeBytes - 1], tailLast: tail[9] });
    `;
    const result = await new Promise((resolve, reject) => {
      const worker = new Worker(workerCode, {
        eval: true,
        workerData: { sab: bridge.sab, sizeBytes },
      });
      worker.once('message', resolve);
      worker.once('error', reject);
    });
    assert.equal(fatalError, null);
    assert.equal(result.got, sizeBytes);
    assert.equal(result.eof, 0);
    assert.equal(result.tailGot, 10);
    assert.equal(result.sample0, backing[0]);
    assert.equal(result.sampleMid, backing[1048576]);
    assert.equal(result.sampleEnd, backing[sizeBytes - 1]);
    assert.equal(result.tailLast, backing[sizeBytes - 1]);
    assert.ok(readCalls >= 3);
  } finally {
    bridge.close();
  }
});

test('createWorkerContentReader coalesces sequential 32 KiB reads into 256 KiB aligned slabs', async () => {
  const sizeBytes = 512 * 1024 + 1234;
  const backing = new Uint8Array(sizeBytes);
  for (let i = 0; i < backing.length; i += 1) {
    backing[i] = (i * 17 + 3) & 0xff;
  }
  const calls = [];
  const reader = {
    sizeBytes,
    async readInto(offset, target) {
      calls.push([offset, target.byteLength]);
      target.set(backing.subarray(offset, offset + target.byteLength));
      return target.byteLength;
    },
  };
  let fatalError = null;
  const bridge = attachContentBridge(reader, (err) => { fatalError = err; });
  try {
    const workerCode = `
      import { parentPort, workerData } from 'node:worker_threads';
      import { createWorkerContentReader } from ${JSON.stringify(new URL('./disc-bridge.mjs', import.meta.url).href)};
      const r = createWorkerContentReader(workerData.sab, workerData.sizeBytes);
      const out = new Uint8Array(256 * 1024);
      let ok = true;
      for (let i = 0; i < 8; i += 1) {
        const got = r.readSync(i * 32768, out, i * 32768, 32768);
        if (got !== 32768) ok = false;
      }
      // Cross-slab read spanning 256 KiB boundary
      const cross = new Uint8Array(1024);
      const crossGot = r.readSync(256 * 1024 - 512, cross, 0, 1024);
      parentPort.postMessage({ ok, crossGot, first: out[0], mid: out[131073], last: out[262143], cross0: cross[0], crossEnd: cross[1023] });
    `;
    const result = await new Promise((resolve, reject) => {
      const worker = new Worker(workerCode, {
        eval: true,
        workerData: { sab: bridge.sab, sizeBytes },
      });
      worker.once('message', resolve);
      worker.once('error', reject);
    });
    assert.equal(fatalError, null);
    assert.equal(result.ok, true);
    assert.equal(result.crossGot, 1024);
    assert.equal(result.first, backing[0]);
    assert.equal(result.mid, backing[131073]);
    assert.equal(result.last, backing[262143]);
    assert.equal(result.cross0, backing[256 * 1024 - 512]);
    assert.equal(result.crossEnd, backing[256 * 1024 + 511]);
    // 8 x 32 KiB reads hit 1 single 256 KiB slab, then cross-slab read fetches slab #1 = 2 total reads!
    assert.deepEqual(calls, [[0, 256 * 1024], [256 * 1024, 256 * 1024]]);
  } finally {
    bridge.close();
  }
});

test('attachContentBridge preserves ContentIOError on read failure and wakes worker on close', async () => {
  const boom = Object.assign(new Error('CONTENT_IO_NETWORK'), { code: 'NETWORK' });
  const reader = {
    sizeBytes: 4096,
    async readInto() {
      throw boom;
    },
  };
  let reported = null;
  const bridge = attachContentBridge(reader, (err) => { reported = err; });
  try {
    const workerCode = `
      import { parentPort, workerData } from 'node:worker_threads';
      import { createWorkerContentReader } from ${JSON.stringify(new URL('./disc-bridge.mjs', import.meta.url).href)};
      const r = createWorkerContentReader(workerData.sab, workerData.sizeBytes);
      const rc = r.readSync(0, new Uint8Array(64), 0, 64);
      parentPort.postMessage({ rc });
    `;
    const result = await new Promise((resolve, reject) => {
      const worker = new Worker(workerCode, {
        eval: true,
        workerData: { sab: bridge.sab, sizeBytes: 4096 },
      });
      worker.once('message', resolve);
      worker.once('error', reject);
    });
    assert.ok(result.rc < 0);
    assert.equal(reported, boom);
  } finally {
    bridge.close();
  }
});

test('createContentIoFs exposes read-only file node with seek and EIO propagation', () => {
  class ErrnoError extends Error {
    constructor(errno) { super(`errno ${errno}`); this.errno = errno; }
  }
  const fakeFS = {
    ErrnoError,
    createNode(parent, name, mode) { return { id: 1, parent, name, mode }; },
    isFile(mode) { return mode === 33279; },
  };
  const fsBackend = createContentIoFs(fakeFS);
  const reader = {
    sizeBytes: 1024,
    readSync(pos, buf, off, len) {
      if (pos === 512) return -1;
      for (let i = 0; i < len; i += 1) buf[off + i] = (pos + i) & 0xff;
      return len;
    },
  };
  const root = fsBackend.mount({ opts: { file: { name: 'disc.gcz', reader } } });
  const node = root.contents['disc.gcz'];
  assert.equal(fsBackend.node_ops.getattr(node).size, 1024);
  assert.deepEqual(fsBackend.node_ops.readdir(root), ['.', '..', 'disc.gcz']);
  const dst = new Uint8Array(8);
  assert.equal(fsBackend.stream_ops.read({ node }, dst, 0, 8, 16), 8);
  assert.deepEqual([...dst], [16, 17, 18, 19, 20, 21, 22, 23]);
  assert.equal(fsBackend.stream_ops.llseek({ node, position: 10 }, 5, 1), 15);
  assert.equal(fsBackend.stream_ops.llseek({ node, position: 10 }, -4, 2), 1020);
  assert.throws(() => fsBackend.stream_ops.llseek({ node, position: 0 }, -1, 0), /errno 28/);
  assert.throws(() => fsBackend.stream_ops.read({ node }, dst, 0, 8, 512), /errno 29/);
  assert.throws(() => fsBackend.stream_ops.write(), /errno 29/);
});

test('attachContentBridge and createWorkerContentReader report IO lifecycle and abort cleanly on close', async () => {
  const hostEvents = [];
  let activeSignal = null;
  const reader = {
    sizeBytes: 4096,
    readInto(_offset, _target, signal) {
      activeSignal = signal;
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason ?? Error('CONTENT_IO_ABORTED')), { once: true });
      });
    },
  };
  let fatalError = null;
  const bridge = attachContentBridge(reader, (err) => { fatalError = err; }, (phase) => { hostEvents.push(phase); });
  try {
    const workerCode = `
      import { parentPort, workerData } from 'node:worker_threads';
      import { createWorkerContentReader } from ${JSON.stringify(new URL('./disc-bridge.mjs', import.meta.url).href)};
      const workerEvents = [];
      const r = createWorkerContentReader(workerData.sab, workerData.sizeBytes, (phase) => workerEvents.push(phase));
      const rc = r.readSync(0, new Uint8Array(64), 0, 64);
      parentPort.postMessage({ rc, workerEvents });
    `;
    const workerDone = new Promise((resolve, reject) => {
      const worker = new Worker(workerCode, {
        eval: true,
        workerData: { sab: bridge.sab, sizeBytes: 4096 },
      });
      worker.once('message', resolve);
      worker.once('error', reject);
    });
    for (let i = 0; i < 100 && !activeSignal; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(activeSignal, 'read should be in flight');
    assert.equal(bridge.isIoActive(), true);
    bridge.close();
    const result = await workerDone;
    assert.equal(result.rc, -5);
    assert.deepEqual(result.workerEvents, ['start', 'error', 'end']);
    assert.equal(activeSignal.aborted, true);
    assert.equal(fatalError, null);
    assert.equal(bridge.isIoActive(), false);
    assert.ok(hostEvents.includes('start'));
    assert.ok(hostEvents.includes('error'));
    assert.ok(hostEvents.includes('end'));
  } finally {
    bridge.close();
  }
});
