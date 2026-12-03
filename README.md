# baton

Pass a coding task between Claude Code and Codex without dropping it.

You hit a usage limit in one tool, or the other one is simply better at the thing in
front of you. `baton codex` hands the task over; `baton claude` hands it back. The
session you already had is continued, not replaced, and what the other tool did comes
back with it.

```
$ baton
3 sessions in /Users/me/project

run 6f94c0b  make the lock safe against a suspended holder
  * claude a1ddb644  151.8M  2m ago    you started this one
    codex  01a216d2    154K  2d ago    written by baton from claude

not part of any run yet
    claude 3b651fb6   48.3M  4h ago   “now check the CSV export handles an empty range”

* is where a bare command acts. Hand that task over with baton codex,
or pick another with baton -s <session> codex.
Sessions under one run are one task. Handing over moves between them; a third is never started.

$ baton codex
baton: asking claude what it knows that the code does not say…
baton: 7 entries added to the ledger
Handed run 6f94c0b to codex — continuing session 01a216d2 (from claude a1ddb644)
  Its own history is intact; only what happened elsewhere was appended.
```

## Install

```bash
npm install -g @charlie-chen/baton
```

Needs Node 20.11 or newer. Nothing else: no server, no daemon, no account, no network.
Everything lives in `~/.baton`, owned by you and readable only by you.

## The whole command surface

| | |
|---|---|
| `baton` (or `baton status`) | every session in this directory, grouped by the task each belongs to |
| `baton codex` / `baton claude` | hand the task over and pick it up there |
| `baton show` | one task: its session chain, and the ledger — what it is, what was decided, what did not work |
| `baton note "…"` | add something to the ledger yourself |
| `baton log` | the end of the conversation, as baton holds it |
| `baton doc codex` | print the document that *would* be handed over, and write nothing |
| `baton redactions` | what baton removed before handing anything over |
| `baton forget` | delete a run |
| `baton doctor` | check the install, the store and the redaction policy |

Useful flags: `-s <session>` to act on a session other than the most recent one,
`-C <dir>` for another directory, `--no-launch` to write the handoff without starting
the tool, `--no-ask` to skip the one model turn baton spends, `--fresh` to start a new
session rather than continue the one that exists.

## How it works

Two layers, because neither is enough alone.

**The session is continued in its own format.** Handing a run to a tool that already has
a session in it appends to that session's own file, in that tool's own format. So
`claude --resume <the same id>` picks up where it left off, its native tool calls and
images and its own compaction all intact, and `codex resume` keeps working on the Codex
leg whether or not baton is involved. Nothing is copied: a copy-per-handoff of a 157 MB
session is 1.5 GB after ten handoffs, and ten session ids for one piece of work.

**The ledger is what survives compaction.** This is the part that matters for a long
task. On the machine this was written on, one real Claude session has had **16,382,397
tokens compacted out of it** across 17 compactions — that history is not in the file any
more, and no amount of reading the file brings it back. So the raw conversation cannot be
the carrier. The ledger is: goal, acceptance criteria, decisions **and why**, approaches
that were tried and failed, constraints, traps, unverified assumptions, the files in
play, the last test result. It is append-only, and an entry supersedes the earlier entry
on the same subject, so it stays the size of the task rather than the size of the
transcript.

The ledger fills from three places. Most of it is **derived** — from git, and from what
already happened in the conversation — which costs nothing and is more accurate than
asking, because an agent paraphrasing a file list gets a path wrong. Some of it is
**yours**, via `baton note`. And one part can only come from asking: the approaches that
were tried and failed. Those exist in no searchable form anywhere, so `baton codex`
spends one turn in the session you are leaving to write them down. If that turn times
out, fails, or comes back unparseable, the handoff still happens with everything else.

In the document handed over, **"Already tried, did not work" comes third**, ahead of
decisions, the diff and the conversation. Re-walking a dead end is the most expensive
failure a handoff has, and it is the one thing the next agent cannot recover from the
code.

## Runs are sessions, not directories

