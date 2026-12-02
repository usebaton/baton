import { createHash, randomBytes } from 'node:crypto';
import { promises as fs, createReadStream } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/**
 * Everything baton writes is yours alone.
 *
 * A run directory holds the full plaintext of your conversation with a coding agent about
 * your own codebase. The default umask makes that world-readable, which on a shared or
 * managed machine means it is readable by other accounts and by anything that indexes
 * your home directory. These two constants are applied at every write, not hoped for.
 */
export const FILE_MODE = 0o600;
export const DIR_MODE = 0o700;

export function batonHome(): string {
  return process.env.BATON_HOME ?? path.join(homedir(), '.baton');
}

export const runsDir = (root: string) => path.join(root, 'runs');
export const runDir = (root: string, id: string) => path.join(root, 'runs', id);
export const cwdDir = (root: string, cwd: string) => path.join(root, 'cwds', hash(cwd));
export const lockDir = (root: string, id: string) => path.join(root, 'locks', id);

export function hash(s: string): string {
  return createHash('sha1').update(s).digest('hex');
}

/**
 * mkdir -p with the private mode actually applied.
 *
 * `fs.mkdir`'s mode is masked by the umask and is a no-op for a directory that already
 * exists, so neither a fresh install nor an upgrade gets 0700 from mkdir alone. Every
 * level from `root` down is chmod'ed explicitly. Levels above `root` are not ours to
 * touch — `root` may be under a directory the user shares deliberately.
 */
export async function mkdirPrivate(dir: string, root: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: DIR_MODE });
  const rel = path.relative(root, dir);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    await fs.chmod(dir, DIR_MODE).catch(() => {});
    return;
  }
  let at = root;
  await fs.chmod(at, DIR_MODE).catch(() => {});
  for (const part of rel.split(path.sep).filter(Boolean)) {
    at = path.join(at, part);
    await fs.chmod(at, DIR_MODE).catch(() => {});
  }
}

/**
 * Replace a file's contents, all at once, with `mode` applied before anything can read it.
 *
 * `mode` is required rather than defaulted on purpose: a default is what lets one call
 * site quietly write 0644 while the rest write 0600, and the writer of a new call site
 * never notices the omission.
 */
export async function atomicWrite(file: string, content: string, mode: number): Promise<void> {
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  const h = await fs.open(tmp, 'w', mode);
  try {
    await h.writeFile(content, 'utf8');
    // The mode argument to open is masked by the umask; chmod is not.
    await h.chmod(mode);
  } finally {
    await h.close();
  }
  await fs.rename(tmp, file);
}

/** Append, creating the file private if it does not exist yet. */
export async function appendPrivate(file: string, content: string): Promise<void> {
  // fs.appendFile creates with 0666 & ~umask. Opening explicitly is the only way to get
  // 0600 onto a file this call might be the one to create.
  const h = await fs.open(file, 'a', FILE_MODE);
  try {
    await h.writeFile(content, 'utf8');
  } finally {
    await h.close();
  }
}

/**
 * Create a file exactly once, with content, visible to readers only when complete.
 *
 * `open(file, 'wx')` looks like it does this and does not: the winner holds an empty file
 * for as long as it takes to write, and every loser gets EEXIST and then reads nothing.
 * Writing to a private temp name and hard-linking it into place makes the file atomic in
 * content as well as in existence. Returns false if someone else won.
 */
export async function createOnce(file: string, content: string): Promise<boolean> {
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  await fs.writeFile(tmp, content, { mode: FILE_MODE });
  await fs.chmod(tmp, FILE_MODE);
  try {
    await fs.link(tmp, file);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    return false;
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
}

export async function exists(file: string): Promise<boolean> {
  return !!(await fs.stat(file).catch(() => null));
}

export async function sizeOf(file: string): Promise<number> {
  return (await fs.stat(file).catch(() => null))?.size ?? 0;
}

/**
 * Visit each complete line of `file` starting at byte `from`, and return the offset just
 * past the last complete line.
 *
 * Streaming is not an optimisation here, it is a requirement: the largest real session
 * file on the machine this was written on is 157 MB, and a tool that reads one of those
 * into a string to find the three turns it has not seen yet does not work on the tasks
 * this tool exists for.
 *
 * A trailing partial line — the tool is mid-write — is left for the next call, which is
 * why the returned offset is the one to persist rather than the file size.
 */
export async function eachLine(
  file: string,
  from: number,
  visit: (line: string) => void | Promise<void>,
): Promise<number> {
  const size = await sizeOf(file);
  if (size <= from) return from;

  let at = from;
  let held: Buffer = Buffer.alloc(0);
  const stream = createReadStream(file, { start: from });

  for await (const chunk of stream as AsyncIterable<Buffer>) {
    held = held.length === 0 ? chunk : Buffer.concat([held, chunk]);
    let nl = held.indexOf(0x0a);
    while (nl !== -1) {
      const line = held.subarray(0, nl).toString('utf8');
      at += nl + 1;
      held = held.subarray(nl + 1);
      if (line.trim()) await visit(line);
      nl = held.indexOf(0x0a);
    }
  }
  return at;
}

/**
 * The last complete lines of a file, read backwards from the end without touching the
 * rest of it. `budget` is a byte ceiling, so this is bounded no matter how large the file.
 */
export async function tailLines(file: string, maxLines: number, budget = 1 << 20): Promise<string[]> {
  const size = await sizeOf(file);
  if (size === 0) return [];
  const start = Math.max(0, size - budget);
  const h = await fs.open(file, 'r');
  try {
    const buf = Buffer.alloc(size - start);
    await h.read(buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    // When the window begins mid-file its first line is probably a fragment.
    if (start > 0) lines.shift();
    return lines.filter((l) => l.trim()).slice(-maxLines);
  } finally {
    await h.close();
  }
}

/** Entries under `root` whose mode grants anything to group or other. */
export async function looseModes(root: string): Promise<string[]> {
  const bad: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    const items = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const item of items) {
      const full = path.join(dir, item.name);
      const st = await fs.stat(full).catch(() => null);
      if (!st) continue;
      if (st.mode & 0o077) bad.push(full);
      if (item.isDirectory()) await walk(full);
    }
  };
  if (await exists(root)) {
    const st = await fs.stat(root);
    if (st.mode & 0o077) bad.push(root);
    await walk(root);
  }
  return bad;
}

/** Tighten every entry under `root` to the private modes. Returns what it changed. */
export async function repairModes(root: string): Promise<string[]> {
  const loose = await looseModes(root);
  for (const file of loose) {
    const st = await fs.stat(file).catch(() => null);
    if (!st) continue;
    await fs.chmod(file, st.isDirectory() ? DIR_MODE : FILE_MODE).catch(() => {});
  }
  return loose;
}
