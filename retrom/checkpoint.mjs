// SPDX-License-Identifier: GPL-2.0-or-later

const MAGIC = new TextEncoder().encode('DLPNCHK1'); // 8 bytes
export const MAX_CHECKPOINT_BYTES = 268435456; // 256 MiB
const MAX_HEADER_BYTES = 1024 * 1024;
const MAX_FILES = 64;
const MAX_GC_FILE_BYTES = 32 * 1024 * 1024;

function isUint8Array(value) {
  return ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === '[object Uint8Array]';
}

export function isAllowedCheckpointPath(path) {
  if (typeof path !== 'string' || path.length === 0 || path.length > 240) {
    return false;
  }
  if (path === 'state.sav') {
    return true;
  }
  if ((!path.startsWith('gc/') && !path.startsWith('wii/')) || path.endsWith('/') || path.includes('\\') || path.includes('\0')) {
    return false;
  }
  const parts = path.split('/');
  return parts.length >= 2 && parts.every((part) => part.length > 0 && part !== '.' && part !== '..');
}

/**
 * Encode an uncompressed dolphin-state-v1 checkpoint envelope containing the
 * raw Dolphin save state ('state.sav') and any GameCube MemoryCardFolder /
 * SRAM files under 'gc/<relPath>', bound to the disc SHA-256 digest.
 *
 * Compression is intentionally NOT performed here: retrom-runtime applies
 * single-layer gzip at the public Provider storage boundary.
 */
export function encodeCheckpoint(files, digest) {
  if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/u.test(digest)) {
    throw Error('DOLPHIN_CHECKPOINT_INVALID');
  }
  const entries = [...files].sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0 || entries.length > MAX_FILES) {
    throw Error('DOLPHIN_CHECKPOINT_INVALID');
  }
  let hasState = false;
  let payloadBytes = 0;
  for (const [path, bytes] of entries) {
    if (!isAllowedCheckpointPath(path) || !isUint8Array(bytes)) {
      throw Error('DOLPHIN_CHECKPOINT_INVALID');
    }
    if (path === 'state.sav') {
      if (bytes.byteLength < 1) {
        throw Error('DOLPHIN_CHECKPOINT_INVALID');
      }
      hasState = true;
    } else if (bytes.byteLength > MAX_GC_FILE_BYTES) {
      throw Error('DOLPHIN_CHECKPOINT_TOO_LARGE');
    }
    payloadBytes += bytes.byteLength;
  }
  if (!hasState) {
    throw Error('DOLPHIN_CHECKPOINT_INVALID');
  }
  const header = new TextEncoder().encode(JSON.stringify({
    digest,
    files: entries.map(([path, bytes]) => ({ path, size: bytes.byteLength })),
  }));
  const total = 12 + header.byteLength + payloadBytes;
  if (header.byteLength > MAX_HEADER_BYTES || total > MAX_CHECKPOINT_BYTES) {
    throw Error('DOLPHIN_CHECKPOINT_TOO_LARGE');
  }
  const output = new Uint8Array(total);
  output.set(MAGIC, 0);
  new DataView(output.buffer).setUint32(8, header.byteLength, true);
  output.set(header, 12);
  let offset = 12 + header.byteLength;
  for (const [, bytes] of entries) {
    output.set(bytes, offset);
    offset += bytes.byteLength;
  }
  return output;
}

export function decodeCheckpoint(bytes, digest) {
  if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/u.test(digest)) {
    throw Error('DOLPHIN_CHECKPOINT_INVALID');
  }
  if (!isUint8Array(bytes) || bytes.byteLength < 13 || bytes.byteLength > MAX_CHECKPOINT_BYTES ||
      MAGIC.some((value, index) => bytes[index] !== value)) {
    throw Error('DOLPHIN_CHECKPOINT_INVALID');
  }
  const headerSize = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(8, true);
  if (headerSize < 1 || headerSize > MAX_HEADER_BYTES || 12 + headerSize > bytes.byteLength) {
    throw Error('DOLPHIN_CHECKPOINT_INVALID');
  }
  let header;
  try {
    header = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(12, 12 + headerSize)));
  } catch {
    throw Error('DOLPHIN_CHECKPOINT_INVALID');
  }
  if (!header || typeof header !== 'object' || header.digest !== digest ||
      !Array.isArray(header.files) || header.files.length < 1 || header.files.length > MAX_FILES) {
    throw Error('DOLPHIN_CHECKPOINT_INVALID');
  }
  const files = new Map();
  let offset = 12 + headerSize;
  for (const entry of header.files) {
    if (!entry || typeof entry !== 'object' || !isAllowedCheckpointPath(entry.path) ||
        files.has(entry.path) || !Number.isSafeInteger(entry.size) || entry.size < 0 ||
        offset + entry.size > bytes.byteLength) {
      throw Error('DOLPHIN_CHECKPOINT_INVALID');
    }
    if ((entry.path.startsWith('gc/') || entry.path.startsWith('wii/')) && entry.size > MAX_GC_FILE_BYTES) {
      throw Error('DOLPHIN_CHECKPOINT_INVALID');
    }
    files.set(entry.path, bytes.slice(offset, offset + entry.size));
    offset += entry.size;
  }
  if (offset !== bytes.byteLength || !files.get('state.sav')?.byteLength) {
    throw Error('DOLPHIN_CHECKPOINT_INVALID');
  }
  return files;
}

