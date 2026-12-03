import { type Event, clip } from '../model/event.js';
import type { Redactor } from '../redact/redact.js';
import { gitDiff } from './git.js';

export interface TestRun {
  command: string;
  failed: boolean;
  output: string;
}

export interface Checks {
  /** The uncommitted diff, redacted. */
  diff?: string;
  /** The most recent test run found in the conversation. Never executed by baton. */
  test?: TestRun;
}

/** The command itself, not the JSON object a tool recorded it inside. */
function readable(input: string): string {
  try {
    const v: unknown = JSON.parse(input);
    if (v && typeof v === 'object' && typeof (v as { command?: unknown }).command === 'string') {
      return (v as { command: string }).command;
    }
  } catch {
    /* already the plain command */
  }
  return input;
}

/**
 * A test run, recognised only at the *start* of a command.
 *
 * Anchoring matters. A pattern that looked anywhere in the text matched
 * `sed -i '' 's/"test": "vitest run"/.../' package.json` and then recorded the whole
 * 500-character shell block as "the last test run — passed", which is three kinds of
 * wrong at once: not a test, not that command, and the outcome belonged to something
 * else entirely.
 */
const TEST_START =
  /^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test|npx\s+vitest|vitest|jest|pytest|go\s+test|cargo\s+test|mvn\s+test|gradle\s+test|rspec|phpunit)(?=\s|$|-)/;

/** Noise a real command is often prefixed with, which is not part of what it runs. */
const PREFIX = /^(?:sudo|env|time|nice|command|exec)\s+(?:[A-Z_]+=\S*\s+)*/;

/**
 * The test command inside a shell payload, or nothing.
 *
 * Split into command segments first: a line of a heredoc, an argument to sed, and the
 * right-hand side of a pipe are all different things, and only one of them is a command.
 */
export function testCommand(input: string): string | undefined {
  // Split on the separators that start a new command, and NOT on a single `|`.
  //
  // A test runner is never on the receiving end of a pipe, so the right side of one is
  // not a command position — while `|` is also the alternation character, so splitting
  // on it turns any embedded regex into a list of bare runner names. Measured twice: a
  // handoff recorded "`vitest\\b` — passed", and after a first fix that rejected
  // backslashes it recorded "`vitest` — passed" from a pattern that no longer had any.
  for (const raw of readable(input).split(/\n|&&|\|\||;|\$\(/)) {
    const seg = raw.trim().replace(PREFIX, '');
    // A backslash means this is not a command line but escaped text: a sed expression, a
    // regex, a quoted pattern.
    if (seg.includes('\\')) continue;
    if (TEST_START.test(seg)) return seg.slice(0, 200);
  }
  return undefined;
}

/**
 * Whether the task currently builds and passes, as far as the conversation knows.
 *
 * Found by reading what already happened, never by running anything. A handoff tool that
 * executes a command to find out is a handoff tool that runs an arbitrary string from a
 * transcript, on your machine, without being asked.
 */
export function latestTest(events: readonly Event[]): TestRun | undefined {
  let found: TestRun | undefined;
  const calls = new Map<string, string>();
  for (const e of events) {
    if (e.kind === 'call') {
      const command = testCommand(e.input);
      if (command) calls.set(e.callId, command);
    } else if (e.kind === 'result') {
      const command = calls.get(e.callId);
      if (command === undefined) continue;
      found = { command, failed: e.failed, output: clip(e.output, 1200).text };
    }
  }
  return found;
}

export async function collectChecks(cwd: string, events: readonly Event[], redactor: Redactor): Promise<Checks> {
  const raw = await gitDiff(cwd);
  const diff = raw === undefined ? undefined : redactor.text(raw, { kind: 'diff', field: 'diff' }).out;
  const test = latestTest(events);
  return {
    ...(diff === undefined ? {} : { diff }),
    ...(test === undefined ? {} : { test }),
  };
}
