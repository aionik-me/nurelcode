# Installation and updates

## Launch

On Windows, [check WSL 2 from PowerShell](windows.md) and run NurelCode inside Linux.

On macOS or Linux, run from the checkout:

```sh
./install
```

The installer offers to install Node.js 22 with nvm when it is missing, installs the
tested runtime privately, creates the `nurelcode` command, preserves existing
settings, and checks the model servers. No model server is assumed: in a terminal
it asks for the main model's server (for example `http://HOST:PORT/v1` for
llama.cpp, SGLang or vLLM, or `http://127.0.0.1:11434/v1` for Ollama), lists the
models it serves to pick main from, and offers to add servers for agents. Press
Enter to skip; the first `nurelcode` launch then asks in its UI. For a nurel
gateway, setup (like `nurelcode connect URL`) then asks how many coders (each writes
code in its own git worktree) and how many code reviewers (each reads a coder's change
before it merges), counting the agents you already have, and shows the council it
sets up: advisors who deliberate on decisions when you or main ask with `/council`,
on models the coders and code reviewers do not use; they review no code. Setup ends
with your team as Mission control shows it. When the command's folder is not yet on
your PATH, it offers a shell where `nurelcode` works right away.
Then:

```sh
nurelcode help
nurelcode agent -h
nurelcode agent update -h
nurelcode agent remove -h
nurelcode agents
nurelcode effort show
cd /path/to/your/project
nurelcode
```