/**
 * Recursively collect all regular files beneath /dolphin-user/GC for inclusion
 * in the checkpoint alongside state.sav.
 */
export function collectGcDirectoryFiles(FS, rootDir = '/dolphin-user/GC') {
  const results = [];
  const walk = (dir, prefix) => {
    let entries;
    try {
      entries = FS.readdir(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (name === '.' || name === '..') {
        continue;
      }
      const fullPath = `${dir}/${name}`;
      const relPath = prefix ? `${prefix}/${name}` : name;
      let stat;
      try {
        stat = FS.stat(fullPath);
      } catch {
        continue;
      }
      if (FS.isDir(stat.mode)) {
        walk(fullPath, relPath);
      } else if (FS.isFile(stat.mode)) {
        const key = `gc/${relPath}`;
        if (isAllowedCheckpointPath(key) && results.length < MAX_FILES - 1) {
          const data = FS.readFile(fullPath);
          if (data.byteLength <= MAX_GC_FILE_BYTES) {
            results.push({ path: key, bytes: data.slice() });
          }
        }
      }
    }
  };
  walk(rootDir, '');
  results.sort((a, b) => a.path.localeCompare(b.path));
  return results;
}

/**
 * Write restored gc/<relPath> files into /dolphin-user/GC before BootDisc so
 * MemoryCardFolder initializes with the saved memory card contents.
 */
export function writeGcDirectoryFiles(FS, files, rootDir = '/dolphin-user/GC') {
  FS.mkdirTree(rootDir);
  for (const { path, bytes } of files) {
    if (!isAllowedCheckpointPath(path) || !path.startsWith('gc/') || !isUint8Array(bytes)) {
      throw Error('DOLPHIN_CHECKPOINT_INVALID');
    }
    const rel = path.slice(3);
    const fullPath = `${rootDir}/${rel}`;
    const lastSlash = fullPath.lastIndexOf('/');
    if (lastSlash > 0) {
      FS.mkdirTree(fullPath.slice(0, lastSlash));
    }
    FS.writeFile(fullPath, bytes);
  }
}

/**
 * Recursively collect Wii NAND save data files beneath /dolphin-user/Wii/title/<hi>/<lo>/data
 * (excluding WAD content binaries) for inclusion in checkpoints as 'wii/<relPath>'.
 */
export function collectWiiTitleSaveFiles(FS, rootDir = '/dolphin-user/Wii/title') {
  const results = [];
  const walk = (dir, prefix, insideData) => {
    let entries;
    try {
      entries = FS.readdir(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (name === '.' || name === '..') {
        continue;
      }
      const fullPath = `${dir}/${name}`;
      const relPath = prefix ? `${prefix}/${name}` : name;
      let stat;
      try {
        stat = FS.stat(fullPath);
      } catch {
        continue;
      }
      if (FS.isDir(stat.mode)) {
        const parts = relPath.split('/');
        if (parts.length === 3 && name !== 'data') {
          continue;
        }
        walk(fullPath, relPath, insideData || (parts.length === 3 && name === 'data'));
      } else if (insideData && FS.isFile(stat.mode)) {
        const key = `wii/${relPath}`;
        if (isAllowedCheckpointPath(key) && results.length < MAX_FILES - 1) {
          const data = FS.readFile(fullPath);
          if (data.byteLength <= MAX_GC_FILE_BYTES) {
            results.push({ path: key, bytes: data.slice() });
          }
        }
      }
    }
  };
  walk(rootDir, '', false);
  results.sort((a, b) => a.path.localeCompare(b.path));
  return results;
}

/**
 * Write restored wii/<relPath> save data files into /dolphin-user/Wii/title before BootDisc.
 */
export function writeWiiTitleSaveFiles(FS, files, rootDir = '/dolphin-user/Wii/title') {
  FS.mkdirTree(rootDir);
  for (const { path, bytes } of files) {
    if (!isAllowedCheckpointPath(path) || !path.startsWith('wii/') || !isUint8Array(bytes)) {
      throw Error('DOLPHIN_CHECKPOINT_INVALID');
    }
    const rel = path.slice(4);
    const fullPath = `${rootDir}/${rel}`;
    const lastSlash = fullPath.lastIndexOf('/');
    if (lastSlash > 0) {
      FS.mkdirTree(fullPath.slice(0, lastSlash));
    }
    FS.writeFile(fullPath, bytes);
  }
}
