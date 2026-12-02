import { promises as fs } from 'node:fs';
import path from 'node:path';
import { appendPrivate } from '../store/paths.js';
import type { Hit } from './redact.js';

const NAME = 'redactions.jsonl';

export interface Receipt {
  tag: string;
  detector: string;
  kind: string;
  preview: string;
  firstSeen: string;
  count: number;
}

export function receiptFile(runDir: string): string {
  return path.join(runDir, NAME);
}

/**
 * Record what was removed, so `baton redactions` can answer "what did it take out".
 *
 * Deliberately not a vault. A tag-to-plaintext map would collect every credential your
 * agents have ever touched into one permanent file, which is worse than the problem it
 * solves: today those values are scattered through session files, and a vault makes one
 * file worth stealing. When the next agent genuinely needs a value it should read it from
 * wherever that value really lives.
 */
export async function appendReceipt(runDir: string, hits: readonly Hit[]): Promise<void> {
  if (hits.length === 0) return;
  const existing = await read(runDir);
  const known = new Map(existing.map((r) => [r.tag, r]));
  const now = new Date().toISOString();
  const fresh: Receipt[] = [];
  for (const h of hits) {
    const prior = known.get(h.tag);
    if (prior) {
      prior.count++;
      continue;
    }
    const entry: Receipt = {
      tag: h.tag,
      detector: h.detector,
      kind: h.kind,
      preview: h.preview,
      firstSeen: now,
      count: 1,
    };
    known.set(h.tag, entry);
    fresh.push(entry);
  }
  if (fresh.length > 0) await appendPrivate(receiptFile(runDir), fresh.map((r) => `${JSON.stringify(r)}\n`).join(''));
}

export async function read(runDir: string): Promise<Receipt[]> {
  const raw = await fs.readFile(receiptFile(runDir), 'utf8').catch(() => null);
  if (raw === null) return [];
  const out: Receipt[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as Receipt);
    } catch {
      /* a fragment from an interrupted append */
    }
  }
  return out;
}
