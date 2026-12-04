import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeCwd } from '../src/adapters/claude.js';
import { main } from '../src/cli.js';
import { cAssistant, cCall, cResult, cUser, jsonl } from './fixtures/native.js';

/**
 * Every command, every flag, each asserted to have an effect you can see.
 *
 * This file exists because two flags were found by the user tripping over them rather
 * than by a test: `baton show <id>` silently ignored its argument and printed the latest
 * task instead, and `baton log 99` swallowed the number. Both are the same failure —
 * input accepted and discarded — and both are invisible unless something checks that the
 * input changed the output.
 *
 * So the rule here is: no assertion that only proves a command did not crash. Each flag
 * has to be shown doing the thing its help text claims.
 */

let root: string;
let cwd: string;
let printed: string[];
let errors: string[];
let restore: () => void;

const run = async (...args: string[]) => {
  printed = [];
  errors = [];
  process.exitCode = 0;
  await main(['node', 'baton', '-C', cwd, ...args]);
  return printed.join('');
};
const stderr = () => errors.join('');

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), 'baton-surface-'));
  cwd = path.join(root, 'project');
  await fs.mkdir(cwd, { recursive: true });
  process.env.BATON_HOME = path.join(root, 'home');
  process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
  process.env.CODEX_HOME = path.join(root, 'codex');

  const o = process.stdout.write.bind(process.stdout);
  const e = process.stderr.write.bind(process.stderr);
  printed = [];
  errors = [];
  process.stdout.write = ((s: string) => {
    printed.push(String(s));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((s: string) => {
    errors.push(String(s));
    return true;
  }) as typeof process.stderr.write;
  restore = () => {
    process.stdout.write = o;
    process.stderr.write = e;
  };
});

afterEach(async () => {
  restore();
  process.exitCode = 0;
  delete process.env.BATON_HOME;
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CODEX_HOME;
  await fs.rm(root, { recursive: true, force: true });
});

async function seed(sessionId: string, turns = 6): Promise<void> {
  const dir = path.join(root, 'claude', 'projects', encodeCwd(cwd));
  await fs.mkdir(dir, { recursive: true });
  const recs: unknown[] = [cUser(`task ${sessionId}`, { cwd, sessionId, uuid: `${sessionId}-0` })];
  for (let i = 1; i < turns; i++) {
    recs.push(
      i % 3 === 1
        ? cAssistant(`reply ${i}`, { cwd, sessionId, uuid: `${sessionId}-${i}` })
        : i % 3 === 2
          ? cCall('Bash', { command: `echo ${i}` }, `c${sessionId}${i}`, { cwd, sessionId, uuid: `${sessionId}-${i}` })
          : cResult(`c${sessionId}${i - 1}`, `out ${i}`, { cwd, sessionId, uuid: `${sessionId}-${i}` }),
    );
  }
  await fs.writeFile(path.join(dir, `${sessionId}.jsonl`), jsonl(recs));
}

describe('global options', () => {
  it('-C acts on the named directory', async () => {
    await seed('c1');
    expect(await run('status')).toContain(cwd);
    const other = path.join(root, 'elsewhere');
    await fs.mkdir(other, { recursive: true });
    printed = [];
    await main(['node', 'baton', '-C', other, 'status']);
    expect(printed.join('')).toContain('No Claude Code or Codex sessions');
  });

  it('-V prints a version and nothing else', async () => {
    await expect(run('-V')).rejects.toThrow();
    expect(printed.join('')).toMatch(/^\d+\.\d+\.\d+\s*$/);
  });

  it('-r targets a task by run id, and rejects one that matches nothing', async () => {
    await seed('c1');
    await run('show');
    const [id] = await fs.readdir(path.join(process.env.BATON_HOME!, 'runs'));
    expect(await run('-r', id!.slice(0, 7), 'show')).toContain('task c1');
    await expect(run('-r', 'deadbeef', 'show')).rejects.toThrow(/nothing matches deadbeef/);
  });

  it('-s targets a session, including by the prefix the listing prints', async () => {
    await seed('older');
    await new Promise((r) => setTimeout(r, 10));
    await seed('newer');
    expect(await run('-s', 'older', 'show')).toContain('task older');
    expect(await run('show')).toContain('task newer');
  });
});

