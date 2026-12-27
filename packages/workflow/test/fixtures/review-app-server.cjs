// The tiny web app a reviewer's screenshot serves (test/team-review-view.test.js and
// test/team-review-view-runtime.test.js), started as a project's serve command: it answers its page
// (the first argument, a file in the checkout it runs in) at / on $PORT, in the foreground.
// --write leaves what dev servers leave in a checkout: a cache folder, an untracked file and a
// changed tracked file. --pids FILE starts a helper process in the same process group and writes
// both pids to FILE (outside the checkout), so a test can see that neither outlives the view;
// --no-listen never listens.
const fs = require("node:fs")
const http = require("node:http")
const { spawn } = require("node:child_process")

const args = process.argv.slice(2)
const page = args[0]
const option = (name) => args.includes(name) ? args[args.indexOf(name) + 1] ?? "" : undefined
if (option("--write") !== undefined) {
  fs.mkdirSync(".cache/app", { recursive: true })
  fs.writeFileSync(".cache/app/build.txt", "compiled\n")
  fs.writeFileSync("server.log", "started\n")
  fs.appendFileSync("src/api/app.js", "// touched by the dev server\n")
}
if (option("--pids") !== undefined) {
  const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
  fs.writeFileSync(option("--pids"), JSON.stringify([process.pid, helper.pid]))
}
// --no-listen runs without ever listening, as a server on another port would.
if (option("--no-listen") !== undefined) setInterval(() => {}, 1000)
else http.createServer((request, response) => {
  const pathname = request.url.split("?")[0]
  if (pathname !== "/" && pathname !== "/index.html") return response.writeHead(404).end("missing")
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
  response.end(fs.readFileSync(page))
}).listen(Number(process.env.PORT), "127.0.0.1", () => console.log(`serving ${page} on ${process.env.PORT}`))
