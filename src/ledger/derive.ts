import { realpathSync } from 'node:fs';
import path from 'node:path';
import type { TestRun } from '../handoff/checks.js';
import type { Git } from '../handoff/git.js';
import type { Event } from '../model/event.js';
import { type LedgerEntry, newEntryId } from '../model/ledger.js';

/**
 * Ledger entries that need no model call, because they are facts.
 *
 * Everything here is either read out of git or read out of what already happened. Asking
 * an agent to restate these would spend a turn to produce a worse answer: it would
 * paraphrase the file list, get a path wrong, and describe the test run from memory.
 *
 * Each entry has a fixed subject, so a later derivation supersedes the earlier one rather
 * than appending. Over a long run that keeps the derived part of the ledger a constant
 * size no matter how many times it is refreshed.
 */
export interface Facts {
  git: Git | null;
  test?: TestRun | undefined;
  /** Tokens the tools have compacted away across this run's legs. */
  dropped?: number;
  /** Events held by baton that the tool has since compacted out of its own session. */
  heldEvents?: number;
}

export function derive(facts: Facts, edits: readonly string[], by: 'derived' = 'derived'): LedgerEntry[] {
  const at = new Date().toISOString();
  const out: LedgerEntry[] = [];
  const add = (kind: LedgerEntry['kind'], subject: string, text: string) => {
    out.push({ id: newEntryId(), at, by, kind, subject, text });
  };

  const { git } = facts;
  if (git) {
    const dirty = git.status.length;
    add(
      'state',
      'working tree',
      `On ${git.branch}${git.head ? ` at ${git.head}` : ''}. ${
        dirty === 0 ? 'Working tree clean.' : `${dirty} path${dirty === 1 ? '' : 's'} uncommitted.`
      }`,
    );
    if (git.recent.length > 0) add('state', 'recent commits', git.recent.join('\n'));

    // git is the authority on what changed. Editing tool calls add the files that were
    // changed and then reverted, which git can no longer see and the next agent should
    // still know about.
    //
    // Both sides are made repo-relative first. git reports relative paths and a tool call
    // reports an absolute one, so without this the same file appears twice under two
    // names and the next agent cannot tell they are one file.
    const rel = relativeTo(git.root);
    const status = new Map<string, string>();
    for (const line of git.status) {
      const code = line.slice(0, 2).trim();
      const file = rel(line.slice(3).replace(/^"|"$/g, ''));
      if (file) status.set(file, code === '??' ? 'new, untracked' : code);
    }
    // A path that is still absolute after relativising is outside this repository, and
    // listing it individually is worse than leaving it out. Measured on a real handoff:
    // 60 entries, 58 of them absolute — personal notes, a plan file, and files in a
    // directory that had since been deleted. None of them were part of the task, and
    // each one read as "this file is in play".
    const all = [...new Set([...status.keys(), ...edits.map(rel)])];
    const touched = all.filter((p) => !path.isAbsolute(p)).sort();
    const elsewhere = all.filter((p) => path.isAbsolute(p));

    if (touched.length > 0 || elsewhere.length > 0) {
      const shown = touched.slice(0, 40).map((p) => {
        const code = status.get(p);
        return `- ${p}${code ? ` (${code})` : ' (edited earlier, clean now)'}`;
      });
      const more = touched.length > 40 ? [`…and ${touched.length - 40} more in this repository`] : [];
      const outside =
        elsewhere.length > 0
          ? [
              '',
              `${elsewhere.length} file${elsewhere.length === 1 ? '' : 's'} outside this repository ${elsewhere.length === 1 ? 'was' : 'were'} also edited (${[
                ...new Set(elsewhere.map((p) => path.dirname(p))),
              ]
                .slice(0, 4)
                .join(
                  ', ',
                )}${new Set(elsewhere.map((p) => path.dirname(p))).size > 4 ? ', …' : ''}). Not listed: they are not part of this repository's task.`,
            ]
          : [];
      add(
        'file',
        'files in play',
        [
          ...shown,
          ...more,
          ...outside,
          '',
          "An untracked file's contents are not in this document — read it from disk.",
        ].join('\n'),
      );
    }
  }

  if (facts.test) {
    add(
      'test',
      'last test run',
      `\`${facts.test.command}\` — ${facts.test.failed ? 'FAILED' : 'passed'}\n\n${facts.test.output}`,
    );
  }

  if (facts.dropped && facts.dropped > 0) {
    add(
      'state',
      'compacted history',
      `The tool has compacted roughly ${facts.dropped.toLocaleString()} tokens out of its own session; that history is not in its file any more.${
        facts.heldEvents
          ? ` baton holds ${facts.heldEvents.toLocaleString()} events of this run, including from before those compactions.`
          : ''
      }`,
    );
  }

  return out;
}

/**
 * Make a path repo-relative, allowing for the repository root having two spellings.
 *
 * A tool records the absolute path it was given, which may run through a symlink that the
 * git root does not. Relativising naively then yields `../../../../tmp/project/lock.ts`
 * for a file sitting in the repository — which is not wrong exactly, and is useless.
 * Both spellings of the root are tried and the one that stays inside it wins.
 */
export function relativeTo(root: string): (p: string) => string {
  const roots = [root];
  try {
    const real = realpathSync(root);
    if (real !== root) roots.push(real);
  } catch {
    /* the root is gone; one spelling is all there is */
  }
  return (p: string) => {
    if (!path.isAbsolute(p)) return p;
    const resolved = [p, safeReal(p)];
    for (const r of roots) {
      for (const candidate of resolved) {
        const out = path.relative(r, candidate);
        if (out && !out.startsWith('..')) return out;
      }
    }
    return p;
  };
}

function safeReal(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/** Paths an editing tool call named, in the order they were first touched. */
export function editedFiles(events: readonly Event[]): string[] {
  const seen = new Set<string>();
  for (const e of events) if (e.kind === 'edit') seen.add(e.path);
  return [...seen];
}

/** The newest compaction summary in the run, which is the tool's own view of what matters. */
export function latestCompaction(events: readonly Event[]): string | undefined {
  let found: string | undefined;
  for (const e of events) if (e.kind === 'compaction') found = e.text;
  return found;
}
