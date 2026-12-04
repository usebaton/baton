import { createHash } from 'node:crypto';
import { ClaudeAdapter, summarise } from './adapters/claude.js';
import { CodexAdapter } from './adapters/codex.js';
import { isLive, liveSession } from './adapters/live.js';
import { type Adapter, MARK, type Session, isHandoffText } from './adapters/types.js';
import { collectChecks } from './handoff/checks.js';
import { type Git, gitInfo } from './handoff/git.js';
import { isHandoffAnswer } from './ledger/ask.js';
import { derive, editedFiles, latestCompaction } from './ledger/derive.js';
import { DOC_MAX, TAIL_TURNS, renderDoc, renderTranscript } from './ledger/render.js';
import type { Event, Raw, Tool } from './model/event.js';
import { type LedgerEntry, live as liveEntries } from './model/ledger.js';
import { type Leg, type Run, legFor, ownSessions } from './model/run.js';
import { runKey } from './redact/key.js';
import { type Policy, loadPolicy } from './redact/policy.js';
import { appendReceipt } from './redact/receipt.js';
import { type Hit, type Redactor, passthrough, redactorFor } from './redact/redact.js';
import { Store } from './store/store.js';

export interface Context {
  cwd: string;
  store: Store;
  adapters: Record<Tool, Adapter>;
  policy: Policy;
}

export function defaultContext(cwd = process.cwd()): Context {
  return {
    cwd,
    store: new Store(),
    adapters: { claude: new ClaudeAdapter(), codex: new CodexAdapter() },
    policy: loadPolicy(),
  };
}

export const TOOLS: readonly Tool[] = ['claude', 'codex'];

// ------------------------------------------------------------------ survey

export interface Row {
  session: Session;
  /** The run this session belongs to, or null if baton has never seen it. */
  run: Run | null;
  /** The most recently touched session across both tools: what a bare command acts on. */
  active: boolean;
}

/**
 * Every session either tool has for this directory, with the run each belongs to.
 *
 * Session-level rather than directory-level because several terminals in one repository is
 * how the work actually happens. A directory-level view has to pick one of them and is
 * wrong for every other terminal you have open.
 */
/**
 * The sessions here, as a list you can copy one line out of.
 *
 * Printed whole and one per line, capped. A single line of fifteen full uuids is
 * technically the same information and unreadable — which is how the first attempt at
 * "print the id whole" came out.
 */
export function nameSessions(
  rows: readonly { session: { tool: Tool; sessionId: string; updatedAt: string } }[],
): string {
  const newest = [...rows].sort((a, b) => b.session.updatedAt.localeCompare(a.session.updatedAt));
  const lines = newest.slice(0, 3).map((r) => `  ${r.session.tool.padEnd(6)}  ${r.session.sessionId}`);
  const rest = newest.length - lines.length;
  if (rest > 0) lines.push(`  …and ${rest} more — see \`baton ls\``);
  return lines.join('\n');
}

export async function survey(ctx: Context): Promise<Row[]> {
  // Adopt first, so the listing can group a session a prompt handoff produced with the
  // task it belongs to. This is the one mutation a listing performs, and it only ever
  // attaches a session baton itself caused to exist — showing those as unrelated is the
  // confusion the grouping was added to remove.
  for (const run of await ctx.store.forCwd(ctx.cwd)) {
    if (run.pending.length > 0) await adoptPending(ctx, run.id);
  }

  const sessions: Session[] = [];
  for (const tool of TOOLS) sessions.push(...(await ctx.adapters[tool].list(ctx.cwd)));
  sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  const rows: Row[] = [];
  for (const [i, session] of sessions.entries()) {
    rows.push({ session, run: await ctx.store.forSession(ctx.cwd, session.tool, session.sessionId), active: i === 0 });
  }
  return rows;
}

/** The session a bare command acts on: the one named, else the one most recently touched. */
export async function pick(ctx: Context, want?: { tool?: Tool; session?: string }): Promise<Session | null> {
  if (want?.session) {
    for (const tool of want.tool ? [want.tool] : TOOLS) {
      const s = await ctx.adapters[tool].find(ctx.cwd, want.session);
      if (s) return s;
    }
    // Name what is here. The id was almost certainly copied out of `baton status`, so
    // either it is for another directory or it has a typo, and both are one glance away
    // from being obvious once the actual ids are on screen.
    const here = await survey(ctx);
    throw new Error(
      here.length === 0
        ? `no session ${want.session} in ${ctx.cwd}, which has no sessions at all`
        : `no session ${want.session} in ${ctx.cwd}. Sessions here, newest first:\n${nameSessions(here)}`,
    );
  }
  const rows = await survey(ctx);
  const of = want?.tool ? rows.filter((r) => r.session.tool === want.tool) : rows;
  return of[0]?.session ?? null;
}

