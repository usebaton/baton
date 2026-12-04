import { spawn } from 'node:child_process';
import { Command } from 'commander';
import { doctor, prune } from './doctor.js';
import {
  AlreadyThere,
  type Context,
  type Handoff,
  type Row,
  SessionLive,
  TOOLS,
  defaultContext,
  handTo,
  isLive,
  liveSession,
  outgoing,
  recent,
  runNamed,
  skipPast,
  survey,
  sync,
  titleOf,
} from './engine.js';
import { interrogate } from './handoff/interrogate.js';
import { toEntries } from './ledger/ask.js';
import type { Event, Tool } from './model/event.js';
import { type LedgerEntry, LedgerKind, byKind, live, newEntryId } from './model/ledger.js';
import { shortId } from './model/run.js';
import { read as readReceipt } from './redact/receipt.js';

const out = (s = '') => process.stdout.write(`${s}\n`);
const note = (s: string) => process.stderr.write(`${s}\n`);

const VERBS = new Set([
  'ls',
  'status',
  'st',
  'note',
  'show',
  'log',
  'doc',
  'forget',
  'prune',
  'doctor',
  'redactions',
  'help',
]);
const isTool = (s: string): s is Tool => (TOOLS as readonly string[]).includes(s);

/**
 * Turn the shorthand into the real command.
 *
 * `baton codex` means hand this over to codex, and a bare `baton` means show me what is
 * here. Both are rewrites rather than commander defaults because getting them wrong is
 * subtle: the *value* of a global option must not be mistaken for the verb (`baton -C /p
 * ls` is not `baton -C /p hand ls`), and the verb has to be inserted before any flags
 * that belong to it (`baton --no-ask` is `hand --no-ask`, never `--no-ask hand`).
 */
export function withDefaultCommand(argv: readonly string[], known: (s: string) => boolean): string[] {
  const args = [...argv];
  const head = args.slice(0, 2);
  const rest = args.slice(2);

  const TAKES_VALUE = new Set(['-C', '--cwd', '-r', '--run', '-s', '--session']);
  let i = 0;
  while (i < rest.length) {
    const arg = rest[i]!;
    if (arg === '-h' || arg === '--help' || arg === '-V' || arg === '--version') return args;
    if (TAKES_VALUE.has(arg)) {
      i += 2;
      continue;
    }
    if (arg.startsWith('--') && arg.includes('=')) {
      i += 1;
      continue;
    }
    break;
  }

  const verb = rest[i];
  if (verb !== undefined && (VERBS.has(verb) || known(verb))) return args;
  // Either nothing at all, or a flag with no verb in front of it.
  if (verb === undefined) return [...head, ...rest, 'ls'];
  if (verb.startsWith('-')) return [...head, ...rest.slice(0, i), 'ls', ...rest.slice(i)];
  return args;
}

// ------------------------------------------------------------------ printing

const dim = (s: string) => (process.stdout.isTTY ? `\x1b[2m${s}\x1b[0m` : s);
const bold = (s: string) => (process.stdout.isTTY ? `\x1b[1m${s}\x1b[0m` : s);

function ago(iso: string): string {
  const secs = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (secs < 90) return `${Math.round(secs)}s ago`;
  if (secs < 5400) return `${Math.round(secs / 60)}m ago`;
  if (secs < 172_800) return `${Math.round(secs / 3600)}h ago`;
  return `${Math.round(secs / 86_400)}d ago`;
}

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1 << 20) return `${Math.round(bytes / 1024)}K`;
  return `${(bytes / (1 << 20)).toFixed(1)}M`;
}

/**
 * Group the listing by run, because the question it has to answer is "which of these
 * belong together".
 *
 * A flat list cannot answer it. Printing the run id at the end of each line is
 * technically complete and useless in practice: with two runs and four sessions you are
 * matching hex strings by eye, and the one thing you came to find out — which Codex
 * session is carrying the same task as which Claude session — is the thing you have to
 * work out yourself.
 */
