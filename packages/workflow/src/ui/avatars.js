import { cellWidth } from "./cells.js"
import { inTier, isTier } from "./glyph-tiers.js"

// Avatars follow what an agent is doing. Frames are built once per pack, activity, glyph tier
// and icon, then picked by the shared clock: a moving avatar repaints a few cells.
// Tones per cell: d = dimmed, b = the agent's color, h = highlighted.
export const ACTIVITIES = ["idle", "thinking", "reading", "writing", "tool", "reviewing", "waiting", "error", "off"]
// The roles' packs (roleAvatar), then the council's: a member never looks like a role at work.
// The extra packs are worn only when chosen, by an agent or a council member.
export const COUNCIL_PACKS = ["sage", "gear", "flask"]
export const EXTRA_PACKS = ["knight", "ghost", "drone", "skull", "brassbot", "delta", "cube", "saucer",
  "fairy", "golem", "dragon", "wizard", "scarab", "octopus", "jellyfish", "fox", "bird", "chomper", "slime"]
export const PACKS = ["eye", "bot", "orb", "critter", "glyph", ...COUNCIL_PACKS, ...EXTRA_PACKS]
// What a council member may wear, and what an agent may: the council's packs are the council's own.
export const MEMBER_PACKS = [...COUNCIL_PACKS, ...EXTRA_PACKS]
export const AGENT_PACKS = PACKS.filter((pack) => !COUNCIL_PACKS.includes(pack))
// Packs replaced since, by their old names: a registry (loadRegistry) or theme cast (currentCast)
// that names one wears the pack in its place. The inventor's lamp became a flask.
const REPLACED_PACKS = new Map([["lamp", "flask"]])
export const currentPack = (name) => REPLACED_PACKS.get(name) ?? name
// The roles' packs when neither the user nor the theme chose one.
const ROLE_PACKS = { main: "eye", coder: "bot", reviewer: "critter" }

// Each pack is drawn for every glyph tier (src/ui/glyph-tiers.js), at the same width in each, so a
// layout does not move when the tier changes. A tier's art keeps to what fonts of its kind draw
// themselves; shapes that join (lines, blocks) use only the tier's own characters, while a lone
// mark may be an extra the fitter (glyphFitter) replaces where the font lacks it: basic draws ● ○,
// which Andale Mono and Courier New have; box and full draw ◉ ◎ ◆ ✦ and the like.
const RANK = { ascii: 0, basic: 1, box: 2, full: 3 }

// The tier asked for wins; without one an ASCII design draws ascii, anything else full.
const tierFrom = (ascii, tier) => isTier(tier) ? tier : ascii ? "ascii" : "full"
// A pack's look per tier, plainest first: a tier without its own wears the one below it.
const tiered = (tier) => (...looks) => looks.slice(0, RANK[tier] + 1).findLast((look) => look !== undefined)

// lit: each row's tone; a frame may carry its own as { rows, lit } or every cell's as { rows, tones }.
const sprite = (rows, flash = false, dim = false, lit = ["d", "b", "d"], tones) => ({ rows, tones: rows.map((row, i) => dim ? "d".repeat(cellWidth(row)) : flash ? "h".repeat(cellWidth(row)) : tones?.[i] ?? lit[i].repeat(cellWidth(row))) })
const cat = (face, top = " /\\_/\\ ", bottom = " > ^ < ") => [top, face, bottom]

function botFrames(activity, tier) {
  const u = tiered(tier)
  const look = u({ top: "+---+", left: "|", right: "|", bottom: "+---+" }, { top: " ___ ", left: "[", right: "]", bottom: " ¯¯¯ " }, { top: "╭───╮", left: "│", right: "│", bottom: "╰───╯" })
  const b = (eyes, top = look.top, bottom = look.bottom) => [top, `${look.left}${eyes}${look.right}`, bottom]
  return {
    idle: { every: 3, frames: [...Array(9).fill(b(u("o o", "• •"))), b("- -")] },
    thinking: { every: 2, frames: [b(u("o O", "• ●", "◔ ◔"), u("+.--+", " ·__ ", "╭·──╮")), b(u("O o", "● •", "◑ ◑"), u("+-.-+", " _·_ ", "╭─·─╮")), b(u("o O", "• ●", "◕ ◕"), u("+--.+", " __· ", "╭──·╮"))] },
    reading: { every: 1, frames: [b(u("o..", "●··", "◉··")), b(u(".o.", "·●·", "·◉·")), b(u("..o", "··●", "··◉")), b(u(".o.", "·●·", "·◉·"))] },
    writing: { every: 1, frames: [b(u("o o", "• •", "▪ ▪"), undefined, u("+-o-+", " ¯·¯ ", "╰─▫─╯")), b(u("o o", "• •", "▪ ▪"), undefined, u("+-v-+", " ¯•¯ ", "╰─▪─╯"))] },
    tool: { every: 1, frames: [b(u("o o", "• •"), undefined, u("+#--+", " •¯¯ ", "╰▪──╯")), b(u("o o", "• •"), undefined, u("+-#-+", " ¯•¯ ", "╰─▪─╯")), b(u("o o", "• •"), undefined, u("+--#+", " ¯¯• ", "╰──▪╯"))] },
    reviewing: { every: 4, frames: [b(u("@ o", "○ •", "◎ •")), b(u("o @", "• ○", "• ◎"))] },
    waiting: { every: 3, frames: [b("? ?", u("+-!-+", " _!_ ", "╭─!─╮")), b(u("? .", "? ·"))] },
    error: { every: 3, frames: [b(u("x x", "× ×"), undefined, u("+-~-+", " ¯~¯ ", "╰─~─╯")), b(u("x x", "× ×"), undefined, u("+-~-+", " ¯~¯ ", "╰─~─╯"))], flash: true },
    off: { every: 1, frames: [b(u(". .", "· ·"))], dim: true },
  }[activity]
}

function critterFrames(activity, tier) {
  const u = tiered(tier)
  const shades = u("( >_> )", "( ¬_¬ )", "( ■_■ )", "(⌐■_■ )")
  return {
    idle: { every: 6, frames: [cat("( -.- )", " /\\_/\\z"), cat("( -.- )")] },
    thinking: { every: 3, frames: [cat("( o.o )", " /\\_/\\?"), cat("( o.O )")] },
    reading: { every: 2, frames: [cat(u("( o.o )", "( •.• )")), cat(u("(o.o  )", "(•.•  )")), cat(u("( o.o )", "( •.• )")), cat(u("(  o.o)", "(  •.•)"))] },
    writing: { every: 1, frames: [cat("( ^.^ )", undefined, u(" >#^ < ", " >•^ < ", " >▪^ < ")), cat("( ^.^ )", undefined, u(" > ^#< ", " > ^•< ", " > ^▪< "))] },
    tool: { every: 1, frames: [cat(u("( o_o )", "( •_• )"), undefined, " >-=-< "), cat(u("( o_o )", "( •_• )"), undefined, " >=-=< ")] },
    reviewing: { every: 5, frames: [cat(shades), cat(shades, u(" /\\_/\\*", " /\\_/\\°", " /\\_/\\◇", " /\\_/\\✧"))] },
    waiting: { every: 3, frames: [cat("( ?.? )"), cat(u("( ?.. )", "( ?.· )"))] },
    error: { every: 3, frames: [cat("( x.x )"), cat("( x.x )")], flash: true },
    off: { every: 1, frames: [cat("( -.- )")], dim: true },
  }[activity]
}

// The council's packs: an owl (sage), a turning gear and an alchemist's flask, each moving as it works.
function sageFrames(activity, tier) {
  const u = tiered(tier)
  const owl = (eyes, top = " ,_, ", body = "/)_) ") => [top, `{${eyes}}`, body]
  return {
    idle: { every: 6, frames: [...Array(5).fill(owl("o,o")), owl("-,-")] },
    thinking: { every: 3, frames: [owl("o,O", " ,_,?"), owl("O,o")] },
    reading: { every: 2, frames: [owl(u("o,.", "●,·", "◉,·")), owl(u(".,o", "·,●", "·,◉"))] },
    writing: { every: 1, frames: [owl("o,o", undefined, u("/)_)/", "/)_)•", "/)_)▪")), owl("o,o", undefined, u("/)_)-", "/)_)·", "/)_)▫"))] },
    tool: { every: 1, frames: [owl("o,o", undefined, u("/)*) ", "/)¤) ", "/)◆) ", "/)✱) ")), owl("o,o", undefined, u("/)+) ", "/)+) ", "/)◇) ", "/)✳) "))] },
    reviewing: { every: 4, frames: [owl(u("@,o", "○,•", "◎,•")), owl(u("o,@", "•,○", "•,◎"))] },
    waiting: { every: 3, frames: [owl("?,?", " ,_,!"), owl(u("?,.", "?,·"))] },
    error: { every: 3, frames: [owl(u("x,x", "×,×")), owl(u("x,x", "×,×"))], flash: true },
    off: { every: 1, frames: [owl("-,-")], dim: true },
  }[activity]
}

