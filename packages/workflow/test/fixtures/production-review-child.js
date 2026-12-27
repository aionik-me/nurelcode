import { runProductionReview } from "../../src/production-review.js"

// One process of the advisory review's two-process claim check (test/production-view.test.js): on the
// parent's go it runs the review asked for on a step, with a stand-in reviewer that tells the parent
// each session it creates and each prompt it gets, and answers after a pause.
const [workspace, registry, id] = process.argv.slice(2)
const client = { session: {
  async create() { process.send({ created: process.pid }); return { data: { id: `ses_review_${process.pid}` } } },
  async prompt() {
    process.send({ prompted: process.pid })
    await new Promise((resolve) => setTimeout(resolve, 200))
    return { data: { parts: [{ type: "text", text: `Reviewed in ${process.pid}.\nVERDICT: approve` }] } }
  },
} }
process.once("message", async () => {
  const result = await runProductionReview({ workspace, registry, client }, id)
  process.send({ done: process.pid, claimed: Boolean(result) }, () => process.disconnect())
})
process.send({ ready: true })
