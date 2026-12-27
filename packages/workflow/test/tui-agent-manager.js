import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { privateBinary } from "../src/runtime.js"

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(`Isolated native agent-manager check on the pinned runtime 1.19.4 (Python 3 + POSIX PTY required).
Usage: node test/tui-agent-manager.js [--model-pick | --primary-switch | --openrouter-switch | --cards | --setup-failure | --proposals | --help-panel | --info-panels | --goals | --screens | --files-remote | --watch | --paste | --connect | --connection-watch | --onboarding | --big-session | --bridge | --home | --live-roster | --council-metrics | --workflow | --team-setup | --connect-roles | --services | --screens-gallery | --image-refresh | --plugins | --companion | --startup | --permissions | --sidebar-attach | --keeper | --keeper-exit | --send-now]
Runs the private runtime setup installs; NURELCODE_TEST_OPENCODE names another runtime binary.
Exercises /agents: edit, model, enable/disable, invalid-name correction,
add and confirmed removal, then main's model from its settings: the runtime takes it up
without a restart and main's next message reaches that model. A turn of main's cut off at its
server's output limit while still thinking then continues once by itself and acts; cut off again, it is
reported. One that fills the context is compacted by the runtime, whose own continue NurelCode holds back
to continue it once itself; filled again, it is reported.
--model-pick checks /models and real F2 as main's model picker: save, cancel/focus, repeated choices
before another assistant, and provider requests plus completed replies on the saved model.
--primary-switch checks fresh primary chat and real Tab switching with a coding
team enabled; each chat calls team status, reads a fixture file and accesses its goal.
--openrouter-switch runs that flow across LAN and the actual OpenRouter SDK with
injected Fetch, checking provider routing, authentication and slot isolation.
--cards clicks real sidebar cards and changes the main agent's icon and color
through the manager, checking persistence and immediate redraw without a restart.
In Mission control it checks the counts (agents, agents off and council members
apart), a generic server named by its address, and that disable and enable work
from a card's key and chip, from a sidebar row's details and from the manager,
with the same registry result; a helper off without a model has no card and is not counted: Manage
agents adds it under Add a helper, asking for its model first.
Each card and the counts follow the registry at once: disabled, a card is off and
counted off; enabled, the runtime runs it without a restart, counted on. An idle agent's card,
details and settings offer no restart: only one with a turn running does (r; see --live-roster and
--connect); no agent control restarts the app.
--proposals approves and rejects coordinator proposals, ignores a damaged record,
and checks that only the approved change applies and the sidebar hint clears. Then
lessons stay apart from the goal: /goal and the GOAL section count only the goal's
change, a line of its own names the lessons to review, and /lessons accepts one
working rule as proposed and another, tagged, in the user's words; it shows each role's
prompt budget, pins a rule and changes its tags. Last, a team setting main
proposed waits in /lessons as "Main proposes: team worktree setup = ...", and accepting
it writes the registry and clears the line.
--help-panel checks readable help, scrolling, resize and dismissal in small and
large terminals, then checks that the manager still receives its arrow keys.
--info-panels checks workflow, goal and asynchronously loaded agent details in
small and large terminals, including the details' section cards, their margin from the
terminal's edges, resize and keyboard focus after dismissal.
--goals checks the goal picker, reuse, finish levels, Swarm, Relentless and session themes in isolation.
--screens docks the Files panel beside the chat (quick search, edit, Ctrl+S save to disk, Ctrl+R
revert, enlarge, Go to line with an unsent chat draft kept, keys back to the chat, the Changes tab, a
Ctrl+D download link copied and fetched over HTTP, a Ctrl+U manager page listing the folder, taking
multipart POSTs into it and a subfolder and making a folder, all shown in the tree, a taken name kept;
Ctrl+F, Ctrl+E, Ctrl+K with its question, Ctrl+Z and Ctrl+A organising files, a click on a row
giving Files the keys from the chat so Ctrl+N works there and the draft stays, a key in the same
read as Esc reaching the chat's draft), then opens the
council screen and Files from Mission control, checking that each takes the keyboard and gives
the chat prompt focus back. An inline /btw question docks the side panel beside the chat without
reaching main; the chat stays typable beside it, a pinned panel takes a follow-up from the panel
and from the chat and outlasts Mission control, and /btw alone still asks through its prompt.
--files-remote attaches the TUI to a runtime server whose project folder its process cannot see (a
macOS sandbox denies it, as another machine lacks it): the Files panel saves notes.txt on the server,
verified, asks before overwriting a file changed there, reverts to the server's text and creates a
new file there and organises the server's files with Ctrl+F, Ctrl+E, Ctrl+K, Ctrl+Z and Ctrl+A, with no
message stored and no turn started; Ctrl+D and Ctrl+U there offer scp, as this machine cannot serve the
server's files. An image of the server's opens in the viewer with the server's image library id; o
opens a private copy of its bytes in this machine's viewer (an open stand-in records it), c copies the
server's path saying so, e keeps its tags in the server's library, and a key in the same read as
Esc reaches the tree's search.
--watch opens an agent's live view from Mission control: main's session as it streams, a team
coder's session read through the runtime and a message to the coder by team mail, then checks
that Esc returns to the same card and the chat prompt gets focus back. The coder's details
show its current task as a card whose title opens the task. In the comms graph it
points at a link icon (its name shows above the graph), clicks it (its message opens) and a
coder's task label (the task opens), and scrolls an overflowing column with the mouse wheel. An explicit backend exit probe checks the runtime's
worker protocol; this UI fixture does not run an active coder.
--paste guards image paste into the chat prompt, which in macOS Terminal (TERM_PROGRAM faked) says
ctrl+v pastes images: an image's path pasted, an empty paste and Ctrl+V
(the runtime's clipboard read, answered by a stand-in for the system clipboard tool, never the real
clipboard) each attach [Image N] at a fresh prompt; after Mission control, the council screen, a live
view, an agent's details and the Changes view close; beside a docked Files panel (a file open, then
its tree) and a docked /btw panel (pinned, then closed); and while Mission control or the /btw panel
holds the keys. A key in the same read as Ctrl+X J in Files reaches the shell, and one in the same
read as Ctrl+X Q in the terminal the chat's draft. Sent, the images reach the session as file parts
and the model's request.
--connect launches through nurelcode itself, as a user's terminal does, while main's llama.cpp server
still loads its model and a reviewer's server is down: the UI is up and typable at once, shows
"Connecting to agents…", each agent loading or unreachable and main's loading server beside the
prompt; once the server is ready the indicator goes, the launch's notes arrive as one short toast,
/notes lists them in full (an image's path pasted, an empty paste and Ctrl+V while it is open change
nothing in it and reach no draft; once it closes, a pasted path and Ctrl+V attach [Image 1] and
[Image 2], sent as file parts) and /connections lists every server and agent. Then, without a restart, the reviewer moved from a terminal
to a model on a spare server that is down is checked at once (unreachable in its details, its card and
PROVIDERS, which keys its marks), and shows ready on its own once that server answers. A gateway
added whose key this machine lacks shows its key missing in PROVIDERS with set key (k): the key pasted
there shows only as dots, is saved in the fixture's key file and the gateway shows ready, no restart.
Idle Main offers no restart, Main streaming a turn does.
--connection-watch holds a real connection-file read across a filesystem change: after the old read
finishes, Mission control must show the newer state without another file change or periodic polling.
--onboarding launches through nurelcode with no registry, as a fresh checkout leaves it: it starts the
one init makes, with no model server; the UI is up and says so, the welcome (every role with its moving
avatar) replaces the runtime's provider list, Esc skips it to the dialog that adds a model server and it
is remembered; /welcome walks it again through a theme to that dialog; a stand-in server's URL
lists its models, the chosen one is saved as main (the registry backed up), NurelCode restarts by itself
and the chat reaches that server.
--big-session seeds a 3,000-message chat with helpers' child sessions, a compaction, a pasted image,
a failed tool and a one-line 64 KB file write, and while main streams times Mission control opening
(under 3 s), each Tab (under 1.5 s), Main's watch chip clicked with the mouse (main's live view under
3 s, scrolling under 1.5 s) and Esc back; a council member whose fork seat was removed, or whose seat
the runtime no longer has, says so, and the missing one is read once, not every second.
--live-roster launches through nurelcode and adds an agent from Mission control's agents key: without
a restart the runtime runs it, its card and the sidebar's team row show it ready and the counts include
it, as does one added with nurelcode agent add in a terminal. r in Mission control restarts no app;
/restart reopens the same session with its saved theme and both agents. An agent's restart stops main's streaming turn (from a stand-in server on this machine)
after asking, in the same app process, leaving the other agents as they were; an idle agent offers no
restart, and r on it asks nothing and stops nothing. Turned off an agent shows off at once, removed it leaves at once.
--council-metrics runs with a council consultation in its opening (its records and its members' seats seeded,
their llama.cpp slots on a stand-in server on this machine): each member's sidebar row, Mission control card,
council screen card and details show what it does or what the board waits for, the context its seat holds
(a fork's own reply, not main's copied chat) and its tokens/s or prompt reading; pointing at a sidebar row
shows its last turn and first byte.
--setup-failure checks that a failed setup starts its coder with the output, that the coder's mail reaches the
busy main in-band without a wake, and cancel/replacement with corrected setup, including a real native coder final.
--home opens on the home screen: the team with each agent's icon, counted as Mission control counts it, and the
shortcut panel with each command and its key (Paste images: its key alone) at several sizes (two columns,
one, a line of keys, none); clicks on Mission control, Workflow, Goal and Help open them, and no hint that
no longer fits shows.
--workflow opens /workflow on team tasks in several stages: the pipeline with time in stage, gate
state and why a task is stuck, a task's history, details and coder; the agents' threads in full (a
long message read from its mailbox), filtered by agent and task, and a message arriving while it is
open; the timeline filtered by kind; the health strip; the stacked narrow layout; Ctrl+X D.
It opens Watch on a reviewer's active checkout while a newer task from the same reviewer is testing.
--team-setup runs ./setup.sh in a terminal against a stand-in nurel gateway, as a new user does: an answer to
the coders question it cannot read is asked again, two code reviewers, the council it shows kept, and a
summary of the team; nurelcode then launches on it, and the home screen, Mission control (the coders, the code
reviewers and the council counted apart, each card naming its model, the council in its own looks) and
/council show that team, with no council set up at launch.
--connect-roles launches through nurelcode on a registry set up on that stand-in gateway: /connections and the
agent manager point to Connect roles (/connect-roles), which lists each role with its chain, where it comes
from, what answers it now and its context; @coder's chain is built from the gateway's models (one without tool
calls refused) and saved for the key, and both coder cards in Mission control name the model answering @coder
now, without a restart; back to the gateway's choice, they follow again.
--services starts a small HTTP server from a terminal tab in a task's worktree, as over SSH inside tmux
(set-clipboard external, allow-passthrough off; a tmux stand-in records its paste buffer): the sidebar
counts it and opens /services, which lists its port, address, tab and worktree with the tab's screen as
its log and the ssh -L command that forwards it; f and c load that command and its URL into tmux's buffer,
write no OSC 52 and open the Copy panel, which hands the mouse to the terminal and takes it back (a click
selects a row again); in the panel Enter copies the highlighted item again, and Enter on a row offers every
field (port and pid too) with its title, status and keys in view, j scrolling the highlight down to the folder, 2
copying the forward command and k then c the URL, Esc closing it. At exactly 80x24, PageUp/Down must keep
the panel open and expose all 96 markers in a long command without clipping wrapped characters; Enter
still copies that same complete command. The mouse is released and restored, and the original size returns.
Ctrl+X J docks a terminal beside the view, which keeps
its list, runs a command typed there and gives the keys back; t opens a tab in the service's folder; n
shares it on this machine's network address after asking (its listener checked, reached where the
firewall allows), n again stops that; x stops it after asking, its port closes and its share ends by
itself; /services then lists nothing.
--screens-gallery has main check a page on this machine for a team task under review with the app view
(this machine's Chrome or Chromium): the screenshot's record names the task, its review and the page's
console error; /screens lists it under the task and review round with a block preview (256 colors)
and what was asked and reported, beside the reviewer's own shot of the candidate, which NurelCode served
from the review checkout with the project's serve command (its commit and command shown); z zooms the shot
to the whole view and back, Esc unzooming first; the shot's image library id and its caption, with the model
that wrote it, show beside it, and e saves tags for it there; over SSH o asks, then shares the review gallery on this
machine's network address and copies that address with its token (OSC 52, shown in the Copy panel), the
page answering there and o again stopping it (without a network address, the localhost address with its
forward command); the gallery serves the shot only with its token; /services lists the gallery with its
forward command; t opens the task's details, whose screenshots lead back; the Workflow row counts them;
Enter opens the shot in the Files panel's image viewer with its record, where z zooms too; a pasted image
path still attaches to the chat afterwards.
--companion runs as over nurelcode ssh with a stand-in Mac companion (nurelcode companion serving a folder,
never the real clipboard, Preview or browser): the sidebar says Mac connected; in /screens c copies the
shot's path to the Mac with no Copy panel and o opens the picture there; o in /services opens a server
started in the terminal in the Mac's browser (the page loads) and its forward closes when it stops;
Ctrl+V, told while its read waits, attaches the Mac's clipboard picture without the runtime's own read, a dragged file's
Mac path attaches, and nurelcode send attaches a picture and saves a text file in the project.
--image-refresh opens a red PNG in Files, replaces it with a green PNG at the same path and
encoded length, then reopens it and checks the new pixels in the terminal. No model turn is started.
--plugins opens /plugins: the browser, Blender, Godot, image, vision, video and mesh with their states (Blender not
installed in the private home, image ready on its helper, vision, video and mesh needing a model) and the
selected one's reason, backing and tools; a on Blender asks first, naming what it installs, Esc cancels with
nothing installed; a on vision opens the agent manager's model picker, Esc closes it with nothing changed;
video and mesh name the Nurel Connect role their inference server must serve; Esc leaves the view with the
chat prompt focused.
--startup launches through nurelcode itself: its loading screen shows at once (timed from the process
start), before the runtime's own screen; NurelCode's view of the team with the chat prompt follows the
runtime's first frame, then the full home, which marks the launch's --allow-all; nurelcode startup reports the launch's steps and when the
chat showed, and the terminal is restored on exit. /update is NurelCode's (the slash list never offers the
runtime's Update OpenCode) and, run on a scratch clone up to date with its origin, says so.
--permissions has a stand-in main ask for permission (bash git init in a scratch folder, a read outside the project,
workflow_git_init's own ask) and checks that the runtime's prompt shows at once and Enter answers it: in the
chat; over Mission control, the Workflow view, the council screen, Changes, /services and /plugins, which step
aside while it waits and come back once it is answered; beside the docked Files panel, terminal and /btw
panel holding the keys, which hand them to the prompt and take them back; under the agent manager and the
help, which close and open again. Main's ask after Ctrl+X N started a new chat, where no prompt is drawn,
reaches the user as NurelCode's own prompt, which Enter answers. NURELCODE_PERMISSION_SURVEY=1 records each
case (permissions.json in the evidence folder) instead of asserting.
--sidebar-attach attaches the UI to the runtime's server, as nurelcode host attach does, in a 236x65 terminal on a
saved choice that hides the sidebar: the chat shows without it and the line beside the prompt names Ctrl+X B, which
shows it (the hint goes); the palette then offers to hide it, and Ctrl+X B hides it again (the hint back) and shows
it once more, each choice saved as the user left it. Ctrl held for the second key works too: Ctrl+X, then Ctrl+B
hides and shows it, and Ctrl+X, then Ctrl+O opens Mission control.
--keeper uses the actual root and a stopped Native coder with C1 unmet: attached idle wakes once after
30 real quiet seconds, an actively typed draft holds it for five minutes (Ctrl+V must attach the isolated
clipboard PNG), sending that draft resets the quiet timer before one later wake, and detaching for five
minutes then reattaching exposes the keeper's next action. It binds each hidden synthetic wake to its
visible assistant turn and sidebar state, retaining every visual failure across all three cases in keeper.json.
Allow 25 minutes and keep evidence with NUREL_KEEP_EVIDENCE=1. Inference is canned on owned loopback HTTP;
there is no timer knob, browser or real clipboard access. --paste remains a separate required check.
--send-now writes a message while main's reply streams (QUEUED), presses Ctrl+X Enter, and checks the
reply stops and main answers that message.
--keeper-exit is a short separate Native diagnostic: start/stop the last coder, paste and send its PNG,
then Ctrl+C after the next reply appears, draining and answering the PTY throughout the unchanged20s exit
bound. keeper-exit.json and raw ANSI retain any AbortError dump; this proves no five-minute keeper outcome.
Uses injected inference and private HOME/XDG directories; no live sessions or servers.
Retains registry, terminal capture, key/dialog traces and summary.json as evidence.`)
  process.exit(0)
}
if (process.argv.slice(2).some((arg) => !["--model-pick", "--primary-switch", "--openrouter-switch", "--cards", "--setup-failure", "--proposals", "--help-panel", "--info-panels", "--goals", "--screens", "--files-remote", "--watch", "--paste", "--connect", "--connection-watch", "--onboarding", "--big-session", "--bridge", "--terminal", "--terminal-remote", "--home", "--live-roster", "--council-metrics", "--workflow", "--team-setup", "--connect-roles", "--services", "--screens-gallery", "--image-refresh", "--plugins", "--companion", "--startup", "--permissions", "--sidebar-attach", "--keeper", "--keeper-exit", "--send-now"].includes(arg)) || process.argv.length > 3)
  throw new Error("Use --model-pick, --primary-switch, --openrouter-switch, --cards, --setup-failure, --proposals, --help-panel, --info-panels, --screens, --files-remote, --watch, --paste, --connect, --connection-watch, --onboarding, --big-session, --bridge, --terminal, --terminal-remote, --home, --live-roster, --council-metrics, --workflow, --team-setup, --connect-roles, --services, --screens-gallery, --image-refresh, --plugins, --companion, --startup, --permissions, --sidebar-attach, --keeper, --keeper-exit, --send-now or --help")

