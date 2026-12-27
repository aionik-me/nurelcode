/** @jsxImportSource @opentui/solid */
import { For, Index, Show, createMemo, createSignal } from "solid-js"
import { truncateCells, padCells, cellWidth } from "./cells.js"
import { miniGlyph, oneCell } from "./avatars.js"
import { symbolFor } from "./glyph-tiers.js"
import { Sparkline, Gauge, Sweep, colorOf, tintOf, slotGlyph, healthMark, plain } from "./blocks.jsx"
import { requestCapLabel } from "../team-panel.js"
import { laneLabel, GENERATING } from "./mission-model.js"

// The live sidebar beside the chat: two lines per agent (a one-cell avatar, name and what
// it is doing; then speed or reading progress and context, or its last turn and first byte
// while pointed at), the latest messages between agents, provider lanes, the goal and tasks,
// the ports the project's services listen on, and a way into Mission control.
// The runtime's sidebar is 42 columns with 2 of padding on each side and a scrollbar: 37 usable.
const WIDTH = 36
const TRAVEL = 18
// What each kind of message did, so a comms line reads as an event, not the start of a body.
const VERB = { task: "assigned", review: "review", findings: "findings", approved: "approved", merge: "merged", result: "result", vision: "image" }

// What a lane adds after its slots: busy slots, loaded Ollama models, or why it is down.
const laneSummary = (item) => {
  if (item.health === "down") return " unavailable"
  const known = item.slots.filter((slot) => slot.state !== "unknown")
  if (known.length) return ` ${known.filter((slot) => slot.state !== "free").length}/${item.slots.length} busy`
  const loaded = item.models.filter((model) => model.loaded)
  return item.models.some((model) => model.loaded !== undefined) ? ` ${loaded.length} loaded` : ""
}

// A lane is listed when it says something: its slots, its loaded models, or that it is down.
const telling = (item) => item.health === "down" || item.slots.length > 0 || item.models.some((model) => model.loaded !== undefined)

