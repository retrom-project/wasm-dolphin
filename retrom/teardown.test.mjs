// SPDX-License-Identifier: GPL-2.0-or-later

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import {
  H_DOORBELL,
  H_LENGTH,
  H_OFFSET_HI,
  H_OFFSET_LO,
  H_RESULT,
  H_STATE,
  HEADER_WORDS,
  STATE_CLOSED,
  STATE_PENDING,
  contentAbi,
  contractSha256,
} from './disc-bridge.mjs';
import { createRetromDolphin } from './dolphin-retrom.mjs';

function createClock() {
  let now = 1000;
  let nextId = 1;
  const timers = new Map();
  const realPerfNow = performance.now.bind(performance);
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const setTimer = (fn, ms = 0) => {
    const id = nextId++;
    timers.set(id, { fn, at: now + Math.max(0, Number(ms) || 0) });
    return id;
  };
  const clearTimer = (id) => {
    timers.delete(id);
  };
  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  };
  const advance = async (ms) => {
    const target = now + ms;
    while (true) {
      let earliestId = null;
      let earliestAt = Infinity;
      for (const [id, entry] of timers) {
        if (entry.at <= target && entry.at < earliestAt) {
          earliestAt = entry.at;
          earliestId = id;
        }
      }
      if (earliestId === null) {
        break;
      }
      const entry = timers.get(earliestId);
      timers.delete(earliestId);
      now = Math.max(now, entry.at);
      entry.fn();
      await flushMicrotasks();
    }
    now = target;
    await flushMicrotasks();
  };
  const install = () => {
    performance.now = () => now;
    globalThis.setTimeout = setTimer;
    globalThis.clearTimeout = clearTimer;
  };
  const restore = () => {
    performance.now = realPerfNow;
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  };
  return {
    now: () => now,
    setTimeout: setTimer,
    clearTimeout: clearTimer,
    advance,
    flushMicrotasks,
    install,
    restore,
  };
}

