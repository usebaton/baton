import type { Checks } from '../handoff/checks.js';
import type { Event, Tool } from '../model/event.js';
import { type LedgerEntry, type LedgerKind, byKind, live } from '../model/ledger.js';
import type { Run } from '../model/run.js';

/**
 * The whole document is capped, and so is each part of it.
 *
 * Without a ceiling the handoff is as long as the task, which for the tasks this tool
 * exists for means it does not fit in the receiving context window — and a document that
 * does not fit is worse than a short one, because what gets dropped is chosen by the
 * tool's truncation rather than by importance.
 */
export const DOC_MAX = 24_000;
const TAIL_TURNS = 14;
const TAIL_MAX = 6000;

export interface DocInput {
  run: Run;
  to: Tool;
  from: Tool | null;
  entries: readonly LedgerEntry[];
  /** The last turns of the conversation, in order. */
  tail: readonly Event[];
  checks: Checks;
  /** The tool's own compaction summary, if it has made one. */
  compaction?: string | undefined;
  /** Set when the receiving tool is picking up a session it already has. */
  continuing: boolean;
  /** Where the full conversation was written, when it did not fit. */
  transcript?: string | undefined;
}

const HEADINGS: Partial<Record<LedgerKind, string>> = {
  goal: 'The task',
  acceptance: 'Done means',
  deadend: 'Already tried, did not work',
  decision: 'Decisions and why',
  constraint: 'Constraints',
  trap: 'Traps',
  assumption: 'Assumed but not verified',
  state: 'State',
  test: 'Last test run',
  file: 'Files in play',
};

/**
 * Sections in the order they are dropped from — last first — when the document is too
 * long. The order is by what costs most to lose, so the conversation tail and the diff go
 * before a dead end ever does.
 */
const SECTIONS: readonly LedgerKind[] = [
  'goal',
  'acceptance',
  'deadend',
  'decision',
  'constraint',
  'trap',
  'assumption',
  'state',
  'test',
  'file',
];

export function renderDoc(input: DocInput): string {
  const entries = live(input.entries);
  const grouped = byKind(entries);
  const parts: string[] = [];

  parts.push(header(input));

  // Say so when the expensive half of the handoff is missing.
  //
  // Without this the document is indistinguishable from one where the outgoing agent was
  // asked and had nothing to report — and a reader cannot tell "there were no dead ends"
  // from "nobody was asked". Measured on a real handoff where the interrogation was
  // skipped because the outgoing session was the live one: the four most valuable
  // sections were absent and the document said nothing about it.
  if (!grouped.has('goal') && !grouped.has('deadend')) {
    parts.push(
      [
        '## What is missing from this',
        '',
        `${input.from ?? 'The outgoing tool'} was not asked what it knows, so the goal, the acceptance criteria,`,
        'the decisions and — most importantly — the approaches that were already tried and',
        'failed are **not** in this document. Everything below is what baton could derive on',
        'its own from git and from the conversation.',
        '',
        'If you hit something that looks like a dead end, it may well be one someone has',
        'already walked. Ask before committing to it.',
      ].join('\n'),
    );
  }

  for (const kind of SECTIONS) {
    const of = grouped.get(kind);
    if (!of || of.length === 0) continue;
    parts.push(`## ${HEADINGS[kind] ?? kind}\n\n${of.map((e) => bullet(e, kind)).join('\n')}`);
  }

  if (input.compaction) {
    parts.push(
      [
        `## What ${input.from ?? 'the other tool'} summarised when it compacted`,
        '',
        'Its own account of what mattered, kept because the turns it replaced are gone from its session.',
        '',
        fence(input.compaction, 4000),
      ].join('\n'),
    );
  }

  if (input.checks.diff) {
    parts.push(`## Uncommitted changes\n\n${fence(input.checks.diff, 8000, 'diff')}`);
  }

  if (input.tail.length > 0) {
    parts.push(`## How the conversation ended\n\n${transcript(input.tail)}`);
  }

  if (input.transcript) {
    parts.push(
      `## The full conversation\n\nToo long to inline. It is at \`${input.transcript}\` — read it if the sections above leave a gap.`,
    );
  }

  return fit(parts);
}

function header(input: DocInput): string {
  const { run, from, to, continuing } = input;
  const lines = [
    '# Carried over by baton',
    '',
    continuing
      ? `You are continuing your own session. Everything below happened ${from ? `in ${from}` : 'elsewhere'} since you last saw this task.`
      : `You are picking up a task that was being worked on ${from ? `in ${from}` : 'in another tool'}. You cannot see that conversation; this is what it amounts to.`,
    '',
    `Run \`${run.id.slice(0, 7)}\` · ${run.legs.length} session${run.legs.length === 1 ? '' : 's'} · working in \`${run.cwd}\``,
  ];
  if (to === from) lines.push('', 'Note: the same tool, a different account.');
  return lines.join('\n');
}

function bullet(e: LedgerEntry, kind: LedgerKind): string {
  const who = e.by === 'derived' ? '' : e.by === 'you' ? ' _(you)_' : ` _(${e.by})_`;
  // Single-fact kinds read better as a paragraph than as a one-item list.
  if (kind === 'goal' || kind === 'acceptance' || kind === 'test' || kind === 'file' || kind === 'state') {
    return e.why ? `${e.text}\n\n  Why: ${e.why}` : e.text;
  }
  const why = e.why ? `\n  Why: ${e.why}` : '';
  return `- ${e.text}${who}${why}`;
}

