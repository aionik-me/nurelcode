// The platform's timers as this module loads: AbortSignal.timeout runs on real time, so a mocked
// clock (node:test's mock timers) moves none of these bounds.
const schedule = globalThis.setTimeout
const unschedule = globalThis.clearTimeout
// The release of each response whose bound its reader ends (releaseWhenRead).
const readers = new WeakMap()

/**
 * A time bound for one operation: its signal aborts with a TimeoutError once ms pass, unless clear()
 * released it first. On Node 22 an AbortSignal.timeout is held only weakly until something listens to
 * it, and AbortSignal.any holds its sources weakly too: joined there (a caller's signal and a time
 * limit, or a transport wrapper joining the caller's timeout with its own), the timeout was garbage-
 * collected before it fired, and a slot lookup bounded at 200 ms hung for five minutes. Here the timer
 * holds the controller it aborts, so the bound holds wherever its signal goes. Held to its end, though,
 * a bound keeps whatever its signal's listeners reach alive as long (a 30-minute request bound, for
 * every request), so clear() it as soon as the operation settles: nothing holds the controller after.
 * Unref'd, as AbortSignal.timeout's timer is, it keeps no process alive, and a bound past what a timer
 * can hold waits as long as one can instead of firing at once.
 * @param {number} ms
 */
export function timeBound(ms) {
  const controller = new AbortController()
  const timer = schedule(() => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), Math.min(ms, 2 ** 31 - 1))
  timer.unref?.()
  return { signal: controller.signal, clear: () => unschedule(timer) }
}

/**
 * run(signal) bounded by ms, and stopped as well by any of signals that aborts, with the bound released
 * once run settles: for an operation whose whole work (reading a response's body included) is in run.
 */
export async function withTimeout(ms, run, ...signals) {
  const bound = timeBound(ms)
  try { return await run(joined(bound.signal, signals)) } finally { bound.clear() }
}

/**
 * transport (a fetch) with each request bounded by ms, and stopped as well by its own signal and any
 * of signals: the bound holds to the end of the response's body, read through a new Response, and is
 * released once that body is read to its end, cancelled or fails, or at once when the request fails
 * or its response has none. For a fetch whose callers read the body after it resolves; never released
 * at the headers, so a body that stops partway still ends at the bound.
 */
export function timedFetch(transport, ms, ...signals) {
  return async (url, init = {}) => {
    const bound = timeBound(ms)
    const signal = joined(bound.signal, [init.signal, ...signals])
    const response = await Promise.resolve().then(() => transport(url, { ...init, signal }))
      .catch((error) => { bound.clear(); throw error })
    // A status that has no body (a 304 a gateway answers, say) is passed on as it came: a Response
    // cannot be made with a body for it, and some fetches give it an empty one.
    if (!response?.body || [101, 103, 204, 205, 304].includes(response.status)) {
      bound.clear()
      return response
    }
    const reader = response.body.getReader()
    const release = () => { bound.clear(); signal.removeEventListener("abort", stop) }
    // Headers can arrive long before the body ends. Stop its reader directly as well as the
    // transport: a fetch that has answered its headers may no longer interrupt a pending read.
    const stop = () => { release(); reader.cancel(signal.reason).catch(() => undefined) }
    signal.addEventListener("abort", stop, { once: true })
    if (signal.aborted) stop()
    const body = new ReadableStream({
      async pull(stream) {
        signal.throwIfAborted()
        const chunk = await reader.read().catch((error) => { release(); throw error })
        signal.throwIfAborted()
        if (chunk.done) {
          release()
          return stream.close()
        }
        stream.enqueue(chunk.value)
      },
      cancel(reason) {
        release()
        return reader.cancel(reason)
      },
    })
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
  }
}

/**
 * Ties a bound's release to a response that must stay the object it is (a fetch wrapper below keys
 * what it knows of a response on it): its reader calls releaseRead(response) once it has read the
 * body to its end, cancelled it or failed on it. A response with no body releases at once; one that
 * nobody releases keeps its bound until the bound fires.
 */
export function releaseWhenRead(response, release) {
  if (!response?.body) return release()
  readers.set(response, release)
}

/** Releases the bound releaseWhenRead tied to response, if any. */
export function releaseRead(response) {
  const release = readers.get(response)
  readers.delete(response)
  release?.()
}

function joined(signal, others) {
  const given = others.filter(Boolean)
  return given.length ? AbortSignal.any([signal, ...given]) : signal
}
