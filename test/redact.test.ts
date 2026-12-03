import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Raw } from '../src/model/event.js';
import { runKey } from '../src/redact/key.js';
import { looksBenign, shannon } from '../src/redact/patterns.js';
import { Policy, badPatterns, loadPolicy } from '../src/redact/policy.js';
import { appendReceipt, read as readReceipt } from '../src/redact/receipt.js';
import { passthrough, redactorFor, token } from '../src/redact/redact.js';
import { ALLOW_WORTHY, BENIGN, SECRETS } from './fixtures/secrets.js';

const KEY = Buffer.alloc(32, 7);
const OTHER = Buffer.alloc(32, 9);
const at = { kind: 'result', field: 'output' } as const;
const policy = (over: Partial<Policy> = {}) => Policy.parse(over);
const r = (over: Partial<Policy> = {}) => redactorFor(KEY, policy(over));

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), 'baton-redact-'));
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('every detector', () => {
  for (const c of SECRETS) {
    it(`catches ${c.name}`, () => {
      const { out, hits } = r().text(c.text, at);
      expect(out, 'the secret must be gone').not.toContain(c.secret);
      expect(hits.map((h) => h.detector)).toContain(c.detector);
      for (const keep of c.keeps ?? []) {
        expect(out, `${keep} must survive`).toContain(keep);
      }
    });
  }

  it('leaves the surrounding text otherwise intact', () => {
    const { out } = r().text('before ghp_0123456789abcdefghijklmnopqrstuvwx after', at);
    expect(out).toMatch(/^before \[redacted:github-token#[a-z2-7]{6}\] after$/);
  });
});

describe('what must not be touched', () => {
  for (const c of BENIGN) {
    it(`leaves ${c.name} exactly as it was`, () => {
      const { out, hits } = r({ entropy: 'all' }).text(c.text, at);
      expect(out).toBe(c.text);
      expect(hits).toEqual([]);
    });
  }

  it('needs an allow entry for a value that is shape-identical to a real credential', () => {
    for (const c of ALLOW_WORTHY) {
      expect(r().text(c.text, at).out, `${c.name} without allow`).not.toBe(c.text);
      expect(r({ allow: [c.allow] }).text(c.text, at).out, `${c.name} with allow`).toBe(c.text);
    }
  });
});

describe('the replacement token', () => {
  it('contains no character that can break a JSON payload, for any detector', () => {
    // Load-bearing. A structured tool payload (a todo list, a plan update) is JSON-parsed
    // by whatever renders it, and that parse failure is swallowed — so a quote inside a
    // tag silently deletes the whole open-tasks section of every handoff.
    const red = r({ entropy: 'all' });
    for (const c of [...SECRETS]) {
      const { out } = red.text(c.text, at);
      for (const tag of out.match(/\[redacted:[^\]]*\]/g) ?? []) {
        expect(tag, c.name).toMatch(/^\[redacted:[a-z-]+#[a-z2-7]{6}\]$/);
      }
    }
    expect(token('kind', 'abc123')).toBe('[redacted:kind#abc123]');
  });

  it('survives a JSON round trip inside a structured payload', () => {
    const red = r();
    const todo = JSON.stringify({
      todos: [{ content: 'rotate ghp_0123456789abcdefghijklmnopqrstuvwx', status: 'pending' }],
    });
    const { out } = red.text(todo, { kind: 'call', field: 'input', toolName: 'Bash' });
    expect(() => JSON.parse(out)).not.toThrow();
    expect(JSON.parse(out).todos[0].status).toBe('pending');
  });
});

describe('tags', () => {
  const uri = 'mongodb+srv://u:exampleOnlyPw123@h/db';

  it('are the same for the same value, so the next agent can see it is one value', () => {
    const red = r();
    const a = red.text(uri, at).out;
    const b = red.text(`again ${uri}`, { kind: 'agent', field: 'text' }).out;
    const tag = a.match(/#([a-z2-7]{6})/)![1];
    expect(b).toContain(`#${tag}`);
  });

  it('differ between runs, so a tag is useless outside the run that made it', () => {
    const mine = r()
      .text(uri, at)
      .out.match(/#([a-z2-7]{6})/)![1];
    const theirs = redactorFor(OTHER, policy())
      .text(uri, at)
      .out.match(/#([a-z2-7]{6})/)![1];
    expect(theirs).not.toBe(mine);
  });

  it('are counted once per distinct value, however many times it appears', () => {
    const red = r();
    red.text(`${uri} ${uri} ${uri}`, at);
    expect(red.hits()).toHaveLength(1);
  });
});

describe('overlapping detectors', () => {
  it('lets the specific one win, so the useful context is kept', () => {
    // Both uri-password and env-assignment match this. uri-password is first in the list
    // and keeps the host and database name, which the next agent needs.
    const { out } = r().text('DATABASE_URL=mongodb+srv://u:exampleOnlyPw123@cluster0.example.net/app', at);
    expect(out).toContain('cluster0.example.net/app');
    expect(out).toContain('DATABASE_URL=mongodb+srv://u:');
    expect(out).not.toContain('exampleOnlyPw123');
  });
});

describe('policy', () => {
  it('defaults to on, tool-scoped entropy, and no lists', () => {
    expect(loadPolicy(path.join(root, 'missing.json'))).toEqual({
      enabled: true,
      entropy: 'tools',
      disable: [],
      allow: [],
      deny: [],
    });
  });

  it('throws on an unreadable policy rather than quietly redacting nothing', async () => {
    // The one failure that has to be loud: you would not discover it until a credential
    // had already been handed to another vendor.
    const f = path.join(root, 'redaction.json');
    await fs.writeFile(f, '{ not json');
    expect(() => loadPolicy(f)).toThrow();
    await fs.writeFile(f, JSON.stringify({ entropy: 'sometimes' }));
    expect(() => loadPolicy(f)).toThrow();
  });

  it('fills in the fields a partial file leaves out', async () => {
    const f = path.join(root, 'redaction.json');
    await fs.writeFile(f, JSON.stringify({ entropy: 'all' }));
    expect(loadPolicy(f)).toMatchObject({ entropy: 'all', enabled: true, disable: [] });
  });

  it('switches off a named detector', () => {
    const text = 'JWT_SECRET=p9Xq2LmNvTbY7wZr4KsH';
    expect(r().text(text, at).out).not.toBe(text);
    expect(r({ disable: ['env-assignment'], entropy: 'off' }).text(text, at).out).toBe(text);
  });

  it('redacts an extra pattern from deny', () => {
    const text = 'internal ACME-QWER token';
    expect(r().text(text, at).out).toBe(text);
    const { out, hits } = r({ deny: ['\\bACME-[A-Z]{4}\\b'] }).text(text, at);
    expect(out).toContain('[redacted:denied#');
    expect(hits[0]!.detector).toBe('deny[0]');
  });

  it('drops a pattern that does not compile instead of failing the handoff, and names it', () => {
    const p = policy({ allow: ['^fine$', '('], deny: ['[a-z'] });
    expect(badPatterns(p)).toEqual(['(', '[a-z']);
    expect(badPatterns(policy())).toEqual([]);
    expect(() => redactorFor(KEY, p).text('anything', at)).not.toThrow();
  });

  it('does nothing at all when disabled', () => {
    const text = 'ghp_0123456789abcdefghijklmnopqrstuvwx';
    const p = passthrough();
    expect(p.text(text, at).out).toBe(text);
    expect(p.hits()).toEqual([]);
  });
});

describe('the entropy pass', () => {
  const dense = 'DEPLOY_TOKEN=7Fq2XmZ9kLpR4vNbT8wYcA3dEuH6gJs';

  it('is on for tool payloads and off for what you typed', () => {
    // Prose is full of long high-entropy strings that are not secrets — pasted traces,
    // base64 images, minified output — and redacting those makes the handoff wrong.
    expect(r({ disable: ['env-assignment'] }).text(dense, { kind: 'result', field: 'output' }).out).not.toBe(dense);
    expect(r({ disable: ['env-assignment'] }).text(dense, { kind: 'user', field: 'text' }).out).toBe(dense);
    expect(
      r({ disable: ['env-assignment'], entropy: 'all' }).text(dense, { kind: 'user', field: 'text' }).out,
    ).not.toBe(dense);
    expect(
      r({ disable: ['env-assignment'], entropy: 'off' }).text(dense, { kind: 'result', field: 'output' }).out,
    ).toBe(dense);
  });

  it('treats = and : the same under a key that says secret', () => {
    // The asymmetry here was an accident dressed up as a boundary. A password written
    // `secret: 'Sup3rS3cretPw99'` fell through both layers: the named rule wanted an `=`,
    // and the entropy pass measured that value at 3.37 against a 3.8 floor.
    for (const text of ["secret: 'Sup3rS3cretPw99'", 'secret=Sup3rS3cretPw99', 'api_key : Sup3rS3cretPw99']) {
      const { out } = r().text(text, at);
      expect(out, text).not.toContain('Sup3rS3cretPw99');
      expect(out, text).toContain('[redacted:env-value#');
    }
  });

  it('catches a short dense password the entropy floor alone would miss', () => {
    // Measured from a live session: a real 16-character production password under a key
    // called `secret`. The floor was 24, so the entropy pass never looked at it.
    const { out } = r().text("    secret: 'Kq7vMnB2xRtW9zPd',", at);
    expect(out).not.toContain('Kq7vMnB2xRtW9zPd');
  });

  it('is not fooled by a key that merely contains the letters of a secret word', () => {
    // Substring matching reads `const resolveArtifactAuthoritySnapshot = async () => {}`
    // as a secret assignment, because "Authority" contains "auth", and redacts `async`.
    for (const text of [
      'const resolveArtifactAuthoritySnapshot = async () => {}',
      'const keyboardShortcut = "cmd+shift+p"',
      'export const passthrough = () => identity',
      'monkeypatch_target = "module.function"',
    ]) {
      expect(r({ entropy: 'all' }).text(text, at).out, text).toBe(text);
    }
  });

  it('only looks in a value position under a key that says secret', () => {
    const notAKey = `commit_message=${'7Fq2XmZ9kLpR4vNbT8wYcA3dEuH6gJs'}`;
    expect(r().text(notAKey, at).out).toBe(notAKey);
  });

  it('measures entropy and recognises the routine shapes', () => {
    expect(shannon('')).toBe(0);
    expect(shannon('aaaaaaaa')).toBe(0);
    expect(shannon('7Fq2XmZ9kLpR4vNbT8wYcA3dEuH6gJs')).toBeGreaterThan(4);
    expect(looksBenign('')).toBe(true);
    expect(looksBenign('e8830f5a1b2c3d4e5f60718293a4b5c6d7e8f901')).toBe(true);
    expect(looksBenign('7Fq2XmZ9kLpR4vNbT8wYcA3dEuH6gJs')).toBe(false);
  });
});

describe('redacting an event', () => {
  const ev = (over: Partial<Raw> & Pick<Raw, 'kind'>): Raw => ({ at: '2026-12-02T00:00:00Z', ...over }) as Raw;
  const leak = 'ghp_0123456789abcdefghijklmnopqrstuvwx';

  it('cleans the text of every kind that has any', () => {
    const red = r();
    for (const kind of ['user', 'agent', 'thinking', 'compaction'] as const) {
      const { out } = red.event(ev({ kind, text: `see ${leak}` }));
      expect('text' in out ? out.text : '').not.toContain(leak);
    }
  });

  it('cleans a call’s input and a result’s output, and nothing else about them', () => {
    const red = r();
    const call = red.event(ev({ kind: 'call', callId: 'c1', name: 'Bash', input: `export T=${leak}` }));
    expect(call.out).toMatchObject({ callId: 'c1', name: 'Bash' });
    expect((call.out as { input: string }).input).not.toContain(leak);

    const res = red.event(ev({ kind: 'result', callId: 'c1', output: leak, failed: true }));
    expect(res.out).toMatchObject({ callId: 'c1', failed: true });
    expect((res.out as { output: string }).output).not.toContain(leak);
  });

  it('leaves a file change completely alone', () => {
    // A path can embed a secret, and redacting it is worse: it breaks the file inventory
    // and tells the next agent a file exists that does not.
    const e = ev({ kind: 'edit', path: '/proj/secret-token-service/main.ts', op: 'update' });
    const { out, hits } = r().event(e);
    expect(out).toEqual(e);
    expect(hits).toEqual([]);
  });

  it('skips the field detectors inside a structured payload', () => {
    // One false positive in a todo list is not a degraded section; the JSON parse fails,
    // the failure is swallowed, and the entire open-tasks list disappears.
    const todo = JSON.stringify({ todos: [{ content: 'rotate the api_key="short"', status: 'pending' }] });
    const { out } = r().event(ev({ kind: 'call', callId: 'c', name: 'TodoWrite', input: todo }));
    expect((out as { input: string }).input).toBe(todo);
  });
});

describe('the run key', () => {
  it('is created once, private, and stable across readers', async () => {
    const dir = path.join(root, 'runs', 'r1');
    const first = await runKey(dir, root);
    const again = await runKey(dir, root);
    expect(first.toString('hex')).toBe(again.toString('hex'));
    expect(first).toHaveLength(32);
    expect((await fs.stat(path.join(dir, 'redaction.key'))).mode & 0o7777).toBe(0o600);
  });

  it('gives concurrent readers the same key, not an empty one', async () => {
    const dir = path.join(root, 'runs', 'r2');
    const keys = await Promise.all(Array.from({ length: 32 }, () => runKey(dir, root)));
    expect(new Set(keys.map((k) => k.toString('hex'))).size).toBe(1);
    expect(keys[0]!.toString('hex')).not.toBe('');
  });
});

describe('the receipt', () => {
  it('records one row per distinct value, with a preview that is not usable', async () => {
    const dir = path.join(root, 'runs', 'r1');
    await fs.mkdir(dir, { recursive: true });
    const red = r();
    red.text('ghp_0123456789abcdefghijklmnopqrstuvwx and ghp_0123456789abcdefghijklmnopqrstuvwx', at);
    red.text('JWT_SECRET=p9Xq2LmNvTbY7wZr4KsH', at);
    await appendReceipt(dir, red.hits());

    const rows = await readReceipt(dir);
    expect(rows).toHaveLength(2);
    expect(rows.map((x) => x.detector).sort()).toEqual(['env-assignment', 'github-pat']);
    for (const row of rows) {
      expect(row.preview).toMatch(/^.{3}….{2}$|^…$/);
      expect(row.preview.length).toBeLessThanOrEqual(6);
    }
    expect((await fs.stat(path.join(dir, 'redactions.jsonl'))).mode & 0o7777).toBe(0o600);
  });

  it('does not duplicate a tag it has already written', async () => {
    const dir = path.join(root, 'runs', 'r1');
    await fs.mkdir(dir, { recursive: true });
    const red = r();
    red.text('ghp_0123456789abcdefghijklmnopqrstuvwx', at);
    await appendReceipt(dir, red.hits());
    await appendReceipt(dir, red.hits());
    expect(await readReceipt(dir)).toHaveLength(1);
  });

  it('is empty rather than failing when there is nothing to record', async () => {
    const dir = path.join(root, 'runs', 'r1');
    await appendReceipt(dir, []);
    expect(await readReceipt(dir)).toEqual([]);
  });

  it('abbreviates a short value to nothing, because three plus two would be most of it', () => {
    const red = r();
    red.text('api_key="abc1"', at);
    expect(red.hits()[0]!.preview).toBe('…');
  });
});
