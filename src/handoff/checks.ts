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

/** Commands that are a test run rather than a build, a lint or a one-off script. */
const TEST =
  /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b|\bvitest\b|\bjest\b|\bpytest\b|\bgo\s+test\b|\bcargo\s+test\b|\bmvn\s+test\b|\bgradle\s+test\b|\bnpx\s+vitest\b|\brspec\b|\bphpunit\b/;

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
    if (e.kind === 'call' && TEST.test(e.input)) calls.set(e.callId, e.input);
    else if (e.kind === 'result') {
      const command = calls.get(e.callId);
      if (command === undefined) continue;
      found = { command: clip(readable(command), 240).text, failed: e.failed, output: clip(e.output, 1200).text };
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
