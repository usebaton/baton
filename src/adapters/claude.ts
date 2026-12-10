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
import { Cwd } from './cwd.js';
import { stripInjected } from './injected.js';
import {
  type Adapter,
  MARK,
  type ReadResult,
  type Session,
  type WriteContext,
  isCarried,
  isHandoffText,
} from './types.js';

/**
 * Claude Code keeps one JSONL file per session under a directory named after the working
 * directory, with every character outside [A-Za-z0-9] replaced by a dash. Verified against
 * ten real project directories on this machine: ten out of ten.
 *
 * That encoding is lossy — `/a/b-c` and `/a/b/c` both land in `-a-b-c` — so a file found
 * by directory is only a candidate. Its own `cwd` field is checked before it is believed.
 */
export function encodeCwd(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

/** Tools whose input names the file they change, so file changes need no guessing. */
const EDITORS: Record<string, 'add' | 'update' | 'delete'> = {
  Write: 'add',
  Edit: 'update',
  MultiEdit: 'update',
  NotebookEdit: 'update',
};

interface Record_ {
  type?: string;
  subtype?: string;
  uuid?: string;
  parentUuid?: string | null;
  sessionId?: string;
  cwd?: string;
  gitBranch?: string;
  version?: string;
  timestamp?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  isCompactSummary?: boolean;
  compactMetadata?: { preTokens?: number; postTokens?: number; cumulativeDroppedTokens?: number };
  message?: { role?: string; content?: unknown };
}

type Block = {
  type?: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
};

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => {
      const block = b as Block;
      if (typeof block === 'string') return block;
      if (block?.type === 'text') return block.text ?? '';
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

/** A tool_result's content is a string, or blocks, or a bare object. */
function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return textOf(content) || JSON.stringify(content);
  return content === undefined ? '' : JSON.stringify(content);
}

export class ClaudeAdapter implements Adapter {
  readonly tool: Tool = 'claude';
  private readonly home: string;

  constructor(opts: { configDir?: string } = {}) {
    this.home = opts.configDir ?? process.env.CLAUDE_CONFIG_DIR ?? path.join(homedir(), '.claude');
  }

  private dirFor(cwd: string): string {
    return path.join(this.home, 'projects', encodeCwd(cwd));
  }

  /** Every directory this cwd might have been recorded under, including via a symlink. */
  private async dirsFor(cwd: string): Promise<{ dirs: string[]; match: Cwd }> {
    const match = await Cwd.of(cwd);
    return { dirs: [...new Set(match.spellings.map((c) => this.dirFor(c)))], match };
  }

  async available(): Promise<boolean> {
    return onPath('claude');
  }

  async list(cwd: string, limit = 40): Promise<Session[]> {
    const { dirs, match } = await this.dirsFor(cwd);
    const named: { name: string; full: string }[] = [];
    for (const dir of dirs) {
      for (const name of await fs.readdir(dir).catch(() => [])) {
        if (name.endsWith('.jsonl')) named.push({ name, full: path.join(dir, name) });
      }
    }
    const stated = await Promise.all(
      named.map(async ({ name, full }) => {
        const st = await fs.stat(full).catch(() => null);
        return st?.isFile() ? { name, full, st } : null;
      }),
    );
    const live = stated.filter((s): s is NonNullable<typeof s> => s !== null && s.st.size > 0);
    live.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);

    const out: Session[] = [];
    for (const { name, full, st } of live) {
      if (out.length >= limit) break;
      const { record } = await readHead(full);
      // The directory name is ambiguous by construction; the record is not.
      if (!record || !(await match.matches(record.cwd))) continue;
      const preview = await latestTurn(full);
      out.push({
        tool: 'claude',
        sessionId: name.slice(0, -'.jsonl'.length),
        path: full,
        startedAt: record.timestamp ?? st.birthtime.toISOString(),
        updatedAt: st.mtime.toISOString(),
        size: st.size,
        ...(preview === undefined ? {} : { preview }),
      });
    }
    return out;
  }

  /**
   * A session by its id, or by any prefix of it that names exactly one.
   *
   * Prefixes are not a convenience. The listing prints eight characters and then tells
   * you to run `baton -s <id> …`, so requiring the full uuid means the output cannot be
   * pasted into the command the same output just suggested. Codex happened to work
   * because its lookup matched substrings; Claude built a filename and looked for
   * `48d4c820.jsonl`, which does not exist.
   */
  async find(cwd: string, sessionId: string): Promise<Session | null> {
    const { dirs, match } = await this.dirsFor(cwd);
    for (const dir of dirs) {
      const named = await resolveName(dir, sessionId);
      if (!named) continue;
      const full = path.join(dir, named);
      const st = await fs.stat(full).catch(() => null);
      if (!st?.isFile()) continue;
      const { record } = await readHead(full);
      if (!record || !(await match.matches(record.cwd))) continue;
      const preview = await latestTurn(full);
      return {
        tool: 'claude',
        sessionId: named.slice(0, -'.jsonl'.length),
        path: full,
        startedAt: record.timestamp ?? st.birthtime.toISOString(),
        updatedAt: st.mtime.toISOString(),
        size: st.size,
        ...(preview === undefined ? {} : { preview }),
      };
    }
    return null;
  }

  async carriedDoc(session: Session): Promise<string | null> {
    let found: string | null = null;
    let seen = 0;
    await eachLine(session.path, 0, (line) => {
      if (found || seen++ > 60) return;
      try {
        const r = JSON.parse(line) as Record_;
        if (r.type !== 'user' || r.isSidechain || r.isMeta) return;
        const text = textOf(r.message?.content);
        if (text.trim()) found = isCarried(text) ? text : null;
      } catch {
        /* keep looking */
      }
    }).catch(() => 0);
    return found;
  }

  async read(session: Session, from: number, visit: (r: Raw) => void | Promise<void>): Promise<ReadResult> {
    let dropped = 0;
    const offset = await eachLine(session.path, from, async (line) => {
      let r: Record_;
      try {
        r = JSON.parse(line) as Record_;
      } catch {
        return; // A record Claude was mid-write on, or a format baton does not know.
      }
      // Subagent transcripts. A single Task call can hold hundreds of turns of a
      // conversation you never saw; importing them hands the next tool an unrelated
      // agent's entire history as if it were yours.
      if (r.isSidechain) return;

      if (r.type === 'system' && r.subtype === 'compact_boundary') {
        const meta = r.compactMetadata;
        const lost = meta?.cumulativeDroppedTokens ?? Math.max(0, (meta?.preTokens ?? 0) - (meta?.postTokens ?? 0));
        dropped = Math.max(dropped, lost);
        return;
      }

      const at = r.timestamp ?? new Date().toISOString();
      const content = r.message?.content;

      if (r.type === 'user') {
        if (r.isCompactSummary) {
          const text = textOf(content);
          if (text.trim()) await visit({ kind: 'compaction', text, at });
          return;
        }
        const blocks = Array.isArray(content) ? (content as Block[]) : [];
        const results = blocks.filter((b) => b?.type === 'tool_result');
        if (results.length > 0) {
          for (const b of results) {
            const { text, dropped: cut } = clip(resultText(b.content));
            await visit({
              kind: 'result',
              callId: b.tool_use_id ?? '',
              output: text,
              failed: b.is_error === true,
              ...(cut === undefined ? {} : { dropped: cut }),
              at,
            });
          }
          return;
        }
        // Injected context — skill listings, system reminders, hook output. Not something
        // you said, and handing it over presents Claude's plumbing as your instructions.
        if (r.isMeta) return;
        const text = textOf(content);
        if (!text.trim() || isCarried(text)) return;
        // isMeta covers this on every record seen so far; stripping is the belt to that
        // braces, and keeps a real prompt that happens to follow an injected block.
        const own = stripInjected(text);
        if (own) await visit({ kind: 'user', text: own, at });
        return;
      }

      if (r.type === 'assistant') {
        for (const b of Array.isArray(content) ? (content as Block[]) : []) {
          if (b?.type === 'text' && b.text?.trim()) await visit({ kind: 'agent', text: b.text, at });
          else if (b?.type === 'thinking' && b.thinking?.trim())
            await visit({ kind: 'thinking', text: b.thinking, at });
          else if (b?.type === 'tool_use') {
            const input = typeof b.input === 'string' ? b.input : JSON.stringify(b.input ?? {});
            const { text, dropped: cut } = clip(input);
            await visit({
              kind: 'call',
              callId: b.id ?? '',
              name: b.name ?? 'tool',
              input: text,
              ...(cut === undefined ? {} : { dropped: cut }),
              at,
            });
            const op = b.name ? EDITORS[b.name] : undefined;
            const file = (b.input as { file_path?: string } | undefined)?.file_path;
            if (op && typeof file === 'string' && file) await visit({ kind: 'edit', path: file, op, at });
          }
        }
      }
    });
    return { offset, dropped };
  }

  /**
   * Append the handoff to the session Claude already has, as one user turn.
   *
   * Appending rather than copying is what makes `claude --resume <the same id>` the
   * continuation you expect instead of a eleventh session id for one task. The parent is
   * the last record that has a uuid, read from the tail — including across a compaction,
   * where Claude deliberately leaves `parentUuid` null on the boundary record and starts a
   * new chain.
   */
  async append(session: Session, doc: string, ctx: WriteContext): Promise<{ from: number; to: number }> {
    const tail = await lastRecord(session.path);
    const line = `${JSON.stringify(userRecord(marked(doc), session.sessionId, ctx, tail?.uuid ?? null, tail?.version))}\n`;
    const st = await fs.stat(session.path);
    await appendPrivate(session.path, line);
    return { from: st.size, to: st.size + Buffer.byteLength(line, 'utf8') };
  }

  async create(doc: string, tail: readonly Event[], ctx: WriteContext): Promise<Session> {
    const dir = this.dirFor(ctx.cwd);
    await mkdirPrivate(dir, this.home);
    const sessionId = randomUUID();
    const file = path.join(dir, `${sessionId}.jsonl`);

    // One user turn holding the document, then the conversation tail as plain turns. The
    // tail is text rather than reconstructed tool calls on purpose: a synthesized
    // `tool_use` with no matching result is a malformed turn, and Claude is entitled to
    // reject the session rather than guess what baton meant.
    const lines: string[] = [];
    let parent: string | null = null;
    const push = (text: string, role: 'user' | 'assistant') => {
      const rec =
        role === 'user' ? userRecord(text, sessionId, ctx, parent) : assistantRecord(text, sessionId, ctx, parent);
      parent = rec.uuid;
      lines.push(`${JSON.stringify(rec)}\n`);
    };
    push(marked(doc), 'user');
    for (const e of tail) {
      if (e.kind === 'user') push(e.text, 'user');
      else if (e.kind === 'agent') push(e.text, 'assistant');
    }

    await atomicWrite(file, lines.join(''), FILE_MODE);
    const st = await fs.stat(file);
    return {
      tool: 'claude',
      sessionId,
      path: file,
      startedAt: st.birthtime.toISOString(),
      updatedAt: st.mtime.toISOString(),
      size: st.size,
    };
  }

  /** Claude Code's session file is the source of truth; writing to it is enough. */
  readonly deliversByPrompt = false;

  resumeCommand(session: Session): { bin: string; args: string[] } {
    return { bin: 'claude', args: ['--resume', session.sessionId] };
  }

  carryCommand(session: Session | null, doc: string): { bin: string; args: string[] } {
    // Unused for Claude, and kept honest rather than throwing: the document is already
    // in the session file by the time anything would run this.
    void doc;
    return session ? this.resumeCommand(session) : { bin: 'claude', args: [] };
  }

  askCommand(session: Session): { bin: string; args: string[] } {
    // -p is --print: answer once and exit. The prompt arrives on stdin.
    return { bin: 'claude', args: ['--resume', session.sessionId, '-p'] };
  }
}

