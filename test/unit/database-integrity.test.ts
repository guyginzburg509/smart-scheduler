import { describe, expect, it, vi } from 'vitest';

/**
 * The integrity-check branch of openDatabase. better-sqlite3 runs SQLite in defensive mode, so a
 * test can't build a schema-level corruption on purpose; the driver is replaced instead, and made
 * to report what PRAGMA quick_check reports on a damaged database. (A real damaged file is tested
 * in database.test.ts.)
 */
const close = vi.fn();
vi.mock('better-sqlite3', () => ({
  default: class {
    pragma(sql: string) {
      return sql === 'quick_check' ? '*** in database main ***\nrow 3 missing from index t_x' : undefined;
    }
    close = close;
  },
}));

const { DatabaseError, openDatabase } = await import('../../src/db/database.js');

describe('openDatabase integrity check', () => {
  it('refuses to start, and closes the handle, when quick_check is not ok', () => {
    expect(() => openDatabase(':memory:')).toThrow(DatabaseError);
    expect(() => openDatabase(':memory:')).toThrow(/integrity check failed: .*row 3 missing from index/s);
    expect(close).toHaveBeenCalled();
  });
});
