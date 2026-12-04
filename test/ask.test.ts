import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Adapter, Session } from '../src/adapters/types.js';
import { isCarried } from '../src/adapters/types.js';
import { interrogate } from '../src/handoff/interrogate.js';
import { Answer, HANDOFF_PROMPT, isEmpty, isHandoffAnswer, parseAnswer, toEntries } from '../src/ledger/ask.js';
import { live } from '../src/model/ledger.js';

const full = {
  tried: ['bumped the heartbeat to 5s — a suspended holder still looks alive'],
  decisions: ['lock outside the run directory — otherwise taking a lock creates a run'],
  constraints: ['do not touch production'],
  traps: ['EPERM from process.kill means alive, not dead'],
  assumptions: ['assumed the tool writes one record per turn'],
  goal: 'make the lock safe against a suspended holder',
  acceptance: 'two writers never hold it at once',
  next: 'switch to pid liveness',
};

describe('parsing the handoff answer', () => {
  it('reads a bare object', () => {
    expect(parseAnswer(JSON.stringify(full))).toMatchObject({ goal: full.goal, tried: full.tried });
  });

  it('reads it out of a fenced block', () => {
    expect(parseAnswer(`\`\`\`json\n${JSON.stringify(full)}\n\`\`\``)?.goal).toBe(full.goal);
    expect(parseAnswer(`\`\`\`\n${JSON.stringify(full)}\n\`\`\``)?.goal).toBe(full.goal);
  });

  it('reads it out of surrounding prose, which models produce whatever you ask', () => {
    const raw = `Sure — here is the handoff.\n\n${JSON.stringify(full)}\n\nLet me know if you need more.`;
    expect(parseAnswer(raw)?.goal).toBe(full.goal);
  });

  it('is not confused by a brace inside a string value', () => {
    const raw = `Here you go.\n\n${JSON.stringify({ ...full, goal: 'fix the {weird} parser' })}`;
    expect(parseAnswer(raw)?.goal).toBe('fix the {weird} parser');
  });

  it('gets past a stray brace in the prose before the object', () => {
    // A reply that explains itself first — "note the {} syntax" — puts an unbalanced
    // brace ahead of the answer, and scanning only from the first one finds nothing.
    const raw = `One object, note the {} shape:\n${JSON.stringify(full)}`;
    expect(parseAnswer(raw)?.goal).toBe(full.goal);
  });

  it('clips a long field instead of throwing the whole turn away', () => {
    // A model that answers a paid turn with a 4000-character goal has not failed.
    // Rejecting it spends the turn and hands over nothing.
    const answer = parseAnswer(JSON.stringify({ ...full, goal: 'x'.repeat(4000) }));
    expect(answer?.goal.length).toBeLessThan(1700);
    expect(answer?.goal.endsWith('…')).toBe(true);
    expect(answer?.tried).toEqual(full.tried);
  });

  it('truncates an over-long list rather than rejecting it', () => {
    const answer = parseAnswer(JSON.stringify({ ...full, tried: Array.from({ length: 50 }, (_, i) => `path ${i}`) }));
    expect(answer?.tried).toHaveLength(12);
  });

  it('accepts a single string where a list was asked for', () => {
    expect(parseAnswer(JSON.stringify({ ...full, tried: 'just the one dead end' }))?.tried).toEqual([
      'just the one dead end',
    ]);
  });

  it('flattens an object where a string was asked for, instead of dropping the field', () => {
    const answer = parseAnswer(
      JSON.stringify({ ...full, tried: [{ what: 'the heartbeat', outcome: 'still looked alive' }] }),
    );
    expect(answer?.tried[0]).toContain('the heartbeat');
    expect(answer?.tried[0]).toContain('still looked alive');
  });

  it('ignores keys it did not ask for', () => {
    expect(parseAnswer(JSON.stringify({ ...full, confidence: 0.8, notes: ['x'] }))?.goal).toBe(full.goal);
  });

  it('refuses an answer with nothing real in it', () => {
    expect(parseAnswer('{}')).toBeNull();
    expect(parseAnswer(JSON.stringify({ tried: [], goal: '   ' }))).toBeNull();
    expect(parseAnswer('I cannot help with that.')).toBeNull();
    expect(parseAnswer('')).toBeNull();
    expect(parseAnswer('[1,2,3]')).toBeNull();
    expect(isEmpty(Answer.parse({}))).toBe(true);
  });

  it('carries the sentinel, because the tool records it as a turn you typed', () => {
    // Without it baton's own questionnaire comes back as "what you said". Measured: it
    // became a run's title — "You are handing this task to a different coding agent…" —
    // and the conversation tail showed baton interviewing itself.
    expect(HANDOFF_PROMPT.split('\n')[0]).toBe('<!-- baton:carried -->');
    expect(isCarried(HANDOFF_PROMPT)).toBe(true);
    // And the questionnaire itself is still intact underneath it.
    expect(HANDOFF_PROMPT).toContain('"tried"');
    expect(HANDOFF_PROMPT).toContain('most important');
  });

  it('is recognised by its text too, for the ones written before the sentinel existed', () => {
    // A byte offset covers the session it ran on at that moment. It cannot cover a
    // re-import: delete the run, name the session again, and the offset starts at zero
    // with every past questionnaire still in the file.
    const old = HANDOFF_PROMPT.split('\n').slice(2).join('\n');
    expect(old.startsWith('<!-- baton')).toBe(false);
    expect(isCarried(old), 'an unmarked questionnaire is still baton’s own writing').toBe(true);
    // And an ordinary turn is not.
    expect(isCarried('You are handing me a different problem')).toBe(false);
    expect(isCarried('fix the lock')).toBe(false);
  });

  it('recognises the answer by shape, since baton did not write it and cannot mark it', () => {
    expect(isHandoffAnswer(JSON.stringify(full))).toBe(true);
    expect(isHandoffAnswer(`here you go\n${JSON.stringify(full)}`)).toBe(true);
    // One field is not enough: a turn that happens to contain JSON is not an answer.
    expect(isHandoffAnswer(JSON.stringify({ goal: 'just this' }))).toBe(false);
    expect(isHandoffAnswer(JSON.stringify({ name: 'pkg', version: '1.0.0' }))).toBe(false);
    expect(isHandoffAnswer('no json here at all')).toBe(false);
    expect(isHandoffAnswer(`{"goal":"x"} ${'y'.repeat(30_000)}`)).toBe(false);
  });

  it('asks for the dead ends first, and says they matter most', () => {
    const firstKey = HANDOFF_PROMPT.indexOf('"tried"');
    for (const other of ['"decisions"', '"goal"', '"acceptance"', '"next"']) {
      expect(HANDOFF_PROMPT.indexOf(other), other).toBeGreaterThan(firstKey);
    }
    expect(HANDOFF_PROMPT).toContain('most important');
    expect(HANDOFF_PROMPT).toContain('Do not invent');
  });
});

