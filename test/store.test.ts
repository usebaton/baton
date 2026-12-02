import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Raw } from '../src/model/event.js';
import { bucket, clip } from '../src/model/event.js';
import type { Leg } from '../src/model/run.js';
import { Busy, withLock } from '../src/store/lock.js';
import {
  FILE_MODE,
  appendPrivate,
  atomicWrite,
  createOnce,
  eachLine,
  looseModes,
  mkdirPrivate,
  repairModes,
  tailLines,
} from '../src/store/paths.js';
import { Store } from '../src/store/store.js';

let root: string;
let store: Store;

const mode = async (f: string) => (await fs.stat(f)).mode & 0o7777;
const user = (text: string): Raw => ({ kind: 'user', text, at: '2026-12-02T00:00:00.000Z' });
const leg = (tool: 'claude' | 'codex', sessionId: string): Leg => ({
  tool,
  sessionId,
  path: `/native/${sessionId}.jsonl`,
  startedAt: '2026-12-02T00:00:00.000Z',
  importedTo: 0,
  eventStart: 0,
});

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), 'baton-store-'));
  store = new Store(path.join(root, 'home'));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('file modes', () => {
  it('writes a file private even under a permissive umask', async () => {
    const prior = process.umask(0o000);
    try {
      const f = path.join(root, 'a.json');
      await atomicWrite(f, '{}', FILE_MODE);
      expect(await mode(f)).toBe(0o600);

      // The mode passed to open() is masked by the umask; only the explicit chmod makes
      // this hold. Without it, umask 000 yields 0666 and the whole guarantee is cosmetic.
      const g = path.join(root, 'b.jsonl');
      await appendPrivate(g, 'one\n');
      expect(await mode(g)).toBe(0o600);
    } finally {
      process.umask(prior);
    }
  });

  it('chmods every level it creates, not just the leaf', async () => {
    const prior = process.umask(0o000);
    try {
      const deep = path.join(root, 'home', 'runs', 'abc', 'inner');
      await mkdirPrivate(deep, path.join(root, 'home'));
      for (const d of [
        path.join(root, 'home'),
        path.join(root, 'home', 'runs'),
        path.join(root, 'home', 'runs', 'abc'),
        deep,
      ]) {
        expect(await mode(d), d).toBe(0o700);
      }
    } finally {
      process.umask(prior);
    }
  });

  it('chmods a directory that already existed, because mkdir would not', async () => {
    const home = path.join(root, 'home');
    await fs.mkdir(path.join(home, 'runs'), { recursive: true });
    await fs.chmod(path.join(home, 'runs'), 0o755);
    await mkdirPrivate(path.join(home, 'runs', 'x'), home);
    expect(await mode(path.join(home, 'runs'))).toBe(0o700);
  });

  it('finds and repairs anything group or other can reach', async () => {
    const home = path.join(root, 'home');
    await fs.mkdir(path.join(home, 'runs', 'r1'), { recursive: true });
    const loose = path.join(home, 'runs', 'r1', 'events.jsonl');
    await fs.writeFile(loose, 'x\n', { mode: 0o644 });
    await fs.chmod(path.join(home, 'runs', 'r1'), 0o755);

    expect(await looseModes(home)).toEqual(expect.arrayContaining([loose, path.join(home, 'runs', 'r1')]));
    const fixed = await repairModes(home);
    expect(fixed.length).toBeGreaterThan(0);
    expect(await looseModes(home)).toEqual([]);
    expect(await mode(loose)).toBe(0o600);
  });
});

describe('createOnce', () => {
  it('gives every loser the winner’s complete content, never an empty file', async () => {
    // open(file,'wx') passes this test's existence check and fails this one: the winner
    // holds a zero-length file while it writes, so a loser that reads immediately gets
    // nothing. A per-run HMAC key read as '' would make redaction tags collide across
    // runs, which is the bug this exists to prevent.
    const f = path.join(root, 'key');
    const payload = 'k'.repeat(4096);
    const results = await Promise.all(Array.from({ length: 64 }, () => createOnce(f, payload)));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await fs.readFile(f, 'utf8')).toBe(payload);
    expect(await mode(f)).toBe(0o600);
    // No temp files left over.
    expect((await fs.readdir(root)).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });
});

describe('eachLine', () => {
  it('returns the offset past the last complete line, leaving a partial one for next time', async () => {
    const f = path.join(root, 'log.jsonl');
    await fs.writeFile(f, '{"a":1}\n{"a":2}\n{"a":3');

    const seen: string[] = [];
    const at = await eachLine(f, 0, (l) => void seen.push(l));
    expect(seen).toEqual(['{"a":1}', '{"a":2}']);
    // Not the file size: the third line is mid-write and must be re-read, not skipped.
    expect(at).toBe(16);

    await fs.appendFile(f, '}\n');
    const more: string[] = [];
    const next = await eachLine(f, at, (l) => void more.push(l));
    expect(more).toEqual(['{"a":3}']);
    expect(next).toBe(24);
  });

  it('reads nothing when the offset is already at or past the end', async () => {
    const f = path.join(root, 'log.jsonl');
    await fs.writeFile(f, 'one\n');
    const seen: string[] = [];
    expect(await eachLine(f, 4, (l) => void seen.push(l))).toBe(4);
    expect(await eachLine(f, 99, (l) => void seen.push(l))).toBe(99);
    expect(seen).toEqual([]);
  });

  it('handles multi-byte characters split across chunk boundaries', async () => {
    const f = path.join(root, 'cjk.jsonl');
    const line = `${'中文内容'.repeat(5000)}`;
    await fs.writeFile(f, `${line}\n`);
    const seen: string[] = [];
    await eachLine(f, 0, (l) => void seen.push(l));
    expect(seen).toEqual([line]);
  });
});

