import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { Tool } from './event.js';

/**
 * One native session, in one tool, that is part of a run.
 *
 * A run is a chain of these. Claude writes one, you hand over, Codex writes the next, you
 * hand back, Claude writes a third. Each leg stays its tool's own file in its tool's own
 * format, so `claude --resume` and `codex resume` keep working on every one of them
 * whether or not baton is involved.
 */
export const Leg = z.object({
  tool: Tool,
  /** The tool's own id for this session. */
  sessionId: z.string(),
  /** Absolute path to the native session file. */
  path: z.string(),
  startedAt: z.string(),
  /**
   * Bytes of `path` already imported. Imports resume from here, so a 157 MB session is
   * read once and then only its tail — nothing ever reads a native file whole.
   */
  importedTo: z.number(),
  /** Index in events.jsonl of this leg's first event. */
  eventStart: z.number(),
  /**
   * Set when baton wrote this session instead of adopting one you started.
   *
   * This is the line between "a conversation of yours" and "a file baton produced", and
   * everything downstream needs it: `baton forget --sessions` may delete these and must
   * never delete yours, and the delta for the next handoff is measured from `eventStart`
   * only for these (a session baton seeded already contains everything before it).
   */
  seededFrom: z.object({ tool: Tool, sessionId: z.string() }).optional(),
});
export type Leg = z.infer<typeof Leg>;

/**
 * How much of the run's append-only files has actually been committed.
 *
 * run.json is the authority on the length of events.jsonl and ledger.jsonl, and it is
 * written atomically and last. An import that dies after appending events but before
 * saving the run leaves bytes past these marks; the next load truncates back to them.
 *
 * This replaces the usual answer — a write-ahead journal that is replayed on recovery —
 * which is a worse trade here. A journal has to decide what to truncate during replay,
 * and that decision is made by a process that does not know whether the bytes it is about
 * to drop were committed by someone else. A single atomic authority file cannot get that
 * wrong: everything past the mark is, by construction, from a run that never finished.
 */
export const Committed = z.object({
  /** Number of lines of events.jsonl that count, which is what `eventStart` indexes into. */
  events: z.number(),
  /** Byte length of events.jsonl that counts. */
  eventBytes: z.number(),
  /** Byte length of ledger.jsonl that counts. */
  ledgerBytes: z.number(),
});
export type Committed = z.infer<typeof Committed>;

/**
 * A handoff delivered as a prompt, waiting for the tool to make the session.
 *
 * A tool that takes the document as a prompt does not have a session until it runs, so
 * there is no leg to record at handoff time. Without remembering that a handoff happened,
 * the session the tool eventually writes looks like an unrelated conversation: naming it
 * starts a *second* run, and the first run's ledger — the goal, the decisions, the dead
 * ends — stays behind in the one you walked away from.
 *
 * `docSha` is how the session is recognised later. The tool records the document as the
 * first thing you said, so a session of that tool whose opening turn hashes to this is
 * the one this handoff produced.
 */
export const Pending = z.object({
  tool: Tool,
  at: z.string(),
  docSha: z.string(),
});
export type Pending = z.infer<typeof Pending>;

/** One piece of work, tracked across however many tools and sessions it takes. */
export const Run = z.object({
  version: z.literal(1),
  id: z.string(),
  cwd: z.string(),
  title: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  legs: z.array(Leg),
  /** Prompt handoffs whose session has not appeared yet. */
  pending: z.array(Pending).default([]),
  committed: Committed.default({ events: 0, eventBytes: 0, ledgerBytes: 0 }),
});
export type Run = z.infer<typeof Run>;

/**
 * A fresh run id: 12 hex characters, displayed as the first 7 and resolved by unique
 * prefix. Borrowed from git because you already know how long to type.
 */
export function newId(): string {
  return randomBytes(6).toString('hex');
}

export function shortId(id: string): string {
  return id.slice(0, 7);
}

/** The leg a run is currently living in, which is simply the last one added. */
export function head(run: Run): Leg | undefined {
  return run.legs.at(-1);
}

/** The most recent leg belonging to `tool`, if the run has ever been in that tool. */
export function legFor(run: Run, tool: Tool): Leg | undefined {
  return run.legs.findLast((l) => l.tool === tool);
}

/**
 * Sessions of yours this run has absorbed, by tool.
 *
 * More than one for the same tool means two conversations you started separately ended up
 * in one run, so every handoff from then on carries both. baton keys runs on session
 * lineage specifically so this stays at one, and reports it if it ever is not.
 */
export function ownSessions(run: Run): Map<Tool, string[]> {
  const out = new Map<Tool, string[]>();
  for (const leg of run.legs) {
    if (leg.seededFrom) continue;
    out.set(leg.tool, [...(out.get(leg.tool) ?? []), leg.sessionId]);
  }
  return out;
}
