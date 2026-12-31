// SPDX-License-Identifier: GPL-2.0-or-later

export const contentAbi = 'content-io-v1';
export const contractSha256 = 'e1f59c8e5e6c1175444a09c0e8c8c4095a3be6d6c3d836a1c594e4f67f026e21';

export const HEADER_WORDS = 16;
export const HEADER_BYTES = HEADER_WORDS * Int32Array.BYTES_PER_ELEMENT;
export const DATA_CAPACITY_BYTES = 1024 * 1024;
export const CONTENT_IO_SAB_BYTES = HEADER_BYTES + DATA_CAPACITY_BYTES;

export const H_MAGIC = 0;
export const H_VERSION = 1;
export const H_STATE = 2;
export const H_DOORBELL = 3;
export const H_OFFSET_LO = 4;
export const H_OFFSET_HI = 5;
export const H_LENGTH = 6;
export const H_RESULT = 7;

export const BRIDGE_MAGIC = 0x444c494f; // 'DLIO'
export const BRIDGE_VERSION = 1;

export const STATE_FREE = 0;
export const STATE_PENDING = 1;
export const STATE_DONE = 2;
export const STATE_CLOSED = 3;

export const E_IO = -1;
export const E_INVALID = -2;
export const E_CANCELLED = -5;

const FALLBACK_POLL_MS = 2;

/**
 * Detect Dolphin-supported GameCube/Wii disc, WAD, or executable extension
 * strictly from file header magic bytes (no reliance on host filenames).
 */
export function detectDiscExtension(header) {
  if (!(header instanceof Uint8Array)) {
    throw Error('DOLPHIN_DISC_HEADER_INVALID');
  }
  if (header.byteLength >= 4) {
    // ELF: 0x7F 'E' 'L' 'F'
    if (header[0] === 0x7f && header[1] === 0x45 && header[2] === 0x4c && header[3] === 0x46) {
      return 'elf';
    }
    // WBFS: 'W' 'B' 'F' 'S'
    if (header[0] === 0x57 && header[1] === 0x42 && header[2] === 0x46 && header[3] === 0x53) {
      return 'wbfs';
    }
    // RVZ: 'R' 'V' 'Z' 0x01
    if (header[0] === 0x52 && header[1] === 0x56 && header[2] === 0x5a && header[3] === 0x01) {
      return 'rvz';
    }
    // WIA: 'W' 'I' 'A' 0x01
    if (header[0] === 0x57 && header[1] === 0x49 && header[2] === 0x41 && header[3] === 0x01) {
      return 'wia';
    }
    // GCZ: 0xB10BC001 little-endian -> 0x01 0xC0 0x0B 0xB1
    if (header[0] === 0x01 && header[1] === 0xc0 && header[2] === 0x0b && header[3] === 0xb1) {
      return 'gcz';
    }
    // CISO: 'C' 'I' 'S' 'O'
    if (header[0] === 0x43 && header[1] === 0x49 && header[2] === 0x53 && header[3] === 0x4f) {
      return 'ciso';
    }
  }
  // Wii WAD: header size 0x00000020 followed by 'Is', 'ib', or 'Bk'
  if (header.byteLength >= 8 &&
      header[0] === 0x00 && header[1] === 0x00 && header[2] === 0x00 && header[3] === 0x20 &&
      ((header[4] === 0x49 && header[5] === 0x73) ||
       (header[4] === 0x69 && header[5] === 0x62) ||
       (header[4] === 0x42 && header[5] === 0x6b))) {
    return 'wad';
  }
  // Standard GameCube disc magic at 0x1C: 0xC2339F3D (big-endian)
  if (header.byteLength >= 0x20 &&
      header[0x1c] === 0xc2 && header[0x1d] === 0x33 && header[0x1e] === 0x9f && header[0x1f] === 0x3d) {
    return 'iso';
  }
  // Standard Wii disc magic at 0x18: 0x5D1C9EA3 (big-endian)
  if (header.byteLength >= 0x1c &&
      header[0x18] === 0x5d && header[0x19] === 0x1c && header[0x1a] === 0x9e && header[0x1b] === 0xa3) {
    return 'iso';
  }
  // GameCube DOL executable header (256 bytes): text[0] offset >= 0x100, entry point in MEM1 (0x80000000..0x817FFFFF)
  if (header.byteLength >= 0xe4) {
    const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
    const text0Offset = view.getUint32(0x00, false);
    const text0Size = view.getUint32(0x90, false);
    const entryPoint = view.getUint32(0xe0, false);
    if (text0Offset >= 0x100 && (text0Offset & 3) === 0 && text0Size > 0 &&
        entryPoint >= 0x80000000 && entryPoint < 0x81800000) {
      return 'dol';
    }
  }
  return 'iso';
}

