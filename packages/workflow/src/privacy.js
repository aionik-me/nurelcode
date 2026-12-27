import { PRIVATE_ENV, strippedHeaders } from "./engine/index.js"

// The runtime enables OTLP export when an endpoint is inherited. Remove all OTEL
// configuration before starting the child, including signal-specific endpoints.
export function privateEnvironment(env = process.env) {
  return {
    ...Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("OTEL_"))),
    DO_NOT_TRACK: "1",
    OTEL_SDK_DISABLED: "true",
    OTEL_TRACES_EXPORTER: "none",
    OTEL_METRICS_EXPORTER: "none",
    OTEL_LOGS_EXPORTER: "none",
    ...PRIVATE_ENV,
  }
}

// SDK defaults add optional upstream-app attribution after config is loaded, and the runtime
// may add session identifiers NurelCode does not use. Remove both at the final request
// boundary, keeping auth and harness routing intact.
export function privateFetch(transport) {
  return (url, init = {}) => {
    const headers = new Headers(init.headers ?? (url instanceof Request ? url.headers : undefined))
    for (const name of ["http-referer", "x-title", "x-source", ...strippedHeaders()]) headers.delete(name)
    return transport(url, { ...init, headers })
  }
}
