# NurelCode

**Run a coding team from your terminal. Give it a goal, follow the work, and try the result.**

[Install](#get-started) · [Teams](#direct-the-work) · [Long runs](#keep-a-long-task-on-track) · [Games and 3D](#build-games-and-3d-scenes) · [Gallery](#review-a-video-over-ssh) · [Voice](#talk-and-brainstorm) · [SSH](#work-over-ssh) · [Commands](#command-guide)

![NurelCode Mission Control, a trail editor and the finished animation playing in Gallery](docs/showcase/northstar.svg)

A dot has five seconds to travel from a lake to a summit. The first frame looks right. So does the last. **Did it stay on the trail through the switchbacks?**

In [the Northstar walkthrough](docs/showcase/README.md), you follow the team from a request in chat to a running preview. Inspect the route in the editor, step through the animation, and mark the exact frame you want fixed. [Watch the video](docs/showcase/video-tour.mp4).

## What can you build?

| Pick a project | Try this with Main, your coordinator | Open the guide |
| --- | --- | --- |
| Web app | Reproduce a checkout bug on a phone, fix it, then replay the tap that failed. | [UI and mobile checks](docs/guide/visual-review.md) |
| Game | Drive a vehicle around a bend. Compare the steering input, visible heading and distance traveled. | [Playable interactions](packages/workflow/README.md#test-the-first-playable-interaction) |
| 3D scene | Import a model, inspect its silhouette from several angles and animate the original asset. | [Blender](packages/workflow/README.md#3d-assets-with-blender) · [Asset motion](docs/guide/asset-motion.md) |
| Video | Plan connected shots, review continuity and add a spoken line to a scene. | [Studio](packages/workflow/README.md#directing-a-studio-shot) · [Speech](docs/guide/speech.md) |
| Large codebase | Split a migration into independently testable changes, then verify the merged project. | [Coding teams](packages/workflow/README.md#coding-team-roles-profiles-and-limits) |
| Research | Ask independent investigators to challenge a conclusion and cite the evidence. | [Read-only research](packages/workflow/README.md#research-a-question-with-swarm) |

Start with one model that supports tool calls. Add coders, reviewers, vision or media generation as your project needs them. Use a local model server, Nurel Connect or a configured remote provider. Open `/plugins` to check which tools are available.

## Get started

**macOS and Linux** need Git and a shell. The installer offers Node.js 22 if needed, sets up the pinned runtime and walks you through choosing a model.

```sh
git clone https://github.com/aionik-me/nurelcode.git
cd nurelcode
./install
```

**Windows** runs NurelCode inside a WSL 2 Linux distribution. From a regular PowerShell checkout, run `.\install.ps1 -Check` first. Follow the [Windows guide](docs/guide/windows.md) to select a distribution and verify the launcher. Then use [`/desktop`](docs/guide/windows.md#open-windows-apps-from-wsl) to open the game in Godot, inspect a scene in Blender or browse the project in Explorer.

**Open a project** from its directory in your terminal.

```sh
cd /path/to/your/project
nurelcode
```

For a first look, ask Main to trace a feature without editing anything.

> Follow the Save button from click to storage. Show me the files involved, one test that covers the path, and a failure that test would miss. Leave the project unchanged.

[First mission](docs/guide/first-run.md) · [Model setup](packages/workflow/README.md#start-with-your-main-model-server) · [Install, migrate or uninstall](docs/guide/README.md) · [Project boundaries](docs/workspace/README.md)

> **Use a project you trust.** Agents can run commands and change files. Git worktrees separate edits but provide no security isolation. Prompts, project context and selected media can reach your configured providers. Review `/permissions` before delegating work. [Security](SECURITY.md) · [Team safety](docs/team-safety/README.md)

## Direct the work

Start with a result you can check. For the trail map, type this in chat.

```text
/goal Animate the marker from the lake to the summit in five seconds. Test that it stays on the trail at every bend, stops at the peak and stays put. Save a clip for review.
```

1. **Agree on done.** Review the criteria in `/goal`. Use `/finish-level` to choose Ship, Solid or Polish.
2. **Choose the team.** In `/agents`, assign models and specialties. Coders can work in separate Git worktrees. Reviewers can inspect a candidate before it merges.
3. **Try competing ideas.** With `/swarm`, one coder can own a change while spare coders investigate alternatives or look for counterexamples. Use `/council` for a design decision.
4. **Watch it happen.** Open `/mission`, select an agent and press **v** to follow its work. Inspect the diff in `/changes` and return to `/goal` to check the evidence.

[Swarm setup](packages/workflow/README.md#set-up-swarm-for-a-goal) · [How tasks move through review](packages/workflow/README.md#how-a-coding-task-flows) · [Goal ledger](packages/workflow/README.md#goal-ledger)

## Keep a long task on track

Start in a project host if you want work to continue after disconnecting.

```sh
nurelcode host attach
```

Set the goal in Main, enable a coder and a reviewer, then open `/relentless`. Choose a time and token budget or the overnight preset. Keep the host running and the machine awake. You can reconnect with the same command.

| When you want to… | Where to look |
| --- | --- |
| Check the remaining work | `/goal` shows criteria and evidence. `/relentless` shows budget and recent actions. |
| See why progress paused | Check `/asks` and `/production` for decisions. Review stalled work in `/mission`. Give Main direction or start a new budget if the previous one expired. |
| Understand a context summary | Run `nurelcode compaction show` in a shell. Compare the context window with the earlier between-turn threshold and the runtime trigger. |
| Pick up an earlier chat | Run `nurelcode -c` for the latest session or `nurelcode -s SESSION_ID` for a specific one. |

Relentless checks for progress and can change approach when work stalls. Once criteria pass and outstanding work settles, a separate reviewer checks the project and evidence. A missing verdict leaves the goal open.

[Run limits and stop conditions](packages/workflow/README.md#continue-a-goal-with-relentless) · [Context and compaction](packages/workflow/README.md#live-context-limits-and-compaction)

## Build games and 3D scenes

Try a test that catches a game that looks fine in a screenshot but feels wrong to play.

> Start from the title screen using real input. Move forward, turn left, then stop on the ramp. Compare the character’s visible front with its displacement and destination. Check ground contact after it stops. Save a replay and the first failing frame.

Use **Godot** for the playable scene and **Blender** for geometry and animation. Ask the team to compare simulation measurements with rendered motion, repair a mismatch and replay the same input. Tell it which exceptions are intentional, such as a controlled skid. These checks need a runnable scene, appropriate tools and recorded evidence.

**Find a model before you build one.** Search the offline starter index by name or tags. Run `nurelcode assets sync` to cache previews from Kenney, Quaternius and Poly Haven for visual comparisons. See [sources and asset terms](NOTICE.md).

[Godot setup](packages/workflow/README.md#games-with-godot) · [Gameplay replays](packages/workflow/README.md#repeatable-gameplay-checks) · [Motion checks](packages/workflow/README.md#compare-simulated-and-rendered-motion) · [Image and mesh models](packages/workflow/README.md#game-props-from-text-or-an-image)

## Review a video over SSH

Open `/screens` to follow captures as agents work. Pick a clip with **↑ ↓** and step through previews with **← →**. With the Mac companion connected, press **g** to open Gallery locally. Choose **Theater** to inspect the frames between those previews.

![Theater playing the five-second Northstar ascent and stepping through a bend near the summit](docs/showcase/gallery.svg)

Pause with **Space**, step a frame with **← →**, mark the problem section with **I** and **O**, and loop it with **L**. Choose **Select area in this frame** or **Tell the agent** to point directly at the defect.

[Gallery filters and comparisons](packages/workflow/README.md#finding-and-comparing-work-in-the-gallery) · [Video projects](packages/workflow/README.md#continuous-video-projects) · [Full tour](docs/showcase/README.md#review-a-video-over-ssh)

## Talk and brainstorm

Click **Talk** or type `/talk` for a hands-free conversation with a compatible Connect provider. Watch your words appear in the prompt, hear a short answer and follow its references to written details. Longer waits get one brief acknowledgment, which you can turn off under **While Main works**. **End Talk** turns off the microphone and playback. Main keeps working on requests already sent. Under `/voice`, choose a microphone and response voice, or dictate an editable draft. Live captions send short audio previews to Connect while you speak. Turn them off to send only complete turns.

**Main is busy?** Ask `/btw` for a second opinion. Press **t** in its panel to talk or **a** to type a follow-up. The conversation runs in read-only side sessions on Main’s model. Press **s** to share the latest exchange with Main.

For a meeting, get everyone’s consent and type `/advisor`. A resizable panel shows direct answers, topic histories and a running brief. Hold an answer while listening continues. You can also review a proposed public event query before sending it to Exa. **Auto** can use project files to answer questions. Choose **Conversation** to leave project context out. Nurel Connect receives meeting speech. [Meeting controls and privacy](packages/workflow/README.md#meeting-advisor)

[Voice controls and requirements](packages/workflow/README.md#voice-in-a-terminal-session) · [SSH microphone setup](packages/workflow/README.md#from-a-mac-over-ssh-the-mac-companion)

## Work over SSH

On a Mac, connect to a host that also has NurelCode installed. Replace `studio` with your SSH alias.

```sh
nurelcode remote studio
```

Choose a session. Open the terminal with **Ctrl+X J**, start a preview server and use `/services` to open it on your Mac through SSH. Press **o** again to close the forward.

### Move files between machines

Open `/files` with **Ctrl+X F**. Search, inspect a file and reference it in chat. **Ctrl+U** uploads into the selected folder. **Ctrl+G** opens the project file manager. Keep the temporary browser link private.

[Remote walkthrough](docs/showcase/README.md#work-over-ssh) · [Remote updates](docs/ssh-updates.md) · [Files and shortcuts](packages/workflow/README.md#files-search-browse-and-edit)

## Take it with you

Run `/phone` on the host and scan the QR code on a trusted network. Compare all six digits before approving. Check Mission, answer a question in Chat or open a capture in Gallery. Keep the pairing link private.

[Phone tour](docs/showcase/README.md#take-it-with-you) · [Pair, reconnect or revoke access](docs/mobile/README.md)

## Make the terminal yours

![Mission Control changing colors and agent avatars in the live theme picker](docs/showcase/themes.svg)

Preview themes with `/themes` or **Ctrl+X T** in Mission Control. **Enter** saves the session choice and **Esc** cancels. To set a default for new sessions, run `nurelcode theme set aurora` in a shell.

[Themes and avatars](docs/showcase/README.md#make-the-terminal-yours) · [Terminal controls](packages/workflow/README.md#mission-control-the-live-sidebar-and-themes)

## Command guide

Type slash commands inside NurelCode. Run the commands in the last column from a shell.

| Task | In the app | In a shell |
| --- | --- | --- |
| Find a command | `/nurel-help` | `nurelcode help` |
| Connect models | `/connect` · `/providers` | `nurelcode help connect` |
| Choose roles and review capacity | `/agents` · `/mission` | `nurelcode help team` |
| Plan and continue work | `/goal` · `/swarm` · `/relentless` | `nurelcode help relentless` |
| Investigate a question | `/research` · `/council` | `nurelcode help research` |
| Test a user journey | `/workflow` · `/services` | `nurelcode help testing play` |
| Review media | `/screens` · `/plugins` | `nurelcode help gallery` · `nurelcode help video` |
| Follow a meeting | `/advisor` | `nurelcode help advisor` |
| Talk or dictate | `/talk` · `/voice` · `/btw` | `nurelcode help voice` |
| Open Windows apps from WSL 2 | `/desktop` · `/services` | `nurelcode help desktop` |
| Reconnect | `/phone` | `nurelcode help phone` · `nurelcode help host` |
| Inspect permissions | `/permissions` · `/production` | `nurelcode help permissions` |
| Update NurelCode | `/update` | `nurelcode update --check` to preview · `nurelcode update` to install |

## Help and development

[Full manual](packages/workflow/README.md) · [Installation and updates](docs/guide/README.md) · [Contributing](CONTRIBUTING.md) · [Report a sensitive issue](SECURITY.md) · [MIT license](LICENSE) · [Sources and attribution](NOTICE.md)

NurelCode uses a private installation of the pinned runtime. The Northstar tour uses example sessions, shortened pauses and anonymized paths. [Tour media and notes](docs/showcase/README.md).
