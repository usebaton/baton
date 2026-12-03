import { describe, expect, it } from 'vitest';
import type { Checks } from '../src/handoff/checks.js';
import { latestTest, testCommand } from '../src/handoff/checks.js';
import { derive, editedFiles, latestCompaction, relativeTo } from '../src/ledger/derive.js';
import { DOC_MAX, describeCall, fit, renderDoc, renderTranscript } from '../src/ledger/render.js';
import type { Event } from '../src/model/event.js';
import { type LedgerEntry, ORDER, live, newEntryId, subjectKey } from '../src/model/ledger.js';
import { type Run, head, legFor, ownSessions, shortId } from '../src/model/run.js';

const at = '2026-12-02T10:00:00.000Z';
const ev = (body: Partial<Event> & Pick<Event, 'kind'>): Event => ({ at, leg: 'claude:s1', ...body }) as Event;
const entry = (kind: LedgerEntry['kind'], text: string, extra: Partial<LedgerEntry> = {}): LedgerEntry => ({
  id: newEntryId(),
  at,
  by: 'claude',
  kind,
  subject: text,
  text,
  ...extra,
});

const run: Run = {
  version: 1,
  id: 'abcdef012345',
  cwd: '/proj/app',
  title: 'make the lock safe',
  createdAt: at,
  updatedAt: at,
  legs: [
    { tool: 'claude', sessionId: 's1', path: '/n/s1', startedAt: at, importedTo: 0, eventStart: 0 },
    {
      tool: 'codex',
      sessionId: 'x1',
      path: '/n/x1',
      startedAt: at,
      importedTo: 0,
      eventStart: 3,
      seededFrom: { tool: 'claude', sessionId: 's1' },
    },
  ],
  committed: { events: 6, eventBytes: 100, ledgerBytes: 50 },
};

const doc = (over: Partial<Parameters<typeof renderDoc>[0]> = {}) =>
  renderDoc({
    run,
    to: 'codex',
    from: 'claude',
    entries: [],
    tail: [],
    checks: {},
    continuing: false,
    ...over,
  });