function createDolphinFixture({ clock, onWorkerMessage, readIntoImpl } = {}) {
  const gczHeader = new Uint8Array([0x01, 0xc0, 0x0b, 0xb1, ...new Array(60).fill(0)]);
  const posted = [];
  let mountedSab = null;
  let workerInstance = null;
  let terminated = false;
  const failures = [];

  class FakeWorker {
    constructor() {
      this.listeners = new Map();
      workerInstance = this;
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
      posted.push(msg);
      if (msg.type === 'mountContentBridge') {
        mountedSab = msg.payload.sab;
      }
      if (onWorkerMessage && onWorkerMessage(this, msg) === false) {
        return;
      }
      if (msg.id !== undefined) {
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
    style: { cssText: '', setProperty() {} },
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
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    navigator: {
      gpu: { async requestAdapter() { return {}; } },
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
  const target = { ownerDocument: doc, append() {} };

  const reader = {
    abi: contentAbi,
    sizeBytes: 4096,
    async readInto(offset, out, signal) {
      if (readIntoImpl) {
        return readIntoImpl(offset, out, signal, gczHeader);
      }
      out.set(gczHeader.subarray(0, Math.min(gczHeader.length, out.byteLength)));
      return out.byteLength;
    },
  };

  const options = {
    disc: { sha256: 'c'.repeat(64), sizeBytes: 4096 },
    content: { abi: contentAbi, contractSha256, disc: reader },
    assets: {
      'dolphin-worker.mjs': 'blob:https://example.invalid/worker',
      'dolphin-core-upstream.js': 'blob:https://example.invalid/core',
      'dolphin-core-upstream.wasm': 'blob:https://example.invalid/wasm',
      'dolphin-audio-worklet.mjs': 'blob:https://example.invalid/audio',
    },
    target,
    options: { renderer: 'webgpu' },
    onFailure: (err) => failures.push(err),
  };

  const triggerSabRead = (offset = 64, length = 32) => {
    assert.ok(mountedSab instanceof SharedArrayBuffer, 'discBridge SAB should be mounted');
    const i32 = new Int32Array(mountedSab, 0, HEADER_WORDS);
    Atomics.store(i32, H_OFFSET_LO, offset >>> 0);
    Atomics.store(i32, H_OFFSET_HI, 0);
    Atomics.store(i32, H_LENGTH, length >>> 0);
    Atomics.store(i32, H_RESULT, 0);
    Atomics.store(i32, H_STATE, STATE_PENDING);
    Atomics.add(i32, H_DOORBELL, 1);
    Atomics.notify(i32, H_DOORBELL);
    return i32;
  };

  return {
    options,
    posted,
    failures,
    getWorker: () => workerInstance,
    getMountedSab: () => mountedSab,
    isTerminated: () => terminated,
    triggerSabRead,
  };
}

test('stop during active disc IO bounds stopCore RPC at 500ms, wakes SAB, and skips native stop', async () => {
  const clock = createClock();
  clock.install();
  try {
    let activeSignal = null;
    let firstRead = true;
    const fx = createDolphinFixture({
      clock,
      onWorkerMessage: (_worker, msg) => (msg.type === 'stopCore' ? false : true),
      readIntoImpl: (offset, out, signal, header) => {
        if (firstRead) {
          firstRead = false;
          out.set(header.subarray(0, out.byteLength));
          return Promise.resolve(out.byteLength);
        }
        activeSignal = signal;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason ?? Error('CONTENT_IO_ABORTED')), { once: true });
        });
      },
    });

    const handle = await createRetromDolphin(fx.options);
    const i32 = fx.triggerSabRead(128, 64);
    for (let i = 0; i < 20 && !activeSignal; i += 1) {
      await clock.flushMicrotasks();
      await new Promise((r) => setImmediate(r));
    }
    assert.ok(activeSignal, 'discBridge should have an in-flight read');

    let stop1Done = false;
    let stop2Done = false;
    const p1 = handle.stop().then(() => { stop1Done = true; });
    const p2 = handle.stop().then(() => { stop2Done = true; });
    await clock.flushMicrotasks();

    assert.equal(activeSignal.aborted, true, 'stop must abort active disc read immediately');
    assert.equal(Atomics.load(i32, H_STATE), STATE_CLOSED, 'stop must wake blocked worker SAB with STATE_CLOSED');
    const stopMsg = fx.posted.find((m) => m.type === 'stopCore');
    assert.ok(stopMsg, 'stop must post stopCore RPC');
    assert.equal(stopMsg.payload?.skipNativeStop, true, 'stop during active IO must instruct worker to skip native stop');

    await clock.advance(499);
    assert.equal(stop1Done, false);
    assert.equal(stop2Done, false);
    assert.equal(fx.isTerminated(), false);

    await clock.advance(1);
    await Promise.all([p1, p2]);
    assert.equal(stop1Done, true);
    assert.equal(stop2Done, true);
    assert.equal(fx.isTerminated(), true);
  } finally {
    clock.restore();
  }
});

test('stop on idle wedged worker bounds stopCore RPC at 1500ms before terminate', async () => {
  const clock = createClock();
  clock.install();
  try {
    const fx = createDolphinFixture({
      clock,
      onWorkerMessage: (_worker, msg) => (msg.type === 'stopCore' ? false : true),
    });

    const handle = await createRetromDolphin(fx.options);
    let done = false;
    const stopping = handle.stop().then(() => { done = true; });
    await clock.flushMicrotasks();

    const stopMsg = fx.posted.find((m) => m.type === 'stopCore');
    assert.ok(stopMsg);
    assert.equal(stopMsg.payload?.skipNativeStop, false);

    await clock.advance(500);
    assert.equal(done, false, 'idle stop must allow 1500ms clean teardown window');
    assert.equal(fx.isTerminated(), false);

    await clock.advance(1000);
    await stopping;
    assert.equal(done, true);
    assert.equal(fx.isTerminated(), true);
  } finally {
    clock.restore();
  }
});

