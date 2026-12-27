/**
 * Small state files (the settings, the on/off switch, the key without a
 * credentials service): written whole or not at all.
 *
 * @module @kadaliao/dsh-images/lib/files
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Replace `file` with `value` as JSON: a temporary file beside it, then a rename,
 * so a write that fails leaves the old file as it was. Throws when it fails.
 * @param {string} file
 * @param {unknown} value
 * @param {{space?: number, mode?: number}} [options]
 */
export function writeJsonFile(file, value, { space, mode } = {}) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(tmp, JSON.stringify(value, null, space), { encoding: 'utf8', mode, flush: true });
    renameSync(tmp, file);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // The write's own error is the one to report.
    }
    throw error;
  }
}

/** Why a write failed, as the system's code (`ENOSPC`): the error's message can hold a host path. */
export function writeFailure(error) {
  return typeof error?.code === 'string' && error.code !== '' ? error.code : 'unknown';
}
