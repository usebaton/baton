import type { Event, Raw, Tool } from '../model/event.js';

/** A native session file belonging to one tool. */
export interface Session {
  tool: Tool;
  /** The tool's own id, which is what its own `--resume` takes. */
  sessionId: string;
  path: string;
  startedAt: string;
  updatedAt: string;
  size: number;
  /**
   * The *most recent* thing you typed in this session, for recognising it.
   *
   * A listing that offers only `claude 3b651fb6  50.2M  7s ago` names a conversation
   * with four bytes of hex. The id has to be there — it is what the tool's own --resume
   * takes — but it answers none of the questions you opened the listing to ask.
   *
   * The latest turn rather than the first, because on a long session the first is
   * actively misleading. Measured on the session this was written in: 154 MB, and its
   * opening turn was about generating work logs from GitHub commits, weeks before any
   * of this existed. What a session is *about* is where it is now.
   *
   * Read from the end of the file, so the cost does not grow with the session.
   */
  preview?: string;
}

export interface WriteContext {
  cwd: string;
  gitBranch?: string | undefined;
}

export interface ReadResult {
  /** Byte offset past the last complete record read. Persist this, not the file size. */
  offset: number;
  /**
   * Tokens the tool has permanently dropped from this session to its own compaction.
   *
   * Real number from a real session on the machine this was written on: one compaction
   * went from 1,000,879 tokens to 16,682. That history is not in the file any more and
   * cannot be recovered from it — which is the entire argument for keeping a ledger
   * instead of trusting that the native file still holds the task.
   */
  dropped: number;
}

/**
 * How baton hands a run to a tool.
 *
 * `continue` appends to the session the tool already has, so `claude --resume <same id>`
 * picks up exactly where it left off with the other tool's turns folded in. This is the
 * normal path and the only one that scales: a copy-per-handoff of a 157 MB session is
 * 1.5 GB after ten handoffs, and gives you ten session ids for one piece of work.
 *
 * `fresh` writes a new session. Needed the first time a run reaches a tool, and available
 * on request when you would rather leave the existing session untouched.
 */
export type HandoffMode = 'continue' | 'fresh';

export interface Adapter {
  readonly tool: Tool;
  /** Whether the tool's own binary is on PATH, for launching and for diagnostics. */
  available(): Promise<boolean>;

  /** Sessions this tool has for `cwd`, most recently touched first. */
  list(cwd: string, limit?: number): Promise<Session[]>;
  find(cwd: string, sessionId: string): Promise<Session | null>;

  /**
   * The carried document this session opens with, if it opens with one.
   *
   * `read` deliberately skips a carried turn — that is what stops a handoff being read
   * back as something you said — so it cannot answer this. Adoption needs it: a session a
   * prompt handoff produced is recognised by the document it begins with, since baton
   * never learns the id the tool chose for it.
   */
  carriedDoc(session: Session): Promise<string | null>;

  /** Stream records added since byte `from`, normalizing each into baton's vocabulary. */
  read(session: Session, from: number, visit: (r: Raw) => void | Promise<void>): Promise<ReadResult>;

  /**
   * Append the handoff to an existing session, in that tool's own format.
   *
   * Returns the byte range written, so it is recorded and can be undone, and so the next
   * import of this session skips what baton itself put there.
   */
  append(session: Session, doc: string, ctx: WriteContext): Promise<{ from: number; to: number }>;

  /** Write a new session carrying `doc`, and optionally a tail of the conversation. */
  create(doc: string, tail: readonly Event[], ctx: WriteContext): Promise<Session>;

  /**
   * Whether this tool takes delivery by being *launched with* the document, rather than
   * by having it written into its session file.
   *
   * The two tools differ on something that looks like an implementation detail and is
   * not: whether the session file is the source of truth for what the tool shows you.
   *
   * Claude Code's is. Appending a turn to its JSONL and resuming shows that turn, and a
   * resumed session answers from it — both verified against the real tool.
   *
   * Codex's is not. Its rollout is a log; the interface renders from a SQLite projection
   * of it, and a synthesized rollout that satisfies every structural check still opens an
   * empty window. Four layers were added in turn — the API records, the view records, the
   * turn boundaries, the full session_meta — and each one moved a measurement without
   * fixing the window. There is at least one more layer, and guessing at it is a bet
   * placed on undocumented storage.
   *
   * So for Codex baton stops imitating and uses the tool's own entry point, which takes
   * the document as a prompt. Codex then writes the rollout, the projection, the catalog
   * and anything else there is, correctly by construction.
   */
  readonly deliversByPrompt: boolean;

  /** What to run to pick the session back up, interactively. */
  resumeCommand(session: Session): { bin: string; args: string[] };

  /**
   * The command that carries `doc` into `session`, or into a new session when null.
   *
   * Only meaningful when `deliversByPrompt`. The document goes in argv: it is capped at
   * 24,000 characters and ARG_MAX is a megabyte, and a prompt on stdin is consumed as
   * the whole input rather than as the first turn of an interactive session.
   */
  carryCommand(session: Session | null, doc: string): { bin: string; args: string[] };

  /**
   * What to run to ask this session one question and read the answer.
   *
   * The prompt goes on stdin rather than in argv. Partly because a handoff prompt is long
   * enough to hit argument limits, and partly because anything in argv is visible to every
   * other process on the machine via the process list.
   */
  askCommand(session: Session): { bin: string; args: string[] };
}

/**
 * First line of anything baton writes into a native session.
 *
 * Two jobs. It keeps the next import from reading baton's own handoff back in as if you
 * had typed it, which would compound the document into itself on every round trip. And it
 * is visible in the transcript, so when you scroll back it is obvious where the handoff
 * was and which tool the turns above it came from.
 *
 * Deliberately not a new JSON field. An unknown key in a tool's own session format is a
 * bet that the tool parses leniently, and losing that bet corrupts the session you were
 * trying to preserve.
 */
export const MARK = '<!-- baton:carried -->';

/**
 * The opening of the questionnaire baton sends into the session it is leaving.
 *
 * Kept here, next to the sentinel, because this file owns the answer to "does this text
 * look like something baton wrote". `ledger/ask.ts` builds the prompt from it.
 */
export const ASKED = 'You are handing this task to a different coding agent';

/**
 * Whether a turn is baton's own writing rather than something a person typed.
 *
 * Two tests, and the second is not redundant. The sentinel covers everything baton
 * writes from now on; the text match covers the questionnaires already sitting in
 * session files from before there was a sentinel, which otherwise stay there forever —
 * one of them became a run's title, reading "You are handing this task to a different
 * coding agent…".
 */
export function isCarried(text: string): boolean {
  const t = text.trimStart();
  return t.startsWith(MARK) || t.startsWith(ASKED);
}

/**
 * Openings that belong to a handoff tool rather than to a person — baton's own, and
 * other tools' too.
 *
 * Used where text is about to be presented as though you wrote it. A run's title is the
 * case that matters: it is decided once and then persisted, so a title taken from a
 * handoff document stays wrong after the rule that produced it is fixed. Three of five
 * runs in a real listing were titled this way — two from baton's own questionnaire and
 * one from the tool baton replaced.
 */
const FOREIGN = [
  MARK,
  ASKED,
  '[wormhole handoff]',
  '# Carried over by baton',
  '# AGENTS.md instructions',
  '<INSTRUCTIONS>',
  '<environment_context>',
  '<system-reminder>',
];

export function isHandoffText(text: string): boolean {
  const t = text.trimStart();
  return FOREIGN.some((f) => t.startsWith(f));
}
