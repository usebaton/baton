import { z } from 'zod';
import { ASKED, MARK } from '../adapters/types.js';
import type { Tool } from '../model/event.js';
import { type LedgerEntry, newEntryId } from '../model/ledger.js';

/**
 * What the outgoing agent is asked before it hands over.
 *
 * The questions are chosen by what is expensive to lose rather than by what is easy to
 * answer. `tried` is first on purpose: an approach that was tried and failed exists
 * nowhere in searchable form, so without it the next agent re-derives the same dead end,
 * burns the same turns and hits the same wall. Everything else in a handoff can be
 * recovered from the code; that cannot.
 *
 * One flat JSON object with short string arrays, because a nested schema produces a
 * refusal or a half-filled shape often enough to matter, and a model that answers in
 * prose when asked for JSON is handled by the parser rather than by retrying.
 */
export const HANDOFF_PROMPT = [
  // The sentinel, for the same reason the carried document carries one: this text is
  // sent *into* the outgoing session, and the tool records it as a turn you typed.
  // Without it baton's own questionnaire comes back as "what you said" — it became a
  // run's title ("You are handing this task to a different coding agent…") and the
  // conversation tail showed baton interviewing itself.
  //
  // `skipPast` advances a byte offset past the question and its answer, which covers
  // the session it ran on at that moment. It cannot cover a re-import: delete the run,
  // name the session again, and the offset starts at zero with every past
  // questionnaire still in the file. The sentinel is content-based, so it holds
  // however often the file is read.
  MARK,
  '',
  `${ASKED} that cannot see this conversation.`,
  'Reply with ONE JSON object and nothing else. Use these keys, all optional, all plain strings or arrays of strings:',
  '',
  '  "tried":      approaches you tried that did NOT work, each as "what you tried — why it failed".',
  '                This is the most important field. Be specific and concrete.',
  '  "decisions":  choices you made that the code does not explain, each as "what — why".',
  '  "goal":       what the task is, in one or two sentences.',
  '  "acceptance": how to know it is done.',
  '  "constraints": rules from outside the code that must hold.',
  '  "traps":      things that look correct and are not.',
  '  "assumptions": things you assumed but did not verify.',
  '  "next":       the immediate next step.',
  '',
  'Leave out any key you have nothing real to say about. Do not invent content to fill a key.',
  'Do not describe this conversation; describe the task.',
].join('\n');

/**
 * Whether a turn is an answer to baton's own questionnaire.
 *
 * Recognised by shape, because baton did not write it and so cannot mark it. Requires a
 * parse *and* two of the keys only this questionnaire asks for, so a turn that happens to
 * contain JSON is not mistaken for one — an agent pasting a package.json has `name` and
 * `version`, never `tried` and `acceptance` together.
 */
export function isHandoffAnswer(text: string): boolean {
  const t = text.trim();
  if (!t.includes('{') || t.length > 20_000) return false;
  const answer = parseAnswer(t);
  if (!answer) return false;
  const asked = [
    answer.tried.length > 0,
    answer.decisions.length > 0,
    answer.constraints.length > 0,
    answer.traps.length > 0,
    answer.assumptions.length > 0,
    !!answer.goal,
    !!answer.acceptance,
    !!answer.next,
  ].filter(Boolean).length;
  return asked >= 2;
}

/** A field length past which the answer is clipped rather than rejected. */
const FIELD_MAX = 1600;
const ITEMS_MAX = 12;

/**
 * Tolerant on purpose.
 *
 * A model that answers a paid turn with a 400-character goal has not failed; rejecting it
 * throws that turn away and hands over nothing. Every field clips, every list truncates,
 * and an unknown key is ignored. The only thing that makes an answer unusable is being
 * unparseable as an object at all.
 */
const list = z
  .union([z.string(), z.array(z.unknown())])
  .transform((v) =>
    (Array.isArray(v) ? v : [v])
      .map((x) => (typeof x === 'string' ? x : typeof x === 'object' && x !== null ? flatten(x) : String(x)))
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, ITEMS_MAX)
      .map((s) => (s.length > FIELD_MAX ? `${s.slice(0, FIELD_MAX)}…` : s)),
  )
  .catch([]);