/**
 * Stamp the sentinel on anything baton writes into a native session.
 *
 * Applied here rather than by the caller because forgetting it is silent and compounding:
 * the next import reads the handoff document back in as a turn of yours, the document
 * after that quotes it, and three round trips later most of the run is baton quoting
 * itself. One place to get it right.
 */
function marked(doc: string): string {
  return isCarried(doc) ? doc : `${MARK}\n${doc}`;
}

function userRecord(text: string, sessionId: string, ctx: WriteContext, parentUuid: string | null, version?: string) {
  return {
    type: 'user' as const,
    uuid: randomUUID(),
    parentUuid,
    sessionId,
    cwd: ctx.cwd,
    ...(ctx.gitBranch ? { gitBranch: ctx.gitBranch } : {}),
    timestamp: new Date().toISOString(),
    userType: 'external' as const,
    isSidechain: false,
    ...(version ? { version } : {}),
    message: { role: 'user' as const, content: text },
  };
}

function assistantRecord(text: string, sessionId: string, ctx: WriteContext, parentUuid: string | null) {
  return {
    type: 'assistant' as const,
    uuid: randomUUID(),
    parentUuid,
    sessionId,
    cwd: ctx.cwd,
    ...(ctx.gitBranch ? { gitBranch: ctx.gitBranch } : {}),
    timestamp: new Date().toISOString(),
    userType: 'external' as const,
    isSidechain: false,
    message: { role: 'assistant' as const, content: [{ type: 'text' as const, text }] },
  };
}

