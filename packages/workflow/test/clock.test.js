import { test } from "node:test"
import assert from "node:assert/strict"
import { createClock } from "../src/ui/clock.js"

function fakeTimers() {
  const timers = new Map()
  let next = 0
  return { timers, schedule: (fn, ms) => { timers.set(++next, { fn, ms }); return next }, cancel: (id) => timers.delete(id) }
}

test("the clock runs only while a leaf subscribes, an agent works and motion allows it", () => {
  const fake = fakeTimers()
  const clock = createClock({ schedule: fake.schedule, cancel: fake.cancel })
  const seen = []
  const stop = clock.subscribe((tick) => seen.push(tick))
  assert.equal(clock.running, false, "nobody working")
  clock.setActive(true)
  assert.equal(clock.running, true)
  assert.equal([...fake.timers.values()][0].ms, 125)
  ;[...fake.timers.values()][0].fn()
  assert.deepEqual(seen, [1])
  clock.setMotion("calm")
  assert.equal([...fake.timers.values()][0].ms, 250)
  clock.setMotion("off")
  assert.equal(clock.running, false)
  clock.setMotion("full")
  stop()
  assert.equal(clock.running, false, "no subscriber")
  assert.equal(fake.timers.size, 0)
})

test("subscribing and unsubscribing many times leaves no timers or listeners behind", () => {
  const fake = fakeTimers()
  const clock = createClock({ schedule: fake.schedule, cancel: fake.cancel })
  clock.setActive(true)
  for (let i = 0; i < 10; i++) clock.subscribe(() => {})()
  assert.equal(fake.timers.size, 0)
  assert.equal(clock.listeners, 0)
})

test("setActive stops and restarts the timer", () => {
  const fake = fakeTimers()
  const clock = createClock({ schedule: fake.schedule, cancel: fake.cancel })
  clock.subscribe(() => {})
  clock.setActive(true)
  assert.equal(fake.timers.size, 1)
  clock.setActive(false)
  assert.equal(clock.running, false)
  assert.equal(fake.timers.size, 0)
  clock.setActive(true)
  assert.equal(clock.running, true)
  assert.equal(fake.timers.size, 1)
})

test("changing motion creates no timer until a subscriber and an active agent both exist", () => {
  const fake = fakeTimers()
  const clock = createClock({ schedule: fake.schedule, cancel: fake.cancel })
  clock.setMotion("calm")
  assert.equal(fake.timers.size, 0, "no subscribers, inactive")
  clock.subscribe(() => {})
  assert.equal(fake.timers.size, 0, "inactive")
  clock.setMotion("full")
  clock.setMotion("calm")
  assert.equal(fake.timers.size, 0, "still inactive")
  clock.setActive(true)
  assert.equal(fake.timers.size, 1)
  assert.equal([...fake.timers.values()][0].ms, 250)

  const lonely = createClock({ schedule: fake.schedule, cancel: fake.cancel })
  lonely.setActive(true)
  lonely.setMotion("calm")
  assert.equal(lonely.running, false, "no subscribers")
})

test("an unknown motion value maps to calm", () => {
  const fake = fakeTimers()
  const clock = createClock({ schedule: fake.schedule, cancel: fake.cancel })
  clock.subscribe(() => {})
  clock.setActive(true)
  clock.setMotion("fulll")
  assert.equal(fake.timers.size, 1)
  assert.equal([...fake.timers.values()][0].ms, 250)
})

test("a second subscriber shares the timer and unsubscribing one leaves it running", () => {
  const fake = fakeTimers()
  const clock = createClock({ schedule: fake.schedule, cancel: fake.cancel })
  clock.setActive(true)
  const first = clock.subscribe(() => {})
  const second = clock.subscribe(() => {})
  assert.equal(fake.timers.size, 1)
  first()
  assert.equal(clock.running, true)
  assert.equal(fake.timers.size, 1)
  second()
  assert.equal(fake.timers.size, 0)
})

test("tick increments across ticks", () => {
  const fake = fakeTimers()
  const clock = createClock({ schedule: fake.schedule, cancel: fake.cancel })
  const seen = []
  clock.subscribe((tick) => seen.push(tick))
  clock.setActive(true)
  const timer = [...fake.timers.values()][0]
  timer.fn()
  timer.fn()
  timer.fn()
  assert.deepEqual(seen, [1, 2, 3])
  assert.equal(clock.tick, 3)
})

test("two subscriptions with the same callback are separate: closing one keeps the other ticking", () => {
  const timers = []
  const clock = createClock({ schedule: (fn) => { timers.push(fn); return timers.length }, cancel: () => {} })
  const seen = []
  const listener = (tick) => seen.push(tick)
  clock.setActive(true)
  const stopMission = clock.subscribe(listener)
  clock.subscribe(listener)
  assert.equal(clock.listeners, 2)
  stopMission()
  assert.equal(clock.listeners, 1)
  assert.equal(clock.running, true, "the sidebar still animates after Mission control closes")
})

test("resting, the clock steps once a second and is back at its motion's rate at once when woken", () => {
  const fake = fakeTimers()
  const clock = createClock({ schedule: fake.schedule, cancel: fake.cancel })
  const seen = []
  clock.subscribe((tick) => seen.push(tick))
  clock.setActive(true)
  clock.setResting(true)
  assert.equal(clock.resting, true)
  assert.equal(fake.timers.size, 1, "the running timer is replaced, not doubled")
  assert.equal([...fake.timers.values()][0].ms, 1000)
  ;[...fake.timers.values()][0].fn()
  assert.deepEqual(seen, [1], "the leaves still move, one step at a time")
  clock.setResting(false)
  assert.equal(fake.timers.size, 1)
  assert.equal([...fake.timers.values()][0].ms, 125)
  clock.setMotion("calm")
  clock.setResting(true)
  assert.equal([...fake.timers.values()][0].ms, 1000)
  clock.setMotion("off")
  assert.equal(clock.running, false, "resting never starts a clock motion turned off")
  clock.setMotion("calm")
  clock.setResting(false)
  assert.equal([...fake.timers.values()][0].ms, 250)
})

test("resting changes nothing while nobody works, and the same state twice keeps the timer", () => {
  const fake = fakeTimers()
  const clock = createClock({ schedule: fake.schedule, cancel: fake.cancel })
  clock.subscribe(() => {})
  clock.setResting(true)
  assert.equal(fake.timers.size, 0, "inactive")
  clock.setActive(true)
  const [id] = fake.timers.keys()
  clock.setResting(true)
  assert.deepEqual([...fake.timers.keys()], [id])
})
