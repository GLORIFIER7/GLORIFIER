// Digital Me host adapter for local copies of bounded, already validated public evidence.
// The operator supplies a canonical private POSIX directory with trusted, stable parents.
// This is a cache, not the authoritative ledger. The expected digest must come from
// outside the cache. Content addressing alone cannot establish approval or freshness.
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync,
  readSync, realpathSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { isAbsolute, join } from 'node:path';

const limit = 65_536;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const deny = () => { throw new Error('ASSURANCE_ARCHIVE_REFUSED'); };

function checkDirectory(directory) {
  if (!isAbsolute(directory) || realpathSync.native(directory) !== directory ||
      !constants.O_NOFOLLOW || !constants.O_NONBLOCK || !constants.O_DIRECTORY) deny();
  const data = lstatSync(directory);
  if (!data.isDirectory() || data.uid !== process.geteuid() || (data.mode & 0o7777) !== 0o700) deny();
}

function checkFile(data) {
  if (!data.isFile() || data.uid !== process.geteuid() || (data.mode & 0o7777) !== 0o600 ||
      data.nlink !== 1 || data.size < 1 || data.size > limit) deny();
}

function readPrivate(directory, name, sha256) {
  try {
    if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) deny();
    checkDirectory(directory);
    const file = join(directory, name);
    const before = lstatSync(file);
    checkFile(before);
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd);
      checkFile(opened);
      if (opened.dev !== before.dev || opened.ino !== before.ino) deny();
      const bytes = Buffer.alloc(opened.size + 1);
      let used = 0;
      while (used < bytes.length) {
        const count = readSync(fd, bytes, used, bytes.length - used, null);
        if (!count) break;
        used += count;
      }
      const after = lstatSync(file);
      checkFile(after);
      const result = bytes.subarray(0, used);
      if (after.dev !== opened.dev || after.ino !== opened.ino || used !== opened.size ||
          after.size !== used || digest(result) !== sha256) deny();
      return result;
    } finally { closeSync(fd); }
  } catch { deny(); }
}

export function readAssuranceEvidence(directory, sha256) {
  return readPrivate(directory, sha256, sha256);
}

function writeOnce(directory, bytes, binding) {
  try {
    if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > limit) deny();
    checkDirectory(directory);
    const copy = Buffer.from(bytes);
    const sha256 = digest(copy);
    const name = binding ?? sha256;
    const temp = join(directory, '.pending-' + randomUUID());
    const fd = openSync(temp, 'wx', 0o600);
    try {
      try {
        writeFileSync(fd, copy);
        fsyncSync(fd);
      } finally { closeSync(fd); }
      // Publish complete bytes atomically. Existing entries must pass exact readback.
      try { linkSync(temp, join(directory, name)); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    } finally { unlinkSync(temp); }
    const dir = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(dir); } finally { closeSync(dir); }
    if (!readPrivate(directory, name, sha256).equals(copy)) deny();
    return sha256;
  } catch { deny(); }
}


export function storeAssuranceEvidence(directory, bytes) {
  return writeOnce(directory, bytes);
}

// Bind a challenge locally across process restarts. The first signed report
// may acquire a second opinion once. A crash can leave a reservation, and only
// the same bytes can finish it. A missing cache is not a durable grant ledger.
export function storeRuntimeObservation(directory, challenge, firstDigest, complete, bytes) {
  try {
    for (const value of [challenge, firstDigest]) {
      if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) deny();
    }
    if (typeof complete !== 'boolean' || !Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 8192) deny();
    writeOnce(directory, Buffer.from(firstDigest), 'monitor-' + challenge);
    const binding = 'pair-' + challenge;
    if (complete) writeOnce(directory, Buffer.from(digest(bytes)), binding);
    else if (lstatSync(join(directory, binding), { throwIfNoEntry: false })) deny();
    return storeAssuranceEvidence(directory, bytes);
  } catch { deny(); }
}
