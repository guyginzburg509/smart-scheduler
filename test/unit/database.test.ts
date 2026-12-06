import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { migrate, openDatabase } from '../../src/db/database.js';
import { MIGRATIONS } from '../../src/db/migrations.js';

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'sched-db-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('openDatabase', () => {
  it('creates missing directories, uses WAL + synchronous=FULL, and migrates', () => {
    const path = join(tmp(), 'nested', 'dir', 'scheduler.db');
    const db = openDatabase(path);
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(db.pragma('synchronous', { simple: true })).toBe(2); // FULL
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length);
    db.close();
  });

  it('reopening an existing database keeps its data (restart does not lose schedules)', () => {
    const path = join(tmp(), 's.db');
    const a = openDatabase(path);
    a.prepare(`INSERT INTO meta (key, value) VALUES ('k', 'v')`).run();
    a.close();
    const b = openDatabase(path);
    expect(b.prepare(`SELECT value FROM meta WHERE key = 'k'`).pluck().get()).toBe('v');
    b.close();
  });

  it('fails fast on a file that is not a database (never starts with empty state)', () => {
    const path = join(tmp(), 'corrupt.db');
    writeFileSync(path, 'this is not a sqlite database, just some bytes'.repeat(200));
    expect(() => openDatabase(path)).toThrow();
  });

  it('fails fast when a valid-looking file has a damaged page', () => {
    const path = join(tmp(), 'damaged.db');
    const raw = new Database(path);
    raw.pragma('journal_mode = DELETE');
    raw.exec('CREATE TABLE t (x TEXT); CREATE INDEX t_x ON t(x);');
    const ins = raw.prepare('INSERT INTO t VALUES (?)');
    for (let i = 0; i < 2000; i++) ins.run(`row-${i}-${'x'.repeat(50)}`);
    raw.close();
    // Overwrite the middle of the file (index and table pages) but keep the header intact.
    const buf = readFileSync(path);
    buf.fill(0x5a, 8192, buf.length - 8192);
    writeFileSync(path, buf);
    expect(() => openDatabase(path)).toThrow();
  });
});

describe('migrate', () => {
  it('is idempotent', () => {
    const db = new Database(':memory:');
    migrate(db);
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length);
    db.close();
  });

  it('refuses a database written by a newer version of the service', () => {
    const db = new Database(':memory:');
    db.pragma(`user_version = ${MIGRATIONS.length + 1}`);
    expect(() => migrate(db)).toThrow(/newer than this build supports/);
    db.close();
  });
});
