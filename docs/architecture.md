# How baton is put together

Written for whoever maintains it next, including me. Every non-obvious decision below has
a reason attached, and most of the reasons are measurements rather than arguments.

## The problem the design is actually solving

Handing a short task between two coding agents is easy — dump the conversation into the
other one. Everything interesting about this tool comes from the long case, and the long
case breaks that approach in two separate ways.

**A long conversation does not fit.** The largest real Claude session on the machine this
was built on is 158 MB. It cannot be replayed into another tool's context window, and it
cannot be read into memory to decide what to replay.

**A long conversation no longer contains the task.** The same session has had
**16,382,397 tokens compacted out of it** across 17 compactions. `compact_boundary`
records in the file state it plainly: one of them went from `preTokens: 1000879` to
`postTokens: 16682`. That history is gone from the file. Any design whose carrier is the
native conversation hands over whatever happened to survive the tool's own truncation.

So: two layers. A native layer that is never rebuilt, and a durable layer that is bounded
by construction.

## Layer one: the session is continued, not copied

`handTo` appends to the target tool's own session file, in that tool's own format, when
the run already has a leg there.

Why appending rather than copying:

- A copy-per-handoff of a 158 MB session is 1.5 GB after ten handoffs, and gives you ten
  session ids for one piece of work.
- `claude --resume <the same id>` is the continuation a person expects. A new id is not.
- The tool's own compaction, its native tool calls, its images and (for Codex) its
  encrypted reasoning blocks all stay exactly where they were, because nothing rewrites
  them.

What this costs: baton writes into a file the tool owns. Three things make that safe
enough to do by default.

1. **A sentinel.** Everything baton writes starts with `<!-- baton:carried -->`, and the
   importer skips any turn beginning with it. Without that the next import reads the
   handoff back in as a turn you typed, the following document quotes it, and three round
   trips later most of the run is baton quoting itself. `roundtrip.test.ts` pins this.
2. **No new fields.** The sentinel is a line of text, not a JSON key. An unknown key in a
   tool's own session format is a bet that the tool parses leniently, and losing that bet
   corrupts the session you were trying to preserve.
3. **A recorded byte range.** `append` returns `{ from, to }`, and the leg's `importedTo`
   advances to `to`, so the next import starts after the handoff.

`create` is the other path, used the first time a run reaches a tool. It writes a
minimal, well-formed session: the document as one turn, then the last few turns as plain
text. Not reconstructed tool calls — a synthesised `tool_use` with no matching result is
a malformed turn, and the tool is entitled to reject the whole session rather than guess
what baton meant.

## Layer two: the ledger

`ledger.jsonl`, append-only, one JSON object per line. Kinds, ordered by what a handoff
costs when they are missing:

| kind | why it is the most expensive thing to lose |
|---|---|
| `deadend` | An approach that was tried and failed exists in no searchable form. The next agent re-derives it, burns the same turns, hits the same wall. Everything else here can be recovered from the code. |
| `decision` + `why` | The code shows what was chosen, never why. Without the why the next agent simplifies it straight back. |
| `acceptance` | Without it the work stops at plausible. |
| `constraint` | A rule from outside the code. |
| `trap`, `assumption` | Looks right and is not; stated but unverified. |
| `goal`, `state`, `file`, `test` | Cheap to restate, and mostly derivable. |

**Bounding it is the whole trick.** Every entry carries a normalized `subject`, and a
later entry on the same `kind`+`subject` supersedes the earlier one. A 500-turn run
revisits the same handful of subjects over and over; without superseding, every revisit
appends and the ledger eventually stops fitting in a handoff.

One exception, in `live()`: **dead ends never supersede each other.** Two different failed
approaches to the same subject are two separate warnings, and collapsing them to the
newest quietly hands back half the information.

Subjects are compared loosely — case, punctuation and filler words dropped, words sorted
— because two agents describing one subject will not phrase it identically and an exact
match would let "the lock timeout" and "Lock timeout." both live forever.

### Where entries come from

- **Derived** (`ledger/derive.ts`), free: git branch, head, status, recent commits, the
  file inventory, the last test run, the compaction accounting. More accurate than asking
  an agent, which paraphrases the file list and gets a path wrong.
