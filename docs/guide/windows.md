# Windows with WSL 2

PowerShell starts setup. NurelCode, its runtime and your project tools run inside Linux. Native Windows and WSL 1 are unsupported.

If you use Parallels on Apple silicon, [run on the Mac or connect over SSH](#when-wsl-2-is-unavailable). If your organization blocks PowerShell scripts and you already have WSL 2, follow its policy and use the [Linux install steps](../../README.md#get-started) inside your Linux home directory.

## Check your setup

Open PowerShell on a local Windows drive. If you already have a NurelCode clone on `main`, open that folder and skip the first two commands.

```powershell
git clone https://github.com/aionik-me/nurelcode.git
cd nurelcode
wsl.exe --list --verbose
.\install.ps1 -Check
```

The check starts the default distribution and checks Linux prerequisites without installing NurelCode. Look for a **2** in the VERSION column. If the default is Docker Desktop or another distribution, use the exact name you want, such as `.\install.ps1 -Check -Distribution Ubuntu`. For an existing installation, the check looks for the managed Linux launcher and an executable private runtime.

- **No Linux distribution yet?** To install WSL and Ubuntu, run `.\install.ps1 -InstallWSL` in an administrator PowerShell. Restart Windows if prompted. Open Ubuntu and create a regular Linux user. If `wsl.exe` is missing, follow [Microsoft’s installation guide](https://learn.microsoft.com/en-us/windows/wsl/install).
- **Linux won’t start?** Run `wsl.exe --status` and try `wsl.exe -d Ubuntu`. Check virtualization support, including nested virtualization if Windows itself runs in a VM. See [WSL commands](https://learn.microsoft.com/en-us/windows/wsl/basic-commands).
- **Missing Linux tools?** Inside Ubuntu, run `sudo apt update && sudo apt install git bash procps curl ca-certificates`. Setup offers Linux Node.js 22 through nvm if needed. If you supply Node.js yourself, include Linux npm.
- **Linked Windows checkout?** Use a regular clone with a local `main` branch. Linked worktrees and redirected Git metadata are refused. A source archive without Git metadata needs GitHub access inside Linux.

## Install and launch

Return to a regular PowerShell in the checkout. Substitute your distribution name for Ubuntu.

```powershell
.\install.ps1 -Distribution Ubuntu
.\install.ps1 -Verify -Distribution Ubuntu
wsl.exe --distribution Ubuntu --cd ~
```

Setup clones the committed local `main` into `~/nurelcode`, installs the runtime and asks about your model server. Choose a model endpoint reachable from Linux. Updates need Git access from Linux. Setup leaves an existing destination alone. Inspect any unexpected file, link or folder at that path. To resume an interrupted install in a trusted checkout, run `cd ~/nurelcode && ./install` in Linux.

**Verify** runs the installed Linux launcher with a temporary home and an empty registry. It checks the installed release and pinned runtime without using your credentials, sessions or cached version. Look for `Verified Linux launcher and private runtime`. A missing, unreadable or mismatched runtime fails verification. You can repeat this command after an update. Check your model connection separately with `nurelcode doctor`.

In Linux, replace `~/projects/my-app` with your trusted project folder and verify the host and model connection.

```sh
cd ~/projects/my-app
nurelcode machine show
nurelcode doctor
nurelcode
```

Keep projects in your [Linux home directory](https://learn.microsoft.com/en-us/windows/wsl/filesystems) for faster Git, builds and file watching. NurelCode warns when it detects a mounted Windows drive such as `/mnt/c`.

## Open Windows apps from WSL

Keep the team, Git worktrees and automated tests inside WSL 2. From a local WSL terminal, open `/desktop` in NurelCode to check available tools, open the project folder, launch Godot or Blender, or find a running preview. Desktop launches are user actions. Only open trusted projects, since Godot projects can run code.

| From your WSL project | Result |
| --- | --- |
| `nurelcode desktop show` | Check paths, editor discovery, Windows integration, browser tools, graphics and audio |
| `nurelcode desktop folder` | Open the current directory in Explorer |
| `nurelcode desktop browser http://localhost:5173` | Open a local development server in the default browser |
| `nurelcode desktop godot game` | Edit the project in `game/project.godot` |
| `nurelcode desktop play game` | Run that game |
| `nurelcode desktop blender "art/My Scene.blend"` | Open the existing scene with automatic script execution disabled |

Run these commands from the project directory. Use Linux paths inside the project. NurelCode resolves symlinks and translates paths with `wslpath`. In the app the base folder is the open project. Avoid editing the same scene in two editors at once.

**Previews.** Press **o** on a service in `/services`. Use **g** in `/screens` for Gallery and **Ctrl+G** in `/files` for uploads and downloads. These use [Windows localhost forwarding](https://learn.microsoft.com/en-us/windows/wsl/networking). Keep private preview links to yourself. If Windows interoperability is disabled, copy the local URL into a browser or use a Linux browser under [WSLg](https://learn.microsoft.com/en-us/windows/wsl/tutorials/gui-apps).

**Clipboard and voice.** Local copies can reach the Windows clipboard. Choose **Paste Windows image** in `/desktop` to attach a screenshot up to 16 MB to the current draft. This reads the image only on request. For browser dictation, use `/voice` and choose a Windows microphone. Hands-free `/talk` uses the WSLg PulseAudio input and output with a compatible Connect provider. In `/voice`, choose **Set up Windows audio**, or run `.\install.ps1 -SetupAudio` in PowerShell. The check opens in the selected WSL distribution. It offers the missing PulseAudio tools on Ubuntu/Debian, Fedora and Arch and asks before using sudo. It checks input and playback without recording. If WSLg audio is absent, run `wsl --update` and check Windows microphone permissions. FFmpeg with PulseAudio support adds noise filtering. No desktop check starts a microphone recording.

**Editors.** Auto mode looks for Windows installations in standard Program Files and local Programs folders, then tries the Linux editor with a display. Portable applications can be selected explicitly. For example, before starting NurelCode in Ubuntu, set these variables to match your installation.

```sh
export NURELCODE_WINDOWS_GODOT='/mnt/c/Tools/Godot/Godot.exe'
export NURELCODE_WINDOWS_BLENDER='/mnt/c/Program Files/Blender Foundation/Blender 5.2/blender.exe'
```

Use `NURELCODE_DESKTOP=linux` to keep desktop integration on Linux, or `NURELCODE_DESKTOP=windows` to require Windows editors. Use `auto` to restore normal routing. The Windows helpers expect the standard C drive mount and Windows PowerShell. Desktop integration is local to WSL, and stays out of SSH sessions. Opening a Windows editor does not install the Linux plugins used for automated checks. Check `/plugins` for this distribution and architecture. The managed Linux Godot and Blender downloads currently require x86-64.

## Check graphics and render a frame

Run `nurelcode desktop gpu` to test Blender in each available environment, one at a time. Each attempt uses a 64×64 factory scene and can take up to five minutes on a cold driver. NurelCode checks the PNG and records the selected Cycles backend and render time. It prefers a successful GPU configuration, then the shorter trial within that group. The tiny scene is a compatibility check. Your project's performance can differ.

Run `nurelcode desktop render "art/My Scene.blend"` to save the current frame in a new `nurel-render-*` folder. A matching result can be reused for 24 hours. Without a matching check Cycles uses CPU. Other scene engines keep their own rendering settings. Rerun the check after driver changes. This selection applies only to desktop renders. Game tests and automated Blender jobs continue using their Linux plugins.

## When WSL 2 is unavailable

[Parallels on Apple silicon](https://kb.parallels.com/en/129497) cannot run WSL 2 inside Windows. Run NurelCode directly on the Mac, or connect from Windows Terminal to a trusted Linux or macOS host that already has NurelCode and your project. For example, with an SSH alias named `studio`, run `ssh studio`. In that remote shell, change to the project folder and run `nurelcode`. The files and runtime stay on the remote host.

## Browsers and phones

Open the local preview URL in your Windows browser. A working localhost preview does not establish that a phone can reach WSL. With default [WSL networking](https://learn.microsoft.com/en-us/windows/wsl/networking), a Linux address can be private to the VM. In [`/phone`](../mobile/README.md), select a trusted private Wi-Fi, Ethernet or ZeroTier adapter. NurelCode checks active Windows adapters and uses a matching Linux interface directly when available. With NAT it opens a temporary, subnet-limited Windows listener and verifies forwarding to the pairing page on WSL localhost. This requires PowerShell and WSL localhost forwarding. No persistent firewall or port-forwarding rule is created. LAN traffic uses HTTP. Use a trusted network and keep the runtime port private. Closing the link stops the listener.
