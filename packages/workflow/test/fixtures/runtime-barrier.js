// Hold child responses until every participant really entered Fetch. A missing
// participant is a fixture failure, never permission to continue after a sleep.
export function runtimeBarrier(expected, timeout = 10000) {
  const entered = new Set()
  const ready = Promise.withResolvers()
  let timer
  let released = false
  return {
    enter(key) {
      entered.add(key)
      if (!released && expected.every((item) => entered.has(item))) {
        return true
      }
      return false
    },
    release() {
      if (!expected.every((item) => entered.has(item))) throw new Error("Cannot release an incomplete runtime overlap barrier")
      released = true
      clearTimeout(timer)
      ready.resolve()
    },
    wait() {
      if (!released && !timer) timer = setTimeout(() => ready.reject(new Error(`Runtime overlap barrier missing: ${expected.filter((item) => !entered.has(item)).join(", ")}`)), timeout)
      return ready.promise
    },
  }
}