function printSurvey(rows: readonly Row[], cwd: string, titles: Map<string, string> = new Map()): void {
  if (rows.length === 0) {
    out(`No Claude Code or Codex sessions for ${cwd}.`);
    out('');
    out(`Start one, then come back: ${bold('claude')} or ${bold('codex')}.`);
    return;
  }
  out(`${rows.length} session${rows.length === 1 ? '' : 's'} in ${cwd}`);

  const tracked = new Map<string, Row[]>();
  const loose: Row[] = [];
  for (const row of rows) {
    if (!row.run) {
      loose.push(row);
      continue;
    }
    tracked.set(row.run.id, [...(tracked.get(row.run.id) ?? []), row]);
  }

  const here = liveSession();
  const line = (row: Row, note = '') => {
    const { session: s } = row;
    const mark = row.active ? bold('*') : ' ';
    // Marking the session you are in is not decoration: it is the one baton will refuse
    // to append to, and knowing that before you type the command saves the refusal.
    const you = isLive(s, here) ? bold('  ← you are in this one') : '';
    return `  ${mark} ${s.tool.padEnd(6)} ${s.sessionId.slice(0, 8).padEnd(9)} ${size(s.size).padStart(6)}  ${ago(s.updatedAt).padEnd(9)} ${note}${you}`.trimEnd();
  };

  // Runs in the order they were last worked on, so the one you are in is at the top.
  const groups = [...tracked.values()].sort((a, b) => newest(b).localeCompare(newest(a)));
  for (const group of groups) {
    const run = group[0]!.run!;
    out('');
    out(`${bold(`run ${shortId(run.id)}`)}  ${titles.get(run.id) ?? run.title}`);
    // Leg order, not file order: the chain reads top to bottom as it happened.
    const ordered = run.legs
      .map((leg) => group.find((r) => r.session.tool === leg.tool && r.session.sessionId === leg.sessionId))
      .filter((r): r is Row => r !== undefined);
    for (const row of [...ordered, ...group.filter((r) => !ordered.includes(r))]) {
      const leg = run.legs.find((l) => l.tool === row.session.tool && l.sessionId === row.session.sessionId);
      out(line(row, dim(leg?.seededFrom ? `written by baton from ${leg.seededFrom.tool}` : 'you started this one')));
    }
  }

  if (loose.length > 0) {
    out('');
    out(dim('not part of any run yet'));
    // The opening turn, not a label. These rows have no run title above them, so
    // without it the line is a tool name and eight characters of hex — which is the id
    // the tool's own --resume takes, and tells you nothing about which conversation it is.
    for (const row of loose) {
      // Blank would read as a failure. A session with nothing typed in it is either
      // brand new or one baton wrote and nobody has continued yet.
      out(line(row, dim(row.session.preview ? `“${row.session.preview}”` : '(nothing typed in it yet)')));
    }
  }

  out('');
  const active = rows.find((r) => r.active)!;
  const other = TOOLS.find((t) => t !== active.session.tool)!;
  out(`${dim('*')} is the session a bare command acts on.`);
  if (groups.some((g) => g.length > 1)) {
    // The reassurance worth printing, because the grouping prompts the question:
    // no, handing back and forth does not keep adding sessions.
    out(dim('Sessions under one run are one task — handing over moves between them, never starting a third.'));
  }

  /**
   * Commands, not prose.
   *
   * What this block replaced was two lines of explanation with the commands embedded in
   * sentences, which meant reading them to find the thing to type. A column of
   * ready-to-paste commands with one clause each is read in a glance and needs no
   * assembly. The `--fresh` is only shown when it is actually needed — when the target
   * tool's session in this run is the one you are sitting in, so a plain handoff would
   * be refused — because a flag shown unconditionally gets typed unconditionally.
   */
  const target = active.run?.legs.findLast((l) => l.tool === other);
  const wouldRefuse = target !== undefined && isLive({ tool: other, sessionId: target.sessionId }, here);
  out('');
  out('Next:');
  const rows_: [string, string][] = [
    [`baton ${other}${wouldRefuse ? ' --fresh' : ''}`, `carry the ${bold('*')} task into ${other} and open it there`],
    [`baton -s <id> ${other}`, 'carry one of the other sessions instead'],
    ['baton show', `the ${bold('*')} task, with full ids and how to resume each one`],
  ];
  const width = Math.max(...rows_.map(([cmd]) => cmd.length));
  for (const [cmd, why] of rows_) out(`  ${bold(cmd.padEnd(width))}   ${dim(why)}`);
}