`nurelcode` focuses on the folder you launch from and shares this checkout's
registry. `./setup.sh --help` lists offline checks, custom install paths, and
model-server options. `--main-url URL` sets the main endpoint without asking and
discovers its model; add `--main-model ID` to choose explicitly and
`--main-key-env NAME` for a server that wants a key (save the key with
`nurelcode key set NAME`). Without a terminal or a URL, setup adds no server and
says how to add one: `nurelcode endpoint add URL --main`. Re-running without
overrides preserves settings and resumes checks. It does not install model
weights or start servers.
Use `--skip-probe` to install the shortcut while model servers are offline.
Setup also offers a short command once, `ncode` unless that name is taken on your
machine; `nurelcode shortcut add NAME` changes it later.
`nurelcode --allow-all` (or `NURELCODE_ALLOW_ALL=1` for scripts) lets main work
without permission prompts for that launch only; coders, reviewers and the council
keep their limits. See [Allow-all](../../packages/workflow/README.md#allow-all-main-without-permission-prompts).
Every command supports `-h` or `--help` with its options and examples; for
example, `nurelcode agent add -h`. `nurelcode help agent update` also works.

For parallel builds, sign off a plan with separate tasks, paths and dependencies.
With free capacity, Main can pick up independent work while another task is under
review. A pending permission or a conflicting file keeps that work on hold.

Connect supplies role defaults. Use `nurelcode effort show` to inspect the available
levels. If an old project pins high effort, `nurelcode effort reset code-review`
restores automatic selection for future reviews.

`/effort` in the TUI selects thinking effort for the main model or an individual
specialist; changes apply on the next request without restarting. GLM-5.3 supports
`low`, `high`, and `max` (model default). `nurelcode effort verify main` checks the
server template without inference. Changing GLM effort can invalidate its cached
prompt prefix; see the [effort guide](../../packages/workflow/README.md#thinking-effort).

Add another inference destination or select an agent:

```sh
nurelcode agent add reviewer --url http://HOST:11434 \
  --provider-kind ollama --model qwen3.8:27b-mlx --reasoning
nurelcode agent select reviewer
nurelcode agent select nurel
nurelcode agent update reviewer --model-id YOUR_NEW_MODEL:TAG
nurelcode agent remove reviewer
nurelcode benchmark code-review -h
nurelcode slots configure --agent code-review
nurelcode slots configure -h
```

Native specialists are read-only. Vision, text, and image specialists are callable
tools; select `nurel` to coordinate them. Reusable agent files are supported with
`agent add NAME --path FILE`. See the [agent setup guide](../../packages/workflow/README.md#machine-setup-and-the-nurelcode-command)
and the [GPU and distributed-agent plan](../../packages/workflow/DISTRIBUTED.md).

With two fixed GLM slots, `slots configure` assigns main inference to slot 0 and
review to slot 1, retains each slot's context limit, and enables background native
delegation. Ask nurel to start a background review, continue independent work,
then collect the findings. `/workflow` shows slots and agent activity. Restart
after configuration changes; other clients still share the same server capacity.

For manual setup instead of the installer, initialize the local registry and add
your main model's server from the checkout:

```sh
node packages/workflow/src/cli.js init
node packages/workflow/src/cli.js endpoint add http://HOST:PORT/v1 --main
node packages/workflow/src/cli.js doctor --probe
node packages/workflow/src/cli.js run
```

`endpoint add` asks the server which models it serves and adds them; a server
listing several needs `--model ID` to choose main. Existing `.nurel/workflow.json`
settings stay local and are excluded from Git. Specialist activation and model
credentials are also local.

To work in another project with this checkout's registry:

```sh
node /absolute/path/to/nurelcode/packages/workflow/src/cli.js \
  --registry /absolute/path/to/nurelcode/.nurel/workflow.json \
  --workspace /absolute/path/to/project run
```

For specialist setup, context limits, privacy settings, and UI
status, read [packages/workflow/README.md](../../packages/workflow/README.md).

## Switch installations or uninstall

For a fresh install, use `./install`. If you already use NurelCode, run
`nurelcode update --check`. Install beta.238 on the original repository before
the public switch. Once the public release is available, `nurelcode update`
or `/update` offers a one-time switch for managed launchers. Finish active
work first, then exit and reopen with `nurelcode`. The command name stays the
same. Later updates use the normal fast-forward path.

If you missed beta.238 and Git reports unrelated histories, keep your existing
checkout and use `./install` in a fresh clone. Keep a copy of your model registry
before switching. Never rebase the old checkout onto the public repository.

For an existing install on an older release history that supports migration,
finish active sessions and stop any project hosts before switching. Run these commands
in a shell on the machine where NurelCode is installed.

```sh
nurelcode migrate --check
nurelcode migrate
nurelcode update --check
```

The preview lists the launchers on your PATH and in the default bin directories.
Migration requires Git access to the release repository and may need npm access for
the pinned runtime. It checks the tagged release in a new folder under
`~/.local/share/nurelcode/installs`, copies the default model registry, verifies
the CLI and then switches the launchers. Custom registry paths and external
runtimes stay in use. Project data, user settings, saved keys and sessions stay
where they are. Keep the original checkout if you need its files or local edits.
Running `./install` there restores its launcher. Changes to separate registries
after migration are independent.

To remove the managed commands, run `nurelcode uninstall --check` to preview and
`nurelcode uninstall` to confirm. This keeps source files, the runtime, shell PATH
settings, credentials and project data. It does not stop running services.
For noninteractive use, both commands accept `--yes`.

## Updating

For an archive installation on a host without GitHub access, use the
[self-contained SSH updater](../ssh-updates.md) from your Mac.

`nurelcode update` (or `/update` in the app) updates NurelCode in place: it fast-forwards the
checkout to the newest release on origin's `main` (its `nurelcode-vX.Y.Z` tag, never the untagged
commits past it; `--to TAG` names another), brings the private runtime to the version the release pins and
refreshes the `nurelcode` command, with no questions; in the app it then offers to restart on the
same session. `nurelcode update --check` shows available releases and counts commits awaiting release. It refuses
local changes, another branch than `main` or a diverged `main`, saying what to do, and a failed
step leaves the checkout as it was. See
[Updating NurelCode](../../packages/workflow/README.md#updating-nurelcode).

## Animated game assets

See [Reusing animation across game assets](asset-motion.md) for local clip discovery, matching rigs and testing movement in a running scene.

## Project cleanup

[Preview a project reset, clear local data and verify Connect deletion](project-clear.md).
