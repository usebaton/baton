<div align="center">

# 🪃 baton

**Move a coding task between Claude Code and Codex without losing the thread.**

[![license](https://img.shields.io/badge/license-MIT-black)](LICENSE)
[![node](https://img.shields.io/badge/node-%E2%89%A520.11-black)](package.json)
[![tests](https://img.shields.io/badge/tests-314%20passing-black)](test)

</div>

You hit a usage limit. Or the other tool is simply better at the thing in front of you.
`baton codex` hands the task over; `baton claude` hands it back — continuing the session
you already had, with everything the other tool did folded in.

```console
$ baton codex
baton: asking claude what it knows that the code does not say…
baton: claude added 7 entries to the ledger
Carried claude a1ddb644 into codex 01a216d2 — the session codex already had.
  Everything that was already in it is untouched; only the new turns were appended.
```

Local only. No server, no daemon, no account, no network.

<details>
<summary><b>Is this what you were looking for?</b></summary>

- You ran out of Claude Code usage and want to carry on in Codex — or the reverse.
- You want to **switch between Claude Code and Codex mid-task** without re-explaining it.
- You want to **resume a Claude Code session from another coding agent**.
- Your task outlived its context window and the tool compacted away the part you needed.
- You want the **dead ends** carried over, not just the code — so the next agent doesn't
  re-walk them.
- You want all of it to stay **on your machine**, with credentials stripped on the way.

If you were looking for a *shared memory server* for agents, or a prompt/context manager,
this isn't that. baton moves one task between two specific CLIs by writing their own
session formats.

</details>

## Install

```sh
npm install -g @usebaton/baton
```

Node 20.11+, plus Claude Code and/or Codex on your `PATH`.

## Use

```sh
baton          # what's in this directory, grouped by task
baton codex    # hand the current task to codex and open it there
baton claude   # hand it back
```

`bt` is an alias for `baton`.

```console
$ baton
3 sessions in /Users/me/project · 1 task, newest first

task 6f94c0b  make the lock safe against a suspended holder
  → 1  claude  a1ddb644-3c7e-4f21-9d08-5b2a71ee0c43  2m ago   151.8M  you started it
    2  codex   01a216d2-9f26-4208-b05e-019f97b478bc  2d ago     154K  written by baton

not part of any task yet
       claude  3b651fb6-0a44-4d19-b8e1-77cf0d5e2b90  4h ago    48.3M  "now check the CSV export handles an empty range"

→ is the session a bare command acts on, and the one you are typing in.
1 2 3 … is the order one task moved between tools. Handing over moves along the chain, never starting a third.

Next:
  baton codex                   carry the → task into codex and open it there
  baton -s <session id> codex   carry one of the other sessions instead — paste any id above
  baton show                    the → task in full: what it is, what was decided, what did not work
```

The numbers are the order the task moved between tools, so which Codex session is carrying
the same work as which Claude session is something you read rather than work out. Session ids
are printed in full because that is what `-s` and the tools' own `--resume` take — paste one
to act on a session that isn't the `→`.

Several terminals in one repo is normal, so sessions are tracked individually and grouped by
the task they belong to, never folded together by directory.

## Commands

| | |
| --- | --- |
| `baton` · `baton status` | sessions here, grouped by task |
| `baton codex` · `baton claude` | hand over and open it there |
| `baton show` | the task: session chain, goal, decisions, dead ends |
| `baton note "…"` | add something to the record yourself |
| `baton doc codex` | print what *would* be handed over; write nothing |
| `baton log` | the end of the conversation, as baton holds it |
| `baton redactions` | what baton removed before handing anything over |
| `baton forget` | delete a task's record |
| `baton doctor` | check the install, the store, the redaction policy |

`--no-launch` writes the handoff without opening the tool · `--no-ask` skips the one model
turn baton spends · `--fresh` starts a new session instead of continuing one · `-C <dir>`
works on another directory.

## How it works

**The session continues in its own format.** Handing a task to a tool that already has a
session in it appends to that session's own file — so `claude --resume <the same id>`
picks up where it left off, native tool calls and images and compaction intact, with or
without baton.

**A ledger carries what the conversation can't.** Tools compact their own history: one
real session on the machine this was built on has had **16.4 million tokens** compacted
out of it, and that history is gone from the file. So the transcript can't be the carrier.
baton keeps a deduplicated record instead — goal, acceptance criteria, decisions **and
why**, approaches that were tried and failed, constraints, traps, files in play, last test
result. Most is derived from git and from what already happened; the rest comes from
spending one turn asking the session you're leaving what it knows.

In the handoff, **"Already tried, did not work" comes third** — ahead of decisions, the
diff and the conversation. Re-walking a dead end is the most expensive thing a handoff can
cost you, and the only one the next agent can't recover from the code.

→ [docs/architecture.md](docs/architecture.md) for the rest, including the ten things real
session files turned out to do that their obvious reading doesn't.
→ [中文使用教程](docs/使用教程.md)

## Secrets

Everything imported is redacted before it's written anywhere — on the whole payload,
before any truncation. Named detectors catch anything with a recognisable prefix; an
entropy pass catches the rest, restricted to values under a key that declares them secret.
A removed value becomes `[redacted:env-value#7fltc3]`: same tag for the same value within
a task, useless outside it. `baton redactions` lists what went.

```json
// ~/.baton/redaction.json
{
  "deny": ["Pw9kR2mXqL7vNb4T"],
  "allow": ["^postgres$"]
}
```

Two things to know. **A secret used as a bare string can't be detected** — in a grep
pattern, as a positional argument, in a fixture there's no key naming it and no prefix on
it; put it in `deny` and baton catches it everywhere. And **your code crosses vendors** —
that's what the tool is for. Redaction stops credentials; code, architecture and business
logic go over.

## Limits

- **Claude Code and Codex only.** A third tool needs an adapter
  ([`src/adapters/types.ts`](src/adapters/types.ts)) and has to pass the same tests.
- **No daemon, no hooks.** Importing happens when you run `baton`, incrementally.
- **It never runs a command to find out.** The last test result is read out of the
  conversation, not re-run.
- **It won't write to the session you're sitting in.** Two writers on one file interleave
  silently; `--fresh` is the way round.
- **Codex reasoning doesn't cross tools.** It's encrypted, so it survives a handoff back
  into Codex and can't reach Claude.

## Develop

```sh
npm install
npm test     # 314 tests
npm run lint
npm run build
```

## License

MIT © [Charlie Chen](https://github.com/Charlie-Chen996)
