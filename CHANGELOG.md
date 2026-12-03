# Changelog

## 0.1.0

First release.

- Hand a task between Claude Code and Codex, in both directions.
- Handing over **continues** the session the target tool already has, in that tool's own
  format, rather than copying it. `claude --resume <the same id>` keeps working.
- A ledger carries what the transcript cannot: goal, acceptance criteria, decisions and
  why, approaches that were tried and failed, constraints, traps, files in play, last test
  result. Tools compact their own history — one real session measured here had 16.4M
  tokens removed from it — so the conversation alone is not a carrier.
- Sessions are tracked individually and grouped by task, because several terminals in one
  repository is normal.
- Everything imported is redacted before it is stored, on the whole payload, before any
  truncation.
- Refuses to write to the session the process is running inside.