function gearFrames(activity, tier) {
  const u = tiered(tier)
  // Two positions of its teeth: alternated, the gear turns.
  const gear = (core, turned = false) => turned ? [" ^-.-^ ", `-( ${core} )-`, " v-'-v "] : [" .-^-. ", `<( ${core} )>`, " '-v-' "]
  return {
    idle: { every: 6, frames: [...Array(5).fill(gear(u("o", "•"))), gear(u(".", "·"))] },
    thinking: { every: 2, frames: [gear(u("o", "·", "◔")), gear(u("O", "•", "◑"), true), gear(u("o", "●", "◕")), gear(u("O", "•", "●"), true)] },
    reading: { every: 2, frames: [gear(u(".", "·", "◔")), gear(u("o", "•", "◑")), gear(u("O", "●", "◕")), gear(u("@", "○", "●"))] },
    // Its core fills as it writes, from a line to a full bar.
    writing: { every: 1, frames: [gear(u("_", "_", undefined, "▁")), gear(u(".", "·", undefined, "▃")), gear(u("-", "-", undefined, "▅")), gear(u("^", "¯", undefined, "▇"))] },
    tool: { every: 1, frames: [gear(u("*", "¤", "◆", "✱")), gear(u("+", "+", "◇", "✳"), true)] },
    reviewing: { every: 4, frames: [gear(u("@", "○", "◎")), gear(u("@", "○", "◎"), true)] },
    waiting: { every: 3, frames: [gear("?"), gear(" ")] },
    error: { every: 3, frames: [gear(u("x", "×")), gear(u("x", "×"))], flash: true },
    off: { every: 1, frames: [gear(u(".", "·"))], dim: true },
  }[activity]
}

function flaskFrames(activity, tier) {
  const u = tiered(tier)
  // An alchemist's flask: a narrow neck over a widening body with a potion rippling in it. Bubbles
  // rise through the potion and up the neck; with an idea, a spark fizzes in the neck, the potion
  // boils and froth spills over its mouth.
  const look = u({ wall: "|", left: "/", right: "\\", base: "/_____\\" }, undefined, { wall: "│", left: "╱", right: "╲", base: "╱_____╲" }, { wall: "│", left: "╱", right: "╲", base: "▟█████▙" })
  const ripple = u("~", "~", "≈")
  const bubble = u("o", "°", "◦")
  // The potion's surface, with a bubble at one of its three cells.
  const potion = (at) => [0, 1, 2].map((cell) => cell === at ? bubble : ripple).join("")
  // froth: what spills beside the neck, left and right; lit: the idea's highlight.
  const flask = (neck, surface = potion(), froth = "  ", lit = false) => {
    const tone = (cell) => cell === " " ? "d" : lit ? "h" : "b"
    return {
      rows: [` ${froth[0]}${look.wall}${neck}${look.wall}${froth[1]} `, ` ${look.left}${surface}${look.right} `, look.base],
      tones: [`d${tone(froth[0])}d${tone(neck)}d${tone(froth[1])}d`, `dd${lit ? "hhh" : "bbb"}dd`, "dbbbbbd"],
    }
  }
  const idea = flask(u("*", "*", "◆", "✦"), u("oOo", "°o°", "◦○◦"), u("''", "°°"), true)
  return {
    idle: { every: 6, frames: [...Array(3).fill(flask(" ")), flask(" ", potion(1)), flask(bubble), idea] },
    thinking: { every: 2, frames: [flask(" ", potion(0)), flask(" ", potion(2)), flask(bubble, potion(1)), idea] },
    reading: { every: 2, frames: [flask(u(".", "·", "◔")), flask(u("o", "•", "◑")), flask(u("O", "●", "◕")), flask(u("@", "○", "●"))] },
    writing: { every: 1, frames: [flask(bubble, potion(0), u("' ", "° ")), flask(u(".", "·"), potion(2), u(" '", " °"))] },
    tool: { every: 1, frames: [flask(u("*", "¤", "◆", "✱")), flask(u("+", "+", "◇", "✳"))] },
    reviewing: { every: 4, frames: [flask(u("@", "○", "◎"), undefined, undefined, true), flask(u("@", "○", "◎"))] },
    waiting: { every: 3, frames: [flask("?"), flask(" ")] },
    error: { every: 3, frames: [flask(u("x", "×")), flask(u("x", "×"))], flash: true },
    off: { every: 1, frames: [flask(" ", u("---", undefined, "───"))], dim: true },
  }[activity]
}

// The extra packs: a knight's helm, a ghost, a drone, a skull, a brass robot, a starship's delta
// badge, a machine cube and a starship seen from the front.
function knightFrames(activity, tier) {
  const u = tiered(tier)
  // A great helm under its crest; eyes glint through the visor's slit.
  const helm = (visor, crest = u("^", undefined, "▲")) => u(["  _" + crest + "_  ", ` [${visor}] `, "  \\_/  "], undefined,
    [` ╭─${crest}─╮ `, ` │${visor}│ `, " ╰╮ ╭╯ "], [`  ▄${crest}▄  `, ` ▐${visor}▌ `, " ▝▙▄▟▘ "])
  return {
    idle: { every: 6, frames: [...Array(5).fill(helm(u("=+=", "=¦=", "═╪═"))), helm(u("o+o", "•¦•", "•╪•"))] },
    thinking: { every: 2, frames: [helm(u("o+o", "•¦•", "•╪•")), helm(u("o+o", "•¦•", "•╪•"), u("'", "°", "△"))] },
    reading: { every: 2, frames: [helm(u("o+=", "•¦=", "•╪═")), helm(u("o+o", "•¦•", "•╪•")), helm(u("=+o", "=¦•", "═╪•")), helm(u("o+o", "•¦•", "•╪•"))] },
    writing: { every: 1, frames: [helm(u("o+o", "•¦•", "•╪•"), u("*", "*", "◆", "✦")), helm(u("o+o", "•¦•", "•╪•"))] },
    tool: { every: 1, frames: [helm(u("=#=", "=¤=", "═╬═")), helm(u("=+=", "=¦=", "═╪═"))] },
    reviewing: { every: 4, frames: [helm(u("@+o", "○¦•", "◉╪•")), helm(u("o+@", "•¦○", "•╪◉"))] },
    waiting: { every: 3, frames: [helm(u("?+?", "?¦?", "?╪?")), helm(u("?+.", "?¦·", "?╪·"))] },
    error: { every: 3, frames: [helm(u("x+x", "×¦×", "×╪×")), helm(u("x+x", "×¦×", "×╪×"))], flash: true },
    off: { every: 1, frames: [helm(u("=+=", "=¦=", "═╪═"))], dim: true },
  }[activity]
}

function ghostFrames(activity, tier) {
  const u = tiered(tier)
  // Its hem ripples as it floats: the two tails alternate.
  const ghost = (eyes, ripple = false) => u([" .-. ", `(${eyes})`, ripple ? " VvV " : " vVv "], undefined, undefined, [" ▄▄▄ ", `▌${eyes}▐`, ripple ? "▄▀▄▀▄" : "▀▄▀▄▀"])
  const float = (eyes) => [ghost(eyes), ghost(eyes, true)]
  return {
    idle: { every: 4, frames: [...float(u("o o", "• •")), ...float(u("o o", "• •")), ghost("- -"), ghost(u("o o", "• •"), true)] },
    thinking: { every: 2, frames: [ghost(u("o o", "° °")), ghost(u("O O", "• •"), true)] },
    reading: { every: 2, frames: [ghost(u("oo ", "•• ")), ghost(u("o o", "• •"), true), ghost(u(" oo", " ••")), ghost(u("o o", "• •"), true)] },
    writing: { every: 1, frames: float("^ ^") },
    tool: { every: 1, frames: [ghost(u("* *", "¤ ¤", "◆ ◆", "✱ ✱")), ghost(u("+ +", "+ +", "◇ ◇", "✳ ✳"), true)] },
    reviewing: { every: 4, frames: [ghost(u("@ o", "○ •", "◉ •")), ghost(u("o @", "• ○", "• ◉"), true)] },
    waiting: { every: 3, frames: [ghost("? ?"), ghost(u("? .", "? ·"), true)] },
    error: { every: 3, frames: [ghost(u("x x", "× ×")), ghost(u("x x", "× ×"))], flash: true },
    off: { every: 1, frames: [ghost("- -")], dim: true },
  }[activity]
}