function newest(group: readonly Row[]): string {
  return group.reduce((best, r) => (r.session.updatedAt > best ? r.session.updatedAt : best), '');
}

function printHandoff(h: Handoff, tool: Tool, launched: boolean): void {
  // One sentence that says what happened, in the order it happened: where it came from,
  // where it went, and whether that is a session you already had.
  const from = h.from ? `${h.from.tool} ${h.from.sessionId.slice(0, 8)}` : 'this run';
  if (h.to === null) {
    // Nothing was written into the tool. Say that plainly rather than implying a session
    // exists: it does not until the tool makes one.
    out(`Ready to carry ${from} into ${bold(tool)}.`);
    out(dim(`  ${tool} takes the handoff as a prompt, so it writes the session itself.`));
  } else {
    const to = `${bold(h.to.tool)} ${h.to.sessionId.slice(0, 8)}`;
    const target = h.to.tool;
    out(
      h.mode === 'continue'
        ? `Carried ${from} into ${to} — the session ${target} already had.`
        : `Carried ${from} into ${to} — a new ${target} session.`,
    );
    if (h.mode === 'continue') {
      out(dim('  Everything that was already in it is untouched; only the new turns were appended.'));
    } else if (h.run.legs.filter((l) => l.tool === target).length > 1) {
      // Explaining the extra row that is about to appear in `baton status`, before it
      // appears and prompts the question.
      out(dim(`  --fresh was used, so this run now has more than one ${target} session.`));
    }
  }
  if (h.redacted.length > 0) {
    const kinds = new Map<string, number>();
    for (const x of h.redacted) kinds.set(x.kind, (kinds.get(x.kind) ?? 0) + 1);
    note(
      `baton: removed ${h.redacted.length} value${h.redacted.length === 1 ? '' : 's'} (${[...kinds]
        .map(([k, n]) => `${n} ${k}`)
        .join(', ')}); see \`baton redactions\``,
    );
  }
  if (h.transcript) out(dim(`  Full conversation at ${h.transcript}`));
  if (!launched) {
    const { bin, args } = h.resume;
    out('');
    if (h.mode === 'prompt' && h.docPath) {
      // The document is thousands of characters, so printing the literal command would
      // print the whole thing. Reading it from the file is the same command, pasteable.
      const rest = args.slice(0, -1).join(' ');
      out(`Pick it up with: ${bold(`${bin}${rest ? ` ${rest}` : ''} "$(cat ${h.docPath})"`)}`);
    } else {
      out(`Pick it up with: ${bold(`${bin} ${args.join(' ')}`)}`);
    }
  }
}

function printLedger(entries: readonly LedgerEntry[]): void {
  const grouped = byKind(live(entries));
  if (grouped.size === 0) {
    out('Nothing in the ledger yet. It fills up as you hand the run back and forth,');
    out(`or right now with ${bold('baton note "…"')}.`);
    return;
  }
  for (const [kind, of] of grouped) {
    out(bold(kind));
    for (const e of of) {
      const who = e.by === 'derived' ? '' : dim(` (${e.by})`);
      out(`  - ${e.text.split('\n').join('\n    ')}${who}`);
      if (e.why) out(dim(`    why: ${e.why}`));
    }
    out('');
  }
}

