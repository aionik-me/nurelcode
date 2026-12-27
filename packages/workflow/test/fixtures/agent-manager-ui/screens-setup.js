import { createHash } from "node:crypto"
import { appendFile, mkdir, readFile, realpath, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { trustTesting } from "../../../src/test-tiers.js"
import { teamStore } from "../../../src/team-store.js"
import { testBrowser } from "../browser.js"
import { createReviewAdmissions } from "../../../src/team-review-admission.js"
import { createReviewWorktree } from "../../../src/team-review-worktree.js"
import { viewCandidate } from "../../../src/team-review-view.js"
import { commitTask, createTaskWorktree, prepareTaskCandidate, runGit } from "../../../src/team-worktree.js"
import { workflowRoster } from "../../../src/status.js"
import { snapshot } from "../team-snapshot.js"
import { teamRegistry } from "../team-registry.js"
import { REPOSITORY_CONFIG } from "../repository-config.js"

// The screenshots gallery check: one team task of main's seeded chat under review by code-review
// (real store, git worktree and review admission; no broker, model or endpoint), and the browser
// the Linux check has for the app view, which main's view call uses (NURELCODE_BROWSER). The reviewer
// has already looked at the candidate: NurelCode served it from the review checkout with the
// project's serve command (a tiny app server) and recorded the shot with that review.
const [root, session] = process.argv.slice(2)
const directory = await realpath(path.join(root, "project"))
const browser = await testBrowser()
if (!browser) throw new Error(process.platform === "linux" ? "Install Chrome or Chromium, or set NURELCODE_BROWSER to a headless browser, to run the screenshots gallery check"
  : "The screenshots gallery check picks a browser only on Linux: run it there, or set NURELCODE_BROWSER to a headless browser (chrome-headless-shell) to run it here")
const store = await teamStore(directory)
const coordinator = { sessionID: session, directory }
const git = async (args) => (await runGit(directory, args)).toString().trim()
await git(["init", "-q"])
await appendFile(path.join(directory, ".git", "config"), REPOSITORY_CONFIG)
await mkdir(path.join(directory, "src/api"), { recursive: true })
await writeFile(path.join(directory, "src/api/app.js"), "base\n")
await git(["add", "src/api/app.js"])
await git(["commit", "-qm", "base"])
const [baseCommit, baseTree] = (await git(["rev-parse", "HEAD", "HEAD^{tree}"])).split("\n")
await store.registerCoordinator(coordinator)
const registry = teamRegistry()
const admissions = createReviewAdmissions({ store, readRegistry: async () => registry })
const created = await store.createTask({ coordinator, snapshot: snapshot("frontend"), title: "SG-LOGIN render the login page", prompt: "Screens gallery fixture", baseCommit, baseTree })
await createTaskWorktree(directory, created)
await store.bindSession(created.id, { revision: created.revision, sessionID: "ses_sg_frontend" })
const step = async (change) => store.transition(created.id, { revision: (await store.task(created.id)).revision, ...change })
await step({ state: "running", phase: "executing" })
const running = await store.task(created.id)
await writeFile(path.join(running.worktree, "src/api", "login.js"), "export const login = 1\n")
await writeFile(path.join(running.worktree, "src/api", "index.html"), "<!doctype html><title>SG-REVIEW candidate page</title><style>html,body{margin:0;height:100%;background:#00ff00}</style><h1>Login</h1>")
await commitTask(directory, running, "feat: login page")
await step({ state: "waiting-review", candidate: await prepareTaskCandidate(directory, running) })
const review = await admissions.request(coordinator, { taskID: created.id, reviewer: "code-review" })
await createReviewWorktree(directory, review)
await step({ state: "reviewing" })
const serve = `'${process.execPath}' '${fileURLToPath(new URL("../review-app-server.cjs", import.meta.url))}' src/api/index.html`
const settings = JSON.stringify({ serve })
await writeFile(path.join(directory, ".nurel", "testing.json"), settings)
// Only the fixture's own server, in its private state directory.
const env = { ...process.env, XDG_STATE_HOME: path.join(root, "state"), NURELCODE_BROWSER: browser }
await trustTesting(directory, createHash("sha256").update(settings).digest("hex"), env)
await store.registerReviewer({ sessionID: "ses_sg_reviewer", directory: review.directory, agent: "code-review" })
const reviewed = await viewCandidate({ store, env, registry: path.join(root, "registry.json"), review, args: { question: "Is the candidate's login page shown?", wait_ms: 0 },
  context: { sessionID: "ses_sg_reviewer" }, deadlineAt: Date.now() + 120000 })
await writeFile(path.join(root, "screens-state.json"), JSON.stringify({ task: created.id, title: "SG-LOGIN render the login page", review: review.id, round: review.round, browser,
  reviewShot: reviewed.shot, candidate: review.candidate.commit, serve }))

// The coder is registered, as a launch's roster lists it: the UI shows the registry's agents.
const registryFile = path.join(root, "registry.json")
const saved = JSON.parse(await readFile(registryFile, "utf8"))
saved.specialists.frontend = { kind: "agent", role: "coder", enabled: true, model: saved.main, description: "Fixture coder", profile: "UI fixture" }
await writeFile(registryFile, JSON.stringify(saved))
const uiFile = path.join(root, "tui.json")
const ui = JSON.parse(await readFile(uiFile, "utf8"))
ui.plugin.find(([url]) => url.endsWith("/tui.jsx"))[1].roster.specialists = workflowRoster(saved).specialists
await writeFile(uiFile, JSON.stringify(ui))