function droneFrames(activity, tier) {
  const u = tiered(tier)
  // Landed on its legs at rest; aloft, its rotors turn and its legs fold.
  const drone = (eye, { aloft = false, spin = false, under } = {}) => [
    spin ? u("=-+ +-=", undefined, "═─╤ ╤─═") : u("-=+ +=-", undefined, "─═╤ ╤═─"),
    u(`'-(${eye})-'`, undefined, `╰─(${eye})─╯`),
    under ?? (aloft ? u("  ' '  ", undefined, "  ╵ ╵  ") : u("  / \\  ", undefined, "  ╱ ╲  ")),
  ]
  const fly = (eyes, under) => eyes.flatMap((eye) => [drone(eye, { aloft: true, under }), drone(eye, { aloft: true, spin: true, under })])
  return {
    idle: { every: 6, frames: [...Array(5).fill(drone(u("o", "●", "◉"))), drone(u("-", "-", "─"))] },
    thinking: { every: 1, frames: fly([u("o", "●", "◉"), u("O", "○", "◎")]) },
    reading: { every: 1, frames: fly([u(".", "·", "◔"), u("o", "•", "◑"), u("O", "●", "◕"), u("@", "○", "●")]) },
    writing: { every: 1, frames: [...fly([u("o", "●", "◉")], u("  'v'  ", undefined, "  ╵▾╵  ")), ...fly([u("o", "●", "◉")], u("  '.'  ", "  '·'  ", "  ╵▿╵  "))] },
    tool: { every: 1, frames: fly([u("*", "¤", "◆", "✱"), u("+", "+", "◇", "✳")]) },
    reviewing: { every: 3, frames: fly([u("@", "○", "◎"), u("o", "●", "◉")]) },
    waiting: { every: 3, frames: [drone("?"), drone(" ")] },
    error: { every: 3, frames: [drone(u("x", "×")), drone(u("x", "×"))], flash: true },
    off: { every: 1, frames: [drone(u(".", "·"))], dim: true },
  }[activity]
}

function skullFrames(activity, tier) {
  const u = tiered(tier)
  // Its sockets glow; its jaw chatters as it writes.
  const skull = (left, right, open = false) => u([" .---. ", `( ${left}^${right} )`, open ? " 'VVV' " : " 'vvv' "], undefined, undefined,
    [" ▄▀▀▀▄ ", `▐ ${left}▲${right} ▌`, open ? " ▀╨╨╨▀ " : " ▀┬┬┬▀ "])
  const dark = u("o", "●")
  const glow = u("O", "○", "◉")
  return {
    idle: { every: 6, frames: [...Array(5).fill(skull(dark, dark)), skull(glow, glow)] },
    thinking: { every: 2, frames: [skull(glow, glow), skull(dark, dark)] },
    reading: { every: 2, frames: [skull(glow, dark), skull(dark, glow)] },
    writing: { every: 1, frames: [skull(glow, glow), skull(glow, glow, true)] },
    tool: { every: 1, frames: [skull(u("*", "¤", "◆", "✱"), u("*", "¤", "◆", "✱")), skull(u("+", "+", "◇", "✳"), u("+", "+", "◇", "✳"))] },
    reviewing: { every: 4, frames: [skull(u("@", "○", "◎"), dark), skull(dark, u("@", "○", "◎"))] },
    waiting: { every: 3, frames: [skull("?", "?"), skull("?", u(".", "·"))] },
    error: { every: 3, frames: [skull(u("x", "×"), u("x", "×"), true), skull(u("x", "×"), u("x", "×"), true)], flash: true },
    off: { every: 1, frames: [skull(u(".", "·"), u(".", "·"))], dim: true },
  }[activity]
}

function brassbotFrames(activity, tier) {
  const u = tiered(tier)
  // A can-shaped head: a ball on a short antenna, a wide visor and a grille mouth that talks as it writes.
  const bot = (eyes, { ball = u("o", "●"), shut = false } = {}) => u(
    [` .-${ball}-. `, `|[${eyes}]|`, shut ? " '===' " : " '###' "], undefined,
    [` ╭─${ball}─╮ `, `│[${eyes}]│`, shut ? " ╰═══╯ " : " ╰╪╪╪╯ "])
  const blink = u("- -", undefined, "▬ ▬")
  return {
    idle: { every: 6, frames: [...Array(5).fill(bot(u("o o", "• •"))), bot(blink)] },
    thinking: { every: 2, frames: [bot(blink), bot(blink, { ball: u(".", "○") })] },
    reading: { every: 2, frames: [bot(u("oo ", "•• ")), bot(u("o o", "• •")), bot(u(" oo", " ••")), bot(u("o o", "• •"))] },
    writing: { every: 1, frames: [bot(u("o o", "• •")), bot(u("o o", "• •"), { shut: true })] },
    tool: { every: 1, frames: [bot(u("O O", "● ●", "◉ ◉"), { ball: u("*", "¤", "◆", "✱") }), bot(u("O O", "● ●", "◉ ◉"), { ball: u("+", "+", "◇", "✳") })] },
    reviewing: { every: 4, frames: [bot(u("- o", "- •", "▬ •")), bot(u("o -", "• -", "• ▬"))] },
    waiting: { every: 3, frames: [bot("? ?"), bot(u("? .", "? ·"))] },
    error: { every: 3, frames: [bot(u("x x", "× ×")), bot(u("x x", "× ×"))], flash: true },
    off: { every: 1, frames: [bot(u(". .", "· ·"), { shut: true })], dim: true },
  }[activity]
}

function deltaFrames(activity, tier) {
  const u = tiered(tier)
  // A delta badge with a star; it chirps in rings, sent out as it thinks and writes, coming in as it reads.
  const delta = (core, ring = 0, tip = u("^", undefined, "▲")) => [`   ${tip}   `, `${["  ", " (", "( "][ring]}${u(`/${core}\\`, undefined, `◢${core}◣`)}${["  ", ") ", " )"][ring]}`, u(" /' '\\ ", undefined, " ◢◤ ◥◣ ")]
  const star = u("*", "*", "◆", "✦")
  const spark = u("+", "+", "◇", "✧")
  const dull = u("'", "°", "△")
  return {
    idle: { every: 6, frames: [...Array(5).fill(delta(star)), delta(spark)] },
    thinking: { every: 2, frames: [delta(star), delta(star, 1), delta(spark, 2)] },
    reading: { every: 2, frames: [delta(star, 2), delta(star, 1), delta(spark)] },
    writing: { every: 1, frames: [delta(star), delta(star, 1), delta(star, 2)] },
    tool: { every: 1, frames: [delta(u("*", "¤", "◆", "✱")), delta(u("+", "+", "◇", "✳"), 0, dull)] },
    reviewing: { every: 4, frames: [delta(u("@", "○", "◎")), delta(u("@", "○", "◎"), 0, dull)] },
    waiting: { every: 3, frames: [delta("?"), delta(" ")] },
    error: { every: 3, frames: [delta(u("x", "×")), delta(u("x", "×"))], flash: true },
    off: { every: 1, frames: [delta(u(".", "·"))], dim: true },
  }[activity]
}

function cubeFrames(activity, tier) {
  const u = tiered(tier)
  // A cube whose machinery shimmers on its face; lights cross it as it works.
  const cube = (face) => u(["  ____ ", " /___/|", `|${face}|/`], undefined, undefined, ["  ▁▁▁▁ ", " ╱▁▁▁╱│", `│${face}│╱`])
  return {
    idle: { every: 6, frames: [...Array(5).fill(cube(u("#:#:", undefined, undefined, "▓▒▓▒"))), cube(u("#:#o", "#:#•", undefined, "▓▒▓▪"))] },
    thinking: { every: 2, frames: [cube(u("#:#:", undefined, undefined, "▓▒▓▒")), cube(u(":#:#", undefined, undefined, "▒▓▒▓"))] },
    reading: { every: 1, frames: [cube(u("o:#:", "•:#:", undefined, "▪▒▓▒")), cube(u("#o#:", "#•#:", undefined, "▓▪▓▒")), cube(u("#:o:", "#:•:", undefined, "▓▒▪▒")), cube(u("#:#o", "#:#•", undefined, "▓▒▓▪"))] },
    writing: { every: 1, frames: [cube(u("o:o:", "•:•:", undefined, "▪▒▪▒")), cube(u(":o:o", ":•:•", undefined, "▒▪▒▪"))] },
    tool: { every: 1, frames: [cube(u("#*#:", "#¤#:", undefined, "▓✱▓▒")), cube(u("#:+:", undefined, undefined, "▓▒✳▒"))] },
    reviewing: { every: 4, frames: [cube(u("#@#:", "#○#:", undefined, "▓◎▓▒")), cube(u("#:@:", "#:○:", undefined, "▓▒◎▒"))] },
    waiting: { every: 3, frames: [cube(u("::?:", undefined, undefined, "▒▒?▒")), cube(u(":: :", undefined, undefined, "▒▒ ▒"))] },
    error: { every: 3, frames: [cube(u(":xx:", ":××:", undefined, "▒××▒")), cube(u(":xx:", ":××:", undefined, "▒××▒"))], flash: true },
    off: { every: 1, frames: [cube(u("....", "····", undefined, "░░░░"))], dim: true },
  }[activity]
}

