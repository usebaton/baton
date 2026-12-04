import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { type Raw, type Tool, clip } from '../model/event.js';
import { eachLine, sizeOf, tailLines } from '../store/paths.js';
import { Ambiguous, onPath, summarise } from './claude.js';
import { Cwd } from './cwd.js';
import { stripInjected } from './injected.js';
import { type Adapter, type ReadResult, type Session, isCarried, isHandoffText } from './types.js';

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

  async carriedDoc(session: Session): Promise<string | null> {
    let found: string | null = null;
    let seen = 0;
    await eachLine(session.path, 0, (line) => {
      if (found || seen++ > 80) return;
      try {
        const l = JSON.parse(line) as Line;
        if (l.type !== 'response_item') return;
        const pl = l.payload;
        if (pl?.type !== 'message' || pl.role !== 'user') return;
        const text = textOf(pl.content);
        if (text.trim()) found = isCarried(text) ? text : null;
      } catch {
        /* keep looking */
      }
    }).catch(() => 0);
    return found;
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

  /** Codex renders from its own storage, so the document has to arrive as a prompt. */
  readonly deliversByPrompt = true;

  /**
   * Codex does not take delivery by having a session written for it.
   *
   * This was built twice over and neither version worked. A synthesized rollout passes
   * every structural check available — session_meta with all sixteen fields inherited
   * from a real session, response_item records for the model, event_msg/item_completed
   * records for the view, task_started/task_complete boundaries so the SQLite projection
   * builds `thread_turns` — and `codex resume` still opens an empty window. Each layer
   * moved a measurement in that projection database and none of them fixed the window,
   * so there is at least one more layer, and guessing at it is a bet on undocumented
   * storage that any version bump can void.
   *
   * `carryCommand` is the supported way in: Codex's own CLI takes the document as a
   * prompt, and then writes the rollout, the projection, the catalog and whatever else
   * exists, correctly by construction.
   */
  async append(): Promise<{ from: number; to: number }> {
    throw new Error('codex takes a handoff as a prompt; use carryCommand');
  }

  async create(): Promise<Session> {
    throw new Error('codex takes a handoff as a prompt; use carryCommand');
  }

  resumeCommand(session: Session): { bin: string; args: string[] } {
    return { bin: 'codex', args: ['resume', session.sessionId] };
  }

  /**
   * The command that carries `doc` into `session`, or a new session when null.
   *
   * The document goes in argv: it is capped at 24,000 characters against a megabyte of
   * ARG_MAX, and a prompt on stdin is consumed as the whole input rather than as the
   * first turn of an interactive session.
   */
  carryCommand(session: Session | null, doc: string): { bin: string; args: string[] } {
    return session ? { bin: 'codex', args: ['resume', session.sessionId, doc] } : { bin: 'codex', args: [doc] };
  }

  askCommand(session: Session): { bin: string; args: string[] } {
    // `codex exec resume` is the non-interactive form; `-` as the prompt means stdin.
    return { bin: 'codex', args: ['exec', 'resume', session.sessionId, '--skip-git-repo-check', '-'] };
  }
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
      if (text && !isHandoffText(text)) return summarise(text);
    }
    if ((await sizeOf(file)) <= budget) break;
  }
  return undefined;
}