test('pause during active disc IO yields cleanly instead of deadlocking host exit', async () => {
  const clock = createClock();
  clock.install();
  try {
    let activeSignal = null;
    let firstRead = true;
    const fx = createDolphinFixture({
      clock,
      onWorkerMessage: (_worker, msg) => {
        if (msg.type === 'setCorePaused' || msg.type === 'stopCore') {
          return false; // Simulate worker thread blocked in Atomics.wait.
        }
        return true;
      },
      readIntoImpl: (_offset, out, signal, header) => {
        if (firstRead) {
          firstRead = false;
          out.set(header.subarray(0, out.byteLength));
          return Promise.resolve(out.byteLength);
        }
        activeSignal = signal;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason ?? Error('CONTENT_IO_ABORTED')), { once: true });
        });
      },
    });

    const handle = await createRetromDolphin(fx.options);
    fx.triggerSabRead(128, 64);
    for (let i = 0; i < 20 && !activeSignal; i += 1) {
      await clock.flushMicrotasks();
      await new Promise((r) => setImmediate(r));
    }
    assert.ok(activeSignal);

    let pauseResolved = false;
    const pausing = handle.pause().then(() => { pauseResolved = true; });
    await clock.advance(250);
    await pausing;
    assert.equal(pauseResolved, true, 'pause must yield cleanly while IO is active');

    const stopping = handle.stop();
    await clock.advance(500);
    await stopping;
    assert.equal(fx.isTerminated(), true);
  } finally {
    clock.restore();
  }
});

test('operation timeouts and boot deadline defer while disc IO is active and still time out when idle', async () => {
  const clock = createClock();
  clock.install();
  try {
    let firstRead = true;
    let finishRead = null;
    const fx = createDolphinFixture({
      clock,
      onWorkerMessage: (_worker, msg) => {
        if (msg.type === 'setCorePaused' || msg.type === 'stopCore') {
          return false;
        }
        return true;
      },
      readIntoImpl: (_offset, out, _signal, header) => {
        if (firstRead) {
          firstRead = false;
          out.set(header.subarray(0, out.byteLength));
          return Promise.resolve(out.byteLength);
        }
        return new Promise((resolve) => {
          finishRead = () => {
            out.fill(0x5a);
            resolve(out.byteLength);
          };
        });
      },
    });

    const handle = await createRetromDolphin(fx.options);
    fx.triggerSabRead(128, 64);
    for (let i = 0; i < 20 && !finishRead; i += 1) {
      await clock.flushMicrotasks();
      await new Promise((r) => setImmediate(r));
    }
    assert.ok(finishRead);

    let resumeSettled = false;
    const resuming = handle.resume().then(
      () => { resumeSettled = 'resolved'; },
      (err) => { resumeSettled = err; }
    );
    await clock.advance(60000);
    assert.equal(resumeSettled, false, 'resume must defer operation timeout during active Slow 3G disc IO');

    finishRead();
    for (let i = 0; i < 20; i += 1) {
      await clock.flushMicrotasks();
      await new Promise((r) => setImmediate(r));
    }
    await clock.advance(15000);
    await resuming;
    assert.match(resumeSettled?.message ?? '', /DOLPHIN_OPERATION_TIMEOUT/);

    const stopping = handle.stop();
    await clock.advance(1500);
    await stopping;
  } finally {
    clock.restore();
  }
});

