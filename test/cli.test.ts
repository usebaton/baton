import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeCwd } from '../src/adapters/claude.js';
import { main, withDefaultCommand } from '../src/cli.js';
import { cAssistant, cCall, cResult, cUser, jsonl } from './fixtures/native.js';

/**
 * The task headings of a listing.
 *
 * A heading is the only line that ends in an age, which is a stabler handle than the
 * word "task": that also appears in the command block underneath.
 */
const headingsOf = (text: string) => text.split('\n').filter((l) => /· \d+\w* ago$/.test(l));
/** The session rows: indented, tool first. */
const rowsOf = (text: string) => text.split('\n').filter((l) => /^ {4,}\d? ?(claude|codex) /.test(l));

const TOOLS = new Set(['claude', 'codex']);
const isTool = (s: string) => TOOLS.has(s);
const rewrite = (...args: string[]) => withDefaultCommand(['node', 'baton', ...args], isTool).slice(2);

describe('a bare tool name means hand it over', () => {
  it('leaves it exactly as typed, because it is a real command', () => {
    expect(rewrite('codex')).toEqual(['codex']);
    expect(rewrite('claude', '--no-launch')).toEqual(['claude', '--no-launch']);
  });

  it('leaves every real verb alone', () => {
    for (const verb of [
      'ls',
      'status',
      'st',
      'note',
      'show',
      'log',
      'doc',
      'forget',
      'prune',
      'doctor',
      'redactions',
      'help',
    ]) {
      expect(rewrite(verb), verb).toEqual([verb]);
      expect(rewrite('-C', '/p', verb), verb).toEqual(['-C', '/p', verb]);
    }
  });
});

describe('a bare invocation means show me what is here', () => {
  it('adds the verb', () => {
    expect(rewrite()).toEqual(['ls']);
  });

  it('keeps a global option and its value ahead of the verb', () => {
    // Getting this wrong turns `baton -C /p` into `baton -C ls /p`, or reads `/p` as
    // the verb and leaves the option without its value.
    expect(rewrite('-C', '/p')).toEqual(['-C', '/p', 'ls']);
    expect(rewrite('--cwd', '/p')).toEqual(['--cwd', '/p', 'ls']);
    expect(rewrite('-s', 'abc')).toEqual(['-s', 'abc', 'ls']);
    expect(rewrite('-r', 'abc')).toEqual(['-r', 'abc', 'ls']);
    expect(rewrite('-C', '/p', 'codex')).toEqual(['-C', '/p', 'codex']);
  });

  it('handles --cwd=/p as the single token it is', () => {
    expect(rewrite('--cwd=/p')).toEqual(['--cwd=/p', 'ls']);
    expect(rewrite('--cwd=/p', 'codex')).toEqual(['--cwd=/p', 'codex']);
  });

  it('puts the verb before a flag that has no verb in front of it', () => {
    // `baton --no-launch` cannot become `--no-launch ls`: commander reads the flag as
    // belonging to the program, not to the subcommand.
    expect(rewrite('--no-launch')).toEqual(['ls', '--no-launch']);
    expect(rewrite('-C', '/p', '--no-launch')).toEqual(['-C', '/p', 'ls', '--no-launch']);
  });

  it('leaves help and version alone', () => {
    for (const flag of ['-h', '--help', '-V', '--version']) expect(rewrite(flag)).toEqual([flag]);
    expect(rewrite('-C', '/p', '--help')).toEqual(['-C', '/p', '--help']);
  });

  it('leaves an unknown word alone, so commander can say what it is', () => {
    expect(rewrite('cdoex')).toEqual(['cdoex']);
    expect(rewrite('status')).toEqual(['status']);
  });

  it('keeps a verb reachable even if a tool were ever named like one', () => {
    // The verb list wins. Today the sets do not overlap, so this is the only thing
    // pinning that precedence.
    const alsoATool = (s: string) => isTool(s) || s === 'show';
    expect(withDefaultCommand(['node', 'baton', 'show'], alsoATool).slice(2)).toEqual(['show']);
  });
});