function saucerFrames(activity, tier) {
  const u = tiered(tier)
  // A starship head-on: the saucer, the nacelles beside the neck and the hull below. At warp,
  // stars stream past and the nacelles glow.
  const ship = (hull, { scan, warp, stars = 0 } = {}) => [
    scan === undefined ? u("_.---._", undefined, "_.───._", "▁▄███▄▁") : u(["_.o--._", "_.-o-._", "_.--o._"], ["_.•--._", "_.-•-._", "_.--•._"], ["_.●──._", "_.─●─._", "_.──●._"], ["▁▄▓██▄▁", "▁▄█▓█▄▁", "▁▄██▓▄▁"])[scan],
    warp ? u("-- | --", undefined, "━━ ┃ ━━") : u("== | ==", undefined, "══ │ ══", "▬▬ ┃ ▬▬"),
    [`  ${u("\\", undefined, "╲")}${hull}${u("/", undefined, "╱")}  `, `${u(".", "·")} ${u("\\", undefined, "╲")}${hull}${u("/", undefined, "╱")} ${u(".", "·")}`, ` ${u(".", "·")}${u("\\", undefined, "╲")}${hull}${u("/", undefined, "╱")}${u(".", "·")} `][stars],
  ]
  const hull = u("o", "●")
  return {
    idle: { every: 6, frames: [...Array(5).fill(ship(hull)), ship(u("O", "○", "◉"))] },
    thinking: { every: 2, frames: [ship(hull), ship(u("O", "○", "◉"), { warp: true })] },
    reading: { every: 1, frames: [ship(hull, { scan: 0 }), ship(hull, { scan: 1 }), ship(hull, { scan: 2 }), ship(hull, { scan: 1 })] },
    writing: { every: 1, frames: [ship(hull, { warp: true, stars: 1 }), ship(hull, { warp: true, stars: 2 })] },
    tool: { every: 1, frames: [ship(u("*", "¤", "◆", "✦")), ship(u("+", "+", "◇", "✧"))] },
    reviewing: { every: 4, frames: [ship(u("@", "○", "◎")), ship(hull)] },
    waiting: { every: 3, frames: [ship("?"), ship(" ")] },
    error: { every: 3, frames: [ship(u("x", "×")), ship(u("x", "×"))], flash: true },
    off: { every: 1, frames: [ship(u(".", "·"))], dim: true },
  }[activity]
}

// The theme packs, which themes cast (src/theme.js): a fairy, a stone golem, a dragon, a wizard,
// a scarab, an octopus, a jellyfish, a fox, a cloud bird, a chomper and a slime.
function fairyFrames(activity, tier) {
  const u = tiered(tier)
  // A ball of light on four wings, beating up and down.
  const fairy = (core, down = false) => down ? ["     ", u(`>(${core})<`, undefined, undefined, `≻(${core})≺`), u(" / \\ ", undefined, " ╱ ╲ ")] : [u(" \\ / ", undefined, " ╲ ╱ "), `-(${core})-`, u("  '  ", "  ·  ", undefined, "  ˙  ")]
  const flap = (cores) => cores.flatMap((core) => [fairy(core), fairy(core, true)])
  return {
    idle: { every: 4, frames: flap([u("o", "●")]) },
    thinking: { every: 1, frames: flap([u("o", "●"), u("O", "○", "◉")]) },
    reading: { every: 1, frames: flap([u(".", "·", "◔"), u("o", "•", "◑"), u("O", "●", "◕"), u("@", "○", "●")]) },
    writing: { every: 1, frames: flap([u("*", "*", "◆", "✦"), u("+", "+", "◇", "✧")]) },
    tool: { every: 1, frames: flap([u("*", "¤", "◆", "✱"), u("+", "+", "◇", "✳")]) },
    reviewing: { every: 3, frames: flap([u("@", "○", "◎")]) },
    waiting: { every: 3, frames: [fairy("?"), fairy(" ")] },
    error: { every: 3, frames: [fairy(u("x", "×"), true), fairy(u("x", "×"), true)], flash: true },
    off: { every: 1, frames: [fairy(u(".", "·"), true)], dim: true },
  }[activity]
}

function golemFrames(activity, tier) {
  const u = tiered(tier)
  // A block of stone whose rune eyes glow; it stamps from foot to foot as it works.
  const golem = (eyes, step = false) => u([" _____ ", `[|${eyes}|]`, step ? " |_ _| " : " |_|_| "], undefined, undefined, [" ▄▄▄▄▄ ", `▐█${eyes}█▌`, step ? " ▀▀█▀▀ " : " ▀█▀█▀ "])
  const rune = u("* *", "● ●", "◆ ◆")
  const faded = u("+ +", "○ ○", "◇ ◇")
  return {
    idle: { every: 6, frames: [...Array(5).fill(golem(u("o o", "• •"))), golem("- -")] },
    thinking: { every: 2, frames: [golem(rune), golem(faded)] },
    reading: { every: 2, frames: [golem(u("* o", "● •", "◆ •")), golem(u("o *", "• ●", "• ◆"))] },
    writing: { every: 1, frames: [golem(rune), golem(rune, true)] },
    tool: { every: 1, frames: [golem(u("# #", "¤ ¤", "◆ ◆", "✱ ✱")), golem(u("+ +", "+ +", "◇ ◇", "✳ ✳"), true)] },
    reviewing: { every: 4, frames: [golem(u("@ o", "○ •", "◎ •")), golem(u("o @", "• ○", "• ◎"))] },
    waiting: { every: 3, frames: [golem("? ?"), golem(u("? .", "? ·"))] },
    error: { every: 3, frames: [golem(u("x x", "× ×")), golem(u("x x", "× ×"))], flash: true },
    off: { every: 1, frames: [golem(u(". .", "· ·"))], dim: true },
  }[activity]
}

function dragonFrames(activity, tier) {
  const u = tiered(tier)
  // A horned head breathing to its right: smoke at rest, fire as it writes.
  const dragon = (eyes, breath = "  ") => u(["^___^  ", `|${eyes}|${breath}`, " \\vv/  "], undefined, ["▲───▲  ", `│${eyes}│${breath}`, " ╲▼▼╱  "], ["▲▄▄▄▲  ", `█${eyes}█${breath}`, " ▀▼▼▀  "])
  const eyes = u("@ @", "● ●", "◉ ◉")
  const smoke = u(". ", "· ", undefined, "˚ ")
  return {
    idle: { every: 6, frames: [...Array(4).fill(dragon(eyes)), dragon(eyes, smoke), dragon(eyes, u(" o", " °"))] },
    thinking: { every: 2, frames: [dragon(eyes, "~ "), dragon(eyes, " ~")] },
    reading: { every: 2, frames: [dragon(u("@ o", "● •", "◉ •")), dragon(u("o @", "• ●", "• ◉"))] },
    writing: { every: 1, frames: [dragon(eyes, u("= ", "~ ", "≈ ")), dragon(eyes, u("=#", "~°", "≈~", "≈≋")), dragon(eyes, u("#=", "°~", "~≈", "≋≈"))] },
    tool: { every: 1, frames: [dragon(u("* *", "¤ ¤", "◆ ◆", "✱ ✱"), u("= ", "~ ", "≈ ")), dragon(u("+ +", "+ +", "◇ ◇", "✳ ✳"))] },
    reviewing: { every: 4, frames: [dragon(u("@ O", "○ ●", "◎ ◉")), dragon(u("O @", "● ○", "◉ ◎"))] },
    waiting: { every: 3, frames: [dragon("? ?"), dragon(u("? .", "? ·"))] },
    error: { every: 3, frames: [dragon(u("x x", "× ×"), smoke), dragon(u("x x", "× ×"), smoke)], flash: true },
    off: { every: 1, frames: [dragon("- -")], dim: true },
  }[activity]
}