/**
 * The file in `dir` for this id: the exact one, or the only one starting with it.
 *
 * Ambiguity throws rather than picking. Acting on a different conversation than the one
 * asked for is the kind of mistake that is noticed several turns later.
 */
async function resolveName(dir: string, sessionId: string): Promise<string | null> {
  const exact = `${sessionId}.jsonl`;
  if (await exists(path.join(dir, exact))) return exact;
  const hits = (await fs.readdir(dir).catch(() => [])).filter((n) => n.endsWith('.jsonl') && n.startsWith(sessionId));
  if (hits.length === 1) return hits[0]!;
  if (hits.length > 1)
    throw new Ambiguous(
      sessionId,
      hits.map((n) => n.slice(0, -'.jsonl'.length)),
    );
  return null;
}

/** More than one session starts with that prefix. */
export class Ambiguous extends Error {
  constructor(
    readonly prefix: string,
    readonly matches: string[],
  ) {
    super(`${prefix} matches ${matches.length} sessions: ${matches.map((m) => m.slice(0, 12)).join(', ')}`);
    this.name = 'Ambiguous';
  }
}

/** The first record carrying a `cwd`, which is how a candidate file is verified. */
async function readHead(file: string): Promise<{ record: Record_ | null }> {
  let record: Record_ | null = null;
  let seen = 0;
  await eachLine(file, 0, (line) => {
    if (record || seen++ > 300) return;
    try {
      const r = JSON.parse(line) as Record_;
      if (r.cwd) record = r;
    } catch {
      /* keep looking */
    }
  }).catch(() => 0);
  return { record };
}