function transcript(tail: readonly Event[]): string {
  const lines: string[] = [];
  let used = 0;
  // Oldest-first so it reads as a conversation, but assembled from the end so that if the
  // budget runs out it is the oldest turns that go.
  const picked: string[] = [];
  for (const e of [...tail].reverse()) {
    const line = renderTurn(e);
    if (!line) continue;
    if (used + line.length > TAIL_MAX) break;
    used += line.length;
    picked.push(line);
  }
  lines.push(...picked.reverse());
  return lines.join('\n\n');
}

/**
 * Push any markdown heading inside quoted conversation down to level five.
 *
 * `##` is baton's own structure in this document. An agent that replied in prose with
 * its own headings — which is normal — otherwise injects sections into the handoff, and
 * a reader skimming the outline sees "## 一、你差点踩到的坑" sitting beside "## Files in
 * play" as though baton had put it there. Measured on a real handoff.
 */
function demoteHeadings(text: string): string {
  return text.replace(/^(#{1,4})(?=\s)/gm, '#####');
}

function renderTurn(e: Event): string | null {
  switch (e.kind) {
    case 'user':
      return `**you:** ${demoteHeadings(e.text)}`;
    case 'agent':
      return `**agent:** ${demoteHeadings(e.text)}`;
    case 'call': {
      const { summary, body } = describeCall(e.input);
      return `**tool** \`${e.name}\`${summary ? ` ${summary}` : ''}${body ? `\n${fence(body, 600)}` : ''}`;
    }
    case 'result':
      return e.failed ? `**tool failed**\n${fence(e.output, 600)}` : null;
    case 'compaction':
      return null; // Rendered as its own section.
    case 'thinking':
      return null; // Long, and private to the turn that produced it.
    case 'edit':
      return null; // In the file inventory, where it is useful.
  }
}

/**
 * A tool call as a person would describe it.
 *
 * Claude records a tool input as a JSON object, so rendering it raw puts
 * `{"command":"npm test -- lock"}` in the handoff where `npm test -- lock` belongs. The
 * next agent can read JSON, but every one of these costs it a moment, and there are
 * thousands of them in a long run.
 *
 * Unknown tools fall through to the raw payload rather than to a guess: a made-up summary
 * of a tool baton has never heard of is worse than the payload it came from.
 */
export function describeCall(input: string): { summary: string; body: string } {
  let parsed: Record<string, unknown> | null = null;
  try {
    const value: unknown = JSON.parse(input);
    if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>;
  } catch {
    // Codex writes the command itself, not JSON. That is already the readable form.
    return { summary: '', body: input };
  }
  if (!parsed) return { summary: '', body: input };

  const str = (k: string) => (typeof parsed?.[k] === 'string' ? (parsed[k] as string) : undefined);
  const one = (...keys: string[]) => keys.map(str).find((v) => v !== undefined);

  const command = one('command');
  if (command !== undefined) return { summary: '', body: command };

  const file = one('file_path', 'path', 'notebook_path');
  const pattern = one('pattern', 'query');
  if (file !== undefined && pattern === undefined) {
    // Content is deliberately not inlined: the diff section carries what changed, and a
    // Write payload is the whole file.
    const extra = Object.keys(parsed).filter((k) => k !== 'file_path' && k !== 'path' && k !== 'notebook_path');
    return { summary: `\`${file}\`${extra.length > 0 ? ` _(${extra.join(', ')})_` : ''}`, body: '' };
  }
  if (pattern !== undefined) return { summary: `\`${pattern}\`${file ? ` in \`${file}\`` : ''}`, body: '' };

  const description = one('description', 'title', 'prompt');
  if (description !== undefined) return { summary: description.slice(0, 200), body: '' };

  return { summary: '', body: input };
}

function fence(text: string, max: number, lang = ''): string {
  const t = text.length > max ? `${text.slice(0, max)}\n…[cut]` : text;
  // A fence long enough to survive any fence inside the content.
  const ticks = '`'.repeat(Math.max(3, longestRun(t) + 1));
  return `${ticks}${lang}\n${t}\n${ticks}`;
}

function longestRun(s: string): number {
  let best = 0;
  let run = 0;
  for (const ch of s) {
    run = ch === '`' ? run + 1 : 0;
    if (run > best) best = run;
  }
  return best;
}

/**
 * Drop whole sections from the end until the document fits, and say so.
 *
 * Section order is the priority order, so what goes is the conversation tail and then the
 * diff — never a dead end, which is the one thing the next agent cannot recover.
 */
export function fit(parts: readonly string[], max = DOC_MAX): string {
  const kept = [...parts];
  const dropped: string[] = [];
  const join = (xs: readonly string[]) => xs.join('\n\n');
  while (kept.length > 1 && join(kept).length > max) {
    const gone = kept.pop()!;
    // The label is the section's heading, and it is capped: a section that is one very
    // long line would otherwise put that entire line into the note explaining that it
    // was dropped, which is the opposite of fitting.
    const label = (gone.split('\n')[0] ?? '').replace(/^#+\s*/, '').trim();
    dropped.push(label.length > 0 ? label.slice(0, 60) : 'a section');
  }
  const body = join(kept);
  if (dropped.length === 0) return body;
  return `${body}\n\n---\n\n_baton dropped ${dropped.length} section${dropped.length === 1 ? '' : 's'} to fit: ${dropped.reverse().join(', ')}._`;
}

/** The whole conversation as markdown, for the transcript file a lean handoff points at. */
export function renderTranscript(events: readonly Event[], title: string): string {
  const out = [`# ${title}`, ''];
  for (const e of events) {
    const line = renderTurn(e);
    if (line) out.push(line, '');
  }
  return out.join('\n');
}

export { TAIL_TURNS };