function wizardFrames(activity, tier) {
  const u = tiered(tier)
  // A tall hat with a star on it, over a face; the star twinkles as it thinks.
  const wizard = (eyes, star = u("*", "*", "◆", "✦")) => u([`  /${star}\\  `, "_/___\\_", ` (${eyes}) `], undefined, [`  ╱${star}╲  `, "─╱───╲─", ` (${eyes}) `], [`  ╱${star}╲  `, "▁╱▁▁▁╲▁", ` (${eyes}) `])
  const eyes = u("o o", "• •")
  return {
    idle: { every: 6, frames: [...Array(5).fill(wizard(eyes)), wizard("- -")] },
    thinking: { every: 2, frames: [wizard(eyes), wizard(eyes, u("+", "+", "◇", "✧")), wizard(u("^ ^", "^ ^", undefined, "˘ ˘"), u("*", "*", "◆", "★"))] },
    reading: { every: 2, frames: [wizard(u("o  ", "•  ")), wizard(eyes), wizard(u("  o", "  •"))] },
    writing: { every: 1, frames: [wizard("^ ^", u("*", "*", "◆", "✦")), wizard("^ ^", u("+", "+", "◇", "✧")), wizard("^ ^", u(".", "·"))] },
    tool: { every: 1, frames: [wizard(eyes, u("#", "¤", "◆", "✱")), wizard(eyes, u("+", "+", "◇", "✳"))] },
    reviewing: { every: 4, frames: [wizard(u("@ o", "○ •", "◎ •")), wizard(u("o @", "• ○", "• ◎"))] },
    waiting: { every: 3, frames: [wizard("? ?", "?"), wizard(u("? .", "? ·"), " ")] },
    error: { every: 3, frames: [wizard(u("x x", "× ×")), wizard(u("x x", "× ×"))], flash: true },
    off: { every: 1, frames: [wizard("- -", u(".", "·"))], dim: true },
  }[activity]
}

function scarabFrames(activity, tier) {
  const u = tiered(tier)
  // A beetle seen from above; its legs walk as it works, a sun glints on its shell.
  const scarab = (left, right, step = false) => u(
    [step ? " /_^_\\ " : " \\_^_/ ", `-(${left}|${right})-`, step ? " \\'-'/ " : " /'-'\\ "], undefined,
    [step ? " ╱╭┴╮╲ " : " ╲╭┴╮╱ ", `${step ? "╶" : "─"}(${left}│${right})${step ? "╴" : "─"}`, step ? " ╲╰─╯╱ " : " ╱╰─╯╲ "],
    [step ? " ╱▄█▄╲ " : " ╲▄█▄╱ ", `${step ? "╶" : "─"}▐${left}║${right}▌${step ? "╴" : "─"}`, step ? " ╲▀▀▀╱ " : " ╱▀▀▀╲ "])
  const walk = (pairs) => pairs.flatMap(([left, right]) => [scarab(left, right), scarab(left, right, true)])
  const plate = u("#", "°", "■", "▓")
  const sun = u("o", "●")
  return {
    idle: { every: 6, frames: [...Array(5).fill(scarab(plate, plate)), scarab(plate, sun)] },
    thinking: { every: 2, frames: [scarab(sun, plate), scarab(plate, sun)] },
    reading: { every: 1, frames: walk([[u(".", "·", "◔"), plate], [plate, u("O", "●", "◕")]]) },
    writing: { every: 1, frames: walk([[plate, plate], [u(":", "·", "□", "▒"), u(":", "·", "□", "▒")]]) },
    tool: { every: 1, frames: walk([[u("*", "¤", "◆", "✱"), u("*", "¤", "◆", "✱")]]) },
    reviewing: { every: 4, frames: [scarab(u("@", "○", "◎"), plate), scarab(plate, u("@", "○", "◎"))] },
    waiting: { every: 3, frames: [scarab("?", "?"), scarab("?", u(".", "·"))] },
    error: { every: 3, frames: [scarab(u("x", "×"), u("x", "×")), scarab(u("x", "×"), u("x", "×"))], flash: true },
    off: { every: 1, frames: [scarab(u(".", "·", undefined, "░"), u(".", "·", undefined, "░"))], dim: true },
  }[activity]
}

function octopusFrames(activity, tier) {
  const u = tiered(tier)
  // A round head over eight curling arms that wave as it works.
  const octopus = (eyes, wave = false) => u([" .---. ", `( ${eyes} )`, wave ? " ()()( " : " )()() "], undefined, [" .---. ", `( ${eyes} )`, wave ? " ╰╯╰╯╰ " : " ╯╰╯╰╯ "])
  const swim = (eyes) => eyes.flatMap((pair) => [octopus(pair), octopus(pair, true)])
  const eyes = u("o o", "● ●", "◉ ◉")
  return {
    idle: { every: 5, frames: [octopus(eyes), octopus(eyes, true), octopus(eyes), octopus("- -", true)] },
    thinking: { every: 2, frames: swim([eyes, u("O O", "○ ○", "◔ ◔")]) },
    reading: { every: 2, frames: swim([u("o .", "● ·", "◉ ·"), u(". o", "· ●", "· ◉")]) },
    writing: { every: 1, frames: swim(["^ ^"]) },
    tool: { every: 1, frames: swim([u("* *", "¤ ¤", "◆ ◆", "✱ ✱"), u("+ +", "+ +", "◇ ◇", "✳ ✳")]) },
    reviewing: { every: 4, frames: [octopus(u("@ o", "○ ●", "◎ ◉")), octopus(u("o @", "● ○", "◉ ◎"), true)] },
    waiting: { every: 3, frames: [octopus("? ?"), octopus(u("? .", "? ·"))] },
    error: { every: 3, frames: [octopus(u("x x", "× ×")), octopus(u("x x", "× ×"))], flash: true },
    off: { every: 1, frames: [octopus("- -")], dim: true },
  }[activity]
}

function jellyfishFrames(activity, tier) {
  const u = tiered(tier)
  // A glowing bell trailing tentacles that drift as it pulses.
  const jelly = (glow, drift = false) => u([`.-${glow}-.`, "'|||'", drift ? " ;;; " : " ::: "], undefined, [`╭─${glow}─╮`, "╰┬┬┬╯", drift ? " ┊┊┊ " : " ╎╎╎ "])
  const pulse = (glows) => glows.flatMap((glow) => [jelly(glow), jelly(glow, true)])
  return {
    idle: { every: 5, frames: pulse([u("o", "•", "◦"), u(".", "·")]) },
    thinking: { every: 2, frames: pulse([u("o", "●"), u("O", "•", "◦")]) },
    reading: { every: 2, frames: pulse([u(".", "·", "◔"), u("o", "•", "◑"), u("O", "●", "◕"), u("@", "○", "●")]) },
    writing: { every: 1, frames: pulse([u("*", "*", "◆", "✦"), u("+", "+", "◇", "✧")]) },
    tool: { every: 1, frames: pulse([u("*", "¤", "◆", "✱"), u("+", "+", "◇", "✳")]) },
    reviewing: { every: 4, frames: pulse([u("@", "○", "◎")]) },
    waiting: { every: 3, frames: [jelly("?"), jelly(" ")] },
    error: { every: 3, frames: [jelly(u("x", "×")), jelly(u("x", "×"))], flash: true },
    off: { every: 1, frames: [jelly(u(".", "·"))], dim: true },
  }[activity]
}

function foxFrames(activity, tier) {
  const u = tiered(tier)
  // A pointed fox face over a muzzle, its tail curling at the side.
  const fox = (eyes, tail = u("~", "~", "≈")) => u([" /\\_/\\ ", ` \\${eyes}/ `, `  \\_/${tail} `], undefined, [" ╱╲_╱╲ ", ` ╲${eyes}╱ `, `  ╲_╱${tail} `])
  const wag = (eyes) => eyes.flatMap((pair) => [fox(pair), fox(pair, u("-", "-", "~", "∿"))])
  // The muzzle between the eyes: a dot in ASCII, a v in Latin-1, a solid triangle with shapes.
  const face = (left, right) => `${left}${u(".", "v", "▼")}${right}`
  return {
    idle: { every: 5, frames: [...wag([face(u("o", "•"), u("o", "•"))]), fox(face("-", "-"))] },
    thinking: { every: 2, frames: wag([face(u("o", "°"), u("O", "°"))]) },
    reading: { every: 2, frames: [fox(face(u("o", "•"), " ")), fox(face(u("o", "•"), u("o", "•"))), fox(face(" ", u("o", "•"))), fox(face(u("o", "•"), u("o", "•")))] },
    writing: { every: 1, frames: wag([face("^", "^")]) },
    tool: { every: 1, frames: wag([face(u("*", "¤", "◆", "✱"), u("*", "¤", "◆", "✱"))]) },
    reviewing: { every: 4, frames: [fox(face(u("@", "○", "◎"), u("o", "•"))), fox(face(u("o", "•"), u("@", "○", "◎")))] },
    waiting: { every: 3, frames: [fox(face("?", "?")), fox(face("?", u(".", "·")))] },
    error: { every: 3, frames: [fox(face(u("x", "×"), u("x", "×"))), fox(face(u("x", "×"), u("x", "×")))], flash: true },
    off: { every: 1, frames: [fox(face("-", "-"), " ")], dim: true },
  }[activity]
}