function cancellable(promise, signal) {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? Error('CONTENT_IO_ABORTED'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? Error('CONTENT_IO_ABORTED'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

/**
 * Main-thread bridge connecting Retrom ContentReaderV1 directly to a
 * SharedArrayBuffer consumed synchronously by the Emscripten worker's
 * CONTENTIOFS filesystem.
 *
 * No separate network layer, cache, or read timeout is introduced here:
 * Content I/O owns Range windowing, persistent caching, outage recovery, and
 * abort semantics.
 */
export function attachContentBridge(reader, reportFailure, options = {}) {
  if (typeof SharedArrayBuffer !== 'function') {
    throw Error('DOLPHIN_SHARED_MEMORY_REQUIRED');
  }
  if (!reader || typeof reader.readInto !== 'function' ||
      !Number.isSafeInteger(reader.sizeBytes) || reader.sizeBytes < 1) {
    throw Error('CONTENT_IO_ABI_MISMATCH');
  }
  const onIo = typeof options === 'function' ? options : options?.onIo;

  const sizeBytes = reader.sizeBytes;
  const sab = new SharedArrayBuffer(CONTENT_IO_SAB_BYTES);
  const i32 = new Int32Array(sab, 0, HEADER_WORDS);
  const dataU8 = new Uint8Array(sab, HEADER_BYTES, DATA_CAPACITY_BYTES);

  Atomics.store(i32, H_MAGIC, BRIDGE_MAGIC);
  Atomics.store(i32, H_VERSION, BRIDGE_VERSION);
  Atomics.store(i32, H_STATE, STATE_FREE);
  Atomics.store(i32, H_DOORBELL, 0);
  Atomics.store(i32, H_RESULT, 0);

  let closed = false;
  let failed = false;
  let activeController = null;
  let fallbackTimer = 0;
  let scratchBuf = null;
  let activeCount = 0;

  const isAbortedError = (error) =>
    error?.code === 'ABORTED' || error?.message === 'CONTENT_IO_ABORTED';

  const reportFatal = (error) => {
    if (closed || failed) {
      return;
    }
    failed = true;
    reportFailure?.(error instanceof Error ? error : Error('DOLPHIN_DISC_READ_FAILED'));
  };

  const completeRequest = (result) => {
    Atomics.store(i32, H_RESULT, result | 0);
    Atomics.store(i32, H_STATE, closed ? STATE_CLOSED : STATE_DONE);
    Atomics.notify(i32, H_STATE);
  };

  const servePending = async () => {
    if (closed) {
      return;
    }
    const offsetLo = Atomics.load(i32, H_OFFSET_LO) >>> 0;
    const offsetHi = Atomics.load(i32, H_OFFSET_HI) >>> 0;
    const offset = offsetLo + offsetHi * 0x100000000;
    const requestedLength = Atomics.load(i32, H_LENGTH) >>> 0;

    if (!Number.isSafeInteger(offset) || offset < 0 || requestedLength > DATA_CAPACITY_BYTES) {
      completeRequest(E_INVALID);
      return;
    }
    const clampedLength = Math.min(requestedLength, Math.max(0, sizeBytes - offset));
    if (clampedLength === 0) {
      completeRequest(0);
      return;
    }

    const controller = new AbortController();
    activeController = controller;
    activeCount += 1;
    if (activeCount === 1) {
      onIo?.('start');
    }
    try {
      if (!scratchBuf || scratchBuf.byteLength < clampedLength) {
        scratchBuf = new Uint8Array(Math.min(DATA_CAPACITY_BYTES, Math.max(clampedLength, 256 * 1024)));
      }
      const scratch = scratchBuf.subarray(0, clampedLength);
      const got = await cancellable(reader.readInto(offset, scratch, controller.signal), controller.signal);
      if (closed || controller.signal.aborted) {
        onIo?.('error', Error('CONTENT_IO_ABORTED'));
        completeRequest(E_CANCELLED);
        return;
      }
      if (got !== clampedLength) {
        const err = Error('CONTENT_IO_LENGTH_MISMATCH');
        onIo?.('error', err);
        completeRequest(E_IO);
        reportFatal(err);
        return;
      }
      dataU8.set(scratch, 0);
      completeRequest(clampedLength);
    } catch (error) {
      onIo?.('error', error);
      if (closed || controller.signal.aborted) {
        completeRequest(E_CANCELLED);
        return;
      }
      completeRequest(isAbortedError(error) ? E_CANCELLED : E_IO);
      reportFatal(error);
    } finally {
      if (activeController === controller) {
        activeController = null;
      }
      activeCount = Math.max(0, activeCount - 1);
      if (activeCount === 0) {
        onIo?.('end');
      }
    }
  };

  const pumpAsync = async () => {
    while (!closed) {
      const seen = Atomics.load(i32, H_DOORBELL);
      if (Atomics.load(i32, H_STATE) === STATE_PENDING) {
        await servePending();
        continue;
      }
      if (closed) {
        break;
      }
      const waitResult = Atomics.waitAsync(i32, H_DOORBELL, seen);
      if (waitResult.async) {
        await waitResult.value;
      }
    }
  };

  let pollInFlight = false;
  const startFallbackPoll = () => {
    fallbackTimer = setInterval(() => {
      if (closed || pollInFlight) {
        return;
      }
      if (Atomics.load(i32, H_STATE) === STATE_PENDING) {
        pollInFlight = true;
        void servePending().finally(() => {
          pollInFlight = false;
        });
      }
    }, FALLBACK_POLL_MS);
  };

  if (typeof Atomics.waitAsync === 'function') {
    void pumpAsync();
  } else {
    startFallbackPoll();
  }

  return {
    sab,
    sizeBytes,
    isIoActive() {
      return activeCount > 0;
    },
    close() {
      if (closed) {
        return;
      }
      closed = true;
      if (fallbackTimer) {
        clearInterval(fallbackTimer);
        fallbackTimer = 0;
      }
      activeController?.abort(Error('CONTENT_IO_ABORTED'));
      activeController = null;
      Atomics.store(i32, H_RESULT, E_CANCELLED);
      Atomics.store(i32, H_STATE, STATE_CLOSED);
      Atomics.notify(i32, H_STATE);
      Atomics.add(i32, H_DOORBELL, 1);
      Atomics.notify(i32, H_DOORBELL);
    },
  };
}

/**
 * Worker-side synchronous reader over the SharedArrayBuffer established by
 * attachContentBridge(). Safe to invoke inside a Web Worker where Atomics.wait
 * is permitted.
 */
export function createWorkerContentReader(sab, sizeBytes, onIo) {
  if (!(sab instanceof SharedArrayBuffer) || sab.byteLength < CONTENT_IO_SAB_BYTES) {
    throw Error('DOLPHIN_CONTENT_BRIDGE_INVALID');
  }
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 1) {
    throw Error('DOLPHIN_CONTENT_BRIDGE_INVALID');
  }
  const i32 = new Int32Array(sab, 0, HEADER_WORDS);
  const dataU8 = new Uint8Array(sab, HEADER_BYTES, DATA_CAPACITY_BYTES);
  if (Atomics.load(i32, H_MAGIC) !== BRIDGE_MAGIC || Atomics.load(i32, H_VERSION) !== BRIDGE_VERSION) {
    throw Error('DOLPHIN_CONTENT_BRIDGE_INVALID');
  }

  const SLAB_BYTES = 256 * 1024;
  const MAX_SLABS = 16; // 4 MiB bounded aligned read-ahead cache for small disc/cluster reads
  const slabCache = new Map();

  const readThroughBridge = (pos, target, targetOffset, chunkLen) => {
    if (Atomics.load(i32, H_STATE) === STATE_CLOSED) {
      onIo?.('error', E_CANCELLED);
      return E_CANCELLED;
    }
    onIo?.('start');
    try {
      Atomics.store(i32, H_OFFSET_LO, pos >>> 0);
      Atomics.store(i32, H_OFFSET_HI, Math.floor(pos / 0x100000000) >>> 0);
      Atomics.store(i32, H_LENGTH, chunkLen >>> 0);
      Atomics.store(i32, H_RESULT, 0);
      Atomics.store(i32, H_STATE, STATE_PENDING);
      Atomics.add(i32, H_DOORBELL, 1);
      Atomics.notify(i32, H_DOORBELL);

      while (true) {
        const state = Atomics.load(i32, H_STATE);
        if (state !== STATE_PENDING) {
          break;
        }
        Atomics.wait(i32, H_STATE, STATE_PENDING);
      }

      const finalState = Atomics.load(i32, H_STATE);
      const result = Atomics.load(i32, H_RESULT);
      if (finalState === STATE_CLOSED || result < 0) {
        const rc = result < 0 ? result : E_CANCELLED;
        onIo?.('error', rc);
        return rc;
      }
      if (result > 0) {
        target.set(dataU8.subarray(0, result), targetOffset);
      }
      Atomics.store(i32, H_STATE, STATE_FREE);
      return result;
    } finally {
      onIo?.('end');
    }
  };

  const getSlab = (slabIndex) => {
    const existing = slabCache.get(slabIndex);
    if (existing !== undefined) {
      slabCache.delete(slabIndex);
      slabCache.set(slabIndex, existing);
      return existing;
    }
    const slabPos = slabIndex * SLAB_BYTES;
    const slabLen = Math.min(SLAB_BYTES, sizeBytes - slabPos);
    if (slabLen <= 0) {
      return new Uint8Array(0);
    }
    const slab = new Uint8Array(slabLen);
    const got = readThroughBridge(slabPos, slab, 0, slabLen);
    if (got < 0) {
      return got;
    }
    const filled = got === slabLen ? slab : slab.subarray(0, got);
    if (filled.byteLength > 0) {
      if (slabCache.size >= MAX_SLABS) {
        const oldestKey = slabCache.keys().next().value;
        slabCache.delete(oldestKey);
      }
      slabCache.set(slabIndex, filled);
    }
    return filled;
  };

  return {
    sizeBytes,
    readSync(position, buffer, offset, length) {
      if (position < 0 || !Number.isFinite(position)) {
        return E_INVALID;
      }
      if (position >= sizeBytes || length <= 0) {
        return 0;
      }
      const total = Math.min(length, sizeBytes - position);
      let copied = 0;
      if (total <= SLAB_BYTES) {
        while (copied < total) {
          const pos = position + copied;
          const slabIndex = Math.floor(pos / SLAB_BYTES);
          const slabOffset = pos - slabIndex * SLAB_BYTES;
          const slab = getSlab(slabIndex);
          if (typeof slab === 'number') {
            return slab;
          }
          const avail = slab.byteLength - slabOffset;
          if (avail <= 0) {
            break;
          }
          const take = Math.min(total - copied, avail);
          buffer.set(slab.subarray(slabOffset, slabOffset + take), offset + copied);
          copied += take;
          if (slab.byteLength < Math.min(SLAB_BYTES, sizeBytes - slabIndex * SLAB_BYTES)) {
            break;
          }
        }
        return copied;
      }
      while (copied < total) {
        const chunkLen = Math.min(DATA_CAPACITY_BYTES, total - copied);
        const pos = position + copied;
        const result = readThroughBridge(pos, buffer, offset + copied, chunkLen);
        if (result < 0) {
          return result;
        }
        if (result === 0) {
          break;
        }
        copied += result;
        if (result < chunkLen) {
          break;
        }
      }
      return copied;
    },
  };
}

/**
 * Custom Emscripten FS backend mounting a single virtual read-only disc backed
 * by createWorkerContentReader(), without File/Blob buffering or C++ changes.
 */
export function createContentIoFs(FS) {
  const DIR_MODE = 16895;  // 040777
  const FILE_MODE = 33279; // 0100777
  const CONTENTIOFS = {
    DIR_MODE,
    FILE_MODE,
    mount(mount) {
      const root = CONTENTIOFS.createNode(null, '/', DIR_MODE, 0);
      const entry = mount.opts?.file;
      if (entry && entry.name && entry.reader) {
        CONTENTIOFS.createNode(root, entry.name, FILE_MODE, 0, entry.reader);
      }
      return root;
    },
    createNode(parent, name, mode, _dev, reader) {
      const node = FS.createNode(parent, name, mode);
      node.mode = mode;
      node.node_ops = CONTENTIOFS.node_ops;
      node.stream_ops = CONTENTIOFS.stream_ops;
      node.atime = node.mtime = node.ctime = Date.now();
      if (mode === FILE_MODE) {
        node.size = reader.sizeBytes;
        node.contents = reader;
      } else {
        node.size = 4096;
        node.contents = {};
      }
      if (parent) {
        parent.contents[name] = node;
      }
      return node;
    },
    node_ops: {
      getattr(node) {
        return {
          dev: 1,
          ino: node.id,
          mode: node.mode,
          nlink: 1,
          uid: 0,
          gid: 0,
          rdev: 0,
          size: node.size,
          atime: new Date(node.atime),
          mtime: new Date(node.mtime),
          ctime: new Date(node.ctime),
          blksize: 4096,
          blocks: Math.ceil(node.size / 4096),
        };
      },
      setattr(node, attr) {
        for (const key of ['mode', 'atime', 'mtime', 'ctime']) {
          if (attr[key] != null) {
            node[key] = attr[key];
          }
        }
      },
      lookup() {
        throw new FS.ErrnoError(44); // ENOENT
      },
      mknod() {
        throw new FS.ErrnoError(63); // EPERM
      },
      rename() {
        throw new FS.ErrnoError(63);
      },
      unlink() {
        throw new FS.ErrnoError(63);
      },
      rmdir() {
        throw new FS.ErrnoError(63);
      },
      readdir(node) {
        return ['.', '..', ...Object.keys(node.contents)];
      },
      symlink() {
        throw new FS.ErrnoError(63);
      },
    },
    stream_ops: {
      read(stream, buffer, offset, length, position) {
        if (position >= stream.node.size) {
          return 0;
        }
        const got = stream.node.contents.readSync(position, buffer, offset, length);
        if (got < 0) {
          throw new FS.ErrnoError(29); // EIO
        }
        return got;
      },
      write() {
        throw new FS.ErrnoError(29); // EIO
      },
      llseek(stream, offset, whence) {
        let position = offset;
        if (whence === 1) {
          position += stream.position;
        } else if (whence === 2 && FS.isFile(stream.node.mode)) {
          position += stream.node.size;
        }
        if (position < 0) {
          throw new FS.ErrnoError(28); // EINVAL
        }
        return position;
      },
    },
  };
  return CONTENTIOFS;
}
