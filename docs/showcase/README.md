# Northstar · A NurelCode walkthrough

[Back to NurelCode](../../README.md) · [Install](../guide/README.md) · [Watch the video](video-tour.mp4)

A team is building a trail map on a remote host. The marker needs to travel from a lake to the summit in five seconds. Can you tell from six frames whether it ever leaves the trail?

## Direct the work

Start with an acceptance test Main can run.

```text
/goal Animate the marker from the lake to the summit in five seconds. Check that it stays on the trail and stops at the peak. Save a video for review.
```

- **Plan** with `/goal`. Confirm what counts as done. Ask `/council` to weigh a difficult design decision.
- **Delegate** with `/agents` and `/swarm`. Coders can work in separate Git worktrees. Reviewers inspect the candidate revision before merge.
- **Watch** with `/mission`. Select an agent and press **v** to follow its work. Return to the goal to inspect evidence.
- **Continue** with `/relentless`. Set limits or choose the overnight preset. Use [Research mode](../../packages/workflow/README.md#research-a-question-with-swarm) to compare evidence with a read-only Swarm.

[Configure roles](../../packages/workflow/README.md#coding-team-roles-profiles-and-limits) · [Start a Swarm](../../packages/workflow/README.md#set-up-swarm-for-a-goal) · [Run overnight](../../packages/workflow/README.md#continue-a-goal-with-relentless)

## Review a video over SSH

**Start in the terminal.** Type `/screens`, pick the clip with **↑ ↓** and step through its preview frames with **← →**. The white dot should start at the lake and end at the summit.

![Opening /screens, stepping through six video previews and pressing g to open Gallery on the Mac](screens.svg)

**Why does the preview look blocky?** Here the terminal draws up to four pixels per text cell. The 24-bit label describes color depth. The grid determines how much detail you see. NurelCode falls back to 256 colors when true color isn’t advertised. Compatible terminals can display the actual image. SSH itself imposes no 24-bit limit.

**Check the motion in your browser.** With the [Mac companion](#work-over-ssh) connected, press **g** to open the remote project’s **Gallery** on your Mac. Choose **Theater** on the video card. The browser plays the clip so you can see what happens between the six sampled frames.

![Theater plays the five-second ascent, then steps one frame forward near the summit](gallery.svg)

Press **Space** to pause and **← →** to step one video frame at a time. Mark a section with **I** and **O**, then **L** to loop it. If the marker drifts, choose **Select area in this frame** to mark the problem or **Tell the agent** to describe the correction.

[Watch the full walkthrough](video-tour.mp4) · [Animate imported assets](../guide/asset-motion.md) · [Voice a scene](../guide/speech.md) · [Clear a project](../guide/project-clear.md) · [Optional plugins](../../packages/workflow/README.md#plugins)

## Make the terminal yours

Open `/themes` from chat, or press **Ctrl+X T** inside Mission Control. Use **↑ ↓** to preview colors in place. **Enter** saves the session choice. **Esc** cancels. For a default across new sessions, run `nurelcode theme set aurora` in your shell.

![The live theme picker changing the avatars, borders and colors of Mission Control, then saving Neon Arcade](themes.svg)

Choose **Change avatars**. Use **↑ ↓** to pick an agent and **← →** to try a different face. Each choice saves immediately.

![The avatar picker cycling through the different faces for Main, coders and reviewers](avatars.svg)

[Theme controls](../../packages/workflow/README.md#mission-control-the-live-sidebar-and-themes)

## Work over SSH

On a Mac with NurelCode installed, use the SSH alias of a host that also runs NurelCode. Here the host is called `studio`.

```sh
nurelcode remote studio
```

Pick a conversation or start one in a project. Reconnect with the same command to see what’s still running.

![SSH session picker, docked terminal, Services list and the forwarded Northstar preview](remote.svg)

**Run it there, open it here.** Press **Ctrl+X J** to open the terminal. Start your project’s preview server, then open `/services`. With **Mac connected** in the sidebar, select its port and press **o**. Your Mac opens the site through SSH, using another local port if needed. Press **o** again to close the forward.

**Talk to Main.** Type [`/talk`](../../packages/workflow/README.md#voice-in-a-terminal-session) and approve the microphone on your Mac. Speak when the terminal shows **Listening**. Pausing adds your words to the draft. Edit and press **Enter** to send and hear one summary with the mic off, or enable **Auto-send** in `/voice` for hands-free conversation.

Prefer a shell? Run `nurelcode ssh studio` for one connection, or `nurelcode companion install studio` once to bring the companion along with ordinary SSH.

[Mac companion](../../packages/workflow/README.md#from-a-mac-over-ssh-the-mac-companion) · [Update a remote host](../ssh-updates.md)

## Move files between machines

Open `/files` with **Ctrl+X F**. Type part of a path to narrow the tree, press **Enter** to open a file, then **Ctrl+O** to give it the full terminal.

![Searching the Northstar tree, opening a file and expanding its editor](files.svg)

**Send a folder of artwork.** Select the destination folder in the remote tree and press **Ctrl+U**. Drop files or a whole folder into the browser on your Mac. The temporary link is limited to that folder. Keep it private. **Ctrl+G** from the tree opens a manager for the entire project.

![The browser file manager receiving three trail images in the selected assets folder](upload.svg)

**Send a reference to Main.** Paste a copied image with **Ctrl+V**, or run this from another Mac terminal tab while the companion is connected.

```sh
nurelcode send ./ridge.png ./field-notes.pdf
```

Images and PDFs attach to the prompt. Other files go into `.nurel/attachments`. Use `--to` to target a specific connection.

[Files and shortcuts](../../packages/workflow/README.md#files-search-browse-and-edit)

## Take it with you

![The mobile browser switching between Chat and Gallery in Northstar](mobile.svg)

[Still overview](mobile.png) · [Full-size chat](chat.png) · [Full-size gallery](phone.png)

**Chat** with Main, switch sessions, check **Mission** or open **Gallery** from a phone browser. Run `/phone` on the host, scan the QR code and compare all six digits before approving. Keep both devices on ZeroTier or a trusted local network. Treat the pairing link as private.

[Pair a phone, reconnect or revoke access](../mobile/README.md)

*Tour notes — The animations replay full terminal views from a sample session. Pauses are shortened and local paths are anonymized. Browser and phone views were captured locally. Northstar, the SSH listing, conversations and team activity are examples. All media lives in this repository.*