// ------------------------------------------------------------------ import

export interface SyncResult {
  run: Run;
  session: Session;
  /** Events added by this import. */
  added: number;
  /** Whether the run was created by this call. */
  created: boolean;
  redacted: Hit[];
  /** Tools whose sessions this run holds more than one of. */
  mixed: { tool: Tool; sessions: number }[];
}

async function redactorFor_(ctx: Context, run: Run): Promise<Redactor> {
  if (!ctx.policy.enabled) return passthrough();
  return redactorFor(await runKey(ctx.store.dir(run.id), ctx.store.root), ctx.policy);
}

/**
 * Bring a session's run up to date.
 *
 * Only this session and the legs the run already tracks are read. Another session's newest
 * turns belong to whatever run *it* is part of, and pulling them in is the merge this
 * whole design exists to prevent.
 */
export async function sync(ctx: Context, want?: { tool?: Tool; session?: string }): Promise<SyncResult | null> {
  const session = await pick(ctx, want);
  if (!session) return null;

  let run = await ctx.store.forSession(ctx.cwd, session.tool, session.sessionId);
  const created = run === null;
  if (!run) run = await ctx.store.create(ctx.cwd, await titleFor(ctx, session));

  // Before importing, see whether a prompt handoff has produced its session yet.
  if (run.pending.length > 0) {
    await adoptPending(ctx, run.id);
    run = (await ctx.store.load(run.id)) ?? run;
  }

  const out = await ctx.store.withRun(run.id, async (r) => {
    const redactor = await redactorFor_(ctx, r);
    let added = 0;
    const dropped: number[] = [];

    for (const target of legsToRead(r, session)) {
      const adapter = ctx.adapters[target.tool];
      const found = target.leg ? await adapter.find(ctx.cwd, target.leg.sessionId) : session;
      if (!found) continue;

      const batch: Raw[] = [];
      const flush = async () => {
        if (batch.length === 0) return;
        await ctx.store.appendEvents(r, legId(found), batch.splice(0));
      };
      const { offset, dropped: lost } = await adapter.read(found, target.leg?.importedTo ?? 0, async (raw) => {
        // The answer to baton's own questionnaire, which arrives as a turn of the agent's
        // and cannot carry a sentinel because baton did not write it. A byte offset
        // covers it once; a re-import starts at zero and would take every past answer in
        // as conversation. Recognising it by shape is the only thing that holds.
        if (raw.kind === 'agent' && isHandoffAnswer(raw.text)) return;
        const { out: clean } = redactor.event(raw);
        batch.push(clean);
        added++;
        // Bounded memory on a first import of a very large session.
        if (batch.length >= 500) await flush();
      });
      await flush();
      dropped.push(lost);

      if (target.leg) {
        target.leg.importedTo = offset;
        target.leg.path = found.path;
      } else {
        r.legs.push({
          tool: found.tool,
          sessionId: found.sessionId,
          path: found.path,
          startedAt: found.startedAt,
          importedTo: offset,
          eventStart: r.committed.events - added,
        });
      }
    }

    // The receipt records what was removed from events already written, so it goes to the
    // store directly rather than waiting on anything else.
    await appendReceipt(ctx.store.dir(r.id), redactor.hits());
    await refreshFacts(ctx, r, Math.max(0, ...dropped));
    return { added, redacted: redactor.hits() };
  });

  const fresh = (await ctx.store.load(run.id))!;
  return {
    run: fresh,
    session,
    added: out.added,
    created,
    redacted: out.redacted,
    mixed: [...ownSessions(fresh).entries()]
      .filter(([, ids]) => ids.length > 1)
      .map(([tool, ids]) => ({ tool, sessions: ids.length })),
  };
}

function shaOf(text: string): string {
  return createHash('sha1').update(text).digest('hex');
}

/**
 * Attach the session a prompt handoff produced, once the tool has made it.
 *
 * The tool records the handoff document as the first thing you said, so a session of
 * that tool whose opening turn hashes to the one baton sent is the session this handoff
 * produced. Matched by hash rather than by id, because baton never learns the id — the
 * tool chooses it — and by the opening turn rather than by timing, because two handoffs
 * minutes apart would be indistinguishable otherwise.
 */
