import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Context } from './engine.js';
import { TOOLS } from './engine.js';
import { badPatterns, policyFile } from './redact/policy.js';
import { looseModes, repairModes } from './store/paths.js';

export interface Check {
  name: string;
  state: 'ok' | 'warn' | 'bad';
  detail: string;
  /** A command that fixes it, when there is one. */
  fix?: string;
}

export async function doctor(ctx: Context, opts: { repair?: boolean } = {}): Promise<Check[]> {
  const out: Check[] = [];
  const add = (c: Check) => out.push(c);

  for (const tool of TOOLS) {
    const there = await ctx.adapters[tool].available();
    const sessions = await ctx.adapters[tool].list(ctx.cwd, 5).catch(() => []);
    add({
      name: `${tool} cli`,
      state: there ? 'ok' : 'warn',
      detail: there
        ? `on PATH; ${sessions.length} session${sessions.length === 1 ? '' : 's'} for this directory`
        : 'not on PATH — baton can still read and write its sessions, but cannot launch or ask it anything',
    });
  }

  // The store. Group- or other-readable anything here is a run's full plaintext.
  const loose = await looseModes(ctx.store.root);
  if (opts.repair && loose.length > 0) {
    const fixed = await repairModes(ctx.store.root);
    add({
      name: 'store permissions',
      state: 'ok',
      detail: `tightened ${fixed.length} entr${fixed.length === 1 ? 'y' : 'ies'}`,
    });
  } else {
    add({
      name: 'store permissions',
      state: loose.length === 0 ? 'ok' : 'bad',
      detail:
        loose.length === 0
          ? 'every file 0600 and every directory 0700'
          : `${loose.length} entr${loose.length === 1 ? 'y is' : 'ies are'} readable beyond you, starting with ${path.relative(ctx.store.root, loose[0]!) || '.'}`,
      ...(loose.length === 0 ? {} : { fix: 'baton doctor --repair' }),
    });
  }

  // The policy file, which is the one config that can silently do nothing.
  const bad = badPatterns(ctx.policy);
  add({
    name: 'redaction',
    state: !ctx.policy.enabled ? 'bad' : bad.length > 0 ? 'warn' : 'ok',
    detail: !ctx.policy.enabled
      ? `switched off in ${policyFile(ctx.store.root)} — every handoff carries credentials verbatim`
      : bad.length > 0
        ? `on, but ${bad.length} pattern${bad.length === 1 ? '' : 's'} do not compile and are ignored: ${bad.join(', ')}`
        : `on, entropy pass ${ctx.policy.entropy}`,
  });

  // Runs that lost their directory marker, or markers whose run is gone.
  const ids = await ctx.store.ids();
  let orphanRuns = 0;
  let staleMarks = 0;
  for (const id of ids) if (!(await ctx.store.load(id))) orphanRuns++;
  const cwds = path.join(ctx.store.root, 'cwds');
  for (const dir of await fs.readdir(cwds).catch(() => [])) {
    for (const id of await fs.readdir(path.join(cwds, dir)).catch(() => [])) {
      if (!ids.includes(id)) staleMarks++;
    }
  }
  add({
    name: 'store integrity',
    state: orphanRuns + staleMarks === 0 ? 'ok' : 'warn',
    detail:
      orphanRuns + staleMarks === 0
        ? `${ids.length} run${ids.length === 1 ? '' : 's'}, all readable`
        : `${orphanRuns} unreadable run${orphanRuns === 1 ? '' : 's'}, ${staleMarks} stale director${staleMarks === 1 ? 'y marker' : 'y markers'}`,
    ...(orphanRuns + staleMarks === 0 ? {} : { fix: 'baton prune' }),
  });

  // A lock nobody holds, which only happens after a hard kill.
  const locks = await fs.readdir(path.join(ctx.store.root, 'locks')).catch(() => []);
  if (locks.length > 0) {
    add({
      name: 'locks',
      state: 'warn',
      detail: `${locks.length} lock${locks.length === 1 ? '' : 's'} present; they are reclaimed automatically when their owner is gone`,
    });
  }

  return out;
}

/** Remove unreadable runs and directory markers that point at nothing. */
export async function prune(ctx: Context): Promise<{ runs: string[]; marks: string[] }> {
  const ids = await ctx.store.ids();
  const runs: string[] = [];
  for (const id of ids) {
    if (await ctx.store.load(id)) continue;
    await fs.rm(ctx.store.dir(id), { recursive: true, force: true });
    runs.push(id);
  }
  const live = ids.filter((id) => !runs.includes(id));
  const marks: string[] = [];
  const cwds = path.join(ctx.store.root, 'cwds');
  for (const dir of await fs.readdir(cwds).catch(() => [])) {
    for (const id of await fs.readdir(path.join(cwds, dir)).catch(() => [])) {
      if (live.includes(id)) continue;
      await fs.rm(path.join(cwds, dir, id), { force: true });
      marks.push(id);
    }
  }
  return { runs, marks };
}
