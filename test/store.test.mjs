import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { createStore } from '../lib/store.mjs';

const newDir = () => mkdtempSync(join(tmpdir(), 'images-store-'));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const onDisk = (dir) => JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')).items.map((it) => it.id);
const listed = (store) => store.list().items.map((it) => it.id).reverse();

/** A row with a real file behind it, the way a generation leaves one. */
function draw(store, id, createdAt) {
  const file = store.pathFor(id, 'png');
  writeFileSync(file, id);
  return store.add({ id, file, createdAt });
}

test('two stores on one folder that add at the same time both keep their rows', async () => {
  const dir = newDir();
  const a = createStore(dir);
  const b = createStore(dir);
  a.add({ id: 'from-a', createdAt: 1 });
  b.add({ id: 'from-b', createdAt: 2 });
  await wait(450);
  assert.deepEqual(onDisk(dir), ['from-a', 'from-b']);
  assert.deepEqual(listed(a), ['from-a', 'from-b']);
  assert.deepEqual(listed(b), ['from-a', 'from-b']);
  assert.deepEqual(readdirSync(dir), ['index.json'], 'no lock or temporary file is left behind');
});

test('a picture one store removed is not written back by the other', () => {
  const dir = newDir();
  const a = createStore(dir);
  draw(a, 'x', 1);
  draw(a, 'y', 2);
  a.flush();
  const b = createStore(dir);
  assert.deepEqual(listed(b), ['x', 'y']);

  // Removed and written before the other store's next change.
  assert.equal(a.remove('x'), true);
  a.flush();
  draw(b, 'z', 3);
  b.flush();
  assert.deepEqual(onDisk(dir), ['y', 'z']);
  assert.deepEqual(listed(b), ['y', 'z']);

  // Removed while the index is locked, and the other store writes first.
  const lock = join(dir, 'index.lock');
  writeFileSync(lock, 'someone else');
  assert.equal(a.remove('y'), true);
  assert.equal(a.unsaved(), null, 'waiting for the lock is not a failure');
  rmSync(lock);
  draw(b, 'w', 4);
  b.flush();
  assert.deepEqual(listed(a), ['z', 'w'], 'a removal still to be written holds against the index');
  a.flush();
  assert.deepEqual(onDisk(dir), ['z', 'w']);
  assert.deepEqual(listed(b), ['z', 'w']);
});

test('processes that add and remove at the same time lose nothing', async () => {
  const dir = newDir();
  const seed = createStore(dir);
  const names = ['a', 'b', 'c', 'd'];
  for (const name of names) seed.add({ id: `old-${name}`, createdAt: 1 });
  seed.flush();
  // The last row is left to the timer, as in a process that ends without unloading the plugin.
  const code = `
    const { createStore } = await import(process.argv[1]);
    const [dir, name] = process.argv.slice(2);
    const store = createStore(dir);
    store.remove('old-' + name);
    for (let i = 0; i < 6; i += 1) {
      store.add({ id: name + i, createdAt: 10 + i });
      if (i < 5) store.flush();
    }`;
  const module = new URL('../lib/store.mjs', import.meta.url).href;
  await Promise.all(names.map((name) => promisify(execFile)(process.execPath, ['--input-type=module', '-e', code, module, dir, name])));
  assert.deepEqual(onDisk(dir).sort(), names.flatMap((name) => [0, 1, 2, 3, 4, 5].map((i) => name + i)));
  assert.deepEqual(readdirSync(dir), ['index.json']);
});

test('an index that cannot be parsed is set aside, not written over', () => {
  const dir = newDir();
  const half = '{"items":[{"id":"old","createdAt":1},{"id":"ol';
  writeFileSync(join(dir, 'index.json'), half);
  const store = createStore(dir);
  assert.equal(store.size(), 0);
  assert.equal(readFileSync(join(dir, 'index.json'), 'utf8'), half, 'reading leaves it alone');
  store.add({ id: 'new', createdAt: 2 });
  store.flush();
  assert.deepEqual(onDisk(dir), ['new']);
  const aside = readdirSync(dir).filter((name) => name.startsWith('index.json.corrupt-'));
  assert.equal(aside.length, 1);
  assert.equal(readFileSync(join(dir, aside[0]), 'utf8'), half);

  // A store that read the index while it was whole still has the rows.
  writeFileSync(join(dir, 'index.json'), half);
  assert.deepEqual(listed(store), ['new']);
  store.add({ id: 'newer', createdAt: 3 });
  store.flush();
  assert.deepEqual(onDisk(dir), ['new', 'newer']);
});