export async function adoptPending(ctx: Context, runId: string): Promise<Tool[]> {
  const adopted: Tool[] = [];
  await ctx.store.withRun(runId, async (run) => {
    for (const want of [...run.pending]) {
      const adapter = ctx.adapters[want.tool];
      for (const s of await adapter.list(ctx.cwd)) {
        if (run.legs.some((l) => l.tool === s.tool && l.sessionId === s.sessionId)) continue;
        if (s.updatedAt < want.at) continue;
        const opened = await adapter.carriedDoc(s);
        if (opened === null || shaOf(opened) !== want.docSha) continue;
        run.legs.push({
          tool: s.tool,
          sessionId: s.sessionId,
          path: s.path,
          startedAt: s.startedAt,
          importedTo: 0,
          eventStart: run.committed.events,
          seededFrom: { tool: want.tool, sessionId: s.sessionId },
        });
        run.pending = run.pending.filter((x) => x !== want);
        adopted.push(want.tool);
        break;
      }
    }
  });
  return adopted;
}

function legId(s: Session): string {
  return `${s.tool}:${s.sessionId}`;
}

/** The session in hand, plus every leg the run already tracks. Nothing else. */
function legsToRead(run: Run, session: Session): { tool: Tool; leg?: Leg }[] {
  const known = run.legs.find((l) => l.tool === session.tool && l.sessionId === session.sessionId);
  const out: { tool: Tool; leg?: Leg }[] = known ? [{ tool: session.tool, leg: known }] : [{ tool: session.tool }];
  for (const leg of run.legs) {
    if (leg === known) continue;
    out.push({ tool: leg.tool, leg });
  }
  return out;
}

/**
 * A run's title: the most recent thing you typed in the session it started from.
 *
 * The first turn was wrong for the same reason it was wrong as a session preview, and
 * worse here because a title persists: a 154 MB session opened by asking for work logs
 * from GitHub commits, and that sentence then labelled the run for the rest of its life.
 *
 * `session.preview` is already the latest turn, read from the end of the file, so this
 * costs nothing. Once the outgoing tool has been asked what the task is, the `goal`
 * ledger entry is better still and `titleOf` prefers it.
 */
async function titleFor(ctx: Context, session: Session): Promise<string> {
  const latest = session.preview?.trim();
  if (latest) return latest.slice(0, 96);
  return `work in ${ctx.cwd.split('/').pop() ?? 'this directory'}`;
}

/**
 * What to call a run on screen: its goal if an agent has stated one, else the turn it
 * was named after. The goal is the only one of the two that is about the task rather
 * than about whatever was being said when baton first saw the session.
 */
export function titleOf(run: Run, entries: readonly LedgerEntry[]): string | null {
  const goal = liveEntries(entries).find((e) => e.kind === 'goal');
  for (const candidate of [goal?.text, run.title]) {
    const t = candidate?.replace(/\s+/g, ' ').trim();
    // A title taken from a handoff document is wrong and persisted, so it has to be
    // rejected at the point of display rather than only at the point of creation.
    if (t && !isHandoffText(t)) return summarise(t, 64);
  }
  return null;
}

/** Re-derive the facts in the ledger: git state, files in play, the last test run. */
async function refreshFacts(ctx: Context, run: Run, dropped: number): Promise<void> {
  const events = await ctx.store.tailEvents(run, 4000, 8 << 20);
  const git = await gitInfo(ctx.cwd);
  const { latestTest } = await import('./handoff/checks.js');
  const facts = {
    git,
    test: latestTest(events),
    dropped,
    heldEvents: run.committed.events,
  };
  await ctx.store.appendLedger(run, derive(facts, editedFiles(events)));
}

/**
 * The session being handed *away from*: the run's most recently used leg that is not the
 * target tool's.
 *
 * Not "the newest session in the directory", which is what this used to be. Those differ
 * in the one case that matters most. Handing back from Codex, the newest session in the
 * directory is the live Claude one — it is being appended to constantly — so the outgoing
 * tool was read as Claude, the target was Claude, and the interrogation was skipped as a
 * same-tool handoff. The result: handing back from Codex never asked Codex anything,
 * which is exactly the direction where its answers are the only source of them.
 *
 * It also decides what the document says it is carrying. With the wrong answer the
 * heading read "What the other tool summarised" instead of naming Codex.
 */
export async function outgoing(ctx: Context, run: Run, to: Tool): Promise<Session | null> {
  const found: Session[] = [];
  for (const leg of run.legs) {
    if (leg.tool === to) continue;
    const s = await ctx.adapters[leg.tool].find(ctx.cwd, leg.sessionId);
    if (s) found.push(s);
  }
  return found.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0] ?? null;
}