export function Sidebar(props) {
  const theme = () => props.rt.colors
  const glyphs = () => props.design().glyphs
  const fit = (text, width = WIDTH) => truncateCells(plain(glyphs(), text), width, glyphs().ellipsis)
  const latest = createMemo(() => props.events().slice(-5))
  const counts = createMemo(() => props.pipeline().map(([name, total]) => `${name.toLowerCase()} ${total}`).join(" · "))
  // Wide enough for the longest provider name (gpu45-coder-a and gpu45-coder-b must stay distinct).
  const lanes = createMemo(() => props.providers().filter(telling))
  const laneName = createMemo(() => Math.min(15, Math.max(6, ...lanes().map((item) => cellWidth(laneLabel(item, { short: true }))))))
  // The agent row under the pointer.
  const [hovered, setHovered] = createSignal()
  return <box flexDirection="column" gap={1} paddingTop={1}>
    <box flexDirection="row">
      <text selectable={false} wrapMode="none" fg={theme().primary}><b>{`${glyphs().logo} TEAM`}</b></text>
      <box flexGrow={1} />
      <box onMouseUp={props.rt.input.click(() => props.onMission())}><text selectable={false} wrapMode="none" fg={theme().secondary}>{`${symbolFor(glyphs(), "⤢", ">")} mission`}</text></box>
    </box>
    {/* A team pause (src/team-pause.js) leads: winding down, paused and how to resume, or resuming. */}
    <Show when={props.banner?.()}>
      <text selectable={false} wrapMode="word" fg={theme().warning}>{plain(glyphs(), props.banner())}</text>
    </Show>
    <box flexDirection="column">
      <Index each={props.agents()}>{(agent) => <box flexDirection="column" onMouseUp={props.rt.input.click(() => props.onOpen(agent().id))}
        onMouseOver={() => setHovered(agent().id)} onMouseOut={() => setHovered(undefined)}>
        <box flexDirection="row">
          {/* An agent whose server the launch is still connecting to stays dim until it is ready. */}
          <text selectable={false} wrapMode="none" flexShrink={0} fg={agent().enabled && !agent().connecting ? theme().text : theme().textMuted}>
            <span style={{ fg: agent().enabled && !agent().connecting ? tintOf(theme(), agent().color) : theme().textMuted }}>{miniGlyph(agent().activity, props.tick(), { ascii: glyphs().ascii, tier: glyphs().tier, fit: glyphs().fit, icon: agent().icon, spinner: glyphs().spinner })}</span>
            {" "}<b>{fit(agent().title, 12)}</b>{" "}
            {/* Without a task the state takes the rest of the line: a council member's says what it does. */}
            <span style={{ fg: colorOf(theme(), agent().stateColor) }}>{fit(agent().statusText, agent().taskTitle ? 11 : WIDTH - 3 - cellWidth(fit(agent().title, 12)))}</span>
          </text>
          {/* The task is its own click target: it opens that task, the rest of the row the agent. */}
          <Show when={agent().taskTitle}>
            <box onMouseUp={props.rt.input.click(() => props.onTask(agent().taskID))}>
              <text selectable={false} wrapMode="none" fg={theme().textMuted}>{` ${fit(agent().taskTitle, Math.max(4, WIDTH - 4 - cellWidth(fit(agent().title, 12)) - cellWidth(fit(agent().statusText, 11))))}`}</text>
            </box>
          </Show>
        </box>
        {/* A held task's notice opens the choice of switching to its session or taking it over. */}
        <Show when={agent().problem || agent().notice && agent().group !== "council"}><box onMouseUp={props.rt.input.click(() => agent().heldBy && !agent().problem ? props.onHeld?.(agent().heldBy) : props.onOpen(agent().id))}>
          <text selectable={false} wrapMode="none" fg={agent().problem ? theme().error : theme().warning}>{`  ${fit(agent().problem || agent().notice, WIDTH - 2)}`}</text>
        </box></Show>
        {/* Pointed at, the row shows its last turn and first byte in place of the live numbers. */}
        {/* Council wait reasons stay in the member's details; this compact line keeps its measured numbers. */}
        <Show when={agent().enabled && !agent().problem && (!agent().notice || agent().group === "council")}>
          <Show when={hovered() === agent().id && agent().lastTurn} fallback={<Metrics agent={agent} theme={theme} glyphs={glyphs} design={props.design} tick={props.tick} fit={fit} />}>
            <text selectable={false} wrapMode="none" fg={theme().textMuted}>{`  ${fit(agent().lastTurn, WIDTH - 2)}`}</text>
          </Show>
        </Show>
      </box>}</Index>
    </box>
    <Show when={latest().length}>
      <box flexDirection="column">
        <text selectable={false} wrapMode="none" fg={theme().primary}><b>COMMS</b></text>
        <For each={latest()}>{(event, index) => {
          const newest = () => index() === latest().length - 1
          const grown = () => newest() && props.animating() ? Math.min(3, Math.floor((props.tick() - props.arrivedAt()) / (TRAVEL / 3))) : 3
          // What happened, and to which task; the full message opens on click.
          const label = () => {
            const verb = event.kind === "mail" ? event.intent ?? "message" : VERB[event.kind] ?? event.kind
            const title = event.task ? props.taskTitle(event.task) : ""
            return title ? `${verb} · ${title}` : `${verb} · ${event.label}`
          }
          return <box onMouseUp={props.rt.input.click(() => props.onMessage(event))}>
            <text selectable={false} wrapMode="none" fg={newest() ? theme().text : theme().textMuted}>
              <span style={{ fg: tintOf(theme(), props.colorOf(event.from)) }}>{oneCell(props.iconOf(event.from), glyphs().tier ?? glyphs().ascii, glyphs().fit)}</span>
              <span style={{ fg: tintOf(theme(), props.kindColor(event.kind)) }}>{` ${glyphs().line.repeat(Math.max(0, grown()))}${glyphs().head} `}</span>
              <span style={{ fg: tintOf(theme(), props.colorOf(event.to)) }}>{oneCell(props.iconOf(event.to), glyphs().tier ?? glyphs().ascii, glyphs().fit)}</span>
              {` ${fit(label(), WIDTH - 9)}`}
            </text>
          </box>
        }}</For>
      </box>
    </Show>
    <Show when={lanes().length}>
      <box flexDirection="column">
        <text selectable={false} wrapMode="none" fg={theme().primary}><b>LANES</b></text>
        <For each={lanes()}>{(item) => <text selectable={false} wrapMode="none" fg={theme().textMuted}>
          <span style={{ fg: colorOf(theme(), healthMark(glyphs(), item.state ?? item.health)[1]) }}>{healthMark(glyphs(), item.state ?? item.health)[0]}</span>
          <span style={{ fg: item.health === "down" ? theme().error : theme().text }}>{` ${padCells(fit(laneLabel(item, { short: true }), laneName()), laneName())} `}</span>
          <For each={item.slots}>{(slot) => <span style={{ fg: slot.holderColor ? tintOf(theme(), slot.holderColor) : theme().textMuted }}>{slotGlyph(glyphs(), slot.state)}</span>}</For>
          {fit(laneSummary(item), Math.max(0, WIDTH - 3 - laneName() - item.slots.length))}
        </text>}</For>
      </box>
    </Show>
    <Show when={props.goal()}>
      <box flexDirection="column" onMouseUp={props.rt.input.click(() => props.onGoal())}>
        <text selectable={false} wrapMode="none" fg={theme().primary}><b>{`GOAL ${props.goal().id ?? ""}`}</b></text>
        <Show when={props.goal().statement}><text selectable={false} wrapMode="none" fg={theme().textMuted}>{fit(props.goal().statement)}</text></Show>
        <Show when={props.goal().id}>
          <box flexDirection="row" gap={1}>
            <Gauge theme={theme()} design={props.design()} width={16} fraction={props.goal().total ? props.goal().met / props.goal().total : 0} color="primary" />
            <text selectable={false} wrapMode="none" fg={props.goal().failing || props.goal().stale ? theme().warning : theme().textMuted}>{fit(props.goal().needsCriteria ? "Acceptance criteria needed"
              : [`${props.goal().met}/${props.goal().total} met`, props.goal().failing ? `${props.goal().failing} failing` : "", props.goal().stale ? `${props.goal().stale} stale` : "",
                props.goal().unverified ? `${props.goal().unverified} unverified` : ""].filter(Boolean).join(" · "), WIDTH - 18)}</text>
          </box>
        </Show>
        {/* How far the team takes it (src/finish.js): "Finish: Solid · C4 Polish". */}
        <Show when={props.goal().finish}><text selectable={false} wrapMode="none" fg={theme().textMuted}>{fit(props.goal().finish)}</text></Show>
        <Show when={props.goal().done}><text selectable={false} wrapMode="none" fg={theme().success}>{fit("Main criteria met")}</text></Show>
        {/* A check NurelCode could not re-run (src/goal-recheck.js): main is told, and so is the user. */}
        {/* The goal's last tasks to end moved no criterion (src/goal-focus.js): main reports to the user and asks. */}
        <Show when={props.goal().direction}><text selectable={false} wrapMode="none" fg={theme().warning}>{fit(props.goal().direction)}</text></Show>
        <Show when={props.goal().blocked?.length}><text selectable={false} wrapMode="none" fg={theme().warning}>{fit(`Re-check blocked: ${props.goal().blocked.map((item) => `${item.criterion} ${item.id}`).join(", ")} · ${props.goal().blocked[0].reason}`)}</text></Show>
        <Show when={props.goal().pending}><text selectable={false} wrapMode="none" fg={theme().warning}>{fit(`${props.goal().pending} proposal${props.goal().pending === 1 ? " awaits" : "s await"} you · /goal`)}</text></Show>
      </box>
    </Show>
    {/* Working rules and team settings main proposed: how the team works, apart from the goal, which is
        what the user wants. lessons is the line to show, such as "1 team setting to review · /lessons". */}
    <Show when={props.lessons?.()}>
      <box onMouseUp={props.rt.input.click(() => props.onLessons())}>
        <text selectable={false} wrapMode="none" fg={colorOf(theme(), "info")}>{fit(props.lessons())}</text>
      </box>
    </Show>
    <Show when={props.pipeline().some(([, total]) => total)}>
      <box onMouseUp={props.rt.input.click(() => props.onMission())}>
        <text selectable={false} wrapMode="none" fg={theme().textMuted}><span style={{ fg: theme().primary }}><b>TASKS </b></span>{fit(counts(), WIDTH - 6)}</text>
      </box>
    </Show>
    <Show when={props.requestCap?.() && (props.requestCap().used > 0 || props.requestCap().exhausted)}>
      <text selectable={false} wrapMode="none" fg={props.requestCap().exhausted ? theme().warning : theme().textMuted}>
        <span style={{ fg: theme().primary }}><b>REQUEST </b></span>
        {fit(requestCapLabel(props.requestCap(), "sidebar"), WIDTH - 8)}
      </text>
    </Show>
    {/* The ports this project's agents and terminals listen on; a click opens the services view. */}
    <Show when={props.services?.()}>
      <box onMouseUp={props.rt.input.click(() => props.onServices())}>
        <text selectable={false} wrapMode="none" fg={theme().textMuted}><span style={{ fg: theme().primary }}><b>{`SERVICES ${props.services().count} `}</b></span>{fit(props.services().ports, WIDTH - 10 - String(props.services().count).length)}</text>
      </box>
    </Show>
    <For each={props.notices()}>{(notice) => <box onMouseUp={notice.onClick ? props.rt.input.click(notice.onClick) : undefined}>
      <text selectable={false} wrapMode="none" fg={colorOf(theme(), notice.color)}>{fit(notice.text)}</text>
    </box>}</For>
    <text selectable={false} wrapMode="none" fg={theme().textMuted}>{fit(`Click an agent for details · ${props.missionKey || "/mission"}`)}</text>
  </box>
}

