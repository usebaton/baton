import type { Tool } from '../model/event.js';

/**
 * The session baton is running inside, when it was launched from an agent's own shell.
 *
 * Both tools say so in the environment, and baton needs to know for one reason: the
 * session you are *in* is the one session it must not write to. Appending to a file a
 * live process is also appending to interleaves two writers on one JSONL, and asking
 * that session a question means spawning a second copy of the tool on it.
 *
 * Neither failure is loud. The file stays parseable, the records are all individually
 * valid, and what you get is a conversation that reads as though two people were taking
 * turns without noticing each other.
 *
 * Verified by reading the environment inside each tool:
 *   Claude Code  CLAUDE_CODE_SESSION_ID, plus CLAUDECODE=1 and CLAUDE_PID
 *   Codex        CODEX_SESSION_ID, with CODEX_THREAD_ID carrying the same value
 */
export function liveSession(env: NodeJS.ProcessEnv = process.env): { tool: Tool; sessionId: string } | null {
  const claude = env.CLAUDE_CODE_SESSION_ID?.trim();
  if (claude) return { tool: 'claude', sessionId: claude };
  const codex = (env.CODEX_SESSION_ID ?? env.CODEX_THREAD_ID)?.trim();
  if (codex) return { tool: 'codex', sessionId: codex };
  return null;
}

export function isLive(session: { tool: Tool; sessionId: string }, live = liveSession()): boolean {
  return live !== null && live.tool === session.tool && live.sessionId === session.sessionId;
}
