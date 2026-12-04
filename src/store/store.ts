import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Event, Raw, Tool } from '../model/event.js';
import { type LedgerEntry, LedgerEntry as LedgerSchema } from '../model/ledger.js';
import { type Leg, Run, newId } from '../model/run.js';
import { withLock } from './lock.js';
import {
  FILE_MODE,
  appendPrivate,
  atomicWrite,
  batonHome,
  cwdDir,
  exists,
  mkdirPrivate,
  runDir,
  runsDir,
  sizeOf,
  tailLines,
} from './paths.js';

export class Store {
  constructor(readonly root: string = batonHome()) {}

  dir(id: string): string {
    return runDir(this.root, id);
  }
  runFile = (id: string) => path.join(this.dir(id), 'run.json');
  eventsFile = (id: string) => path.join(this.dir(id), 'events.jsonl');
  ledgerFile = (id: string) => path.join(this.dir(id), 'ledger.jsonl');
  transcriptFile = (id: string) => path.join(this.dir(id), 'transcript.md');

  // ---------------------------------------------------------------- runs

  async load(id: string): Promise<Run | null> {
    const raw = await fs.readFile(this.runFile(id), 'utf8').catch(() => null);
    if (raw === null) return null;
    // A half-written or hand-edited run.json is "this run is unreadable", not a crash in
    // whatever command you happened to type. The JSON.parse has to be inside the guard:
    // a reject-free read followed by a throwing parse is the same unhandled failure.
    try {
      const parsed = Run.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  async save(run: Run): Promise<void> {
    await mkdirPrivate(this.dir(run.id), this.root);
    const next = { ...run, updatedAt: new Date().toISOString() };
    await atomicWrite(this.runFile(run.id), `${JSON.stringify(next, null, 2)}\n`, FILE_MODE);
    run.updatedAt = next.updatedAt;
  }

  /** Every run id ever created, whether or not it is still readable. */
  async ids(): Promise<string[]> {
    const items = await fs.readdir(runsDir(this.root), { withFileTypes: true }).catch(() => []);
    return items.filter((i) => i.isDirectory()).map((i) => i.name);
  }

  /** Runs started in `cwd`, most recently used first. */
  async forCwd(cwd: string): Promise<Run[]> {
    const marks = await fs.readdir(cwdDir(this.root, cwd)).catch(() => []);
    const runs: Run[] = [];
    for (const id of marks) {
      const run = await this.load(id);
      // A marker whose run is gone is harmless, and cleaning it up here would make a
      // plain listing mutate the store. `baton doctor` reports them instead.
      if (run) runs.push(run);
    }
    return runs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /**
   * The run a given native session belongs to.
   *
   * This lookup is the whole reason runs are not keyed on the directory. Several terminals
   * in one repository is the normal way to work, and a directory-keyed store folds all of
   * them into one run: whichever session was touched last gets adopted, and from then on
   * every handoff carries every conversation. Keyed on the session, two terminals are two
   * runs and stay that way.
   */
  async forSession(cwd: string, tool: Tool, sessionId: string): Promise<Run | null> {
    for (const run of await this.forCwd(cwd)) {
      if (run.legs.some((l) => l.tool === tool && l.sessionId === sessionId)) return run;
    }
    return null;
  }

  /** Resolve a user-typed id, which may be any unambiguous prefix. */
  async resolve(prefix: string): Promise<Run | null> {
    const exact = await this.load(prefix);
    if (exact) return exact;
    const hits = (await this.ids()).filter((id) => id.startsWith(prefix));
    if (hits.length !== 1) return null;
    return this.load(hits[0]!);
  }

  async create(cwd: string, title: string): Promise<Run> {
    const now = new Date().toISOString();
    const run: Run = {
      version: 1,
      id: newId(),
      cwd,
      title,
      createdAt: now,
      updatedAt: now,
      legs: [],
      pending: [],
      committed: { events: 0, eventBytes: 0, ledgerBytes: 0 },
    };
    await this.save(run);
    const marks = cwdDir(this.root, cwd);
    await mkdirPrivate(marks, this.root);
    await atomicWrite(path.join(marks, run.id), '', FILE_MODE);
    return run;
  }

  async remove(id: string): Promise<void> {
    const run = await this.load(id);
    await fs.rm(this.dir(id), { recursive: true, force: true });
    if (run) await fs.rm(path.join(cwdDir(this.root, run.cwd), id), { force: true });
  }

  // ---------------------------------------------------------------- events

  /**
   * Append events and account for them on the run, which the caller then saves.
   *
   * Nothing is committed until that save lands, so a crash in the middle of an import
   * leaves bytes that the next `recover` drops. The alternative — saving here, per batch —
   * would make a half-finished import permanent and the duplicate events invisible.
   */
  async appendEvents(run: Run, leg: string, raws: readonly Raw[]): Promise<number> {
    if (raws.length === 0) return run.committed.events;
    await mkdirPrivate(this.dir(run.id), this.root);
    const start = run.committed.events;
    const text = raws.map((r) => `${JSON.stringify({ ...r, leg } satisfies Event)}\n`).join('');
    await appendPrivate(this.eventsFile(run.id), text);
    run.committed.events = start + raws.length;
    run.committed.eventBytes = await sizeOf(this.eventsFile(run.id));
    return start;
  }

  /**
   * Visit committed events in order, streaming.
   *
   * There is no `readAllEvents`. Every consumer either folds events into something bounded
   * (the ledger) or wants the tail (the carried-over document), and offering a method that
   * materialises an unbounded conversation is how a tool stops working on the long tasks
   * it was built for.
   */
  async scanEvents(run: Run, visit: (e: Event, i: number) => void | Promise<void>): Promise<void> {
    const file = this.eventsFile(run.id);
    if (!(await exists(file))) return;
    const { eachLine } = await import('./paths.js');
    let i = 0;
    await eachLine(file, 0, async (line) => {
      if (i >= run.committed.events) return;
      const e = parseEvent(line);
      if (e) await visit(e, i);
      i++;
    });
  }

  /** The last `n` committed events. */
  async tailEvents(run: Run, n: number, budget?: number): Promise<Event[]> {
    const file = this.eventsFile(run.id);
    if (!(await exists(file))) return [];
    const lines = await tailLines(file, n, budget);
    return lines.map(parseEvent).filter((e): e is Event => e !== null);
  }

  // ---------------------------------------------------------------- ledger

  async appendLedger(run: Run, entries: readonly LedgerEntry[]): Promise<void> {
    if (entries.length === 0) return;
    await mkdirPrivate(this.dir(run.id), this.root);
    await appendPrivate(this.ledgerFile(run.id), entries.map((e) => `${JSON.stringify(e)}\n`).join(''));
    run.committed.ledgerBytes = await sizeOf(this.ledgerFile(run.id));
  }

  /**
   * The whole ledger. Unlike events this is safe to materialise: superseding keeps it the
   * size of the task rather than the size of the transcript.
   */
  async readLedger(run: Run): Promise<LedgerEntry[]> {
    const file = this.ledgerFile(run.id);
    const raw = await fs.readFile(file, 'utf8').catch(() => null);
    if (raw === null) return [];
    const usable = run.committed.ledgerBytes > 0 ? raw.slice(0, run.committed.ledgerBytes) : raw;
    const out: LedgerEntry[] = [];
    for (const line of usable.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = LedgerSchema.safeParse(JSON.parse(line));
        if (parsed.success) out.push(parsed.data);
      } catch {
        // A line from an interrupted write. The byte mark normally excludes it; this is
        // the belt to that braces.
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- integrity

  /**
   * Drop anything past the committed marks.
   *
   * Called under the lock before any read that the caller will act on, so an interrupted
   * import never shows up as duplicated turns in the next handoff.
   */
  async recover(run: Run): Promise<string[]> {
    const fixed: string[] = [];
    for (const [file, mark] of [
      [this.eventsFile(run.id), run.committed.eventBytes],
      [this.ledgerFile(run.id), run.committed.ledgerBytes],
    ] as const) {
      if (!(await exists(file))) continue;
      const size = await sizeOf(file);
      if (size > mark) {
        await fs.truncate(file, mark);
        fixed.push(`${path.basename(file)}: dropped ${size - mark} uncommitted bytes`);
      }
    }
    return fixed;
  }

  /** Run `fn` holding the run's lock, with the run loaded, recovered, and saved after. */
  async withRun<T>(id: string, fn: (run: Run) => Promise<T>): Promise<T> {
    return withLock(this.root, id, async () => {
      const run = await this.load(id);
      if (!run) throw new Error(`run ${id.slice(0, 7)} is gone`);
      await this.recover(run);
      const out = await fn(run);
      await this.save(run);
      return out;
    });
  }

  /**
   * The handoff document on disk, for a tool that takes it as a prompt.
   *
   * Written so `--no-launch` can print one command you can paste, and so the handoff is
   * recoverable if the launch is interrupted — otherwise a document that cost a model
   * turn to produce exists only in the arguments of a process that died.
   */
  async writeHandoff(id: string, tool: Tool, markdown: string): Promise<string> {
    await mkdirPrivate(this.dir(id), this.root);
    const file = path.join(this.dir(id), `handoff-${tool}.md`);
    await atomicWrite(file, markdown, FILE_MODE);
    return file;
  }

  async writeTranscript(id: string, markdown: string): Promise<string> {
    await mkdirPrivate(this.dir(id), this.root);
    const file = this.transcriptFile(id);
    await atomicWrite(file, markdown, FILE_MODE);
    return file;
  }
}

function parseEvent(line: string): Event | null {
  try {
    const o = JSON.parse(line) as Event;
    return typeof o?.kind === 'string' && typeof o.leg === 'string' ? o : null;
  } catch {
    return null;
  }
}

/** The legs of `run` for `tool`, newest first. */
export function legsOf(run: Run, tool: Tool): Leg[] {
  return run.legs.filter((l) => l.tool === tool).reverse();
}
