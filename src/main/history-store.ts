// Lane 1E — history-store.ts
// Persists the list of past edit requests as JSON in Electron's userData dir.
// One entry per click -> change -> agent run. Disk I/O is synchronous; writes
// go through tmp-file + rename for atomicity.
//
// In-memory cache: every read after the first short-circuits to the cached
// array. All writes go through this module, so the cache stays consistent.
// Keyed by userData path so a (theoretical) second instance with a different
// userData wouldn't share state.

import * as fs from 'fs';
import * as path from 'path';
import type { EditRecord } from '../types';

const FILE_NAME = 'history.json';
const cache = new Map<string, EditRecord[]>();

function historyPath(userData: string): string {
  return path.join(userData, FILE_NAME);
}

function atomicWrite(file: string, data: string): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, data, 'utf8');
  fs.renameSync(tmp, file);
}

function commit(userData: string, records: EditRecord[]): void {
  atomicWrite(historyPath(userData), JSON.stringify(records, null, 2));
  cache.set(userData, records);
}

function readFromDisk(userData: string): EditRecord[] {
  const file = historyPath(userData);
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error('history-store: failed to read history file', err);
    }
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed as EditRecord[];
  } catch (err) {
    console.error('history-store: failed to parse history file', err);
    return [];
  }
}

function makeId(): string {
  return Date.now() + '-' + Math.random().toString(36).slice(2, 10);
}

export function load(userData: string): EditRecord[] {
  const cached = cache.get(userData);
  if (cached) return cached;
  const fresh = readFromDisk(userData);
  cache.set(userData, fresh);
  return fresh;
}

export function append(
  userData: string,
  rec: Omit<EditRecord, 'id' | 'ts'>,
): EditRecord {
  const records = [...load(userData)];
  const newRecord: EditRecord = { ...rec, id: makeId(), ts: Date.now() };
  records.push(newRecord);
  commit(userData, records);
  return newRecord;
}

export function update(
  userData: string,
  id: string,
  patch: Partial<EditRecord>,
): EditRecord {
  const records = [...load(userData)];
  const idx = records.findIndex((r) => r.id === id);
  if (idx === -1) {
    throw new Error('history record not found: ' + id);
  }
  // Preserve id/ts from the existing record so callers can't accidentally
  // rewrite them via `patch`.
  const existing = records[idx];
  const merged: EditRecord = { ...existing, ...patch, id: existing.id, ts: existing.ts };
  records[idx] = merged;
  commit(userData, records);
  return merged;
}

export function clear(userData: string): void {
  commit(userData, []);
}

// Mark every existing record as stale. Used after a fork reset — the
// records still describe what was tried, but their selectors may not
// resolve in the freshly-rebuilt fork.
export function markAllStale(userData: string): EditRecord[] {
  const records = load(userData).map((r) => ({ ...r, stale: true }));
  commit(userData, records);
  return records;
}
