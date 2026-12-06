import { describe, expect, it } from 'vitest';
import { TAIL_BYTES, Tail } from '../../src/executor/spawner.js';

/** The output tail logged after each run. Pure Buffer logic, so it runs on every OS. */
describe('Tail', () => {
  it('keeps everything while under the limit', () => {
    const t = new Tail();
    t.push(Buffer.from('hello '));
    t.push(Buffer.from('world'));
    expect(t.toString()).toBe('hello world');
  });

  it('keeps only the last TAIL_BYTES bytes', () => {
    const t = new Tail();
    t.push(Buffer.from('x'.repeat(10) + 'a'.repeat(TAIL_BYTES)));
    expect(t.toString()).toBe('a'.repeat(TAIL_BYTES));
  });

  it('never starts with half of a multi-byte character', () => {
    const t = new Tail();
    // 'a' + '€' (3 bytes: e2 82 ac) + filler: the byte cut lands inside the '€'.
    t.push(Buffer.from('a€' + 'b'.repeat(TAIL_BYTES - 2)));
    const out = t.toString();
    expect(out).not.toContain('�');
    expect(out).toBe('b'.repeat(TAIL_BYTES - 2));
  });

  it('a chunk of only continuation bytes is dropped, not kept as garbage', () => {
    const t = new Tail();
    t.push(Buffer.alloc(TAIL_BYTES + 5, 0x80));
    expect(t.toString()).toBe('');
  });
});
