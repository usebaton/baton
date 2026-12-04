import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeAdapter, encodeCwd } from '../src/adapters/claude.js';
import { CodexAdapter } from '../src/adapters/codex.js';
import { type Context, handTo, survey, sync } from '../src/engine.js';
import { toEntries } from '../src/ledger/ask.js';
import type { LedgerEntry } from '../src/model/ledger.js';
import { live } from '../src/model/ledger.js';
import { Policy } from '../src/redact/policy.js';
import { Store } from '../src/store/store.js';
import { cAssistant, cCall, cResult, cUser, jsonl, xMessage, xMeta } from './fixtures/native.js';

const run = promisify(execFile);

/**
 * A credential planted in the conversation on purpose.
 *
 * Synthetic, and the shape of the thing that really does flow through a coding session:
 * a database URI with the password inline. The last assertion of the round trip greps the
 * entire temporary tree for it, which covers both session files, the run directory, the
 * transcript and anything added later without the test having to know about it.
 */
const SECRET = 'exampleOnlyPw123';
const URI = `mongodb+srv://appuser:${SECRET}@cluster0.example.mongodb.net/example-db`;

let root: string;
let cwd: string;
let ctx: Context;

async function git(...args: string[]): Promise<void> {
  await run('git', args, { cwd });
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), 'baton-e2e-'));
  cwd = path.join(root, 'project');
  await fs.mkdir(cwd, { recursive: true });
  await git('init', '-q');
  await git('config', 'user.email', 'test@example.com');
  await git('config', 'user.name', 'test');
  await fs.writeFile(path.join(cwd, 'lock.ts'), 'export const timeout = 30_000;\n');
  await git('add', '-A');
  await git('commit', '-q', '-m', 'first');

  ctx = {
    cwd,
    store: new Store(path.join(root, 'baton')),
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

/** A Claude session that looks like real work: a dead end, a secret, and a file change. */
async function seedClaude(sessionId = 'claude-1'): Promise<string> {
  const dir = path.join(root, 'claude', 'projects', encodeCwd(cwd));
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${sessionId}.jsonl`);
  await fs.writeFile(
    file,
    jsonl([
      cUser('the lock lets two processes write at once; fix it', { cwd, sessionId, uuid: 'u1' }),
      cAssistant('I will try bumping the heartbeat interval down to 5s.', {
        cwd,
        sessionId,
        uuid: 'u2',
        parentUuid: 'u1',
      }),
      cCall('Bash', { command: 'npm test' }, 'c1', { cwd, sessionId, uuid: 'u3', parentUuid: 'u2' }),
      cResult('c1', 'exit 1\n2 failing: a suspended process still looks alive', {
        cwd,
        sessionId,
        uuid: 'u4',
        parentUuid: 'u3',
        error: true,
      }),
      cAssistant('That does not work — the heartbeat shares the event loop with the critical section.', {
        cwd,
        sessionId,
        uuid: 'u5',
        parentUuid: 'u4',
      }),
      cCall('Bash', { command: `psql ${URI} -c 'select 1'` }, 'c2', { cwd, sessionId, uuid: 'u6', parentUuid: 'u5' }),
      cResult('c2', `connected to ${URI}`, { cwd, sessionId, uuid: 'u7', parentUuid: 'u6' }),
      cCall('Edit', { file_path: path.join(cwd, 'lock.ts'), old_string: 'a', new_string: 'b' }, 'c3', {
        cwd,
        sessionId,
        uuid: 'u8',
        parentUuid: 'u7',
      }),
      cUser('try pid liveness instead', { cwd, sessionId, uuid: 'u9', parentUuid: 'u8' }),
    ]),
  );
  return file;
}

describe('a full round trip', () => {
  it('carries the task to codex, then back into the same claude session', async () => {
    const claudeFile = await seedClaude();
    // An uncommitted change, so the diff section has something in it.
    await fs.writeFile(path.join(cwd, 'lock.ts'), 'export const timeout = 10_000;\n');

    // ---- claude -> codex. Codex takes the document as a prompt and writes its own
    // session; baton writes nothing for it, because a synthesized rollout opens empty.
    const toCodex = await handTo(ctx, 'codex');
    expect(toCodex.mode).toBe('prompt');
    expect(toCodex.to).toBeNull();
    expect(toCodex.from?.tool).toBe('claude');
    const doc = toCodex.resume.args.at(-1)!;
    expect(doc).toContain('<!-- baton:carried -->');
    expect(doc).toContain('# Carried over by baton');
    expect(doc).toContain('the lock lets two processes write at once');
    expect(doc).toContain('lock.ts');
    expect(toCodex.resume).toEqual({ bin: 'codex', args: [doc] });

    // The planted credential is gone from the document and replaced by a stable tag.
    expect(doc).not.toContain(SECRET);
    expect(doc).toContain('[redacted:uri-password#');
    // …and the parts the next agent needs are still there.
    expect(doc).toContain('cluster0.example.mongodb.net');

    // ---- codex does the work. It records the document as the first thing said, which
    // is what lets baton recognise this session as the one its handoff produced.
    const dir = path.join(root, 'codex', 'sessions', '2026', '12', '04');
    await fs.mkdir(dir, { recursive: true });
    const codexFile = path.join(dir, 'rollout-2026-12-04T10-00-00-cx-1.jsonl');
    await fs.writeFile(
      codexFile,
      jsonl([
        xMeta('cx-1', cwd),
        xMessage('user', doc, 1),
        xMessage('assistant', 'pid liveness works; process.kill(pid, 0) with EPERM counted as alive', 2),
        xMessage('user', 'now move the lock out of the run directory', 3),
      ]),
    );

    // ---- codex -> claude. Claude already has a session here, so it continues.
    const before = (await fs.readFile(claudeFile, 'utf8')).trim().split('\n').length;
    const toClaude = await handTo(ctx, 'claude');
    expect(toClaude.mode).toBe('continue');
    // The same session id. This is the thing a copy-per-handoff design cannot do.
    expect(toClaude.to!.sessionId).toBe('claude-1');
    expect(toClaude.to!.path).toBe(claudeFile);
    // And it knows the work came from codex, which is what the document says.
    expect(toClaude.from?.tool).toBe('codex');

    const after = (await fs.readFile(claudeFile, 'utf8')).trim().split('\n');
    expect(after).toHaveLength(before + 1);
    // Everything that was there before is untouched, byte for byte.
    const original = after.slice(0, before);
    expect(original.map((l) => (JSON.parse(l) as { uuid?: string }).uuid).filter(Boolean)).toEqual([
      'u1',
      'u2',
      'u3',
      'u4',
      'u5',
      'u6',
      'u7',
      'u8',
      'u9',
    ]);
    // And the appended turn chains onto the last of them.
    const added = JSON.parse(after.at(-1)!) as { parentUuid: string; message: { content: string } };
    expect(added.parentUuid).toBe('u9');
    // What codex did comes back with it.
    expect(added.message.content).toContain('pid liveness');
    expect(added.message.content).toContain('move the lock out of the run directory');

    // ---- one run, two legs: the session you started and the one codex wrote, adopted
    // by the document it opens with. Two runs here would mean the first half's ledger
    // was left behind.
    const runs = await ctx.store.forCwd(cwd);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.legs.map((l) => `${l.tool}:${l.sessionId}`)).toEqual(['claude:claude-1', 'codex:cx-1']);
    expect(runs[0]!.pending).toEqual([]);
    expect(runs[0]!.legs[0]!.importedTo).toBe((await fs.stat(claudeFile)).size);

    // ---- nothing baton wrote holds the credential.
    expect(await grep(path.join(root, 'baton'), SECRET), 'the run store').toEqual([]);
    expect(after.at(-1)!, 'the turn baton appended').not.toContain(SECRET);
  });

  it('does not grow the document on every round trip', async () => {
    // Without the sentinel on what baton writes — and on the prompt it sends — the next
    // import reads the handoff back in as a turn you typed, the following document
    // quotes it, and three trips later most of the run is baton quoting itself.
    await seedClaude();
    const dir = path.join(root, 'codex', 'sessions', '2026', '12', '04');
    await fs.mkdir(dir, { recursive: true });
    const codexFile = path.join(dir, 'rollout-2026-12-04T10-00-00-cx-1.jsonl');

    const sizes: number[] = [];
    for (let i = 0; i < 3; i++) {
      const toCodex = await handTo(ctx, 'codex');
      const doc = toCodex.resume.args.at(-1)!;
      sizes.push(doc.length);

      // Codex writes the session the first time and appends to it afterwards.
      const turn = [xMessage('user', doc, 10 + i * 3), xMessage('assistant', `round ${i}`, 11 + i * 3)];
      if (i === 0) await fs.writeFile(codexFile, jsonl([xMeta('cx-1', cwd), ...turn]));
      else await fs.appendFile(codexFile, jsonl(turn));

      const back = await handTo(ctx, 'claude');
      sizes.push(back.doc.length);
      await fs.appendFile(
        back.to!.path,
        jsonl([cUser(`and again ${i}`, { cwd, sessionId: 'claude-1', uuid: `x${i}`, parentUuid: 'u9' })]),
      );
    }

    expect(sizes).toHaveLength(6);
    // Growth comes from real new turns, not from the document feeding on itself.
    expect(Math.max(...sizes)).toBeLessThan(sizes[0]! * 2.5);

    const events = await ctx.store.tailEvents((await ctx.store.forCwd(cwd))[0]!, 500);
    const carried = events.filter((e) => 'text' in e && e.text.includes('Carried over by baton'));
    expect(carried, 'baton never imports its own handoff').toEqual([]);
    // And still one session per tool after three round trips.
    expect((await ctx.store.forCwd(cwd))[0]!.legs).toHaveLength(2);
  });

  it('keeps two sessions in one directory as two runs that never see each other', async () => {
    // The thing a directory-keyed store gets wrong, and the reason for every design
    // decision about run identity.
    await seedClaude('terminal-a');
    await new Promise((r) => setTimeout(r, 10));
    const dir = path.join(root, 'claude', 'projects', encodeCwd(cwd));
    await fs.writeFile(
      path.join(dir, 'terminal-b.jsonl'),
      jsonl([cUser('completely unrelated: write the README', { cwd, sessionId: 'terminal-b', uuid: 'b1' })]),
    );

    const rows = await survey(ctx);
    expect(rows.map((r) => r.session.sessionId).sort()).toEqual(['terminal-a', 'terminal-b']);

    const a = await sync(ctx, { session: 'terminal-a' });
    const b = await sync(ctx, { session: 'terminal-b' });
    expect(a!.run.id).not.toBe(b!.run.id);

    const handed = await handTo(ctx, 'codex', { session: 'terminal-b' });
    expect(handed.doc).toContain('write the README');
    expect(handed.doc).not.toContain('two processes write at once');
  });

  it('imports only what is new on the second look', async () => {
    const file = await seedClaude();
    const first = await sync(ctx);
    expect(first!.added).toBeGreaterThan(0);

    const again = await sync(ctx);
    expect(again!.added).toBe(0);

    await fs.appendFile(
      file,
      jsonl([cUser('one more thing', { cwd, sessionId: 'claude-1', uuid: 'u10', parentUuid: 'u9' })]),
    );
    const third = await sync(ctx);
    expect(third!.added).toBe(1);
    expect(third!.run.id).toBe(first!.run.id);
  });

  it('puts what did not work ahead of everything else it knows', async () => {
    await seedClaude();
    const answers = toEntries(
      {
        tried: ['bumped the heartbeat to 5s — a suspended process still looks alive, so both writers proceed'],
        decisions: ['lock lives outside the run directory — otherwise taking a lock creates a run'],
        constraints: [],
        traps: ['process.kill(pid, 0) throws EPERM for a live process you do not own'],
        assumptions: [],
        goal: 'make the lock safe against a suspended holder',
        acceptance: 'two writers never hold it at once',
        next: 'switch to pid liveness',
      },
      'claude',
      'claude:claude-1',
    );
    const handed = await handTo(ctx, 'codex', { answers });

    const headings = [...handed.doc.matchAll(/^## (.+)$/gm)].map((m) => m[1]!);
    expect(headings[0]).toBe('The task');
    expect(headings[1]).toBe('Done means');
    // Third, ahead of decisions, the diff and the conversation. A dead end is the one
    // thing in a handoff that exists in no searchable form anywhere else.
    expect(headings[2]).toBe('Already tried, did not work');
    expect(handed.doc).toContain('a suspended process still looks alive');
    expect(handed.doc).toContain('Why:');
  });

  it('supersedes a later answer about the same thing instead of keeping both', async () => {
    await seedClaude();
    const say = (goal: string) =>
      toEntries(
        { tried: [], decisions: [], constraints: [], traps: [], assumptions: [], goal, acceptance: '', next: '' },
        'claude',
        'claude:claude-1',
      );
    await handTo(ctx, 'codex', { answers: say('the first understanding of the task') });
    const second = await handTo(ctx, 'claude', { answers: say('what the task turned out to be'), fresh: true });

    const goals = live(await ctx.store.readLedger(second.run)).filter((e: LedgerEntry) => e.kind === 'goal');
    expect(goals).toHaveLength(1);
    expect(goals[0]!.text).toBe('what the task turned out to be');
    expect(second.doc).not.toContain('the first understanding');
  });
});

/** Every file under `dir` whose bytes contain `needle`. */
async function grep(dir: string, needle: string): Promise<string[]> {
  const hits: string[] = [];
  const walk = async (at: string): Promise<void> => {
    for (const item of await fs.readdir(at, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(at, item.name);
      if (item.isDirectory()) {
        await walk(full);
        continue;
      }
      const buf = await fs.readFile(full).catch(() => null);
      if (buf?.includes(needle)) hits.push(full);
    }
  };
  await walk(dir);
  return hits;
}
