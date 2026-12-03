import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeAdapter, encodeCwd } from '../src/adapters/claude.js';
import { CodexAdapter } from '../src/adapters/codex.js';
import { isLive, liveSession } from '../src/adapters/live.js';
import { doctor, prune } from '../src/doctor.js';
import {
  AlreadyThere,
  type Context,
  SessionLive,
  handTo,
  outgoing,
  pick,
  recent,
  skipPast,
  sync,
  titleOf,
} from '../src/engine.js';
import { Policy } from '../src/redact/policy.js';
import { Store } from '../src/store/store.js';
import { cUser, jsonl, xMessage, xMeta } from './fixtures/native.js';

let root: string;
let cwd: string;
let ctx: Context;

const claudeDir = () => path.join(root, 'claude', 'projects', encodeCwd(cwd));

async function seed(sessionId: string, text = 'do the thing'): Promise<string> {
  await fs.mkdir(claudeDir(), { recursive: true });
  const file = path.join(claudeDir(), `${sessionId}.jsonl`);
  await fs.writeFile(file, jsonl([cUser(text, { cwd, sessionId, uuid: `${sessionId}-1` })]));
  return file;
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), 'baton-engine-'));
  cwd = path.join(root, 'project');
  await fs.mkdir(cwd, { recursive: true });
  ctx = {
    cwd,
    store: new Store(path.join(root, 'home')),
    adapters: {
      claude: new ClaudeAdapter({ configDir: path.join(root, 'claude') }),
      codex: new CodexAdapter({ home: path.join(root, 'codex') }),
    },
    policy: Policy.parse({}),
  };
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('picking a session', () => {
  it('is nothing at all when the directory has none', async () => {
    expect(await pick(ctx)).toBeNull();
    expect(await sync(ctx)).toBeNull();
    await expect(handTo(ctx, 'codex')).rejects.toThrow(/no Claude Code or Codex session/);
  });

  it('is the one most recently touched', async () => {
    await seed('older');
    await new Promise((r) => setTimeout(r, 10));
    await seed('newer');
    expect((await pick(ctx))?.sessionId).toBe('newer');
  });

  it('is the named one when you name it', async () => {
    await seed('older');
    await seed('newer');
    expect((await pick(ctx, { session: 'older' }))?.sessionId).toBe('older');
  });

  it('refuses a session id that is not here, rather than falling back to another', async () => {
    // Falling back would silently act on a different conversation than the one asked for.
    await seed('here');
    await expect(pick(ctx, { session: 'elsewhere' })).rejects.toThrow(/no session elsewhere/);
  });

  it('restricts itself to one tool when asked', async () => {
    await seed('a-claude');
    await fs.mkdir(path.join(root, 'codex', 'sessions', '2026', '12', '02'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'codex', 'sessions', '2026', '12', '02', 'rollout-2026-12-02T10-00-00-x1.jsonl'),
      jsonl([xMeta('x1', cwd), xMessage('user', 'codex side', 1)]),
    );
    expect((await pick(ctx, { tool: 'codex' }))?.sessionId).toBe('x1');
    expect((await pick(ctx, { tool: 'claude' }))?.sessionId).toBe('a-claude');
  });
});

