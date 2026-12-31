import { homedir } from "node:os"
import { RUNTIME } from "./engine/index.js"
import { COMMANDS, guideTopic, helpPath } from "./cli-commands.js"
import { nurelFolders, rendezvousFolder } from "./folders.js"

// The folders help names, as this machine has them (src/folders.js), under the home from ~.
const shown = (folder) => folder.startsWith(`${homedir()}/`) ? `~${folder.slice(homedir().length)}` : folder
const FOLDERS = Object.fromEntries(Object.entries(nurelFolders()).map(([kind, folder]) => [kind, shown(folder)]))
const MEET = shown(rendezvousFolder())

const common = `Common options:
  --registry FILE   Use another model registry
  --workspace DIR   Use another project folder
  -h, --help        Show help without loading settings or contacting servers
`

const index = `NurelCode — coding with a team of agents

  nurelcode                        Open the current project
  nurelcode -c                     Continue its latest session
  nurelcode -s SESSION_ID          Resume a session by ID
  nurelcode help [TOPIC]           Show this index or open a guide

For options and examples, use nurelcode COMMAND -h or nurelcode help COMMAND.
Try nurelcode agent update -h. In the app, type /nurel-help.

Guides
  nurelcode help gallery           Follow captures in the terminal and browser
  nurelcode help phone             Pair a browser for Chat, Mission and Gallery
  nurelcode help advisor           Follow a meeting with /advisor
  nurelcode help voice             Talk to Main with /talk or edit a draft with /voice
  nurelcode help research          Investigate a goal with a read-only Swarm
  nurelcode help relentless        Continue a goal within a budget or overnight
  nurelcode help council           Ask advisors with /council and /btw
  nurelcode help video             Create and review video, use Studio and LoRAs
  nurelcode help tmux              Detach and reconnect to a terminal

Models and connections
  connect [URL]                    Set up Nurel Connect or check your gateways
  connect roles                    Inspect or change role choices for your key
  connect capacity                 Check load and recent gateway timings
  connect loras                    List available video adapters
  endpoint add URL [--main]        Add a model server and optionally select Main
  scan [RANGE]                     Find model servers on the local network
  key set|list|remove              Manage saved API keys
  discover PROVIDER                List live model IDs
  models sync [--catalog]          Refresh models from servers and the catalog
  model select PROVIDER/ALIAS      Choose Main's model for this project
  model offer|withdraw|vision|strengths
                                   Manage model choices and capabilities
  catalog openrouter               Browse, import or refresh OpenRouter models
  routing show|set                 Configure provider order, prices and fallbacks
  slots configure                  Share a server's slots between agents

Agents and tasks
  agents                           Show specialists and the selected agent
  list                             Same as agents
  agent add NAME --url URL --model ID
                                   Add a specialist and its model
  agent select|update|remove NAME  Select, edit or remove an agent
  activate SPECIALIST              Enable a specialist
  deactivate SPECIALIST            Disable a specialist
  team show                        See the roster, policies and pending changes
  team set|accept|reject           Change settings or decide a proposal
  team pause|resume                Pause or continue work across the team
  team log [--task ID] [--follow]  Follow messages, reviews and task changes
  team stats                       Check time and test costs
  team reconcile|prune|rehome      Recover merges or maintain worktrees
  goal [show]                      Check the goal, evidence and proposals
  goal list|reuse|swarm|relentless
                                   Manage saved goals and automatic follow-up
  lessons [list]                   Review or undo project rules and settings
  testing show|init|trust          Inspect and configure the project's tests
  testing play|baseline            Test real inputs and review visual checks
  permissions [show]               Check or change project permissions
  production [list]                Review production steps and approvals

Plugins and preferences
  plugin list|status|add|remove    Manage local tools and media models
  assets sync [SOURCE]             Refresh the 3D model catalog
  godot test [PATH]                Check and test a Godot project
  godot replay [PATH]              Verify saved gameplay replays
  rea show|enable|disable|archive  Manage optional project analysis
  theme list|set|glyphs|font|test|check
                                   Choose a theme or test terminal support
  effort show|set|reset|verify     Manage model thinking effort
  generation show|set|guard-stops  Inspect output budgets and repetition stops
  compaction show|set              Configure when to summarize long sessions
  tune                             Improve model guidance using recorded runs

Sessions and remote work
  run [OPTIONS] [-- ARGS...]       Launch with options or pass runtime arguments
  host start|status|attach|stop|list|web
                                   Manage a project that runs after disconnect
  sessions sizes|prune|compact|log
                                   Inspect or clean up sessions on this machine
  remote HOST                      Pick a hosted session over SSH from a Mac
  ssh [ssh options] HOST           Use SSH with the Mac companion
  companion install|status|uninstall
                                   Set up the companion for ordinary SSH
  send FILE… [--to TARGET]         Send Mac files over the connection
  transfer SOURCE DEST             Copy files using parallel rsync
  transfer list                    Check recent transfers
  bridge init|show|off             Coordinate with an external peer
  collab post|wait|unread|log      Use the bridge's message board

Diagnostics and maintenance
  doctor [--probe]                 Check active models, optionally run inference
  config                           Print the generated runtime configuration
  context [PROVIDER] [--save]      Read the server's context limits
  startup                          Inspect launch times
  cache                            Diagnose prompt cache misses
  timing                           Inspect model and tool timings
  memory                           Inspect memory use
  benchmark NAME                   Evaluate an agent on review cases
  desktop                         WSL 2 previews, editors, audio and graphics checks
  machine show|set                 Manage machine limits for heavy commands
  lock release LOCK --host HOST    Release a lock after its session ends
  init                             Create a registry without overwriting one
  registry restore [BACKUP]        Restore a model registry backup
  project clear                    Preview a project reset
  version                          Show NurelCode and runtime versions
  shortcut [add NAME|remove]       Show, add or remove a short command
  update [--check] [--to TAG]      Update in place or check for a release
  migrate [--check]                Switch to a separate release checkout
  uninstall [--check]              Remove managed commands and keep your data
  runtime verify --candidate PATH  Check compatibility with another runtime

Examples:
  nurelcode help team set
  nurelcode help plugin video
  nurelcode run -- run "Review the changes"

${common}`

const relentlessUsage = `  nurelcode goal relentless [on|off|status|queue|clear] [ID]
  nurelcode goal relentless on [--research] [--overnight]
        [--run-minutes N] [--turns N] [--tokens N] [--retries N]`

const relentlessGuide = `/relentless follows a confirmed goal in Main. Send a message in Main first.
Open /research, choose Research mode in /relentless, or run
nurelcode goal relentless on --research to investigate a question.
Set the question in /goal and give Main criteria for a useful answer,
such as comparing two designs against a frame budget.
Research manages Swarm for this goal. Available coders take read-only
assignments and challenge assumptions. Main compares the evidence, cites
sources and reports uncertainty. Check /mission for tasks and /goal for evidence.
Use --research with --overnight or custom limits. Queued goals start
without Research. Turn Relentless off before switching modes.

Attached runs default to 120 minutes, 24 automatic turns including final
reviews, 1000000 tokens and 4 turns without progress. --overnight uses
480 minutes, 96 turns, 4000000 tokens and 6 turns without progress.
New runs count fresh input, output, reasoning and cache writes across Main
and direct children, including tool steps in manual turns. Reported cache
reads appear separately. Checks happen between turns.
Keep the project host running to continue after disconnecting. Set 0 for
--run-minutes, --turns or --tokens to remove that limit. --retries takes
1 to 12. Limits stop new turns. Runs still stop for decisions and blockers.
Use status to see progress, queue ID to authorize archiving after independent
verification and starting a fresh copy of that saved goal, or clear to remove
the queue. The whole queue shares the budget. Off stops automatic follow-up
until your next message in Main. Existing tasks may finish.`

