- NurelCode lives in `packages/workflow` (Node.js 22+, no external dependencies). `./install` sets up a machine (offering Node.js through nvm), `./setup.sh` runs setup alone, and `bin/nurelcode` starts it from a checkout.
- NurelCode runs on a private, pinned runtime (`opencode-ai@1.19.4` under `.nurel/runtime`). Keep the names that runtime requires, such as its npm package and binary, its `OPENCODE_*` environment variables, its config schema and plugin API, and its own output that the harness matches. Everything users see says NurelCode or "the runtime". Keep `LICENSE` and its MIT notice unchanged.
- `main` is the released branch and the default branch on `origin` (the NurelCode repository). Releases are tagged `nurelcode-vX.Y.Z` on `main`, and the version in `package.json` and `packages/workflow/package.json` matches the release.
- The live checkout is whichever checkout the installed launcher (`~/.local/bin/nurelcode`, or the `--bin-dir` setup was given) runs: the `entry.js` path on its last line names it (`tail -n 1 ~/.local/bin/nurelcode`), and the installed `nurelcode` runs whatever is checked out there. It stays on `main`. Never edit or commit in the live checkout; it only moves when `main` is updated.
- `dev` is the development branch; use it for diffs. Branch feature work off `dev` in a separate worktree, merge it back into `dev` after review, and merge `dev` into `main` only once it is tested.
- Push to `origin` only when asked. For an authorized release, publish `main`, `dev` and the release tag atomically and verify that the released commit is on remote `dev`. See CONTRIBUTING.md.

## Branch Names

Use a short branch name of at most three words, separated by hyphens. Do not use slashes or type prefixes such as `feat/` or `fix/`.

Examples: `session-recovery`, `fix-scroll-state`, `install-rebrand`.

## Commits and PR Titles

Use conventional commit-style messages and PR titles: `type(scope): summary`.

Valid types are `feat`, `fix`, `docs`, `chore`, `refactor`, and `test`. Scopes are optional; use the affected area when helpful, e.g. `workflow`, `tui`, `install`, or `docs`.

Examples: `fix(tui): simplify thinking toggle styling`, `docs: update contributing guide`, `fix(install): offer Node.js through nvm`.

## Style Guide

### General Principles

- Keep things in one function unless composable or reusable
- Do not extract single-use helpers preemptively. Inline the logic at the call site unless the helper is reused, hides a genuinely complex boundary, or has a clear independent name that improves the caller.
- Avoid `try`/`catch` where possible
- Use Node.js built-ins; the workflow package has no external dependencies
- Rely on inference when possible; avoid explicit annotations unless they add clarity
- Prefer functional array methods (flatMap, filter, map) over for loops
- A plugin module exports only its plugin: the runtime calls every exported function of a plugin module as a plugin.

Reduce total variable count by inlining when a value is only used once.

```js
// Good
const journal = JSON.parse(await readFile(path.join(dir, "journal.json"), "utf8"))

// Bad
const journalPath = path.join(dir, "journal.json")
const journal = JSON.parse(await readFile(journalPath, "utf8"))
```

### Destructuring

Avoid unnecessary destructuring. Use dot notation to preserve context.

```js
// Good
obj.a
obj.b

// Bad
const { a, b } = obj
```

### Imports

- Never alias imports. Do not use `import { foo as bar } from "..."` or renamed imports like `resolve as pathResolve`.
- Never use star imports. Do not use `import * as Foo from "..."`.
- Prefer dynamic imports for heavy modules that are only needed in selected code paths, especially in startup-sensitive entrypoints. Destructure dynamic import bindings near the top of the narrowest scope that needs them so they read like normal imports. Keep branch-specific imports inside the branch that needs them to preserve lazy loading.

### Variables

Prefer `const` over `let`. Use ternaries or early returns instead of reassignment.

```js
// Good
const foo = condition ? 1 : 2

// Bad
let foo
if (condition) foo = 1
else foo = 2
```

### Control Flow

Avoid `else` statements. Prefer early returns.

```js
// Good
function foo() {
  if (condition) return 1
  return 2
}

// Bad
function foo() {
  if (condition) return 1
  else return 2
}
```

### Complex Logic

When a function has several validation branches or supporting details, make the main function read as the happy path and move supporting details into small helpers below it.

```js
// Good
export function loadThing(input) {
  const config = requireConfig(input)
  const metadata = readMetadata(input)
  return createThing({ config, metadata })
}

function requireConfig(input) {
  ...
}
```

- Keep helpers close to the code they support, below the main export when that improves readability.
- Do not over-abstract simple expressions into many single-use helpers; extract only when it names a real concept like `requireConfig` or `readMetadata`.
- Add comments for non-obvious constraints and surprising behavior, not for obvious assignments or control flow.

## Testing

- Avoid mocks as much as possible; you shouldn't be using globalThis.\* at all unless it's the only option.
- Test actual implementation, do not duplicate logic into tests
- Run tests from `packages/workflow` (`npm test`); `npm test` at the repository root runs the same suite.
- Registry-editing features need the change-matrix check (`test/agent-changes.test.js`): every manager operation must be refused with a reason or leave a registry that still builds a launch config.
- Image paste into the chat prompt must always work: `--paste` runs in every release check; never prepend keypress/paste listeners that act while their view is hidden or unfocused.

## Type Checking

- Run `npm run typecheck` (or `bun typecheck`) from `packages/workflow`; it checks every source file's syntax.