describe('tailLines', () => {
  it('reads the end of a file without reading the rest of it', async () => {
    const f = path.join(root, 'big.jsonl');
    await fs.writeFile(f, `${Array.from({ length: 5000 }, (_, i) => `line ${i}`).join('\n')}\n`);
    const tail = await tailLines(f, 3, 1024);
    expect(tail).toEqual(['line 4997', 'line 4998', 'line 4999']);
  });

  it('drops the leading fragment when the window starts mid-file, and keeps it when it does not', async () => {
    const f = path.join(root, 'small.jsonl');
    await fs.writeFile(f, 'aaa\nbbb\nccc\n');
    expect(await tailLines(f, 10, 1 << 20)).toEqual(['aaa', 'bbb', 'ccc']);
    // A 6-byte window starts inside "bbb", so that line is a fragment and goes.
    expect(await tailLines(f, 10, 6)).toEqual(['ccc']);
  });

  it('is empty for a file that does not exist', async () => {
    expect(await tailLines(path.join(root, 'nope'), 5)).toEqual([]);
  });
});

describe('clip and bucket', () => {
  it('keeps the head and the tail, because the middle of a long payload is the throwaway', async () => {
    const text = `${'H'.repeat(4000)}${'T'.repeat(4000)}`;
    const { text: out, dropped } = clip(text, 1000);
    expect(out.startsWith('H'.repeat(700))).toBe(true);
    expect(out.endsWith('T'.repeat(300))).toBe(true);
    expect(dropped).toBe(7000);
    expect(out.length).toBeLessThan(1100);
  });

  it('leaves a short payload exactly as it was', () => {
    expect(clip('short', 1000)).toEqual({ text: 'short' });
  });

  it('rounds the dropped count down, so it is not a measurement of the payload', () => {
    // An exact length is a fact about the thing that was cut, and these counts are
    // written into a file another agent reads.
    expect(bucket(0)).toBe(0);
    expect(bucket(7)).toBe(7);
    expect(bucket(123)).toBe(120);
    expect(bucket(98_765)).toBe(98_000);
  });
});

describe('the lock', () => {
  const dead = async (): Promise<number> => {
    const p = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
    await new Promise((r) => p.on('exit', r));
    return p.pid!;
  };

  it('serialises two holders', async () => {
    const order: string[] = [];
    const hold = (tag: string) =>
      withLock(store.root, 'r1', async () => {
        order.push(`${tag}+`);
        await new Promise((r) => setTimeout(r, 30));
        order.push(`${tag}-`);
      });
    await Promise.all([hold('a'), hold('b')]);
    expect(order.join(' ')).toMatch(/^(a\+ a- b\+ b-|b\+ b- a\+ a-)$/);
  });

  it('steals a lock whose owner process is gone', async () => {
    const dir = path.join(store.root, 'locks', 'r1');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, 'owner.json'),
      JSON.stringify({ pid: await dead(), host: hostname(), since: new Date().toISOString() }),
    );
    // No waiting: a dead owner is decided by asking the OS, not by sitting out a timeout.
    const began = Date.now();
    expect(await withLock(store.root, 'r1', async () => 'got it')).toBe('got it');
    expect(Date.now() - began).toBeLessThan(1000);
  });

  it('waits for a live owner and then gives up, rather than writing alongside it', async () => {
    const dir = path.join(store.root, 'locks', 'r1');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, 'owner.json'),
      // This process is the owner, and it is alive. A heartbeat-and-mtime scheme would
      // declare this stale after its interval and let a second writer in.
      JSON.stringify({ pid: process.pid, host: hostname(), since: new Date().toISOString() }),
    );
    process.env.BATON_LOCK_TIMEOUT_MS = '150';
    try {
      await expect(withLock(store.root, 'r1', async () => 'no')).rejects.toThrow(Busy);
    } finally {
      process.env.BATON_LOCK_TIMEOUT_MS = undefined;
    }
  });

  it('releases the lock even when the body throws', async () => {
    await expect(
      withLock(store.root, 'r1', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await fs.stat(path.join(store.root, 'locks', 'r1')).catch(() => null)).toBeNull();
  });

  it('keeps locks out of the run tree, so taking one never invents a run', async () => {
    await withLock(store.root, 'r1', async () => {});
    expect(await store.ids()).toEqual([]);
  });
});