function printEvents(events: readonly Event[]): void {
  for (const e of events) {
    const t = e.at.slice(11, 19);
    switch (e.kind) {
      case 'user':
        out(`${dim(t)} ${bold('you')}      ${oneLine(e.text)}`);
        break;
      case 'agent':
        out(`${dim(t)} ${e.leg.split(':')[0]?.padEnd(8)} ${oneLine(e.text)}`);
        break;
      case 'call':
        out(`${dim(t)} ${dim('tool')}     ${e.name}: ${oneLine(e.input, 100)}`);
        break;
      case 'result':
        if (e.failed) out(`${dim(t)} ${dim('failed')}   ${oneLine(e.output, 100)}`);
        break;
      case 'edit':
        out(`${dim(t)} ${dim('edit')}     ${e.op} ${e.path}`);
        break;
      case 'compaction':
        out(`${dim(t)} ${bold('compacted')} ${oneLine(e.text, 100)}`);
        break;
      case 'thinking':
        break;
    }
  }
}

function oneLine(s: string, max = 140): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

// ------------------------------------------------------------------ commands

interface Globals {
  cwd?: string;
  run?: string;
  session?: string;
}

function contextFrom(g: Globals): Context {
  return defaultContext(g.cwd ?? process.cwd());
}

async function resolveRun(ctx: Context, g: Globals, named?: string) {
  // A positional id, when given, is the whole point of the command. Ignoring one that
  // matches nothing and quietly showing the latest instead is how `baton show deadbeef`
  // printed a different task without saying so.
  const want = named ?? g.run;
  if (want) {
    const run = await runNamed(ctx, want);
    if (run) return run;
    // List what could have been named, which is runs *and* sessions. The previous
    // message suggested naming a session id to someone who had just named one.
    const runs = (await ctx.store.forCwd(ctx.cwd)).map((r) => shortId(r.id));
    const sessions = (await survey(ctx)).map((r) => r.session.sessionId.slice(0, 8));
    const parts = [
      runs.length > 0 ? `runs: ${runs.join(', ')}` : '',
      sessions.length > 0 ? `sessions: ${sessions.join(', ')}` : '',
    ].filter(Boolean);
    throw new Error(
      parts.length === 0
        ? `nothing matches ${want} — there are no sessions in ${ctx.cwd}`
        : `nothing matches ${want} in ${ctx.cwd}. Here are the ${parts.join('; ')}`,
    );
  }
  const result = await sync(ctx, g.session ? { session: g.session } : undefined);
  if (!result) throw new Error(`no Claude Code or Codex session for ${ctx.cwd}`);
  return result.run;
}

async function launch(bin: string, args: readonly string[]): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(bin, [...args], { stdio: 'inherit' });
    child.on('error', (err) => {
      note(`baton: could not launch ${bin}: ${err.message}`);
      resolve(1);
    });
    child.on('close', (code) => resolve(code ?? 0));
  });
}

