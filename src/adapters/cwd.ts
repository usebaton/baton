import { promises as fs } from 'node:fs';

/**
 * One directory, under every name it might have been written down as.
 *
 * A session file records whatever path its tool was handed, and that is not always the
 * string baton gets. `/tmp` on macOS is a symlink to `/private/tmp`, so a shell sitting in
 * `/tmp/x` has `PWD=/tmp/x` while `process.cwd()` in any child reports
 * `/private/tmp/x`; a home directory behind a symlink does the same on Linux. Comparing
 * one spelling finds nothing and then reports, with complete confidence, that there are
 * no sessions in this directory.
 *
 * Three spellings are collected up front, because Claude's session files live in a
 * directory named after the path and a name baton never guesses is a directory it never
 * looks in. For anything already found, `matches` resolves the recorded path too — one
 * syscall per distinct recorded string, cached — which covers spellings nobody could have
 * enumerated.
 */
export class Cwd {
  private constructor(
    readonly spellings: readonly string[],
    private readonly real: string,
    private readonly cache = new Map<string, boolean>(),
  ) {}

  static async of(cwd: string): Promise<Cwd> {
    const real = (await fs.realpath(cwd).catch(() => null)) ?? cwd;
    const spellings = new Set([cwd, real]);
    // The shell's own spelling, which is the one a tool launched from that shell may have
    // recorded. Only trusted when it is really the same directory.
    const pwd = process.env.PWD;
    if (pwd && pwd !== cwd) {
      const pwdReal = await fs.realpath(pwd).catch(() => null);
      if (pwdReal === real) spellings.add(pwd);
    }
    return new Cwd([...spellings], real);
  }

  async matches(recorded: string | undefined): Promise<boolean> {
    if (recorded === undefined) return false;
    if (this.spellings.includes(recorded)) return true;
    const known = this.cache.get(recorded);
    if (known !== undefined) return known;
    const resolved = await fs.realpath(recorded).catch(() => null);
    const same = resolved === this.real;
    this.cache.set(recorded, same);
    return same;
  }
}
