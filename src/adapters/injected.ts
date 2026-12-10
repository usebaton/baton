/**
 * Text a tool injects into a turn attributed to you.
 *
 * Both tools do this, and both do it in a channel that otherwise means "the human typed
 * this". Measured on a real Codex session: the message at index 7 has `role: "user"`, is
 * 1,938 characters long, and is entirely the project's AGENTS.md plus an environment
 * block. Imported as-is it became the run's title and would have been handed to the other
 * tool as the task.
 *
 * Codex's own system prompt arrives as `role: "developer"` and is excluded by role. This
 * file is for the rest: the envelopes that appear inside a user turn.
 *
 * Stripping rather than skipping is deliberate. If a tool ever appends the real prompt
 * after an environment block — which is a reasonable thing for it to start doing — a rule
 * that drops the whole message loses what you typed, silently. Stripping keeps it.
 */
const ENVELOPES: readonly RegExp[] = [
  // Codex: project instructions and the environment block, both inside a user turn.
  /<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gi,
  /<environment_context>[\s\S]*?<\/environment_context>/gi,
  /<user_instructions>[\s\S]*?<\/user_instructions>/gi,
  // Claude: injected context. Normally carried on an `isMeta` record, which is excluded
  // by flag; this covers the case where it is not.
  /<system-reminder>[\s\S]*?<\/system-reminder>/gi,
  /<command-message>[\s\S]*?<\/command-message>/gi,
  /<local-command-stdout>[\s\S]*?<\/local-command-stdout>/gi,
];

/**
 * Wrappers whose *tags* are the tool's but whose contents are yours.
 *
 * Claude Code folds a long paste into `<pasted_content id="5547">…</pasted_content
 * id="5547">`. The text inside is exactly what you pasted, so the envelope rule — drop
 * the whole block — would throw away the message. Only the tags go.
 *
 * Both tags are matched loosely because the closing one is not well-formed: it carries
 * the attribute too, so `</pasted_content>` never matches it. Taken from a real session
 * rather than from a format document.
 */
const WRAPPERS: readonly RegExp[] = [/<\/?pasted_(?:content|text)\b[^>]*>/gi];

/**
 * The heading a tool puts above an injected instructions file.
 *
 * The trailing clause is not optional decoration. Codex writes bare
 * `# AGENTS.md instructions` in one directory and
 * `# AGENTS.md instructions for /Users/me/project` in another, and a pattern anchored
 * at `instructions` matches the first and leaves the second standing — so the whole
 * block survives stripping and shows up as the session's opening line.
 */
const HEADINGS = /^#{1,3}\s*(?:AGENTS|CLAUDE|GEMINI)\.md instructions\b.*$/gim;

/** What is left of a turn after removing everything the tool put there itself. */
export function stripInjected(text: string): string {
  let out = text;
  for (const re of ENVELOPES) out = out.replace(re, '');
  // After the envelopes, so a wrapper nested inside one goes with it rather than being
  // unwrapped into text that then survives.
  for (const re of WRAPPERS) out = out.replace(re, '');
  out = out.replace(HEADINGS, '');
  return out.trim();
}

/** Whether a turn is nothing but injected text, and so was not said by anyone. */
export function isWhollyInjected(text: string): boolean {
  return text.trim().length > 0 && stripInjected(text).length === 0;
}