Several terminals in one repository is how the work actually happens, so a run is a chain
of sessions — not a directory. Two terminals in one repo are two runs and stay that way.
A directory-keyed design folds them together: whichever session was touched last gets
adopted, and from then on every handoff carries both conversations.

`baton` groups what it can see by task, so which Codex session is carrying the same work
as which Claude session is something you read rather than work out. `-s <session>` acts on
a specific one.

Each line quotes **the last thing you typed** in that session, which is how you tell two
of them apart. The latest turn rather than the first, because the first is misleading on
exactly the sessions where you need the help: the 154 MB session this was written in
opened by asking for work logs from GitHub commits, weeks before any of this existed. It
is read from the end of the file, so listing a 154 MB session costs the same as a 154 KB
one.

Each tool gets **one** session per task. The first handoff to Codex writes one; every
handoff after that appends to it. So a task that bounces back and forth ten times still
has exactly two sessions, and both keep working under their own tool's `--resume`.

## Secrets

Everything imported goes through one redaction pass before it is written anywhere, and
the pass runs on the **whole** payload before anything is truncated. The other order —
truncate, then keep the original somewhere — puts a credential inside the kept window
verbatim into storage, which is exactly the failure this is arranged to avoid.

Two layers: named detectors for anything with a recognisable prefix (tokens, keys, URIs
with inline passwords, private key blocks), and an entropy pass for the ones with no
shape at all, restricted to values under a key that declares them secret. The two most
valuable rules are the least obvious: `KEY=value` and `"key": "value"` are the only
things that catch a printed `.env` or a credentials file read back out.

A removed value becomes `[redacted:env-value#7fltc3]` — the same tag for the same value
within a run, so the next agent can see two mentions are one value, and useless outside
the run, because the tag is an HMAC under a key that never leaves the run directory.
`baton redactions` lists what went, with a preview too short to use. There is no vault:
a tag-to-plaintext map would collect every credential your agents have ever touched into
one file worth stealing.

### The one thing patterns cannot do

A credential used as a *bare string* — in a grep pattern, as a positional argument, in a
test fixture — is indistinguishable from any other quoted text. There is no key naming
it, no URI around it, no prefix on it. Measured on a real 154 MB session: of 34
occurrences of a production database password, every single one was of this shape,
because the session had spent time scrubbing that password out of a repository and was
therefore passing it to `grep` and `sed` as a search term.

`baton doctor` cannot find these and no detector will. What works is telling baton:

```json
{ "deny": ["Pw9kR2mXqL7vNb4T", "ghp_0123456789[A-Za-z0-9]+"] }
```

in `~/.baton/redaction.json`. A `deny` pattern is matched literally, everywhere, with no
inference — so it catches exactly the positions the inferring rules cannot reach. If you
know a value is a secret, this is where that knowledge goes.

If something is being redacted that should not be — a local dev password, say — add it to
`allow` in `~/.baton/redaction.json`. `baton doctor` reports a policy that does not parse,
because a config typo that silently redacts nothing is the one failure you would not
find out about until afterwards.

## What it does not do

- **No third tool.** Claude Code and Codex. The adapter interface is one file
  (`src/adapters/types.ts`) and a third one needs to pass the same tests.
- **No daemon, no hooks.** Importing happens when you run `baton`, is incremental from a
  byte offset, and is idempotent. There is nothing in the background.
- **It never runs a command to find out.** The last test result is read out of the
  conversation, not re-run. A handoff tool that executes a string from a transcript is a
  handoff tool that runs arbitrary code on your machine unasked.
- **It does not inline an untracked file.** New files are listed; their contents are not.
  That is how a `.env` would reach a handoff whole.
- **Opaque reasoning does not cross tools.** Codex encrypts its reasoning blocks, so they
  survive a handoff back into Codex (the rollout is appended, not rebuilt) and cannot be
  carried into Claude. Nothing can change that from outside the tool.
- **The content of your work does cross vendors.** That is the point of the tool.
  Redaction stops credentials; your code, architecture and business logic go over. If
  that needs a boundary, the boundary is a policy decision, not a feature.

## License

MIT © Charlie Chen