- **Yours** (`baton note`), free.
- **Asked** (`handoff/interrogate.ts`), one model turn. This is the only place baton
  spends anything, and it buys the dead ends. The prompt goes on **stdin**, not argv:
  argv is visible in the process list. Timeout, non-zero exit, unparseable answer and
  empty answer all degrade to the deterministic document — the handoff is what was asked
  for, and the interrogation is an enhancement to it.

`ledger/ask.ts` parses the answer tolerantly on purpose: fields clip rather than reject,
lists truncate, an object where a string was wanted is flattened rather than dropped, and
the parser will find the object inside a fenced block or surrounded by prose. A model that
answers a paid turn with a 400-character goal has not failed; rejecting it throws the turn
away and hands over nothing.

## Runs are keyed on session lineage

A `Run` is a chain of `Leg`s, each leg one native session in one tool. Runs are found by
`store.forSession(cwd, tool, sessionId)`.

This is the one structural decision that everything else follows from. Several terminals
in one repository is how the work happens; a directory-keyed store folds them into one
run, because whichever session was touched last gets adopted — and from then on every
handoff carries every conversation. `roundtrip.test.ts` has a test named after exactly
this.

`cwds/<sha1(cwd)>/<runId>` is an empty marker file per run per directory. A directory
listing is a `readdir`, and creating a marker is atomic, so there is no shared mutable
index to contend on.

## Why there is no `readAllEvents`

`scanEvents` streams and `tailEvents` reads backwards from the end within a byte budget.
There is deliberately no method that materialises a conversation, because every consumer
either folds events into something bounded (the ledger) or wants the tail (the document),
and offering the convenient version is how a tool stops working on the tasks it exists
for. Measured: 158.4 MB → 30,856 events in 588 ms, 57 MB resident.

`eachLine(file, from, visit)` returns the offset **past the last complete line**, not the
file size, so a tool that is mid-write has its partial record re-read next time instead of
skipped.

## Crash recovery without a journal

`run.json` is the single atomic authority on how long `events.jsonl` and `ledger.jsonl`
are (`committed.eventBytes`, `committed.ledgerBytes`). It is written last. Anything past
those marks is, by construction, from an import that never finished, and `recover()`
truncates to them.

The usual answer is a write-ahead journal replayed on recovery, and it is worse here: a
replay has to decide what to truncate, and it makes that decision without knowing whether
the bytes it is about to drop were committed by someone else. A single atomic authority
file cannot get that wrong.

## The lock

`locks/<runId>/` outside the run tree, with `owner.json` holding `{pid, host, since}`.
Staleness is decided by `process.kill(pid, 0)` — EPERM counts as alive.

Not an mtime heartbeat. A heartbeat cannot work in a single-threaded runtime, because it
shares the event loop with the work it is vouching for: any pause longer than the interval
(parsing a 158 MB session, a laptop suspend, a breakpoint) makes a live holder look dead,
a second process takes the lock, and both then write.

The lock lives **outside** the run directory because putting it inside means taking a lock
creates a run directory, and then every listing, prune and repair has to distinguish real
runs from directories that once held a lock.

## Redaction

One chokepoint, in `engine.sync`, and the order is the point: **redact the whole payload,
then truncate.** The other order puts a credential inside the kept window verbatim into
storage. Clipping first would be *safe* for the dropped middle but leaves a half-token
straddling the boundary that no detector matches — a partial leak that looks clean. The
cost is scanning full payloads; that is the right trade.

Two layers (`redact/patterns.ts`): named detectors for anything with a prefix, and an
entropy pass for the shapeless ones, restricted to a value under a key that declares it
secret.

Three findings worth keeping:

- **Key matching must be word-by-word.** A substring rule reads
  `const resolveArtifactAuthoritySnapshot = async () => {}` as a secret assignment,
  because "Authority" contains "auth", and redacts the word `async`. `keyboardShortcut`,
  `passthrough` and `monkeypatch` are the same bug. Keys are split on separators and
  camelCase humps.
- **`benignValue` must not excuse "one long alphanumeric word".** `Sup3rS3cretPw99` is
  exactly that shape, and so is every password anyone has chosen. A config value that is
  really a class name is better redacted and listed in `allow` than a password kept.
- **The replacement token contains no quote, backslash or newline.** A structured tool
  payload is JSON-parsed by whatever renders it, that failure is swallowed, and a quote in
  a tag silently deletes the open-tasks section of every handoff.

No vault. A tag-to-plaintext map would collect every credential the agents have ever
touched into one file worth stealing.

## Things learned from the real files