describe('ls / status / st', () => {
  it('answers to all three names with the same output', async () => {
    await seed('c1');
    const a = await run('ls');
    expect(await run('status')).toBe(a);
    expect(await run('st')).toBe(a);
  });

  it('--all lifts the cap on sessions baton has never seen', async () => {
    for (let i = 0; i < 7; i++) await seed(`s${i}`);
    const capped = await run('ls');
    const all = await run('ls', '--all');
    expect(capped.split('\n').filter((l) => /\bs\d-/.test(l) || /\bs\d\b/.test(l))).toHaveLength(5);
    expect(all.split('\n').filter((l) => /\bs\d-/.test(l) || /\bs\d\b/.test(l))).toHaveLength(7);
    expect(all.length).toBeGreaterThan(capped.length);
  });
});

describe('note', () => {
  it('requires text', async () => {
    await seed('c1');
    await expect(run('note')).rejects.toThrow();
  });

  it('defaults to a constraint and records it', async () => {
    await seed('c1');
    expect(await run('note', 'do not touch production')).toContain('as constraint');
    expect(await run('show')).toContain('do not touch production');
  });

  it('-k records the kind asked for', async () => {
    await seed('c1');
    for (const kind of ['goal', 'acceptance', 'decision', 'deadend', 'trap', 'assumption', 'state']) {
      expect(await run('note', `a ${kind} note`, '-k', kind), kind).toContain(`as ${kind}`);
    }
    const shown = await run('show');
    for (const kind of ['goal', 'acceptance', 'decision', 'deadend', 'trap', 'assumption']) {
      expect(shown, kind).toContain(`a ${kind} note`);
    }
  });

  it('-k refuses a kind that is not one, rather than writing it', async () => {
    await seed('c1');
    await expect(run('note', 'x', '-k', 'nonsense')).rejects.toThrow(/nonsense/);
  });

  it('-w records the reason, which is the half that matters for a decision', async () => {
    await seed('c1');
    await run('note', 'lock lives outside the run dir', '-k', 'decision', '-w', 'else taking one creates a run');
    expect(await run('show')).toContain('else taking one creates a run');
  });
});

describe('show', () => {
  it('takes a run id, a session id, or nothing', async () => {
    await seed('c1');
    await run('show');
    const [id] = await fs.readdir(path.join(process.env.BATON_HOME!, 'runs'));
    expect(await run('show', id!.slice(0, 7))).toContain('task c1');
    expect(await run('show', 'c1')).toContain('task c1');
    expect(await run('show')).toContain('task c1');
  });

  it('refuses an id that matches nothing instead of showing the latest', async () => {
    // The exact bug: `baton show deadbeef` printed a different task and said nothing.
    await seed('c1');
    await run('show');
    await expect(run('show', 'deadbeef')).rejects.toThrow(/nothing matches deadbeef/);
  });

  it('takes a session baton has never imported, which is most of the listing', async () => {
    // The assertions above all ran after something had already created a run, which is
    // exactly the state the first use of the tool is not in. Named cold, an untracked
    // session failed — and the error suggested naming a session id to someone who just
    // had. `baton -s <id> show` worked the whole time, which made it worse: the spelling
    // nobody types was the one that worked.
    await seed('never-seen');
    expect(await fs.readdir(path.join(process.env.BATON_HOME!, 'runs')).catch(() => [])).toEqual([]);
    expect(await run('show', 'never-se')).toContain('task never-seen');
  });

  it('names both runs and sessions when nothing matches', async () => {
    await seed('c1');
    await run('show');
    const err = await run('show', 'zzzz').catch((e: Error) => e.message);
    expect(err).toContain('tasks:');
    // Whole ids, one per line — this message is shown exactly when what was typed did
    // not match, so it is read to be copied from.
    expect(err).toMatch(/sessions, newest first:\n {2}claude {2}c1$/m);
  });

  it('prints the chain with a full id and the command that resumes it', async () => {
    await seed('c1');
    const text = await run('show');
    expect(text).toContain('claude --resume c1');
  });
});