describe('handing over', () => {
  it('refuses to hand a run to the tool it is already in, and names the escape', async () => {
    await seed('c1');
    await expect(handTo(ctx, 'claude')).rejects.toThrow(AlreadyThere);
    // --fresh is the deliberate version of the same thing.
    const fresh = await handTo(ctx, 'claude', { fresh: true });
    expect(fresh.mode).toBe('fresh');
    expect(fresh.to.sessionId).not.toBe('c1');
  });

  it('writes a new session even when one exists, if asked', async () => {
    await seed('c1');
    const first = await handTo(ctx, 'codex');
    const second = await handTo(ctx, 'codex', { fresh: true });
    expect(second.mode).toBe('fresh');
    expect(second.to.sessionId).not.toBe(first.to.sessionId);
  });

  it('writes the whole conversation to a file and points at it, on request', async () => {
    await seed('c1');
    const handed = await handTo(ctx, 'codex', { withTranscript: true });
    expect(handed.transcript).toBeDefined();
    expect(handed.doc).toContain('The full conversation');
    expect(await fs.readFile(handed.transcript!, 'utf8')).toContain('do the thing');
    expect((await fs.stat(handed.transcript!)).mode & 0o7777).toBe(0o600);
  });

  it('reports two of your own sessions in one run, which is the merge to warn about', async () => {
    await seed('c1');
    const first = (await sync(ctx))!;
    expect(first.mixed).toEqual([]);

    // Force the merge a directory-keyed design would cause, and check it is reported.
    await seed('c2', 'something unrelated');
    await ctx.store.withRun(first.run.id, async (r) => {
      const s = (await ctx.adapters.claude.find(cwd, 'c2'))!;
      r.legs.push({
        tool: 'claude',
        sessionId: 'c2',
        path: s.path,
        startedAt: s.startedAt,
        importedTo: 0,
        eventStart: r.committed.events,
      });
    });
    const again = (await sync(ctx, { session: 'c1' }))!;
    expect(again.mixed).toEqual([{ tool: 'claude', sessions: 2 }]);
  });

  it('titles a run from the most recent thing you said, not the first', async () => {
    // A title persists, so the first turn is worse here than as a preview: a 154 MB
    // session opened by asking for work logs from GitHub commits, and that sentence
    // would then label the run for the rest of its life.
    await fs.mkdir(claudeDir(), { recursive: true });
    await fs.writeFile(
      path.join(claudeDir(), 'c1.jsonl'),
      jsonl([
        cUser('originally: generate the July work logs', { cwd, sessionId: 'c1', uuid: 'u1' }),
        cUser('now: make the lock safe against a suspended holder', { cwd, sessionId: 'c1', uuid: 'u2' }),
      ]),
    );
    const run = (await sync(ctx))!.run;
    expect(run.title).toBe('now: make the lock safe against a suspended holder');

    // Once an agent has said what the task is, that is better than either turn.
    const entries = [
      {
        id: 'e1',
        at: '2026-12-03T00:00:00Z',
        by: 'codex' as const,
        kind: 'goal' as const,
        subject: 'the task',
        text: 'make the lock safe against a suspended holder',
      },
    ];
    expect(titleOf(run, entries)).toBe('make the lock safe against a suspended holder');
    expect(titleOf(run, [])).toBe(run.title);
  });

  it('falls back to the directory when nothing was typed', async () => {
    await fs.mkdir(claudeDir(), { recursive: true });
    await fs.writeFile(path.join(claudeDir(), 'c1.jsonl'), jsonl([cUser('', { cwd, sessionId: 'c1', uuid: 'z' })]));
    expect((await sync(ctx))!.run.title).toBe('work in project');
  });

  it('asks the run’s other tool, not whichever session is newest', async () => {
    // These differ in the case that matters: a live Claude session is always the newest,
    // so handing back from Codex looked like a same-tool handoff and asked nobody.
    await seed('c1');
    const handed = await handTo(ctx, 'codex');
    const run = (await ctx.store.load(handed.run.id))!;

    expect((await outgoing(ctx, run, 'claude'))?.sessionId).toBe(handed.to.sessionId);
    expect((await outgoing(ctx, run, 'codex'))?.sessionId).toBe('c1');
    // A run with only this tool's legs has nobody to ask.
    const alone = (await sync(ctx))!.run;
    expect(await outgoing(ctx, { ...alone, legs: alone.legs.filter((l) => l.tool === 'claude') }, 'claude')).toBeNull();
  });

  it('returns the end of the conversation for the log', async () => {
    await seed('c1');
    const run = (await sync(ctx))!.run;
    expect((await recent(ctx, run, 10)).map((e) => ('text' in e ? e.text : ''))).toEqual(['do the thing']);
  });
});

describe('the session baton is running inside', () => {
  it('reads the id out of the environment, for either tool', () => {
    // Verified by reading the environment inside each tool, not from documentation.
    expect(liveSession({ CLAUDE_CODE_SESSION_ID: 'f7e38b82' })).toEqual({ tool: 'claude', sessionId: 'f7e38b82' });
    expect(liveSession({ CODEX_SESSION_ID: '01a239f2' })).toEqual({ tool: 'codex', sessionId: '01a239f2' });
    // Codex carries the same value on a second name.
    expect(liveSession({ CODEX_THREAD_ID: '01a239f2' })).toEqual({ tool: 'codex', sessionId: '01a239f2' });
    expect(liveSession({})).toBeNull();
    expect(liveSession({ CLAUDE_CODE_SESSION_ID: '   ' })).toBeNull();
    expect(isLive({ tool: 'claude', sessionId: 'a' }, { tool: 'claude', sessionId: 'a' })).toBe(true);
    expect(isLive({ tool: 'claude', sessionId: 'a' }, { tool: 'codex', sessionId: 'a' })).toBe(false);
    expect(isLive({ tool: 'claude', sessionId: 'a' }, null)).toBe(false);
  });

  it('refuses to append to it, and names the way round', async () => {
    // Two writers on one JSONL produce no error. Every record stays valid and the file
    // stays parseable; what you get is one conversation that reads as though two people
    // were taking turns without noticing each other.
    await seed('c1');
    await handTo(ctx, 'codex');

    process.env.CLAUDE_CODE_SESSION_ID = 'c1';
    try {
      await expect(handTo(ctx, 'claude')).rejects.toThrow(SessionLive);
      await expect(handTo(ctx, 'claude')).rejects.toThrow(/--fresh/);
      // --fresh writes a new session rather than touching the live one.
      const fresh = await handTo(ctx, 'claude', { fresh: true });
      expect(fresh.mode).toBe('fresh');
      expect(fresh.to.sessionId).not.toBe('c1');
    } finally {
      delete process.env.CLAUDE_CODE_SESSION_ID;
    }
  });

  it('still hands over to the other tool, which is the safe direction', async () => {
    // Handing *away* from the live session only reads it. That direction stays open.
    await seed('c1');
    process.env.CLAUDE_CODE_SESSION_ID = 'c1';
    try {
      const handed = await handTo(ctx, 'codex');
      expect(handed.mode).toBe('fresh');
      expect(handed.from?.sessionId).toBe('c1');
    } finally {
      delete process.env.CLAUDE_CODE_SESSION_ID;
    }
  });
});