export async function main(argv: readonly string[]): Promise<void> {
  const program = new Command();
  program
    .name('baton')
    .description('Pass a coding task between Claude Code and Codex without dropping the baton.')
    .version('0.0.0')
    .option('-C, --cwd <dir>', 'act on this directory instead of the current one')
    .option('-r, --run <id>', 'a specific task (baton calls one a run), by id or any unambiguous prefix')
    .option('-s, --session <id>', 'a specific session, instead of the most recently touched one')
    .showHelpAfterError();

  program
    .command('ls', { isDefault: true })
    .aliases(['status', 'st'])
    .description('show every session in this directory, grouped by the task each belongs to')
    .action(async () => {
      const ctx = contextFrom(program.opts());
      const rows = await survey(ctx);
      // One small ledger read per run, so the heading can show the task rather than
      // whatever happened to be said when baton first saw the session.
      const titles = new Map<string, string>();
      for (const row of rows) {
        if (!row.run || titles.has(row.run.id)) continue;
        titles.set(row.run.id, titleOf(row.run, await ctx.store.readLedger(row.run)));
      }
      printSurvey(rows, ctx.cwd, titles);
    });

  for (const tool of TOOLS) {
    program
      .command(tool)
      .description(`hand the task to ${tool} and pick it up there`)
      .option('--no-ask', 'skip asking the tool being left what it knows (faster, less carried over)')
      .option('--no-launch', 'write the handoff but do not start the tool')
      .option('--fresh', 'write a new session even if this run already has one in that tool')
      .option('--transcript', 'also write the whole conversation to a file and point at it')
      .action(async (opts: { ask: boolean; launch: boolean; fresh?: boolean; transcript?: boolean }) => {
        const g: Globals = program.opts();
        const ctx = contextFrom(g);
        const first = await sync(ctx, g.session ? { session: g.session } : undefined);
        if (!first) {
          note(`baton: no Claude Code or Codex session for ${ctx.cwd}`);
          process.exitCode = 1;
          return;
        }
        if (first.created) out(dim(`Tracking a new run ${shortId(first.run.id)}: ${first.run.title}`));
        if (first.mixed.length > 0) {
          for (const m of first.mixed) {
            note(
              `baton: run ${shortId(first.run.id)} holds ${m.sessions} of your own ${m.tool} sessions, so a handoff carries all of them.`,
            );
          }
        }

        let answers: LedgerEntry[] = [];
        // The session to ask is the run's most recent leg that is not this tool's — not
        // the newest session in the directory. Those differ in exactly the case that
        // matters: a live Claude session is always the newest, because it is being
        // appended to as you type, so handing back from Codex read as a same-tool handoff
        // and asked nobody anything — in the one direction where Codex's answers are the
        // only place those answers exist.
        const away = opts.ask ? await outgoing(ctx, first.run, tool) : null;
        if (away && isLive(away)) {
          // Asking it would spawn a second copy of the tool on the session this process
          // is running inside, and that second copy writes to the same file.
          note(
            `baton: not asking ${away.tool} — that session is the one you are running in. Carrying over what baton already knows.`,
          );
        } else if (away) {
          const adapter = ctx.adapters[away.tool];
          if (await adapter.available()) {
            note(dim(`baton: asking ${away.tool} what it knows that the code does not say…`));
            const asked = await interrogate(adapter, away);
            // Whatever happened, the tool has now recorded the question — and any
            // answer — as turns of its own conversation. Skip past them before the
            // handoff imports again, or the questionnaire becomes something you said.
            await skipPast(ctx, first.run.id, away);
            if ('answer' in asked) {
              answers = toEntries(asked.answer, away.tool, `${away.tool}:${away.sessionId}`);
              note(dim(`baton: ${away.tool} added ${answers.length} entries to the ledger`));
            } else {
              note(`baton: ${asked.failed}. Carrying over what baton already knows.`);
            }
          } else {
            note(`baton: ${away.tool} is not on PATH, so it could not be asked. Carrying over what baton knows.`);
          }
        }

        try {
          const h = await handTo(ctx, tool, {
            ...(g.session ? { session: g.session } : {}),
            ...(answers.length ? { answers } : {}),
            ...(opts.fresh ? { fresh: true } : {}),
            ...(opts.transcript ? { withTranscript: true } : {}),
          });
          printHandoff(h, tool, opts.launch);
          if (opts.launch) {
            const { bin, args } = h.resume;
            process.exitCode = await launch(bin, args);
          }
        } catch (err) {
          if (err instanceof SessionLive) {
            note(`baton: ${err.message}`);
            process.exitCode = 1;
            return;
          }
          if (!(err instanceof AlreadyThere)) throw err;
          out(`The session here is already ${tool} (${err.session.sessionId.slice(0, 8)}). Nothing to hand over.`);
          out(dim(`Resume it with: ${ctx.adapters[tool].resumeCommand(err.session).bin} --resume …`));
          out(dim('Or use --fresh to start a new session carrying this run.'));
        }
      });
  }

  program
    .command('note <text>')
    .description('add something to the run’s ledger by hand')
    .option(
      '-k, --kind <kind>',
      // Generated from the enum the value is validated against, so the help cannot drift
      // from what is accepted — which it already had: `file` and `test` were missing.
      `one of: ${LedgerKind.options.join(', ')}`,
      'constraint',
    )
    .option('-w, --why <why>', 'the reason, which for a decision or a dead end is the whole value')
    .action(async (text: string, opts: { kind: string; why?: string }) => {
      const ctx = contextFrom(program.opts());
      // Validated before anything is written. An unrecognised kind used to go into the
      // ledger as itself, so `-k deadnd` recorded a dead end under a name nothing groups,
      // renders or supersedes — and said "Noted" either way.
      const parsed = LedgerKind.safeParse(opts.kind);
      if (!parsed.success) {
        throw new Error(`${opts.kind} is not a kind. Use one of: ${LedgerKind.options.join(', ')}`);
      }
      const kind = parsed.data;
      const run = await resolveRun(ctx, program.opts());
      await ctx.store.withRun(run.id, async (r) => {
        await ctx.store.appendLedger(r, [
          {
            id: newEntryId(),
            at: new Date().toISOString(),
            by: 'you',
            kind,
            subject: text.slice(0, 80),
            text,
            ...(opts.why ? { why: opts.why } : {}),
          },
        ]);
      });
      out(`Noted on run ${shortId(run.id)} as ${kind}.`);
    });

  program
    .command('show')
    .description('print a task: its session chain, what it is, what was decided, what did not work')
    .argument('[id]', 'a run id or a session id, in full or any unambiguous prefix')
    .action(async (id: string | undefined) => {
      const ctx = contextFrom(program.opts());
      const run = await resolveRun(ctx, program.opts(), id);
      out(bold(titleOf(run, await ctx.store.readLedger(run))));
      out(
        dim(
          `run ${shortId(run.id)} · ${run.legs.length} session${run.legs.length === 1 ? '' : 's'} · ${run.committed.events} events held`,
        ),
      );
      /**
       * The chain, in the order it happened, with the full id and the command that
       * resumes it in its own tool.
       *
       * The full id lives here rather than in the listing because it costs 28 columns a
       * row, and in an 80- or 100-column terminal that is paid for out of the preview —
       * the column that tells you which conversation a line is. It has to live
       * *somewhere*, though, because neither tool takes a prefix: `claude --resume
       * 48d4c820` says "is not a UUID", and `codex resume 01a1ec93` does something
       * worse — it starts a brand new session and says nothing. Printing eight
       * characters with no way to reach the other twenty-eight is how someone ends up
       * in an empty session wondering where their work went.
       */
      for (const [i, leg] of run.legs.entries()) {
        const last = i === run.legs.length - 1;
        const role = leg.seededFrom ? `written by baton from ${leg.seededFrom.tool}` : 'you started this one';
        const { bin, args } = ctx.adapters[leg.tool].resumeCommand({
          tool: leg.tool,
          sessionId: leg.sessionId,
          path: leg.path,
          startedAt: leg.startedAt,
          updatedAt: leg.startedAt,
          size: 0,
        });
        out(`  ${last ? '└' : '├'} ${leg.tool.padEnd(6)} ${dim(role)}`);
        out(`  ${last ? ' ' : '│'}   ${bold(`${bin} ${args.join(' ')}`)}`);
      }
      out('');
      printLedger(await ctx.store.readLedger(run));
    });

  program
    .command('log')
    .description('print the end of a task’s conversation')
    .argument('[id]', 'a run id or a session id, in full or any unambiguous prefix')
    .option('-n, --count <n>', 'how many events', '40')
    .action(async (id: string | undefined, opts: { count: string }) => {
      const ctx = contextFrom(program.opts());
      const run = await resolveRun(ctx, program.opts(), id);
      printEvents(await recent(ctx, run, Math.max(1, Number(opts.count) || 40)));
    });

  program
    .command('doc')
    .description('print the handoff document that would be written, without writing it')
    .argument('<tool>', 'the tool it would be written for')
    .action(async (tool: string) => {
      if (!isTool(tool)) throw new Error(`${tool} is not a tool baton knows`);
      const ctx = contextFrom(program.opts());
      // Dry run: build the document, then undo the leg it would have recorded.
      const h = await handTo(ctx, tool, {
        fresh: true,
        ...(program.opts().session ? { session: program.opts().session } : {}),
      });
      // A prompt handoff writes no session, so there is nothing to undo.
      if (h.to) {
        const written = h.to;
        await ctx.store.withRun(h.run.id, async (r) => {
          r.legs = r.legs.filter((l) => l.sessionId !== written.sessionId);
        });
        const { promises: fs } = await import('node:fs');
        await fs.rm(written.path, { force: true });
      }
      out(h.doc);
    });

  program
    .command('redactions')
    .description('what baton removed from a task before handing it over')
    .argument('[id]', 'a run id or a session id, in full or any unambiguous prefix')
    .action(async (id: string | undefined) => {
      const ctx = contextFrom(program.opts());
      const run = await resolveRun(ctx, program.opts(), id);
      const rows = await readReceipt(ctx.store.dir(run.id));
      if (rows.length === 0) {
        out('Nothing was removed from this run.');
        return;
      }
      out(`${rows.length} value${rows.length === 1 ? '' : 's'} removed from run ${shortId(run.id)}`);
      out('');
      for (const x of rows) {
        out(`  ${x.tag}  ${x.kind.padEnd(16)} ${x.preview.padEnd(8)} ${dim(`${x.detector} · seen ${x.count}×`)}`);
      }
      out('');
      out(dim('baton keeps no copy of these. Read the value from wherever it really lives.'));
    });

  program
    .command('forget')
    .description('delete a task’s record: its conversation, its ledger and its redaction key')
    .argument('[id]', 'a run id or a session id, in full or any unambiguous prefix')
    .option('--sessions', 'also delete the native session files baton itself wrote')
    .option('-y, --yes', 'do it')
    .action(async (id: string | undefined, opts: { sessions?: boolean; yes?: boolean }) => {
      const ctx = contextFrom(program.opts());
      const run = await resolveRun(ctx, program.opts(), id);
      const mine = run.legs.filter((l) => l.seededFrom);
      const yours = run.legs.filter((l) => !l.seededFrom);

      if (!opts.yes) {
        out(`Would delete run ${shortId(run.id)}: ${run.title}`);
        out(`  ${run.committed.events} events, its ledger, and its redaction key`);
        if (opts.sessions) {
          out(`  ${mine.length} session file${mine.length === 1 ? '' : 's'} baton wrote`);
        }
        out(
          dim(
            `  ${yours.length} session${yours.length === 1 ? '' : 's'} you started ${yours.length === 1 ? 'is' : 'are'} never touched`,
          ),
        );
        out('');
        out(`Add ${bold('--yes')} to go ahead.`);
        return;
      }

      if (opts.sessions) {
        const { promises: fs } = await import('node:fs');
        for (const leg of mine) await fs.rm(leg.path, { force: true });
      }
      await ctx.store.remove(run.id);
      out(`Forgot run ${shortId(run.id)}.`);
    });

  program
    .command('prune')
    .description('remove unreadable runs and directory markers that point at nothing')
    .action(async () => {
      const ctx = contextFrom(program.opts());
      const { runs, marks } = await prune(ctx);
      out(
        `Removed ${runs.length} unreadable run${runs.length === 1 ? '' : 's'} and ${marks.length} stale marker${marks.length === 1 ? '' : 's'}.`,
      );
    });

  program
    .command('doctor')
    .description('check the install, the store and the redaction policy')
    .option('--repair', 'tighten any file permissions that are too open')
    .action(async (opts: { repair?: boolean }) => {
      const ctx = contextFrom(program.opts());
      const checks = await doctor(ctx, opts);
      for (const c of checks) {
        const mark = c.state === 'ok' ? '✓' : c.state === 'warn' ? '!' : '✗';
        out(`${mark} ${c.name.padEnd(20)} ${c.detail}`);
        if (c.fix) out(`  ${dim(`fix: ${c.fix}`)}`);
      }
      if (checks.some((c) => c.state === 'bad')) process.exitCode = 1;
    });

  await program.parseAsync(withDefaultCommand(argv, isTool));
}
