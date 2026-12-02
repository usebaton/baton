import { promises as fs } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';
import { FILE_MODE, atomicWrite, mkdirPrivate } from './paths.js';

const OWNER = 'owner.json';

interface Owner {
  pid: number;
  host: string;
  since: string;
}

/** Whether a pid is a live process. EPERM means it exists and is not ours — still live. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function timeoutMs(): number {
  const raw = Number(process.env.BATON_LOCK_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 10_000;
}

/**
 * A stale lock is one whose owner is gone, decided by asking the operating system.
 *
 * The obvious alternative — refresh an mtime every N seconds and call the lock stale when
 * it goes cold — cannot work in a single-threaded runtime, because the heartbeat shares
 * the event loop with the work it is vouching for. Any pause longer than the interval
 * (parsing a 157 MB session, a laptop suspend, a breakpoint) makes a live holder look
 * dead, a second process takes the lock, and both then write. `process.kill(pid, 0)` has
 * no such window.
 *
 * `host` is checked because a pid from another machine says nothing about this one; a lock
 * left by a different host can only be judged by age.
 */
async function stale(dir: string): Promise<boolean> {
  const raw = await fs.readFile(path.join(dir, OWNER), 'utf8').catch(() => null);
  if (raw === null) {
    // The directory exists with no owner file: either a holder that died between mkdir
    // and the write, or one that is a few microseconds from writing it. Age decides.
    const st = await fs.stat(dir).catch(() => null);
    return !st || Date.now() - st.mtimeMs > timeoutMs();
  }
  let owner: Owner;
  try {
    owner = JSON.parse(raw) as Owner;
  } catch {
    return true;
  }
  if (owner.host !== hostname()) return Date.now() - Date.parse(owner.since) > timeoutMs() * 6;
  return !alive(owner.pid);
}

export class Busy extends Error {
  constructor(id: string) {
    super(`another baton is working on run ${id.slice(0, 7)}; retry in a moment`);
    this.name = 'Busy';
  }
}

/**
 * Hold the lock for `id` while `fn` runs.
 *
 * The lock lives outside the run directory. Keeping it inside — as a dotfile or a
 * subdirectory of the run — means taking a lock creates a run directory, and then every
 * listing, prune and repair has to know which directories are real runs and which are
 * just a lock that was taken once. Separate trees, no ambiguity.
 */
export async function withLock<T>(root: string, id: string, fn: () => Promise<T>): Promise<T> {
  const dir = path.join(root, 'locks', id);
  const deadline = Date.now() + timeoutMs();

  for (;;) {
    try {
      await mkdirPrivate(path.dirname(dir), root);
      await fs.mkdir(dir, { mode: 0o700 });
      await atomicWrite(
        path.join(dir, OWNER),
        JSON.stringify({ pid: process.pid, host: hostname(), since: new Date().toISOString() }),
        FILE_MODE,
      );
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      if (await stale(dir)) {
        await fs.rm(dir, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) throw new Busy(id);
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  try {
    return await fn();
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