describe('skipping past what baton caused the tool to write', () => {
  it('advances the leg past the interrogation, so the questionnaire is not imported', async () => {
    // Measured: `claude --resume <id> -p <prompt>` records the prompt AND the answer as
    // ordinary turns. Without this the next run's title came out as "You are handing
    // this task to a different coding agent that cannot see th".
    const file = await seed('c1', 'the real first thing I said');
    const first = (await sync(ctx))!;
    expect(first.run.title).toBe('the real first thing I said');

    await fs.appendFile(
      file,
      jsonl([
        cUser('You are handing this task to a different coding agent…', { cwd, sessionId: 'c1', uuid: 'q1' }),
        cUser('{"tried":["something"]}', { cwd, sessionId: 'c1', uuid: 'a1' }),
      ]),
    );
    await skipPast(ctx, first.run.id, first.session);

    const again = (await sync(ctx))!;
    expect(again.added).toBe(0);
    const texts = (await ctx.store.tailEvents(again.run, 50)).map((e) => ('text' in e ? e.text : ''));
    expect(texts).toEqual(['the real first thing I said']);
  });

  it('does nothing when the session is gone, rather than failing the handoff', async () => {
    await seed('c1');
    const first = (await sync(ctx))!;
    await fs.rm(path.join(claudeDir(), 'c1.jsonl'));
    await expect(skipPast(ctx, first.run.id, first.session)).resolves.toBeUndefined();
  });

  it('never moves an import mark backwards', async () => {
    await seed('c1');
    const first = (await sync(ctx))!;
    const before = (await ctx.store.load(first.run.id))!.legs[0]!.importedTo;
    await skipPast(ctx, first.run.id, first.session);
    expect((await ctx.store.load(first.run.id))!.legs[0]!.importedTo).toBe(before);
  });
});

describe('doctor', () => {
  it('reports the store, the policy and the runs', async () => {
    await seed('c1');
    await sync(ctx);
    const checks = await doctor(ctx);
    const by = (name: string) => checks.find((c) => c.name === name)!;
    expect(by('store permissions').state).toBe('ok');
    expect(by('redaction').state).toBe('ok');
    expect(by('store integrity').detail).toContain('1 run');
  });

  it('calls redaction being switched off what it is', async () => {
    const off = { ...ctx, policy: Policy.parse({ enabled: false }) };
    const check = (await doctor(off)).find((c) => c.name === 'redaction')!;
    expect(check.state).toBe('bad');
    expect(check.detail).toContain('every handoff carries credentials verbatim');
  });

  it('names a pattern that does not compile, because it is silently ignored', async () => {
    const bad = { ...ctx, policy: Policy.parse({ allow: ['('] }) };
    const check = (await doctor(bad)).find((c) => c.name === 'redaction')!;
    expect(check.state).toBe('warn');
    expect(check.detail).toContain('do not compile');
  });

  it('finds an unreadable run and a marker pointing at nothing, then prunes both', async () => {
    await seed('c1');
    const run = (await sync(ctx))!.run;
    await fs.writeFile(ctx.store.runFile(run.id), '{ broken');
    const check = (await doctor(ctx)).find((c) => c.name === 'store integrity')!;
    expect(check.state).toBe('warn');
    expect(check.detail).toContain('1 unreadable run');
    expect(check.fix).toBe('baton prune');

    const { runs, marks } = await prune(ctx);
    expect(runs).toEqual([run.id]);
    expect(marks).toEqual([run.id]);
    expect((await doctor(ctx)).find((c) => c.name === 'store integrity')!.state).toBe('ok');
  });

  it('repairs a loose mode when asked, and reports it otherwise', async () => {
    await seed('c1');
    const run = (await sync(ctx))!.run;
    await fs.chmod(ctx.store.eventsFile(run.id), 0o644);
    expect((await doctor(ctx)).find((c) => c.name === 'store permissions')!.state).toBe('bad');
    expect((await doctor(ctx, { repair: true })).find((c) => c.name === 'store permissions')!.detail).toContain(
      'tightened',
    );
    expect((await doctor(ctx)).find((c) => c.name === 'store permissions')!.state).toBe('ok');
  });

  it('mentions a lock that is still on disk', async () => {
    await fs.mkdir(path.join(ctx.store.root, 'locks', 'abc'), { recursive: true });
    const check = (await doctor(ctx)).find((c) => c.name === 'locks')!;
    expect(check.detail).toContain('reclaimed automatically');
  });
});