describe('log', () => {
  it('-n limits how many events are printed', async () => {
    // `baton log 99` used to be swallowed entirely; `-n` was never checked either.
    await seed('c1', 12);
    await run('show');
    const lines = (n: string) =>
      run('log', '-n', n).then((t) => t.split('\n').filter((l) => /^\d\d:\d\d:\d\d/.test(l)).length);
    const two = await lines('2');
    const ten = await lines('10');
    expect(two).toBeLessThanOrEqual(2);
    expect(ten).toBeGreaterThan(two);
  });

  it('takes an id positionally, and refuses one that matches nothing', async () => {
    await seed('c1');
    await run('show');
    expect(await run('log', 'c1')).toContain('task c1');
    await expect(run('log', '99')).rejects.toThrow(/nothing matches 99/);
  });
});

describe('doc', () => {
  it('requires a tool, and refuses one it does not know', async () => {
    await seed('c1');
    await expect(run('doc')).rejects.toThrow();
    await expect(run('doc', 'gemini')).rejects.toThrow(/not a tool/);
  });

  it('prints the document and writes no session', async () => {
    await seed('c1');
    const text = await run('doc', 'codex');
    expect(text).toContain('# Carried over by baton');
    const rollouts: string[] = [];
    const walk = async (d: string): Promise<void> => {
      for (const e of await fs.readdir(d, { withFileTypes: true }).catch(() => [])) {
        if (e.isDirectory()) await walk(path.join(d, e.name));
        else if (e.name.startsWith('rollout-')) rollouts.push(e.name);
      }
    };
    await walk(path.join(root, 'codex'));
    expect(rollouts).toEqual([]);
  });
});

describe('redactions', () => {
  it('says nothing was removed, then lists what was', async () => {
    await seed('c1');
    expect(await run('redactions')).toContain('Nothing was removed');
    const dir = path.join(root, 'claude', 'projects', encodeCwd(cwd));
    await fs.appendFile(
      path.join(dir, 'c1.jsonl'),
      jsonl([cUser('key is ghp_0123456789abcdefghijklmnopqrstuvwx', { cwd, sessionId: 'c1', uuid: 'c1-x' })]),
    );
    expect(await run('redactions')).toContain('github-token');
  });

  it('takes an id positionally', async () => {
    await seed('c1');
    await run('show');
    expect(await run('redactions', 'c1')).toContain('Nothing was removed');
  });
});

describe('forget', () => {
  it('describes the deletion and does nothing without -y', async () => {
    await seed('c1');
    await run('codex', '--no-ask', '--no-launch');
    const dry = await run('forget');
    expect(dry).toContain('Would delete task');
    expect(await run('show')).toContain('task c1');
  });

  it('--sessions is named in the dry run and deletes only what baton wrote', async () => {
    // Claude, because that is the tool baton writes sessions for; --fresh is the path
    // that makes one.
    await seed('c1');
    const handed = await run('claude', '--no-ask', '--no-launch', '--fresh');
    const written = handed.match(/claude --resume ([0-9a-f-]{36})/)![1]!;
    const dir = path.join(root, 'claude', 'projects', encodeCwd(cwd));
    expect(await fs.stat(path.join(dir, `${written}.jsonl`))).toBeTruthy();

    expect(await run('forget', '--sessions')).toMatch(/session file baton wrote/);
    await run('forget', '--sessions', '-y');

    expect(
      await fs.stat(path.join(dir, `${written}.jsonl`)).catch(() => null),
      'the one baton wrote is gone',
    ).toBeNull();
    // The one you started is never touched.
    expect(await fs.stat(path.join(dir, 'c1.jsonl'))).toBeTruthy();
  });

  it('takes an id positionally', async () => {
    await seed('c1');
    await run('show');
    expect(await run('forget', 'c1')).toContain('Would delete task');
  });
});

