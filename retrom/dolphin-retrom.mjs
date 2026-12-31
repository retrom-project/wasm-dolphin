// SPDX-License-Identifier: GPL-2.0-or-later

import {
  attachContentBridge,
  contentAbi,
  contractSha256,
  detectDiscExtension,
} from './disc-bridge.mjs';
import {
  MAX_CHECKPOINT_BYTES,
  decodeCheckpoint,
  encodeCheckpoint,
} from './checkpoint.mjs';
import { bindInput } from './input.mjs';
import {
  WIIMOTE_STATE_SLOT_COUNT,
  WII_CONTROLLER_MODES,
  bindWiiInput,
  defaultWiimoteState,
  writeWiimoteStateSnapshot,
} from './wii-input.mjs';
import {
  INPUT_STATE_SLOT_COUNT,
  writeInputStateSnapshot,
} from '../src/input-transport.js';
import { createAudioPcmRing } from '../src/audio-pcm-ring.js';

export const RETROM_DOLPHIN_ABI = 'dolphin-host-v1';
export { contentAbi, contractSha256 };
export const RETROM_DOLPHIN_CHECKPOINT_MAX_BYTES = MAX_CHECKPOINT_BYTES;
export const DEFAULT_DISPLAY_ASPECT_RATIO = 4 / 3;

const MIN_SURFACE_WIDTH = 320;
const MIN_SURFACE_HEIGHT = 240;
const MAX_SURFACE_WIDTH = 1920;
const MAX_SURFACE_HEIGHT = 1440;
const BOOT_FIRST_FRAME_TIMEOUT_MS = 120000;
const OPERATION_TIMEOUT_MS = 15000;
const STARTUP_OPERATION_TIMEOUT_MS = 90000;
const CHECKPOINT_OPERATION_TIMEOUT_MS = 45000;
const STOP_TIMEOUT_ACTIVE_IO_MS = 500;
const STOP_TIMEOUT_IDLE_MS = 1500;
const PAUSE_ACTIVE_IO_YIELD_MS = 250;
const AUDIO_CLOSE_TIMEOUT_MS = 250;
const LEGACY_AUDIO_PUMP_MS = 15;
const LEGACY_AUDIO_TARGET_LEAD_S = 0.12;
const LEGACY_AUDIO_START_LEAD_S = 0.05;
const LEGACY_AUDIO_CHUNK_FRAMES = 1024;
// Match upstream core-host defaults: keep unverified blockmerge (bit 17) and
// shortprefix (bit 21) disabled while keeping regalloc and smearcompile enabled.
const DEFAULT_CACHED_INTERPRETER_DISABLE_MASK = (1 << 17) | (1 << 21);

export function computeSurfaceSize(
  viewportWidth,
  viewportHeight,
  dpr = 1,
  aspectRatio = DEFAULT_DISPLAY_ASPECT_RATIO
) {
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? Math.max(1, Math.min(2, dpr)) : 1;
  const safeAspect = Number.isFinite(aspectRatio) && aspectRatio > 0 ? aspectRatio : DEFAULT_DISPLAY_ASPECT_RATIO;
  const vw = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 640;
  const vh = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 480;
  const fittedHeight = (vw / vh) >= safeAspect ? vh : vw / safeAspect;
  const maxHeight = Math.min(MAX_SURFACE_HEIGHT, MAX_SURFACE_WIDTH / safeAspect);
  const minHeight = Math.min(maxHeight, Math.max(MIN_SURFACE_HEIGHT, MIN_SURFACE_WIDTH / safeAspect));
  const clampedHeight = Math.max(minHeight, Math.min(maxHeight, fittedHeight * safeDpr));
  const height = Math.max(1, Math.min(MAX_SURFACE_HEIGHT, Math.round(clampedHeight)));
  const width = Math.max(1, Math.min(MAX_SURFACE_WIDTH, Math.round(clampedHeight * safeAspect)));
  return { width, height, dpr: safeDpr };
}