describe('the commands, run for real', () => {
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

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(tmpdir(), 'baton-cli-'));
    cwd = path.join(root, 'project');
    await fs.mkdir(cwd, { recursive: true });
    process.env.BATON_HOME = path.join(root, 'home');
    process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
    process.env.CODEX_HOME = path.join(root, 'codex');

    const outWrite = process.stdout.write.bind(process.stdout);
    const errWrite = process.stderr.write.bind(process.stderr);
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
      process.stdout.write = outWrite;
      process.stderr.write = errWrite;
    };
  });

  afterEach(async () => {
    restore();
    process.exitCode = 0;
    // `delete`, not `= undefined`: assigning undefined to process.env sets the variable
    // to the *string* "undefined", which then leaks into whatever runs next as a real
    // path. Biome's noDelete autofix makes exactly this mistake here.
    delete process.env.BATON_HOME;
    delete process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CODEX_HOME;
    await fs.rm(root, { recursive: true, force: true });
  });

  async function seed(sessionId = 'c1'): Promise<void> {
    const dir = path.join(root, 'claude', 'projects', encodeCwd(cwd));
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, `${sessionId}.jsonl`),
      jsonl([
        cUser('make the lock safe', { cwd, sessionId, uuid: 'u1' }),
        cAssistant('trying the heartbeat', { cwd, sessionId, uuid: 'u2', parentUuid: 'u1' }),
        cCall('Bash', { command: 'npm test' }, 'x1', { cwd, sessionId, uuid: 'u3', parentUuid: 'u2' }),
        cResult('x1', 'exit 1\n2 failing', { cwd, sessionId, uuid: 'u4', parentUuid: 'u3', error: true }),
      ]),
    );
  }

  it('says plainly when there is nothing here, and what to do about it', async () => {
    const text = await run();
    expect(text).toContain('No Claude Code or Codex sessions');
    expect(text).toContain('Start one');
  });

  it('lists a session, marks the active one, and names the next command', async () => {
    await seed();
    const text = await run();
    expect(text).toContain('1 session in');
    expect(text).toContain('claude');
    expect(text).toContain('c1');
    expect(text).toContain('not tracked yet');
    // Commands as a column, ready to paste, one clause of why each.
    expect(text).toMatch(/baton codex\s+carry the . task into codex and open it there/);
    // One session here, so there is no "carry a different one" to offer.
    expect(text).not.toContain('baton -s <session id>');
  });

  it('answers to status and st, which is what people type', async () => {
    await seed();
    for (const verb of ['status', 'st']) expect(await run(verb), verb).toContain('1 session in');
  });

  it('groups sessions by the task they belong to, not by file order', async () => {
    // The question a listing has to answer is "which of these belong together". A flat
    // list with the run id at the end of each line is technically complete and leaves
    // you matching hex strings by eye.
    await seed('taskA');
    await new Promise((r) => setTimeout(r, 10));
    await seed('taskB');
    await run('-s', 'taskA', 'codex', '--no-ask', '--no-launch');
    await run('-s', 'taskB', 'codex', '--no-ask', '--no-launch');

    const text = await run('status');
    expect(headingsOf(text), 'one heading per task').toHaveLength(2);
    for (const h of headingsOf(text)) expect(h).toContain('task ');
    // One session each and nothing to order, so no step numbers.
    expect(rowsOf(text)).toHaveLength(2);
    for (const r of rowsOf(text)) expect(r).toMatch(/^ {6}claude /);
  });

  it('shows a session baton has never seen as a task of one, in the same order', async () => {
    // It used to have its own section below every task, which broke the one thing the
    // ordering promised: a session touched eighteen hours ago sat under tasks last
    // touched six days ago, and the → marker — which follows recency — landed inside a
    // section headed "not part of any task yet".
    await seed('tracked');
    await run('-s', 'tracked', 'codex', '--no-ask', '--no-launch');
    await new Promise((r) => setTimeout(r, 10));
    await seed('never-seen');

    const text = await run('status');
    expect(text).toContain('not tracked yet');
    expect(text).not.toContain('not part of any task yet');

    const headings = headingsOf(text);
    expect(headings).toHaveLength(2);
    expect(headings[0], 'the newest comes first, tracked or not').toContain('not tracked yet');
    expect(headings[1]).toContain('task ');
  });

  it('puts the task a bare command acts on at the top', async () => {
    // The defect this replaced: → pointed at a row in the last section of the listing,
    // under a heading saying it was not part of any task. Whatever a bare command acts
    // on is the first thing on the screen.
    await seed('old');
    await run('-s', 'old', 'codex', '--no-ask', '--no-launch');
    await new Promise((r) => setTimeout(r, 10));
    await seed('newest');

    const text = await run('status');
    const headings = headingsOf(text);
    expect(headings[0], 'the marked task is the first one listed').toMatch(/^→ /);
    expect(headings[0]).toContain('not tracked yet');
    for (const h of headings.slice(1)) expect(h).not.toMatch(/^→/);
  });

  it('shows the chain with the full id and the command that resumes it', async () => {
    // Neither tool takes a prefix: `claude --resume 48d4c820` says "is not a UUID", and
    // `codex resume 01a1ec93` starts a brand new session and says nothing at all. The
    // listing prints eight characters, so the other twenty-eight have to be reachable
    // somewhere or people end up in an empty session wondering where their work went.
    await seed('c1');
    const text = await run('show');
    expect(text).toContain('you started it');
    expect(text).toContain('claude --resume c1');
  });

  it('shows a few tasks and counts the rest, with --all to lift it', async () => {
    // A real directory had twenty-three sessions and the listing printed every one:
    // thirty-five lines, with the session actually being worked on at line twenty-two.
    for (let i = 0; i < 8; i++) await seed(`s-${i}`);
    const text = await run('status');
    expect(headingsOf(text), 'four tasks shown').toHaveLength(4);
    expect(rowsOf(text)).toHaveLength(4);
    expect(text).toMatch(/…and 4 more sessions\. Show every one: +baton ls --all/);

    const all = await run('status', '--all');
    expect(headingsOf(all)).toHaveLength(8);
    expect(all).not.toContain('more sessions. Show every one');
  });

  it('prints the whole session id, because that is what the command below it takes', async () => {
    // Eight characters was wrong in the one way that only shows up when you use the
    // output: the listing said to run `baton -s <id> …`, and eight characters is not
    // what you had to paste. A prefix does resolve — but a listing that prints one
    // thing and means another is fixed by printing the whole thing.
    const id = 'c1e7a4f0-1111-4222-8333-444455556666';
    await seed(id);
    // A second one, so there is in fact a different session to offer.
    await seed('c2e7a4f0-2222-4333-8444-555566667777');
    const text = await run('status');
    expect(text).toContain(id);
    expect(text).toContain('paste any id above');
  });

  it('shows the ledger it derived without being asked anything', async () => {
    await seed();
    const text = await run('show');
    expect(text).toContain('make the lock safe');
    // Derived from the conversation, with no model call and no git repository here.
    expect(text).toContain('test');
    expect(text).toContain('npm test');
    expect(text).toContain('FAILED');
  });

  it('takes a note, and supersedes it when told the same thing again', async () => {
    await seed();
    expect(await run('note', 'do not touch production')).toContain('Noted on task');
    expect(await run('show')).toContain('do not touch production');

    await run('note', 'lock outside the run dir', '--kind', 'decision', '--why', 'else taking one creates a run');
    const text = await run('show');
    expect(text).toContain('lock outside the run dir');
    expect(text).toContain('else taking one creates a run');
  });

  it('prints the conversation', async () => {
    await seed();
    const text = await run('log');
    expect(text).toContain('make the lock safe');
    expect(text).toContain('npm test');
  });

  it('prints the document it would hand over, and writes no session', async () => {
    await seed();
    const text = await run('doc', 'codex');
    expect(text).toContain('# Carried over by baton');
    expect(text).toContain('make the lock safe');
    // Nothing left behind: codex writes its own session, and a dry run must not even
    // leave the handoff recorded as awaiting one.
    expect(await countRollouts(path.join(root, 'codex'))).toBe(0);
  });

  it('refuses a tool it does not know', async () => {
    await seed();
    await expect(run('doc', 'gemini')).rejects.toThrow(/not a tool/);
  });

  it('hands over without launching, and says how to pick it up', async () => {
    await seed();
    const text = await run('codex', '--no-ask', '--no-launch');
    // Codex takes the handoff as a prompt, so nothing is written for it and the output
    // says so rather than implying a session exists.
    expect(text).toContain('Ready to carry claude c1 into codex.');
    expect(text).toContain('takes the handoff as a prompt');
    // One command to paste, reading the document from where it was written.
    expect(text).toMatch(/Pick it up with: codex "\$\(cat .*handoff-codex\.md\)"/);
  });

  it('says so instead of handing a run to the tool it is already in', async () => {
    await seed();
    const text = await run('claude', '--no-ask', '--no-launch');
    expect(text).toContain('already claude');
    expect(text).toContain('--fresh');
  });

  it('describes a deletion before doing it, and needs --yes', async () => {
    await seed();
    await run('codex', '--no-ask', '--no-launch');
    const dry = await run('forget');
    expect(dry).toContain('Would delete task');
    expect(dry).toContain('--yes');
    expect(await run('show')).toContain('make the lock safe');

    expect(await run('forget', '--yes')).toContain('Forgot task');
    const after = await run();
    expect(after).toContain('not tracked yet');
  });

  it('reports a clean store, and repairs a loose mode when asked', async () => {
    await seed();
    await run('codex', '--no-ask', '--no-launch');
    expect(await run('doctor')).toContain('every file 0600');

    const loose = path.join(process.env.BATON_HOME!, 'runs');
    const [id] = await fs.readdir(loose);
    await fs.chmod(path.join(loose, id!, 'events.jsonl'), 0o644);
    expect(await run('doctor')).toContain('readable beyond you');
    expect(process.exitCode).toBe(1);

    expect(await run('doctor', '--repair')).toContain('tightened');
    expect(await run('doctor')).toContain('every file 0600');
  });

  it('lists what it removed, and nothing when it removed nothing', async () => {
    await seed();
    expect(await run('redactions')).toContain('Nothing was removed');

    const dir = path.join(root, 'claude', 'projects', encodeCwd(cwd));
    await fs.appendFile(
      path.join(dir, 'c1.jsonl'),
      jsonl([cUser('the key is ghp_0123456789abcdefghijklmnopqrstuvwx', { cwd, sessionId: 'c1', uuid: 'u5' })]),
    );
    const text = await run('redactions');
    expect(text).toContain('github-token');
    expect(text).toContain('baton keeps no copy');
  });

  it('removes a run whose file is unreadable', async () => {
    await seed();
    await run('show');
    const runs = path.join(process.env.BATON_HOME!, 'runs');
    const [id] = await fs.readdir(runs);
    await fs.writeFile(path.join(runs, id!, 'run.json'), '{ broken');
    expect(await run('prune')).toContain('Removed 1 unreadable run');
  });

  it('refuses a run id that matches nothing, and names what is here', async () => {
    await seed();
    await expect(run('-r', 'deadbeef', 'show')).rejects.toThrow(/nothing matches deadbeef/);
  });

  it('acts on the session named with -s rather than the newest', async () => {
    await seed('older');
    await new Promise((r) => setTimeout(r, 10));
    await seed('newer');
    const text = await run('-s', 'older', 'show');
    // Both sessions say the same thing, so the proof is in the run: asking for `older`
    // must not adopt `newer`.
    expect(text).toContain('make the lock safe');
    const ids = await fs.readdir(path.join(process.env.BATON_HOME!, 'runs'));
    expect(ids).toHaveLength(1);
  });
});

async function countRollouts(dir: string): Promise<number> {
  let n = 0;
  const walk = async (at: string): Promise<void> => {
    for (const item of await fs.readdir(at, { withFileTypes: true }).catch(() => [])) {
      if (item.isDirectory()) await walk(path.join(at, item.name));
      else if (item.name.startsWith('rollout-')) n++;
    }
  };
  await walk(dir);
  return n;
}
