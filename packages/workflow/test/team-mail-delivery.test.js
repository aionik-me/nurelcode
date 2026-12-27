import { test } from "node:test"
import assert from "node:assert/strict"
import { sendMail, readInbox } from "../src/team-mail.js"
import { readTeamLog } from "../src/team-log.js"
import { team } from "./fixtures/team-mail.js"

test("internal keyed delivery survives retries without duplicate coordinator mail or timeline entries", async (t) => {
  const { store, coder, coordinator } = await team(t)
  const input = { to: "coordinator", body: "Ended without submitting", intent: "finding" }
  const hooks = { deliveryKey: "a".repeat(64) }
  const sent = await Promise.all(Array.from({ length: 5 }, () => sendMail(store, coder, input, hooks)))
  assert.deepEqual(sent.map(item => item.id), Array(5).fill("000000000001"))
  assert.equal((await readInbox(store, coordinator)).messages.length, 1)
  assert.equal((await readTeamLog(store.directory)).filter(item => item.type === "message").length, 1)
  await assert.rejects(sendMail(store, coder, { ...input, body: "Changed notice" }, hooks), /delivery.*changed|different.*delivery/i)
  assert.equal((await sendMail(store, coder, { to: "coordinator", body: "Ordinary mail" })).id, "000000000002")
})

test("a stale internal notice reserves no mailbox sequence and a damaged receipt fails closed", async (t) => {
  const { store, coder, coordinator } = await team(t)
  const input = { to: "coordinator", body: "Notice", intent: "finding" }
  const hooks = { deliveryKey: "c".repeat(64) }
  assert.equal((await sendMail(store, coder, input, { ...hooks, beforeSend: async () => false })).delivered, false)
  assert.equal((await readInbox(store, coordinator)).messages.length, 0)
  assert.equal((await sendMail(store, coder, input, hooks)).id, "000000000001")
  const box = store.records("mail/coordinator-ses_coord")
  const altered = { ...await box.read("000000000001.json"), body: "Altered saved message" }
  await box.write("000000000001.json", altered)
  await assert.rejects(sendMail(store, coder, input, hooks), /Damaged.*delivery evidence/)
  assert.deepEqual(await box.read("000000000001.json"), altered)
})

test("an interrupted keyed delivery cannot overwrite another message at its reserved sequence", async (t) => {
  const { store, coder, coordinator, task } = await team(t)
  await sendMail(store, coder, { to: "coordinator", body: "Original" })
  const owner = "coordinator-ses_coord"
  const box = store.records(`mail/${owner}`)
  const original = await box.read("000000000001.json")
  const key = "d".repeat(64)
  const record = { ...original, body: "Conflicting reservation", deliveryKey: key }
  await box.write("pending-delivery.json", { version: 1, key, record,
    log: { type: "message", id: `${owner}/${record.id}`, task: task.id, body: record.body } })
  await assert.rejects(sendMail(store, coder, { to: "coordinator", body: "Later" }), /sequence.*occupied/)
  assert.deepEqual(await box.read("000000000001.json"), original)
  assert.equal((await readInbox(store, coordinator)).messages[0].body, "Original")
})

for (const stage of ["planned", "published", "counter", "receipt"]) test(`ordinary mail recovers a ${stage} keyed publication before taking its sequence number`, async (t) => {
  const { store, coder, coordinator, task } = await team(t)
  const key = "b".repeat(64)
  const owner = "coordinator-ses_coord"
  const box = store.records(`mail/${owner}`)
  const record = { version: 1, id: "000000000001", from: { role: "coder", agent: coder.agent, taskID: task.id, sessionID: coder.sessionID }, to: owner,
    body: "Recovered notice", urgent: false, intent: "finding", at: new Date().toISOString(), deliveryKey: key }
  const log = { type: "message", id: `${owner}/${record.id}`, task: task.id, tasks: [task.id], from: coder.agent, to: "coordinator", intent: record.intent, urgent: false, body: record.body }
  await box.write("pending-delivery.json", { version: 1, key, record, log })
  if (stage !== "planned") await box.publish(`${record.id}.json`, record)
  if (["counter", "receipt"].includes(stage)) await box.write("state.json", { version: 1, next: 2 })
  if (stage === "receipt") await store.records(`mail/${owner}/deliveries`).publish(`${key}.json`, { version: 1, key, record })
  assert.equal((await sendMail(store, coder, { to: "coordinator", body: "Later" })).id, "000000000002")
  const repeated = await sendMail(store, coder, { to: "coordinator", body: record.body, intent: record.intent }, { deliveryKey: key })
  assert.equal(repeated.id, record.id)
  assert.deepEqual((await readInbox(store, coordinator)).messages.map(item => item.body), [record.body, "Later"])
  const messages = (await readTeamLog(store.directory)).filter(item => item.type === "message" && item.body === record.body)
  assert.equal(messages.length, stage === "receipt" ? 0 : 1, "timeline remains best effort if a crash followed its durable receipt")
})

for (const stage of ["pending", "receipt"]) test(`a zero sequence in ${stage} internal delivery evidence fails closed`, async (t) => {
  const { store, coder } = await team(t)
  const key = "e".repeat(64)
  const owner = "coordinator-ses_coord"
  const box = store.records(`mail/${owner}`)
  const record = { version: 1, id: "000000000000", from: { role: "coder", agent: coder.agent, taskID: coder.taskID, sessionID: coder.sessionID }, to: owner,
    body: "Impossible sequence", urgent: false, intent: "finding", at: new Date().toISOString(), deliveryKey: key }
  await box.publish(`${record.id}.json`, record)
  if (stage === "receipt") await store.records(`mail/${owner}/deliveries`).publish(`${key}.json`, { version: 1, key, record })
  else await box.write("pending-delivery.json", { version: 1, key, record, log: { type: "message", id: `${owner}/${record.id}`, body: record.body } })
  await assert.rejects(sendMail(store, coder, { to: "coordinator", body: record.body, intent: record.intent }, { deliveryKey: key }), /Damaged.*delivery/)
  assert.equal(await box.read("000000000001.json"), undefined)
})