/**
 * One line of it, cut to a column budget rather than a character count.
 *
 * A CJK character occupies two terminal columns, so 64 characters of Chinese render as
 * 128 and the listing wraps — which undoes the alignment the columns exist for.
 */
export function summarise(text: string, columns = 56): string {
  const t = text.replace(/\s+/g, ' ').trim();
  let used = 0;
  let out = '';
  for (const ch of t) {
    const w = wide(ch) ? 2 : 1;
    if (used + w > columns - 1) return `${trimToWord(out)}…`;
    used += w;
    out += ch;
  }
  return out;
}

/**
 * Back off to the last word boundary, so a clipped line does not end mid-word.
 *
 * "…only greeted the assistant and asked what it can do, in C" was a real title. The
 * fragment reads as corrupted data rather than as a sentence that continues, which costs
 * more attention than the two or three words it saves.
 *
 * Only when there is a boundary late enough to be worth it: Chinese has no spaces, and
 * backing a 60-column Chinese line off to its last space would throw away the line.
 */
function trimToWord(s: string): string {
  const cut = s.replace(/[\s,;:.!?]+$/, '');
  const space = cut.lastIndexOf(' ');
  return space > cut.length * 0.6 ? cut.slice(0, space) : cut;
}

/**
 * How many terminal columns a string occupies.
 *
 * `String.length` is the wrong measure for any column a title goes in: a Chinese title
 * padded by character count is twice as wide as the gap it was padded to, and every
 * column to its right loses its alignment.
 */
