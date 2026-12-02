import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface Git {
  branch: string;
  head: string;
  /** Absolute path of the repository root, so file lists can be repo-relative. */
  root: string;
  /** `XY path` lines from `git status --porcelain`, which carry no values. */
  status: string[];
  recent: string[];
}

/**
 * Where the working tree actually is.
 *
 * This is the authority on which files the task has touched. Mining tool inputs for
 * paths was measured on real sessions and was wrong every time it fired — `apply_patch`
 * appears in 3 of 57 Codex tool inputs and in all 3 it is a mention inside source code.
 * git cannot be wrong about this.
 */
export async function gitInfo(cwd: string): Promise<Git | null> {
  const git = async (...args: string[]): Promise<string | null> => {
    try {
      const { stdout } = await run('git', args, { cwd, timeout: 5000, maxBuffer: 8 << 20 });
      return stdout.trimEnd();
    } catch {
      return null;
    }
  };
  const branch = await git('rev-parse', '--abbrev-ref', 'HEAD');
  if (branch === null) return null;
  return {
    branch,
    head: (await git('rev-parse', '--short', 'HEAD')) ?? '',
    root: (await git('rev-parse', '--show-toplevel')) ?? cwd,
    status: ((await git('status', '--porcelain')) ?? '').split('\n').filter(Boolean).slice(0, 200),
    // Commit subjects are redacted by the caller: people paste tokens into commit
    // messages, and a subject line is prose like any other.
    recent: ((await git('log', '-5', '--format=%h %s')) ?? '').split('\n').filter(Boolean),
  };
}

/**
 * The uncommitted diff, cut at a hunk boundary so the next agent never reads half a hunk.
 *
 * Returned raw. The caller redacts it, and must: a patch that touches a .env is the
 * single likeliest route by which a live credential reaches a handoff, and this text has
 * not been through the import chokepoint.
 */
export async function gitDiff(cwd: string, max = 24_000): Promise<string | undefined> {
  let out: string;
  try {
    const { stdout } = await run('git', ['diff', '--no-color', 'HEAD'], {
      cwd,
      timeout: 10_000,
      maxBuffer: 64 << 20,
    });
    out = stdout;
  } catch {
    return undefined;
  }
  if (!out.trim()) return undefined;
  if (out.length <= max) return out;

  const window = out.slice(0, max);
  // Prefer the last file boundary, then the last hunk boundary. Half a hunk reads as a
  // complete change that is not the change that was made.
  const cut = Math.max(window.lastIndexOf('\ndiff --git '), window.lastIndexOf('\n@@ '));
  const kept = cut > max / 3 ? window.slice(0, cut) : window;
  return `${kept}\n[diff truncated]\n`;
}
