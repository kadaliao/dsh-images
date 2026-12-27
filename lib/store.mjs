/**
 * The gallery: every image the tool generated, newest last, in one JSON index
 * beside the image files. Writes are coalesced and never block a generation.
 * Several processes may share the folder: under a lock file, each makes its own
 * changes to the index as it is on disk, and replaces the file whole.
 *
 * @module @kadaliao/dsh-images/lib/store
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Images kept; past this the oldest leave, files included. */
export const KEEP = 2000;

/** A write holds the lock for milliseconds; one this old was left by a crash. */
const STALE_LOCK_MS = 2000;
/** How long `flush` may wait at exit: enough to outlast a lock left by a crash. */
const FLUSH_WAIT_MS = 2500;

/** A short, sortable, unique id for one image. */
export function newId(now = Date.now()) {
  const rand = Math.random().toString(36).slice(2, 8).padEnd(6, '0');
  return `${now.toString(36)}-${rand}`;
}

/**
 * The gallery under `dir`: `index.json` and `files/<id>.<ext>`.
 * @param {string} dir
 * @param {{keep?: number}} [options]
 */
export function createStore(dir, options = {}) {
  const keep = options.keep ?? KEEP;
  const file = join(dir, 'index.json');
  const filesDir = join(dir, 'files');
  const lockFile = join(dir, 'index.lock');
  /** Names this store in the lock and in its temporary file. */
  const owner = randomUUID();
  const tmpFile = `${file}.${owner}.tmp`;
  /** The index as last read or written here, and what the file looked like then. */
  let saved = [];
  let seen = '';
  /** This store's changes that are not in the index yet, rows by id. */
  const added = new Map();
  const removed = new Map();
  /** The gallery as callers see it: `saved` with those changes made. */
  let items = [];
  let timer = null;
  /** Writes failed in a row, and why the last one did. */
  let failures = 0;
  let failure = null;

  /**
   * The index on disk: `{items}`, `{}` when there is none, `{corrupt: true}` when
   * it does not parse. Throws when the file is there but cannot be read.
   */
  function readFile() {
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      // A cold gallery is the normal first run.
      if (error?.code === 'ENOENT') return {};
      throw error;
    }
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed?.items)) return { items: parsed.items.filter((it) => it && typeof it.id === 'string') };
    } catch {
      // Cut short, or not JSON at all.
    }
    return { corrupt: true };
  }
  /** What tells one version of a file from the next; '' when there is none. */
  function signature(path) {
    try {
      const { mtimeMs, size, ino } = statSync(path);
      return `${mtimeMs}:${size}:${ino}`;
    } catch {
      return '';
    }
  }
  /** `rows` with the pending changes made, by time. */
  function withChanges(rows) {
    const byId = new Map(rows.map((it) => [it.id, it]));
    for (const [id, it] of added) byId.set(id, it);
    for (const id of removed.keys()) byId.delete(id);
    return [...byId.values()].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  }
  function refresh() {
    const rows = withChanges(saved);
    items = rows.slice(Math.max(0, rows.length - keep));
  }
  /**
   * Another process with the same home (a second profile, the headless CLI) may
   * have written the index since; its rows replace the ones read before.
   */
  function reload() {
    const now = signature(file);
    if (now === seen) return;
    try {
      const index = readFile();
      seen = now;
      // Missing or corrupt, it says nothing against the rows already known.
      if (!index.items) return;
      saved = index.items;
      refresh();
    } catch {
      // Not readable right now; the next call looks again.
    }
  }
  reload();

  /** An item's files: the image, and an animation's sprite sheet. */
  function removeFiles(item) {
    for (const path of [item?.file, item?.sheetFile]) {
      if (!path) continue;
      try {
        rmSync(path, { force: true });
      } catch {
        // Already gone.
      }
    }
  }

  /** Take the lock, or return false while another process has it. */
  function lock() {
    try {
      writeFileSync(lockFile, owner, { flag: 'wx' });
      return true;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
    const held = statSync(lockFile, { throwIfNoEntry: false });
    if (held && Math.abs(Date.now() - held.mtimeMs) > STALE_LOCK_MS) rmSync(lockFile, { force: true });
    return false;
  }
  function holdsLock() {
    try {
      return readFileSync(lockFile, 'utf8') === owner;
    } catch {
      return false;
    }
  }
  function unlock() {
    try {
      if (holdsLock()) rmSync(lockFile, { force: true });
    } catch {
      // It goes stale, and the next writer clears it.
    }
  }

  /** With the lock held, make the pending changes to the index on disk. */
  function commit() {
    const index = readFile();
    const rows = withChanges(index.items ?? saved);
    const over = Math.max(0, rows.length - keep);
    const kept = rows.slice(over);
    let written;
    try {
      writeFileSync(tmpFile, JSON.stringify({ items: kept }), { encoding: 'utf8', flush: true });
      written = signature(tmpFile);
      // A process suspended here for long may have had its lock cleared as stale.
      if (!holdsLock()) return false;
      if (index.corrupt) renameSync(file, `${file}.corrupt-${Date.now()}`);
      renameSync(tmpFile, file);
    } finally {
      rmSync(tmpFile, { force: true });
    }
    // Files go last: deleted before a write that fails, they would leave a row with no picture.
    const gone = [...removed.values(), ...rows.slice(0, over)];
    saved = kept;
    seen = written;
    added.clear();
    removed.clear();
    refresh();
    for (const item of gone) removeFiles(item);
    return true;
  }

  /** Write the pending changes; false when they are still pending, with a retry set. */
  function write() {
    clearTimeout(timer);
    timer = null;
    if (added.size === 0 && removed.size === 0) {
      failures = 0;
      return true;
    }
    let locked = false;
    try {
      mkdirSync(dir, { recursive: true });
      locked = lock();
      if (locked && commit()) {
        failures = 0;
        return true;
      }
      timer = setTimeout(write, 50);
    } catch (error) {
      // A failed index write must not break a generation, nor keep the process from ending.
      failures += 1;
      failure = error;
      timer = setTimeout(write, Math.min(60_000, 500 * 2 ** failures));
      timer.unref();
    } finally {
      if (locked) unlock();
    }
    return false;
  }
  function save() {
    // After a failure the retry may be a long way off; a new change does not wait for it.
    if (timer !== null && failures === 0) return;
    clearTimeout(timer);
    timer = setTimeout(write, 250);
  }

  return {
    dir,
    filesDir,
    /** The path a new image file takes. */
    pathFor(id, ext) {
      mkdirSync(filesDir, { recursive: true });
      return join(filesDir, `${id}.${ext}`);
    },
    add(item) {
      reload();
      removed.delete(item.id);
      added.set(item.id, item);
      refresh();
      save();
      return item;
    },
    get(id) {
      reload();
      return items.find((it) => it.id === id);
    },
    /** Newest first; `before` is an id to page past. */
    list({ limit = 60, before = '' } = {}) {
      reload();
      let end = items.length;
      if (before !== '') {
        const at = items.findIndex((it) => it.id === before);
        if (at !== -1) end = at;
      }
      const start = Math.max(0, end - limit);
      return { items: items.slice(start, end).reverse(), hasMore: start > 0, total: items.length };
    },
    /**
     * Take a picture out; false when there is none by that id. Throws, with the
     * picture kept, when the index cannot be written. While another process holds
     * the lock, the removal counts here at once and is written a moment later.
     */
    remove(id) {
      reload();
      const item = items.find((it) => it.id === id);
      if (!item) return false;
      const unwritten = added.get(id);
      const failedBefore = failures;
      added.delete(id);
      removed.set(id, item);
      write();
      const failed = failures > failedBefore;
      if (failed) {
        removed.delete(id);
        if (unwritten) added.set(id, unwritten);
      }
      refresh();
      if (failed) throw failure;
      return true;
    },
    size() {
      reload();
      return items.length;
    },
    /** Why the last write failed, while there are changes it left out of the index; else null. */
    unsaved() {
      return failures > 0 && added.size + removed.size > 0 ? failure : null;
    },
    /** Write what is pending now, waiting a moment for another process to finish. */
    flush() {
      const deadline = performance.now() + FLUSH_WAIT_MS;
      while (!write() && performance.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    },
  };
}