const topics = {
  rea: `Optional REA analysis, configured separately for each project.

  rea show                 Show project settings; absent settings mean disabled
  rea enable --agent NAME --image sha256:IMAGE_ID
                           Select an existing enabled native reviewer and local image
  rea disable              Disable this project's REA feature; keep its settings
  rea archive              Move closed investigations and their evidence to
                           .nurel/rea/archive, kept, out of the project's records

Options for enable:
  --agent NAME             Existing native reviewer whose model/slot will be used
  --image ID|REPO@DIGEST    Immutable local image ID or repository digest
  --deadline-ms MS         Investigation deadline (1000-3600000; default: 900000 / 15 min)
  --memory-mib MIB          Container memory (512-65536; default: 4096)
  --cpus N                 Container CPU limit (1-64; default: 2)

Settings are stored privately in .nurel/rea.json in the chosen workspace, without
changing the shared model registry. Disabled projects do not start or probe Docker.
Enable reuses saved settings when flags are omitted. Docker and the pinned image
must be installed separately; these controls never install or pull an image.
The initial image supports Linux-compatible static analysis; macOS-only providers
and external decompilers are not bundled. The project is read-only in the container;
one investigation's evidence directory is writable and networking is disabled.
At most two active or unsettled containers run per project across harness processes.
Closed investigations are pruned as the next one starts: those ended over 30 days
ago, then the oldest while their evidence passes 2 GB. rea archive keeps them instead.

Examples:
  nurelcode rea show
  nurelcode rea enable --agent code-review --image sha256:YOUR_64_HEX_IMAGE_ID
  nurelcode --workspace /path/to/project rea disable
`,
  team: `Coding team settings.

  team show           Print the team roster, worktree setup, tests and lane policies,
                      and any team settings main proposed earlier, awaiting you
  team set [OPTIONS]  Change team settings
  team accept|reject PROPOSAL
                      Apply or decline a team setting main proposed earlier (also in /lessons)
  team reconcile      Finish or close an interrupted merge into the main checkout
  team reconcile --lanes
                      Inspect quarantined model requests without contacting servers
  team log            Show how the agents are working together: their messages,
                      review verdicts and each task's state changes
  team log prune      Delete old days of that log
  team prune          Remove ended task/review checkouts; preserve branches and audit
  team rehome         Bring team records made in another folder here, with their history
  team stats          What the team spent per day and per task: test and setup runs,
                      review rounds, rebases, reused test runs and time to merge; and health
  team pause          Wind the team down before taking model servers down: coders
                      commit their work and stop, and nothing calls the models
  team resume         Continue every paused task from its last commit

In main's chat:
  /team build <request>   Start a build for the requested work
  /team more              Open one fresh batch for the current request and mode
  /team pause [reason]    Pause the coding team
  /team resume            Resume a paused team

Direct implementation, fix and refactor requests open a build automatically.
Default builds start with two slots per enabled coder, at least four. Each
distinct merge for a main criterion restores one slot. Work without a goal
link can restore up to the initial slot count. Failed attempts, side work and
messages from agents restore none. When general slots run out, a reviewed
rejection on an active main criterion can receive one repair per batch.
Main continues the rejected task for the same criterion. The team panel
lists available repairs. Repeated failures still count toward a pause.
Questions and investigations start with four slots by default. If that work
advances the active goal, each distinct main-criterion merge restores a slot.
Reply "continue" to resume a build, including older sessions with reviewed
work for the current goal. Configured task limits still apply. If you chose
explicit refill, use /team more.
A goal you set or confirm uses progress checks without a task count limit.
A replacement proposal waits for acceptance in /goal.

A blocked merge keeps the approved work. Check the task details for the
reason. A ready coder cannot resume through mail. Main can investigate
with a read-only teammate and retry integration once the cause is fixed.
Manual merge and team pause still wait for you.

The tests each task's merge gate runs follow its test tier: see nurelcode testing -h.

NurelCode never pushes: task commits, rebases, merges and main's commits stay in the local
repository until you push, or ask main to. They carry your Git identity; where Git has none,
NurelCode's own commits use NurelCode <nurelcode@localhost> (a coder's names the coder, as in
coder-2 (NurelCode)), and your Git config is never changed. nurelcode doctor says which applies.

Examples:
  nurelcode team show
  nurelcode team set -h
  nurelcode team reconcile -h
  nurelcode team log -h
  nurelcode team prune -h
  nurelcode team rehome -h
  nurelcode team stats -h
  nurelcode team pause -h

Agents become coders with agent add/update --role coder; see nurelcode agent update -h.
`,
  "team prune": `Usage:
  nurelcode team prune [--task ID] [--dry-run] [--delete-branches] [--json]

Merged task and review worktrees are retired automatically after their native
engines and tools settle; a coder's writer worktree is kept warm for its next task
(.nurel/warm/CODER, holding only its cache paths). Prune removes ended checkouts
outright and, without --task, the coders' warm worktrees too (JSON entries with
"warm"). Use prune for older merged, cancelled, timed-out,
rejected or failed tasks, or retry a retained cleanup after resolving its reason.
The root retries a refused cleanup at most three times, spaced ten seconds apart,
and every launch retires what it can.
Active and resumable work, unexpected edits/files, open integration journals and
unconfirmed native activity are retained with an explanation that names what
resolves it. No force removal.
--dry-run reports that plan and changes nothing: no team record, none of the team's
lock files, no checkout file and no branch. It reads the team records without their
locks, as a status does, so its plan is a look at one moment.
An ended task's open private rebase closes once the NurelCode process holding it
ran in an earlier boot of this machine (as for native work below). One whose Git
had not begun, or had finished (as its journal recorded, or visibly: no rebase in
progress and the branch moved onto its target), is closed as it stands: the task
branch keeps the rebased commits, and the original stays as
refs/nurel/rebases/ID/writer-before. One still in progress, or whose branch moved
off its target, has its branch put back at the commit the rebase started from;
what Git had left (the branch, or the rebase's HEAD with a commit of anything it
had not committed) is kept first as refs/nurel/rebases/ID/stopped, and Git refuses
rather than write over an untracked file. The team log names both refs. A rebase
journal that cannot be read, or whose process may still run, keeps the task.
An ended task's checkout can be removed after its process checks pass when
its tracked files match its commit and no untracked file remains outside
its declared artifact allowance or the commit's tracked .gitignore.
Retirement deletes declared disposable artifacts and files ignored by that
tracked .gitignore, subject to the existing path checks. This also applies
to cancelled, rejected, failed and timed-out tasks. Rules only in
.git/info/exclude do not make files disposable.
Kept branches preserve committed work. They do not preserve ignored files:
commit or move anything you need before NurelCode's next launch or a prune.
A task branch that moved on is kept; its checkout must still match that branch
tip exactly, and a branch moved back behind its recorded commit (other than by
the task's own rebase) keeps its checkout.
Task records, snapshots, reviews, checks and transcript identities are archived
and kept.

A task record that cannot be read stops the team from starting and can keep a
running NurelCode from taking up agent changes. Name it with --task (its task ID,
or its file name in .nurel/team/tasks) to set it aside: it moves, bytes kept, to
.nurel/team/damaged, and the team log says where. A record that reads is never
set aside. Without --task, prune does the rest and names each record that cannot
be read with the command that sets it aside (exit status 1).

  --task ID          Inspect/prune one ended task and all of its review checkouts,
                     or set aside that task's unreadable record
  --dry-run          List proposed removals and retained reasons without deleting
  --delete-branches  Also delete the exact task branch after checkout removal;
                     only merged tasks whose reviewed candidate is still on
                     the recorded merge target; keeps all unmerged branches
  --json             Print the structured plan/result

Branches are kept unless --delete-branches is explicitly supplied. Native work
has stopped once its harness confirmed it, or once the NurelCode process that
owned it ran in an earlier boot of this machine, as the boot and machine
recorded with it show: restarting the machine ends every process and all it
started; restarting NurelCode does not. A machine with the same host name
sharing the project has boots of its own, which prove nothing here; while this
machine's identity cannot be read, a record naming a machine counts as another
machine's. A record written before records carried their boot, or one written
before they named their machine, whatever boot it names, is noted, with this
boot, the first time prune or a launch on this machine looks at its task,
together with every other such record of that task (.nurel/team/boot-witness;
--dry-run notes nothing but reports the same), and counts as stopped from the
first launch or prune after the machine next restarts. Any other owner of this
boot needs its confirmed stop. An
old final, a record's age, an ended process or nothing seen running is no
proof: a tool's, setup's or test's command runs detached and can outlive it.
A command left running counts as stopped after the machine restarts, or once
its owner, recorded with this machine, ended and its recorded process group is
gone. On a retry, every stop a cleanup recorded is judged again as above.
Once native settlement is recorded, physical cleanup can be retried offline.
This command loads no model registry and contacts no inference servers.

Team records, checkouts and branches come along; runtime sessions made before the move
(main, coder and reviewer) cannot be reopened in the new folder. Start a new main session
there. Cancel an interrupted task with workflow_task_cancel, then start its replacement
with workflow_task_start continue_from: "TASK_ID", which carries its saved branch and work.
For a submitted candidate, request a fresh review of that same candidate with workflow_task_review.
Moved branches and branches checked out elsewhere are always retained.

Examples:
  nurelcode team prune --dry-run
  nurelcode team prune --task task-YOUR_ID --dry-run --delete-branches
  nurelcode team prune --task task-DAMAGED_ID
  nurelcode team prune
  nurelcode --workspace /path/to/project team prune --delete-branches --json
`,
  "team rehome": `Usage:
  nurelcode team rehome

The team records in .nurel/team name the folder they were made in. A project moved on its
disk keeps its team folder, and NurelCode brings its records along by itself when it opens
there: every record then names the new folder, with its history, and Git's records of the
project's checkouts are repaired. Where nothing proves the records are this project's, moved
here (they predate the team folder identity NurelCode now records, the folder was copied or
moved from another disk, or the folder they name still exists), team features stay off and
say why. Run this in the project folder to bring them here on your word. Records that belong
to another project are moved aside instead: mv .nurel/team .nurel/team.old
This command loads no model registry and contacts no inference servers.

Examples:
  nurelcode team rehome
  nurelcode --workspace /path/to/project team rehome
`,
  testing: `Usage:
  nurelcode testing play
  nurelcode testing show
  nurelcode testing init
  nurelcode testing trust

Risk-based testing for the coding team. Main gives each task a test tier; the merge gate
runs what the tier needs instead of the whole suite every time:

  T0  docs or config only    lint and typecheck when configured, else nothing
  T1  small change           the tests the change affects
  T2  normal change          the tests the change affects
  T3  large or risky change  the full suite

The gate never runs less than the candidate's diff needs (files, changed lines, risky
paths): T0 holds only for a docs-only diff, any other diff runs at least T1, and a diff
that looks T3 runs the full suite unless main waives it (workflow_task_tier, waive: true,
with a reason). Main hears once when the diff raises the gate, and coders and reviewers
can ask main to change a tier. When the affected tests cannot be shown to cover a change
(a changed file no test reaches, too many files, an unreadable file), the gate runs the
smoke tests or the full suite instead.

  testing play   Run test/journey.json from a fresh browser against the project's
                 own web server or Godot web export. Capture each step in /screens.
                 A missing check, blocked input or unmet outcome exits nonzero.
  testing baseline   Show approved frames and the latest integrated comparison
  testing baseline approve VIEW_ID   Pin the last inspected playthrough in this checkout
  testing baseline clear             Retire the current approval
  testing show   Print each command, where it came from, and what each tier runs
  testing init   Write .nurel/testing.json from the commands now in use; never overwrites
  testing trust  Show the commands .nurel/testing.json runs and ask, in a terminal, to allow them

Playthroughs
  Put test/journey.json in the project root. Predict an observable change for
  each real input. Example for a menu and a keyboard-controlled character

  {"version":1,"steps":[
    {"name":"menu","expect":{"visible":["#play"]}},
    {"name":"start","actions":[{"type":"click","selector":"#play"}],
     "expect":{"hidden":["#play"],"visible":["#hud"]}},
    {"name":"move","actions":[{"type":"press","key":"ArrowRight"}],
     "expect":{"delta":{"x":[1,20]}}}
  ]}

  Web apps use the project's serve command. The built-in preview also supports
  index.html linking nearby scripts and styles. Godot uses a fresh web export.
  Launch always uses the normal entry point. There is no URL or query
  override. Keep opponents, hazards and victory conditions active. Use
  a fixed random seed for repeatability and real inputs to reach each state.
  Set optional width and height at the top. Use 2–24 steps, up to 20 actions
  per step and 140 total. Omit actions on launch and check visible or state.
  Every later step needs real input and a result that changes after input.
  Click a unique selector (scrolls into view) or use integer x and y for a
  canvas button. Other inputs are press/down/up with key and type with text.
  For a touch journey set width 390 and height 844. Use
  {"type":"tap","selector":"#play"} or {"type":"tap","x":80,"y":420}.
  A tap enables Chromium mobile touch emulation before the page loads.
  Require a visible result or a measured change. In a team task, an Acceptance
  bullet such as "- View(touch): Tapping Play reveals the HUD." requires a
  before and after visual check on the same phone-sized candidate.

  Expose flat signals on window.__nurelPlay or through window.__motion.state().
  In expect.state use numbers, booleans, strings or numeric [min,max] ranges.
  When speed varies, wait for measured state before the next input. For example,
  [{"type":"down","key":"w"},{"type":"wait","ms":4000,"until":{"z":[6,7]}},
   {"type":"up","key":"w"}]
  Here ms is a timeout (1–5000). Give the step a final expect.state check too.
  A wait without until uses the full duration. Missing the target fails the step.
  Use expect.delta for numeric [min,max] changes from just before input.
  Use expect.forbid alongside a positive expectation to fail a step if
  all its forbidden signals match in any sample after the actions finish.
  A missing signal also fails. Limit state, delta and forbid to 12 checks each.
  For example, if an objective requires collecting a key, try the direct
  route first. Keep the normal door rules and check the attempted entry.

  {"name":"try locked door","actions":[{"type":"press","key":"e"}],
   "expect":{"state":{"door":"denied"},"forbid":{"door":"open","keys":0}}}

  Then collect the key and verify successful entry. For short events, expose
  a persistent flag or counter so the browser can observe it after input.

  Prefer withinMs (100–30000, default 5000) to fixed waits. This timer starts
  after the actions finish. The result must hold for stableMs (default 100)
  before time runs out. Use whole milliseconds with 0 ≤ stableMs < withinMs.
  To pace inputs, use {"type":"wait","ms":250} (0–5000 ms per wait).
  Every step after launch needs at least one action other than wait.
  Allow enough time in the calling shell or test runner for launch, all
  waits, stable observations and screenshots. Its deadline still applies.
  The first failed step stops the run. Fix the cause and rerun the same checks.
  Consecutive checkpoints must look different. Inspect the recorded frames.

  For a stable checkpoint put visual alongside expect, for example
  "visual":{"keep":"Header","region":[0,0,640,64],"tolerance":4,"maxChanged":0.01}
  Region is [x,y,width,height] in viewport pixels (default full frame).
  Tolerance is per RGB channel. maxChanged is a fraction. Both default to zero.
  Use state ranges for animations and device budgets. Run testing play on a
  clean Git checkout, inspect /screens, then approve its view ID in a terminal.
  The last team merge checks the integrated result. A mismatch holds completion
  and keeps both views. Inspect, fix and rerun testing play. Only approve a new
  view when the intended design changed. Optional top-level visualInputs lists
  literal file and directory paths. Omit it to check every new commit.

  To cross-check rendered movement, add a screen check alongside the input
  step's state, delta or visibility change. For example, a lift rising by
  about a quarter of the screen while the floor number increases

  {"delta":{"floor":[1,1]},"screen":{"color":"#19d1b5","dy":[-0.3,-0.2],"dx":[-0.01,0.01]}}

  Use one distinct solid region visible immediately before input and when
  the result stabilizes. dx and dy are fractions of viewport width and
  height, positive right and down. Use either or both. Account for camera
  motion. Missing or ambiguous markers fail the check. Verify world-space
  forces and contacts separately with simulator measurements.

  Managed previews sample early WebGL2 instanced draws for buffer overruns.
  If a diagnostic preview recurs across builds, Main gets a progress notice
  to arrange independent testing. A successful capture alone cannot verify
  steering. Compare opposing inputs from equivalent starts at several headings.

  For a chase camera or moving viewpoint, add expect.travel. Declare the
  intended direction from the task before coding the controls. For example,
  test a rightward move into a target area with this expectation

  {"travel":{"position":["x","z"],"direction":"right","right":["rx","rz"],
    "distance":[1,6],"destination":[-4,0],"radius":1,
    "front":["frontX","frontZ"],"facing":"along"}}

  Supply 2 or 3 world components per vector in the same order. Read the
  actual camera basis at input start. Use right for left/right, forward for
  forward/backward or up for up/down. The harness projects displacement onto
  that normalized axis, reversing it for left, backward or down. distance
  bounds positive movement in world units. Optional destination and radius
  check arrival. Optional front and facing compare the final rendered front
  with travel (along, opposite or sideways). Test both directions after turns.
  Pair these checks with speed, contact and timing limits from the brief.
  Raw X or yaw changes alone can pass with reversed steering.

  Keep a HUD or phone control center clear of a transformed DOM box.
  Add expect.clearPoint to a visible or measured checkpoint.

  {"visible":["#aim"],"clearPoint":{"target":"#aim","obstacle":"#tool","margin":4}}

  For a fixed viewport point replace "target":"#aim" with "point":[640,360].
  Distances use CSS pixels. Negative means inside. Select one visible element
  per selector. Check canvas artwork and actual pixel coverage visually.

  Check a whole route without driving it at real-time speed. Add this to a
  checkpoint with a visible or measured outcome

  {"visible":["#ready"],"clearance":{"samples":"route","count":645,"range":[0.1,100]}}

  Expose route alongside the flat signals as an array of [subject, surface]
  height pairs from the actual geometry. Each first minus second must fit
  the range, in the same units. Supply 2–65536 pairs. Cover the whole path
  including edges, low points and transitions. Sample the actual surface
  under each point. Split intentionally submerged sections into separate
  checks. The report includes the extreme gaps and their zero-based indices.

  A goal review citing a generated video stays unverified while its continuity
  review is pending or a major finding remains open. Inspect the take in
  /screens and resolve the finding or review a corrected take. This follows
  identical copies by content. A playback test alone checks playback.

Motion and event order
  Point motion in .nurel/testing.json at a version 1 JSON motion spec.
  The team runs its web scenarios against window.__motion.state() during
  workflow_task_test. These checks advise the team. They do not block merges.
  For example, check a falling object's vertical acceleration during flight
  and require contact before a reward appears

  {"version":1,
   "signals":{"vy":{"unit":"m/s","resolution":0.001},
     "contact":{"type":"boolean"},"reward":{"type":"boolean"}},
   "scenarios":{"drop":{"steps":[{"at":300,"press":"f","name":"release"}],"horizon":2000}},
   "expectations":[
     {"id":"gravity","kind":"rate","scenario":"drop","signal":"vy",
      "min":-10,"max":-9.6,"from":{"after":"release"},"to":{"after":"release","plus":200}},
     {"id":"order","kind":"sequence","scenario":"drop","first":"contact",
      "signal":"reward","from":{"after":"release"}}]}

  Derive bounds from the intended units, axes and rules. Rate measures signed
  change per second between adjacent samples. Tolerance defaults to zero.
  Split windows around deliberate impulses, cuts, resets or teleportation.
  Wrapped angles use the shortest turn. Sample faster than half a turn per
  tick. Sequence checks the first true sample of each boolean in the window.
  Both must occur, first on an earlier tick. Use a separate window per cycle.
  Missing data or sampling gaps beyond maxGap (default 50 ms) cannot pass.

A cloned or pulled .nurel/testing.json runs nothing until the user allows its content:
when main starts a task NurelCode asks, and a merge gate, review screenshot or motion
check that would run commands of a version nobody allowed refuses or waits instead.

Each command comes from .nurel/testing.json first, then the registry's team.test (the
full suite, when set), then detection for what neither sets: Node.js scripts, vitest,
jest, node --test, pytest, cargo and go.

.nurel/testing.json keys: setup, full, affected (with {files}, {tests}, {packages},
{base}), smoke, lint, typecheck, serve, risky and docs (globs), tiers (smallFiles,
smallLines, largeFiles, largeLines). Globs starting with ! exclude. Keys it leaves out come
from team.test or detection; null turns a command off. Any other key is refused, with the
list of these.

setup is this project's setup command, such as "npm --prefix web ci": it replaces the
team's worktree setup (team set --worktree-setup, for every project) in this project and
runs where that would, in each task checkout before its tests (the coder's
workflow_task_test and the merge gate's fresh checkout), under the same time limit
(team set --setup-timeout-ms). Like the team's, it should work offline from the committed
lockfile. null runs no setup here even when the team has one. What it installs must be
an allowed artifact: dependency folders such as node_modules are, at any depth.

serve starts the app so a reviewer can screenshot the exact candidate it reviews
(workflow_review_view): NurelCode runs it in the review checkout, in the foreground, with
PORT set to a free local port it should listen on (a command that listens on one port of
its own instead, such as a dev script that pins its port, is looked at there; another
program listening on PORT is not, unless listener is any), and stops its process group
afterwards. Without it, the candidate's package.json dev, start or serve script is used
(a Vite script gets --port $PORT --strictPort). Tasks do not freeze it; it is read when
used. With no serve setting or script, the built-in preview snapshots the root
index.html and up to 64 directly linked scripts (.js, .mjs), styles (.css)
and images (.png, .jpg, .jpeg, .webp) in its directory
on loopback. The combined limit is 32 MiB. Use plain sibling references such as
<script src="./game.js"></script> and <link rel="stylesheet" href="game.css">
in the head. Use <img src="pilot.webp"> or declare a canvas or CSS image with
<link rel="preload" as="image" href="pilot.webp">. Direct CSS references like
url("skyline.png") and ordinary inline SVG icons work too. Place references
before templates and complex SVG. For subdirectories,
imports, query strings or other assets, configure serve. Set serve to null to
disable previews.
serve may also be {"command": "docker compose up", "port": 8080, "listener": "any"}: port
is what PORT is set to instead of a free port, and listener any says that another program
the command starts through a daemon publishes the app there, so whichever program listens
on that port once the command has started is looked at, while the command runs. A program
that listened there before it started never is, nor another program on any other port.
Tasks freeze the settings when they start. A test command changed through NurelCode
afterwards (main's workflow_team_propose, or undo in /lessons) reaches a running task at
its next merge-gate check; an edit by hand reaches new tasks only. NurelCode ignores .nurel
in Git, so share the file with git add -f .nurel/testing.json.

Examples:
  nurelcode testing show
  nurelcode --workspace /path/to/project testing init
  .nurel/testing.json: { "setup": "npm --prefix web ci", "full": "npm --prefix web test" }
`,
  "team pause": `Usage:
  nurelcode team pause [--reason TEXT]

Winds the coding team down for a planned outage of its model servers, so the work
can resume afterwards. /team pause [TEXT] in main's chat does the same.

While the team pauses, main starts no task, review or council consultation, and
nothing merges. Each coder at work is told to finish the step in progress, commit
its work with workflow_task_commit (WIP is fine; the message says what is left) and
stop. A coder still working after the wrap-up time (team.wrapUpMinutes, default 3)
has its turn stopped; its uncommitted changes stay in its worktree. A running review
gets the same time to finish, then is parked and resumes later. Once nothing is
left winding down, the team is paused: no turn, retry or wake starts, and no coder,
reviewer or council member calls a model. Main still answers you.

The sidebar and Mission control show "Team pausing… (2 coders wrapping up)", then
"Team paused · resumable · nurelcode team resume"; each task card says what its
coder left: paused · WIP committed, nothing to commit, or changes kept in worktree.
The pause stays in the team store: NurelCode can be quit and started again.
Run it again to see where the pause stands. Without NurelCode running, a team with
nothing at work is paused at once.

Unless team.autoPause is off (nurelcode team set --auto-pause off), the team also
pauses itself when every model server or gateway its coders and reviewers use has
been unreachable for team.outageMinutes (default 2) while work is in flight, and
resumes by itself once one answers again. A pause you asked for waits for you.

  --reason TEXT   Why, shown with the pause and told to the coders and main

Examples:
  nurelcode team pause --reason "GPU maintenance"
  nurelcode team resume
`,
  "team resume": `Usage:
  nurelcode team resume

Ends a team pause (/team resume in main's chat does the same). The running
NurelCode, or its next start, sends every paused task on: a coder continues from
its last commit and its worktree as it is, with a short note that the team
resumed; a parked review resumes, and queued merges and reviews go on. A coder
still on its first pass gets the paused time back; a task that has been reviewed
keeps its deadline. Main hears which tasks were in flight and how each was left.

Examples:
  nurelcode team resume
`,
  "team stats": `Usage:
  nurelcode team stats [--days N] [--json]

What the coding team spent over the last N days (default 7, today included), per day and
per task, read from .nurel/team without contacting any server:

  tests       test runs: the merge gate's own, and coders' workflow_task_test runs
  test min    minutes those runs took
  setups      worktree setup runs (task worktrees, review checkouts, coder test runs)
  reviews     review rounds started
  rebases     private rebases onto a moved target
  reused      gate runs skipped because the coder's workflow_task_test passed on the
              same commit with the same commands, and the minutes that saved
  to merge    median time from task start to merge

Effectiveness by model and profile follows: for each model and task profile (focused,
standard, deep), its finished tasks, the share merged (or, for a plan task, delivered), and
per task the median minutes, review rounds and the coder's output and thinking tokens. Main's
capability card shows the same record once a model has finished 5 tasks of a profile.

By test tier follows (see nurelcode testing -h): each tier's gate checks and what they ran
(skip, checks, affected, smoke or full), coder runs and test minutes, and the share of gate
checks that were skipped, ran only the affected tests, or ran the full suite.

Each task pays setup, review and a gate test run, so fewer, larger tasks cost less.

Health follows: how long starting a program takes on this machine (timed now; macOS can
check every start, which makes test suites many times slower), the usual merge-gate run
(the median of the last 20 passing runs), the longest gate run now and the gate's queue.
Main is told once, by team mail, when a gate run passes three times its usual time (at
least 15 min, at most 2 h, or 30 min before three passing runs) or a task waits that long.

  --days N    How many days to cover (1-365)
  --json      Print every day and every task as JSON, with health

Examples:
  nurelcode team stats
  nurelcode team stats --days 2 --json
`,
  scan: `Usage:
  nurelcode scan [RANGE]

Looks for model servers on the local network: each address in RANGE (this machine's /24 when
none is given; a /22 at most, a span such as 192.168.1.20-40, or single addresses separated by
commas) is tried on the ports llama.cpp, vLLM, SGLang, Ollama, LM Studio and a nurel gateway
(8088) usually listen on. Only the servers' model lists and a gateway's hello are read; no key
and nothing for a model is sent, so a server that needs a key is listed as needing one. Setup
offers the same scan before asking for a URL; connect a gateway with nurelcode connect URL.

Examples:
  nurelcode scan
  nurelcode scan 192.0.2.0/24
  nurelcode scan 192.0.2.21-26
`,
  plugin: `Usage:
  nurelcode plugin list
  nurelcode plugin status [NAME]
  nurelcode plugin add NAME [--native | --container] [--model PROVIDER/ALIAS]
  nurelcode plugin remove NAME

NurelCode plugins are optional capabilities that need something outside NurelCode: a pinned install
(browser, blender, godot, ffmpeg) or a model (image, vision, video, video-edit, mesh). list shows
each with its state (ready, not installed, installing, needs a model, needs attention) and status
NAME the reason, what backs it, what it gives agents and a check that it works now. For browser,
blender, godot and ffmpeg, add installs one into ${FOLDERS.data}, never into your project or the
system and never with sudo; it runs once, and a rerun says it is there, and remove deletes what add
installed. For image and vision, add --model sets the helper that backs it in your agents, and
remove turns that helper off. video, video-edit and mesh come from your Nurel Connect gateway's
roles, and image can too. /plugins
in the terminal UI does the same, and the agent manager's Add a helper leads to the same place.

Agents get a plugin's tools, and main its guidance, only while the plugin is ready, so an unused one
costs no prompt. A running NurelCode takes up a plugin added or removed at its next reload (/plugins
asks for one); a new launch has it at once. Agents never install a plugin: when one is missing they
ask main, and main asks you.

Plugins:
  browser   A headless browser that looks at the running app (workflow_app_view for main,
            workflow_review_view for reviewers). See nurelcode plugin browser -h.
  blender   3D models, materials and lighting built by Python script, exported as glTF for
            three.js and rendered for review (workflow_blender). See nurelcode plugin blender -h.
  godot     2D and 3D games in Godot 4 with GDScript: checked, run and tested headless, exported
            to the web and screenshotted (workflow_godot). See nurelcode plugin godot -h.
  ffmpeg    Finished videos from the project's clips (workflow_video_compose): joins, exact text,
            sound mixing and motion review of existing files (workflow_video_check).
            See nurelcode plugin ffmpeg -h.
  image     Images drawn from a prompt (workflow_image), by an image helper or Nurel Connect's
            @image. See nurelcode plugin image -h.
  vision    What reads screenshots, renders and pasted images: main's own model, or a vision
            helper you add. See nurelcode plugin vision -h.
  video     Short videos (workflow_video) from Nurel Connect's @video. See nurelcode plugin video -h.
  video-edit
            Videos in the project remade (workflow_video_edit) by Nurel Connect's @video-edit.
            See nurelcode plugin video-edit -h.
  mesh      3D models from an image or a description (workflow_mesh), cleaned up
            and rendered in Blender. See nurelcode plugin mesh -h.

These are not the runtime's plugin modules (src/*-plugin.js), which NurelCode configures itself.

Examples:
  nurelcode plugin list
  nurelcode plugin add blender
  nurelcode plugin add image --model image-local/painter
  nurelcode plugin status browser
`,
  assets: `Usage:
  nurelcode assets sync
  nurelcode assets sync kenney|quaternius|polyhaven
  nurelcode assets sync FOLDER

The 3D model catalogue workflow_asset_find searches lives in ${FOLDERS.data}/assets,
shared by every project: catalogue.jsonl, small thumbnails and a cache of the
payloads agents imported, each kept by its SHA-256. Only this command reads the sources' listings:
nothing does at startup, in the background or during a turn. Without a source it refreshes Kenney's
packs, Quaternius's packs and Poly Haven's models; a FOLDER adds the .glb and .gltf models under it,
such as a pack you downloaded by hand (Quaternius's downloads are shared Drive folders that only a
person can fetch). The starter index supports offline search by name, tags and model details.
Sync to cache preview images locally for visual comparisons. A search reports the age of each
source and suggests this command when one is stale. Every request is bounded: 120 s, 16 MB of metadata, 200 MB downloaded, 500 MB
unpacked and 10,000 archive entries, and what runs out is reported, never half kept. A source that
fails keeps its earlier entries. Main may run it in Bash.

The team needs a first Git commit before it can save a 3D asset plan. Main
requests permission if initialization is needed. Each distinct model or
variant should have an owner. Name moving parts and their pivots before work
starts so the exported model can animate. Coders can look up Blender helper
arguments in workflow_blender and check web support with workflow_godot export.

Examples:
  nurelcode assets sync
  nurelcode assets sync polyhaven
  nurelcode assets sync ~/Downloads/quaternius-cars
`,
  "plugin image": `Usage:
  nurelcode plugin add image --model PROVIDER/ALIAS
  nurelcode plugin status image
  nurelcode plugin remove image

The image plugin is ready while something draws images: the image helper in your agents (a helper of
kind image, on an images endpoint or an OpenRouter image model), else the @image role of a Nurel
Connect gateway set up here, when the inference server behind it serves one. It keeps no settings of
its own: the helper in your agents, or the gateway's role, is the only copy. add --model turns the
image helper on, on that model (the one an existing helper of yours has, or a new text-to-image), with
the agent manager's own checks; without --model it lists the image models set up here. An images
endpoint not set up yet is added first with
  nurelcode agent add NAME --kind image --provider-kind openai-images --url URL --model ID
remove turns the helper off; Manage agents can delete it.

workflow_image, for main and coders, draws one image from a prompt (and size, such as 1024x1024) and
saves it where the caller asks in the project (.png, .jpg or .webp), else in .nurel/artifacts. A PNG
shows under its task in /screens and goes to its reviewer, described by whatever backs vision.
references (pictures in the project of subjects to keep as they look) and edit (a picture to redraw
with only the asked change) go to a gateway's @image that says it takes them in
GET /v1/images/capabilities, as references: { images: [base64] } and image: base64 on
POST /v1/images/generations; anything else refuses them with the reason. A gateway's @image is found in
its image capabilities; a render past the gateway's wait (504 image_pending) is polled by its job id
(GET /v1/images/{id}) and its picture fetched, never asked for again; a job's live status shows its phase
and what a queued job waits for (a mesh, the card's checks, the engine). Image and video jobs keep that key in .nurel/media-jobs.json until their result is in
hand, so the same request asked again after NurelCode restarted gets the job the gateway already made.
region (with edit) redraws only that box of the picture, every pixel outside kept, through the gateway's
masked edit workflow while its capabilities list it as experimental or qualified (an opaque PNG, made one
by NurelCode's FFmpeg when it is not; no references). An image the gateway drew is kept by its asset id
(.nurel/image-assets.json, under a day) and sent by that id later; once the gateway no longer keeps it,
the picture is sent again.
`,
  "plugin vision": `Usage:
  nurelcode plugin add vision [--model PROVIDER/ALIAS]
  nurelcode plugin status vision
  nurelcode plugin remove vision

The vision plugin is what reads images for NurelCode: pasted images, the app view's and a reviewer's
screenshots, Blender's renders and generated images and video frames. Main's own model reads them
while its image input is on (nurelcode model vision PROVIDER/ALIAS on, which launch detection
suggests for a model whose server reports image input). A vision helper is only for reading them with
another model, and nothing is set up for it by default. add --model turns the vision helper on, on a
model set up here or one a server serves (PROVIDER/ID, added to your models first); without --model it
lists the models that can read images, suggested first. remove turns the helper off, and main's own
model reads images again when it can.
`,
  video: `Video, Studio and LoRAs

Start NurelCode in your project and ask Main for the result you want.
For example, “Make a five-second animated harbor shot from art/harbor.png.
Keep the boats in place, animate the waves, and show me the finished take.”

Check availability from the shell
  nurelcode plugin status video
  nurelcode connect loras [--provider NAME]
  nurelcode plugin status image
  nurelcode plugin status ffmpeg
  nurelcode plugin status vision

Connect advertises the engines and LoRAs available to your account. The list
shows which require a first frame, run alone or need an explicit name. A
listed engine outside @video order requires an explicit engine choice.
Keep the default order unless you want to change routing for that account.

Direct the shot in chat
  • Ask for a still or reference sheet first. Main can use workflow_image.
  • For a simple take, describe the subject, action, camera, duration and sound.
    Main uses workflow_video. Supply a project image to anchor the first frame.
  • To apply a style, copy an intent from connect loras. For example, when
    retro-anime is offered, ask “Use the retro-anime intent on art/harbor.png.”
    The tool accepts lora_intent or a named loras list. Explicit-only profiles
    require a direct request. Select one compatible with the reference.
  • For precise motion, ask for a storyboard and a rough Blender or Studio
    preview. Main checks workflow_storyboard readiness before rendering.
    Approve the camera and poses in /screens. Rendering a Studio shot needs
    the configured Studio runner. A direct video request uses Connect.

Review and revise
  Open /screens to play the result, inspect frames and compare takes. Check
  the reported engine, applied LoRAs and warnings. Unconfirmed means the
  renderer did not report its selection. Check identity, action and timing
  visually even when the file passes technical validation.
  For a continuous 15-second shot, request a named project with high continuity.
  Ask Main to resume it or redo seconds 5–10 and check the joins. Reuse the
  original project settings and source files. If a revision changes, restore
  the original adapter or start a new project.

More help
  nurelcode help plugin video        Tool inputs, continuation and Studio
  nurelcode help plugin video-edit   Edit part of an existing clip
  nurelcode help plugin image        Stills and references
  nurelcode help plugin blender      3D modeling and renders
  nurelcode help plugin mesh         Image-to-3D assets
  nurelcode help plugin ffmpeg       Frame inspection and export
  nurelcode help generation          Model output and reasoning settings
`,
  "plugin video": `Usage:
  nurelcode plugin status video
  nurelcode connect loras [--provider NAME]

The video plugin is ready while a Nurel Connect gateway set up here lists the @video role for your key,
in its connect document or in its video capabilities (GET /v1/videos/capabilities, read at launch and
kept beside the connect document): the inference server behind the gateway must serve a video model as
@video. @video is a role like @main: its chain is the gateway's video engines in order, the key's own with
nurelcode connect roles set video ENGINE_A,ENGINE_B (default goes back to the operator's). A plain take runs
on the first compatible engine. Text-only shots skip workers requiring a first frame.
Use lora_intent for one advertised intent or loras for named adapters. A selected adapter pins its engine. The agents
are told what that model takes (lengths, sizes, presets, sound) and its own prompt guide. workflow_video, for main and coders, follows OpenAI's Videos
API on the gateway:
  POST /v1/videos { model: "@video", prompt, seconds ("auto" when absent), size?, preset?, seed?,
    input_reference? } with an Idempotency-Key -> { id, status }
  GET /v1/videos/{id} -> status, progress, queue position, time left and what it resolved
  GET /v1/videos/{id}/content -> the MP4; DELETE /v1/videos/{id} cancels it
It waits with backoff up to timeout_seconds (900 by default), shows the job's progress, its place in
line and the time left while it runs, asks again when the gateway's queue is full (429, after the
Retry-After it names), and cancels the job on the gateway when the call is stopped or runs out of
time. A length or size the model cannot make is changed to the nearest it can; the result says so.
sound (what is heard, in step with what is seen) goes with the prompt; without it the model makes up its
own, and the result says so. continue_from starts a take from the last frame of an earlier video (with
the ffmpeg plugin), for anything longer than one take. The gateway's warnings on a job reach the agent.
With the ffmpeg plugin every video's sound is measured against its picture for the vision model's
review, and /screens marks the video the project holds, by content, and dims the takes. The video goes
where the caller asks in the project, else in .nurel/artifacts. target says where the project plays it:
  web    an MP4 every browser plays: the model's as it is when it is H.264, else converted to H.264,
         with its first frame beside it as NAME.poster.png
  godot  an Ogg Theora .ogv, the only video Godot 4 plays (VideoStreamPlayer with VideoStreamTheora);
         the model's MP4 stays in .nurel/artifacts. Refused before the model is asked without Blender.
Converting and posters use Blender's own FFmpeg (the blender plugin); nothing else is installed. A few
frames are read for review by Blender when it is there, else by the browser NurelCode uses; with
neither there are no frames. The video plays in the gallery (/screens and its web page) above its
frames, and its frames go to the task's reviewer. workflow_video_edit takes target the same way.

Main storyboards a film of several shots first with workflow_storyboard, kept in .nurel/storyboards:
  plan    the story, the look, the cast (characters, vehicles and props that come back) and each shot:
          its beat, its first and last frame in words, its camera and what must be seen
  draw    each cast member's reference still, then each shot's frames, with the image plugin; from
          the cast's stills when @image takes reference pictures, a last frame as a change of the
          first when it takes an image to redraw (GET /v1/images/capabilities says which); cast
          drawn from words, by a model that takes no reference pictures, leave it a draft that
          workflow_video refuses
  review  the vision model checks each shot's frames (its must-see things, then each feature of each
          cast member against their still, one question each, two at a time) and tells the story back from one sheet of them, shown in /screens
  preview  put a numbered shot's rough motion guide in the /screens theater for approval
  studio   omit number for the local runner check and scene format. For a shot with a Studio
           project, choose preview, render, paint, produce, track or finish with through.
           Approve the poses, guide with reference, and tracked mask in the local theater.
  prepare  inspect the current shot's approvals and next step without submitting a job
  show     where it stands
Use Compare with in the theater to check another take or the approved guide at the same time.
A take of a storyboard shot (shot.plan and shot.number) starts from its first frame, and is pinned to
its last frame when an engine in @video's order pins one; its review checks the cast against their
stills and the shot's must-see list.
`,
  "plugin video-edit": `Usage:
  nurelcode plugin status video-edit

The video edit plugin is ready while a Nurel Connect gateway set up here lists the @video-edit role for
your key. Available modes, file sizes, reference frames and segment lengths depend on that editor.
NurelCode checks the current offer before uploading. Use start_seconds and seconds for a segment.
Cover longer edits in parts and verify each join. workflow_video_edit, for main and coders,
follows the Nurel video contract (docs/superpowers/specs/2026-11-11-nurel-video-contract.md):
  POST /v1/files multipart { file, purpose: "video_source" } -> { id }: the source, streamed, at most 1 GiB
  POST /v1/videos/edits { model: "@video-edit", prompt, video: { file_id }, mode: swap|edit,
    references: [{ image: { image_url }, frame_index? }] (1-4), source_range?, size?, seed? } -> { id, status }
  GET /v1/videos/{id} -> status and progress; GET /v1/videos/{id}/content -> the MP4
mode swap recasts people and characters; edit changes objects, outfits, setting, weather, light or
style. Check motion, camera, timing and sound in the result. It waits up to timeout_seconds (2400 by
default, at most 7200) as workflow_video does, and the result is written and read back for review the
same way. Swapping a real person's likeness needs the user's go-ahead: the model cannot check identity
or consent.
`,
  "plugin mesh": `Usage:
  nurelcode plugin status mesh

The mesh plugin reads GET /v1/meshes/capabilities and is ready while it offers @mesh for your key.
The role need not be in the text model list or connect document. A 403 means this key has no access;
NurelCode keeps the refusal and does not switch keys. The inference server must serve @mesh. It keeps no
settings for it. workflow_mesh, for main and coders, accepts a project picture or a text description.
With prompt alone it picks a text-to-3D engine in gateway order. Use size_axis height with
size_m for a height constraint. Set verify_godot to test a GLB in Godot before saving.
The default image route uses the following endpoints.
  POST /v1/meshes { model: "@mesh", image (base64), prompt?, texture: true, format: "glb" } -> { id, status }
  GET /v1/meshes/{id} -> status and progress; GET /v1/meshes/{id}/content -> the .glb
It waits as workflow_video does. The .glb goes where the caller asks in the project, else in
.nurel/artifacts. With Blender (the blender plugin), workflow_blender's own code then cleans it up for
three.js (transforms applied, empties dropped, doubled vertices merged, origin at the center of its
base, scaled to size_m, decimated to max_triangles, 200k by default, with small parts whole) and checks
it: stats, warnings and turntable renders under its task in /screens, for its reviewer. A coder's task
is checked again before a result is written into its worktree; one that stopped accepting edits gets
nothing.
`,
  "plugin browser": `Usage:
  nurelcode plugin add browser [--native | --container]
  nurelcode plugin status browser
  nurelcode plugin remove browser

The browser plugin is ready when workflow_app_view has a browser: NurelCode's own, a Chrome or
Chromium found on this machine, or NURELCODE_BROWSER. add installs NurelCode's own: Chrome for
Testing's headless shell, pinned to one build and checked against its SHA-256, in
${FOLDERS.data}/browsers. When the browser found here cannot start, workflow_app_view asks
you once to install it the same way.

On Linux the browser needs shared libraries and fonts that minimal systems lack. NurelCode fetches
the distribution's own packages without root (apt-get download on Debian and Ubuntu, dnf download
on Fedora), unpacks them beside the browser, and gives them to that browser alone. With a working
container runtime (rootless podman, else docker), it can run the browser in the official Playwright
image instead. Where neither works, it prints the one command someone with root can run.

Options:
  --native      Run the browser on this system, fetching any libraries it lacks
  --container   Run it in a container (Linux; needs podman or docker)

Without either, the browser runs natively when it can; otherwise in a container when one is
available, otherwise with fetched libraries. NURELCODE_BROWSER_METHOD=native|container sets the
default. NURELCODE_BROWSER, a path to a Chromium-based browser, is used instead of any of these.
`,
  "plugin blender": `Usage:
  nurelcode plugin add blender
  nurelcode plugin status blender
  nurelcode plugin remove blender

The blender plugin is ready when workflow_blender has a Blender: NurelCode's own, NURELCODE_BLENDER
(a path to a Blender executable), or on macOS /Applications/Blender.app. add installs NurelCode's
own: the official portable build of Blender 5.2.2 LTS, checked against the SHA-256 Blender publishes
for it, in ${FOLDERS.data}/blender. Linux takes the x64 tarball (about 380 MB, 1.2 GB
unpacked); macOS the arm64 disk image, mounted read-only with hdiutil and copied out. It downloads
from download.blender.org, or one of Blender's mirrors when that refuses, and checks that Blender
renders a frame headless before it records it. On a minimal Linux system the X11 and OpenGL client
libraries Blender links (libXi, libXrender, libSM, libGL and the like) come from the distribution's
own packages without root, unpacked beside Blender and given to it alone.

workflow_blender, for coders and main, runs a Blender Python script headless in the project
(blender -b --factory-startup --python-exit-code 1 -P script -- args) at lower priority in a heavy-
command slot, stopping its whole process group at the time limit (300 s by default). Its scripts
can import nurel_bpy, NurelCode's helpers tested on this Blender: shapes (tube, cone, lathe, loft, sweep,
airfoil wing, bevelled box), PBR materials, smoothing, origins and transforms, baking to image
textures, glTF export, part sizes and live API lookup. Each .glb or .gltf it writes is imported
again into an empty scene, as three.js gets it, and reported with its
stats (each material's texture maps, each part's size and origin) and warnings (over 200k
triangles, textures over 4096 px, files over 25 MB, an origin off the model, wrong units, unapplied
scale or rotation, materials whose procedural nodes glTF drops, no textures where the task asks for
them), then rendered on the CPU with Cycles at 1024x768: four turntable views, a material close-up
of the largest textured surface and a wireframe, each labelled. For quicker iterations, set
renders.mode to draft for two angles or motion for five poses of one animated clip.
Set renders.times to 2–7 increasing seconds from clip start to inspect a specific
contact, blink or transition. The camera stays fixed across the samples.
Use nb.export_glb("model.glb", clip="Lift") to synchronize parts. Finish with full renders.
The heavy-command slot is released
once Blender is done; the vision model then describes the renders against the task's spec. They
show under the task in /screens and the review gallery, and go to its reviewer.
`,
  "plugin ffmpeg": `Usage:
  nurelcode plugin add ffmpeg
  nurelcode plugin status ffmpeg
  nurelcode plugin remove ffmpeg

Installs NurelCode's own FFmpeg: the static FFmpeg 9.0.2 and ffprobe builds from ffmpeg.martin-riedl.de
for macOS arm64, Linux x64 or Linux arm64, and the Inter font (SIL Open Font License) for text, each
checked against its pinned SHA-256, into NurelCode's data folder (about 65 MB, no root). They are GPL
builds; NurelCode downloads them on your machine and never ships them. NURELCODE_FFMPEG names another
ffmpeg instead (with ffprobe beside it, or NURELCODE_FFPROBE). An ffmpeg merely on PATH is never used.

Each clip can set rate between 0.5 and 2. Trimming uses source seconds, then
the picture and sound change speed together while keeping pitch. Time captions
and crossfades in seconds of the finished video.

Main and coders can use workflow_video_check on an imported clip or a local render up to 600 seconds
and 1 GiB. Give the intended action, contacts, camera and any deliberate exceptions. It measures motion
and sound, asks an available vision model about sampled frames and returns findings with times when known.
An unchanged clip with the same instructions can reuse its review. Check a replacement again after repair.
A visual check alone cannot establish forces or physical correctness. Compare it with simulation results.

With it, main and coders get workflow_video_compose: one finished video from videos in the project,
its clips (or parts of them) joined with cuts or crossfades, exact text drawn over it (positions,
sizes and times, with a band behind it), fades, its sound kept, muted, replaced or mixed with a sound
file and levelled to -16 LUFS, encoded for web (H.264 MP4) or godot (Ogg Theora). And every video tool
uses it rather than Blender: workflow_video's target conversion and poster frame, its continue_from
(the last frame of a take, which the next take starts from), the frames read for review, and the
sound check: per half second the sound's loudness, where its energy sits (deep, mid or high) and its
character (tonal or noisy), beside how much the picture moves, with a spectrogram of the sound that
the vision model reads with the frames to judge whether what is heard fits what is seen.
`,
  "plugin godot": `Usage:
  nurelcode plugin add godot
  nurelcode plugin status godot
  nurelcode plugin remove godot

The godot plugin is ready when workflow_godot has a Godot 4: NurelCode's own, NURELCODE_GODOT (a
path to a Godot editor executable), or on macOS /Applications/Godot.app. add installs NurelCode's
own: the official Godot 4.7.2 editor from github.com/godotengine/godot-builds, checked against the
SHA-512 in the release's SHA512-SUMS.txt (the macOS universal zip, about 163 MB, or the Linux
x86_64 zip, about 74 MB), in ${FOLDERS.data}/godot, in Godot's self-contained mode so it
never writes to your own Godot folders. Its two no-threads web export templates (about 20 MB) are
read out of the official 1.28 GB template archive by HTTP range and checked against their CRC-32
and NurelCode's pinned SHA-256; where ranges are refused, the whole archive is downloaded and
checked against its SHA-512. add records the install once Godot ran a script headless.

workflow_godot, for coders and main, runs Godot headless on the project in the caller's folder
(godot --headless --path PROJECT ...) at lower priority, stopping its whole process group at the
time limit. check imports the project when its .godot cache is stale and compiles every script and
scene, with errors as file:line and a lint for Godot 3 idioms; script runs a SceneTree script;
scene summarizes a .tscn or .tres without Godot; export builds the debug web version into
.nurel/godot/web and screenshots it for the vision model with its console errors (recorded under
the task, for its reviewer); audit steps a scene's physics for bodies that fall through or sink,
lack a collision shape, overlap or keep moving. In 3D, meshSources samples visible
MeshInstance3D nodes in the final scene tree, counts primitives and lists up to
12 linked GLB, glTF or Blend paths. Check incomplete for sampling limits.
Procedural and baked meshes can lack source paths. In test/replays.json,
a phase can require {"model":"res://models/hero.glb","clearView":true}
on its tracked node at phase end. clearView checks framing and three sight
lines against physics bodies with visible mesh children. A transparent wall
may block a ray and artwork without collision may hide the actor. Use inFrame
for continuous bounds checks. Confirm the normal camera in the web export. To check movement and 3D framing, use audit with
frames 45, track "Player" and play "ui_right:30,-:15" for 30 ticks of right then
15 idle. Action names bypass keyboard bindings. Use play "key/Right:30,-:15"
to send key events through the game. Add args ["--front","Model:+Z"] for art
whose local front is +Z. Check trace.samples for direction and facing.
Audit also checks ordinary keys for a
left/right location mismatch and rejects a replay if every keyboard binding
of a replayed action has that problem. Test the actual controls in the export.
Add args ["--watch",".:score,Player:health"] to see game state changes.
Include "--at","0,15,45" in args to sample up to eight physics ticks without
interrupting held controls. Read trace.checkpoints even after the event log fills.
Tracked runs skip wall-clock waits by default. Add "--realtime" to args for clock-dependent
logic. For script, ok requires a clean import and run with no engine errors,
even if Godot exits with code zero. Check gameplay assertions separately.
SceneTree scripts can read an autoload by its name with root.get_node("GameState").
test runs test_*.gd and *_test.gd under res://test/. A full run also
checks saved motion and state predictions in test/replays.json. During repair,
workflow_godot test with args ["--replay","walk"] runs just that named case.
For repeated trials use ["--replay","walk","--repeat","5"] (1 to 8).
A diagnostic replay skips the script suite. Run all tests before submission.
Set runs to 1 through 5 on an individual saved replay to check it repeatedly
in the full suite. Each trial starts fresh. Any failure fails the case.
Mixed outcomes flag instability. Check collisions, random variation and resets.
Use nurelcode
godot replay for goals that require a replay. See nurelcode godot -h. No action opens
a window. .nurel/godot/web/current (current-<folder> for a project in a folder; each export
names its link) names the project's newest web build: a server started on it (python3 -m
http.server PORT --bind 127.0.0.1 --directory .nurel/godot/web/current) serves each new build. Older builds are removed, except those a link
names and those a listening server works in or names in its command.
`,
  lock: `Usage:
  nurelcode lock release LOCK --host HOST [--yes]

A lock nurelcode on another machine holds (a project folder shared over the network) is never taken
over from here: that machine's process cannot be seen, and two holders at once could damage what the
lock protects. A wait for one names this command. Once that session has ended, release names the
host and pid that hold the lock and asks you to confirm (--yes confirms for scripts); it then sets the
lock's record aside with its bytes kept (in .nurel/team/damaged for the team's locks, with a note in
the team's log) and releases the lock. A lock held on this machine needs no release: NurelCode frees
it as soon as its holder has ended.

Example:
  nurelcode lock release .nurel/team/locks/store.lock --host office-mac
`,
  transfer: `Usage:
  nurelcode transfer SOURCE DEST [--streams N] [--exclude PATTERN] [--bwlimit KBPS] [--dry-run] [--delete --yes]
  nurelcode transfer list

Copies a file or folder fast and safely with rsync over SSH. SOURCE is a path on this machine;
DEST is another local folder or host:path for a host in your ~/.ssh/config (its user, key and port
are taken from there). Several rsync streams share the files, largest first (--streams, default 4);
one file of 256 MB or more going to another machine is split into byte ranges sent over that many
parallel SSH streams into one file there, checked by SHA-256 on both sides before it takes its name;
one SSH connection per host carries them with a fast cipher and no compression. An interrupted
transfer resumes from its partial files when run again. At the end a checksum pass compares every
file and sends again whatever differs (three attempts), so the copy is verified, not assumed.

Each transfer is recorded in .nurel/transfers; transfer list shows them with size, time and speed.
Main can start transfers (workflow_transfer) once a transfer is recorded in the project or a bridge
is set up there, and in the terminal UI while your ~/.ssh/config names a host. It never deletes at
the destination: --delete (remove files the source does not have) is yours to run, with --yes.

Options:
  --streams N        Parallel rsync streams, 1-16 (default 4)
  --exclude PATTERN  Leave matching files out (repeat), for example --exclude '*.tmp'
  --bwlimit KBPS     Limit the speed, in kilobytes per second
  --dry-run          Show the plan (files, size, streams) and copy nothing
  --delete --yes     Also remove destination files the source does not have

Examples:
  nurelcode transfer ./datasets/train gpu-box:/data/train
  nurelcode transfer ~/models/model.gguf nas:/backup/models --streams 1
  nurelcode transfer list
`,
  bridge: `Usage:
  nurelcode bridge init --exchange DIR --peer NAME [--peer NAME] [--as NAME] [--merge auto|manual]
  nurelcode bridge show
  nurelcode bridge off

Bridge mode: main coordinates work for an external model or harness (a peer) through a shared
message folder in the collab board's format (DIR/messages/NNNN-from-to-to.md: from, to, subject,
time and refs lines, a blank line, the body). A peer posts requests to main's name (--as, default
nurel) or to all; NurelCode gives them to main when it is idle and shown in a terminal, framed as
the peer's words, never the user's, with an operating contract the first time.

Main answers each request before starting work with workflow_bridge_reply: accept,
accept-with-changes, needs-info or decline, with reasons. A peer cannot widen the user's rules,
the registry or the team's policies. Tasks main names on a reply have their progress posted to
the peer by NurelCode (status as they move, result when they end). --merge auto (default) follows
the registry's team policy, including manual mode. --merge manual makes every NEW coding task in
this workspace use manual team mode, even if the registry says auto: the coordinator explicitly
starts reviews, resumes interrupted work and merges ready tasks. Automatic team routing and
recovery wait for the coordinator. Existing tasks keep the policy they were admitted with.

The settings live in .nurel/bridge.json; restart nurelcode after init to add its tools. Turning it
off stops peer delivery within a few seconds and restores registry policy for new tasks. The exchange's
existing messages are not replayed: main starts with the next one.

Examples:
  nurelcode bridge init --exchange /path/to/collab --peer claude
  nurelcode bridge show
`,
  collab: `Usage:
  nurelcode collab post --exchange DIR --from NAME --to NAME --subject TEXT [--refs TEXT] < BODY
  nurelcode collab wait NAME --exchange DIR [--timeout SECONDS]
  nurelcode collab unread NAME --exchange DIR
  nurelcode collab log --exchange DIR [--last N]
  nurelcode collab --version | --shim

The message board a bridge's peer and main share (see nurelcode bridge -h), for a script or the
peer itself: the same command as packages/workflow/bin/collab.mjs.

  post     Posts a message whose body is read from standard input; names are lowercase
  wait     Prints NAME's next unread messages, waiting up to --timeout seconds (default a day);
           exit code 2 when none came
  unread   Prints NAME's unread messages, or says there are none, without waiting
  log      Prints the board's messages, the last N with --last
  --shim   Prints a bin/collab.mjs for an exchange folder, which finds its exchange by itself

Examples:
  echo "Please review the parser" | nurelcode collab post --exchange /path/to/collab --from claude --to nurel --subject "Review"
  nurelcode collab wait claude --exchange /path/to/collab --timeout 600
`,
  timing: `Usage:
  nurelcode timing [--days N] [--json]

Where each agent's time went: in model requests, and in tool calls by tool (calls, total, median
and slowest 5%), from the log NurelCode keeps while it runs (.nurel/timing-log, a file a day; durations, counts,
request IDs and model metadata, without prompt or tool text). Time waiting between calls (for the user, a gate or a
slot) is not counted. Use it to find the tools that hold agents up: slow test runs, builds and
long searches. It contacts no server.

The report pairs reasoning and output counts only when both were reported. A watchdog estimate
can overlap reported reasoning and is excluded. First tool delta measures the wait for the start
of a streamed tool call, including a retry. Execution and verification come later. Requested effort
is what the harness sent. A gateway report shows what it forwarded. Neither proves engine behavior.
For Connect, the log keeps the first request ID and up to eight recent attempts per generation.
Team reviews link generations with reviewID. The separate daily .attempts.jsonl files in
.nurel/timing-log record Connect attempts by parent ID and number. These diagnostics are
best effort. Check for missing attempts and mismatched echoes before comparing performance.
Missing or conflicting counters do not count as zero. The timing report flags 60,000 or more
reasoning characters with a wait of at least 120 seconds from first output to text or a tool
delta. This observation does not stop or retry the request.

Options:
  --days N   Look back N days (1-90; default 1)
  --json     Print the report as JSON

Examples:
  nurelcode timing
  nurelcode timing --days 7 --json
`,
  startup: `Usage:
  nurelcode startup [--launches N] [--json]

How the latest launches started: when NurelCode's loading screen showed, each step before the
runtime started (reading the registry and keys, the runtime's lock and version, the generated
configuration, slot leases), when each NurelCode plugin finished importing and how long its start
took inside the runtime, when the terminal UI drew its first frame and when the chat showed; then
the slowest steps of those launches. Every launch records this in a small file under the state
folder (${FOLDERS.state}/startup; the latest 20 are kept). It contacts no server.

Options:
  --launches N   Show the latest N launches (1-20; default 3)
  --json         Print the report as JSON

Examples:
  nurelcode startup
  nurelcode startup --launches 10 --json
`,
  memory: `Usage:
  nurelcode memory [--since 2h|YYYY-MM-DD] [--now] [--json]

How this project's NurelCode process grew in memory. While it runs, each thread of the runtime
(its server and its terminal UI) records its memory every 5 minutes in .nurel/memory.jsonl (2000
lines, then moved to memory.1.jsonl): the process's resident memory, the JavaScript heap, the
native allocator's large and small blocks, and the sizes of NurelCode's own caches (images held,
captured histories, sessions, Instances). Every 30 minutes a record also counts the heap's objects
by type. This shows, for the latest process, each metric's first and last value and its trend per
hour, the ones that grew most first, resident memory before the rest. Committed address space and
the allocator's own counters are shown apart: each WebAssembly memory the runtime makes adds about
4.3 GB of committed memory, and steps of that size with no matching rise in resident memory are
pointed out. It contacts no server and never touches the running process.

Options:
  --since 2h|3d|YYYY-MM-DD   Only the records from then on (default: the whole record)
  --now                      Ask the running NurelCode for a full record first (within 45 seconds)
  --json                     Print every metric as JSON

Examples:
  nurelcode memory
  nurelcode memory --since 2h --now
`,
  cache: `Usage:
  nurelcode cache [--days N] [--json]

Why the inference servers read prompts again, from the request log NurelCode keeps while it
runs (.nurel/cache-log.jsonl; hashes and counts only, never prompt text). It contacts no server.

A server keeps the prompt it last processed and reuses the part the next request starts with.
NurelCode compares each request with the session's previous one and records where they first
differ, beside the cache counts the server reports. A miss is a request that read again more
than 2,048 tokens of the previous request's prompt; tokens re-read and time count only those.

Causes NurelCode can change (the prompt itself differed):
  system prompt changed     instructions, skills, the agent prompt or the date changed and
                            reached the request (the section is named; normally frozen)
  tool definitions/order    a tool was added, removed, reordered or reworded
  old tool result pruned    compaction.prune cleared old tool output (off by default)
  earlier reasoning ...     reasoning of an earlier reply was removed, added or changed
  earlier message rewritten an earlier message changed, such as a rewritten user message
  history rewritten         undo or revert; a summary shows as "replaced by a summary"
  chat template settings    another effort level or reasoning switch changes the template's
                            variables (once per session when this version starts sending them)
Causes on the server's side (the prompt matched; the server did not reuse it):
  template dropped earlier reasoning at a new user turn
                            the template leaves out earlier replies' reasoning once a new
                            user message arrives, so everything after the first earlier reply
                            is read again; "switch sent" means NurelCode asked it to keep the
                            reasoning (generation set --template-reasoning) and it did not
  pinned slot served another session, evicted while idle, server
                            the server dropped or replaced the cache: more slots, more cache
                            memory or fewer agents per slot help; NurelCode cannot
  model or slot changed     another model or slot took the session, such as a Nurel Connect
                            role the gateway now answers with another model (both are named);
                            that model holds none of the prompt yet
New sessions are first reads, not misses. A server that reports no cache counts (SGLang without
--enable-cache-report) has no measured misses; prompt changes on it are listed separately.

  --days N    How many days to cover (1-90, default 2)
  --json      Print the report as JSON

Examples:
  nurelcode cache
  nurelcode cache --days 7 --json
`,
  "team log": `Usage:
  nurelcode team log [--task ID] [--since 2h|YYYY-MM-DD] [--full] [--json] [--follow]
  nurelcode team log prune --keep-days N
  nurelcode team log prune --before YYYY-MM-DD

The team log is a timeline of how the coordinator, coders and reviewers work together:
every team message (who to whom, its intent such as request, question, reply, update,
finding or handoff, and what it answers), each review verdict, and each task's state
changes. It is kept as one small file per day in .nurel/team/log.

  --task ID         Mail sent or received by a task or its review, and task changes
  --since 2h        Only recent entries (30m, 2h, 3d) or since a date
  --full            Show whole message bodies instead of one line each
  --json            Print the raw JSON lines
  --follow          Keep printing new entries as they happen
  prune --keep-days N        Keep the newest N days (0 removes everything)
  prune --before YYYY-MM-DD  Remove every day before that date

Examples:
  nurelcode team log --task task-YOUR_ID --follow
  nurelcode team log --since 2h --full
  nurelcode team log prune --keep-days 7
`,
  "team reconcile": `Usage:
  nurelcode team reconcile [--resolve ID]
  nurelcode team reconcile --lanes
  nurelcode team reconcile --lane KEY --token UUID --assume-stopped

While a coder's approved work is merged into the main checkout, tools that use the
main checkout pause. If a merge is interrupted, nurelcode finishes it from what the
repository shows. When it cannot tell (for example the branch moved or files changed
mid-merge), main-checkout tools stay paused and nothing is rolled back.

  team reconcile                Re-examine the open merge; finishes it if the
                                repository is cleanly at the base or the result
  team reconcile --resolve ID   Close an unresolved merge after fixing the repository
                                yourself; never changes git
  team reconcile --resolve damaged
                                Set aside an unreadable merge record

Quarantined model requests are separate from merge recovery. --lanes lists their
physical lane keys, exact tokens and original sessions without changing lane
records or contacting models. It also shows dispatched requests whose owner exited.

On a lane with server slots, the next request frees a quarantined one by itself once
its exact slot is idle and its stored reply either finished or was left unfinished,
matching it, by an owner process on this machine that has since ended (a restart
mid-reply). That frees the lane only: the request is not counted as answered or sent
again. lastCheck says what the last such check found missing.

After ensuring the original engine and remote request have stopped, explicitly
reset one quarantined token with --assume-stopped. This records an operator reset
(remote completion unproven); it does not stop processes or verify server idleness.
Active or queued requests cannot be reset. Model settings and task budgets stay
unchanged. These commands work without a model registry.

A lane record that cannot be read stops every request on its server and may hide
quarantined requests there. Once nothing runs on that server, set it aside with
--lane KEY --assume-stopped and no --token (KEY, or the damaged file --lanes
lists): it moves, bytes kept, to .nurel/team/damaged and the lane starts empty.
A lane record that reads is never set aside.

Broker test gates have separate workspace-wide capacity. --test-gates lists waiting,
running and unconfirmed commands. After ensuring an original command has stopped,
reset its exact ID with --test-gate ID --assume-stopped. This records your assumption,
frees capacity and prevents the old waiter or command from publishing a pass. It
does not inspect or signal processes, rerun the check, or renew any task allowance.
NurelCode frees a running gate by itself only when its NurelCode process has ended
and its command's process group is gone on this machine; that check then runs
again. When it cannot prove that, it tells main once, naming this reset.

Examples:
  nurelcode team reconcile --lanes
  nurelcode team reconcile --test-gates
  nurelcode team reconcile --test-gate 1234567890abcdef1234567890abcdef --assume-stopped
  nurelcode team reconcile --lane '192.0.2.21:8090#1' --token 12345678-1234-1234-1234-123456789abc --assume-stopped
  nurelcode team reconcile --lane '192.0.2.21:8090#1' --assume-stopped
  nurelcode --workspace /path/to/project team reconcile --lanes
`,
  "team show": `Usage:
  nurelcode team show

Prints each enabled native agent (role, model, server slot, shared slots, profile),
the worktree setup and test commands, review/queue/merge settings and each
destination's concurrency, prefill limit and reconcile policy. Then any team settings
main proposed in this project before project settings applied at once, still awaiting
you: each one with its reason and the command that accepts or rejects it.
`,
  "team accept": `Usage:
  nurelcode team accept PROPOSAL
  nurelcode team reject PROPOSAL [--reason TEXT]

Main sets this project's test settings itself, at once, when one blocks the work: the
setup, full, affected, smoke, lint, typecheck, serve, artifacts and overlays keys of
its .nurel/testing.json, such as "project setup (.nurel/testing.json) = npm --prefix web ci,
for this project only". You never have to accept them: each one is listed in /lessons and
nurelcode lessons, newest first, and nurelcode lessons undo CHANGE puts it back. Main never
changes the registry's team settings, which apply to every project; you change those with
team set. Keys, endpoints, models and permissions are always yours alone.

accept and reject decide the team settings main proposed before project settings applied
at once. Accepting applies one exactly as team set does, checked in full; new tasks use
it, running tasks keep theirs. A proposal for a setting main or you changed since is not
applied: it is marked superseded, so an older value never replaces a newer one.

Examples:
  nurelcode team show
  nurelcode lessons undo P6
  nurelcode team accept P4
  nurelcode team reject P5 --reason "The setup belongs in the project's testing.json"
`,
  desktop: `Run from your local WSL 2 project. Open /desktop in the app for common actions.

  nurelcode desktop show
  nurelcode desktop folder [DIR]
  nurelcode desktop browser URL
  nurelcode desktop godot [DIR]
  nurelcode desktop play [DIR]
  nurelcode desktop blender [FILE]
  nurelcode desktop gpu
  nurelcode desktop render FILE

Show checks Windows interoperability, editors, display and audio without
opening a microphone. Use a loopback URL for browser. Folder opens Explorer.
Godot opens the editor, play runs the project. Only use trusted projects.
Blender accepts a .blend file. Render saves the current frame in a new
nurel-render-* directory. GPU tests use a small factory scene and select a
working Cycles backend for desktop renders for 24 hours. Without calibration,
Cycles uses CPU. Agent automation stays in Linux.

Default routing prefers Windows for desktop apps. Set NURELCODE_DESKTOP=linux
to use Linux with WSLg, or windows to require Windows for editor launches.
Point NURELCODE_WINDOWS_GODOT or NURELCODE_WINDOWS_BLENDER at a trusted
Windows executable if discovery misses it. See docs/guide/windows.md.
`,
  machine: `Machine-wide limits for heavy commands: the tests, builds and installs coders, council
members and review checks run. One pool of slots is shared by every NurelCode session and
project on this machine, so several teams never load it all at once.

  machine show            Print the settings, the commands holding a slot and those waiting
  machine set [OPTIONS]   Change the settings in the shared registry; the next command uses them

Options for set:
  --upload-limit-mb MB|default
                           Files browser limit per file, in whole MB (default 1024).
                           Change it on the machine hosting Files and reload the page.
  --heavy-slots N|default  Heavy commands running at once on this machine (1-256).
                           Automatic sizing allows one per 4 CPUs and 4 GiB of usable RAM,
                           at least 1. A reported process memory limit caps usable RAM.
  --nice N|default         Priority coder and council commands, setup and review checks run at;
                           0 runs them normally (0-19; default 10)
  --wait-ms MS|default     Longest wait for a slot before a coder's command is refused
                           (1000-86400000; default 900000 = 15 min, never past the task deadline)
  --heavy PATTERN          A command that takes a slot, such as "npm test*" (repeat; replaces
                           the list). --heavy default restores the built-in list; --heavy none
                           alone marks no coder command heavy

A coder's heavy command waits for a slot before it runs and shows "waiting for a test slot
(N ahead)"; first come, first served. The slot is freed when the command ends, fails or is
cancelled, and a slot whose process has exited is freed by the next command that looks.
A review test run needs both its workspace's turn (team set --test-concurrency) and a
slot; worktree and sandbox setup take one when they are heavy. Patterns are matched
against each command of a Bash line, after cd, env assignments, pipes and && split it.
Slot records live in the NurelCode config folder (${FOLDERS.config}/machine/heavy-slots).

Examples:
  nurelcode machine show
  nurelcode machine set --upload-limit-mb 4096
  nurelcode machine set --heavy-slots 2
  nurelcode machine set --nice 0
  nurelcode machine set --heavy "npm test*" --heavy "node --test*"
`,
  runtime: `Usage:
  nurelcode runtime verify --candidate PATH [--plugin-modules NODE_MODULES] [--only GROUPS] [--json] [--keep]

Checks another version of the runtime NurelCode runs on, before an upgrade, against what
NurelCode relies on: its version and command-line flags, the environment variables and
configuration NurelCode sets, plugin loading and every hook NurelCode uses with the fields it
reads, the provider fetch chain, headers and timeouts, tool metadata, child sessions, events and
plugin teardown, the git status, paths and diffs the Files panel and Changes view read through
its server, the exit message in a terminal, and that main's prompt names only tools its requests
offer, with NurelCode's own plugins loaded. Nothing is installed and nothing reaches a
model: every check runs in a private folder against a scripted provider. Takes a minute or two.

Options:
  --candidate PATH              The runtime binary to check
  --plugin-modules NODE_MODULES The node_modules folder holding the candidate's plugin API
                                (default: the one beside the binary)
  --only GROUPS                 cli, server, tui and/or prompt, comma-separated (default: all;
                                tui needs Python 3); files or failures runs that server check alone
  --json                        Print the report as JSON instead of a table
  --keep                        Keep the private folder of a passing run too

Prints one row per check and exits 1 when any fails; a failure names the part of NurelCode's
runtime adapter to change. The report is saved under runtime-verify/VERSION.json beside the
registry. To try a version, install it into an empty folder of its own with
npm install --ignore-scripts ${RUNTIME.package}@VERSION and pass the binary it installs.

Examples:
  nurelcode runtime verify --candidate /tmp/next/node_modules/.bin/${RUNTIME.binary}
  nurelcode runtime verify --candidate /tmp/next/node_modules/.bin/${RUNTIME.binary} --only cli,server --json
`,
  "team set": `Usage:
  nurelcode team set [OPTIONS]

Options:
  --worktree-setup CMD|none           Run once in each new task worktree (see the example: a new
                                      project has no lockfile yet, so plain npm ci fails there,
                                      and setup must not write files a review would see); a
                                      project's .nurel/testing.json setup replaces it there
  --artifact PATH|none               Allowed extra output path/glob (repeat; replaces list)
  --cache PATH|none|default           Artifact path kept in a coder's worktree for its next task
                                      (repeat; default: the artifacts that name node_modules)
  --setup-timeout-ms MS|default       How long the setup command may run; a longer run is stopped
                                      and the coder starts with its output (default: 600000)
  --test CMD|none                     Command that decides "green" for auto-merge
  --test-concurrency N|default        Concurrent broker test gates per workspace (1-16; default 1)
  --review-rounds N|default           Completed content rejections per task (default: 3)
  --rebase-review changed|always|default
                                      Re-review changed/conflict-repaired patches (default: changed);
                                      identical clean rebases keep approval and run fresh tests
  --queue-limit N|default             Queued tasks (default: 8)
  --max-steps N|default               Ceiling for a running task's steps per turn that main may
                                      raise to with workflow_task_budget (1-1000; default 128)
  --max-continuations N|default       Ceiling for a task's automatic continuations: fresh turns
                                      for a coder that reached its budget while making progress
                                      (0-64; default 8; each task starts with 4)
  --max-task-minutes N|default        A time limit for each new coder task, which never moves:
                                      its coder, reviews and merge gate stop there, while work
                                      approved and tested before it still merges; and the ceiling
                                      for a coder's time window that main may raise with
                                      workflow_task_budget minutes (1-1440; default: off, so time
                                      alone never stops a coder)
  --stall-minutes N|default           A coder turn showing no model output or tool activity
                                      this long is stalled, and resumed (1-240; default 10)
  --repeat-limit N|default            Refuse a call main, a chat agent or a coder makes this many
                                      times in a row in one turn with the same result (a shell
                                      command counts by its command alone; a changed result is
                                      progress and starts the count again; 4-100; default 10)
  --cycle-limit N|default             Refuse a cycle of two or three calls repeated this many
                                      times in a row with the same results (3-50; default 5)
  --merge auto|manual                 Merge reviewed, passing tasks automatically (default: auto)
  --target BRANCH|none                Integration branch (default: the current branch)
  --concurrency DEST=N|default        Concurrent workers at a destination without slots
  --prefill-limit DEST=N|default      Max agents reading a prompt at once (0 = off)
  --reconcile DEST=slots|trust-disconnect|manual|default
                                      How a lane is freed after an unknown request end
  --prefer DEST=N|default             Break ties toward this destination (0-100, higher
                                      first) between servers with equal free openings;
                                      free capacity always decides first
  --reward ID=TEXT|none|default       A behaviour main rewards after spot-checking work
                                      (repeat; replaces the list; none turns rewards off)
  --reward-prefer on|off|default      Free coders with higher standing get work first
                                      (default: on)
  --review-angles on|off|strict|default
                                      Checklists that review work from several angles, 3D
                                      and Blender work above all (default: on)
  --review-cadence TASKS/MINUTES|default
                                      Main's step back comes after TASKS merged tasks; main
                                      hears at most one reminder per MINUTES (default: 3/30)
  --wrap-up-minutes N|default         Time a coder or review gets to wrap up when the
                                      team pauses (1-60; default 3)
  --auto-pause on|off|default         Pause the team when every model server it uses is
                                      unreachable, and resume it when one answers
                                      (default: on)
  --outage-minutes N|default          How long that outage lasts first (1-1440; default 2)
  --session-days N|off|default        Days an ended task's coder and reviewer sessions are
                                      kept after it ended; a launch then
                                      deletes them (1-3650; default 14; off keeps them
                                      and deletes no session at a launch; see sessions -h)
  --task-profile NAME=SETTINGS|NAME=default|default
                                      A task profile's effort and multipliers, as
                                      effort:LEVEL,budget:N,output:N|room (repeat; NAME is
                                      focused, standard or deep; default: focused
                                      effort:low,budget:0.5, standard
                                      effort:default, deep effort:max,budget:1.5,output:room)

For new deep implementation tasks on models with suitable levels and a stable prompt prefix,
max is a ceiling. The first inspection and submission steps use low effort, successful edits
lead to a check at medium when supported, and a failure restores the ceiling. Other work uses
high. Plan tasks and explicit effort settings keep their level. Pin a fixed deep profile with
--task-profile deep=effort:max or restore automatic settings with --task-profile deep=default.

DEST is a destination URL such as http://127.0.0.1:11434/v1; it is stored in the
canonical form team show prints. Options repeat for several destinations.
trust-disconnect is your assumption that a dropped connection stops generation on
that server (SGLang and Radiance stop a request whose connection ends). Whenever a
request's connection ends, cancelled by NurelCode, dropped by the network or by a
server restart, its place is freed at once; it is reported as an assumption, never as
a confirmed stop. With manual, such a request waits for team reconcile. A nurel
gateway always uses trust-disconnect: it ends a request whose connection ends.
Work goes where there are free openings: the coders, reviews and running requests on
each server are counted (and a llama.cpp server's busy /slots, which include other
projects). A coder or reviewer main names keeps the work while its server has room;
otherwise an equivalent agent takes it (same role, prompt, profile, permissions, steps,
bounds and effort, on a model with at least its tools, context and output and the same
vision), or the agent runs the same model on another server with at least its context.
The coordinator can assign work by specialty. In /agents, edit a coder and
choose Specialties. See nurelcode agent update -h for matching, fallback and
learning. Task details in /mission explain specialty assignments.
Automatic review placement prefers a serving gateway route, then a model tagged
review (model strengths) with room. If a gateway reports the reviewer unreachable
and no request reached a model, NurelCode checks for another enabled reviewer or
an updated model for that reviewer. Once the old session is confirmed idle, a fresh
review checks the same saved candidate. No content rejection is charged. A review
that already did work waits for its own model. Task details show the waiting model.
When another server serves main's model too, so work can overflow onto main's server,
that server (without a slot) keeps 2 openings for main (1 when it runs 3 at once); a
single server shared by main and its agents keeps sharing all of them.
Artifact paths permit only untracked/ignored setup and test outputs, never tracked
source, .git, .nurel or the runtime's own folder; **/NAME allows NAME at any depth (**/dist: web/dist too).
Dependency folders (node_modules, .venv, venv, target, .gradle) are allowed at any depth
unless the project tracks one. Other output a test leaves that the project's committed
.gitignore ignores (a build folder, coverage, a cache) never voids its result: it is
removed after the run. A changed tracked file, or a new file that only .git/info/exclude
or nothing ignores, does void it. Fresh review checkouts start without extra inputs.
Use --artifact none alone to clear the list. Existing tasks keep their frozen list.
A coder's next task reuses its last merged task's worktree: it switches to the new
task's branch and base and removes every file git does not track except the cache
paths, so the task sees nothing else the earlier one left. Setup is skipped while the
setup command and the manifests and lockfiles it reads are unchanged since setup last
passed there. A new worktree starts from a clone of the main checkout's cache paths
when its manifests match and it installed since they last changed. --cache none keeps
nothing (setup always runs). A virtualenv records its own path and a target folder
keeps stale build output, so name them with --cache only when that is safe.
Main spot-checks approved and merged work now and then and rewards the behaviours listed
(defaults: tests that prove the change, first-pass approval, a helpful message to a
teammate, a small focused diff), or records a concern, always with the task and its
evidence. Each coder's and reviewer's next brief shows its standing; standing (rewards
less concerns among its latest 20) orders free coders after free capacity.
Test gates share workspace capacity across processes. Existing tasks keep their
frozen cap; mixed tasks respect the strictest active cap. A confirmed failed test
gets one retry on the identical candidate and original deadline. Both runs are
recorded; a pass on retry is reported as flaky. Unknown cleanup is never retried.
Review angles are short checklists that come at checkpoints, never on a timer.
The first ordinary code review above T0 checks boundaries and asks for a trigger
for each blocker. Larger changes also prompt a caller and state check. The
reviewer sees matching recorded test results without another run. Structured
file and line citations are checked in the candidate or the base for deletions.
For a task that made 3D assets (model files, Blender scripts, workflow_blender renders) its
first review lists them (silhouette from four views, scale, parts, materials, the
in-engine view, budget, placement) and its coder gets them once with the commit before
it submits; nothing is blocked. Main hears them when 3D work merges, when it records a
visual goal criterion as passing, and as a step back after TASKS merged tasks, at most
once per MINUTES, and never repeats a checklist still in its context. strict asks every
reviewer to answer each angle, code reviews included; off turns them all off.

Examples:
  nurelcode team set --worktree-setup 'if [ -f package-lock.json ]; then npm ci; elif [ -f package.json ]; then npm install --no-package-lock; fi' --test "npm test" --artifact node_modules --artifact coverage
  nurelcode team set --artifact none
  nurelcode team set --concurrency http://127.0.0.1:11434/v1=2 --reconcile http://127.0.0.1:11434/v1=trust-disconnect
  nurelcode team set --concurrency https://openrouter.ai/api=2
  nurelcode team set --prefer http://192.0.2.21:8002/v1=10
  nurelcode team set --reward "tests=tests that prove the change" --reward "team=a teammate unblocked by your message"
  nurelcode team set --review-angles strict --review-cadence 5/60
`,
  compaction: `Usage:
  nurelcode compaction [show]
  nurelcode compaction set [--auto on|off] [--reserve TOKENS|default]

Examples:
  nurelcode compaction show
  nurelcode compaction set --auto on --reserve default
  nurelcode compaction set --reserve 65536
  nurelcode compaction set --auto off
  nurelcode compaction set -h

In compaction show, midTurnAt is the runtime trigger. betweenTurnsAt is
the earlier threshold for Main and chat agents after a completed reply.
Both are token counts. A null value means automatic compaction is off
or this model needs context discovery at launch.

Automatic threshold compaction defaults to on. With it off, a session that fills
its context ends on a cut-off reply, or on the provider's overflow error, and
waits for /compact.
When enabled, each server-output model defaults to reserving 20% of its own
context: a 524288-token model has a 419430-token input trigger; a 32768-token
agent has a 26214-token trigger. Physical context capacity is unchanged.
A manual-output model reserves its output limit (at most 32000 tokens), and at
least the summary's own reply room up to 20% of its context, so a summary can
reuse the cached conversation: a 131072-token model with an 8192-token output
compacts at 104857. compaction.cap in the registry holds every trigger at or
below a token count, for metered providers. A launch warns when main's
model compacts between turns before a new session's prompt alone fits.
Main's sessions are also compacted between turns: a turn that ends within one
turn's room of the trigger (a quarter of it, at most 64000 tokens: past 355430
tokens on that 524288-token model) is compacted at once and continued once, so
no turn starts with the context nearly full.

An explicit token reserve applies to every active native model and must be below
each verified context limit; 0 removes the reservation. default restores defaults.
Discovered allocations are unknown until launch: show labels them accordingly;
launch checks the reserve after discovery. config and --skip-checks emit context
0 (unknown), disabling threshold compaction for those models. Manual context
settings remain authoritative. No server requests are made by show or set.
These settings persist in the shared registry,
and a running NurelCode applies them once nothing runs. Pruning settings are preserved: compaction.prune
defaults to false, because clearing old tool output rewrites the cached prompt; history then
shrinks only when it is summarized near the context limit.

The trigger uses reported usage from completed turns. A large input or tool
result can jump past it; this is not a tokenizer admission check or an output
cap. Output is bounded by each role's budget (nurelcode generation show).
`,
  goal: `Usage:
  nurelcode goal [show]
  nurelcode goal list
  nurelcode goal reuse ID
  nurelcode goal swarm on|off
${relentlessUsage}
  nurelcode goal undo CHANGE
  nurelcode goal accept PROPOSAL [--reason TEXT]
  nurelcode goal reject PROPOSAL [--reason TEXT]
  nurelcode goal accept|reject --all [--reason TEXT]
  nurelcode goal confirm GOAL:TOKEN [--text WORDING]
  nurelcode goal undo GOAL:TOKEN

Use /goal to choose the result. Keep the current goal, write one, pick a saved
goal or ask Main for suggestions. Suggestions use project and top-level file
names plus the current goal and criteria. Preview a choice before replacing
the current goal. A saved goal copies its criteria and finish level. Earlier
tests and task assignments stay with the earlier run. Use /finish-level for
how thoroughly to finish the work, or choose a different goal there.

${relentlessGuide}

/swarm changes how the team works on this goal only. Main assigns an owner
for implementation and keeps room for other requirements. Spare coders can
independently propose an alternative and find a counterexample. After a
failure they can investigate a recovery. These are read-only tasks. Main
compares reports in its inbox and verifies the result. Normal budgets, tests,
approvals and pause controls still apply. Turning Swarm off stops new
investigations. Use /team pause to pause the team.

The goal ledger keeps one confirmed goal per project (.nurel/goal.json) with
acceptance criteria, evidence and checkpoints. The goal's contract is yours: its
statement, constraints and non-goals, and every criterion you accepted. The
coordinator proposes a goal, finishing or abandoning it, and rewording, dropping
or demoting a contract criterion; you accept those here or with bare /goal in the
terminal UI (before finish you see the criteria against what you set). Its own
plan criteria the coordinator keeps current itself: each change applies at once,
is listed here and in /goal with why and the criterion before, and goal undo
CHANGE takes it back (the newest 100; older ones are archived, still listed).
In /goal you may pin a plan criterion into the contract.
When there is no goal yet, the coordinator's goal from your request applies at
once as provisional, so planning never waits: its criteria are its plan, not
your contract, until you confirm it. Confirm, Edit (your own wording) or Undo it
in /goal, or without the terminal UI: goal show prints the provisional goal with
a GOAL:TOKEN for what it showed, and goal confirm GOAL:TOKEN (--text: in your
words, its criteria staying the coordinator's plan) or goal undo GOAL:TOKEN
decides it. Each acts only while the goal is as shown: after the coordinator
changes a criterion or sets another goal it is refused, and goal show prints
the new token; evidence recorded meanwhile stays. goal accept|reject of the
goal's record works only while the goal is as that record set it. A
provisional goal cannot be finished until you confirm it.
Criterion changes proposed before they applied at once still wait for you:
accept --all or reject --all decides exactly those listed; one that changes
nothing is retired as obsolete.
Set your own goal in the terminal UI either way: type /goal STATEMENT in the chat,
or type /goal alone and choose "Write a new goal" or "Set a new goal".
The goal is set at once, without waiting for the
coordinator's turn; it archives the previous goal and closes its pending
proposals. The coordinator is then asked once to add acceptance criteria:
right away when it is idle, otherwise with its next message.
With a coding team, keep main open. A signed plan can prompt Main to use
a spare coder for independent tasks. If several milestones have no tasks
listed, the first committed draft can trigger one planning check while
the writer continues. Provisional goals stay within the current build
allowance. Main checks ownership and dependencies before assigning work.
If it ends a turn with work outstanding,
the goal keeper can prompt it again after 30 quiet seconds. It allows five
minutes when the end of the turn is unclear. Two automatic turns without
progress or a recorded blocker pause the keeper. Reply in main to resume
the same goal. A pause does not require a new goal. Even when all main
criteria pass, active work and unfinished milestones keep the goal open.
Main checks the original request and adds missing requirements to that goal.
Automatic reminders cannot propose replacing, finishing or abandoning it.
"Criteria needed" never means done. Goal statements are literal text, including
shell snippets. A criterion is met only by passing evidence and turns stale when
the files its evidence inspected change, until the same check passes again or a
recorded replacement verifies the same thing. A stale criterion takes no new
task: NurelCode re-runs its recorded tests and checks itself on the current tree
and records each result (a failure reopens it), and the coordinator repeats a
stale review once. A check NurelCode cannot re-run is shown in the sidebar and
Mission control, and the coordinator is told.
When the goal's last tasks to end moved no criterion (none met one, or passed its
check for the first time), no new task starts: 2 in a row at finish level ship,
3 at solid, 4 at polish. Every end counts (rejected, failed, timed out or
cancelled by the coordinator) but a cancel you asked for, and a merged task
counts a third, so a build that merges steadily pauses only after three times
as many. The sidebar and Mission control show "Paused for direction", running
tasks finish as usual, and the coordinator tells you what was done, where each
criterion stands and what it needs to know. Your reply resumes the team, and so
does a goal change or a result that moves a criterion.

When you replace a goal, follow-ups linked to the previous goal wait. Ask the
coordinator to continue a task explicitly if you still want its open items.
For gameplay criteria, use nurelcode godot replay as test evidence and name
the manifest, project settings, scenes, scripts and required models so edits trigger rechecks.

The goal is what you want. How the team works is separate: working rules are
lessons (nurelcode lessons, /lessons), and what an agent may do at all
is a permission NurelCode enforces. goal accept|reject still takes a lesson's
proposal id from before /lessons existed, with a note.

Examples:
  nurelcode goal
  nurelcode goal undo P12
  nurelcode goal accept P1
  nurelcode goal reject P2 --reason "Out of scope for this milestone"
  nurelcode goal reject --all
  nurelcode goal --workspace /path/to/project
`,
  production: `Usage:
  nurelcode production [list]
  nurelcode production show ID
  nurelcode production approve ID --reason TEXT
  nurelcode production deny ID --reason TEXT
  nurelcode production review ID
  nurelcode production grant (--task ID[,ID] | --main) --category NAME[,NAME] [--data-loss] [--target WORD] [--minutes N] [--reason TEXT]
  nurelcode production revoke GRANT
  nurelcode production approval main|user|main-or-user|default [--reason TEXT]

The production guard. A coder's command that can affect production (a deploy, a
restart, a change on another host, a deletion outside what the work owns, a
migration against a live database, a model server, a publish) waits before it
runs for a decision bound to that exact step; a merge whose files can take an
instance down waits outside the merge queue the same way. Main decides it by
default; you can always decide here or in /production, and the first decision
counts. Main confirms its own such steps (impact, rollback, verification) before
it runs them. Nothing is approved by waiting, a denial is final for that step,
and a step whose outcome was lost is never run again by itself.

list shows what waits, the most pressing first, then recent steps and your
grants; show prints one step in full: what changes, the risk, why it was flagged,
the plan, who asked and its history. review asks a reviewer agent for an
advisory verdict, which lands on the step. grant auto-approves steps of the
categories you name (data-loss, database, deploy, remote, service, cloud,
publish, inference, system) for the tasks you name, or for main's own steps;
data-loss and database need --data-loss too. Each covered step still leaves its
record and passes every other check. approval sets who decides: main (you decide
after 90 s without a decision or during a model outage), user (main only recommends) or main-or-user;
nurelcode lessons undo puts it back.

Declare the project's production hosts (host:port for one service, such as a
tunnel on localhost), URLs, live paths, services and health checks in
.nurel/production.json; main can set them. While work goes on, the checks are
watched (every 120 s, every 15 s for 5 minutes after a step lands), and an
outage is reported with the steps it was observed after, cause unconfirmed.

Examples:
  nurelcode production
  nurelcode production approve pa-0123456789abcdef --reason "Backed up; rollback is the restore"
  nurelcode production grant --task task-... --category service --target staging --minutes 120
`,
  permissions: `Usage:
  nurelcode permissions [show]
  nurelcode permissions skip on [--yes]
  nurelcode permissions skip off
  nurelcode permissions list
  nurelcode permissions clear

Shell commands can set a working folder for each call. If chained cd commands
would mistakenly ask for the parent of the project, NurelCode tells the agent
to retry with explicit folders before anything runs. For an unexpected folder
prompt, reject it and ask the agent to use the exact project folder.

What each kind of agent may do in this project, and your choice to skip
permission prompts here. /permissions in the terminal UI does the same.

  main               allows editing and commands in the project; ASKS before sudo,
                     system-wide installs (npm -g, brew, apt, pip --user, cargo
                     install...), unpacking system packages, git init, reading or
                     writing outside the project (temp folders and ready plugins'
                     installs are allowed), reading .env files, installing
                     NurelCode's browser and workflow_git_init; with a coding
                     team, ASKS before granting a coder system commands, and
                     ALWAYS ASKS before starting a task while .nurel/testing.json
                     has commands you have not allowed in this version (elsewhere
                     they are refused until nurelcode testing trust); hands work
                     only to foreground agents. Its production steps (deploys,
                     restarts, remote changes) run only once it confirms them, or
                     you decide them where production.json says approval: user.
  chat agents        ask where main asks; hand work only where main may.
  read-only agents   read, glob, grep and list in the project; DENY all else.
  council members    read the project, run commands only in their sandbox, post
                     to the board; DENY all else, and every ask is refused.
  coders             edit within their task's paths and run commands in their
                     worktree; DENY outside it, git init outside it, and sudo,
                     system-wide installs and unpacking system packages through
                     any wrapper (env, nice, sh -c, /usr/bin/sudo...) unless main
                     grants the task them (workflow_task_paths system_commands,
                     which asks you); production steps wait for main's or your
                     decision. They are never asked: they are refused.
  reviewers          read the task and give a verdict; DENY all else.

A prompt's answers: once allows that one call. always allows it and every call
matching its pattern (a command's first words, such as "sudo *", or a folder,
such as "/data/*") for EVERY agent in this project, until NurelCode restarts; it
is never saved, and an always for reading a folder lets agents write there too.
reject refuses the call; the agent is told and its turn ends.

Rules match each command of a shell line on its own words (sudo after &&, ;, |,
in ( ) or $( ) asks), not commands another runs: env sudo, sh -c "sudo ...",
xargs sudo, a script file or /usr/bin/sudo are not asked. The rules keep an
honest model in view; they are not a sandbox (SECURITY.md).

--allow-all (or NURELCODE_ALLOW_ALL=1) turns main's asks into allows for one
launch. skip on does it for main and the chat agents in this folder from its
next launch, saved for you outside the project (your state folder, by the
folder's real path: moving or renaming the folder turns it off; nothing in a
repository can turn it on). It never skips: denies, coders' and reviewers'
limits, production steps (pre-approve them with nurelcode production grant),
.nurel/testing.json commands you have not allowed, lessons you have not
accepted (/lessons), and the repeated-call check. The
key guard's ask to run a command outside its sandbox (outside_key_guard) will
join these always-asks. skip on asks you to type yes, or takes --yes without a
terminal; an agent's command can never turn it on. Every launch with it on says
so, and "allow-all" shows beside the prompt. list shows the folders that skip
prompts; clear turns prompts back on in all of them.

A headless run (nurelcode run -- run MESSAGE) answers no prompt: what would ask
is refused and the model is told, and the run goes on. With --allow-all, or in
a folder that skips prompts, it runs those calls instead; the always-asks are
still refused.

Examples:
  nurelcode permissions
  nurelcode permissions skip on
  nurelcode permissions skip off
`,
  lessons: `Usage:
  nurelcode lessons [list]
  nurelcode lessons undo CHANGE
  nurelcode lessons accept PROPOSAL [--text TEXT]
  nurelcode lessons reject PROPOSAL [--reason TEXT]
  nurelcode lessons accept LESSON...
  nurelcode lessons remove LESSON...

Run nurelcode lessons to find IDs. Use a proposal ID such as P3 with --text.
For hand-added lessons, edit .nurel/lessons.md first, then accept or remove
the listed IDs, for example nurelcode lessons accept L1 L2.

Lessons are the team's working rules for this project, kept in .nurel/lessons.md:
how to do the work well here, such as a command that must be run a certain way.
Main adds one when a task teaches the team something, and sets this project's test
settings when they block the work, at once: you never have to accept them. list
shows each change main made, newest first, with its reason; undo puts one back as
it was (a later change to the same setting is undone first). /lessons in the
terminal UI shows and undoes them too. Each rule names who follows it (main,
coders, reviewers) and may carry tags, such as web, tests or blender. accept and
reject decide rules main proposed before lessons applied at once; --text accepts
one in your own words.

Together the rules hold up to 12,000 characters. Each role's prompt gets up to
2,500 characters of its rules, chosen when main's session or a task starts:
the rules you pinned first, then those whose tags match the task's paths and
words (main: its session's first message), then those whose words match, then
the newest. Main, coders and reviewers find the rest with workflow_lessons, and
their prompt says how many there are. list shows each rule's tags and pin, and
how much of each role's budget the pinned and newest rules take. The registry's
lessons block changes the limits: {"lessons": {"store": 12000, "prompt": 2500}}.

Pin, unpin and tag rules in /lessons. Edit or delete them in .nurel/lessons.md,
where a line reads "- [L1] (coder) {pinned, web} text"; the braces are optional.

A lesson is never a permission. What agents may not do is enforced by NurelCode:
coders cannot create, rename, delete or switch branches, move HEAD, rewrite their
task branch, use the shared stash or push, whatever a lesson says. A lesson is
never a goal either: the goal (nurelcode goal) is what you want done.

Examples:
  nurelcode lessons
  nurelcode lessons undo P7
  nurelcode lessons accept P3 --text "Run npm test from packages/workflow"
  nurelcode lessons reject P4 --reason "Already covered by the test tiers"
`,
  tune: `Usage:
  nurelcode tune [--model REF] [--role main|coder|reviewer] [--editor REF] [--record DIR]... [--evidence-only] [--keep]
  nurelcode tune show [--json]
  nurelcode tune log [--model REF] [--json]
  nurelcode tune probe [--model REF] [--record DIR]...
  nurelcode tune adopt [--model REF]
  nurelcode tune undo [--model REF]
  nurelcode tune set --idle suggest|run

Tune mode improves how NurelCode guides one model from evidence of how that model worked, in place
of hand-editing prompts after an incident. It runs only when you run it, or while nothing runs when
the idle policy says so; never on every task.

A tune reads the model's recorded runs (the folders --record names, else the newest under
.nurel/records recorded on that model: record them with nurelcode run --record .nurel/records/NAME
-- run --format json "the task"), its coding tasks' outcomes and its timing-log guard trips, cut-offs
and tool errors. Two editor sessions of the editor model (main's unless --editor names another) work
from that evidence in a scratch folder, reading and writing only there: one on how the model works
with NurelCode's tools and protocol, one on what a good engineer knows for the work. A compose
session merges them or keeps the overlay as it is. Every change must cite the run and step that
motivated it, and keeping the overlay is a real answer.

What a tune may change is the model's overlay, kept beside the registry in tuning/: extra guidance
per role (main 1,500 characters, coder 1,000, reviewer 800, with the tool guidance), tool guidance,
skills main loads on demand, and each role's default profile and effort. Never permissions, keys,
endpoints or models. An edit that fails the checks gets one retry with the reasons; a second failure
keeps the overlay in use.

A checked change from a tune you run takes effect in the next session. With the idle policy set
to run, NurelCode compares the previous and new guidance in fresh Git worktrees on a separate idle
model lane. A regression restores the previous version. Missing capacity or incomplete evidence
leaves replay pending. Use tune probe to retry an active change. Background changes wait for
tune adopt even after passing replay. Use tune undo to go back one adoption and tune log for results.

NurelCode suggests a tune when a role starts using a new model (a new server, another model serving
a gateway role, or model sync recording that another model took over a name or that a model's type
changed) or when a model's results turn rough: under 60% of its coding tasks
succeeding, more than 5 guard trips or 3 cut-offs per 100 requests, or more than 15% of its tool
calls failing. Main hears of a suggestion once in a note and you see it as a notice; tune show lists
them. The idle policy suggest (the default) only suggests; run also tunes a suggested model in the
background once nothing runs, and leaves what it makes for you to adopt.

Options:
  --model REF        The model to tune: an alias (PROVIDER/ALIAS) or a model identity; default main's, or
                     the one --role runs
  --role ROLE        Tune one role's guidance and defaults only (main, coder or reviewer)
  --editor REF       The model that runs the editor sessions (default main's); the evidence,
                     recorded runs included, goes to its server
  --record DIR       A recorded run to read (repeat it for several)
  --evidence-only    Build the evidence and print where it is, without editing
  --keep             Keep the scratch folder (evidence and the editors' sessions) after the tune
  --suggested        Mark the model's suggestion attempted (the idle policy's tune passes it)
  --idle POLICY      tune set: suggest or run

Examples:
  nurelcode run --record .nurel/records/health -- run --format json "Add a health route with a test"
  nurelcode tune --role coder
  nurelcode tune --model lan/qwen --evidence-only
  nurelcode tune undo --model lan/qwen
`,
  council: `The council: advisor models that check main's work and argue it out.

Main (the coordinator) does the work; the council never takes tasks. Each member
answers a question on its own, then the members discuss on a board (seen as A, B,
C), may ask main for an investigation, and each files a final report. Objections
from the reports are recorded and shown until they are dealt with. Nothing the
council says blocks main.

Configure members in the terminal UI with /council (Ctrl+X K by default):
  a add      name, model, description and thinking effort
  e edit     model, description, effort, fork switch, enable/disable, remove
  d on/off   a disabled member finishes a running consultation, then sits out
  f fork     on main's own model a member forks main's context (forks share
             main's cached context on SGLang; on a priced provider forking
             re-sends main's context); any other member starts cold with a
             brief built from the goal, plan, tasks and objections
  s settings completion check, sandbox setup, posts and steps
Members are saved in the model registry under "council"; new consultations use
the current members. Restart when a member uses a provider not loaded at launch.

Asking the council:
  /council, then n      ask a question; u sets the urgency of the next one
                        (background waits for free lanes, normal queues behind
                        the team, urgent goes ahead of new team requests)
  ask main              "ask the council whether ..." - main calls
                        workflow_council_ask; it may also ask on its own, for
                        example before risky changes or when a plan stalls
The result goes to the session that asked and wakes main when it is idle.

/btw: type /btw, then the question in its dialog. A fork of main answers it in a
side panel while Main keeps working. Press t to talk or a to ask more.
Each follow-up can use the last three completed side answers in this chat.
Only s sends the latest question and answer to Main. Press c to ask the
council, p to pin the panel or x to close it. During Talk, Esc interrupts
speech or stops Talk. Press Esc again when Talk is off to close the panel.

Objections: main answers each one with workflow_objection_resolve, as fixed or
overruled with a reason. Open ones, and overruled ones you have not
acknowledged, stay in the sidebar, Mission control and /council; acknowledge an
overruled one there with k.

Completion check (on by default): when main declares the plan complete or every
acceptance criterion is met, the council verifies the criteria: runs the tests,
starts the app on an uncommon port and tries the main flows. Its objections
follow the same rule.

Current limits:
  - paid members with a spend cap (spendCap) are not supported yet
  - forked members need a coding team, and main's server must run at least two
    requests at once (team concurrency 2 or more)
  - members' shell commands run in a sandboxed worktree; they cannot edit the
    project, start team tasks, read ~/.ssh and other key folders, or reach
    anything beyond this machine's loopback (sandbox setup runs outside it)

Examples:
  nurelcode help council
  nurelcode                  then /council in the terminal UI
`,
  generation: `Usage:
  nurelcode generation show [main|AGENT|PROVIDER/ALIAS]
  nurelcode generation set TARGET [OPTIONS]
  nurelcode generation guard-stops [--json]

show ends with a context section: the model's context strategy, and what its requests in the last
7 days of the timing log show: what its gateway reported about thinking continuity (the
X-Nurel-Thinking mode, what X-Nurel-Thinking-Contract granted and where a request fell back,
usage.nurel_thinking report v2: folds, reasoning generated and carried, excised tokens, budget used,
segment cache hits, context tokens, why thinking ended), reasoning tokens per reply, cut-offs,
compactions and cache reuse, and compactions and watchdog stops in sessions with extend replies
against the others, beside coding-task success with and without them. On a Nurel Connect gateway
model, thinkingGateway shows the offer's thinking modes, defaults and ceilings (its connect
thinking view) and what each role's requests send.

Options:
  --reasoning-retention all|current-turn  Replay all reasoning, or only since the last user message
  --template-reasoning keep|template|default
                                         Ask the chat template to keep earlier reasoning, or leave
                                         it to the template; default restores the model default
  --repetition-guard on|off              Stop sustained repetitive streaming prose (default: on)
  --max-output TOKENS|server|default     Per-request token budget (max_tokens); separate from context capacity
  --thinking TOKENS|server|default       Thinking cap within that budget
  --thinking-gateway MODE|default        On a Nurel Connect gateway model: what the role's requests ask
                                         its gateway for (X-Nurel-Thinking): extend, guard, observe or
                                         off; ROLE=MODE names the role. Off by default
  --thinking-wall SECONDS|default        The wall-clock limit an extend turn asks for (wall=)
  --role ROLE                            Set --max-output/--thinking/--thinking-gateway/--thinking-wall
                                         for one role only: coordinator, coder, reviewer, council or
                                         summary (a summary never asks a gateway for thinking continuity)
  --temperature NUMBER|default          Range 0–2; default removes the override
  --top-p NUMBER|default                Range greater than 0 through 1
  --top-k INTEGER|default               0 disables top-k on llama.cpp
  --min-p NUMBER|default                0 disables min-p on llama.cpp

Examples:
  nurelcode generation show main
  nurelcode generation show code-review
  nurelcode generation set main --reasoning-retention current-turn --max-output 32768
  nurelcode generation set main --temperature 1 --top-p 0.95 --top-k 0 --min-p 0
  nurelcode generation set code-review --role reviewer --max-output 98304 --thinking 65536
  nurelcode generation set gpu45-coder-a/coder --role coder --thinking 8192
  nurelcode generation set main --max-output default --thinking default
  nurelcode generation set main --reasoning-retention all --max-output server
  nurelcode generation set main --temperature default --repetition-guard off
  nurelcode generation set coder-1 --thinking-gateway coder=extend --thinking-wall 1800
  nurelcode generation set coder-1 --role coder --thinking server --thinking-gateway extend
  nurelcode generation set main --thinking-gateway default
  nurelcode generation guard-stops

guard-stops lists the repetition guard's last 50 stops in this workspace (.nurel/guard-stops.jsonl),
oldest first: who it stopped, which check fired (cycle: one phrase repeated verbatim; sentences:
a few short "let me" sentences; short: a handful of words cycling; ratio: few new six-word phrases;
nesting: parentheses opened and never closed, a call's own parenthesis aside), its counts, the
repeated unit and the stream's last 2 KB, credentials redacted. The stopped reply's error says the
same in one line, and in a team the team log does too. --json prints every field.

Settings persist per model alias and apply on the next launch, including native
background agents. Shared aliases share settings; slot aliases are independent.
Context discovery and the 512K capacity stay unchanged.

Output budgets: by default a request may generate everything its model's context
leaves after its prompt (the prompt's estimate and a reserve of 2%, at least 2048
tokens, taken off), within the server's own output limit (llama.cpp --n-predict,
a gateway's max_output): a turn that thinks for a while is not cut at a fixed
cap, and a model that does not think stops when it is done. This holds for every
role, whether or not the model thinks; a summary keeps to the room compaction
leaves it. With under 4096 tokens left, a request asks for no max_tokens; a
server that refuses prompt plus max_tokens over its context gets the request once
more without max_tokens. A cap you set (--max-output) or a manual-output model's
own output is the budget instead, with thinking in the role's share of it, and
shrinks to the room but not below 1024 tokens. Coders run as coder, background
and team reviewers as reviewer, cold council members as council (forked members
use the coordinator's role), summaries as summary. Requests that stop at
max_tokens are counted in the agent's timing details.

A model thinks when its registry entry says reasoning: true, or, without a
reasoning setting, when a Nurel Connect gateway's caps say so, when its server
showed it (a llama.cpp chat template that renders thinking, an SGLang reasoning
parser, Radiance's or Ollama's capabilities), when a probe's or session's reply
carried reasoning (recorded at once), or when it has named effort levels.
reasoning: false says it does not. A model nothing says anything about is
budgeted as generously as one that thinks.

Main can think up to 65536 tokens by default on reasoning models with at least
131072 context and 81920 advertised output, subject to provider limits. Short
turns can finish immediately. Explicit settings and Connect policy still apply.

The thinking cap (coordinator 32768 or 65536, coder 16384, reviewer 65536, council 32768,
summary 8192) is sent only to a server that takes one per request, as each
launch reads from the server: Radiance (thinking_token_budget; its own cap, such
as 65536, also limits the default), llama.cpp from build b9616
(thinking_budget_tokens) and SGLang started with --enable-strict-thinking
(custom_params.thinking_budget); never to a Nurel Connect gateway, which caps
thinking itself (see thinking continuity below). A server that refuses the field after all gets
the request again without it, and no field for the rest of the process. Where
no request can cap a model's thinking, a summary asks for no max_tokens, since
one cut while thinking has no text. --role applies the setting to that role
only; without it, to every role on the model. server sends no max_tokens (server output mode only) or no
thinking cap; default restores the defaults. generation show lists each role's
budget and where each number comes from: the context (a llama.cpp server's
per-slot context, an SGLang KV pool, a gateway's context.window or the
registry), the server's output limit and what says whether the model thinks.

Thinking continuity on a Nurel Connect gateway: every request to a gateway sends
X-Nurel-Thinking: v=2 with no mode, so the gateway's operator decides the mode (an
extend trial included) and every reply reports usage.nurel_thinking. NurelCode
sends a gateway no native thinking field: the thinking cap is the gateway's. Each
model request also sends X-Nurel-Tokens: v=1, so while the gateway holds a tool
call's arguments or other output back, its count of the tokens the engine wrote
keeps the reply from counting as stalled and shows in the sidebar ("writing
write · 12.1K tok"); it never counts as usage. In extend mode the gateway lets one turn think past one context window, folding the
reasoning into a verbatim memory and going on. Extend is asked for only for a role
you turn it on for: --thinking-gateway extend sends v=2; mode=extend;
scope=answer (plus wall=S with --thinking-wall), and budget=T where you set
--thinking T, or the offer's ceiling with --thinking server; with neither, the
offer's default budget runs. max_tokens then bounds the answer alone. A reply
the gateway does not run in extend (an image request, say) is still watched, at
that same budget. guard concludes at the budget without
folding, observe only reports, off is the plain relay. Extend and guard are sent
only where the model's connect thinking view lists them; generation show says
what each role sends. Whoever turned extend on, NurelCode reads such a reply as
one long think: the runtime gets the tokens it leaves in the conversation as its
prompt and completion counts (not every token it thought), so it compacts on its
real context, and it prices the reply by those counts too, while the timing log
keeps what the gateway generated; later requests replay only the reasoning after its last fold marker,
the watchdog defers to the gateway's limits (stopping it only after no byte for
max(3 x progress_s, 180) s, past wall + 60 s, or past budget + answer + 4096
tokens), and a thinking error inside the stream waits for the model and goes on.

current-turn is opt-in for a verified local model/template. It preserves current
tool-sequence reasoning, tool calls/results and assistant replies. Stored history
is not edited. A new user turn changes the outgoing prefix and may require a
cache reread; a checkpoint after the changed content cannot avoid that reread.
Hosted thinking APIs may require full reasoning replay; retain all for those.

keep sends chat_template_kwargs preserve_thinking: true (Qwen 3.6) and clear_thinking: false
(GLM 4.7 and later) with every request; templates that read neither ignore them. Many templates
otherwise leave out earlier replies' reasoning at each new user message, and NurelCode's notes,
mail and reminders are user messages too, so the server re-reads the conversation from the
first earlier reply. keep is the default for reasoning models with reasoning-retention all on
OpenAI-compatible servers you run (localhost, a private network, Tailscale, llama.cpp or a
provider marked unmetered); hosted APIs keep template. nurelcode cache shows whether it works.

The guard checks reasoning and response streams for prolonged low-diversity
repetition, paragraph-length loops and repeated character runs. It cancels upstream and reports an error without automatic retries.
A stopped coder alerts the coordinator to change the brief and run a small check before continuing.
Once tool arguments begin, they are not examined or interrupted by this guard.
Reasoning/text from a guard-failed response is excluded from later requests.
Sampling support depends on the serving backend. Test changes before relying on
them for project work. Normal commands do not probe or occupy inference slots.
`,
  effort: `Usage:
  nurelcode effort show [main|AGENT]
  nurelcode effort set main|AGENT LEVEL [--default]
  nurelcode effort reset main|AGENT [--default]
  nurelcode effort verify [main|AGENT]

Examples:
  nurelcode effort show
  nurelcode effort set main high
  nurelcode effort reset code-review
  nurelcode effort reset main
  nurelcode effort verify main
  nurelcode effort set -h

In the TUI, /effort opens an agent/level selector. A level is this project's own:
other projects keep theirs, and show marks each "this project" or "default".
--default makes it every project's default instead, this project's included. It
applies on the next model request, including foreground/background agent turns,
without restarting. Main and each specialist are independent.
Built in: GLM-5.3 (low, high, max; default max) and DeepSeek V4 on llama.cpp
(off, high, max; default high). Ollama models get the thinking levels Ollama
advertises, recorded at launch (muse-glimmer: none, low, medium, high, max).
Unsupported levels fail. Other open-weight models need a model.effort profile
listing the levels their chat template reads; one in the registry replaces a
built-in profile. A level sends reasoning_effort, or exactly the template
variables mapped to it in effort.kwargs (llama.cpp only), for example:

  "effort": { "levels": ["off", "high", "max"], "default": "high",
    "transport": "llama.cpp", "prefixChanges": true,
    "kwargs": { "off": { "thinking": false } } }

gpt-oss reads reasoning_effort low/medium/high; Qwen3 reads enable_thinking.
Changing effort can change the rendered prompt prefix and reread cached context
(prefixChanges); set it before long sessions when possible. Effort is not an
output cap; it does not interrupt an in-flight generation. verify renders each
level through the llama.cpp server's /apply-template, without generating tokens
or using inference slots, and fails when the template ignores a level. For an
Ollama model it checks the levels against the ones Ollama lists for it.
`,
  slots: `Route the main model and a native specialist to separate llama.cpp slots.

  slots configure --agent NAME

Examples:
  nurelcode slots configure --agent code-review
  nurelcode slots configure -h
`,
  "slots configure": `Usage:
  nurelcode slots configure --agent NAME [--slots N] [--main-slot ID] [--agent-slot ID]
  nurelcode slots configure --slots N

Options:
  --agent NAME       Existing native specialist to move onto the main server
  --slots N          Server's configured slot count (default: the one recorded, else 2)
  --main-slot ID     Main conversation slot (default: the one recorded, else 0)
  --agent-slot ID    Specialist slot (default: its current one, else the first free one); must differ from the main slot

Examples:
  nurelcode slots configure --agent code-review
  nurelcode slots configure --agent code-review --slots 2 --main-slot 0 --agent-slot 1
  nurelcode slots configure --agent code-review --slots 3 --agent-slot 1
  nurelcode agent add project-check --model PROVIDER/ALIAS --prompt-file packages/workflow/prompts/project-check.txt --description "Check requirements, task progress and verification evidence"
  nurelcode slots configure --agent project-check --slots 3 --agent-slot 2
  nurelcode doctor
  nurelcode benchmark code-review
  nurelcode agent update code-review --model code-review/model

Requires a llama.cpp main provider with contextSource: llama.cpp. Copies the
main model/settings into a specialist alias, pins requests with id_slot, enables
cache_prompt and background native delegation. Keeps the old model destination
available for switching back. Does not launch/reconfigure the inference server.
The main model's per-slot context/output policy is retained; windows do not add.
Selects nurel as the coordinator and disables tool-output pruning for cache reuse.

In the UI ask: "Start a background code-review of these files, continue the
independent tests, then collect its findings." The coordinator calls
workflow_agent_start, continues independently, then workflow_agent_result.
workflow_agent_cancel stops an unneeded task. Native task still waits.
Only one background job per destination/slot runs in this harness process.
Configure each specialist separately with the same --slots count and different
--agent-slot IDs. Three slots can run main + two distinct background specialists.
project-check receives a bounded, fresh parent-session todo snapshot at dispatch;
the coordinator supplies requirements, collects findings and updates checkboxes.
This is model-guided milestone checking, not a durable project-wide task engine.
Other nurelcode processes share the server slots and can replace cached prefixes;
pinning is routing, not an exclusive server reservation. A busy slot queues work.
Launches warn when another local nurelcode process already pins the same slot.
Jobs run while nurelcode stays open; child transcripts remain in the runtime's sessions.
Avoid editing reviewed files while review is running. Changes apply once nothing runs.
Normal pinned launches check inventory/slots without random inference that would
evict caches. doctor --probe exercises chat/tools through a non-main slot, so the
main prefix survives; specialist slot caches may be replaced.
`,
  agent: `Manage specialists available to nurelcode.

  agent add NAME      Add a specialist by endpoint or JSON definition
  agent select NAME   Choose a native specialist or the nurel coordinator
  agent update NAME   Change an existing specialist's model, destination or turns
  agent remove NAME   Remove its definition

Examples:
  nurelcode agents
  nurelcode agent add -h
  nurelcode agent update -h
  nurelcode agent remove -h

In the terminal UI, /agents opens the agent manager. Disabled, unconfigured
roles are listed too; choosing a model for one offers the models your servers
serve, and enabling one asks for its model first.
Use activate/deactivate to retain a definition while changing availability.
Restart running sessions after persistent changes.
`,
  "agent add": `Usage:
  nurelcode agent add NAME --url URL --model UPSTREAM_ID [OPTIONS]
  nurelcode agent add NAME --model PROVIDER/ALIAS [OPTIONS]
  nurelcode agent add NAME --path DEFINITION.json [OPTIONS]

Options:
  --kind agent|text|vision|image       Role (default: read-only native agent)
  --provider-kind openai-compatible|ollama|openrouter|openai-images
  --provider NAME                     New provider name (default: agent name)
  --description TEXT                  Explain when the coordinator should use it
  --prompt-file FILE                  Read its prompt from a local file
  --context TOKENS                    Initial/configured context (default: 32768)
  --context-source llama.cpp          Discover context/output from /slots and /props
  --api-key-env NAME                  Read credentials from that environment variable
  --reasoning                         Replay reasoning_content for thinking models
  --disabled                          Add without activating
  --steps TURNS                       Native-agent model-turn budget (default: 32)
  --role coder|reviewer|primary       Coder (own worktree), reviewer (default), or primary: a chat agent you switch to with Tab
  --profile TEXT                      Instructions the coordinator and coder see
  --specialties TAGS                  Coder specialties, comma-separated, or none to clear
  --assignment auto|prefer|require    How to route matching work (default prefer)
  --learning on|off                   Learn from similar tasks in this project (default on)
  --paths GLOB                        Coder edit limit inside its worktree (repeatable; all = none)
  --bash PATTERN                      Allowed coder command pattern (repeatable; all = none)
  --timeout-ms MS                     A coder's or a reviewer's time window, given again while
                                      it makes progress (default: none, so time alone never
                                      stops either)
  --model-requests N                  Model-request budget per task (default: 2 x steps)
  --tool-calls N                      Tool-call budget per task (default: 8 x steps)

Examples:
  nurelcode agent add reviewer --url http://localhost:11434 --provider-kind ollama --model qwen3.8:27b-mlx --reasoning --description "Review code changes for bugs"
  nurelcode agent add reader --url http://HOST:11434 --provider-kind ollama --model VISION_MODEL:TAG --kind vision
  nurelcode agent add gpu-review --url http://HOST:8080/v1 --model SERVER_MODEL_ID --context-source llama.cpp
  nurelcode agent add cloud-review --url https://openrouter.ai/api/v1 --provider-kind openrouter --model VENDOR/MODEL --api-key-env OPENROUTER_API_KEY
  nurelcode agent add image-maker --url http://HOST:8081/v1 --provider-kind openai-images --model IMAGE_MODEL --kind image
  nurelcode agent add second-review --model ollama/qwen
  nurelcode agent add focused-review --model ollama/qwen --steps 48
  nurelcode agent add file-review --path /path/to/reviewer.json

With --url, --model is the server's advertised ID/tag/path; otherwise it is a
configured provider/alias. Root server URLs gain /v1 (OpenRouter: /api/v1).
An image or vision helper backs the image or vision plugin: to draw or read
images with a model already set up, use nurelcode plugin add image|vision --model
PROVIDER/ALIAS, which /plugins and Manage agents use too; agent add --kind image or
vision adds a new endpoint for one. Definition promptFile paths resolve relative
to that JSON file. --prompt-file resolves relative to your current directory. Native definitions may include
background: true for asynchronous start/result/cancel tools. --steps overrides
the definition's steps. Use a positive integer; turns are model requests, not
tokens or individual tool calls. Model servers must already run.
`,
  "agent select": `Usage:
  nurelcode agent select NAME [--default]

Examples:
  nurelcode agent add thinker --model lan/glm --role primary
  nurelcode agent select thinker
  nurelcode agent select nurel
  nurelcode run --agent thinker

Selection persists for this project (other projects keep theirs; --default makes
it every project's default) and enables the chosen native agent. Chat agents (role primary)
keep the usual coding tools and switch with Tab. Reviewers stay read-only; in a
coding team they are delegation targets, so use role primary for direct chat.
Coders run as team tasks in their own worktrees. Vision, text, and image
specialists are tools and cannot be selected. run --agent changes selection for
that launch only.
`,
  "agent update": `Usage:
  nurelcode agent update NAME --model PROVIDER/ALIAS [--default]
  nurelcode agent update NAME --model-id UPSTREAM_ID
  nurelcode agent update NAME --url URL --model UPSTREAM_ID [OPTIONS]
  nurelcode agent update NAME --steps TURNS
  nurelcode agent update NAME --description TEXT
  nurelcode agent update NAME --prompt-file FILE
  nurelcode agent update NAME --avatar PACK
  nurelcode agent update NAME --icon GLYPH --color primary|secondary|accent|success|warning|error|info|#rrggbb
  nurelcode agent update NAME [TEAM OPTIONS]

  --default                          With --model: every project's model for it, not only this project's
  --description TEXT                 Explain when to use this agent (1-400 characters)
  --prompt-file FILE                 Replace its prompt with the file's text (relative to the current folder)
  --avatar PACK                      Avatar pack (eye, bot, critter, glyph, orb or an extra one such as knight, dragon or fairy) or a custom avatar file name

Team options:
  --role coder|reviewer|primary       Coder (own worktree), reviewer (default), or primary: a chat agent you switch to with Tab
  --profile TEXT                      Instructions the coordinator and coder see
  --specialties TAGS                  Coder specialties, comma-separated, or none to clear
  --assignment auto|prefer|require    How to route matching work (default prefer)
  --learning on|off                   Learn from similar tasks in this project (default on)
  --paths GLOB                        Coder edit limit inside its worktree (repeatable; all = none)
  --bash PATTERN                      Allowed coder command pattern (repeatable; all = none)
  --timeout-ms MS                     A coder's or a reviewer's time window, given again while
                                      it makes progress (default: none, so time alone never
                                      stops either)
  --model-requests N                  Model-request budget per task (default: 2 x steps)
  --tool-calls N                      Tool-call budget per task (default: 8 x steps)

Examples:
  nurelcode agent update code-review --model ollama/qwen
  nurelcode agent update code-review --model-id YOUR_NEW_MODEL:TAG
  nurelcode agent update code-review --steps 32
  nurelcode agent update code-review --description "Review correctness and missing tests"
  nurelcode agent update thinker --role primary
  nurelcode agent update coder-4 --model nurel/deepseek --specialties ui,ux,graphics,gaming --assignment prefer
  nurelcode agent update glm-coder --role coder --profile "TypeScript backend; tests first" --paths "src/api/**" --paths "test/api/**"
  nurelcode agent update project-check --steps 48
  nurelcode agent update image-to-text --model-id YOUR_NEW_VISION_MODEL:TAG
  nurelcode agent update code-review --url http://OTHER_HOST:11434 --provider-kind ollama --model YOUR_NEW_MODEL:TAG --reasoning
  nurelcode agent update code-review --url http://HOST:8080/v1 --provider-kind openai-compatible --model SERVER_MODEL_ID --context-source llama.cpp
  nurelcode doctor --probe

In Manage agents, edit a coder and open Specialties. Tags, assignment and
learning apply to new tasks across projects. The model choice can be local.
Use up to eight lowercase tags (letters, digits, hyphens), e.g. ui, graphics,
gaming, physics or a project term. The coordinator can send specialties with
agent auto. Otherwise NurelCode matches the title and paths to known tags.
Auto balances coder and model matches. Prefer favors a matching coder over
an equally matched model when free. Require restricts each matching tag to
enabled Require coders with that tag. If none can take it the task waits for
a new assignment. Avoid conflicting requirements on multi-specialty work.
For new tasks, a better specialty match can take a named assignment within
the same permission and profile limits. Names break ties. Use Require to
pin a coder. Continuations favor the original named coder when eligible.
The coordinator can require all specified tags, a named coder, vision input
or a minimum context window. Use a direct model for a fixed engine choice.
Mission Control task details show the choice. After five similar outcomes,
project history breaks ties using merges, reviews, checks, time and tokens.
Learning off excludes this coder from that ranking and new samples. Normal
team statistics still run. Clearing specialties also resets assignment.

Without --url, --model selects an existing configured alias; --model-id changes
the actual server model on the current endpoint. Use either flag, not both.
Endpoint options: --provider NAME, --provider-kind KIND, --api-key-env NAME,
--context TOKENS, --context-source llama.cpp, --reasoning.
The provider kind defaults to the current destination's kind; specify it when
moving between server types. New OpenRouter destinations use OPENROUTER_API_KEY.

Updates keep settings you do not change. Shared aliases are copied when
changing an upstream ID so other agents/the main model keep
their model. Raw-ID changes retain declared model capabilities/settings and
clear cached server output and refresh automatic context; manual context stays
configured. doctor --probe checks actual compatibility.
URL changes create a new provider, or choose a registered alias to reuse one.
Restart the session afterward. Updates do not download weights or start servers.
An option agent update does not apply is refused, and nothing changes: an agent
keeps its kind (remove and add it again), deactivate turns it off, and the
endpoint options apply only with --url (--context also with --model-id).

--steps sets a positive integer model-turn budget for native agents; it can be
used alone or with a model/destination change. The default is 32 when no steps
are configured. This guard limits prolonged exploration independently of the
context capacity, generation-token cap and provider timeout. Existing sessions
keep their startup budget until the next launch.

A coder's steps, model requests and tool calls are checkpoints, not walls: a turn
that reaches one is asked to wrap up, and NurelCode continues the coder in a fresh
turn with one more original allowance while it makes progress (a new commit,
changed files or new tool calls), 4 times per task by default. Main can raise a
running task's budget with workflow_task_budget, up to the ceiling set with
nurelcode team set --max-steps and --max-continuations. A coder has no time limit
unless you set one (--timeout-ms, team set --max-task-minutes): main follows its
commits and hears from NurelCode only when it stops making progress, loops, burns
its budget or writes outside its paths.
`,
  "agent remove": `Usage:
  nurelcode agent remove NAME

Examples:
  nurelcode agent remove code-review
  nurelcode agent remove image-to-text
  nurelcode agents

Removes the named specialist from the registry. If it was selected, selection
returns to nurel automatically. Shared provider/model entries are retained.
Model weights and inference servers stay in place. The built-in nurel
coordinator cannot be removed. Unknown names fail without changing settings.
Restart the session afterward. For a reversible disable, use deactivate NAME.
`,
  catalog: `Usage:
  nurelcode catalog openrouter [FILTERS]
  nurelcode catalog openrouter import UPSTREAM_ID --alias NAME [--offer]
  nurelcode catalog openrouter refresh [--reset]

Filters (combined):
  --free                 Explicit zero prompt/completion pricing, no request/image fee
  --tools                Advertised tool calling (required for coordinator/native agents)
  --vision               Image input
  --reasoning            Advertised reasoning control
  --search TEXT          Match model ID or display name, ignoring case
  --context TOKENS       Minimum advertised context window
  --sort name|context|price
                         Alphabetic, largest context, or lowest input price first
  --limit N              Return up to N matches (default 30; maximum 1000)

Examples:
  nurelcode catalog openrouter --free --tools
  nurelcode catalog openrouter --vision --reasoning --context 131072
  nurelcode catalog openrouter --search qwen --sort context --limit 10
  nurelcode catalog openrouter import VENDOR/MODEL:free --alias free-coder
  nurelcode model offer openrouter/free-coder
  nurelcode model select openrouter/free-coder
  nurelcode agent add cloud-review --model openrouter/free-coder --disabled

OpenRouter is included in fresh installations. Browsing works before init and
needs no key; it explicitly downloads public model metadata, never calls inference.
Prices are USD per million tokens; missing prices are unknown, never free.
Catalog availability, limits and free-model rate limits can change.
Import requires a registry, preserves other settings and refuses alias replacement.
It copies the advertised capabilities and context, with an output budget of the
top provider's advertised completion maximum (16384 where none is advertised),
bounded by half the context, and the prices, which the runtime uses to report each
reply's cost. Import alone does not activate an agent, change main, or list the
model in /models.
An explicitly advertised reasoning.supported_efforts profile also enables /effort;
missing effort levels are never guessed from the reasoning capability alone.
Save the key once before offering, selecting or using a model: nurelcode key set
OPENROUTER_API_KEY (or /key in the app), or export it in the shell, which wins.
The registry stores only the environment variable name. --offer requires the key
and tool support; a running NurelCode then lists the model in /models once nothing runs.
Coding-team sessions support /models switching to offered models on dedicated
coordinator lanes. Worker slots and unpinned worker servers stay reserved;
retained tasks keep their frozen models. An imported or offered model's lane is
available once a running NurelCode has taken it up, when nothing runs. Missing keys skip optional offered models
with a warning, leaving a local main usable.
For an existing OpenRouter provider with a different name, use that name in place
of openrouter; its URL and apiKeyEnv are preserved.

refresh reads the catalogue once and brings every model of the provider to it: its
context, output budget, prices and advertised effort levels (what was set by hand
stays, and is named; --reset takes the catalogue's there too). It warns of a model OpenRouter retires (its expiration_date) or no longer
lists, leaving that one as it was, and backs the registry up before a change.
nurelcode models sync --catalog does the same beside its server checks; plain
models sync never downloads the catalogue.
`,
  routing: `Usage:
  nurelcode routing show [PROVIDER[/ALIAS]]
  nurelcode routing set PROVIDER[/ALIAS] [OPTIONS]

OpenRouter routes each request to one of the providers hosting its model. These
settings go in every request to an OpenRouter model as its provider object and,
for --fallbacks, its models list. Set them on the provider for every model of it,
or on one model (PROVIDER/ALIAS), whose own settings win field by field.

Options (each takes default to remove it):
  --order A,B            Try these providers first, in order (OpenRouter's slugs)
  --only A,B             Use only these providers
  --ignore A,B           Never use these providers
  --allow-fallbacks on|off
                         Whether other providers may serve when those named fail
  --provider-sort price|throughput|latency
                         Prefer the cheapest, fastest or quickest-answering provider
  --data-collection allow|deny
                         deny: only providers that do not keep or train on prompts
  --zdr on|off           Only providers with zero data retention
  --max-price prompt=USD,completion=USD[,request=USD,image=USD]
                         Most to pay per million tokens (per request, per image)
  --fallbacks ID,ID      A model's fallback models (up to 8), tried in turn when it
                         fails or is unavailable; ALIAS only

Examples:
  nurelcode routing set openrouter --data-collection deny --zdr on
  nurelcode routing set openrouter/cloud --order anthropic,google-vertex --allow-fallbacks off
  nurelcode routing set openrouter/cloud --provider-sort throughput --max-price prompt=3,completion=15
  nurelcode routing set openrouter/cloud --fallbacks vendor/other-model,vendor/third-model
  nurelcode routing set openrouter/cloud --order default --fallbacks default
  nurelcode routing show openrouter/cloud

Settings OpenRouter cannot meet (no provider left, a price below every offer)
fail the request with OpenRouter's reason. Fallback models are billed at their
own prices. A launch sends the settings saved when it started.
`,
  "catalog import": `Usage:
  nurelcode catalog openrouter import UPSTREAM_ID --alias NAME [--offer]

Examples:
  nurelcode catalog openrouter import VENDOR/MODEL:free --alias free-coder
  nurelcode catalog openrouter import VENDOR/VISION-MODEL --alias vision --offer
  nurelcode catalog openrouter import VENDOR/MODEL:nitro --alias fast-coder
  nurelcode model offer openrouter/free-coder
  nurelcode agent add reviewer --model openrouter/free-coder --disabled

Use an exact ID from catalog openrouter, or one with a routing variant OpenRouter
accepts (:nitro for throughput, :floor for price, :online for web search, or any
other :variant): the alias takes the base model's metadata and requests keep the
variant. NAME is a new local alias, using up to
48 lowercase letters, digits and hyphens, starting with a letter. Existing aliases
are never overwritten. Text/chat models can be imported; --offer also requires
advertised tool calling and the configured key environment variable to be set.
Import without --offer to configure a model before setting your key. No agent is
created or activated, and main is unchanged. Restart after offering or assigning.
See catalog -h for filters, capabilities, pricing and key setup.
`,
  model: `Manage the development coordinator's main inference model.

  model select PROVIDER/ALIAS
  model offer PROVIDER/ALIAS
  model withdraw PROVIDER/ALIAS
  model vision PROVIDER/ALIAS [on|off|show]
  model strengths PROVIDER/ALIAS [TAG ...] [--show]

Examples:
  nurelcode model select lan/glm
  nurelcode model select -h
  nurelcode model offer -h
  nurelcode model withdraw -h
  nurelcode model vision -h
  nurelcode model strengths -h

Agent selection chooses a role; model selection chooses coordinator inference.
`,
  "model vision": `Usage:
  nurelcode model vision PROVIDER/ALIAS [on|off|show]

Examples:
  nurelcode model vision lan/glm
  nurelcode model vision lan/glm on
  nurelcode model vision ollama/qwen off
  nurelcode doctor

Normal launches detect llama.cpp /props and Ollama /api/show image support,
without loading models or enabling image input. Doctor reports fresh evidence;
show reports the last launch's evidence (available: null means unknown).
on/off is an explicit capability setting, including for servers without metadata.
It updates every alias of the same upstream model on the same endpoint, with
the same provider kind and credential environment variable, including worker slots.
Other destinations and models are kept. An enabled vision helper must be
deactivated before turning off its model's image input.
A running NurelCode applies it once nothing runs. Use a new session when changing image mode: resuming old image
history under a different mode can change its rendering and reread the cache.
This controls image input, not image generation or video support.
`,
  "model strengths": `Usage:
  nurelcode model strengths PROVIDER/ALIAS TAG [TAG ...]
  nurelcode model strengths PROVIDER/ALIAS
  nurelcode model strengths PROVIDER/ALIAS --show

Examples:
  nurelcode model strengths gpu45-review/reviewer council ideation
  nurelcode model strengths gpu45-review/reviewer --show
  nurelcode model strengths gpu45-review/reviewer

Tags say what a model is good for, so main can choose who to ask.
Auto-assigned coding tasks match these tags too. For a particular coder,
use agent update --specialties (see nurelcode agent update -h). Main reads
"good for: council, ideation" beside every agent and council member on the
model: in its team list, its council list and the agent descriptions, and it
prefers tagged models when choosing council members or discovery and ideation
helpers. Give at most 8 tags of 1-32 lowercase letters, digits and hyphens;
the tags replace the previous list, and no tags clears it. --show prints them.
Each change backs up the registry under backups/ first; a running NurelCode applies it once nothing runs.

The tags follow the model: when its server moves to a newer version of the
same model (ornith to ornith-1.5), models sync keeps them; when it moves to
an unrelated model, they are dropped and the change says so.
`,
  "model select": `Usage:
  nurelcode model select PROVIDER/ALIAS [--default]

Examples:
  nurelcode model select lan/glm
  nurelcode model select reviewer/model
  nurelcode agent select nurel

The alias must already be configured and declare chat/tool support. The main
model is also used for titles and summaries. It is this project's main: other
projects keep theirs. --default makes it every project's default main instead,
this project's included. Restart the session to apply.
To register a destination, use agent add NAME --url URL --model UPSTREAM_ID.
`,
  "model offer": `Usage:
  nurelcode model offer PROVIDER/ALIAS

Examples:
  nurelcode model offer ollama/qwen
  nurelcode model offer openrouter/cloud-coder
  nurelcode catalog openrouter import VENDOR/MODEL --alias cloud-coder

Lists a configured chat/tool model in /models (a running NurelCode, once nothing runs).
Its context, output, effort and generation settings are kept. Offering neither
changes main nor creates or enables an agent. Configure the provider's key
environment variable before launch when credentials are required.
Coding-team sessions also support /models switching on dedicated coordinator
lanes. Worker slots and unpinned worker servers remain reserved, and retained
tasks keep their frozen models. Missing keys skip optional offered models with
a launch warning. Restart after offering a new model to register its lane.
`,
  "model withdraw": `Usage:
  nurelcode model withdraw PROVIDER/ALIAS

Examples:
  nurelcode model withdraw openrouter/cloud-coder
  nurelcode model withdraw ollama/qwen

Removes this model's optional /models listing, once nothing runs. It keeps the
provider, model and agent definitions, and does not change main. A model still
used by main or an enabled agent remains available for that role.
`,
  activate: `Usage:
  nurelcode activate NAME [--model PROVIDER/ALIAS]

Examples:
  nurelcode activate code-review
  nurelcode activate code-review --model ollama/qwen
  nurelcode activate image-to-text --model ollama/qwen

Enables an existing specialist with its stored model or a configured alias.
The chosen model must support the role's capabilities. No server is started.
Restart the session; verify with nurelcode doctor --probe.
`,
  deactivate: `Usage:
  nurelcode deactivate NAME

Examples:
  nurelcode deactivate image-to-text
  nurelcode agent select nurel
  nurelcode deactivate code-review

Retains its definition and model for later activation. Switch to nurel before
disabling a selected native agent. Use agent remove NAME to delete it instead.
Restart the session to apply. Inference servers are not stopped.
`,
  init: `Usage:
  nurelcode init

Examples:
  nurelcode init --registry /path/to/new/workflow.json
  nurelcode endpoint add http://HOST:PORT/v1 --main

Creates a private registry with the example's specialists, disabled, and no model
server: none is assumed. Add yours with nurelcode endpoint add URL --main, or start
nurelcode in a terminal and add it there. Never overwrites an existing file.
./setup.sh initializes it and installs the shortcut on a new machine.
`,
  registry: `Usage:
  nurelcode registry restore [BACKUP]

Examples:
  nurelcode registry restore
  nurelcode registry restore ~/.nurel/backups/workflow-before-setup-20261105-101010-123.json

Puts a backup of the registry back in its place: BACKUP, or the newest one under backups/
beside the registry that NurelCode can use. The file it replaces is kept there too, as
workflow-before-restore-…, so nothing is lost. It never reads the registry first, so it
repairs one that cannot be used: one that is not valid JSON, or that breaks a rule, which
every command names with its file and problem. A launch on such a registry starts on its
newest backup that works, read only, and says so; once restored, the next launch saves again.
`,
  endpoint: `Usage:
  nurelcode endpoint add URL [--main] [--model ID] [--name NAME] [--key-env NAME]
                         [--provider-kind openai-compatible|ollama|openrouter]

Examples:
  nurelcode endpoint add http://HOST:PORT/v1 --main
  nurelcode endpoint add http://127.0.0.1:11434/v1 --main --model qwen3-coder:30b
  nurelcode endpoint add http://gpu-box:8000/v1 --name review-box
  nurelcode endpoint add https://openrouter.ai/api/v1 --model VENDOR/MODEL --main
  nurelcode endpoint add https://my-server.example/v1 --key-env MY_SERVER_KEY

Asks the server which models it serves and adds it as a provider with each of
them (or only --model ID), named after its host unless --name is given. --main
makes the model main; a server listing several needs --model. A server already
set up gains the models it lacks. The kind follows the URL: OpenRouter by its
host, Ollama by port 11434, otherwise the OpenAI API (llama.cpp, SGLang, vLLM).
OpenRouter lists hundreds of models, so --model names the one to add.
--key-env names the variable holding the server's key; the key itself is never
an argument: save it with nurelcode key set NAME. The previous registry is
backed up under backups/ beside it; a missing registry is created. Restart
nurelcode to use the server. A URL that answers as a nurel gateway is set up as
nurelcode connect URL sets it up (see connect -h), and takes connect's --coders N,
--creatives N, --reviewers N, --reviewer, --council N and --yes there.
`,
  "connect roles": `Usage:
  nurelcode connect roles [--provider NAME]
  nurelcode connect roles set ROLE ALIAS[,ALIAS] [--provider NAME]
  nurelcode connect roles set ROLE default [--provider NAME]

See which model answers each role and change the order for your key.
Changes apply to every project using this key. Use default to restore the
gateway's choice. The video role takes engine names. Use --provider NAME
to choose a gateway, or open /connect-roles in the app.

Examples:
  nurelcode connect roles set coder qwen36,pennyroyal
  nurelcode connect roles set coder default
`,
  "connect loras": `Usage:
  nurelcode connect loras [--provider NAME]

List the live video adapters, supported styles and restrictions for your key.
By default this follows the project's video gateway. Use --provider NAME
to inspect a specific gateway. No video is rendered.

See nurelcode help video for examples of choosing a style or adapter.
`,
  "connect capacity": `Usage:
  nurelcode connect capacity [--provider NAME]

Show available background starts, queue depth and recent timings by model.
Capacity is an estimate. Aliases may share a backend. Use --provider NAME
to inspect a specific gateway.
`,
  connect: `Usage:
  nurelcode connect URL [--key-env NAME] [--name NAME] [--main] [--coders N] [--creatives N] [--reviewers N] [--council N] [--yes]
  nurelcode connect [--provider NAME]
  nurelcode connect capacity [--provider NAME]
  nurelcode connect loras [--provider NAME]
  nurelcode connect roles [--provider NAME]
  nurelcode connect roles set ROLE ALIAS[,ALIAS] [--provider NAME]
  nurelcode connect roles set ROLE default [--provider NAME]

Examples:
  nurelcode connect http://192.0.2.21:8088
  nurelcode connect http://gateway:8088 --main --coders 3 --reviewers 1 --council 3
  nurelcode connect
  nurelcode connect roles
  nurelcode connect roles set coder qwen36,pennyroyal
  nurelcode connect roles set coder default

A nurel gateway gives one key per person every model of its fleet: it places
each request, queues and fails over itself. connect URL checks that the URL is a
gateway (GET /nurel/v1/hello, no key), then asks for your key: paste it when
asked (it stays hidden), or pipe it in. Once the gateway accepts it, it is saved
in NurelCode's key store as NUREL_CONNECT_KEY (--key-env names another variable;
a second gateway's key gets one of its own, NUREL_CONNECT_KEY_<ID> after its id).
A gateway at a plain http address other than this machine's is warned about:
its key crosses the network unencrypted.
The gateway is added as a provider of kind nurel (named nurel unless --name)
with what its connect document offers your key:
  - its roles as models: @main (coordinator), @coder (worker agents) and
    @reviewer (independent review), plus any other role it offers. The gateway
    resolves a role on every request, so an outage or a new model needs no
    change here. Each role's budget is that of the model answering for it now:
    the first in its chain with tool calling that can serve;
  - every model it offers by name, with its context, image input, tool calling,
    parallel streams and state (ready, busy, loading, standby, offline).
A setup without a main model gets @main; otherwise --main, or yes at the
question, makes @main the main model. Then the team step, which ./setup.sh
shares for a gateway:
  - coders write code, each in its own git worktree, and code reviewers read
    each coder's change before it merges. --coders N and --reviewers N
    (--reviewer is 1) say how many in all, 0 to 16; at a terminal connect asks,
    showing the ones you have. Agents already in the role count, the example's
    code-review among them: a smaller number turns the last ones off (Manage
    agents turns them on again), a larger one turns idle ones back on, then
    adds new ones on @coder and @reviewer. Neither leaves the team as it is;
  - --creatives N sets a separate count of creative coders on @creative
    when its models support tools. Use @vision for image checks.
  - the council is not part of that team: advisors (skeptic, pragmatist and
    inventor by default) who deliberate on decisions when you or main ask with
    /council, and review no code. A registry without a council gets the default
    members on models the coders and code reviewers do not use where others
    can serve (never @coder or @reviewer while @main or a plain model can).
    At a terminal connect shows them and asks how many (0 for none, s to let
    the first launch set them up); --council N seats the first N; without a
    terminal all of them. A council set up already stays; /council changes it.
connect ends with the team as Mission control shows it: main, the coders, the
code reviewers and the council, each on its model. The registry is backed up
first; restart nurelcode to use the gateway.

A gateway is known by the id its hello gives and the address it was set up at.
Any host can answer with a gateway's id, so connect to that id at another
address (its machine on another network) asks first whether the gateway moved:
only a yes (--yes without a terminal) sends your saved key there and moves its
provider, with its models, key and every agent on it, and the team's settings
for that address; connect says what followed. The old address is never asked,
so it may be unreachable. A launch that finds a gateway's
provider unreachable while the same gateway answers for another provider
elsewhere says which connect moves the team there.

Nothing is pinned behind a gateway: no slots, slot leases or context probes.
The team's agents share the gateway as one destination, admitted up to the
parallel streams of the models answering its roles (at most 16; team set
--concurrency changes it). nurelcode endpoint add URL and ./setup.sh take
the same path for a URL that answers as a gateway, and nurelcode scan lists
gateways on port 8088.

NurelCode follows the gateway while it runs: it reads the connect document at
each launch, again when a response's X-Nurel-Rev or the model answering a role
says it changed, and otherwise every 60 s (an unchanged document costs a 304).
Budgets, capabilities and states are updated in the registry. A role the
gateway gives another model (as its document says, or as a newer response
that model answered says) is shown as a notice; every view names that model
with its context, running sessions follow it from their next request, and
main is told once in a note on its next message. A model that cannot serve
now is reported, never fatal. doctor checks a gateway by its hello and connect
document and never sends a model a prompt.

The connect document is read in its thinking view (?view=thinking), which adds
each model's thinking policy: the modes your key may select, defaults and
ceilings. Every request to the gateway sends X-Nurel-Thinking: v=2, asking for
the thinking report without choosing a mode, and never a native thinking field.
Extend, where one turn thinks past a context window, runs where the gateway's
operator makes it the default or where you turn it on for a role (nurelcode
generation set AGENT --thinking-gateway ROLE=extend); generation show has the
policy, what each role sends and what the gateway reported.

connect alone shows each gateway set up (your key's user, roles, models and
their states) and applies what changed; without one it looks for a gateway on
port 8088 of this machine's network. connect roles lists each role's chain,
where it comes from (your choice, the operator's or the gateway's default) and
the model answering it now. connect roles set ROLE ALIAS[,ALIAS] makes that
chain your key's own choice; default drops it. Choices belong to the key, so
another machine with its own key keeps its own. @video's chain is video
engines (connect roles set video ENGINE_A,ENGINE_B): a plain take runs on the
first, pinned frames or references on the first that takes them. In the app,
/connect-roles (or Connect roles in /agents) shows and changes the same choices.

In the app, /connect sets a gateway up as connect URL does: its URL, your key
in a field that shows only dots (saved once the gateway accepts it; a refused
key is asked for again, three tries in all), then @main, the coders, the code
reviewers and the council, each a list with the suggested answer selected.
/endpoint hands a URL that answers as a gateway to it.

A URL where nothing answers says so. A gateway on another machine that listens
only on its own localhost needs a tunnel first, on the gateway's port:
  ssh -N -L 8088:127.0.0.1:8088 HOST
then connect to http://127.0.0.1:8088.

The gateway's errors read as what to do: a refused key (401) names the
nurelcode key set command; 403 says retrying will not help; an unknown model
(404) rereads the connect document; a model that is not loaded (503) names the
loaded ones and suggests a role; 502 is never sent again by NurelCode, since
its tools may already have run.
`,
  discover: `Usage:
  nurelcode discover PROVIDER [--select-main]

Examples:
  nurelcode discover lan
  nurelcode discover lan --select-main
  nurelcode discover ollama

Lists model IDs advertised by an already configured provider. --select-main
sets the coordinator's upstream ID only when exactly one model is advertised
and this provider is already the main destination. Discovery does not pull
weights, start servers, or automatically create specialist model aliases.
Existing slot aliases sharing the main upstream ID follow the selected ID.
`,
  models: `Usage:
  nurelcode models sync [--catalog]

Examples:
  nurelcode models sync
  nurelcode models sync --catalog

--catalog also refreshes the OpenRouter models from OpenRouter's public catalogue, as
nurelcode catalog openrouter refresh does: their limits, prices and effort, with a
warning for each one retired.

Reads each configured server's model list (OpenRouter excepted) and updates
model aliases whose upstream model is no longer served. A server serving one
model is followed; among several, only a clear successor of the same family is
chosen (ornith to ornith-1.5), otherwise nothing changes and the choices are
listed. The alias's name and the descriptions of the agents and council members
on it follow; agent and member names never change. Model strengths stay with a
successor and are dropped for an unrelated model. A server-reported context is
recorded; a manual context is only ever lowered to it. The previous registry is
saved under backups/ beside it, and each change is logged in model-changes.jsonl.
NurelCode also does this on its own while running: every few minutes, and at
once when a server answers that a model does not exist. Running sessions send
the new model id without a restart.
`,
  agents: `Usage:
  nurelcode agents
  nurelcode list

Examples:
  nurelcode agents
  nurelcode agents --registry /path/to/workflow.json

Shows the main destination, selected agent, specialist activation, model alias,
and URL. This is configured state. doctor --probe verifies running endpoints;
the UI's agent details show observed agent activity, and /workflow the team's tasks and messages.
`,
  doctor: `Usage:
  nurelcode doctor [--probe] [--runtime PATH]

Examples:
  nurelcode doctor
  nurelcode doctor --probe

Checks configured active models against server inventory and capabilities.
Also reads image-input metadata for offered local models; those checks are
optional and never generate or load weights. Reports detected capability
separately from the explicit model vision setting, without saving changes.
--probe makes real chat requests to check streaming, tool calls, and tool-result
continuation where relevant. It can consume inference usage on paid providers.
Normal launches read Ollama capabilities without generating sample answers.
Use doctor --probe to exercise real model replies and tool calls. Launch probes
are limited to self-hosted compatible endpoints unless you specify --probe. An
OpenRouter key is checked against its account (GET /key, free), which also gives
the credit and key limit the providers view shows; an account that cannot pay is
a launch note, and a request it refuses (402) says how to add credit.
Image generation is not exercised. Failed checks return a nonzero exit code.
Health goes to standard error beside the JSON results: how long starting a program takes
here (timed now, with what to do when it is slow) and this project's merge gate, as in
nurelcode team stats. It also names the Git identity NurelCode's commits carry here: yours,
or, where Git has none, NurelCode's own, with the git config commands that set yours.
`,
  benchmark: `Usage:
  nurelcode benchmark NAME [OPTIONS]

Options:
  --runs N                 Repeat each case 1–10 times (default: 1)
  --timeout-seconds N      Per-case timeout, 1–7200 seconds (default: 900)
  --output-dir DIR         Parent for private benchmark reports
  --runtime PATH           Choose the runtime executable
  --keep                   Keep the isolated workspaces with the runtime's session
                           databases (every prompt and reply); removed otherwise

Examples:
  nurelcode benchmark code-review
  nurelcode benchmark code-review --runs 3 --timeout-seconds 1200
  nurelcode benchmark code-review --output-dir /path/to/reports

Runs the selected native agent directly on inline, file/tool, and long-context
review fixtures plus a clean control (fixed code; expects a final line
"Verdict: NO FINDINGS"), sequentially in isolated workspaces. Reports elapsed
time, model turns, tools, tokens, nonempty final answers, heuristic seeded checks
and the control verdict (unscored when missing or mixed).
Token rate includes prompt/tool time and is not pure decoding speed. Raw events,
stderr, and report.json are retained. No project files or active sessions change.
Ctrl+C stops the case under way with every process it started, and runs no more.
Requires a running endpoint and advertised model. If Ollama context is unavailable,
an empty chat preloads the model using server defaults, then context is checked
again. Setup time is reported separately; no manual warm-up is required. Servers
without context_length still need a verified manual context. Empty answers/errors
return a failing exit code. Cloud models
can incur inference usage. Only the selected agent's destination is called.
A reviewer sharing the main server uses its specialist slot; do not benchmark
during a live review.
`,
  context: `Usage:
  nurelcode context [PROVIDER] [--save]

Examples:
  nurelcode context lan
  nurelcode context lan --save
  nurelcode context ollama --save

Reports actual per-slot context from llama.cpp or loaded-model context from
Ollama. Server-controlled output reports defaults/unlimited where advertised;
it does not introduce a client output cap. --save persists discovered metadata.
Manual limits remain configured. Unavailable metadata reports a fallback/error.
`,
  config: `Usage:
  nurelcode config [--runtime PATH] [--allow-all] [-- run]

Use -- run to inspect the configuration for a headless run without starting it.

Options:
  --runtime PATH  The runtime whose version the configuration follows (default: the private runtime)
  --allow-all     The configuration a launch with --allow-all runs

Examples:
  nurelcode config
  nurelcode config --workspace /path/to/project
  nurelcode run --skip-checks -- debug config

Prints the generated runtime configuration without launching or probing.
Credentials remain environment references. The last example asks the runtime
to load and print its effective configuration.
`,
  key: `Usage:
  nurelcode key set NAME
  nurelcode key list
  nurelcode key remove NAME [--yes]

Examples:
  nurelcode key set NUREL_MAIN40_API_KEY
  nurelcode key list
  nurelcode key remove OLD_SERVER_KEY
  security find-generic-password -a "$USER" -s NUREL_MAIN40_API_KEY -w | nurelcode key set OTHER_NAME

Save an API key once, so every terminal, tmux pane and SSH login has it. set asks for the
value without showing it (or reads it from a pipe); it never goes on the command line, into
the registry or into generated config. On macOS keys live in the Keychain; elsewhere, or with
NURELCODE_KEY_STORE=file (useful over SSH when the Keychain is locked), in keys.json in the
nurelcode config folder, readable only by you. A key exported in the shell always wins. list
shows each key the configured providers read and where it comes from, never its value.
remove asks first at a terminal; without one (a script) it removes the key only with --yes.

A key saved or removed reaches every running NurelCode without a restart: its checks and
requests use the key saved now from their next one, and agents once nothing runs. A running
NurelCode reads keys.json, or asks the Keychain, again only after a save or removal.
Where a provider reports its key missing, the app offers set key (k in Mission control, the
sidebar's notice, /key): it takes the key in a field that shows only dots, checks it with the
provider and saves it here, on the machine NurelCode runs on (over ssh, that machine).
`,
  shortcut: `Usage:
  nurelcode shortcut
  nurelcode shortcut add NAME
  nurelcode shortcut remove

Examples:
  nurelcode shortcut
  nurelcode shortcut add ncode
  nurelcode shortcut remove

A short command runs NurelCode just as nurelcode does: ncode, say, then ncode -c or ncode help.
Setup offers one once, in a terminal (ncode unless that is taken; ./setup.sh --short NAME for
scripts), and remembers the answer, so re-running setup or nurelcode update never asks again.
shortcut shows the current one, add sets or changes it and remove takes it away; nurelcode stays.

A name is refused, with what it already is and a free name to try instead (ncode, nurel, nco or
ncd), when it is a shell builtin or keyword, or any folder on PATH already holds a command of that
name (nc is netcat on macOS, for example). The short command is the same small script as
nurelcode, beside it, and marked as NurelCode's own: nurelcode update rewrites both, and remove
never deletes a command of another program's.
`,
  ssh: `Usage:
  nurelcode ssh [--remote-dir DIR] [--reconnect] [ssh options] HOST [command]

On your Mac: connects as ssh HOST does, with NurelCode's Mac companion riding along, so
NurelCode on HOST (inside tmux too, after every reconnect) uses this Mac:
  copying         every copy lands on this Mac's clipboard: a toast says so, no Copy panel
  Ctrl+V          pastes the picture on this Mac's clipboard (or a picture file copied in
                  the Finder) into the chat as [Image N]. macOS Terminal's Cmd+V sends
                  nothing while the clipboard holds only a picture (its Paste needs text),
                  so paste pictures with Ctrl+V; Cmd+V still pastes text
  dragging files  into macOS Terminal types their Mac paths: NurelCode fetches pictures,
                  PDFs and text documents from here and attaches them, or saves them in
                  the project's .nurel/attachments and pastes their paths. Only files you
                  just dragged or copied here are sent, and the clipboard's picture only
                  right after a key press in this terminal; a notification says each
  o               in /screens and the Files image viewer opens the picture in Preview
                  here; g opens the review gallery in this Mac's browser
  o in /services  opens the service in this Mac's browser at localhost:PORT, forwarded
                  through this connection (the next free port when PORT is taken here);
                  o again closes it, as do the service stopping and ssh ending
  /talk           starts a voice conversation after approval on your Mac
  /advisor        open silent meeting guidance with the Mac companion
  /voice          choose a voice, adjust acknowledgments or dictate a draft
  nurelcode send  from another tab here hands files to that NurelCode
The sidebar there says "Mac connected" while it is, and the chat prompt "ctrl+v pastes
images"; without the companion the sidebar says "nurelcode companion install on Mac".
nurelcode companion install HOST makes plain ssh HOST carry the same companion.

How: the companion listens on a socket in ${MEET}/mac-companion (0700)
while ssh runs. ssh shares its connection (a ControlMaster of its own there) and, once you
are signed in, forwards a socket of its own name into ${MEET}/companion
on HOST (0700; sshd makes the socket 0600, so only your user reaches it). ssh's options pass
through unchanged; -f, -M, -S, -O and -W are refused. Nothing is printed while ssh runs;
when it ends, what went wrong if anything, and once per host how plain ssh can carry the
companion too. NurelCode never edits your ssh config or any other setting unless you run
nurelcode companion install, which adds one marked block and backs up the file.

Dropped connections: ssh sends a keepalive every 15 s and gives up after 4 unanswered
(-o ServerAliveInterval=15 -o ServerAliveCountMax=4 -o TCPKeepAlive=yes -o ConnectTimeout=10,
on its command line only; an -o of yours for any of them wins), so a dead link ends it in
about a minute instead of hanging. When ssh ends, one line says why unless you ended it:
connection lost (with the reason, such as no answer to keepalives or connection reset),
sign-in refused, or the command failing; each connection's end (time, host, duration, exit,
why, and whether the run connected again; never options or output) goes to
${FOLDERS.state}/ssh-sessions.log (0600).
With --reconnect and a command, a lost connection is made again and the command run again
on it, companion included: after 1, 2, 4, 8, then every 15 s, for up to 10 minutes; Ctrl+C
stops the wait. A refused sign-in or a command that fails is not retried. After a drop,
NurelCode also looks at HOST (read only) and says whether tmux and NurelCode's hosts still
run, whether HOST's logind ends your processes at logout, and recent out-of-memory kills.
Your terminal is put back (raw mode and the alternate screen off) after every drop.
For NurelCode itself, nurelcode remote HOST needs no tmux and reconnects by itself.

What HOST can do with your Mac while you are connected: anything running there as your
user can reach the companion, agents' commands included, so each operation is held to
what you do with it, and nothing else exists:
  read the clipboard   pictures only, about 20 a minute; text never leaves the Mac
  fetch a file         only a path you dropped that names a picture (png, jpg, gif, webp),
                       a PDF or a text document (txt, md, csv) whose contents match, up
                       to 50 MB, never in a hidden folder or ~/Library, about 20 a minute;
                       each one shows a notification: "HOST fetched Desktop/shot.png"
  write the clipboard  text only, up to 1 MB
  open a picture       in Preview, only a real PNG, JPEG, GIF or WebP, up to 50 MB
  open a page          only of a service NurelCode forwarded to this Mac's loopback address
                       (localhost:PORT), never another site
  forward a port       only from HOST's own loopback address to this Mac's, at most 10 at
                       once, all closed when ssh ends
It never runs a command it is sent, never reads the clipboard or a file unasked, has no
timer, and opens nothing on any network address. nurelcode send, which you start here,
hands files over without a notification.

  --remote-dir DIR  Forward into DIR on HOST (an absolute folder) instead; one that exists
                    must be yours and closed to others (chmod 700), as NurelCode leaves
                    its mode alone; one that does not is made 0700
  --reconnect       After a lost connection, connect again and rerun the command (a
                    tmux attach, say) until it ends by itself

Examples:
  nurelcode ssh user@192.0.2.32
  nurelcode ssh -p 2222 me@build-box tmux attach
  nurelcode ssh --reconnect me@build-box tmux new -A -s main
`,
  remote: `Usage:
  nurelcode remote [--session ID | --dir DIR | --new] HOST [ssh options]
  nurelcode remote --doctor HOST [ssh options]

On your Mac: connects to HOST, shows the NurelCode sessions there and resumes the one you
pick, in this terminal. No tmux and no second command: NurelCode on HOST runs in a host of
its own (nurelcode host -h), detached from every terminal and from tmux, so closing this
terminal, a dropped connection, quitting or HOST's tmux server dying leaves it and its
agents running (unless HOST ends your processes at logout: --doctor tells), and
nurelcode remote HOST again reconnects.

The terminal UI runs on HOST. If HOST updates while the project is running, reconnect as
usual. NurelCode uses the running host's matching UI from local release history and keeps
its agents working. The Mac can stay on its installed version. Once work finishes, /restart
switches the project to the updated release.

A dropped connection is noticed within about a minute (ssh keepalives every 15 s, as with
nurelcode ssh -h) and made again by itself: "Connection to HOST lost (reason). ... Reconnecting
in 0.25s… (Ctrl+C stops)", then after 2, 4, 8 and every 15 s, for up to 10 minutes. Once back,
it attaches at once, on the same host, exactly the session you had on screen with the message
you were typing back in the chat prompt, and with your Mac's companion again; the UI the drop
left there, if it still ran, is ended. What it found on HOST meanwhile (nurelcode remote
--doctor) is said once nurelcode remote ends, or when a try to connect again fails, never over
the UI. Your terminal is put back after each drop. A refused sign-in is
not retried; quitting NurelCode ends nurelcode remote. Why each connection ended, and
whether nurelcode remote connected again after it, goes to
${FOLDERS.state}/ssh-sessions.log (0600; time, host, duration, exit and why only).

The picker lists HOST's sessions newest first: title, project folder, when each was last
active, "● N working" where agents are at work and "host up" where the project's host runs.
↑/↓ (or k/j) and Enter, or a session's number and Enter, resumes it; the last entry starts a
new session in a project folder you type (Enter takes the one used last). A folder that
doesn't exist on HOST yet is offered once ("Create it? [Y/n]"; Enter creates it); n, or a
path that can't be a folder there, asks for a folder again. Esc leaves. When NurelCode on
HOST fails to start, the last line here says why, in HOST's own words.

  --session ID   Resume that session, without the picker
  --dir DIR      Resume the newest session in DIR on HOST (a new one if it has none)
  --new          Start a new session, in --dir DIR or the project used last
  --doctor       Only look at HOST (read only, one quick command) and say why things there
                 may end: whether tmux and NurelCode's hosts run, whether logind ends your
                 processes at logout (KillUserProcesses without linger; the fix to run there,
                 sudo loginctl enable-linger USER, is shown, never run), and out-of-memory
                 kills in the last 24 h; then what explains a drop itself: how long HOST has
                 been up, whether its sshd sends keepalives (without them a silent link keeps
                 its session, and its UI, until TCP gives up), how many NurelCode UIs are
                 attached, and what ended links in its sshd's and kernel's log in the last
                 hour. What the user may not read is "unknown (no permission)"

It opens one ssh connection, signing in on this terminal as ssh does, and runs everything
through it: the list (nurelcode host list --json, no model call), then ssh -t with nurelcode
host attach. NurelCode's terminal UI runs on HOST, with your Mac's companion riding along as
with nurelcode ssh: Ctrl+V pastes this Mac's pictures, copies land here, dropped files and
services work as they do there (nurelcode ssh -h). ssh's options pass through; -f, -M, -S,
-O and -W are refused. HOST needs NurelCode installed (./install there); nurelcode remote
says so, or that HOST's NurelCode is too old and nurelcode update there updates it.

Examples:
  nurelcode remote user@192.0.2.32
  nurelcode remote build-box -p 2222
  nurelcode remote --dir ~/code/app build-box
  nurelcode remote --doctor build-box
`,
  project: `Usage:
  nurelcode project clear [--everything] [--local-only] [--apply]
  nurelcode project clear --workspace DIR
  nurelcode project clear --check

Preview by default. Run from the exact project root or name it with --workspace.
The folder must have its own .nurel directory. No parent project is selected.
Before applying, quit every session and stop running hosts (host list, host stop DIR).
Copy the confirmation line exactly, including spaces within the project path.
Press Enter on an empty line to cancel.

  --check       Check Connect deletion support for this project with read-only
                requests. Use alone. No confirmation or deletion occurs.
  --apply       Require a typed confirmation and delete sessions, project prompts,
                drafts, preferences, trust, tagged runtime logs, project Connect
                cache and .nurel, including private worktrees and unfinished work.
                Keep source and Git history outside .nurel.
  --everything  Also erase all contents of the project directory including source,
                untracked files and local Git history. Requires --apply to delete.
  --local-only  Skip Connect deletion. Remote history remains.

Without --local-only, re-enable disabled Connect gateways first. Every configured
gateway must verify deletion. Backups, older untagged requests, other machines and
remote Git repositories remain separate.
`,
  sessions: `Usage:
  nurelcode sessions sizes [--top N]
  nurelcode sessions prune --dead [--gone] [--temp] [--team] [--older-than DAYS] [--session ID]... [--apply]
  nurelcode sessions compact
  nurelcode sessions log [--limit N]

The runtime keeps every NurelCode session of this machine, each agent's too, in one database
(in ~/.local/share/nurelcode/runtime; sizes names the file), and never deletes one by itself;
NurelCode keeps a few files per session in each project's .nurel folder.

  sizes    The database's size and how much of it is in use, its sessions (main, agents', archived,
           whose project folder is gone, in temporary folders), the N largest (10 by default) and
           the files beside them in each project. Reads every row: minutes on a large database
  prune    Covers all projects on this machine. It refuses --workspace.
           Shows what would be deleted, by rule and by project folder, and how much space comes
           back; with --apply deletes it, through the runtime's own deletion (a session goes with
           its agents' sessions, messages and history), removes those sessions' files in .nurel
           and compacts the database to give the space back. --apply needs every NurelCode
           session ended (nurelcode host stop in each project) and refuses while any process has
           the database open. The rules, any together:
             --dead            --gone, --temp and --team together: what nothing can open or use
             --gone            sessions whose project folder no longer exists
             --temp            sessions that worked in a temporary folder (tests, scratch runs)
             --team            the coders' and reviewers' sessions of ended tasks (merged,
                               cancelled, failed…)
             --older-than N    sessions not updated, nor any of their agents', for N days
             --session ID      this session (repeat for more), even one updated lately
           Never deleted: a session of a project whose host runs, or one updated in the last day
           unless named with --session
  compact  Gives the space deleted sessions left inside the database back to the disk, as a prune
           does after deleting; needs room for the compacted copy beside it. It never replaces the
           database while another process has it open, and keeps it as it was then
  log      What each launch's tidying and each prune deleted, the newest N (20 by default)

Ended tasks' sessions also go by themselves, team.sessionDays (default 14) days after their task
ended (nurelcode team set --session-days N, or off to keep them and delete none at a launch), and
so do sessions of temporary folders that are gone; the first time a home has any, a launch says so
and deletes none, the launch after deletes. A session on a volume that is not mounted is never
deleted as gone. Each launch also removes the files in .nurel of sessions the database no longer has.

Examples:
  nurelcode sessions sizes
  nurelcode sessions prune --dead
  nurelcode sessions prune --dead --apply
  nurelcode sessions prune --older-than 90 --gone
`,
  gallery: `Gallery · inspect a project as it runs

Open /screens to follow captured images, renders and playthrough checkpoints.
Choose a shot or step through its frames to pin it. Press l to follow again,
g to open the browser gallery, or ? for keys. The SSH companion opens the
gallery on your Mac. See nurelcode help ssh.

All captures includes intermediate previews. Choose Outputs only for generated
results. New captures wait while you scroll, compare or play a clip. On a
paired phone, open Gallery and choose Show all captures when filtered.

A code edit appears after the next capture. A pending checkpoint still needs
verification. For testing and video workflows, use nurelcode help testing
or nurelcode help video.`,
  advisor: `Meeting Advisor · /advisor

Get everyone’s consent, then enter /advisor and confirm. You can also
choose Meeting Advisor in /voice. The mic stays on in other apps and
when collapsed. Nurel Connect receives meeting speech and its retention
settings apply. Main needs a project-scoped Connect route. Over SSH,
update the Mac companion and the host before connecting.

Now keeps the last answer visible. Hold freezes your reading position
while listening continues. Live catches up. Topics shows earlier notes
and matching remarks for each subject. Brief combines the visible topics.
Add brief appends them to the draft. Review before sending.
Transcript (Log in narrow panels) and History keep recent speech and answers.

For public events in conversation context, review the proposed query.
Send query to Exa sends that text to an external web search service.
Connect reads the results. Check the excerpt, source and publication date.
Advisor cannot assign tasks, run shell commands or send chat messages.

Auto uses local topic cues to choose between two contexts.
  Conversation   Meeting speech and conversation notes only.
  Project        May include the goal, tasks, Main’s last reply and
                 excerpts of tracked code, data and docs saved on disk.
Check citations before relying on a suggestion. Topic detection can miss.

Drag the edge to resize. Zoom fills the screen. Collapse keeps listening.
Enter /advisor again to reopen. Pause releases the mic and keeps notes.
Stop or Esc from chat ends capture and clears the meeting panel.`,

  voice: `Voice · talk to Main in the terminal

For silent meeting guidance, type /advisor or choose Meeting Advisor in
/voice. Get everyone’s consent before starting. See nurelcode help advisor.

Click the mic or type /talk. By default a pause adds your words to
the editable prompt. Esc stops listening and keeps the draft. Press Enter
to send and hear one short summary with the mic off. Esc skips playback.
In /voice, turn off Spoken draft replies for silent drafts. Regular typing
stays silent. Attachments and specialist chats use the regular prompt.
Choose Push to talk in /voice. Talk button records from a click on Talk until
you click Send or Add draft. Select Hold right Option once on a Mac,
including over nurelcode ssh. In the focused chat, hold right Option to
record directly. Speak when Recording appears and release to finish.
After the first press in Main, Talk keeps the mic open. While muted it
discards input locally. The system mic indicator may stay on. Press again
to record, or use End Talk to release the mic. To close after every turn,
choose Between turns → Release mic on the recording machine.
Live captions show your words as you talk when enabled. Esc discards the
recording. Hold right Option during a spoken Main reply to interrupt playback
and record the next turn. Main keeps working. Update both ends over SSH.
Push-to-talk warns after 105 seconds and saves a draft at two minutes.
If transcription fails, open /voice → Recover recording in the same chat
within ten minutes. Up to three recordings stay in memory until you leave.
Auto-send sends the result to Main. Turn it off for editable drafts.
Choose Hands-free to return to automatic pause detection.
Enable Auto-send in /voice for hands-free conversation. If Main is busy
in that mode, your message waits. Esc cancels the unsent message.
Start with “BTW” or “by the way” to open a read-only
side chat. Saying it later has no effect. While /btw has focus, Talk
stays there. Press t there to start or stop Talk.
Wait for Listening to start. Over SSH, approve access on your Mac.
On Windows, choose Set up Windows audio in /voice. Check WSLg input and
playback and confirm any missing distribution tools in the Windows terminal.
FFmpeg reduces background noise when its filters are available.
In a local terminal, Add now finishes a phrase. Auto-send uses Send now.
Local playback streams with ffplay and a compatible Connect voice.
If you see No clear words, try again or check your default microphone.
In /voice → Talk recognition, choose Connect · Auto for language detection
or Connect · English. Both send captions and finished audio to Connect.
Local · English uses TinyASR on this host for both. Hybrid · English
keeps previews local and sends the completed recording to Connect.
Local and Hybrid require the helper on the NurelCode host. For setup see
packages/workflow/acceptance/voice/README.md in the checkout.
Over SSH, the helper on your Mac forwards audio to that host.
This setting persists across restarts. Advisor and phone keep their own
recognition paths. Auto-send still sends the transcript to Main.
Live captions appear above your typed draft. Side captions stay in /btw.
Only the final transcript is added. With Auto-send, nearby speech can
also be sent. Turn off Live captions in /voice to
disable previews. Replies appear once in chat.
Main speaks a short answer and can point to a section of a longer reply.
Talk filters brief clicks before transcription. If Connect playback fails
temporarily before speech starts, local Mac Talk can use the system voice.
Use /voice locally to browse Connect voices or installed Mac voices.
Press Enter for a sample. Next, Previous and Play again let you compare.
Only Use this voice saves the choice. Esc cancels. Auto restores Connect.
Mac voices only change local Talk. Phones keep the Connect voice.
Choose Microphone locally for a specific input or System default. For SSH,
pick it on the Mac before connecting. A missing saved mic stops capture.
Preview the current voice without the mic. Under Playback, System player
waits for a complete WAV and uses the local player. Auto streams when possible.
While Main works controls a single, varied acknowledgment on longer waits.
Quick answers skip it. It stops when Main starts writing.
Talk gives longer sentences more time for a pause. By default, wait for
Listening before replying. In hands-free mode, enable Speak to interrupt on the
recording machine to keep listening during replies. Talk subtracts speaker
echo locally. Speak for about half a second and continue after playback
pauses. If the sound fades, the reply resumes. Nearby speech can also be
sent. Esc skips playback immediately. Main keeps working.
Talk skips likely noise, echoes and unexpected writing system changes.
Restart Talk to switch writing systems or use Dictate to review before sending.
Between turns → Release mic turns this feature off. Talk ignores input while
Main works. Keep this chat focused to hear a long-running turn finish.
Esc interrupts playback and listens again. At other times Esc stops Talk.
End Talk or /talk closes the mic and stops playback at any time.
Main keeps working on requests already sent.

Choose Main on Connect. Connect recognition requires WAV support. Use FFmpeg with
AVFoundation on macOS, or PulseAudio FFmpeg or arecord on Linux with paplay,
aplay or ffplay. Over SSH, update both ends and reconnect with nurelcode ssh.
Allow your terminal in System Settings → Privacy & Security → Microphone.
Listening continues through silence. Leaving the chat ends Talk.
Approvals stay in the terminal.
On a paired phone over private HTTPS, tap the mic beside Send in Chat.
Use Dictate for editable drafts and Speak summary for short spoken answers.
In live conversation, speak over a reply when the phone shows Talk to interrupt.
Live auto-send uses local echo filtering. Skip also stops playback.

Editable voice drafts
Choose Dictate a draft in /voice. Your browser opens locally. Over SSH the Mac
companion opens the same page through its private port forward. Without the
companion, use the forwarding command and private link shown in the terminal.

Dictate
  Start dictation, finish, edit the words, then choose Add to draft.
  Confirm in the original chat with Enter. Voice never submits your message.
  Browser recognition may use its provider's speech service. Keyboard
  dictation also works in the text area. With Connect recording, Finish
  dictation uploads audio to your configured gateway. Cancel discards it.

Read aloud
  Choose Load last reply or type text. Select a device or Connect voice.
  Press Read aloud to play. Connect receives only the text you play.
  Connect speech and transcription depend on the gateway's advertised access.
  Each works independently. No microphone opens until you request it.

End session closes this link. Switching sessions also disconnects it.
Keep the link private. Choose Dictate a draft again for a new link.`,
  phone: `Pair a browser for Chat, Mission and Gallery

In the project, launch nurelcode and type /phone (also /mobile). Choose the running
project and a network shared with your phone. If the project is missing, run
nurelcode host start from its folder first.

  ZeroTier       Both devices must be connected to the same private network.
  Trusted LAN    Both devices must share a subnet. LAN uses unencrypted HTTP.
  Local preview  Copy the link into a browser on the host. There is no phone QR.

Scan within two minutes. A QR needs 45 columns and 24 rows. In a smaller terminal
press c to copy the private link. Compare all six digits before pressing a.
The paired browser can read chats, view captures and direct Main.

  n     End sharing and choose a different project or network
  r     Replace an unclaimed or pending invitation on the same network
  Esc   Hide the panel. Reopen it with /phone
  s     Stop sharing and revoke access

If the phone has no ZeroTier connection, press n and choose a trusted LAN.
For an SSH tunnel or private HTTPS gateway, see nurelcode host web -h.
`,
  host: `Usage:
  nurelcode host start [DIR]
  nurelcode host status [DIR]
  nurelcode host web [DIR] [--port PORT] [--origin https://PRIVATE-HOST]
  nurelcode host stop [DIR] [--yes]
  nurelcode host attach [--session ID | --new] [--run RUN] [DIR]
  nurelcode host list [--json]

On the machine NurelCode works on: runs NurelCode for the project in DIR (by default the
project this folder is in, as every command finds it: see nurelcode help run) in a host of its own, detached from every terminal, so a dropped ssh connection, a
closed terminal or a crashed tmux never ends it or its agents. Terminal UIs attach to it and
leave it running when they quit. nurelcode in a terminal attaches to it (starting it when
none runs), as nurelcode remote HOST from a Mac does: one NurelCode per project, back on
your session each time. NURELCODE_OWN_LAUNCH=1 runs a launch of its own in the terminal.

  start    Starts the project's host, or says where it runs: one per project, a second start
           reuses the first. It is the usual launch, with your registry, checks and plugins;
           its runtime serves on a free port of 127.0.0.1 only, never a network address,
           answering only those holding its password, kept in
           ${MEET}/hosts (0600). Its output: the .log file there
  web      For QR pairing over ZeroTier or a trusted LAN, see nurelcode help phone.
           Pair one browser with this running host. Keep this command open. Use localhost
           via an SSH tunnel or point a private HTTPS reverse proxy to 127.0.0.1 on the
           chosen port, preserving Host, with --origin set to its exact HTTPS origin.
           Enter the one-time code in the browser. Anyone paired can direct Main with
           your project permissions. Ctrl+C ends browser access and leaves the host running.
  status   Whether the project's host runs, its port, and how many sessions and coder tasks are working
  stop     Ends the host as quitting NurelCode does: its agents stop. While sessions or coders
           are working it asks first at a terminal; without one it stops only with --yes
  attach   Opens NurelCode's terminal UI here on the host (started first when none runs):
           the session a UI of DIR last had on screen (else DIR's newest), a new one (--new;
           without DIR, in the local project you choose) or --session ID in that session's folder.
           A child ID opens its main chat. In a review or agent view, press Esc when idle
           or choose Return to main chat with Ctrl+P to leave the agent running.
           After an update, attach uses a temporary copy of the running host's UI when its
           release tag, commit and runtime match. If it cannot verify them, the host keeps
           running. Wait for work to finish before stopping the host and attaching again.
           A plain nurelcode in a terminal does the same. Quitting closes only the UI. /restart
           restarts the host and comes back to the session. --run is nurelcode remote's: after
           a dropped connection the attach of the same run ends the one the drop left, if it
           still runs, and reopens the session and the unsent message its UI had on screen
  list     This machine's newest sessions: title, folder, last active, and what works now,
           read from NurelCode's session database without starting anything (--json for
           nurelcode remote)

On Linux, a system whose logind ends a user's processes at logout (KillUserProcesses=yes)
ends hosts too, unless loginctl enable-linger was run for the user.

Examples:
  nurelcode host start ~/code/app
  nurelcode host attach --new ~/code/app
  nurelcode host stop
`,
  send: `Usage:
  nurelcode send FILE… [--to TARGET]

On your Mac, while nurelcode ssh, or plain ssh to a host nurelcode companion install named,
is connected:
hands each file to NurelCode on the other machine. A picture or PDF attaches to its chat
prompt as a paste does; any other file lands in its project's .nurel/attachments, its path
pasted into the prompt and a note naming it. With several NurelCode sessions connected it
picks the one your terminal focused last (where the terminal and tmux report focus), else
the newest; --to names one by its project folder (or that folder's name), its host, the
destination you gave nurelcode ssh, or its id. Files up to 50 MB.

Examples:
  nurelcode send ~/Desktop/mockup.png
  nurelcode send report.pdf notes.txt --to myapp
`,
  companion: `Usage:
  nurelcode companion install HOST…
  nurelcode companion uninstall [HOST…]
  nurelcode companion status
  nurelcode companion [--socket PATH]

On your Mac, once: makes plain ssh HOST (and tmux reattached over it) carry the companion
that nurelcode ssh HOST brings, so NurelCode there copies to this Mac, pastes its pictures
with Ctrl+V, and opens pictures, the review gallery and services here, their ports forwarded
through that connection with no ssh -L (nurelcode ssh -h tells what HOST can and cannot do
with your Mac; that is the same here). Name each host as you type it after ssh; user@ is
dropped. A pattern such as * reaches every host it matches, git hosts too.

  install HOST…   Adds the hosts; the first time it adds two things:
                  a LaunchAgent, ~/Library/LaunchAgents/co.nurel.nurelcode.companion.plist,
                  that runs nurelcode companion from this checkout at every login and keeps
                  it running (its log: ${MEET}/mac-companion/companion.log);
                  one block in ~/.ssh/config between "# >>> nurelcode companion >>>" and
                  "# <<< nurelcode companion <<<", backed up first (config.nurelcode-TIME.bak
                  beside it; a link is written through to the file it names), so ssh to
                  those hosts shares one connection (ControlMaster auto, ControlPath
                  ~/.ssh/nurelcode-%C, ControlPersist 10m). The block comes last, so a
                  setting of your own for those hosts wins; nothing else is changed.
                  Alone, install restarts the companion. It says what to do next and
                  the command that undoes it.
  uninstall HOST… Removes those hosts from the block, backing up the file first; the
                  companion keeps running for the others, and a connection to HOST open
                  then carries it until that connection closes. A host the block does
                  not name is refused. Removing the last host, or uninstall alone, stops
                  the companion and removes the LaunchAgent and the block. Every other
                  line of the file stays as it was.
  status          The LaunchAgent (running, answering), each host of the block, whether
                  ssh shares its connection there (ssh -G) and the command that removes
                  it, and the NurelCode sessions connected now.
  (none)          Serves the companion in this terminal until Ctrl+C, as the LaunchAgent
                  does; --socket PATH serves its fixed socket elsewhere.

How: once ssh has signed in to a host of the block, its shared connection appears in
~/.ssh; the companion opens a socket of its own for it in ${MEET}/
mac-companion (0700) and forwards it into ${MEET}/companion on HOST
(made 0700) through that connection, under a new name each time: sshd keeps a forwarded
socket after its connection ends and binds no new one over it (its StreamLocalBindUnlink
is off by default, and ssh's option of that name does not reach it), so NurelCode removes
the sockets nothing listens on. When the connection ends the companion lets it go. A
connection made before install, or with ssh -S or -o ControlPath of its own, does not carry
it. The companion also answers on mac-companion/companion.sock, for nurelcode send.

Examples:
  nurelcode companion install user@198.51.100.8
  nurelcode companion install build-box gpu-box
  nurelcode companion uninstall gpu-box
  nurelcode companion status
`,
  tmux: `Keep nurelcode and its coders running when the terminal closes, the SSH
connection drops or you step away: tmux keeps the process alive, and you reattach.
From a Mac, nurelcode remote HOST needs no tmux: it lists HOST's sessions, resumes the one
you pick, and NurelCode keeps running there after you leave (nurelcode remote -h).
From a Mac, run nurelcode companion install HOST once there: plain ssh HOST then lets
NurelCode copy to your Mac, paste its pictures with Ctrl+V and open pictures and services
on it, after every reattach (nurelcode companion -h; nurelcode ssh HOST does it for one
connection).

Examples:
  tmux new -s myproject                 Start a named tmux session, then run nurelcode in it
  Ctrl-b d                              Detach: nurelcode and its coders keep running
  tmux attach -t myproject              Reattach later, from any terminal or SSH login
  tmux ls                               List running sessions
  tmux new -d -s myproject -c ~/code/app nurelcode
                                        Start nurelcode in the background in one step
  tmux kill-session -t myproject        End the session, which stops nurelcode

If nurelcode itself stopped (a crash, a reboot, or a closed terminal outside tmux),
nurelcode -c continues the last session in this folder and nurelcode -s ID a given
one. Coders stopped mid-turn are marked interrupted and the coordinator is notified;
ask it to inspect them and explicitly resume or cancel them.

Inside tmux: Ctrl-b d detaches, Ctrl-b c opens a window, Ctrl-b n and Ctrl-b p move
between windows, and Ctrl-b [ scrolls back (q leaves). Programs in tmux see the
environment of the shell that started the tmux server, so export API keys such as
NUREL_GPU45_API_KEY before your first tmux new.

In nurelcode, /files (Ctrl+X F) searches, browses and edits the project's files
in a panel beside the chat, from the keyboard, so changing a file over SSH needs
no second window or editor. Typing searches; these keys organise the tree:
  Ctrl+N          a new file (a name ending in / makes a folder)
  Ctrl+F          a new folder in the selected one (a/b/c makes the folders on the way)
  Ctrl+E          rename or move: the path, edited; another folder moves it there,
                  made if missing. With items marked it moves them all into a folder
  Ctrl+Y          duplicate (name-2.txt beside it)
  Ctrl+K, Delete  delete, after a one-line question (Enter or y): the item goes to
                  NurelCode's trash, .nurel/trash, kept 7 days (and at most 1 GB, the
                  oldest going first, never the latest delete)
  Ctrl+Z          undo the last change here; on an item in .nurel/trash, restore it
                  where it was
  Ctrl+A          mark the item and go down. Esc clears marks after a search closes
  Ctrl+Home       clear the search and collapse the tree to the project root
  Ctrl+T          insert the selected path or marked paths in your chat draft. You
                  can also drag a row from the docked tree into chat. This adds a
                  reference without uploading the contents or sending the message
Nothing is overwritten: a target that exists is refused, with Enter offering to keep
both under a free name. Changes stay inside the project, out of .git and .nurel, and
never touch files named as credentials (.env, *.pem, *.key, id_rsa); a link moves as
the link. Attached to a runtime on another machine they happen there.
It also moves files to and from whatever machine you sit at:
  Ctrl+D          download a file, a whole folder as ZIP, or all marked items in
                  one ZIP. The private link works for 15 minutes
  Ctrl+G          open the project browser at the current folder. Click project/
                  in the path to return to the root. This link covers the project
  Ctrl+U          manage the selected folder (or the selected file's) in a browser,
                  opened at once in your Mac's browser with the Mac companion, or in
                  this machine's: its files and the folders below it, never above;
                  new folders, uploads of files and whole folders (Upload files and
                  Upload folder, or drop them anywhere on the page or paste a picture,
                  up to 1 GB each by default, with progress and cancel. Press L in
                  the link panel to change this machine's upload limit in MB.
                  Reload the browser page after a change. A name
                  already taken gets a free one, name-2.txt), rename and move (also
                  by dragging onto a folder), delete with undo, and downloads of
                  files and folders. Folder ZIP saves the whole current folder.
                  Check items across folders for one ZIP. The heading checkbox
                  marks all filtered matches. The page works until 15
                  minutes after its last use, at most 8 hours, and Files shows each
                  change as it happens
The link opens in a browser on any machine, a Mac, Windows, Linux or a phone, and a
download lands in that browser's own downloads folder. NurelCode serves it on the
machine it runs on, from the review gallery's local server, and the link's panel lists
every way to reach it from where you sit:
  o               open it in your Mac's browser with the Mac companion, its port
                  forwarded over ssh (not over SSH: in this machine's browser)
  c, f            copy the link, or the ssh -L PORT:localhost:PORT command to run on
                  your own machine first (see Copying below)
  n               share it on your network after asking, for a phone or a computer that
                  reaches this machine, with the firewall note /services gives; n again
                  stops it, as does o in /screens, whose gallery share it is
  s               copy the scp command, the plain fallback for a download over SSH
  x               revoke the link at once
Links never reach outside the project folder, into .git or .nurel, or a file named as
credentials are; a folder's archive leaves those out, and keeps symbolic links as
links. With nurelcode attached to a runtime on another machine the files are not here
to serve, so the panel offers the scp command instead, and the keys above still
organise the files there.

/terminal (Ctrl+X J) docks a terminal beside the chat: snapped right, left or below,
the chat reflows into the rest so the conversation stays readable, or zoomed over it.
Its shells run where the session's server runs: in the project on this machine, or
on the server when nurelcode is attached to one (they keep running there when you
leave, and come back as tabs). While the dock holds the keys its border is lit and its
last line starts "typing in terminal"; every key goes to the shell, Ctrl+C and Esc
included, and the leader then a key works the dock:
  Ctrl+X J        back to the chat (and into the terminal again); Ctrl+X Esc or a click
                  anywhere in the chat goes back too, and a click in the dock types there
  Ctrl+X S        switch: the open tabs with their last command and folder, and the
                  tabs closed lately, to jump to or open again (also "Terminal tabs"
                  in the command palette)
  Ctrl+X N        a new tab; Ctrl+X 1-9 switches tabs; Ctrl+X W closes one
  Ctrl+X R        reopen the tab closed last: its folder and command, below what it showed
  Ctrl+X P        run a command in a tab of its own, named by it (npm test): its output
                  stays when it ends, the tab shows ✓ or its exit code, Enter runs it again
  Ctrl+X V        split: two tabs at once, side by side beside the chat, one above the
                  other below it; Ctrl+X O (or Tab) moves the keys to the other, Ctrl+X -
                  flips them, Ctrl+X V again shows one, and a click picks a pane
  Ctrl+X ← → ↓    snap left, right or below; Ctrl+X Z zooms; Ctrl+X [ ] resize
  Ctrl+X , .      move the divider between the terminal and the Files panel sharing a
                  side; Ctrl+X E swaps them (also in the Files panel)
  Ctrl+X Q        hide the dock (its shells keep running)
  Ctrl+X X        sends Ctrl+X to the shell (nano, emacs)
Drag the dock's inner edge with the mouse to size it in steps of 5%; each side keeps its
own size. Shift+PgUp and Shift+PgDn or the mouse wheel scroll back; the colors follow
the theme.

The terminal and the Files panel open together and never close or hide each other.
The one opened second joins after the first, which stays where it is: on one side
they split it, one above the other beside the chat or side by side below it, with a
divider to drag between them. Where there is no room for both, the second goes to the
other place (below the chat, or beside it), else both share the place as tabs: a row
names both, the one shown lit; a click on the other or its key (Ctrl+X F, Ctrl+X J)
shows it. The divider and the order are kept.

/phone (/mobile) pairs one browser with a running project. Choose ZeroTier or a trusted
local network (unencrypted HTTP). Scan within two minutes and compare the six digits. Press a to approve
only a match. The phone can read chats, see captures and direct Main. Esc hides the
panel. Reopen /phone and press n to change networks or s to stop sharing. Local preview
stays on this computer. See nurelcode help phone.

/services (/ports, or s in Mission control) lists what this project's agents and
terminals have listening on a TCP port: the port and address (loopback or all
interfaces), the process, who started it (an agent's Bash call, a terminal tab or
NurelCode itself), the task worktree or folder it runs in, its uptime and URL, and its
log when NurelCode has it (a tab's screen, or the file it writes to). The sidebar's
SERVICES line counts them and opens the view. Over SSH each shows the command that
forwards it to your machine as the same port (ssh -L PORT:localhost:PORT you@host); set
NURELCODE_SSH_HOST to an ssh config alias or user@host:port when the address seen here
is not the one you reach the machine by. When a task ends, what its coder left running
stops, and so does what any agent started in its worktree before it is parked or
removed; main's servers elsewhere keep running while NurelCode does. A program whose
environment macOS hides (Google Chrome) counts as the agent's of the task worktree it
works in. When you quit, what this session's agents left running stops and one line
names it; the next start stops what a session that ended otherwise left. A process an
agent of a running task left in the background that keeps the processor busy for ten
minutes is named to main once. Each stop is a team log note.
  c, f            copy its URL (its network address once shared), or the ssh -L
                  command (see Copying below)
  Enter           copy any field: all of them (URL, network address, forward command,
                  port, pid, command, folder, log file) in the Copy panel (see Copying)
  n               share it on your network, after asking: NurelCode forwards one of this
                  machine's network addresses to the service, on the same port when free
                  there, else a nearby one. The dialog offers the address SSH came in on,
                  else the one of the interface that carries the default route (your
                  LAN), and lists the others with their interface (another network,
                  ZeroTier, Tailscale): ←/→ or 1-9 choose. VPN tunnels and the bridges
                  of containers and virtual machines count only when nothing else is
                  there. It also says when the firewall keeps other devices out (macOS's
                  "Block all incoming connections", an active ufw or firewalld) and how
                  to let them in; NurelCode only reads the firewall, never changes it.
                  Once it runs, a note names the address to open and it is copied (or
                  shown in the Copy panel); the row shows it too. n again stops it. A
                  share also ends by itself when the service stops (or its pid becomes
                  another process) and when NurelCode exits. Never on every interface,
                  never a port below 1024; a service on every interface already shows
                  its network address
  t               a terminal tab in the folder it runs in, docked beside the view
  v               check it in the app view: a screenshot and what the page reported
  o               open it at localhost:PORT in your browser: on the machine it runs on,
                  in that machine's browser; over ssh with a Mac companion (nurelcode
                  ssh, or plain ssh after nurelcode companion install), in your Mac's
                  browser, forwarded through that connection, and o again closes it
  x               stop it, after asking; only what NurelCode or its agents started
  a               also list the other ports your own processes listen on
Ctrl+X J docks the terminal beside /services, /screens, Mission control or the Workflow
view, which reflow into the rest; Ctrl+X J or Ctrl+X Esc in the terminal, or a click on
the view, gives the view the keys back.

/screens (/screenshots) shows the screenshots agents took with the app view, by task,
then review round, newest first: a preview drawn in the terminal (quadrant blocks, 2×2
pixels a cell, in 24-bit color where COLORTERM says so, else in 256 colors; Kitty,
Ghostty, iTerm2 and WezTerm draw the real picture, inside tmux only with
allow-passthrough on), what the vision model saw, what was asked and what the page
reported, beside or below the picture, wherever the picture comes out larger. A
reviewer's shots of the candidate it reviews (workflow_review_view, served from its
review checkout with .nurel/testing.json serve or the package.json dev script) show
under its review round with that commit, marked cited when its findings name them
(screens: <id>). A task's details and its Workflow row say "screens n" (i opens them).
Images in the Files panel open in the same viewer, a screenshot in .nurel/screenshots
with its record. NURELCODE_IMAGES=blocks always draws the preview in the terminal's own
cells; NURELCODE_IMAGES=halfblocks draws it in half blocks (1×2 pixels a cell), for a
font whose quadrant glyphs do not line up.

Live follows the newest capture. Select a shot or step through frames to pin it.
Press l to resume following or pin the current view. Press g while Live to open the
updating browser timeline. During review, g opens the selected shot. Playthrough
frames appear during the run. A capture in progress is unverified.
In the web gallery, / searches files, tasks, shot IDs and reviews. Use From and
Through for local calendar dates. Choose Newest per file or Earlier versions,
or click a version count to see one file over time. Back restores your filters.
In the video theater, G focuses Go. Enter seconds, m:ss or #frame starting at #1.
Frame numbers use the recorded frame rate, estimated at 24 fps when unknown.
  o               full size: with a Mac companion (nurelcode companion -h) in Preview on your Mac,
                  g then opening the review gallery in its browser; else your image
                  viewer here. Over SSH, after asking, the
                  review gallery (a read-only page with a private token in its address)
                  on this machine's network address, shown in the Copy panel for your
                  browser; o again stops that, as does NurelCode exiting. Without a
                  network address, the gallery's localhost address and the ssh -L
                  command that forwards it (/services lists it too)
  z               zoom: the picture alone in the whole view; z or Esc goes back
  c, t            copy its path (over SSH the gallery's address), open its task
  ← →, 1-9        step through a shot's frames, open a file its review's findings name
  Enter, g        show it in the Files panel, open the review gallery

Copying (c, f and the other copy keys): on this machine NurelCode copies with its clipboard
tool (pbcopy, wl-copy, xclip, xsel) and says so. Inside tmux it puts the text in tmux's
paste buffer (prefix ] pastes it; tmux load-buffer -w also offers it to your terminal),
plus tmux's passthrough form of OSC 52 where allow-passthrough is on; over SSH without
tmux it sends OSC 52, the clipboard write your terminal may accept. Neither reaches your
own clipboard in a terminal that refuses clipboard writes (macOS Terminal does; kitty,
WezTerm, Ghostty and iTerm2 with Settings > General > Selection > Applications in
terminal may access clipboard accept them), so then the Copy panel opens instead of a
toast: the text in full, what happened to it, and the mouse handed to your terminal so
a drag selects the text and Cmd+C copies it. In the panel ↑/↓ (or k/j) choose an item,
Enter or c copies it and 1-9 copies that one, the same way: a confirmed copy closes the
panel with a toast, else the panel says where it went. Esc closes it and NurelCode takes
the mouse back. In /services Enter shows all of a service's fields in that panel.
Connected from a Mac with nurelcode ssh, or plain ssh after nurelcode companion install,
every copy goes to the Mac's own clipboard instead, confirmed, with no Copy panel; without
it the Copy panel first names that one-time command.
Over SSH or inside tmux, text you select with the mouse (in the chat and in NurelCode's
views) goes to the same places, your Mac first, and a note says where it went; the
highlight clears once it is copied. On this machine the runtime copies a selection
itself. NurelCode never changes your terminal's or tmux's settings. Paste with your
terminal's own paste key (Cmd+V, Ctrl+Shift+V): the chat takes it, or the shell while
the terminal dock holds the keys; Ctrl+V pastes the clipboard of the machine NurelCode
runs on, or your Mac's with its companion. Elsewhere let the terminal select by itself:
drag with Shift held (Option in iTerm2, Fn in macOS Terminal) and copy as usual.
`,
  theme: `Usage:
  nurelcode theme list
  nurelcode theme set THEME
  nurelcode theme glyphs [auto|full|box|basic|ascii|list]
  nurelcode theme font
  nurelcode theme test [THEME]
  nurelcode theme check FILE

Examples:
  nurelcode theme list
  nurelcode theme set castle-keep
  nurelcode theme glyphs basic
  nurelcode theme check ${FOLDERS.config}/themes/mine.json

A theme is the whole look: its colors, the design drawn in them (borders, gauges,
spinner, charts, logo and motion) and the avatars its team wears where you chose
none. The adventure themes also hang banners on box titles, crown box tops (the
castle's battlements, the woods' treeline) and, in full motion, light the castle,
dungeon and volcano with flickering torches; NurelCode's web pages wear the same.
list shows NurelCode's themes (Adventure and the others) and your own, and marks
the default with *. Set the default here or on the home screen. Inside a chat,
/themes (or t in Mission control) previews each theme as you move. Enter saves
the choice for this Main session, its child sessions and later attaches.
Esc cancels a preview. Use default theme clears the session override.

glyphs chooses the characters NurelCode draws: auto measures the terminal's font,
full, box, basic or ascii is your choice, and list shows which the font covers.
font shows the terminal's font, where it was read, what it covers and the glyphs
chosen. test draws every character the theme in use (or THEME) draws, asks the
terminal how wide it draws each, and names the themes that line up here and fonts
that draw them all. check validates a theme file of your own and reports every
problem; yours are JSON files in the nurelcode config folder (themes/) and
WORKSPACE/.nurel/themes. None of these changes your terminal settings.

Environment:
  NURELCODE_THEME=THEME   Default for this process. Sessions with a saved
                          override keep it. Remote carries your Mac's default.
  NURELCODE_GLYPHS=TIER   This terminal's glyphs (full, box, basic or ascii) instead
                          of the saved choice
  NURELCODE_MOTION=off    No animation: spinners, sweeps and torches hold still
`,
  godot: `Usage:
  nurelcode godot test [PATH]
  nurelcode godot replay [PATH]

Examples:
  nurelcode godot test
  nurelcode godot test games/orrery

What a Godot project's merge gate runs (testing show lists it for a project with
project.godot), with NurelCode's own Godot, so the gate never needs the Godot
binary's path: workflow_godot's check (the project imported, every script and
scene compiled), then its tests (test_*.gd and *_test.gd under res://test/). PATH is the
folder with project.godot, found under the current folder (or --workspace) when
omitted. Both results are printed; it exits 1 unless the project compiles and
every test that exists passes, so a project without tests passes on its check.
Both commands run saved scenarios in test/replays.json, when present.
A full run also checks test/journey.json on a fresh web export when declared.
Use nurelcode testing play to rerun just that journey from the project root.
Keep all regression cases within the 64 KiB manifest and test deadline. If a
menu becomes the main scene, set scene to the gameplay .tscn in each movement
case. Test the menu and transition in a script or the running web build. Use replay
for a gameplay goal. It also fails if no replay ran. For example, a player
starting at x=0 at 2 m/s should travel one metre in 30 ticks at 60 Hz.
[{"name":"walk","track":"Player","phases":[
  {"hold":"ui_right","ticks":30,"expect":{"x":[0.99,1.01],"grounded":true}},
  {"hold":"-","ticks":15,"expect":{"travel":[0,0.01]}}]}]
Test the advertised keys in all directions, including after a turn. For example,
if the visual child faces local +Z and turns to follow the movement, try
[{"name":"forward","track":"Player","front":"Model:+Z","phases":[
  {"hold":"key/W","ticks":30,"expect":{"direction":"up","facing":"along"}}]}]
Use a child marker like Model/Nose at the same height as the tracked pivot
or a signed local visual axis like Sprite2D:+X. Check the art after import.
direction measures up/down/left/right in the starting camera's ground plane
in 3D or canvas in 2D. facing compares the final visual front with travel.
Use opposite for deliberate reverse and sideways for strafing. For measured
angles use a narrow inclusive state range such as {"Cart/Arrow:rotation_degrees":[179.999,180.001]}.
A single value still requires an exact match.
Set limits from the intended movement and controls. Read observed values at
each phase or the first failures with expected and actual values. The workflow
README lists all expectations, including peakStep and state changes.

Motion and rendering
  Use peakSpeed, peakAcceleration, minAccelY and maxAccelY in world units per
  second or per second squared. Use peakTurnRate in degrees per second and
  maxDrift for displacement from phase start. For a round wheel on a flat,
  stationary road, track its rotating center. At less than half a turn per tick
  this checks slip, contact height and axle length together.

  [{"name":"roll","track":"Car/Left","wheelRadius":0.5,"spanTo":"Car/Right",
    "phases":[{"hold":"key/W","ticks":30,"expect":{"peakSpeed":[1,5],
    "peakSlip":[0,0.1],"minY":[0.48,0.52],"maxY":[0.48,0.52],
    "minSpan":[1.99,2.01],"maxSpan":[1.99,2.01]}}]}]

  Use contact with a scene-relative collider path on a CharacterBody. Check
  endVelocityX, endVelocityY or endVelocityZ before impact and after separation
  to constrain the response in world units per second.

  For a distinct solid 3D marker at a known pose, add this inside expect
  "render":{"step":"parked","color":"#ff0000","tolerance":0.03}
  Match the step to test/journey.json. The full test compares the measured
  color center with the projected mesh center in viewport fractions. Optionally
  add "video":{"file":"take.mp4","at":1.25} inside render for an FFmpeg
  comparison at 1.25 seconds. Align the same camera and event in all captures.
  Use workflow_godot test with a question to ask an image model separately
  about visible defects. Missing vision leaves appearance unverified.
  During repair use args ["--replay","roll"] to isolate the simulation.
  Rerun the full test to verify the render and video. CLI tests use no model.

When the first outcome must end a round, add a test under res://test/ using
  await t.terminal_cases(reset, {"won": win, "lost": lose}, current_state, events)
Use zero-argument callables. Each action must finish a fresh round. Have your
signal handlers append outcome keys to events, and return the actual state from
current_state. The runner resets before each ordered pair, checks the first result
and requires exactly one matching event even after a duplicate or opposite action.
It calls reset once more on exit. Use a test-local fixture or disconnect your signal
handlers after the check. For other precedence rules write explicit assertions.

nurelcode plugin godot -h says how NurelCode's Godot is set up.
`,
  version: `Usage:
  nurelcode version [--runtime PATH]
  nurelcode --version

Examples:
  nurelcode version
  nurelcode -v

Prints the NurelCode version and the version of the runtime a launch runs, and the
runtime version NurelCode pins (${RUNTIME.version}) when that differs.
`,
  migrate: `Usage:
  nurelcode migrate [--check] [--yes]

Switch managed launchers to a separate clone of the newest tagged release on main.
Finish active work first. The default registry is copied. Custom registries and
external runtimes stay in use. Keep the original checkout for rollback.
Use --check to preview locally or --yes to confirm without a prompt.
`,
  uninstall: `Usage:
  nurelcode uninstall [--check] [--yes]

Remove the managed nurelcode command and its short command for this installation.
Use --check to list them or --yes to confirm without a prompt. Keeps the checkout,
runtime, settings, keys, sessions and projects. Run ./install there to reinstall.
`,
  update: `Usage:
  nurelcode update [--check] [--to TAG] [--json]

Updates NurelCode in place. Its checkout moves to the newest tagged release on origin/main.
If newer commits await release, the updater shows how many. Your project stays unchanged.
The updater checks the new release's Node.js requirement first. Setup installs the pinned runtime
beside the old one and keeps the old one if installation fails. It refreshes the nurelcode command
and its shortcut when needed. Model servers and other settings stay as they are.
It shows the version change and the commits it brings before it starts, and what changed after.
Restart NurelCode to use it; /update in the app does the same and offers to restart on the session.

It refuses, with the reason and what to do, when the checkout is not a git checkout of its own,
has local changes (listed; an update never stashes, resets or discards them), is not on main, or
main has diverged from origin/main. A failed step leaves the checkout as it was: a fast-forward
git refuses changes nothing, and a setup step that fails moves it back to the commit it was on.

Options:
  --check    Show the newest release, what it brings and any unreleased commit count
  --to TAG   Move to that release on origin/main (nurelcode-vX.Y.Z or X.Y.Z) instead of the newest
  --json     One JSON event per line: progress, then the result (for scripts and /update)
  --apply    Run this release's own setup steps only, without moving the checkout: an update
             from an older release runs it once the checkout has moved, so the new release's
             own code sets itself up (with --json, as the update reads it)

The app also looks for a newer release once a day, in the background after it is up (git
ls-remote of the release tags, nothing else), and shows "NurelCode VERSION available · /update"
in the sidebar and on the home screen. Offline it shows nothing.

Examples:
  nurelcode update --check
  nurelcode update
`,
  run: `Usage:
  nurelcode
  nurelcode -s SESSION_ID
  nurelcode -c
  nurelcode run [OPTIONS] [-- RUNTIME_ARGUMENTS...]

Options:
  --agent NAME       Select nurel/native specialist for this launch only
  --skip-checks      Skip live probes and context refresh
  --probe            Explicitly infer even on pinned-slot launches (replaces caches)
  --runtime PATH     Choose the runtime executable
  --project-config  Also load the runtime's own config a project ships: its
                    plugins and MCP servers run at launch
  --no-status       Disable the workflow UI plugin
  --allow-all       Main runs without permission prompts, for this launch only
  --allow-older-runtime
                    Start a runtime older than the session database's schema, at the
                    risk of misreading or damaging what a newer one wrote
                    (NURELCODE_ALLOW_OLDER_RUNTIME=1 does the same)
  -s, --session ID  Resume an existing session in this workspace
                    A hosted terminal opens the main chat for a child ID
  -c, --continue    Continue the latest session in this workspace
  --record DIR      With -- run: keep the run's record in DIR (record.json and
                    its transcript) for comparing benchmark runs
  --run-minutes N   With -- run: end the run after N minutes (default 480), exit code 3
  --outage-tries N  With -- run: end it after N continuations through one model
                    outage (default 30), exit code 3

Environment:
  NURELCODE_ALLOW_ALL=1  The same as --allow-all, for scripts

Examples:
  nurelcode
  nurelcode --allow-all
  nurelcode run --workspace /path/to/project
  nurelcode run --agent code-review
  nurelcode -s ses_YOUR_SESSION_ID
  nurelcode -c
  nurelcode run --workspace /path/to/project --session ses_YOUR_SESSION_ID
  nurelcode run --skip-checks -- debug config
  nurelcode run -- run "Review the changed files"
  nurelcode run --record runs/orrery-1 -- run --format json "Build the orrery"
  NURELCODE_ALLOW_ALL=1 nurelcode run -- run "Fix the failing test"

A headless run (-- run MESSAGE) shows the model's reasoning in its output
(--format json includes reasoning events) unless you pass --no-thinking. The
runtime's run ends at its first idle; when main's last reply was cut off (at its
output limit while still thinking, or by a full context, which the runtime
compacts first), NurelCode continues it once in a run of its own on the same
session, saying so on stderr, and the launch ends when that run does. A second
such reply ends the launch with a message and exit code 3. A permission the run
would ask for is refused, and the refusal goes back to the model as the tool's
result; the run continues. With coders, ending main's turn would end the run and
stop them, so main waits for its team instead (workflow_team_wait): the team
routes reviews and merges meanwhile, the wait returns when a wake would have
started a turn in the terminal UI. If Main exits with new tasks still working
or awaiting review, NurelCode reports unfinished work and exits with code 3.
A ready handoff is allowed. --record DIR saves record.json (the registry with
keys named by their variables only, generation show for main, the NurelCode and
runtime versions, what each model's server reported: context, thinking and
effort, and the last reply's finish and token counts) and the transcript as the
run printed it (transcript.jsonl with --format json, else transcript.txt).

--run-minutes N sets one wall-clock limit for the launch and any continuations
(default 480). Tool results remind Main to verify the integrated work and
report remaining gaps as the deadline approaches. A long team wait
can return early for these reminders. The budget includes the waits and stable
observations in test/journey.json. Reminders never extend the limit.

--allow-all approves what main would otherwise ask you first: folders outside the
project, sudo and system-wide installs, git init, NurelCode's browser install and
reading .env files. It is never saved: /restart keeps it for the session, the next
launch asks again. The launch says so once, and "allow-all" shows beside the prompt
while it is on. Coders, reviewers and the council keep their limits, which refuse
rather than ask; the runtime still stops a model that repeats the same call three
times and asks before it continues. To skip prompts in one project from now on,
see nurelcode permissions -h.

Every project folder shares one registry (this checkout's, or NURELCODE_REGISTRY):
the model servers, models and agents set up. Each project keeps its own choices in it:
main's model, the selected agent, effort levels and each agent's and council member's
model. A project without a choice of its own uses the default, and --default on model
select, agent select, agent update --model or effort set makes a choice every project's
default. An explicit --workspace selects the folder directly. Otherwise NurelCode finds the nearest
folder from the current one up that holds a .nurel folder, else the top of the git checkout
it is in (a nested repository or a git worktree is a project of its own), else the current
folder; the search never reaches your home folder or / from below them. A command run in a
subfolder says which project it chose. A plain launch, -c or local host attach asks before
opening a parent project. Choose 1 for the folder you opened or 2 for its parent project,
then Enter. Esc cancels. Use --workspace . to choose the current folder directly.
A separate chat inside a checkout still shares Git. For independent team work, open a
folder outside that checkout. In a terminal, NurelCode's UI comes up with the
context limits read last time, then checks the active models and their servers in
the background: the UI shows each agent connecting, loading or ready, and the
warnings once the checks finish. Scripted launches (no terminal, a runtime
subcommand such as run, or --no-status) check active models and refresh source
context before starting NurelCode, probing unpinned ones. Background checks use
inventory/slot checks without inference unless --probe is supplied. Resume from
the original project folder, or specify it with --workspace. Servers must already
run; no automatic serve command is implemented. Read-only agents stay read-only when selected.
Without a main model server, a launch in a terminal opens the UI with a dialog that
adds one (/endpoint) and restarts on it; elsewhere it says to run nurelcode endpoint add.
Privacy, sharing/update opt-outs, and automatic-compaction defaults apply.
A launch on the private runtime at another version than the pinned ${RUNTIME.version} (an
install from an earlier release) upgrades it first, once; if that fails, or a session
still runs on it, the launch runs the installed version and says why.
--runtime PATH runs that binary as it is.
`,
}

