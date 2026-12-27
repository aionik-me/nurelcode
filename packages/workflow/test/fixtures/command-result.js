export function commandResult(code = 0) {
  return { passed: code === 0, code, killedBy: null, stdout: "fixture output", stderr: "", elapsedMs: 1,
    timedOut: false, aborted: false, background: false, truncated: false, completionScope: "foreground-and-original-process-group" }
}
