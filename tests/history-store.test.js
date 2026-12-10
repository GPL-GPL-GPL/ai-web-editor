// Tests for history-store: load/append/update/markAllStale + cache.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const historyStore = require('../dist/main/history-store.js');

function tmpUserData() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'aiwe-hist-'));
}

test('load: returns [] when file missing', () => {
  const ud = tmpUserData();
  const list = historyStore.load(ud);
  assert.deepEqual(list, []);
});

test('append: adds id + ts and persists to disk', () => {
  const ud = tmpUserData();
  const rec = historyStore.append(ud, {
    selector: 'h1',
    change: 'make red',
    filesTouched: [],
    status: 'pending',
  });
  assert.ok(rec.id);
  assert.ok(rec.ts > 0);
  assert.equal(rec.selector, 'h1');

  // Bypass the in-memory cache to confirm disk persistence.
  const onDisk = JSON.parse(fs.readFileSync(path.join(ud, 'history.json'), 'utf8'));
  assert.equal(onDisk.length, 1);
  assert.equal(onDisk[0].id, rec.id);
});

test('update: merges patch, preserves id + ts', () => {
  const ud = tmpUserData();
  const rec = historyStore.append(ud, {
    selector: 'h1',
    change: 'make red',
    filesTouched: [],
    status: 'pending',
  });
  const updated = historyStore.update(ud, rec.id, {
    status: 'done',
    filesTouched: ['src/Hero.tsx'],
    durationMs: 1200,
    // Try to overwrite id/ts via patch — should be ignored.
    id: 'fake-id',
    ts: 999,
  });
  assert.equal(updated.id, rec.id);
  assert.equal(updated.ts, rec.ts);
  assert.equal(updated.status, 'done');
  assert.deepEqual(updated.filesTouched, ['src/Hero.tsx']);
  assert.equal(updated.durationMs, 1200);
});

test('update: throws when id not found', () => {
  const ud = tmpUserData();
  assert.throws(() => historyStore.update(ud, 'nope', { status: 'done' }));
});

test('markAllStale: stamps stale=true on every record', () => {
  const ud = tmpUserData();
  historyStore.append(ud, { selector: 'a', change: 'c1', filesTouched: [], status: 'done' });
  historyStore.append(ud, { selector: 'b', change: 'c2', filesTouched: [], status: 'error' });
  const after = historyStore.markAllStale(ud);
  assert.equal(after.length, 2);
  assert.ok(after.every((r) => r.stale === true));
});

test('cache: load() returns cached array on second call without disk read', () => {
  const ud = tmpUserData();
  historyStore.append(ud, { selector: 'a', change: 'c1', filesTouched: [], status: 'pending' });
  const first = historyStore.load(ud);

  // Tamper with the disk file directly. Cached load should NOT see it.
  fs.writeFileSync(path.join(ud, 'history.json'), '[]', 'utf8');
  const second = historyStore.load(ud);
  assert.equal(second.length, 1);
  assert.equal(second, first); // same array reference (cache hit)
});

test('cache: writes invalidate by replacing the cached array', () => {
  const ud = tmpUserData();
  const r1 = historyStore.append(ud, { selector: 'a', change: 'c1', filesTouched: [], status: 'pending' });
  const list1 = historyStore.load(ud);
  historyStore.update(ud, r1.id, { status: 'done' });
  const list2 = historyStore.load(ud);
  // Different reference (cache replaced), and new content reflects update.
  assert.notEqual(list2, list1);
  assert.equal(list2[0].status, 'done');
});

test('cancelled status round-trips through append + load', () => {
  const ud = tmpUserData();
  const rec = historyStore.append(ud, {
    selector: 'h1',
    change: 'noop',
    filesTouched: [],
    status: 'cancelled',
  });
  assert.equal(rec.status, 'cancelled');
  const fresh = JSON.parse(fs.readFileSync(path.join(ud, 'history.json'), 'utf8'));
  assert.equal(fresh[0].status, 'cancelled');
});