describe('the handoff document', () => {
  it('tells the receiving agent what situation it is in', () => {
    expect(doc()).toContain('You are picking up a task');
    expect(doc()).toContain('You cannot see that conversation');
    expect(doc({ continuing: true })).toContain('You are continuing your own session');
    expect(doc({ to: 'claude', from: 'claude' })).toContain('a different account');
    expect(doc()).toContain('abcdef0');
    expect(doc()).toContain('2 sessions');
  });

  it('orders the sections by what costs most to lose', () => {
    const entries = ORDER.map((kind) => entry(kind, `a ${kind}`, { why: 'because' }));
    const headings = [...doc({ entries }).matchAll(/^## (.+)$/gm)].map((m) => m[1]!);
    expect(headings.slice(0, 4)).toEqual([
      'The task',
      'Done means',
      // Third, ahead of decisions. Re-walking a dead end is the most expensive failure a
      // handoff has, and the only one the next agent cannot recover from the code.
      'Already tried, did not work',
      'Decisions and why',
    ]);
  });

  it('shows the why, which is the half the code cannot tell you', () => {
    const text = doc({ entries: [entry('decision', 'pid liveness', { why: 'a heartbeat shares the event loop' })] });
    expect(text).toContain('pid liveness');
    expect(text).toContain('Why: a heartbeat shares the event loop');
  });

  it('attributes an entry to whoever wrote it, except the derived ones', () => {
    expect(doc({ entries: [entry('trap', 'looks fine', { by: 'you' })] })).toContain('_(you)_');
    expect(doc({ entries: [entry('trap', 'looks fine', { by: 'codex' })] })).toContain('_(codex)_');
    const derived = doc({ entries: [entry('trap', 'looks fine', { by: 'derived' })] });
    expect(derived).toContain('looks fine');
    expect(derived).not.toContain('_(derived)_');
  });

  it('carries the other tool’s own compaction summary, and says why it is there', () => {
    const text = doc({ compaction: 'we settled on pid liveness and dropped the heartbeat' });
    expect(text).toContain('summarised when it compacted');
    expect(text).toContain('gone from its session');
    expect(text).toContain('pid liveness');
  });

  it('includes the uncommitted diff as a diff', () => {
    const checks: Checks = { diff: 'diff --git a/x b/x\n@@\n-old\n+new\n' };
    expect(doc({ checks })).toContain('```diff');
    expect(doc({ checks })).toContain('+new');
  });

  it('points at the transcript file when there is one', () => {
    expect(doc({ transcript: '/home/me/.baton/runs/abc/transcript.md' })).toContain('transcript.md');
  });

  it('renders the tail as a conversation, and leaves out what does not belong in one', () => {
    const tail = [
      ev({ kind: 'user', text: 'fix it' }),
      ev({ kind: 'thinking', text: 'private reasoning' }),
      ev({ kind: 'agent', text: 'on it' }),
      ev({ kind: 'call', callId: 'c1', name: 'Bash', input: '{"command":"npm test"}' }),
      ev({ kind: 'result', callId: 'c1', output: 'all good', failed: false }),
      ev({ kind: 'result', callId: 'c2', output: 'exit 1', failed: true }),
      ev({ kind: 'edit', path: 'lock.ts', op: 'update' }),
      ev({ kind: 'compaction', text: 'summary' }),
    ];
    const text = doc({ tail });
    expect(text).toContain('**you:** fix it');
    expect(text).toContain('**agent:** on it');
    expect(text).toContain('npm test');
    expect(text).toContain('**tool failed**');
    // Thinking is long and private to its turn; a successful result is noise; an edit is
    // already in the file inventory; a compaction has its own section.
    expect(text).not.toContain('private reasoning');
    expect(text).not.toContain('all good');
    expect(text).not.toContain('**tool** `edit`');
  });

  it('demotes a heading inside quoted conversation, so it is not a section of the document', () => {
    // An agent that replies in prose with its own headings is normal, and `##` is
    // baton's own structure here. Measured on a real handoff: the outline showed
    // "## 一、你差点踩到的坑" beside "## Files in play" as though baton had put it there.
    const tail = [ev({ kind: 'agent', text: '## My own heading\n\ntext\n\n# Bigger\n\nmore' })];
    const text = doc({ tail });
    const sections = [...text.matchAll(/^## (.+)$/gm)].map((m) => m[1]!);
    // Both of baton's own sections, and nothing the agent's prose introduced.
    expect(sections).toEqual(['What is missing from this', 'How the conversation ended']);
    expect(text).toContain('##### My own heading');
    expect(text).toContain('##### Bigger');
  });

  it('survives a fence inside the content it is fencing', () => {
    const tail = [ev({ kind: 'call', callId: 'c', name: 'Bash', input: 'echo "```"' })];
    const text = doc({ tail });
    const opened = text.match(/^`{4,}/gm);
    expect(opened, 'a longer fence is used so the inner one does not close it').not.toBeNull();
  });
});

describe('saying what is missing', () => {
  it('says the outgoing tool was not asked, when it was not', () => {
    // Without this the document is indistinguishable from one where the agent was asked
    // and had nothing to report, and a reader cannot tell "no dead ends existed" from
    // "nobody was asked".
    const text = doc({ entries: [entry('state', 'on main, clean', { by: 'derived' })] });
    expect(text).toContain('What is missing from this');
    expect(text).toContain('was not asked');
    expect(text).toContain('already tried');
  });

  it('says nothing about it once there is a goal or a dead end', () => {
    expect(doc({ entries: [entry('goal', 'make the lock safe')] })).not.toContain('What is missing');
    expect(doc({ entries: [entry('deadend', 'the heartbeat', { why: 'shared event loop' })] })).not.toContain(
      'What is missing',
    );
  });
});

describe('fitting the document', () => {
  it('drops whole sections from the end and says which', () => {
    const parts = ['# head', '## keep', 'x'.repeat(100), '## drop me', 'y'.repeat(DOC_MAX)];
    const out = fit(parts, 400);
    expect(out).toContain('# head');
    expect(out).toContain('## keep');
    expect(out).not.toContain('y'.repeat(500));
    expect(out).toContain('baton dropped');
    expect(out).toContain('drop me');
    // The note that explains the dropping must not itself be enormous: a section that is
    // one very long line would put that whole line into the explanation.
    expect(out.length).toBeLessThan(600);
  });

  it('keeps the header even when it alone is too long, rather than returning nothing', () => {
    expect(fit(['x'.repeat(1000)], 10)).toHaveLength(1000);
  });

  it('says nothing when everything fits', () => {
    expect(fit(['a', 'b'], 1000)).toBe('a\n\nb');
  });
});

describe('describing a tool call', () => {
  it('shows a command as a command, not as the JSON it was stored in', () => {
    expect(describeCall('{"command":"npm test -- lock"}')).toEqual({ summary: '', body: 'npm test -- lock' });
  });

  it('names the file an editing call touched, and does not inline its content', () => {
    const { summary, body } = describeCall('{"file_path":"/p/lock.ts","content":"the whole file"}');
    expect(summary).toContain('/p/lock.ts');
    expect(summary).toContain('content');
    expect(body).toBe('');
    expect(summary).not.toContain('the whole file');
  });

  it('shows a search pattern and where it looked', () => {
    expect(describeCall('{"pattern":"withLock","path":"src"}').summary).toContain('withLock');
    expect(describeCall('{"pattern":"withLock","path":"src"}').summary).toContain('src');
  });

  it('falls back to the description for a call it has no rule for', () => {
    expect(describeCall('{"description":"look at the lock","prompt":"long"}').summary).toBe('look at the lock');
  });

  it('passes a non-JSON payload straight through, which is what Codex writes', () => {
    expect(describeCall('const r = await sh("npm test")')).toEqual({
      summary: '',
      body: 'const r = await sh("npm test")',
    });
    expect(describeCall('[1,2,3]').body).toBe('[1,2,3]');
    expect(describeCall('{"unknown":123}').body).toBe('{"unknown":123}');
  });
});

describe('the transcript file', () => {
  it('is the whole conversation, titled', () => {
    const text = renderTranscript([ev({ kind: 'user', text: 'one' }), ev({ kind: 'agent', text: 'two' })], 'the task');
    expect(text).toContain('# the task');
    expect(text).toContain('**you:** one');
    expect(text).toContain('**agent:** two');
  });
});

describe('derived facts', () => {
  const git = {
    branch: 'main',
    head: 'abc1234',
    root: '/proj/app',
    status: [' M lock.ts', '?? notes.md'],
    recent: ['abc1234 lock: pid liveness'],
  };

  it('states the branch, the head and how dirty the tree is', () => {
    const [state] = derive({ git }, []);
    expect(state!.text).toContain('On main at abc1234');
    expect(state!.text).toContain('2 paths uncommitted');
  });

  it('says so when the tree is clean', () => {
    expect(derive({ git: { ...git, status: [] } }, [])[0]!.text).toContain('Working tree clean');
  });

  it('marks an untracked file, and says its content is not here', () => {
    const files = derive({ git }, []).find((e) => e.kind === 'file')!;
    expect(files.text).toContain('notes.md (new, untracked)');
    expect(files.text).toContain('lock.ts (M)');
    expect(files.text).toContain('read it from disk');
  });

  it('counts files outside the repository instead of listing them', () => {
    // Measured on a real handoff: 60 entries, 58 of them absolute paths — personal
    // notes, a plan file, and files in a directory that had since been deleted. None
    // were part of the task, and each one read as "this file is in play".
    const files = derive({ git }, [
      '/Users/me/.claude/plans/some-plan.md',
      '/Users/me/.claude/projects/x/memory/MEMORY.md',
      '/elsewhere/gone/README.md',
      '/proj/app/src/real.ts',
    ])!.find((e) => e.kind === 'file')!;

    expect(files.text, 'a file inside the repo is listed').toContain('src/real.ts');
    expect(files.text).not.toContain('/Users/me/.claude/plans/some-plan.md');
    expect(files.text).toContain('3 files outside this repository');
    expect(files.text).toContain("not part of this repository's task");
  });

  it('merges a tool call’s absolute path with git’s relative one', () => {
    const files = derive({ git }, ['/proj/app/lock.ts', '/proj/app/old.ts'])!.find((e) => e.kind === 'file')!;
    // One entry for lock.ts, not two under two names.
    expect(files.text.match(/lock\.ts/g)).toHaveLength(1);
    expect(files.text).toContain('old.ts (edited earlier, clean now)');
  });

  it('accounts for what the tool compacted away, and what baton still holds', () => {
    const entry = derive({ git, dropped: 16_382_397, heldEvents: 30_856 }, []).find((e) =>
      e.text.includes('compacted'),
    )!;
    expect(entry.text).toContain('16,382,397');
    expect(entry.text).toContain('30,856');
    expect(entry.text).toContain('not in its file any more');
  });

  it('derives nothing from git when there is no repository', () => {
    expect(derive({ git: null }, ['/x/y.ts'])).toEqual([]);
  });

  it('gives every derived entry a fixed subject, so a refresh replaces rather than appends', () => {
    const once = derive({ git }, []);
    const twice = derive({ git }, []);
    expect(live([...once, ...twice])).toHaveLength(once.length);
  });
});

describe('relativeTo', () => {
  it('leaves a relative path alone and relativises an absolute one', () => {
    const rel = relativeTo('/proj/app');
    expect(rel('lock.ts')).toBe('lock.ts');
    expect(rel('/proj/app/src/lock.ts')).toBe('src/lock.ts');
  });

  it('returns the original rather than a path that climbs out of the repository', () => {
    // `../../../../tmp/project/lock.ts` for a file inside the repo is not wrong exactly,
    // and is useless.
    expect(relativeTo('/proj/app')('/somewhere/else.ts')).toBe('/somewhere/else.ts');
  });
});

describe('reading facts out of the conversation', () => {
  it('finds the most recent test run and its outcome, and never runs anything', () => {
    const events = [
      ev({ kind: 'call', callId: 'c1', name: 'Bash', input: '{"command":"npm test"}' }),
      ev({ kind: 'result', callId: 'c1', output: 'exit 1', failed: true }),
      ev({ kind: 'call', callId: 'c2', name: 'Bash', input: '{"command":"npm test"}' }),
      ev({ kind: 'result', callId: 'c2', output: '12 passed', failed: false }),
    ];
    expect(latestTest(events)).toEqual({ command: 'npm test', failed: false, output: '12 passed' });
  });

  it('ignores a command that is not a test run', () => {
    const events = [
      ev({ kind: 'call', callId: 'c1', name: 'Bash', input: '{"command":"npm run build"}' }),
      ev({ kind: 'result', callId: 'c1', output: 'built', failed: false }),
    ];
    expect(latestTest(events)).toBeUndefined();
  });

  it('finds the test command inside a shell block, and only the command', () => {
    // Measured on a real handoff: an unanchored pattern matched the sed expression below
    // and recorded the whole 500-character block as "the last test run — passed", which
    // is wrong three ways over: not a test, not that command, and the outcome belonged
    // to something else.
    const block = [
      'export PATH=/usr/bin:$PATH',
      'cd ~/baton',
      `sed -i '' 's/"test": "vitest run"/"test": "vitest run --coverage"/' package.json`,
      'npx biome check --write src test >/dev/null 2>&1',
      "npm test 2>&1 | grep -aE 'Test Files|Tests '",
    ].join('\n');
    expect(testCommand(JSON.stringify({ command: block }))).toBe("npm test 2>&1 | grep -aE 'Test Files|Tests '");
    expect(testCommand(JSON.stringify({ command: 'npm run build && npm test -- lock' }))).toBe('npm test -- lock');
    expect(testCommand(JSON.stringify({ command: 'sudo FOO=1 pytest -k slow' }))).toBe('pytest -k slow');
    // A mention is not a command.
    expect(testCommand(JSON.stringify({ command: 'grep -rn "npm test" docs/' }))).toBeUndefined();
    expect(testCommand(JSON.stringify({ command: 'echo "remember to run vitest"' }))).toBeUndefined();
    // A regex alternation is not a pipeline. Splitting on `|` yields `vitest\\b`, which
    // starts with a runner's name; a real handoff recorded "`vitest\\b` — passed".
    expect(testCommand(JSON.stringify({ command: 'const TEST = /vitest\\b|jest\\b|pytest\\b/;' }))).toBeUndefined();
    // And with no backslash left in it, which is how the second attempt still failed.
    expect(testCommand(JSON.stringify({ command: "const T = /npm test|vitest|jest/;" }))).toBeUndefined();
    // Codex writes the command itself rather than JSON.
    expect(testCommand('cd app && pnpm test')).toBe('pnpm test');
  });

  it('ignores a result whose call it never saw', () => {
    expect(latestTest([ev({ kind: 'result', callId: 'gone', output: 'x', failed: false })])).toBeUndefined();
  });

  it('collects the files an editing call named, once each', () => {
    expect(
      editedFiles([
        ev({ kind: 'edit', path: 'a.ts', op: 'update' }),
        ev({ kind: 'edit', path: 'a.ts', op: 'update' }),
        ev({ kind: 'edit', path: 'b.ts', op: 'add' }),
      ]),
    ).toEqual(['a.ts', 'b.ts']);
  });

  it('takes the newest compaction summary, because it supersedes the older ones', () => {
    expect(
      latestCompaction([ev({ kind: 'compaction', text: 'first' }), ev({ kind: 'compaction', text: 'second' })]),
    ).toBe('second');
    expect(latestCompaction([ev({ kind: 'user', text: 'x' })])).toBeUndefined();
  });
});

describe('the ledger model', () => {
  it('compares subjects loosely, so two phrasings of one subject do not both live forever', () => {
    expect(subjectKey('The lock timeout')).toBe(subjectKey('lock timeout.'));
    expect(subjectKey('a lock')).not.toBe(subjectKey('a latch'));
  });

  it('lets an explicit supersedes retire an entry', () => {
    const old = entry('goal', 'the first idea');
    const next = entry('trap', 'something else', { supersedes: [old.id] });
    expect(live([old, next])).toEqual([next]);
  });

  it('never collapses two dead ends, because each is a separate warning', () => {
    const a = entry('deadend', 'the heartbeat', { subject: 'the lock' });
    const b = entry('deadend', 'the mtime check', { subject: 'the lock' });
    expect(live([a, b])).toHaveLength(2);
  });
});

describe('the run model', () => {
  it('names the legs and the sessions you started yourself', () => {
    expect(shortId(run.id)).toBe('abcdef0');
    expect(head(run)?.tool).toBe('codex');
    expect(legFor(run, 'claude')?.sessionId).toBe('s1');
    expect(legFor(run, 'codex')?.sessionId).toBe('x1');
    // The codex leg was seeded by baton, so it is not a conversation you started.
    expect([...ownSessions(run).entries()]).toEqual([['claude', ['s1']]]);
  });

  it('reports two of your own sessions in one run, which is the thing to warn about', () => {
    const merged: Run = {
      ...run,
      legs: [run.legs[0]!, { ...run.legs[0]!, sessionId: 's2' }],
    };
    expect(ownSessions(merged).get('claude')).toEqual(['s1', 's2']);
  });
});