/**
 * Advance a leg past bytes baton itself caused the tool to write.
 *
 * The interrogation sends a prompt into the session being left, and that tool records it
 * — and the answer to it — as ordinary turns of the conversation. Imported, the handoff
 * questionnaire becomes something you said and the JSON answer becomes something the
 * agent said. Measured: the next run's title came out as "You are handing this task to a
 * different coding agent that cannot see th".
 *
 * The byte offset is exact, so this needs no heuristic about what the text looks like.
 * The sentinel on the carried document solves the same problem for the other direction,
 * where there is no offset to hold on to.
 */
export async function skipPast(ctx: Context, runId: string, session: Session): Promise<void> {
  const now = await ctx.adapters[session.tool].find(ctx.cwd, session.sessionId);
  if (!now) return;
  await ctx.store.withRun(runId, async (run) => {
    const leg = run.legs.find((l) => l.tool === session.tool && l.sessionId === session.sessionId);
    if (leg && now.size > leg.importedTo) leg.importedTo = now.size;
  });
}

/**
 * A run named by whatever the listing printed: a run id, or a session id, either in full
 * or as any prefix that is unambiguous.
 *
 * Both appear on screen — `run 3b5bf8d` as a heading and `claude 48d4c820` under it — so
 * both have to work. Requiring the user to know which kind of id they are holding is
 * asking them to understand baton's data model to read their own output.
 */
export async function runNamed(ctx: Context, id: string): Promise<Run | null> {
  const byRun = await ctx.store.resolve(id);
  if (byRun && byRun.cwd === ctx.cwd) return byRun;
  for (const run of await ctx.store.forCwd(ctx.cwd)) {
    if (run.legs.some((l) => l.sessionId.startsWith(id))) return run;
  }
  // A session baton has not imported yet, which is what most rows in the listing are.
  // Without this, naming one of them failed — and the error said "or name a session id"
  // to someone who had just done exactly that. Importing it here is the same thing a
  // bare `baton show` does for the newest session; there is no reason the spelling with
  // an id in it should be the one that refuses.
  for (const row of await survey(ctx)) {
    if (!row.run && row.session.sessionId.startsWith(id)) {
      const synced = await sync(ctx, { session: row.session.sessionId });
      if (synced) return synced.run;
    }
  }
  return byRun;
}

// ------------------------------------------------------------------ handoff

export interface Handoff {
  run: Run;
  from: Session | null;
  /**
   * The session the document was written into, or null when the tool takes delivery by
   * being launched with it and so has not created one yet.
   */
  to: Session | null;
  /**
   * `continue` appended to a session the tool already had; `fresh` wrote a new one;
   * `prompt` wrote nothing and hands the document to the tool's own entry point.
   */
  mode: 'continue' | 'fresh' | 'prompt';
  /** What to run. For `prompt` this carries the document; otherwise it resumes. */
  resume: { bin: string; args: string[] };
  doc: string;
  /** Where the document was written, for a `prompt` handoff you want to run by hand. */
  docPath?: string;
  redacted: Hit[];
  transcript?: string;
}

export interface HandoffOptions {
  tool?: Tool;
  session?: string;
  /** Answers from the outgoing tool's own handoff turn, already parsed into entries. */
  answers?: readonly LedgerEntry[];
  /** Write a new session even though the tool already has one in this run. */
  fresh?: boolean;
  /** Write the whole conversation to a file and point at it from the document. */
  withTranscript?: boolean;
}

export class AlreadyThere extends Error {
  constructor(readonly session: Session) {
    super(`the active session here is already ${session.tool}`);
    this.name = 'AlreadyThere';
  }
}

/**
 * Refusing to append to the session this very process is running inside.
 *
 * Two writers on one JSONL do not produce an error. Every record stays individually
 * valid and the file stays parseable; what you get is one conversation that reads as
 * though two people were taking turns without noticing each other. `--fresh` is the
 * way to carry the task into that tool without touching the live file.
 */
export class SessionLive extends Error {
  constructor(readonly session: Session) {
    super(
      `${session.tool} session ${session.sessionId} is the one you are running in; appending to it would interleave two writers. Use --fresh to carry this task into a new ${session.tool} session instead.`,
    );
    this.name = 'SessionLive';
  }
}

export { isLive, liveSession };

