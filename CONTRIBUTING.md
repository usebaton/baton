# Contributing

```sh
npm install
npm test          # 272 tests, coverage gate at 94% statements
npm run lint
npm run build
```

Please open an issue before a large change, so we don't both write it.

## Adding a tool

The most useful thing anyone can add is a third adapter. Implement
[`src/adapters/types.ts`](src/adapters/types.ts) and pass
[`test/adapters.test.ts`](test/adapters.test.ts).

Build the fixtures from that tool's **real session files**, not from its documentation.
Every rule in the existing two adapters came from reading live files, and several of them
contradict the obvious reading — see the end of
[docs/architecture.md](docs/architecture.md). Your adapter has to answer five questions
for its format, and getting any of them wrong fails silently:

1. What is a subagent's conversation, so it stays out?
2. What is injected context, so it isn't attributed to the user?
3. What is the tool's own instruction channel?
4. What is a duplicate of something already read?
5. Where does the tool record the working directory?

## Redaction

If you add a detector, add it to [`test/fixtures/secrets.ts`](test/fixtures/secrets.ts)
with a case in `SECRETS`, and consider whether it needs a case in `BENIGN` too. That file
is where the suite states what must be caught and what must be left alone.

**Every value in that file is synthetic and has to stay that way.** It is committed, and
the sink test greps for each string across a whole directory tree — so a real credential
put there is both published and searched for.

## Commits

Say what changed and why it was wrong before. The reason matters more than the diff; if a
defect was found by measurement, put the measurement in the message.