test('startup signal abort wakes active boot disc IO and bounds teardown promptly', async () => {
  const clock = createClock();
  clock.install();
  try {
    let firstRead = true;
    let activeSignal = null;
    let waitForCoreReadySeen = false;
    const fx = createDolphinFixture({
      clock,
      onWorkerMessage: (_worker, msg) => {
        if (msg.type === 'waitForCoreReady') {
          waitForCoreReadySeen = true;
          fx.triggerSabRead(256, 64);
          return false;
        }
        if (msg.type === 'stopCore') {
          return false;
        }
        return true;
      },
      readIntoImpl: (_offset, out, signal, header) => {
        if (firstRead) {
          firstRead = false;
          out.set(header.subarray(0, out.byteLength));
          return Promise.resolve(out.byteLength);
        }
        activeSignal = signal;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason ?? Error('CONTENT_IO_ABORTED')), { once: true });
        });
      },
    });

    const controller = new AbortController();
    const booting = createRetromDolphin({ ...fx.options, signal: controller.signal });
    for (let i = 0; i < 30 && (!waitForCoreReadySeen || !activeSignal); i += 1) {
      await clock.flushMicrotasks();
      await new Promise((r) => setImmediate(r));
    }
    assert.equal(waitForCoreReadySeen, true);
    assert.ok(activeSignal);

    controller.abort();
    await clock.advance(500);
    await assert.rejects(booting, /DOLPHIN_RUNTIME_EXITED/);
    assert.equal(activeSignal.aborted, true);
    assert.equal(fx.isTerminated(), true);
  } finally {
    clock.restore();
  }
});

test('worker crash latch skips native api.stopCore after disc IO abort or unwound step', async () => {
  const workerSource = await readFile(new URL('../src/upstream-discio-worker.js', import.meta.url), 'utf8');
  const extractFunction = (name) => {
    const match = new RegExp(`^(?:async )?function ${name}\\(`, 'm').exec(workerSource);
    assert.ok(match, `missing worker function ${name}`);
    const end = workerSource.indexOf('\n}', match.index);
    assert.ok(end > match.index, `missing boundary for ${name}`);
    return workerSource.slice(match.index, end + 2);
  };

  const makeWorkerHarness = () => {
    const calls = [];
    const posted = [];
    let now = 1000;
    const context = vm.createContext({
      H_STATE,
      STATE_PENDING,
      Atomics,
      performance: { now: () => now },
      setTimeout: (fn) => { now += 15; fn(); },
      self: { postMessage: (msg) => posted.push(msg) },
      presentationLoopActive: true,
      cancelWgpuReplayPump: () => calls.push('cancelWgpuReplayPump'),
      workletAudioProducer: { stop: () => calls.push('audioStop') },
      api: {
        stopCore: () => calls.push('nativeStopCore'),
        pumpHostJobs: () => {},
        getCoreStateName: () => 'Starting',
        getFrame: () => 0,
      },
      moduleInstance: {
        PThread: { terminateAllThreads: () => calls.push('terminateAllThreads') },
      },
      readCoreTicks: () => 0,
      retromCoreCrashed: false,
      retromDiscIoAborted: false,
      retromContentIoDepth: 0,
      retromContentIoEpoch: 0,
      retromDiscSabI32: null,
    });
    vm.runInContext(
      [
        extractFunction('reportRetromContentIo'),
        extractFunction('isRetromContentIoActive'),
        extractFunction('waitForCoreReady'),
        extractFunction('stopCoreRetrom'),
      ].join('\n'),
      context
    );
    return { context, calls, posted, advance: (ms) => { now += ms; } };
  };

  // Healthy stop calls native stopCore + terminateAllThreads.
  const healthy = makeWorkerHarness();
  const healthyRes = await healthy.context.stopCoreRetrom({});
  assert.equal(healthyRes.stopped, true);
  assert.equal(healthyRes.skippedNativeStop, false);
  assert.deepEqual(healthy.calls, ['cancelWgpuReplayPump', 'audioStop', 'nativeStopCore', 'terminateAllThreads']);

  // After disc IO abort error, stopCoreRetrom skips unsafe native stopCore.
  const aborted = makeWorkerHarness();
  aborted.context.reportRetromContentIo('start');
  aborted.context.reportRetromContentIo('error');
  aborted.context.reportRetromContentIo('end');
  const abortedRes = await aborted.context.stopCoreRetrom({});
  assert.equal(abortedRes.stopped, true);
  assert.equal(abortedRes.skippedNativeStop, true);
  assert.deepEqual(aborted.calls, ['cancelWgpuReplayPump', 'audioStop', 'terminateAllThreads']);

  // After unwound pumpHostJobs during waitForCoreReady, crash latch skips native stopCore.
  const unwound = makeWorkerHarness();
  unwound.context.api.pumpHostJobs = () => { throw Error('CONTENT_IO_ABORTED'); };
  await assert.rejects(() => unwound.context.waitForCoreReady({ timeoutMs: 1000 }), /CONTENT_IO_ABORTED/);
  const unwoundRes = await unwound.context.stopCoreRetrom({});
  assert.equal(unwoundRes.skippedNativeStop, true);
  assert.deepEqual(unwound.calls, ['cancelWgpuReplayPump', 'audioStop', 'terminateAllThreads']);

  // waitForCoreReady slides its boot deadline while disc IO is active and still times out when idle.
  const slowBoot = makeWorkerHarness();
  let polls = 0;
  slowBoot.context.reportRetromContentIo('start');
  slowBoot.context.api.getCoreStateName = () => {
    polls += 1;
    if (polls === 100) {
      slowBoot.context.reportRetromContentIo('end');
      return 'Running';
    }
    return 'Starting';
  };
  slowBoot.context.api.getFrame = () => (polls >= 100 ? 1 : 0);
  const ready = await slowBoot.context.waitForCoreReady({ timeoutMs: 1000 });
  assert.equal(ready.ready, true);
  assert.equal(polls, 100);

  const idleHang = makeWorkerHarness();
  await assert.rejects(() => idleHang.context.waitForCoreReady({ timeoutMs: 1000 }), /DOLPHIN_BOOT_TIMEOUT/);
});