export async function handTo(ctx: Context, to: Tool, opts: HandoffOptions = {}): Promise<Handoff> {
  const synced = await sync(ctx, {
    ...(opts.tool ? { tool: opts.tool } : {}),
    ...(opts.session ? { session: opts.session } : {}),
  });
  if (!synced) throw new Error(`no Claude Code or Codex session found for ${ctx.cwd}`);
  if (synced.session.tool === to && !opts.fresh) throw new AlreadyThere(synced.session);

  return ctx.store.withRun(synced.run.id, async (run) => {
    if (opts.answers?.length) await ctx.store.appendLedger(run, opts.answers);

    const redactor = await redactorFor_(ctx, run);
    const entries: LedgerEntry[] = await ctx.store.readLedger(run);
    const tail = await ctx.store.tailEvents(run, TAIL_TURNS * 4, 1 << 20);
    const forFacts = await ctx.store.tailEvents(run, 4000, 8 << 20);
    const git: Git | null = await gitInfo(ctx.cwd);
    const checks = await collectChecks(ctx.cwd, forFacts, redactor);

    const transcript = opts.withTranscript
      ? await ctx.store.writeTranscript(run.id, renderTranscript(forFacts, run.title))
      : undefined;

    const existing = opts.fresh ? undefined : legFor(run, to);
    const target = existing ? await ctx.adapters[to].find(ctx.cwd, existing.sessionId) : null;
    // The one session baton must not write to is the one it is running inside. A tool
    // that takes delivery by prompt is exempt: it is not baton doing the writing.
    if (target && isLive(target) && !ctx.adapters[to].deliversByPrompt) throw new SessionLive(target);

    const away = await outgoing(ctx, run, to);
    const doc = renderDoc({
      run,
      to,
      from: away?.tool ?? null,
      entries,
      tail: tail.slice(-TAIL_TURNS * 2),
      checks,
      ...(latestCompaction(forFacts) === undefined ? {} : { compaction: latestCompaction(forFacts) }),
      continuing: target !== null,
      ...(transcript === undefined ? {} : { transcript }),
    });

    const ctxFor = { cwd: ctx.cwd, gitBranch: git?.branch };

    // A tool whose interface does not read its own session file takes the document as a
    // prompt instead. baton writes nothing into it and records no leg: the session does
    // not exist until the tool makes it, and the next import adopts it by the sentinel.
    if (ctx.adapters[to].deliversByPrompt) {
      // Marked, for the same reason a written document is: the tool records this as the
      // first thing you said, and without the sentinel the next import reads the whole
      // handoff back in as a turn of yours.
      const prompt = `${MARK}\n${doc}`;
      const docPath = await ctx.store.writeHandoff(run.id, to, prompt);
      // Remembered, so the session the tool eventually writes can be recognised as part
      // of this run. Without it the two halves of one task become two runs, and the
      // ledger stays behind in the one you walked away from.
      run.pending = [
        ...run.pending.filter((x) => x.tool !== to),
        { tool: to, at: new Date().toISOString(), docSha: shaOf(prompt) },
      ];
      await appendReceipt(ctx.store.dir(run.id), redactor.hits());
      return {
        run,
        from: away,
        to: null,
        mode: 'prompt' as const,
        resume: ctx.adapters[to].carryCommand(target, prompt),
        doc: prompt,
        docPath,
        redacted: redactor.hits(),
        ...(transcript === undefined ? {} : { transcript }),
      };
    }

    let session: Session;
    let mode: 'continue' | 'fresh';
    if (target) {
      const { to: end } = await ctx.adapters[to].append(target, doc, ctxFor);
      session = { ...target, size: end, updatedAt: new Date().toISOString() };
      mode = 'continue';
      // Everything up to here is already in the run; only later turns get imported.
      existing!.importedTo = end;
      existing!.path = target.path;
    } else {
      session = await ctx.adapters[to].create(doc, tail.slice(-6), ctxFor);
      mode = 'fresh';
      run.legs.push({
        tool: to,
        sessionId: session.sessionId,
        path: session.path,
        startedAt: session.startedAt,
        importedTo: session.size,
        eventStart: run.committed.events,
        seededFrom: { tool: synced.session.tool, sessionId: synced.session.sessionId },
      });
    }

    await appendReceipt(ctx.store.dir(run.id), redactor.hits());
    return {
      run,
      from: away,
      to: session,
      mode,
      resume: ctx.adapters[to].resumeCommand(session),
      doc,
      redacted: redactor.hits(),
      ...(transcript === undefined ? {} : { transcript }),
    };
  });
}

/** Every event of a run, for `baton log`. Bounded by a byte budget, newest-biased. */
export async function recent(ctx: Context, run: Run, n: number): Promise<Event[]> {
  return ctx.store.tailEvents(run, n, 8 << 20);
}

export { DOC_MAX };
