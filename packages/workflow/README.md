# Nurel workflow

This layer uses the existing runtime provider, subagent, and MCP interfaces. It
adds an editable model registry, explicit specialist activation, a launcher,
compatibility checks, and image tools. It does not change the runtime's session loop
or require a model gateway. The workflow commands and MCP sidecar use Node 22+
and have no external dependencies. Background native tools use the plugin API
already installed by the runtime.

## Machine setup and the nurelcode command

On a new macOS or Linux machine, clone the checkout and run:

```sh
./install
```

The installer checks for Node.js 22+. When it is missing or older, it asks once and
then installs [nvm](https://github.com/nvm-sh/nvm) and Node.js 22 itself (`--yes`
accepts without asking, for scripts). It then runs setup, which installs the runtime
NurelCode pins (1.19.4, with its plugin API and SDK) privately under the ignored
`.nurel/runtime/` directory with npm, creates the `nurelcode` command and the settings
file, and checks the model servers. A private runtime of another version, such as the
1.4.3 that earlier releases installed, is upgraded in place: the new version is installed
beside it and replaces it only once it runs, so a failed upgrade keeps the old one.
Updating NurelCode (`nurelcode update`, [below](#updating-nurelcode)) or the checkout and running
`./setup.sh` (or `./install`) therefore ends on the pinned runtime, and so does the next launch: a launch on an older private runtime
upgrades it first, unless a session still runs on it (the pinned runtime migrates the
sessions' shared storage, which the older one cannot then open). Sessions started before
an upgrade keep their runtime until they end; its old install is removed once none runs.

When a project moves on its disk, NurelCode brings its team records, checkouts and branches
along. After a verified rename, use `nurelcode --continue` or `nurelcode --session ID`
in the new folder to reopen the original main and its stopped team sessions. NurelCode
checks the project identity, session owners and checkout directories before resuming work.
For a copy or a move whose origin cannot be proven, `nurelcode team rehome` adopts the
records and repairs Git's checkout paths. Start a new main session there.
Cancel an interrupted task with `workflow_task_cancel`, then use
`workflow_task_start continue_from: "TASK_ID"` to bring its saved branch and work into a fresh
task. Request a fresh review of an unchanged submitted candidate with `workflow_task_review`.
The first launch after the move explains this in its Project launch note and `/notes`.
The runtime keeps NurelCode's sessions in a database of NurelCode's own,
`~/.local/share/nurelcode/runtime/opencode.db` (under `XDG_DATA_HOME` when set), not in the
`opencode.db` that every runtime on the machine opens by default: another runtime there, such as
a stock one or OpenCode 2 (which migrates that file in place, one way), no longer touches them.
The first launch after the update copies the shared database there, with its write-ahead log,
and leaves the shared one as it was. While a runtime still has the shared database open, a
launch keeps the sessions there and says so in one line; the first launch after it closes makes
the copy. The runtime's logs, snapshots and tool output stay in its shared data folder. What
the runtime remembers (the models picked last, its UI settings) and the global configuration it
reads live in folders of NurelCode's own too, so a stock runtime's settings and model picks never
reach a NurelCode session ([Where NurelCode keeps its settings](#where-nurelcode-keeps-its-settings)).
NurelCode installs and upgrades its runtime itself: `/update` in the app is NurelCode's own update, in the
place of the runtime's (which offers OpenCode 2 and is never shown).
A different runtime that happens to be on PATH is never picked up; `--runtime PATH`
names one explicitly. A normal launch requires a readable version and a compatible major
version; an unknown major cannot open NurelCode's session database. Before trying another
runtime version, `nurelcode runtime verify
--candidate PATH` checks it against everything NurelCode relies on, in a private folder and
without a model (`nurelcode runtime verify -h`). Bun is only needed for UI bundle checks. Ollama is optional
when your inference endpoints are remote. No model weights are downloaded and no
model server is started. `./setup.sh` runs setup alone with the same options.

No model server is assumed. In a terminal, a setup without one asks for the main
model's server, with examples (`http://HOST:PORT/v1` for llama.cpp, SGLang or vLLM,
`http://127.0.0.1:11434/v1` for Ollama, `https://openrouter.ai/api/v1`), and the
name of the variable holding its key if it needs one. The key itself is never asked
or shown: a variable not saved yet can be saved there with `nurelcode key set NAME`,
which reads it hidden. Setup then lists the models the server serves to pick main
from, and asks for more servers for agents until Enter. A URL that does not answer is
asked again; Enter on the first question skips. Without a terminal (scripts, CI) or
a URL, setup adds no server, exits 0 and says how to add one. The first launch
without one opens the UI anyway, with the dialog that adds it
([below](#first-launch-without-a-model-server)). A server that does not answer setup's model
checks never ends setup: it says what failed, still installs the command and prints the next
steps, and NurelCode launches on what answers.

Nothing a launch finds stops it. An agent whose server's key this machine lacks sits out of
the session, and a launch note names the key: set it with `/key` or `nurelcode key set NAME`
and the agent joins once nothing runs, with no restart; main on such a server starts all the
same and answers once its key is set. A registry that cannot be used (not valid JSON, or
breaking a rule) is named with its file and its problem by every command; a launch then runs
on its newest backup that works, read only, and `nurelcode registry restore` puts that backup
back, keeping the broken file beside it.

Setup uses `~/.local/bin` or `~/bin` when either is already on PATH. Otherwise
it installs `nurelcode` in `~/.local/bin`. Fish saves the folder with `fish_add_path`
and setup verifies the launcher in a fresh Fish shell. Bash gets a managed PATH
entry in both its login file and `.bashrc`. Zsh uses `.zshrc` under `ZDOTDIR`
or your home folder. Run `./setup.sh --no-shell` to manage PATH yourself.
The launcher remembers the Node.js executable used during setup, so it can
start without loading nvm. On Arch Linux, install both `nodejs` and `npm` if
you use system packages. You can rerun `./install` after installing a missing package.
Settings are preserved unless explicitly overridden by `--main-*` options.
Re-running is supported; an unrelated existing `nurelcode` command is not overwritten.

In a terminal, setup also offers a short command once, `ncode` by default: the same
launcher beside `nurelcode`. A name that is a shell builtin or already a command on
your PATH (`nc` is netcat on macOS) is refused with a free one to try instead. The
answer is remembered, so re-running setup or `nurelcode update` does not ask again;
scripts use `--short NAME`. `nurelcode shortcut` shows it, `nurelcode shortcut add NAME`
changes it and `nurelcode shortcut remove` removes it.

The runtime's file search (the glob and grep tools) runs ripgrep. With `rg` on your
PATH it uses that; otherwise setup places the ripgrep build the runtime expects in
NurelCode's runtime cache, checked against sha256 values pinned with the runtime, so
no session has to download it. Offline, setup still finishes and says how to install
ripgrep (`brew install ripgrep`, or your package manager); setup fetches it when run
again online. `NURELCODE_RIPGREP_MIRROR` names a mirror of the release archives,
checked the same way. `nurelcode doctor` shows which `rg` the runtime runs.

```sh
./setup.sh --help
./setup.sh --skip-probe                 # install while servers are offline
./setup.sh --no-install                 # require the installed private runtime; download nothing
./setup.sh --bin-dir /custom/bin --no-shell

# Initial endpoint on a fresh machine without asking; root URLs gain /v1 automatically.
./setup.sh --main-url http://HOST:11434 --main-kind ollama --main-model MODEL_ID
./setup.sh --main-url https://my-server.example/v1 --main-key-env MY_SERVER_KEY

# Set or repair the main URL on an existing install, then discover and check it.
./setup.sh --main-url http://localhost:8080/v1
# Pick explicitly when the endpoint advertises multiple models.
./setup.sh --main-url http://HOST:8080/v1 --main-model SERVER_MODEL_ID
```

The default registry is `CHECKOUT/.nurel/workflow.json`. Override it during setup
with `--registry FILE`; that shortcut will share the selected registry. Re-running
without `--main-*` preserves settings and resumes checks. Explicit `--main-*`
options update the currently selected main provider/model without resetting
agents. Agents sharing that provider follow its URL; pinned slot aliases sharing
the main upstream model follow its ID. Their individual context limits remain
unchanged. Without `--skip-probe`, setup
discovers an unresolved main ID when exactly one is advertised, probes inventory,
streaming, tool calls and tool results, reads context/output metadata, and checks
that the runtime can load the generated configuration. Unreachable endpoints and
failed probes return a failing exit code; already-created shortcuts remain usable.
An explicit `--main-url` also triggers model discovery unless `--main-model` is
given. If discovery fails or several models are advertised, re-run with
`--main-model SERVER_MODEL_ID`. Setup retains saved settings after failed checks.

If launching reports `No upstream ID selected`, the registry exists but discovery
has not finished. Check the URL with `nurelcode list`, then run:

```sh
nurelcode discover lan --select-main
nurelcode
```

Use the actual provider name from `nurelcode list` if the main is not `lan/glm`.
`localhost` refers to the machine running nurelcode; use the inference server's
LAN address when it runs on another machine.

From any project folder:

```sh
nurelcode                              # launch in the current folder
nurelcode -s ses_YOUR_SESSION_ID        # resume from the original project folder
nurelcode -c                           # continue the latest session in this folder
nurelcode help                         # commands grouped by task
nurelcode help research                # read-only investigation with Swarm
nurelcode help video                   # video, Studio and LoRAs
nurelcode agent -h                     # agent subcommands
nurelcode agent update -h              # model/destination update examples
nurelcode agent remove -h              # removal behavior and examples
nurelcode agents                       # activation, selected agent, model and URL
nurelcode doctor --probe               # check all active models
nurelcode agent add thinker --model lan/glm --role primary
nurelcode run --agent thinker           # select for this launch only
nurelcode agent select thinker          # persist selection; enables that agent
nurelcode agent select nurel            # restore the development coordinator
```

Every command and subcommand accepts `-h` or `--help`, including `agent add`,
`agent select`, and `model select`. `nurelcode help agent update` is an equivalent
form. Help works before setup, without loading the registry or contacting model
servers. Use `bin/nurelcode -h` directly if the shortcut is not installed yet.

The launcher adds a NurelCode terminal wordmark and, until you pick another theme, an
emerald theme with dark forest backgrounds (and a corresponding light palette). Agent status sits below
the home prompt, leaving the model row clear. An agent's details show its slot
and detailed settings; `/workflow` follows the team's work (see
[The Workflow view](#the-workflow-view)); `/effort` explains which named levels have been configured.
Models without a verified effort profile display "model default" rather than an
unsupported warning. Theme installation and effort refresh run after startup
without blocking the first frame. Explicit `OPENCODE_TUI_CONFIG` overrides remain
preserved; `--no-status` disables the workflow UI plugin for troubleshooting.
The session footer shows the NurelCode release version; the terminal tab title
follows the active session. The terminal-title toggle and an explicit
`OPENCODE_DISABLE_TERMINAL_TITLE=1` are respected. **NurelCode help** in the command
palette, or `/nurel-help`, lists the main commands and this documentation's path.
Help, goal summaries and agent detail panels scroll with the arrow
and page keys, Home/End or the mouse wheel. Their titles and confirmation buttons
stay visible in small terminals and during resize. Short messages fit their
content; Enter, Escape or the confirmation button closes the panel.
In the bundled terminal, shell results preview up to four lines of output.
Click a long result to expand it and click again to collapse it. The full command
stays visible, and folding leaves the recorded output and agent context unchanged.

The built-in **Open docs** action opens the runtime's own documentation.
The exit banner uses the same branding and prints `nurelcode -s SESSION_ID`.
Resume in the original project folder, or add `--workspace /path/to/project`;
`nurelcode -c` continues that folder's latest session. For the installed runtime,
the UI plugin replaces only the complete legacy exit banner at its final stdout
write, preserving the native TTY and all other output.

Chat agents (`role: "primary"`) keep the usual coding tools, can be selected
directly, and switch with Tab. Create one with
`nurelcode agent add thinker --model lan/glm --role primary`, then use
`nurelcode agent select thinker` to select it
persistently or `nurelcode run --agent thinker` for one launch. Reviewers keep
read/search-only permissions; in a coding team they are delegation targets.
Coders receive team tasks in their own worktrees. Text, vision, and image
specialists are tools and cannot be selected. Select `nurel` before disabling a
selected native agent. Check status in the sidebar or Mission Control and edit roles in `/agents`.

When launched in a subfolder, NurelCode looks for the nearest `.nurel` folder
or Git checkout root. Use `--workspace DIR` to choose the exact project folder
and `--registry FILE` to choose another registry. Run `nurelcode help run` for
the launch rules. SSH, companion and message board commands take their own
options. Session cleanup applies across projects. The registry
defaults to `CHECKOUT/.nurel/workflow.json`, or `NURELCODE_REGISTRY` when set;
`--registry FILE` takes precedence. `init`, `endpoint add` and `connect URL` save
there too. `nurelcode --workspace DIR` and `nurelcode -- ARGS` launch without an
explicit `run`. For a temporary runtime override, set `NURELCODE_RUNTIME`.

The registry holds the shared model servers, models and agent definitions. Each
project keeps its own main model, selected chat agent, effort levels and agents'
and council members' models in it. `model select`, `agent select`, `agent update
--model`, and `effort set` or `effort reset` save the choice for the current project
(or the folder named by `--workspace`). Add `--default` to set that choice's default
and make this project follow it; other projects keep their own saved choices.

When an older `DIR/.nurel/workflow.json` differs from the registry in use, launches
report that it is no longer read. Choose that project's models again with
`/models` or `nurelcode model select`, then back up or remove the older file.
`bin/nurelcode` in the checkout also works without installing a shortcut.
If you move the checkout or remove its runtime, re-run setup to update the shortcut.

`--jitless` or `--no-expose-wasm` in `NODE_OPTIONS` leaves WebAssembly undefined,
and Node's `fetch` then fails on every request ("fetch failed": `plugin add`, a
gateway's connect document, the model checks). The `nurelcode` command removes
them for itself and everything it starts, keeping your other `NODE_OPTIONS` (the
variable goes when nothing else is left), and says so in one line on stderr;
`nurelcode doctor` reports it too. Remove the flag from your shell's startup files
to fix other Node programs as well.

### Where NurelCode keeps its settings

The registry decides which models every session uses. Nothing else NurelCode or its runtime
keeps can add a model, a provider, an agent or a permission. The folders below are the
defaults; `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `XDG_DATA_HOME` and `XDG_CACHE_HOME` move them
when each names an absolute folder (an empty or relative one is ignored, as the XDG rules say).
Only the folder where NurelCode's processes meet stays under the home whatever they say.

| Location | What it holds |
| --- | --- |
| `CHECKOUT/.nurel/workflow.json` (or `NURELCODE_REGISTRY`, overridden by `--registry FILE`) | The shared registry: providers and their models, agent and council definitions, appearance, and each project's model and effort choices. The only source of models. Its locks (`workflow.json.lock.N`) and backups sit beside it. |
| `context-cache.json`, beside the registry | The context limits read from the servers last time, so a launch with the UI starts without waiting for them. A cache: deleting it costs one read. |
| `connect-cache.json`, beside the registry | Each Nurel Connect gateway's connect document as last read, which decides the gateway-backed plugins before the gateway answers. A cache. |
| `runtime-version.json`, beside the registry | The runtime's version, read once per build of it. A cache. |
| Keys | On macOS, a Keychain item per variable (`nurelcode key set NAME`). Elsewhere, or with `NURELCODE_KEY_STORE=file`, `~/.config/nurelcode/keys.json`, sealed with the machine key in `keys.secret` beside it, both readable by you alone. Never in the registry or a log. |
| `~/.config/nurelcode` | NurelCode's own settings: the theme you chose and the glyphs (`theme.json`), your themes and avatars, the slots heavy commands share across NurelCode's processes (`machine/`), the git NurelCode runs (`bin/`) and the keys file above. |
| `~/.config/nurelcode/runtime/opencode` | The runtime's configuration folder: the themes NurelCode installs and a link to the runtime's plugin API. The runtime reads its global configuration here, never from `~/.config/opencode`. |
| `~/.local/state/nurelcode/runtime/opencode` | What the runtime remembers: the models picked last and their variants (`model.json`), its UI settings (`kv.json`, NurelCode's `nurel.*` among them), pinned sessions and its locks. |
| `~/.local/state/nurelcode/project-prompts` | Up/Down prompt history and saved prompt drafts, separated by the project’s real directory. Terminals using the same account and project share this history across sessions. Older machine-wide entries stay untouched and are never imported. |
| `~/.local/share/nurelcode/runtime/opencode.db` | NurelCode's sessions, in the runtime's database. |
| `~/.local/state/nurelcode` | NurelCode's own state: the runtime's error output per launch (`runtime-logs/`), launch timelines (`startup/`), slot leases (`slot-leases/`), pictures pasted from the Mac (`pastes/`) and the log of nurelcode ssh and remote (`ssh-sessions.log`). |
| `~/.local/state/nurelcode`, always under the home | Where NurelCode's processes meet whatever environment each started with: the hosts of nurelcode host (`hosts/`), the folder ssh forwards the Mac's companion into (`companion/`) and the Mac companion's own sockets (`mac-companion/`). |
| `~/.local/share/nurelcode`, `~/.cache/nurelcode` | Programs plugins install (`browsers/`, `blender/`, `godot/`) and caches: the colors of your own themes as the runtime installs them, the native libraries the runtime unpacks (`runtime-tmp/`). |
| `PROJECT/.nurel` | The project's NurelCode state: the team's tasks, worktrees and reviews, the goal and lessons, attachments and the image library, screenshots, timings and the project's testing settings. |

A stock runtime on the same machine keeps its own state in `~/.local/state/opencode` and reads
`~/.config/opencode` (its global `opencode.json` with providers, agents, permissions and MCP
servers, and its `agent/`, `command/` and `plugin/` folders, `tui.json` and `AGENTS.md`).
NurelCode's runtime ignores both. The first launch on NurelCode's own folders brings along your
UI settings (theme, sidebar, the thinking display and NurelCode's own) and the installed themes,
never a model pick; the shared files stay as they are. `~/.local/share/opencode` (the runtime's
logs, snapshots, tool output and stored logins) stays shared. One folder the runtime still reads
in every project: `~/.opencode`, whose `opencode.json` NurelCode cannot turn off; NurelCode's own
settings still decide the providers and main's model there.

`nurelcode doctor` names what the shared folders still hold, read only: the models a stock
runtime's `model.json` remembers (marking those not in the registry), what each global
configuration file sets, and `~/.opencode`'s settings. A session started before an upgrade whose
last model the registry no longer has continues on its agent's model now, and its first turn says
so in one line: `This session last used lan/glm, which the NurelCode registry no longer has; it
continues on nurel/main.`

### Updating NurelCode

For an archive installation on a host without GitHub access, use the
[self-contained SSH updater](../../docs/ssh-updates.md) from your Mac.

`nurelcode update` updates NurelCode in place, and `/update` in the app does the same:

```sh
nurelcode update --check   # is there a newer NurelCode, and what does it bring?
nurelcode update
nurelcode update --to 0.7.0-beta.90   # a release other than the newest
```

It works on the checkout NurelCode runs from, never on your project. It fetches origin's `main` and
its release tags, and moves only to a release: the newest `nurelcode-vX.Y.Z` tag on origin's `main`,
or the one `--to` names, never the untagged commits past it (a checkout already past the release
stays where it is). It shows the version and commit change (`0.7.0-beta.89 (1a2b3c4) →
0.7.0-beta.90 (5d6e7f8)`) and the commits it brings, fast-forwards the checkout without running its
git hooks, then runs the setup steps an update needs, without a question: the private runtime
is brought to the version the new release pins (installed beside the old one, which stays when that
fails), the `nurelcode` command is rewritten when what setup writes has changed, the runtime's
own state and settings folders are readied ([Where NurelCode keeps its settings](#where-nurelcode-keeps-its-settings);
an update from a release before them says what came along), and the new release's Node.js
requirement is checked before anything moves. Model servers, agents and keys stay
as they are. It ends with what changed; restart NurelCode to use it. In the app, `/update` shows its
progress in a dialog (closed, the update goes on and a toast says how it ended) and then offers
**Restart now**, which starts NurelCode again on the same session; declined, the new version applies
at the next start.

It refuses, with the reason and what to do, when the checkout is not a git checkout of its own,
has local changes (it lists them, and never stashes, resets or discards them), is not on `main`, or
its `main` has diverged from origin's. A failed step leaves the checkout as it was: a fast-forward
that git refuses changes nothing, and a setup step that fails moves the checkout back to the
commit it was on. A release before this one has no `nurelcode update` yet: update it once with
`git pull` and `./setup.sh`.

Once the app is up, it looks for a newer release at most once a day, in the background: `git
ls-remote` of origin's release tags (`nurelcode-vX.Y.Z`), which changes nothing in the checkout,
with a short time limit. A newer one shows as one line in the sidebar and on the home screen,
`NurelCode beta.90 available · /update`. Offline it shows nothing. `NURELCODE_UPDATE_CHECK=off`
turns the look off.

### Goal ledger

Long projects drift. The goal ledger keeps one confirmed goal per project in
`.nurel/goal.json`: a statement, constraints and acceptance criteria, the
evidence for each criterion, and checkpoints. The coordinator proposes; you decide.

Type `/goal <statement>` in the chat to set a goal directly. Type `/goal` alone
to review the current goal, criteria and proposals. You can also choose a saved
goal, ask Main for suggestions or write a new goal. Setting a goal takes effect
at once. It archives the previous goal and closes its pending proposals.
The statement stays literal text, including quoted shell snippets. An empty or
overlong statement leaves the goal unchanged and shows an error notification.

A goal without criteria shows **Acceptance criteria needed**. Main is asked
once to add measurable criteria, right away when idle or with its next message.
An empty list never means completion.

To test something before the coordinator moves on, type `/pause <step>` in the
chat, naming a pending todo step by its wording, a unique part of it, or its number
(`/pause 3`). When the coordinator marks that step started, the harness stops it
first: it tells you what is ready to test and waits. Your next message (other
than a `/pause` command) is the go-ahead, and the step then starts. `/pause` lists the armed pauses and
`/pause off` clears them. Pauses are kept per session in `.nurel/pauses.json`.
To stop the whole coding team before taking model servers down, use `/team pause`
instead (see "Pausing the team for a planned outage").

- **Proposals.** With no existing goal, Main can start a provisional goal from
  ordinary chat. Review and confirm it in `/goal`. Main can maintain its own plan
  criteria. You can undo those changes or pin a criterion into your contract.
  Changing a contract requirement, replacing the goal, finishing it or abandoning
  it requires your decision in `/goal` or with `nurelcode goal accept P#`.
  A proposal is bound to the goal and criterion revision it was made against;
  if either changed meanwhile, it must be proposed again.
- **Evidence.** `workflow_goal_record` attaches a result to a criterion. A test or
  check names the command the coordinator ran with bash: the harness attaches the
  observed exit code (`observed`), and a claimed pass on a failing run is refused.
  A passing test or check requires a matching run in that session. For manual
  checks and reviews, name a workspace file inspected with `read` or supply the
  reviewing child's `task_id`. The judgment stays `attested`. File hashes track
  changes after review. Use a checkpoint for progress that still needs evidence.
  A signed plan for an active goal can close once all milestones are settled,
  all main criteria pass and team tasks have finished.
- **Freshness.** File provenance is labelled honestly: `read-bracketed` (hashes
  before and after a read agree), `run-bracketed` (the file did not change since
  the test started), `uncertain` (it changed meanwhile), `record` (hashed when
  recorded) or `too-large`. Each source (a test or check command, or a review's
  file set) supersedes only its own earlier results, so a later review never hides
  a failing test. A criterion is **failing** if any current source failed, **stale**
  if a file a passing source relied on changed or disappeared, **unverified** if a
  file could not be hashed or was read while changing, **met** otherwise with
  evidence, and **open** without any. Evidence gathered before the current goal or
  criterion revision existed is refused. Nothing here proves correctness; it keeps
  claims and their basis visible.
- **Frozen reminders.** Each new coordinator message gets a short snapshot of the
  goal, criteria states, pending proposals and the last checkpoint, stored with the
  message itself (hidden in the terminal UI). Earlier messages never change, so
  resumed sessions keep their cached prompt prefix. `workflow_goal_status` gives the
  current state, failing and stale sources first.
- **Checks.** `project-check` receives the ledger at dispatch together with the
  todo list and judges each criterion against its recorded evidence.

```sh
nurelcode goal                 # snapshot, criteria states and pending proposals
nurelcode goal accept P1       # confirm a proposal
nurelcode goal reject P2 --reason "Later milestone"
```

The sidebar shows `Goal G1 · 3/5 met · 1 stale` and any proposals awaiting you.
A corrupt ledger is reported, never silently reset; writes are serialized across
processes and archived goals are kept under `.nurel/goals/archive/`.

### Set up Swarm for a goal

1. In the project, run `nurelcode team show`. For parallel investigations, enable
   at least two coders in `/agents` and check that their models have capacity.
2. In Main, use `/goal` to review or confirm the current goal. For a new goal,
   try `/goal Restore the draft after a restart and prove it with a regression test`.
   Setting a new goal archives the old one. Check the criteria before assigning work.
3. Use `/finish-level` to choose **Ship** for acceptance and regression checks,
   **Solid** (default) for robustness and tests for fixes, or **Polish** for
   agreed visual details as well. The level applies to new assignments.
4. Open `/swarm` and choose **Start Swarm** for the current goal. In an idle
   Main session this also asks Main to continue. Watch assignments in `/mission`
   and check the evidence in `/goal`.

Main assigns one owner per implementation and reserves room for other open
requirements. Once an owner starts, spare coders can investigate alternatives
and counterexamples in read-only tasks. After a failure they can investigate
recovery. Main compares their reports and verifies the combined result.

By default, keep Main open for automatic follow-up. If the goal keeper pauses after two
automatic turns without progress, give Main new direction. Turn Swarm off in
`/swarm` to stop adding investigations. Existing tasks can finish. Use
`/team pause` and `/team resume` to pause and resume the whole team.

From a shell, `nurelcode goal list` shows the current setting and saved goals.
`nurelcode goal swarm on` and `nurelcode goal swarm off` change the current goal
without starting a session. A new or reused goal starts with Swarm off.

### Continue a goal with Relentless

1. Enable a coder and a reviewer in `/agents`, then send a message in the
   Main session that should own the work. Set or confirm the goal in `/goal`.
   Review the acceptance criteria. For implementation work, you can turn on
   `/swarm` separately. [Research mode](#research-a-question-with-swarm)
   manages its own investigations.
2. Open `/relentless`. **Start Relentless** runs while attached for two hours,
   up to 24 automatic turns and one million tokens. It pauses after
   four consecutive turns without progress.
3. **Run overnight · 8 hours** starts immediately with 96 automatic turns,
   four million tokens and a pause after six turns without progress.
   To continue after disconnecting, run on a project host. `nurelcode host attach`
   starts one if needed. Keep the host running and the machine awake.
   Disconnected time counts toward the deadline.
4. Check `/relentless` for usage, recent actions, review findings and queued
   goals. Use `/goal` for evidence and `/mission` for team activity.
   **Turn off Relentless** clears the queue and pauses automatic goal turns
   until your next message. `/team pause` pauses the whole team.

**Set limits and start** and **Set overnight limits** let you edit the preset.
Enter minutes, turns, tokens and retries, in that order. The maximums are
1440, 200, 100000000 and 12. Use `0` for any of the first three to remove that
limit. For example, `0 40 2000000 5` removes the deadline and keeps the other
three limits. Entering just `0` removes all three budgets and keeps the preset's
no-progress pause. Such a run can incur unlimited usage charges. Retries stay
between 1 and 12. Completion, permission requests and blockers still stop work.

After 30 quiet seconds the keeper can ask Main to continue. When progress
stalls it changes the approach, for example by reducing a failing case or
testing a counterexample. Permission requests, goal decisions, a draft and
a blocked task can all require attention. Reply in Main to give direction.
A reply never renews an expired budget. Turn the run off and start another
to set a new budget.

When all main criteria pass and outstanding work settles, a separate reviewer
inspects the project and evidence with read-only tools. A failure sends the
findings back to Main. A missing verdict leaves the goal open. The last goal
stays available for your decision. **Queue a saved goal** explicitly authorizes
archiving the preceding goal after a pass and starting a fresh copy of that
template. Up to ten can wait. Each starts with fresh evidence and Swarm off.
Changes to the saved template stop the handoff.

From the shell, `--overnight` selects the overnight preset. Override any of
`--run-minutes`, `--turns`, `--tokens` or `--retries` separately. To remove
all three budgets, add `--run-minutes 0 --turns 0 --tokens 0` to the start command.

```sh
nurelcode goal relentless on --overnight
nurelcode goal list
nurelcode goal relentless queue G1
nurelcode goal relentless status
nurelcode goal relentless clear
nurelcode goal relentless off
```

One budget covers the queue, including final reviews. The **automatic turns**
counter tracks follow-ups that Relentless starts. The **budget tokens**
counter covers Main and its direct child sessions. It counts completed model
replies that started after you enabled the run. One manual turn can contain
many tool calls and use tokens before the first automatic turn.

New runs count fresh input, output, reasoning and cache writes. Relentless
shows reported cache reads separately and excludes them from the limit.
If the runtime reports only a total, the full total counts. If a completed
reply has no usage data, a capped run waits for a valid count. Providers
may still charge for cache reads. Runs started on older versions keep
counting cache reads until you turn them off and start a new run.

NurelCode checks limits between turns. A turn already running can exceed the
token limit. Workers retain their own limits. Stopping follow-up lets current
work finish. Keep the host running to make progress. After a restart, the
same Main session can recover the saved counters and queue. A turn whose
outcome cannot be confirmed waits for your direction.

### Research a question with Swarm

Give Main a decision to make, the evidence it can use and what would change
your mind. For example, in a game project with performance traces, try

> /goal Find the cause of frame drops during the market chase. Compare
> the two frame captures in profiles/. Check CPU and GPU timings against
> the 16.7 ms frame budget. Challenge the strongest explanation, cite the
> measurements and recommend one follow-up experiment. Leave the game unchanged.

Check that the main criteria in `/goal` describe questions that can be
answered. Open `/research` or choose **Research mode** in `/relentless`. Review the target
and select **Start research**, **Research overnight** or custom limits.
Opening the picker costs no model calls. For an existing confirmed goal
in a running Main session you can also use the shell.

```sh
nurelcode goal relentless on --research --overnight
nurelcode goal relentless status
```

Main can use available coders for read-only investigations before any
implementation starts. Watch the work in `/mission` and check the evidence
in `/goal`. Main compares the findings with the sources, explains conflicting
evidence and identifies remaining uncertainty. To redirect the investigation,
tell Main which assumption to challenge or which source to check.

For each main question, the auditor must open every cited project file. For
a missing file, record an observed command check with its literal path in
`absent`. The auditor checks the nearest existing directory. Describe missing
behavior in the summary and cite the source file you inspected. Main can inspect sources and
record findings. The only shell checks during Research are literal file absence
checks such as `test ! -e old.js`. For live experiments, collect the results
beforehand or leave Research first.
For external claims, include permitted local copies of primary sources. The
auditor cannot check live links.

The same budgets, pauses and independent final review apply. Research ends
at the next queued goal. To switch to implementation sooner, turn off
Relentless and give Main your decision. In-flight tasks can finish.

### Lessons and permissions

The goal is what you want. How the team works is kept apart from it:

- **Lessons** are working rules for this project, in `.nurel/lessons.md`: how to
  do the work well here, such as a command that must be run a certain way. Main
  adds one with `workflow_lesson_propose` when a task teaches the team something,
  and sets this project's test settings (its `.nurel/testing.json` setup, test
  and check commands, serve command, artifacts, app overlays and scene probe) with `workflow_team_propose`
  when one blocks the work. Both apply at once: main never waits for you. A short
  notice says what changed, and `/lessons` lists every change main made, newest
  first, with its reason, to undo; a later change to the same setting is undone
  first. It also lists the rules with who follows them, their tags and pin, and
  the room they take of the 12,000-character store. Main never changes the
  registry's team settings, which apply to every project. Lessons never appear
  in `/goal` or count as goal proposals.
- **Accepted lessons only**: `.nurel/lessons.md` is a project file, and a cloned
  repository can commit one. NurelCode follows only the lessons it recorded
  itself (main's, and proposals you accepted) or you accepted: it keeps each
  one's text hash for this project in your own state folder
  (`~/.local/state/nurelcode/lessons-trust.json`), never in the project. A line
  added to the file by hand, or one whose words changed, is listed as
  hand-added, not accepted, and reaches no prompt or search until you accept it
  in `/lessons` or with `nurelcode lessons accept L3` (`nurelcode lessons remove
  L3` deletes it). Wording that reads as prompt injection (looked for through
  lookalike letters too) cannot be accepted. The first time this applies in a
  project, the lessons NurelCode already used there carry over once, with one
  notice: those whose exact text one of main's earlier sessions here froze into
  its prompt (`.nurel/lesson-snapshots`) or the goal ledger records main adding,
  provided Git tracks none of `.nurel/lessons.md`, `.nurel/goal.json` and
  `.nurel/lesson-snapshots` (NurelCode's `.nurel/.gitignore` ignores them, so a
  clone's file is tracked). Every other line waits for you.
- **Prompt budget**: each role's prompt gets at most 2,500 characters of its
  lessons, chosen when main's session or a task starts and then frozen with it,
  so the cached prompt never changes underneath: the lessons you pin in
  `/lessons` first, then those whose tags match the task's paths and words
  (a lesson tagged `blender` reaches Blender tasks, `web` tasks under `web/`;
  for main, its session's first message), then those whose words match, then the
  newest. The block ends with `N more lessons: workflow_lessons finds them`:
  main, coders and reviewers search the rest by words or `#tag`. `/lessons`
  shows how much of each role's budget the pinned and newest lessons take; add or
  change a lesson's tags there too. The registry's `lessons` block changes the
  limits: `{"lessons": {"store": 12000, "prompt": 2500}}`, in characters.
- **Permissions** are what an agent may not do at all, and NurelCode enforces
  them rather than asking in a lesson. Coders cannot create, rename, delete or
  switch branches, move HEAD, rewrite their task branch (rebase, reset to another
  commit, `commit --amend`), use the shared stash, or push, pull and merge: such
  a git command is refused before it runs, with what to do instead, and noted in
  the team log. Reading git (`status`, `diff`, `log`, `show`) and restoring files
  stay free. When a mistake shows a missing permission, main reports it to you
  instead of proposing a lesson.

```sh
nurelcode lessons              # main's changes newest first, the rules with tags and pins, the room and budgets they take
nurelcode lessons undo P7      # put one of main's changes back as it was
nurelcode lessons accept P3    # a rule proposed before lessons applied at once (--text "..." in your own words)
```

`nurelcode goal accept|reject` still takes a lesson proposal's id from before
`/lessons` existed, with a note pointing here.

### Tune mode: guidance per model, from evidence

`nurelcode tune` improves how NurelCode guides one model from evidence of how that
model worked, in place of hand-editing prompts after an incident. It adapts the
parts of Google Research's Harness² that carry evidence (scoped editors, every
edit citing a trajectory moment, `KEEP_BASE` as a real answer, a validator with
one retry) and runs only when triggered, never on every task.

- **The overlay** is the only thing a tune changes. It belongs to the model's
  identity (what the server runs, as model sync records it), not to a name or a
  project: it never applies to another model behind the same name, and a rename
  carries it over. It lives beside the registry in `tuning/<model>/v<N>/`. It may
  hold extra guidance per role (`guidance/main.md`, `guidance/coder.md`,
  `guidance/reviewer.md`), tool guidance (`tools.md`), skills main loads on
  demand (`skills/tune-NAME/SKILL.md`) and each role's default profile and effort
  (`defaults.json`). Never permissions, keys, endpoints or models. Always-on text
  is the expensive option, so each role gets a small budget: main 1,500
  characters, a coder 1,000, a reviewer 800, the tool guidance included. A
  skill costs nothing until main loads it; chat agents and council members leave
  `tune-*` skills out.
- **Checks.** An overlay is refused, with its reasons, for a file off that
  surface, text over its budget, a skill without `name` and `description`
  frontmatter or never named in main's guidance, a named script, wording that
  reads as prompt injection, the runtime's `{env:…}`/`{file:…}` substitution
  (it would put a key or a file into the prompt), NurelCode's own note marks, a
  URL, or wording that tells the model to skip tests, reviews or checks or to turn
  a guard off.
  The same checks run when an overlay is read, so one edited by hand past them is
  not applied and the launch says how to undo it.
- **Evidence.** A tune reads the model's recorded runs (the folders `--record`
  names, else the newest under `.nurel/records`), rendered as
  `[ACTION]`/`[OBSERVATION]`/`[ERROR]`/`[THINKING]`/`[ASSISTANT]` with long
  observations clipped, its coding tasks' outcomes, its timing-log guard trips,
  cut-offs and tool errors, each tuned role's prompt as NurelCode builds it, the
  overlay in use and the lessons earlier tunes recorded.
- **Editors.** Two sessions of the editor model (main's, unless `--editor` names
  another) run through the runtime's `run` command in a scratch folder, reading
  and editing only there, with no shell: one on how the model works with
  NurelCode's tools and protocol, one on what a good engineer knows for the work.
  A compose session merges them, adopts one or keeps the base. Each change must
  cite the run and step that motivated it; evidence is data and never
  instructions. A refused edit gets one retry with the reasons; a second refusal
  keeps the overlay in use. The evidence goes to the editor model's server, and the
  scratch folder is removed when the tune ends unless `--keep` keeps it. One tune
  runs at a time.
- **Adoption, without an approval step.** A checked change is adopted at once with
  the status `pending-probe`, with a lesson entry (cue, lesson, evidence,
  verdict) when its evidence holds one; a lesson resting only on confounded
  evidence is refused. It applies from the next session: a running NurelCode
  takes it up at its next reload once nothing runs, and a coder or reviewer with
  its next task, so a prompt never changes inside a session. `nurelcode tune
  undo` goes back one adoption and `nurelcode tune log` lists the history. An
  overlay made in the background waits for `nurelcode tune adopt`, even after a
  successful replay.
- **Replay and rollback.** With `--idle run`, NurelCode replays each recorded
  standalone prompt twice on a separate idle lane serving the same model. Each
  run uses a fresh session and detached worktree at the recorded commit. Older
  records use the same current commit for both runs. The model gets file tools
  inside that checkout. Replay checks explicitly named `node --check FILE`
  syntax checks and runs a final `node --test` or `npm test` command only in
  an OS sandbox. It compares finished tasks, passing checks, tool errors and
  permission denials. Token use and elapsed time allow 15% variation.
  A regression restores the previous version or rejects a background change.
  Missing capacity, dirty input or incomplete results leave the comparison pending.
  Use `nurelcode tune probe` to retry the active version and `nurelcode tune log`
  to see the result. The default `suggest` policy makes no automatic replay calls.
- **Triggers.** NurelCode suggests a tune when a role starts using a new model (a
  new server, another model serving a gateway role, or model sync recording that
  another model took over a name or that a model's type changed) or when a model's
  results turn rough: under 60% of its coding tasks succeeding, more than 5 guard
  trips or 3 cut-offs per 100 requests, or more than 15% of its tool calls
  failing (`TUNE_THRESHOLDS` in `src/tune-triggers.js`). Main hears of a
  suggestion once in a note and you see it as a notice. The idle policy
  `suggest` (the default) only suggests; `run` also tunes a suggested model in
  the background once nothing runs.

```sh
nurelcode run --record .nurel/records/health -- run --format json "Add a health route with a test"
nurelcode tune --role coder          # tune the coders' model from its recorded runs
nurelcode tune show                  # overlays in use, suggestions, the idle policy
nurelcode tune log                   # adoptions, undos and kept overlays
nurelcode tune undo --model lan/qwen # back one adoption, from the next session
nurelcode tune set --idle run        # also tune suggested models while nothing runs
```

### Allow-all: main without permission prompts

Main asks you before a few things that reach past the project: reading or writing
folders outside it (the temp folders are free), `sudo` and system-wide installs,
unpacking system packages, `git init`, installing NurelCode's browser and reading
`.env` files. Main and coders read the installs of the ready plugins without asking:
the Blender `workflow_blender` runs (NurelCode's own, `NURELCODE_BLENDER`'s, or
`/Applications/Blender.app` on a Mac), with its addons and the glTF exporter it
bundles, and NurelCode's browsers. Writing there still asks main and is refused to
coders, and a Bash command naming such a folder asks main as other outside paths do.

A headless run (`nurelcode run -- run "..."`) has nobody to answer, and the
runtime's `run` rejects every ask. The rejection goes back to the model as that
tool call's result ("The user rejected permission to use this specific tool
call.") and the run continues, so it can work another way instead of ending
mid-task; in the terminal UI your no still stops the turn. The one ask whose
rejection would still end the turn, the runtime's check before a reply's third
identical call, is not asked in a headless run: the calls run, and NurelCode's
repeat-call reminders tell the model when it is repeating itself.

Those reminders cover main, chat agents and coders. The same call (a shell
command counts by its command alone, whatever description the model gives it)
made 3, 5 and 8 times in a row in one turn with the same result gets a short
note; at `team.repeatLimit` such calls in a row (default 10) the next one is
refused, not run, and the model reads why. A cycle of two or three calls repeated
`team.cycleLimit` times in a row with the same results (default 5) is refused the
same way. A call whose result differs from the one before is progress, not a
loop: a coder polling a build log that grows (`sleep 30; tail -5 build.log`) is
never refused. Set the limits with `nurelcode team set --repeat-limit N`
(4-100) and `--cycle-limit N` (3-50); `default` restores them.

When Main ends a headless run while tasks it started are still working or
waiting for review, NurelCode prints the agents and their states and exits with
code 3. Check `/mission` before continuing. Tasks already ready for integration
can be handed off. An exit code of zero alone does not certify that a project
meets its goals.

A headless run also shows the model's reasoning in its output (NurelCode passes
the runtime's `--thinking`, so `--format json` has `reasoning` events), unless you
pass `--no-thinking`. The runtime's `run` exits at its first idle, which would end
a turn on a cut-off reply: when main's last reply hit its output limit while
still thinking and did nothing, or filled the context, NurelCode continues it once
in a run of its own on the same session (`run --session`, with the run's format,
reasoning, variant, folder and permission choice), says so in one line on stderr,
and the launch ends when that run does. A context that filled is compacted by
the runtime as the reply ends, without the runtime's own continue, so the run
ends there and NurelCode's continue reaches the compacted session. A second such reply ends the launch
with a message and exit code 3. In the terminal UI the same continue is sent into
the session, once.

For benchmark runs, `nurelcode run --record DIR -- run ...` keeps what makes runs
comparable in `DIR`: `record.json` with the registry (keys never appear in it;
only the variables that hold them), `generation show` for main, the NurelCode and
runtime versions, what each model's server reported at launch (context and its
source, whether it thinks and why, its effort levels and the default it is asked
for, the checks' result), each reply's finish and token counts with the last one
on its own, the exit code and whether NurelCode continued the run; and the
transcript as the run printed it (`transcript.jsonl` for `--format json`, else
`transcript.txt`). Nothing is recorded without `--record`.

For a session you want to leave running unattended, launch with
`--allow-all` and main does all of these without asking:

```sh
nurelcode --allow-all                                   # this launch only
nurelcode -c --allow-all                                # resume the latest session that way
NURELCODE_ALLOW_ALL=1 nurelcode run -- run "Fix the failing test"   # scripts and headless runs
```

It is never saved: `/restart` keeps it for the session, and the next launch asks
again. The launch says so once (`Allow-all: main runs without permission prompts
this session (coders keep their limits)`), and `allow-all` shows in the warning
colour beside the chat prompt and on the home screen while it is on. Only main
changes: coders, code reviewers and the council keep their limits, which refuse
rather than ask (a council member forked from main keeps main's asks, which it
refuses), and chat agents ask as before. Refusals stay refusals, and the runtime
still stops a model that repeats the same call three times and asks before it
continues. `nurelcode config --allow-all` prints the configuration such a launch runs.

### Permissions

Every agent runs under rules that allow, ask or deny each tool call. An ask shows
the runtime's permission prompt in the terminal UI; `nurelcode permissions` (or
`/permissions`) prints the table for the project you are in. As NurelCode builds
them, and as `test/permissions-runtime.test.js` measures them on the pinned runtime:

| Agent | Allowed | Asked | Denied |
| --- | --- | --- | --- |
| main | editing, commands and searches in the project; web fetch; the temp folders; reading ready plugins' installs | `sudo`, system-wide installs (`npm -g`, `brew`, `apt`, `pip --user`, `cargo install`…), unpacking system packages, `git init`; reading or writing outside the project; `.env` files (not `.env.example`); NurelCode's browser install; `workflow_git_init`; granting a coder system commands; starting a task while `.nurel/testing.json` has commands you have not allowed in this version (always asks) | the task tool for anything but foreground agents; the runtime's built-in skill |
| chat agents | as main | as main | as main |
| read-only agents | `read`, `glob`, `grep`, `list` in the project | nothing | everything else, outside the project included |
| council members | reading the project and temp folders, commands in their own sandbox, web fetch, the app view, the board | nothing: every ask is refused for them | everything else |
| coders | edits within the task's paths, commands in their worktree (all, or the task's list) | nothing | outside their worktree and scratch folder, the main checkout, rewriting git history, `git init` outside the worktree; `sudo` and other privilege escalation, system-wide installs and unpacking system packages (main's ask list), through any wrapper, unless main granted the task them |
| reviewers | reading the task and giving a verdict | nothing | everything else |

Coders cannot be asked, so they are refused instead. Beyond their worktree, a
coder is refused `sudo` and other privilege escalation, system-wide installs and
unpacking system packages (the commands main is asked about), however the line
runs them: through `env`, `command`, `nice`, `timeout`, `xargs`, `sh -c`, `eval`,
`find -exec`, an absolute path, an assignment or the machine pool's priority
prefix. The refusal tells it to install project-locally or to tell main with
`workflow_message`. Where a project truly needs one, main grants that task
system commands with `workflow_task_paths` (`system_commands: true`, with its
reason), which asks you first (`coder_system_commands`) unless you skip prompts;
the grant is recorded in the team log and mailed to the coder. `git init`
outside the coder's worktree is refused whatever was granted.

Production steps are not prompts: main runs one (a deploy, a restart, a remote
change, a migration) only once it confirms it with its impact, rollback and
verification, or once you decide it where `.nurel/production.json` says
`approval: user`; a coder's waits for main's or your decision. `nurelcode
production grant` pre-approves them.

**Answering a prompt.** *Once* allows that call. *Always* allows it and every
call matching its pattern (a command's first words, such as `sudo *` or
`git init *`, or a folder such as `/data/*`) for **every agent in this project,
every session included, until NurelCode restarts**; it is never saved, and an
*always* for reading a folder lets agents write there too. A read-only agent
still reads only inside the project whatever was answered. NurelCode's own asks
(`testing_commands`, `git_init`, `browser_install`) remember nothing: *always*
allows that one call. *Reject* refuses the call; the agent is told and its turn
ends.

**What the rules match.** The runtime matches each command of a shell line on its
own words: `sudo` after `&&`, `;` or `|`, inside `( )`, `$( )` or backticks, after
leading spaces or on a new line asks. A command that another one runs does not:
`env sudo`, `command sudo`, `/usr/bin/sudo`, `FOO=1 sudo`, `sh -c "sudo …"`,
`xargs sudo`, `nice sudo` or a script file run unasked, and `cat .env` in a
command reads what the `read` tool would ask for. A file tool's path that leads
outside the project through a link is refused with the real path, which asks.
The rules keep an honest model in view; they are not a sandbox (see
`SECURITY.md`).

**Skipping prompts in a project.** `--allow-all` skips main's prompts for one
launch. To stop being asked in one project from now on:

```sh
nurelcode permissions                 # the table for this project, and whether prompts are skipped
nurelcode permissions skip on         # says what it means; type yes (--yes without a terminal)
nurelcode permissions skip off
nurelcode permissions list            # every folder that skips prompts
nurelcode permissions clear           # prompts back on everywhere
```

From the folder's next launch (`/restart` applies it at once) main's and the
chat agents' asks become allows, headless runs included. It never skips:

- a deny: it stays a deny;
- coders' and reviewers' confinement to their worktrees and roles, the council's
  limits and read-only agents' reads;
- production steps (pre-approve them with `nurelcode production grant`);
- `.nurel/testing.json` commands you have not allowed in this version: starting a
  task still asks, and everywhere else (a gate, a review's serve, a council
  sandbox) they are refused until you run `nurelcode testing trust`;
- lessons a repository brought or that you edited in `.nurel/lessons.md`: they
  stay out of every prompt until you accept them in `/lessons`
  (`lessons-trust.json`, yours as this setting is);
- the runtime's check before a reply's third identical call;
- the key guard's ask to run a command outside its sandbox (`outside_key_guard`),
  which joins these always-asks once it lands, since allowing it grants reading
  NurelCode's saved provider keys.

The setting is yours, not the project's: it is kept in your state folder
(`~/.local/state/nurelcode/permissions.json`), keyed by the folder's real path,
so nothing a repository holds can turn it on, and moving or renaming the folder
turns it off. Turning it on needs you to type `yes` in a terminal, or `--yes`;
an agent's command is refused even with `--yes`. Every launch with it on says
`Permission prompts are off in this project, as you saved…`, and `allow-all`
shows beside the prompt. Coders working in worktrees under the project gain
nothing from it.

**Headless runs.** A headless run (`nurelcode run -- run "…"`) answers no prompt:
what would ask is refused and the model is told. With `--allow-all`, or in a
folder that skips prompts, those calls run; the always-asks are still refused.

### Generation controls

`nurelcode generation -h` covers reasoning retention, the streaming repetition
guard, sampling and output budgets. These settings persist per model alias, and a
running NurelCode applies them once nothing runs; independently pinned main/reviewer
aliases can differ.

```sh
nurelcode generation show main
nurelcode generation show code-review
nurelcode generation set main --reasoning-retention current-turn --max-output 32768
nurelcode generation set main --temperature 1 --top-p 0.95 --top-k 0 --min-p 0
nurelcode generation set code-review --max-output 16384
nurelcode generation set code-review --role reviewer --max-output 98304 --thinking 65536
# On a Nurel Connect gateway: let the coder role think past its window (extend), with a wall clock:
nurelcode generation set coder-1 --thinking-gateway coder=extend --thinking-wall 1800
nurelcode generation set coder-1 --thinking-gateway coder=default
# Restore role budgets, leave max_tokens to the server, or remove sampling overrides:
nurelcode generation set main --max-output default --thinking default
nurelcode generation set main --reasoning-retention all --max-output server
nurelcode generation set main --temperature default --top-p default --top-k default --min-p default
```

The repetition guard is on by default for native chat agents. It examines
reasoning and response streams using bounded windows. Reasoning, where degenerate
loops occur, stops on 32 consecutive short intent statements with at most six
distinct statements; a 384-word window with at most 24 distinct words and more
than 90% repeated six-word sequences; a 1,024-word window with more than 85%
repeated six-word sequences (paragraph-length loops); or 8,192 characters
repeating one unit of at most 256 characters (runs of digits, symbols or blank
lines). Final-answer text may legitimately contain repeated data, so fenced code
is never examined and, outside fences, only intent loops, a 4,096-word window
with more than 98% repeated six-word sequences, or a 16,384-character periodic
run stop it; the output cap bounds anything else.
OpenAI-style `reasoning_content` and OpenRouter-style `reasoning` deltas are
both examined; non-JSON keepalive events pass through unchanged.
It cancels the upstream stream and reports an error without automatically
retrying. Once tool-call arguments begin, the guard stops examining that
response; tool arguments and their effects must not be confused with prose.
Normal output limits, timeouts and tool permissions still apply. Set
`--repetition-guard off` for workloads that intentionally emit repetitive text.
Reasoning and text from a response stopped by the guard remain in the transcript
for diagnosis but are excluded from subsequent model requests, including after
resuming the session. Earlier completed tool results are preserved.

A coder stopped by this guard skips the connection retry schedule. The
coordinator gets an urgent notice with saved work and a bounded excerpt of
unread coordinator steering when available. The inbox stays unread. The notice
asks for a fresh continuation with a concrete first check. The coordinator
confirms the stop and preserves work before switching coders.

The workflow UI also hides saved reasoning if a block exceeds 65,536 characters
or 4,096 lines. This covers oversized responses created before the streaming
guard, including aborted loops. It sets the terminal's thinking display to
hidden/collapsed and shows a brief notice; stored text and outgoing-history
policy are unchanged. Live, unfinished thinking does not trigger this rule.
The display preference persists across sessions. This protection requires the
workflow UI plugin; `--no-status` bypasses it. It reduces terminal rendering
load but does not guarantee recovery from every terminal-host crash.

Reasoning replay defaults to `all`. `current-turn` is an explicit local
model/template policy: remove reasoning preceding the latest user message from
the outgoing request, keeping current tool-sequence reasoning and all ordinary
messages/tool results. This does not change stored history. Hosted thinking APIs
may require full replay; do not assume this policy works for every model.
Changing retention in an existing conversation can force a full prompt reread.
Each new user turn changes the cached prefix at the first earlier assistant message
that carried reasoning, so the rest of the conversation is read again. Measured on
DeepSeek V4.1 Flash served by llama.cpp: resuming a 108K-token session re-read 98K
tokens (83 s) with `current-turn` and 21 tokens (4 s) with `all`, because that
server template keeps replayed reasoning. Keep `all` unless context growth from
reasoning matters more than prompt rereads. These runs measured cache reuse and
speed only, not how replayed reasoning affects long-session accuracy or repetition;
if the model starts repeating old reasoning, switch back to `current-turn`.

`all` does not remove old reasoning when ordinary history grows. The previous
size-based cutoff could force a reread of almost the entire conversation while
reclaiming little space. Use compaction to manage context growth, rather than
rewriting earlier turns. Existing cutoffs saved by an older version under
`.nurel/reasoning-cutoffs/` stay fixed on ordinary turns, including after restart,
so an upgrade does not reintroduce previously omitted reasoning. An explicit
emergency summary that cannot fit with its reasoning may still save a cutoff;
this recovery path changes the cached prefix and can incur a reread. The
compaction guard preserves stored history if the summary fails. Explicit
`current-turn` policy and repetition-loop recovery remain exceptions to full
reasoning replay.

Replayed reasoning reaches the server as `reasoning_content`, but many chat
templates (Qwen 3.x, GLM, DeepSeek) leave it out for every reply before the latest
user message. NurelCode's notes, mail, reminders and resumes are user messages
too, so without help the server re-reads the conversation from the first earlier
reply at each of them. `templateReasoning: keep` (`generation set
--template-reasoning keep`) sends `chat_template_kwargs` `preserve_thinking: true`
(Qwen 3.6) and `clear_thinking: false` (GLM 4.7 and later) with every request; a
template that reads neither ignores them, and a model's own `body` or effort
template settings win. It is the default for reasoning models with `all`
retention on OpenAI-compatible servers you run (llama.cpp, SGLang, vLLM on
localhost, a private network or Tailscale, or a provider marked `unmetered`); hosted
APIs, which may refuse unknown fields, keep `template`, the template's default. Such
models also get `interleaved: { "field": "reasoning_content" }` unless the registry
sets `interleaved`.
`nurelcode cache` shows whether a template still drops reasoning ("switch sent").

Output budgets count reasoning plus answer tokens according to the backend's
usage policy. By default a request may generate everything its model's context
leaves after its prompt: `max_tokens` is the context less the prompt's estimate
(three characters a token, or the session's measured ratio) and a reserve of 2%
(at least 2048 tokens), within the server's own output limit (llama.cpp
`--n-predict`, a gateway's `context.max_output`). A turn that thinks for a while
is never cut at a fixed role cap, and a model that does not think stops when it
is done; this holds for every role, thinking or not. A summary keeps to the room
compaction leaves it. A request with under 4096 tokens left asks for no
`max_tokens`, and a server that refuses prompt plus `max_tokens` beyond its
context (SGLang) gets the request once more without it. A cap you set
(`generation set --max-output`, with or without `--role`) or a manual-output
model's own `output` is the budget instead, with thinking in the role's share of
it, shrunk to the room but never below 1024 tokens. The repetition guard and the
4 MiB stream-event limit still stop degenerate output. A reply that ends at its
room filled the context: main's is continued once, after the runtime compacts the
session (see below); stops at `max_tokens` are counted in the agent's timing
details.

Main can think up to 65536 tokens by default on reasoning models with at least
131072 context and 81920 advertised output, subject to provider limits. Short
turns can finish immediately. Explicit settings and Connect policy still apply.

The thinking cap each role gets (coordinator 32768 or 65536, coder 16384, reviewer 65536,
council 32768, summary 8192) is sent only to servers a launch found to take one
per request: Radiance (`thinking_token_budget`, whose own cap, such as Ornith's
65536, also limits the default), llama.cpp from b9616 (`thinking_budget_tokens`)
and SGLang with `--enable-strict-thinking` (`custom_params.thinking_budget`). A
Nurel Connect gateway never gets one: it caps thinking itself (see Thinking
continuity under Nurel Connect). A server that refuses the field gets the request
again without it, and none for the rest of the process. Where nothing caps a model's thinking, a summary asks for no
`max_tokens`, since one cut while thinking has no text.

A model counts as thinking when its registry entry says `reasoning: true`; when,
without a `reasoning` setting, a Nurel Connect gateway's caps say so
(`caps.reasoning.default`); when its server showed it at a checked launch (a
llama.cpp chat template that renders thinking, an SGLang reasoning parser,
Radiance's or Ollama's capabilities); when a `doctor --probe` reply or a session's
reply carried reasoning (`reasoning_content` or `reasoning` deltas, or reasoning
tokens in usage); or when it has named reasoning effort: levels a gateway
publishes, a known family such as GLM (also a gateway role answered by GLM) or
levels you set. What showed it is recorded on the model (`reasoningDetected`)
until its model or server changes. `reasoning: false` says it does not think. A
thinking model gets its role's thinking cap where its server takes one, and keeps
its earlier reasoning; a model nothing says anything about is budgeted as
generously as one that thinks, since a turn cut short is what costs.

`generation show` lists each role's budget ("up to the model's room (N tokens
now)") and where each number comes from: the context (a llama.cpp server's
per-slot context from `/props` or `/slots`, an SGLang KV pool, a gateway's
`context.window`, your manual setting or the registry as saved), the server's
output limit, and what says whether the model thinks.
`generation set --max-output`/`--thinking`, with or without `--role`, override
the defaults; `--max-output server` (server output mode only) sends no
`max_tokens`.
Sampling values are explicit wire parameters. On llama.cpp, `top_k: 0` and
`min_p: 0` disable those filters; omitting them leaves backend defaults in force.
Changing sampling does not rewrite history. Validate tool calls and real project
quality on an idle service before treating a sampling profile as proven.

### First launch without a model server

`nurelcode` in a terminal starts the UI even when no main model server is set up
(or main's model was never discovered). The home screen says "No model server
configured — add one · /endpoint". The first such launch on a machine opens with a
welcome: the team (main, coders, code reviewers, the skeptic, pragmatist and inventor of
the default council, image to text and text to image), each with its avatar moving as it does
at work, its icon and one line on what it does. Enter goes on to Themes, previewed as you
move; Esc skips. Either way the welcome is remembered and `/welcome` shows it
again. Then the dialog that adds a model server opens by itself:
type the server's URL, choose one of the models it lists, and it becomes main. The
registry is saved under its lock after a backup in `backups/`, and NurelCode
restarts by itself on the new model. A server that answers 401 asks for the name of
the variable holding its key; save the key with `nurelcode key set NAME`. `/endpoint`
opens the same dialog later: with a main model it also adds a server for agents
only, and a running NurelCode takes the change up once nothing runs. From the terminal:

```sh
nurelcode endpoint add http://HOST:PORT/v1 --main
nurelcode endpoint add http://127.0.0.1:11434/v1 --main --model qwen3-coder:30b
nurelcode endpoint add http://gpu-box:8000/v1 --name review-box
nurelcode endpoint add https://my-server.example/v1 --key-env MY_SERVER_KEY
```

`endpoint add` adds every model the server lists (or only `--model ID`) under a
provider named after its host; `--main` makes the model main. Commands that need a
main model refuse with the same advice until one is set up; `list`, `agent`,
`model select` and `discover` work without one.

### An unreachable server never stops a launch

`run` checks the active models and reports what it finds, then launches either
way: the session itself is where models and settings can be changed. Each model
that cannot be used, whether the server refused the connection or its layout no
longer matches, becomes a launch note in the terminal UI (`/notes`) carrying that reason;
models that fail alike on one server share one note.
When the main model is the one that failed and the terminal can ask, it offers
the other configured chat models: never another alias on the server that just
failed, one entry per upstream model per server, and only those whose server
answers a short inventory request made at that moment. The choice is saved, and
pressing Enter launches unchanged. A non-interactive launch never asks.
`doctor` still exits non-zero so scripts can gate on it.

A llama.cpp server that advertises more slots than the registry configures is
not a failure: the pinned slot ids still exist, and the extra ones are reported
as spare capacity with the `slots configure --slots N` command that would use
them. Fewer slots than configured remains an error.

A manual context larger than the slot's allocation is also not a failure: the
launch uses what the server actually serves, so compaction triggers below the
real limit, and says which value it used. `context --save` records it. Fewer
slots than configured, or a slot advertising no context at all, remain errors.

### Managing agents from the session

Every native agent has a role:

- **Chat agent** (`role: "primary"`): you talk to it directly and switch to it with Tab,
  like nurel. It runs in your session on the main lane (on the main model it shares
  nurel's slot), keeps the runtime's usual tools, and is not a delegation target. In a coding
  team its model becomes a coordinator lane, so switching to it works there too.
- **Reviewer** (the default): the coordinator asks it to review or check work; read-only.
  In a coding team each reviewer runs as its own team actor, so it needs a lane of its own
  and is not offered in the Tab switcher.
- **Coder**: writes code in its own worktree on tasks from the coordinator.

`nurelcode agent add NAME --model REF --role primary` creates a chat agent;
`agent update NAME --role ...` changes a role. An agent that runs beside the main
conversation (background agents, coders, and every reviewer in a coding team) is placed on
a free slot; a layout that would put two conversations on one slot is refused when saved,
and a registry saved earlier with such a reviewer still launches, without that reviewer and
with a warning naming it.

The live sidebar and Mission control show every enabled agent; see
[Mission control, the live sidebar and themes](#mission-control-the-live-sidebar-and-themes).
Click an agent to open its details as cards: its avatar, role, state and model on top, then
its current task (state, branch, candidate, request and tool budgets, deadline), the review
(round, verdict, tests, findings; `m` shows long findings in full), context with cache reads
and writes and reported cost, request and summary timing, tool timings, thinking level,
output and sampling settings, and its other tasks (1–9 or a click opens one). `v` watches
it live, `e` edits it and `d` disables or enables it, as its Mission control card does. A
task label opens that task the same way. The dialog leaves a margin around it
where the terminal is wide enough.

### Mission control, the live sidebar and themes

`/mission`, Ctrl+X O, or `⤢ mission` at the top of the sidebar opens Mission control
over the chat. Esc returns with your unsent draft intact; while it is open, keys never
reach the chat. It shows:

- **Agents**: a card per agent with an animated avatar, role, what it is doing and its
  task, model and slot, generation speed since you opened the view (or prompt tokens read
  while it reads), context used, and why a coder stopped. Click a card, or select it and
  press Enter, for everything known about that agent. The heading counts agents on, agents
  off and council members apart, from the registry as saved now (the home screen counts its
  team the same way): an agent added or turned on counts at once, one turned off moves to off.
- **Comms** shows current assignments, reviews and tests on a graph. Hover over a
  connection for its task and any blocker. Older handoffs have a hollow circle and
  show their age on hover. Press `a` to expand or group idle agents and `u` to
  open the latest urgent message. Tab selects an agent, Enter opens its details
  and `o` opens its task, including while zoomed. Press `g` to show Comms on a small screen or switch
  between graph and sequence. Press `z` or click **zoom** to give either view the full
  panel. A crowded graph switches to one row per agent. Use the wheel or PgUp/PgDn
  to scroll through agents or earlier and later messages. Click an agent, task or link
  icon for details, or empty space for the newest message. Press `z` or Esc to restore
  the layout. Press Esc again to leave Mission control.
- **Providers**: each server's state beside its name, with the reason on the next line when it
  cannot serve (`ready`, `loading`, `checking…`, `unreachable` and why, or `not checked` for a
  cloud server nothing asks), a Nurel Connect gateway's models counted by state (ready,
  loading, standby, offline), llama.cpp slots and who holds them, Ollama's loaded models, the
  summed generation rate, the last request's cache reuse, and the spend a cloud provider
  reported for the visible turns. The marks are keyed under the list: ● ready, ◌ checking or
  loading, ✕ unreachable, ○ not checked. A server set up under a generic name (`server-2`) is
  named by its address.
- **Tasks** by pipeline column (queued, coding, review, fixes, merge) and an **Events** log.

To follow a reviewer, select its card in `/mission` and press `v`. Watch follows the
running review when the same reviewer also has queued work or a task at the merge
gate. Press `m` inside Watch to send urgent mail to that review. The independent
goal check at the end of a Relentless run opens read-only. If the runtime is still
starting a review, leave Watch open and it will retry.

Council members keep their measured reading progress and tokens/s beside the reason they
are waiting; opening their details shows the full reason. A server request that keeps failing
stops that member after the initial attempt and two runtime retries, while the others continue.
After a restart, posted results are adopted and interrupted inputs are not sent again. An old
generation is released only under the server's configured reconciliation policy: an idle
pinned slot can be verified, while unverified work on a manual lane still needs reconciliation.

Keys: Tab or the arrows select an agent, 1–9 jump to one, Enter opens it, `v` watches it
live, `r` restarts it, `e` edits it (model, role, description, thinking effort, removal) and
`d` disables or enables it: the same actions as its card's buttons, its details and Manage
agents, and an agent without a model is asked for one before it is enabled. Restart (stop this
agent's stuck turn and start it again, never the app) is offered only while the agent has a turn
to restart: main or a chat agent running, retrying or waiting for you in the open chat, a coder
whose task is running or fixing, a reviewer with a review running, a council member or helper
with a turn running; an idle, ready, off or unreachable agent offers none, on its card, in its
details, in Manage agents and in the keys. An agent's restart
stops that agent's turn and starts it again, touching nothing else: main or a chat agent stops
its turn in the chat and is ready for the next message, a helper's turn stops and main goes on,
a council member's turn stops and the consultation takes its next turn, and a team coder or
reviewer is stopped and started again on its task or review by the team (a task whose turn
already ended says why instead). It asks first only when it would interrupt a running turn, and
never restarts NurelCode or cancels a task. An agent added while NurelCode runs starts once
nothing holds the runtime's reload, and until then its card says when. `m` manages agents, `t` opens
Themes, `w` goes to a waiting permission or question, `[` and `]` switch panels on smaller terminals, and `?` lists the keys.
At 150×40 and larger everything fits on one screen; from 110×30 the right column becomes
tabs; below that every panel is a tab.

Only measured numbers appear: anything without a source shows as —, and a slot or model
whose state is unknown as ?. Provider checks are GET requests only (llama.cpp `/health`,
Ollama `/api/ps` and `/api/version`, a gateway's `/nurel/v1/hello`, another OpenAI-compatible
server's `/v1/models`) and run only while Mission control is open, beside the launch's own
checks that keep running for the session (below);
llama.cpp `/slots` is read while the session runs, while Mission control is open, or
every 5 seconds while the sidebar shows; a server with `apiKeyEnv` is read with that key. Cloud providers are never contacted.

The live sidebar shows two lines per agent (avatar, name, activity and task; then speed
or reading progress and context), the last five messages between agents, one lane per
provider, the goal, and task counts. Click an agent for its details.

**Themes.** A theme is the whole look: its colors, the design drawn in them (borders,
gauges, spinner, charts, logo and motion) and the cast its team wears. `/themes`, Ctrl+X T
or `t` in Mission control opens Themes: NurelCode's adventure themes (Castle Keep, Dungeon
Depths, Lost Woods, Ember Peak, Tide Temple, Dune Fortress, Rune Slate, and the light
Parchment Map and Sky Temple), its others (NurelCode, Amber CRT, Paper, Synthwave, Neon
Arcade, Sakura, Deep Ocean, Green Phosphor, Aurora) and your own. The runtime's built-in
themes are available as color sources for your own themes. Moving through the
list previews each one. Esc cancels the preview. Enter saves the theme for
the current Main session, including its child sessions and later attaches
on this machine. **Use default theme** clears the session choice. Choose on
the home screen or run `nurelcode theme set NAME` to change the default.
Glyph settings apply across sessions. These commands manage the default
and check custom theme files.

```sh
nurelcode theme list
nurelcode theme set castle-keep
nurelcode theme check ~/.config/nurelcode/themes/mine.json
```

Castle Keep draws tower corners, heart-container gauges, a spinning gem and a triangle
crest; Dungeon Depths violet crypt walls with cornerstones, a flickering torch, heart containers,
keyholes and a key; Dune Fortress heavy sandstone walls, pyramid gauges and a sundial;
Ember Peak cracked obsidian borders, rising lava and sparks; Tide Temple dashed wave walls,
pearl gauges and rising bubbles; Lost Woods tree trunks under a leafy canopy, blooming
gauges and a firefly; Parchment Map dashed map routes, inked-route gauges and a compass;
Rune Slate chamfered corners and a glowing eye; Sky Temple marble columns, gold gauges and a
turning sun in its pediment; Neon Arcade pac-dot gauges; Aurora shimmering curtains and a
drifting light; Deep Ocean wave borders, a rising and falling tide gauge and bubbles; Sakura
blossoms along a branch; Green Phosphor a CRT bezel, a block cursor that glows and fades,
and scanline slots. The adventure themes hang box titles on banners (Castle Keep's pennants,
Lost Woods' signposts, Parchment Map's cartouches), and most crown each box's top edge: Castle
Keep with battlements, Dungeon Depths with a heavy stone course, Dune Fortress with pointed
merlons, Ember Peak with a jagged ridge, Lost Woods with a treeline and Sky Temple with a
dentil cornice. Castle Keep, Dungeon Depths and Ember Peak are torch-lit: in full motion main's
turning mark and the selected Mission control card flicker in the theme's warm tones while
agents work. NurelCode's web pages wear the same design: the adventure themes' stone
(Parchment Map's parchment) behind the page and banner headings, sealed in wax on parchment;
battlements cut into the headers of the six whose boxes they crown; and slowly flickering
torchlight for the three torch-lit ones. Amber CRT and Green Phosphor add scanlines, and Neon
Arcade, Synthwave and Aurora a neon glow. Every theme has a design of its own, and each
carries box, basic and ASCII versions of its glyphs (NurelCode's own draws the plain ones the
others fall back to), so each keeps a look of its own on a font that lacks its full glyphs;
no two designs share their border and spinner, and no two adventure designs a spinner, logo
or banner, even over SSH. The dark palettes of any two themes stand at least 15 ΔE (CIE76)
apart, averaged over their 14 main colors (grounds, text, accents, status colors and
borders): a check that keeps themes from drifting together, not a measure of how different
they look. Every built-in theme reads at 7:1 for text and 4.5:1 for muted text and status
colors (on the page, panels, the prompt and menus alike); markdown, code and diff text
reads at 4.5:1, a diff's lines on its own added and removed grounds too. The focused border
stands out at 3:1 and the plain border at 1.5:1. Each theme is one palette, dark or light,
in both of the terminal's modes; NurelCode's own also has a light variant. Agent colors in avatars, the comms graph,
gauges and sparklines move toward the text color whenever they would not read on the
background.
Motion is `full` (8 frames a second), `calm` (4) or `off`, and anything moves only while an
agent works.

Your own themes are JSON files in `~/.config/nurelcode/themes/` (or
`$XDG_CONFIG_HOME/nurelcode/themes/`) and `PROJECT/.nurel/themes/`, listed under Yours; one
with the name of a NurelCode theme takes its place. Each has a `name` and a `label`, its
colors in `theme` (a NurelCode theme's name, one of the runtime's such as `dracula`, or a
theme document of its own like those in `packages/workflow/themes/`; NurelCode's own colors
when left out) and its design: `design` names a NurelCode design (`castle`, `dune`,
`dungeon`, `ember`, `tide`, `forest`, `parchment`, `rune`, `sky`, `arcade`, `mint`, `amber`, `paper`,
`synthwave`, `aurora`, `ocean`, `sakura` or `phosphor`, from `packages/workflow/designs/`), or the file carries its own `glyphs`
and `motion`, as those files do. A design of your own may also set `glyphs.battlements` (2-4
characters repeated along each box's top edge), `glyphs.banner` (`[left, right]` around each
box's title; either `null` in a tier variant leaves it out for that tier's fonts), `torch`
(`true`: its accents flicker in warm tones in full motion) and `finish` (`stone`,
`parchment`, `crt` or `neon`: the texture NurelCode's web pages wear in it; plain when left
out). The pages follow the design, whichever colors it is drawn in: its banners, battlements
and torches show there too.

```json
{ "name": "night-keep", "label": "Night Keep", "theme": "dracula", "design": "castle" }
```

A broken file is reported once and skipped.

**Glyphs** follow the terminal's font, so nothing is drawn in a character the font lacks
(which the terminal would borrow from another font, out of line). NurelCode reads the font
from the terminal's own settings, never changing them: Terminal.app's and iTerm2's profiles,
the config files of kitty, Ghostty, WezTerm, Alacritty, foot, Konsole and VS Code, GNOME
Terminal and Ptyxis through gsettings, fontconfig's monospace font, and from WSL, Windows
Terminal's `settings.json`. It then reads which characters the font file has and draws in the
richest of four tiers the font covers: `full` (blocks, quadrants, box lines and shapes),
`box` (box lines and shapes, no blocks), `basic` (Latin-1 and a few safe symbols) or `ascii`.
Avatars, borders, gauges, sparklines, spinners and charts take their tier's form; a glyph the
font lacks gives way to the nearest one it has. Over SSH the font is on the other machine,
so NurelCode draws `box` there; the Windows console gets `basic`, the Linux console `ascii`.
A font that is only assumed (a terminal whose settings could not be read) also gets `box`.
From WSL, only the current Windows user's Terminal settings are read: `LOCALAPPDATA` or
`USERPROFILE` passed in through `WSLENV`, else asked of Windows; when the user cannot be told,
none are.

```sh
nurelcode theme font           # the font found, where it was read, what it covers, the tier
nurelcode theme glyphs list    # the tiers, and which the font covers
nurelcode theme glyphs basic   # choose one; auto measures the font again
nurelcode theme test           # how wide this terminal draws each glyph of the theme in use
```

`/themes` > Glyphs shows main's avatar in each tier side by side and applies a choice at
once; auto undoes it. The choice is saved with the theme (`theme.json`);
`NURELCODE_GLYPHS=auto|full|box|basic|ascii` chooses for one session. A design may add
`glyphs.tiers.box`, `.basic` or `.ascii`: glyphs it draws instead for fonts of that tier, in
that tier's characters (`nurelcode theme check` says which do not fit).

**Avatars** follow what each model is doing: thinking, reading, writing, using a tool,
reviewing, waiting for you, failed, idle or off. Roles start with eye (main: a visor whose
eye sweeps across it), bot (coders), critter (reviewers) and glyph (helpers). Council
members draw in packs no role starts with: sage (an owl), gear and flask (an alchemist's
flask that bubbles and fizzes over with an idea), the default council's skeptic, pragmatist and inventor; a member without
one takes the one its fellow members do not show. Anyone can wear the extra packs:
knight, ghost, drone, skull, brassbot, delta, cube, saucer, fairy, golem, dragon, wizard,
scarab, octopus, jellyfish, fox, bird, chomper and slime, as well as orb.

Each theme casts the team: Castle Keep has a knight leading golem coders and ghost
reviewers, Neon Arcade a chomper with ghost coders, Aurora a starship bridge, and so on
(NurelCode's own theme casts the defaults), each with a council of its own. A theme's cast
is its `nurelcode.cast` block, `{ "main", "coder", "reviewer", "council": [...] }`, every
key optional, also allowed in the theme document of a theme of yours: the roles take three
different packs and the council packs none of them wears. What you choose always wins: an agent's own avatar, then the one chosen for
every coder or reviewer (or a council member's own), then the theme's cast, then the
defaults. A member's avatar chosen in the picker or the council screen is saved with
`avatarChosen: true` and always kept; new setups leave the council's avatars automatic, and
the ones older setups saved (sage, gear and lamp on the skeptic, pragmatist and inventor)
follow the theme until you choose one. The flask replaced the lamp: a saved registry or theme
that still names the lamp shows the flask.

Themes shows the team's avatars above the list, in the theme and cast you are
browsing, and its first entry, Change avatars (also `/avatars`), picks who wears which:
main, every coder, every code reviewer, each agent and each council member. ↑↓ picks who
and ←→ steps through what they may wear, drawn beside them as they would move at work;
the first choice, "theme · …" or "default · …", is what they wear when you choose none.
Each choice is saved at once (choose again to undo). A choice for every coder or reviewer
is the registry's `appearance["@coder"]` or `appearance["@reviewer"]`. An agent's avatar can also be set in Manage agents → Icon &
color, or with `nurelcode agent update NAME --avatar eye|bot|critter|knight|…`. Your own
avatars are JSON files in an `avatars/` folder beside your themes:

```json
{ "name": "blob", "width": 5, "height": 3,
  "states": {
    "idle": { "every": 4, "frames": [[" .-. ", "( o )", " '-' "]] },
    "thinking": { "every": 1, "frames": [[" .-. ", "(o  )", " '-' "], [" .-. ", "(  o)", " '-' "]] } } }
```

The width is 3–7 cells and every row exactly that wide, with up to 12 frames per state;
`every` (1–8) is how many clock ticks each frame shows, and a missing state uses `idle`.
Then run `nurelcode agent update NAME --avatar blob`.

### The Workflow view

`/workflow`, Ctrl+X D, or Workflow on the home screen's shortcuts opens the team's work over the
chat, drawn like Mission control; Esc returns with your draft intact. Under the header a health
strip shows the merge gate (the check running and how long it has been in the gate, how many wait
and the oldest), llama.cpp slots in use, tasks waiting for a generation lane, the latest merge lock
wait, stuck tasks and any slow or backed-up gate the root has flagged (a click opens its notice).
Three tabs, each a list with what its selection holds beside it (below it on a terminal narrower
than 110 columns):

- **Pipeline**: every task of this session's coordinator by stage (queued, coding, review, gate,
  ready and merging, merged, cancelled or failed), with its coder and reviewer, test tier, how long
  it has been in its state, its gate state and, when it is stuck, why (a recorded problem, an
  interrupted turn, the root's latest note). The selected task shows its history from the team
  log: transitions, verdicts with their findings, notes, mail, merge lock waits and its gate check.
  Enter opens the task's details, `o` its coder's and `v` watches the coder live.
- **Conversations**: the messages agents send each other as threads. A reply joins the message it
  answers; each task's review verdicts make one thread and the council's board another. Each
  message shows its sender and recipient with their icons and colors, its intent (request,
  question, reply, update, finding, handoff), whether it was urgent and when; a message longer
  than the log keeps is read in full from its mailbox when its thread opens. Enter reads a thread
  across the screen; `a` filters by agent, `s` by task, `x` clears the filters, and `l` follows
  new threads as they arrive (on until you move the selection).
- **Timeline**: the team log, newest first: transitions, verdicts, merges, mail, wakes, notes and
  lock waits, `k` filtering by kind (tasks, reviews, mail, notes, warnings) as well as by agent and
  task. Enter goes to an entry's task or thread.

Tab, `[` `]` or 1–3 switch tabs; ↑↓ select, PgUp/PgDn scroll the pane beside the list (or the
mouse wheel), a click selects and a second click opens; `t`, `m`, `f`, `w` and `?` work as in
Mission control. It uses the readers the sidebar and Mission control already run (the team view,
the team log every 2 seconds while it shows, the council's records and the slot samples) and reads
a long message's mailbox file only when its thread opens; it starts no polling of its own.

### Files: search, browse and edit

`/files`, Ctrl+X F, or `f` in Mission control opens the Files panel on the right of the
chat, with the chat still visible and usable on the left. The panel takes the keys while
it is focused; Esc or Ctrl+X F hands them back to the chat, which keeps its draft, and the
panel stays open beside it. Ctrl+X F or a click on the panel moves the keys back in.
Ctrl+O enlarges the panel over the whole screen (with a preview beside the tree) and docks
it again; Esc from the enlarged view docks it. On a terminal narrower than 100 columns
the panel opens enlarged and hides while the chat has the keys, keeping any open file.
Ctrl+W (or the panel's `✕`) closes the open file, then the panel. Everything works from
the keyboard in a plain terminal, so it works over SSH in tmux; clicking is optional.

- **Tabs**: Files, and Changes for the project's git changes (Tab switches between them).
- **Quick search**: type to search file names across the project, fuzzily by path
  segments (`wf/ui/fm` finds `packages/workflow/src/ui/files-model.js`). Whole names rank
  first, then names that start with what you typed, names and paths that contain it, and
  letters in order by segment. ↑↓ pick and Enter opens; Esc clears the search and shows
  the selected file in the tree.
- **Tree**: Enter or Right opens a folder, Left or Backspace closes it or moves up to the
  folder above. A folder is listed only when you open it. Git changes are marked (`M`
  modified, `A` new, `D` deleted, `•` a folder with changes below it), files git ignores
  are dimmed and `.git` is hidden. Sizes show where the files are measured: on this
  machine, or on the server when the panel saves there.
- **Preview** (enlarged): the selected file with line numbers, up to 256 KB (Shift+↑↓
  scrolls it); a larger or binary file says so instead. A file is read only once its size
  is known to be within the limit, so a large one is never sent whole for its preview.
- **Organise**: Ctrl+F makes a folder (`a/b/c` makes the folders on the way, as a name
  ending in `/` does at Ctrl+N), Ctrl+E renames or moves the selected item (edit its path;
  another folder moves it there, made if missing), Ctrl+Y duplicates it (`name-2.txt`),
  and Ctrl+K or Delete deletes it after a one-line question (Enter or `y`). Ctrl+A marks
  items, which Ctrl+E then moves into one folder and Ctrl+Y and Ctrl+K act on together;
  Esc unmarks. Ctrl+Z undoes the last change. A delete goes to NurelCode's trash,
  `.nurel/trash/<time>/<path>`: Ctrl+Z restores it, and so does Ctrl+Z on an item
  selected there, for 7 days (the trash keeps at most 1 GB, the oldest deletes going
  first, never the latest). Nothing is overwritten: a target that exists is refused, and
  Enter then keeps both under a free name. The tree follows the item to where it went.
- **Reference files in chat** by dragging a row from the docked tree into chat,
  clicking **to chat**, or pressing Ctrl+T. To reference several, mark them with
  Ctrl+A first. This inserts project-relative paths at the cursor and leaves the
  draft for you to send. The model can read the files as needed.
- **Downloads and navigation**. Ctrl+Home clears the search and collapses the tree
  to the project root. Ctrl+D downloads a single file as-is, a folder as a ZIP,
  or all marks as one ZIP. Relative paths distinguish files with the same name.
  A marked folder includes its contents once, even if you also mark a child.
  Ctrl+G opens a project-wide manager at the current folder. Click `project/`
  above the list to return to the root.
- **Folder-only links**. Ctrl+U opens a browser manager limited to the selected
  folder or the selected file's parent. It
  lists the folder and the folders below it (never above), makes folders, uploads files
  and whole folders with their subfolders (picked, or dropped anywhere on the page) with
  each file's progress, renames and moves (also by dragging onto a folder), deletes to the
  trash with undo, and downloads files and folders. Use **Folder ZIP** for the
  current folder, including entries hidden by the filter. Check items across
  folders for one ZIP. The heading checkbox selects all filtered matches, including
  later pages. Clear resets the selection. Move and delete appear only when all
  marked items match the current listing. For folders over the ZIP limit, use
  the `.tar.gz` link on the folder row. The manager works on a
  phone, until 15 minutes after its last use (at most 8 hours), and Files lists what it
  changes as it happens.
- **Editor**: Enter opens a text file of up to 2 MB in the panel, with line numbers and
  a `● modified` marker while there are unsaved changes. Ctrl+S saves, Ctrl+R reverts
  to the file as it is on disk now (Ctrl+Z brings your edits back; nothing is written
  until you save), Ctrl+Z and Ctrl+Y undo and redo, Ctrl+G goes to a line, Tab indents
  the way the file does, and Ctrl+W closes, asking first when there are unsaved changes.
  Esc leaves the file open. Ctrl+N in the tree creates a file in the selected folder.
  Ctrl+R in the tree lists the open folders again; folders the agents change are listed
  again on their own.

Saving is atomic (a temporary file beside the target, then a rename) and keeps the file's
mode and line endings; a file that mixes CRLF and LF is saved with the more common one,
after asking. A file that changed on disk since you opened it is not overwritten: your
edits stay open, and the view asks whether to save over the other change. Nothing
outside the project (symlinks included) or inside `.git` is written, and a file under
`.nurel`, the harness's own folders including the coders' worktrees, is saved only after
you confirm. Organising (src/file-ops.js) never touches `.git`, `.nurel` or a file named
as credentials are (`.env`, `*.pem`, `*.key`, `id_rsa`), and moves a symbolic link as the
link. Attached to a runtime on another machine, saves and every change to the tree are
carried out there, through the same checks.

The tree, previews and git status come from the runtime, so they also work when the
terminal UI is attached to a runtime on another machine. Saving works there too: when the
runtime's project folder is not on this machine, or differs from it, the panel says
"Saving on the server" and saves, creates and reverts files on the server instead. Each
request goes to NurelCode's plugin on the server through a hidden session that stores no
message and starts no turn; the same guards and the same check for a file changed since
it was opened apply, and a save counts only once the file reads back as written. An image
there opens in the viewer with the server's image library record (its id, caption and
tags; `e` sets the tags there), `o` opens a private copy of the bytes the runtime read in
this machine's image viewer, never a file that happens to be at the same path here (the
copies go when NurelCode closes), and `c` copies the server's path, saying so. A server
whose NurelCode cannot take these requests (an older version) leaves files read-only and
the view says why, and the image viewer that the library's ids and tags are unavailable;
then run nurelcode on the machine that holds the files, for example over SSH in tmux
(`nurelcode help tmux`).

### Voice in a terminal session

Click the microphone beside the prompt or type `/talk` and wait for **Listening**.
By default each pause adds speech to your editable prompt. Keep talking to
append another phrase. **Esc** stops listening and keeps the draft. Review
your words and press **Enter** to send. Main speaks a short summary with the
mic off. Use **Skip audio** or **Esc** to stop playback. Side questions open
for review too and get their own spoken answer after you confirm.

Turn off **Spoken draft replies** under `/voice` for silent drafts.
This setting is independent of **Auto-send**. Ordinary typed messages,
attachments, commands, and specialist chats keep their usual text behavior.
Clearing the draft, leaving the chat or losing terminal focus clears the
request for speech. Over SSH, update both ends for draft playback.

#### Meeting Advisor

Get everyone's consent, then type `/advisor` and confirm. You can also use
**Meeting Advisor** in `/voice`. Main needs a project-scoped Nurel Connect
route. Over SSH, update both the Mac companion and the project host.

The panel sits beside chat or below it in a narrow terminal. Drag its edge
to resize it or use **Zoom**. **Now** keeps the last answer and two
earlier replies visible as the discussion moves on. **Hold** freezes the
answer while recording continues. **Live** catches up.

Select a subject in **Topics** to read its current notes, recent matching
remarks and earlier versions. Advisor keeps up to 40 subjects and 12
previous versions per subject in memory. It sends up to eight relevant
subjects from the chosen context with each request. **Brief** collects the
visible topics. **Add brief** appends those notes to your draft for review.
**Transcript** (**Log** in narrow panels) keeps the last 80 remarks and
**History** the last 40 answers.

For public events in conversation context, Advisor can propose a web query.
Review it for private details. **Send query to Exa** sends the displayed
query to [Exa](https://exa.ai/mcp) from the project host. Connect receives
search excerpts to help identify a relevant source. Search availability
varies. Check the linked source and date before relying on a claim.
No web query is sent automatically. Advisor cannot send chat messages,
run shell commands or assign work.

- **Auto** starts each meeting. It uses local topic cues, earlier remarks
  and goal or task matches to choose a context. It can misclassify a remark.
- **Conversation** leaves project details out of new requests. It uses
  conversation notes separately from the project brief.
- **Project** can include the goal, recent tasks, Main’s last completed
  reply and up to six excerpts from tracked code, data or documentation.
  This includes edits saved on disk before commit. Untracked files are
  excluded. Check any cited file and line before relying on a suggestion.
  Naming a file such as `player.gd` narrows the search. For simple CSV or
  TSV files with one label and one count per row, a subtotal covers only
  the rows retrieved. Missing rows, an abbreviated search or a model
  error can change the answer. Switching modes can recheck the latest remark.

Nurel Connect receives meeting speech and the selected context. Gateway
retention settings apply. The selected mic stays on when you switch apps.
Participants on headphones may be inaudible. Advisor does not identify
speakers. Overlapping speech can drop a word such as “not” and change the
meaning. Check names, numbers and approvals against the original speaker.
Restate a correction clearly so Advisor can update that topic.

- **Collapse** keeps listening. Type `/advisor` again to reopen the same meeting.
- **Pause** releases the mic and keeps your notes. **Resume** restarts capture.
- **Stop** or **Esc** from chat releases the mic and clears the in-memory
  panel. Switching sessions also ends the meeting. Notes you added to your
  draft remain there.

Choose **Push to talk** in `/voice` to set how Talk starts and finishes turns.

- **Hands-free** starts when you click **Talk** and uses pauses to finish phrases.
- **Talk button** starts a recording. Click **Add draft** or **Send** to finish.
  Click **Talk** again to unmute, or **Interrupt** to stop a spoken reply and record.
- Select **Hold right Option** once in **/voice → Push to talk** on a Mac.
  The shortcut returns in each chat, including over `nurelcode ssh` with the
  Mac companion. Hold right Option in the focused prompt to start. Speak
  when **Recording** appears and release to finish. No click is needed.
  Opening settings or switching away cancels recording. Return to the chat
  and wait for **Hold right ⌥**. If the terminal misses the focus change
  and still shows **⌥ paused**, press an arrow key in chat to restore it.
  Use **Talk button** if the key is remapped.

**Auto-send** controls whether finishing a recording sends it or adds it to
your draft. With live captions enabled, Connect transcribes short previews
while you speak. Only the final transcript can be sent. Manual recordings
allow pauses. Esc discards an unfinished recording.

After the first press in Main, the recorder stays open for the Talk session.
While **Muted**, NurelCode discards mic input on the recording device.
The system microphone indicator can stay on. **End Talk** or Esc while muted
releases the device. To close it after each recording, choose
**/voice → Between turns → Release mic** on the recording machine.

- Hold right Option during Main’s spoken reply to stop playback and record
  your next turn with that same press. Main keeps working. For SSH, update
  both the Mac companion and the project host.
- Push-to-talk warns you at 1 minute 45 seconds. At two minutes, the
  transcript goes to your draft even with Auto-send on.
- If transcription fails, open **/voice → Recover recording** in that chat.
  The terminal holds up to three failed turns in memory for ten minutes.
  Changing chats or closing NurelCode clears them. Recovery only adds a draft.
- On a [paired phone](../../docs/mobile/voice.md), hold **Hold to talk** and
  release to finish, or drag away to cancel.

For hands-free conversation, enable **Auto-send** in `/voice`. This setting
is saved on this host. Talk sends spoken turns separately from the text you
already typed and speaks a short reply. If Main is busy, the message waits.
Press **Esc** to cancel while it is unsent. Start a turn with **BTW** or
**by the way** to open a read-only side conversation on Main’s model.
You can say the prefix alone and ask the question next. A mention in the
middle or at the end stays in the current chat. In the focused `/btw` panel,
press **t** to talk or **a** to type a follow-up. Each uses a fresh side
session with excerpts from up to three completed exchanges in that panel.
Only **s** forwards the last question and answer to Main. Nearby speech can trigger work too. Only enable
Talk in a suitable space. Anything requiring an approval stays in the terminal.

- Type `/voice` to choose a voice offered by Main’s Connect gateway. **Auto**
  prefers a fast interactive engine. The choice stays on this host and
  applies to Talk and compatible paired phone replies. If a voice disappears,
  Talk uses Auto until it returns.
- In a local terminal open **Browse Connect voices** or **Browse Mac voices**.
  Search or use the arrow keys, then press Enter to hear a sample without
  opening the mic. Compare with **Next**, **Previous** or **Play again**.
  **Use this voice** saves your choice. Esc cancels. **Preview current voice**
  plays the saved choice. Mac voices speak local Talk replies only, including
  `/btw`. Connect still transcribes speech and handles paired phone replies.
  Choose **Auto** to switch back to automatic Connect playback.
- In a local terminal, choose **Microphone** under `/voice` to select an input
  or follow the system default. If a saved input goes missing, Talk asks you
  to choose again. For SSH, select the input locally on your Mac. Browser
  dictation lists its own available inputs after you grant permission.
- **Playback** switches between Auto and System player. Auto filters low
  frequencies in streamed replies. System player waits for the full WAV
  and uses the local player, such as afplay on macOS.
- On longer waits Talk varies its acknowledgment, such as “Let me think”
  or “Give me a second.” It speaks once per wait. Turn it off under
  **While Main works** in `/voice`. Quick answers skip it.
- Talk listens for sustained voice patterns to reduce false starts from
  keyboard taps. If Connect playback is temporarily unavailable before
  audio starts, a local Mac can speak the same summary with its system voice.
  In an SSH session the answer stays in chat.
- Main puts the short spoken answer first, including any blocker or decision.
  For longer replies it can point to a section you can read in chat.
  Talk speaks up to two sentences, 26 words
  and 160 characters. If it cannot safely condense the answer it points to chat.
- The status beside the prompt shows when Talk is listening, transcribing,
  waiting for Main or speaking. **Live captions** in `/voice` is on by default.
  Talk sends short overlapping audio previews to Connect. Your words appear
  in the prompt, above any typed draft. The preview leaves that draft and
  its attachments intact. Side chat captions stay in the `/btw` panel.
  Only the completed transcript enters the draft or goes to chat.
  Turning captions off limits uploads to complete turns. A preview already
  sent to Connect cannot be recalled by pressing Esc.
- Talk waits longer for pauses in a sentence. Replies stay in chat and the
  status line shows the current action. By default, wait for **Listening**
  to return. Talk ignores mic input while Main works.
- For hands-free Talk, enable **Speak to interrupt** in `/voice` on the machine recording your
  voice. Talk keeps the mic open during replies and uses the playback audio
  to estimate and subtract speaker echo locally, including over SSH.
  Speak for about half a second and continue as playback pauses. If the
  sound fades with the player, Talk resumes the same reply. **Esc** skips
  the audio immediately. Main keeps working. Nearby voices can be sent as
  your next turn, so turn interruption off in shared spaces.
  Choosing **Between turns → Release mic** switches off voice interruption.
- Live Talk filters likely playback echoes, noise labels and unexpected
  changes of writing system before sending. If a real reply is skipped, repeat
  it or use **Dictate** to check the text first. Restart Talk when switching
  writing systems. Typed messages and editable dictation are unaffected.
- Paired phones use the same summary selection and local echo filter.
  Live auto-send enables **Talk to interrupt** and requests browser echo
  cancellation too. Speak for about half a second and continue after the reply
  pauses. If the sound fades, playback resumes at the same point without
  uploading the sound. Tap **Skip** to take the next turn immediately.
  Keep the chat focused to hear a long-running answer.
  Only a completed answer matching your turn is eligible for a short spoken
  summary. Code, tools and background agents stay in the written chat.
- **Esc** interrupts playback and takes the next turn. At other times it
  ends Talk. **End Talk** or `/talk` closes the mic and stops playback at
  any point. Main keeps working on requests already sent. Talk stays on
  through quiet pauses. Keep each turn under 30 seconds.
- Talk uses FFmpeg’s rumble and noise filters when available and adapts to
  room noise. In a local terminal,
  click **Add now** (**Send now** with Auto-send) if noise keeps the turn open. If the transcript is
  empty, Talk shows **No clear words** and listens again. After three misses,
  check your default microphone and start Talk again. Nearby voices can
  still trigger a turn. Use `/voice` to review before sending.
- Local Talk streams audio as Connect generates it when the selected voice
  supports PCM streaming and `ffplay` is installed. SSH and other players
  use a complete WAV. Transcription starts after the pause in both cases.
- If macOS blocks recording, open **System Settings → Privacy & Security →
  Microphone**, allow your terminal app and reopen it. macOS remembers
  previous decisions and may skip the permission prompt.
- Use Connect with WAV transcription. Auto-send also needs playback. Recordings
  go to that gateway after a pause. On macOS use FFmpeg with AVFoundation
  and the built-in audio player. On Linux use FFmpeg with PulseAudio or
  `arecord` for input and `paplay`, `aplay` or `ffplay` for output.
- Over SSH, update both machines, reconnect with `nurelcode ssh HOST` or the
  installed companion and approve recording on the Mac. The Mac handles
  audio, the connected host handles Connect requests. Only one Talk session
  can own that local account's audio at a time.

#### Edit before sending

Choose **Dictate a draft** in `/voice`. The private page runs on your device. On a
Mac connected with `nurelcode ssh` or an installed companion, the helper
forwards the page over the current connection and opens it in your browser.
For plain SSH without the helper, use the port forwarding command and the
private link displayed in the terminal.

- **Dictate** into an editable draft. Choose **Finish dictation**, check the
  transcript and choose **Add to draft**. You still press Enter in the terminal
  to send. Your keyboard's dictation also works in the text box.
- **Read aloud** plays edited text or the last completed reply you load.
  Choose an installed device voice or an available Connect voice. Cancel stops
  playback and any pending request.
- With **Nurel Connect** as input, only Finish uploads a recording to the
  project's gateway. Cancel, switching tabs while recording and reaching the
  time limit discard it. Dictation starts with Connect when available, otherwise
  Keyboard. Browser recognition requires an explicit selection and may send
  audio to the browser vendor's speech service.

For editable dictation and automatic short replies in paired Chat, see
[Talk to Main](../../docs/mobile/voice.md).

Voice is optional. The harness checks Connect speech and transcription
support separately when you open the private page. Connect playback requires
a voice with WAV output. On the browser page, only the record button starts
the microphone. Treat this link as private. Choose **End session** when
finished. Switching terminal sessions or waiting 15 minutes invalidates it.

### From a Mac over SSH: the Mac companion

macOS Terminal sends only text through SSH, ignores clipboard writes (OSC 52) and draws no
pictures, so NurelCode on another machine cannot reach your Mac's clipboard or show you a
real screenshot by itself. Run one command on the Mac, once, and plain `ssh` carries a
companion on the same connection from then on; or connect with `nurelcode ssh` instead of
`ssh` for one connection:

```sh
nurelcode companion install user@192.0.2.32   # once, on the Mac
ssh user@192.0.2.32                            # then tmux attach, nurelcode, as before
nurelcode ssh user@192.0.2.32                  # or this, without installing anything
```

On the other machine NurelCode finds it within milliseconds, inside tmux too and after every
reconnect, and its sidebar says **Mac connected**:

- **Copying** (any copy key, and text selected in NurelCode's views) lands on the Mac's own
  clipboard, confirmed by a toast; no Copy panel.
- **Ctrl+V** pastes the picture on the Mac's clipboard (or a picture file copied in the
  Finder) into the chat as `[Image N]`, exactly as a local paste attaches it. Terminal's
  Cmd+V sends nothing while the clipboard holds only a picture (its Paste item needs text),
  so paste pictures with Ctrl+V; Cmd+V still pastes text. The chat prompt says `ctrl+v
  pastes images` while the companion is connected; without one, the sidebar's foot says
  `nurelcode companion install on Mac`, and the Copy panel names that command with the host.
- **Dragging files** into macOS Terminal types their Mac paths; NurelCode fetches pictures,
  PDFs and text documents from the Mac and attaches them, or saves them in the project's
  `.nurel/attachments` and pastes their paths.
- **`o`** in `/screens` and the Files image viewer opens the picture in Preview on the Mac
  (Preview rather than Quick Look: a normal window that stays, zooms and copies; `open`
  returns at once). `g` opens the review gallery in the Mac's browser.
- **`o` in `/services`** opens the service in the Mac's browser at `localhost:PORT`, forwarded
  through the same ssh connection (`ssh -O forward -L`; the next free port when PORT is taken
  on the Mac). `o` again closes it, and so do the service stopping and ssh ending. `n` still
  shares a service with other devices on the network (see below).
- **`nurelcode send FILE…`** in another tab on the Mac hands files to that NurelCode: pictures
  and PDFs attach to its prompt, other files land in `.nurel/attachments`. With several
  NurelCode sessions connected it picks the one focused last, else the newest; `--to` names
  one.

Without a companion every one of these does what it does without one, and a call that fails
says why in one line and falls back the same way; nothing waits on a companion that is not
there. `nurelcode doctor` says whether one is connected.

`nurelcode companion install HOST…` adds the hosts; the first time it adds two things: a
LaunchAgent (`~/Library/LaunchAgents/co.nurel.nurelcode.companion.plist`) that runs
`nurelcode companion` from this checkout at every login and keeps it running, and one block
at the end of `~/.ssh/config`, between `# >>> nurelcode companion >>>` and
`# <<< nurelcode companion <<<`, with the file backed up first, that makes ssh to those hosts
share one connection (`ControlMaster auto`, `ControlPath ~/.ssh/nurelcode-%C`,
`ControlPersist 10m`; a setting of your own for those hosts comes first and wins). Once ssh
has signed in, the companion sees that connection appear in `~/.ssh` and rides along on it
exactly as on `nurelcode ssh`'s own, services included; when it ends, the companion lets it
go. `nurelcode companion status` shows the LaunchAgent, whether ssh to each host shares its
connection (`ssh -G`) with the command that removes it, and the sessions connected.
`nurelcode companion uninstall HOST…` removes those hosts from the block, the file backed up
first, and the companion keeps running for the others (a connection to HOST open then carries
it until that connection closes); a host the block does not name is refused. Removing the last
host, or `nurelcode companion uninstall` alone, removes the block and the LaunchAgent. Every
other line of the config stays as it was. The companion reaches only the hosts
you name (a pattern such as `*` reaches every host it matches, git hosts too).

How it works: `nurelcode ssh` serves the companion on a Unix socket in
`~/.local/state/nurelcode/mac-companion` (0700) on the Mac and runs your `ssh` with its own
connection sharing (ControlMaster). Once you are signed in, it asks that connection for the
remote companion folder, `~/.local/state/nurelcode/companion` (made 0700), and forwards a
socket of its own name there (`ssh -O forward -R`); sshd creates it 0600, so only your user
reaches it. A fixed socket name would not survive a reconnect: sshd keeps a forwarded socket
when the connection ends and binds no new one over it (`StreamLocalBindUnlink` is a server
setting, off by default; ssh's option of that name does not reach a remote forward), and
`~` is not expanded in a remote socket path. NurelCode removes sockets nothing listens on.
The protocol is JSON lines over one long-lived connection, versioned, with each side's
operations listed in its hello; either side may ask the other.

**What the other machine can do with your Mac.** While you are connected, anything running
there as your user can reach the companion, agents' commands included (a prompt-injected
coder too), so each operation is held to what you do with it, and nothing else exists:

| Operation | What it allows |
| --- | --- |
| Read the clipboard | Pictures only, about 20 a minute. Text never leaves the Mac this way. |
| Fetch a file | Only a dropped path naming a picture (png, jpg, gif, webp), a PDF or a text document (txt, md, csv) whose contents match, up to 50 MB, never in a hidden folder or `~/Library`, about 20 a minute. Each one shows a notification on the Mac: "cancompute fetched Desktop/shot.png". |
| Write the clipboard | Text only, up to 1 MB. |
| Open a picture | In Preview, only a real PNG, JPEG, GIF or WebP, up to 50 MB. |
| Open a page | Only a service NurelCode forwarded to the Mac's loopback address (`localhost:PORT`); never another site. |
| Forward a port | Only from the other machine's own loopback address to the Mac's, at most 10 at once, all closed when ssh ends. |

It never runs a command it is sent, never reads the clipboard or a file unasked, has no
timer, and opens nothing on any network address. `nurelcode send`, which you start on the
Mac, hands files over without a notification. NurelCode never edits your ssh config
or any other setting unless you run `nurelcode companion install`, which adds one marked
block and backs up the file; after the first `nurelcode ssh` session to a host it prints
that command once. See `nurelcode ssh -h`, `nurelcode send -h` and `nurelcode companion -h`.

### Sharing a service on your network

`n` in `/services` shares a service that listens on loopback only with the other devices on
your network, after asking: NurelCode listens on one of this machine's network addresses and
forwards each connection to the service (raw TCP, so websockets and hot reload pass), on the
same port when it is free there, else a nearby one.

- **The address.** Over SSH it is the address SSH came in on. Otherwise it is the IPv4 address
  of the interface that carries the default route (`route -n get default` on macOS,
  `/proc/net/route` on Linux), so a ZeroTier or Tailscale address never wins over your LAN.
  When there are more, the dialog lists each with its interface and network, for example
  `192.0.2.183 · en0 · your network (default route)` and `198.51.100.7 · feth123 ·
  ZeroTier`; `←`/`→` or `1`–`9` choose another. VPN tunnels and the bridges of containers and
  virtual machines (`utun`, `wg`, `docker`, `vmnet`…) count only when nothing else is there.
- **The firewall.** The dialog, and the note once the share runs, say when the firewall keeps
  other devices out and how to let them in: macOS's "Block all incoming connections" (System
  Settings → Network → Firewall → Options), macOS asking whether `nurelcode` may accept
  incoming connections, or an active ufw or firewalld. NurelCode only reads it
  (`socketfilterfw --getglobalstate` and `--getblockall`, `ufw status`, `firewall-cmd --state`,
  never with sudo) and never changes it.
- **Once it runs** a note says where to open it, such as `Sharing python3 at
  http://192.0.2.183:8642. Open it from another device on your network. n stops it.`, and
  the address goes to your clipboard (the Mac's, with the companion); when nothing confirms the
  copy, the Copy panel shows it instead. The row and its details show the network URL. A share
  that cannot start (the address is gone, no port is free) says why.

`n` again stops it, and it also ends when the service stops (or its pid becomes another
process) and when NurelCode exits. Never on every interface (`0.0.0.0`), never a port below
1024, never NurelCode's own servers.

### Looking at the app

Tests, builds and headless protocol checks cannot see what a page actually renders: a
WebGL scene can fail to draw while everything else passes. `workflow_app_view` lets the
coordinator (and chat agents) look at the running app:

- it opens a local URL (localhost, 127.x.x.x or ::1 only) in a headless Chrome or
  Chromium with a private temporary profile, waits for the page to load and settle, and
  takes a screenshot;
- the configured vision specialist describes the screenshot, answering the coordinator's
  question (for example "is the classroom rendered or a black void?");
- it reports console errors and warnings, uncaught exceptions and failed requests (a
  missing favicon is ignored).

For motion, `frames` (up to 8) and `interval_ms` take several screenshots in a row. Each
pair is compared byte for byte, so the result says plainly whether the screen changed
between captures ("All 3 frames are identical: no visual change was detected in these
captures"). Identical captures do not prove nothing moves: motion that returns to the same
picture by the next capture is not seen. The vision model gets all frames in one request to
say what moves. To test input, `actions` run after the page settles and before the frames:
`press`, `down` and `up` a key (letters, digits, Space, Enter, Escape, Tab, Backspace,
arrows, Shift, Control, Alt, Meta), `click` at x, y, `type` text, or `wait` some
milliseconds. A key held with `down` stays held while the frames are taken and is released
afterwards, so `[{type: "down", key: "w"}]` with three frames shows whether holding W makes
the plane climb. Held Shift, Control, Alt and Meta apply to later keys and clicks as on a
keyboard: Shift capitalises letters, Control, Alt or Meta stop a key from typing, and
Control+A or Meta+A selects all (other editing shortcuts such as copy and paste are not
emulated). The machine comparison is exact; a small vision model is good at "is it moving"
but less reliable about direction or speed.

A 3D or canvas app's own overlays (HUD, help panels, debug text) cover the scene in every
screenshot. When the largest visible canvas shows at least a quarter of the viewport and
something visible lies over it, the view also takes the scene alone: every element except
that canvas and the elements containing it is hidden by one injected style sheet
(`visibility: hidden`, transitions off), the picture is taken, and the sheet and its marks
are removed again, without a reload, a navigation or a key sent to the app. `overlays`
chooses: `both` (the default) returns the screenshot as the user sees it, with overlays,
plus a scene-only shot taken just before the frames, each labelled in the result, the
record and the image library; `scene` takes every frame of the scene alone; `as-is` only
what the user sees. Judge models and materials from the scene-only shot, UI and HUD from
the other. A page without such a canvas, or with nothing over it, gets one shot as before.
A project names overlays the generic look misses (an app without a canvas, say) as CSS
selectors in `overlays` in `.nurel/testing.json`, which main can set with
`workflow_team_propose` (`testing.overlays`); those are hidden in the scene-only shot too.

An agent's question is judged for relevance first: the vision model starts its answer with
`Subject: visible`, `Subject: partly visible` or `Subject: not in view`, and when the subject
is not in view it says what the shot shows instead of answering literally. The record keeps
`subject`, and the result leads with a line saying that a not-in-view shot is no evidence and
should be reframed (camera keys, a focus query, a region) and taken again. On a page whose
canvas shows a quarter of the viewport, the vision model also checks the scene's physical
plausibility, reporting only real findings with pixel locations and confidence: objects
floating or sunk, parts through walls or each other, a vehicle that cannot fit the opening it
must use, wrong scale against doors or people, missing support, obstacles in movement paths,
the camera clipping into geometry, and the subject hidden. `lens` chooses `look`, `physical`
or `both` (the default on such a page). For numbers instead of pixels, a project can expose a
debug report and name it in `probe` in `.nurel/testing.json`, a JavaScript expression such as
`window.__scene?.report()` (`testing.probe` with `workflow_team_propose`): both view tools
evaluate it in the page once the frames are taken, within 3 seconds and 4000 characters of
JSON, and attach `{ value }`, `{ truncated, chars }` or `{ error }` as `probe` in the result
and the record.

The whole view has one time limit: 30 seconds plus the requested waits and frame intervals.
The scripted waits and intervals run exactly; a page that loads so slowly that they no
longer fit stops the view instead of running past the limit. Any navigation away from the
local server during loading, input or capture refuses the view, even if the page comes back.

When the model making the call sees images itself (configured with native image input for
this launch), the tool returns the frame paths for it to read instead of asking the vision
helper.

Screenshots are kept under `.nurel/screenshots/` (the newest 20). The browser is the
[browser plugin](#plugins): NurelCode's own Chrome for Testing headless shell, pinned to one
build and checked against its SHA-256, in `~/.local/share/nurelcode/browsers` (`nurelcode
plugin add|status|remove browser`), or a Chrome or Chromium found on this machine. Main has
`workflow_app_view` only while the plugin is ready. When the browser found here cannot start,
the tool asks you in a prompt before installing NurelCode's own. On Linux, NurelCode fetches the shared libraries and fonts a
minimal system lacks from the distribution's own packages without root (apt-get download
on Debian and Ubuntu, dnf download on Fedora), unpacks them beside the browser and gives
them to it alone; with podman or docker it can use the Playwright image instead. Agents
never install system packages for it. `NURELCODE_BROWSER` names another Chromium-based
browser to use instead; without NurelCode's browser, one at the usual application paths
or in Playwright's cache is used. Headless Chrome draws WebGL without a GPU. Without a vision specialist the tool still returns the
screenshot path and the page's errors. The coordinator is told to check UI work this way
before reporting it done.

#### Finding and comparing work in the gallery

Open `/screens` to follow the latest captures. Choosing a shot or a frame pins
it. Press **l** to resume following. Press **g** for the live browser timeline,
or for the selected capture when pinned. In the browser, **All captures** includes
agent previews alongside outputs. Use **Outputs only** to narrow the list.
**Test cuts** is separate. Updates wait while you inspect a frame, compare, play
a clip, or scroll away from the top. Use the refresh notice to catch up.

Phone Gallery follows new captures while open. During a playthrough you can
watch the checkpoints arrive. Pending frames and draft previews still require
verification. Gallery follows recorded captures, so a code edit alone adds
nothing until an agent runs or captures the changed scene.

Search with **/** by project path, shot ID,
pose label, task or review. **From** and **Through** include both local calendar
days. **Newest per file** and **Earlier versions** use the entire saved history
of each image, video or Blender model path. A filtered older render stays marked
earlier even if a newer render is hidden. The count is of retained captures.
Click it to open that file's timeline across tasks. Use Back to restore the old
filters or **Clear filters** to keep just the current view and order.

In **Theater**, press **G** to go to seconds (`1.25`), a time (`1:02.5`) or a
frame (`#31`, counting from 1). Frame numbers assume a constant frame rate and
use 24 fps when the recording has no rate. Use timestamps for variable-rate clips.
Set **I** and **O** and press **L** to loop the selection.

For `workflow_video_compose`, set a clip's `rate` from 0.5 to 2. For example,
a clip trimmed from 2 to 4 seconds at 0.5× runs four seconds. Its audio follows
the change in speed with pitch preserved. Titles, fades and crossfades use the
finished timeline. A middle clip needs room for both crossfades.

#### Selecting part of a gallery image

Open an image in the web gallery and choose **Select area**, or pause a video in its theater
and choose **Select area in this frame**. Draw a box, fine-tune its pixel coordinates, or paint
a mask with the brush and eraser. Zoom changes the display; saved coordinates and brush sizes
always use the original image's pixels. Undo and Clear let you revise the selection.

**Save selection** keeps an exact PNG source snapshot and selection JSON under
`.nurel/regions/selection-…/`, independently of gallery cleanup. A painted mask is saved as an
opaque, source-sized grayscale PNG: white marks the area to change, black the area to preserve.
The editor supports up to 16 million pixels, with at most 8192 pixels on either side.
Later saves clear complete editor-owned selections older than 30 days. Recent selections are
kept regardless of count; links, unknown folders and incomplete selections are left alone.
Copy a selection's files elsewhere to keep them longer. Cleanup is best-effort and shares the
save lock, so concurrent saves cannot remove one another's inputs or fail because cleanup failed.

For a box, describe the change and choose **Send to agent** to deliver the saved `workflow_image`
request through the gallery's existing session routing; a busy agent receives it when its turn
ends. The gallery warns in its save status and the agent's message when the source is not the
1280 × 720 opaque PNG that masked edit currently needs; it never resizes or flattens the saved
source, and a different source needs its box coordinates checked. The gateway's masked-edit
capability and source-image restrictions still apply. Drawing
or saving alone never runs inference. Painted masks are local exports only until the gateway
publishes a mask-input API; their Send button is disabled and they produce no image-tool call.

#### A reviewer's look at the candidate

A code reviewer checks UI work on the exact candidate it reviews with
`workflow_review_view`. The reviewer still runs no command and writes nothing: NurelCode
starts the project's serve command in the review checkout itself, in the foreground, with
`PORT` set to a free loopback port, at the machine's lower priority and in its slot like a
review's setup. Once the command listens there (up to 90 s), the page at the reviewer's
`path` is viewed as above, the command's whole process group is stopped, whatever the
server wrote in the checkout is put back (new untracked or ignored paths removed, tracked
files checked out from the index), and the checkout is verified against the candidate as
before any reviewer turn, so the content proof still holds. The reviewer gets the vision
model's description, the page's errors and the shot's id, which it cites in its findings
as `screens: <id>`.

The serve command comes from `serve` in `.nurel/testing.json` (null turns it off), else
the candidate's package.json `dev`, `start` or `serve` script; a Vite script is given
`--port $PORT --strictPort --host 127.0.0.1`, since Vite does not read `PORT`. `nurelcode
testing show` prints it. Without one, the tool refuses and the reviewer says in its
findings that the UI was not checked. The shot is recorded with its task, review round,
reviewer, candidate commit and serve command: `/screens` and the review gallery list it
under that review and mark it cited when the findings name it. Main is told to prefer
these shots for a task's UI and to keep `workflow_app_view` for the merged app.

### Plugins

NurelCode plugins use a local tool or a model. Run `nurelcode plugin list` to
check availability and `nurelcode help plugin NAME` for setup and examples.

- `browser`: a headless browser that looks at the running app (`workflow_app_view` for main,
  `workflow_review_view` for reviewers), described [above](#looking-at-the-app).
- `blender`: 3D models, materials and lighting built by Python script in Blender, exported
  as glTF for Godot or three.js and rendered for review (`workflow_blender` for main and coders),
  described [below](#3d-assets-with-blender).
- `godot`: 2D and 3D games in Godot 4 with GDScript, checked, run and tested headless and
  exported to the web for screenshots (`workflow_godot` for main and coders), described
  [below](#games-with-godot).
- `ffmpeg` joins clips, mixes audio, adds captions and checks motion.
- `image` and `vision` generate and read images.
- `video` and `video-edit` generate videos and change parts of a clip.
- `mesh` creates textured 3D models. See [media tools and their requirements](#image-vision-video-and-image-to-3d-models).

`nurelcode plugin list` shows each with its state: ready, not installed, installing, needs a
model, or needs attention (a path in `NURELCODE_BROWSER`, `NURELCODE_BLENDER` or `NURELCODE_GODOT` that
does not exist). `nurelcode plugin status NAME` says why, what it gives each role while ready, what it
records, and runs its check (the browser shows a local page, Blender renders a frame).
For browser, Blender, Godot and FFmpeg, `nurelcode plugin add NAME` installs the
tool under `~/.local/share/nurelcode` (or `XDG_DATA_HOME`) without sudo.
`nurelcode plugin remove NAME` deletes that install. For image and vision,
`plugin add NAME --model PROVIDER/ALIAS` selects a helper and `plugin remove NAME`
disables it. Connect supplies video, video editing and mesh through gateway
roles. In `/plugins`, press `a` to add a plugin or pick a model, `x` to remove one
or `h` to check it. The sidebar highlights installations and problems.
Open `/plugins` to check which models a plugin needs.

A plugin's tools, and main's guidance for it, are in a configuration only while the plugin
is ready, so an unused plugin costs no prompt. Coders and reviewers learn a plugin from its
tools' descriptions and their review input, so their prompts stay byte-identical across
tasks. A running NurelCode takes up a plugin added or removed at its next reload, which
`/plugins` asks for once nothing runs; a new launch has it at once. Agents never install a
plugin: one that is missing is the user's to add, and a coder asks main, who asks you.

These plugins are not the runtime's plugin modules (`src/*-plugin.js`), which the runtime
loads and calls every exported function of. NurelCode plugins live under `src/plugins/`: the
catalog (`src/plugins/catalog.js`) describes each one (what it needs, its state and why, add,
remove and check, the tools it gives each role while ready, main's guidance, and the kinds of
record it keeps for `/screens` and review), and `src/plugins/<id>/` holds its install and
tools. Nothing there is ever in a configuration's plugin list. A model-backed plugin never
keeps its own copy of model settings: it reads, and its add changes, the registry's
helper (`image`, `vision`), or follows a Nurel Connect role (`image`, `vision`, `video`, `video-edit`, `mesh`).

#### Image, vision, video and image-to-3D models

Each is backed by something the registry or a Nurel Connect gateway already holds, and
`nurelcode plugin status NAME` and `/plugins` say what (`Backed by:`):

| Plugin | Ready while | Agents get |
| --- | --- | --- |
| `image` | an image helper is on (a `kind: "image"` specialist on an `openai-images` or OpenRouter image model), else a gateway set up here lists `@image` | `workflow_image` (main, coders) |
| `vision` | a vision helper is on, else main reads images or a gateway offers vision. For gateway main, independent checks prefer the same account's `@vision` | descriptions of screenshots, renders, pasted images and generated media; the helper's `workflow_specialist_*` tool for main |
| `video` | a gateway set up here lists `@video` | `workflow_video` (main, coders) |
| `video-edit` | a gateway offers `@video-edit` | `workflow_video_edit` (main, coders) |
| `ffmpeg` | the FFmpeg plugin is ready | `workflow_video_compose` and `workflow_video_check` (main, coders) |
| `mesh` | a gateway set up here lists `@mesh` | `workflow_mesh` (main, coders) |

Run `nurelcode help video` for the path from a first frame to a reviewed
render. Use `nurelcode connect loras` to see the adapters, supported styles
and restrictions that Connect advertises for this project. Ask Main for the
look you want or [choose an adapter by name or intent](../../docs/guide/video-adapters.md).

##### Continuous video projects

Ask Main for one continuous shot and describe its duration, camera, subjects,
actions and sound. For example, this is one `workflow_video` request.

```json
{
  "project": "circuit",
  "prompt": "Two race cars competing through a neon city circuit",
  "beats": [
    { "at": 0, "action": "Track right as the blue car follows the red car." },
    { "at": 5, "action": "The blue car draws level on the inside." },
    { "at": 10, "action": "The blue car takes the lead. Keep both cars in frame." }
  ],
  "seconds": 15,
  "continuity": "high",
  "quality": "standard",
  "audio": true,
  "output": "media/circuit.mp4"
}
```

A request of at least 15 seconds, or one with `project`, `continuity`, `quality`,
`audio`, `beats` or `redo`, starts a project. Give the duration in seconds, up to 60.
Short standalone requests without these fields keep the single-take workflow.
Enable video and FFmpeg, and configure a vision reader for review. Connect
selects the hardware and handles model execution. NurelCode chooses one
compatible engine in the account's order for the project. High continuity
favors five-second takes when supported. Standard uses the available length.
Each job has its own timeout within the task deadline.

For a change of action, give up to 12 beats in increasing order starting at
zero. A cue on a join starts the next take. Guided shots use their approved
storyboard beats. For direct shots, omit controls to use server defaults.
Only select `controls.sampler`, `controls.decoder` or `controls.latent_upscale`
from the values advertised for the selected engine.

Use `intent` for the user's actual requirements. Keep optional camera directions
and creative staging in `prompt`. A muted project strips audio before review
without re-encoding the video. The motion check reports uncertainty when
tracked features cover too little background to identify camera movement.

Each dependent take waits for visual review. A failed review stops generation.
Resume the same request to retry unavailable vision on saved footage. For a
major issue use `redo` on the affected completed range even if later segments
have yet to render. Resolve disputed findings in /screens. A final compose
through the harness stages its result until review succeeds. A name starting
with `test-` requests a preview and should never be used for delivery.

A held project returns `published: false`. Review `holds[0].file` instead of
checking the requested destination. When `retry` is supplied, pass that object
back to `workflow_video` after filling in `redo.prompt`. It restores the
generation settings and rechecks source hashes. The coordinator can also
send just `retry_key` and `redo` within the same session. Keep the full
template across restarts and for coder tasks. A compact repair is limited to
one revision per overlapping range. If that fails, report the remaining
findings. A deliberate further change uses the original request with `redo`.

Use `input_reference` to start from an existing subject. For precise motion,
plan a storyboard, camera and timed guide first. For vehicles prefer depth
when available. For staged interactions use an editable Blender scene.
After approving the preview in /screens, pass `shot.plan`, `shot.number`,
`shot.camera`, the planned duration and `continuity` to `workflow_video`.
The guide sets its control and first image. Leave out quality and engine
overrides for guided projects. Guided edits retain source audio, so a request
for sound needs an audible guide. Studio-native shots still use action studio.

The manifest at `video-projects/circuit/project.json` records the settings,
input hashes, timeline, jobs, review reports and revision history. Keep the
folder with the project. Repeat the same request after an interruption.
For a five-second middle revision repeat the original request with this
additional field, using boundaries shown in the project result.

```json
"redo": { "start": 5, "end": 10, "prompt": "The blue car overtakes on the inside under the red bridge." }
```

Keep the original brief unchanged and give the full replacement direction in
`redo.prompt`. Unchanged clips are retained. The editor pins the following
frame when the engine supports it and the new cut checks the joins again.
If the result is held, inspect the reported files and findings in /screens.
Pending reviews can finish in the background. Repeat the request to refresh
their status. A review hold keeps the previous delivered file intact.
Inspect the full cut for identity drift, physical contact, camera jumps and
sound changes before calling it finished.

For `workflow_video_edit`, use the modes, reference images and frame range the editor offers.
The harness checks its latest limits before uploading. For a long clip, choose explicit segments
with `start_seconds` and `seconds`, then check the full duration and joins after composition.

When the timing or camera path matters, plan each beat and make a rough animation first.
Check that clip with `workflow_video_check` and correct the staging before spending a video
generation. For an editor that supports motion-guided restyling, pass the animation as
`source_video` in `edit` mode with a matching still in `references`. The rough clip guides
movement and the still guides appearance. Use the frame indices the editor supports.

Set `previs: true` to compare a motion guide and its result. With FFmpeg installed, NurelCode
saves a sheet of the selected source segment alongside the take in `/screens` and shares it
with the configured vision reviewer. Each sheet samples the same fractions of its own duration,
with time measured from the segment start. Check the durations, positions, pauses and camera
move before accepting a take. For an exact repeatable move, keep the original animation available.
A local mask or composition can fix a small detail without changing the whole take.
A storyboard shot can keep `seconds` and `motion` with a guide `file` and timed `beats`.
Each beat gives `at` in seconds and `action`. Use `motion.start_seconds` for an excerpt
with a whole-second length. Optionally name the editable scene in `motion.scene`.
Before planning, call `workflow_storyboard` with `action: "studio"` and no shot number.
The local runner and Connect are checked independently. Check `gateway.controls`,
the frame range, reference limits and analysis availability. For example, a five-second
guide at 24 fps fits a 121-frame offer and exceeds a 97-frame offer.
Use `motion.control` of `layout` for staging or `depth` for spatial guidance when offered.
Leave it out for the editor default. NurelCode checks explicit controls again before
upload and includes them in the job identity. A direct `workflow_video_edit` uses
`control` with the same values. Inspect the result even when tracking is available.

Use `workflow_storyboard` with `action: "preview"`, `plan` and `number`. Review the cut in
the local `/screens` theater and choose **Approve motion**. Use `action: "prepare"` to
get the shot's approval status, check and edit arguments. It needs a first frame to
prepare the edit. Changing the guide, scene, range or shot plan requires a new review.

#### Directing a Studio shot

For a complex camera move or a recurring object, use an editable 3D scene. On the
media host, make the operator-installed `nurel-studio` launcher available on `PATH`
outside the project. To pin a specific launcher, set `NURELCODE_STUDIO` to its absolute
path. A missing or non-executable pin prevents fallback. Use the video and FFmpeg
plugins. With a film name, call
`workflow_storyboard` with `action: "studio"` and omit `number` to check for the runner
and get a sample scene. This check makes no model requests. A remote client can
use the regular gateway with a motion guide. It cannot run private Studio jobs.

Keep the project JSON, scene JSON, two text prompts and optional artwork together.
For the starter, copy the supplied `example` folder into your project. In the usual
storyboard plan, a shot can look like this.

```json
{
  "number": 1, "beat": "The craft sweeps above the horizon",
  "start": "Its solar panels are angled up", "camera": "Orbit the craft",
  "seconds": 3, "must_see": ["The same two blue panels stay attached"],
  "studio": "example/project.json"
}
```

Use `action: "studio"` with the same plan and number. Set `through` to one of the
following stages. Each call stops after that stage. Approval in the local gallery
saves a decision and starts no jobs. Shared links cannot approve or withdraw.

| Stage | What to inspect |
| --- | --- |
| `preview` (default) | Inspect start, midpoint and end. Approve the poses in `/screens` → Films → Review shot. |
| `render` | Optional full motion guide at 24 fps. Keep the Blender project, camera data and exported GLB for further edits. |
| `paint` | Renders as needed, then requests one painted start frame. Review it beside the guide and approve the pair. |
| `produce` | Run the project's `restyle` lane or experimental depth-guided `vace` lane. Use **Compare with** to check the guide and other takes. |
| `track` | Select the target in the first frame of the produced take with **Select area**. Send or copy the Studio box into the project. Check the cyan overlay through occlusions and approve the mask. |
| `finish` | Apply edited layers to the saved take. Layers using `mask` or `exclude` set to `target` require the approved mask. Compare against the original and check the audit. |

Use `action: "prepare"` to resume or inspect saved outputs under `.nurel/storyboards`.
A layer change reuses the take and tracking. A box change needs fresh tracking.
Changing the seed, action, style or lane requires a new guide and reference review.
Changing geometry or timing starts at preview. Choose the best take in the theater
before the final cut. Use a `test-` output name for a trial. Supply the take file to `workflow_video_compose` for cuts and sound. Keep the editable
sources with the project. Review any exported GLB's orientation, scale, hidden
surfaces and collisions before bringing it into a game.

For a local correction, give `workflow_video_compose` a clip with `patch.mask` and either
`patch.hue` (degrees from −180 to 180) or `patch.file` (an already aligned replacement
video). The grayscale mask, original and replacement share frame rate, dimensions and duration.
White changes the image, black protects it, and gray blends. Keep the inputs and save a new
output. For a single untrimmed web patch with original AAC audio, no fades or speed changes
and matching duration, `normalize: false` lets NurelCode copy the audio packets. Check
`audioCopied` in the result. See the [reproducible motion test](test/fixtures/previs/README.md).

Generated and edited clips and finished cuts enter continuity review automatically. For an
imported video or a local render, use `workflow_video_check` with the project file, intended
motion, constraints and permitted exceptions. Supply a shared shot plan to compare identities
across cuts. Local files stay local for motion measurement. Selected frames go to the configured
vision model. Only gateway jobs have a gateway motion analysis ID. A missing analysis or
unreviewed clip leaves a gap in the evidence. Compare visual observations with simulator
measurements before making physical claims.

A major open finding follows the clip's content across copies and renames. Submission returns
the finding to the coder while the worktree is still writable. Fix just the affected source and
render again. With FFmpeg available, normal team submission rechecks replacements at the same
path. Unchanged checks with the same intent, plan and task can reuse evidence. Use `/screens`
to inspect findings and resolve false positives.

From `packages/workflow`, `npm run check:media` reads the main gateway's current offers without
starting a job. To select an account use `npm run check:media -- --provider NAME --registry PATH`.
Add `--generate` to spend inference on a synthetic test of chat, coding, image, mesh, video,
editing, motion analysis and review. This uses a temporary project and the gateway roles.
It leaves existing settings and council membership alone. Blender and FFmpeg are needed for
the complete inspection. A nonzero exit means qualification is incomplete or a check failed.

##### Connect code review

Connect can recommend an effort per role through the `X-Nurel-Role-Efforts`
response header. NurelCode uses it only when every fallback supports the level.
Explicit preferences still apply. Among equally available reviewers, automatic
placement prefers a different known Connect model from the coder's. An explicit
reviewer choice takes precedence. This does not require a second model call.

The reviewer sees recorded task test outcomes matching the submitted commit
and tree. The merge gate still decides independently which checks to run.
Diff pages favor complete hunks and lines. Structured findings must cite a
file and, if specified, a line that exists in the candidate or the base for
deletions. A valid location alone does not prove the defect.

For a disputed defect, a reviewer can pass a path and a specific question to
`workflow_review_diff`. This sends just the question and the selected patch page
to a ready alternative from the account's reviewer chain. It skips the known
author and current reviewer, checks the responding engine, and gives the
consultant no tools or approval authority. Identical requests share a result.
After three attempts in a review, or when independence cannot be verified,
bring the dispute to Main.

##### Checking UI review

Run `npm run check:visual -- --registry PATH` from `packages/workflow` with the
browser plugin and a configured visual reader. This sends one batch of six
synthetic screenshots to the reader. It checks clean mobile and desktop
layouts, clipped controls, a covered button and low-contrast text. Two
browser actions separately distinguish a functioning button from a dead one.
A nonzero exit means the check failed or could not finish. This narrow smoke
test cannot certify general design judgment, accessibility or task completion.

For real work, review the exact candidate and cite the screenshot IDs.
Check a render set with one `workflow_image_view` call using its shot ID.
Inspect individual frames for detail. A visual description records the
reader and its status. Confirm behavior with actions, probes or tests.
Treat unanswered visual questions as missing evidence.

Reviewer image checks use structured verdicts with visible evidence and
blocking or advisory findings. The review retains checks for its own
candidate screenshots and matching task render hashes. A pending check or
unresolved blocker prevents approval. Unrelated reference pictures and
advisory polish do not block it.

Return a defect to Main for correction. For a disputed finding, capture a
different view of the same subject on that revision, keeping the criteria,
reference and viewport unchanged. If that view passes, include a separate
line in the verdict findings using the two returned check IDs.

    Resolve <blocking ID> with <passing ID>: <explain what the new evidence proves>

The verdict stores the resolution. Rechecking identical images with the
same settings reuses evidence within a review. A later pass alone cannot
erase a blocker. Solo and coder checks have a separate session cache.

##### Game props from text or an image

Ask Main to plan the asset and search the catalog first. When no suitable
asset turns up, a gateway offering text-to-3D can make a static prop directly
from a description. For example, Main can call `workflow_mesh` with

```json
{
  "prompt": "A retro toy rocket with a red nose, three fins and a blue porthole",
  "output": "models/rocket.glb",
  "size_m": 1.6,
  "max_triangles": 8000
}
```

For a textured model, give `image` with a project path such as
`references/satellite.png` and an optional prompt. For a procedural
reconstruction from that picture, omit the prompt and choose `form` (`parts` or `flat`).
Connect lists the engines available to your key. NurelCode takes the first
one in gateway order supporting the task, form and requested size. Set
`engine` to an advertised model ID to require that specific engine.
When an engine advertises a millimetre range, the rounded dimension must
fit it. Otherwise Blender handles the scale during cleanup.

Blender scales the longest side by default. For a particular dimension,
give `size_axis` as `width`, `height` or `depth` alongside `size_m`.
Scaling preserves proportions. Verify orientation separately in the renders.
A result with `status: unverified` lists the checks that still need attention.

For a Godot prop, set `verify_godot` to true. With Godot installed this
also runs by default in a root Godot project. A temporary project loads
the GLB and counts its meshes and triangles before replacing the destination.
The result includes the SHA-256 of the saved bytes. Recheck any edited
version and test gameplay in the real project before declaring it ready.
Check the returned measurements and renders before importing the GLB into
the game. Verify collisions and add any rigging or movement in the engine.

##### Adding image and vision helpers

There is one way to add an image or vision model: `nurelcode plugin add image --model
PROVIDER/ALIAS` (or `vision`), `a` on the plugin in `/plugins`, and the agent manager's
**Add a helper** all end in the same function (`addHelper` in `src/agent-admin.js`), which
turns on the helper of that kind the registry has (or adds `text-to-image` or `image-to-text`)
on that model, with the agent manager's own checks. Without `--model`, `plugin add` lists the
models that can do it; `vision` also offers models a server serves that are not set up yet
(`--model PROVIDER/ID` adds one first). `plugin remove` turns the helper off; Manage agents can
delete it. An existing registry keeps working unchanged: an image or vision helper already on
is the plugin's backing. Main's own model reads images whenever it can; a vision helper is never
set up by default and is only for reading images with another model. Whatever backs vision
describes the app view's and a reviewer's screenshots, Blender's renders and generated media:
the helper, or main's own model on a llama.cpp slot of its own (never main's pinned slot, whose
cached conversation a description would replace).

`video` and `mesh` need nothing from NurelCode: the inference server behind the gateway must serve
the role, and the plugin is ready as soon as the gateway's connect document lists it (otherwise
`needs a model`, naming the role). Their tools talk to the gateway with the agent's
`X-Nurel-Agent` header like every Connect request:

```text
POST /v1/videos  { model: "@video", prompt, seconds, size, input_reference? }      -> { id, status }
GET  /v1/videos/{id}            -> { id, status, progress }   GET /v1/videos/{id}/content -> MP4
POST /v1/meshes  { model: "@mesh", image (base64), prompt?, texture: true, format: "glb" } -> { id, status }
GET  /v1/meshes/{id}            -> { id, status, progress }   GET /v1/meshes/{id}/content -> glb
```

`seconds` and `size` follow OpenAI's Videos API (strings, such as `"4"` and `"1280x720"`), and
`input_reference` is the reference image's bytes in base64, as for a mesh. A job is polled after
1 s, then half as long again each time up to 10 s, within `timeout_seconds` (900 by default, at
most an hour, and never past a coder's task deadline); its status and progress show in the tool's
running state, and stopping the call stops the wait (the contract has no cancel, so the job may
still finish on the server). `@image` takes OpenAI's `POST /v1/images/generations` with
`response_format: "b64_json"`.

Results go where the caller asks in its project or task worktree (`output`, outside `.git` and
`.nurel`; a coder's within its task's paths), else under `.nurel/artifacts/`, written through a
temporary file so nothing partial is left. A PNG image, a video's frames and a model's renders
are recorded for `/screens` under the task that made them, described by whatever backs vision,
and the task's reviewer reads them in its review input. NurelCode prefers its FFmpeg for video review.
It samples the picture stream even if the soundtrack runs longer. Without FFmpeg it can
request frames from the gateway that made the clip, use Blender, or draw a browser sheet.
If none can read the clip, the tool reports that no frames were available. A mesh goes on into Blender when the Blender plugin is
ready: `workflow_blender`'s own code bakes its transforms, drops what is not a mesh, merges
vertices that sit on top of each other, puts the origin at the center of its base, scales it to
`size_m` and decimates it to `max_triangles` (200k by default, parts under 500 triangles kept
whole), then measures it and renders the turntable views, recorded like any `workflow_blender`
model. Before it is put in place, and before the MP4 of a video, a coder's task is checked again:
one that stopped accepting edits while the model worked gets nothing, and the tool says why.
Measured on Blender 5.2.2: the cleanup and renders take about 15 s for a 2,000-triangle model,
and four frames of a clip about 2 s.

#### 3D assets with Blender

`nurelcode plugin add blender` installs the official portable build of Blender 5.2.2 LTS,
checked against the SHA-256 Blender publishes for it: the Linux x64 tarball (about 380 MB,
1.2 GB unpacked) or the macOS arm64 disk image, mounted read-only with the user's own
`hdiutil` and copied out. It downloads from download.blender.org, or one of Blender's mirrors
when that refuses a scripted download, and records the install only once Blender rendered a
frame headless. On a minimal Linux system the X11 and OpenGL client libraries Blender links
(libXi, libXrender, libXfixes, libSM, libICE, libGL) come from the distribution's own packages
without root, unpacked beside Blender and given to it alone, as for the browser. Without
NurelCode's Blender, macOS uses `/Applications/Blender.app`; `NURELCODE_BLENDER` names
another Blender executable.

`workflow_blender` runs a Blender Python script headless in the caller's folder (main's
project, a coder's task worktree): `blender -b --factory-startup --python-exit-code 1 -P
script -- args`, with a private Blender user folder, no credentials in its environment, at the
machine's lower priority in a heavy-command slot, and stopped with its whole process group at
its time limit (300 s by default, `timeout_seconds` up to 30 minutes). A coder's script and its
outputs must be within the task's paths, and a coder whose Bash is limited needs a rule such as
`blender *`, since a script runs any Python. The result has stdout and stderr tails, the exit
code and each output (`.glb`, `.gltf`, `.blend`, `.png`) with its size. Each `.glb` or `.gltf`
is opened by Blender again for its stats (triangles, meshes, materials, textures and their
sizes, bounding box in meters with Y up, file size) and warnings: more than 200k triangles, a
texture over 4096 px, a file over 25 MB, a glTF other than 2.0, an origin outside the model, a
size that suggests the wrong units, node scales left unapplied, and required Draco
compression. It is then rendered on the CPU with Cycles (no GPU needed): four turntable views
(front, right, back, left), a material close-up and a wireframe at 1024×768 by default.
A task with a target distance also gets a view at that distance. Unchanged outputs are
marked stale and skipped, even on immediate reruns.

For fast iteration, use `"renders":{"mode":"draft"}` for two opposing three-quarter
views. For animation, use `"renders":{"mode":"motion"}` for five poses at equal time
intervals. For a quick blink or foot contact, add `"times":[0,0.125,0.5,0.875,1]`
inside `renders`. Choose two to seven increasing times in seconds from the start
of that clip. A time beyond its end returns an inspection error. Both previews default to 512×384 and four samples. They appear in
`/screens` and skip final asset confirmation. Finish with `"mode":"full"` or omit the
mode. Review prefers a full render if its file digest matches the newest preview.

To synchronize moving parts, animate them on one timeline. For example, this moving
platform rises one metre in half a second and returns by the end of the clip.

```python
import bpy
import nurel_bpy as nb

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.fps = 30
scene.frame_start, scene.frame_end = 1, 31
deck = nb.box((2, 1, .2), bevel=.05, name="Deck")
for frame, height in [(1, .1), (16, 1.1), (31, .1)]:
    deck.location.z = height
    deck.keyframe_insert(data_path="location", frame=frame)
nb.export_glb("models/platform.glb", clip="Lift")
```

Include `models/platform.glb` in `outputs`. Apply bevels and other mesh modifiers
before creating shape keys. Without `clip`, the exporter keeps its usual action
grouping. Check the exported clip names, channel paths and durations in `stats.clips`
(up to 12 clips). Motion preview needs a single timed clip. It uses a fixed camera
and reports world bounds in metres with Y up at each sample in `renders.poses`.
Check the start, peak and landing again in Godot with `AnimationPlayer.seek(time, true)`.
Import can change intermediate values. Check short events such as blinks separately
because they can fall between samples. For a platform that carries the player, replay
a ride and verify floor contact as well as visible mesh motion.

For a curved handle, pipe or tapered limb, use `nurel_bpy.sweep` with an open path in
Blender coordinates (metres, Z up). Give one radius or a radius at every point. The
cross-section has `segments` sides and the path has `steps` subdivisions per span.
Leave room for the cross-section around tight bends and inspect the wireframe for crossings.

```python
import bpy
import nurel_bpy as nb

bpy.ops.wm.read_factory_settings(use_empty=True)
handle = nb.sweep([(0, 0, 0), (0, 0, 1), (1, 0, 1), (1, 0, 0)],
                  [0.10, 0.06, 0.06, 0.10], name="Handle")
nb.assign(handle, nb.pbr_material("Enamel", "#087a85", roughness=0.22))
nb.report()
nb.export_glb("models/handle.glb")
```

Include `models/handle.glb` in the tool's `outputs` and run Godot's `check` to import it.
Paint before joining parts. A bake on a joined mesh with missing UV faces creates a fresh
projection and keeps existing image textures on their original UV map.

The renders are one screenshot record of kind `render`, tied to the task: `/screens` and the
review gallery list them under it with the model's stats, and the vision model describes them
for the caller. The task's reviewer gets a render of each model in its review input,
with the stats, warnings and description, and whether the candidate still holds the file that
was rendered; it cites a render as `screens: <id>` like any screenshot. The tool's description
tells agents to export glTF 2.0 binary (`export_format='GLB', export_yup=True,
export_apply=True`) after applying transforms, in meters, to check the renders before
submitting, and to keep models light for the web.

With `physics: true`, the audit that follows the script in the same Blender process also
checks the built scene's physics, without a render, and returns it as `physics`: the ground
(the top of the largest flat mesh named ground, floor, terrain or plane, else z = 0); for each
mesh that renders (up to 200, modifiers applied, in world space) its size, an unapplied object
scale, its lowest point against the ground, `belowGround` when it sinks more than 1 cm, and
`unsupported` with the `gap` when it floats with nothing under its lowest point or the centre
of its base (rays against the other meshes' BVH trees); and the pairs of meshes whose surfaces
cross (`BVHTree.overlap`, up to 2000 pairs whose boxes meet, the ground left out), with
`related` when one is the other's parent. It does not simulate rigid bodies or check that a
vehicle fits an opening, and instanced collections and geometry-node instances are not read.

#### Preview a combination of tasks

Ask Main to preview ready tasks together in merge order. For example,
“Preview the navigation and header changes together, play the journey and
show me the screenshots before I merge.” Choose manual merge mode before
starting the tasks if you need time to inspect them. Automatic merges keep
their normal schedule.

Main can use `workflow_task_preview` with one to eight distinct task IDs
in `tasks`. When a static browser project spans multiple active branches,
`check: "draft"` can replay the combined `test/journey.json` before review.
Include only clean, committed work from the same Main session. The draft
supports the built-in loopback preview. It skips setup, custom servers and
engine exports. Use its **Unreviewed draft** frames in `/screens` to send
specific issues to each owner. Drafts never authorize a merge.

For `check` values `combine`, `test` and `play`, all tasks must be
reviewed, tested and ready in that Main session. The preview starts at
the current target commit. It excludes uncommitted files. Combine reports
conflicts without running setup. Test runs project setup and the full
test command. Play runs setup and the combined checkout's
`test/journey.json`, retaining an **Integration preview** in `/screens`.
These commands run with normal local process permissions. Keep them safe
for a disposable checkout.

The preview borrows Git objects and keeps its own index and refs. Only
one preview runs per project at a time. It removes its checkout after
success, failure or cancellation. Following a crash, the next preview
checks ownership before cleaning up. Give repairs to the original owners.
Preview results are advisory. Review, merge gates and post-merge visual
verification still apply.

#### Keep an approved visual baseline through integration

For a stable visual requirement, add a `visual` object to a step in the
project's `test/journey.json`. Keep the normal behavior checks. This example
protects a header while the content below it can change.

```json
{
  "name": "menu",
  "expect": {"visible": ["#play"]},
  "visual": {
    "keep": "Approved title and logo",
    "region": [30, 26, 310, 70],
    "tolerance": 3,
    "maxChanged": 0.001
  }
}
```

- The region is `[x,y,width,height]` in screenshot pixels, measured from the
  top left. Omit it for the whole frame. A changed pixel exceeds the
  tolerance on any RGB channel. The permitted changed fraction and channel
  tolerance both default to zero. Pick values from representative captures.
- For changing effects, expose actual numeric signals through `window.__nurelPlay`
  and set ranges in `expect.state`. For example, check dry and exposed areas
  separately while moving a shelter. The report includes measured signals
  and step times beside the approved values. Elapsed time includes settling
  and capture. Use a measured rendering signal for a frame budget.
- Run `nurelcode testing play` from a clean Git checkout. Inspect the frames in
  `/screens`. From your terminal run `nurelcode testing baseline approve VIEW_ID`
  with the latest inspected playthrough ID. A failed behavior check cannot
  become a baseline. Only explicitly approve a visual difference after
  inspecting the new design. Approval enables automatic local replays.
- The last team merge with no active tasks runs the journey on the combined
  checkout. Other branches can finish without waiting on intermediate
  screenshots. A mismatch leaves the merge intact, holds goal completion
  and gives Main the checkpoint, changed bounds and a pair of approved and
  integrated frames in `/screens`. Repair the indicated area and rerun
  `nurelcode testing play`. If automatic replay was deferred, the same
  command completes the missing check. A pass confirms the chosen checks
  only. Review the rest of the scene on its own merits.
- By default each new commit needs verification. To skip unrelated changes,
  top-level `visualInputs` can list literal tracked files or directories such
  as `["src","public","serve.cjs","package-lock.json"]`. Include every input
  to serving, building and rendering. Ignored build outputs and external data
  cannot invalidate that cache. The journey, package.json and project.godot
  are always included. Changes to the journey or serve settings require
  inspection again. Keep browser, fonts, viewport and test data consistent.
- `nurelcode testing baseline` shows approval, paths to the retained originals
  and the current result. `nurelcode testing baseline clear` retires the local
  approval. Approved and latest proposed screenshots are private to this
  user and checkout under the NurelCode state folder, separate from gallery
  cleanup. Use synthetic data. Other machines and fresh clones require their
  own approval.

#### Test the first playable interaction

Run `nurelcode testing play` from the project root. This launches a fresh
headless browser against the app's own local server or a Godot debug web
export. Start at the real entry point, with menus and overlays intact. Write
`test/journey.json` before implementing the behavior. For example, in a game
where a single right-arrow press moves one tile and R restarts the level, use

```json
{
  "version": 1,
  "width": 960,
  "height": 540,
  "steps": [
    {"name":"menu", "expect":{"visible":["#play"]}},
    {"name":"start", "actions":[{"type":"click","selector":"#play"}],
     "expect":{"hidden":["#play"],"visible":["#hud"],"state":{"tile":0}}},
    {"name":"move", "actions":[{"type":"press","key":"ArrowRight"}],
     "expect":{"delta":{"tile":[1,1]}}},
    {"name":"restart", "actions":[{"type":"press","key":"r"}],
     "expect":{"state":{"tile":0},"visible":["#hud"]}}
  ]
}
```

- Run `nurelcode testing show` to see the server and suite. Web tests require
  a serve command that owns its listener. An untrusted command cannot run.
  A missing manifest, server, browser or export fails the explicit play check.
- Use 2–8 named steps in a regular file up to 64 KiB. Choose a viewport from
  320×240 to 1920×1200 (default 1280×800). Start with visible elements or
  measured state. Later steps need input and a result that changes. The
  browser polls for the expected outcome for `withinMs` (default 5000, up to
  30000) and checks it stays true for `stableMs` (default 100). The browser
  session has a shared 90-second budget plus engine startup time.
- Each step after launch accepts up to 20 actions. Click one visible, enabled
  element by CSS selector, or click at integer viewport coordinates such as
  `{"type":"click","x":480,"y":270}` for a canvas. Use `press`, `down` and
  `up` with `key`, `type` with `text`, and `wait` with `ms` up to 5000.
  Keys held down carry across steps. Use synthetic test data only.
- `visible` and `hidden` list CSS selectors. For a canvas use its real state
  too. Expose a flat object on `window.__nurelPlay` or reuse
  `window.__motion.state()`. Godot can publish an object via
  `JavaScriptBridge.get_interface("window")` in web builds. Report actual
  state from the game loop. Avoid hooks that start scenes or grant progress.
  `state` checks exact strings, booleans, numbers or inclusive numeric ranges.
  `delta` compares a number with its value immediately before that step.
- The runner saves a frame per reached step in `/screens` and reports the
  first failure with its observed values and untested steps. Uncaught errors,
  console errors, failed requests and identical frames at consecutive
  checkpoints fail the check. Group inputs until a visible change is expected.
  Inspect the frames for readability and visual
  quality. A state change alone cannot establish correct art or physics.
- Full Godot tests include the journey when present. Filtered runs skip it.
  For web projects the detected full suite includes it once the manifest
  exists. Explicit test commands still take precedence. Include
  `nurelcode testing play` in a custom full suite if needed. Run it on the
  integrated build before reporting playability, even if a task ran a smaller
  suite. Record the exact command as goal test evidence with the implementation
  files. A passing run also tracks the manifest so changed expectations go stale.

#### Windows desktop from WSL 2

On a local WSL 2 machine, `/desktop` opens project folders, Windows editors and the service list. `nurelcode desktop show` checks integration. The [Windows guide](../../docs/guide/windows.md#open-windows-apps-from-wsl) covers editor paths, WSLg audio, clipboard pictures and optional Cycles checks. Use `nurelcode help desktop` for the complete command list.

#### Games with Godot

`nurelcode plugin add godot` installs the official Godot 4.7.2 editor, checked against the
SHA-512 Godot publishes in the release's SHA512-SUMS.txt: the macOS universal zip (about
163 MB) or the Linux x86_64 zip (about 74 MB), from github.com/godotengine/godot-builds,
unpacked by NurelCode itself. A `_sc_` file beside it puts it in Godot's self-contained mode,
so its settings, caches and templates stay in its own `editor_data` and never in your Godot
folders. Only the two no-threads web export templates (about 20 MB) are installed: they are
read out of the official 1.28 GB template archive by HTTP range requests, its central directory
and then each entry, each checked against its CRC-32 and a SHA-256 NurelCode pins (computed
from the archive that matched Godot's SHA-512); where a server refuses ranges, the whole
archive is downloaded and checked against its SHA-512 instead. The install is recorded once
Godot ran a script headless. Without NurelCode's Godot, macOS uses `/Applications/Godot.app`;
`NURELCODE_GODOT` names another Godot 4 editor, which runs with a scratch HOME and exports
only with templates of its own.

`workflow_godot` takes an action on the Godot project in the caller's folder (the folder with
`project.godot`, found when `path` is omitted), each Godot run `godot --headless --path
PROJECT ...` in its own process group at the machine's lower priority, stopped with it at its
time limit (`timeout_seconds`; 300 s for check, export and test, 180 s for audit, 120 s for a
script). No action opens a window.

- `check` imports the project when its import cache (`.godot/`) is older than its files, then
  loads every script and scene (changed ones first, up to 400 and 150) in one Godot run and
  returns Godot's own errors as `res://file.gd:12: message`, plus a lint for Godot 3 idioms
  (`yield`, `export var`, `onready var`, `KinematicBody2D`, `connect("signal", object,
  "method")`, `move_and_slide(velocity)`, `instance()`, `Spatial`, `rand_range` and more), each
  with its Godot 4 form. It names the `.uid` and `.import` files the import made, which belong
  in a commit, and says when `.gitignore` lacks `.godot/`.
- `script` runs a GDScript that extends SceneTree, from a file or as source, with its arguments
  after `--`; it returns stdout, errors with file and line, and the files it wrote, each scene
  among them summarized. A script error that leaves Godot idle (a script that never reaches
  `quit()`) ends the run after 5 s instead of at its time limit.
- `scene` reads a `.tscn` or `.tres` without Godot: its node tree with types, scripts,
  instanced scenes and shapes, its signal connections, missing resource files, and problems
  (bodies without a collision shape, a connection to a method its script lacks, a 2D script on a
  3D node, Godot 3 types).
- `export` adds a no-threads Web preset to `export_presets.cfg` when it has none (and says so),
  builds the debug web version into `.nurel/godot/web/<id>/` of the workspace (never the
  project; the newest three are kept), serves it from a port the system picks on 127.0.0.1, waits
  until Godot's engine has started (at most a minute; an engine that never starts, or says why it
  cannot, is reported with the console's last lines), and shoots it as `workflow_app_view` does: frames, question, lens, actions, the vision model's
  description with its subject line, and the page's console errors, which a debug build gives
  with GDScript file and line. `probe` evaluates a JavaScript expression in the page, such as a
  report the game publishes with JavaScriptBridge. One export or import of a project runs at a
  time. The shot is recorded under the task, and the task's reviewer reads it in its review
  input.
- `audit` runs NurelCode's `audit.gd` on a scene (the main scene by default): it steps physics
  for `frames` (120) and reports each body that fell through or ends below the floor, has no
  collision shape or a non-uniform scale, or still moves, the bodies that overlap, and with
  `--markers A,B` whether navigation connects them.
  To replay controls, pass a node path relative to the scene root (`.` for the root).
  For example, this call holds right for half a second at 60 ticks per second and
  checks the position again a quarter second after release.

  ```json
  {"action":"audit","frames":45,"track":"Player","play":"ui_right:30,-:15"}
  ```

  Use up to 16 comma-separated phases. Each takes a positive number of physics ticks.
  Combine InputMap actions with `+` for simultaneous input, such as `ui_right+ui_accept:1`.
  A dash releases all replay actions. Unused frames run idle. `trace.samples` gives the
  start and each phase end in world coordinates. Each complete phase reports `distance`
  travelled across all ticks, including any motion that returned to the starting point.
  Each phase's `min` and `max` show the extremes of the tracked node's position.
  Check Y for a jump apex, using the minimum in 2D and the maximum in 3D.
  Character bodies also report `floorTicks` and up to six distinct slide collision
  partners in `contacts`.
  Check for drift after release and lost contact during movement. InputMap events do
  not exercise physical key bindings. The equivalent `--track` and `--play` flags in
  `args` still work. Give each setting only once.

  Tracked runs use a fixed 120 fps process clock to skip real-time waits and preserve
  the project's physics tick rate. For wall-clock timers, networking or frame-sensitive
  behavior, add `"--realtime"` to `args`. Check `trace.clock` and `trace.ticksPerSecond`.

  To test a pickup that unlocks a door, watch properties on the scene root and its children.

  ```json
  {"action":"audit","track":"Player","play":"ui_right:60,-:30","frames":90,"args":["--watch",".:score,Door:unlocked,HUD/Prompt:visible"]}
  ```

  Check that the score changes once, the door unlocks and the prompt clears.
  Watch up to eight existing properties by relative node path. Values can be booleans,
  finite numbers, strings up to 100 characters, Vector2 or Vector3. `trace.events`
  holds the initial values and changes sampled after each physics tick, up to 32
  entries. If `eventsTruncated` appears, `trace.state` still gives the final values.
  Include `"--at","0,20,60,90"` in the same `args` array to sample up to eight
  distinct ticks from 0 through `frames`. Each `trace.checkpoints` entry reports
  position, watched state and, where available, floor contact and framing. These
  snapshots survive event truncation and do not interrupt a held action. A missing node after a pickup is
  recorded as null with a warning.

  In 3D, `cameraMiss` records the first framing issue between each pair of checkpoints.
  The trace includes the world size and lowest Y of visible meshes and the
  projected bounding box `screenRect` as left, top, width and height in viewport fractions.
  These bounds can overestimate coverage, especially after rotation. They omit occlusion,
  shader effects and skeletal deformation. Inspect the web export to confirm what a player sees.
- `test` runs NurelCode's `runner.gd` on `test_*.gd` and `*_test.gd` under `res://test/`.
  Each `func test_x(t)` checks
  with `t.ok`, `t.eq`, `t.near` and `t.fail` and may await; it returns the counts and each test
  that failed, errored or timed out, with its line. Nothing is added to the project.

`.godot/` counts as a dependency folder in task checkouts, so a worktree that has run Godot is
cleaned up like one that ran `npm install`. A coder whose Bash is limited needs a rule such as
`godot *`, since Godot runs the project's code. An export and a test run take a heavy-command
slot.

#### Compare simulated and rendered motion

Start with a prediction from the design. Reuse a suitable model, check the
import and rig, then simulate the relevant inputs. This example assumes a
half-metre rolling radius, a two-metre axle and a level road at Y = 0.
It uses a distinct red hub centered on the tracked mesh. The named journey
step should reach the same pose with the same camera. A settled pose or a
simulation tick exposed in the journey state is preferable to a timed wait.

```json
[{
  "name": "turn",
  "track": "Car/LeftWheel",
  "spanTo": "Car/RightWheel",
  "wheelRadius": 0.5,
  "phases": [{
    "hold": "key/W+key/D",
    "ticks": 30,
    "expect": {
      "peakSpeed": [1, 5], "peakSlip": [0, 0.1],
      "minSpan": [1.99, 2.01], "maxSpan": [1.99, 2.01],
      "minY": [0.48, 0.52], "maxY": [0.48, 0.52],
      "render": {"step":"corner","color":"#ff0000","tolerance":0.03,
                 "video":{"file":"take.mp4","at":1.25}}
    }
  }]
}]
```

Save replays in `test/replays.json`. The `render` check is optional and needs
a matching `test/journey.json` step. Omit `video` unless the corresponding
clip exists. Run `nurelcode godot test`. Failed physics defers rendering.
Full tests reuse the journey frames and the simulator's camera projection.
For render checks the target must be entirely in frame. The tracker measures
the center of all opaque pixels within 24 levels of each RGB channel, with
at least nine matches. Use one distinctive region per color. It compares the
distance to the projected bounds center in normalized viewport coordinates.
Tolerances are positive and at most 0.25. Projection uses a world bounding
box, so allow for shape, perspective and deformation. A color match alone
cannot prove identity. Use separate checkpoints before and after occlusion.

Up to eight comparisons can include a single project-local MP4, MOV or WebM.
FFmpeg samples the supplied times in seconds. Use the same framing, aspect
ratio and event in the clip. Missing media or FFmpeg leaves the required
comparison unverified and fails the check. On a clip mismatch, the gallery
keeps the game frame and video frame together. CLI checks never request
inference. For goal evidence, record the standalone `nurelcode godot replay`
command with the implementation files. The goal also tracks the predictions,
the journey when present and any compared clip under the existing evidence
size limits.

To critique appearance, give `workflow_godot` a full `test` and a `question`
describing the subject. When numeric checks pass, one image containing the
journey and any paired clip samples goes to a configured vision reader. It
gets the question and frame order without the simulator's verdict. Treat
its critique as advisory. Investigate cited defects, and inspect the original
frames when vision is uncertain or unavailable. Sparse samples cannot prove
continuity between frames. Keep the simulated limits unchanged during repair.
The team uses its existing bounded repair rounds for failed merge checks.
Use `["--replay","turn"]` in test args for a cheap simulation-only diagnosis,
then rerun the full suite, including the visual question when relevant.

#### Repeatable gameplay checks

Write the prediction first. A character starting at rest at x=0 who immediately walks at
2 m/s for 30 physics ticks at 60 Hz should end near x=1. A single press awards one point.
On release, movement and scoring stop. Save this example as `test/replays.json` beside
the project's script tests and adapt it to the brief, including any intentional acceleration.

```json
[{
  "name": "walk, score once and stop",
  "track": "Player",
  "phases": [
    {"hold": "ui_right", "ticks": 30, "expect": {
      "grounded": true, "x": [0.99, 1.01], "peakStep": [0, 0.04],
      "state": {"Player:score": 1}, "changes": {"Player:score": 1}
    }},
    {"hold": "-", "ticks": 15, "expect": {
      "travel": [0, 0.001], "changes": {"Player:score": 0}
    }}
  ]
}]
```

Run `nurelcode godot replay [PATH]` to require replay coverage. It compiles the project,
runs script tests and runs every saved case. Missing coverage, a bad manifest, incomplete
measurements or a mismatch fail the command. A pass shows measured values. A failure names
the case and, for mismatches, the phase, expected value and observation. Investigate the
first divergence before editing. Keep the limits fixed while repairing the game.

- Use a regular local file of up to 64 KiB. Give each case a unique name, a
  scene-relative target path in `track` and optionally a `scene` instead of the main scene.
  Each case starts fresh. Use 1–16 phases per case, at most 3,600 ticks total per case.
  Hold an action, a chord like `ui_right+ui_accept`, or `-` for idle. To test keyboard
  bindings, use `key/W` or `key/Up`. These inject Godot key events with matching logical
  and physical codes. Check the exported game too for browser focus and keyboard layout.
- Test each advertised direction on open ground and after a turn. For a character
  whose imported front is local +Z, add `"front":"Model:+Z"` beside `track`. Try
  `{"hold":"key/W","ticks":30,"expect":{"direction":"up","facing":"along"}}`.
  In an audit use `args: ["--front","Model:+Z"]`. Inspect the actual art first.
  Blender −Y commonly becomes +Z on export. If movement is correct but the art
  points backward, align the visual child with the controller's forward axis.
- `direction` compares net displacement with up, down, left or right within 30°
  using the initial view of each phase. In 3D this uses camera yaw on the XZ plane.
  In 2D it uses the canvas transform. Following the actor does not cancel motion.
- `front` names a child relative to the tracked subject. Use a signed local axis
  (`Model:-Z`, `Sprite:+X`) or a marker like `Model/Nose` measured from the actor's
  pivot. Local axes include parent transforms and 2D sprite flips. `facing` compares
  the final front to the full phase displacement within 30° of `along`, `opposite`
  (reverse) or `sideways` (strafe). Allow time to turn. Use separate phases for
  changes of heading. Zero net travel or missing evidence fails these assertions.
  Warnings inferred from common controls or named details such as a visor are
  advisory. Only an explicit front can establish a facing assertion.
- Use exact numbers or inclusive ranges for final world coordinates `x`, `y`, `z`,
  phase extrema `minY`, `maxY`, path length `travel`, maximum displacement in one tick
  `peakStep` and count of grounded ticks `floorTicks`. Use pixels in 2D and metres in 3D.
  Allow for rounding. `grounded: true` requires a CharacterBody on the floor every tick.
  For jumps, check lift, airborne time and landing in separate phases.
- On a CharacterBody, `contact` requires a named collider among the recorded
  slide contacts during the phase. Supply the scene-relative path. Use
  `endVelocityX`, `endVelocityY` and `endVelocityZ` for signed velocity from
  the final tick's displacement in world units per second. Check the
  approach, impact and separation in different phases. Impacts within a
  single tick can average out.
- Motion checks use the simulated time step. `peakSpeed` and `peakAcceleration`
  are magnitudes in world units per second and per second squared.
  `minAccelY` and `maxAccelY` keep the sign. Y increases down in 2D and up in
  3D. Acceleration uses two successive displacements, including across a
  phase change. The first tick alone cannot prove acceleration. Test free
  flight separately from takeoff, collision and landing impulses.
- `peakTurnRate` uses the shortest rotation in degrees per second.
  `maxDrift` measures the largest displacement from phase start. Track a
  planted foot, camera or other scene node to catch a transient slide.
  `spanTo` on a replay names a second scene node. Check `minSpan` and
  `maxSpan` to protect distances such as the axle length during a turn.
  A single span checks only those two points.
- `wheelRadius` on a replay enables `peakSlip`. Track the rotating hub.
  This estimates tangential contact speed on a level stationary surface,
  including sideways slip. Check contact separately with height or grounded
  ticks. Use less than half a revolution per physics tick to avoid aliasing.
  Set tolerances for the intended terrain, scale and maneuver. A drift,
  collision or airborne wheel needs its own expectations.
- `state` checks final numbers, strings or booleans. Numeric checks accept an inclusive
  range for floating-point noise. For example, `{"Cart/Arrow:rotation_degrees":[179.999,180.001]}`
  accepts 179.999985°. A single number requires equality. Use `facing` for heading
  comparisons across the ±180° wrap. `changes` counts ticks when a watched
  value changed, including after the trace event log fills. Up to eight distinct properties
  can be watched per case. Two changes within one tick can cancel out. Use script tests
  to verify exact signal order and timing within a tick.
- `inFrame: true` checks projected 3D bounds throughout the phase, including its start.
  Inspect a render for occlusion. Use a real-time audit for wall-clock mechanics.
- Full `test` runs, including the team's Godot test gate when selected, run these cases
  if present. Filtered or directory-specific script runs skip replays. Ordinary
  `nurelcode godot test` still accepts a compiling project with no tests.
- For a gameplay goal, record the successful `nurelcode godot replay` command as test
  evidence with the project settings, manifest, scenes, scripts and relevant resources
  as inputs. Changes make that evidence stale and eligible for a recheck. Keep independent
  cases for a reviewer, including controls where a dash or teleport is intentional.

#### Review angles

Review angles are short checklists that ask the team to judge work from several sides
before it counts as complete. For 3D work: silhouette from the front, side, top and
three-quarter views; scale against a reference; every part the spec or its reference
images show; materials that are textured, lit and normal-mapped; the in-engine view, not
only Blender renders; the triangle and texture budget; placement in the scene; and physics
and relevance (the subject in view, contact, clearance, intersections, obstacles in paths,
scale). Web views and stylesheets receive a UI checklist covering the brief’s focal point,
responsive layout, control behavior and evidence for the states compared. Blender and
Godot checks take precedence for mixed changes.
In normal mode the first code review above T0 checks boundary inputs and
looks for evidence that could disprove each blocker. Multi-file and higher-tier
changes also prompt checks on callers, permissions, ordering and cleanup.
Documentation-only changes skip this prompt.
A task counts as 3D when its paths or files name models (`.glb`, `.gltf`, `.blend`, `.fbx`,
`.obj`) or Blender `.py` scripts, its prompt names Blender or a model file, or
`workflow_blender` rendered for it.

They come at checkpoints only, never on a timer or every turn:

- a visual task's first review lists them as "Review angles for this change";
- its coder gets them once, with the commit before it submits; nothing is blocked;
- main hears them during an active goal when visual work merges or is integrated, when it records passing evidence
  for a visual goal criterion, and as a step back after every 3 merged tasks.

Main hears at most one reminder per 30 minutes, each task or criterion at most once, and a
checklist still in its context is named rather than repeated. Every note is a tool result
or a synthetic part of a message NurelCode sent, never a user message: it is no go-ahead for
`/pause`, and the cached prompt prefix stays byte-identical. What was said is kept in the
team store, so a restart does not start the reminders over. `team set --review-angles
strict` asks every reviewer, code reviews included, to answer each angle in its findings;
`off` turns them off; `--review-cadence 5/60` sets the step back to every 5 merged tasks and
the cooldown to 60 minutes.

### How hard each task thinks

Every coding task runs with a profile, frozen when it starts:

- `focused`: low effort and half the usual step and request budget, with the usual output
  budget (low effort already thinks less); for quick, well-specified edits, fixes and checks;
- `standard`: the coder's own effort and budget;
- `deep`: max effort (the highest level the model has), 1.5 times the budget and all the
  output room the model's context leaves; for design, hard bugs and complex assets.

Main names a profile in `workflow_task_start`, and may give an explicit `effort` too. Without
one, NurelCode picks it from the task's test tier, 3D work and brief ("design", "investigate",
"fix typo"), and the assignment says which and why. An effort you set for the agent with
`nurelcode effort set` is yours and always wins over a profile.

For large or unclear work main can start a plan task (`kind: "plan"`, deep): its coder reads and
investigates but cannot edit, commit or submit, and its final reply is the plan, kept in
`.nurel/team/plans/`. The task then ends (shown as "plan delivered") and main starts focused
tasks with `continue_from` the plan task; each receives the whole plan in its assignment.

When a `[Team watch]` note says a coder makes no progress, loops or burns its budget, it also
says how to escalate: a higher effort for its next requests (`workflow_task_budget effort`;
some model families reread their cached prompt once when effort changes, so it changes on
escalation only), a coder on a deeper model, or a split. Healthy work hears nothing.

Explicit reviewer settings and custom profile effort take priority. A Connect role recommendation
comes next, followed by tuning and tier defaults (T0–T1 focused, T2 standard, T3 deep).
Testing requirements stay in force at every effort level. Each finished task's model, effort, profile, tier,
time, tokens and review rounds are kept; `nurelcode team stats` shows effectiveness by model and
profile, and main's capability card (one line per team model: thinking, effort levels, measured
speed, context and strengths, fixed for the session) adds a model's record once it has finished
5 tasks of a profile. Change the profiles with `nurelcode team set --task-profile
focused=effort:medium,budget:0.5`; they apply to every project, so only you change them.

### What the coordinator can do with agents

The coordinator (and chat agents) can check agents and propose changes, but only you
apply them:

- `workflow_agents_status` reports each agent's health as its server sees it: whether
  the server answers, whether it lists the model, and for Ollama whether the model is
  loaded right now. Cloud providers are not contacted. An Ollama model that is not loaded
  is not missing: Ollama unloads idle models, and the harness loads one automatically when
  a review or coder task is about to use it (no prompt, nothing generated).
- `workflow_agent_propose` proposes adding an agent on a configured local model, moving
  one to another model, changing its role, turning it on or off, changing its description,
  or removing it. The change is checked exactly as it would be applied (slots, roles, a
  launch config that builds); cloud models are refused, since they are your choice; at most
  five proposals wait at once.
- Pending proposals appear at the top of **Manage agents** (*Proposals from nurel*) with
  the reason given, and the sidebar says how many wait. Approving re-checks the change
  against the agents as they are then and applies it for the next launch; rejecting keeps
  everything as it is. The coordinator sees your decision in `workflow_agents_status`.

The coordinator is told not to change models on the inference servers (for example with
`ollama`) or edit the registry itself.

Icons and colors come from `appearance` in the registry, per agent name (`nurel` for
main). Set them in **Manage agents** (Icon & color; also on the Main row) or with
`nurelcode agent update NAME --icon ★ --color accent`; they apply without a restart. A
color is a theme color (primary, secondary, accent, success, warning, error, info) or
`#rrggbb`; an icon is one or two single-width characters. Without one, each role has a
default: ● main, ◆ chat agent, ⚒ coder, ◎ reviewer, ◇ helper.


`/agents` opens **Manage agents**. It
lists each configured specialist with its role, model, slot and description, and
can change an agent's model (choosing from the models this registry already
describes), edit its description, enable or disable it, remove it, or add a new
specialist on an existing model. Changes are written to the shared registry and
show at once in Mission control, the sidebar and the home screen, as do changes
another session or `nurelcode agent` makes, and they take effect while NurelCode
runs, without a restart. A coding team's coders and reviewers start each task and
review on their agent as saved, so a change to one applies from its next task or
review (a running one keeps its own). Main's and a chat agent's next message runs
on a model they moved to when the runtime already has that model. Everything else
(agents added, turned on or off, removed or given another role, and models the
runtime lacks) applies when the runtime reloads its configuration from the
registry, in the same process, once no turn of main, a chat agent, a helper or a
council member and no merge runs; coding tasks and reviews go on across it, and the
chat keeps its session, its draft and its pasted images. Until then each card says
when ("starts when Main's turn ends"). A task record that cannot be read holds the
reload only while a merge or its gate runs that may be that task's; the views then
say "Agent changes wait:" with the record and the command that sets it aside. The Main row (and `e` on main's card or
details) changes main's model the same way, from the same picker, as `nurelcode
model select` does: "Main now runs on X from its next message". `/models` (and its key)
opens that same picker for main, and so do the runtime's keys that cycle recent and
favourite models: a pick there is main's model in every chat; a chat agent's model
changes in the agent manager. In the terminal UI every turn of main and of a chat agent
runs on that agent's saved model, whatever model the chat kept (a resumed session's
last one, or one from before main changed), so no turn is left on the old model or
refused for its model. The runtime's prompt line can still name a chat's former model
until that chat is opened again after its next message; NurelCode's sidebar and status
name the model that runs. Without the terminal UI (`nurelcode run -- run --model X`,
`serve` and its API clients), a message that names a model main may run on (main's,
an offered model, another agent's or a council member's, in a coding team a
coordinator lane) runs on it for that message without changing main; any other model
runs on main's. A headless fallback prints the requested and selected models on
standard error. When comparing runs with `--record`, verify the model in each
`record.json` entry under `outcome.replies`. In a coding team a turn whose lane a retained task or a worker holds
runs on main's lane.
`/restart` still starts
NurelCode again on the same session; an agent's own restart (`r`) stops its turn alone.
The same changes are available as `nurelcode agent update NAME --model`,
`--description`, and `activate`/`deactivate`.
Disabled roles without a model are listed as unconfigured. Choose a model before
enabling one; the picker offers models compatible with that role, including
vision and image generators. If another command changes the same agent while a
dialog is open, reopen the manager before saving so that edit is preserved.

Moving a background agent or coder onto a llama.cpp server with recorded slots
picks the slot for you. The picker shows that model once, with each slot's holder
(`slots: 0 main session, 1 code-review, 2 free`). The agent keeps its current slot
when it is still free, otherwise takes the lowest free one, reusing an alias
already pinned there or creating `ALIAS-slot-N`. A coder can share another
coder's slot (the team scheduler takes turns); a full server is refused with each
slot's holder named. Enabling an agent whose slot was handed out while it was off
moves it the same way. `agent update NAME --model` and `activate` behave alike.

`nurelcode model offer PROVIDER/ALIAS` makes a configured model one that main (`/models`)
and single messages can switch to while NurelCode runs, without making it an agent or
changing the selected main model.
An offered model is emitted with its context, output, slot, generation policy and
effort profile, and its context is discovered at launch like an active model, so
switching to it keeps compaction and generation controls correct. Coding-team
sessions allow offered models on dedicated coordinator lanes; worker slots and
unpinned worker servers remain reserved. Retained tasks keep their frozen models.
`model withdraw` removes it from that list again.

### Ollama coding sessions

Normal launches use Ollama's advertised capabilities. A scripted Main run can
load a cold model without a prompt to read its allocated context. Idle helpers
stay unloaded. Run `nurelcode doctor --probe` for a real streaming and tool test.
When Main uses Ollama, background title and summary generation are disabled.

For short routine requests without a coding team, Main prefers an advertised
low effort or, on a binary thinking model, none. More complex requests keep
the model default. A nonzero shell exit after an edit restores that default
for the rest of the turn. Explicit settings and tuning take precedence. Use
`nurelcode effort set main high` if supported, or `nurelcode effort reset main`
to return to automatic selection. Verify the resulting changes against the
project's acceptance criteria, including boundary cases absent from its tests.

### Native image input

Normal launches read llama.cpp's `/props` modalities and Ollama's `/api/show`
capabilities for the main model, enabled agents and offered local models. These
metadata checks do not generate or load models. Detected capability is saved in
`model.visionDetected`; it never changes the explicit `model.vision` setting.
`doctor` reports fresh evidence without saving it. `available: null` means unknown.

```sh
nurelcode doctor
nurelcode model vision lan/glm          # show the setting and last launch's detection
nurelcode model vision lan/glm on       # enable direct image input
nurelcode model vision lan/glm off
nurelcode model vision -h
```

The explicit switch updates all aliases of that upstream ID on the same endpoint,
including coder and reviewer slots. Different router paths, models, provider kinds
or credential environment variables remain independent. This is also a manual
capability setting for providers without detection metadata. Turning image input
off refuses an enabled vision helper that depends on it; deactivate that helper
first. Retained coding tasks keep their frozen configuration.

Restart to apply a change and use a new session when changing image mode. An old
image-bearing conversation can render differently under the new mode and lose
prefix-cache reuse. With image input on, the native runtime sends images directly;
text-only models keep the attachment-description path. Image generation and video
input are separate capabilities.

### Thinking effort

In the TUI, `/effort` opens a selector: choose **Main · nurel** or a specialist,
then pick its supported effort level or **Default**. The prompt status line,
sidebar and agent details display effort. This is a local control; it does not
send a slash-command prompt to the model. Persistent effort settings are shared
by launches using the same registry.

```sh
nurelcode effort show                 # settings and supported levels for each role
nurelcode effort set main high
nurelcode effort reset code-review
nurelcode effort reset main           # restore configured model/server behavior
nurelcode effort verify main          # template or Ollama level check; no inference or KV use
nurelcode effort set -h
```

Main and specialists are independent even when they share a model or endpoint.
Settings are stored under `effort` in `.nurel/workflow.json` (`nurel` is the main
role). A plugin rereads these settings before every native model request, so
CLI and UI changes apply without restarting an already updated harness. Both
foreground task agents and background agents receive their own setting on their
next turn. Text/vision specialists also reload effort before each call. A response
already streaming keeps its original effort. Restart once after installing this
feature so the plugins and `/effort` command are loaded.

[GLM-5.3-Flash](https://huggingface.co/zai-org/GLM-5.3-Flash) accepts `low`, `high`
and `max`. Its model default is `max`; your server may override that default.
`medium`, `off`, and invented levels are rejected rather than silently falling
back to max. Default sends no extra effort parameter and preserves your model
body/server defaults, unless the model's profile recommends a level (`recommended`,
which a Nurel Connect gateway's `caps.reasoning.defaultEffort` sets): then Default
asks for that level, and `effort show` says `default (asks for high)`. A level you
set with `effort set` always wins. Explicit settings on llama.cpp send both `reasoning_effort`
and `chat_template_kwargs.reasoning_effort`, retaining other template options.
This supports servers that only forward explicit template kwargs as well as newer
servers that forward the top-level field. `effort verify` checks the installed
template at low/high/max through `/apply-template`; it detects a template that
ignores the control. The inference server still needs the correct GLM template.

DeepSeek V4 on llama.cpp is built in too. Its template thinks when llama.cpp
passes its default `enable_thinking`, turns thinking off with `thinking: false`, and
treats only `reasoning_effort: "max"` specially (an instruction placed before the
system prompt), so its levels are `off`, `high` (the default) and `max`, sent as:

```json
"effort": { "levels": ["off", "high", "max"], "default": "high", "transport": "llama.cpp",
  "prefixChanges": true, "kwargs": {
    "off": { "thinking": false, "enable_thinking": false },
    "high": { "thinking": true, "enable_thinking": true },
    "max": { "thinking": true, "enable_thinking": true, "reasoning_effort": "max" } } }
```

Every level sets thinking itself, so a model body that turns thinking off still
thinks at `high` or `max`; **Default** keeps the body's setting. A hand-written
profile for GLM-5.3 or DeepSeek V4 keeps the cached-prompt warning unless it sets
`prefixChanges: false`.

Ollama models get the thinking levels Ollama itself advertises in `/api/show`
(Ollama 0.32 and later list them per model). A launch records them as the model's
`effort` the first time it sees them, so `/effort` offers them; muse-glimmer, for
example, lists `none`, `low`, `medium`, `high` (its default) and `max`, sent as
`reasoning_effort` (`none` turns thinking off). Recorded levels (marked
`"source": "ollama"`) follow Ollama's list when it changes, and are removed when a
successful check shows the model no longer lists any; a hand-written profile
is never replaced, and nothing is recorded for an alias edited to another server or
model while the launch was checking. `effort verify` checks an Ollama model's levels
against that list, without generating.

The **Main** row in `/effort` names its model. After `/models` switches main
to another model, it describes the model the session last used or asked for, so
send a message on the new model before changing its effort.

Other open-weight models show only **Default** in `/effort` until their model
entry declares the levels its chat template reads, the same way. A level normally
sends `reasoning_effort`; on llama.cpp, `effort.kwargs` can instead map a level to
the exact template variables. A profile in the registry replaces a built-in one.

gpt-oss reads `reasoning_effort` `low`/`medium`/`high` directly; Qwen3 reads
`enable_thinking` (map `off` to `{ "enable_thinking": false }`). `effort verify`
renders the conversation with no effort and with each level through
`/apply-template` (no inference, no slot use) and fails for any level other than
the declared default that leaves the prompt unchanged, so a level the template
ignores never appears to work.

The [GLM template](https://huggingface.co/zai-org/GLM-5.3-Flash/blob/main/chat_template.jinja)
renders effort at the beginning of the prompt. Changing it mid-conversation can
invalidate the cached prefix and cause a full reread of a long history. Set it
before long sessions when possible. No prior harness messages are edited, and
effort does not change context, output caps, pruning, slots or sampling parameters.

Other models require declared support instead of guessing which levels they
accept. Add an `effort` profile to that model entry after checking its backend:

```json
"effort": {
  "levels": ["low", "medium", "high"],
  "default": "medium",
  "transport": "openai",
  "prefixChanges": false
}
```

Transports are `llama.cpp` (top-level plus template kwargs), `openai` (top-level
`reasoning_effort`, including Ollama's compatible API), or `openrouter`
(`reasoning.effort`). GLM-5.3 profiles are inferred from their upstream model IDs.
Unknown aliases need an explicit profile; image generators have no effort setting.
For Ollama, check each model's `/api/show` metadata and installed API version;
Boolean thinking controls are different from named effort levels. Adding a profile
requires restarting; changing a role's effort does not. After replacing a model,
use `effort show` and reset or choose a supported level for the replacement.

### Nurel Connect: what NurelCode reads from a gateway

A Nurel Connect gateway's connect document (connect v1) describes each model it
offers. NurelCode reads these fields per offer, and a value the user set in the
registry still wins over them:

| Field | Type | What NurelCode does with it |
| --- | --- | --- |
| `context.window` | integer | The model's context for one request on one real backend (llama.cpp's per-slot `n_ctx`, SGLang's `context_length` or its KV pool where that is smaller, Radiance's `n_ctx`). Every request may generate what this leaves after its prompt. |
| `context.max_output` | integer | The most one reply may generate; requests ask for no more. |
| `caps.reasoning.default` | boolean | `true`: a thinking model (an SGLang offer sets it from its `reasoning_parser`). It gets its role's thinking cap where its server takes one and keeps its earlier reasoning. |
| `caps.reasoning.efforts` | array of level names | The model's `/effort` levels (`low`, `medium`, `high`, `max`, ...). Earlier gateways' `caps.reasoning.levels` still works. |
| `caps.reasoning.defaultEffort` | string, one of `efforts` | The level NurelCode asks for while the user has set none for the agent (`nurelcode effort set` wins). A value that is not one of `efforts` is ignored. |
| `strengths` or `caps.strengths` | array of tags | Up to eight distinct lowercase tags for routing and the capability card. Local marks take priority. |
| `caps.tools`, `caps.vision` | boolean | Whether the model takes tool calls and images. |
| `caps.context.continuity` | object, such as `{ "mode": "server-compression", "version": 1 }` | An earlier proposal, before the thinking view: NurelCode keeps it on the model (`gateway.continuity`), notes a change, and reports it beside the model's context strategy in `nurelcode generation show`. |
| `thinking` (in `GET /nurel/v1/connect?view=thinking`) | object | The offer's thinking policy: the modes this key may select (`extend` only where the gateway's live gates passed), the mode a request without one gets, the scopes, the `ceilings` and `defaults` (budget, folds, wall clock, answer reserve) and how often progress comments come. Kept as `gateway.thinking`; a role carries the policy of the offer serving it. Absent means off. Its `proposal_default_effort` is a proposal and is not read. |

For example, Qwen3.8-27B, which scores 8 of 8 at high or max effort and 4 of 8 at
its server's default of medium, is published as:

```json
{ "alias": "pennyroyal", "context": { "window": 524288, "max_output": 524288 },
  "caps": { "tools": true, "vision": true,
    "reasoning": { "default": true, "efforts": ["low", "medium", "high", "max"], "defaultEffort": "high" } } }
```

NurelCode reads the name `defaultEffort` in one place (`DEFAULT_EFFORT_CAP` in
`src/nurel-connect.js`), and `continuity` likewise (`CONTINUITY_CAP`). A change the
gateway makes to these fields reaches the registry with its next document (model
sync), and new tasks use it at once; sessions already running pick it up after a
restart.

**Thinking continuity.** NurelCode's compaction works between turns and shrinks
the history; a gateway's thinking continuity works inside one reply. In `extend`
mode one reply can think far past one context window: at a fold point the gateway
ends that engine request and goes on from a verbatim-first memory of the reasoning
so far, and NurelCode sees one reply whose reasoning holds a marker line and the
memory at each fold. Both stay on. NurelCode integrates the inference team's
contract (report v2) as follows:

- **Every gateway request asks for the report.** It sends `X-Nurel-Thinking: v=2`,
  with no mode, so the operator's mode runs, an operator's extend trial included,
  and every reply carries `usage.nurel_thinking`. NurelCode never sends a native
  thinking field (`thinking_budget_tokens`, `thinking_token_budget`,
  `custom_params.thinking_budget` and the like) to a gateway model: with one the
  gateway would stand aside. The thinking cap is the gateway's.
- **Extend only where the user turns it on for a role** (or the operator's default
  runs it). `nurelcode generation set coder-1 --thinking-gateway coder=extend` (the
  same as `--role coder --thinking-gateway extend`) makes that role's own requests
  send `v=2; mode=extend; budget=T; scope=answer`, plus `wall=S` with
  `--thinking-wall S`. T is the role's thinking cap, the watchdog's limit; for a
  role whose thinking is left to the server (`--thinking server`) it is the offer's
  ceiling. `guard`, `observe` and `off` are settable too. Extend and guard are sent
  only where the offer's thinking view lists them; `generation show` says what
  each role sends, or why not.
- **Context.** In extend, `completion_tokens` counts every token the reply thought
  and can pass the window. The runtime's SDK reads `prompt_tokens`,
  `completion_tokens` and their cached and reasoning details, and compacts on their
  sum. So for a reply whose header says `extend`, NurelCode hands the runtime the
  tokens it leaves in the conversation: the last segment's prompt, generated
  tokens, cache hits and reasoning (adding up to `context_tokens`) when later
  requests carry its reasoning, otherwise the first prompt and the answer. Each
  detail stays within its count. The status line, the context bar, the cut-off
  reading and the prune follow the same counts. A reply that thought 37k tokens
  over two folds in a 32K window, with 14,564 tokens of context, is no longer
  compacted. Observe, guard and plain replies reach the runtime as the gateway
  counted them.
- **Cost.** The runtime keeps and prices such a reply by those projected counts.
  On a model the runtime prices (a gateway provider can inherit built-in pricing,
  such as a provider named `openai` serving `gpt-4o`), the per-message cost it
  shows for an extend reply is that of the context-resident tokens, not of what
  the gateway generated. What the gateway generated (`completion_tokens`, the
  reasoning generated and carried, the whole report) stays in NurelCode's timing
  log, which `generation show`, the speed figures and task outcomes read.
- **Replay.** Where earlier reasoning goes back to the model, a folded reply sends
  only its canonical suffix, everything after its last fold marker; the stored
  reply keeps all of it for display, and the bytes stay the same request after
  request. NurelCode's own trimming takes a reply's reasoning whole.
- **Watchdog.** When the response header says `extend`, the thinking watchdog
  defers to the gateway's budget and wall clock from `X-Nurel-Thinking-Contract`,
  and stops the reply only when no byte arrives for `max(3 × progress_s, 180)`
  seconds, the elapsed time passes `wall + 60` seconds, or the reasoning passes
  `budget + answer + 4096` tokens. A gateway's request bound adds its offers'
  longest wall clock. The repetition guard and the watchdog read reasoning without
  each fold's memory.
- **Failures.** A `thinking_*` error inside the stream is a failed reply: nothing of
  it counts as an answer, and the turn waits for the model and goes on, as after
  any other gateway outage.
- **Recording.** Each request's timing-log line keeps the mode header, what
  `X-Nurel-Thinking-Contract` granted (`requested=` where it fell back), report v2
  (mode, scope, folds, segments with their cache hits, reasoning generated and
  carried, excised tokens, budget and budget used, answer reserve, stop reason,
  finish, context tokens, action and reason; unknown fields and newer versions are
  kept) and the fold and end comments. `nurelcode generation show` sums them per
  model in its `context` section, with the comparison the report is for:
  compactions and watchdog stops per request in sessions with extend replies
  against the others, and coding-task success with and without them. Tune mode's
  evidence (`continuity.md`) has the same.

### Correlating team reviews

Each team review uses its opaque `reviewID` across generations. For Connect, the
model timing record includes a `gateway.parent` for each generation, the number
of physical attempts, and up to eight recent attempts. `gateway.truncated` means
the snapshot omits earlier attempts. The separate
`.nurel/timing-log/YYYY-MM-DD.attempts.jsonl` records each review attempt as
metadata only. It uses a separate 32 MiB daily limit and the same 90-day cleanup.
Its `ms` measures dispatch through response headers or transport failure.
Stream usage belongs to the completed attempt. Previous attempts can have
unknown usage. The missing counts stay unknown.

On a restarted stream, `attemptOffsetMs` measures the delay from the original
dispatch to the final attempt. Add it to `firstByteMs` or `firstOutputMs` to
compare with `firstVisibleMs` and `firstToolMs`, which already include that delay.
The timing report includes the delay in time to first output. The throughput
calculation uses only the final output span. A tool delta alone cannot establish
when a useful action succeeded.

For a comparison join by `reviewID` and `parent`, order by `number` and require
one unique row for every attempt through `gateway.count`. Writes are best effort.
Exclude incomplete records, mismatched ID echoes, fallback or unverified deployment
identity. Confirm the mounted checkpoint, revision, engine and template with the
operator separately. These records do not enter model messages or authorize retries.

### Add an agent by endpoint

Use the actual model ID advertised by the inference server. Root URLs are expanded
to `/v1` (or `/api/v1` for OpenRouter); a supplied custom API path is preserved.
The role declares the required capability; `doctor --probe` verifies it against
the server before launch.

```sh
nurelcode agent add reviewer --url http://HOST:11434 --provider-kind ollama \
  --model qwen3.8:27b-mlx --reasoning \
  --description 'Review code changes for bugs and regressions'

nurelcode agent add reader --url http://HOST:11434 --provider-kind ollama \
  --model qwen3.8:27b-mlx --kind vision

nurelcode agent add gpu-review --url http://HOST:8081/v1 \
  --provider-kind openai-compatible --context-source llama.cpp --model SERVER_MODEL_ID

nurelcode agent add cloud-review --url https://openrouter.ai/api/v1 \
  --provider-kind openrouter --model VENDOR/MODEL --api-key-env OPENROUTER_API_KEY
```

Each URL import creates an independent provider named after the agent, with the
model alias `model`. Use `--provider NAME` to choose another provider ID. For
local chat servers, new aliases use server-controlled output and a provisional
32768 context. Ollama context is read from its loaded model; for llama.cpp, enable
discovery with `--context-source llama.cpp`. Generic compatible servers use
the configured context; set `--context TOKENS` to the actual allocation.
`--reasoning` enables `reasoning_content` replay for
thinking templates that require it. OpenRouter defaults to the environment key
`OPENROUTER_API_KEY`; keys are never accepted inline in URLs.

Use `--kind text` for a tool-free text specialist, `--kind vision` for image input,
or `--kind image --provider-kind openai-images` for an image-generation endpoint. An image
or vision helper backs the [image or vision plugin](#image-vision-video-and-image-to-3d-models):
on a model already set up, add it with `nurelcode plugin add image|vision --model
PROVIDER/ALIAS`, the same function `/plugins` and Manage agents use.
`--disabled` adds a definition without activating it. Reuse a configured model
without a new endpoint with `agent add NAME --model PROVIDER/ALIAS`.

To use another configured model for the coordinator:

```sh
nurelcode model select gpu-review/model
nurelcode agent select nurel
```

This changes the main model, while `agent select` changes the role that opens in
the UI. A server's model path or tag belongs in `--model` only if that is its
advertised API ID. Local GGUF/MLX paths are not launched by this harness.

### Add an agent by definition path

```sh
nurelcode agent add file-review --path packages/workflow/agents/reviewer.example.json
```

The [example](agents/reviewer.example.json) includes an Ollama provider, model
alias, role, and `promptFile`. Prompt paths in the file resolve relative to that
definition, so imports work from other folders. `--prompt-file FILE` resolves
relative to your current folder. The definition is copied into the private
registry; changes to the source file do not hot-reload existing sessions.

A minimal definition can reference a model already in the registry:

```json
{
  "kind": "agent",
  "model": "ollama/review",
  "description": "Inspect changes for bugs",
  "promptFile": "review.md",
  "steps": 32
}
```

Duplicate agent/provider names and invalid model references fail without saving
partial configuration. Built-in agent names are reserved. Restart sessions after
persistent additions, activation changes, or selection changes.

See [DISTRIBUTED.md](DISTRIBUTED.md) for GPU placement, replicas, model scheduling,
and the proposed remote worker interface.

### Three slots: main, adversarial review and project checks

The existing native background tools support more than two slots. A useful layout
is main `0`, `code-review` `1`, and `project-check` `2`, all using the same loaded
model. Configure each role separately with the server's actual slot count. From
the harness checkout, replace `PROVIDER/ALIAS` with your current main alias:

```sh
nurelcode slots configure --agent code-review --slots 3 --agent-slot 1
nurelcode agent add project-check --model PROVIDER/ALIAS \
  --prompt-file packages/workflow/prompts/project-check.txt \
  --description 'Check requirements, task progress and verification evidence'
nurelcode slots configure --agent project-check --slots 3 --agent-slot 2
nurelcode doctor
nurelcode agents
```

`agent add` is only needed once. Restart nurelcode in your project after changing
the registry. Context remains automatic when the main alias uses `contextMode:
"auto"`; each pinned role discovers its own allocation. Output remains controlled
by the server. Auxiliary title/summary inference is disabled and normal startup
avoids inference probes that would replace cached conversation prefixes.

The coordinator is instructed to start useful independent checks before waiting,
continue independent work, collect findings, and reconcile its task list before
completion. `project-check` automatically receives the current parent-session
todos at dispatch: at most 50 entries and 200 characters per description, with
truncation explicitly reported. Requirements, revision, scope and test evidence
still need to be supplied by the coordinator. Both specialists are read-only;
they cannot run tests or update the parent's checkboxes. The coordinator evaluates
their proposed changes and uses `todowrite` to apply them.

The supplied project-check prompt is an adversarial acceptance review. It
challenges completion claims, assumptions, stale tasks, scope drift and tests
that do not demonstrate the requested behavior. It returns READY, NOT READY or
UNVERIFIED, with up to three evidence-backed challenges and targeted follow-up
checks. Missing tests are coverage concerns, not automatic proof of a defect;
the checker must not invent requirements or objections. Code-review focuses on
implementation defects while project-check challenges whether the milestone
actually meets the user's goal. They use separate conversations on the same
main model; different roles do not guarantee independent model judgments.

Try this in the UI:

> Review this milestone against its requirements. Start code-review and
> project-check in the background, continue independent work, collect both
> results and reconcile the checkbox list before finishing.

The sidebar and Mission control show both roles, slot assignments and child activity.
Use the child-session navigation to inspect their work. Scheduling remains
model-guided; no automatic monitoring/continuation loop is added. Session todos
are still session-scoped, without durable project-wide task IDs or proof-based
completion enforcement. Snapshot access failures are reported to the checker
rather than silently treated as an empty task list. Re-audit after relevant
changes, not repeatedly against an unchanged revision.

Reusable prompts are in `prompts/adversarial-review.txt` and
`prompts/project-check.txt`. Agent prompt files are copied into the registry when
added; editing the source file does not hot-reload an already configured prompt.

### Use the main GLM server's second slot for review

For the existing server with **two fixed 524288-token slots**, keep one GLM
weight allocation and use separate native sessions. From an initialized registry:

```sh
nurelcode slots configure --agent code-review
nurelcode slots configure -h
nurelcode doctor
nurelcode agents
# Restart, from the project to review:
nurelcode
```

This moves `code-review` onto a new alias of the current main model, with the
same upstream ID, endpoint, per-slot context and output policy. The coordinator
sends `id_slot: 0`; the reviewer sends `id_slot: 1`. Both send `cache_prompt: true`.
The previous Ollama alias stays available. Slot configuration preserves the
review prompt and read-only permissions. It disables tool-output pruning,
selects nurel and enables background tools. Auxiliary title/summary generation
is disabled for pinned models so it cannot replace the main slot's cached conversation.

Ask the coordinator: **"Start a background code-review of the changed auth
files, continue the independent tests, then collect its findings."** It can call:

| Tool | Behavior |
| --- | --- |
| `workflow_agent_start` | Accepts `agent` and a prompt with file paths; starts a native read-only child and returns its `task_id` immediately |
| `workflow_agent_result` | Accepts `task_id`; waits for the final findings by default, returning early with the agent still running when the user sends a message or after 120 s; `wait: false` checks once |
| `workflow_agent_cancel` | Accepts `task_id`; aborts an unneeded child session |

The parent can continue while the reviewer reads and reasons. The runtime holds a
message the user sends during main's turn until main's current step ends, and a
foreground `task` call is one step lasting the child's whole run, so main's `task`
tool refuses an agent set up for background work and names `workflow_agent_start`
instead. Background tools reuse the runtime's native sessions and
read/search tool loop; the child is linked to its parent, and its transcript
remains inspectable in the UI. No second agent engine or remote filesystem
worker is introduced. The sidebar and Mission control show assigned slots and child
activity. Collect findings before finishing, and avoid changing reviewed files
until review completes; these sessions share the same workspace.

One background job per destination/slot is admitted in this harness process.
Duplicate starts are rejected, and a foreground `task` for an agent that is
running in the background is refused rather than interleaved on its slot.
When an agent reaches its step limit, runtime 1.4.3 appends its step-limit notice
as an assistant message. A server that continues a trailing assistant message as a
prefill, as llama.cpp does, returns the notice itself instead of an answer, so
nurelcode sends that notice as a user message: only the last message changes, and
the earlier history still matches the cached prompt. A background reply that is
only the echoed notice is treated as no answer.
A child that stops without a final answer (its output limit reached, an empty
stop, or narration before another tool call) is asked once, in the same child
session, to write up the evidence it already gathered; that request withdraws its
tools so it cannot explore again, and re-reads the child's prompt once. A write-up
cut off at the output limit is returned marked as truncated. A second stop without
an answer, a provider error or a cancellation is an explicit error naming the child
session, and the task is not repeated automatically. Interrupting the coordinator while it collects a result
stops the wait but leaves the child running; collect or cancel it later. A job
holds its slot until its prompt settles or the runtime reports the child session idle;
a timeout, a cancellation or an abort acknowledgement alone never releases it. The provider timeout bounds a job;
cancel it if no longer needed. A job runs only while its runtime process stays
open. After a restart, `workflow_agent_result` with an earlier `task_id` reads the
stored child session of this coordinator: finished findings are returned with
`recovered: true` and the review is not run again. A review whose process is gone
resumes in its own child session, keeping the evidence it gathered, and is then
collected like any job (`resumed: true`). It keeps its original prompt, including
the task and goal snapshots taken when it started, and is told that files may have
changed since, so it reuses evidence that is still current and re-reads what it
cites. A process is known to be gone when
the runtime stored an abort on the review's last step (as a process exit does), or
when the review stopped at its output limit (it is then only asked to write up its
findings, with its tools withdrawn). It is also known to be gone when the
nurelcode process recorded as running the review has exited. nurelcode records
that process in `.nurel/background/<task_id>.json` and changes the record only
under a per-task lock, so two processes never resume the same review. A review
still recorded to a live process is refused with that process's ID. A review that
ended on purpose (done, cancelled, timed out or without an answer) keeps its
record, marked ended, and is never resumed; a finished one is returned as stored.
A recorded provider failure is reported. An unfinished review with no record (started
before this version) is reported with its partial transcript, never resumed or
repeated, because the runtime keeps session status per process and this process
cannot tell whether it is still running elsewhere. This process also cannot stop
another process's review, so cancelling one is refused.

On each new coordinator user message, including after a restart, nurelcode scans
that parent's stored background-tool calls and adds a frozen reminder for the
newest eight uncollected reviews. Finished reviews still need their findings
collected; successfully collected, cancelled, timed-out, answerless and
definitively failed reviews are excluded, as are deleted child sessions.
Uncertain ownership, interrupted waits and transient read errors remain
actionable; a cancelled collection wait does not imply the reviewer stopped.
Failures already reported by this process do not nag again here. After a
restart, an interrupted child can become collectable again under the resume
safety checks; a stored provider failure remains terminal.
The reminder is saved with that user message and stays unchanged through tool
turns and later replay. Specialist prompts receive no reminder, and the reminder
does not start or resume work itself: the coordinator decides whether to collect
with `workflow_agent_result` or cancel work according to your current request.

History reads use pages of 50, including starts before a compaction summary,
with a one-second deadline and a maximum of 100 pages. If a read fails or those
bounds prevent a complete check, the saved note explicitly says the check was
incomplete; it never claims there are no outstanding reviews. This is a bounded
reminder, not a replacement task ledger or a guarantee of model compliance.

Slot pinning routes requests; it does not reserve a slot exclusively across
machines or nurelcode processes. Another process pinned to slot 0 can replace
the main prefix cache. Each launch adds one lease file per pinned slot under
`~/.local/state/nurelcode/slot-leases/<server>-slot-<n>/<pid>.json` (under
`XDG_STATE_HOME` when it names an absolute folder), never touching another launcher's file, and shows a warning in
the terminal UI for every other live nurelcode process on this machine using that
slot; leases of exited processes are removed. Each launcher publishes its lease
before checking others, so simultaneous launches that keep their leases cannot
all miss the conflict. These warnings are advisory; unavailable lease storage
does not block launch. Saving the registry rejects a background agent on the
main slot (or unpinned on the main server) and two background agents sharing one
slot, judged by server URL and slot rather than provider name; an existing registry with such a layout still loads, warns at launch and
can be repaired with `slots configure` or by disabling the agent. A foreground
`task` started in the same tool batch as a background start for that agent is
not detected. A busy pinned slot queues another request even when a
different slot is free. Both contexts stay **524288 each**, rather than combining
into a 1M-token conversation. GPU compute is shared, so throughput gains need
measurement with the real workload.

Normal pinned launches check inventory and the `/slots` layout without random
inference. A changed slot count or insufficient configured manual capacity
stops launch. `doctor --probe` explicitly runs chat/tool checks. It probes the
main model's shared weights through another slot, preferring one no agent uses,
so the coordinator's cached prefix survives; specialist slots may be replaced. `--skip-checks` bypasses these protections. Use custom IDs with
`--slots N --main-slot ID --agent-slot ID` only after changing the server layout.
The command does not start or reconfigure llama.cpp.

The new coordinator instructions change its system prompt once. Start a new
session after restarting, or expect a full prompt read when resuming an older
long session. Subsequent turns keep the configured instructions stable; live
agent status is rendered in the UI rather than inserted into the system prompt.

To return review inference to its retained Ollama destination:

```sh
nurelcode agent update code-review --model code-review/model
# Substitute the actual old alias shown in your registry if it differs.
```

Background delegation remains available on the new destination. For a full
opt-out, set that specialist's `background` to `false` in the private registry,
or use `deactivate`/`agent remove`, then restart. Agent definition files may set
`background: true` for other native specialists.

### Update, disable, or remove an agent

```sh
# Switch to an existing configured provider/model alias.
nurelcode agent update code-review --model ollama/review

# Change the upstream model ID/tag on its current inference server.
nurelcode agent update code-review --model-id YOUR_NEW_MODEL:TAG

# Move an existing agent to another server and model.
nurelcode agent update code-review --url http://OTHER_HOST:11434 \
  --provider-kind ollama --model YOUR_NEW_MODEL:TAG --reasoning

nurelcode deactivate code-review       # retain its definition
nurelcode activate code-review         # enable it again
nurelcode agent remove code-review     # delete its definition
```

Updates preserve the agent's role, prompt, step limit, and enabled/disabled state.
`--model` without a URL means a configured `provider/alias`; `--model-id` means
the server's actual advertised ID, including tags or paths. Raw-ID updates retain
the current model's declared capabilities and generation settings, clear cached
server output metadata, and refresh automatic context on the next launch.
Run `nurelcode doctor --probe` to check the replacement's actual capabilities.

When another agent or the main model shares an alias, a raw-ID update creates a
separate alias so their models do not change. A URL update creates a new provider;
use `--provider NAME` to choose its name. Use an already configured alias with
`--model PROVIDER/ALIAS` to reuse a destination. Incompatible model references and
unknown agent names fail before saving, including for disabled agents.

Removal returns the selected agent to `nurel` if needed. Provider/model entries
are retained because other agents or the coordinator may still use them. It does
not uninstall model weights or stop inference servers. The built-in `nurel`
coordinator cannot be removed with this command.

Turn budgets are configurable independently of the model's context capacity:

```sh
nurelcode agent update code-review --steps 32
nurelcode agent update project-check --steps 32
nurelcode agent add focused-review --model PROVIDER/ALIAS --steps 48
```

Native reviewers default to 32 model turns when no budget is defined. A turn is
a model request, which may contain multiple tool calls. The budget guards against
prolonged exploration and repeated calls; it does not change the per-slot context,
output-token policy or provider timeout. `--steps` accepts a positive integer and
can be combined with model/destination changes; imported JSON definitions can also
set `steps`. It preserves the agent's model, slot and activation when used alone.

Restart your session after updates or removal; running sessions keep their startup
configuration. No setup-script rerun is required for these command additions.

### Manage providers

Use `/providers` or click a provider name in Mission Control. Test connection asks for
the server's model list without generating anything. Edit address changes the URL
for all projects. Verify the address before confirming, since a keyed provider
will send its key there. A Nurel Connect gateway must identify itself with the
same gateway ID.

Disable keeps the provider and its models outside the active list. Enable restores
them. Remove deletes the definition and leaves separately stored keys alone.
Move any main, agent, helper or council choices to another provider first, including
project overrides. The manager backs up the registry before saving a change.

Older installations with Nurel Connect and the original example server layout
can show offline LAN and Ollama entries without ever having used those servers.
NurelCode puts untouched, unused examples under Disabled. You can restore them
from `/providers`.

### Background capacity on Nurel Connect

Run `nurelcode connect capacity` to inspect current suggestions. Add
`--provider NAME` to select a gateway. The report shows background starts,
queue and first-token timings, decode speed and cache usage. Historical
measurements can disappear after a gateway restart.

Team workers, reviewers and council members use this automatically. Main
keeps its existing priority. A zero parks the request before generation.
Mission Control shows how long the request has queued, the reason and
the number of suggested starts left. A gateway wait means the gateway
suggests zero starts or reports a queue or a busy model. A local wait means
NurelCode is spacing large prompts or has used the suggested starts.
The scheduler refreshes every five seconds while work is waiting. Task deadlines still apply. If the gateway
omits capacity or the check fails, ordinary lane and lease limits still apply.

Each supervisor shares one snapshot per gateway and credential for five
seconds. Roles and aliases may use the same backend, so their starts are
never added together. Large prompts (estimated at 32,768 tokens or more)
are treated as cold when prompt-specific cache reuse is unknown. At most
one such prompt starts per snapshot, even if a small request started first.
If every capacity record supplies a stable physical `capacity.backend_id`,
each distinct ID gets its own allowance. Missing or mixed IDs keep one shared
allowance. Independent supervisors rely on the gateway for final admission.

### Creative coding with Nurel Connect

Open `/connect` and choose a creative coder when the gateway offers
`@creative` with tool calling throughout its chain. Or run
`nurelcode connect URL --coders 1 --creatives 1 --reviewers 1`.
The three counts are independent. Use `--creatives 0` to turn creative
coders off. Reconnect to refresh the routes in an existing setup.

In `/agents`, choose **Add an agent → Creative** and pick the gateway's
`@creative` route. For an existing coder use **Change role → Creative**.
The agent keeps its name, worktree permissions and specialty settings. Mission
Control labels the card Creative. Choose **Change role → Coder** and the
gateway's `@coder` route to switch back. Model choices apply to this project.
For a gateway without @coder, use **Change model** to select a coding model.

Main assigns UI, frontend, visual design and animation work by title, paths
and specialties. The local marks on a role take precedence, followed by marks
on the serving alias, the gateway's strength tags and the creative defaults.
Use `nurelcode model strengths PROVIDER/ALIAS --show` to see the effective
tags. A strength never grants image input, tool calling or file access.

With the browser plugin and a trusted local serve command, the creative coder
can commit a draft and use `workflow_task_test` with `preview` to inspect
phone and desktop sizes and capture up to eight frames. It can ask
`workflow_image_check` for feedback through a vision helper or a capable
gateway route such as `@vision`, refine the draft and capture it again.
A preview cannot satisfy the test gate. Main receives shot IDs and interface
notes for follow-up work after independent review and integration.

Managed previews and reviews sample the first twelve WebGL2 instanced draws
of each kind for undersized attribute buffers. Repair reported count mismatches
before judging the frame. Check movement separately with opposing inputs
and `expect.travel` using the camera basis at the start of each input.

When the same route, viewport and input sequence recur across four different
builds among the last eight previews, repeated diagnostic signals prompt the
coder to measure the problem. Main gets one progress notice per task review
round and can assign an independent reproduction on separate paths. The notice
keeps the coder running and leaves the normal approval process in place.

For a visual change, give each owner the same reference and include the
change and the parts to preserve in the task's Acceptance section. Use
`workflow_image_check` with ordered shot IDs in `ids` and the visible
requirements in `expect`. Keep a separate style reference in `compare`.
When two inputs share identical pixels the checker sees those bytes once
and receives the input order, including repeats.

Vary one condition at a time where practical. For example, move a shelter
and check where the ground stays dry. A change of lighting can legitimately
change the pixels of a product without changing its material. Use a scene
probe or test for measurements, then check the rendered result. Preserve
deliberate stylization. Recheck the integrated view after dependent changes
merge, and stop when required behavior and visual checks pass.

A new default council prefers a creative model for its inventor seat.
For an existing council, use `/council` to put a member on `@creative`.
Supply screenshot findings and frame evidence for visual critiques.

### Coding team: roles, profiles and limits

The team runtime starts when at least one coder is enabled: the coordinator then
gets task tools, and coders, reviewers and merges run as described in
[How a coding task flows](#how-a-coding-task-flows). Without a coder, native
read-only reviewers work as before.

A new request such as `create a working robot game` selects the build allowance.
Direct requests to implement, fix or refactor work also qualify. The first
line can describe a working result without naming a product category.
Use `/team build <request>` for ambiguous wording. Investigation is the fallback.
A clarification during a running task stays with the current request.

Default builds start with two slots per enabled coder, with a minimum of four.
Each task start, including an automatic follow-up, uses a slot. Each distinct
merge that changes the tree for a main criterion restores one. Tasks without
a goal link can restore up to the initial slot count in total. Failed attempts,
side work, duplicate commits and synthetic messages restore none. Check the
team panel for available slots and how many merges restored. When a slot opens,
a waiting follow-up can use it in the same batch. Concurrency limits still apply.

When general slots run out, the default policy can offer one repair per
main criterion in the active goal, up to the initial batch size. A repair
requires a changed candidate and a completed review that rejected it.
Main uses the listed `continue_from` and `serves` pair in `workflow_task_status`.
The repair carries the saved work forward and must pass review. It cannot
fund an unrelated task. On provisional goals, the first such rejection per
criterion counts as a handoff. Repeated failures still count toward a pause.
The request panel lists eligible criteria separately from free slots.

Investigations default to four starts. Setting a build limit or choosing explicit
build refill keeps a fixed budget. Replying `continue` or `keep going` can renew
a default build. With explicit refill use `/team more`. Existing batches retain
the policy they opened with.

Registry settings `team.investigationTaskLimit` and `team.buildTaskLimit` override
the defaults. `team.requestTaskRefill` takes `explicit` or `human-message` for
both modes or an object with separate `investigation` and `build` settings.
An active goal you set or confirm follows the goal's progress checks instead.
Provisional goals still use the request budget. A proposed replacement waits
for acceptance in `/goal` before the team switches to it.

With the coding team enabled, a first-message `/goal` binds automatic follow-up
to that main session. Keep it open. If main finishes a turn with the goal still
open, the keeper can prompt it after 30 quiet seconds. Without a confirmed
normal finish, or for provisional goals, it waits five quiet minutes. It checks
for running tasks, unanswered permissions and drafts before waking main. Main
can recover missing criteria, check merged behavior and address failing checks.
While another coder works, Main can also receive a single prompt for an unclaimed
task on an active signed milestone. Give that planned task its expected `paths`
and any prerequisite milestone IDs in `after`. The keeper checks for a separate
open main criterion, completed prerequisites, disjoint edit paths and a free
coder and model lane for 30 seconds. Main verifies ownership before starting work.
Two automatic turns without progress or a recorded blocker pause the keeper.
Reply in main to resume. Passing evidence is required to mark a criterion met.

Native agents have a role. `reviewer` (the default) is a read-only agent, as
before. `coder` is a coding agent that the team runtime runs in its own git
worktree and branch. Every agent is registry configuration: any provider, server
and slot, plus a profile the coordinator sees:

```sh
nurelcode agent update glm-coder --role coder --profile "TypeScript backend; tests first" \
  --paths "src/api/**" --paths "test/api/**" --bash "npm test*" --bash "git diff*"
nurelcode team set --worktree-setup 'if [ -f package-lock.json ]; then npm ci; elif [ -f package.json ]; then npm install; fi' --test "npm test" --artifact node_modules --artifact coverage
nurelcode team show
```

The setup runs in every new task worktree before the coder starts. In a new project
there is no `package.json` or lockfile yet, and plain `npm ci` fails there, so the
example only installs what exists. A failed setup stops that task; the coordinator is
told why, and the sidebar shows the reason under the coder.

Each task still gets its own branch and checkout, but a coder's next task starts from
its last cleaned one (kept at `.nurel/warm/CODER` after a merge): the checkout moves to
the new task's path, switches to its branch and base, and keeps only the cache paths
beyond the files Git tracks. Before the coder starts, NurelCode proves the index and
every tracked file equal the task's base and nothing else is left over. Setup is
skipped while the setup command, the manifests and lockfiles it reads (`package.json`,
`package-lock.json`, `Cargo.lock`, `uv.lock` and the like, and files the command names)
and the platform are unchanged since setup last passed there; otherwise it runs as
usual; an install the coder ran there (even one undone in the manifests) also makes it
run again. A coder without one starts from an APFS clone (macOS `cp -c`, Linux reflink)
of the main checkout's cache paths when its manifests match and it installed since they
last changed. The cache paths are the artifacts that name `node_modules`; set others with
`team set --cache PATH` (repeat), or `--cache none` to keep nothing. A virtualenv records
its own absolute path and a `target` folder keeps stale build output, so name those only
when that is safe. `team stats` shows warm, seeded and fresh starts and the setups skipped.

In a folder that is not a Git repository, coders cannot start. Main offers to make it
one; on your yes, `workflow_git_init` runs `git init` (and, if you agreed, commits the
current files as the first commit) after you confirm the prompt NurelCode shows. It is
refused inside another repository's subfolder and for a home folder.

NurelCode's commits stay local: it never pushes. Task commits, rebases, merges into the
main checkout, main's `workflow_commit_main` and the first commit stay in this repository
until you push, or ask main to. They carry your Git identity (`user.name` and `user.email`,
from the repository or your global config). Where Git has none, as on a machine whose host
name gives Git nothing to guess from ("Author identity unknown"), NurelCode's own commits use
`NurelCode <nurelcode@localhost>` instead (a coder's names the coder: `coder-2 (NurelCode)`),
and so do the `git commit` commands main and the coders run themselves. Your Git config is
never changed, and a shell you open in NurelCode keeps Git's own answer. `nurelcode doctor`
says which identity applies; set yours with `git config --global user.name "Your Name"` and
`git config --global user.email you@example.com`.

| Agent field | Default | Meaning |
| --- | --- | --- |
| `role` | `reviewer` | `coder`, `reviewer` or `primary` (a chat agent) |
| `profile` | its description | Specialty the coordinator sees; a coder's system profile |
| `paths` | whole worktree | Coder edit limit (worktree-relative globs; a task can only narrow it) |
| `bash` | unrestricted commands | Separate allowed command patterns; starts in the worktree, with normal OS permissions |
| `timeoutMs` | 1800000 | Wall time per task |
| `modelRequests` | 2 × steps | Hard model-request limit |
| `toolCalls` | 8 × steps | Hard tool-call limit |

`team set` configures the worktree setup command, the test command that decides
"green" for auto-merge, the content-rejection allowance, the queue limit, the merge policy
(`auto` or `manual`), the integration branch, and per-destination lane policies:
`--concurrency` for servers without slots, `--prefill-limit` to stop several
agents from reading prompts at once, and `--reconcile` (`slots`, `trust-disconnect`
or `manual`), which decides how a lane is freed after a request ends
ambiguously. Destinations are stored in the canonical form `team show` prints.

`--review-rounds` limits completed native content rejections, rather than review
attempts. Approved reviews, missing verdicts and infrastructure failures do not
spend that allowance. Attempt numbers continue increasing across rebases and
retired reviews; neither a new attempt nor a retained approval renews the task
deadline.

`team set --max-task-minutes N` gives each new task a time limit (none by
default). It bounds the coder's work, its reviews and its merge gate, and nothing
extends it. Work approved and tested before it passes is no longer the coder's:
a ready task still merges after its limit. What would need more gate work once
the limit has passed ends the task timed out, and main hears it can start a new
task with `continue_from`: a carried approval whose fresh checks have not run,
or a ready task whose target branch moved, which only a rebase and fresh checks
could catch up.

`team set --rebase-review changed` (the default) keeps an existing approval after
a clean rebase only when Git's whitespace-preserving patch identity is unchanged.
It records the original native verdict and both old/new bases and patch IDs in a
separate immutable approval receipt, then runs setup and tests on the new exact
candidate. Changed patches and every conflict repair require a fresh review.
Use `team set --rebase-review always` to require another review after every rebase;
`default` restores `changed`. Running tasks retain the policy they started with.
Approval carry-over never resets the task deadline, spends a content-rejection
allowance, or creates an artificial native reviewer. Failed tests retain both
command attempts and send an exact repair to the original coder; unconfirmed
command completion remains quarantined. A verified setup failure also prepares an
exact repair for the original coder; setup commands are never automatically retried.

Broker test commands share a workspace limit across processes: configure it with
`team set --test-concurrency N` (1–16, default 1; `default` resets it). Existing
tasks keep their frozen setting; concurrent tasks respect the strictest active
limit. A confirmed failure gets one retry on the identical candidate, command and
original deadline. Both runs remain in the test evidence. A pass on retry produces
a coordinator notice identifying the check as flaky; it does not repeat the model
review. The report is saved before the candidate becomes ready, and delayed
delivery survives another rebase or a completed merge. Unknown completion or
changed source never gets an automatic retry.
Waiting tests respect cancellation and the original task deadline. Unconfirmed
command cleanup keeps its gate, including after a process restart: inspect
`team reconcile --test-gates`. After independently ensuring the command stopped,
`team reconcile --test-gate ID --assume-stopped` records your assumption and frees
capacity. This command does not inspect or signal processes, create a passing
result, or renew a task. A reset also prevents the old waiter or command from
publishing a pass.

Heavy commands also share one pool per machine, across every NurelCode session
and project on it. Automatic sizing allows one slot per four available CPUs and
4 GiB of RAM, whichever resource limits concurrency, with 1–256 slots. A reported
process memory limit caps usable RAM. Set a fixed count with
`machine set --heavy-slots N` or restore automatic sizing with
`machine set --heavy-slots default`. A coder's or council member's Bash line that runs a test, build or
install (`npm test`, `node --test`, `vitest`, `pytest`, `cargo build`, `make`, ...;
change the list with `machine set --heavy PATTERN`) waits for a slot first and
shows `waiting for a test slot (N ahead)`, first come first served. It waits at
most `--wait-ms` (default 15 min) and never past the task deadline, then the
command is refused with a reason instead of running anyway. A review test run needs
both its workspace's turn and a slot, and worktree or sandbox setup takes one when it
is heavy; each waits before its command is recorded as running, so a restart during
the wait leaves nothing to reconcile. Coder and council commands, setup and review
checks run at lower priority (`--nice`, default 10; 0 turns it off). `machine show`
lists the commands holding a slot and those waiting; a slot whose process has exited
is freed. The records live in `~/.config/nurelcode/machine/heavy-slots`.

Declare dependency/build output with repeatable `--artifact PATH` (for example,
`node_modules` or `coverage/*`). Each call replaces the artifact list;
`--artifact none` clears it. Fresh review checkouts accept no extra input.
After setup/tests only explicitly allowed untracked or ignored paths may appear;
tracked source and reserved runtime paths can never be artifacts. The list is
frozen per task and included in review and test evidence. Allowed directories are
also checked for nested `.git` metadata and links escaping the checkout or the
declared artifacts. Dependency links within `node_modules` remain supported;
dangling links cannot be verified.
Task submission and review verification compare the full tracked checkout with
the committed tree by raw bytes, links and executable modes. Shared Git filters,
line-ending conversions and cached file stats cannot vouch for source content.
Listings stream in bounded batches and the real index is never refreshed by this
proof. Task setup must leave a complete checkout; sparse checkouts, missing files,
submodules, and converted content such as CRLF or LFS cannot pass exact verification.
`paths` limits file-tool edits and commits. A file's Godot sidecar (`player.gd.uid`
or `hero.png.import`, written beside `player.gd` or `hero.png`) is within the paths
that hold the file, so a coder commits what Godot made beside it.
Bash has a separate command policy and its filesystem
effects bypass those edit filters. Restricted Bash patterns cannot introduce shell
operators absent from the matched pattern, or more occurrences than it contains;
for example, `git diff*` permits `git diff --stat` but refuses `git diff; rm ...`.
Explicit compound commands can be configured. Setup and test commands must finish
in the foreground; background or daemonizing services need a separate lifecycle
manager. Command success records the shell's exit and original process-group
observations, and cannot prove that a daemon escaped with `setsid`/double-fork has
stopped. Test evidence also requires the reviewed checkout to remain unchanged.
Model-provider API keys and `SSH_AUTH_SOCK` are omitted from setup/test environments
by default; build variables such as package-registry credentials remain inherited.
The command-runner API supports explicitly allowed names when those variables are
needed. This is credential minimization, not secret isolation. Unrestricted Bash retains normal OS
permissions. These are cooperative tool rules, not an operating-system sandbox.

A coder and another worker never share a server slot, and no coder runs on the
coordinator's slot; one server reached through two URL paths is still one slot.
Coders are not read-only agents and cannot be started with `task` or
`workflow_agent_start`.

At launch, the coordinator's instructions list the team: each agent's role, model,
server and slot, the agents sharing its slot, and its profile. When the registry
changes during a session, the coordinator's next message carries a
`[Team roster vN …]` note with the agents' current settings. Coder changes apply
to new tasks at once; other agents' once the team is idle. Each note is stored
with its message and replayed unchanged, and it counts as seen only once the runtime
has stored it. Roster versions are kept under `.nurel/team/roster/`.

Team mail: with a coder enabled, the coordinator and its coders message each other
with `workflow_message` (to an agent name, a task id or `coordinator`) and read with
`workflow_inbox`. The sender is added from the team's own records, never from the
message. Messages are immutable files under `.nurel/team/mail/`, numbered per
mailbox, so they are never reordered or skipped. After a successful tool call, an
agent with new mail sees `[N new messages from … — read with workflow_inbox]` in that
tool's result, once per message (best effort: a crash just before the runtime stores the
result can lose a notice). Every new coordinator message, and every coder admission,
states unread mail from the read cursor, so mail is never lost. Notes are frozen, so
retries are byte-identical. An urgent message wakes an idle coder (it never
interrupts one that is working) or shows the coordinator a toast. Bodies are limited
to 16 KiB.

For mail from a coder or reviewer, use `replyTo` as the destination and the message id as
`re`. A null `replyTo` means the message is still available but its original assignment
cannot receive a reply. Check `workflow_task_status` for the outcome. A reply carrying the original
message id cannot follow an agent name into a new assignment.

An unsubmitted coder's unanswered question pauses automatic submission reminders.
Status and agent cards show **awaiting coordinator**. Answer with `workflow_message`,
`intent: "reply"` and `re` set to that question's message id; `urgent: true` wakes the
idle coder to continue. An unrelated update does not answer a question.

### How a coding task flows

1. **Start.** The coordinator calls `workflow_task_start` with a coder, a title, the
   requirement and optional path limits. The coder gets its own branch and worktree
   under `.nurel/worktrees`; the main checkout is never edited by a coder. A coder that
   needs a file outside its task's paths asks the coordinator by urgent message, and
   the coordinator adds it with `workflow_task_paths`, with its reason: recorded in
   `.nurel/team/path-grants/TASK_ID.json` and told to the coder. It is refused for a
   file another active task builds as a frozen asset, and needs `shared: true` where
   another active task may edit the same files. Nothing else widens a task's paths.
2. **Submit.** The coder edits, calls `workflow_task_commit`, then
   `workflow_review_request` (submit and start a review by a named reviewer) or
   `workflow_task_done` (submit for the coordinator to route). Each submission tool
   must be the only tool call in its step; a parallel call is refused with the exact
   tool to retry alone. A coder turn that ends without submitting sends the
   coordinator one `finding` message; under `merge auto`, once the coordinator is
   idle, the team also asks the coder by urgent message to commit and submit (once
   per such turn, at most three times per task).
   With the browser plugin a coder can use the optional `preview` argument of
   `workflow_task_test` to exercise a page on its own committed worktree. It takes
   a local path, actions and frame timing. NurelCode returns the shot and image
   IDs, console errors and failed requests, then stops its server. A preview
   leaves test results alone. Coders must leave unrelated listeners running.
   While iterating a coder runs only the tests for the files it changes. Once its work
   is committed it calls `workflow_task_test` (alone in its step): the team setup and
   test commands run on its worktree the way the merge gate runs them, in a machine
   heavy-command slot at lower priority, and the result is recorded for that exact
   commit and tree. Before and after the commands it removes the output the commit's
   own `.gitignore` ignores (a build folder, coverage, a cache) outside
   `team.worktreeArtifacts`, as the gate's fresh checkout has none of it. It refuses a
   worktree with uncommitted changes or any other file outside those artifacts, naming
   them, and returns pass/fail, failing tests and the last output lines.
3. **Review.** An independent read-only reviewer reads the exact submitted candidate
   and records a verdict. A rejection goes back to the same coder with the findings
   (`fixing`), up to the team's content-rejection allowance (`--review-rounds`). If the coder submitted without a
   review, the coordinator starts one with `workflow_task_review`; under
   `merge auto`, once the coordinator is idle, the team starts it with the first
   enabled reviewer and logs a `root:` note.
   Detached reviews disable automatic compaction so a verdict uses the original
   candidate evidence. A review that crosses compaction cannot approve the
   candidate and must restart from fresh candidate evidence.
4. **Test.** After approval the team test command runs in a fresh checkout of the
   candidate. Passing makes the task `ready`. If the coder's `workflow_task_test`
   passed on the candidate's exact commit and tree with the same frozen setup and
   test commands, the gate records that it reused that run and does not run the suite
   again; another tree (after a rebase, say), a failed run or a damaged record runs
   fresh.
5. **Merge.** `workflow_task_integrate` merges a ready task. With `merge auto`
   (the default) ready tasks merge on their own while the coordinator is idle; the
   root checks every 10 seconds and on every idle event. Main-checkout tools pause
   briefly while a merge runs.
   A busy merge lock is waited on for up to five minutes, bounded by the original
   task deadline. Contention keeps the same request queued for the root to retry;
   it does not send the merge back to the coordinator. `team log` records lock waits
   and queued retries. An existing lock owner is never displaced by waiting longer.
6. **Rebase.** After each successful merge, the root privately rebases the queued
   ready candidates onto their captured target branch before their next merge
   attempt. Each candidate catches up once per new target; restarts finish known
   completed publication while uncertain Git work stays held for reconciliation.
   A target that moves again is caught up before merging. Identical clean patches
   retain their original approval and run fresh tests; changed patches (or policy `always`)
   get another review from the original reviewer before tests and merge.
7. **Conflict.** If that rebase conflicts, the same coder gets the conflicted paths
   and resolves them (editing only those paths), the rebase continues, and the
   result is reviewed and tested again. Repeated conflicts are bounded. If the
   target already contains the task's change, the task ends `cancelled` as
   superseded instead of merging an empty change.

A reviewer must record its verdict with `workflow_review_verdict`; a text answer
alone cannot approve work. If it finishes without that call, the team sends one
reminder in the same native session, retaining the original request budget,
deadline, system prompt and exact candidate. If it finishes without a verdict
again, or fewer than two requests remain for the verdict call and closing response,
the candidate stays frozen and unapproved: the sidebar shows `blocked`, `/workflow`
and the task's details identify the failed review, and the coordinator receives one urgent notice.
A fresh `workflow_task_review`
creates a distinct attempt within the remaining task limits; it never starts
automatically for this failed candidate. The coordinator can also cancel the task.
An unconfirmed reminder delivery is never resent automatically.

A review attempt that ends because of a verified infrastructure error, transport
failure, native abort, context overflow, compaction or timeout receives one round
refund if it has no structured verdict and its original native engine is confirmed
stopped (or dispatch was conclusively refused). An unknown stop keeps ownership
and receives no credit until reconciled. The failed attempt and refund remain in
immutable records; attempt IDs and counters never decrease or get reused. The
coordinator receives one notice to request a fresh review of the same candidate,
and the task's details show the remaining review budget and refunded attempts. Fresh
review is explicit, including after a restart; the task deadline and all other
budgets remain fixed. Only a structured negative verdict with a confirmed native
final consumes the content-rejection allowance. Approvals, rebases, failed candidate
tests, missing verdicts and interrupted or voided verdicts do not consume it.
Infrastructure receipts remain available for audit and recovery; they never add
allowance beyond this rule. Every admission retains its original attempt ID and
monotonic attempt number, even when it consumes no content-rejection allowance.
Inference leases are reconciled independently; a refund does not release an
unknown remote generation or bypass the server's concurrency limits.

If the root cannot start a review for a submitted candidate, it records the cause
and sends the coordinator one durable urgent finding with recovery options. Check
`workflow_agents_status`, retry with `workflow_task_review`, choose another enabled
reviewer, or cancel the task. The candidate stays frozen and unapproved, and its
deadline and consumed budgets are retained. Repeated sweeps and root reloads do
not duplicate the notice or automatically retry the failed admission. An explicit
review request is required; an admitted review invalidates the older start failure.

Under either merge policy, an urgent message from a coder or reviewer to an idle
coordinator with a task in flight starts a short coordinator turn ("[Team] Urgent mail
from … Read it with workflow_inbox and act on it."), at most once per message and once a
minute. `merge manual` still starts no review or merge on its own, and a ready task
wakes nobody. That turn appears in your session like any other. A refused wake
is tried again after a minute (three tries). A wake whose outcome is unknown (the
connection failed, so the prompt may have arrived) is not repeated: the team log shows
a `root:` note, and the message stays unread until you or the coordinator read the inbox.

Setup failures and stopped or failed coding tasks also publish one urgent finding
with the agent, full task identity, reason and recovery action. These failures wake
an idle coordinator under either merge policy, using the same delivery limits;
they never interrupt a busy turn or automatically repeat a coder assignment.
The finding is retained across a restart and repeated observations do not duplicate
it. Setup errors include a useful stderr line and the private output record at
`.nurel/team/setup/TASK_ID.json`.

To use a corrected setup command after a failure, cancel the failed task with
`workflow_task_cancel`, then create a replacement with `workflow_task_start`, keeping
its objective and paths. The replacement uses the current `team set` configuration.
Resuming the old task retains its original frozen setup, deadlines and consumed
budgets. If a process or Git operation has unconfirmed ownership, inspect and
reconcile it before replacement; cancellation keeps its private work for inspection.

Watch it with `nurelcode team log --follow` or `workflow_task_status`. Stop a task
with `workflow_task_cancel` (its private branch and worktree are kept). An
interrupted coder continues with `workflow_task_resume`. An interrupted merge is
finished or closed with `nurelcode team reconcile`.

After a confirmed merge, the root retires the task's writer and detached review
worktrees once their original native engines, tools and checks have settled; the writer
checkout becomes its coder's warm worktree for the next task. It
keeps task branches, snapshots, review/check evidence and archived task records.
Unexpected edits, extra files, unfinished native work and open Git journals are
retained with a cleanup reason; a successful merge remains successful.
The root makes at most three cleanup observations, at least ten seconds apart,
to cover a native runner that is still releasing ownership. Confirmed native
settlement is saved before file preflight, so retained file issues can be resolved
and cleanup retried offline without another model call.

Every launch in a terminal retains worktrees the same way in the background, about 20 s after its UI
is up, since the runtime walks every git worktree of the project at each start: the checkouts of
ended tasks are retired as `nurelcode team prune` retires them (a coder on the team keeps one as its
warm worktree), and the warm worktrees of agents no longer coding are removed. Each check of prune
holds, so a checkout whose agents are not confirmed stopped or that holds anything its task does not
allow stays; so does one any process works in, a terminal's shell too, until a later launch. What
was retired is a note in `nurelcode team log`.

A server or watcher an agent's Bash call sent to the background (`nohup npm run dev &`)
does not outlive the work it served. When a task ends (merged, cancelled, timed out,
rejected or failed) the root stops what its coder started, and before a task's checkouts
are parked or removed it stops whatever any agent of this project started in them, main's
servers there included: TERM, then KILL after 3 s, each process checked again before each
signal. A checkout that something of this project's still runs in (a terminal tab's
shell, say) is removed rather than parked. At its start the root also stops what an
earlier run left in a parked worktree (`.nurel/warm`) or in a task or review checkout
that is gone. Main's servers in the main checkout or in a task's worktree that stays keep
running; what a terminal tab or a shell started, and anything NurelCode did not start, is
never stopped. Each stop is a note in `nurelcode team log`, such as `Stopped coder-2's
server on :7843 (npm run dev, 2 processes) when its task merged`. NurelCode finds these
processes by the marker it gives every command an agent runs; on macOS `ps` cannot read
the environment of Apple's own programs, so a process that is one of them (`/bin/sh`,
`sleep`) is not found there, though the server it runs is.

```sh
nurelcode team prune --dry-run
nurelcode team prune --task task-YOUR_ID --dry-run --delete-branches
nurelcode team prune
nurelcode --workspace /path/to/project team prune --delete-branches --json
nurelcode team prune -h
```

`team prune` covers merged, cancelled, timed-out, rejected and failed tasks,
including their detached review checkouts, and (without `--task`) removes the coders'
warm worktrees after the same check a reuse makes. `--dry-run` reports that plan and
changes nothing: no team record, none of the team's lock files, no checkout file and
no branch; it reads the team records without their locks, as a status does. Branch deletion requires
`--delete-branches` and refuses a moved branch or one checked out elsewhere.
Only merged tasks whose exact reviewed candidate remains reachable from their
recorded merge target qualify. Cancelled, failed, rejected and timed-out task
branches are kept with an explanation, even when their checkouts are retired.
Declared disposable worktree artifacts may be cleared; unrelated or edited
files are preserved. Dry-run writes no cleanup receipts or archives. The command
does not load a model registry or contact inference servers. Legacy ended tasks
without a cleanup receipt or a confirmed native stop are retained until the
original harness can verify their engines stopped. Running or resumable tasks
must end before pruning. `team log prune` separately removes old timeline days.
A task record that cannot be read stops the team from starting (main is told
which); `nurelcode team prune --task ID` (its task ID, or its file name in
`.nurel/team/tasks` or `.nurel/team/archive`) sets it aside into `.nurel/team/damaged`
with its bytes kept, and the team comes back without a restart. A record that reads
is never set aside. `team prune` without `--task` prunes the rest and names each
record that cannot be read with that command.

Known limits:
- Each task has a frozen wall-clock deadline (`timeoutMs`) and request/tool
  budgets; nothing extends them.
- A process that stops in the middle of private Git (rebase or conflict
  continuation) leaves that rebase `unknown`; it is never replayed automatically.
  Cancel the task and start it again.
- The launch check asks each model to echo an exact value through a tool call; a
  small model occasionally fails it and the launch stops. Launch again, or use
  `--skip-checks` once the models are known to work.
- Small local models sometimes ignore "end your turn" or call tools in parallel.
  The harness refuses unsafe calls and recovers the common cases, but expect a slower
  path than with larger models.

### Acceptance runs with real models

`acceptance/team.js` checks the whole flow against real models on a scratch project.
It reads your registry (never writes it), builds a team of two coders and one
reviewer from the models you name, and runs the first four scenarios by default.

```sh
node acceptance/team.js --registry .nurel/workflow.json --task-minutes 60 \
  --coordinator ollama/coord --coder ollama/coder --reviewer ollama/reviewer \
  --scenario single,reject,parallel,conflict --out /tmp/team-acceptance
```

| Scenario | Asks for | Passes when |
| --- | --- | --- |
| `single` | one coder fixes a bug | merged and the fix works |
| `reject` | the same, with a reviewer rule the coder must satisfy | the fix works and the project's tests catch an `add` that is wrong only for (-1, 1); reports whether a rejection round happened |
| `parallel` | two coders add different functions at once | both merged and both functions work; reports whether a rebase happened |
| `conflict` | two coders change the same function at once | both merged and both behaviours hold; reports whether a conflict repair happened |
| `handoff` (opt-in) | Main defines a shared format for a parcel snapshot and report | both tasks merge and the report survives JSON storage, repeats and out-of-order updates |

To compare coordinators, run the same handoff with each coordinator in a fresh
output directory. Set the variables to model references in your registry.
Use the worker model as the baseline coordinator if the provider permits it.

```sh
OUT=$(mktemp -d) || exit 1
for arm in baseline candidate; do
  coordinator=$BASELINE
  if [ "$arm" = candidate ]
  then
    coordinator=$CANDIDATE
  fi
  node acceptance/team.js --registry "$REGISTRY" --scenario handoff \
    --coordinator "$coordinator" --coder "$WORKER" --reviewer "$REVIEWER" \
    --out "$OUT/$arm"
done
```

Repeat with alternating order and the same limits. Confirm the served models
from provider records, especially when using aliases. Compare passes, elapsed
minutes and review rounds in each `summary.json`. Count partial runs separately.
Inspect the coordinator transcript for the shared example and merged verification.
The external check scores the result. It cannot establish who verified it.
This compares two teams. The `single` scenario also delegates work.

Every scenario also requires `node --test` to pass and a clean checkout. "Works"
is checked by a fixed script outside the project (`oracle.mjs` in the scenario
folder), so a model that edits the project's tests cannot change what passing
means. A scenario whose model-dependent path did not happen prints
`PASS … (partial: …)`; treat that as partial coverage. A launch stopped by the
model check is retried up to three times (small models occasionally fail its exact
tool-call echo).

Each scenario folder keeps `timeline.txt`, the team store, every agent transcript,
the git log and the server log. Use `--coder-b` for a second coder model and mix
providers freely (for example a DeepSeek coordinator with Ollama coders). The run
refuses to start while a llama.cpp slot it needs is busy (`--force` overrides).

### Following the team: the team log

Every team message, review verdict and task state change is appended to a plain
timeline, one small file per day in `.nurel/team/log`:

```sh
nurelcode team log                      # saved timeline, one line per entry
nurelcode team log --task task-…        # task/review mail sent or received, plus states
nurelcode team log --since 2h --full    # recent entries with whole message bodies
nurelcode team log --follow             # keep printing as the agents work
nurelcode team log prune --keep-days 7  # delete older days
```

Following reads appended bytes and waits for complete lines, so equal timestamps
or a delayed writer do not hide new entries. Task filtering matches both parties
to a new cross-task message and includes messages addressed to its reviewer.
Older records keep the task association originally saved in them.

`nurelcode team stats [--days N] [--json]` (and `workflow_team_stats` for the
coordinator) shows what the team spent per day and per task: merge-gate and coder
test runs and minutes, setup runs and minutes, review rounds, rebases, gate runs
reused from a coder's pass, and median time to merge.
A health section follows (`nurelcode doctor` prints it too, on standard error): how
long starting a program takes on this machine, the usual merge-gate run (the median
command time of the last 20 passing gate runs), the longest gate run now and the gate's
queue.

Main spot-checks approved and merged work now and then and records what it saw with
`workflow_reward`: a reward for a behaviour the user rewards, or a concern about poor
work, always naming the task and the evidence. A reward needs work its review approved,
by that task's coder or reviewer; each agent, task and behaviour is recorded once. The
ledger is `.nurel/team/standing/ledger.json` (append-only, the latest 200 entries). An
agent's standing is its rewards less its concerns among its latest 20 entries: each
coder's assignment and reviewer's review input opens with what main rewards and the
agent's own standing, frozen when its work starts; free coders with higher standing are
picked first (after free capacity), and main sees each free coder's standing where it
names one. Its details dialog lists its standing and recent entries, and its Mission
control card counts its rewards (★). The rewarded behaviours are a team setting:

```bash
nurelcode team set --reward "tests=tests that prove the change" --reward "team=a teammate unblocked by your message"
nurelcode team set --reward-prefer off    # standing no longer picks among free coders
nurelcode team set --reward none          # rewards off
nurelcode team set --reward default       # tests, first-pass, helpful, focused
```

The team's root watches the merge gate on its sweeps. When a gate run passes three
times its usual time (at least 15 minutes and at most two hours; 30 minutes before three
passing runs exist), or a task has waited for the gate that long, main gets one urgent
notice by team mail: the task, its elapsed and usual time, the queue, the likely causes
with their numbers (program starts measured at launch, the machine's heavy-command slots,
the test command itself) and what to do next, such as a `team.testConcurrency` value when
tasks regularly queued while heavy slots stood free. Each run is told once; a queue that
backs up behind a normal run is told at most once per limit. An unattached main session
gets the notice when it is opened. The UI shows it as a toast, a sidebar notice whose
details open on click, and a row at the top of Mission control's log while the run lasts.
Nothing is changed for you: settings stay as they are.

Agents message each other with `workflow_message`. Each message carries an intent
(request, question, reply, update, finding or handoff) and, for a reply, the id of
the message it answers, so a conversation reads as a thread. The intent frames the
message; the body stays free text, and agents decide when and whom to message.


### Pausing the team for a planned outage

Before taking model servers down, pause the team so its work can resume afterwards:

```sh
nurelcode team pause --reason "GPU maintenance"   # or /team pause GPU maintenance in the chat
nurelcode team resume                             # or /team resume
```

While the team pauses, main starts no task, review or council consultation, and
nothing merges. Each coder at work is told: "The team is pausing (reason). Finish the
step in progress, commit your work with workflow_task_commit — WIP is fine, say
what's left in the commit message — then stop and wait." A coder still working after
`team.wrapUpMinutes` (default 3) has its turn stopped; its uncommitted changes stay in
its worktree and nothing is discarded. A running review gets the same time to finish,
then is parked and resumed later. Once nothing is left winding down, the team is
paused: no turn, retry or wake starts, and every model request of a coder, reviewer
or council member waits. Main still answers you.

The sidebar and Mission control show `Team pausing… (2 coders wrapping up)`, then
`Team paused · resumable · nurelcode team resume`, and each task card says what its
coder left: `paused · WIP committed`, `paused · nothing to commit`, or
`paused · changes kept in worktree`. The pause is kept in `.nurel/team/pause/` and
survives quitting and restarting NurelCode. `nurelcode team pause` again shows where
it stands.

On resume every paused coder continues from its last commit and worktree with a
short note that the team is back, a parked review resumes, and main hears which
tasks were in flight and how each was left. A coder still on its first pass gets the
paused time back; a task that has been reviewed keeps the deadline its reviews were
admitted under.

Unless `team.autoPause` is off (`nurelcode team set --auto-pause off`), the team also
pauses itself when every model server or gateway its coders and reviewers use has
been unreachable for `team.outageMinutes` (default 2) while work is in flight, instead
of retrying forever, and resumes by itself once one answers again. A pause you asked
for always waits for your resume.

### Diagnose and benchmark a reviewer

```sh
nurelcode benchmark code-review -h
nurelcode benchmark code-review
nurelcode benchmark code-review --runs 3 --timeout-seconds 1200
```

The benchmark calls the selected native agent directly using the installed
runtime. It runs three sequential seeded security reviews (supplied
source, source read through tools, and a longer supplied prompt) and a clean
control with the bugs removed and its trust assumptions stated in code comments
(authenticated user, bound query parameters, trusted upload files). Every review
must end with the line
`Verdict: FINDINGS` or `Verdict: NO FINDINGS`; the control counts a false alarm
only from that last line, and a missing or mixed verdict is reported as unscored
rather than guessed. Quality results are informational: the exit code reflects
only whether each case completed. Each run has an isolated workspace and runtime
state. When the runtime reports the tested runtime version and that version's
plugin API is installed, each config folder is seeded with it so the runtime installs
nothing from npm during a measured case. Otherwise the runtime installs its own copy
into the isolated folder (which takes network time) and never touches the shared
installation; `report.json` records which happened in `pluginSeed`; it does not change your project or
active sessions, and it does not call the coordinator's GLM model. Ollama must
be running. If context is unavailable, the benchmark preloads the model with an
empty native chat request, then reads its actual context again. It keeps Ollama's
context/generation defaults and reports loading time separately from the cases.
Servers that still omit `context_length` require a verified manual context;
the benchmark does not substitute the model's training maximum.
Each case has a 15-minute timeout by default; `--timeout-seconds` changes it
for this benchmark only. Cloud destinations can incur inference usage.

Private reports, raw JSON events, and stderr are saved under
`.nurel/benchmarks/review-*/`; `--output-dir` selects another parent directory.
The report measures elapsed time, model turns, tool calls, token counts, and
whether a nonempty final answer arrived. Seeded checks use keyword heuristics,
so inspect the actual findings too. The end-to-end token rate includes prompt
processing and tool execution, and must not be read as decoding throughput.
Connection failures, timeouts, and empty final answers produce a failing exit.

For normal sessions, set the review provider's `timeoutMs` to suit its prompt
processing and reasoning time. An omitted value defaults to 180000 (3 minutes).
Runtime 1.4.3 can turn a timed-out child into an empty successful task result.
The workflow task plugin checks the child session and exposes that as a tool
error, and the coordinator is instructed not to repeat failed tasks blindly.
Restart nurelcode after settings changes to load the timeout and plugin.

```mermaid
flowchart LR
  User --> Runtime[NurelCode runtime]
  Runtime -->|main inference| GLM[LAN llama.cpp / GLM]
  Runtime -->|task tool| Reviewer[Read-only review subagent]
  Reviewer --> Local[Local or LAN Ollama]
  Reviewer --> Cloud[OpenRouter, when selected]
  Runtime -->|MCP tools| Sidecar[Workflow sidecar]
  Sidecar --> Vision[Vision model: local, LAN, or OpenRouter]
  Sidecar --> Image[Image generation server or OpenRouter Images API]
```

Remote destinations host **inference**. Native subagents run in this runtime
process and read the same workspace, even when their inference model is remote.
Running agents on a separate machine with a separate checkout is a different
feature; use a remote MCP service for that workflow.

## Start with your main model server

From the repository root:

```sh
node packages/workflow/src/cli.js init
node packages/workflow/src/cli.js endpoint add http://HOST:PORT/v1 --main
node packages/workflow/src/cli.js doctor --probe
node packages/workflow/src/cli.js run
```

`bun run workflow` is an equivalent shortcut for the Node command. `init` creates
the registry with no model server; `endpoint add` asks the server which models it
serves (a model's advertised API ID can differ from its display name or GGUF
filename) and adds them. A server listing several needs `--model ID` to choose
main. The URL lives in the shared registry; change the provider's `baseURL`
whenever the host changes. `registry.example.json` shows a fuller layout: a LAN
llama.cpp main model with Ollama, image and OpenRouter providers beside it.

`run` starts the private runtime that setup installed; `--runtime PATH` chooses another.

For a different project folder, use `--workspace /absolute/path/to/project`.
It keeps its model choices in the shared registry. `--registry FILE` selects another
registry, with its own defaults and project choices. `run -- ARGS...` forwards
arguments to the runtime, including `run "your prompt"` for noninteractive work.

The generated configuration uses the runtime's **V1 schema**: `provider`, `agent`,
`options.baseURL`, and `permission`. It is passed to the runtime in
`OPENCODE_CONFIG_CONTENT`, and the workflow takes precedence for its own keys. When
the workspace is this checkout or a directory inside it, project config discovery
is off by default; `run --project-config` turns it on. Other workspaces load their
project configs normally. Existing `OPENCODE_DISABLE_PROJECT_CONFIG` environment
settings are respected unless `--project-config` is supplied. Global configuration
still loads normally.
The launcher also sets `OPENCODE_DISABLE_EXTERNAL_SKILLS`, so skills written for Claude
Code or other agents (`~/.claude/skills`, `~/.agents/skills`) stay out of the coordinator's
prompt. The runtime lists each of them in both the system prompt and the skill tool; with
many installed skills that adds tens of thousands of tokens to every new session (about
28k on the development workstation) and minutes of prefill on a local model. Skills
under the runtime's own config directories and explicit `skills` paths still load. Set
`OPENCODE_DISABLE_EXTERNAL_SKILLS=false` before launching to include external skills;
the runtime's stronger `OPENCODE_DISABLE_CLAUDE_CODE` and
`OPENCODE_DISABLE_CLAUDE_CODE_SKILLS` settings still turn them off when set.
Inspect the result with `config`, or `run --skip-checks -- debug config` to see
what the installed CLI loads. No config files are rewritten.

The main model is also selected for the runtime's small-model jobs. Pinned slot
configurations disable title/summary agents to protect cache reuse. Autoupdates
are disabled for this fork.

## Activate specialists

All specialists start disabled. First start Ollama if needed and inspect the
available IDs:

```sh
ollama serve
node packages/workflow/src/cli.js discover ollama
```

Add aliases under `providers.ollama.models` using your installed model IDs:

```json
{
  "review": {
    "id": "YOUR_INSTALLED_REVIEW_MODEL:TAG",
    "tools": true,
    "context": 32768,
    "output": 4096
  },
  "vision": {
    "id": "YOUR_INSTALLED_VISION_MODEL:TAG",
    "vision": true,
    "output": 4096,
    "body": { "reasoning_effort": "none" }
  }
}
```

For a vision model that thinks (Ollama lists `thinking` among its capabilities),
`body.reasoning_effort: "none"` turned thinking off for Qwen3.5 and Qwen3.8 on the
current Ollama; effort names are model-defined, so check the model you use. Without
it, a description can spend the whole output budget reasoning and return nothing.
In our tests `think: false` was ignored on Ollama's `/v1` endpoint. `doctor` warns
when such a model has no `body.reasoning_effort`. On an M2 Max, a mixture-of-experts Qwen3.5 35B with thinking off
described a 1580x680 screenshot in about 16 s warm, against about 160 s for the
dense Qwen2.5-VL 32B, with the same exact-text accuracy on our test images.

These placeholders are not model recommendations. Choose models that fit the
machines' memory and advertise the necessary capabilities. The doctor checks
Ollama's `/api/show` tool and vision capabilities as well as `/api/tags`.

```sh
node packages/workflow/src/cli.js activate code-review --model ollama/review
node packages/workflow/src/cli.js plugin add vision --model ollama/vision
node packages/workflow/src/cli.js list
node packages/workflow/src/cli.js doctor --probe
node packages/workflow/src/cli.js run
node packages/workflow/src/cli.js deactivate code-review
```

Restart the workflow session after activation or configuration changes. The
registry and tool list are snapshotted at process startup. The main agent sees
activated native specialists in the `task` tool; `@code-review` also works in
the runtime. Its prompt explains when to delegate and asks it to supply relevant
context. Delegation is a model decision, so prompting and model quality still
matter. Review agents allow read/search tools and deny writes, shell commands,
and further delegation; supply a diff or test output from the coordinator.

For a specialist that cannot call tools, add a registry entry with `kind: "text"`.
It receives the coordinator's explicit prompt/context through an MCP tool and
returns text. It cannot inspect the workspace on its own. This is useful for
small review or summarization models with weak tool support.

## Other machines and OpenRouter

Add provider entries with independent IDs, each with its own `baseURL`,
`kind`, `models`, optional `apiKeyEnv`, and `timeoutMs`. An Ollama destination
uses `kind: "ollama"` and a URL such as `http://OTHER_HOST:11434/v1`; a llama.cpp
destination uses `kind: "openai-compatible"`. Point each specialist's `model` at
the appropriate `provider/alias`. No code changes are needed.

For OpenRouter, set `OPENROUTER_API_KEY` in the environment that launches the
workflow. Add aliases under `providers.openrouter.models`, with complete
OpenRouter upstream IDs (including their vendor prefix), then activate a
specialist with `--model openrouter/ALIAS`. Native agents use the runtime's existing
`@openrouter/ai-sdk-provider` adapter. Image and vision tools use their dedicated
HTTP routes. Keys remain environment references in generated config; missing
keys fail explicitly. There is no automatic fallback from local to paid models.

Aliases stay stable when model IDs change. Context and output limits must match
the actual serving configuration. The example's 32768 main context is a
starting value, not a discovered fact about your server. Model
entries can include `body` for backend-specific JSON request options. For a
thinking model that returns `reasoning_content`, configure `reasoning: true` and
`interleaved: { "field": "reasoning_content" }` if its template requires reasoning
to be replayed on later tool turns. Verify with a real runtime task after the
wire probes pass.

## Image workloads

What reads images is the [vision plugin](#image-vision-video-and-image-to-3d-models):
main's own model while its image input is on, or a vision helper a user adds for another
model (`nurelcode plugin add vision --model PROVIDER/ALIAS`). A helper is `kind: "vision"`,
with `vision: true` on the selected model. Its MCP tool, `workflow_specialist_image_to_text`
for the default name, sends a workspace image as a data URL to the selected provider's
chat-completions endpoint and returns text to the main model. PNG, JPEG, and WebP files are
supported; inputs must stay inside the workspace, including after resolving symlinks, and be
at most 20 MiB.

Text-only native models never receive the runtime's "cannot read image" error.
Images pasted into the prompt, attached with `-f`, or returned by `read` are
saved under `.nurel/attachments/` in the workspace (with a `.gitignore`), described
once by the enabled vision specialist, and replaced in the outgoing request by
that description, the saved path and the exact follow-up tool name. The text sent
for each image part is written once to `.nurel/attachments/notes/` and reused, so
later requests, restarts and other instances send identical text and keep the
cached prompt prefix; stored session messages are unchanged. Descriptions are
cached by image content, and concurrent instances share one vision call. The
attachments folder must resolve inside the workspace. Only images in the current
turn (the newest prompt and the tool results after it) wait for the vision model,
with a toast every 10 seconds showing the elapsed time; the first use after Ollama
unloads the model includes its load time. An image from an earlier turn that was
never described, for example in a resumed session, gets an instant note with its
saved path (or a cached description of the same content) and no vision call, so
old screenshots never hold a new prompt back. If the vision server
is unavailable, the frozen note says so and names the saved file, so the
coordinator can retry with the vision tool. Without a vision specialist, the note
says no vision model is configured and gives the saved path. A main model with
`vision: true` receives images directly.

To add a local vision helper that never blocks launch:

```json
"providers": { "ollama": { "models": { "qwen-vl": { "id": "qwen2.5vl:32b", "vision": true, "context": 32768, "contextMode": "manual", "output": 4096 } } } },
"specialists": { "image-to-text": { "kind": "vision", "model": "ollama/qwen-vl", "enabled": true, "optional": true } }
```

Image generation is the [image plugin](#image-vision-video-and-image-to-3d-models): an image
helper (`kind: "image"`, with `image: true` on the model), or a Nurel Connect gateway's
`@image`. Use an `openai-images` destination for a local diffusion service implementing
`POST /v1/images/generations` and base64 responses. The `image-local` example URL
is a placeholder; this layer does not install or start a diffusion server.
For OpenRouter, it uses `POST /api/v1/images` and reads `data[0].b64_json`.
Ollama chat models are not treated as image-generation servers. A backend with a
different API, such as a ComfyUI workflow, can instead expose its own MCP tool
through the runtime's existing MCP configuration.

`workflow_image` (main and coders; an image helper is no MCP tool) writes the image where
the caller asks in its project (`output`), else a unique file under `.nurel/artifacts/`, and
returns its path and media type; a PNG shows under its task in `/screens`. No base64 output
fills the main model's context. Requests are not retried automatically. PNG, JPEG, and WebP byte responses are supported; URL-only or SVG
responses currently fail explicitly. Image generation is not triggered by the
doctor, since it can be expensive. Test it with an actual tool call after setup.

## Verification and operating limits

### Concurrent registry changes

Every change to `.nurel/workflow.json` (CLI commands, setup, and effort changes from
the terminal UI) re-reads the registry under a cross-process lock and applies only its
own edit, so several nurelcode processes can change settings at once without losing
one. Slow network steps (`discover`, `context --save`, setup's runtime check) run
outside the lock; if the model or server they queried was changed meanwhile, the
command refuses to apply its stale result. Lock generations
(`workflow.json.lock.N`) stay beside the registry.

### Telemetry and background network activity

Workflow launches explicitly disable AI SDK OpenTelemetry, remove inherited
`OTEL_*` exporter configuration, disable the OpenTelemetry SDK/exporters, and
set `DO_NOT_TRACK=1`. Session sharing and auto-sharing, the runtime's automatic updates and
update notices, models.dev catalog refreshes, automatic LSP downloads, and
embedded web UI downloads are disabled. NurelCode's own update look reads the release tags of
the checkout's origin once a day with `git ls-remote`
([Updating NurelCode](#updating-nurelcode); `NURELCODE_UPDATE_CHECK=off` turns it off). The default-plugin opt-out flag is
also set; installed runtime 1.4.3 still initializes its bundled authentication
adapters despite that flag. Native provider requests remove the optional app attribution
headers HTTP-Referer, X-Title and X-Source, including frozen coder and reviewer
Instances; authentication and harness routing headers are preserved. Native
providers are restricted to the configured main, active native specialists and offered models;
the workflow MCP tools still call their selected destinations. Local output
and status plugins remain enabled.

These settings apply to `nurel run` / `bun run workflow run`, including launches
in another workspace using the shared registry. Restart an existing process
to apply them. Installed language servers and tools may implement their own
telemetry; custom project plugins/MCP servers retain their own network behavior.
This does not install a system-wide network firewall or change separately
launched applications. Local session history and logs are retained.

### Live context limits and compaction

`run` reads the active servers' context allocations after startup checks.
For llama.cpp, add `"contextSource": "llama.cpp"` to the provider (already set
for `lan`). The wrapper reads `/slots?model=...` and uses the assigned slot's
`n_ctx` for pinned aliases, or the smallest reported value for unpinned models.
An unverifiable pinned slot fails discovery. If unpinned slots are disabled, it
reads `/props` → `default_generation_settings.n_ctx`. These are per-slot limits;
the wrapper does not divide them again by the number of slots. A GGUF training
maximum (`meta.n_ctx_train` in the model list) is not treated as an allocated
server context. A server started with `-c 819200 -np 4` gives each request
204,800 tokens; `-c 196608 -np 2` gives 98,304. Adding a llama.cpp server, and
model sync after it (every few minutes while NurelCode runs, or `nurelcode models
sync`), read the same per-slot context from `/props` (or `/slots`) and save it on
the model with where it came from, so a launch with `--skip-checks` and
`generation show` use it too; before, a llama.cpp model kept the 32,768 it was
added with until a checked launch read it, for that launch only. SGLang's context
is the KV pool it reports (`max_total_num_tokens` in its server info) where that
is smaller than its `--context-length`: MiMo's 322,581-token pool under a
524,288 context gives 322,581. Radiance, vLLM and SGLang otherwise report their
context in the model list.

For Ollama, `/api/ps` supplies the loaded model's `context_length`. The probe
normally loads the model first. An unloaded model or unavailable metadata is
reported as a configured fallback. Detection changes the launch configuration,
not the backend's allocation. Explicit manual output limits are preserved.

The example and local GLM registry use `"outputMode": "server"`. In this mode,
the native output plugin clears the runtime's SDK generation parameter, bypassing
both the old 8192 client cap and runtime 1.4.3's internal 32000 cap; each request
then carries its role's output budget (see Generation controls), never above a
finite server default. Workflow MCP chat calls omit `max_tokens`. For llama.cpp, detection reads
`/props` → `default_generation_settings.params.n_predict`, reporting a finite
number, `"unlimited"` for `-1`, or `"server-default"` if not advertised.
Slot parameters are never used for output: they may reflect a previous request,
including a probe's artificial limit. These are generation defaults, not an
independent advertised model maximum. Input and output still share the context,
and the backend's context-shift policy applies.

To set an intentional client budget instead, use `"outputMode": "manual"`
and a numeric `output` on the model. Qwen's existing explicit budget remains
unchanged. The native numeric model metadata describes the finite server
default, or the context bound for an unbounded default; it is not sent as a
generation cap in server mode. A separate input trigger budget reserves room
for compaction without reducing the displayed physical context allocation.

```sh
nurelcode context lan --save   # inspect and persist the LAN allocation
nurelcode run                  # refresh allocations on every checked launch
```

Use `"contextMode": "manual"` on a model to retain its explicit `context`.
Providers without a supported metadata source, including OpenRouter, retain
their configured limits. `--skip-checks` skips context discovery too.
To increase the capacity beyond the reported allocation, reconfigure the
server's context/parallelism and restart it; a client cannot allocate its KV
cache. Ollama may require a larger server default or model `num_ctx` setting.

Run `nurelcode compaction show` to see when a session will summarize its
history. Automatic compaction defaults to **on**. The report uses the same
policy as the launcher. It shows configured thresholds. Check the sidebar for live token use.

| Field | What it means |
| --- | --- |
| `context` | The configured or assumed window in tokens, or a note if the server supplies it at launch |
| `midTurnAt` | The input threshold the runtime uses during a turn |
| `betweenTurnsAt` | The earlier threshold for Main and chat agents when a reply finishes |

For example, a server-output model with 524,288 tokens and default settings
has a runtime threshold of 419,430. Main can summarize between turns at
355,430 to leave 64,000 tokens for the next turn. This allowance scales down
on smaller windows. Both thresholds are `null` when automatic compaction is
off or the window needs discovery at launch. The project goal and its
acceptance evidence remain in the [goal ledger](#goal-ledger).

### When a reply ends early

- **Context full.** With automatic compaction enabled, the runtime summarizes
  the conversation and NurelCode sends one continuation. The status reads
  `cut off (context full: compacting, then continuing)`. If the next reply
  fills the window again, Main stops and asks for a smaller step. With
  automatic compaction off, run `/compact` yourself and ask Main to continue.
- **Output limit.** If Main spent the reply thinking, wrote little or no text
  and called no tools, NurelCode can retry once with instructions to work in
  smaller pieces. It skips this retry if you sent a message, have an unsent
  draft or the session is compacting. A second such cutoff stops the retry.
  For a coder, the team sends one reminder and alerts Main if it happens
  again. For an ordinary reply that reached its output cap, type `continue`.
- **Unknown limit.** When the provider's usage data cannot distinguish the
  two, the status reads `cut off (length limit: continue, or /compact if nearly full)`.

### Change the policy

The settings apply to the shared registry. A running NurelCode session picks
them up when idle. Choose the command that fits your goal.

```sh
nurelcode compaction show
nurelcode compaction set --auto on --reserve default
nurelcode compaction set --reserve 65536
nurelcode compaction set --auto off
```

Each server-output model reserves 20% of its own context by default. A 524,288
context has a 419,430-token trigger budget; a 32,768-context native agent has a
26,214-token budget. Generated `limit.input` records that per-model budget;
`limit.context` remains the full physical allocation, and native
`compaction.reserved` is zero to avoid subtracting it twice. Manual-output models
keep the runtime's output-based trigger unless you set an explicit reserve.
Registry `compaction.reserved` is an explicit nonnegative token count for every
active native model, validated below each verified context; `--reserve default`
removes it. Zero removes the reserve. Manual allocations validate on writes;
discovered allocations validate after successful context discovery at launch.
`compaction show` labels discovered allocations as unknown until launch, rather
than using saved fallback values. `config` and `run --skip-checks` emit native
`limit.context:0` (unknown) with no input trigger for those models: native
threshold compaction is disabled until capacity is verified. A failed discovery
also leaves it unknown. Model/output IDs and configured manual contexts remain
available. Show and set do not contact inference servers.

This trigger uses completed-turn usage, not the rendered next request's exact
token count. A large user input or tool result can overrun the reserve. It is
not an output cap or a guarantee that emergency compaction will fit. Server
generation settings and `generation set --max-output` remain independent.
Pruning old tool results is off by default (`compaction.prune: false`) because it
rewrites cached prefixes; set it to `true` in the registry to opt back in. The
coordinator asks for concise completed replies. Very small contexts can still
loop after synthetic continuation if the system/tools already fill the usable
input budget; verify small allocations, or turn automatic compaction off for them.

New sessions place the native environment block (model identity, workspace,
platform and date) at the beginning of the first user message, after shared
system instructions and the template's tools. The exact block is frozen for the
session, including resume and compaction. The frozen date describes when that
session began; a new session picks up the current date. Pre-existing sessions and
sessions whose creation time cannot be verified keep the previous system layout. Private
`.nurel/cache-layout/` records retain that admission decision; they are not
evicted. Preserve this metadata when moving a session between machines. Removing
it can lose the cached layout and require a reread, but does not remove history.

A summary request continues its own session's last request: the harness sends it
with that request's system prompt, tools and template settings (keyed by the
session the runtime reports). When the outgoing history still matches that request,
the server can reuse its cache for it; a moved reasoning cutoff, unavailable media or
an emergency shrink changes the history and can force a reread. A summary for a
session with no earlier request on that model and slot is sent unchanged.

The normal request's leading system messages, tool definitions and template
settings are also saved under `.nurel/summary-prefixes/`, so manual or automatic
compaction after a restart can restore that same prefix. Ordinary conversation
history comes from the native session store and is not copied into this cache;
HTTP headers are not saved, and the server/model/slot/session identity is hashed.
Each workspace retains at most 64 records of at most 1 MiB each, written
atomically with private file permissions. Missing, malformed, oversized or
unavailable records fall back to the native summary request. This cache does
not guarantee that the inference server still holds its matching checkpoint.

For native image-capable models, the harness restores images that the runtime
replaces with text during compaction. Each restored position must match the
current native file part's identity and bytes, and every other byte of the cached
prefix must match. Images come from the current native session; the prefix cache
stores only their identities, positions and hashes. With a matched prefix, current
file identities absent from the previous native transform identify new tool images;
only those append to the new summary instruction. Missing or mismatched prefixes
keep the native placeholders unchanged.

When the same inline images have already been processed, compaction sizing uses
the server's measured input tokens plus estimated text changes. llama.cpp timing
counts include cached tokens; standard response usage supplies input counts for
other providers, including Ollama. Encoded image transport is not counted as text
in that measured path. Changed or unmeasured images, such as the render a tool
returned just before the context filled, count by the pixel size their header
names: a token per 12 × 12 pixels and at least 1,024 per image, above what
common vision models charge at review size. Only an image whose header names no size counts by
its encoded length. This is not an exact visual tokenizer or a guarantee that new
images fit.
Critical measurements flush before the terminal response is delivered, with a
250 ms bound; unavailable storage loses the optimization while preserving output.
Usage-derived text ratios outside 1.5-8 characters per token are ignored. Providers
must report total input usage including cached tokens; verify Ollama cache-hit
usage on the serving runner before relying on its visual input measurements.

The cache layout plugin keeps a queued user's text identical on later turns and
process resumes. Installed runtime 1.4.3 temporarily wraps a message received
mid-task in a reminder; the plugin removes that wrapper only when it matches
the stored original message and part exactly. This also removes the runtime's
temporary "Please address this message and continue with your tasks" nudge on
the queued message's first request, so its text stays stable on every replay.
User-authored tags, synthetic
instructions and attachments remain intact. If the native lookup fails, the
message is sent unchanged. All queued-text lookups share a two-second hook
deadline even if the native SDK ignores cancellation; a late response does not
change an already rendered request.

Legacy sessions retain the native environment block after shared instructions
in the same system message. New sessions use the frozen first-user layout
described above, so templates rendering tools between system and user messages
place the shared tools before environment paths. Actual cache savings depend
on the server template and checkpoint policy. Agent permissions, frozen
assignments and tools are unchanged.

A summary request that would not leave room for its reply (16K tokens, at most half
the context, or 20% of the context capped at 32K) is shrunk for that request only:
earlier reasoning first, then earlier tool output, keeping the newest fifth of the
history's messages verbatim. A shrunk request changes the history, so the server
re-reads it; one that fits only reads the summarize instruction. Sizes use the
session's characters per token measured from the server's counts on its last
completed request, or about 3 characters per token before any measurement. On a
512K slot this lets the automatic summary at 80% go out unshrunk. A request
that still does not fit drops the current reasoning, then the images (each named
by a placeholder), then gives up what the summary needs least, one step at a time
and only until it fits: tool output in the newest fifth keeps its first and last
1,000 characters with a line naming what was cut, oldest first; long replies the
same; then the tools carried for cache reuse; then whole messages, oldest first,
behind a note saying how many (in a serialized conversation, its oldest entries,
reasoning first); then the system prompt. The newest user message and the
instruction always stay. The anchor block the summary keeps is read from the whole
request, so the paths, commits, errors and user messages of what was cut survive.
Only a request whose instruction and newest user message alone overfill the
context is refused; the refusal asks for a new session.

For streaming chat-completions compaction, the harness accepts a summary only
after a complete `stop` with visible text. Length-limited, empty, reasoning-only,
filtered, tool-calling and disconnected replies fail compaction. No successful
finish is forwarded for those replies, so runtime 1.4.3
keeps earlier active history, including after explicit resume. The harness does
not retry within that attempt, but the runtime reattempts a pending compaction when
the session resumes or receives the next message, and fails it the same way until
something changes. Run `/compact` to try again.

A failed summary (refused, cut off or interrupted) still has runtime 1.19 keep the
tail its marker chose, and the runtime then shows the model only that tail and what
followed, until a summary succeeds. Each such request, normal or summary, gets the
hidden turns back: NurelCode reads the stored session (bounded, validating each
record's session, part identities and the failed summary's lineage, and leaving out
a pending revert), and restores the request's history from it without the failed
summaries and their markers. No stored record is changed, and no `/undo` is
needed. Only when the stored session cannot be read or validated is a summary of
the hidden tail refused, and `/compact` tries again. Automatic compaction (on by default; about 419K
tokens on a 512K slot) compacts before this point. Ordinary model turns keep their
existing output-limit behavior. This
guard checks completion, not the factual quality or completeness of a summary.

### Prompt cache

A local server reuses the part of a new request that matches the prompt it last
processed; anything after the first difference is read again, which on a long
session takes minutes. NurelCode keeps each session's prompt start byte-identical:

- The first request of a session freezes its system prompt and tools (private
  `.nurel/prefix-state/`, keyed by a hash of the session id). Later requests send
  those, even after a restart. A change (an edited `AGENTS.md`, new skills, a
  reworded agent or tool description, a registry change between launches) reaches
  the model as a note added to the latest message when it arrived, and stays there
  on later requests and in summary requests. New tools join the end of the list; a
  tool whose parameters changed is sent as it is now. A summary or undo, which
  rewrites the history anyway, or a switch to another agent starts from the current
  prompt. Forks start from their parent's frozen prompt.
- Old tool results are not pruned by default (`compaction.prune: false`): pruning
  rewrites the middle of the cached conversation. History shrinks when it is
  summarized near the context limit.
- Earlier reasoning is kept in the rendered prompt (see Generation controls).

`nurelcode cache [--days N] [--json]` reports why servers still re-read prompts.
NurelCode fingerprints every request (hashes of the system sections, tools,
template settings and messages; never their text) and logs, per finished request,
where it first differs from the session's previous one beside the cache counts the
server reported (`.nurel/cache-log.jsonl`, rotated at 8 MiB). A miss is a request
that re-read more than 2,048 tokens of the previous prompt. Causes on NurelCode's
side name what changed (system section, tool, pruned result, removed reasoning,
rewritten message); when the prompt matched, the cause is the server's: a template
that dropped earlier reasoning, a pinned slot that served another session, an
idle eviction, or an unexplained server miss. Servers that report no cache counts
(SGLang without `--enable-cache-report`) have no measured misses; prompt changes
on them are listed separately. The TUI's request timing shows a miss's cause too.

### Workflow status in the terminal UI

The launcher loads a local TUI plugin using a temporary private config.
The prompt shows the coordinator's session status and running specialists. In macOS Terminal
it also says `ctrl+v pastes images` (the runtime's `input_paste` key, as you bound it):
Terminal's Cmd+V sends nothing while the clipboard holds only a picture, and that key reads
the clipboard itself. Elsewhere the home screen's shortcuts list it as Paste images.
The live sidebar is described in
[Mission control, the live sidebar and themes](#mission-control-the-live-sidebar-and-themes);
if no theme can be loaded, the earlier **Agent team** panel is shown instead. Default
thinking/output settings, endpoint addresses and exact counts live in an agent's details
(click it in the sidebar, Mission control or the home screen's team line).
Duplicate context/cost summaries, disabled MCP entries and the runtime version footer
are hidden; task lists and changed files remain. Tool connection failures still appear
with a `/status` hint.
Toggle the sidebar with the runtime's sidebar shortcut
(normally Ctrl+x then b). Mission control and `/workflow` work even when the sidebar is
hidden. Status is scoped to the displayed session and tracks native `task`,
background native tools and workflow MCP calls, including running child sessions.
Pinned models display their assigned slot IDs.

Each coder's sidebar line shows its current task and, when the task has stopped, why;
the sidebar counts tasks per pipeline column and Mission control lists them by column.
Coders do not appear as ordinary read-only specialists. `/workflow` lists the saved
tasks by stage with their history, and a task's details show its frozen
model/endpoint/slot/context, branch and candidate, request and tool budgets, queue
position, recorded review verdict, broker-run tests, integration diagnostics and its
latest message. A recorded verdict alone does not prove the reviewer finished.

The task view reads the current coordinator's durable metadata on relevant host
session/completed-tool events and saved metadata changes, coalesces bursts, and
reconciles every five seconds while viewing a session. Native 1.4.3 restricts its
UI event stream to the main directory, so bounded directory-stat subscriptions
also notice atomic metadata updates from agents in other worktrees. These check
directory timestamps every 250 ms, without reading JSON or transcripts at that
frequency; unchanged metadata causes no refresh. It uses the host's existing
event stream, makes no
inference requests and fetches no transcripts. Active tasks are rebuilt after
restart; terminal tasks referenced in recent already-loaded tool results remain
available in `/workflow`. At most 20 task details are shown, with an explicit
omitted count; `nurelcode team log` provides history. Missing team state creates
nothing, while unreadable/damaged state is shown as unavailable. Inspecting tasks
does not consume mail or reconcile/release generation lanes.

An unreadable task record is reported separately, with up to 20 diagnostics in
`/workflow`, so valid tasks stay visible. Foreign task snapshots are not loaded.
A deleted whole team store becomes an empty view; partial damage is never
rebuilt. `/workflow` opens with its saved snapshot immediately and refreshes in
the background. Reviewer details show that review's frozen model, endpoint,
slot and context, even if the registry changes later. Leaving a session pauses
metadata subscriptions; closing the UI does not wait for a pending metadata
read, whose eventual result cannot publish after disposal.

Task, candidate, lane and mailbox observations still share the short metadata
lock. A local Node measurement with 20 queued tasks, no reviewers and a warm
filesystem cache measured 31.8 ms median / 41.5 ms p95 for the complete read,
including lock acquisition and release (12 samples). This is metadata cost,
not inference throughput or a maximum under contention. Retaining the lock
preserves coherent candidate evidence; bursts coalesce rather than reading JSON
at subscription frequency. Canonical ancestor checks share one stat per unique
path per refresh.

Usage is per agent's current/latest child session, not a sum across reviews or a
live estimate while the model is generating. Cached input and reasoning output
are included, matching the runtime's context accounting. K means 1,024 tokens;
an agent's details provide exact counts and cache breakdowns. Unreported usage shows
an em dash instead of zero. The serving model's discovered context limit is used
for each agent. Restored child metadata is fetched once without inference;
subsequent message events update it without polling or downloading transcripts
on every render. Active sessions keep their UI until the next launch.

`enabled` means configured; it is not a health guarantee. `done` and `error`
describe the last call in that session. Stored aborts show `interrupted (restart
or cancel)`; an unfinished child says it may still run in another process. A
foreign runner shows `running in another nurelcode process`. Failure labels show
the cause without spending their width on the task ID; the agent's details include the
full error. Failed cancellation remains a failure, not a successful stop.
An interrupted collection says `interrupted (collection stopped)`; it does not
claim the review failed or stopped. A foreign-process cancellation refusal says
`cannot cancel: started by another process`. If the runner cannot be recorded,
the review says `not started: runner not recorded`; unreadable records point to
the agent's details for the full path and recovery instructions.
Changes take effect after restart.
An agent's details also show its latest streamed chat request's timing
and a separately labelled latest summary when its session and model match.
Configured native chat models are observed with their default generation settings;
custom sampling settings are not required. Models outside the configured roster
and non-chat requests have no timing entries in the dialog.
For llama.cpp, `new tokens` means `timings.prompt_n` (newly processed input),
`cached` means `cache_n`, and server read/generation durations come from
`prompt_ms`/`predicted_ms`; these are [llama.cpp's reported metrics](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md#post-v1chatcompletions-openai-compatible-chat-completions-endpoint).
Providers without those fields show only observed wall times. First byte includes
server waiting, prompt processing and transport; it does not isolate queue time.
First output includes reasoning or tool output, and output span includes stream
delivery/consumer delays; neither is a pure decode-speed measurement or tool time.
`low cache reuse (continuation)` means fewer than half the prompt tokens were
cached after a previous completed request to the same session/model/slot in this
process. It is a diagnostic hint, not proof of a broken cache. Fresh requests and
the first normal request after compaction are not flagged. Timings describe the
server response, not whether the harness accepted its answer or summary.
The snapshots contain only IDs, counters and durations: one small latest file per
agent (plus one for `compaction`) under the project's `.nurel/timings/`, read only
when the dialog opens. Another session's newer snapshot replaces the old one;
session/model mismatches are hidden. HTTP errors and nonstreaming responses do
not replace these snapshots. Nothing is sent to a telemetry service, and removing
this directory only clears the local timing display.
An agent's details also show up to five of its recent tool calls, newest first,
with elapsed time and explicit error/interrupted labels. These durations include
permission waits; `task` and `workflow_agent_result` also include waiting for
children. They overlap and are not added into a session total. Progress metadata
cannot reset the observer's start clock. Running tools show an **observed running**
lower bound from the current TUI, not a recovered or exact start time.
The observer keeps at most 128 open joins and 32 finalized calls per agent.
Only finalization writes a snapshot (`AGENT.tools.json`), with at most one pending
newest write per agent; before/progress events do not write. A tool missing its
start or end is unavailable. Native interruption can report idle before its final
tool error, so idle cleanup allows a bounded five-second grace period; deletion
cleans immediately. Diagnostic errors never fail the tool. Records contain only
IDs, model reference, tool names, timestamps, durations and status, not arguments,
output, error text or credentials. These are best-effort local diagnostics, not
an audit log. Another session's latest file replaces the previous one and is
hidden when the owner does not match. Server queue time remains unavailable until
the server exposes and validates a per-request measurement.
Use `run --no-status` to disable the status TUI plugin (local timing observation
remains enabled). An existing `OPENCODE_TUI_CONFIG`
is preserved: add the absolute `file://.../packages/workflow/src/tui.jsx` URL to
its `plugin` array to enable the display. The launcher supplies its roster via
the environment; no keys are included. Global and project TUI settings still
load normally when the launcher supplies its temporary config.

`doctor` verifies active upstream IDs and configured slots. `doctor --probe`
and unpinned default launches also perform streamed text generation, a tool call
with fragmented argument reconstruction, and tool-result continuation for tool-capable models.
`run` stops when a required check fails, with a one-line summary of the failing models.
`--skip-checks` is an explicit override. When a llama.cpp server answers 503 because it
is still loading its model (for example after a restart), `run` waits up to 15 minutes,
showing the elapsed time, and then runs the checks; Ctrl-C cancels. `doctor` reports
the state immediately. During a session, a 503 without a retry hint from any provider gets a
3-second `retry-after-ms`: runtime 1.4.3 would otherwise retry it on a doubling delay
with no upper limit, leaving sessions idle for many minutes after the server is back.

In a terminal, a launch does not wait for these checks: the UI comes up at once and the
nurelcode process that started it runs them beside it (loading waits, doctor without
inference unless `--probe` is given, model sync, context limits and the runtime version),
writing their progress to `.nurel/connect/PID.json` in the workspace. Until they finish (and
while the runtime itself is still starting), the top of the home screen shows the team coming
up in place of the logo: each agent's avatar moving as its server is asked, loads its model or
answers, with its name and state below; the prompt under it takes typing all along. The home screen
below the prompt and the foot of the sidebar show `Connecting to your agents… 4/7 ready`;
each agent's sidebar row, Mission control card and home-screen entry shows `connecting`,
`loading` or `unreachable` until it is ready; and while main's server loads, the prompt
says a message sent meanwhile will go once it is ready (the runtime retries it). What the
launch has to say (models that cannot serve and their servers, the project's notes and this
session's) arrives as one short toast of at most three rows, such as `6 models unavailable: 4 on
192.0.2.21:8088, 2 on 10.0.0.5:11434 · 2 other notes` and `/notes shows them in full`, again
when the checks add theirs. `/notes` (Launch notes in the command palette, and the sidebar's
`N launch notes · /notes`, amber while a note asks something of you and muted while every note
only says how the session runs, such as `--allow-all`'s) lists every note in full by group, each
with what to do, scrolling on any terminal from 80x24 up; `/connections` shows each server and agent as it is now. Models
that fail alike on one server are one note naming every model there and who uses it, which is
also the one line a launch without the UI prints for them. If main's model cannot be used, the
UI says so and `/models` switches main to another model; Launch notes names the configured
models that answered.

Before the runtime draws anything, nurelcode shows its own loading screen in the current theme
(within about a tenth of a second of the command), saying what the launch waits for: `starting
the runtime…`, or the runtime's upgrade, or another launch preparing it. The runtime starts on that
screen. On runtime 1.19 its terminal UI then draws at once instead of waiting until the runtime
has loaded its agents: NurelCode's view of the team says `loading agents…` until the runtime
answers, then `connecting to models · 3/5 ready`, and the rest of NurelCode's UI (Mission control,
the sidebar, its commands) loads beside the runtime's own start. What the launch prints meanwhile
(warnings, an error) appears in the shell as before. `nurelcode startup` shows when each step of the
latest launches ran (the launcher's steps, each plugin's import and start inside the runtime, the
first frame and when the chat showed) and the slowest steps; every launch records this in a small
file under `~/.local/state/nurelcode/startup`, the latest 20 kept.

A launch never waits on what an earlier one left behind. The plugins backed by a Nurel Connect role
(`@image`, `@video`, `@video-edit`, `@mesh`) start from the last connect document and the
image, video and mesh capabilities saved separately for each gateway and account in
`connect-cache.json` beside the registry, so a gateway that is down or slow never holds the launch;
the launch's checks read it again in the background, and a role that appeared or went since applies
at the runtime's next reload, which NurelCode asks for once nothing runs. The runtime's own locks
(`~/.local/state/opencode/locks`) that a killed runtime left, which held the next launch on
`Loading plugins…` for up to a minute, are cleared before the runtime starts when their holder is
gone: its pid is no process now, or another process that started after the lock was taken. A lock a
live process holds stays, and each one cleared is a line in `nurelcode startup`. The runtime ends with
its launcher even when the launcher is killed outright (SIGKILL, or an SSH connection dropped without
tmux): it watches the launcher's pid and start and ends as a closed terminal ends it, while a
launcher that lives on (tmux detached, the first launcher of a `/restart`) keeps it running. Bun
unpacks the runtime's native libraries (about 19 MB on Linux, 9 MB on macOS) at every start, under
new names, and never removes them: NurelCode gives Bun's own temporary folder (`BUN_TMPDIR`, not
`TMPDIR`, so the runtime's, its tools' and NurelCode's other temporary files stay where they were)
the folder `~/.cache/nurelcode/runtime-tmp`, and each launch removes there the libraries that no live
process has loaded. A `BUN_TMPDIR` you set yourself is kept and never swept.

The checks then keep following the session until it ends, metadata only (model lists, `/health`,
a gateway's connect document; never a prompt). When an agent's model changes, from the agent
manager, `nurelcode agent update`, model sync or a gateway's event, that model is checked again
at once: its card, details, sidebar row and Providers line go `connecting`, then `ready`,
`loading`, `standby` or `unreachable`/`unavailable` with the reason, without a restart (an agent
whose change waits for `/restart` shows the check of the model it was moved to). A server that
cannot serve, or whose followed model cannot, is asked again after 15 s, then twice as long each
time up to 2 minutes, one check at a time, so one that comes back shows ready on its own; a ready
server is asked every 2 minutes, so one that stops answering shows. Main shows the state of the
model its chat actually runs on (main's, or outside the terminal UI the one a message asks for), never plain `idle`
while that model cannot serve. A model on a Nurel Connect gateway has the state the gateway's
connect document gives it: ready (or busy), `loading` or `standby` (requests wait for it), or
`unavailable` when the gateway has it offline or no longer offers it, with the gateway's reason;
a role (`@coder`) is named after the model answering for it now. `/connect-roles` (also
Connect roles in the agent manager, and named in `/connections`) lists each role with its chain,
whether it is your key's choice, the operator's or the gateway's default, the model answering it
now and its context; choosing a role builds its chain model by model from the gateway's models
(running ones first; one without tool calls is refused for a role agents use) and saves it for
your key, or goes back to the gateway's choice. The registry follows at once and the cards name
the new model without a restart, as `nurelcode connect roles set` does from a terminal. Model pickers (agents, main and
council members) list the models running now first and mark the others "not running now" with
why (not served by its server now, unreachable, standby or offline on the gateway); nothing is
removed from your registry. Beside the
checks the launch times a few program starts (`git --version` through NurelCode's git and
the git on your PATH, and `node --version`; about 0.1 s on a healthy machine, a second at
most). When a program's median start is over 150 ms, the launch's toast counts it and
`/notes` says which one and how long (`/connections` lists every start timed), that NurelCode already puts Apple's git first on the PATH of what it runs,
and that adding your terminal app under System Settings > Privacy & Security > Developer
Tools stops macOS checking every start; the result is kept in `start-cost.json` beside the
registry for the team's gate watch. A launch
starts with the context limits read last time (`context-cache.json` beside the registry),
and says when a server's allocation changed and a restart applies it. Scripted launches
(stdin or stdout not a terminal, a runtime subcommand such as `-- run`, or `--no-status`)
still check first, as described above.
Launches set `PYTHONUNBUFFERED=1` unless you set it yourself, so a long Python test run
shows its output in the bash tool while it runs; the coordinator is told to filter long
output with `grep --line-buffered` rather than plain `grep` or `tail`, which show nothing until
the command ends.
Checked launches and `doctor` also compare the runtime's version (cached per executable)
with the pinned 1.19.4 and warn in one line on a mismatch. A launch on the private
runtime at another version upgrades it first, once (about 20 seconds with npm); if the
upgrade fails, or a session still runs on that runtime, it runs the installed version,
which NurelCode still supports, and says why in one line. A runtime named with
`--runtime` runs as it is.
For llama.cpp, enable tool support with the appropriate model chat template and
`--jinja`; a server that responds to `/models` alone is not sufficient evidence.

The sidecar runs tool calls sequentially to avoid concurrent local model loads.
Native subagents use the runtime's existing scheduling; explicit background tools
let separate parent/child sessions overlap. Provider capacity and Ollama
residency are still controlled by their servers. This layer adds no distributed
scheduler, GPU memory manager, model downloading, or server process management.

Run validation from this package directory:

```sh
npm test
bun typecheck
bun run check:ui
```

Tests exercise activation, launch environment, MCP stdio, API request contracts,
SSE/tool-result behavior, authentication, image artifacts, and workspace bounds.
Slot tests also verify routing, real allocation checks, bounded background
admission, result collection, errors and cancellation. An optional installed
runtime test uses a controlled in-process Fetch fixture, with no sockets or
inference service, to verify native parent/reviewer overlap, read-only child
tools, uncapped output, and the child links used by UI status:

```sh
NURELCODE_TEST_OPENCODE=/path/to/opencode npm test
```

The installed Ollama review fixture keeps the reviewer unloaded until the coder
submits. It checks prompt-free loading, the discovered allocation, the native
read-only review and verdict, and the broker check through injected Fetch. It uses
no listening server or live inference endpoint.

An optional native TUI stress check uses Python 3 and POSIX pseudoterminals:

```sh
NURELCODE_TEST_OPENCODE=/path/to/opencode npm run check:tui-resume
npm run check:tui-resume -- interrupted-stream
npm run check:tui-resume -- --help
NURELCODE_TEST_OPENCODE=/path/to/opencode npm run check:tui-agents
NURELCODE_TEST_OPENCODE=/path/to/opencode npm run check:tui-agents -- --primary-switch
NURELCODE_TEST_OPENCODE=/path/to/opencode npm run check:tui-agents -- --openrouter-switch
NURELCODE_TEST_OPENCODE=/path/to/opencode npm run check:tui-agents -- --cards
NURELCODE_TEST_OPENCODE=/path/to/opencode npm run check:tui-agents -- --setup-failure
NURELCODE_TEST_OPENCODE=/path/to/opencode npm run check:tui-agents -- --proposals
NURELCODE_TEST_OPENCODE=/path/to/opencode npm run check:tui-paste
```

The agent-manager check drives `/agents` through keyboard input: edit a
pre-filled description, change models, enable/disable, reject an invalid name at
the name step, accept its pre-filled correction, add an agent and confirm its
removal, then change main's model and see it wait for `/restart`. It checks saved settings, preserves other definitions and verifies
the dialogs do not submit coordinator chat requests.
The primary-switch scenario enables a coding team, starts a fresh chat on a named
primary agent, then uses Tab to switch nurel → primary → nurel in one session.
The openrouter-switch variant uses a LAN coordinator and an OpenRouter primary
agent through the real provider SDK with injected Fetch and a dummy key. It checks
fresh admission, same-session switching, authentication, destination/model routing,
no LAN slot on cloud requests, and removal of internal team headers before transport.
Each scripted conversation calls team status, reads a private fixture file and
accesses the goal ledger;
native admissions and provider requests establish the agent, model and slot.
The cards scenario sends real terminal mouse press/release events, opens details,
changes the main agent's icon and color through the manager, and checks immediate
redraw and persistence. The setup-failure scenario runs a failing setup under
manual merge: the task goes on, and its coder starts with the setup's output on its
assignment and tells main with workflow_message what the setup needs. The busy main
hears of that and of the coder's unsubmitted turn in its task call's result (no
wake, and nothing urgent from NurelCode itself), then cancels the task and starts a
replacement with corrected setup in the same turn. It checks the old frozen
settings, budgets and setup record, actual task-tool results, and the replacement
coder's native final response.
The proposals scenario approves one change and rejects another, verifies only the
approved change reaches the registry, and checks the sidebar's pending count.
A damaged proposal record is ignored without breaking the manager or submitting chat.

`npm run check:remote-docker` checks saving files from the Files panel against a separate
machine. It builds a Linux image (Docker, and network for npm) with this checkout and the
pinned runtime, and serves a git project from a container published on 127.0.0.1 only.
Then it attaches the real terminal UI from this machine, which has no copy of the project,
and reads every save, conflict, revert and new file inside the container. It uses fake
inference and removes the container and image afterwards; Docker keeps the runtime install
in its build cache for the next run. `npm test` never runs it.

`npm run check:remote-resume` checks `nurelcode remote` over a real ssh connection, in about a
minute once Docker has the image's layers. The same Linux image runs sshd on 127.0.0.1
only, with nurelcode installed for its user and a fixture model server on its loopback; this
machine signs in with a key made for the run. The real terminal UI must draw at once and never
leave the screen blank for more than about a second while it attaches, show the sidebar as this
machine's settings have it (the container keeps its own), follow the terminal's width as it
narrows and widens, hide and show the sidebar with Ctrl+X B, chat, reconnect by itself after the
container drops the connection, and start the host again when it is killed in the middle of
main's turn. Back on the same chat, in the sidebar and width it had, it must say main's turn was
interrupted, resume it with Ctrl+X I, and never show the runtime's name. Attached again with no
look carried, the sidebar is hidden as the container saved it, and the chat names Ctrl+X B, which
shows it and hides it again. `npm test` never runs it.

A reply cut short that way keeps the text it had streamed. The runtime stores a reply's text
only once the text ends, so NurelCode keeps the newest text of each streaming reply in
`.nurel/partial-replies/` (written at most once a second, removed as soon as the runtime stores
the text) and writes it into the stored reply when the host starts again: the chat shows the
reply as far as it got, and the resumed turn continues from it. A record another running
NurelCode process wrote is left to that process. `test/partial-reply-runtime.test.js` kills a
real server in the middle of a reply to check this.

Real-browser tests select a browser only on Linux. macOS test runs skip them even when a cached
headless shell or an explicit browser override exists; discovery-only tests use inert files.
`npm run check:browser-docker` runs the real-browser tests on Linux in Docker, so no browser
starts on this machine. It builds an image (network needed for its packages) with Node 22,
Debian's Chromium, git, the pinned runtime and a copy of this checkout, then runs every test file
that calls `testBrowser()` one at a time in a container without network. Any failure, a file
that reports nothing, or a test skipped for want of a browser fails it; other skips (Godot,
macOS) are listed. The TAP log and summary stay in the printed evidence folder; the container and
image are removed. `npm test` never runs it.

The resume stress check uses synthetic SQLite sessions, exercises three terminal
sizes, opens `/workflow`, and verifies clean keyboard exit and unchanged stored messages and
parts. Cases cover a small session, 1,200 stored messages with a compaction
boundary, 512 KiB reasoning plus 2 MiB tool-output blocks, real stream cancellation,
and 120 native tool turns while the TUI keeps its existing 100-message window.
The cancellation case checks both the transport abort and stored
`MessageAbortedError`, then opens `/workflow` afterward. All inference is scripted
inside the isolated runtime; no live sessions or inference services are used.
The printed temporary directory retains synthetic SQLite, bounded ANSI captures,
key/transport traces and `summary.json`. Its private environment handoff is
removed immediately after loading. Timings include terminal negotiation and are
observations, not performance guarantees. This checks the native PTY/rendering
path; it does not reproduce a specific Terminal.app or IDE terminal service.

The fixture verifies harness behavior, not real model quality or server speed.
It requires an installed runtime and its plugin API.
Fixtures require the tested runtime version and seed both isolated plugin
directories and their dependency locks from its installed API. They fail if
runtime logs show npm reifying dependencies, keeping validation independent of
package-registry availability.
Overlap uses an explicit request handshake rather than sleep durations. Every
test child has a deadline below its enclosing test timeout. A failed runtime
test retains its isolated workspace and writes diagnostics under
`$TMPDIR/nurel-runtime-failures/` (or the system temporary directory): child
stdout/stderr, exit/deadline metadata, provider request traces and the newest
the runtime's log tail. The failure prints both paths; successful fixtures clean up.
The installed runtime 1.4.3 CLI also accepted the generated configuration via
`debug config`, preserving the main/review routing and read-only permissions.
The local TUI plugin was also loaded in that binary: the prompt status,
workflow dialog and session sidebar rendered in an isolated smoke workspace.
An isolated native inference smoke test with an in-process HTTP fixture also
verified that GLM requests omit both `max_tokens` and `max_completion_tokens`
when server output mode is enabled.
The HTTP contract tests use an explicit in-memory Fetch transport, so they work
in restricted sandboxes. The `typecheck` script performs JavaScript syntax checks;
live server checks and end-to-end delegation through the runtime remain necessary
before production use.

This development session cannot reach LAN or localhost services from its
sandbox. The user verified the GLM streaming/tool probes from their terminal,
and the installed Qwen manifest declares vision and tool support. Runtime
context and end-to-end specialist inference still require local verification.

## Optional REA analysis

REA is a project-scoped feature inside the existing harness. It is disabled unless
the project has an enabled `.nurel/rea.json`. Ordinary launches do not start,
probe or install Docker/REA. Models, slots, background jobs, coding tasks and
formal reviews retain their existing owners and scheduling.

Build the optional runtime explicitly from the harness checkout. This downloads
the Node base image and pinned REA package; it does not change host Node:

```sh
docker build --iidfile /tmp/nurel-rea-image-id -t nurelcode-rea:6.4.0 packages/workflow/rea
```

Then, from the project you want to investigate, select an existing enabled native
reviewer and the immutable image ID printed in `/tmp/nurel-rea-image-id`:

```sh
nurelcode rea enable --agent code-review --image sha256:YOUR_64_HEX_IMAGE_ID
nurelcode rea show
nurelcode rea enable -h
nurelcode rea disable
```

Enable/disable applies on the next launch. Start a new session when enabling it
to avoid changing the system prefix of an existing large conversation. These
commands change only private, ignored project settings, never the shared registry.
Enable reuses saved settings when flags are omitted. Optional `--deadline-ms`,
`--memory-mib` and `--cpus` bound an investigation and its container; defaults are
15 minutes, 4096 MiB and two CPUs. The deadline includes the reviewer's thinking
between REA calls; override it for shorter investigations or slower models.
Each investigation admits at most 128 calls.
At most two active or unsettled containers are admitted per project, across
harness processes; finishing one with verified cleanup releases its capacity.

Ask NurelCode to delegate a bounded REA investigation to the selected reviewer.
Its existing background agent path runs concurrently when that reviewer is
configured for background work; otherwise the native task path waits for it.
The reviewer uses four scoped tools: catalog discovery, an operation call,
evidence paging and finish. Main sees only ordinary delegation controls, and
neither coders nor formal review worktrees receive REA tools. The full upstream
tool catalog is never placed in a model's tool schemas; the child fetches an
operation's actual input schema only when needed.

The child follows an evidence workflow: bounded question, observations,
falsifiable hypotheses, focused traces, explicit unknowns, then findings and
verification steps for the coordinator. It cannot edit the target. Phase one
admits static JavaScript/Electron and managed-artifact analysis plus the evidence
ledger. Target execution, network/device operations, arbitrary exports and
external decompilers are excluded. Linux containers do not provide macOS-only
Hopper, DMG mounting or UI automation; the initial image bundles no Ghidra/IDA.

Each child owns one REA connection and container, using its reviewer's existing
model/slot. The container mounts the canonical project read-only at the same
absolute path as on the host, and mounts only that investigation's evidence
directory writable at `/nurel-evidence`.
The initial catalog reports the host/container project mapping. REA input paths
use ordinary absolute project paths (for example, the real
`analyze_javascript_application` argument is `input_path`); native read tools
continue using host paths. Networking is off, image pulls are
disabled at runtime and host UID/GID are retained. RO access includes project
files, so select a workspace appropriate for the investigation.

Canonical responses and exported bundles live under `.nurel/rea/job-*`.
Large tool replies return at most 6000 characters initially, with the evidence ID,
record ID and planned bundle path; subsequent pages contain at most 12000 characters.
An input-schema lookup excludes upstream output schemas. `finish`
exports `bundle.json`, closes REA, and independently verifies/removes only the
container whose exact identity and owner label match. Provider acknowledgement
and Docker container settlement are reported separately. Idle/dispose also
attempt cleanup. A timeout or cancelled promise is never treated as proof of stop.

A clean restart can import the last exported bundle, restoring retained evidence
references. Before a new investigation starts, recorded containers from crashed
owners are recovered using exact owner/name/ID and canonical workspace labels.
A container belonging to another live root is retained. Recovery is idempotent;
unknown ownership or failed cleanup remains quarantined under `.nurel/rea/state`
and refuses duplicate startup. Inspect the recorded container and evidence before
operator recovery. Saved responses remain readable
without starting Docker. Export failure is explicit; incomplete evidence is not
silently presented as a successful handoff. Coders receive the coordinator's
bounded findings and verification instructions through the existing task workflow.

Validation covers real local MCP child processes and an isolated installed
runtime 1.4.3 run with scripted inference and a fake Docker executable: native
delegation, schema scoping, canonical evidence, export/import, cancellation and
owned cleanup. The lead independently tested the real REA 6.4.0 Docker adapter
after the user approved downloads: initialization/catalog, static analysis of 107
files, bounded evidence paging, export, verified container cleanup and fresh-process
bundle import passed, along with RO/network checks. The image includes the required
`procps` package. The actual catalog contains 170 tools, of which 22 static operations
are admitted behind the scoped wrappers. Live DeepSeek and Ollama end-to-end
validation remains a separate gate; scripted inference does not prove model quality.

## Primary references

- [llama.cpp server API](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md)
- [llama.cpp function calling](https://github.com/ggml-org/llama.cpp/blob/master/docs/function-calling.md)
- [Ollama API](https://docs.ollama.com/api/introduction)
- [OpenRouter image generation](https://openrouter.ai/docs/guides/overview/multimodal/image-generation)
- [MCP stdio transport](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports)
## Browse and configure OpenRouter models

OpenRouter is included in new registries. It stays inactive until you select a
model or assign it to an enabled agent. Existing registries without that provider
can browse the catalog; the first explicit import adds the provider.

```sh
nurelcode catalog openrouter --free --tools
nurelcode catalog openrouter --vision --reasoning --context 131072 --sort context
nurelcode catalog openrouter --search qwen --limit 10
nurelcode catalog openrouter import VENDOR/MODEL:free --alias cloud-coder

# Set OPENROUTER_API_KEY in your shell using your usual secret manager, then:
nurelcode model offer openrouter/cloud-coder
# Restart once so main and messages can switch to it (see coding-team limitation below).
nurelcode agent add cloud-review --model openrouter/cloud-coder --disabled
nurelcode catalog -h
nurelcode catalog openrouter import -h
```

Catalog browsing explicitly fetches public metadata and needs no API key. Chat
requires `OPENROUTER_API_KEY` (or the configured provider's `apiKeyEnv`); keys are
never saved in the registry or printed by these commands. Import without
`--offer` to prepare a model before supplying credentials. `--offer` also makes a
tool-capable model one main and messages can switch to after restart, and requires the key.

Filters combine: free, tools, vision, reasoning, name/ID search and minimum
context. Sorting supports name, descending context and ascending input price;
the default limit is 30, with at most 1000 rows per command. Prices are USD per
million tokens; unknown prices are not classified as free. The free filter
requires zero input/output prices and no advertised request/image fee. Free
models still have provider rate limits.

Import uses an exact advertised ID and a new local alias. It preserves main and
all agents, refuses to overwrite an alias, copies capabilities and context, and
sets an output budget up to 8192, bounded by half the context and the top
provider's advertised maximum so the request has input headroom.
Models without tools can be imported for text or vision specialists; the main
model and native coding agents require tools. An explicitly advertised
`reasoning.supported_efforts` profile also enables `/effort`, preserving the
default and excluding disable when reasoning is mandatory. Without that metadata,
effort levels must be configured separately after verification; reasoning support
alone does not establish them. No model is probed or selected automatically.

Coding-team sessions can switch main (`/models`), and outside the terminal UI single
messages, to offered models with dedicated coordinator lanes, including cloud destinations and aliases of the main slot.
Worker slots and unpinned local worker servers remain reserved. OpenRouter's
gateway can serve a coordinator and cloud workers together; sharing its hostname
does not reserve a model slot. Retained tasks keep
their frozen model and lane when the coordinator switches. Restart after offering
a new model to register its lane. Optional offered models whose key is missing
are skipped with a launch warning; they do not block a local main.

Cloud workers keep the configured destination concurrency (default 1); model
switching does not increase it. For two OpenRouter workers at a time, set the
policy before starting their tasks:

```sh
nurelcode team set --concurrency https://openrouter.ai/api=2
```

The metadata contract follows the [OpenRouter Models API](https://openrouter.ai/docs/guides/overview/models).
Model availability, prices and context limits are advertised values and can change.
