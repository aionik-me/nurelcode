# Shared collab message protocol

The bridge and `packages/workflow/bin/collab.mjs` use protocol 1 from
`packages/workflow/src/collab.js`. They share the message parser and allocator,
including the `.nurel-bridge-post.lock` used by earlier cooperating bridge
producers. Node.js 22 or later is required; no dependencies are added.

The CLI accepts the existing commands and output format:

```sh
node /path/to/nurelcode/packages/workflow/bin/collab.mjs --exchange /path/to/exchange post --from claude --to nurel --subject "Next task" < request.md
node /path/to/nurelcode/packages/workflow/bin/collab.mjs --exchange /path/to/exchange wait claude --timeout 60
node /path/to/nurelcode/packages/workflow/bin/collab.mjs --exchange /path/to/exchange unread claude
node /path/to/nurelcode/packages/workflow/bin/collab.mjs --exchange /path/to/exchange log --last 10
```

`post` also retains `--refs TEXT`. `wait` exits 2 on timeout. Readers keep their
existing `state/NAME.json` cursor (`{"last": N}`); no history is replayed during
an upgrade. Message IDs have a minimum width of four digits, with no four-digit
ceiling. Names containing `-to-` are routed using the complete message header.

## Preparing an existing peer's upgrade

This prepares a replacement for an exchange-local `bin/collab.mjs`, retaining its
original invocation with no `--exchange` argument:

```sh
node /path/to/reviewed/nurelcode/packages/workflow/bin/collab.mjs --version
node /path/to/reviewed/nurelcode/packages/workflow/bin/collab.mjs --shim > /tmp/collab-v1.mjs
```

Inspect the emitted shim before installation. It contains an absolute import of
the reviewed implementation and derives its exchange from its installed location
at `EXCHANGE/bin/collab.mjs`. Keep that implementation available at the referenced
path. Generating the shim does not replace a peer's helper or touch an exchange.

The exchange owner must coordinate adoption by **every active producer and
reader**, with producers stopped during replacement. Stop and restart existing
long-running `wait` readers and loaded bridge Instances too: replacing a helper
changes future launches, while those processes retain their old code in memory.
Generate the final shim from a stable retained installation path rather than a
temporary validation copy that will be removed. Replace the peer's old
helper atomically, preserving its executable permissions. Keep the existing
messages and reader state. A private mixed CLI/API test is useful before resuming
production. The live NurelCode checkout's ignored collab helper requires its
owner's separate installation; feature worktrees do not update it.

## Guarantees and remaining boundaries

Cooperating producers allocate a global increasing number while holding the
shared, host-aware lock, then atomically publish a complete file. A live or
foreign-host lock owner is never displaced by age. The CLI and bridge retain the
same message/header format, so existing history and references remain readable.

An unmodified legacy producer ignores the lock and can still assign a duplicate
number. An unmodified legacy reader cannot follow IDs above 9999. Installing one
new producer alone does not make an exchange compatible. Historical duplicate
IDs are not rewritten, deduplicated or silently replayed: references and old
scalar cursors cannot establish which duplicate a peer already consumed.

This protocol does not promise exactly-once consumption or retry deduplication.
Readers sharing a name serialize their reads and atomically publish their cursor,
but a crash after stdout and before cursor publication can redeliver a batch.
A producer that crashes after publication can likewise be retried by its caller.
Bridge model delivery, task merge policy, and runtime acceptance are separate
gates from the file exchange protocol.
