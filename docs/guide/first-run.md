# Your first mission

[Install NurelCode](../../README.md#get-started) · [Configure a model](../../packages/workflow/README.md#start-with-your-main-model-server) · [Command reference](../../packages/workflow/README.md)

## Start small

Use a Git project you can change safely. Run `git status --short` and set aside unrelated work. Launch `nurelcode` in the project root. Choose a tool-capable Main model when prompted. A single model is enough for this exercise.

Ask Main to find an existing test you can run locally.

> Find a small behavior with a fast test. Tell me which command runs it and which assertion proves it works. Wait before changing files.

Check the proposed command and working directory. If either is unfamiliar, ask what the command reads, writes and contacts before approving it.

## Make the outcome observable

In a project with a draft editor, try the following goal. Substitute a behavior that exists in your project. Setting a new goal archives the previous one.

```text
/goal Restore an unsent draft after reload. Keep drafts separate between projects.
```

Open `/goal` to confirm the criteria. Ask Main to demonstrate the failure, make the smallest fix, then repeat the same checks.

| Check | Evidence to ask for |
| --- | --- |
| Type a draft and reload | The same text appears after reload |
| Switch to another project | The editor starts without the first project's text |
| Return and send | One message appears and the saved draft clears |

Read the diff in your checkout and inspect the test output. A screenshot can establish layout. An interaction test can establish what the button actually does. For critical visuals, [ask Main to require specific views in a task review](visual-review.md).

## Add a second pair of eyes

Open `/agents` to assign a coder and a reviewer. Check `nurelcode team show` from a shell in the project. Confirm that the intended models and capacity are available. For independent assignments, enable a second coder and start `/swarm`. Use `/mission` to follow the handoff and inspect the integrated result against the same criteria.

For longer work, first verify a short run. Keep the host awake, choose a budget in `/relentless` and review the pause conditions. [Host and overnight instructions](../../packages/workflow/README.md#continue-a-goal-with-relentless)

## Quick fixes

| Symptom | What to check |
| --- | --- |
| The shell cannot find NurelCode | Open a fresh shell. Run `./setup.sh` in the checkout to check the launcher. |
| Main has no model | Use `/connect` for Nurel Connect or `/endpoint` for a model server. Check the server and its advertised models. |
| An agent is waiting | Inspect its card in `/mission`. Check capacity, review status and permission prompts before retrying. |
| A command requests another directory | Check the exact path. Reject unrelated access and ask Main to use the project workspace. |
| A phone cannot open the link | Confirm both devices can reach the selected network, then request a fresh QR with `/phone`. [Pairing help](../mobile/README.md) |
| Updates refuse to apply | Run `nurelcode update --check`. Check the install checkout's branch, remote and local edits before changing anything. |

For help with any command, start with `nurelcode help` or use a subcommand such as `nurelcode agent -h`. Remove credentials, machine names, local paths and session data before sharing diagnostics.