async function hasWebGpuAdapter(win) {
  try {
    const gpu = win.navigator?.gpu;
    if (!gpu || typeof gpu.requestAdapter !== 'function') {
      return false;
    }
    const adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' });
    return Boolean(adapter);
  } catch {
    return false;
  }
}

export async function createRetromDolphin(options) {
  if (!options || options.content?.abi !== contentAbi || options.content.contractSha256 !== contractSha256 ||
      options.content.disc?.abi !== contentAbi || options.content.disc.sizeBytes !== options.disc?.sizeBytes ||
      Object.keys(options.disc ?? {}).sort().join(',') !== 'sha256,sizeBytes' ||
      !/^[a-f0-9]{64}$/u.test(options.disc.sha256)) {
    throw Error('CONTENT_IO_ABI_MISMATCH');
  }

  const workerUrl = assetURL(options.assets, 'dolphin-worker.mjs');
  const coreUrl = assetURL(options.assets, 'dolphin-core-upstream.js');
  const wasmUrl = assetURL(options.assets, 'dolphin-core-upstream.wasm');
  const audioWorkletUrl = assetURL(options.assets, 'dolphin-audio-worklet.mjs');

  const win = options.target?.ownerDocument?.defaultView;
  if (!win || !win.crossOriginIsolated || typeof SharedArrayBuffer !== 'function') {
    throw Error('DOLPHIN_THREADS_UNAVAILABLE');
  }

  const targetOptions = options.options ?? {};
  const requestedRenderer = targetOptions.renderer ?? 'auto';
  if (!['auto', 'webgpu', 'software'].includes(requestedRenderer)) {
    throw Error('DOLPHIN_RUNTIME_CONFIG_INVALID');
  }
  const requestedSystem = targetOptions.system ?? 'gamecube';
  if (!['gamecube', 'wii'].includes(requestedSystem)) {
    throw Error('DOLPHIN_RUNTIME_CONFIG_INVALID');
  }
  const isWii = requestedSystem === 'wii';
  const requestedWiiController = targetOptions.wiiController ?? 'wiimote-nunchuk';
  if (isWii && !Object.hasOwn(WII_CONTROLLER_MODES, requestedWiiController)) {
    throw Error('DOLPHIN_RUNTIME_CONFIG_INVALID');
  }

  const webgpuAvailable = requestedRenderer === 'software' ? false : await hasWebGpuAdapter(win);
  if (requestedRenderer === 'webgpu' && !webgpuAvailable) {
    throw Error('DOLPHIN_WEBGPU_UNAVAILABLE');
  }
  const useWebGpu = requestedRenderer === 'webgpu' || (requestedRenderer === 'auto' && webgpuAvailable);

  const canvas = options.target.ownerDocument.createElement('canvas');
  canvas.id = 'dolphinOutputCanvas';
  canvas.setAttribute('aria-label', isWii ? 'Dolphin Nintendo Wii game' : 'Dolphin Nintendo GameCube game');
  canvas.width = 640;
  canvas.height = 480;
  canvas.tabIndex = 0;
  canvas.style.cssText = 'display:block;width:100%;height:100%;object-fit:fill;outline:none;background:#000;';
  const ctx2d = canvas.getContext('2d', { alpha: false });
  if (!ctx2d) {
    throw Error('DOLPHIN_CANVAS_UNAVAILABLE');
  }
  options.target.append(canvas);

  let stopped = false;
  let stopPromise = null;
  let failure = null;
  let worker = null;
  let discBridge = null;
  let input = null;
  let nextRequestId = 1;
  const pending = new Map();
  let presentedFrames = 0;
  let latestCoreFrame = 0;
  let paused = false;
  let pauseUnconfirmed = false;
  let checkpointInFlight = false;
  let ioActive = false;
  let ioEpoch = 0;
  let ioAborted = false;
  let workerCrashed = false;
  let volume = 1;
  let audioCtx = null;
  let gainNode = null;
  let workletNode = null;
  let workletRing = null;
  let workletActive = false;
  let legacyAudioTimer = 0;
  let legacyAudioPumpPending = false;
  let legacyNextPlayTime = 0;
  let inputGeneration = 0;
  let wiimoteGeneration = 0;
  const inputStateSab = new SharedArrayBuffer(INPUT_STATE_SLOT_COUNT * Int32Array.BYTES_PER_ELEMENT);
  const inputStateView = new Int32Array(inputStateSab);
  const wiimoteStateSab = isWii
    ? new SharedArrayBuffer(WIIMOTE_STATE_SLOT_COUNT * Int32Array.BYTES_PER_ELEMENT)
    : null;
  const wiimoteStateView = wiimoteStateSab ? new Int32Array(wiimoteStateSab) : null;
  const reader = options.content.disc;

  const scheduleTimeout = (fn, ms) =>
    (typeof win.setTimeout === 'function' ? win.setTimeout(fn, ms) : setTimeout(fn, ms));
  const cancelTimeout = (id) => {
    if (id === null || id === undefined) {
      return;
    }
    if (typeof win.clearTimeout === 'function') {
      win.clearTimeout(id);
    } else {
      clearTimeout(id);
    }
  };
  const clearPendingTimer = (entry) => {
    if (entry.timer !== null) {
      cancelTimeout(entry.timer);
      entry.timer = null;
    }
  };
  const armPendingTimer = (id, entry) => {
    clearPendingTimer(entry);
    if (entry.yieldOnActiveIo && ioActive) {
      entry.timer = scheduleTimeout(() => {
        if (!pending.delete(id)) {
          return;
        }
        entry.resolve({ paused: true, yieldedOnActiveIo: true });
      }, PAUSE_ACTIVE_IO_YIELD_MS);
      return;
    }
    if (entry.deferOnIo && ioActive) {
      return;
    }
    entry.timer = scheduleTimeout(() => {
      if (!pending.delete(id)) {
        return;
      }
      entry.reject(Error('DOLPHIN_OPERATION_TIMEOUT'));
    }, entry.timeoutMs);
  };

  const onContentIo = (phase) => {
    if (phase === 'start') {
      ioActive = true;
      ioEpoch += 1;
      for (const [id, entry] of pending) {
        if (entry.deferOnIo || entry.yieldOnActiveIo) {
          armPendingTimer(id, entry);
        }
      }
    } else if (phase === 'error') {
      ioAborted = true;
    } else {
      ioActive = false;
      ioEpoch += 1;
      for (const [id, entry] of pending) {
        if (entry.deferOnIo || entry.yieldOnActiveIo) {
          armPendingTimer(id, entry);
        }
      }
    }
  };

  const reportFailure = (error) => {
    if (stopped || failure) {
      return;
    }
    failure = error instanceof Error ? error : Error('DOLPHIN_RUNTIME_FAILED');
    options.onFailure?.(failure);
  };

  const rejectAllPending = (error) => {
    for (const entry of pending.values()) {
      clearPendingTimer(entry);
      entry.reject(error);
    }
    pending.clear();
  };

  const defaultTimeoutFor = (type) => {
    if (type === 'stopCore') {
      return (ioActive || ioAborted || workerCrashed || failure)
        ? STOP_TIMEOUT_ACTIVE_IO_MS
        : STOP_TIMEOUT_IDLE_MS;
    }
    if (type === 'waitForCoreReady') {
      return BOOT_FIRST_FRAME_TIMEOUT_MS + 5000;
    }
    if (type === 'load' || type === 'mountContentBridge') {
      return STARTUP_OPERATION_TIMEOUT_MS;
    }
    if (type === 'saveCheckpointFiles' || type === 'loadStateFileChecked') {
      return CHECKPOINT_OPERATION_TIMEOUT_MS;
    }
    return OPERATION_TIMEOUT_MS;
  };

  const requestWorker = (type, payload = {}, transfer = [], requestOptions = {}) => {
    if (!worker || (stopped && !requestOptions.allowWhileStopping)) {
      return Promise.reject(failure ?? Error('DOLPHIN_RUNTIME_EXITED'));
    }
    const id = nextRequestId++;
    const timeoutMs = requestOptions.timeoutMs ?? defaultTimeoutFor(type);
    const deferOnIo = requestOptions.deferOnIo ?? (type !== 'stopCore');
    const yieldOnActiveIo = Boolean(requestOptions.yieldOnActiveIo);
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, type, timer: null, timeoutMs, deferOnIo, yieldOnActiveIo };
      pending.set(id, entry);
      armPendingTimer(id, entry);
      try {
        worker.postMessage({ id, type, payload }, transfer);
      } catch (error) {
        clearPendingTimer(entry);
        pending.delete(id);
        reject(error);
      }
    });
  };

  const postWorkerOneWay = (type, payload = {}) => {
    if (!worker || stopped) {
      return;
    }
    try {
      worker.postMessage({ type, payload, oneWay: true });
    } catch { /* Worker may be terminating. */ }
  };

  const applyVolumeGain = () => {
    if (!audioCtx || !gainNode || audioCtx.state === 'closed') {
      return;
    }
    const targetGain = paused ? 0 : volume;
    gainNode.gain.setTargetAtTime(targetGain, audioCtx.currentTime, 0.01);
  };

  const stopLegacyAudioPump = () => {
    if (legacyAudioTimer) {
      win.clearInterval(legacyAudioTimer);
      legacyAudioTimer = 0;
    }
  };

  const pumpLegacyAudio = async () => {
    if (stopped || paused || workletActive || legacyAudioPumpPending || !audioCtx || !gainNode || volume <= 0) {
      return;
    }
    if (audioCtx.state !== 'running') {
      return;
    }
    legacyAudioPumpPending = true;
    try {
      const now = audioCtx.currentTime;
      if (legacyNextPlayTime < now + LEGACY_AUDIO_START_LEAD_S) {
        legacyNextPlayTime = now + LEGACY_AUDIO_START_LEAD_S;
      }
      const horizon = now + LEGACY_AUDIO_TARGET_LEAD_S;
      let scheduled = 0;
      while (!stopped && !paused && !workletActive && legacyNextPlayTime < horizon && scheduled < 4) {
        const chunk = await requestWorker('mixAudio', { frames: LEGACY_AUDIO_CHUNK_FRAMES });
        if (!chunk?.available || !chunk.samples || !chunk.frames || stopped || paused) {
          break;
        }
        const channels = Math.min(2, Math.max(1, Number(chunk.channels) || 2));
        const sampleRate = Math.max(8000, Number(chunk.sampleRate) || audioCtx.sampleRate || 48000);
        const samples = chunk.samples instanceof Int16Array ? chunk.samples : new Int16Array(chunk.samples);
        const usableFrames = Math.min(Number(chunk.frames) || 0, Math.floor(samples.length / channels));
        if (usableFrames <= 0) {
          break;
        }
        const buffer = audioCtx.createBuffer(channels, usableFrames, sampleRate);
        for (let ch = 0; ch < channels; ch += 1) {
          const out = buffer.getChannelData(ch);
          for (let f = 0; f < usableFrames; f += 1) {
            out[f] = samples[f * channels + ch] / 32768;
          }
        }
        const node = audioCtx.createBufferSource();
        node.buffer = buffer;
        node.connect(gainNode);
        const startAt = Math.max(audioCtx.currentTime + LEGACY_AUDIO_START_LEAD_S, legacyNextPlayTime);
        node.start(startAt);
        legacyNextPlayTime = startAt + usableFrames / sampleRate;
        scheduled += 1;
      }
    } catch { /* Ignore transient audio pump failures on exit. */ } finally {
      legacyAudioPumpPending = false;
    }
  };

  const startLegacyAudioPump = () => {
    if (legacyAudioTimer || workletActive || stopped) {
      return;
    }
    legacyAudioTimer = win.setInterval(() => {
      void pumpLegacyAudio();
    }, LEGACY_AUDIO_PUMP_MS);
  };

  const unlockAudio = () => {
    if (stopped || paused || !audioCtx || audioCtx.state === 'closed') {
      return;
    }
    if (audioCtx.state !== 'running') {
      void audioCtx.resume().catch(() => {});
    }
  };

  const initAudio = async () => {
    const AudioContextCtor = win.AudioContext || win.webkitAudioContext;
    if (!AudioContextCtor) {
      return;
    }
    try {
      audioCtx = new AudioContextCtor({ sampleRate: 48000, latencyHint: 'interactive' });
    } catch {
      try {
        audioCtx = new AudioContextCtor({ latencyHint: 'interactive' });
      } catch {
        audioCtx = null;
        return;
      }
    }
    gainNode = audioCtx.createGain();
    gainNode.gain.value = volume;
    gainNode.connect(audioCtx.destination);

    if (audioCtx.audioWorklet && typeof win.AudioWorkletNode === 'function' && audioCtx.sampleRate === 48000) {
      try {
        workletRing = createAudioPcmRing();
        await audioCtx.audioWorklet.addModule(audioWorkletUrl);
        const node = new win.AudioWorkletNode(audioCtx, 'dolphin-pcm', {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [2],
          processorOptions: { sab: workletRing.sab },
        });
        node.connect(gainNode);
        const activation = await requestWorker('configureAudioWorklet', {
          enabled: true,
          muted: volume === 0,
          sab: workletRing.sab,
        });
        if (activation?.active) {
          workletNode = node;
          workletActive = true;
          node.onprocessorerror = () => {
            workletActive = false;
            try { workletNode?.disconnect(); } catch {}
            workletNode = null;
            void requestWorker('configureAudioWorklet', { enabled: false, muted: volume === 0, sab: null }).catch(() => {});
            startLegacyAudioPump();
          };
          return;
        }
        node.disconnect();
      } catch {
        workletNode = null;
        workletRing = null;
        workletActive = false;
      }
    }
    startLegacyAudioPump();
  };

  const onStartupAbort = () => {
    void stop();
  };

  const stopInternal = async () => {
    if (stopped) {
      return;
    }
    stopped = true;
    options.signal?.removeEventListener('abort', onStartupAbort);
    input?.stop();
    input = null;
    stopLegacyAudioPump();
    if (workletNode) {
      try { workletNode.disconnect(); } catch {}
      workletNode = null;
    }
    workletActive = false;
    workletRing = null;
    const wasIoActive = ioActive || Boolean(discBridge?.isIoActive?.());
    const skipNativeStop = Boolean(wasIoActive || ioAborted || workerCrashed || failure);
    // Close disc bridge first so any worker/pthread blocked in Atomics.wait wakes immediately.
    discBridge?.close();
    discBridge = null;
    if (worker) {
      const currentWorker = worker;
      rejectAllPending(Error('DOLPHIN_RUNTIME_EXITED'));
      const stopTimeoutMs = skipNativeStop ? STOP_TIMEOUT_ACTIVE_IO_MS : STOP_TIMEOUT_IDLE_MS;
      try {
        await requestWorker(
          'stopCore',
          { skipNativeStop },
          [],
          { timeoutMs: stopTimeoutMs, deferOnIo: false, allowWhileStopping: true }
        );
      } catch {
        // Bound stop teardown cleanly before terminating the worker.
      } finally {
        worker = null;
        rejectAllPending(Error('DOLPHIN_RUNTIME_EXITED'));
        try {
          currentWorker.terminate();
        } catch {}
      }
    }
    if (audioCtx) {
      await Promise.race([audioCtx.close().catch(() => {}), sleep(AUDIO_CLOSE_TIMEOUT_MS)]);
      audioCtx = null;
    }
    gainNode = null;
    canvas.remove();
  };

  const stop = () => {
    if (!stopPromise) {
      stopPromise = stopInternal();
    }
    return stopPromise;
  };

  const sendInputState = (state) => {
    if (stopped || !worker) {
      return;
    }
    inputGeneration = ((inputGeneration + 1) >>> 0) || 1;
    const sentAtEpochMs = Date.now();
    writeInputStateSnapshot(inputStateView, {
      ...state,
      inputGeneration,
      sentAtEpochMs,
    });
    postWorkerOneWay('setInputState', {
      ...state,
      inputGeneration,
      inputSentAtEpochMs: sentAtEpochMs,
    });
  };

  const sendWiimoteState = (state) => {
    if (stopped || !worker || !wiimoteStateView) {
      return;
    }
    wiimoteGeneration = ((wiimoteGeneration + 1) >>> 0) || 1;
    const payload = { ...state, generation: wiimoteGeneration };
    writeWiimoteStateSnapshot(wiimoteStateView, payload);
    postWorkerOneWay('setWiimoteState', payload);
  };

  try {
    if (options.signal?.aborted) {
      throw Error('DOLPHIN_RUNTIME_EXITED');
    }
    options.signal?.addEventListener('abort', onStartupAbort, { once: true });

    const header = new Uint8Array(Math.min(256, options.disc.sizeBytes));
    await reader.readInto(0, header, options.signal);
    const extension = detectDiscExtension(header);

    const restored = options.restorePayload
      ? decodeCheckpoint(options.restorePayload, options.disc.sha256)
      : null;

    if (stopped || options.signal?.aborted) {
      throw Error('DOLPHIN_RUNTIME_EXITED');
    }

    discBridge = attachContentBridge(reader, reportFailure, onContentIo);

    worker = new win.Worker(workerUrl, { type: 'module', name: 'dolphin-retrom-worker' });
    worker.addEventListener('message', (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') {
        return;
      }
      if ((msg.type === 'detachedWgpuFrame' || msg.type === 'detachedOglFrame') && msg.bitmap) {
        const bitmap = msg.bitmap;
        if (stopped) {
          try { bitmap.close(); } catch {}
          return;
        }
        const bw = bitmap.width || msg.width || 640;
        const bh = bitmap.height || msg.height || 480;
        if (canvas.width !== bw || canvas.height !== bh) {
          canvas.width = bw;
          canvas.height = bh;
        }
        ctx2d.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        try { bitmap.close(); } catch {}
        presentedFrames += 1;
        return;
      }
      if (msg.type === 'frameUpdate' && msg.payload) {
        if (Number.isFinite(msg.payload.frame)) {
          latestCoreFrame = Math.max(latestCoreFrame, msg.payload.frame >>> 0);
        }
        return;
      }
      if (msg.type === 'coreCrashed') {
        workerCrashed = true;
        reportFailure(Error(msg.reason || 'DOLPHIN_CORE_ABORTED'));
        return;
      }
      if (msg.type === 'status') {
        return;
      }
      if (msg.id !== undefined) {
        const entry = pending.get(msg.id);
        if (entry) {
          pending.delete(msg.id);
          clearPendingTimer(entry);
          if (msg.ok) {
            entry.resolve(msg);
          } else {
            entry.reject(Error(msg.error || 'DOLPHIN_WORKER_REQUEST_FAILED'));
          }
        }
      }
    });
    worker.addEventListener('error', (event) => {
      workerCrashed = true;
      const err = Error(event.message || 'DOLPHIN_WORKER_ERROR');
      rejectAllPending(err);
      reportFailure(err);
    });

    await requestWorker('load', {
      coreUrl,
      wasmUrl,
      skipPrebuiltCache: true,
      videoBackend: useWebGpu ? 'WebGPU-Real' : 'Software Renderer',
      cpuThread: useWebGpu,
      cpuCore: 'cached',
      cachedInterpreterDisableMask: DEFAULT_CACHED_INTERPRETER_DISABLE_MASK,
      ppcWasmJit: true,
      ppcWasmJitForce: useWebGpu,
      ppcWasmJitTier: 'mixed',
      ppcWasmJitWarmupFrames: useWebGpu ? 8 : 300,
      cpuOverclock: 1,
      emulationSpeed: 1,
      presentationScale: 1,
      presenterBackend: useWebGpu ? 'webgpu' : '2d',
      presentationPacing: useWebGpu ? 'direct' : 'smooth',
      wgpuDetachedPresenter: useWebGpu,
      detachedSoftware: !useWebGpu,
      wgpuReplayPump: useWebGpu,
      wgpuUboPack: useWebGpu,
      wgpuGeometryPack: useWebGpu,
      wgpuStateCache: useWebGpu,
      wgpuUboCache: useWebGpu,
      wgpuMaxInFlightPresents: useWebGpu ? 1 : 0,
      wgpuDiagnosticQuiet: true,
      inputStateSab,
      wiimoteStateSab,
    });

    if (stopped || options.signal?.aborted) {
      throw Error('DOLPHIN_RUNTIME_EXITED');
    }

    const gcFiles = [];
    const wiiFiles = [];
    const gcTransfer = [];
    if (restored) {
      for (const [path, bytes] of restored.entries()) {
        if (path.startsWith('gc/')) {
          const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
          gcFiles.push({ path, bytes: ab });
          gcTransfer.push(ab);
        } else if (path.startsWith('wii/')) {
          const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
          wiiFiles.push({ path, bytes: ab });
          gcTransfer.push(ab);
        }
      }
    }

    await requestWorker(
      'mountContentBridge',
      {
        sab: discBridge.sab,
        sizeBytes: options.disc.sizeBytes,
        name: `disc.${extension}`,
        gcFiles,
        wiiFiles,
        initialWiimoteState: isWii ? defaultWiimoteState(requestedWiiController) : null,
      },
      gcTransfer
    );

    await requestWorker('waitForCoreReady', { timeoutMs: BOOT_FIRST_FRAME_TIMEOUT_MS });
    if (stopped || options.signal?.aborted) {
      throw Error('DOLPHIN_RUNTIME_EXITED');
    }
    if (failure) {
      throw failure;
    }

    let bootDeadline = performance.now() + BOOT_FIRST_FRAME_TIMEOUT_MS;
    let bootSeenIoEpoch = ioEpoch;
    while (performance.now() < bootDeadline) {
      if (stopped || options.signal?.aborted) {
        throw Error('DOLPHIN_RUNTIME_EXITED');
      }
      if (failure) {
        throw failure;
      }
      if (presentedFrames > 0) {
        break;
      }
      if (ioActive || ioEpoch !== bootSeenIoEpoch) {
        bootSeenIoEpoch = ioEpoch;
        bootDeadline = performance.now() + BOOT_FIRST_FRAME_TIMEOUT_MS;
      }
      await sleep(25);
    }
    if (presentedFrames === 0) {
      throw Error('DOLPHIN_BOOT_TIMEOUT');
    }

    if (restored) {
      const stateBytes = restored.get('state.sav');
      const stateCopy = stateBytes.buffer.slice(stateBytes.byteOffset, stateBytes.byteOffset + stateBytes.byteLength);
      const loaded = await requestWorker('loadStateFileChecked', { bytes: stateCopy }, [stateCopy]);
      if (!loaded?.loaded) {
        throw Error('DOLPHIN_RESTORE_STATE_FAILED');
      }
      const framesBeforeRestore = presentedFrames;
      let settleDeadline = performance.now() + 10000;
      let settleSeenIoEpoch = ioEpoch;
      while (performance.now() < settleDeadline && presentedFrames === framesBeforeRestore) {
        if (stopped || options.signal?.aborted) {
          throw Error('DOLPHIN_RUNTIME_EXITED');
        }
        if (failure) {
          throw failure;
        }
        if (ioActive || ioEpoch !== settleSeenIoEpoch) {
          settleSeenIoEpoch = ioEpoch;
          settleDeadline = performance.now() + 10000;
        }
        await sleep(20);
      }
    }

    await initAudio();
    if (stopped || options.signal?.aborted) {
      throw Error('DOLPHIN_RUNTIME_EXITED');
    }

    options.signal?.removeEventListener('abort', onStartupAbort);
    input = isWii
      ? bindWiiInput(sendWiimoteState, canvas, win, requestedWiiController, unlockAudio)
      : bindInput(sendInputState, canvas, win, unlockAudio);
    canvas.focus();
  } catch (error) {
    await stop();
    throw error;
  }

  return {
    canvas,
    frameCount: () => Math.max(presentedFrames, latestCoreFrame),
    async pause() {
      if (stopped || failure) {
        throw failure ?? Error('DOLPHIN_RUNTIME_EXITED');
      }
      const wasPaused = paused;
      input?.pause();
      paused = true;
      applyVolumeGain();
      if (audioCtx && audioCtx.state === 'running') {
        await audioCtx.suspend().catch(() => {});
      }
      if (ioAborted || workerCrashed) {
        return;
      }
      try {
        const reply = await requestWorker('setCorePaused', { paused: true }, [], {
          yieldOnActiveIo: true,
        });
        pauseUnconfirmed = Boolean(reply?.yieldedOnActiveIo);
      } catch (error) {
        paused = wasPaused;
        applyVolumeGain();
        throw error;
      }
    },
    async resume() {
      if (stopped || failure) {
        throw failure ?? Error('DOLPHIN_RUNTIME_EXITED');
      }
      if (ioAborted || workerCrashed) {
        throw failure ?? Error('DOLPHIN_CORE_ABORTED');
      }
      await requestWorker('setCorePaused', { paused: false });
      pauseUnconfirmed = false;
      paused = false;
      applyVolumeGain();
      unlockAudio();
      input?.resume();
    },
    async checkpoint() {
      if (stopped || failure) {
        throw failure ?? Error('DOLPHIN_RUNTIME_EXITED');
      }
      if (checkpointInFlight) {
        throw Error('DOLPHIN_CHECKPOINT_BUSY');
      }
      checkpointInFlight = true;
      const wasPaused = paused;
      let pausedCore = false;
      let failed = false;
      try {
        input?.pause();
        if (!wasPaused || pauseUnconfirmed) {
          await requestWorker('setCorePaused', { paused: true });
          pauseUnconfirmed = false;
          pausedCore = !wasPaused;
        }
        const captured = await requestWorker('saveCheckpointFiles');
        if (!captured?.saved || !captured.stateBytes) {
          throw Error('DOLPHIN_SAVE_STATE_FAILED');
        }
        const files = new Map();
        files.set('state.sav', new Uint8Array(captured.stateBytes));
        for (const entry of captured.gcFiles ?? []) {
          files.set(entry.path, new Uint8Array(entry.bytes));
        }
        for (const entry of captured.wiiFiles ?? []) {
          files.set(entry.path, new Uint8Array(entry.bytes));
        }
        return encodeCheckpoint(files, options.disc.sha256);
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        try {
          if (pausedCore && !paused && !stopped && !failure) {
            await requestWorker('setCorePaused', { paused: false });
          }
          if (!wasPaused && !paused && !stopped && !failure) {
            input?.resume();
          }
        } catch (resumeError) {
          if (!failed) {
            throw resumeError;
          }
        } finally {
          checkpointInFlight = false;
        }
      }
    },
    screenshot: () => new Promise((resolve, reject) => {
      if (stopped) {
        reject(Error('DOLPHIN_RUNTIME_EXITED'));
        return;
      }
      canvas.toBlob(
        (blob) => (blob?.size ? resolve(blob) : reject(Error('DOLPHIN_SCREENSHOT_FAILED'))),
        'image/png'
      );
    }),
    setVolume(value) {
      if (stopped) {
        return;
      }
      volume = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 1));
      applyVolumeGain();
      postWorkerOneWay('setAudioMuted', { muted: volume === 0 });
      if (volume > 0 && !paused) {
        unlockAudio();
      }
    },
    setVideoMode(mode) {
      if (stopped) {
        return;
      }
      const crisp = mode === 'pixel';
      ctx2d.imageSmoothingEnabled = !crisp;
      canvas.style.setProperty('image-rendering', crisp ? 'pixelated' : 'auto', 'important');
    },
    stop,
  };
}

function assetURL(assets, name) {
  const url = assets?.[name];
  if (typeof url !== 'string' || !url.startsWith('blob:')) {
    throw Error('DOLPHIN_ASSET_INVALID');
  }
  return url;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

if (typeof window !== 'undefined') {
  window.__RETROM_DOLPHIN_CORE_MODULE_V1__ = {
    RETROM_DOLPHIN_ABI,
    RETROM_DOLPHIN_CHECKPOINT_MAX_BYTES,
    contentAbi,
    contractSha256,
    createRetromDolphin,
  };
}
