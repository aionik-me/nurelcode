/** @jsxImportSource @opentui/solid */
import { Index, Show, createMemo } from "solid-js"
import { truncateCells, cellWidth } from "./cells.js"
import { Avatar, Sweep, colorOf, plain, tintOf } from "./blocks.jsx"

// The top of the home screen while NurelCode starts, in place of the logo and as tall: the team's
// avatars moving as each agent's server is asked, loads its model or answers, each with its name
// and state, then what the launch waits for. It draws what the launch already reads (src/ui/
// loading-model.js), moves on the shared clock and takes no keys: the chat prompt below it stays
// usable all along.
const COLUMN = 13

export function Loading(props) {
  const theme = () => props.rt.colors
  const glyphs = () => props.design().glyphs
  const dimensions = props.dimensions
  const fit = (text) => truncateCells(plain(glyphs(), text), COLUMN, glyphs().ellipsis)
  // As many columns as the chat's available room fits; the last counts agents left out.
  const fits = () => Math.max(1, Math.floor((dimensions().width - 4) / (COLUMN + 2)))
  const shown = createMemo(() => props.view().agents.length > fits() ? props.view().agents.slice(0, fits() - 1) : props.view().agents)
  const more = () => props.view().agents.length - shown().length
  return <box flexDirection="column" alignItems="center" gap={1}>
    <box flexDirection="row" gap={2}>
      <Index each={shown()}>{(agent, index) => <box flexDirection="column" alignItems="center" width={COLUMN} flexShrink={0}>
        {/* Each avatar starts a few frames after the one before, so the team does not move in step. */}
        <Avatar pack={agent().pack} custom={agent().custom} activity={agent().activity} tick={() => props.tick() + index * 3} color={agent().color}
          theme={theme()} design={props.design()} icon={agent().icon} />
        <text wrapMode="none" fg={tintOf(theme(), agent().color)}><b>{fit(agent().title)}</b></text>
        <text wrapMode="none" fg={colorOf(theme(), agent().tone)}>{fit(agent().label)}</text>
      </box>}</Index>
      <Show when={more() > 0}>
        <box width={COLUMN} height={5} justifyContent="center" alignItems="center" flexShrink={0}>
          <text wrapMode="none" fg={theme().textMuted}>{`+${more()} more`}</text>
        </box>
      </Show>
    </box>
    <box width={Math.max(0, dimensions().width - 4)} flexDirection="row" justifyContent="center" gap={2}>
      <text wrapMode="word" flexShrink={1} fg={theme().textMuted}><span style={{ fg: theme().primary }}><b>{plain(glyphs(), `${glyphs().logo} NurelCode`)}</b></span>{plain(glyphs(), ` · ${props.view().headline}`)}</text>
      <Show when={cellWidth(plain(glyphs(), `${glyphs().logo} NurelCode · ${props.view().headline}`)) + 18 <= dimensions().width - 4}>
        <Sweep tick={props.tick} width={16} design={props.design()} theme={theme()} color="primary" />
      </Show>
    </box>
  </box>
}
