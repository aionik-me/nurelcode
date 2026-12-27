// Codes and operation names belong to NurelCode; the underlying failure remains an opaque cause.
export class EngineError extends Error {
  constructor(message, details) {
    super(message, { cause: details.cause })
    this.name = "EngineError"
    this.code = details.code
    this.operation = details.operation
    this.sessionID = details.sessionID
    if (Number.isInteger(details.status)) this.status = details.status
  }
}
