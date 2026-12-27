
const IDENTIFIERS = ["t.num(", "t.not_ok(", "t.ok(", "t.as_int(", "t.delta_v_of(", "t.knockback_delta_v_mps(", "CombatParams.num(", "FlightParams.num(",
  "FlightModel.step(", "CombatState.apply_hit(", "Hitbox.overlaps(", "_step_combatant(", "Weapon.fire(", "Projectile.advance(", "get_node(", "emit_signal("]
const NOUNS = ["knockback", "damage curve", "hit stop", "stamina drain", "dodge window", "parry frame", "projectile speed", "hurtbox", "combo timer",
  "flight drag", "lift coefficient", "thrust ramp", "turn rate", "test helper", "assertion", "fixture", "signal", "scene tree", "physics tick", "params table"]
const FILES = ["combat/combat_params.gd", "combat/flight_model.gd", "test/test_combat.gd", "test/helpers.gd", "combat/hitbox.gd", "scenes/arena.tscn"]

function sequence(seed) {
  return () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
}

// Streaming deltas of 3 to 40 characters, as a server sends them.
export function deltas(text, seed = 1) {
  const random = sequence(seed)
  const pieces = []
  for (let at = 0; at < text.length;) {
    const size = 3 + Math.floor(random() * 38)
    pieces.push(text.slice(at, at + size))
    at += size
  }
  return pieces
}

/** A coder's varied reasoning that names calls in backticks or quotes in nearly every sentence, never closing them. */
export function quotedCalls(length = 40000, seed = 11) {
  const random = sequence(seed)
  const pick = (list) => list[Math.floor(random() * list.length)]
  const quote = () => random() < 0.7 ? `\`${pick(IDENTIFIERS)}\`` : `"${pick(IDENTIFIERS)}"`
  const sentences = [
    () => `Interesting: ${quote()} appears ${2 + Math.floor(random() * 9)} times in ${pick(FILES)} already?`,
    () => `So ${quote()} reads the ${pick(NOUNS)} from the table, while ${quote()} only checks the ${pick(NOUNS)}.`,
    () => `My grep for ${quote()} also matched ${quote()}, because the pattern is a substring of it.`,
    () => `Ah: ${quote()} would need the ${pick(NOUNS)} first, so the call order in ${pick(FILES)} matters.`,
    () => `Those come from my new file (already written), not from ${pick(FILES)}.`,
    () => `Right, ${quote()} returns a float and ${quote()} wraps it for the ${pick(NOUNS)} check.`,
    () => `Where does ${quote()} come from? It is defined next to ${quote()} near line ${10 + Math.floor(random() * 400)}.`,
    () => `If I replace ${quote()} with ${quote()}, the ${pick(NOUNS)} test still covers the ${pick(NOUNS)}.`,
    () => `Hmm, ${quote()} and ${quote()} disagree about the ${pick(NOUNS)} by a factor of ${2 + Math.floor(random() * 5)}.`,
    () => `Let me count the call sites of ${quote()} in ${pick(FILES)} before I change the ${pick(NOUNS)}.`,
  ]
  const parts = []
  for (let size = 0; size < length;) {
    const sentence = pick(sentences)()
    parts.push(sentence, random() < 0.2 ? "\n" : " ")
    size += sentence.length + 1
  }
  return parts.join("")
}

/** Reasoning over a test run: each test's title quoted as its `it(` line, the way a coder counts tests. */
export function testTitles(length = 30000, seed = 23) {
  const random = sequence(seed)
  const pick = (list) => list[Math.floor(random() * list.length)]
  const parts = ["Let me count `it(` specifically in test_combat.gd: "]
  for (let line = 1; parts.join("").length < length; line++) {
    parts.push(`Line ${line * 7}: it('${pick(NOUNS)} ${pick(["clamps", "scales", "resets", "applies", "rejects"])} the ${pick(NOUNS)} when ${pick(NOUNS)} is ${pick(["zero", "negative", "maxed", "missing"])}'... `)
    if (line % 6 === 0) parts.push(`So far ${line} titles; ${pick(["describe", "it.skip", "test"])}( blocks are counted apart. `)
  }
  return parts.join("")
}

/** Long GDScript discussed in prose: fenced functions, inline lines, and the prose about them. */
export function gdscriptProse(length = 60000, seed = 37) {
  const random = sequence(seed)
  const pick = (list) => list[Math.floor(random() * list.length)]
  const name = () => `${pick(["apply", "compute", "resolve", "update", "clamp"])}_${pick(["knockback", "damage", "drag", "lift", "stamina", "combo"])}`
  const parts = []
  while (parts.join("").length < length) {
    const fn = name()
    const a = pick(NOUNS).replace(/ /g, "_")
    const b = pick(NOUNS).replace(/ /g, "_")
    parts.push(`Now ${fn} in ${pick(FILES)}. It should take the ${a} and the ${b} and return the new velocity:\n`,
      "```gdscript\n",
      `func ${fn}(state: CombatState, delta: float) -> Vector3:\n`,
      `\tvar ${a} := CombatParams.num("${a}")\n`,
      `\tvar ${b} := FlightParams.num("${b}")\n`,
      `\tif state.${a} > ${b}:\n\t\treturn state.velocity * clamp(${a} / max(${b}, 0.001), 0.0, 1.0)\n`,
      `\treturn state.velocity.move_toward(Vector3.ZERO, ${b} * delta)\n`,
      "```\n",
      `The test calls \`t.num(${fn}(state, 0.016).length())\` and compares with ${Math.floor(random() * 100)}.${Math.floor(random() * 100)}; `,
      `the edge case is \`${a} == 0\`, where \`max(${b}, 0.001)\` keeps the division finite. `,
      `${pick(["Good.", "That matches the spec.", "Wait, the sign flips when the attacker faces away.", "The params table already has that key."])}\n`)
  }
  return parts.join("")
}

/** Each degenerate loop, by name: the text a model streams once it degenerates. */
export function degenerate() {
  const random = sequence(5)
  const word = () => NOUNS[Math.floor(random() * NOUNS.length)].replace(/ /g, "-")
  const chain = ["Let me place the props relative to the hangar. The position of "]
  while (chain.join("").length < 20000) chain.push([`(the ${word()}'s `, `(which the ${word()} `, `(its ${word()} `][Math.floor(random() * 3)])
  return {
    "a sentence quoting a call, repeated": "I need to check `t.num(` in combat_params.gd again. ".repeat(600),
    "let-me sentences": "Let me run.\nLet me do it.\nLet me proceed.\nLet me execute.\n".repeat(60),
    "a parenthesis chain": chain.join(""),
    "an identical line": "var speed := CombatParams.num(\"speed\")\n".repeat(600),
    "one coordinate repeated": `x=440 in [425,455], cx=440, dx=0; z=357 in [340,380], ${"cz=357, ".repeat(3000)}`,
    "a table border": "┬───".repeat(6000),
    "a paragraph repeated": "The knockback curve scales with the attacker's mass, so heavier fighters push further; I should verify the params table holds the mass key before the flight model reads it. ".repeat(80),
    "two quoted calls alternating": "`t.num(` reads the value. `t.not_ok(` checks it. ".repeat(600),
  }
}
