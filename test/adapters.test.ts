import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeAdapter, encodeCwd, summarise } from '../src/adapters/claude.js';
import { CodexAdapter } from '../src/adapters/codex.js';
import { isWhollyInjected, stripInjected } from '../src/adapters/injected.js';
import type { Raw } from '../src/model/event.js';
import {
  CWD,
  cAssistant,
  cCall,
  cCompaction,
  cResult,
  cThinking,
  cUser,
  jsonl,
  xCall,
  xEvent,
  xMessage,
  xMeta,
  xOutput,
  xReasoning,
} from './fixtures/native.js';

let root: string;
let claude: ClaudeAdapter;
let codex: CodexAdapter;

const claudeDir = (cwd = CWD) => path.join(root, 'claude', 'projects', encodeCwd(cwd));
const codexDir = () => path.join(root, 'codex', 'sessions', '2026', '12', '02');

async function putClaude(sessionId: string, records: readonly unknown[], cwd = CWD): Promise<string> {
  const dir = claudeDir(cwd);
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${sessionId}.jsonl`);
  await fs.writeFile(file, jsonl(records));
  return file;
}

async function putCodex(sessionId: string, records: readonly unknown[]): Promise<string> {
  const dir = codexDir();
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `rollout-2026-12-02T10-00-00-${sessionId}.jsonl`);
  await fs.writeFile(file, jsonl(records));
  return file;
}

/** Everything an adapter yields for a whole file. */
async function all(adapter: ClaudeAdapter | CodexAdapter, cwd: string, sessionId: string) {
  const s = await adapter.find(cwd, sessionId);
  expect(s, `${sessionId} should be findable`).not.toBeNull();
  const out: Raw[] = [];
  const res = await adapter.read(s!, 0, (r) => void out.push(r));
  return { events: out, ...res, session: s! };
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), 'baton-adapters-'));
  claude = new ClaudeAdapter({ configDir: path.join(root, 'claude') });
  codex = new CodexAdapter({ home: path.join(root, 'codex') });
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('the Claude cwd encoding', () => {
  it('matches what Claude actually writes', () => {
    expect(encodeCwd('/Users/me/work/my-project')).toBe('-Users-me-work-my-project');
    expect(encodeCwd('/Users/me/PycharmProjects/test/rpc')).toBe('-Users-me-PycharmProjects-test-rpc');
  });

  it('is ambiguous, so a candidate file is believed only after its own cwd agrees', async () => {
    // `/proj/app` and `/proj-app` both encode to `-proj-app`, and both tools write into
    // the same directory. Trusting the directory name hands one project's sessions to
    // another project — including, in a monorepo, a sibling with different credentials.
    expect(encodeCwd('/proj/app')).toBe(encodeCwd('/proj-app'));
    await putClaude('mine', [cUser('ours', { cwd: '/proj/app' })], '/proj/app');
    await putClaude('theirs', [cUser('not ours', { cwd: '/proj-app' })], '/proj/app');

    expect((await claude.list('/proj/app')).map((s) => s.sessionId)).toEqual(['mine']);
    expect(await claude.find('/proj/app', 'theirs')).toBeNull();
  });
});

describe('reading a Claude session', () => {
  it('normalizes each kind of record', async () => {
    await putClaude('s1', [
      cUser('fix the lock', { uuid: 'u1' }),
      cThinking('the heartbeat shares the event loop', { uuid: 'u2', parentUuid: 'u1' }),
      cAssistant('looking at store.ts', { uuid: 'u3', parentUuid: 'u2' }),
      cCall('Bash', { command: 'npm test' }, 'call-1', { uuid: 'u4', parentUuid: 'u3' }),
      cResult('call-1', '12 passed', { uuid: 'u5', parentUuid: 'u4' }),
    ]);
    const { events } = await all(claude, CWD, 's1');
    expect(events.map((e) => e.kind)).toEqual(['user', 'thinking', 'agent', 'call', 'result']);
    expect(events[0]).toMatchObject({ kind: 'user', text: 'fix the lock' });
    expect(events[3]).toMatchObject({ kind: 'call', callId: 'call-1', name: 'Bash' });
    expect(events[4]).toMatchObject({ kind: 'result', callId: 'call-1', output: '12 passed', failed: false });
  });

  it('leaves a subagent’s conversation out of the run', async () => {
    // One Task call can hold hundreds of turns you never saw. Importing them hands the
    // next tool an unrelated agent's whole history as though it were the task.
    await putClaude('s1', [
      cUser('main thread', { uuid: 'u1' }),
      cUser('subagent asked something', { uuid: 'u2', sidechain: true }),
      cAssistant('subagent answered', { uuid: 'u3', sidechain: true }),
      cAssistant('main thread reply', { uuid: 'u4', parentUuid: 'u1' }),
    ]);
    const { events } = await all(claude, CWD, 's1');
    expect(events.map((e) => ('text' in e ? e.text : ''))).toEqual(['main thread', 'main thread reply']);
  });

  it('leaves injected context out, because it is not something you said', async () => {
    await putClaude('s1', [
      cUser('<system-reminder>skills available</system-reminder>', { uuid: 'u1', meta: true }),
      cUser('what I actually typed', { uuid: 'u2' }),
    ]);
    const { events } = await all(claude, CWD, 's1');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ text: 'what I actually typed' });
  });

  it('keeps the compaction summary and accounts for what the tool threw away', async () => {
    await putClaude('s1', [
      cUser('start', { uuid: 'u1' }),
      ...cCompaction('we decided to key runs on sessions; the mtime lock is out', { uuid: 'u2', parentUuid: 'u1' }),
      cUser('carry on', { uuid: 'u3' }),
    ]);
    const { events, dropped } = await all(claude, CWD, 's1');
    expect(events.map((e) => e.kind)).toEqual(['user', 'compaction', 'user']);
    expect(events[1]).toMatchObject({ kind: 'compaction', text: expect.stringContaining('key runs on sessions') });
    // The measured figures from a real session: this one lost 984,197 tokens, and no
    // amount of reading the file brings them back.
    expect(dropped).toBe(1_000_879 - 16_682);
  });

  it('turns an editing tool call into a file change, because its input names the file', async () => {
    await putClaude('s1', [
      cCall('Write', { file_path: '/proj/app/new.ts', content: 'x' }, 'c1', { uuid: 'u1' }),
      cCall('Edit', { file_path: '/proj/app/old.ts', old_string: 'a', new_string: 'b' }, 'c2', { uuid: 'u2' }),
      cCall('Bash', { command: 'rm -rf /proj/app/gone.ts' }, 'c3', { uuid: 'u3' }),
    ]);
    const { events } = await all(claude, CWD, 's1');
    const edits = events.filter((e) => e.kind === 'edit');
    expect(edits).toEqual([
      expect.objectContaining({ path: '/proj/app/new.ts', op: 'add' }),
      expect.objectContaining({ path: '/proj/app/old.ts', op: 'update' }),
    ]);
    // The Bash call is not mined for paths. Guessing file changes out of shell text is
    // what produces a handoff that lies about what was touched.
  });

  it('marks a failed tool result as failed', async () => {
    await putClaude('s1', [cResult('c1', 'ENOENT', { uuid: 'u1', error: true })]);
    const { events } = await all(claude, CWD, 's1');
    expect(events[0]).toMatchObject({ kind: 'result', failed: true });
  });

  it('reads only what is new, from the offset it returned', async () => {
    const file = await putClaude('s1', [cUser('one', { uuid: 'u1' })]);
    const first = await all(claude, CWD, 's1');
    expect(first.events).toHaveLength(1);

    await fs.appendFile(file, jsonl([cUser('two', { uuid: 'u2', parentUuid: 'u1' })]));
    const s = (await claude.find(CWD, 's1'))!;
    const more: Raw[] = [];
    const { offset } = await claude.read(s, first.offset, (r) => void more.push(r));
    expect(more.map((e) => ('text' in e ? e.text : ''))).toEqual(['two']);
    expect(offset).toBe((await fs.stat(file)).size);
  });

  it('skips a record it cannot parse rather than abandoning the import', async () => {
    const file = await putClaude('s1', [cUser('before', { uuid: 'u1' })]);
    await fs.appendFile(file, '{ half written\n');
    await fs.appendFile(file, jsonl([cUser('after', { uuid: 'u2' })]));
    const { events } = await all(claude, CWD, 's1');
    expect(events.map((e) => ('text' in e ? e.text : ''))).toEqual(['before', 'after']);
  });

  it('ignores a session file that is empty', async () => {
    await putClaude('s1', []);
    expect(await claude.list(CWD)).toEqual([]);
  });
});

describe('finding a session by what the listing printed', () => {
  it('accepts the eight characters the listing shows', async () => {
    // The listing prints eight characters and then says to run `baton -s <id> …`. If
    // that cannot be pasted back, the output is telling you to do something that fails.
    await putClaude('48d4c820-7f1a-4b2c-9d3e-5a6b7c8d9e0f', [cUser('hello', { uuid: 'u1' })]);
    await putCodex('01a230f0-aaaa-bbbb-cccc-ddddeeeeffff', [
      xMeta('01a230f0-aaaa-bbbb-cccc-ddddeeeeffff'),
      xMessage('user', 'hi', 1),
    ]);

    expect((await claude.find(CWD, '48d4c820'))?.sessionId).toBe('48d4c820-7f1a-4b2c-9d3e-5a6b7c8d9e0f');
    expect((await codex.find(CWD, '01a230f0'))?.sessionId).toBe('01a230f0-aaaa-bbbb-cccc-ddddeeeeffff');
    // The full id still works.
    expect((await claude.find(CWD, '48d4c820-7f1a-4b2c-9d3e-5a6b7c8d9e0f'))?.sessionId).toBe(
      '48d4c820-7f1a-4b2c-9d3e-5a6b7c8d9e0f',
    );
  });

  it('refuses an ambiguous prefix rather than picking one', async () => {
    // Acting on a different conversation than the one asked for is noticed several
    // turns later, if at all.
    await putClaude('48d4c820-aaaa-1111-2222-333344445555', [cUser('one', { uuid: 'u1' })]);
    await putClaude('48d4c820-bbbb-1111-2222-333344445555', [cUser('two', { uuid: 'u2' })]);
    await expect(claude.find(CWD, '48d4c820')).rejects.toThrow(/matches 2 sessions/);
  });

  it('is nothing at all for a prefix that matches nothing', async () => {
    await putClaude('48d4c820-7f1a-4b2c-9d3e-5a6b7c8d9e0f', [cUser('hello', { uuid: 'u1' })]);
    expect(await claude.find(CWD, 'deadbeef')).toBeNull();
    expect(await codex.find(CWD, 'deadbeef')).toBeNull();
  });

  it('does not let a rollout timestamp pass for a session id', async () => {
    // A rollout filename starts with a timestamp, so an unanchored match can hit that.
    await putCodex('01a230f0-aaaa-bbbb-cccc-ddddeeeeffff', [xMeta('01a230f0-aaaa-bbbb-cccc-ddddeeeeffff')]);
    expect(await codex.find(CWD, '2026-12-02')).toBeNull();
  });
});

describe('the one-line preview', () => {
  it('is the most recent thing you typed, not the first', async () => {
    // The first turn is actively misleading on a long session. Measured on the 154 MB
    // session this was written in: its opening turn was about generating work logs from
    // GitHub commits, weeks before any of this existed. What a session is about is
    // where it is now.
    await putClaude('s1', [
      cUser('originally: generate the July work logs', { uuid: 'u1' }),
      cAssistant('done', { uuid: 'u2', parentUuid: 'u1' }),
      cUser('now: fix the lock so two processes cannot hold it', { uuid: 'u3', parentUuid: 'u2' }),
    ]);
    expect((await claude.list(CWD))[0]!.preview).toBe('now: fix the lock so two processes cannot hold it');

    await putCodex('x1', [xMeta('x1'), xMessage('user', 'first thing', 1), xMessage('user', 'latest thing', 2)]);
    expect((await codex.list(CWD))[0]!.preview).toBe('latest thing');
  });

  it('finds your turn even when the end of the file is one enormous tool result', async () => {
    // The window grows rather than starting large: the common case is a turn within a
    // few kilobytes of the end, and that case should not pay for the uncommon one.
    await putClaude('s1', [
      cUser('the question', { uuid: 'u1' }),
      cResult('c1', 'x'.repeat(400_000), { uuid: 'u2', parentUuid: 'u1' }),
    ]);
    expect((await claude.list(CWD))[0]!.preview).toBe('the question');
  });

  it('does not read its own carried document back as your turn', async () => {
    const s0 = await claude.create('## Carried over\nthe goal', [], { cwd: CWD });
    expect((await claude.find(CWD, s0.sessionId))!.preview).toBeUndefined();
  });

  it('skips what the tool injected and finds the turn underneath', async () => {
    // Measured in a real workspace: Codex's first user-role message was the whole of
    // AGENTS.md, so the preview read "# AGENTS.md instructions for /Users/me/project".
    await putCodex('x1', [
      xMeta('x1'),
      xMessage('developer', 'You are Codex…', 1),
      xMessage('user', '# AGENTS.md instructions for /proj/app\n\n<INSTRUCTIONS>\nrules\n</INSTRUCTIONS>', 2),
      xMessage('user', 'what I actually asked for', 3),
    ]);
    const [session] = await codex.list(CWD);
    expect(session!.preview).toBe('what I actually asked for');
  });

  it('skips a tool result, which is not something you said', async () => {
    await putClaude('s1', [cResult('c1', 'exit 0', { uuid: 'u1' }), cUser('the real question', { uuid: 'u2' })]);
    expect((await claude.list(CWD))[0]!.preview).toBe('the real question');
  });

  it('is absent rather than wrong when there is no turn of yours', async () => {
    await putClaude('s1', [cAssistant('I spoke first, somehow', { uuid: 'u1' })]);
    expect((await claude.list(CWD))[0]).toMatchObject({ sessionId: 's1' });
    expect((await claude.list(CWD))[0]!.preview).toBeUndefined();
  });

  it('cuts to a column budget, because a CJK character takes two of them', () => {
    // 64 characters of Chinese render as 128 columns and wrap, which undoes the
    // alignment the columns are there for.
    expect(summarise('short enough', 56)).toBe('short enough');
    const cjk = summarise('现在帮我做一件事情，我可以提供账号信息，你帮我拉取七月和八月的所有提交', 20);
    expect([...cjk].length).toBeLessThan(12);
    expect(cjk.endsWith('…')).toBe(true);
    const ascii = summarise('a'.repeat(100), 20);
    expect(ascii).toHaveLength(20);
    expect(ascii.endsWith('…')).toBe(true);
  });
});

describe('injected envelopes', () => {
  it('strips every envelope a tool puts inside a turn of yours', () => {
    for (const envelope of [
      '<INSTRUCTIONS>rules</INSTRUCTIONS>',
      '<environment_context><cwd>/p</cwd></environment_context>',
      '<user_instructions>rules</user_instructions>',
      '<system-reminder>a reminder</system-reminder>',
      '<command-message>running</command-message>',
      '<local-command-stdout>output</local-command-stdout>',
      '# AGENTS.md instructions',
      '## CLAUDE.md instructions',
      // Codex writes both forms; a pattern anchored at `instructions` misses the second.
      '# AGENTS.md instructions for /Users/me/project',
    ]) {
      expect(stripInjected(envelope), envelope).toBe('');
      expect(isWhollyInjected(envelope), envelope).toBe(true);
    }
  });

  it('leaves a turn you actually typed completely alone', () => {
    for (const real of ['fix the lock', 'see <INSTRUCTIONS.md> for the rules', 'the <cwd> tag is odd']) {
      expect(stripInjected(real), real).toBe(real);
      expect(isWhollyInjected(real), real).toBe(false);
    }
    expect(isWhollyInjected('')).toBe(false);
  });
});

describe('writing into a Claude session', () => {
  it('leaves an unflagged system reminder out of a user turn', async () => {
    // isMeta covers this on every record seen so far. This is the belt to that braces.
    await putClaude('s1', [
      cUser('<system-reminder>skills available</system-reminder>', { uuid: 'u1' }),
      cUser('<system-reminder>note</system-reminder>\nthe real question', { uuid: 'u2' }),
    ]);
    const { events } = await all(claude, CWD, 's1');
    expect(events).toEqual([expect.objectContaining({ kind: 'user', text: 'the real question' })]);
  });

  it('appends to the session you already have, chaining from its last record', async () => {
    const file = await putClaude('s1', [
      cUser('one', { uuid: 'u1' }),
      cAssistant('two', { uuid: 'u2', parentUuid: 'u1' }),
    ]);
    const s = (await claude.find(CWD, 's1'))!;
    const { from, to } = await claude.append(s, '## Carried over\nthe plan', { cwd: CWD, gitBranch: 'main' });

    expect(from).toBe(s.size);
    expect(to).toBe((await fs.stat(file)).size);
    const lines = (await fs.readFile(file, 'utf8')).trim().split('\n');
    const added = JSON.parse(lines.at(-1)!) as { parentUuid: string; sessionId: string; message: { content: string } };
    // Chained, not orphaned: an appended record with a null parent starts a second chain,
    // and a resumed session then shows only one of them.
    expect(added.parentUuid).toBe('u2');
    expect(added.sessionId).toBe('s1');
    expect(added.message.content).toContain('the plan');
    // Same session id — this is a continuation, not an eleventh session for one task.
    expect(lines).toHaveLength(3);
  });

  it('chains across a compaction, where Claude itself leaves the parent null', async () => {
    await putClaude('s1', [cUser('one', { uuid: 'u1' }), ...cCompaction('summary', { uuid: 'u9', parentUuid: 'u1' })]);
    const s = (await claude.find(CWD, 's1'))!;
    await claude.append(s, 'next', { cwd: CWD });
    const lines = (await fs.readFile(s.path, 'utf8')).trim().split('\n');
    expect((JSON.parse(lines.at(-1)!) as { parentUuid: string }).parentUuid).toBe('u9');
  });

  it('does not read its own handoff back in as a turn you typed', async () => {
    // Without the sentinel the document becomes a user turn, the next document quotes it,
    // and after a few round trips most of the run is baton quoting itself.
    const s0 = await claude.create('## Carried over\nthe goal', [], { cwd: CWD });
    const first = await all(claude, CWD, s0.sessionId);
    expect(first.events).toEqual([]);

    await claude.append(first.session, '## Carried over\nagain', { cwd: CWD });
    const second = await all(claude, CWD, s0.sessionId);
    expect(second.events).toEqual([]);
  });

  it('creates a session Claude can place, with the conversation tail as plain turns', async () => {
    const s = await claude.create(
      '## Carried over\nthe goal',
      [
        { kind: 'user', text: 'do the thing', at: '2026-12-02T10:00:00.000Z', leg: 'l1' },
        { kind: 'agent', text: 'done', at: '2026-12-02T10:01:00.000Z', leg: 'l1' },
        { kind: 'thinking', text: 'private', at: '2026-12-02T10:02:00.000Z', leg: 'l1' },
      ],
      { cwd: CWD, gitBranch: 'main' },
    );
    expect(await claude.find(CWD, s.sessionId)).not.toBeNull();

    const records = (await fs.readFile(s.path, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { type: string; parentUuid: string | null; uuid: string });
    expect(records.map((r) => r.type)).toEqual(['user', 'user', 'assistant']);
    expect(records[0]!.parentUuid).toBeNull();
    // A well-formed chain. A broken one is not a cosmetic problem: a session whose chain
    // breaks is read only up to the break, so most of the handoff silently disappears.
    expect(records[1]!.parentUuid).toBe(records[0]!.uuid);
    expect(records[2]!.parentUuid).toBe(records[1]!.uuid);
    expect((await fs.stat(s.path)).mode & 0o7777).toBe(0o600);
  });

  it('names the command that resumes it', async () => {
    const s = await claude.create('doc', [], { cwd: CWD });
    expect(claude.resumeCommand(s)).toEqual({ bin: 'claude', args: ['--resume', s.sessionId] });
  });
});

describe('reading a Codex session', () => {
  it('reads response_item records and ignores the event_msg copies of them', async () => {
    await putCodex('x1', [
      xMeta('x1'),
      xMessage('user', 'fix the lock', 1),
      xEvent(2),
      xMessage('assistant', 'looking', 3),
      xEvent(4),
    ]);
    const { events } = await all(codex, CWD, 'x1');
    // Two turns, not four. Codex writes the same content twice, in two record types.
    expect(events.map((e) => ('text' in e ? e.text : ''))).toEqual(['fix the lock', 'looking']);
  });

  it('leaves the developer channel out, because it is Codex’s configuration', async () => {
    await putCodex('x1', [
      xMeta('x1'),
      xMessage('developer', 'You are Codex, running in a sandbox. Tools: …', 1),
      xMessage('user', 'what I typed', 2),
    ]);
    const { events } = await all(codex, CWD, 'x1');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'user', text: 'what I typed' });
  });

  it('leaves out the project instructions Codex injects as a user turn', async () => {
    // Found by running it for real, not by reading the format. In a live session the
    // message at index 7 has role "user", is 1,938 characters long, and is entirely
    // AGENTS.md plus an environment block. Imported as-is it became the run's title and
    // would have been handed to the other tool as the task.
    const injected = [
      '# AGENTS.md instructions',
      '',
      '<INSTRUCTIONS>',
      'Use posthog-cli for all PostHog queries.',
      '</INSTRUCTIONS>',
      '<environment_context>',
      '  <cwd>/proj/app</cwd>',
      '  <shell>zsh</shell>',
      '</environment_context>',
    ].join('\n');
    await putCodex('x1', [xMeta('x1'), xMessage('user', injected, 1), xMessage('user', 'what I actually typed', 2)]);

    const { events } = await all(codex, CWD, 'x1');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'user', text: 'what I actually typed' });
  });

  it('keeps a real prompt that arrives after an injected block', async () => {
    // Stripping rather than skipping the whole message. If a tool starts appending the
    // prompt after the environment block — a reasonable thing for it to do — a
    // skip-the-message rule loses what you typed, silently.
    const mixed = '<environment_context>\n  <cwd>/proj/app</cwd>\n</environment_context>\nfix the lock';
    await putCodex('x1', [xMeta('x1'), xMessage('user', mixed, 1)]);
    const { events } = await all(codex, CWD, 'x1');
    expect(events).toEqual([expect.objectContaining({ kind: 'user', text: 'fix the lock' })]);
  });

  it('yields nothing for reasoning, which is opaque', async () => {
    await putCodex('x1', [xMeta('x1'), xReasoning(1)]);
    const { events } = await all(codex, CWD, 'x1');
    expect(events).toEqual([]);
  });

  it('pairs a tool call with its output and notices a failure', async () => {
    await putCodex('x1', [
      xMeta('x1'),
      xCall('exec', 'const r = await sh("npm test")', 'c1', 1),
      xOutput('c1', 'exit code 1\n3 failing', 2),
    ]);
    const { events } = await all(codex, CWD, 'x1');
    expect(events[0]).toMatchObject({ kind: 'call', callId: 'c1', name: 'exec' });
    expect(events[1]).toMatchObject({ kind: 'result', callId: 'c1', failed: true });
  });

  it('does not invent a file change from a tool input that merely mentions apply_patch', async () => {
    // Measured on the local corpus: `apply_patch` appears in 3 of 57 exec inputs, and in
    // all 3 it is a mention inside source code, not a patch. A rule that scans tool text
    // for `*** Update File:` was wrong every single time it fired.
    await putCodex('x1', [
      xMeta('x1'),
      xCall(
        'exec',
        'const text = ALL_TOOLS.filter(x => x.includes("apply_patch"))\n// *** Update File: README.md\n',
        'c1',
        1,
      ),
    ]);
    const { events } = await all(codex, CWD, 'x1');
    expect(events.filter((e) => e.kind === 'edit')).toEqual([]);
  });

  it('places a session by the cwd inside the file, not by its path', async () => {
    await putCodex('x1', [xMeta('x1', CWD), xMessage('user', 'ours', 1)]);
    await putCodex('x2', [xMeta('x2', '/somewhere/else'), xMessage('user', 'theirs', 1)]);
    expect((await codex.list(CWD)).map((s) => s.sessionId)).toEqual(['x1']);
    expect(await codex.find(CWD, 'x2')).toBeNull();
  });

  it('ignores a rollout with no session_meta', async () => {
    await putCodex('x1', [xMessage('user', 'orphan', 1)]);
    expect(await codex.list(CWD)).toEqual([]);
  });

  it('reads only what is new', async () => {
    const file = await putCodex('x1', [xMeta('x1'), xMessage('user', 'one', 1)]);
    const first = await all(codex, CWD, 'x1');
    await fs.appendFile(file, jsonl([xMessage('user', 'two', 2)]));
    const more: Raw[] = [];
    await codex.read((await codex.find(CWD, 'x1'))!, first.offset, (r) => void more.push(r));
    expect(more.map((e) => ('text' in e ? e.text : ''))).toEqual(['two']);
  });
});

describe('writing into a Codex session', () => {
  it('appends with the next ordinal, so nothing shares a position', async () => {
    const file = await putCodex('x1', [xMeta('x1'), xMessage('user', 'one', 1), xMessage('assistant', 'two', 7)]);
    const s = (await codex.find(CWD, 'x1'))!;
    const { from, to } = await codex.append(s, '## Carried over\nthe plan', { cwd: CWD });

    expect(from).toBe(s.size);
    expect(to).toBe((await fs.stat(file)).size);
    const added = (await fs.readFile(file, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { type: string; ordinal: number; payload: Record<string, unknown> })
      .filter((r) => r.ordinal > 7);

    // A whole turn is appended, not a bare message: the interface groups by turn.
    expect(added.map((r) => `${r.type}/${r.payload.type ?? ''}`)).toEqual([
      'event_msg/task_started',
      'response_item/message',
      'event_msg/item_completed',
      'event_msg/task_complete',
    ]);
    // Continuing the sequence from the highest ordinal already in the file, uniquely.
    expect(added.map((r) => r.ordinal)).toEqual([8, 9, 10, 11]);

    const msg = added.find((r) => r.type === 'response_item')!.payload as {
      role: string;
      content: { text: string }[];
    };
    expect(msg.role).toBe('user');
    expect(msg.content[0]!.text).toContain('the plan');
  });

  it('does not read its own handoff back in', async () => {
    const s = await codex.create('## Carried over\nthe goal', [], { cwd: CWD });
    expect((await all(codex, CWD, s.sessionId)).events).toEqual([]);
    await codex.append((await codex.find(CWD, s.sessionId))!, 'again', { cwd: CWD });
    expect((await all(codex, CWD, s.sessionId)).events).toEqual([]);
  });

  it('creates a rollout with the session_meta Codex needs to place it', async () => {
    const s = await codex.create(
      'doc',
      [
        { kind: 'user', text: 'do it', at: '2026-12-02T10:00:00.000Z', leg: 'l1' },
        { kind: 'agent', text: 'did', at: '2026-12-02T10:01:00.000Z', leg: 'l1' },
      ],
      { cwd: CWD },
    );
    const records = (await fs.readFile(s.path, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { type: string; ordinal: number; payload: { cwd?: string; role?: string } });

    expect(records[0]!.type).toBe('session_meta');
    expect(records[0]!.payload.cwd).toBe(CWD);
    // Each turn is a pair, so ordinals advance by two — and stay unique and in order,
    // which is what they are for.
    const ordinals = records.map((r) => r.ordinal);
    expect(ordinals).toEqual([...ordinals].sort((a, b) => a - b));
    expect(new Set(ordinals).size).toBe(ordinals.length);
    expect(records.filter((r) => r.type === 'response_item').map((r) => r.payload.role)).toEqual([
      'user',
      'user',
      'assistant',
    ]);
    expect(await codex.find(CWD, s.sessionId)).not.toBeNull();
    expect((await fs.stat(s.path)).mode & 0o7777).toBe(0o600);
  });

  it('wraps each turn in the records the interface groups by', async () => {
    // The interface renders by *turn*, not by message. Codex projects the rollout into a
    // SQLite history, and items with no turn to belong to draw as an empty window.
    // Measured: six items landed from baton's rollout and `thread_turns` had zero rows,
    // so `codex resume` showed nothing while `codex exec resume` answered correctly.
    await putCodex('real-one', [
      {
        type: 'session_meta',
        ordinal: 0,
        timestamp: '2026-12-03T10:00:00.000Z',
        payload: { id: 'real-one', session_id: 'real-one', cwd: CWD, model_provider: 'openai' },
      },
      {
        type: 'turn_context',
        ordinal: 1,
        timestamp: '2026-12-03T10:00:00.000Z',
        payload: {
          turn_id: 'old',
          cwd: '/elsewhere',
          model: 'gpt-6-luna',
          sandbox_policy: { type: 'workspace-write' },
        },
      },
      xMessage('user', 'hello', 2),
    ]);

    const made = await codex.create('## Carried over\nthe goal', [], { cwd: CWD });
    const records = (await fs.readFile(made.path, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { type: string; ordinal: number; payload: Record<string, unknown> });

    const kinds = records.map((r) => `${r.type}/${r.payload.type ?? ''}`);
    expect(kinds).toEqual([
      'session_meta/',
      'event_msg/task_started',
      'turn_context/',
      'response_item/message',
      'event_msg/item_completed',
      'event_msg/task_complete',
    ]);

    // One turn id ties the boundary records and the context together.
    const started = records.find((r) => r.payload.type === 'task_started')!.payload;
    const done = records.find((r) => r.payload.type === 'task_complete')!.payload;
    const context = records.find((r) => r.type === 'turn_context')!.payload;
    expect(done.turn_id).toBe(started.turn_id);
    expect(context.turn_id).toBe(started.turn_id);
    expect(started.root_turn_id).toBe(started.turn_id);

    // turn_context is inherited for its configuration and corrected for this directory.
    expect(context.model).toBe('gpt-6-luna');
    expect(context.sandbox_policy).toEqual({ type: 'workspace-write' });
    expect(context.cwd).toBe(CWD);

    // Seconds on the task boundary, milliseconds on the item — as in the real records.
    expect(String(started.started_at)).toMatch(/^\d{10}$/);
    const item = records.find((r) => r.payload.type === 'item_completed')!.payload;
    expect(String(item.started_at_ms)).toMatch(/^\d{13}$/);
  });

  it('gives the tail a turn per exchange, so it reads as a conversation', async () => {
    const made = await codex.create(
      'doc',
      [
        { kind: 'user', text: 'asked', at: '2026-12-03T00:00:00Z', leg: 'l' },
        { kind: 'agent', text: 'answered', at: '2026-12-03T00:01:00Z', leg: 'l' },
        { kind: 'user', text: 'asked again', at: '2026-12-03T00:02:00Z', leg: 'l' },
      ],
      { cwd: CWD },
    );
    const records = (await fs.readFile(made.path, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { type: string; ordinal: number; payload: Record<string, unknown> });

    const starts = records.filter((r) => r.payload.type === 'task_started');
    const ends = records.filter((r) => r.payload.type === 'task_complete');
    // The handoff, then the exchange, then the trailing question.
    expect(starts).toHaveLength(3);
    expect(ends).toHaveLength(3);
    expect(new Set(starts.map((r) => r.payload.turn_id)).size).toBe(3);
    // The turn that had a reply records it; the ones that did not say so.
    expect(ends.map((r) => r.payload.last_agent_message)).toEqual(['', 'answered', '']);
    // Ordinals stay unique and ordered across every record of every turn.
    const ordinals = records.map((r) => r.ordinal);
    expect(ordinals).toEqual([...ordinals].sort((a, b) => a - b));
    expect(new Set(ordinals).size).toBe(ordinals.length);
  });

  it('writes the event the interface draws as well as the one the model reads', async () => {
    // A Codex rollout carries each turn twice: `response_item` goes back to the API and
    // `event_msg / item_completed` is what the TUI replays to put the conversation on
    // screen. Writing only the first produced a session where the model had the handoff
    // and the window was empty — `codex exec resume` answered from it correctly while
    // `codex resume` showed nothing.
    const made = await codex.create(
      '## Carried over\nthe goal',
      [
        { kind: 'user', text: 'what I said', at: '2026-12-03T00:00:00Z', leg: 'l' },
        { kind: 'agent', text: 'what it replied', at: '2026-12-03T00:01:00Z', leg: 'l' },
      ],
      { cwd: CWD },
    );

    const records = (await fs.readFile(made.path, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { type: string; ordinal: number; payload: Record<string, unknown> });

    const items = records.filter((r) => r.type === 'response_item');
    const drawn = records.filter((r) => r.payload.type === 'item_completed');
    expect(items).toHaveLength(3);
    expect(drawn).toHaveLength(3);

    const kinds = drawn.map((r) => (r.payload.item as { type: string }).type);
    expect(kinds).toEqual(['UserMessage', 'UserMessage', 'AgentMessage']);

    // Shaped like the real thing, field for field.
    const first = drawn[0]!.payload as Record<string, unknown>;
    expect(first.type).toBe('item_completed');
    expect(first.thread_id).toBe(made.sessionId);
    expect(typeof first.turn_id).toBe('string');
    expect(typeof first.started_at_ms).toBe('number');
    expect((first.item as { content: { type: string; text: string }[] }).content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('the goal'),
    });

    // Ordinals stay unique across both kinds.
    const ordinals = records.map((r) => r.ordinal);
    expect(new Set(ordinals).size).toBe(ordinals.length);
  });

  it('still counts a turn once when reading what it wrote', async () => {
    // Writing both kinds and reading both would double every turn. Reading skips
    // event_msg, which is the whole reason it can be written safely.
    const made = await codex.create(
      '## Carried over\ndoc',
      [{ kind: 'user', text: 'the only turn', at: '2026-12-03T00:00:00Z', leg: 'l' }],
      { cwd: CWD },
    );
    const { events } = await all(codex, CWD, made.sessionId);
    expect(events.filter((e) => 'text' in e && e.text === 'the only turn')).toHaveLength(1);
  });

  it('carries the environment forward in session_meta, or codex refuses the first turn', async () => {
    // A rollout without `model_provider` loads and then fails with
    //   Model provider unavailable — this chat uses model provider "",
    //   which is no longer configured
    // Inherited rather than hardcoded: hardcoding "openai" fixes that one field and
    // still gets the CLI version, the originator and the history mode wrong, and goes
    // stale the next time Codex adds one.
    await putCodex('real-one', [
      {
        type: 'session_meta',
        ordinal: 0,
        timestamp: '2026-12-02T10:00:00.000Z',
        payload: {
          id: 'real-one',
          session_id: 'real-one',
          cwd: CWD,
          model_provider: 'openai',
          cli_version: '0.172.0',
          originator: 'codex_cli_rs',
          source: 'cli',
          thread_source: 'user',
          history_mode: 'paginated',
          creator_user_id: 'user-abc',
        },
      },
      xMessage('user', 'hello', 1),
    ]);

    const made = await codex.create('doc', [], { cwd: CWD });
    const meta = JSON.parse((await fs.readFile(made.path, 'utf8')).split('\n')[0]!) as {
      payload: Record<string, unknown>;
    };
    expect(meta.payload).toMatchObject({
      model_provider: 'openai',
      cli_version: '0.172.0',
      originator: 'codex_cli_rs',
      source: 'cli',
      thread_source: 'user',
      history_mode: 'paginated',
      creator_user_id: 'user-abc',
    });
    // The per-session half is fresh, not copied.
    expect(meta.payload.id).toBe(made.sessionId);
    expect(meta.payload.session_id).toBe(made.sessionId);
    expect(meta.payload.cwd).toBe(CWD);
    expect(meta.payload.runtime_workspace_roots).toEqual([CWD]);
  });

  it('does not inherit from a rollout baton wrote, which would propagate its own mistake', async () => {
    const first = await codex.create('doc', [], { cwd: CWD });
    const second = await codex.create('doc', [], { cwd: CWD });
    for (const s of [first, second]) {
      const meta = JSON.parse((await fs.readFile(s.path, 'utf8')).split('\n')[0]!) as {
        payload: Record<string, unknown>;
      };
      // With nothing of Codex's to copy, the observed defaults — never a blank provider.
      expect(meta.payload.model_provider).toBe('openai');
      expect(meta.payload.originator).not.toBe('baton');
    }
  });

  it('writes no message id, because the API rejects one it did not issue', async () => {
    // Found by resuming a baton-written rollout for real. Every message in a rollout
    // Codex wrote itself carries an id, which makes it look required; those ids came
    // back from the API. A fabricated one is replayed as a user-supplied input item id
    // and the request fails with 400 unsupported_parameter — "This request does not
    // support user-supplied input item IDs." The session loads, shows the right workdir
    // and session id, and then dies on the first turn.
    const created = await codex.create('doc', [{ kind: 'user', text: 'hi', at: '2026-12-02T10:00:00Z', leg: 'l' }], {
      cwd: CWD,
    });
    const file = await putCodex('x1', [xMeta('x1'), xMessage('user', 'one', 1)]);
    await codex.append((await codex.find(CWD, 'x1'))!, 'doc', { cwd: CWD });

    const items = async (p: string) =>
      (await fs.readFile(p, 'utf8'))
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { type: string; payload: Record<string, unknown> })
        .filter((l) => l.type === 'response_item');

    // Everything in a session baton created is baton's.
    const mine = await items(created.path);
    expect(mine.length).toBeGreaterThan(0);
    for (const item of mine) expect(item.payload).not.toHaveProperty('id');

    // In a session Codex wrote, only the record baton appended. The fixture's own
    // records carry an id because real Codex records do, and that is correct.
    const appended = (await items(file)).at(-1)!;
    expect(appended.payload).not.toHaveProperty('id');
    expect(appended.payload.role).toBe('user');
  });

  it('names the command that resumes it', async () => {
    const s = await codex.create('doc', [], { cwd: CWD });
    expect(codex.resumeCommand(s)).toEqual({ bin: 'codex', args: ['resume', s.sessionId] });
  });
});