test('boot first-frame deadline slides during Slow 3G disc IO and still times out when idle', async () => {
  const clock = createClock();
  clock.install();
  try {
    let firstRead = true;
    let finishRead = null;
    let workerRef = null;
    const fx = createDolphinFixture({
      clock,
      onWorkerMessage: (worker, msg) => {
        workerRef = worker;
        if (msg.type === 'waitForCoreReady') {
          queueMicrotask(() => worker.emit('message', { id: msg.id, ok: true }));
          return false;
        }
        return true;
      },
      readIntoImpl: (_offset, out, _signal, header) => {
        if (firstRead) {
          firstRead = false;
          out.set(header.subarray(0, out.byteLength));
          return Promise.resolve(out.byteLength);
        }
        return new Promise((resolve) => {
          finishRead = () => {
            out.fill(0x11);
            resolve(out.byteLength);
          };
        });
      },
    });

    const booting = createRetromDolphin(fx.options);
    for (let i = 0; i < 20 && !fx.getMountedSab(); i += 1) {
      await clock.flushMicrotasks();
      await new Promise((r) => setImmediate(r));
    }
    fx.triggerSabRead(64, 64);
    for (let i = 0; i < 20 && !finishRead; i += 1) {
      await clock.flushMicrotasks();
      await new Promise((r) => setImmediate(r));
    }
    await clock.advance(150000);
    finishRead();
    for (let i = 0; i < 10; i += 1) {
      await clock.flushMicrotasks();
      await new Promise((r) => setImmediate(r));
    }
    workerRef.emit('message', {
      type: 'detachedWgpuFrame',
      bitmap: { width: 640, height: 480, close() {} },
    });
    await clock.advance(50);
    const handle = await booting;
    await handle.stop();

    // Idle hang without disc IO still triggers DOLPHIN_BOOT_TIMEOUT.
    let idleReadySent = false;
    const idleFx = createDolphinFixture({
      clock,
      onWorkerMessage: (worker, msg) => {
        if (msg.type === 'waitForCoreReady') {
          queueMicrotask(() => {
            idleReadySent = true;
            worker.emit('message', { id: msg.id, ok: true });
          });
          return false;
        }
        return true;
      },
    });
    const idleBoot = createRetromDolphin(idleFx.options);
    for (let i = 0; i < 30 && !idleReadySent; i += 1) {
      await clock.flushMicrotasks();
      await new Promise((r) => setImmediate(r));
    }
    await clock.flushMicrotasks();
    await clock.advance(125000);
    await assert.rejects(idleBoot, /DOLPHIN_BOOT_TIMEOUT/);
  } finally {
    clock.restore();
  }
});
