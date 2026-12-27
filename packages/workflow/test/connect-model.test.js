import { test } from "node:test"
import assert from "node:assert/strict"
import { askChoice, pastedSecret, secretMask, typedSecret } from "../src/ui/connect-model.js"
import { KEY } from "./fixtures/nurel-gateway.js"

const key = (name, extra = {}) => ({ name, sequence: name.length === 1 ? name : undefined, ctrl: false, meta: false, shift: false, super: false, ...extra })

test("the key dialog keeps what is typed and pasted, and draws only dots and a count, never the key", () => {
  const typed = [...KEY].reduce((value, character) => typedSecret(value, key(character)), "")
  assert.equal(typed, KEY)
  assert.equal(typedSecret("ab", key("A", { shift: true, sequence: "A" })), "abA")
  assert.equal(typedSecret("abc", key("backspace")), "ab")
  assert.equal(typedSecret("abc", key("u", { ctrl: true })), "", "Ctrl+U clears it")
  for (const event of [key("return", { sequence: "\r" }), key("escape", { sequence: "\x1b" }), key("up", { sequence: "\x1b[A" }), key("c", { ctrl: true }), key("v", { meta: true })])
    assert.equal(typedSecret("abc", event), undefined, `${event.name} is left to the runtime`)
  // A paste comes without its newline or bracketed-paste markers.
  assert.equal(pastedSecret("", new TextEncoder().encode(`\x1b[200~${KEY}\r\n\x1b[201~`)), KEY)
  assert.equal(pastedSecret("nk-", new TextEncoder().encode("rest")), "nk-rest")
  const shown = secretMask(KEY)
  assert.equal(shown, `${"•".repeat(KEY.length)} (${KEY.length} characters)`)
  assert.ok(![...KEY].some((character) => character !== "•" && shown.replace(/\(\d+ characters\)$/, "").includes(character)), "no character of the key is drawn")
  assert.equal(secretMask("x".repeat(100)), `${"•".repeat(32)} (100 characters)`)
  assert.equal(secretMask("x"), "• (1 character)")
})

test("connect's questions become lists whose answers are what a terminal would type, the suggested one selected", () => {
  const main = askChoice("Make @main (pennyroyal, 524,288 tokens, 12 parallel) the main model instead of local/local-model? [Y/n] ", { confirm: true }, "Saved NUREL_CONNECT_KEY in the test store.\n")
  assert.equal(main.current, "y")
  assert.deepEqual(main.options.map((option) => [option.title, option.value, option.category]), [
    ["Yes", "y", "Saved NUREL_CONNECT_KEY in the test store."], ["Keep the current main model", "n", "Saved NUREL_CONNECT_KEY in the test store."]])
  assert.equal(main.options[0].description, "Make @main (pennyroyal, 524,288 tokens, 12 parallel) the main model instead of local/local-model?")
  const coders = askChoice("How many coders? [4, 0 for none] ", { suggested: 4, max: 16 }, "Coders write code, each in its own git worktree. New ones go on @coder (qwen36).\n")
  assert.deepEqual([coders.title, coders.current, coders.options.length], ["How many coders?", "4", 17])
  assert.deepEqual(coders.options.slice(0, 5).map((option) => [option.title, option.value, option.description]), [["None", "0", ""], ["1", "1", ""], ["2", "2", ""], ["3", "3", ""], ["4", "4", "suggested"]])
  assert.equal(coders.options[16].category, "Coders write code, each in its own git worktree. New ones go on @coder (qwen36).")
  const council = askChoice("How many council members? [3, 0 for none; s: the first launch sets them up] ", { suggested: 3, max: 3, skip: true, labels: ["skeptic on a", "pragmatist on b", "inventor on c"] },
    "The council deliberates on decisions.\n  skeptic     on a: doubts\n  pragmatist  on b: ships\n")
  assert.deepEqual(council.options.map((option) => [option.value, option.description]), [["0", ""], ["1", "skeptic on a"], ["2", "skeptic on a, pragmatist on b"],
    ["3", "suggested · skeptic on a, pragmatist on b, inventor on c"], ["s", "The first launch sets the council up on the models your servers serve"]])
  assert.equal(council.options[0].category, "The council deliberates on decisions.", "the member lines are the counts' descriptions instead")
  // A known gateway's id at another address: no, the safe answer, is the one selected.
  const moved = askChoice("http://10.0.0.9:8088 answers as nurel (system), which is set up at http://192.168.1.4:8088. Did that gateway move here? Yes sends it your saved key and moves everything on it here. [y/N] ", { move: true })
  assert.deepEqual([moved.current, moved.options.map((option) => option.value)], ["n", ["n", "y"]])
  assert.match(moved.options[1].description, /^http:\/\/10\.0\.0\.9:8088 answers as nurel \(system\).*moves everything on it here\.$/)
})
