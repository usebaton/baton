import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { type Event, type Raw, type Tool, clip } from '../model/event.js';
import {
  FILE_MODE,
  appendPrivate,
  atomicWrite,
  eachLine,
  exists,
  mkdirPrivate,
  sizeOf,
  tailLines,
} from '../store/paths.js';
import { Ambiguous, onPath, summarise } from './claude.js';
import { Cwd } from './cwd.js';
import { stripInjected } from './injected.js';
import { type Adapter, MARK, type ReadResult, type Session, type WriteContext, isCarried } from './types.js';

/**
 * Codex keeps one rollout per session at
 * `~/.codex/sessions/YYYY/MM/DD/rollout-<timestamp>-<uuid>.jsonl`.
 *
 * The working directory is not in the path — it is inside the file, on the `session_meta`
 * record. So finding the sessions for a directory means reading the head of each rollout,
 * newest first, which is why listing takes a bound.
 */
const META = 'session_meta';

interface Line {
  type?: string;
  ordinal?: number;
  timestamp?: string;
  payload?: {
    type?: string;
    // session_meta
    id?: string;
    session_id?: string;
    cwd?: string;
    cli_version?: string;
    originator?: string;
    source?: string;
    // message
    role?: string;
    content?: { type?: string; text?: string }[];
    // custom_tool_call / output
    call_id?: string;
    name?: string;
    input?: string;
    output?: string;
    status?: string;
    /** session_meta carries fields baton does not model but must carry forward. */
    [key: string]: unknown;
  };
}

function textOf(blocks: { type?: string; text?: string }[] | undefined): string {
  return (blocks ?? [])
    .map((b) => b?.text ?? '')
    .filter(Boolean)
    .join('\n');
}

export class CodexAdapter implements Adapter {
  readonly tool: Tool = 'codex';
  private readonly home: string;

  constructor(opts: { home?: string } = {}) {
    this.home = opts.home ?? process.env.CODEX_HOME ?? path.join(homedir(), '.codex');
  }

  async available(): Promise<boolean> {
    return onPath('codex');
  }