describe('prune and doctor', () => {
  it('prune removes an unreadable run', async () => {
    await seed('c1');
    await run('show');
    const runs = path.join(process.env.BATON_HOME!, 'runs');
    const [id] = await fs.readdir(runs);
    await fs.writeFile(path.join(runs, id!, 'run.json'), '{ broken');
    expect(await run('prune')).toContain('Removed 1 unreadable run');
  });

  it('doctor reports, exits non-zero on a real problem, and --repair fixes it', async () => {
    await seed('c1');
    await run('show');
    expect(await run('doctor')).toContain('every file 0600');
    expect(process.exitCode).toBe(0);

    const runs = path.join(process.env.BATON_HOME!, 'runs');
    const [id] = await fs.readdir(runs);
    await fs.chmod(path.join(runs, id!, 'events.jsonl'), 0o644);
    expect(await run('doctor')).toContain('readable beyond you');
    expect(process.exitCode).toBe(1);
    expect(await run('doctor', '--repair')).toContain('tightened');
    expect(await run('doctor')).toContain('every file 0600');
  });
});

describe('baton’s own writing never comes back as yours', () => {
  it('keeps the questionnaire and its answer out of the run', async () => {
    // Every one of these had happened: the questionnaire became the run's title, the
    // conversation tail showed baton interviewing itself, and the JSON answer was
    // imported as a turn of the agent's.
    await seed('c1', 4);
    const dir = path.join(root, 'claude', 'projects', encodeCwd(cwd));
    const { HANDOFF_PROMPT } = await import('../src/ledger/ask.js');
    await fs.appendFile(
      path.join(dir, 'c1.jsonl'),
      jsonl([
        cUser(HANDOFF_PROMPT, { cwd, sessionId: 'c1', uuid: 'q1' }),
        cAssistant('{"tried":["the heartbeat"],"goal":"make the lock safe"}', { cwd, sessionId: 'c1', uuid: 'a1' }),
        // An unmarked one, as written before the sentinel existed.
        cUser(HANDOFF_PROMPT.split('\n').slice(2).join('\n'), { cwd, sessionId: 'c1', uuid: 'q2' }),
      ]),
    );

    const shown = await run('show');
    expect(shown).toContain('task c1');
    expect(shown).not.toContain('handing this task');

    const log = await run('log', '-n', '60');
    expect(log).not.toContain('handing this task');
    expect(log).not.toContain('"tried"');
  });
});

describe('claude and codex', () => {
  it('--no-launch writes the handoff and names the command instead of opening it', async () => {
    await seed('c1');
    const text = await run('codex', '--no-ask', '--no-launch');
    expect(text).toContain('Ready to carry claude c1 into codex.');
    expect(text).toMatch(/Pick it up with: codex "\$\(cat .*handoff-codex\.md\)"/);
    // The document is on disk, so an interrupted launch does not lose a handoff that
    // cost a model turn to make.
    const [id] = await fs.readdir(path.join(process.env.BATON_HOME!, 'runs'));
    const doc = await fs.readFile(path.join(process.env.BATON_HOME!, 'runs', id!, 'handoff-codex.md'), 'utf8');
    expect(doc).toContain('<!-- baton:carried -->');
    expect(doc).toContain('task c1');
  });

  it('--no-ask spends no model turn', async () => {
    await seed('c1');
    await run('codex', '--no-ask', '--no-launch');
    expect(stderr()).not.toContain('asking');
  });

  it('--fresh starts a new session rather than continuing the one that exists', async () => {
    // Claude, because that is the tool baton writes sessions for. Handing a task to the
    // tool it is already in is refused without --fresh.
    await seed('c1');
    expect(await run('claude', '--no-ask', '--no-launch')).toContain('already claude');
    const fresh = await run('claude', '--no-ask', '--no-launch', '--fresh');
    expect(fresh).toContain('a new claude session');
    expect(fresh).not.toContain('claude --resume c1');
  });

  it('--transcript writes the whole conversation and points at it', async () => {
    await seed('c1', 10);
    const text = await run('codex', '--no-ask', '--no-launch', '--transcript');
    const runs = path.join(process.env.BATON_HOME!, 'runs');
    const [id] = await fs.readdir(runs);
    const transcript = path.join(runs, id!, 'transcript.md');
    expect(await fs.stat(transcript)).toBeTruthy();
    expect(await fs.readFile(transcript, 'utf8')).toContain('task c1');
    expect(text).toContain('Full conversation at');
  });

  it('refuses to hand a task to the tool it is already in, and names the way round', async () => {
    await seed('c1');
    const text = await run('claude', '--no-ask', '--no-launch');
    expect(text).toContain('already claude');
    expect(text).toContain('--fresh');
  });
});
