# Developing nurelcode

`main` is the default and released branch; develop on `dev` (branch features off it) and follow
[AGENTS.md](AGENTS.md) for code style and conventional commit messages. Describe the resulting
behavior and relevant validation in pull requests to `aionik-me/nurelcode`.

Run the checks from `packages/workflow`:

```sh
npm test
npm run typecheck
bun run check:ui
```

There is no CI. Enable the tracked hooks once per clone with `git config core.hooksPath .githooks`:
a push to `main` then runs typecheck and `test:affected` first. A release runs the whole gate with
`npm run release-check` (also from the repository root): the package versions, `sh -n` on the
shell scripts, typecheck, the suite with `NURELCODE_REQUIRE_RUNTIME=1`, `check:ui`, the terminal
checks below and the Docker checks, ending with a table of each step's result and duration. A
missing Docker, or a browser for the screens gallery, fails it unless `--allow-missing docker` or
`--allow-missing browser` says so. `npm run release -- X.Y.Z` then tags `nurelcode-vX.Y.Z`, only on
`main`, with both package versions at X.Y.Z and the gate passed on that exact commit; it never pushes.

### Publishing an authorized release

Run these commands in a separate release worktree after tagging the tested
commit. Substitute the release version. The tag is the source for both
branches so the installed checkout can stay on its current version.

```sh
set -eu
tag=nurelcode-vX.Y.Z
git fetch origin main dev
release=$(git rev-parse "refs/tags/$tag^{commit}")
git merge-base --is-ancestor origin/main "$release"
git merge-base --is-ancestor origin/dev "$release"
git merge-base --is-ancestor dev "$release"
git push --atomic origin "${release}:refs/heads/main" "${release}:refs/heads/dev" "refs/tags/$tag"
git fetch origin main dev
test "$(git rev-parse origin/main)" = "$release"
git merge-base --is-ancestor "$release" origin/dev
git ls-remote origin "refs/tags/$tag" "refs/tags/$tag^{}"
```

Verify the remote tag resolves to the same commit. In the development
worktree, run `git merge --ff-only origin/dev`. If a branch has diverged,
preserve the newer work and reconcile it before publishing. Never force
a branch backwards to match a release.

`npm run typecheck` parses every source file and links each module's static imports and exports
without running any (test/typecheck.js): an import of a name a module does not export fails it.

`npm test` runs runtime-backed tests with the private runtime (this checkout's, or the main
checkout's for a worktree; `NURELCODE_TEST_OPENCODE` names another, empty for none) and says in one
line whether they run. `NURELCODE_REQUIRE_RUNTIME=1` fails a run without the runtime, with one off
the pin, or with a test skipped for want of it. Each run has its own temporary and XDG folders, so
tests never write into your NurelCode state; a run that leaves `nurel*` temporary folders or
processes behind fails, naming them (remove a test's folders with `removeLast`,
test/fixtures/remove-last.js).

`npm test` runs test files in parallel on a third of the cores (`npm test --
--test-concurrency=N` changes that). `npm run test:affected -- dev` runs only the test
files that reach a file changed since `dev` (test/affected.js): through imports, the files they
name, and what the Python terminal drivers start, so every UI change runs the image paste check. A
plugin the launch configuration names is reached only by tests that can load it: those that start
the runtime, and those that import a module by a computed path. A changed file under `src/` that
no test reaches fails the run, unless test/untested.txt lists it with the reason.

Real-browser tests select a browser by themselves only on Linux, including when a test file is run
directly. On macOS they skip even if a cached headless shell is available, because headless
processes can still disturb the desktop, unless `NURELCODE_BROWSER` names a headless browser: that
explicit opt-in works on any platform. `npm run check:browser-docker` runs these checks in Linux
without launching a browser on the host. Discovery-only tests use inert files.

`node test/run.js` and `npm test` load `test/fixtures/lan-guard.js` into every test
process and the node processes tests start: a connection to a private LAN, link-local,
shared or unique local address, or a `.local` name, is refused and named on stderr
("Tests must not reach the LAN"). Tests use local fixture servers; the inference servers
on the LAN log every test request as a refused key. `node --test` alone loads no guard.

On macOS the tests use Apple's git (`/usr/bin/git`): the system checks every start of an
unsigned binary such as Homebrew's git, which can cost 0.3-2 s per start and turns the
suite's Git calls into hours. `NUREL_TEST_GIT=git` tests with the git on `PATH` instead.
A run started through a script (such as the `npm` shim) has every process start checked,
even Apple's; the runner warns when that happens. Start it with
`node "$(command -v npm)" test`, or add your terminal app under System Settings >
Privacy & Security > Developer Tools.

NurelCode uses Node 22+ without installed dependencies. Bun is only needed for the
TUI bundle check (`check:ui`); use the version in the root `packageManager` field.
Changes to `install`, `setup.sh` or `bin/nurelcode` also need `sh -n` on the file.

For terminal UI changes, run the terminal checks that cover them from `packages/workflow`
(`npm run check:tui-NAME`): `agents`, `help`, `details`, `watch`, `paste`, `startup`, `connect`,
`connect-roles`, `onboarding`, `big-session`, `bridge`, `terminal`, `terminal-remote`,
`live-roster`, `services`, `screens-gallery`, `image-refresh`, `plugins` and `sidebar-attach`
(test/tui-agent-manager.js), and `resume` and `team` (test/tui-stress.js). Release-check runs
`paste`, `startup`, `services`, `plugins`, `terminal-remote`, `connect`, `onboarding`, `resume`
and, on Linux, `screens-gallery`. The other checks are `check:provider-switch`,
`check:remote-docker`, `check:remote-resume` and `check:browser-docker`. The terminal checks need
Python 3, POSIX PTY support and the pinned runtime. Set `NURELCODE_TEST_OPENCODE`
to its path if needed.
They use private temporary sessions and fake inference.
The help check covers small and large terminals, scrolling, resize, dismissal,
and keyboard focus after closing the dialog.
The details check covers workflow, long goal summaries and asynchronously loaded
agent details at small and large terminal sizes.
The paste check guards image paste into the chat prompt around every NurelCode view;
`npm test` runs it too wherever the pinned runtime and Python 3 are installed.

Keep credentials, local registries, session data, and generated artifacts out of
Git. Add reusable defaults to `packages/workflow/registry.example.json`: a new setup
takes its agents and settings, never its model servers, which only the user names.

### Preparing a public copy

Check the exact commit you plan to distribute. Run `npm run check:public` in a clean checkout to flag tracked local state, missing entry points, and unexpected files in the starter catalog. The command checks paths and packaging only. Review the source, test data, screenshots, clip contents and metadata separately. Use synthetic examples for prompts, sessions, network addresses and accounts.

For a history review, use a disposable mirror of the intended remote. Inspect every branch, tag and commit identity, including pull request refs. Run a credential scanner with output redaction, such as `gitleaks git --redact --log-opts="--all --full-history" .` in the mirror and `gitleaks dir --redact .` in a clean checkout. Inspect discussion threads, release attachments and any published logs separately. Keep scanner output outside the tree.

Deleting files in a new commit leaves earlier copies in history. If the history contains material that cannot be shared, prepare a separate repository from an approved source snapshot. Keep the existing update remote intact. Installed clients expect a fast-forward and a matching release tag on main. Test a fresh clone of the proposed public repository before changing any installation instructions.