describe('turning an answer into ledger entries', () => {
  const entries = toEntries(Answer.parse(full), 'claude', 'claude:s1');

  it('splits "what — why" into the two halves', () => {
    const dead = entries.find((e) => e.kind === 'deadend')!;
    expect(dead.text).toBe('bumped the heartbeat to 5s');
    expect(dead.why).toBe('a suspended holder still looks alive');

    const decision = entries.find((e) => e.kind === 'decision')!;
    expect(decision.text).toBe('lock outside the run directory');
    expect(decision.why).toBe('otherwise taking a lock creates a run');
  });

  it('accepts whichever dash the model used, and leaves a plain sentence alone', () => {
    const dashes = toEntries(
      Answer.parse({ tried: ['a - b', 'c – d', 'e — f', 'no reason given here'] }),
      'codex',
      'codex:s1',
    );
    expect(dashes.map((e) => e.why)).toEqual(['b', 'd', 'f', undefined]);
  });

  it('gives the single-valued kinds one subject each, so a later answer replaces them', () => {
    const later = toEntries(Answer.parse({ goal: 'what it turned out to be' }), 'codex', 'codex:s1');
    const kept = live([...entries, ...later]).filter((e) => e.kind === 'goal');
    expect(kept).toHaveLength(1);
    expect(kept[0]!.text).toBe('what it turned out to be');
  });

  it('keeps two different dead ends, because each is a separate warning', () => {
    const more = toEntries(Answer.parse({ tried: ['a different approach — failed differently'] }), 'codex', 'codex:s1');
    expect(live([...entries, ...more]).filter((e) => e.kind === 'deadend')).toHaveLength(2);
  });

  it('records who said it and which session it came from', () => {
    expect(entries.every((e) => e.by === 'claude' && e.leg === 'claude:s1')).toBe(true);
  });
});

describe('interrogating the session being left', () => {
  let root: string;
  const session: Session = {
    tool: 'claude',
    sessionId: 's1',
    path: '/nowhere',
    startedAt: '2026-12-02T00:00:00Z',
    updatedAt: '2026-12-02T00:00:00Z',
    size: 0,
  };

  /** An adapter whose "tool" is a node one-liner, so the real spawn path is exercised. */
  const fake = (script: string): Adapter =>
    ({
      tool: 'claude',
      askCommand: () => ({ bin: process.execPath, args: ['-e', script] }),
    }) as unknown as Adapter;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(tmpdir(), 'baton-ask-'));
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('sends the prompt on stdin and reads the answer off stdout', async () => {
    const seen = path.join(root, 'prompt.txt');
    const script = `
      let s = '';
      process.stdin.on('data', (d) => { s += d; });
      process.stdin.on('end', () => {
        require('fs').writeFileSync(${JSON.stringify(seen)}, s);
        process.stdout.write(${JSON.stringify(JSON.stringify(full))});
      });
    `;
    const result = await interrogate(fake(script), session);
    expect(result).toHaveProperty('answer');
    expect('answer' in result && result.answer.goal).toBe(full.goal);
    // Not in argv: anything there is visible in the process list to every other process.
    expect(await fs.readFile(seen, 'utf8')).toBe(HANDOFF_PROMPT);
  });

  it('degrades to a failure rather than aborting when the tool exits non-zero', async () => {
    const result = await interrogate(fake('process.stderr.write("not logged in\\n"); process.exit(3)'), session);
    expect(result).toEqual({ failed: expect.stringContaining('exited 3') });
    expect('failed' in result && result.failed).toContain('not logged in');
  });

  it('degrades when the answer is not in the handoff format', async () => {
    const result = await interrogate(fake('process.stdout.write("I had a lovely time.")'), session);
    expect(result).toEqual({ failed: expect.stringContaining('did not answer in the handoff format') });
  });

  it('degrades when the tool does not answer in time', async () => {
    const result = await interrogate(fake('setTimeout(() => {}, 60000)'), session, { timeoutMs: 300 });
    expect(result).toEqual({ failed: expect.stringContaining('did not answer within') });
  });

  it('degrades when the tool is not there at all', async () => {
    const missing = {
      tool: 'claude',
      askCommand: () => ({ bin: '/nonexistent/binary', args: [] }),
    } as unknown as Adapter;
    expect(await interrogate(missing, session)).toHaveProperty('failed');
  });
});