topics.relentless = `${relentlessUsage}\n\n${relentlessGuide}\n`
topics["goal relentless"] = topics.relentless
topics["team reject"] = topics["team accept"]

// The command table selects the most specific help available. A subcommand
// without its own page shares its parent's page, including nested commands.
export function commandHelp(positionals) {
  const args = positionals[0] === "help" ? positionals.slice(1) : positionals
  const name = args[0]
  if (!args.length || name === "help") return index
  const guide = guideTopic(name)
  if (guide && Object.hasOwn(topics, guide)) return `nurelcode help ${name}\n\n${topics[guide]}`
  if (name === "plugin" && (args.length === 2 || Object.hasOwn(COMMANDS.plugin.subcommands, args[1]))) {
    const plugin = `plugin ${args.at(-1)}`
    if (Object.hasOwn(topics, plugin)) return `nurelcode help ${plugin}\n\n${topics[plugin]}`
  }
  const path = helpPath(args)
  const key = name === "list" ? "agents" : name === "catalog" && args[2] === "import" ? "catalog import"
    : path.map((_, i) => path.slice(0, i + 1).join(" ")).findLast((topic) => Object.hasOwn(topics, topic))
  if (!key) throw new Error(`Unknown help topic: ${path.join(" ")}`)
  const options = COMMANDS[name].own && COMMANDS[name].machine ? "" : `\n${common}`
  return `nurelcode ${path.join(" ")}\n\n${topics[key]}${options}`
}