// An agent's live numbers on its second line: what its server reads, how far it got while its
// gateway holds its output back, or the rate it generates at (a sweep or its sparkline in the room
// before them), and the context it holds at the right edge, its share in the gauge's color. Words,
// not a second gauge, so the numbers fit the width.
function Metrics(props) {
  const agent = () => props.agent()
  const theme = props.theme
  const context = () => agent().ctx ? { percent: agent().ctx.text.slice(0, agent().ctx.text.indexOf(" ")), tokens: agent().ctx.text.slice(agent().ctx.text.indexOf(" ")) } : undefined
  const room = () => WIDTH - 2 - (context() ? 5 + cellWidth(agent().ctx.text) : 0)
  // Speed and its sparkline only while the agent generates; otherwise its task's stage, as its card says.
  const generating = () => GENERATING.includes(agent().activity) || agent().tps !== undefined
  // Output its gateway holds back has no rate: how far the engine got stands in for it, with a sweep.
  const speed = () => props.fit(agent().reading ? `reading ${agent().reading.read}` : agent().held ?? (agent().tps !== undefined ? `${Math.round(agent().tps)} tok/s` : generating() ? "— tok/s" : agent().stage ?? ""), room())
  const meter = () => Math.min(10, room() - cellWidth(speed()) - (speed() ? 1 : 0))
  return <box flexDirection="row" paddingLeft={2} height={1}>
    <box flexDirection="row" gap={1}>
      <Show when={meter() >= 4 && (agent().reading || agent().held || generating() && agent().series.length)}>
        <Show when={agent().reading || agent().held} fallback={<Sparkline values={agent().series.slice(-meter())} design={props.design()} theme={theme()} color={agent().color} />}>
          <Sweep tick={props.tick} width={meter()} design={props.design()} theme={theme()} />
        </Show>
      </Show>
      <Show when={speed()}>
        <text selectable={false} wrapMode="none" fg={agent().reading ? theme().info : agent().held || agent().tps !== undefined ? theme().text : theme().textMuted}>{speed()}</text>
      </Show>
    </box>
    <box flexGrow={1} />
    <Show when={context()}>
      <text selectable={false} wrapMode="none" fg={theme().textMuted}>{"ctx "}<span style={{ fg: tintOf(theme(), agent().ctx.level) }}>{context().percent}</span>{context().tokens}</text>
    </Show>
  </box>
}