test('a held lock delays the write, not the caller; one left by a crash is cleared', async () => {
  const dir = newDir();
  const lock = join(dir, 'index.lock');
  const store = createStore(dir);
  writeFileSync(lock, 'someone else');
  store.add({ id: 'one', createdAt: 1 });
  assert.deepEqual(listed(store), ['one']);
  await wait(400);
  assert.equal(existsSync(join(dir, 'index.json')), false, 'the other holder is waited for');
  assert.equal(readFileSync(lock, 'utf8'), 'someone else');
  rmSync(lock);
  await wait(200);
  assert.deepEqual(onDisk(dir), ['one']);

  writeFileSync(lock, 'a crashed process');
  const old = new Date(Date.now() - 60_000);
  utimesSync(lock, old, old);
  store.add({ id: 'two', createdAt: 2 });
  store.flush();
  assert.deepEqual(onDisk(dir), ['one', 'two']);
  assert.equal(existsSync(lock), false);
});

test('a write that lost its lock midway gives way and is made again', async () => {
  const dir = newDir();
  const lock = join(dir, 'index.lock');
  const store = createStore(dir);
  // Called while the index is being written: another process found the lock stale and took it.
  let taken = false;
  const toJSON = () => {
    if (!taken) writeFileSync(lock, 'someone else');
    taken = true;
    return { id: 'slow', createdAt: 1 };
  };
  store.add({ id: 'slow', createdAt: 1, toJSON });
  await wait(400);
  assert.equal(taken, true);
  assert.deepEqual(readdirSync(dir), ['index.lock'], 'nothing was written');
  assert.equal(readFileSync(lock, 'utf8'), 'someone else', 'the lock is left to its new holder');
  rmSync(lock);
  store.flush();
  assert.deepEqual(onDisk(dir), ['slow']);
});

test('a write that fails keeps the change and tries again', async () => {
  const dir = newDir();
  const store = createStore(dir);
  // A folder where the index goes: neither readable nor replaceable.
  mkdirSync(join(dir, 'index.json'));
  store.add({ id: 'kept', createdAt: 1 });
  await wait(400);
  assert.deepEqual(listed(store), ['kept']);
  assert.deepEqual(readdirSync(dir), ['index.json'], 'a failed write cleans up after itself');
  rmdirSync(join(dir, 'index.json'));
  store.flush();
  assert.deepEqual(onDisk(dir), ['kept']);
});

test('a picture loses its files only once the index has let go of it; a removal that cannot be written is undone', () => {
  const dir = newDir();
  const index = join(dir, 'index.json');
  const store = createStore(dir);
  const old = draw(store, 'old', 1);
  store.flush();
  const text = readFileSync(index, 'utf8');
  const fresh = draw(store, 'fresh', 2);

  // A folder where the index goes: the row stays, with its file, whether it was written yet or not.
  rmSync(index);
  mkdirSync(index);
  assert.throws(() => store.remove('old'), { code: 'EISDIR' });
  assert.throws(() => store.remove('fresh'), { code: 'EISDIR' });
  assert.deepEqual(listed(store), ['old', 'fresh']);
  assert.equal(existsSync(old.file) && existsSync(fresh.file), true);
  assert.equal(store.unsaved()?.code, 'EISDIR', 'the new picture is still to be written');

  rmdirSync(index);
  writeFileSync(index, text);
  store.flush();
  assert.equal(store.unsaved(), null);
  assert.deepEqual(onDisk(dir), ['old', 'fresh']);

  // Written at once, files last; with the index locked, both wait.
  assert.equal(store.remove('old'), true);
  assert.deepEqual(onDisk(dir), ['fresh']);
  assert.equal(existsSync(old.file), false);
  const lock = join(dir, 'index.lock');
  writeFileSync(lock, 'someone else');
  assert.equal(store.remove('fresh'), true);
  assert.deepEqual(listed(store), []);
  assert.equal(existsSync(fresh.file), true);
  rmSync(lock);
  store.flush();
  assert.deepEqual(onDisk(dir), []);
  assert.equal(existsSync(fresh.file), false);
  assert.equal(store.remove('fresh'), false);
});

test('a picture past the limit loses its file only once the index has let go of it', () => {
  const dir = newDir();
  const store = createStore(dir, { keep: 2 });
  const [first, second, third] = ['1', '2', '3'].map((id, i) => draw(store, id, i + 1));
  assert.deepEqual(listed(store), ['2', '3']);
  assert.equal(existsSync(first.file), true);
  store.flush();
  assert.deepEqual(onDisk(dir), ['2', '3']);
  assert.equal(existsSync(first.file), false);
  assert.equal(existsSync(second.file) && existsSync(third.file), true);
});

test('an index replaced within the same millisecond is still read again', () => {
  const dir = newDir();
  const file = join(dir, 'index.json');
  const a = createStore(dir);
  const b = createStore(dir);
  a.add({ id: 'one', createdAt: 1 });
  a.flush();
  const { atime, mtime } = statSync(file);
  utimesSync(file, atime, mtime);
  assert.deepEqual(listed(b), ['one']);
  // One write for both: a second one could be given the first index's inode again (ext4 does that),
  // and with the time set back nothing would tell the two apart.
  a.add({ id: 'two', createdAt: 1 });
  a.remove('one');
  utimesSync(file, atime, mtime);
  assert.deepEqual(listed(b), ['two']);
});