function birdFrames(activity, tier) {
  const u = tiered(tier)
  // A great bird riding the wind, wings up and wings out.
  const bird = (eye, out = false) => out
    ? [u("   _   ", undefined, undefined, "   ▄   "), u(`-=(${eye}>=-`, undefined, `─═(${eye}>═─`), u("   '   ", undefined, "   ╵   ")]
    : [u(" \\ _ / ", undefined, " ╲ _ ╱ ", " ╲ ▄ ╱ "), `  (${eye}>  `, u("   '   ", undefined, "   ╵   ")]
  const glide = (eyes) => eyes.flatMap((eye) => [bird(eye), bird(eye, true)])
  return {
    idle: { every: 6, frames: [...Array(5).fill(bird(u("o", "•"), true)), bird("-", true)] },
    thinking: { every: 2, frames: glide([u("o", "•"), u("O", "●", "◉")]) },
    reading: { every: 1, frames: glide([u(".", "·", "◔"), u("o", "•", "◑"), u("O", "●", "◕"), u("@", "○", "●")]) },
    writing: { every: 1, frames: glide([u("o", "•")]) },
    tool: { every: 1, frames: glide([u("*", "¤", "◆", "✱"), u("+", "+", "◇", "✳")]) },
    reviewing: { every: 3, frames: glide([u("@", "○", "◎")]) },
    waiting: { every: 3, frames: [bird("?", true), bird(" ", true)] },
    error: { every: 3, frames: [bird(u("x", "×"), true), bird(u("x", "×"), true)], flash: true },
    off: { every: 1, frames: [bird(u(".", "·"), true)], dim: true },
  }[activity]
}

function chomperFrames(activity, tier) {
  const u = tiered(tier)
  // A round chomper with an eye, eating its way along a row of dots. Its mouth opens wide (a
  // wedge from its lips out past its jaws), half (the lips alone) or shuts; ASCII and blocks
  // draw wide and half alike.
  const chomp = (mouth, dots = u(". ", "· "), eye = "•") => u(
    [" .--.  ", `(  ${mouth === "shut" ? "--" : "< "}${dots}`, " '--'  "],
    [mouth === "wide" ? " .--./ " : " .--.  ", `( ${eye} ${mouth === "shut" ? ")" : "<"}${dots}`, mouth === "wide" ? " `--´\\ " : " `--´  "],
    undefined, [" ▄██▄  ", `${mouth === "shut" ? "█████" : "██▀  "}${dots}`, " ▀██▀  "])
  // Writing, it bites into the dots one by one; with its eye, it also half-closes between bites.
  const eat = u([chomp("wide", ".."), chomp("shut", ". "), chomp("wide", ". "), chomp("shut", "  ")],
    [chomp("wide", "··"), chomp("half", "· "), chomp("shut", "· "), chomp("wide", "· "), chomp("half", "  "), chomp("shut", "  ")], undefined,
    [chomp("wide", "··"), chomp("shut", "· "), chomp("wide", "· "), chomp("shut", "  ")])
  return {
    idle: { every: 6, frames: [...Array(5).fill(chomp("shut", "  ")), chomp("half", "  ")] },
    thinking: { every: 2, frames: [chomp("wide", "  "), chomp("shut", "  ")] },
    reading: { every: 2, frames: [chomp("wide", u(". ", "· ", "◔ ")), chomp("wide", u("o ", "• ", "◑ ")), chomp("wide", u("O ", "● ", "◕ ")), chomp("wide", u("@ ", "○ ", "● "))] },
    writing: { every: 1, frames: eat },
    tool: { every: 1, frames: [chomp("wide", u("* ", "¤ ", "◆ ", "✱ ")), chomp("shut", u("+ ", "+ ", "◇ ", "✳ "))] },
    reviewing: { every: 4, frames: [chomp("wide", u("@ ", "○ ", "◎ ")), chomp("shut", u("@ ", "○ ", "◎ "))] },
    waiting: { every: 3, frames: [chomp("half", "? "), chomp("shut", "  ")] },
    error: { every: 3, frames: [chomp("wide", u("x ", "× "), "×"), chomp("wide", u("x ", "× "), "×")], flash: true },
    off: { every: 1, frames: [chomp("shut", "  ", "-")], dim: true },
  }[activity]
}

function slimeFrames(activity, tier) {
  const u = tiered(tier)
  // A jelly blob that wobbles, tall then wide.
  const slime = (eyes, wide = false) => u(["  _  ", `(${eyes})`, wide ? "'---'" : " '-' "], ["  _  ", `(${eyes})`, wide ? "`---´" : " `-´ "], undefined,
    [" ▗▄▖ ", wide ? `▟${eyes}▙` : `▐${eyes}▌`, wide ? "▀▀▀▀▀" : " ▀▀▀ "])
  const wobble = (eyes) => eyes.flatMap((pair) => [slime(pair), slime(pair, true)])
  return {
    idle: { every: 5, frames: [...wobble([u("o o", "• •")]), slime("- -", true)] },
    thinking: { every: 2, frames: wobble([u("o O", "° °")]) },
    reading: { every: 2, frames: [slime(u("oo ", "•• "), true), slime(u("o o", "• •"), true), slime(u(" oo", " ••"), true), slime(u("o o", "• •"), true)] },
    writing: { every: 1, frames: wobble(["^ ^"]) },
    tool: { every: 1, frames: wobble([u("* *", "¤ ¤", "◆ ◆", "✱ ✱")]) },
    reviewing: { every: 4, frames: [slime(u("@ o", "○ •", "◎ •"), true), slime(u("o @", "• ○", "• ◎"), true)] },
    waiting: { every: 3, frames: [slime("? ?", true), slime(u("? .", "? ·"), true)] },
    error: { every: 3, frames: [slime(u("x x", "× ×"), true), slime(u("x x", "× ×"), true)], flash: true },
    off: { every: 1, frames: [slime("- -", true)], dim: true },
  }[activity]
}

// Ring packs: a frame is the ring plus a core; tones move around the ring. Each tier draws the
// ring with its own glyphs, plainest first.
const RING = {
  orb: { looks: [[" .-. ", "(   )", " '-' "], [" .-. ", "(   )", " `-´ "], undefined, [" ▗▄▖ ", "▐   ▌", " ▝▀▘ "]],
    core: [2, 1], ring: [[1, 0], [2, 0], [3, 0], [4, 1], [3, 2], [2, 2], [1, 2], [0, 1]] },
  glyph: { looks: [["+-+", "| |", "+-+"], [".-.", "( )", "`-´"], ["╭─╮", "│ │", "╰─╯"]], core: [1, 1], ring: [[0, 0], [1, 0], [2, 0], [2, 1], [2, 2], [1, 2], [0, 2], [0, 1]] },
}
// Each state's cores per tier, plainest first.
const RING_STATES = {
  idle: { every: 6, core: [["o", "o", "o", "O"], ["●", "●", "●", "○"], ["●", "●", "●", "◉"]] },
  thinking: { every: 1, core: [["o"], ["●"]], spin: 1 },
  reading: { every: 2, core: [[".", "o", "O", "@"], ["·", "•", "●", "○"], ["◔", "◑", "◕", "●"]], fill: true },
  writing: { every: 1, core: [["o", "O"], ["●", "•"], ["●", "◉"]], pulse: true },
  tool: { every: 1, core: [["*", "+"], ["¤", "+"], ["◆", "◇"], ["✱", "✳"]], spin: 2 },
  reviewing: { every: 1, core: [["@"], ["○"], ["◎"]], spin: 1 },
  waiting: { every: 3, core: [["?", " "]] },
  error: { every: 3, core: [["x", "x"], ["×", "×"]], flash: true },
  off: { every: 1, core: [["."], ["·"]], dim: true },
}