describe('runs', () => {
  it('keeps two sessions in one directory as two runs', async () => {
    // The whole reason runs are keyed on session lineage. With a directory key these two
    // collapse into one run and every later handoff carries both conversations.
    const cwd = '/proj/app';
    const a = await store.create(cwd, 'first terminal');
    const b = await store.create(cwd, 'second terminal');
    a.legs.push(leg('claude', 'sess-a'));
    b.legs.push(leg('claude', 'sess-b'));
    await store.save(a);
    await store.save(b);

    expect((await store.forSession(cwd, 'claude', 'sess-a'))?.id).toBe(a.id);
    expect((await store.forSession(cwd, 'claude', 'sess-b'))?.id).toBe(b.id);
    expect(await store.forSession(cwd, 'claude', 'sess-c')).toBeNull();
    expect((await store.forCwd(cwd)).map((r) => r.id).sort()).toEqual([a.id, b.id].sort());
    expect(await store.forCwd('/elsewhere')).toEqual([]);
  });

  it('resolves an id by unique prefix, and refuses an ambiguous one', async () => {
    const run = await store.create('/proj', 'x');
    expect((await store.resolve(run.id.slice(0, 5)))?.id).toBe(run.id);
    expect((await store.resolve(run.id))?.id).toBe(run.id);
    expect(await store.resolve('zzzz')).toBeNull();
    // Two runs share the empty prefix, so it is ambiguous rather than "the first one".
    await store.create('/proj', 'y');
    expect(await store.resolve('')).toBeNull();
  });

  it('lists a directory newest-used first', async () => {
    const old = await store.create('/proj', 'old');
    const now = await store.create('/proj', 'new');
    old.updatedAt = '2026-01-01T00:00:00.000Z';
    await fs.writeFile(store.runFile(old.id), JSON.stringify(old));
    expect((await store.forCwd('/proj')).map((r) => r.title)).toEqual(['new', 'old']);
    expect(now.title).toBe('new');
  });

  it('survives a run.json that is not readable', async () => {
    const run = await store.create('/proj', 'x');
    await fs.writeFile(store.runFile(run.id), '{ not json');
    expect(await store.load(run.id)).toBeNull();
    expect(await store.forCwd('/proj')).toEqual([]);
  });

  it('forgets the directory marker along with the run', async () => {
    const run = await store.create('/proj', 'x');
    await store.remove(run.id);
    expect(await store.forCwd('/proj')).toEqual([]);
    expect(await store.ids()).toEqual([]);
  });
});

describe('events and recovery', () => {
  it('appends, then streams back only what was committed', async () => {
    const run = await store.create('/proj', 'x');
    expect(await store.appendEvents(run, 'leg1', [])).toBe(0);
    const start = await store.appendEvents(run, 'leg1', [user('one'), user('two')]);
    await store.save(run);

    expect(start).toBe(0);
    expect(run.committed.events).toBe(2);
    const seen: string[] = [];
    await store.scanEvents(run, (e) => void (e.kind === 'user' && seen.push(e.text)));
    expect(seen).toEqual(['one', 'two']);
    expect((await store.tailEvents(run, 1)).map((e) => (e.kind === 'user' ? e.text : ''))).toEqual(['two']);
  });

  it('drops events an interrupted import appended but never committed', async () => {
    const run = await store.create('/proj', 'x');
    await store.appendEvents(run, 'leg1', [user('committed')]);
    await store.save(run);

    // Simulate a crash after the append and before the save: bytes on disk, mark unmoved.
    const stale = await store.load(run.id);
    expect(stale).not.toBeNull();
    await store.appendEvents({ ...stale!, committed: { ...stale!.committed } }, 'leg1', [user('lost')]);

    const reloaded = (await store.load(run.id))!;
    expect(await store.recover(reloaded)).toEqual([expect.stringContaining('events.jsonl')]);
    const seen: string[] = [];
    await store.scanEvents(reloaded, (e) => void (e.kind === 'user' && seen.push(e.text)));
    expect(seen).toEqual(['committed']);
  });

  it('skips a corrupt event line instead of failing the handoff', async () => {
    const run = await store.create('/proj', 'x');
    await store.appendEvents(run, 'leg1', [user('good')]);
    await fs.appendFile(store.eventsFile(run.id), '{ truncated\n');
    run.committed.events = 2;
    run.committed.eventBytes = (await fs.stat(store.eventsFile(run.id))).size;
    await store.save(run);

    const seen: string[] = [];
    await store.scanEvents(run, (e) => void (e.kind === 'user' && seen.push(e.text)));
    expect(seen).toEqual(['good']);
  });

  it('holds the lock, recovers, and saves around withRun', async () => {
    const run = await store.create('/proj', 'x');
    await store.withRun(run.id, async (r) => {
      await store.appendEvents(r, 'leg1', [user('inside')]);
    });
    expect((await store.load(run.id))!.committed.events).toBe(1);
    await expect(store.withRun('nope', async () => 0)).rejects.toThrow(/gone/);
  });
});
