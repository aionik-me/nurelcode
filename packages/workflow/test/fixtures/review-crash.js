import { createReviewRunner } from "../../src/team-review-runner.js"
import { bindReviewInput } from "../../src/team-review-input.js"
import { reviewTask } from "./review-task.js"

// The parent kills only this disposable test process after native input binding.
const setup = await reviewTask({ after() {} }, { reviewTimeoutMs: Number(process.argv[2]),
  ...(process.argv[3] && process.argv[3] !== "default" ? { taskTimeoutMs: Number(process.argv[3]) } : {}) })
const sessions = []
const client = { session: {
  async list() { return { data: sessions } },
  async get(request) { return { data: sessions.find((session) => session.id === request.path.id) } },
  async status() { return { data: {} } },
  async create(request) {
    const session = { id: "ses_review", directory: request.query.directory, ...request.body }
    sessions.push(session)
    return { data: session }
  },
  async prompt(request) {
    const output = { message: { id: "msg_review", role: "user", sessionID: request.path.id, model: request.body.model, system: request.body.system }, parts: request.body.parts }
    await bindReviewInput({ store: setup.store, reviewRunner: runner.execution, directory: request.query.directory },
      { sessionID: request.path.id, agent: request.body.agent, model: request.body.model }, output)
    const report = await runner.execution.inspect(setup.review.id)
    if (process.argv[4] === "carried-stop") await runner.execution.markStop({ reviewID: setup.review.id, token: report.record.token },
      { status: "unconfirmed", detail: "Original owner could not confirm a previous stop" })
    process.send({ workspace: setup.workspace, reviewID: setup.review.id, sessions, deadlineAt: report.input.deadlineAt })
    return new Promise(() => {})
  },
} }
const runner = createReviewRunner({ store: setup.store, client, readRegistry: async () => setup.registry })
await runner.request(setup.coordinator, { taskID: setup.task.id, reviewer: "code-review" })