  /** Every rollout file, newest first by name, which for this layout is newest by time. */
  private async rollouts(): Promise<string[]> {
    const root = path.join(this.home, 'sessions');
    const out: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      const items = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
      // Descend newest-named first so a bounded scan sees recent sessions.
      for (const item of items.sort((a, b) => b.name.localeCompare(a.name))) {
        const full = path.join(dir, item.name);
        if (item.isDirectory()) await walk(full);
        else if (item.name.startsWith('rollout-') && item.name.endsWith('.jsonl')) out.push(full);
      }
    };
    await walk(root);
    return out;
  }

  async list(cwd: string, limit = 40): Promise<Session[]> {
    const out: Session[] = [];
    // Bounded by files examined, not by files matched: a home with thousands of rollouts
    // in other repositories must not turn `baton` into a full scan of all of them.
    let looked = 0;
    const match = await Cwd.of(cwd);
    for (const file of await this.rollouts()) {
      if (out.length >= limit || looked++ > 600) break;
      const s = await this.describe(file, cwd, match);
      if (s) out.push(s);
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** A session by its id, or by any prefix of it that names exactly one. */
  async find(cwd: string, sessionId: string): Promise<Session | null> {
    const match = await Cwd.of(cwd);
    const found: Session[] = [];
    for (const file of await this.rollouts()) {
      // Anchored at the id, not anywhere in the path: a rollout's filename starts with a
      // timestamp, and an unanchored match can hit that instead.
      if (!path.basename(file).includes(`-${sessionId}`)) continue;
      const s = await this.describe(file, cwd, match);
      if (s?.sessionId.startsWith(sessionId)) found.push(s);
    }
    if (found.length > 1)
      throw new Ambiguous(
        sessionId,
        found.map((s) => s.sessionId),
      );
    return found[0] ?? null;
  }

  private async describe(file: string, cwd: string, known?: Cwd): Promise<Session | null> {
    const st = await fs.stat(file).catch(() => null);
    if (!st?.isFile() || st.size === 0) return null;
    const meta = await head(file);
    const match = known ?? (await Cwd.of(cwd));
    if (!meta?.payload || !(await match.matches(meta.payload.cwd))) return null;
    const id = meta.payload.session_id ?? meta.payload.id;
    if (!id) return null;
    const preview = await latestTurn(file);
    return {
      tool: 'codex',
      sessionId: id,
      path: file,
      startedAt: meta.timestamp ?? st.birthtime.toISOString(),
      updatedAt: st.mtime.toISOString(),
      size: st.size,
      ...(preview === undefined ? {} : { preview }),
    };
  }

  async read(session: Session, from: number, visit: (r: Raw) => void | Promise<void>): Promise<ReadResult> {
    const offset = await eachLine(session.path, from, async (line) => {
      let l: Line;
      try {
        l = JSON.parse(line) as Line;
      } catch {
        return;
      }
      // event_msg records restate what the response_item records already say — the same
      // assistant message arrives as both. Importing event_msg too doubles every turn.
      if (l.type !== 'response_item') return;
      const p = l.payload;
      if (!p) return;
      const at = l.timestamp ?? new Date().toISOString();

      switch (p.type) {
        case 'message': {
          const text = textOf(p.content);
          if (!text.trim()) return;
          // `developer` is Codex's own instruction channel: its system prompt, environment
          // block and tool descriptions. 66 of them in the local corpus. Handing those to
          // Claude presents another tool's configuration as something you asked for.
          if (p.role === 'developer') return;
          if (p.role === 'assistant') {
            await visit({ kind: 'agent', text, at });
            return;
          }
          if (isCarried(text)) return;
          // Codex injects AGENTS.md and an environment block as a `user` turn. Measured
          // on a real session: 1,938 characters of project instructions arriving as
          // something you said, which then became the run's title and would have been
          // handed to the other tool as the task.
          const own = stripInjected(text);
          if (own) await visit({ kind: 'user', text: own, at });
          return;
        }
        case 'custom_tool_call': {
          const { text, dropped } = clip(p.input ?? '');
          await visit({
            kind: 'call',
            callId: p.call_id ?? '',
            name: p.name ?? 'tool',
            input: text,
            ...(dropped === undefined ? {} : { dropped }),
            at,
          });
          return;
        }
        case 'custom_tool_call_output':
        case 'function_call_output': {
          const raw = p.output ?? '';
          const { text, dropped } = clip(raw);
          await visit({
            kind: 'result',
            callId: p.call_id ?? '',
            output: text,
            failed: /\bexit(?: code)?[: ]+[1-9]/i.test(raw.slice(0, 400)),
            ...(dropped === undefined ? {} : { dropped }),
            at,
          });
          return;
        }
        // `reasoning` carries an opaque `encrypted_content` and, in the local corpus, an
        // always-empty `summary`. There is nothing to normalize: it can only be carried
        // verbatim, which is what appending to the rollout in place already does.
        default:
          return;
      }
    });
    // Codex has no compaction record in its rollout, so nothing to account for here.
    return { offset, dropped: 0 };
  }

  async append(session: Session, doc: string, ctx: WriteContext): Promise<{ from: number; to: number }> {
    const last = await lastOrdinal(session.path);
    const turnContext = await this.inheritedTurnContext();
    const line = turnRecords(
      session.sessionId,
      last + 1,
      [{ text: marked(doc), role: 'user' }],
      turnContext ? { ...turnContext, cwd: ctx.cwd } : null,
    )
      .map((r) => `${JSON.stringify(r)}\n`)
      .join('');
    const st = await fs.stat(session.path);
    await appendPrivate(session.path, line);
    return { from: st.size, to: st.size + Buffer.byteLength(line, 'utf8') };
  }

  /**
   * The environment half of `session_meta`, copied from the newest rollout Codex wrote
   * itself.
   *
   * Inherited rather than hardcoded. A synthesized rollout that omits `model_provider`
   * loads and then refuses on the first turn with `Model provider unavailable — this
   * chat uses model provider "", which is no longer configured`; hardcoding `"openai"`
   * fixes that one case and still gets the account id, the CLI version, the originator
   * and the history mode wrong, and goes stale the next time Codex adds a field.
   * Copying whatever the user's own Codex last wrote is right by construction.
   *
   * Everything here is Codex's own configuration from this machine. The per-session
   * fields — id, cwd, timestamp, workspace roots — are set fresh by the caller.
   */
  private async inheritedMeta(): Promise<Record<string, unknown>> {
    const CARRY = [
      'model_provider',
      'cli_version',
      'originator',
      'source',
      'thread_source',
      'history_mode',
      'account_scoped',
      'creator_account_id',
      'creator_user_id',
      'base_instructions',
    ];
    for (const file of await this.rollouts()) {
      const meta = await head(file);
      const p = meta?.payload as Record<string, unknown> | undefined;
      // Skip rollouts baton wrote: inheriting from one of those propagates whatever was
      // wrong with the first one forever.
      if (!p || p.originator === 'baton' || typeof p.model_provider !== 'string') continue;
      return Object.fromEntries(CARRY.filter((k) => p[k] !== undefined).map((k) => [k, p[k]]));
    }
    // Nothing of Codex's to copy — a machine where it has never run, or only under
    // baton. These are the observed defaults.
    return { model_provider: 'openai', originator: 'codex-tui', source: 'cli', thread_source: 'user' };
  }

  /**
   * A `turn_context` from the newest rollout Codex wrote, for its configuration half.
   *
   * Nineteen fields of model, sandbox policy, permission profile, approval rules and
   * collaboration settings. Synthesizing those is guesswork that goes stale; copying the
   * last real one means a resumed session is configured the way the user's Codex is.
   */
  private async inheritedTurnContext(): Promise<Record<string, unknown> | null> {
    for (const file of await this.rollouts()) {
      let found: Record<string, unknown> | null = null;
      await eachLine(file, 0, (line) => {
        if (found) return;
        try {
          const l = JSON.parse(line) as Line;
          if (l.type === 'turn_context' && l.payload) found = l.payload as Record<string, unknown>;
        } catch {
          /* keep looking */
        }
      }).catch(() => 0);
      if (found) return found;
    }
    return null;
  }

  async create(doc: string, tail: readonly Event[], ctx: WriteContext): Promise<Session> {
    const now = new Date();
    const sessionId = randomUUID();
    const dir = path.join(
      this.home,
      'sessions',
      String(now.getUTCFullYear()),
      String(now.getUTCMonth() + 1).padStart(2, '0'),
      String(now.getUTCDate()).padStart(2, '0'),
    );
    await mkdirPrivate(dir, this.home);
    const stamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const file = path.join(dir, `rollout-${stamp}-${sessionId}.jsonl`);

    const lines: string[] = [
      `${JSON.stringify({
        type: META,
        ordinal: 0,
        timestamp: now.toISOString(),
        payload: {
          ...(await this.inheritedMeta()),
          id: sessionId,
          session_id: sessionId,
          timestamp: now.toISOString(),
          cwd: ctx.cwd,
          runtime_workspace_roots: [ctx.cwd],
        },
      })}\n`,
    ];
    // One turn for the handoff, then a turn per exchange of the tail. The interface
    // groups by turn, so this is also how it reads on screen.
    const turnContext = await this.inheritedTurnContext();
    const withCwd = turnContext ? { ...turnContext, cwd: ctx.cwd } : null;
    const turns: { text: string; role: 'user' | 'assistant' }[][] = [[{ text: marked(doc), role: 'user' }]];
    for (const e of tail) {
      if (e.kind === 'user') turns.push([{ text: e.text, role: 'user' }]);
      else if (e.kind === 'agent') {
        const open = turns.at(-1);
        if (open && !open.some((m) => m.role === 'assistant')) open.push({ text: e.text, role: 'assistant' });
        else turns.push([{ text: e.text, role: 'assistant' }]);
      }
    }
    let ordinal = 1;
    for (const messages of turns) {
      const recs = turnRecords(sessionId, ordinal, messages, withCwd);
      ordinal += recs.length;
      for (const r of recs) lines.push(`${JSON.stringify(r)}\n`);
    }

    await atomicWrite(file, lines.join(''), FILE_MODE);
    const st = await fs.stat(file);
    return {
      tool: 'codex',
      sessionId,
      path: file,
      startedAt: now.toISOString(),
      updatedAt: st.mtime.toISOString(),
      size: st.size,
    };
  }

  resumeCommand(session: Session): { bin: string; args: string[] } {
    return { bin: 'codex', args: ['resume', session.sessionId] };
  }

  askCommand(session: Session): { bin: string; args: string[] } {
    // `codex exec resume` is the non-interactive form; `-` as the prompt means stdin.
    return { bin: 'codex', args: ['exec', 'resume', session.sessionId, '--skip-git-repo-check', '-'] };
  }
}

/**
 * One turn, in all the records Codex writes for one.
 *
 * The interface renders the conversation grouped by *turn*, not by message. Codex builds
 * `thread_items` and `thread_turns` in its SQLite history by projecting the rollout, and
 * a session whose items have no turn to belong to draws as an empty window — which is
 * exactly what happened. Verified in the projection: six items landed from baton's
 * rollout and `thread_turns` had zero rows.
 *
 * So a turn is `task_started`, the turn's configuration, the messages, and
 * `task_complete`. Note the units differ between them on purpose, because they do in the
 * real records: task timestamps are seconds, item timestamps are milliseconds.
 */
function turnRecords(
  sessionId: string,
  startOrdinal: number,
  messages: { text: string; role: 'user' | 'assistant' }[],
  turnContext: Record<string, unknown> | null,
): unknown[] {
  const turnId = randomUUID();
  const at = new Date();
  const iso = at.toISOString();
  const secs = Math.floor(at.getTime() / 1000);
  const out: unknown[] = [];
  let ordinal = startOrdinal;
  const add = (r: Record<string, unknown>) => {
    out.push({ ...r, ordinal: ordinal++ });
  };

  add({
    type: 'event_msg',
    timestamp: iso,
    payload: {
      type: 'task_started',
      turn_attribution: { turn_id: turnId, turn_trigger: 'user' },
      turn_id: turnId,
      root_turn_id: turnId,
      started_at: secs,
      collaboration_mode_kind: 'default',
    },
  });
  if (turnContext) {
    add({ type: 'turn_context', timestamp: iso, payload: { ...turnContext, turn_id: turnId, root_turn_id: turnId } });
  }
  for (const m of messages) {
    for (const r of messagePair(m.text, 0, sessionId, m.role)) add(r as Record<string, unknown>);
  }
  add({
    type: 'event_msg',
    timestamp: iso,
    payload: {
      type: 'task_complete',
      turn_id: turnId,
      root_turn_id: turnId,
      last_agent_message: messages.findLast((m) => m.role === 'assistant')?.text ?? '',
      started_at: secs,
      completed_at: secs,
      duration_ms: 0,
    },
  });
  return out;
}

/**
 * The pair of records a message needs: one the model reads, one the interface draws.
 *
 * A Codex rollout carries each turn twice. `response_item` is what goes back to the API,
 * and `event_msg / item_completed` is what the TUI replays to put the conversation on
 * screen. Writing only the first produces a session where the model has the handoff and
 * you see an empty window — which is exactly what happened: `codex exec resume` answered
 * from the carried document correctly while `codex resume` showed nothing at all.
 *
 * Reading is the opposite: event_msg is skipped, because taking both would count every
 * turn twice. The asymmetry is the point — one is the content, the other is a view of it.
 */
function messagePair(text: string, ordinal: number, sessionId: string, role: 'user' | 'assistant' = 'user') {
  const at = new Date().toISOString();
  const ms = Date.parse(at);
  return [
    messageLine(text, ordinal, role),
    {
      type: 'event_msg',
      timestamp: at,
      payload: {
        type: 'item_completed',
        thread_id: sessionId,
        turn_id: randomUUID(),
        started_at_ms: ms,
        completed_at_ms: ms,
        item:
          role === 'user'
            ? {
                type: 'UserMessage',
                id: randomUUID(),
                client_id: randomUUID(),
                content: [{ type: 'text', text, text_elements: [] }],
              }
            : {
                type: 'AgentMessage',
                id: `msg_${randomUUID().replace(/-/g, '')}`,
                content: [{ type: 'Text', text }],
                phase: 'final_answer',
              },
      },
    },
  ];
}

/**
 * A message record, with no `id`.
 *
 * Every message in a rollout Codex wrote itself carries one, which makes it look
 * required. It is not: those ids were issued by the API and written down afterwards.
 * Fabricating one makes Codex replay it as a user-supplied input item id, and the API
 * rejects the whole request:
 *
 *   400 unsupported_parameter — "This request does not support user-supplied input
 *   item IDs." (param: input)
 *
 * Which means the session loads, shows the right workdir and the right session id, and
 * then fails on the first turn. Found by resuming a baton-written rollout for real;
 * nothing short of that would have caught it.
 */
function messageLine(text: string, ordinal: number, role: 'user' | 'assistant' = 'user') {
  return {
    type: 'response_item',
    ordinal,
    timestamp: new Date().toISOString(),
    payload: {
      type: 'message',
      role,
      content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
    },
  };
}

function marked(doc: string): string {
  return isCarried(doc) ? doc : `${MARK}\n${doc}`;
}

/** The session_meta record, which is where Codex records the working directory. */
async function head(file: string): Promise<Line | null> {
  let found: Line | null = null;
  let seen = 0;
  await eachLine(file, 0, (line) => {
    if (found || seen++ > 20) return;
    try {
      const l = JSON.parse(line) as Line;
      if (l.type === META && l.payload?.cwd) found = l;
    } catch {
      /* keep looking */
    }
  }).catch(() => 0);
  return found;
}

/** The last thing you typed, walked back from the end of the rollout. */
async function latestTurn(file: string): Promise<string | undefined> {
  for (const budget of [64 << 10, 1 << 20, 16 << 20]) {
    for (const line of [...(await tailLines(file, 4000, budget))].reverse()) {
      let l: Line;
      try {
        l = JSON.parse(line) as Line;
      } catch {
        continue;
      }
      // response_item only: the event_msg copy of the same message would do as well and
      // reading both is how every turn ends up counted twice elsewhere.
      if (l.type !== 'response_item') continue;
      const p = l.payload;
      if (p?.type !== 'message' || p.role !== 'user') continue;
      const text = stripInjected(textOf(p.content));
      if (text && !isCarried(text)) return summarise(text);
    }
    if ((await sizeOf(file)) <= budget) break;
  }
  return undefined;
}

/**
 * The highest `ordinal` in the rollout, so an appended record continues the sequence.
 *
 * Restarting at 0 or omitting it leaves two records claiming the same position, and the
 * ordering of a resumed session is then whatever the reader happens to do with a tie.
 */
async function lastOrdinal(file: string): Promise<number> {
  if (!(await exists(file))) return 0;
  let best = 0;
  for (const line of await tailLines(file, 60, 1 << 20)) {
    try {
      const l = JSON.parse(line) as Line;
      if (typeof l.ordinal === 'number') best = Math.max(best, l.ordinal);
    } catch {
      /* fragment */
    }
  }
  return best;
}