Each of these is in the adapters and each was wrong in the obvious version:

- **The Claude project directory encoding is lossy.** `cwd.replace(/[^a-zA-Z0-9]/g, '-')`
  — verified on 10 of 10 real directories — maps both `/proj/app` and `/proj-app` to
  `-proj-app`. A file found by directory is a candidate until its own `cwd` field agrees,
  or one project's sessions get handed to another.
- **A symlinked cwd finds nothing.** `/tmp` on macOS is `/private/tmp`, so the shell's
  spelling, `process.cwd()`'s and the tool's recorded one can all differ — and the answer
  "no sessions here" is confident and wrong. `adapters/cwd.ts` collects three spellings up
  front and resolves a recorded path before rejecting it.
- **Codex writes the same content twice**, as a `response_item` and as an `event_msg`.
  Reading both doubles every turn.
- **`apply_patch` anywhere in a tool input does not mean a file changed.** The string
  appears in 3 of 57 real Codex `exec` inputs and all 3 are mentions inside source code —
  a 100% false-positive rate. File changes come from tool inputs that *name* the file
  (`Write`, `Edit`) and otherwise from git.
- **Claude sidechains must be excluded.** One `Task` call holds a subagent's entire
  conversation, which you never saw.
- **Claude `isMeta` records must be excluded.** They are injected skill listings and
  system reminders; handing them over presents Claude's plumbing as your instructions.
- **Codex `developer` messages must be excluded.** 66 of them locally. They are Codex's
  own system prompt and environment block.
- **Codex `reasoning` is opaque** — `encrypted_content`, with an always-empty `summary` in
  the local corpus. It can only be carried verbatim, which appending to the rollout
  already does, and can never reach Claude.
- **Claude breaks its own uuid chain at a compaction** (`parentUuid: null`,
  `logicalParentUuid` pointing back). An appended record chains from the last record that
  has a uuid, which is correct on both sides of a boundary. A broken chain is read only up
  to the break, so most of a handoff silently disappears.
- **Codex's interface does not read the rollout.** It renders from a SQLite history at
  `~/.codex/thread_history_1.sqlite`, which Codex *projects* from the rollout — the
  `thread_history_projection_state` table tracks a byte offset per thread. So a
  synthesized rollout does reach the screen, but only through that projection, and only
  if it produces rows the renderer uses. Two measurements, in order:

  1. With `response_item` records alone, `thread_items` got 0 rows: the projector builds
     items from `event_msg / item_completed`, not from the API-facing records. Every turn
     in a real rollout is written **twice** — `response_item` for the model,
     `event_msg / item_completed` for the view.
  2. With both, `thread_items` got 6 rows and `thread_turns` got **0** — and the window
     was still empty. The renderer groups by turn, and a turn comes from the
     `event_msg / task_started` … `event_msg / task_complete` pair. With those added,
     `thread_turns` went to 4 rows with `status: completed`.

  Reading does the opposite and skips `event_msg`, because taking both counts every turn
  twice. One is the content; the other is a view of it.

- **`session_meta` and `turn_context` are inherited, not synthesized.** Sixteen and
  nineteen fields of provider, account, model, sandbox policy and approval rules. An
  absent `model_provider` makes Codex load the session and then refuse the first turn
  with `Model provider unavailable — this chat uses model provider ""`. Hardcoding
  `"openai"` fixes that one field and leaves the rest wrong; copying the newest rollout
  Codex wrote itself is right by construction, and skipping baton's own rollouts as
  sources stops a first mistake propagating forward.

- **Codex rollouts carry a monotonic `ordinal`.** An appended record continues it;
  restarting at 0 leaves two records claiming one position.

## Adding a third tool

Implement `src/adapters/types.ts` and pass `test/adapters.test.ts` with fixtures built
from that tool's real session files — not from its documentation. The read side must
answer, for that format: what is a subagent, what is injected context, what is the tool's
own instruction channel, what is a duplicate of something already read, and where does
the tool record the working directory. Getting any of those wrong is silent.

The write side has one more question, and it is the one that cost the most here: **does
the tool's interface read the file you are writing?** Claude Code's does — appending to
its JSONL is enough. Codex's does not; it renders from a SQLite projection of the
rollout, so a file that satisfies the model can still draw an empty window. Verify both
halves separately, and verify the drawing half through the interactive command rather
than the print/exec one, because the print path never draws anything and will pass.
