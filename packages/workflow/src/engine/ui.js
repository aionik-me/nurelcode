// NurelCode owns this facade. Features import it; runtime details stay in generation directories.
export {
  TUI_SLOTS, TUI_COMMANDS, TUI_DIALOG_WIDTH, TUI_PROFILES, TUI_EXPECTATIONS, tuiProfile, tuiRuntime,
  clickHandler, createUIChannelProbe, copyText, osc52, MOUSE_SEQUENCES,
} from "./v1/tui.js"
export { EngineError } from "./errors.js"
