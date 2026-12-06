import { afterEach, describe, expect, it, vi } from 'vitest';

/** Parsing of /proc/<pid>/stat, with the file content controlled by the test (runs on any OS). */
const files = new Map<string, string>();
vi.mock('node:fs', async (orig) => ({
  ...(await orig<typeof import('node:fs')>()),
  readFileSync: (path: string) => {
    const v = files.get(path);
    if (v === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return v;
  },
}));

const { linuxProcessProbe } = await import('../../src/executor/processProbe.js');

// 52 fields; field 22 (starttime) = 123456. comm contains spaces and a ')' to test the parser.
const fields = (starttime: string) =>
  ['S', '1', '1', '1', '0', '-1', '4194560', '0', '0', '0', '0', '0', '0', '0', '0', '20', '0', '1', '0', starttime, '0', '0'].join(' ');

afterEach(() => files.clear());

describe('linuxProcessProbe.startTicks', () => {
  it('reads field 22, even when the command name contains spaces and parentheses', () => {
    files.set('/proc/77/stat', `77 (my (weird) cmd) ${fields('123456')}`);
    expect(linuxProcessProbe.startTicks(77)).toBe(123456);
  });

  it('returns null for a malformed stat line', () => {
    files.set('/proc/78/stat', `78 (x) ${fields('not-a-number')}`);
    expect(linuxProcessProbe.startTicks(78)).toBeNull();
  });

  it('returns null when the process does not exist', () => {
    expect(linuxProcessProbe.startTicks(79)).toBeNull();
  });
});

describe('linuxProcessProbe.killGroup', () => {
  it('signals the negative pgid (the whole group) and swallows ESRCH', () => {
    const kill = vi.spyOn(process, 'kill').mockImplementationOnce(() => true).mockImplementationOnce(() => {
      throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    });
    linuxProcessProbe.killGroup(500, 'SIGKILL');
    expect(kill).toHaveBeenCalledWith(-500, 'SIGKILL');
    expect(() => linuxProcessProbe.killGroup(500, 'SIGKILL')).not.toThrow();
    kill.mockRestore();
  });
});
