import { createHmac } from 'node:crypto';
import type { Raw } from '../model/event.js';
import {
  DETECTORS,
  ENTROPY_LEN,
  ENTROPY_MIN,
  VALUE_POSITION,
  type Where,
  benignValue,
  keySaysSecret,
  shannon,
} from './patterns.js';
import { type Policy, compile } from './policy.js';

export interface Hit {
  tag: string;
  detector: string;
  kind: string;
  /** Enough to recognise which value it was, not enough to use it. */
  preview: string;
  where: Where;
}

export interface Redactor {
  text(s: string, w: Where): { out: string; hits: Hit[] };
  event(e: Raw): { out: Raw; hits: Hit[] };
  /** Everything removed so far, one entry per distinct value. */
  hits(): Hit[];
}

/**
 * The replacement.
 *
 * Contains no quote, backslash or newline, and that is load-bearing rather than tidy.
 * Structured tool payloads — a todo list, a plan update — are parsed as JSON by whatever
 * renders them, and a parse failure there is swallowed rather than reported. A tag with a
 * quote in it would silently delete the entire open-tasks section of every handoff.
 */
export function token(kind: string, tag: string): string {
  return `[redacted:${kind}#${tag}]`;
}

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';

function tagFor(key: Buffer, secret: string): string {
  const mac = createHmac('sha256', key).update(secret.trim()).digest();
  let out = '';
  for (let i = 0; i < 6; i++) out += B32[mac[i]! % 32];
  return out;
}

function preview(secret: string): string {
  const t = secret.trim();
  // Below this, three characters plus two characters is most of the value.
  if (t.length < 12) return '…';
  return `${t.slice(0, 3)}…${t.slice(-2)}`;
}

interface Span {
  start: number;
  end: number;
  detector: string;
  kind: string;
  secret: string;
}

/** Where a detector's secret is, given a match. */
function spanOf(m: RegExpExecArray, d: { group?: number }): { start: number; end: number; secret: string } | null {
  const g = d.group ?? 0;
  if (g === 0) return { start: m.index, end: m.index + m[0].length, secret: m[0] };
  // -1 means "the first alternative that matched", for a detector whose value may be
  // double-quoted, single-quoted or bare.
  const idx = g === -1 ? [2, 3, 4].find((i) => m[i] !== undefined) : g;
  if (idx === undefined) return null;
  const secret = m[idx];
  if (secret === undefined || secret.length === 0) return null;
  const at = m[0].lastIndexOf(secret);
  if (at === -1) return null;
  return { start: m.index + at, end: m.index + at + secret.length, secret };
}

export function redactorFor(key: Buffer, policy: Policy): Redactor {
  const off = new Set(policy.disable);
  const allow = compile(policy.allow);
  const deny = compile(policy.deny);
  const seen = new Map<string, Hit>();

  const allowed = (secret: string) => allow.some((re) => re.test(secret));

  const record = (detector: string, kind: string, secret: string, where: Where): string => {
    const tag = tagFor(key, secret);
    if (!seen.has(tag)) seen.set(tag, { tag, detector, kind, preview: preview(secret), where });
    return token(kind, tag);
  };

  const text = (s: string, where: Where): { out: string; hits: Hit[] } => {
    if (!s) return { out: s, hits: [] };
    const found: Hit[] = [];
    const spans: Span[] = [];

    const collect = (
      re: RegExp,
      detector: string,
      kind: string,
      group?: number,
      reject?: (m: RegExpExecArray, secret: string) => boolean,
    ) => {
      const r = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
      for (let m = r.exec(s); m !== null; m = r.exec(s)) {
        const sp = spanOf(m, { ...(group === undefined ? {} : { group }) });
        if (sp && !allowed(sp.secret) && !reject?.(m, sp.secret)) spans.push({ ...sp, detector, kind });
        // A zero-length match would spin forever.
        if (m.index === r.lastIndex) r.lastIndex++;
      }
    };

    for (const d of DETECTORS) {
      if (off.has(d.name)) continue;
      if (d.skip?.(where)) continue;
      collect(d.re, d.name, d.kind, d.group, d.reject);
    }
    for (const [i, re] of deny.entries()) collect(re, `deny[${i}]`, 'denied', 0);

    if (policy.entropy === 'all' || (policy.entropy === 'tools' && where.field !== 'text')) {
      collect(VALUE_POSITION, 'entropy', 'high-entropy', 2, (m, value) => {
        if (!keySaysSecret(m[1] ?? '')) return true;
        // benignValue only, deliberately not looksBenign. looksBenign excuses "one long
        // alphanumeric word", which is the shape of `Pw9kR2mXqL7vNb4T` — a real
        // production password that sat under a key called `secret` in a live session and
        // was kept because of exactly that rule. The pass is already gated on the key
        // declaring the value secret, so the broad heuristic has no job left to do here.
        if (benignValue(value)) return true;
        return value.length < ENTROPY_LEN || shannon(value) < ENTROPY_MIN;
      });
    }

    if (spans.length === 0) return { out: s, hits: [] };

    // Earlier detectors win an overlap: DETECTORS is ordered so the specific ones
    // (uri-password keeps the host) come before the general ones.
    spans.sort((a, b) => a.start - b.start || b.end - a.end);
    const kept: Span[] = [];
    let edge = -1;
    for (const sp of spans) {
      if (sp.start < edge) continue;
      kept.push(sp);
      edge = sp.end;
    }

    let out = '';
    let at = 0;
    for (const sp of kept) {
      out += s.slice(at, sp.start);
      out += record(sp.detector, sp.kind, sp.secret, where);
      found.push(seen.get(tagFor(key, sp.secret))!);
      at = sp.end;
    }
    out += s.slice(at);
    return { out, hits: found };
  };

  const event = (e: Raw): { out: Raw; hits: Hit[] } => {
    const hits: Hit[] = [];
    const run = (s: string, field: Where['field'], toolName?: string) => {
      const r = text(s, { kind: e.kind, field, ...(toolName === undefined ? {} : { toolName }) });
      hits.push(...r.hits);
      return r.out;
    };
    switch (e.kind) {
      case 'user':
      case 'agent':
      case 'thinking':
      case 'compaction':
        return { out: { ...e, text: run(e.text, 'text') }, hits };
      case 'call':
        // `callId` and `name` are untouched: results are paired to calls by exact string
        // equality, and a redacted name breaks every per-tool rule downstream.
        return { out: { ...e, input: run(e.input, 'input', e.name) }, hits };
      case 'result':
        return { out: { ...e, output: run(e.output, 'output') }, hits };
      case 'edit':
        // A path can embed a secret, and redacting it is still worse: it breaks the file
        // inventory and tells the next agent a file exists that does not.
        return { out: e, hits };
    }
  };

  return { text, event, hits: () => [...seen.values()] };
}

/** A redactor that changes nothing, for `enabled: false` and for tests of the plumbing. */
export function passthrough(): Redactor {
  return {
    text: (s) => ({ out: s, hits: [] }),
    event: (e) => ({ out: e, hits: [] }),
    hits: () => [],
  };
}
