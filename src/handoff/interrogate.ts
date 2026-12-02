import { spawn } from 'node:child_process';
import type { Adapter, Session } from '../adapters/types.js';
import { type Answer, HANDOFF_PROMPT, parseAnswer } from '../ledger/ask.js';

export const ASK_TIMEOUT_MS = 180_000;

export type AskResult = { answer: Answer } | { failed: string };

/**
 * Ask the session being left to write down what it knows that the code does not say.
 *
 * This is the one place baton spends a model turn, and it buys the part of a handoff that
 * nothing else can produce: the approaches that were tried and failed. Those exist in no
 * searchable form, so without this the next agent re-derives them, burns the same turns
 * and reaches the same wall.
 *
 * Everything about the failure path is deliberate. The prompt goes on stdin, not argv, so
 * it is not in the process list. A timeout, a non-zero exit, an unparseable answer and an
 * empty answer all degrade to the deterministic document rather than aborting the handoff
 * — the handoff is the thing you asked for, and the interrogation is an enhancement to it.
 */
export async function interrogate(
  adapter: Adapter,
  session: Session,
  opts: { timeoutMs?: number; prompt?: string } = {},
): Promise<AskResult> {
  const { bin, args } = adapter.askCommand(session);
  const timeout = opts.timeoutMs ?? ASK_TIMEOUT_MS;

  let out: string;
  try {
    out = await run(bin, args, opts.prompt ?? HANDOFF_PROMPT, timeout);
  } catch (err) {
    return { failed: err instanceof Error ? err.message : String(err) };
  }
  const answer = parseAnswer(out);
  if (!answer) return { failed: `${bin} did not answer in the handoff format` };
  return { answer };
}

function run(bin: string, args: readonly string[], stdin: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, [...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let done = false;

    const timer = setTimeout(() => {
      done = true;
      child.kill('SIGTERM');
      // SIGTERM first so the tool can close its own session file cleanly.
      setTimeout(() => child.kill('SIGKILL'), 2000).unref();
      reject(new Error(`${bin} did not answer within ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    timer.unref();

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      stdout += d;
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d: string) => {
      stderr += d;
    });
    child.on('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(`${bin} exited ${code}${stderr.trim() ? `: ${firstLine(stderr)}` : ''}`));
    });

    child.stdin.end(stdin, 'utf8');
  });
}

function firstLine(s: string): string {
  return s.trim().split('\n')[0]?.slice(0, 200) ?? '';
}
