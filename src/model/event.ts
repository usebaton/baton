import { z } from 'zod';

/** A coding agent baton knows how to read and write sessions for. */
export const Tool = z.enum(['claude', 'codex']);
export type Tool = z.infer<typeof Tool>;

/**
 * How much of a tool payload is kept inline.
 *
 * Tool output is the bulk of a session — a real Claude session file on this machine is
 * 157 MB, almost all of it command output and file reads. Keeping it whole would make
 * every handoff unreadable and every run directory enormous, and the tail of a 200 KB
 * `cat` is never what the next agent needs. The head and the tail are.
 */
export const KEEP = 2400;

/**
 * Characters dropped, rounded down to a bucket.
 *
 * Deliberately coarse. The exact length of a redacted payload is a measurement of the
 * secret inside it, and these counts end up in a file another agent reads.
 */
export function bucket(dropped: number): number {
  if (dropped <= 0) return 0;
  const mag = 10 ** Math.max(0, String(Math.floor(dropped)).length - 2);
  return Math.floor(dropped / mag) * mag;
}

/** Keep the head and the tail of an over-long payload, and say how much went. */
export function clip(text: string, max = KEEP): { text: string; dropped?: number } {
  if (text.length <= max) return { text };
  const head = Math.floor(max * 0.7);
  const tail = max - head;
  const dropped = bucket(text.length - max);
  return { text: `${text.slice(0, head)}\n…[${dropped} characters dropped]…\n${text.slice(-tail)}`, dropped };
}

const base = { at: z.string(), leg: z.string() };

/**
 * One thing that happened, normalized across tools.
 *
 * This is baton's own vocabulary, not either tool's. It exists so the ledger and the
 * carried-over document can be built once instead of twice, and so a third adapter only
 * has to produce these. It is deliberately lossy: it is NOT the thing handed to the next
 * agent when a native session can be extended instead — the native file is, verbatim.
 */
export const Body = z.discriminatedUnion('kind', [
  /** What you typed. */
  z.object({ kind: z.literal('user'), text: z.string() }),
  /** What the agent said back. */
  z.object({ kind: z.literal('agent'), text: z.string() }),
  /**
   * The agent's reasoning. Captured because a dead end is often only explained here, and
   * never rendered into a carried-over document by default — it is long, and the tools
   * treat it as private to the turn that produced it.
   */
  z.object({ kind: z.literal('thinking'), text: z.string() }),
  z.object({
    kind: z.literal('call'),
    callId: z.string(),
    name: z.string(),
    input: z.string(),
    dropped: z.number().optional(),
  }),
  z.object({
    kind: z.literal('result'),
    callId: z.string(),
    output: z.string(),
    failed: z.boolean(),
    dropped: z.number().optional(),
  }),
  /** A file the agent changed, pulled out of whatever tool call did it. */
  z.object({ kind: z.literal('edit'), path: z.string(), op: z.enum(['add', 'update', 'delete']) }),
  /**
   * The tool compacted its own history and left a summary.
   *
   * The single highest-value event in a long run: it is the tool's own judgement about
   * what mattered, and after it the raw turns it replaced are gone from that session for
   * good. The ledger takes these verbatim.
   */
  z.object({ kind: z.literal('compaction'), text: z.string() }),
]);
export type Body = z.infer<typeof Body>;

export const Event = z.intersection(Body, z.object(base));
export type Event = Body & { at: string; leg: string };

/** An event as an adapter produces it, before the store stamps which leg it came from. */
export type Raw = Body & { at: string };

/** The tool call pairing key, used to match a `result` to its `call`. */
export function pairs(events: readonly Event[]): Map<string, { call?: Event; result?: Event }> {
  const out = new Map<string, { call?: Event; result?: Event }>();
  for (const e of events) {
    if (e.kind !== 'call' && e.kind !== 'result') continue;
    const slot = out.get(e.callId) ?? {};
    if (e.kind === 'call') slot.call = e;
    else slot.result = e;
    out.set(e.callId, slot);
  }
  return out;
}