export function columnsOf(text: string): number {
  let n = 0;
  for (const ch of text) n += wide(ch) ? 2 : 1;
  return n;
}

/** Whether a character takes two columns: CJK, kana, hangul, and fullwidth forms. */
function wide(ch: string): boolean {
  const c = ch.codePointAt(0) ?? 0;
  return (
    (c >= 0x1100 && c <= 0x115f) ||
    (c >= 0x2e80 && c <= 0xa4cf) ||
    (c >= 0xac00 && c <= 0xd7a3) ||
    (c >= 0xf900 && c <= 0xfaff) ||
    (c >= 0xfe30 && c <= 0xfe6f) ||
    (c >= 0xff00 && c <= 0xff60) ||
    (c >= 0xffe0 && c <= 0xffe6) ||
    (c >= 0x1f300 && c <= 0x1f64f)
  );
}

/**
 * The last thing you typed, found by walking back from the end of the file.
 *
 * Rejected by `isHandoffText`, not `isCarried`: this is the fallback a run heading uses
 * when its stored title turns out to be a handoff document, so a preview that is *also*
 * a handoff document — the old tool's, in the session that proved this — just moves the
 * same unreadable line one place to the left. Import keeps the narrower test, because
 * dropping another tool's document loses context rather than only mislabelling it.
 *
 * The window grows rather than being one large read, because the common case is that
 * your last turn is within a few kilobytes of the end, and the uncommon case — a tail
 * made entirely of one enormous tool result — should not make every listing pay for it.
 */
async function latestTurn(file: string): Promise<string | undefined> {
  for (const budget of [64 << 10, 1 << 20, 16 << 20]) {
    const lines = await tailLines(file, 4000, budget);
    for (const line of [...lines].reverse()) {
      let r: Record_;
      try {
        r = JSON.parse(line) as Record_;
      } catch {
        continue;
      }
      if (r.type !== 'user' || r.isSidechain || r.isMeta || r.isCompactSummary) continue;
      const content = r.message?.content;
      // A tool result arrives as a user record and is not something you said.
      if (Array.isArray(content) && content.some((b) => (b as Block)?.type === 'tool_result')) continue;
      const text = stripInjected(textOf(content));
      if (text && !isHandoffText(text)) return summarise(text);
    }
    // The whole file was inside that window, so a wider one holds nothing new.
    if ((await sizeOf(file)) <= budget) break;
  }
  return undefined;
}

async function lastRecord(file: string): Promise<Record_ | null> {
  if (!(await exists(file))) return null;
  // Enough of the tail to get past one oversized final record.
  for (const lines of [await tailLines(file, 40, 1 << 20)]) {
    for (const line of [...lines].reverse()) {
      try {
        const r = JSON.parse(line) as Record_;
        if (r.uuid) return r;
      } catch {
        /* a fragment; keep walking back */
      }
    }
  }
  return null;
}

export async function onPath(bin: string): Promise<boolean> {
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    if (await exists(path.join(dir, bin))) return true;
  }
  return false;
}
