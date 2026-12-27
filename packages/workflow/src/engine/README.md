# Engine boundary

Features import `index.js` for server and process services and `ui.js` for terminal services.
Runtime names, API details and version profiles belong in `v1/`, behind those facades. A new
generation gets its own directory; the name and coupling tests exempt only those directories.

The UI facade supplies live palette colors, selection-aware click factories, terminal size/title
and optional raw output. Activity subscriptions observe raw input (or key/paste events when that
stream is absent) plus resize; callers own their disposal. Terminal size is read on demand, so
views that need reactive dimensions still own their resize hook.

`route.sessionID()` reads the conversation on screen. `route.current()` returns an owned
`{ view, sessionID }` snapshot for queued work; it never returns the host's mutable route or params.
Views compare `view` as an opaque identity. `route.openSession(id)` performs navigation.

`themes.install(file)`, `select(name)` and `has(name)` own theme registration and selection.
`themes.ready` and `themes.selected` read the host lazily so a UI reset or theme replacement stays
reactive. Installation failures and selection refusals remain visible to their callers.

`terminal.decorateExit(transform, stream)` installs one exit-output transform per host renderer.
It returns false for a duplicate and true when installed. Output is wrapped only after the host
restores its stream during destruction; artwork preparation stays outside the early adapter.

`sessions.info(id, { directory, signal })` returns an immutable `{ id, title, parentID, updatedAt }`
snapshot, with optional fields left undefined. It validates identity and field types; SDK envelopes,
native timestamps and unknown fields do not escape. `EngineError` exposes `operation`, `code`,
`sessionID`, optional HTTP `status` and an opaque `cause`. Codes distinguish `invalid_input`,
`invalid_response`, `aborted`, `not_found` and `request_failed`.

`sessions.state(id)` returns an owned `busy`, `retry`, `idle` or `unknown` string. Explicit live
status events take priority. The native `ready` flag includes partial and fast startup, so it
cannot prove that an omitted active-status entry is idle.

`sessions.observe(onChange)` activates coalesced metadata sampling for missing states of known
sessions in the current directory, once the harness's configuration has arrived. The callback
invalidates the caller's reactive view and optionally receives an owned `EngineError`. A completed,
validated status response may establish idle from an omitted entry. Before that response, or for
an unavailable API, unknown session, another directory or malformed response, state stays unknown.
The runtime admission contract probes `client.session.status` before accepting a new backend.
Snapshots never expose SDK records. Newly needed sessions share one read, at most 64 queued IDs.
Primitive samples have weak keys to the runtime's loaded metadata objects, retaining no removed
session and avoiding eviction-driven requests in large views. Reads are serial and bounded at four seconds.

There is no periodic poll or per-token request. Runtime reconnection invalidates old samples and
permits a fresh read. Host, client or directory replacement discards the previous context; late
answers cannot publish into its replacement. The returned disposer stops that observer; the last
observer cancels the read and removes the reconnect subscription. Views and restart decisions
preserve unknown rather than treating it as a stopped turn.

Concurrent metadata reads without a caller signal share one request per session and directory.
No settled result is cached. Coalescing tracks at most 64 active keys; overflow still reads normally.
Directory and signal are captured at call time; signal-bearing reads remain independent.
Raw transcript and session-write codecs are later work.

`sessionInfo(client, id, { directory, signal })` reads server-side metadata using the same identity
and error codec as the UI. Its frozen snapshot adds `createdAt` and a `compacting` boolean to the
UI's `id`, `title`, `parentID` and `updatedAt` fields. Native timestamps and SDK envelopes stay in
the adapter. Scope is captured before IO, cancellation wins over a late answer, and settled reads
are never cached. The UI's existing snapshot and bounded in-flight coalescing stay unchanged.

`sessionStates(client, ids, { directory, signal })` reads server-side states for the named sessions.
It returns an immutable dictionary of `busy`, `retry` or `idle` strings. Only a successful,
validated response establishes idle for an omitted ID; failed or malformed reads throw an owned
`EngineError` with operation `session.states`. The adapter owns the runtime's sparse list and SDK
envelope. IDs and scope are captured before IO, cancellation cannot publish a late answer, and no
settled cache or periodic poll is added. Bridge leaves peer messages queued when this read fails.

`instanceIdle(client, options)` uses the same validated read and returns true only when every
session in the selected directory is idle. Its errors have operation `instance.idle`; live agent
changes keep waiting when that read fails. Existing merge, test-gate and council guards still apply
after the session check, and the idle snapshot does not lock admission of a later turn.

`projectGit(client)` owns project Git reads for Files and Changes. `entries({ directory, signal })`
returns an immutable array of immediate names. `changes(options)` returns an immutable project
snapshot with its branch, tracking metadata and project-relative file changes; `diff(path, options)`
returns only that exact project's file and patch, or undefined when it is absent. Directory and
cancellation scope are captured at call time. Errors use owned `EngineError` codes and
`project.entries`, `project.changes` or `project.diff` operations.

The generation maps repository paths and native statuses, including untracked files reported as
added. Staging and tracking metadata unavailable in the current API stay unavailable. Windows
separators become project-relative slashes; literal backslashes in POSIX names are preserved.
Foreign project paths cannot alias the selected file by suffix. Snapshots never retain SDK records.
Refreshes use the existing one listing, three status-metadata or two diff reads, without a settled
result cache. Missing optional branch metadata does not hide cancellation of the overall read.

The facades currently expose the shipped v1 implementation. `engineGeneration()` selects the
major version for candidate package lookup and keeps future majors distinct. Package metadata
for a candidate does not make that generation a supported launch backend; its adapter and
contract checks must ship before the launcher can select it.

`RUNTIME_STORAGE` is the backend's immutable storage migration description: `moveData` and
`moveCache` name entries that a session needs again, and `copyData` names entries that stay shared
as well. The harness treats those names as opaque and owns locking, staging, rollback and launch
admission. `databaseFiles` names suffixes to copy beside the main database, and `busyDatabaseFiles`
names those checked for an active session; both start with the main file's empty suffix. The adapter
supplies database paths through `runtimeDatabase`. Storage names and file sets belong to the generation
adapter; the migration worker applies its existing policy to that description.

The startup conformance probe uses `freshRuntimeProfile()` to load an independent implementation.
Reloading a facade with a URL query would reuse its cached dependency and miss startup selection.
The implementation's checkout-relative plugin lookup must also follow its physical location.

The v1 implementation supports the 1.19 minor profile and keymap API. The retired 1.4 profile and
keybind API are unavailable. Launch admission checks the selected version before copying session
data or calling the launcher, including a failed or deferred upgrade and an external selection.
Candidate verification can still inspect unsupported versions in its private fixture.

Neutral hook payloads, one host plugin and session/config facades are later increments.