const line = z
  .unknown()
  .transform((v) => {
    const s = typeof v === 'string' ? v : v === undefined || v === null ? '' : flatten(v);
    const t = s.trim();
    return t.length > FIELD_MAX ? `${t.slice(0, FIELD_MAX)}…` : t;
  })
  .catch('');

/** An object where a string was wanted: keep its content rather than dropping the field. */
function flatten(v: unknown): string {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(flatten).filter(Boolean).join('; ');
  if (typeof v === 'object' && v !== null) {
    return Object.entries(v as Record<string, unknown>)
      .map(([k, x]) => {
        const inner = flatten(x);
        return inner ? (/^(what|item|text|title|name)$/i.test(k) ? inner : `${k}: ${inner}`) : '';
      })
      .filter(Boolean)
      .join(' — ');
  }
  return String(v);
}

export const Answer = z.object({
  tried: list,
  decisions: list,
  constraints: list,
  traps: list,
  assumptions: list,
  goal: line,
  acceptance: line,
  next: line,
});
export type Answer = z.infer<typeof Answer>;

export function isEmpty(a: Answer): boolean {
  return (
    a.tried.length === 0 &&
    a.decisions.length === 0 &&
    a.constraints.length === 0 &&
    a.traps.length === 0 &&
    a.assumptions.length === 0 &&
    !a.goal &&
    !a.acceptance &&
    !a.next
  );
}

/**
 * Pull the answer out of whatever the model actually sent: a bare object, a fenced block,
 * or an object with a paragraph of explanation on either side of it.
 */
export function parseAnswer(raw: string): Answer | null {
  for (const candidate of candidates(raw)) {
    try {
      const parsed = Answer.safeParse(JSON.parse(candidate));
      if (parsed.success && !isEmpty(parsed.data)) return parsed.data;
    } catch {
      /* try the next shape */
    }
  }
  return null;
}

function* candidates(raw: string): Generator<string> {
  const text = raw.trim();
  yield text;
  const fenced = text.match(/```(?:json)?\s*\n([\s\S]*?)```/);
  if (fenced?.[1]) yield fenced[1].trim();
  // Balanced brace groups, so surrounding prose does not break the parse. Each `{` is
  // tried as a start, not just the first one: a reply that explains itself before
  // answering ("note the {} syntax: {…}") puts a stray brace ahead of the object, and
  // starting there finds no balanced group at all.
  let from = 0;
  for (let tries = 0; tries < 20; tries++) {
    const start = text.indexOf('{', from);
    if (start === -1) return;
    const end = closes(text, start);
    if (end !== -1) yield text.slice(start, end + 1);
    from = start + 1;
  }
}

/** Index of the `}` that closes the `{` at `start`, ignoring braces inside strings. */
function closes(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return i;
  }
  return -1;
}

/** The answer as ledger entries, with subjects that let a later answer supersede this one. */
export function toEntries(a: Answer, by: Tool, leg: string): LedgerEntry[] {
  const at = new Date().toISOString();
  const out: LedgerEntry[] = [];
  const add = (kind: LedgerEntry['kind'], subject: string, text: string, why?: string) => {
    out.push({
      id: newEntryId(),
      at,
      by,
      leg,
      kind,
      subject,
      text,
      ...(why === undefined ? {} : { why }),
    });
  };

  // A single goal, acceptance and next step per run: a later answer replaces the earlier
  // one, which is what keeps these three from accumulating one copy per handoff.
  if (a.goal) add('goal', 'the task', a.goal);
  if (a.acceptance) add('acceptance', 'done means', a.acceptance);
  if (a.next) add('state', 'next step', a.next);

  // The list kinds keep their own subjects, so two different dead ends both survive.
  for (const t of a.tried) {
    const { head, why } = split(t);
    add('deadend', head, head, why);
  }
  for (const d of a.decisions) {
    const { head, why } = split(d);
    add('decision', head, head, why);
  }
  for (const c of a.constraints) add('constraint', c, c);
  for (const t of a.traps) add('trap', t, t);
  for (const x of a.assumptions) add('assumption', x, x);
  return out;
}

/** `what — why` into its two halves, accepting the dashes models actually produce. */
function split(s: string): { head: string; why?: string } {
  const m = s.match(/^(.*?)\s+[—–-]{1,2}\s+(.*)$/s);
  if (!m?.[1] || !m[2]) return { head: s };
  return { head: m[1].trim(), why: m[2].trim() };
}
