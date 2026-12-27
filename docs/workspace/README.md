# Choosing a workspace before opening a session

**Implementation status, December 17, 2026.** The local launch chooser on dev implements the first selection step of this design. The original behavior remains in beta.191.

For a plain launch, -c or a local host attach without an explicit target, NurelCode asks when discovery would open a parent. Enter 1 for the current folder or 2 for the parent and press Enter. Escape cancels before host attachment. A local host attach --new uses the selected project, even when the newest chat on the machine is elsewhere. The remote --new command without a directory keeps its existing remote behavior. Use --dir DIR there to specify a project.

The chooser checks the canonical directories, project marker, Git directory, branch and commit again before accepting the answer. An ambiguous plain launch without a terminal needs --workspace. Explicit targets, ordinary project commands and scripted runtime arguments keep their own launch rules. A session ID with a conflicting explicit existing directory is refused on host attachment.

A child chat has its own working directory and project settings. Shell commands there can reach the parent and Git still sees the enclosing repository. For independent team work choose a directory outside that checkout. Cross-host reservations for overlapping writers, continuous enforcement across plugins and tools, and a persistent child-scope indicator remain design work. No project state is migrated by the chooser.

## Original failure

Starting in an empty folder under a previous project can reconnect to the previous project's host. A new conversation can then use the parent's files, goals, permissions and team. Two independent decisions cause this.

1. [Project discovery](../../packages/workflow/src/project-root.js) walks up the real path, stopping at the first directory with a .nurel folder or Git marker. It stops before reaching the user's home or filesystem root from below. [The CLI](../../packages/workflow/src/cli.js) resolves this before ordinary terminal attachment. A marker gives no evidence that the user wanted to work on every descendant.
2. [Host attachment](../../packages/workflow/src/host.js) can resume the last chat on screen. Even `host attach --new` without a directory uses the most recent session's directory across the machine. An explicit directory avoids that fallback. A request to resume an agent follows its saved parent chain to the main chat.

A child can have its own chat state while Git still discovers the parent. [Git initialization](../../packages/workflow/src/git-init.js) refuses to initialize a repository inside an existing one. [Team worktrees](../../packages/workflow/src/team-worktree.js) require a canonical checkout root. Neither guard stops a normal shell in a subdirectory from finding its parent Git repository.

## Recommended interaction

Resolve the workspace **before** starting a host, restoring drafts, opening tools, starting agents or creating project state. When a parent would be selected, show both canonical paths and the Git owner. Show the number of running parent tasks if it is known. Opening the chooser must not wake them.

```text
Where do you want to work?

You opened     ~/Projects/demo
Git checkout   ~/Projects
Parent project ~/Projects

  Use this folder for a separate chat
    Git belongs to the parent. Team edits are unavailable here.
  Open the parent project
    Use its repository, team and project settings.
  Cancel

Enter confirms a selection    Esc leaves everything running as it was
```

Require a deliberate selection before accepting Enter. Keep the launch intent when the user chooses a folder. New chat always gets a fresh draft. Continue shows or restores a session from the selected root only. Show a persistent scope indicator for a child chat. Before launching an agent or making Git changes there, offer a separate project outside the checkout or a return to the parent. Never silently widen the scope. A chat-only option needs enforcement across shell, file, plugin and background tools before it can be advertised as isolated.

| Situation | Proposed behavior |
|---|---|
| Already at the selected project root | Open directly. No picker on every launch. |
| Parent marker, no enclosing Git | Offer a fresh child workspace or parent. Defer Git initialization to its own approval. |
| Parent checkout, even if the child is empty, ignored or untracked | Offer child chat or parent project. For independent team work suggest a sibling outside the checkout. |
| Previously created child marker under parent Git | Respect the child chat root. Display the Git owner and enforce the same limits. |
| Independent nested repository | Stop discovery at the inner checkout. Detect overlapping writes by parent agents. |
| Initialized submodule | Use its checkout. A change to the parent gitlink is a separate parent operation. |
| Linked worktree | Keep the worktree as the workspace. Track its own HEAD and index plus the shared Git directory. |
| Path inside a managed coder or review worktree | Offer read-only inspection or return to the owner. Do not create a second writable coordinator there. |
| Explicit workspace, saved session or remote picker selection | Honor the explicit target. Reject conflicting targets. Resume agent IDs through their owner, never by recency. Resolve on the machine actually hosting the session. |
| Non-interactive fresh launch with ambiguous scope | Return the two paths and require an explicit target. Keep existing read-only project commands and automation with explicit targets non-interactive. |
| Missing, unreadable, broken or moved metadata | Stop before writes and explain the failed check. Retry discovery after repair. |

Do not move files, delete markers, create nested repositories, migrate goals, stop parent agents or reset Git to fix a launch choice. If a remembered preference is added later, store it outside the checkout and bind it to the exact canonical folder and checkout identity. Never inherit it into descendants.

## Preventing races

Bind the selected root, host and session together. Recheck the canonical directory identity, Git top level, worktree Git directory, shared Git directory, HEAD or unborn state and expected task base at the relevant operation. Resolve symlinks and Git files. Ordinary changes by the owning task should advance its expected base through the existing integration protocol. An unexpected change requires a new decision before writing.

Coordinate overlapping parent and child writers across hosts on the same machine. An idle parent host is harmless. A new overlapping task must respect an existing writer's reservation throughout admission and publication. A per-workspace lock keyed solely by directory cannot provide that property. Keep the existing worktree checks and guard branch updates with the expected old object ID. Do not treat a successful preflight as a lock.

## What was checked

[Workspace.tla](Workspace.tla) models eight directory layouts, six launch intents and two initial parent activity states. One concurrent parent writer and one checkout change can intervene between decisions. The verified policy checked 96 initial states, 2,619 generated states and 1,342 distinct states, with no states left, at depth 10. TLC checked scope, agent ownership, Git initialization consent, stale actions, deadlocks and eventual progress under weak fairness. Progress assumes a choice eventually receives an answer or cancellation.

| Alternative | Counterexample found by TLC |
|---|---|
| inherit | Open under a parent marker → resolve parent → attach without choosing it. |
| lastSession | Ask for a new session → resolve the last unrelated directory → attach there. |
| promptOnly | Choose the child → checkout changes → attach with the stale decision. |
| checkOnce | Admit a child agent → overlapping parent writer starts while that agent is working. |

The first two represent the original selection rules. The last two test incomplete designs. The model assumes a validated saved session owner and represents checkout identity changes with one flag. It abstracts Git commands, the actual permissions layer, draft contents, file conflicts, host failures and remote transport. It does not verify the running application. A release would still need terminal and SSH tests for Escape, invalid selections, concurrency, contradictory flags, stale locks, host restarts and parent tasks continuing through child cancellation.

[discovery.mjs](discovery.mjs) runs the current discovery, Git preflight and worktree guard against disposable real repositories. It verifies the parent-marker case, an empty untracked child, canonical aliases, a child marker with parent Git, independent nested repositories, initialized submodules, linked worktrees and a checkout appearing between two lookups. It checks that refused team operations leave the test parent's HEAD and staging area unchanged. It does not connect to a real user session.

## Reproduce

Run from this directory with Node 22+, Git and a local Java runtime. The model was checked using Java 21 and [TLA+ tools 1.8.0](https://github.com/tlaplus/tlaplus/releases/tag/v1.8.0). Java and TLC are only used for the model check.

```sh
node discovery.mjs
node check.mjs /absolute/path/to/tla2tools.jar
```

The checker requires the verified policy to pass and all four negative controls to fail on their intended property. Set JAVA to the full Java executable path if needed.