function ringFrames(pack, activity, tier, icon) {
  const shape = RING[pack]
  const state = RING_STATES[activity]
  const box = tiered(tier)(...shape.looks)
  const own = tiered(tier)(...state.core)
  const cores = pack !== "glyph" || ["waiting", "error"].includes(activity) ? own : [oneCell(icon, tier)]
  const steps = state.spin ? shape.ring.length / state.spin : state.fill ? shape.ring.length : state.pulse || state.flash ? 2 : 1
  const count = Math.max(steps, cores.length)
  const frames = Array.from({ length: count }, (_, step) => {
    const tones = box.map((row) => [...row].map(() => "d"))
    shape.ring.forEach(([x, y], i) => {
      if (state.spin) {
        const n = shape.ring.length
        // Cells behind the head: 0 = head, 1-2 = trail.
        const age = (((step * state.spin - i) % n) + n) % n
        tones[y][x] = age === 0 ? "h" : age < 3 ? "b" : "d"
      }
      if (state.fill) tones[y][x] = i <= step % shape.ring.length ? "b" : "d"
      if ((state.pulse || state.flash) && step % 2 === 0) tones[y][x] = state.flash ? "h" : "b"
    })
    const rows = box.map((row) => [...row])
    rows[shape.core[1]][shape.core[0]] = cores[step % cores.length]
    tones[shape.core[1]][shape.core[0]] = state.dim ? "d" : state.flash && step % 2 ? "d" : "h"
    return { rows: rows.map((row) => row.join("")), tones: tones.map((row) => row.join("")) }
  })
  return { width: cellWidth(box[0]), every: state.every, frames }
}

// Main's eye: a scanner sweeping across a visor's slit, as a Cylon's does. The head is
// highlighted with a glow either side; writing drags a comet's tail, reading lights the visor
// above and below the head and reviewing lingers at each end. Idle, a dim eye drifts slowly.
const EYE_STATES = {
  idle: { every: 3, path: [0, 1, 2, 3, 4, 3, 2, 1], dim: true },
  thinking: { every: 1, path: [0, 1, 2, 3, 4, 3, 2, 1] },
  reading: { every: 1, path: [0, 1, 2, 3, 4, 3, 2, 1], beam: true },
  writing: { every: 1, path: [0, 1, 2, 3, 4, 3, 2, 1], comet: true },
  tool: { every: 1, path: [0, 2, 4, 2] },
  reviewing: { every: 2, path: [0, 0, 1, 2, 3, 4, 4, 3, 2, 1] },
}

function eyeFrames(activity, tier) {
  // The visor's slit is a row of dots the scanner lights: a ● head with • either side.
  const scan = { slit: "·", glow: "•", tail: "•", trail: "·", head: "●", cross: "×" }
  const look = tiered(tier)(
    { top: ".-----.", left: "|", right: "|", bottom: "'-----'", slit: "-", glow: "=", tail: "~", trail: "=", head: "O", cross: "x" },
    { top: " _____ ", left: "(", right: ")", bottom: " ¯¯¯¯¯ ", ...scan },
    { top: "╭─────╮", left: "│", right: "│", bottom: "╰─────╯", ...scan },
    { top: "▗▄▄▄▄▄▖", left: "▐", right: "▌", bottom: "▝▀▀▀▀▀▘", ...scan })
  const frame = (cells, tones, lit = -1) => ({
    rows: [look.top, `${look.left}${cells.join("")}${look.right}`, look.bottom],
    tones: [0, 1, 2].map((row) => row === 1 ? `d${tones.join("")}d` : Array.from({ length: 7 }, (_, x) => x === lit ? "h" : "d").join("")),
  })
  const still = (center, tone) => frame([0, 1, 2, 3, 4].map((x) => x === 2 ? center : look.slit), [0, 1, 2, 3, 4].map((x) => x === 2 ? tone : "d"))
  if (activity === "waiting") return { width: 7, every: 3, frames: [still("?", "h"), still("?", "d")] }
  // Error flashes the whole visor, as the sprite packs do.
  if (activity === "error") return { width: 7, every: 3, frames: [{ rows: still(look.cross, "h").rows, tones: ["h".repeat(7), "h".repeat(7), "h".repeat(7)] }, still(look.cross, "d")] }
  if (activity === "off") return { width: 7, every: 1, frames: [still(look.slit, "d")] }
  const state = EYE_STATES[activity]
  return { width: 7, every: state.every, frames: state.path.map((head, step) => {
    // The comet's tail trails behind the way the head moves.
    const back = Math.sign(head - state.path[(step + state.path.length - 1) % state.path.length]) || 1
    const cells = [0, 1, 2, 3, 4].map((x) => {
      if (x === head) return [state.dim ? look.glow : look.head, state.dim ? "b" : "h"]
      if (state.dim) return [look.slit, "d"]
      if (state.comet) return x === head - back ? [look.tail, "b"] : x === head - 2 * back ? [look.trail, "b"] : [look.slit, "d"]
      return Math.abs(x - head) === 1 ? [look.glow, "b"] : [look.slit, "d"]
    })
    return frame(cells.map((cell) => cell[0]), cells.map((cell) => cell[1]), state.beam ? head + 1 : -1)
  }) }
}

// A wide or empty icon would break the fixed-width rows.
// An agent's icon as one cell in a tier (or true for ASCII, false for full): fit (glyphFitter)
// replaces an icon the font lacks; without one, an icon outside the tier is spelled in ASCII, and
// an unknown one as "o".
export function oneCell(icon, tier = false, fit) {
  const own = tierFrom(tier === true, tier)
  if (own === "ascii") return typeof icon === "string" && /^[\x21-\x7e]$/.test(icon) ? icon : ASCII_ICONS[icon] ?? "o"
  const drawn = typeof icon === "string" && cellWidth(icon) === 1 ? icon : "◆"
  const fitted = fit?.glyph(drawn)
  if (fitted !== undefined && fitted !== "?") return fitted
  return own === "full" || (drawn.trim() !== "" && inTier(drawn, own)) ? drawn : ASCII_ICONS[drawn] ?? "o"
}
const ASCII_ICONS = { "●": "o", "◆": "*", "★": "*", "✦": "+", "⚒": "T", "✎": "/", "◎": "@", "✓": "v", "✱": "%", "☾": "(", "♞": "k", "▲": "^", "■": "#", "❖": "&", "⬢": "#", "☀": "O" }

// Error alternates highlighted and dimmed frames so it flashes; off stays dimmed.
const sprites = (frames, flash, dim, lit) => frames.map((frame, i) => sprite(frame.rows ?? frame, flash && i % 2 === 0, dim || (flash && i % 2 === 1), frame.lit ?? lit, frame.tones))

const cache = new Map()
const customCache = new WeakMap()
const fittedCache = new WeakMap()
// tier: the glyph tier the terminal's font draws (src/font-tier.js); without one, ascii (an
// ASCII design) draws ascii and anything else full. fit (glyphFitter) then replaces each
// character the terminal would not draw itself, so a font lacking an extra gets its fallback.
export function avatarFrames(pack, activity, { ascii = false, tier, fit, icon = "◆", custom } = {}) {
  const set = drawnFrames(pack, activity, tierFrom(ascii, tier), icon, custom, fit)
  if (!fit) return set
  const known = fittedCache.get(fit) ?? new WeakMap()
  fittedCache.set(fit, known)
  if (!known.has(set)) known.set(set, freeze({ ...set, frames: set.frames.map((frame) => ({ ...frame, rows: frame.rows.map((row) => [...row].map(fit.glyph).join("")) })) }))
  return known.get(set)
}

function drawnFrames(pack, activity, tier, icon, custom, fit) {
  if (custom && typeof custom === "object") {
    const entry = customCache.get(custom) ?? { usable: checkAvatar(custom).length === 0, fits: new Map(), frames: new Map() }
    customCache.set(custom, entry)
    // A user avatar is drawn in a tier that has every character of it, or through a fitter that
    // replaces what the font lacks (never in ASCII, which must stay plain); otherwise the pack.
    const key = `${tier}|${Boolean(fit)}`
    if (entry.usable && !entry.fits.has(key)) entry.fits.set(key, tier === "full" || (Boolean(fit) && tier !== "ascii")
      || Object.values(custom.states).every((state) => state.frames.every((frame) => frame.every((row) => [...row].every((char) => inTier(char, tier))))))
    if (entry.usable && entry.fits.get(key)) {
      if (!entry.frames.has(activity)) entry.frames.set(activity, freeze(customFrames(custom, activity)))
      return entry.frames.get(activity)
    }
  }
  const key = `${pack}|${activity}|${tier}|${pack === "glyph" ? oneCell(icon, tier) : ""}`
  if (cache.has(key)) return cache.get(key)
  const result = freeze(pack === "eye" ? eyeFrames(activity, tier) : RING[pack] ? ringFrames(pack, activity, tier, icon) : spriteFrames(pack, activity, tier))
  cache.set(key, result)
  return result
}

