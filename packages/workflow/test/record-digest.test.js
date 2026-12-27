import { test } from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { recordDigest } from "../src/record-digest.js"
import { reviewIdentity, timedOutVerdict } from "../src/team-review-record.js"

// The fixture fixes the original field order with synthetic endpoints.
const historic = JSON.parse(await readFile(new URL("./fixtures/record-digest-v1.json", import.meta.url), "utf8"))

test("record digests preserve the stored task, reviewer, input and verdict identities", () => {
  for (const vector of historic.vectors) assert.equal(recordDigest(vector.value), vector.digest, vector.label)
})

test("historical review identities and voided verdict receipts retain their original bytes", () => {
  for (const item of historic.reviews) {
    assert.equal(reviewIdentity(item.review), item.review.identityHash)
    assert.equal(timedOutVerdict(item.verdict, item.verdict.createdAt + 1).digest,
      historic.vectors.find((vector) => vector.label === `${item.verdict.approved ? "approved" : "rejected"} verdict receipt`).digest)
  }
})
