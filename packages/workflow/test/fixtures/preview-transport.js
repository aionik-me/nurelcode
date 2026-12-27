import assert from "node:assert/strict"
import http from "node:http"
import { Duplex } from "node:stream"

// Native HTTP parsing over owned memory streams, with the same idle-timeout
// behavior as a socket. No listening port or global dependency is replaced.
export function previewTransport(t, mode = "complete") {
  const requests = []
  const sockets = []
  const closed = []
  class MemorySocket extends Duplex {
    connecting = false
    _read() {}
    setNoDelay() { return this }
    setKeepAlive() { return this }
    setTimeout(ms, callback) {
      this.idleMs = ms
      this.timeout = ms
      if (callback) this.once("timeout", callback)
      this._unrefTimer()
      return this
    }
    _unrefTimer() {
      clearTimeout(this.idle)
      if (this.idleMs) this.idle = setTimeout(() => this.emit("timeout"), this.idleMs)
    }
    _write(chunk, encoding, callback) {
      callback()
      if (this.started) return
      this.started = true
      if (["silent", "connecting"].includes(mode)) return
      queueMicrotask(() => {
        if (mode === "error") {
          const error = new Error("Private diagnostic connection refused")
          error.code = "ECONNREFUSED"
          this.destroy(error)
          return
        }
        if (mode === "stream") {
          // A header callback can close synchronously: register the producer's
          // clock first so _destroy can release it in that same call stack.
          this.heartbeat = setInterval(() => { this.push(Buffer.from("1\r\n.\r\n")); this._unrefTimer() }, 50)
          this.push(Buffer.from("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n"))
          return
        }
        if (mode === "partial") {
          this.heartbeat = setInterval(() => {
            this.heartbeatCount = (this.heartbeatCount ?? 0) + 1
            this.push(Buffer.from("."))
            this._unrefTimer()
          }, 100)
          this.push(Buffer.from("HTTP/1.1 200 OK\r\nX-Wait: "))
          this._unrefTimer()
          return
        }
        this.push(Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"))
        this.push(null)
      })
    }
    _destroy(error, callback) {
      clearTimeout(this.idle)
      clearInterval(this.heartbeat)
      callback(error)
    }
  }
  const agent = new http.Agent()
  agent.createConnection = (options) => {
    assert.equal(options.timeout, 3000)
    const socket = new MemorySocket()
    socket.connecting = mode === "connecting"
    socket.setTimeout(options.timeout)
    sockets.push(socket)
    return socket
  }
  const get = (options, callback) => {
    const request = http.get({ ...options, agent }, callback)
    requests.push(request)
    closed.push(new Promise((resolve) => request.once("close", resolve)))
    return request
  }
  const dispose = async () => {
    requests.forEach((request) => request.destroy())
    sockets.forEach((socket) => socket.destroy())
    agent.destroy()
    await Promise.all(closed)
  }
  t.after(dispose)
  return { get, requests, sockets, dispose }
}