// The sprite packs: how each draws its frames and how wide they are.
// lit: the rows' tones when the pack's frames do not carry their own.
const SPRITES = { bot: [botFrames, 5], critter: [critterFrames, 7], sage: [sageFrames, 5], gear: [gearFrames, 7], flask: [flaskFrames, 7],
  knight: [knightFrames, 7], ghost: [ghostFrames, 5], drone: [droneFrames, 7, ["b", "b", "d"]], skull: [skullFrames, 7], brassbot: [brassbotFrames, 7],
  delta: [deltaFrames, 7, ["b", "b", "b"]], cube: [cubeFrames, 7, ["d", "d", "b"]], saucer: [saucerFrames, 7, ["b", "d", "b"]],
  fairy: [fairyFrames, 5, ["b", "h", "b"]], golem: [golemFrames, 7], dragon: [dragonFrames, 7, ["b", "b", "d"]], wizard: [wizardFrames, 7, ["b", "d", "b"]],
  scarab: [scarabFrames, 7], octopus: [octopusFrames, 7, ["d", "b", "b"]], jellyfish: [jellyfishFrames, 5, ["b", "d", "b"]], fox: [foxFrames, 7],
  bird: [birdFrames, 7], chomper: [chomperFrames, 7, ["b", "b", "b"]], slime: [slimeFrames, 5, ["d", "b", "b"]] }

function spriteFrames(pack, activity, tier) {
  const set = SPRITES[pack][0](activity, tier)
  return { width: SPRITES[pack][1], every: set.every, frames: sprites(set.frames, set.flash, set.dim, SPRITES[pack][2]) }
}

// Cached frames are shared by every repaint, so a consumer must not be able to change them.
function freeze(set) {
  set.frames.forEach((frame) => { Object.freeze(frame.rows); Object.freeze(frame.tones); Object.freeze(frame) })
  Object.freeze(set.frames)
  return Object.freeze(set)
}

export function avatarFrame(pack, activity, tick, options) {
  const set = avatarFrames(pack, activity, options)
  return set.frames[Math.floor(tick / set.every) % set.frames.length]
}

// The one-cell form per tier: the agent's icon while idle, a spinner while thinking, otherwise a
// glyph per activity. A tier without its own wears the one below it.
const MINI = [
  { reading: [".", "o", "O", "@"], writing: ["_", ".", "-", "^", "-", "."], tool: ["*", "+"], reviewing: ["@", "o"], waiting: ["?", " "], error: ["x"], off: ["."], spinner: ["|", "/", "-", "\\"] },
  { reading: ["·", "•", "●", "○"], writing: ["_", "·", "-", "¯", "-", "·"], tool: ["¤", "+"], reviewing: ["○", "•"], waiting: ["?", " "], error: ["×"], off: ["·"], spinner: ["|", "/", "-", "\\"] },
  { reading: ["◔", "◑", "◕", "●"], writing: ["_", "·", "-", "¯", "-", "·"], tool: ["◆", "◇"], reviewing: ["◎", "○"], waiting: ["?", " "], error: ["×"], off: ["·"], spinner: ["◐", "◓", "◑", "◒"] },
  { reading: ["◔", "◑", "◕", "●"], writing: ["▁", "▃", "▅", "▇", "▅", "▃"], tool: ["✱", "✳"], reviewing: ["◎", "○"], waiting: ["?", " "], error: ["×"], off: ["·"], spinner: ["⠋", "⠙", "⠹", "⠸"] },
]

// tier and fit as for avatarFrames; a spinner passed in comes from the design, already fitted.
export function miniGlyph(activity, tick, { ascii = false, tier, fit, icon = "◆", spinner } = {}) {
  const own = tierFrom(ascii, tier)
  const mini = tiered(own)(...MINI)
  const fitted = (glyph) => fit ? fit.glyph(glyph) : glyph
  if (activity === "idle") return oneCell(icon, own, fit)
  if (activity === "thinking") return spinner ? spinner[tick % spinner.length] : fitted(mini.spinner[tick % mini.spinner.length])
  const frames = mini[activity] ?? [oneCell(icon, own, fit)]
  return fitted(frames[Math.floor(tick / 2) % frames.length])
}

// The pack an agent wears without an avatar of its own or its role's: the theme's cast's for its
// role (checkCast), else the role's own.
export function roleAvatar(item, cast) {
  if (item.main || item.role === "coordinator") return cast?.main ?? ROLE_PACKS.main
  if (item.kind && item.kind !== "agent") return "glyph"
  return item.role === "coder" ? cast?.coder ?? ROLE_PACKS.coder : cast?.reviewer ?? ROLE_PACKS.reviewer
}

// A theme's cast, the packs its team wears unless the user chose otherwise (src/theme.js):
// { main, coder, reviewer, council: [packs] }, every key optional. Main, coders and reviewers
// wear three different agent packs, and the council distinct packs none of them wears, so a
// member never looks like a role at work.
export function checkCast(given) {
  if (given === undefined) return []
  if (given === null || typeof given !== "object" || Array.isArray(given)) return ["cast must be an object"]
  const cast = currentCast(given)
  const roles = Object.keys(ROLE_PACKS)
  const worn = roles.map((role) => cast[role] ?? ROLE_PACKS[role])
  const council = Array.isArray(cast.council) ? cast.council : []
  return [
    ...Object.keys(cast).filter((key) => ![...roles, "council"].includes(key)).map((key) => `cast.${key} is not main, coder, reviewer or council`),
    ...roles.filter((role) => cast[role] !== undefined && !AGENT_PACKS.includes(cast[role])).map((role) => `cast.${role} must be one of ${AGENT_PACKS.join(", ")}`),
    ...(new Set(worn).size === roles.length ? [] : ["cast must give main, coders and reviewers three different packs"]),
    ...(cast.council === undefined || (Array.isArray(cast.council) && council.length >= 1 && council.length <= 8 && council.every((pack) => MEMBER_PACKS.includes(pack)))
      ? [] : [`cast.council must list 1-8 of ${MEMBER_PACKS.join(", ")}`]),
    ...(new Set(council).size === council.length ? [] : ["cast.council must not repeat a pack"]),
    ...(council.some((pack) => worn.includes(pack)) ? ["cast.council must not wear main's, a coder's or a reviewer's pack"] : []),
  ]
}

// A cast with each pack under its current name (currentPack); anything else as given, for checkCast to refuse.
export function currentCast(cast) {
  if (cast === null || typeof cast !== "object" || Array.isArray(cast)) return cast
  return Object.fromEntries(Object.entries(cast).map(([key, value]) => [key, Array.isArray(value) ? value.map(currentPack) : currentPack(value)]))
}

// A user avatar file: { name, width 3-7, height 3, states: { activity: { every, frames } } }.
export function checkAvatar(value) {
  const problems = []
  if (value === null || typeof value !== "object") return ["an avatar must be a JSON object"]
  if (typeof value.name !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(value.name)) problems.push("name must be lowercase letters, digits and hyphens")
  if (!Number.isInteger(value.width) || value.width < 3 || value.width > 7) problems.push("width must be 3-7")
  if (value.height !== 3) problems.push("height must be 3")
  if (value.states === null || typeof value.states !== "object") return [...problems, "states must be an object"]
  if (!value.states.idle) problems.push("idle frames are required")
  for (const [activity, state] of Object.entries(value.states)) {
    if (!ACTIVITIES.includes(activity)) { problems.push(`unknown activity ${activity}`); continue }
    if (!Number.isInteger(state?.every) || state.every < 1 || state.every > 8) problems.push(`${activity} every must be 1-8`)
    if (!Array.isArray(state?.frames) || state.frames.length < 1 || state.frames.length > 12) { problems.push(`${activity} needs 1-12 frames`); continue }
    state.frames.forEach((frame, f) => {
      if (!Array.isArray(frame) || frame.length !== 3) return problems.push(`${activity} frame ${f + 1} must have 3 rows`)
      // Control characters measure zero cells but would reach the terminal, so they are refused.
      frame.forEach((row, r) => { if (typeof row !== "string" || /\p{Cc}/u.test(row) || cellWidth(row) !== value.width) problems.push(`${activity} frame ${f + 1} row ${r + 1} must be ${value.width} cells without control characters`) })
    })
  }
  return problems
}

function customFrames(custom, activity) {
  const state = custom.states[activity] ?? custom.states.idle
  return { width: custom.width, every: state.every, frames: sprites(state.frames, activity === "error", activity === "off") }
}