const child = spawn("python3", ["-B", fileURLToPath(new URL("./fixtures/agent-manager-ui/run.py", import.meta.url)), process.execPath,
  process.env.NURELCODE_TEST_OPENCODE ?? privateBinary(),
  process.argv.includes("--model-pick") ? "model-pick" : process.argv.includes("--openrouter-switch") ? "openrouter-switch" : process.argv.includes("--primary-switch") ? "primary-switch" : process.argv.includes("--cards") ? "cards"
    : process.argv.includes("--setup-failure") ? "setup-failure" : process.argv.includes("--proposals") ? "proposals" : process.argv.includes("--help-panel") ? "help-panel" : process.argv.includes("--info-panels") ? "info-panels" : process.argv.includes("--screens-gallery") ? "screens-gallery" : process.argv.includes("--image-refresh") ? "image-refresh" : process.argv.includes("--plugins") ? "plugins" : process.argv.includes("--goals") ? "goals" : process.argv.includes("--screens") ? "screens"
      : process.argv.includes("--files-remote") ? "files-remote" : process.argv.includes("--watch") ? "watch" : process.argv.includes("--paste") ? "paste" : process.argv.includes("--connect") ? "connect" : process.argv.includes("--connection-watch") ? "connection-watch"
        : process.argv.includes("--onboarding") ? "onboarding" : process.argv.includes("--big-session") ? "big-session" : process.argv.includes("--bridge") ? "bridge" : process.argv.includes("--terminal-remote") ? "terminal-remote" : process.argv.includes("--terminal") ? "terminal" : process.argv.includes("--home") ? "home" : process.argv.includes("--live-roster") ? "live-roster" : process.argv.includes("--council-metrics") ? "council-metrics"
          : process.argv.includes("--workflow") ? "workflow" : process.argv.includes("--team-setup") ? "team-setup" : process.argv.includes("--connect-roles") ? "connect-roles" : process.argv.includes("--services") ? "services" : process.argv.includes("--companion") ? "companion" : process.argv.includes("--startup") ? "startup" : process.argv.includes("--permissions") ? "permissions" : process.argv.includes("--sidebar-attach") ? "sidebar-attach" : process.argv.includes("--keeper") ? "keeper" : process.argv.includes("--keeper-exit") ? "keeper-exit" : process.argv.includes("--send-now") ? "send-now" : "manager"], { stdio: "inherit" })
// The Python runner owns its isolated PTY process group and reaps it on interruption.
const interrupt = () => child.kill("SIGINT")
const terminate = () => child.kill("SIGTERM")
process.on("SIGINT", interrupt)
process.on("SIGTERM", terminate)
// A busy machine can hold the runtime's start and seeding for minutes (run.py STARTUP);
// --permissions runs a model turn and an answered ask for each view it checks.
// Keeper proves four real five-minute intervals, including the sent draft's fresh bound.
const timer = setTimeout(terminate, process.argv.includes("--keeper") ? 2100000 : 600000)
child.once("error", (error) => {
  console.error(error.message)
  clearTimeout(timer)
  process.exitCode = 1
})
child.once("close", (code, signal) => {
  clearTimeout(timer)
  process.removeListener("SIGINT", interrupt)
  process.removeListener("SIGTERM", terminate)
  process.exitCode = code ?? (signal ? 1 : 0)
})
