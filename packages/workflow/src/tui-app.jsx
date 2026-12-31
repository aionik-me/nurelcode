/** @jsxImportSource @opentui/solid */
import { batch, createEffect, createMemo, createSignal, ErrorBoundary, For, Index, Show, onCleanup, untrack } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import { fileURLToPath } from "node:url"
import { homedir, hostname, userInfo } from "node:os"
import { access, open, readFile, rename, stat, writeFile } from "node:fs/promises"
import { existsSync, unwatchFile, watchFile } from "node:fs"
import { randomBytes } from "node:crypto"
import path from "node:path"
import manifest from "../package.json"
import { meetingBrief } from "./voice/advisor-topics.js"
import { AdvisorPanel } from "./ui/advisor.jsx"
import { TalkTranscript } from "./ui/talk.jsx"
import { workflowRoster, workflowStatus, specialistSessions, sessionCalls, agentStatusLabel, interruptedTurn, interruptionStep } from "./status.js"
import { sessionUsage, mergeUsageMessages, loadUsageMessages, contextUsageLabel, turnUsageLabel } from "./usage.js"
import { MACHINE_DEFAULTS, updateMachine } from "./machine-config.js"
import { chosenFor, loadRegistry, resolveModel, updateRegistry, watchRegistry } from "./registry.js"
import { effortReport, updateEffort } from "./effort.js"
import { thinkingLabel, agentTitle, agentLook, AGENT_ICONS } from "./appearance.js"
import { AGENT_COLORS } from "./registry.js"
import { installExitBranding } from "./exit-branding.js"
import { installTeamExit, PRESENCE_VARIABLE } from "./team-exit.js"
import { startMemoryRecord } from "./memory-record.js"
import { oversizedSavedReasoning, thinkingChosen, thinkingFor } from "./history-view.js"
import { typedWord, wordCommands } from "./ui/slash-words.js"
import { slotPhase, phaseLabel } from "./progress.js"
import { loadGoal, savedGoals, reuseGoal, acceptSuggestedGoal, setGoalSwarm, researchActive, goalSummary, baselineChanges, confirmGoal, criterionChanges, shownCriterion, shownGoal, historyResets, decideProposal, decideProposals, editLesson, markGoalSeen, pinCriterion, goalSender, readableGoal, setUserGoal, lessonProposals, projectChanges, settingProposals, undoCriterionChange, undoProjectChange, undoProvisionalGoal, waitingCriterionChanges, applyCriterionChange, applyProjectChange } from "./goal.js"
import { DEFAULT_FINISH, FINISH, FINISH_LEVELS, finishOf } from "./finish.js"
import { LESSON_ROLES, carriedLessons, carriedWording, lessonBudget, lessonLabel, lessonsFile, lessonsSize, lessonWording, loadLessons, readLessonLimits, selectLessons } from "./lessons.js"
import { loadRequestTiming } from "./request-timing.js"
import { loadToolTiming, runningToolObserver } from "./tool-timing.js"
import { teamTaskIDs, teamViewReader, observeTeamView } from "./team-view-runtime.js"
import { liveSpeed, mergeBlock } from "./team-panel.js"
import { pauseHeadline } from "./team-pause.js"
import { requestCapBanner } from "./team-request-cap.js"
import { loadAgentProposals, decideAgentProposal, proposalDetails, proposalSummary } from "./agent-proposals.js"
import { settingWording } from "./setting-proposals.js"
import { DEFAULT_DESIGN, loadAvatars, motionOf, fitDesign, torchLit } from "./design.js"
import { nurelFolders } from "./folders.js"
import { glyphChoice, glyphTier } from "./font-tier.js"
import { TIERS, TIER_LABELS, tierMissing } from "./ui/glyph-tiers.js"
import { loadThemes, pickTheme, readThemeChoice, saveSessionTheme, sessionTheme, startTheme, themeOptions, themeSource, writeThemeChoice, yourThemeFolders } from "./theme.js"
import { createClock } from "./ui/clock.js"
import { torchTone } from "./ui/paint.js"
import { attachmentPublisher } from "./ui/session-attachment.js"
import { goalStateReader } from "./ui/goal-state.js"
import { livePart } from "./activity.js"
import { AGENT_PACKS, PACKS, avatarFrame, roleAvatar } from "./ui/avatars.js"
import { avatarTargets, previewTeam } from "./ui/avatar-picker-model.js"
import { AvatarPicker, TeamPreview } from "./ui/avatar-picker.jsx"
import { missionTools, missionAgents, missionTasks, missionLog, missionHeader, missionWaiting, agentActions, addableHelper, keyIssues, MISSION_KEYS, RESTART, PIPELINE } from "./ui/mission-model.js"
import { threadMail } from "./ui/thread-mail.js"
import { WORKFLOW_KEYS } from "./ui/workflow-model.js"
import { productionDetails, productionItems, productionNotices } from "./ui/production-model.js"
import { ASK_GRACE, askDetail, askPrompt, asksElsewhere } from "./ui/ask-model.js"
import { HOSTED_UI, STOP_HOST, confirmOnce, restartPlan, stopNotice } from "./ui/restart-model.js"
import { liveProviders, liveRoster, pendingNote } from "./ui/live-roster.js"
import { LIVE_VARIABLE, liveFiles, readRunning, requestReload } from "./live-config.js"
import { staleStep, turnSignature } from "./ui/stale-busy.js"
import { Mission } from "./ui/mission.jsx"
import { Workflow } from "./ui/workflow.jsx"
import { Sidebar } from "./ui/sidebar.jsx"
import { TeamLine, ShortcutPanel, useHomeDimensions } from "./ui/home.jsx"
import { homeLogo, homeTeam, homeWidth } from "./ui/home-model.js"
import { keyHint } from "./ui/key-bindings.js"
import { createCommsFeed } from "./comms-runtime.js"
import { links } from "./comms.js"
import { providerStatus, providerProbe } from "./providers-view.js"
import { currentKey, keyMachine } from "./keys.js"
import { cancelQueued, createResumeRetry, editQueued, promptStatusLine, queuedHelpLine, queuedLockDir, sendNow, waitingHint } from "./send-now.js"
import { agentAdmin, setMainModel, setAgentModel, setAgentDescription, setAgentEnabled, setAgentRole, setCoderRouting, setAgentLook, createAgent, removeAgentNamed, agentNameProblem, suggestAgentName,
  createCouncilMember, setCouncilMember, removeCouncilMember, setCouncilSettings, modelChoices, adoptServerModel, suggestedChoice, HELPERS } from "./agent-admin.js"
import { COUNCIL_EFFORTS, councilNameProblem } from "./council-config.js"
import { ENDED_PHASES, listConsultations, listPosts, listTurns, readConsultation } from "./council-store.js"
import { listObjections, acknowledgeObjection } from "./objections.js"
import { teamStore } from "./team-store.js"
import { councilCards, councilBoard, councilMissionCards, currentConsultation, activeConsultation, memberSeats, memberMessages, memberLook, turnReplies, turnError, btwView, btwStep } from "./ui/council-model.js"
import { CouncilScreen } from "./ui/council.jsx"
import { BridgeScreen } from "./ui/bridge.jsx"
import { bridgeStatus } from "./ui/bridge-model.js"
import { bridgeSettings, initBridge, listMessages, post as postToBridge, readMessage, readState as readBridgeState, setBridgeEnabled } from "./bridge.js"
import { BtwPanel } from "./ui/btw.jsx"
import { colorOf, plain } from "./ui/blocks.jsx"
import { FilesScreen } from "./ui/files.jsx"
import { keepEdits, readEdits } from "./ui/unsaved-edits.js"
import { remoteFiles } from "./ui/files-remote.js"
import { chatReferences, panelView, formatSize, DOCK_MIN } from "./ui/files-model.js"
import { FileLinkDialog } from "./ui/file-links.jsx"
import { linkElsewhere, linkOpened, linkOpenedHere, linkPanel, linkShareQuestion } from "./ui/file-links-model.js"
import { desktopOpener, localWSL, setupWindowsAudio, windowsAction } from "./wsl-desktop.js"
import { openLocally, privateCopies } from "./open-locally.js"
import { ChangesScreen } from "./ui/changes.jsx"
import { TerminalDock, createTerminals } from "./ui/terminal.jsx"
import { switcherOptions, tabLabel, terminalPalette } from "./ui/terminal-model.js"
import { ServicesScreen, ShareDialog, createServices } from "./ui/services.jsx"
import { PluginsScreen, createPlugins } from "./ui/plugins.jsx"
import { backingLine } from "./plugins/catalog.js"
import { firewallNote, forwardCommand, galleryShareQuestion, galleryShareRefusal, originOf, shareFailure, shareNote, shareRefusal, sshTarget, stoppable } from "./ui/services-model.js"
import { copiedNote, copyPick, copyPickHint, copyStatus, macHint, macPasteNote, pasteHint, selectionNote } from "./ui/copy-model.js"
import { FILE_LIMIT, companionLink, macPaths, saveFromMac } from "./companion.js"
import { SERVICE_VARIABLE, projectKey, readTail, serviceMarker, stopService } from "./services.js"
import { ScreensScreen } from "./ui/screens.jsx"
import { blockMode, imageProtocol, truecolorTerminal } from "./ui/halfblock.js"
import { subscribeGallery } from "./gallery-watch.js"
import { listShots, recordShot, saveFrames, shotCounts } from "./screenshots.js"
import { readLibrary, updateImage } from "./image-library.js"
import { DockDivider, DockDragLayer, DockEdge, DockTabs, createDock, dockDrag } from "./ui/dock.jsx"
import { PANEL_MIN, SIZES, SPLITS, meetingLayout, dragSize, dragSplit, panelShowsNote, pressFocus, stepSize } from "./ui/dock-model.js"
import { WatchScreen } from "./ui/watch.jsx"
import { CHAT, DOCKED, backScreen, showScreen } from "./ui/screens-model.js"
import { WATCH_MESSAGES, watchTarget, watchMessages, watchLines, watchState, watchReply, watchReadDue } from "./ui/watch-model.js"
import { DetailDialog } from "./ui/detail.jsx"
import { LaunchNotesDialog } from "./ui/launch-notes.jsx"
import { launchSummary, notesNotice, notesToTell, toastWidth } from "./ui/launch-notes-model.js"
import { agentDetailView, taskDetailView, councilDetailView } from "./ui/detail-model.js"
import { TUI_COMMANDS } from "./engine/ui.js"
import { EVENT_TYPES, runtimeText } from "./engine/index.js"
import { UPDATE_COMMAND, updateView } from "./ui/update-model.js"
import { promptModel } from "./ui/prompt-model.js"
import { availableRelease, readEvents, updateLines } from "./update.js"
import { RUNTIME_LOG_VARIABLE, runtimeLogHeadline } from "./runtime-log.js"
import { connectionView, connectionLabel, agentConnection } from "./connect-status.js"
import { milliseconds } from "./start-cost.js"
import { HEARTBEAT_MS, readTakeover, requestTakeover } from "./team-attach.js"
import { earlierHolders, earlierNotice, earlierSummary, takeoverToast } from "./ui/earlier-model.js"
import { addServer } from "./ui/endpoint-dialog.jsx"
import { openConnect } from "./ui/connect-dialog.jsx"
import { openSetKey } from "./ui/key-dialog.jsx"
import { Welcome } from "./ui/welcome.jsx"
import { Loading } from "./ui/loading.jsx"
import { loadingView } from "./ui/loading-model.js"
import { ALLOW_ALL_MARKER } from "./allow-all.js"
import { withTimeout } from "./timeout-signal.js"
import { ENDED, reviewAssignments } from "./task-states.js"

// NurelCode's terminal UI in full, which its plugin (src/tui.jsx) loads once its first frame is up:
// start() draws in the plugin's places on the screen through the slots it returns, and registers
// NurelCode's commands, keys and dialogs. rt is the plugin's runtime adapter (src/engine/ui.js).
export default {
  async start(api, options, rt) {
    const roster = options?.roster ?? JSON.parse(process.env.NUREL_WORKFLOW_ROSTER ?? "null")
    if (!roster) return
    const lifecycle = { disposed: false }
    rt.lifecycle.onDispose(() => { lifecycle.disposed = true })
    const [sessionRevision, setSessionRevision] = createSignal(0)
    rt.lifecycle.onDispose(rt.sessions.observe(() => setSessionRevision((value) => value + 1)))
    const sessionState = (id) => { sessionRevision(); return rt.sessions.state(id) }
    // Every NurelCode dialog opens at the runtime's widest size, which it caps at the terminal width.
    // One panel's bug shows as a line in that panel instead of the runtime's fatal screen, whose reset
    // drops NurelCode's whole layer (its theme, panels and dialogs) while the runtime carries on.
    const guarded = (render) => (...args) => <ErrorBoundary fallback={(error) => <text fg={rt.colors.error} wrapMode="word">
      NurelCode could not draw this: {String(error?.message ?? error).slice(0, 240)}</text>}>{render(...args)}</ErrorBoundary>
    // While the runtime's prompt waits in the chat for the user's answer, a dialog asked for opens once
    // it is answered (askHold, below with the asks), so it never covers that prompt or takes its keys.
    const askHold = { asking: () => false, dialog: undefined }
    const openDialog = (render, onClose) => {
      if (askHold.asking()) return void (askHold.dialog = { render: guarded(render), settings: { size: "xlarge", onClose } })
      rt.dialog.open(guarded(render), { size: "xlarge", onClose })
    }
    if (options?.terminalTitle === true) {
      const titleState = { revision: 0 }
      const publishTitle = (sessionID, title, revision) => queueMicrotask(() => {
        if (lifecycle.disposed || titleState.revision !== revision || !rt.prefs.terminalTitle()
          || rt.route.sessionID() !== sessionID) return
        const clean = typeof title === "string" ? [...title.replace(/[\x00-\x1f\x7f-\x9f]/g, "")].slice(0, 40).join("") : ""
        rt.terminal.title(clean ? `NurelCode · ${clean}` : "NurelCode")
      })
      createEffect(() => {
        const sessionID = rt.route.sessionID()
        const revision = ++titleState.revision
        if (!rt.prefs.terminalTitle()) return
        publishTitle(sessionID, undefined, revision)
        if (sessionID) void rt.sessions.info(sessionID).then((info) => {
          publishTitle(sessionID, info.title, revision)
        }).catch(() => {})
      })
      rt.lifecycle.onDispose(api.event.on("session.updated", (event) => {
        const session = event.properties.info
        if (rt.route.sessionID() === session.id) publishTitle(session.id, session.title, ++titleState.revision)
      }))
    }
    // The launch's notes (src/launch-choice.js launchNotes: models and servers, the project, this
    // session), otherwise hidden behind the TUI screen; the checks' join them below once they finish.
    const warnings = options?.warnings ?? JSON.parse(process.env.NUREL_WORKFLOW_WARNINGS ?? "[]")
    // nurelcode --allow-all: main runs without permission prompts this launch, marked beside the
    // chat prompt and on the home screen while it is on.
    const allowAll = options?.allowAll ?? process.env.NUREL_WORKFLOW_ALLOW_ALL === "1"
    // Whenever more notes arrive (the launch's, slow program starts, the checks'), one short toast
    // says what they all are, in place of the one before; Launch notes (/notes) lists them in full.
    // A session already told them says nothing again (notesToTell): a remote session's UI starts
    // anew on each reconnect, with the same notes.
    const told = { count: 0 }
    const tellNotes = (notes, duration) => {
      if (lifecycle.disposed || notes.length <= told.count) return
      told.count = notes.length
      const sessionID = rt.route.sessionID()
      const step = sessionID ? notesToTell(rt.prefs.get("nurel.notes_told", {}), sessionID, notes) : { tell: true }
      if (step.told) rt.prefs.set("nurel.notes_told", step.told)
      if (!step.tell) return
      rt.dialog.toast({ title: "Launch notes", message: launchSummary(notes, toastWidth(rt.terminal.size().width)), variant: "warning", duration })
    }
    if (warnings.length) setTimeout(() => tellNotes(warnings, 15000), 500)
    // The launch's checks run beside the TUI (src/connector.js), which then keeps their record
    // current while the session runs: a model changed, a server gone or back. The TUI reads it when
    // it changes, and every second while a server loads, whose seconds move.
    const connectionFile = options?.connection ?? process.env.NUREL_WORKFLOW_CONNECTION
    const [connection, setConnection] = createSignal({ record: undefined, now: Date.now() })
    if (connectionFile) {
      const reading = { busy: false, again: false, timer: undefined, text: undefined }
      const counting = (record) => Object.values({ ...record?.servers, ...record?.models }).some((entry) => entry.state === "loading")
      const readConnection = () => {
        if (lifecycle.disposed) return
        // A watch event can be the only notification of a newer record; keep it across this read.
        if (reading.busy) return void (reading.again = true)
        reading.busy = true
        reading.again = false
        void readFile(connectionFile, "utf8").then((text) => text === reading.text ? undefined : { text, record: JSON.parse(text) }).catch(() => undefined).then((read) => {
          if (lifecycle.disposed || !read && !counting(connection().record)) return
          if (read) reading.text = read.text
          const current = read?.record ?? connection().record
          setConnection({ record: current, now: Date.now() })
          // Slow program starts count as soon as they are measured, the checks' notes once they finish;
          // until the record has some, the launch's own wait for their toast above.
          const found = connectionView(current).warnings
          if (found.length) tellNotes([...warnings, ...found], 20000)
        }).finally(() => {
          reading.busy = false
          if (reading.again && !lifecycle.disposed) readConnection()
        })
      }
      readConnection()
      // One look a second serves both: a record that changed is taken up, an unchanged one only moves
      // a loading server's seconds (a file watch beside it polled the same file again).
      reading.timer = setInterval(readConnection, 1000)
      rt.lifecycle.onDispose(() => clearInterval(reading.timer))
    }
    // The model main's chat runs on, as its card has it: the open session's last reply's (which
    // /models can switch), else main's as launched; and the server it is on, when the launch knows it.
    const mainReference = createMemo(() => {
      const sessionID = rt.route.sessionID()
      const reply = sessionID ? api.state.session.messages(sessionID).findLast((message) => message.role === "assistant" && !message.summary) : undefined
      return reply ? `${reply.providerID}/${reply.modelID}` : roster.main.reference
    })
    const connect = createMemo(() => connectionView(connection().record, { now: connection().now, main: roster.main.id, mainModel: mainReference(),
      mainServer: [roster.main, roster.coordinator, ...roster.specialists].find((item) => item?.reference === mainReference())?.destination }))
    // Every note so far, as Launch notes lists them and the sidebar counts them.
    const notes = createMemo(() => [...warnings, ...connect().warnings], [], { equals: (previous, next) => JSON.stringify(previous) === JSON.stringify(next) })
    const showNotes = () => openDialog(() => <LaunchNotesDialog rt={rt} design={design} notes={notes} checking={() => connect().active} />)
    // Thinking is collapsed only while a session with oversized saved reasoning is on screen
    // (thinkingFor); a session's transcript is read only until its verdict is known.
    const thinking = { state: { verdicts: new Map() } }
    createEffect(() => {
      const sessionID = rt.route.sessionID()
      // Its messages have arrived once there are any: the runtime loads a session's messages together.
      const messages = () => api.state.session.messages(sessionID)
      const step = thinkingFor(thinking.state, { sessionID, get loaded() { return rt.sessions.loaded(sessionID) && messages().length > 0 },
        hidden: untrack(rt.prefs.thinkingHidden), check: () => oversizedSavedReasoning(messages(), (id) => api.state.part(id)) })
      thinking.state = step.state
      if (step.hide) rt.prefs.hideThinking()
      if (step.show) rt.prefs.showThinking()
      if (step.told) rt.dialog.toast({ title: "Large saved thinking collapsed", variant: "info", duration: 10000,
        message: "This session holds oversized saved reasoning, so thinking is collapsed while it is on screen; its transcript is kept. /thinking expand shows it again." })
    })
    // The commands that take a word (src/ui/slash-words.js): the slash list offers each word, and the chat
    // takes one typed. /thinking alone stays the runtime's toggle between the two. Either word is the
    // user's own choice, which the guard above then leaves as it is (thinkingChosen).
    const chooseThinking = (set) => {
      thinking.state = thinkingChosen(thinking.state)
      set()
    }
    const slashWords = [{ command: "thinking", category: "Session", words: [
      { word: "expand", title: "Thinking: expand", description: "Show every thought in full", run: () => chooseThinking(rt.prefs.showThinking) },
      { word: "collapse", title: "Thinking: collapse", description: "One line per thought; click a line to open it", run: () => chooseThinking(rt.prefs.hideThinking) },
    ] }]
    // Navigation, restart and the exit banner must all resolve the same
    // writable chat. The exit banner runs after disposal, so cache the lineage.
    const parents = new Map()
    const mainOf = async (sessionID, depth = 0) => {
      if (depth >= 32) return undefined
      if (!parents.has(sessionID)) {
        const info = await rt.sessions.info(sessionID).catch(() => undefined)
        if (!info) return undefined
        parents.set(sessionID, info.parentID ?? null)
      }
      const parent = parents.get(sessionID)
      return parent ? mainOf(parent, depth + 1) : sessionID
    }
    const resumeID = (id, depth = 0) => {
      if (!id || depth >= 32) return undefined
      const parent = parents.has(id) ? parents.get(id) : rt.sessions.parent(id)
      return parent ? resumeID(parent, depth + 1) : id
    }
    // Appearance and registry refresh must not hold up the first terminal frame.
    if (options?.appearance === true) {
      installExitBranding(rt.terminal.decorateExit, process.stdout, process.env, resumeID)
      // A launch that found the chosen theme installed started the runtime in it (src/tui-config.js).
      if (!options.look?.theme) void rt.themes.install(fileURLToPath(new URL("../themes/nurelcode.json", import.meta.url)))
        // The chosen theme replaces it; this only covers the moment before the themes load.
        .then(() => { if (!lifecycle.disposed && !theme()) rt.themes.select("nurelcode") })
        .catch(() => {})
    }
    const filename = options?.registry ?? process.env.NUREL_WORKFLOW_REGISTRY
    // The project this UI works in: its own model choices lie over the shared registry (src/registry.js).
    const workspace = options?.workspace ?? process.env.NUREL_WORKSPACE
    // A launch without a main model to talk to (src/cli.js) says so where the agents are listed and
    // opens the dialog that adds a model server. The runtime, finding no model once it has loaded,
    // opens its own provider list; the dialog replaces it, or opens after a few seconds without it.
    // The first such launch on this machine opens the welcome there instead: the team, a theme,
    // then that dialog.
    const noMain = Boolean(roster.coordinator) && !roster.coordinator.upstream
    // Created before the UI exits, this file has nurelcode start again once the runtime has exited,
    // on the session it names (src/cli.js); a UI nurelcode did not start has none.
    const relaunch = options?.relaunch ?? process.env.NUREL_WORKFLOW_RELAUNCH
    const openServer = () => {
      addServer({ rt, open: openDialog, filename, workspace, relaunch })
        .catch((error) => rt.dialog.toast({ title: "Model server", message: error.message, variant: "error" }))
    }
    // Nurel Connect (/connect): a gateway set up as nurelcode connect URL sets it up, its key typed
    // into a dialog that shows only dots (src/ui/connect-dialog.jsx).
    const openNurelConnect = () => {
      openConnect({ rt, open: openDialog, filename, workspace, relaunch })
        .catch((error) => rt.dialog.toast({ title: "Nurel Connect", message: `${error.message}\n/connect tries again.`, variant: "error" }))
    }
    if (noMain && filename) {
      const since = Date.now()
      const waiting = setInterval(() => {
        if (lifecycle.disposed || !rt.answered() || (!rt.dialog.isOpen() && Date.now() - since < 4000)) return
        clearInterval(waiting)
        if (rt.prefs.get("nurel.welcome", false)) return openServer()
        openWelcome(openServer)
      }, 200)
      rt.lifecycle.onDispose(() => clearInterval(waiting))
    }
    const [effort, setEffort] = createSignal(options?.effort ?? {})
    const [snapshots, setSnapshots] = createSignal({})
    const runningTools = runningToolObserver()
    const [activeCalls, setActiveCalls] = createSignal(new Map())
    // Which helpers main started, from the tool calls of a session as plain records (src/status.js
    // sessionCalls): only replies still being written are read on an update. Reading every part of
    // a long session in each view that asks made Mission control slow to open and to move.
    const finishedCalls = new Map()
    const callsOf = (sessionID) => sessionCalls(sessionID ? api.state.session.messages(sessionID) : [], (id) => api.state.part(id), finishedCalls)
    const requested = new Set()
    // A helper's or council member's session is read once, when it is first shown; live message
    // events bring what follows (src/usage.js loadUsageMessages).
    const readUsage = (ids) => ids.filter((id) => !requested.has(id) && !Object.hasOwn(snapshots(), id)).forEach((id) => {
      requested.add(id)
      const save = (messages) => { if (!lifecycle.disposed) setSnapshots((value) => Object.fromEntries(Object.entries({ ...value, [id]: messages }).slice(-64))) }
      void withTimeout(5000, (signal) => loadUsageMessages(api.client, id, signal), rt.lifecycle.signal)
        .then(save).catch(() => save([])).finally(() => requested.delete(id))
    })
    createEffect(() => {
      const sessionID = rt.route.sessionID()
      readUsage(Object.values(specialistSessions(roster, callsOf(sessionID))).map((ids) =>
        ids.find((id) => ["busy", "retry"].includes(sessionState(id))) ?? ids.at(-1)).filter(Boolean))
    })
    // The runtime's error output goes to a file (src/runtime-log.js) instead of over the screen: a
    // new line there is told, at most every half minute, with where the rest is.
    const runtimeLog = process.env[RUNTIME_LOG_VARIABLE]
    if (runtimeLog) {
      const read = { offset: 0, told: 0, busy: false, again: false }
      const check = () => {
        if (read.busy) return void (read.again = true)
        read.busy = true
        read.again = false
        void stat(runtimeLog).then(async (info) => {
          if (info.size <= read.offset) return
          const length = Math.min(info.size - read.offset, 65536)
          const handle = await open(runtimeLog, "r")
          const chunk = await handle.read(Buffer.alloc(length), 0, length, info.size - length).finally(() => handle.close())
          read.offset = info.size
          const headline = runtimeLogHeadline(chunk.buffer.toString("utf8", 0, chunk.bytesRead))
          if (!headline || Date.now() - read.told < 30000 || lifecycle.disposed) return
          read.told = Date.now()
          rt.dialog.toast({ title: "The runtime reported", message: `${headline}\nFull log: ${runtimeLog}`, variant: "warning", duration: 15000 })
        }).catch(() => {}).finally(() => {
          read.busy = false
          if (read.again && !lifecycle.disposed) check()
        })
      }
      // Read when the log grows, as the registry above.
      watchFile(runtimeLog, { persistent: false, interval: 2000 }, check)
      rt.lifecycle.onDispose(() => unwatchFile(runtimeLog, check))
    }
    // The full-screen view on screen and the views it was opened over (src/ui/screens-model.js), opened
    // and closed below with the openers. showing(name): whether that view holds the screen. covered():
    // whether a view is drawn over the chat, which it is not while it steps aside for an ask.
    const [router, setRouter] = createSignal(CHAT)
    const screen = createMemo(() => router().screen)
    const showing = (name) => screen()?.name === name
    const covered = () => Boolean(screen()) && !askHold.asking()
    // What Mission control had selected, and the Workflow view's tab, selections and filters, for their return.
    const missionMemory = { selected: undefined, tab: 0, view: "graph" }
    const workflowMemory = {}
    // Bridge mode (src/bridge.js): main coordinating work for an external model or harness.
    const [bridgeData, setBridgeData] = createSignal({ settings: undefined, state: undefined, messages: [] })
    const [councilData, setCouncilData] = createSignal({ rows: [], settings: {}, models: [], consultations: [], turns: {}, posts: [], postsFor: null, objections: [], error: "" })
    // Council members with their part in the newest consultation, and the seat each sits in: its
    // session and where its model runs, which its live readings come from (src/ui/council-model.js).
    // The theme in use (applyLook, below), and its cast: the avatars the team wears where the user
    // chose none, which the launch passed until the themes load (src/ui/avatars.js checkCast).
    const [theme, setTheme] = createSignal()
    const cast = () => theme() ? theme().cast : options?.look?.cast
    const councilList = createMemo(() => councilCards({ rows: councilData().rows, consultations: councilData().consultations, turns: councilData().turns, cast: cast() }))
    const councilSeats = createMemo(() => memberSeats(councilList(), councilData().consultations, councilData().turns))
    // While a member works where the council shows, its readings are sampled as often as a running
    // session's; the records are read only while it shows, so nothing else counts them as current.
    const councilWorking = () => (sidebarShown() > 0 || showing("mission") || showing("council")) && councilSeats().some((seat) => seat.status === "running")
    // How long a turn has run, or the board waited, counts on while a consultation runs, also
    // when nothing else changes (a stalled turn).
    const [councilNow, setCouncilNow] = createSignal(Date.now())
    {
      const timer = setInterval(() => { if (activeConsultation(councilData().consultations)) setCouncilNow(Date.now()) }, 5000)
      rt.lifecycle.onDispose(() => clearInterval(timer))
    }
    // A member seated in a running consultation is read once as well, so its card shows the context
    // its seat holds at once.
    createEffect(() => readUsage(councilSeats().filter((seat) => seat.convened).map((seat) => seat.sessionID)))
    // The Files panel and the docked terminal (src/ui/terminal.jsx: shells on the machine that runs
    // the session's server) dock alike (src/ui/dock-model.js): each snapped left, right or below the
    // chat, which reflows beside them, or zoomed over it, holding the keys or not, with its side and
    // a size for each side kept. Hidden, each keeps what it holds: the terminal its running shells,
    // the Files panel an open file and its edits. dockOrder is the order they are placed in: one
    // opened joins after the one open already, which keeps its place, and Ctrl+X E swaps them;
    // dockSplit is the first one's share of a strip they split. Both are kept under nurel.docks.*.
    // frontDock names the one opened or focused last, the tab shown while neither holds the keys;
    // dockReserve is the room the chat made for them, which the /btw panel docks beside.
    const filesDock = createDock({ rt, name: "files" })
    const filesPanel = filesDock.state
    const terminalDock = createDock({ rt, name: "terminal" })
    const termDock = terminalDock.state
    const [frontDock, setFrontDock] = createSignal("files")
    const keptOrder = rt.prefs.get("nurel.docks.order", [])
    const [dockOrder, setDockOrder] = createSignal(Array.isArray(keptOrder) && keptOrder.length === 2 && keptOrder.includes("files") && keptOrder.includes("terminal") ? keptOrder : ["files", "terminal"])
    const [dockSplit, setDockSplit] = createSignal(SPLITS.includes(rt.prefs.get("nurel.docks.split")) ? rt.prefs.get("nurel.docks.split") : 0.5)
    const [dockReserve, setDockReserve] = createSignal({ left: 0, right: 0, bottom: 0 })
    // Mounted once first opened, so hiding keeps an open file.
    const [filesMounted, setFilesMounted] = createSignal(false)
    // One panel at a time in the Files panel's place: of the Files panel and the /btw panel, the one
    // opened or focused last holds it; the other stays open underneath, keeping its state (an open
    // file, a pinned panel's answers), and shows again once the one on top closes.
    const [dock, setDock] = createSignal("files")
    // Unsaved Files edits outlive a reload of the UI and quitting: kept on disk as the UI goes, they
    // come back when Files is next shown, as an edit to the file (./ui/unsaved-edits.js).
    const projectFolder = api.state.path.directory
    const editsOf = [nurelFolders().state, projectFolder]
    const filesMemory = { expanded: [""], selected: "", file: undefined, editor: undefined, recovered: readEdits(...editsOf) }
    if (filesMemory.recovered) filesMemory.pending = { path: filesMemory.recovered.path }
    const keepFileEdits = () => { keepEdits(...editsOf, filesMemory) }
    process.once("exit", keepFileEdits)
    rt.lifecycle.onDispose(() => { process.off("exit", keepFileEdits); keepFileEdits() })
    const docks = { files: filesDock, terminal: terminalDock }
    const dockSpecs = () => {
      const specs = { files: { id: "files", ...filesPanel(), open: filesPanel().open && (dock() === "files" || !btw()), min: PANEL_MIN.files }, terminal: { id: "terminal", ...termDock(), min: PANEL_MIN.terminal } }
      return dockOrder().map((id) => specs[id])
    }
    const advisorDock = createDock({ rt, name: "advisor" })
    const [advisorTab, setAdvisorTab] = createSignal("Now")
    const [seenAdvice, setSeenAdvice] = createSignal(0)
    const dockScreen = rt.terminal.size
    const dockShapes = (screen = dockScreen(), specs = dockSpecs()) => meetingLayout(screen, advisorDock.state(), specs, { front: frontDock(), split: dockSplit() })
    // Esc from a zoomed panel docks it again where it has room beside the chat, else gives the chat the keys.
    const backDock = (id) => docks[id].step("back", !dockShapes(dockScreen(), dockSpecs().map((spec) => spec.id === id ? { ...spec, full: false } : spec)).docks[id].full)
    // A strip's size, stepped or dragged, is every panel's in it, the one a tab hides too; a zoomed
    // panel steps back beside the chat.
    const sizeDocks = (id, size, layout = dockShapes()) => {
      const side = layout.docks[id].side
      Object.entries(layout.docks).filter(([other, shape]) => other === id || ((shape.shown || shape.shared) && !shape.full && shape.side === side)).forEach(([other]) => docks[other].size(side, size))
    }
    const keepDocks = () => Object.values(docks).forEach((item) => item.keep())
    const stepDockSize = (id, delta) => {
      const shape = dockShapes().docks[id]
      sizeDocks(id, stepSize(shape.size, delta, shape.full ? [SIZES[0], SIZES.at(-1)] : shape.range))
      keepDocks()
    }
    // A panel opened (not covered by /btw) or snapped to another side joins after the one there
    // already; either way it is the front one.
    const raiseDock = (id, side) => {
      if (!dockSpecs().find((spec) => spec.id === id).open || (side && side !== docks[id].state().side)) keepOrder([...dockOrder().filter((other) => other !== id), id])
      setFrontDock(id)
    }
    const keepOrder = (order) => { setDockOrder(order); rt.prefs.set("nurel.docks.order", order) }
    const keepSplit = (split) => { setDockSplit(split); rt.prefs.set("nurel.docks.split", split) }
    // Ctrl+X , . move the divider between two panels splitting a strip a tenth; Ctrl+X E swaps the
    // two, each keeping its share.
    const splitDocks = (delta) => {
      const divider = dockShapes().divider
      if (divider) keepSplit(stepSize(dockSplit(), delta, divider.range))
    }
    const swapDocks = () => {
      keepOrder([...dockOrder()].reverse())
      keepSplit(Math.round((1 - dockSplit()) * 20) / 20)
    }
    const stepFiles = (action) => action === "back" ? backDock("files") : filesDock.step(action)
    // The services view (/services, src/ui/services.jsx): the ports this project's agents and
    // terminals listen on, read every 2 s while it shows and every 10 s while only the sidebar's
    // line does, and soon after an agent's Bash call ends.
    const services = createServices({ root: options?.workspace ?? process.env.NUREL_WORKSPACE ?? api.state.path.directory, onDispose: rt.lifecycle.onDispose,
      cadence: () => showing("services") ? 2000 : sidebarShown() > 0 ? 10000 : 0, context: () => serviceContext(),
      onEnded: (share, reason) => notify("Services", reason === "mac" ? `Closed ${share.name} on :${share.port} on your Mac: it no longer listens here`
        : `Stopped sharing ${share.name} on :${share.port} on your network: ${reason === "unverified" ? "its original service could not be confirmed" : "it no longer listens there"}`, "warning"),
      mac: { open: (target) => link.request("service.open", target, { timeout: 20000 }), close: (port) => link.request("service.close", { port }, { timeout: 5000 }) } })
    // The plugins view (/plugins, src/ui/plugins.jsx): the NurelCode plugins and their states, read
    // every 2 s while it shows and every 30 s otherwise, for the sidebar's line when one needs the user.
    // A plugin added or removed here asks the runtime to reload, which gives agents its tools or takes them.
    // The model-backed ones read the registry, and their add sets its helper.
    const plugins = createPlugins({ onDispose: rt.lifecycle.onDispose, cadence: () => showing("plugins") ? 2000 : 30000, context: { registry: filename, workspace },
      done: (id, action, result) => {
        if (result?.error) return notify("Plugins", `${action === "add" ? "Adding" : action === "remove" ? "Removing" : "Checking"} ${id} failed: ${result.error}`, "error")
        if (action === "check") return notify("Plugins", `${id}: ${result.ok ? "the check passed" : `the check failed: ${result.detail}`}`, result.ok ? "success" : "error")
        if (process.env[LIVE_VARIABLE]) void requestReload(process.env[LIVE_VARIABLE]).catch(() => {})
        if (["image", "vision"].includes(id)) void readRegistry()
        const installs = Boolean(plugins.found().plugins.find((plugin) => plugin.id === id)?.needs?.install)
        notify("Plugins", action === "add" ? `${id} is ${result?.already ? "already " : ""}${installs ? "installed" : "set up"}; agents get its tools once NurelCode reloads, which it does when nothing runs`
          : result?.folder ? `Removed ${id} (${result.folder}); its tools go at the next reload` : `${id} had nothing ${installs ? "installed" : "to remove"}`, "success")
      } })
    const terms = createTerminals({ rt, directory: projectFolder, notify: (title, message, variant) => notify(title, message, variant), colors: () => terminalPalette(rt.colors),
      env: () => ({ [SERVICE_VARIABLE]: serviceMarker({ project: services.root(), kind: "terminal" }) }) })
    rt.lifecycle.onDispose(() => { terms.dispose(); rt.prefs.sidebarAside(false) })
    // Screens and Workflow share live captures with the web gallery. Keep
    // image metadata fresh while Files is visible, without scanning every shot.
    const [screensFocus, setScreensFocus] = createSignal()
    const [shots, setShots] = createSignal({ list: [], read: false, error: undefined })
    const [imageLibrary, setImageLibrary] = createSignal()
    const shotReads = { busy: false, pending: 0 }
    const refreshGallery = (level) => {
      if (lifecycle.disposed) return
      if (shotReads.busy) {
        shotReads.pending = Math.max(level, shotReads.pending)
        return
      }
      shotReads.busy = true
      const root = services.root()
      const current = () => !lifecycle.disposed && root === services.root()
      const images = readLibrary(root).then((library) => { if (current()) setImageLibrary({ ...library }) }, () => undefined)
      const list = level === 2 && listShots(root).then((list) => { if (current()) setShots({ list, read: true, error: undefined }) },
        (error) => { if (current()) setShots((before) => ({ ...before, read: true, error: error.message })) })
      void Promise.all([images, list]).finally(() => {
        shotReads.busy = false
        const pending = shotReads.pending
        shotReads.pending = 0
        if (pending) refreshGallery(pending)
      })
    }
    const readImages = () => refreshGallery(1)
    const readShots = () => refreshGallery(2)
    const livePanel = createMemo(() => showing("screens") || showing("workflow") ? "screens" : filesPanel().open ? "files" : undefined)
    const panelFeed = { close: undefined }
    rt.lifecycle.onDispose(() => panelFeed.close?.())
    createEffect(() => {
      const panel = livePanel()
      if (!panel || lifecycle.disposed) return
      const refresh = panel === "screens" ? readShots : readImages
      const stop = subscribeGallery(services.root(), refresh, { panel })
      // Reconcile edits made in place on filesystems with coarse timestamps.
      const timer = setInterval(refresh, 45000)
      panelFeed.close = () => { clearInterval(timer); stop() }
      onCleanup(panelFeed.close)
      refresh()
    })
    const shotsByTask = createMemo(() => shotCounts(shots().list))
    // Pictures in cells take 24-bit color where the terminal says it shows it, quadrant blocks unless
    // half blocks are asked for, and the terminal's own image protocol only where it surely draws it:
    // inside tmux only with tmux's passthrough on.
    const truecolor = truecolorTerminal(process.env)
    const blocks = blockMode(process.env)
    const [protocol, setProtocol] = createSignal(imageProtocol(process.env))
    if (process.env.TMUX && imageProtocol({ ...process.env, TMUX: "" })) void import("node:child_process").then((child) => child.execFile("tmux", ["show", "-gv", "allow-passthrough"], { timeout: 2000 },
      (error, stdout) => { if (!error && ["on", "all"].includes(String(stdout).trim())) setProtocol(imageProtocol(process.env, { passthrough: true })) }))
    // The review gallery's web page (src/gallery-server.js), started the first time it is asked for
    // and served, on the loopback address, while this UI runs; /services lists it. Over SSH o also
    // shares it on this machine's network address, after asking (galleryShared, shareGalleryPage).
    // Its server also serves the Files panel's download and manager links (fileLink, below): Files
    // lists what a manager page changes as it happens, and its uploads are noted together once
    // they pause, so a folder of many files makes one note.
    const gallery = { uploadLimitMB: MACHINE_DEFAULTS.uploadLimitMB, server: undefined, starting: undefined, uploads: [], noting: undefined }
    const noteUploads = () => {
      const items = gallery.uploads.splice(0)
      if (lifecycle.disposed || !items.length) return
      const renamed = items.filter((item) => item.as !== item.name)
      const folders = [...new Set(items.map((item) => item.folder))]
      notify("Files", items.length === 1 ? `Uploaded ${items[0].path}${items[0].taken ? ` (${items[0].name} was taken there)` : items[0].as === items[0].name ? "" : ` (sent as ${items[0].name})`} · ${formatSize(items[0].size)}`
        : `Uploaded ${items.length} files (${formatSize(items.reduce((sum, item) => sum + item.size, 0))}) into ${folders.length === 1 ? `${folders[0] || "the project folder"}${folders[0] ? "/" : ""}` : `${folders.length} folders`}${renamed.length ? `, ${renamed.length} renamed` : ""}`, "success")
    }
    rt.lifecycle.onDispose(() => { clearTimeout(gallery.noting); void gallery.server?.close() })
    const [galleryInfo, setGalleryInfo] = createSignal()
    const [galleryShared, setGalleryShared] = createSignal()
    const openGallery = () => {
      if (lifecycle.disposed) return Promise.reject(new Error("The review gallery has closed"))
      gallery.starting ??= import("./gallery-server.js").then((module) => {
        if (lifecycle.disposed) throw new Error("The review gallery has closed")
        return module.startGallery({ workspace: services.root(), links: {
          limit: () => gallery.uploadLimitMB * 1024 ** 2,
          onUpload: (item) => {
            if (lifecycle.disposed) return
            gallery.uploads.push(item)
            clearTimeout(gallery.noting)
            gallery.noting = setTimeout(noteUploads, 1000)
          },
          onChange: (change) => { if (!lifecycle.disposed) change.folders.forEach((folder) => filesMemory.listed?.(folder)) },
          // A manager page wears the theme in use and the team as Themes previews it: main, coders and reviewers.
          look: () => ({ theme: theme(), themes: themes(), team: avatarTeam().filter((row) => row.key === "nurel" || row.kind === "role") }),
          // What the user says to an agent from the gallery's video theater (src/gallery-actions.js).
          onAction: (action) => deliverGallery(action),
        } })
      }).then((server) => {
        if (lifecycle.disposed) return server.close().then(() => { throw new Error("The review gallery has closed") })
        gallery.server = server
        setGalleryInfo({ port: server.port, url: server.url })
        services.refresh()
        return server
      }, (error) => {
        gallery.starting = undefined
        throw error
      })
      return gallery.starting
    }
    // Saves on the server for a Files panel attached from a machine without the project folder,
    // one per UI so its hidden session is found once.
    const filesRemote = remoteFiles(rt.serverRequest, rt.files.read)
    // How many live sidebars are mounted; the runtime unmounts the sidebar on narrow terminals.
    const [sidebarShown, setSidebarShown] = createSignal(0)
    // Whether the home screen shows, whose team line counts the council as Mission control does.
    const [homeShown, setHomeShown] = createSignal(0)
    // Generation speed per agent, sampled from the slots while the UI is up (the charts say
    // "since opened"): at most 60 points each.
    const speedHistory = new Map()
    const [historyVersion, setHistoryVersion] = createSignal(0)
    // Show whether each pinned slot is reading its prompt or generating. Poll every 1.5 s while
    // the viewed session runs, a council member works, or Mission control or a live view is open,
    // and every 5 s while only the sidebar's lanes show; never overlapping, with short timeouts.
    const [slotStats, setSlotStats] = createSignal({})
    // Each /slots URL with the variable that holds its server's key, when it has one: the roster's,
    // and while a council member works, its seat's.
    const slotKeys = new Map([roster.main, roster.coordinator, ...roster.specialists].filter((item) => item?.slotsURL).map((item) => [item.slotsURL, item.slotsKeyEnv]))
    // A keyed server is read only with its key: without it, every sample would be refused (401).
    const slotSources = () => [...new Map([...slotKeys, ...councilSeats().filter((seat) => seat.status === "running" && seat.slotsURL).map((seat) => [seat.slotsURL, seat.slotsKeyEnv])])]
      .filter(([, key]) => !key || process.env[key])
    {
      const sampling = { busy: false, at: 0 }
      const sample = async () => {
        const sources = slotSources()
        const running = ["busy", "retry"].includes(sessionState(rt.route.sessionID())) || councilWorking()
        const shown = showing("mission") || showing("workflow") || showing("watch")
        if (!sources.length || (!shown && !running && !sidebarShown())) {
          if (Object.keys(slotStats()).length) setSlotStats({})
          return
        }
        if (sampling.busy || (!shown && !running && Date.now() - sampling.at < 5000)) return
        sampling.busy = true
        sampling.at = Date.now()
        const samples = await Promise.all(sources.map(([url, key]) => withTimeout(2500, (signal) => fetch(url, { headers: key && currentKey(key) ? { Authorization: `Bearer ${currentKey(key)}` } : {}, signal })
          .then(async (response) => response.ok ? response.json() : response.status === 503 && /loading/i.test(await response.text()) ? "loading" : undefined), rt.lifecycle.signal)
          .catch(() => undefined).then((slots) => [url, slots])))
        sampling.busy = false
        if (lifecycle.disposed) return
        const at = Date.now()
        const read = samples.filter(([, slots]) => Array.isArray(slots) || slots === "loading")
        // Idle slots that read as they did last time change nothing shown: keeping the same record
        // leaves the cards alone, where a new one laid out and drew the whole screen every few seconds.
        // A busy slot is always taken: its phase comes from the change between two samples.
        const idle = read.every(([, slots]) => Array.isArray(slots) && slots.every((slot) => !slot?.is_processing))
        setSlotStats((previous) => idle && read.length === Object.keys(previous).length && read.every(([url, slots]) => JSON.stringify(slots) === JSON.stringify(previous[url]?.slots))
          ? previous : Object.fromEntries(read.map(([url, slots]) => [url, { at, slots, previous: previous[url] && { at: previous[url].at, slots: previous[url].slots } }])))
      }
      const timer = setInterval(() => { void sample() }, 1500)
      rt.lifecycle.onDispose(() => clearInterval(timer))
    }
    // The last slot sample can lag the session by one poll: a permission prompt, or a turn that
    // already finished, is what matters then.
    const slotOf = (item) => {
      if (["waiting for you", "idle", "cut off", "done", "disabled"].includes(item?.status)) return undefined
      const stats = item?.slotsURL && item.slot !== undefined ? slotStats()[item.slotsURL] : undefined
      if (!stats || stats.slots === "loading") return undefined
      const find = (slots) => Array.isArray(slots) ? slots.find((slot) => slot.id === item.slot) : undefined
      return slotPhase(find(stats.slots), find(stats.previous?.slots), stats.previous ? stats.at - stats.previous.at : 0)
    }
    const activity = (item) => {
      const stats = item?.slotsURL && item.slot !== undefined ? slotStats()[item.slotsURL] : undefined
      // A restarted llama.cpp server answers 503 while loading; the runtime keeps retrying meanwhile.
      if (stats?.slots === "loading" && !["waiting for you", "idle", "cut off", "done", "disabled"].includes(item?.status)) return "server is loading its model; requests resume when it is ready"
      return phaseLabel(slotOf(item))
    }
    // The goal ledger is re-assessed on every poll: an edited evidence file changes
    // a criterion's state without touching goal.json.
    if (workspace && roster.specialists?.some((item) => item.enabled && item.role === "coder")) installTeamExit(api, workspace,
      { ownership: process.env.NUREL_WORKFLOW_RUNTIME_OWNERSHIP, parentPID: process.env.NUREL_WORKFLOW_RUNTIME_PARENT, presence: process.env[PRESENCE_VARIABLE] })
    // The terminal UI's own memory beside the server plugins', in .nurel/memory.jsonl (src/memory-record.js).
    if (workspace) rt.lifecycle.onDispose(startMemoryRecord({ workspace, thread: "ui" }).stop)
    const [teamView, setTeamView] = createSignal({ tasks: [], omitted: 0 })
    // The periodic reconcile mostly reads the same view again: only a change (observedAt aside) is
    // set, so the views built on it are not rebuilt and redrawn every few seconds.
    const teamRead = { last: "", observedAt: undefined }
    const showTeam = (view) => {
      teamRead.observedAt = view.observedAt
      const text = JSON.stringify({ ...view, observedAt: undefined })
      if (text === teamRead.last) return
      teamRead.last = text
      setTeamView(view)
    }
    const teamObserver = workspace
      ? observeTeamView({ workspace, read: teamViewReader(workspace), client: api.client, onChange: showTeam,
        subscribe: api.event?.on ? (type, handler) => api.event.on(type, handler) : undefined }) : undefined
    if (teamObserver) {
      createEffect(() => {
        const sessionID = rt.route.sessionID()
        const parts = sessionID ? api.state.session.messages(sessionID).slice(-100).flatMap((message) => api.state.part(message.id)) : []
        void teamObserver.select(sessionID, teamTaskIDs(parts))
      })
      rt.lifecycle.onDispose(() => teamObserver.dispose())
    }
    // The team's root tells main once when the merge gate is slow or backed up (src/team-gate-watch.js);
    // the user hears it too: a toast once per notice, then a sidebar notice and a row at the top of
    // Mission control's log while the run or wait lasts.
    const gateToasted = new Set()
    createEffect(() => {
      const gate = teamView().gate
      if (!gate || gateToasted.has(gate.key)) return
      gateToasted.add(gate.key)
      rt.dialog.toast({ title: gate.title, message: [gate.summary, ...gate.causes, "Main gets the details and next steps; the sidebar notice shows them."].join("\n"), variant: "warning", duration: 20000 })
    })
    // Merges that wait on uncommitted work in the main checkout (src/team-checkout.js): a toast once
    // per reason, then a sidebar notice, a home line, the Workflow health strip and each task's row.
    const blocked = createMemo(() => mergeBlock(teamView().tasks ?? []))
    const blockToasted = new Set()
    createEffect(() => {
      const block = blocked()
      if (!block || blockToasted.has(block.text)) return
      blockToasted.add(block.text)
      rt.dialog.toast({ title: "Merge waits", message: block.operation ? block.body : `${block.text}. Main commits a change it made; a change you made is yours to commit, stash or revert. Other tasks keep merging.`, variant: "warning", duration: 20000 })
    })
    const [goalState, setGoalState] = createSignal()
    // Lessons and team settings main proposed, awaiting the user: read with the goal, whose ledger
    // stores them, but never counted or shown with it; a line of their own names them (/lessons).
    const [reviewWaiting, setReviewWaiting] = createSignal("")
    const goalReader = goalStateReader({ workspace, onSummary: setGoalState, onReview: setReviewWaiting, active: () => !lifecycle.disposed })
    rt.lifecycle.onDispose(() => goalReader.dispose())
    if (workspace) {
      void goalReader.refresh()
      const timer = setInterval(() => { void goalReader.refresh() }, 3000)
      rt.lifecycle.onDispose(() => clearInterval(timer))
    }
    // Themes: NurelCode's, then yours from your and the project's folders, each with its colors,
    // design and cast. Anything broken is reported and skipped; the theme chosen is remembered on
    // this machine.
    const [loadedThemes, setLoadedThemes] = createSignal(new Map())
    // design is the theme's design as the terminal's font draws it (src/design.js fitDesign), in the
    // glyph tier glyphs holds (src/font-tier.js): the user's choice, else what the font covers; null
    // once the font could not be measured, when the theme's own glyphs are drawn. Until the theme and
    // the glyphs are known it is the design the launch fitted to the font, else the default theme's:
    // every view draws from the first frame.
    const [glyphs, setGlyphs] = createSignal()
    const design = createMemo(() => theme() && glyphs() !== undefined ? fitDesign(theme().design, glyphs()) : options?.look?.design ?? DEFAULT_DESIGN)
    const avatarGlyphs = () => ({ ascii: design().glyphs.ascii, tier: design().glyphs.tier, fit: design().glyphs.fit })
    // A theme of yours in one of the runtime's colors is offered once the runtime has those; its
    // terminal-palette theme comes later.
    const themes = createMemo(() => new Map([...loadedThemes()].filter(([, item]) => item.path || item.document || rt.themes.has(item.runtime))))
    const [avatarFiles, setAvatarFiles] = createSignal(new Map())
    const clock = createClock()
    rt.lifecycle.onDispose(() => clock.setActive(false))
    // With nobody at the keyboard or mouse for two minutes the clock rests (src/ui/clock.js) until
    // the terminal sends anything again: a key, a paste, the mouse or a resize. The listener only
    // notes the time; it takes no input from anyone.
    {
      const presence = { at: Date.now(), timer: undefined }
      const rest = () => {
        const left = 120000 - (Date.now() - presence.at)
        presence.timer = left > 0 ? setTimeout(rest, left) : undefined
        presence.timer?.unref?.()
        if (left <= 0) clock.setResting(true)
      }
      const seen = () => {
        presence.at = Date.now()
        if (presence.timer !== undefined) return
        clock.setResting(false)
        rest()
      }
      seen()
      const stopActivity = rt.input.onActivity(seen)
      rt.lifecycle.onDispose(() => {
        clearTimeout(presence.timer)
        stopActivity()
      })
    }
    const [tick, setTick] = createSignal(0)
    // Animated leaves call this while mounted, so the clock only runs while something moves. A
    // showcase (the welcome, the loading view) moves while it shows, with nobody working.
    const [showcases, setShowcases] = createSignal(0)
    const useTick = (showcase = false) => {
      const stop = clock.subscribe((value) => setTick(value))
      if (showcase) setShowcases((count) => count + 1)
      onCleanup(() => { stop(); if (showcase) setShowcases((count) => count - 1) })
      return tick
    }
    // The sidebar and the line beside the chat prompt lie under every full-screen view: they take the
    // clock only while no view covers them, and read 0 meanwhile, so nothing hidden is drawn again.
    const useCoveredTick = () => {
      createEffect(() => { if (!covered()) onCleanup(clock.subscribe((value) => setTick(value))) })
      return () => covered() ? 0 : tick()
    }
    // Previews overlap while moving through /themes; only the latest call may set the theme, so
    // a slow install for an earlier preview cannot land after Esc restored the previous choice.
    // shown is the runtime theme this plugin set last.
    const applying = { n: 0, shown: undefined, owner: undefined, ready: false, initial: undefined }
    const lookFolder = nurelFolders().config
    const preferredLook = (id) => {
      const saved = readThemeChoice(lookFolder)
      const pinned = id && (sessionTheme(lookFolder, id) ?? rt.prefs.get("nurel.theme." + id))
      return startTheme(untrack(themes), saved?.theme ?? rt.prefs.get("nurel.theme"), process.env, pinned).theme?.name
    }
    const [screenReset, setScreenReset] = createSignal(false)
    const resetNotice = { title: "Screen was reset", help: "Quit and start NurelCode again" }
    const applyLook = async (name, { remember = true } = {}) => {
      const picked = pickTheme(name, themes())
      if (!picked) return
      const n = ++applying.n
      setTheme(picked)
      clock.setMotion(motionOf(picked.design))
      if (remember && applying.owner) {
        try { saveSessionTheme(lookFolder, applying.owner, picked.name) } catch (error) {
          rt.prefs.set("nurel.theme." + applying.owner, picked.name)
          rt.dialog.toast({ title: "Session theme", message: error.message, variant: "warning" })
        }
      }
      if (remember && !applying.owner) void writeThemeChoice(lookFolder, { theme: picked.name }).catch(() => { rt.prefs.set("nurel.theme", picked.name) })
      if (options?.appearance !== true) return
      const source = await themeSource(picked, { cacheDir: path.join(nurelFolders().cache, "themes") }).catch(() => undefined)
      if (!source || lifecycle.disposed || n !== applying.n) return
      const installed = source.path ? await rt.themes.install(source.path).then(() => true, () => false) : true
      if (installed && !lifecycle.disposed && n === applying.n && rt.themes.select(source.name)) applying.shown = source.name
    }
    // The runtime's own theme list, still in the command palette as Switch theme, sets a theme too.
    // When its dialog closes on a theme other than the one set here, that theme is kept, as if
    // picked in Themes.
    const watched = { open: false, ready: rt.themes.ready, selected: rt.themes.selected, restore: undefined }
    if (options?.appearance === true) createEffect(() => {
      const selected = rt.themes.selected
      const ready = rt.themes.ready
      if (!watched.open && rt.dialog.isOpen()) applying.initial = selected
      const closed = watched.open && !rt.dialog.isOpen()
      watched.open = rt.dialog.isOpen()
      // Reset TUI remounts the runtime's theme context with its launch default. The plugin and
      // installed themes survive; restore our current look once that context is ready again.
      // Normal theme selections leave ready alone, so they still belong to the user's picker.
      if (watched.ready && !ready) {
        watched.restore = watched.selected
        setScreenReset(true)
      }
      watched.ready = ready
      if (!ready) return
      if (watched.restore) {
        const previous = watched.restore
        watched.restore = undefined
        // Another plugin or the runtime's picker may have selected a theme we do not list.
        if (previous !== applying.shown && rt.themes.has(previous)) {
          watched.selected = previous
          rt.themes.select(previous)
          return
        }
        if (untrack(theme)) void applyLook(untrack(theme).name, { remember: false })
        return
      }
      watched.selected = selected
      if (!closed || selected === applying.initial || selected === applying.shown || !untrack(theme)) return
      const picked = [...untrack(themes).values()].find((item) => item.runtime === selected)
      if (picked) void applyLook(picked.name)
    })
    // The font is measured beside the loading; its glyphs reach the design once known, never the colours.
    const savedLook = readThemeChoice(lookFolder)
    createEffect(() => {
      const owner = resumeID(rt.route.sessionID())
      if (owner === applying.owner) return
      applying.owner = owner
      if (applying.ready) void untrack(() => applyLook(preferredLook(owner), { remember: false }))
    })
    const measuring = glyphTier(glyphChoice(savedLook?.glyphs)).catch(() => null)
    void measuring.then((tier) => { if (!lifecycle.disposed) setGlyphs(tier) })
    void Promise.all([loadThemes({ userDirs: yourThemeFolders(nurelFolders().config, workspace) }),
      loadAvatars([path.join(nurelFolders().config, "avatars"), ...(workspace ? [path.join(workspace, ".nurel", "avatars")] : [])])])
      .then(async ([{ themes: loaded, problems: themeProblems }, { avatars, problems: avatarProblems }]) => {
        if (lifecycle.disposed) return
        setLoadedThemes(loaded)
        setAvatarFiles(avatars)
        // The runtime refreshes a theme it already has only on the first launch after NurelCode
        // changes, so every NurelCode theme is offered then, not only the one in use.
        if (options?.appearance === true) new Set([...loaded.values()].map((item) => item.path).filter(Boolean)).forEach((file) => { void rt.themes.install(file).catch(() => {}) })
        const problems = [...themeProblems, ...avatarProblems]
        if (problems.length) rt.dialog.toast({ title: "Themes", message: problems.map((item) => `${path.basename(item.file)}: ${item.message}`).join("\n"), variant: "warning", duration: 10000 })
        applying.ready = true
        applying.owner = resumeID(rt.route.sessionID())
        await applyLook(applying.owner ? preferredLook(applying.owner) : options?.look?.name ?? preferredLook(), { remember: false })
        // Said once: why this session is not in the theme its attach asked for (src/theme.js startTheme).
        const note = options?.look?.note
        if (note && rt.prefs.get("nurel.theme-note") !== note) {
          rt.prefs.set("nurel.theme-note", note)
          rt.dialog.toast({ title: "Themes", message: note, variant: "info", duration: 10000 })
        }
        const tier = await measuring
        if (lifecycle.disposed) return
        // Said once: a font without blocks gets simpler glyphs, and where to change that.
        if (tier && tier.override === "auto" && tier.tier !== "full" && !theme()?.design.glyphs.ascii && !rt.prefs.get("nurel.glyphs-hint", false)) {
          rt.prefs.set("nurel.glyphs-hint", true)
          const font = tier.font?.family ?? tier.font?.font
          rt.dialog.toast({ title: "Themes", message: `${font ? `${font} lacks` : "This terminal's font may lack"} some of NurelCode's glyphs, so themes and avatars draw ${tier.tier} ones. /themes > Glyphs changes it.`, variant: "info", duration: 10000 })
        }
      }).catch(() => {})
    // props.action ({ label, run }) takes the place of ok: Enter or a click closes the dialog and runs it.
    // props.footer adds a note beside the keys. Both may change while the dialog is open.
    const [phone, setPhone] = createSignal()
    const phoneLink = { child: undefined }
    const stopPhone = () => {
      phoneLink.child?.stdin.end()
      phoneLink.child = undefined
      setPhone(undefined)
    }
    rt.lifecycle.onDispose(stopPhone)

    async function openPhone(retry) {
      if (phone()) return openScreen({ name: "phone" })
      if (phoneLink.child) return
      if (!options?.node) return notify("Phone", "Launch with nurelcode to enable pairing.", "warning")
      const { spawn } = await import("node:child_process")
      if (phoneLink.child || lifecycle.disposed) return
      const child = spawn(options.node, [fileURLToPath(new URL("./mobile/terminal.js", import.meta.url))], { stdio: ["pipe", "pipe", "ignore"] })
      phoneLink.child = child
      const failed = (message) => {
        if (child !== phoneLink.child) return
        stopPhone()
        notify("Phone", message, "warning")
      }
      child.on("error", (error) => failed(error.message))
      child.stdin.on("error", (error) => failed(error.message))
      child.once("close", () => {
        const current = phone()
        if (current?.type === "waiting" && Date.now() >= current.cutoff) {
          return failed(current.reached ? "Invitation expired. Reopen /phone for a new link."
            : "No page request before expiry. Check the network and browser’s local network access, then run /phone.")
        }
        failed("Phone sharing ended. Run /phone to pair again.")
      })
      readEvents(child.stdout, (event) => {
        if (child !== phoneLink.child) return
        if (event.type === "error") return failed(event.message)
        if (event.type === "choose") {
          if (!event.projects.length) return failed("Start a project with nurelcode host start, then run /phone.")
          const projects = [...new Set([workspace, ...event.projects])].filter((item) => event.projects.includes(item))
          const networks = [...event.networks, { address: "127.0.0.1", name: "Local preview" }]
          const choices = projects.flatMap((project) => networks.map((network) => ({
            title: network.address === "127.0.0.1" ? "Local preview only · No phone access or QR" : network.kind === "LAN" ? `${network.label || network.name} · ${network.address} · HTTP` : `Pair over ZeroTier · ${network.address}`,
            category: project === workspace ? `Current project · ${project}` : project,
            description: network.kind === "LAN" ? "Unencrypted · Trusted networks only · Full chat and Main access" : network.name + " · Paired browser can read chats, view captures and direct Main",
            value: JSON.stringify({ workspace: project, network }),
          })))
          if (retry && choices.some((choice) => choice.value === retry)) {
            child.stdin.write(retry + "\n")
            return
          }
          let selected = false
          openDialog(() => <rt.dialog.Select title={event.blocked && event.networks.length ? "Phone · macOS firewall blocks incoming connections" : event.networks.length ? "Phone · Choose a trusted private network" : "No phone QR · Connect to a private LAN or ZeroTier"}
            options={choices} onSelect={(choice) => {
              if (child !== phoneLink.child || selected) return
              selected = true
              phoneLink.choice = choice.value
              child.stdin.write(choice.value + "\n")
              rt.dialog.close()
            }} />, () => {
            if (!selected && child === phoneLink.child) stopPhone()
          })
          return
        }
        if (event.type === "outside") {
          if (phone()?.type === "waiting") setPhone((previous) => ({ ...previous, outside: true }))
          return
        }
        if (event.type === "page") {
          if (phone()?.type === "waiting") setPhone((previous) => ({ ...previous, reached: true }))
          return
        }
        if (event.type === "waiting") {
          setPhone({ ...event, host: new URL(event.invite).host })
          return openScreen({ name: "phone" })
        }
        setPhone((previous) => ({ ...previous, type: event.type, qr: "", invite: "" }))
        if (/^\d{6}$/.test(event.type)) notify("Phone", "Check the digits in /phone before approving access.", "info")
      })
    }

    function PhoneOverlay() {
      const ref = holdFocus()
      const dimensions = useTerminalDimensions()
      const [now, setNow] = createSignal(Date.now())
      const timer = setInterval(() => setNow(Date.now()), 1000)
      onCleanup(() => clearInterval(timer))
      const status = () => phone()?.type
      const waiting = () => status() === "waiting"
      const pending = () => /^\d{6}$/.test(status())
      const local = () => phone()?.address === "127.0.0.1"
      const fits = () => dimensions().width >= 45 && dimensions().height >= 24
      const compact = () => waiting() && !local() && fits() && dimensions().height < 29
      const left = () => Math.max(0, Math.ceil(((phone()?.cutoff ?? 0) - now()) / 1000))
      const prompt = () => {
        if (local()) return "Copy the link and open it on the host."
        if (phone()?.reached) return compact() ? "Page request" : "Page requested · Waiting for pairing"
        if (phone()?.outside) return compact() ? "Wrong subnet" : "Outside subnet · Press n to change network"
        if (phone()?.blocked) return compact() ? "Firewall" : "macOS blocks incoming connections"
        const lan = phone()?.kind === "LAN"
        if (left() <= 105) {
          if (compact()) return "No request"
          return lan ? "No page request · Check Wi-Fi or press n to change network" : "No page request · Check ZeroTier or press n to choose LAN"
        }
        if (compact()) return lan ? "LAN · HTTP" : "ZeroTier"
        return lan ? "Scan on the same trusted LAN · HTTP" : "Scan with your phone on ZeroTier"
      }
      const act = (key) => {
        if (key === "s") {
          stopPhone()
          closeScreen()
        }
        if (key === "n" || key === "r" && (waiting() || pending() || !phone())) {
          const choice = key === "r" ? phoneLink.choice : undefined
          stopPhone()
          closeScreen()
          void openPhone(choice).catch((error) => notify("Phone", error.message, "warning"))
          return
        }
        if (key === "a" && pending()) phoneLink.child?.stdin.write(JSON.stringify({ number: status() }) + "\n")
        if (key === "c" && waiting()) {
          const failure = local() ? "Could not copy the local link. Check clipboard access." : "Could not copy. Scan the QR instead."
          void rt.clipboard.copy(phone().invite).then((result) =>
            notify("Phone", result.confirmed ? "Private invitation copied" : "Copy requested. Keep this link private.", "info"),
          () => notify("Phone", failure, "warning"))
        }
      }
      onCleanup(rt.input.overlay((event) => {
        if (event.defaultPrevented || rt.dialog.depth() > 0) return
        event.preventDefault()
        event.stopPropagation()
        if (event.ctrl || event.meta || event.shift || event.super) return
        if (event.name === "escape") return closeScreen()
        act(event.name)
      }, () => rt.dialog.depth() === 0))
      return <box ref={ref} focusable position="absolute" left={0} top={0} width="100%" height="100%" zIndex={100}
        backgroundColor={rt.colors.background} alignItems="center" justifyContent="center">
        <Show when={!compact()}>
          <text fg={rt.colors.primary} wrapMode="none"><b>{local() ? "LOCAL PREVIEW" : "PHONE"} · {phone()?.host ?? "offline"} · {path.basename(phone()?.workspace ?? "")}</b></text>
        </Show>
        <Show when={waiting()}>
          <Show when={!compact()}><text fg={rt.colors.text}>{prompt()} · {left()}s left</text></Show>
          <Show when={!local() && fits()} fallback={<text fg={rt.colors.textMuted}>{local() ? "This link works only on the host. Press n for LAN or ZeroTier." : "Resize to 45 columns × 24 rows to scan, or copy the private link."}</text>}>
            <box width={45} height={23} flexShrink={0} backgroundColor="#ffffff"><text wrapMode="none" fg="#000000">{phone()?.qr}</text></box>
          </Show>
          <Show when={compact()} fallback={<text fg={rt.colors.primary} onMouseUp={() => act("c")}><b>c  Copy private invitation</b></text>}>
            <text fg={rt.colors.text} wrapMode="none">{prompt()} {left()}s c Copy n Net r New s End</text>
          </Show>
        </Show>
        <Show when={pending()}>
          <text fg={rt.colors.text}>Check that your browser shows these digits</text>
          <text fg={rt.colors.primary}><b>   {status()}</b></text>
          <text fg={rt.colors.text}>Approval gives this browser access to chats, gallery and control of Main.</text>
          <text fg={rt.colors.primary} onMouseUp={() => act("a")}><b>a  Approve matching browser</b></text>
        </Show>
        <Show when={status() === "approved"}><text>Waiting for the browser to finish connecting…</text></Show>
        <Show when={status() === "connected"}><text fg={rt.colors.text}>Paired · This browser can reconnect for up to 8 hours while this terminal stays open.</text></Show>
        <Show when={!phone()}><text>Sharing ended</text></Show>
        <Show when={!compact()}><box flexDirection={dimensions().width < 45 ? "column" : "row"} justifyContent="center" gap={dimensions().width < 45 ? 0 : 1}>
          <text fg={rt.colors.primary} onMouseUp={() => act("n")}>n Change network</text>
          <Show when={waiting() || pending() || !phone()}><text fg={rt.colors.primary} onMouseUp={() => act("r")}>r New link</text></Show>
          <text fg={rt.colors.text} onMouseUp={() => act("s")}>s Stop</text>
          <text fg={rt.colors.textMuted} onMouseUp={() => closeScreen()}>Esc Hide</text>
        </box></Show>
      </box>
    }

    function InformationDialog(props) {
      const dimensions = useTerminalDimensions()
      const view = { scroll: undefined }
      const depth = rt.dialog.depth()
      // The native dialog starts one quarter down the terminal. Reserve space
      // for its padding and our fixed heading/confirmation outside the scroll area.
      // The inner wrappers fit the text; the outer viewport caps long content.
      const height = () => Math.max(1, Math.min(28, Math.floor(dimensions().height * 0.75) - 6))
      onCleanup(rt.input.overlay((event) => {
        if (event.defaultPrevented || rt.dialog.depth() !== depth || event.ctrl || event.meta || event.super || event.shift) return
        // An agent's details offer its live view; it opens after this key is handled.
        if (event.name === "v" && props.onWatch) {
          event.preventDefault()
          event.stopPropagation()
          rt.dialog.close()
          setTimeout(props.onWatch, 0)
          return
        }
        if (event.name === "return") {
          event.preventDefault()
          event.stopPropagation()
          confirm()
          return
        }
        const directions = { up: -1, down: 1, pageup: -Math.max(1, height() - 1), pagedown: Math.max(1, height() - 1) }
        const delta = Object.hasOwn(directions, event.name) ? directions[event.name] : undefined
        if (delta === undefined && event.name !== "home" && event.name !== "end") return
        event.preventDefault()
        event.stopPropagation()
        if (delta !== undefined) view.scroll?.scrollBy(delta)
        if (event.name === "home") view.scroll?.scrollTo(0)
        if (event.name === "end") view.scroll?.scrollTo(view.scroll.scrollHeight)
      }, () => rt.dialog.depth() === depth))
      // The action runs once this dialog has closed, so a dialog it opens is not closed with it.
      const confirm = () => {
        const action = props.action
        rt.dialog.close()
        if (action) setTimeout(action.run, 0)
      }
      return <box paddingLeft={2} paddingRight={2} gap={1}>
        <box flexDirection="row" justifyContent="space-between">
          <text fg={rt.colors.text}><b>{props.title}</b></text>
          <text fg={rt.colors.textMuted} onMouseUp={() => rt.dialog.close()}>esc</text>
        </box>
        <scrollbox ref={(scroll) => { view.scroll = scroll }} maxHeight={height()} scrollX={false}
          contentOptions={{ minHeight: 0 }} wrapperOptions={{ flexGrow: 0 }} viewportOptions={{ flexGrow: 0 }}
          verticalScrollbarOptions={{ trackOptions: { backgroundColor: rt.colors.backgroundPanel, foregroundColor: rt.colors.borderActive } }}>
          <text fg={rt.colors.textMuted} flexShrink={0}>{props.message}</text>
        </scrollbox>
        <box flexDirection="row" justifyContent="space-between" paddingBottom={1}>
          <text fg={rt.colors.textMuted}>↑↓ scroll{props.onWatch ? " · v watch live" : ""}{props.footer ? ` · ${props.footer}` : ""}</text>
          <box paddingLeft={3} paddingRight={3} backgroundColor={rt.colors.primary} onMouseUp={confirm}>
            <text fg={rt.colors.background}>{props.action?.label ?? "ok"}</text>
          </box>
        </box>
      </box>
    }
    // The Copy panel: text NurelCode could not surely put on the user's own clipboard, or was asked
    // to show for copying, in full and wrapped, under one line saying what happened to it. It is a
    // picker (src/ui/copy-model.js copyPick): ↑/↓ (k/j) move the highlight from the first item,
    // Enter or c copies the highlighted item and 1–9 that one, through copyItem as every copy does.
    // A copy that surely reached a clipboard closes the panel and is told in a toast; one that may
    // not have stays here, the status saying where it went. While it shows the terminal has the
    // mouse, so a drag selects the text as in any other program (a click therefore never reaches
    // the panel); Esc closes it and the mouse comes back (also when another dialog replaces it).
    // The native dialog starts a quarter down the terminal: the panel fits below that, its title,
    // status and keys always shown and its items scrolling between them, the highlighted one in view.
    function CopyDialog(props) {
      const dimensions = useTerminalDimensions()
      const view = { scroll: undefined }
      const depth = rt.dialog.depth()
      const [chosen, setChosen] = createSignal(0)
      const [status, setStatus] = createSignal(props.status)
      const shown = { now: true }
      onCleanup(() => { shown.now = false })
      onCleanup(rt.mouse.release())
      const highlight = (index) => {
        setChosen(index)
        view.scroll?.scrollChildIntoView(`copy-item-${index}`)
      }
      const copy = (index) => {
        const item = props.items[index]
        highlight(index)
        void copyItem(props.title, item, (result) => {
          if (shown.now) rt.dialog.close()
          return copiedNote(result, item.label, item.text)
        }, (note) => shown.now ? setStatus(note) : notify(props.title, note, "warning"))
      }
      onCleanup(rt.input.overlay((event) => {
        if (event.defaultPrevented || rt.dialog.depth() !== depth || event.ctrl || event.meta || event.super || event.shift) return
        const action = copyPick(event.name, chosen(), props.items.length)
        if (!action) return
        event.preventDefault()
        event.stopPropagation()
        if (action.close) return rt.dialog.close()
        if (action.copy !== undefined) return copy(action.copy)
        if (action.scroll !== undefined) return view.scroll?.scrollBy(action.scroll * Math.max(1, view.scroll.height - 1))
        highlight(action.index)
      }, () => rt.dialog.depth() === depth))
      const glyph = (text) => plain(design().glyphs, text)
      // A short terminal (80x24) cannot spare the blank rows between the parts: the hint, the status and
      // the keys alone would fill the panel, pushing the keys out of view and leaving no room for items.
      return <box paddingLeft={2} paddingRight={2} paddingBottom={1} gap={dimensions().height < 30 ? 0 : 1} maxHeight={Math.max(8, dimensions().height - Math.ceil(dimensions().height / 4) - 1)}>
        <box flexDirection="row" justifyContent="space-between" flexShrink={0}>
          <text fg={rt.colors.text}><b>{props.title}</b></text>
          <text fg={rt.colors.textMuted}>esc</text>
        </box>
        <Show when={sshService && !mac()}><text fg={rt.colors.text} wrapMode="word" flexShrink={0}>{macHint(sshService)}</text></Show>
        <text fg={rt.colors.warning} wrapMode="word" flexShrink={0}>{status()}</text>
        {/* Only the items give way to a short terminal; the wrappers fit them when they are few. */}
        <scrollbox ref={(scroll) => { view.scroll = scroll }} flexShrink={1} minHeight={2} scrollX={false}
          contentOptions={{ minHeight: 0 }} wrapperOptions={{ flexGrow: 0, flexShrink: 1 }} viewportOptions={{ flexGrow: 0, flexShrink: 1 }}
          verticalScrollbarOptions={{ trackOptions: { backgroundColor: rt.colors.backgroundPanel, foregroundColor: rt.colors.borderActive } }}>
          <box gap={1} flexShrink={0}>
            <Index each={props.items}>{(item, index) => <box id={`copy-item-${index}`} flexDirection="column" flexShrink={0}>
              <text fg={index === chosen() ? rt.colors.primary : rt.colors.textMuted} wrapMode="none">
                {glyph(`${index === chosen() ? "▸" : " "} ${index < 9 ? index + 1 : " "}  ${item().label}`)}
              </text>
              {/* Keep the wrapped value clear of the scrollbar's last column. */}
              <box paddingLeft={5} paddingRight={1}><text fg={rt.colors.text} wrapMode="char">{item().text}</text></box>
            </box>}</Index>
          </box>
        </scrollbox>
        <text fg={rt.colors.textMuted} wrapMode="word" flexShrink={0}>{glyph(copyPickHint(props.items.length))}</text>
      </box>
    }
    // Bare /goal: the goal, its contract (what the user set and accepted) and main's plan criteria, each
    // with its state (marked when changed since the user last looked), every criterion change with main's
    // to undo, goal changes to accept or reject (the criterion changes waiting from before they applied at
    // once all together, exactly as listed), and a new goal. With neither a goal nor a goal change it
    // opens the target picker. The goal is what the user wants. Lessons on how the team works are
    // decided in /lessons. A provisional goal (main set it from the user's request, src/goal.js) leads with
    // Confirm, Edit and Undo. Every key goes through the runtime's own dialog, which acts only while shown.
    const chooseWork = async () => {
      const ledger = await loadGoal(workspace)
      const current = ledger.goal
      const shown = shownGoal(ledger)
      const sessionID = rt.route.sessionID()
      const failed = (error) => notify("Goal", error.message, "error")
      const show = (items, saved) => selectOnce({
        title: saved ? "Saved goals · choose one to preview" : "Main’s suggestions · choose one to preview",
        options: items.map((item, index) => ({ value: String(index), title: saved ? `${item.id} · ${item.statement}` : item.statement,
          description: saved ? `${FINISH[item.finish].label} · ${item.criteria.length} criteria` : "Preview before setting" })),
        onSelect(choice) {
          const item = items[Number(choice.value)]
          selectOnce({ title: item.statement, options: [
            { title: "Back to choices", value: "back" },
            { title: current ? `Archive ${current.id} and set this goal` : "Set this goal", value: "use",
              description: saved ? "Copy criteria and finish level. Recheck evidence. Existing tasks stay separate." : "Main adds acceptance criteria on its next turn. Swarm starts off." },
            ...(item.criteria ?? []).map((criterion, index) => ({ title: criterion.text, category: "Criteria to recheck", value: `criterion-${index}`, description: criterion.priority })),
          ], onSelect(option) {
            if (option.value === "back") return show(items, saved)
            if (option.value !== "use") return
            const setting = saved ? reuseGoal(workspace, item, shown, sessionID) : acceptSuggestedGoal(workspace, item.statement, shown, sessionID)
            return setting.then(() => { void goalReader.changed(); return chooseWork() }).catch(failed)
          } })
        },
      })
      const choose = async (option) => {
        if (option.value === "new") return askGoal()
        if (option.value === "goal") return chooseGoal()
        if (option.value === "relentless") return chooseRelentless()
        if (option.value === "finish") return chooseFinish()
        if (option.value === "saved") {
          const saved = await savedGoals(workspace)
          if (!saved.length) return notify("Goal", "No saved goals yet. Replaced and completed goals appear here.", "info")
          return show(saved, true)
        }
        if (option.value === "suggest") {
          const controller = new AbortController()
          openDialog(() => <rt.dialog.Select title="Main is suggesting goals…" options={[{ title: "Cancel", value: "cancel" }]}
            onSelect={() => { controller.abort(); void chooseWork().catch(failed) }} />, () => controller.abort())
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60000)])
          const suggestions = await import("./goal-suggestions.js").then(async ({ suggestGoals }) =>
            suggestGoals(workspace, await loadRegistry(filename, workspace), ledger, signal)).catch((error) => {
            if (controller.signal.aborted || lifecycle.disposed) return
            failed(error)
            void chooseWork().catch(failed)
          })
          if (suggestions && !controller.signal.aborted && !lifecycle.disposed) show(suggestions.map((statement) => ({ statement })), false)
          return
        }
        if (option.value !== "swarm") return
        const goal = await setGoalSwarm(workspace, !current.swarm, shown)
        void goalReader.changed()
        rt.dialog.close()
        if (!goal.swarm) return notify("Swarm", `Off for ${goal.id}. Existing tasks can finish.`, "info")
        if (!sessionID || sessionID !== rt.route.sessionID() || ["busy", "retry"].includes(rt.sessions.state(sessionID)))
          return notify("Swarm", `On for ${goal.id}. Main can use spare coders during work on this goal.`, "success")
        await rt.sessions.say(sessionID, { ...leadOf(sessionID), text: `Continue goal ${goal.id} with Swarm. Check workflow_goal_status first. If the goal changed, is paused or is complete, report that and stop. Otherwise use the team for open criteria, compare independent findings and verify the result.` })
          .catch((error) => failed(new Error(`Swarm is on for ${goal.id}. Could not start Main. ${error.message}`)))
      }
      selectOnce({ title: current ? `${current.id} · ${current.statement}` : "Choose a goal · what should be true when done?",
        options: [
          ...(current ? [
            ...current.provisional ? [{ title: "Review the proposed goal", value: "goal", description: "Confirm it before starting Swarm" }] : [
              ...current.relentless?.passed ? [{ title: "Relentless run ended", value: "relentless", description: "Review the result or turn off Relentless before starting Swarm" }]
              : researchActive(current) ? [{ title: "Research manages Swarm", value: "relentless", description: "Check progress or turn off Research in Relentless" }] : [
                { title: current.swarm ? `Turn off Swarm for ${current.id}` : `Start Swarm on ${current.id}`, value: "swarm",
                  description: current.swarm ? "Stop adding investigations. Active tasks can finish." : "Main coordinates implementation. Spare coders explore alternatives and test assumptions." },
                { title: "Relentless mode", value: "relentless", description: "Research, overnight work, verification and the goal queue" },
              ],
              { title: "Review goal and criteria", value: "goal", description: current.statement }],
            { title: `Finish level · ${FINISH[finishOf(current)].label}`, value: "finish", description: "How thoroughly the team should finish and verify this work" },
          ] : []),
          { title: "Choose a saved goal", value: "saved", category: "Choose a target", description: "Start a fresh copy and verify its criteria again" },
          ...filename ? [{ title: "Ask Main to suggest goals", value: "suggest", category: "Choose a target", description: "Use the project name, top-level names and goal details. You choose before work starts." }] : [],
          { title: "Write a new goal", value: "new", category: "Choose a target", description: current ? `Replace ${current.id} with your own target` : "Describe the result in your own words" },
        ], onSelect: (option) => choose(option).catch(failed) })
    }
    const chooseRelentless = async (research = false) => {
      const { controlRun, OVERNIGHT_DEFAULTS, RUN_DEFAULTS, runReport } = await import("./relentless.js")
      const ledger = await loadGoal(workspace)
      if (!ledger.goal || ledger.goal.provisional) return chooseGoal()
      const sessionID = rt.route.sessionID()
      const shown = shownGoal(ledger)
      const report = await runReport(workspace)
      const run = report.run
      const changeRun = async (action, options = {}) => {
        if (action === "on" && (!sessionID || sessionID !== rt.route.sessionID() || resumeID(sessionID) !== sessionID))
          throw new Error("Open the goal in Main and send a message there before starting.")
        await controlRun(workspace, action, { ...options, sessionID, shown, expected: ledger.goal.relentless?.id ?? null })
        void goalReader.changed()
        rt.dialog.close()
        notify("Relentless", action === "off" ? "Off. Reply in Main to resume normal follow-up." : (await runReport(workspace)).lines[0], "success")
      }
      const choose = async ({ value }) => {
        if (value === "research" || value === "back") return chooseRelentless(value === "research")
        if (value === "start" || value === "overnight") return changeRun("on", { research, overnight: value === "overnight" })
        if (value === "custom" || value === "custom-overnight") {
          const overnight = value === "custom-overnight"
          const defaults = overnight ? OVERNIGHT_DEFAULTS : RUN_DEFAULTS
          return promptOnce({ title: `${research ? "Research · " : ""}${overnight ? "Overnight" : "Attached"} · minutes  turns  tokens  retries`,
            value: Object.values(defaults).join(" "), placeholder: "Tokens exclude cache reads. 0 alone removes time, turn and token limits." }, (text) => {
            const values = text.trim() === "0" ? [0, 0, 0, defaults.retries] : text.trim().split(/\s+/)
            if (values.length !== 4) return goalFailed(new Error("Enter four whole numbers or 0 alone for no time, turn or token limits."))
            return changeRun("on", { research, overnight, minutes: values[0], turns: values[1], tokens: values[2], retries: values[3] }).catch(goalFailed)
          })
        }
        if (value === "queue") {
          const choices = (await savedGoals(workspace)).filter((item) => !run.queue.some((queued) => queued.id === item.id))
          if (!choices.length) return notify("Queue", "No more saved goals. Completed and replaced goals appear here.", "info")
          return selectOnce({ title: "Queue a saved goal", options: choices.map((item) => ({ title: `${item.id} · ${item.statement}`, value: item.id,
            description: `${item.criteria.length} criteria · ${item.finish}` })),
            onSelect(choice) {
              const item = choices.find((entry) => entry.id === choice.value)
              openDialog(() => <rt.dialog.Confirm title={`Queue ${item.id} after independent verification?`}
                message={`${item.statement}\n\nAfter a pass, archive the previous goal and start a fresh copy with the remaining budget. ${run.research ? "Research ends. " : ""}Swarm starts off.`}
                onConfirm={() => changeRun("queue", { saved: item.id, token: item.token }).catch(goalFailed)} />)
            } })
        }
        if (value === "off" || value === "clear") return changeRun(value)
        if (value.startsWith("refresh-")) return chooseRelentless()
        return chooseGoal()
      }
      const budget = (preset) => `${preset.turns} turns · ${preset.tokens / 1000000}M tokens excluding cache reads · ${preset.retries} tries without progress`
      selectOnce({ title: run ? report.lines[0] : `${research ? "Research" : "Relentless"} · ${ledger.goal.id} · ${ledger.goal.statement}`, options: [
        ...run ? [
          { title: "Turn off Relentless", value: "off", description: "Clear the queue and stop automatic follow-up. Running tasks can finish." },
          ...run.passed ? [] : [{ title: "Queue a saved goal", value: "queue", description: "Start only after an independent review passes" }],
          ...run.queue.length ? [{ title: "Clear queue", value: "clear", description: "Keep working on the current goal" }] : [],
          ...[...report.lines[1].split(" · "), ...report.lines.slice(2)].map((line, index) => ({ title: line, value: `refresh-${index}`, category: "Progress · Enter to refresh" })),
        ] : [
          { title: research ? "Start research" : "Start Relentless", value: "start", description: `Attached · ${RUN_DEFAULTS.minutes} min · ${budget(RUN_DEFAULTS)}` },
          { title: `${research ? "Research" : "Run"} overnight · ${OVERNIGHT_DEFAULTS.minutes / 60} hours`, value: "overnight", description: `Keep the host running · ${budget(OVERNIGHT_DEFAULTS)}` },
          ...research ? [] : [{ title: "Research mode", value: "research", description: "Read-only Swarm · Main compares sources and reports uncertainty" }],
          { title: "Set limits and start", value: "custom", description: "Attached · 0 alone removes time, turn and token limits" },
          { title: "Set overnight limits", value: "custom-overnight", description: "Continue after disconnecting · 0 alone removes time, turn and token limits" },
          ...research ? [{ title: "Back to Relentless", value: "back" },
            ...ledger.criteria.filter((item) => !item.dropped && item.priority !== "secondary").map((item) => ({
              title: `${item.id} · ${item.text}`, value: `criterion-${item.id}`, category: "Research questions · Enter to review",
            }))] : [],
        ],
        { title: "Review goal and criteria", value: "goal" },
      ], onSelect: (choice) => choose(choice).catch(goalFailed) })
    }
    const chooseGoal = async () => {
      const assessed = await readableGoal(workspace)
      const summary = assessed && goalSummary(assessed)
      if (!summary?.goal && !summary?.pending.length) return chooseWork()
      const changes = criterionChanges(assessed, { seen: await markGoalSeen(workspace) })
      const unseen = new Set(changes.filter((item) => item.unseen).map((item) => item.criterion))
      const criteria = assessed.criteria.filter((item) => item.state !== "dropped")
      const waiting = waitingCriterionChanges(assessed)
      const label = summary.goal && `Goal ${summary.goal.label ?? summary.goal.id} · ${summary.total ? `${summary.met}/${summary.total} criteria met` : "acceptance criteria needed"} · ${summary.goal.finish}`
      const toast = (message, variant = "success") => rt.dialog.toast({ title: "Goal", message, variant })
      // Each criterion with its finish level: its own, else the goal's.
      const line = (item) => `${item.id} ${item.state}${unseen.has(item.id) ? " · changed" : ""}${item.priority === "secondary" ? " · secondary" : ""} · ${FINISH[finishOf(assessed.goal, item)].label} — ${item.text}`
      const provisional = summary.goal?.provisional
      // Confirm, Edit and Undo act on the goal as shown here, never on one that changed since; then this opens again on what it is now.
      const shown = shownGoal(assessed)
      const stale = (error) => { toast(error.message, "error"); void chooseGoal() }
      // Edit: the user's own wording makes the goal theirs, as /goal STATEMENT would; its criteria stay main's plan.
      const editGoal = () => promptOnce({ title: `/goal · edit provisional goal ${summary.goal.id}`, value: summary.goal.statement }, (text) => {
        if (!text.trim()) {
          rt.dialog.toast({ title: "Goal", message: "Type the goal", variant: "warning" })
          return setTimeout(editGoal, 0)
        }
        confirmGoal(workspace, { by: "user", statement: text, shown }).then((goal) => {
          void goalReader.changed()
          rt.dialog.close()
          toast(`Goal ${goal.id} is yours in your words; its criteria stay main's plan, which you may pin here.`)
        }).catch(stale)
      })
      openDialog(() => <rt.dialog.Select title={summary.goal ? `Goal ${summary.goal.label ?? summary.goal.id}${provisional ? " · provisional" : ""}` : "Goal"}
        options={[
          ...(provisional ? [{ title: "Confirm", value: "provisional:confirm", category: "Provisional · main set it from your request", description: "It becomes your goal and its criteria the contract" },
            { title: "Edit", value: "provisional:edit", category: "Provisional · main set it from your request", description: "Write the goal in your words; its criteria stay main's plan" },
            { title: "Undo", value: "provisional:undo", category: "Provisional · main set it from your request", description: "Remove it: there is no goal again" }] : []),
          { title: `Choose a goal · Swarm ${summary.goal?.research ? "managed by Research" : summary.goal?.swarm ? "on" : "off"}`, value: "work", description: "Current, saved or suggested goals and how the team works" },
          { title: "Set a new goal", value: "new", description: summary.goal ? `Replaces ${summary.goal.label ?? summary.goal.id}; main adds acceptance criteria` : "Main adds acceptance criteria, which you may undo here" },
          ...(summary.goal ? [{ title: "Set finish level", value: "finish", description: `${summary.goal.finish} · how far the team takes the goal; applies at once, undo here` }] : []),
          ...(waiting.length > 1 ? [{ title: `Accept all ${waiting.length} criterion changes from before`, value: "accept-all", category: "Goal changes awaiting you", description: `${waiting.map((item) => item.id).join(", ")}; ones that change nothing are retired as obsolete` },
            { title: `Reject all ${waiting.length}`, value: "reject-all", category: "Goal changes awaiting you", description: "Leave the criteria as they are; a stale one needs fresh evidence, not a revision" }] : []),
          ...summary.pending.map((item) => ({ title: `${item.id} ${item.text}`, value: item.id, category: "Goal changes awaiting you", description: `${item.reason} · proposed by ${item.by}` })),
          ...historyResets(assessed).map((reset, index) => ({ title: reset.wording, value: `reset:${index}`, category: "Change history",
            description: `${reset.why}; ${reset.unchecked} archived changes can no longer be checked${reset.kept ? ` · kept as ${reset.kept}` : ""}` })),
          ...(summary.goal ? [{ title: summary.goal.statement, value: "goal", category: label },
            ...criteria.filter((item) => !item.plan).map((item) => ({ title: line(item), value: item.id, category: "Contract · what you set and accepted" })),
            ...criteria.filter((item) => item.plan).map((item) => ({ title: line(item), value: item.id, category: "Plan · main's criteria, kept current by main", description: provisional ? "Confirm the goal to make them the contract" : "Select to pin it into the contract" }))] : []),
          ...changes.slice(0, 30).map((item) => ({ title: `${item.id} ${item.when} ${item.status === "undone" ? "(undone) " : item.unseen ? "new · " : ""}${item.criterion} ${item.change}`, value: item.id, category: `Criteria changes · newest first${changes.length > 30 || assessed.goal?.archivedChanges ? ` (30 of ${changes.length + (assessed.goal?.archivedChanges ?? 0)}; older ones: nurelcode goal${assessed.goal?.archivedChanges ? ", archived ones can no longer be undone" : ""})` : ""}`,
            description: `${item.reason} · ${item.status === "applied" ? "select to undo" : item.status === "undone" ? `undone ${item.undone}` : `${item.by === "nurel" ? "main" : item.by} proposed, you accepted`}` })),
        ]}
        onSelect={(option) => {
          if (option.value === "work") return chooseWork().catch(stale)
          if (option.value === "new") return askGoal()
          if (option.value === "finish") return chooseFinish().catch((error) => toast(error.message, "error"))
          if (option.value.startsWith("reset:")) return
          if (option.value === "provisional:edit") return editGoal()
          if (option.value === "provisional:confirm") return confirmGoal(workspace, { by: "user", shown }).then((goal) => {
            void goalReader.changed()
            rt.dialog.close()
            toast(`Goal ${goal.id} is confirmed: its criteria are your contract now.`)
          }).catch(stale)
          if (option.value === "provisional:undo") return undoProvisionalGoal(workspace, { by: "user", shown }).then((goal) => {
            void goalReader.changed()
            rt.dialog.close()
            toast(`Undid provisional goal ${goal.id}. The coordinator sees it in its next goal snapshot.`)
          }).catch(stale)
          if (option.value === "accept-all" || option.value === "reject-all") return decideProposals(workspace, waiting.map((item) => ({ id: item.id, rev: item.rev })), { accept: option.value === "accept-all", by: "user" }).then((results) => {
            void goalReader.changed()
            rt.dialog.close()
            const refused = results.filter((item) => item.refused)
            const obsolete = results.filter((item) => item.status === "obsolete")
            toast(`${option.value === "accept-all" ? "Accepted" : "Rejected"} ${results.length - refused.length - obsolete.length}${obsolete.length ? `, retired ${obsolete.length} that changed nothing` : ""}.${refused.length ? ` ${refused.map((item) => `${item.id} still waits: ${item.refused}`).join(" ")}` : ""}`, refused.length ? "warning" : "success")
          }).catch((error) => toast(error.message, "error"))
          // Undoing puts back only what the change wrote; a later change to the same field goes first.
          const change = changes.find((item) => item.id === option.value && item.status === "applied")
          if (change) return openDialog(() => <rt.dialog.Select title={`${change.id} · ${change.when} · ${change.criterion} ${change.change}`}
            options={[{ title: "Undo", value: "undo", description: { add: `Drop ${change.criterion}`, drop: `Bring ${change.criterion} back`, level: "The finish level goes back to what it was" }[change.action] ?? `${change.criterion} reads as it did before` },
              { title: "Keep", value: "keep", description: `Leave it as ${change.by === "user" ? "you" : "main"} changed it` }]}
            onSelect={(choice) => {
              if (choice.value === "keep") return rt.dialog.close()
              undoCriterionChange(workspace, change.id, { by: "user" }).then(() => {
                void goalReader.changed()
                rt.dialog.close()
                toast(`Undid ${change.id}. The coordinator sees it in its next goal snapshot.`)
              }).catch((error) => toast(error.message, "error"))
            }} />)
          // A criterion: pin one of main's plan into the contract (from then on rewording, dropping or demoting
          // it waits for the user), or set its own finish level.
          const criterion = criteria.find((item) => item.id === option.value)
          if (criterion) return openDialog(() => <rt.dialog.Select title={`${criterion.id} · ${criterion.state} · ${criterion.text}`}
            options={[...(criterion.plan && !provisional ? [{ title: "Pin into the contract", value: "pin", description: "Main may then reword, drop or demote it only with your accept" }] : []),
              { title: `Finish level: ${FINISH[finishOf(assessed.goal, criterion)].label}`, value: "finish", description: criterion.finish ? "Its own level: set another, or the goal's again" : "The goal's: set one for this criterion" },
              { title: criterion.plan ? "Leave it in main's plan" : "Leave it", value: "keep", description: criterion.plan ? "Main keeps it current; you may undo its changes here" : "Close this" }]}
            onSelect={(choice) => {
              if (choice.value === "keep") return rt.dialog.close()
              if (choice.value === "finish") return chooseFinish(criterion.id).catch((error) => toast(error.message, "error"))
              // Bound to the criterion as this dialog showed it, never a rewording or another goal's criterion since.
              pinCriterion(workspace, criterion.id, { by: "user", shown: shownCriterion(assessed, criterion.id) }).then(() => {
                void goalReader.changed()
                rt.dialog.close()
                toast(`${criterion.id} is part of the contract now.`)
              }).catch(stale)
            }} />)
          const proposal = summary.pending.find((item) => item.id === option.value)
          if (!proposal) return openDialog(() => <InformationDialog title={`Goal ${summary.goal.label ?? summary.goal.id}`}
            message={`${summary.goal.statement}\n\n${criteria.map((item) => `${item.id} ${item.state}${item.plan ? " (main's plan)" : ""} — ${item.text}`).join("\n") || "No acceptance criteria yet."}\n\n${summary.goal.finish}: how far the team takes it (Set finish level).\n\nThe contract is yours: what you set and the criteria you accepted. Main keeps its own plan criteria current; its changes apply at once and are listed in /goal for you to undo. Rewording, dropping or demoting a contract criterion, finishing or abandoning the goal wait for your accept.${provisional ? "\n\nMain set this goal from your request: it is provisional, and its criteria are main's plan, until you confirm it." : ""}`} />)
          // Finishing is the user's call: they see the criteria against what they set first, and every change since.
          const finish = proposal.action === "finish"
          const baseline = finish ? baselineChanges(assessed) : undefined
          const hidden = changes.length - 30 + (assessed.goal?.archivedChanges ?? 0)
          const since = finish ? [...baseline ? baseline.length ? baseline : ["Unchanged since you set it"] : ["Set before NurelCode kept what you set: the recorded changes follow"], ...changes.slice(0, 30).map((item) => `${item.id} ${item.status === "undone" ? "(undone) " : ""}${item.criterion} ${item.change}`),
            ...hidden > 0 ? [`${hidden} earlier change${hidden === 1 ? "" : "s"}: nurelcode goal lists them`] : []] : []
          openDialog(() => <rt.dialog.Select title={`${proposal.id} · ${proposal.text}`}
            options={[{ title: "Accept", value: "accept", description: finish ? "The goal is done" : "Apply this change to the goal" }, { title: "Reject", value: "reject", description: "Leave the goal unchanged" },
              ...since.map((text, index) => ({ title: text, value: `since:${index}`, category: "The criteria since you set the goal" }))]}
            onSelect={(choice) => {
              if (!["accept", "reject"].includes(choice.value)) return
              decideProposal(workspace, proposal.id, { accept: choice.value === "accept", by: "user" }).then((decided) => {
                void goalReader.changed()
                rt.dialog.close()
                toast(decided.status === "obsolete" ? `${proposal.id} changed nothing; retired as obsolete.` : `${choice.value === "accept" ? "Accepted" : "Rejected"} ${proposal.id}. The coordinator sees it in its next goal snapshot.`)
              }).catch((error) => toast(error.message, "error"))
            }} />)
        }} />)
    }
    // Set finish level (src/finish.js): how far the team takes the goal. The goal's level, a criterion's
    // own (or the goal's again), or the level this project's new goals start at; each applies at once,
    // recorded as the user's with undo (/goal; /lessons for the project's). only opens one criterion's.
    const chooseFinish = async (only) => {
      const assessed = await readableGoal(workspace)
      const goal = assessed?.goal
      const { readSettings } = await import("./test-tiers.js")
      const project = (await readSettings(workspace).catch(() => undefined))?.finish ?? DEFAULT_FINISH
      const toast = (message, variant = "success") => rt.dialog.toast({ title: "Finish level", message, variant })
      const criteria = goal ? assessed.criteria.filter((item) => item.state !== "dropped") : []
      const levels = (current, extra = []) => [...FINISH_LEVELS.map((level) => ({ title: `${FINISH[level].label}${level === current ? " · now" : ""}`, value: level, description: FINISH[level].about })), ...extra]
      // A level reaches tasks admitted from now on and never reopens a met criterion: more work on one is the user's next request.
      const applied = (where, met) => (change) => {
        void goalReader.changed()
        rt.dialog.close()
        toast(`${change.id} ${change.wording} · undo in ${where}${met ? `. ${met} stays met: for more work on it, ask main for it` : ""}`)
      }
      const failed = (error) => toast(error.message, "error")
      const pick = (target) => {
        const criterion = criteria.find((item) => item.id === target)
        if (target === "project") return selectOnce({ title: `New goals start at ${FINISH[project].label}`, options: levels(project),
          onSelect: (choice) => applyProjectChange(workspace, { action: "setting", payload: { setting: "testing.finish", value: choice.value }, reason: "Set by the user", by: "user", registry: filename }).then(applied("/lessons"), failed) })
        if (!criterion) return selectOnce({ title: `Goal ${goal.id} · finish ${FINISH[finishOf(goal)].label}`, options: levels(finishOf(goal)),
          onSelect: (choice) => applyCriterionChange(workspace, { action: "level", payload: { finish: choice.value }, shown: shownGoal(assessed), reason: "Set by the user", by: "user" }).then(applied("/goal"), failed) })
        return selectOnce({ title: `${criterion.id} · finish ${FINISH[finishOf(goal, criterion)].label} · ${criterion.text}`,
          options: levels(criterion.finish, [{ title: `Same as the goal (${FINISH[finishOf(goal)].label})${criterion.finish ? "" : " · now"}`, value: "goal", description: "Follow the goal's level, whatever it becomes" }]),
          onSelect: (choice) => applyCriterionChange(workspace, { action: "level", payload: { criterion: criterion.id, finish: choice.value === "goal" ? null : choice.value }, shown: shownCriterion(assessed, criterion.id), reason: "Set by the user", by: "user" }).then(applied("/goal", criterion.state === "met" && criterion.id), failed) })
      }
      if (only) return pick(only)
      openDialog(() => <rt.dialog.Select title="Set finish level" options={[
        ...(goal ? [{ title: `Goal ${goal.id}: ${FINISH[finishOf(goal)].label}`, value: "goal", category: "This goal", description: FINISH[finishOf(goal)].about },
          ...criteria.map((item) => ({ title: `${item.id}: ${item.finish ? FINISH[item.finish].label : `${FINISH[finishOf(goal)].label} (the goal's)`} — ${item.text}`, value: item.id, category: "Its criteria" }))] : []),
        { title: `New goals: ${FINISH[project].label}`, value: "project", category: "This project", description: "The level a goal starts at when it is set" },
        { title: "Choose a goal or manage Swarm", value: "work", category: "Target", description: "Current, saved, suggested or custom" }]}
        onSelect={(option) => option.value === "work" ? chooseWork().catch(goalFailed) : pick(option.value)} />)
    }
    // /lessons: the team's working rules (src/lessons.js), apart from the goal. First the lessons and
    // project settings main applied, newest first, each one to undo (main never waits for the user);
    // then any proposals from before they applied at once, to accept or reject; then how much of each
    // role's prompt budget the lessons take before a task's matches; then the lessons, with the room
    // they take in the store, to pin or tag.
    const chooseLessons = async () => {
      const lessons = await loadLessons(workspace)
      void carriedLessons(workspace, { take: true }).then((carried) => carried && rt.dialog.toast({ title: "Lessons", message: carriedWording(carried), variant: "info", duration: 20000 }), () => {})
      const ledger = await loadGoal(workspace)
      const limits = await readLessonLimits(filename)
      const pending = lessonProposals(ledger)
      const settings = settingProposals(ledger)
      const changes = projectChanges(ledger)
      if (!lessons.length && !pending.length && !settings.length && !changes.length) return openDialog(() => <InformationDialog title="Lessons"
        message={"No lessons yet.\n\nLessons are the team's working rules for this project: how to do the work well here. Main adds one when a task teaches the team something, and sets this project's test settings when they block the work; each one is listed here, newest first, for you to undo.\n\nWhat an agent may not do at all is a permission NurelCode enforces, not a lesson. What you want done is the goal: /goal."} />)
      const accepted = `Lessons · ${lessonsSize(lessons).toLocaleString("en-US")}/${limits.store.toLocaleString("en-US")} characters`
      const budgets = LESSON_ROLES.map((role) => ({ role, ...selectLessons(lessons, role, { budget: limits.prompt }) }))
      const proposer = (by) => by === "nurel" ? "Main" : by
      openDialog(() => <rt.dialog.Select title={settings.length || changes.some((item) => item.action === "setting") ? "Lessons and project settings" : "Lessons"}
        options={[
          ...changes.slice(0, 30).map((item) => ({ title: `${item.id} ${item.when} ${item.status === "undone" ? "(undone) " : ""}${item.wording}`, value: item.id, category: "Changed by main · newest first",
            description: `${item.reason} · ${item.status === "applied" ? "select to undo" : `undone ${item.undone}`}` })),
          ...settings.map((item) => ({ title: `${item.id} ${proposer(item.by)} proposes: ${item.wording}`, value: item.id, category: "Team settings proposed to you",
            description: `${item.reason} · accept or reject` })),
          ...pending.map((item) => ({ title: `${item.id} ${lessonWording(item)}`, value: item.id, category: "Working rules proposed to you",
            description: `${item.reason} · proposed by ${item.by}${item.replaces.length ? ` · replaces ${item.replaces.map((old) => old.id).join(", ")}` : ""}` })),
          ...(lessons.length ? budgets.map((item) => ({ title: `${item.role} ${lessonBudget(item, limits.prompt)}`, value: `budget:${item.role}`, category: "Prompt budget per role",
            description: "pinned first, then each task's matches, then the newest" })) : []),
          ...lessons.map((item) => ({ title: `${item.id} ${lessonLabel(item)}`, value: item.id, category: accepted })),
          ...(lessons.length ? [] : [{ title: "None yet", value: "none", category: accepted }]),
        ]}
        onSelect={(option) => {
          const budget = budgets.find((item) => option.value === `budget:${item.role}`)
          if (budget) return openDialog(() => <InformationDialog title={`Prompt budget · ${budget.role}`}
            message={`${budget.role === "main" ? "Main gets" : `Each ${budget.role} gets`} up to ${limits.prompt.toLocaleString("en-US")} characters of ${budget.role === "main" ? "the" : "its"} lessons in its prompt, chosen ${budget.role === "main" ? "when a session starts" : "when a task starts"}: pinned lessons first, then those whose tags match ${budget.role === "main" ? "the session's first message" : "the task's paths and words"}, then those whose words match, then the newest. The rest stay findable with workflow_lessons, and the prompt says how many there are.\n\nBefore any matches that is ${budget.shown.map((item) => item.id).join(", ") || "none"}: ${lessonBudget(budget, limits.prompt)}.\n\nlessons.prompt in ${filename} sets the budget, lessons.store the room all lessons share.`} />)
          const lesson = lessons.find((item) => item.id === option.value)
          if (lesson) return chooseLesson(lesson)
          // Undoing puts it back as it was before; a later change to the same setting goes first.
          const change = changes.find((item) => item.id === option.value && item.status === "applied")
          if (change) return openDialog(() => <rt.dialog.Select title={`${change.id} · ${change.when} · ${change.wording}`}
            options={[{ title: "Undo", value: "undo", description: change.action === "lesson" ? "Remove the lesson, bringing back any it replaced" : "Put the setting back as it was before" },
              { title: "Keep", value: "keep", description: "Leave it as main set it" }]}
            onSelect={(choice) => {
              if (choice.value === "keep") return rt.dialog.close()
              undoProjectChange(workspace, change.id, { by: "user", registry: filename }).then(() => {
                rt.dialog.close()
                rt.dialog.toast({ title: "Lessons", message: `Undid ${change.id}: ${change.wording}. New tasks go without it.`, variant: "success" })
              }).catch((error) => rt.dialog.toast({ title: "Lessons", message: error.message, variant: "error" }))
            }} />)
          // Accepting applies it as nurelcode team set does, checked in full; a refusal leaves it proposed.
          const setting = settings.find((item) => item.id === option.value)
          if (setting) return openDialog(() => <rt.dialog.Select title={`${setting.id} · ${proposer(setting.by)} proposes: ${setting.wording}`}
            options={[{ title: "Accept", value: "accept", description: `Apply ${setting.wording}; new tasks use it` },
              { title: "Reject", value: "reject", description: "Leave the team settings unchanged" }]}
            onSelect={function choose(choice) {
              // The wording above is cut short; what accepting writes shows in full first.
              if (choice.value === "accept" && !choice.confirmed) return askConfirm({ title: `Accept ${setting.id}?`, message: `Apply ${settingWording({ setting: setting.setting, value: setting.value }, Infinity)}. New tasks use it.\n\nReason: ${setting.reason}`,
                onConfirm: () => choose({ ...choice, confirmed: true }) })
              decideProposal(workspace, setting.id, { accept: choice.value === "accept", by: "user", kind: "setting", registry: filename }).then((decided) => {
                rt.dialog.close()
                rt.dialog.toast({ title: "Team settings", message: decided.status === "superseded" ? `${setting.id} was not applied: ${decided.decision}. The settings are unchanged.`
                  : choice.value === "accept" ? `Accepted ${setting.id}: ${setting.wording}. New tasks use it; running tasks keep theirs.` : `Rejected ${setting.id}. The team settings are unchanged.`, variant: "success" })
              }).catch((error) => rt.dialog.toast({ title: "Team settings", message: error.message, variant: "error" }))
            }} />)
          const proposal = pending.find((item) => item.id === option.value)
          if (!proposal) return
          const decide = (accept, text) => decideProposal(workspace, proposal.id, { accept, by: "user", kind: "lesson", registry: filename, ...(text === undefined ? {} : { text }) }).then(() => {
            rt.dialog.close()
            rt.dialog.toast({ title: "Lessons", message: `${accept ? "Accepted" : "Rejected"} ${proposal.id}. ${accept ? "Main gets it in its next session, coders and reviewers with their next task." : "The lessons are unchanged."}`, variant: "success" })
          })
          const failed = (error) => rt.dialog.toast({ title: "Lessons", message: error.message, variant: "error" })
          // A rewording the lessons refuse (too long, already kept, over the cap) opens again with the words typed.
          const reword = (value) => promptOnce({ title: `${proposal.id} · the rule in your words`, value, placeholder: "One line, at most 400 characters" },
            (text) => { decide(true, text).catch((error) => { failed(error); setTimeout(() => reword(text), 0) }) })
          openDialog(() => <rt.dialog.Select title={`${proposal.id} · decide`}
            options={[{ title: "Accept", value: "accept", description: `Add ${lessonWording(proposal)}` },
              { title: "Reword it first", value: "reword", description: "Change its wording, then add it" },
              { title: "Reject", value: "reject", description: "Leave the lessons unchanged" }]}
            onSelect={(choice) => {
              if (choice.value === "reword") return reword(proposal.text)
              decide(choice.value === "accept").catch(failed)
            }} />)
        }} />)
    }
    // An accepted lesson: pin or unpin it, add or change its tags, or where to change its words.
    const chooseLesson = (lesson) => {
      const edit = (change, done) => editLesson(workspace, lesson.id, change, { registry: filename }).then((written) => {
        rt.dialog.close()
        rt.dialog.toast({ title: "Lessons", message: `${done(written)} Main sees it in its next session, coders and reviewers with their next task.`, variant: "success" })
      })
      const failed = (error) => rt.dialog.toast({ title: "Lessons", message: error.message, variant: "error" })
      // Tags the lessons refuse (too many, too long) open again with the words typed.
      const retag = (value) => promptOnce({ title: `${lesson.id} · tags`, value, placeholder: "Words for the work it is about, such as web, tests; empty clears them" },
        (text) => { edit({ tags: text.split(/[\s,]+/).filter(Boolean) }, (written) => written.tags ? `${lesson.id} is tagged ${written.tags.join(", ")}.` : `${lesson.id} has no tags now.`)
          .catch((error) => { failed(error); setTimeout(() => retag(text), 0) }) })
      openDialog(() => <rt.dialog.Select title={`Lesson ${lesson.id} · ${lessonLabel(lesson)}`}
        options={[...lesson.unaccepted ? [{ title: "Accept it", value: "accept", description: "It was added to the file by hand or came with the project: no prompt gets it until you accept it" },
          { title: "Remove it", value: "remove", description: "Delete its line from .nurel/lessons.md" }] : [{ title: lesson.pinned ? "Unpin it" : "Pin it", value: "pin", description: lesson.pinned ? "It then competes with the others for room in each prompt" : "Pinned lessons come first in every prompt of their roles" },
          { title: lesson.tags ? "Edit its tags" : "Add tags", value: "tags", description: "Tags such as web, tests or blender bring it first to the tasks they match" }],
          { title: "Change its words or delete it", value: "file", description: "In .nurel/lessons.md" }]}
        onSelect={(choice) => {
          if (choice.value === "accept" || choice.value === "remove") return edit({ [choice.value]: true }, () => `${choice.value === "accept" ? "Accepted" : "Removed"} ${lesson.id}.`).catch(failed)
          if (choice.value === "tags") return retag((lesson.tags ?? []).join(", "))
          if (choice.value === "file") return openDialog(() => <InformationDialog title={`Lesson ${lesson.id}`}
            message={`${lessonWording(lesson)}\n\nAccepted${lesson.pinned ? " and pinned" : ""}. Change or delete it in ${lessonsFile(workspace)}: main reads the file in its next session, coders and reviewers with their next task.`} />)
          edit({ pinned: !lesson.pinned }, () => lesson.pinned ? `Unpinned ${lesson.id}.` : `Pinned ${lesson.id}: it comes first in its roles' prompts.`).catch(failed)
        }} />)
    }
    // /production: production steps waiting for a decision (the most pressing first), recent ones, who
    // decides and the auto-approve grants (src/ui/production-model.js; nurelcode production shows the
    // same). The user decides a waiting step here, whatever the approval setting allows them, asks a
    // reviewer for an advisory verdict, or auto-approves a task's steps of one kind. The runtime's own
    // dialogs take the keys while they show and give them back when they close, so the chat's draft
    // and image paste stay as they were.
    const chooseProduction = async () => {
      const records = await import("./production-records.js")
      const { decideStep } = await import("./production-guard.js")
      const [actions, grants, policy] = await Promise.all([records.listActions(workspace, { limit: 60 }), records.listGrants(workspace), records.readPolicy(workspace)])
      const view = productionItems({ actions, grants })
      const live = view.grants.filter((grant) => grant.live)
      const failed = (error) => rt.dialog.toast({ title: "Production", message: error.message, variant: "error" })
      const decided = (record) => {
        rt.dialog.close()
        rt.dialog.toast({ title: "Production", message: `${record.decision.approve ? "Approved" : "Denied"} ${record.id}. ${record.kind === "merge" ? "Its merge goes on with the team's next pass." : "The waiting agent goes on."}`, variant: "success" })
      }
      const decide = (record, approve) => promptOnce({ title: `${approve ? "Approve" : "Deny"} ${record.id} · your reason`, value: "", placeholder: approve ? "What you checked, and the rollback" : "Why not; the agent reads it" },
        (reason) => { decideStep({ workspace, client: undefined }, { id: record.id, by: "user", who: "user", approve, reason }).then(decided, failed) })
      const grantFor = (record, dataLoss) => records.addGrant(workspace, { tasks: [record.requester.taskID], categories: [record.risk.category], dataLoss, note: `from ${record.id}` }).then((grant) => {
        rt.dialog.close()
        rt.dialog.toast({ title: "Production", message: `Auto-approving ${record.risk.category} steps of task ${record.requester.taskID} (${grant.id}); revoke it here. ${record.id} still waits: decide it too.`, variant: "success" })
      }, failed)
      const open = (record) => selectOnce({ title: `${record.id} · ${productionItems({ actions: [record] })[record.state === "pending" ? "pending" : "recent"][0].title}`,
        options: [{ title: "Details", value: "details", description: "What will change, the risk, why it was flagged, the plan, who asked and its history" },
          ...record.state === "pending" ? [{ title: "Approve", value: "approve", description: "Let this exact step run once" }, { title: "Deny", value: "deny", description: "Refuse it for good; the agent reads your reason" },
            ...!record.review || record.review.state === "failed" ? [{ title: "Ask a reviewer", value: "review", description: "An advisory verdict lands on the step; it never decides by itself" }] : [],
            ...record.requester?.taskID ? [{ title: `Auto-approve ${record.risk.category} steps of this task`, value: "grant", description: "Its later steps of this kind run without waiting, still recorded and checked" }] : []] : []],
        onSelect: (choice) => {
          if (choice.value === "details") return openDialog(() => <InformationDialog title={record.id} message={productionDetails(record)} />)
          if (choice.value === "approve" || choice.value === "deny") return decide(record, choice.value === "approve")
          if (choice.value === "review") return records.annotateAction(workspace, record.id, { review: { state: "requested", by: "user", at: Date.now() } }).then(() => {
            rt.dialog.close()
            rt.dialog.toast({ title: "Production", message: `Asked a reviewer about ${record.id}; its verdict shows here when it is done.`, variant: "success" })
          }, failed)
          // Data loss is auto-approved only when the user ticks it too.
          if (!["data-loss", "database"].includes(record.risk.category)) return grantFor(record, false)
          selectOnce({ title: `${record.risk.category} can lose data: include it?`,
            options: [{ title: "Yes, include data loss for this task", value: "yes", description: "Its deletions and database changes of this kind run without waiting" }, { title: "No", value: "no", description: "Keep deciding them one by one" }],
            onSelect: (answer) => answer.value === "yes" ? grantFor(record, true) : rt.dialog.close() })
        } })
      if (!view.pending.length && !view.recent.length && !live.length && !policy.production) return openDialog(() => <InformationDialog title="Production"
        message={"No production steps yet.\n\nWhen a coder's command or a merge can affect production (a deploy, a restart, a remote change, a deletion outside the project, a migration against a live database, a model server), it waits here for a decision: main's, or yours. Main confirms its own such steps before it runs them.\n\nDeclare the project's production hosts, live paths, services and health checks in .nurel/production.json (main can set them), and choose who decides here."} />)
      selectOnce({ title: `Production · decided by ${policy.approval === "main-or-user" ? "main or you" : policy.approval === "user" ? "you" : "main"}`,
        options: [...view.pending.map((item) => ({ title: `${item.id} ${item.title}`, value: item.id, description: item.description, category: "Waiting for a decision" })),
          ...view.recent.slice(0, 20).map((item) => ({ title: `${item.id} ${item.title}`, value: item.id, description: item.description, category: "Recent" })),
          { title: `Who decides: ${policy.approval}`, value: "approval", description: "main, you, or whoever decides first; recorded with undo in /lessons", category: "Settings" },
          ...live.map((grant) => ({ title: grant.title, value: grant.id, description: "Revoke it", category: "Auto-approve grants" }))],
        onSelect: (option) => {
          if (option.value === "approval") return selectOnce({ title: "Who decides production steps",
            options: [{ title: "main-or-user", value: "main-or-user", description: "Main or you, whoever decides first (default)" }, { title: "main", value: "main", description: "Main; you decide after 90 s without a decision or during a model outage" },
              { title: "user", value: "user", description: "You; main only recommends" }],
            onSelect: (mode) => import("./goal.js").then(({ applyProjectChange }) => applyProjectChange(workspace, { action: "setting", payload: { setting: "production.approval", value: mode.value }, reason: "Set in /production", by: "user", registry: filename }))
              .then((change) => { rt.dialog.close(); rt.dialog.toast({ title: "Production", message: `Production steps are decided by ${mode.value} now (${change.id}; undo in /lessons).`, variant: "success" }) }, failed) })
          const grant = live.find((item) => item.id === option.value)
          if (grant) return records.revokeGrant(workspace, grant.id).then(() => { rt.dialog.close(); rt.dialog.toast({ title: "Production", message: `Revoked ${grant.id}.`, variant: "success" }) }, failed)
          const record = actions.find((item) => item.id === option.value)
          if (record) open(record)
        } })
    }
    // A statement entered here takes the path of /goal STATEMENT typed in the chat: it is sent as that
    // line to the open session, where the inline-commands plugin sets the goal, confirms it, asks main
    // for acceptance criteria and refuses the line, so main never gets it as a message. It goes as
    // main's last chat agent and model, as the chat prompt would send it. Without an open session
    // there is no main to tell: the goal is set here, and main's next session gets the ask. The
    // dialog stays until the goal is confirmed; one that was not opens again with the user's text.
    const askGoal = (value) => promptOnce({ title: "/goal · set a new goal", placeholder: "What should be true when the work is done", value }, (text) => {
      const statement = text.trim()
      if (!statement) {
        rt.dialog.toast({ title: "Goal", message: "Type the goal", variant: "warning" })
        return setTimeout(askGoal, 0)
      }
      const sessionID = rt.route.sessionID()
      void (sessionID ? sendGoal(statement, (line) => sendInline(sessionID, line)) : setUserGoal(workspace, statement)).then((goal) => {
        void goalReader.changed()
        rt.dialog.close()
        if (!sessionID) rt.dialog.toast({ title: "Goal", message: `Goal ${goal.id} set · main adds acceptance criteria with your next message`, variant: "success" })
      }, (error) => {
        goalFailed(error)
        askGoal(text)
      })
    })
    // A refused submission the server's toast explains already.
    const goalFailed = (error) => { if (!error.refused) rt.dialog.toast({ title: "Goal", message: error.message, variant: "error" }) }
    // /goal STATEMENT, which NurelCode's server plugin acts on in place of main
    // (src/inline-commands-plugin.js), goes to the open session as main's last chat agent and model
    // would send it, quietly: the plugin refuses it as a message to main, which is no failure. The
    // goal counts once the server confirms its submission id (goalSender): with a nurel.goal:<id>
    // event, here or on a remote machine alike, or in the ledger where this machine shares the
    // project. Until then, sending the same text again reuses that id, so the server sets it once or
    // refuses it (made over 30 days ago); refused, the text stays and goes again as a new submission.
    // Each send waits for the server's confirmation among the command events heard below (/btw's listener).
    const sendGoal = goalSender({ ledger: () => loadGoal(workspace), toast: (message) => rt.dialog.toast({ title: "Goal", message, variant: "success" }) })
    // Who a line goes to the session as: main's last chat agent there, on its model, else main.
    const leadOf = (sessionID) => {
      const leads = ["nurel", ...roster.specialists.filter((item) => item.enabled && item.role === "primary").map((item) => item.id)]
      const latest = api.state.session.messages(sessionID).findLast((message) => message.role === "user" && leads.includes(message.agent))
      return { agent: latest?.agent ?? "nurel", ...(latest?.model ? { model: latest.model } : {}) }
    }
    // What the user asks from the gallery's video theater, said to the session that made the video (a
    // coder's video to the session on screen, which leads its task), as main's last chat agent and
    // model would say it; while that session's turn runs it waits, and goes when the turn ends.
    const galleryAsks = { queue: [], timer: undefined }
    const deliverGallery = ({ shot, text }) => {
      if (lifecycle.disposed) return Promise.reject(new Error("NurelCode has closed"))
      const sessionID = shot.task ? rt.route.sessionID() ?? shot.session : shot.session ?? rt.route.sessionID()
      if (!sessionID) return Promise.reject(new Error("No session to tell: open the chat in NurelCode first"))
      const send = () => rt.sessions.say(sessionID, { ...leadOf(sessionID), text })
      const shown = text.replace(/^\[From the gallery\] /, "").slice(0, 140)
      if (!["busy", "retry"].includes(rt.sessions.state(sessionID))) return send().then(() => { notify("Gallery", `Sent to the agent: ${shown}`, "info"); return { queued: false } })
      // The asks waiting are bounded: a page posting in a loop cannot grow them without end.
      if (galleryAsks.queue.length >= 50) return Promise.reject(new Error("50 asks already wait for the agent's turn to end: send this once they have gone"))
      galleryAsks.queue.push({ sessionID, send, shown })
      notify("Gallery", `Queued for the agent until its turn ends: ${shown}`, "info")
      galleryAsks.timer ??= setInterval(() => {
        // The oldest ask of each free session goes; the next of that session waits for the turn this one starts.
        const sessions = new Set()
        const first = galleryAsks.queue.filter((ask) => !sessions.has(ask.sessionID) && sessions.add(ask.sessionID) && !["busy", "retry"].includes(rt.sessions.state(ask.sessionID)))
        for (const ask of first) {
          galleryAsks.queue.splice(galleryAsks.queue.indexOf(ask), 1)
          void ask.send().then(() => notify("Gallery", `Sent to the agent: ${ask.shown}`, "info"), (error) => notify("Gallery", `Could not send it: ${error.message}`, "error"))
        }
        if (!galleryAsks.queue.length) galleryAsks.timer = clearInterval(galleryAsks.timer)
      }, 2000)
      return Promise.resolve({ queued: true })
    }
    rt.lifecycle.onDispose(() => clearInterval(galleryAsks.timer))
    // A line for the server's inline-commands plugin, sent as main's last chat agent and model would send it.
    const sendInline = (sessionID, text) => api.client.session.prompt({ sessionID, ...leadOf(sessionID), parts: [{ type: "text", text }] })
    // Typed in the chat, /goal or /btw with text is taken before the runtime would send it as a
    // message that the plugin refuses (where the runtime reports that refusal as a failed send). The
    // prompt keeps the line until it is taken: a goal as from the dialog, a side question as
    // askBtwInline says, so an unreachable runtime loses neither.
    // Neither carries a picture: a line holding one is taken from the runtime (which would drop the
    // picture with the line) and stays in the prompt as it is.
    rt.lifecycle.onDispose(rt.input.claimSubmit((text, held) => {
      // A word command is the UI's own and needs no session; one it refuses keeps its line, and so
      // does one typed beside a picture, which the line would take with it.
      const word = typedWord(slashWords, text)
      if (word && held.pictures) {
        notify(`/${word.command}`, `/${word.command} takes one word and no picture. Remove the picture from the prompt, or leave out /${word.command} to send it to main.`, "warning")
        return Promise.resolve(false)
      }
      if (word?.run) {
        word.run()
        return true
      }
      if (word) {
        notify(`/${word.command}`, word.refused, "warning")
        return Promise.resolve(false)
      }
      const sessionID = rt.route.sessionID()
      const typed = /^\/(btw|goal)\s+(\S[\s\S]*)$/.exec(text)
      if (sessionID && draft.voice?.owner === sessionID && draft.editor === rt.input.focused() && text.trim() && !/^\s*[/!]/.test(text)) {
        if (talk()?.draft) endTalk()
        // Only the native prompt can send files, mentions and pasted attachments.
        if (held.pictures || leadOf(sessionID).agent !== "nurel") {
          notify("Talk", "Sending through the regular prompt. This reply will be text only.", "info")
          return false
        }
        return sendVoiceDraft(draft.voice, text)
      }
      if (!sessionID || !typed) return false
      if (held.pictures) {
        notify(`/${typed[1]}`, `/${typed[1]} takes text only. Remove the picture from the prompt to send it, or leave out /${typed[1]} to send it to main with the picture.`, "warning")
        return Promise.resolve(false)
      }
      if (typed[1] === "btw") return askBtwInline(sessionID, typed[2].trim())
      return sendGoal(typed[2].trim(), (line) => sendInline(sessionID, line)).then(() => true, (error) => {
        goalFailed(error)
        return false
      })
    }))
    // The registry's agents as saved now, beside the agents the runtime runs: the agent manager,
    // nurelcode agent in a terminal and other UIs change them, and the runtime takes the changes up
    // while it runs (src/live-config-plugin.js). Every view lists shown() (src/ui/live-roster.js).
    // What the runtime runs is its launch's roster until a reload replaces it in place (its sessions,
    // slots and chat agents are read from it), with the models main and chat agents move to without
    // one and why the saved agents cannot run, if they cannot (src/live-config.js).
    const [saved, setSaved] = createSignal()
    const [registryText, setRegistryText] = createSignal()
    const [providerConfig, setProviderConfig] = createSignal({})
    const [running, setRunning] = createSignal({ roster, switchable: [] }, { equals: false })
    // When the runtime takes up a change that waits for it, as the views say it (set from what holds
    // the reload, below).
    const [until, setUntil] = createSignal("when the team is idle")
    const shown = createMemo(() => liveRoster(running().roster, saved(), running().switchable, until()))
    // The runtime's models as the views read them: a Nurel Connect model's name and window as the
    // registry has them now (a role's serving model changes with the gateway, not with a reload).
    const providers = createMemo(() => liveProviders(api.state.provider, registryText() === undefined ? undefined : JSON.parse(registryText())))
    const live = process.env[LIVE_VARIABLE]
    if (live) {
      const follow = () => void readRunning(live).then((record) => {
        if (!record?.roster || lifecycle.disposed) return
        Object.assign(roster, record.roster)
        setRunning({ roster, switchable: record.switchable ?? [], problem: record.problem })
      }).catch(() => {})
      follow()
      watchFile(liveFiles(live).running, { persistent: false, interval: 500 }, follow)
      rt.lifecycle.onDispose(() => unwatchFile(liveFiles(live).running, follow))
    }
    // The registry as this project sees it, read when either file's stat changes, not on a timer: each
    // read and parse on the UI's thread costs the runtime a garbage collection. Another project's choices
    // never reach it, and a part that did not change redraws nothing. Main's model counts too.
    const registryRead = { queue: Promise.resolve(), team: "", looks: JSON.stringify(options?.looks ?? {}), effort: JSON.stringify(options?.effort ?? {}), providers: "" }
    const showRegistry = (registry) => {
      if (lifecycle.disposed) return
      const current = workflowRoster(registry)
      const team = JSON.stringify(current)
      if (team !== registryRead.team) setSaved(current)
      registryRead.team = team
      gallery.uploadLimitMB = registry.machine?.uploadLimitMB ?? MACHINE_DEFAULTS.uploadLimitMB
      setRegistryText(JSON.stringify(registry))
      const looks = JSON.stringify(registry.appearance ?? {})
      if (looks !== registryRead.looks) setLooks(registry.appearance ?? {})
      registryRead.looks = looks
      const effort = JSON.stringify(registry.effort ?? {})
      if (effort !== registryRead.effort) setEffort(registry.effort ?? {})
      registryRead.effort = effort
      const providers = JSON.stringify(registry.providers)
      if (providers !== registryRead.providers) setProviderConfig(registry.providers)
      registryRead.providers = providers
    }
    // After a change made here, at once and in order; a change saved during a read is read after it.
    const readRegistry = () => {
      if (!filename) return Promise.resolve()
      registryRead.queue = registryRead.queue.then(() => loadRegistry(filename, workspace)).then(showRegistry).catch(() => {})
      return registryRead.queue
    }
    if (filename) rt.lifecycle.onDispose(watchRegistry(filename, workspace, showRegistry))
    // Only the /restart command starts the app again: no agent control does (an agent's own restart
    // stops its turn alone, restartAgent below), and no agent change needs it.
    // NurelCode starts again on the session on screen. Agents at work would lose their turns, so
    // that is asked first.
    const restartNow = () => {
      if (!relaunch) return rt.dialog.toast({ title: "Restart", message: "NurelCode did not start this UI, so it cannot start it again: quit, then run nurelcode.", variant: "warning", duration: 10000 })
      const restart = () => writeFile(relaunch, resumeID(rt.route.sessionID()) ?? "", { mode: 0o600 }).then(() => {
        rt.dialog.toast({ title: "Restart", message: "Restarting NurelCode on this session…", variant: "info" })
        setTimeout(() => rt.trigger(TUI_COMMANDS.exit), 500)
      }, (error) => rt.dialog.toast({ title: "Restart", message: `Cannot restart: ${error.message}`, variant: "error" }))
      if (!working()) return void restart()
      openDialog(() => <rt.dialog.Confirm title="Restart NurelCode now?"
        message="Agents are at work: restarting stops their turns. This session opens again, where stopped coder tasks can be resumed."
        onConfirm={() => { rt.dialog.close(); void restart() }} />)
    }
    // Quitting a UI attached to a host (src/host.js) asks what to do with the session: leave it
    // running in the background, where its agents carry on and nurelcode attaches to it again, or end
    // it, stopping the host and its agents as nurelcode host stop does. A restart already asked for
    // (its relaunch file written) quits without asking, and a launch of its own stops everything on
    // quit anyway, so it never asks.
    if (process.env[HOSTED_UI] === "1" && relaunch) {
      const quitting = rt.takeQuit(() => {
        if (existsSync(relaunch)) return false
        const busy = working()
        openDialog(() => <rt.dialog.Select title="Quit NurelCode"
          options={[{ title: "Keep it running in the background", value: "keep", description: `${busy ? "Agents at work carry on. " : ""}Run nurelcode again (or nurelcode remote from your Mac) to come back to this session.` },
            { title: "End this session", value: "end", description: `Stops NurelCode for this project${busy ? ": the agents at work stop" : ""}. nurelcode starts it again on this session.` },
            { title: "Cancel", value: "cancel", description: "Stay here" }]}
          onSelect={(option) => {
            rt.dialog.close()
            if (option.value === "keep") return quitting.quit()
            if (option.value === "end") void writeFile(relaunch, STOP_HOST, { mode: 0o600 }).then(() => quitting.quit(), (error) => notify("Quit", `Cannot end the session: ${error.message}`, "error"))
          }} />)
        return undefined
      })
      rt.lifecycle.onDispose(quitting)
    }
    // /update: NurelCode's own in-place update (src/update.js), run as `nurelcode update --json` in a
    // process of its own, which has no terminal (git can ask for nothing) and goes on if this UI
    // closes. /update first only looks (--check): a newer release is offered, and only the user's yes
    // updates. The update's dialog follows it; closed, a toast says how it ended. A finished update
    // offers the restart above, which keeps the session; declined, the new version applies at the
    // next start. One update at a time: /update during one shows it.
    const [update, setUpdate] = createSignal()
    // The run on show: a look's process that closes after the update it offered has started (its
    // late "close") speaks for itself alone, never for that update.
    const updateShown = { count: 0, run: 0 }
    const runUpdate = async (check) => {
      const run = ++updateShown.run
      setUpdate({ progress: [], check })
      const { spawn } = await import("node:child_process")
      // The launcher's own Node.js (src/tui-config.js), never the first node on PATH: process.execPath here is the runtime.
      if (!options?.node) return setUpdate({ ...update(), result: { state: "failed", reason: "this terminal UI was started without NurelCode's Node.js", next: "Run nurelcode update in a terminal." } })
      const child = spawn(options.node, [fileURLToPath(new URL("./cli.js", import.meta.url)), "update", "--json", ...check ? ["--check"] : []], { detached: true, stdio: ["ignore", "pipe", "pipe"] })
      const errors = []
      const finish = (result) => {
        if (run !== updateShown.run || update()?.result) return
        setUpdate({ ...update(), result })
        if (result.state === "updated") setRelease(undefined)
        // A look closed before it answered says nothing: the user asked nothing of it yet.
        if (updateShown.count || lifecycle.disposed || update().check) return
        const lines = updateLines(result, { summary: false })
        if (result.state === "updated") return notify("NurelCode updated", result.migration ? `${lines[0]} Finish work, exit and reopen with nurelcode.` : `${lines[0]} /restart starts it on this session.`, "success", 20000)
        notify(UPDATE_COMMAND.title, [lines[0], ...result.next ? [result.next] : []].join("\n"), result.state === "failed" ? "error" : result.state === "refused" ? "warning" : "info", 15000)
      }
      readEvents(child.stdout, (event) => {
        if (run !== updateShown.run) return
        if (event.type === "plan") setUpdate({ ...update(), plan: event })
        if (event.type === "progress" && typeof event.text === "string") setUpdate({ ...update(), progress: [...update().progress, event.text] })
        if (event.type === "result") finish(event)
      })
      child.stderr.on("data", (chunk) => errors.push(chunk))
      child.once("error", (error) => finish({ state: "failed", reason: `nurelcode update did not start (${error.message})`, next: "Run nurelcode update in a terminal." }))
      child.once("close", (code) => finish({ state: "failed", reason: Buffer.concat(errors).toString().trim().split("\n").at(-1) || `nurelcode update exited ${code}`,
        next: "Run nurelcode update in a terminal to see why." }))
      // The update finishes on its own if this UI goes first.
      rt.lifecycle.onDispose(() => child.unref())
    }
    const openUpdate = () => {
      if (!update() || update().result) void runUpdate(true)
      openDialog(() => {
        updateShown.count += 1
        onCleanup(() => { updateShown.count -= 1 })
        const view = createMemo(() => updateView(update() ?? { progress: [] }, manifest.version))
        const footer = () => !update()?.result ? update()?.check ? undefined : "esc hides it; the update goes on"
          : view().offer ? "esc: not now" : view().restart ? "esc: later, at the next start" : undefined
        return <InformationDialog title={UPDATE_COMMAND.title} message={view().lines.join("\n")} footer={footer()}
          action={view().offer ? { label: "Update now", run: () => { void runUpdate(false); openUpdate() } } : view().restart ? { label: "Restart now", run: restartNow } : undefined} />
      })
    }
    // A newer release, looked for once the UI is up and at most once a day (availableRelease: git
    // ls-remote of origin's release tags), shown as one line in the sidebar and on the home screen.
    // NURELCODE_UPDATE_CHECK=off turns the look off.
    const [release, setRelease] = createSignal()
    if (!/^(0|off|false|no)$/i.test(process.env.NURELCODE_UPDATE_CHECK ?? "")) {
      const look = () => void availableRelease().then((found) => { if (!lifecycle.disposed) setRelease(found) }, () => {})
      const timers = [setTimeout(look, 20000), setInterval(look, 6 * 60 * 60 * 1000)]
      rt.lifecycle.onDispose(() => { clearTimeout(timers[0]); clearInterval(timers[1]) })
    }
    // Plain text, in the sidebar's width: the changes not in effect yet apply by themselves once
    // nothing runs; one the runtime cannot run says why.
    const unapplied = () => shown().changes.filter((change) => !change.live).length
    const waitNotice = () => running().problem ? `Agent changes wait: ${running().problem}`
      : `${unapplied()} agent change${unapplied() === 1 ? " applies" : "s apply"} ${live ? until() : "once NurelCode restarts"}`
    // Your models first, those running now ahead of those that are not (each marked with why), then
    // the ones your servers serve that are not set up yet (asked when the list opens: model lists, a
    // gateway's connect document and capabilities, never a prompt); one of those is added on choice.
    // current: the entry of the model the agent is on (agentAdmin's choice), marked and selected; fallback,
    // the registry's models of that kind, listed when the servers cannot be asked.
    const chooseModel = (title, onChoose, kind = "agent", current, fallback = []) => {
      notify("Agents", "Asking your servers which models they serve…", "info")
      modelChoices(filename, kind).catch(() => ({ registered: fallback, toolless: [], offered: [] })).then((choices) => {
        const registered = choices.registered
        const offered = choices.offered
        const toolless = choices.toolless ?? []
        if (!registered.length && !offered.length) return failedAgents(new Error(kind === "vision"
          ? "No server you set up serves a model that takes images. Load one there (Ollama: a model whose ollama show lists vision), or add a server with nurelcode endpoint add URL."
          : kind === "image" ? "No image model is set up. Add an images endpoint with nurelcode agent add NAME --kind image --provider-kind openai-images --url URL --model ID, or have your Nurel Connect gateway serve @image."
            : `No server you set up serves a model this ${kind} specialist can use. Add one with nurelcode endpoint add URL.`))
        const suggested = suggestedChoice(kind, registered, offered)
        const marked = registered.find((model) => model.reference === current)
        const value = (model) => registered.includes(model) ? model.reference : `\u0002${offered.indexOf(model)}`
        const note = (model) => model === marked ? " · current" : !marked && model === suggested ? " · suggested" : ""
        openDialog(() => <rt.dialog.Select title={title} current={marked || suggested ? value(marked ?? suggested) : undefined}
          options={[
            ...registered.map((model) => ({ title: model.reference, value: value(model), category: model.running === false ? "Your models · not running now" : "Your models",
              description: `${model.name} · ${model.destination}${model.slots ? ` · slots: ${model.slots}` : model.slot === undefined ? "" : ` · slot ${model.slot}`}${model.offered ? " · offered" : ""}${note(model)}${model.running === false ? ` · ${model.status}` : ""}` })),
            ...offered.map((model) => ({ title: model.name, value: value(model), category: `Also on ${model.destination}`,
              description: `${[model.parameters ? `${Math.round(model.parameters * 10) / 10}B` : "", model.vision ? "takes images" : "", model.thinking ? "thinks" : ""].filter(Boolean).join(" · ")}${note(model)} · added to your models when chosen` })),
            ...toolless.map((model, index) => ({ title: model.reference, value: `\u0003${index}`, category: "Not for agents · no tool calling",
              description: `${model.name} · ${model.destination} · its ${model.gateway ? "gateway" : "server"} reports no tool calling, which agents need` })),
          ]}
          onSelect={(option) => {
            // Agents call tools: a model whose server reports none is listed with why, not chosen.
            if (option.value.startsWith("\u0003")) return notify("Agents", `${toolless[Number(option.value.slice(1))].reference} cannot be an agent's model: its ${toolless[Number(option.value.slice(1))].gateway ? "gateway does not report tool calling for it (its operator can enable it; NurelCode follows the gateway's document)" : "server does not report tool calling for it"}. To use it without tools, add it as a text helper, which main asks by prompt: Manage agents, Add a helper, Text helper.`, "warning", 15000)
            if (!option.value.startsWith("\u0002")) return onChoose(option.value)
            adoptServerModel(filename, offered[Number(option.value.slice(1))]).then(onChoose, failedAgents)
          }} />)
      })
    }
    const failedAgents = (error) => notify("Agents", error.message, "error")
    // The one way an image or vision model is added, from /plugins and from the agent manager's Add a
    // helper alike: the model picker for that kind, then that plugin's own add (src/plugins/catalog.js),
    // which sets the registry's helper with addHelper (src/agent-admin.js), as nurelcode plugin add does.
    const addMediaHelper = (kind) => chooseModel(`${kind === "image" ? "Image generation" : "Image reading"} · choose a model`, (reference) => {
      rt.dialog.close()
      plugins.add(kind, { model: reference })
    }, kind)
    const manageProviders = async (id) => {
      const failed = (error) => notify("Providers", error.message, "error")
      const { providerRows, changeProvider, testProvider } = await import("./provider-admin.js")
      const registry = await loadRegistry(filename).catch(failed)
      if (!registry) return
      const rows = providerRows(registry)
      const list = () => manageProviders()
      const edit = (row) => {
        const change = (action, url) => {
          const verb = { "change-address": "Change address for", disable: "Disable", enable: "Enable", remove: "Remove" }[action]
          const message = url ? `From ${row.url} to ${url}.${row.key ? ` The new address will receive the key from ${row.key}.` : ""}`
            : action === "remove" ? "Deletes this provider and its model list. Saved keys stay in the key store."
            : action === "disable" ? "Keeps its models and stops checks. Enable it again in /providers." : "Starts checking this provider again."
          openDialog(() => <rt.dialog.Confirm title={`${verb} ${row.id}?`} message={`${message} Applies to every project.`}
            onCancel={list} onConfirm={() => changeProvider(filename, row, action, url).then(async () => {
              await readRegistry()
              notify("Providers", `${row.id} · settings saved`, "success")
              return list()
            }, failed)} />)
        }
        selectOnce({ title: `${row.id} · ${row.url}`, options: [
          { title: "Test connection", value: "test", description: "Read the model list once, even when disabled" },
          { title: "Edit address", value: "change-address", description: row.url },
          { title: row.disabled ? "Enable" : "Disable", value: row.disabled ? "enable" : "disable", description: row.users.length ? "Used by " + row.users.join(", ") : "Keep all model settings" },
          { title: "Remove", value: "remove", description: row.users.length ? "Used by " + row.users.join(", ") : "Delete this provider and its models" },
          { title: "All providers", value: "all-providers" },
        ], onSelect: ({ value }) => {
          if (value === "all-providers") return list()
          if (value === "test") return testProvider(filename, row).then((text) => notify("Providers", text, "success"), failed)
          if (value === "change-address") return promptOnce({ title: `${row.id} · full URL including API path`, value: row.url },
            (text) => text.trim() && text.trim() !== row.url ? change(value, text.trim()) : edit(row))
          if (row.users.length) return failed(new Error("Move these choices first: " + row.users.join(", ")))
          return change(value)
        } })
      }
      const selected = rows.find((row) => row.id === id)
      if (selected) return edit(selected)
      selectOnce({ title: "Providers · all projects", options: [
        ...rows.map((row) => ({ title: row.id, value: row.id, category: row.disabled ? "Disabled" : "Active", description: row.url })),
        { title: "Add a model server", value: "", category: "New" },
      ], onSelect: (item) => item.value ? edit(rows.find((row) => row.id === item.value)) : openServer() })
    }
    // Manage the configured specialists from the session: model, description, availability,
    // and new or removed agents. A model chosen here is this project's; an agent added, removed or
    // changed otherwise is every project's (src/registry.js). Changes show at once, and
    // take effect while NurelCode runs (src/ui/live-roster.js). A Mission control card and an
    // agent's details come here too, so each action takes the same steps from anywhere: target
    // { name } opens that agent's settings, { name, enabled } turns it on or off, and
    // { name: "nurel", model: true } opens main's model picker (/models).
    const manageAgents = async (target) => {
      const { main, agents, routes, modelsByKind, appearance, own } = await agentAdmin(filename, workspace)
      const whose = (key) => own.includes(key) ? "this project's" : "default"
      const waiting = workspace ? (await loadAgentProposals(workspace).catch(() => [])).filter((item) => ["pending", "applying"].includes(item.status)) : []
      // Told where the user looks: a toast, or Mission control's own line while it is open.
      const done = (message) => { void readRegistry(); rt.dialog.close(); notify("Agents", message, "success") }
      const failed = (error) => notify("Agents", error.message, "error")
      const reopen = () => manageAgents(target).catch(failed)
      // A larger dialog keeps each agent's model, slot and description on one line.
      const show = openDialog
      const roles = [
        { value: "primary", title: "Chat agent", description: "Talk to it directly and switch to it with Tab, like nurel. Runs in your session." },
        { value: "reviewer", title: "Reviewer", description: "The coordinator asks it to review or check work. Read-only." },
        { value: "coder", title: "Coder", description: "Writes code in its own worktree, on tasks from the coordinator." },
        { value: "creative", title: "Creative", description: "A coder on @creative for UI, animation, games and visual refinement." },
      ]
      // A new agent's choices: the roles, and a text helper, which is no agent (it calls no tools) and so
      // takes a model without tool calling. An agent's role never changes to or from it.
      const textHelper = { value: "text", title: "Text helper", description: "Main asks it a question and reads its answer. No tools and no files: the one for a model without tool calling." }
      // A helper off with no model is not on the team yet: it is listed to be added, with what it does.
      // Images go to a model that reads them meanwhile: main's own while its model takes images.
      const helperNote = {
        vision: "Images go to a model that reads them: main's when its model takes images. Add this to read them with another model · choose its model",
        image: "Draws an image from a prompt and saves it in the project · choose its model to add it",
      }
      const creative = (agent) => agent.role === "coder" && routes.some((item) => item.reference === agent.model && item.role === "creative")
      const chooseRoute = (role, choose) => {
        const options = routes.filter((item) => item.role === role).map((item) => ({
          title: item.reference, value: item.reference, description: [item.name, item.state].filter(Boolean).join(" · "),
        }))
        if (!options.length) return failed(new Error(`No tool-capable @${role} route. Check /connect-roles and run /connect to refresh this gateway.`))
        selectOnce({ title: `Choose @${role} for this project`, options, onSelect: (item) => choose(item.value) })
      }
      const groups = ["Chat agents · Tab to switch", "Coders", "Creative", "Reviewers", "Helpers", "Off", "Add a helper"]
      const group = (agent) => addableHelper(agent) ? "Add a helper" : !agent.enabled ? "Off" : agent.kind !== "agent" ? "Helpers"
        : agent.role === "primary" ? groups[0] : creative(agent) ? "Creative" : agent.role === "coder" ? "Coders" : "Reviewers"
      // What is not in effect yet, as the other views say it.
      const where = (agent) => [agent.model ?? "no model", agent.slot === undefined ? "" : `slot ${agent.slot}`,
        pendingNote((agent.name === "nurel" ? shown().coordinator : shown().specialists.find((item) => item.id === agent.name)) ?? {}) ?? ""].filter(Boolean).join(" · ")
      const roleTitle = (agent) => creative(agent) ? "Creative" : agent.kind === "text" ? textHelper.title : agent.kind !== "agent" ? agent.kind : roles.find((role) => role.value === agent.role)?.title ?? "Reviewer"
      const modelChoice = (title, onChoose, kind = "agent", current) => chooseModel(title, onChoose, kind, current, modelsByKind[kind])
      const roleChoice = (title, current, onChoose, offered = roles) => show(() => <rt.dialog.Select title={title} current={current}
        options={offered.map((role) => ({ title: role.title, value: role.value, description: role.description }))}
        onSelect={(option) => onChoose(option.value)} />)
      // Icon, then color, then avatar; the sidebar redraws at once.
      const lookChoice = (name, item) => {
        const look = agentLook(appearance, item)
        show(() => <rt.dialog.Select title={`${agentTitle(name)} · icon`} current={look.icon}
          options={AGENT_ICONS.map((icon) => ({ title: icon, value: icon, description: icon === look.icon ? "current" : "" }))}
          onSelect={(icon) => show(() => <rt.dialog.Select title={`${icon.value} ${agentTitle(name)} · color`} current={look.color}
            options={AGENT_COLORS.map((color) => ({ title: color, value: color, description: color === look.color ? "current" : "theme color" }))}
            onSelect={(color) => show(() => <rt.dialog.Select title={`${icon.value} ${agentTitle(name)} · avatar`} current={look.avatar ?? ""}
              options={[{ title: "Role default", value: "", description: `${agentLook({ ...appearance, [name]: {} }, item).avatar ?? roleAvatar(item, cast())} for this role` },
                // The council's packs are the council's own, so an agent never looks like a member.
                ...AGENT_PACKS.map((pack) => ({ title: pack, value: pack, description: avatarFrame(pack, "thinking", 0, { ...avatarGlyphs(), icon: icon.value }).rows.join("  ") })),
                ...[...avatarFiles().values()].filter((file) => !PACKS.includes(file.name)).map((file) => ({ title: file.name, value: file.name, description: `yours · ${avatarFrame(roleAvatar(item, cast()), "thinking", 0, { ...avatarGlyphs(), custom: file }).rows.join("  ")}` }))]}
              onSelect={(avatar) => setAgentLook(filename, workspace, name, { icon: icon.value, color: color.value, avatar: avatar.value || undefined })
                .then((updated) => { setLooks(updated.appearance ?? {}); done(`${icon.value} ${agentTitle(name)} updated.`) }, failed)} />)} />)} />)
      }
      // When a change takes effect, as the views say it (src/ui/live-roster.js): at once, from the
      // agent's next task or review, or once nothing runs, when the runtime reloads.
      const applies = (updated, name) => {
        const view = liveRoster(running().roster, workflowRoster(updated), running().switchable)
        const note = pendingNote(view.specialists.find((item) => item.id === name && item.pending === "next") ?? {})
        if (note) return ` ${note[0].toUpperCase()}${note.slice(1)}.`
        return view.changes.some((change) => !change.live) && held() ? ` Applies ${until()}.` : ""
      }
      // A card shows the registry as last read, so it may already hold the state asked for (changed
      // elsewhere since). An agent set up without a model gets one, then is turned on; an image or vision
      // helper through its plugin, as /plugins adds it.
      const setEnabled = (agent, enabled) => {
        if (agent.enabled === enabled) return done(`${agent.name} is already ${enabled ? "enabled" : "disabled"}.`)
        if (enabled && !agent.model && ["image", "vision"].includes(agent.kind)) return addMediaHelper(agent.kind)
        if (enabled && !agent.model) return modelChoice(`${agent.name} · choose a model`, (reference) =>
          setAgentModel(filename, workspace, agent.name, reference, agent.revision)
            .then((updated) => setAgentEnabled(filename, workspace, agent.name, true, JSON.stringify(updated.specialists[agent.name])))
            .then((updated) => done(`${agent.name} enabled on ${updated.specialists[agent.name].model}.${applies(updated, agent.name)}`), failed), agent.kind)
        return setAgentEnabled(filename, workspace, agent.name, enabled, agent.revision)
          .then((updated) => done(`${agent.name} ${enabled ? `enabled on ${updated.specialists[agent.name].model}` : "disabled"}.${applies(updated, agent.name)}`), failed)
      }
      const effortOption = (name) => ({ title: "Thinking effort", value: "effort", description: `${effort()[name] ?? "default"} · applies on the next request` })
      // The agent's restart, offered as on its card (agentActions): while the runtime runs it. The
      // menu closes and the restart asks, if at all, after this key is handled, so the same Enter
      // cannot confirm it too.
      const restartable = (name) => missionView().agents.find((card) => card.id === name && agentActions(card).some(([key]) => key === "r"))
      const restartOption = (name) => restartable(name) ? [{ title: "Restart", value: "restart", description: `${RESTART[0].toUpperCase()}${RESTART.slice(1)} · r on its card and in its details` }] : []
      const restartChosen = (name) => {
        rt.dialog.close()
        setTimeout(() => restartAgent(restartable(name)), 0)
      }
      // The coordinator always runs: its look, its model, its thinking effort and its restart are what
      // it offers here. Its next message runs on a model it moves to, unless the runtime lacks that
      // model while agents work: then once nothing runs. The entry of the model main is on keeps main
      // where it is, on its own slot alias.
      const chooseMain = () => modelChoice(`${agentTitle("nurel")} · choose a model`, (reference) =>
        setMainModel(filename, workspace, reference === main.choice ? main.model : reference, main.model)
          .then(async (updated) => done(running().switchable.includes(updated.main) || !held() ? `Main now runs on ${updated.main} from its next message, ${await chosenFor(filename, workspace, "main")}.`
            : `Main moves to ${updated.main} ${until()}, ${await chosenFor(filename, workspace, "main")}.`), failed), "agent", main.choice)
      const editMain = () => show(() => <rt.dialog.Select title="Main · nurel · coordinator"
        options={[{ title: "Icon & color", value: "look", description: `${agentLook(appearance, { id: "nurel", main: true }).icon} · ${agentLook(appearance, { id: "nurel", main: true }).color} · applies at once` },
          { title: "Change model", value: "model", description: `${where(main)} · ${main.modelName} · ${whose("main")}` }, effortOption("nurel"),
          ...restartOption(missionView().current.main.id)]}
        onSelect={(option) => {
          if (option.value === "restart") return restartChosen(missionView().current.main.id)
          if (option.value === "model") return chooseMain()
          return option.value === "look" ? lookChoice("nurel", { id: "nurel", main: true }) : chooseEffort("nurel").catch(failed)
        }} />)
      const routing = (agent) => {
        const save = (fields) => setCoderRouting(filename, workspace, agent.name, fields, agent.revision)
          .then(() => done(`Updated ${agent.name} for new tasks across projects.`), failed)
        const tags = agent.specialties?.join(", ") ?? ""
        const mode = agent.assignment ?? "prefer"
        return selectOnce({ title: `${agent.name} · specialties · all projects`, options: [
          { title: "Edit specialties", value: "tags", description: tags || "Comma-separated tags, e.g. ui, ux, graphics, gaming" },
          { title: "Assignment", value: "mode", description: `${mode} · how to assign matching tasks` },
          { title: "Learning", value: "learn", description: agent.learning === false ? "Off · enable project history" : "On · disable project history" },
          ...(tags ? [{ title: "Clear specialties", value: "clear", description: "Keep the model and its strengths" }] : []),
        ], onSelect: (choice) => {
          if (choice.value === "tags") return promptOnce({ title: "Specialties · up to 8 tags", value: tags, placeholder: "ui, ux, graphics, gaming" },
            (specialties) => save({ specialties }))
          if (choice.value === "clear") return save({ specialties: "none" })
          if (choice.value === "learn") return save({ learning: agent.learning === false ? "on" : "off" })
          return selectOnce({ title: `${agent.name} · assignment`, current: mode, options: [
            { title: "Auto", value: "auto", description: "Balance matches with model strengths and results" },
            { title: "Prefer", value: "prefer", description: "Favor this specialist when free, allow fallback" },
            ...(tags ? [{ title: "Require", value: "require", description: "Only required specialists qualify. Busy coders must finish first." }] : []),
          ], onSelect: (option) => save({ assignment: option.value }) })
        } })
      }
      const edit = (agent) => selectOnce({ title: `${agent.name} · ${roleTitle(agent)} · ${agent.enabled ? "on" : "off"}`,
        options: [
          { title: "Icon & color", value: "look", description: `${agentLook(appearance, { id: agent.name, kind: agent.kind, role: agent.role }).icon} · ${agentLook(appearance, { id: agent.name, kind: agent.kind, role: agent.role }).color} · applies at once` },
          { title: "Change model", value: "model", description: `${where(agent)} · ${agent.modelName}${agent.model ? ` · ${whose(`specialists.${agent.name}.model`)}` : ""}` },
          ...(agent.kind === "agent" ? [{ title: "Change role", value: "role", description: `${roleTitle(agent)}: ${roles.find((role) => role.title === roleTitle(agent))?.description ?? ""}` }] : []),
          { title: "Edit description", value: "description", description: agent.description || "The coordinator reads this to choose it" },
          effortOption(agent.name),
          ...(agent.role === "coder" ? [{ title: "Specialties", value: "routing", description: agent.specialties?.join(", ") || "Assignment and learning" }] : []),
          ...restartOption(agent.name),
          { title: agent.enabled ? "Disable" : "Enable", value: "enabled", description: agent.enabled ? "Keep its definition, stop offering it" : agent.model ? "Offer it again" : "Choose its model, then turn it on" },
          { title: "Remove", value: "remove", description: "Delete this agent's definition" },
        ],
        onSelect: (option) => {
          if (option.value === "look") return lookChoice(agent.name, { id: agent.name, kind: agent.kind, role: agent.role })
          if (option.value === "model") return modelChoice(`${agent.name} · choose a model`, (reference) =>
            setAgentModel(filename, workspace, agent.name, reference, agent.revision).then(async (updated) => done(`${agent.name} now uses ${updated.specialists[agent.name].model}, ${await chosenFor(filename, workspace, `specialists.${agent.name}.model`)}.${applies(updated, agent.name)}`), failed), agent.kind, agent.choice)
          if (option.value === "role") return roleChoice(`${agent.name} · choose a role`, creative(agent) ? "creative" : agent.role, (role) => {
            const apply = (route) => setAgentRole(filename, workspace, agent.name, role, agent.revision, route)
              .then((updated) => done(`${agent.name} · ${roles.find((item) => item.value === role).title} · ${updated.specialists[agent.name].model ?? "no model"}.${applies(updated, agent.name)}`), failed)
            if (role === "creative" || role === "coder" && creative(agent)) return chooseRoute(role, apply)
            return apply()
          })
          if (option.value === "description") return promptOnce({ title: `${agent.name} · description`, value: agent.description, placeholder: "What this agent is for, in one line" },
            (text) => setAgentDescription(filename, workspace, agent.name, text, agent.revision).then((updated) => done(`Updated ${agent.name}.${applies(updated, agent.name)}`), failed))
          if (option.value === "routing") return routing(agent)
          if (option.value === "effort") return chooseEffort(agent.name).catch(failed)
          if (option.value === "restart") return restartChosen(agent.name)
          if (option.value === "enabled") return setEnabled(agent, !agent.enabled)
          return show(() => <rt.dialog.Confirm title={`Remove ${agent.name}?`}
            message="Its definition is deleted from the registry. Models and providers are kept."
            onCancel={reopen}
            onConfirm={() => removeAgentNamed(filename, workspace, agent.name, agent.revision).then((updated) => done(`Removed ${agent.name}.${applies(updated, agent.name)}`), failed)} />)
        } })
      // A name that cannot be used is refused here, with a suggestion filled in, before the role,
      // model and description are asked for.
      // as: the role it gets without being asked (a text helper from Add a helper).
      const askName = (value, as) => promptOnce({ title: as === "text" ? "New text helper · name" : "New agent · name", value, placeholder: `Lowercase letters, digits and hyphens, for example ${as === "text" ? "maths" : "second-review"}` }, (typed) => {
        const name = typed.trim()
        const problem = agentNameProblem(name, agents.map((item) => item.name))
        if (problem) {
          failed(new Error(problem))
          // Reopen after this Enter has been handled; replacing the dialog inside it lets the
          // same key press submit the new prompt (seen in the 1.4.3 terminal UI).
          setTimeout(() => askName(suggestAgentName(name), as), 0)
          return
        }
        const withRole = (role) => {
          const describe = (reference) => promptOnce({ title: `${name} · description`,
            value: role === "creative" ? "Frontend, UI/UX, visual design and animation on @creative" : undefined, placeholder: role === "text" ? "When main should ask it, in one line: main reads this to choose it" : role === "primary" ? "What you will use it for, in one line" : "What this agent is for, in one line" },
            (description) => createAgent(filename, workspace, { name, model: reference, description, role })
              .then((updated) => done(`Added ${name}, a ${[...roles, textHelper].find((item) => item.value === role).title.toLowerCase()}, on ${updated.specialists[name].model}.${role === "text" ? ` Main asks it with workflow_specialist_${name.replaceAll("-", "_")}.` : ""}${applies(updated, name)}`), failed))
          return role === "creative" ? chooseRoute(role, describe) : modelChoice(`${name} · choose a model`, describe, role === "text" ? "text" : "agent")
        }
        if (as) return withRole(as)
        roleChoice(`${name} · choose a role`, "primary", withRole, [...roles, textHelper])
      })
      const chosen = target && agents.find((item) => item.name === target.name)
      if (target?.name === "nurel") return target.model ? chooseMain() : editMain()
      if (target && !chosen) throw new Error(`${agentTitle(target.name)} is no longer configured`)
      if (chosen) return target.enabled === undefined ? edit(chosen) : setEnabled(chosen, target.enabled)
      show(() => <rt.dialog.Select title="Manage agents"
        options={[
          ...[...agents].sort((a, b) => groups.indexOf(group(a)) - groups.indexOf(group(b)) || a.name.localeCompare(b.name))
            .map((agent) => ({ title: agent.name, value: agent.name, category: group(agent),
              description: addableHelper(agent) ? helperNote[agent.kind] ?? `${agent.description || agent.kind} · choose its model to add it`
                : `${where(agent)}${agent.description ? ` · ${agent.description}` : ""}` })),
          ...waiting.map((proposal) => ({ title: proposalSummary(proposal), value: `\u0001${proposal.id}`, category: "Proposals from nurel",
            description: `${proposal.status === "applying" ? "Interrupted approval; approving again re-checks the current agents · " : ""}${proposal.lastError ? `Last attempt failed: ${proposal.lastError} · ` : ""}${proposal.by}: ${proposal.reason}` })),
          // A helper of a kind the registry has none of is added under its default name.
          ...["image", "vision"].filter((kind) => !agents.some((agent) => agent.kind === kind))
            .map((kind) => ({ title: HELPERS[kind].name, value: `\u0005${kind}`, category: "Add a helper", description: helperNote[kind] })),
          { title: textHelper.title, value: "\u0005text", category: "Add a helper", description: "A model main asks by prompt and reads the answer of, such as a maths model. It needs no tool calling · name it, then choose its model" },
          { title: "Add an agent", value: "", category: "New", description: "A chat agent, reviewer, coder, creative or text helper on any model your servers serve" },
          { title: "Main · nurel", value: "\u0000nurel", category: "Main", description: `${where(main)} · the coordinator: model, icon & color and thinking effort` },
          ...(gatewayRoles().length ? [{ title: "Connect roles", value: "\u0004roles", category: "Nurel Connect", description: `${gatewayRoles().join(" · ")} · the models behind each role for your key` }] : []),
        ]}
        onSelect={(option) => {
          if (option.value === "\u0000nurel") return editMain()
          if (option.value === "\u0004roles") return openConnectRoles()
          if (option.value === "\u0005text") return askName("", "text")
          if (option.value.startsWith("\u0005")) return addMediaHelper(option.value.slice(1))
          const proposal = waiting.find((item) => option.value === `\u0001${item.id}`)
          if (proposal) return show(() => <rt.dialog.Select title={proposalSummary(proposal)}
            options={[
              { title: "Approve", value: true, description: "Apply it now (checked against the current agents); it takes effect once nothing runs" },
              { title: "Reject", value: false, description: `Keep things as they are. Reason given: ${proposal.reason}` },
            ]}
            onSelect={(decision) => {
              const decide = () => decideAgentProposal(workspace, filename, proposal.id, decision.value)
                .then(() => { void refreshProposals(); done(`${decision.value ? "Approved" : "Rejected"}: ${proposalSummary(proposal)}.${decision.value && held() ? ` Applies ${until()}.` : ""}`) }, failed)
              // Approving writes what main proposed (a description main reads to route work): all of it shows first.
              if (decision.value) return askConfirm({ title: `Approve: ${proposalSummary(proposal)}?`, message: proposalDetails(proposal), onConfirm: decide })
              void decide()
            }} />)
          const agent = agents.find((item) => item.name === option.value)
          if (agent) return addableHelper(agent) ? setEnabled(agent, true) : edit(agent)
          askName("")
        }} />)
    }
    const label = (item) => thinkingLabel(item, effort())
    const failed = (error) => notify("Thinking effort", error.message, "error")
    const chooseEffort = async (target) => {
      // The model this session last used or asked for: /models can switch it away from the registry's main.
      const sessionID = rt.route.sessionID()
      const latest = (sessionID ? api.state.session.messages(sessionID) : []).findLast((message) => (message.role === "user" && message.model) || message.role === "assistant")
      const session = latest?.role === "user" ? `${latest.model.providerID}/${latest.model.modelID}` : latest && `${latest.providerID}/${latest.modelID}`
      const registry = await loadRegistry(filename, workspace)
      const rows = effortReport(registry, undefined, session)
      // What the gateway last said it sent on for each agent's model (X-Nurel-Effort, src/model-sync.js).
      const seen = await import("./model-sync.js").then((module) => module.effortSeen(filename), () => ({}))
      const lastSent = (row) => {
        const reference = row.target === "nurel" ? session ?? registry.main : row.model
        const model = reference ? (() => { try { return resolveModel(registry, reference, false)?.model } catch { return undefined } })() : undefined
        const entry = model ? seen[model.id] : undefined
        return entry ? ` · last request: ${entry.sent ? `${entry.sent} sent` : "no level sent"}${entry.answered ? ` to ${entry.answered}` : ""}` : ""
      }
      const levels = (row) => openDialog(() => <rt.dialog.Select title={`${row.target} · thinking effort`}
        current={row.setting}
        options={[{ title: "Default", value: "default", description: row.supported ? row.defaultLabel : "Use model/server default" },
          ...(row.levels ?? []).map((level) => ({ title: row.aliases?.[level] ? `${level} → ${row.aliases[level]}` : level, value: level,
            description: `${row.aliases?.[level] ? `The model runs it as ${row.aliases[level]}. ` : ""}Apply on the next request${row.prefixChanges ? "; may reread cached context" : ""}` }))]}
        onSelect={(selected) => {
          updateEffort(filename, { workspace }, row.target, selected.value, session).then(async (updated) => {
            await readRegistry()
            rt.dialog.close()
            notify("Thinking effort", `${agentTitle(updated.target)}: ${updated.supported ? updated.effective : "model default"}, ${await chosenFor(filename, workspace, `effort.${updated.target}`)}. Applies on the next request.`, "success")
          }).catch(failed)
        }} />)
      const direct = target && rows.find((row) => row.target === target)
      if (direct) return levels(direct)
      openDialog(() => <rt.dialog.Select title="Thinking effort · choose an agent"
        options={rows.map((row) => ({ title: row.target === "nurel" ? `Main · nurel · ${row.model}` : row.target, value: row.target,
          description: `${row.supported || !row.applied ? row.effective : "Model default · custom levels not configured"}${lastSent(row)}${row.enabled ? "" : " · disabled"}` }))}
        onSelect={(option) => levels(rows.find((item) => item.target === option.value))} />)
    }
    // The roles of the Nurel Connect gateway set up here, as the registry has them: "@coder qwen36",
    // the model answering each now. Empty without a gateway.
    const gatewayRoles = () => Object.values(JSON.parse(registryText() ?? "{}").providers ?? {}).filter((provider) => provider.kind === "nurel")
      .flatMap((provider) => Object.values(provider.models).filter((model) => model.gateway?.role).map((model) => `@${model.gateway.role} ${model.gateway.serves ?? "not serving"}`))
    // Nurel Connect's roles for this key (src/connect-roles.js): each role's chain, where it comes
    // from, the model answering it now and its context. A role's chain is built model by model from
    // the gateway's models, those running first (one without tool calls is refused for a role agents
    // use), or given back to the gateway's choice. Saved, the registry follows the gateway's document
    // at once, so the cards show the model answering now once the runtime takes it up.
    const chooseConnectRoles = async () => {
      const { loadConnectRoles, chainChoices, saveRoleChoice } = await import("./connect-roles.js")
      notify("Connect roles", "Asking Nurel Connect for your roles…", "info")
      const view = await loadConnectRoles(filename, { workspace })
      const failed = (error) => notify("Connect roles", error.message, "error")
      const tokens = (value) => value ? `${value.toLocaleString("en-US")} tokens` : "no published context"
      const source = { user: "your choice", operator: "the operator's choice", default: "the gateway's default" }
      const save = (row, aliases) => saveRoleChoice(filename, { provider: view.providerID, role: row.role, aliases, workspace }).then((saved) => {
        void readRegistry()
        rt.dialog.close()
        const refused = saved.synced.refused.map((item) => item.reason)
        // Model sync's next check, or the gateway's event, follows a document that could not be reread now.
        const later = saved.synced.unreachable.length ? " The gateway's document could not be reread yet; the cards follow on model sync's next check." : ""
        notify("Connect roles", `@${row.role}: ${aliases ? `${aliases.join(" → ")}, your choice` : "back to the gateway's choice"}${saved.entry?.active ? `; ${saved.entry.active} answers now` : "; nothing can answer it now"}.`
          + " Roles belong to your key, so every project uses this; for one project alone, give its agents one of the gateway's models instead of the role."
          + `${refused.length ? ` Not applied here: ${refused.join("; ")}.` : ""}${later}`, refused.length || later ? "warning" : "success")
      }, failed)
      const chain = (row, picked) => {
        const choices = chainChoices(view.doc, row, picked)
        openDialog(() => <rt.dialog.Select title={`@${row.role} · ${picked.length ? picked.join(" → ") : row.kind === "video" ? "choose the engine to use first" : "choose the model to ask first"}`}
          options={[
            ...(picked.length ? [{ title: `Save ${picked.join(" → ")}`, value: "\u0000save", category: "Your chain", description: row.kind === "video"
              ? "For your key, so in every project: a plain take runs on the first, pinned frames or references on the first that takes them, the next when one is down"
              : "For your key, so in every project: the gateway asks these in order and answers with the first that can serve" },
              { title: "Start over", value: "\u0000clear", category: "Your chain", description: `Now ${row.chain.join(" → ") || "no models"}, ${source[row.source] ?? row.source}` }] : []),
            ...(!picked.length && row.source === "user" ? [{ title: "Go back to the gateway's choice", value: "\u0000reset", category: "Your chain", description: "Drops your choice for this key: the operator's or the gateway's chain answers again" }] : []),
            ...choices.map((choice, index) => ({ title: choice.alias, value: `\u0001${index}`,
              category: choice.refused ? "Not for this role · no tool calls" : choice.video && choice.running === undefined ? picked.length ? "Then use" : "Video engines"
                : picked.length ? `Then ask · ${choice.running ? "running now" : "not running now"}` : choice.running ? "Running now" : "Not running now",
              description: (choice.video ? [choice.state, "video engine", row.chain.includes(choice.alias) ? "in its chain now" : ""]
                : [choice.state, tokens(choice.context), choice.tools ? "tools" : "no tools", choice.vision ? "images" : "", row.chain.includes(choice.alias) ? "in its chain now" : ""]).filter(Boolean).join(" · ") })),
          ]}
          onSelect={(option) => {
            if (option.value === "\u0000save") return save(row, picked)
            if (option.value === "\u0000reset") return save(row, null)
            if (option.value === "\u0000clear") return chain(row, [])
            const choice = choices[Number(option.value.slice(1))]
            if (choice.refused) return notify("Connect roles", `${choice.refused}.`, "warning")
            chain(row, [...picked, choice.alias])
          }} />)
      }
      openDialog(() => <rt.dialog.Select title={`Connect roles · ${view.name}${view.user ? ` · ${view.user}` : ""}`}
        options={view.roles.map((row) => ({ title: `@${row.role}`, value: row.role, category: "Roles for your key · the same in every project",
          description: `${row.chain.join(" → ") || "no models"} · ${source[row.source] ?? row.source} · ${row.active ? `${row.active}${row.model ? ` (${row.model})` : ""} answers now${row.kind === "video" ? "" : `, ${tokens(row.context)}`}` : "nothing can answer now"}` }))}
        onSelect={(option) => chain(view.roles.find((row) => row.role === option.value), [])} />)
    }
    // The replies whose stop this UI saw the server outlive (Esc, a restart from Mission control): the
    // user's own stop, which is never offered for resuming (src/status.js interruptedTurn).
    const stopsSeen = () => rt.prefs.get("nurel.stopped", [])
    // The chat whose turn this UI just saw stop, until its server is heard from again: not yet told.
    const [stopping, setStopping] = createSignal()
    const status = (sessionID) => {
      const messages = sessionID ? api.state.session.messages(sessionID) : []
      const parts = callsOf(sessionID)
      const assistant = messages.findLast((message) => message.role === "assistant" && !message.summary)
      const reference = assistant && `${assistant.providerID}/${assistant.modelID}`
      const selected = reference && [shown().main, shown().coordinator, ...shown().specialists].find((item) => item?.reference === reference)
      const provider = assistant && providers().find((item) => item.id === assistant.providerID)
      const model = provider?.models?.[assistant.modelID]
      const sessions = specialistSessions(roster, parts)
      const view = teamView().sessionID === sessionID ? teamView() : undefined
      const audit = view?.audit
      const children = parts.flatMap((part) => {
        const id = part.state?.metadata?.sessionId ?? part.state?.metadata?.sessionID
        return id ? [[id, sessionState(id)]] : []
      })
      const awaiting = new Set([sessionID, ...children.map(([id]) => id)].filter((id) => id && (api.state.session.permission(id).length || api.state.session.question(id).length)))
      // Main's next message runs on the model main moved to since its last turn, whatever model the
      // chat kept (src/live-config-plugin.js): while no turn runs, main shows that model and the
      // context its window leaves.
      const ahead = assistant?.agent === "nurel" && reference !== shown().coordinator.reference && shown().coordinator.pending === undefined
        && sessionState(sessionID) === "idle"
      const usage = sessionUsage(messages, providers(), reference ?? roster.main.reference, model?.limit?.context ?? roster.main.context)
      // The agents as saved now; their sessions are the runtime's, found through its roster.
      return workflowStatus(shown(), {
        parts, sessionID, awaiting, sessionStatus: sessionID ? sessionState(sessionID) : undefined, lastMessage: messages.at(-1),
        // Enough messages to see past a compaction to the continue it answers (src/cut-off.js).
        recent: rt.sessions.recent(sessionID, 6),
        // Only a chat of its own is main's to resume: a child's turn is its parent's or the team's.
        seen: new Set(rt.sessions.parent(sessionID) || stopping() === sessionID ? messages.map((message) => message.id) : stopsSeen()),
        childStatuses: Object.fromEntries(children), mcp: api.state.mcp().find((item) => item.name === "workflow"),
        mainUsage: ahead ? { ...usage, context: shown().main.context, ...(usage.reported && shown().main.context > 0 ? { percent: Math.round(usage.used / shown().main.context * 100) } : {}) } : usage,
        childUsage: Object.fromEntries(shown().specialists.map((item) => {
          const review = view && reviewAssignments(view.tasks, item.id)[0]
          const ids = review?.state === "reviewing" ? [review.review.sessionID] : audit?.agent === item.id ? [audit.sessionID]
            : review ? [] : sessions[item.id] ?? []
          const id = ids.find((id) => id && ["busy", "retry"].includes(sessionState(id))) ?? ids.at(-1)
          return [item.id, item.id === assistant?.agent ? sessionUsage(messages, providers(), item.reference, item.context)
            : sessionUsage(id ? mergeUsageMessages(snapshots()[id] ?? [], api.state.session.messages(id)) : [], providers(), item.reference, item.context)]
        })),
        main: assistant && !ahead ? {
          ...(selected ?? { model: model?.name ?? reference, destination: assistant.providerID, context: model?.limit?.context ?? 0 }),
          id: assistant.agent, reference, context: model?.limit?.context ?? selected?.context ?? 0,
        } : undefined,
      })
    }
    // The session on screen's, built once per change for every view that reads it.
    const routeStatus = createMemo(() => {
      const sessionID = rt.route.sessionID()
      const current = status(sessionID)
      return teamView().sessionID === sessionID && teamView().audit ? { ...current, audit: teamView().audit } : current
    })
    // Say once, where the user looks, that the turn ended on a cut-off reply.
    const cutOffs = new Set()
    createEffect(() => {
      const main = routeStatus().main
      if (main.status !== "cut off" || !main.usage?.messageID || cutOffs.has(main.usage.messageID)) return
      cutOffs.add(main.usage.messageID)
      rt.dialog.toast({ title: "Reply cut off", message: main.detail, variant: "warning", duration: 15000 })
    })
    const color = (value) => ["running", "retrying", "waiting", "waiting for you", "cut off", "interrupted", "unfinished", "elsewhere", "cancelled", "refused", "not started"].includes(value) ? rt.colors.warning
      : ["error", "unavailable"].includes(value) ? rt.colors.error
        : value === "done" ? rt.colors.success : rt.colors.textMuted
    function Logo() {
      const dimensions = useHomeDimensions(dockReserve)
      // The design's glyphs follow the glyph choice, and the logo follows them.
      const logo = createMemo(() => homeLogo(dimensions().width, design().glyphs))
      return <box flexDirection="column" alignItems="center" gap={1}>
        <Show when={logo().rows} fallback={<text fg={rt.colors.primary}><b>{logo().label}</b></text>}>
          <box flexDirection="column">
            <For each={logo().rows}>{(row) => <box flexDirection="row" gap={2}>
              <text fg={rt.colors.primary} selectable={false}>{row.left}</text>
              <text fg={rt.colors.accent} selectable={false}>{row.right}</text>
            </box>}</For>
          </box>
        </Show>
        <text fg={rt.colors.textMuted}>NurelCode <span style={{ fg: rt.colors.border }}> / </span> build with focus</text>
      </box>
    }
    function TalkButton() {
      const label = () => {
        const current = talk()
        if (current?.advisor) return advisorDock.state().open ? " ■ Stop Advisor " : unreadAdvice() ? " ● Advisor · new " : " Advisor "
        if (current?.manual && current.finish) return current.draft ? " ■ Add draft " : " ■ Send "
        if (current?.manual && current.skip && !current.side) return " 🎙 Interrupt "
        if (current?.resume) return " 🎙 Talk "
        if (current) return current.replyOnly ? " ■ Skip audio " : " ■ End Talk "
        if (sideTalkTarget()) return " 🎙 Talk /btw "
        return optionMode() ? shortcutHint() || (terminalVisible() ? " ⌥ Talk " : " ⌥ paused ") : " 🎙 Talk "
      }
      return <box flexShrink={0} onMouseUp={rt.input.click(() => talk()?.advisor && !advisorDock.state().open ? reopenAdvisor() : talk()?.manual && talk().finish ? talk().finish() : openTalk())}>
        <text bg={talk() && !talk().resume ? rt.colors.error : rt.colors.primary} fg={rt.colors.background}>
          <b>{label()}</b>
        </text>
      </box>
    }
    function Line(props) {
      const current = createMemo(() => props.sessionID === rt.route.sessionID() ? routeStatus() : status(props.sessionID))
      const active = createMemo(() => current().specialists.filter((item) => ["running", "retrying", "waiting", "waiting for you"].includes(item.status)))
      const turn = createMemo(() => props.sessionID === rt.route.sessionID() && current().main.status === "running"
        && ["ollama", "nurel"].includes(providerConfig()[current().main.reference?.split("/")[0]]?.kind)
        ? missionView().agents.find((agent) => agent.id === current().main.id) : undefined)
      const phase = createMemo(() => turn()?.statusText ?? activity(current().main))
      // While main's server is not ready, the prompt says so: a message can be typed and sent
      // meanwhile, and one sent is retried by the runtime until the server answers.
      const waiting = () => !phase() && !active().length && ["idle", "running", "retrying"].includes(current().main.status) ? (noMain ? "no model server · /endpoint" : connect().brief) : undefined
      // While main works, its mark turns with the design's spinner (castle diamonds, hearts…); the
      // runtime's own busy dots below the prompt have no hook short of replacing the whole prompt.
      const ticks = useCoveredTick()
      const mark = () => {
        if (waiting() || turn()?.awaitingOutput) return "◌"
        const frames = design().glyphs.spinner
        return ["running", "retrying"].includes(current().main.status) ? frames[ticks() % frames.length] : "●"
      }
      // Main's interrupted turn says how to resume it here, and a click on it resumes it.
      const stopped = () => current().main.status === "interrupted" && !phase() && !active().length ? current().main : undefined
      // Messages the user wrote that wait on main's step (QUEUED), or that a stop left unanswered.
      const queued = () => queuedHint(props.sessionID)
      const dimensions = useHomeDimensions(dockReserve)
      // A torch-lit design's turning mark flickers in the theme's warm tones (torchTone).
      const markColor = () => waiting() && !stopped() ? rt.colors.warning : ["running", "retrying"].includes(current().main.status) && torchLit(design())
        ? torchTone(rt.colors, color(current().main.status), ticks()) : color(current().main.status)
      const detail = () => stopped() ? `Main interrupted ${stopped().reason} · ${resumeKey()} resumes`
        : waiting() ?? (phase() ? `${phase()}${active().length ? ` · ${active().length} active` : ""}` : active().length ? `${active().length} active` : current().main.status === "idle" ? "Ready" : agentStatusLabel(current().main))
      const chatWidth = () => !sidebarHint() && dimensions().width >= 120 ? dimensions().width - 44 : dimensions().width
      const line = () => talk()?.advisor ? talk().phase + " · Esc stops" : talk() ? `${talk().side && !talk().phase.includes("/btw") ? "/btw · " : ""}${talk().phase} · Esc ${talk().skip ? "skips audio" : "ends Talk only"}` : promptStatusLine({ queued: queued(), status: detail(), paste: pasteHints().prompt, sidebar: sidebarHint(), width: chatWidth() - 10 })
      return <box flexDirection="row" gap={1}>
        <TalkButton />
        <Show when={talk()?.resume}>
          <box flexShrink={0} onMouseUp={rt.input.click(endTalk)}>
            <text fg={rt.colors.textMuted}>End Talk</text>
          </box>
        </Show>
        <Show when={talk()?.finish && !talk()?.manual}>
          <box flexShrink={0} onMouseUp={rt.input.click(() => talk()?.finish?.())}>
            <text bg={rt.colors.primary} fg={rt.colors.background}><b>{talk()?.draft ? " Add now " : " Send now "}</b></text>
          </box>
        </Show>
        <box flexShrink={1} onMouseUp={rt.input.click(() => { if (!talk() && stopped()) resumeMain(stopped().interrupted) })}><text fg={talk() ? rt.colors.primary : rt.colors.textMuted}>
        <Show when={allowAll}><span style={{ fg: rt.colors.warning }}>{ALLOW_ALL_MARKER}</span><span style={{ fg: rt.colors.border }}> · </span></Show>
        <span style={{ fg: markColor() }}>{stopped() ? "!" : mark()}</span> {line()}
        </text></box>
      </box>
    }
    // Below the home screen's prompt: how the launch is going and how many agents are on, the team
    // (an agent not ready yet says how its server's check is going), then the shortcuts.
    function Home() {
      setHomeShown((count) => count + 1)
      onCleanup(() => setHomeShown((count) => count - 1))
      const main = () => missionView().current.main
      const dimensions = useHomeDimensions(dockReserve)
      const team = createMemo(() => homeTeam(missionView().agents, homeWidth(dimensions().width) - 4, councilMembers()))
      const shortcuts = () => [
        { label: "Mission control", slash: "/mission", key: keys.print("nurel.mission"), run: openMission },
        { label: "Terminal", slash: "/t", key: keys.print("nurel.terminal"), run: toggleTerminal },
        { label: "Workflow", slash: "/workflow", key: keys.print("nurel.workflow"), run: openWorkflow },
        { label: "Files", slash: "/files", key: keys.print("nurel.files"), run: openFiles },
        { label: "Agents", slash: "/agents", key: rt.nativeKey(TUI_COMMANDS.agents), run: openAgents, enabled: Boolean(filename) },
        { label: "Council", slash: "/council", key: keys.print("nurel.council"), run: openCouncil, enabled: Boolean(filename && workspace) },
        { label: "Themes", slash: "/themes", key: rt.nativeKey(TUI_COMMANDS.themes), run: openThemes },
        { label: "Goal", slash: "/goal", key: "", run: openGoal, enabled: Boolean(workspace) },
        { label: "Paste images", slash: "", key: pasteHints().shortcut, enabled: Boolean(pasteHints().shortcut) },
        { label: "Help", slash: "/nurel-help", key: "", run: showHelp },
      ].filter((item) => item.enabled !== false)
      // The shortcut panel lines up with the prompt's edges, the lines above it with its text. The
      // runtime's spacing above the logo gives way first on a short terminal, not these rows.
      return <box width="100%" maxWidth={75} paddingTop={1} flexDirection="column" gap={1} flexShrink={0}>
        <box paddingLeft={2} paddingRight={2} flexDirection="column" gap={1}>
          <Show when={screenReset()}><text fg={rt.colors.warning} wrapMode="word">{resetNotice.title} · {resetNotice.help}</text></Show>
          <box flexDirection="column">
            <box flexDirection="row" gap={2}>
              <Show when={connect().headline} fallback={noMain
                ? <box onMouseUp={openServer}><text fg={rt.colors.warning}>◌ No model server configured — add one <span style={{ fg: rt.colors.border }}>·</span> <span style={{ fg: rt.colors.secondary }}>/endpoint</span></text></box>
                : <text fg={rt.colors.primary}>● {main().status === "idle" ? "Ready" : main().status}</text>}>
                <text fg={rt.colors.textMuted}><span style={{ fg: rt.colors.warning }}>◌</span> {connect().headline}</text>
              </Show>
              <Show when={allowAll}><text fg={rt.colors.warning} wrapMode="none">{ALLOW_ALL_MARKER}</text></Show>
              <box flexGrow={1} />
              <TalkButton />
              {/* The connection headline and setup invitation need the whole row. */}
              <Show when={!connect().headline && !noMain && homeWidth(dimensions().width) >= 64}><text fg={rt.colors.textMuted} wrapMode="none">{team().summary}</text></Show>
            </box>
            <TeamLine rt={rt} design={design} team={team} onAgent={openAgentById} onMore={openMission} />
          </box>
          <Show when={main().status === "idle" && connect().prompt && !connect().main}><text fg={rt.colors.warning}>{connect().prompt}</text></Show>
          <Show when={blocked()}><box onMouseUp={() => showInformation("Merge waits", blocked().body)}>
            <text fg={rt.colors.warning} wrapMode="word">{blocked().text} <span style={{ fg: rt.colors.border }}>·</span> {blocked().action}</text>
          </box></Show>
          <Show when={connect().main}><box onMouseUp={() => rt.trigger(TUI_COMMANDS.models)}>
            <text fg={rt.colors.error}>{connect().main.model} (main) cannot be used <span style={{ fg: rt.colors.border }}>·</span> <span style={{ fg: rt.colors.secondary }}>/models</span> picks another</text>
          </box></Show>
          <Show when={release()} keyed>{(found) => <box onMouseUp={openUpdate}>
            <text fg={rt.colors.textMuted} wrapMode="none">NurelCode {found.label} available <span style={{ fg: rt.colors.border }}>·</span> /update</text>
          </box>}</Show>
        </box>
        <ShortcutPanel rt={rt} design={design} shortcuts={shortcuts} dimensions={dimensions} />
      </box>
    }
    // Use Watch's assignment for the card's speed and details, including the frozen review model.
    const agentTarget = (id, sessionID, current, children) => watchTarget({ id, sessionID, status: current, children,
      tasks: teamView().sessionID === sessionID ? teamView().tasks : [], busy: (id) => ["busy", "retry"].includes(sessionState(id)) })
    const loadDetail = (item, id) => Promise.all([loadRequestTiming(workspace, id, item.id, item.reference), loadRequestTiming(workspace, id, "compaction", item.reference), loadToolTiming(workspace, id, item.id, item.reference)])
      .then(([request, summary, tools]) => ({ id, request, summary, tools }), () => ({ id }))
    // Icons and colors change from the agent manager without a restart.
    const [looks, setLooks] = createSignal(options?.looks ?? {})
    // The last request's timing per agent, for the cards' speed line; read from the saved
    // timing records every few seconds while a session is open.
    const [speeds, setSpeeds] = createSignal({})
    // Agent changes the coordinator proposed, waiting for the user in the agent manager.
    const [proposals, setProposals] = createSignal([])
    const pending = createMemo(() => proposals().filter((item) => ["pending", "applying"].includes(item.status)))
    // Records read again unchanged set nothing, so the views built on them are not rebuilt and redrawn.
    const lastRead = { speeds: "{}", proposals: "[]" }
    const refreshProposals = () => workspace ? loadAgentProposals(workspace).then((items) => {
      const text = JSON.stringify(items)
      if (lifecycle.disposed || text === lastRead.proposals) return
      lastRead.proposals = text
      setProposals(items)
    }, () => {}) : Promise.resolve()
    const sampleSpeeds = async () => {
      const sessionID = rt.route.sessionID()
      if (!sessionID || lifecycle.disposed) return
      const current = routeStatus()
      const children = specialistSessions(roster, callsOf(sessionID))
      const agents = [current.main, ...current.specialists.filter((item) => item.enabled && item.kind === "agent" && item.role !== "coder" && item.id !== current.main.id)]
      const entries = await Promise.all(agents.map(async (item) => {
        const target = agentTarget(item.id, sessionID, current, children)
        return [item.id, target.sessionID ? await loadRequestTiming(workspace, target.sessionID, item.id, target.reference ?? item.reference).catch(() => undefined) : undefined]
      }))
      // Coders run as nurel-writer. As in Watch, use the first active task for each coder.
      const active = teamView().tasks.filter((task) => !ENDED.has(task.state))
      const coders = active.filter((task, index) => task.sessionID && active.findIndex((other) => other.agent === task.agent) === index)
      entries.push(...await Promise.all(coders.map(async (task) => [task.agent,
        await loadRequestTiming(workspace, task.sessionID, "nurel-writer", task.model).catch(() => undefined)])))
      // A council member's requests are recorded under its seat's session, agent and model.
      entries.push(...await Promise.all(councilSeats().map(async (seat) => [seat.id, await loadRequestTiming(workspace, seat.sessionID, seat.agent, seat.reference).catch(() => undefined)])))
      // Expire a silent stream even when the timing file stops changing.
      const next = Object.fromEntries(entries.filter(([, record]) => record))
      for (const record of Object.values(next)) {
        if (record.live?.phase && !record.live.held && !liveSpeed(record)) delete record.live
      }
      const text = JSON.stringify(next)
      if (lifecycle.disposed || rt.route.sessionID() !== sessionID || text === lastRead.speeds) return
      lastRead.speeds = text
      setSpeeds(next)
    }
    // Live speeds every 1.5 s while the viewed session runs, a council member works, or Mission
    // control or a live view is open, else every 5 s.
    {
      const sampled = { at: 0 }
      const timer = setInterval(() => {
        const running = ["busy", "retry"].includes(sessionState(rt.route.sessionID())) || councilWorking()
        if (!showing("mission") && !showing("watch") && !running && Date.now() - sampled.at < 5000) return
        sampled.at = Date.now()
        void sampleSpeeds()
        void refreshProposals()
      }, 1500)
      rt.lifecycle.onDispose(() => clearInterval(timer))
    }
    // A click on a card opens everything about that agent, kept current while it shows. Coders
    // run as nurel-writer in their task's session: their timing is the speed samples'.
    const openAgent = (item, sessionID) => {
      const children = sessionID ? specialistSessions(roster, callsOf(sessionID)) : {}
      const [timing, setTiming] = createSignal()
      const coder = item.role === "coder"
      if (!coder) {
        const target = agentTarget(item.id, sessionID, routeStatus(), children)
        void loadDetail({ ...item, reference: target.reference ?? item.reference }, target.sessionID).then((value) => { if (!lifecycle.disposed) setTiming(value) })
      }
      // Its Mission control card, whose actions the details offer too.
      const card = () => missionView().agents.find((agent) => agent.id === item.id)
      openDialog(() => {
        const ticks = useTick()
        return <DetailDialog rt={rt} design={design} tick={ticks} actions={() => card() ? agentActions(card()) : []} onAction={(key) => card() && agentAction(card(), key)}
          onTask={(id) => showTask({ id })} view={(now) => {
          const live = [missionView().current.main, ...missionView().current.specialists].find((entry) => entry.id === item.id) ?? item
          const loaded = timing() ?? {}
          return agentDetailView({ item: live, card: card(), look: agentLook(looks(), item),
            tasks: [...teamView().tasks, ...teamView().held ?? []], timing: { ...loaded, request: loaded.request ?? speeds()[item.id] }, running: runningTools.list(missionView().work.owners.get(item.id)),
            thinking: label(live), phase: activity(live), loading: !coder && !timing(), standing: teamView().standing?.[item.id], now })
        }} />
      })
    }
    // The view model shared by Mission control and the sidebar, for the session on screen.
    const KIND_COLOR = { task: "primary", review: "accent", findings: "warning", approved: "success", result: "secondary", mail: "info", merge: "primary", vision: "secondary" }
    // Messages between this session's agents: the team log scoped to its own tasks, plus the
    // native calls the TUI already holds. Read only while the sidebar, Mission control or the
    // Workflow view shows; the Workflow view takes the log rows the same reads hold (teamRows).
    const [commsEvents, setCommsEvents] = createSignal([])
    const [teamRows, setTeamRows] = createSignal([])
    const commsLinks = createMemo(() => links(commsEvents()))
    const feed = workspace ? createCommsFeed({ workspace }) : undefined
    if (feed) {
      rt.lifecycle.onDispose(feed.onChange(setCommsEvents))
      rt.lifecycle.onDispose(feed.onRows(setTeamRows))
      rt.lifecycle.onDispose(() => feed.dispose())
      createEffect(() => feed.setVisible(sidebarShown() > 0 || showing("mission") || showing("workflow")))
    }
    const [arrivedAt, setArrivedAt] = createSignal(0)
    // The clock tick when the newest message arrived, so the sidebar animates only its arrival.
    const arrival = { source: undefined }
    createEffect(() => {
      const latest = commsEvents().at(-1)?.source
      if (!latest || latest === arrival.source) return
      arrival.source = latest
      setArrivedAt(untrack(tick))
    })
    const missionView = createMemo(() => {
      const sessionID = rt.route.sessionID()
      const current = routeStatus()
      const children = specialistSessions(roster, callsOf(sessionID))
      const work = missionTools({ main: current.main.id, sessionID, children, team: teamView(), active: activeCalls(),
        state: sessionState, messages: (id) => api.state.session.messages(id), parts: (id) => api.state.part(id) })
      historyVersion()
      const agents = missionAgents({ status: current, providers: providerConfig(), owners: work.owners, tools: work.tools, tasks: [...teamView().tasks, ...teamView().held ?? []], timings: speeds(), looks: looks(), cast: cast(),
        slots: Object.fromEntries([current.main, ...current.specialists].map((item) => [item.id, slotOf(item)])), parts: work.live, series: Object.fromEntries(speedHistory), avatars: avatarFiles(),
        connections: connect(), standing: teamView().standing,
        // A restarted llama.cpp server answers 503 while loading; the runtime keeps retrying meanwhile.
        notices: Object.fromEntries([current.main, ...current.specialists].filter((item) => item.slotsURL && item.slot !== undefined && slotStats()[item.slotsURL]?.slots === "loading"
          && !["waiting for you", "idle", "cut off", "done", "disabled"].includes(item.status)).map((item) => [item.id, "server is loading its model; requests resume when it is ready"])) })
      return { current, agents, sessionID, children, work }
    })
    createEffect(() => runningTools.observe(missionView().work.calls))
    // Council members' live readings, measured as an agent's are from their seat's own messages
    // (src/ui/council-model.js memberMessages): the context its session holds, its slot, its newest
    // part, its last request, its rate since the UI opened and the last error in its latest turn.
    const councilLive = createMemo(() => {
      historyVersion()
      const partsOf = (id) => api.state.part(id)
      return Object.fromEntries(councilSeats().map((seat) => {
        const session = mergeUsageMessages(snapshots()[seat.sessionID] ?? [], api.state.session.messages(seat.sessionID))
        const messages = memberMessages(seat, session)
        return [seat.name, { context: seat.context, usage: sessionUsage(messages, providers(), seat.reference, seat.context), slot: slotOf(seat), part: livePart(messages, partsOf),
          timing: speeds()[seat.id], series: speedHistory.get(seat.id) ?? [], error: seat.turns.length ? turnError(turnReplies(session, seat.turns.slice(-1)), partsOf) : undefined }]
      }))
    })
    // Council members, with their part in the newest consultation; Mission control shows the
    // enabled ones as a group of their own after the working team.
    const councilMembers = createMemo(() => councilMissionCards(councilList(), { avatars: avatarFiles(), live: councilLive(), consultations: councilData().consultations,
      turns: councilData().turns, now: councilNow() }))
    // Only real work animates; an agent that waits or failed stays still. Views read `animating`
    // so a travelling message settles when the clock stops instead of freezing mid-way.
    // Speed history comes from the cards' own measured rates, so an idle agent sharing a slot, or a
    // coordinator waiting on its child, never gets the child's speed: once per slot sample for agents
    // on llama.cpp slots, once per speed sample for agents on servers without them.
    const recordSpeeds = (fromSlots) => untrack(() => {
      const view = missionView()
      const items = new Map([view.current.main, ...view.current.specialists, ...councilSeats()].map((item) => [item.id, item]))
      const grew = [...view.agents, ...councilMembers()].filter((agent) => agent.tps !== undefined && Boolean(slotOf(items.get(agent.id))) === fromSlots)
      grew.forEach((agent) => speedHistory.set(agent.id, [...(speedHistory.get(agent.id) ?? []), agent.tps].slice(-60)))
      if (grew.length) setHistoryVersion((value) => value + 1)
    })
    createEffect(() => {
      slotStats()
      recordSpeeds(true)
    })
    createEffect(() => {
      speeds()
      recordSpeeds(false)
    })
    const inTurn = (agent) => agent.awaitingOutput || ["thinking", "writing", "reading", "tool", "reviewing"].includes(agent.activity)
    const working = createMemo(() => [...missionView().agents, ...councilMembers()].some(inTurn))
    // What holds the runtime's reload (src/live-config-plugin.js): a turn of main, a chat agent, a
    // helper or a council member, or a merge. A coding team's tasks and reviews run on across it.
    const holding = createMemo(() => {
      const team = running().roster.specialists.some((item) => item.enabled && item.role === "coder")
      const workers = new Set(team ? running().roster.specialists.filter((item) => item.kind === "agent" && item.role !== "primary").map((item) => item.id) : [])
      return { turns: [...missionView().agents, ...councilMembers()].filter((agent) => !workers.has(agent.id) && inTurn(agent)),
        merging: teamView().tasks.some((task) => ["testing", "integrating"].includes(task.state)) }
    })
    const held = () => holding().turns.length > 0 || holding().merging
    createEffect(() => setUntil(holding().turns.length === 1 ? `when ${holding().turns[0].title}'s turn ends` : holding().turns.length ? "when the running turns end"
      : holding().merging ? "when the merge ends" : "in a moment"))
    // Once nothing holds it, the runtime takes up whatever was saved since it was configured (and
    // checks again that none of its turns runs; a save that changes nothing it runs, a look say,
    // reloads nothing). The first read is what it runs unless the team differs. Asked once per saved
    // registry: one it cannot run (a key not saved, say) is asked about again only after the next save.
    const reloadAsked = { text: undefined }
    createEffect(() => {
      const text = registryText()
      if (!live || text === undefined) return
      reloadAsked.text ??= untrack(() => shown().changes.length) ? "" : text
      if (text === reloadAsked.text || held()) return
      reloadAsked.text = text
      void requestReload(live).catch(() => {})
    })
    // What it could not take up (a key not saved yet, which a terminal then saves) is asked about
    // again now and then while nothing holds it.
    if (live) {
      const retry = setInterval(() => { if (running().problem && !held()) void requestReload(live).catch(() => {}) }, 30000)
      retry.unref?.()
      rt.lifecycle.onDispose(() => clearInterval(retry))
    }
    const animating = createMemo(() => working() && motionOf(design()) !== "off")
    createEffect(() => clock.setActive(working() || showcases() > 0))
    // The feed reads the parts when it refreshes, not here: the view model changes with each new
    // call and result, and tracking every part of every session ran this on each streamed change.
    if (feed) createEffect(() => {
      const view = missionView()
      const children = Object.entries(view.children).flatMap(([agent, ids]) => ids.map((id) => [id, agent]))
      const sessionIDs = [view.sessionID, ...children.map(([id]) => id)].filter(Boolean)
      const tasks = teamView().tasks
      feed.setContext({ coordinator: view.current.main.id, sessionID: view.sessionID, sessionIDs,
        taskIDs: tasks.map((task) => task.id), tasks: tasks.map((task) => [task.id, { agent: task.agent, review: task.review ? { id: task.review.id, agent: task.review.agent } : undefined }]),
        parts: untrack(() => sessionIDs.flatMap((id) => api.state.session.messages(id).slice(-100).flatMap((message) => api.state.part(message.id)))), sessionAgents: new Map(children) })
    })
    const [sessionTitle, setSessionTitle] = createSignal("")
    createEffect(() => {
      const sessionID = rt.route.sessionID()
      setSessionTitle("")
      if (sessionID) void rt.sessions.info(sessionID).then((info) => { if (!lifecycle.disposed && rt.route.sessionID() === sessionID) setSessionTitle(info.title ?? "") }).catch(() => {})
    })
    rt.lifecycle.onDispose(api.event.on("session.updated", (event) => {
      if (event.properties.info.id === rt.route.sessionID()) setSessionTitle(event.properties.info.title ?? "")
    }))
    // The goal for the views; proposals waiting before any goal exists still show.
    const goalHeader = () => goalState()?.goal || goalState()?.pending?.length ? { id: goalState().goal?.label ?? goalState().goal?.id, statement: goalState().goal?.statement ?? "", met: goalState().met ?? 0, total: goalState().total ?? 0,
      failing: goalState().failing ?? 0, stale: goalState().stale ?? 0, unverified: goalState().unverified ?? 0, needsCriteria: goalState().needsCriteria === true, done: goalState().done === true, pending: goalState().pending?.length ?? 0,
      finish: [goalState().goal?.finish, goalState().goal?.swarm && "Swarm", goalState().goal?.research ? "Research" : goalState().goal?.relentless && "Relentless"].filter(Boolean).join(" · ") || undefined, blocked: goalState().blocked ?? [], direction: goalState().direction ?? (goalState().completionHold ? "Goal open · verification pending" : undefined) } : undefined
    const lookOf = (id) => agentLook(looks(), { id, kind: "agent" })
    // Provider lanes: the registry's providers as saved now (a server added since shows at once), the
    // slot samples above, the launch's connection record, and one bounded GET-only probe pass (health
    // every 30 s, Ollama's loaded models every 5 s) while Mission control is open. Cloud providers are
    // never probed.
    const [probe, setProbe] = createSignal({ health: {}, ollama: {} })
    const probing = { controller: undefined }
    const runProbe = async () => {
      if (probing.controller || lifecycle.disposed || !showing("mission")) return
      const controller = new AbortController()
      probing.controller = controller
      const result = await providerProbe({ providers: providerConfig(), signal: AbortSignal.any([controller.signal, rt.lifecycle.signal]), previous: probe() }).catch(() => undefined)
      if (probing.controller === controller) probing.controller = undefined
      if (result && !lifecycle.disposed) setProbe(result)
    }
    {
      const timer = setInterval(() => { void runProbe() }, 5000)
      rt.lifecycle.onDispose(() => { clearInterval(timer); probing.controller?.abort() })
    }
    createEffect(() => {
      if (showing("mission")) return untrack(() => void runProbe())
      probing.controller?.abort()
      probing.controller = undefined
    })
    // Slot samples can be 5 s apart while idle, plus a fetch timeout, so allow 8 s before a lane reads unknown.
    const providerList = createMemo(() => {
      const view = missionView()
      // Only what spend needs, read once a message rather than once per provider.
      const messages = [view.sessionID, ...Object.values(view.children).flat()].filter(Boolean)
        .flatMap((id) => api.state.session.messages(id)).filter((message) => message.role === "assistant")
        .map((message) => ({ id: message.id, providerID: message.providerID, cost: message.cost }))
      return providerStatus({ providers: providerConfig(), roster, slotSamples: slotStats(), health: probe().health, ollama: probe().ollama, connections: connection().record?.servers,
        usage: { messages, timings: Object.values(speeds()) }, slotAge: 8000, machine: keyMachine() }).map((item) => ({ ...item, slots: item.slots.map((slot) => {
        const holders = slot.holder?.split(", ") ?? []
        return { ...slot, holder: holders.length ? holders.map(agentTitle).join(", ") : undefined, holderColor: holders.length ? lookOf(holders[0]).color : undefined }
      }) }))
    })
    const openAgentById = (id) => {
      const item = [missionView().current.main, ...missionView().current.specialists].find((entry) => entry.id === id)
      if (item) openAgent(item, missionView().sessionID)
    }
    // An action of a card or of an agent's details (agentActions) takes the steps Manage agents
    // takes, or for a council member the council screen's: v its live view, r its restart (its turn
    // alone), e its settings, d turns it off or on.
    const agentAction = (card, key) => {
      if (key === "i") return resumeMain()
      if (key === "v") return openWatch(card.id)
      if (key === "r") return restartAgent(card)
      const member = councilList().find((item) => `council:${item.name}` === card.id)
      if (member) return key === "e" ? editCouncilMember(member) : toggleCouncilMember(member, !card.enabled)
      manageAgents({ name: card.id, ...(key === "d" ? { enabled: !card.enabled } : {}) }).catch((error) => notify("Agents", error.message, "error"))
    }
    // An agent's restart, the same from its card, its details and Manage agents: its in-flight or
    // stuck turn stops and the agent goes on fresh (src/ui/restart-model.js), never the app (that is
    // /restart) and never a task. Main, a chat agent, a helper and a council member are stopped here;
    // a team coder or reviewer is stopped and started again by the team's root. Work in progress is
    // asked about first; anything else happens at once.
    const restartAgent = (card) => {
      if (!card) return notify("Restart", "That agent does not run in this launch, so it has no turn to restart.", "info")
      const plan = planRestart(card)
      if (plan.refusal) return notify("Restart", plan.refusal, "info")
      const run = (stop) => stop.team ? restartTeamTurn(card, stop.team).catch((error) => notify("Restart", `Could not stop ${card.title}'s turn: ${error?.data?.message ?? error?.message ?? String(error)}`, "error"))
        : api.client.session.abort({ sessionID: stop.abort, ...(stop.directory ? { directory: stop.directory } : {}) }).catch((error) => ({ error })).then((reply) => {
          // Settled only once this UI sees the session it saw running go idle; else the stop is a request.
          const notice = stopNotice({ title: card.title, plan: stop, reply, settled: ["busy", "retry"].includes(stop.observed) && sessionState(stop.abort) === "idle" })
          notify("Restart", notice.message, notice.level)
        })
      if (!plan.confirm) return void run(plan)
      // The card is read again at confirmation: its agent may have gone or its turn ended meanwhile.
      const confirm = confirmOnce({ title: card.title, plan, send: (now) => void run(now), notify: (message) => notify("Restart", message, "warning"),
        current: () => { const now = [...missionView().agents, ...councilMembers()].find((item) => item.id === card.id); return now ? planRestart(now) : { refusal: `${card.title} no longer runs in this launch.` } } })
      openDialog(() => <rt.dialog.Confirm title={`Restart ${card.title}?`} message={plan.confirm} onConfirm={() => { rt.dialog.close(); confirm() }} />)
    }
    // The restart plan for an agent's card as this UI sees it now, with the state its session was observed in.
    const planRestart = (card) => {
      const view = missionView()
      const tasks = [...teamView().tasks, ...teamView().held ?? []]
      const busy = (session) => ["busy", "retry"].includes(sessionState(session))
      const target = watchTarget({ id: card.id, status: view.current, sessionID: view.sessionID, tasks, children: view.children, busy, council: councilList(), consultations: councilData().consultations })
      const observed = target.sessionID ? sessionState(target.sessionID) : "unknown"
      return { observed, ...restartPlan({ card, target, task: tasks.find((task) => task.id === target.task?.id), busy: ["busy", "retry"].includes(observed), status: observed, workspace,
        owner: view.sessionID ? api.state.session.messages(view.sessionID).findLast((message) => message.role === "user")?.agent : undefined,
        leads: [view.current.main.id, ...view.current.specialists.filter((item) => item.role === "primary").map((item) => item.id)] }) }
    }
    // The team's root stops a coder's or reviewer's turn and starts it again (src/team-restart.js),
    // answering in the request record: at once when it sees the request, else at its next sweep.
    const restartTeamTurn = async (card, request) => {
      const store = await councilStore().catch(() => undefined)
      const session = mainShown()
      if (!store || !session) return notify("Restart", `Open the main session that runs ${card.title}'s task to restart it.`, "warning")
      const { readRestart, requestRestart } = await import("./team-restart.js")
      const id = await requestRestart(store, { ...request, session })
      notify("Restart", `Stopping ${card.title}'s turn to start it again…`, "info")
      const deadline = Date.now() + 60000
      while (!lifecycle.disposed && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 500))
        const answer = await readRestart(store, id).catch(() => undefined)
        if (answer?.status !== "done") continue
        void teamObserver?.refresh()
        return notify("Restart", answer.started ? `${card.title} started again on its ${request.kind === "review" ? "review" : "task"}.` : `${card.title} was not restarted: ${answer.reason}.`, answer.started ? "success" : "warning")
      }
      if (!lifecycle.disposed) notify("Restart", `NurelCode has not answered ${card.title}'s restart yet; its card shows when it runs again.`, "warning")
    }
    const showInformation = (title, message) => openDialog(() => <InformationDialog title={title} message={message} />)
    // Every server and agent the launch checked, as they are now (servers that cannot serve are
    // asked again in the background); what the launch found is in Launch notes, its footer says.
    const showConnections = () => {
      const record = connection().record
      const now = Date.now()
      const message = !record ? "This launch checked its servers before the UI came up and reported in the terminal. nurelcode doctor checks them again."
        : [record.done ? `Checked in ${Math.max(1, Math.round(((record.finished ?? now) - record.started) / 1000))} s; kept current while this session runs.` : connect().headline,
          "", "Servers", ...Object.entries(record.servers).map(([host, entry]) => `  ${host}  ${connectionLabel(entry, now)}`),
          "", "Agents", ...Object.keys(record.agents).map((id) => `  ${agentTitle(id)} · ${record.agents[id].model}${record.agents[id].serves ? ` (${record.agents[id].serves} answers)` : ""}  ${connectionLabel(agentConnection(record, id), now)}`),
          ...(gatewayRoles().length ? ["", "Nurel Connect roles", `  ${gatewayRoles().join(" · ")}`, "  /connect-roles chooses the models behind each role for your key"] : []),
          ...(record.starts ? ["", "Program starts", ...record.starts.targets.map((target) => `  ${target.name} · ${target.file}  ${Number.isFinite(target.ms)
            ? `${milliseconds(target.ms)}${target.ms > record.starts.slowMs ? " (slow)" : ""}` : `not started (${target.error})`}`)] : [])].join("\n")
      openDialog(() => <InformationDialog title="Connections" message={message} footer={notesNotice(notes())?.text} />)
    }
    const showMessage = (event) => showInformation(`${agentTitle(event.from)} → ${agentTitle(event.to)}`,
      [`${event.kind}${event.task ? ` · ${event.task}` : ""}${event.intent ? ` · ${event.intent}` : ""}`, new Date(event.at).toLocaleString(), "", event.body ?? event.label].join("\n"))
    const showTask = (task) => openDialog(() => {
      const ticks = useTick()
      readShots()
      // Its screenshots (i) open in /screens with its newest selected.
      return <DetailDialog rt={rt} design={design} tick={ticks} actions={() => shotsByTask()[task.id] ? [["i", `screens ${shotsByTask()[task.id]}`]] : []}
        onAction={(key) => { if (key === "i") openScreens(task.id) }} view={(now) => {
        const found = [...teamView().tasks, ...teamView().held ?? []].find((item) => item.id === task.id) ?? task
        return taskDetailView({ task: found, look: agentLook(looks(), { id: found.agent, kind: "agent", role: "coder" }), card: missionView().agents.find((agent) => agent.id === found.agent), now, screens: shotsByTask()[task.id] ?? 0 })
      }} />
    })
    const showKeyHints = (title, hints) => showInformation(title, hints.filter(([key]) => key !== "?").map(([key, label]) => `${key.padEnd(9)}${label}`).join("\n"))
    const showKeys = () => showInformation("Mission control keys", [...MISSION_KEYS, "",
      `${keys.print("nurel.mission")} or /mission opens this view. /restart in the chat starts NurelCode itself again, on this session.`].join("\n"))
    const showWorkflowKeys = () => showInformation("Workflow keys", [...WORKFLOW_KEYS, "", `${keys.print("nurel.workflow")} or /workflow opens this view`].join("\n"))
    // The Workflow view's helpers: agents' looks (council members by their cards; compared by value,
    // as the cards change with every streamed token), the council's board for the consultation the
    // council screen would show, and mail bodies the log cut short, read for the current thread
    // (immutable files; no lock needed to look).
    const workflowLooks = createMemo(() => Object.fromEntries([...missionView().agents, ...councilMembers()].map((card) => [card.id, { icon: card.icon, color: card.color }])),
      undefined, { equals: (previous, next) => JSON.stringify(previous) === JSON.stringify(next) })
    const workflowLook = (id) => workflowLooks()[id] ?? agentLook(looks(), { id, kind: "agent" })
    const workflowCouncil = () => {
      const consultation = currentConsultation(councilData().consultations)
      return consultation && councilData().postsFor === consultation.id ? { consultation, posts: councilData().posts } : undefined
    }
    // The Themes list. Moving through it previews each theme, with the team's avatars drawn in it
    // above the list; Enter keeps one and Esc restores what was shown before the list opened. after
    // runs once the choice is made or left. Change avatars and Glyphs, first in the list, open their
    // pickers, which come back to the list.
    const chooseTheme = (after) => {
      const previous = theme()?.name
      const owner = applying.owner
      const inherit = { picker: "default" }
      const choice = { next: false, kept: false }
      // Values no theme has: the list's own entries that open the avatar picker and the glyph choice.
      const avatars = { picker: "avatars" }
      const glyphEntry = { picker: "glyphs" }
      void refreshCouncil(true)
      const font = glyphs()?.font?.family ?? glyphs()?.font?.font
      // Keep the opening theme near the top and read once: previewing must not reorder the list.
      const listed = [...filename ? [{ title: "Change avatars", value: avatars, category: "Team", description: "Who wears which avatar: main, coders, reviewers and the council, previewed as you choose" }] : [],
        { title: "Glyphs", value: glyphEntry, category: "Terminal", description: `${glyphs()?.override ?? "auto"} · drawing ${glyphs()?.tier ?? "full"}${font ? ` for ${font}` : ""}: what the terminal's font can draw` },
        ...owner ? [{ title: "Use default theme", value: inherit, category: "This session", description: "Follow the home screen theme again" }] : [],
        ...themeOptions(themes(), previous)]
      // A list row takes its highlight color from the theme when the row is made, so rows are
      // made again once a previewed theme is set.
      openDialog(() => {
        const ticks = useTick(true)
        return <box flexDirection="column">
          <TeamPreview rt={rt} design={design} tick={ticks} team={() => previewTeam(avatarTeam())} />
          <rt.dialog.Select title="Themes" current={previous} options={listed.map((option) => ({ ...option, shown: rt.themes.selected }))}
            onMove={(option) => { if (applying.owner === owner && typeof option.value === "string") void applyLook(option.value, { remember: false }) }}
            onSelect={(option) => {
              if (applying.owner !== owner) return rt.dialog.close()
              if (option.value === inherit) {
                try { saveSessionTheme(lookFolder, owner) } catch (error) { return notify("Session theme", error.message, "error") }
                rt.prefs.set("nurel.theme." + owner, "")
                choice.kept = true
                void applyLook(preferredLook(), { remember: false }).catch((error) => notify("Session theme", error.message, "error"))
                rt.dialog.close()
                return
              }
              if (option.value !== avatars && option.value !== glyphEntry) {
                choice.kept = true
                void applyLook(option.value)
                rt.dialog.close()
                return
              }
              // The picker opens after this key is handled, so the same Enter cannot pick in it too.
              choice.next = true
              if (previous) void applyLook(previous, { remember: false })
              setTimeout(() => option.value === glyphEntry ? chooseGlyphs(() => chooseTheme(after)) : chooseAvatars(() => chooseTheme(after)), 0)
            }} />
        </box>
      },
      () => {
        if (choice.next) return
        if (!choice.kept && previous && applying.owner === owner) void applyLook(previous, { remember: false })
        if (after) setTimeout(after, 0)
      })
    }
    // The glyphs NurelCode draws in (src/ui/glyph-tiers.js): auto measures the terminal's font, a
    // tier is the user's. Main's avatar is shown in each tier side by side above the list; moving
    // previews a choice, Enter keeps it at once (saved with the theme choice), Esc restores.
    const chooseGlyphs = (after) => {
      const before = glyphs()
      const kept = { value: false }
      void Promise.all(["auto", ...TIERS].map(async (choice) => [choice, await glyphTier(choice)])).then(Object.fromEntries).then((results) => {
        if (lifecycle.disposed) return
        const measured = results.auto.measured
        const font = results.auto.font?.family ?? results.auto.font?.font
        const covers = (tier) => !measured ? "" : tierMissing(measured, tier).length ? ` · ${font ?? "the font"} lacks ${tierMissing(measured, tier).length}` : ` · ${font ?? "the font"} covers it`
        const sample = { pack: roleAvatar({ main: true }, cast()), activity: "thinking", color: "primary", icon: "◆" }
        openDialog(() => {
          const ticks = useTick(true)
          const rows = () => TIERS.map((tier) => ({ ...sample, title: tier, design: theme() ? fitDesign(theme().design, results[tier]) : undefined }))
          return <box flexDirection="column">
            <TeamPreview rt={rt} design={design} tick={ticks} team={rows} />
            <rt.dialog.Select title="Glyphs" current={before?.override ?? "auto"}
              options={[{ title: "auto", value: "auto", description: `Measure the terminal's font: ${results.auto.tier}${font ? ` for ${font}` : ""}` },
                ...TIERS.map((tier) => ({ title: tier, value: tier, description: `${TIER_LABELS[tier]}${covers(tier)}` }))]}
              onMove={(option) => setGlyphs(results[option.value])}
              onSelect={(option) => {
                kept.value = true
                setGlyphs(results[option.value])
                if (theme()) void writeThemeChoice(nurelFolders().config, { glyphs: option.value, current: applying.owner ? preferredLook() : theme().name })
                  .catch((error) => notify("Glyphs", `Not saved: ${error.message}`, "error"))
                rt.dialog.close()
              }} />
          </box>
        },
        () => {
          if (!kept.value && before) setGlyphs(before)
          if (after) setTimeout(after, 0)
        })
      }).catch((error) => {
        notify("Glyphs", `The terminal's font could not be measured: ${error.message}`, "error")
        if (after) setTimeout(after, 0)
      })
    }
    // Who wears which avatar (src/ui/avatar-picker-model.js). A choice shows at once and is saved in
    // turn, an agent's or a role's in the registry's appearance and a member's in its council entry;
    // chosenAvatars holds those still being saved. after runs once the picker closes.
    const [chosenAvatars, setChosenAvatars] = createSignal(new Map())
    const avatarTeam = () => avatarTargets({ looks: looks(), specialists: missionView().current.specialists, council: councilList(), avatars: avatarFiles(), chosen: chosenAvatars(), cast: cast() })
    const avatarSaves = { last: Promise.resolve() }
    const settleAvatar = (key, choice) => setChosenAvatars((chosen) => chosen.get(key) === choice ? new Map([...chosen].filter(([item]) => item !== key)) : chosen)
    const chooseAvatar = (row, choice) => {
      setChosenAvatars((chosen) => new Map(chosen).set(row.key, choice))
      avatarSaves.last = avatarSaves.last.then(() => row.kind === "council"
        ? setCouncilMember(filename, workspace, row.name, { avatar: choice ?? null }).then(() => refreshCouncil(true))
        : setAgentLook(filename, workspace, row.key, { avatar: choice }).then((updated) => { if (!lifecycle.disposed) setLooks(updated.appearance ?? {}) }))
        .then(() => settleAvatar(row.key, choice), (error) => { settleAvatar(row.key, choice); notify("Avatars", error.message, "error") })
    }
    const chooseAvatars = (after) => {
      if (!filename) return notify("Avatars", "Avatars are saved in the team's registry, and this session has none", "warning")
      // The council's rows come from its records, which are read only while a view shows them:
      // opened straight from /avatars, the picker would list no council member until a later read.
      void refreshCouncil(true)
      openDialog(() => {
        const ticks = useTick(true)
        return <AvatarPicker rt={rt} design={design} tick={ticks} targets={avatarTeam} onChoose={chooseAvatar} />
      }, () => { if (after) setTimeout(after, 0) })
    }
    // The welcome (src/ui/welcome.jsx): the team, then a theme, then after (the model server, on a
    // launch without one). Leaving it, either way, remembers it on this machine; Esc skips to after.
    // What follows opens once the dialog that closes has finished closing.
    const openWelcome = (after) => {
      const stage = { next: false }
      openDialog(() => {
        const ticks = useTick(true)
        return <Welcome rt={rt} design={design} tick={ticks} next={after ? "Next, pick a theme, then the model server they run on." : "Next, pick a theme."}
          onContinue={() => { if (stage.next) return; stage.next = true; setTimeout(() => chooseTheme(after), 0) }} />
      }, () => {
        rt.prefs.set("nurel.welcome", true)
        if (!stage.next && after) setTimeout(after, 0)
      })
    }
    // Mission control, the Workflow view, the council screen, Bridge, Changes, /services, /screens,
    // /plugins and an agent's live view each take the whole screen, one at a time: the one opened takes
    // it from the one on it (src/ui/screens-model.js). Taking it, a view closes any dialog, the last
    // view's note goes, the Files panel stays open under it (an open file keeps its edits), docked and
    // leaving the keys to it, and the view reads at once what it shows (screenReads), then follows it.
    const screenReads = {
      workflow: () => { void teamObserver?.refresh(); void refreshCouncil(true) },
      bridge: () => { void refreshBridge() },
      services: () => services.refresh(),
      plugins: () => plugins.refresh(),
    }
    const takeScreen = (next) => {
      rt.dialog.close()
      setScreenNote(undefined)
      stepFiles("leave")
      setRouter(next)
      screenReads[next.screen.name]?.()
    }
    const openScreen = (next) => takeScreen(showScreen(router(), next))
    // Esc: back to the view below as if opened again, or to the chat once none waits below, and while
    // the chat waits for the user's answer, as the views' banner says then.
    const closeScreen = () => {
      const back = missionWaiting(missionView().current) ? CHAT : backScreen(router())
      if (!back.screen) return setRouter(back)
      takeScreen(back)
    }
    const leaveScreens = () => setRouter(CHAT)
    const openMission = () => openScreen({ name: "mission" })
    const openWorkflow = () => openScreen({ name: "workflow" })
    const openCouncil = () => openScreen({ name: "council" })
    // Opening the Files panel moves the keys back into it, and the screen goes.
    const openFiles = () => { rt.dialog.close(); setScreenNote(undefined); leaveScreens(); raiseDock("files"); setDock("files"); setFilesMounted(true); stepFiles("open") }
    const openBridge = () => openScreen({ name: "bridge" })
    const openChanges = () => openScreen({ name: "changes" })
    const openServices = () => openScreen({ name: "services" })
    // From a task (its details or its Workflow row) /screens selects its newest shot first.
    const openScreens = (focus) => {
      setScreensFocus(typeof focus === "string" ? focus : undefined)
      openScreen({ name: "screens" })
    }
    const openPlugins = () => openScreen({ name: "plugins" })
    // Esc from an agent's live view opened in Mission control returns there with the watched card selected.
    const openWatch = (id) => {
      if (showing("mission")) missionMemory.selected = id
      openScreen({ name: "watch", id })
    }
    // Ctrl+X O by default (Ctrl+X M is the model list), Ctrl+X D for the Workflow view (the runtime
    // leaves D free; W is the /btw panel's), Ctrl+X K for the council, Ctrl+X F for files, Ctrl+X W
    // for the /btw panel and Ctrl+X P for an earlier session's tasks; plugin options can rebind them.
    const keys = rt.keys({ "nurel.mission": "<leader>o", "nurel.workflow": "<leader>d", "nurel.council": "<leader>k", "nurel.files": "<leader>f", "nurel.btw": "<leader>w", "nurel.earlier": "<leader>p", "nurel.terminal": "<leader>j", "nurel.resume": "<leader>i", "nurel.send_now": "<leader>return", "nurel.cancel_queued": "none", "nurel.edit_queued": "none" })
    // Overlays drawn from the app slot (Mission control, the council screen, the /btw panel) keep
    // the chat and its unsent draft mounted (the route variant lost the draft in the Step 0
    // comparison). The chat prompt submits Enter through a global command that only checks
    // whether the prompt is focused, and it refocuses itself whenever a dialog closes. So an
    // overlay holds focus on its own box while open (a dialog keeps its own), and gives it back
    // on close unless a permission or question is waiting, which takes the keys itself.
    // Opened from the command palette, the focused input at mount is the palette's, which closes;
    // the chat prompt then refocuses itself, and that is the editor to give focus back to. One
    // overlay replacing another must not hand focus back to the other's box, which is going away.
    // An overlay can move its hold to a text area of its own (the Files editor), which is then
    // neither the editor to give focus back to nor one to take focus from.
    const focus = { editor: undefined, boxes: new Set(), changed: undefined }
    const rememberEditor = (current) => {
      if (!rt.input.isEditor(current) || focus.boxes.has(current) || rt.dialog.depth() > 0 || focus.editor === current) return
      focus.editor = current
      focus.changed?.()
    }
    // Ctrl+X blurs the prompt before its command runs. Remember the prompt
    // for paste and focus restoration separately from who has the keys now.
    // A shortcut can blur and restore the very same editor.
    const [focusedEditor, setFocusedEditor] = createSignal()
    const [terminalVisible, setTerminalVisible] = createSignal(true)
    const noteEditor = () => {
      const editor = rt.input.focused()
      rememberEditor(editor)
      setFocusedEditor(editor)
    }
    rt.lifecycle.onDispose(rt.input.prepend({ key() {
      // Some terminals lose focus-in while a settings window closes. A
      // delivered key proves this terminal is receiving input again.
      setTerminalVisible(true)
      noteEditor()
    } }))
    // A view marks its own editors in its ref; observe focus after that synchronous mount finishes.
    rt.lifecycle.onDispose(rt.input.onFocus(() => queueMicrotask(() => { if (!lifecycle.disposed) noteEditor() })))
    noteEditor()
    // The chat prompt names the model main's next message runs on (src/ui/prompt-model.js): once a
    // message records a model other than the one the prompt took, the session view opens again. It
    // waits while a draft, a dialog or a view of NurelCode's is open, which reopening would disturb.
    const prompt = { taken: {}, retry: undefined }
    const followPrompt = () => {
      clearTimeout(prompt.retry)
      const seen = rt.route.promptSeen()
      const sessionID = seen.sessionID
      untrack(() => {
        const next = promptModel(prompt.taken, seen)
        if (!next.reopen) return void (prompt.taken = next.taken)
        const draft = rt.input.isEditor(focus.editor) ? rt.input.draftOf(focus.editor) : { text: "", held: false }
        if (lifecycle.disposed) return
        if (draft.text.trim() || draft.held || rt.dialog.depth() > 0 || focus.boxes.size) return void (prompt.retry = setTimeout(followPrompt, 500))
        rt.route.reopen(sessionID)
      })
    }
    createEffect(followPrompt)
    rt.lifecycle.onDispose(() => clearTimeout(prompt.retry))
    // A paste goes to whatever holds focus, and a box holding the keys has no text of its own, so a
    // paste reaching one (an image's path, or the empty paste of a clipboard image) goes to the chat
    // prompt, which takes it as it would focused, as the runtime's Ctrl+V does: never lost. Files
    // dragged in from the Mac are fetched from it first (attachMacFiles).
    const pasteToChat = (event) => {
      if (!rt.input.isEditor(focus.editor)) return
      const text = macOffers("file.read") ? new TextDecoder().decode(event.bytes) : ""
      const files = text ? macPaths(text) : undefined
      if (!files) return rt.input.paste(focus.editor, event)
      event.preventDefault()
      void attachMacFiles(focus.editor, files, text)
    }
    // yielding(): while true the overlay leaves focus where it is (the docked terminal beside a view holds it).
    // A hold asked for just before the overlay let go must not take focus back: a press on the chat
    // prompt focuses it, then the press gives the chat the keys, all before the hold runs.
    const holdFocus = (yielding) => {
      const holder = { box: undefined, holding: true, stopPaste: undefined }
      const mounted = rt.input.focused()
      rememberEditor(mounted)
      const hold = () => queueMicrotask(() => {
        if (holder.holding && holder.box && !holder.box.isDestroyed && rt.dialog.depth() === 0 && rt.input.focused() !== holder.box && !yielding?.()) holder.box.focus()
      })
      const steal = (next) => {
        if (next && focus.boxes.has(next)) return
        rememberEditor(next)
        hold()
      }
      const stopStealing = rt.input.onFocus(steal)
      hold()
      onCleanup(() => {
        holder.holding = false
        stopStealing()
        holder.stopPaste?.()
        focus.boxes.delete(holder.box)
        holder.box?.blur()
        if (focus.editor && !focus.editor.isDestroyed && rt.dialog.depth() === 0 && !missionWaiting(missionView().current)) focus.editor.focus()
      })
      return (element) => {
        focus.boxes.delete(holder.box)
        holder.box = element
        focus.boxes.add(element)
        rt.clipboard.watch(element)
        // The Files editor holds focus on its own text area, which takes its pastes itself. The view's
        // paste layer goes with it.
        holder.stopPaste?.()
        holder.stopPaste = element && !rt.input.isEditor(element) ? rt.input.catchPaste(element, pasteToChat, () => rt.input.isEditor(focus.editor) ? focus.editor : undefined) : undefined
        hold()
      }
    }
    // A full-screen view (Mission control, the Workflow view, /services, /screens) leaves the docked
    // terminal its room, as the chat does, so Ctrl+X J opens a shell beside it and the view reflows;
    // while the terminal holds the keys the view takes none, and a click on the view (or Ctrl+X J,
    // Ctrl+X Esc in the terminal) gives them back to it.
    const viewActive = () => !termDock().focused
    function ViewBox(props) {
      const ref = holdFocus(() => termDock().focused)
      const dimensions = useHomeDimensions(dockReserve)
      return <box ref={ref} focusable position="absolute" left={dockReserve().left} top={0} width={Math.max(1, dimensions().width)} height={Math.max(1, dimensions().height)} zIndex={100}
        onMouseUp={() => { if (termDock().focused) leaveTerminal() }}>
        {props.children(dimensions)}
      </box>
    }
    function MissionOverlay() {
      const ticks = useTick()
      return <ViewBox>{(dimensions) => <Mission rt={rt} design={design} tick={ticks} animating={animating} dimensions={dimensions} active={viewActive}
          agents={() => [...missionView().agents, ...councilMembers()]} team={() => ({ ...teamView(), observedAt: teamRead.observedAt })} events={commsEvents} links={commsLinks} providers={providerList}
          tasks={() => missionTasks(teamView().tasks, looks())} log={() => missionLog({ events: commsEvents(), looks: looks(), providers: providerList(), tasks: teamView().tasks, gate: teamView().gate, production: teamView().production })}
          header={() => missionHeader({ title: sessionTitle(), goal: goalHeader(), agents: [...missionView().agents, ...councilMembers()], requestCap: teamView().requestCap })} waiting={() => missionWaiting(missionView().current)}
          paused={() => [pauseHeadline(teamView().pause), requestCapBanner(teamView().requestCap)].filter(Boolean).join(" · ") || undefined}
          onOpen={(id) => id.startsWith("council:") ? openCouncilMember(id) : openAgentById(id)}
          onAction={agentAction} onBack={closeScreen} onAnswer={leaveScreens}
          onManage={() => { manageAgents().catch((error) => notify("Agents", error.message, "error")) }} note={screenNote}
          onTheme={chooseTheme} onHelp={showKeys} onMessage={showMessage} onTask={showTask} onFiles={openFiles} onHeld={chooseEarlier} memory={missionMemory}
          onServices={openServices} services={services.summary} onProduction={openProduction} production={() => (teamView().production?.pending ?? []).length}
          keys={missingKeys} onProviders={manageProviders} onSetKey={chooseKey} onFinish={() => { chooseFinish().catch((error) => rt.dialog.toast({ title: "Finish level", message: error.message, variant: "error" })) }} />}</ViewBox>
    }
    function WorkflowOverlay() {
      const [mailBodies, setMailBodies] = createSignal({})
      const readMailBodies = threadMail(councilStore, setMailBodies)
      onCleanup(() => { void readMailBodies() })
      return <ViewBox>{(dimensions) => <Workflow rt={rt} design={design} team={teamView} dimensions={dimensions} active={viewActive} rows={teamRows} council={workflowCouncil} providers={providerList} main={() => missionView().current.main.id}
          look={workflowLook} bodies={mailBodies} onRead={readMailBodies} header={() => ({ session: sessionTitle() })} waiting={() => missionWaiting(missionView().current)}
          note={screenNote} memory={workflowMemory} onBack={closeScreen} onAnswer={leaveScreens}
          onTask={showTask} onAgent={openAgentById} onWatch={openWatch} onGate={() => teamView().gate && showInformation(teamView().gate.title, teamView().gate.body)}
          shots={shotsByTask} onScreens={openScreens}
          onTheme={chooseTheme} onHelp={showWorkflowKeys} onFiles={openFiles} onManage={() => { manageAgents().catch((error) => notify("Agents", error.message, "error")) }} />}</ViewBox>
    }
    // The council: members live in the shared registry, consultations and objections in the team
    // records. They are read every 2 s while the council screen is open and every 5 s while only
    // Mission control or the sidebar shows them. Reading never creates team records; only the
    // user asking a question does.
    const [councilPick, setCouncilPick] = createSignal()
    const [councilUrgency, setCouncilUrgency] = createSignal("normal")
    const council = { busy: false, at: 0, last: "", store: undefined }
    const councilStore = async () => {
      if (council.store || !workspace) return council.store
      const missing = await access(path.join(workspace, ".nurel", "team", "manifest.json")).then(() => false, (error) => { if (error.code === "ENOENT") return true; throw error })
      if (!missing) council.store = await teamStore(workspace, { initialize: false })
      return council.store
    }
    // The main session on screen is attached: the team's root starts turns (resumes, reminders,
    // reviews, wakes) only for attached sessions, so one nobody opened is never driven in the
    // background. Showing a coder's or reviewer's child session keeps its main session attached.
    // Tasks an earlier main session holds get a sidebar notice, a toast once and a dialog (from the
    // notice, a held card or the key): switch to that session, take them over here, or leave them.
    const [mainShown, setMainShown] = createSignal()
    // The record also says while the chat holds an unsent draft: a turn cut off while main thought is
    // then left for the user's message (src/cut-off-plugin.js). Editor content changes publish a
    // transition immediately; the poll retries failed writes or editors without content events.
    const draft = { editor: undefined, stop: undefined }
    const forgetSpokenDraft = () => {
      draft.voice?.audio.close?.()
      draft.voice = undefined
    }
    const drafting = () => Boolean(focus.editor && !focus.editor.isDestroyed && focus.editor.plainText?.trim())
    const attachment = attachmentPublisher({ current: () => rt.route.sessionID(), main: mainOf,
      store: councilStore, draft: drafting, shown: setMainShown })
    const publishAttached = attachment.refresh
    // What this UI has on screen, kept for the attach of the same nurelcode remote run after a dropped
    // connection (options.screen, from src/host.js attachHost): the session, or none, and the chat's
    // unsent draft, so that attach reopens exactly them. A draft it brings back (options.draft) goes
    // into the chat prompt the first time that takes the keys while empty, and is what is kept until then.
    const onScreen = { carried: options?.draft, timer: undefined, kept: undefined, session: undefined }
    const keepScreen = () => {
      if (!options?.screen || lifecycle.disposed) return
      clearTimeout(onScreen.timer)
      onScreen.timer = setTimeout(() => {
        const editor = focus.editor && !focus.editor.isDestroyed ? focus.editor : undefined
        const held = onScreen.carried ?? (editor ? rt.input.draftOf(editor) : { text: "", held: false })
        const shown = rt.route.sessionID()
        const session = resumeID(shown)
        if (shown && (!session || !parents.has(shown) && !rt.sessions.loaded(shown))) return
        if (shown !== session && !onScreen.carried && onScreen.kept && onScreen.session === session) return
        const restore = shown === session || onScreen.carried ? held : { text: "", held: false }
        const text = JSON.stringify({ v: 1, session: session ?? null, draft: restore.text, held: restore.held })
        if (lifecycle.disposed || text === onScreen.kept) return
        onScreen.session = session
        onScreen.kept = text
        void writeFile(`${options.screen}.tmp`, text, { mode: 0o600 }).then(() => rename(`${options.screen}.tmp`, options.screen)).catch(() => { onScreen.kept = undefined })
      }, 300)
    }
    const bringBack = (editor) => {
      if (!onScreen.carried || !editor || editor.isDestroyed) return
      // Something typed here first is the newer draft.
      if (!editor.plainText) {
        rt.input.setDraft(editor, onScreen.carried.text)
        rt.dialog.toast({ title: "NurelCode", variant: "info", duration: 10000, message: onScreen.carried.held
          ? "Your unsent message is back after the reconnect. What was pasted into it shows as its placeholder: paste that again." : "Your unsent message is back after the reconnect." })
      }
      onScreen.carried = undefined
      keepScreen()
    }
    const [promptEditor, setPromptEditor] = createSignal()
    const watchDraft = () => {
      if (draft.editor === focus.editor) return
      draft.stop?.()
      forgetSpokenDraft()
      draft.editor = focus.editor
      setPromptEditor(focus.editor)
      draft.stop = rt.input.onEditorChange(focus.editor, () => {
        if (!drafting()) forgetSpokenDraft()
        void attachment.changed()
        keepScreen()
      })
      void attachment.changed()
      bringBack(focus.editor)
    }
    focus.changed = watchDraft
    watchDraft()
    createEffect(() => {
      if (rt.route.sessionID() !== draft.voice?.owner) forgetSpokenDraft()
      untrack(() => { setMainShown(undefined); void publishAttached(); keepScreen() })
    })
    {
      const beat = setInterval(() => { void publishAttached() }, HEARTBEAT_MS)
      const typed = setInterval(() => { void attachment.changed(); keepScreen() }, 1000)
      rt.lifecycle.onDispose(() => {
        clearTimeout(onScreen.timer)
        clearInterval(beat)
        clearInterval(typed)
        draft.stop?.()
        focus.changed = undefined
        return attachment.dispose()
      })
    }
    createEffect(() => {
      const id = rt.route.sessionID()
      if (!rt.sessions.parent(id)) return
      rt.dialog.toast({ title: "Agent view", message: "Ctrl+P → Return to main chat. Esc goes back when this agent is idle.", variant: "info", duration: 7000 })
    })
    const backToMain = () => {
      const id = rt.route.sessionID()
      const main = resumeID(id)
      if (!main || main === id) return false
      if (rt.dialog.depth()) rt.dialog.close()
      rt.route.openSession(main)
      return true
    }
    // Consume a burst of Esc from the read-only view before it can interrupt
    // a working parent. A busy child keeps the runtime's interrupt gesture.
    const returning = { until: 0, parent: undefined }
    rt.lifecycle.onDispose(rt.input.childBack(() => {
      if (screen() || focus.boxes.size || termDock().focused || askHold.asking() || btw()?.focused) return false
      const id = rt.route.sessionID()
      if (!id) return false
      if (id === returning.parent && performance.now() < returning.until) return true
      if (!rt.sessions.parent(id) || sessionState(id) !== "idle") return false
      returning.parent = resumeID(id)
      returning.until = performance.now() + 500
      return backToMain()
    }))
    const holders = createMemo(() => earlierHolders(teamView(), mainShown()))
    const holderInfo = (holder) => rt.sessions.info(holder.sessionID)
      .then((info) => ({ title: info.title, updated: info.updatedAt }), () => ({}))
    const toasted = new Set()
    createEffect(() => {
      for (const holder of holders()) {
        const key = `${mainShown()}\u0000${holder.sessionID}`
        if (toasted.has(key)) continue
        toasted.add(key)
        void holderInfo(holder).then((info) => {
          if (!lifecycle.disposed) rt.dialog.toast({ title: "Earlier session", message: `${earlierSummary(holder, info)} ${keys.print("nurel.earlier")}, the sidebar notice or a held card lets you choose.`, variant: "info", duration: 10000 })
        })
      }
    })
    const takeOverHere = async (holder) => {
      const store = await councilStore().catch(() => undefined)
      const to = mainShown()
      if (!store || !to) return rt.dialog.toast({ title: "Earlier session", message: "Open a main session to take tasks over into it.", variant: "warning" })
      const id = await requestTakeover(store, { from: holder.sessionID, to })
      rt.dialog.toast({ title: "Earlier session", message: "Taking its tasks over…", variant: "info" })
      // The root answers in the request record: at once when it sees the request, else at its next sweep.
      const deadline = Date.now() + 30000
      while (!lifecycle.disposed && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 500))
        const answer = await readTakeover(store, id).catch(() => undefined)
        if (answer?.status !== "done") continue
        void teamObserver?.refresh()
        return rt.dialog.toast(takeoverToast(answer))
      }
      if (!lifecycle.disposed) rt.dialog.toast({ title: "Earlier session", message: "NurelCode has not answered the takeover yet; the sidebar shows the tasks once it has.", variant: "warning" })
    }
    const chooseEarlier = async (holderID) => {
      const list = holders()
      if (!holderID && list.length > 1) {
        const infos = await Promise.all(list.map(holderInfo))
        return openDialog(() => <rt.dialog.Select title="Earlier main sessions holding tasks"
          options={list.map((holder, index) => ({ title: earlierSummary(holder, infos[index]), value: holder.sessionID }))}
          // The next dialog opens after this key is handled, so the same Enter cannot choose in it too.
          onSelect={(option) => setTimeout(() => { void chooseEarlier(option.value) }, 0)} />)
      }
      const holder = list.find((item) => item.sessionID === (holderID ?? list[0]?.sessionID))
      if (!holder) return rt.dialog.toast({ title: "Earlier session", message: "No earlier main session holds tasks now.", variant: "info" })
      const info = await holderInfo(holder)
      openDialog(() => <rt.dialog.Select title={earlierSummary(holder, info)} options={[
        { title: "Switch to it", value: "switch", description: "Show that session here; its paused tasks resume" },
        { title: "Take them over here", value: "take", description: "Free its interrupted tasks' coders and manage the rest from this session; work stays on its branches" },
        { title: "Leave paused", value: "leave", description: "Nothing runs them until you open that session" },
      ]} onSelect={(option) => {
        rt.dialog.close()
        if (option.value === "switch") rt.route.openSession(holder.sessionID)
        if (option.value === "take") void takeOverHere(holder)
      }} />)
    }
    const refreshCouncil = (force = false) => {
      const shown = showing("council") || showing("mission") || showing("workflow") || sidebarShown() > 0 || homeShown() > 0
      // Between consultations the records change rarely: the sidebar's objections are read every 10 s.
      const every = activeConsultation(councilData().consultations) ? 5000 : 10000
      if (!filename || council.busy || lifecycle.disposed || (!force && (!shown || (!showing("council") && Date.now() - council.at < every)))) return Promise.resolve()
      council.busy = true
      council.at = Date.now()
      const problems = []
      const noted = (label, fallback) => (error) => { problems.push(`${label}: ${error.message}`); return fallback }
      return Promise.all([agentAdmin(filename, workspace).catch(noted("Registry", {})), councilStore().catch(noted("Team records", undefined))]).then(async ([admin, store]) => {
        const [consultations, objections] = store ? await Promise.all([listConsultations(store).catch(noted("Consultations", [])),
          listObjections(store, { listed: true }).catch(noted("Objections", []))]) : [[], []]
        // The Workflow view's conversations show the board the council screen would open on.
        const shownID = showing("council") ? currentConsultation(consultations, councilPick())?.id : showing("workflow") ? currentConsultation(consultations)?.id : undefined
        const posts = store && shownID ? (await listPosts(store, shownID).catch(noted("Board", []))).filter(Boolean) : []
        // The turns of each consultation a card shows that still runs, which say what each member
        // does and what the board waits for, or that has a fork seated, whose own messages are the
        // replies to its turns (src/ui/council-model.js). Their texts stay unread.
        const seated = new Set(councilCards({ rows: admin.council ?? [], consultations }).map((card) => card.consultation))
        const read = consultations.filter((item) => seated.has(item.id) && (!ENDED_PHASES.includes(item.phase) || item.members.some((member) => member.start === "fork" && member.sessionID && !member.removed)))
        const turns = store ? Object.fromEntries(await Promise.all(read.map(async (item) => [item.id, (await listTurns(store, item.id).catch(() => [])).filter(Boolean)
          .map((turn) => ({ n: turn.n, member: turn.member, kind: turn.kind, reminder: turn.reminder, messageID: turn.messageID, status: turn.status, error: turn.error,
            dispatchedAt: turn.dispatchedAt, createdAt: turn.createdAt, reason: turn.reason }))]))) : {}
        const next = { rows: admin.council ?? [], settings: admin.councilSettings ?? {}, models: admin.modelsByKind?.agent ?? [],
          consultations, turns, posts, postsFor: shownID ?? null, objections, error: problems.join(" · ") }
        const text = JSON.stringify(next)
        if (lifecycle.disposed || text === council.last) return
        council.last = text
        setCouncilData(next)
      }).finally(() => { council.busy = false })
    }
    {
      const timer = setInterval(() => { void refreshCouncil() }, 2000)
      rt.lifecycle.onDispose(() => clearInterval(timer))
    }
    createEffect(() => {
      if (!showing("council")) return
      councilPick()
      untrack(() => void refreshCouncil(true))
    })
    // Toasts draw under the full-screen views and the docked Files and /btw panels, so those show
    // the latest message themselves and no toast is raised behind them. A panel open but hidden
    // for want of room shows none, so the toast is raised then (panelShowsNote).
    const [screenNote, setScreenNote] = createSignal()
    const noteTimer = { id: undefined }
    rt.lifecycle.onDispose(() => clearTimeout(noteTimer.id))
    const notify = (title, message, variant, duration = 8000) => {
      const btwShown = btw() && (dock() === "btw" || !filesPanel().open) ? { focused: btw().focused === true && !askHold.asking() } : undefined
      if (!covered() && !panelShowsNote(dockShapes(), btwShown, dockScreen().width)) rt.dialog.toast({ title, message, variant, duration })
      setScreenNote({ text: message, variant })
      clearTimeout(noteTimer.id)
      noteTimer.id = setTimeout(() => { if (!lifecycle.disposed) setScreenNote(undefined) }, duration)
    }
    if (filesMemory.recovered) setTimeout((kept) => { if (!lifecycle.disposed && filesMemory.recovered === kept) notify("Files", `Your unsaved edits to ${kept.path} were kept from the last run: open Files to get them back`, "warning") }, 1000, filesMemory.recovered)
    // Reconcile the displayed turn without restarting the host, including
    // when other sessions in the same workspace are still running.
    const stale = { watched: {}, checking: false }
    const staleTimer = setInterval(() => {
      if (lifecycle.disposed || stale.checking) return
      const sessionID = rt.route.sessionID()
      const shown = sessionID ? rt.sessions.state(sessionID) : "idle"
      const last = ["busy", "retry"].includes(shown) ? rt.sessions.recent(sessionID, 1)[0] : undefined
      const step = staleStep({ watched: stale.watched, sessionID, shown, signature: turnSignature(last),
        completed: last?.info.role === "assistant" && last.info.time?.completed && last.info.finish !== "tool-calls", now: Date.now() })
      stale.watched = step.watched
      if (!step.ask) return
      stale.checking = true
      void rt.sessions.refreshState(sessionID).catch(() => {}).finally(() => { stale.checking = false })
    }, 2000)
    rt.lifecycle.onDispose(() => clearInterval(staleTimer))
    // Main's interrupted turn (src/status.js interruptedTurn): a host restart, a quit or a crash
    // stopped it, and main waits idle. It is told once where the user looks (a toast), and stays in
    // the line beside the chat prompt, the sidebar and main's Mission control card until a message
    // goes; Ctrl+X I, a click on any of them or its card's i resumes it. With nurel.resume_main
    // "auto" (the palette's Resume interrupted turns automatically) it resumes as it is found. A stop
    // this UI saw the server outlive was the user's own, remembered in nurel.stopped (stopsSeen).
    const interrupted = () => routeStatus().main.interrupted
    const resumeKey = () => keys.print("nurel.resume") || "the palette"
    // Queued message controls (src/send-now.js): shared per-session serialization across UIs.
    const lockDir = queuedLockDir()
    const promptSnapshot = (expectedSession) => {
      const sameSession = rt.route.sessionID() === expectedSession
      const focusedElement = rt.input.focused()
      const chatReady = rt.dialog.depth() === 0 && !focus.boxes.size
      const editor = rt.input.isEditor(focus.editor) ? focus.editor
        : (chatReady && rt.input.isEditor(focusedElement) && !focus.boxes.has(focusedElement) ? focusedElement : undefined)
      const focused = Boolean(editor) && chatReady && (!focusedElement || focusedElement === editor || !focus.boxes.has(focusedElement))
      return { ok: Boolean(editor), sameSession, focused, draft: editor ? rt.input.draftOf(editor) : { text: "", held: false }, editor }
    }
    const sendNowKey = () => keys.print("nurel.send_now")
    const queuedHint = (sessionID) => sessionID ? waitingHint(rt.sessions.waiting(sessionID), ["busy", "retry"].includes(sessionState(sessionID)), sendNowKey()) : undefined
    const sendQueued = () => {
      const sessionID = rt.route.sessionID()
      if (!sessionID) return notify("Send now", "Open a chat first: Send now sends the messages waiting in it.", "info")
      return sendNow({ sessionID, lockDir, state: (id) => rt.sessions.state(id), waiting: (id) => rt.sessions.waiting(id), stop: (id) => rt.sessions.stop(id), resend: (id, messageID) => rt.sessions.resend(id, messageID) })
        .then((result) => result.sent
          ? notify("Send now", result.sent === 1 ? "Your message goes now." : `Your ${result.sent} waiting messages go now.`, "success", 4000)
          : notify("Send now", `Nothing to send: ${result.why}.`, "info"), (error) => notify("Send now", `Could not send it now: ${error?.message ?? error}`, "error"))
    }
    const cancelRetry = createResumeRetry({
      say: (sessionID, text) => rt.sessions.say(sessionID, { ...leadOf(sessionID), text }),
      markSeen: (messageID) => rt.prefs.set("nurel.stopped", [...stopsSeen().filter((id) => id !== messageID), messageID].slice(-20)),
      recent: (sessionID) => interruptedTurn(rt.sessions.recent(sessionID, 6)),
      canRetry: (sessionID, turn) => {
        if (rt.sessions.state(sessionID) !== "idle") return false
        const lastAssistant = rt.sessions.recent(sessionID, 6).findLast((item) => item.info?.role === "assistant")
        return !turn.messageID || lastAssistant?.info?.id === turn.messageID
      },
    })
    const cancelWaiting = () => {
      const sessionID = rt.route.sessionID()
      if (!sessionID) return notify("Cancel queued message", "Open a chat first: Cancel takes back the newest queued message in it.", "info")
      return cancelQueued({ sessionID, lockDir, state: (id) => rt.sessions.state(id), waiting: (id) => rt.sessions.waiting(id),
        inspect: (id, messageID) => rt.sessions.inspect(id, messageID), stop: (id) => rt.sessions.stop(id),
        remove: (id, messageID) => rt.sessions.remove(id, messageID), resume: (id) => cancelRetry.resumeAfterCancel(id) })
        .then((result) => {
          if (result.cancelled && result.stopped && result.resumed) return notify("Cancel queued message", "Queued message cancelled. Main's current step was stopped and restarted.", "success", 5000)
          if (result.cancelled && result.stopped) return notify("Cancel queued message", `Queued message cancelled, but main could not be restarted: ${result.resumeError}. ${resumeKey()} tries again.`, "warning", 12000)
          if (result.cancelled) return notify("Cancel queued message", "Queued message cancelled.", "success", 4000)
          if (result.gone && result.stopped && result.resumed) return notify("Cancel queued message", "That message is no longer queued (main may already have read it). Main's current step was stopped and restarted.", "info", 6000)
          if (result.gone && result.stopped) return notify("Cancel queued message", `That message is no longer queued (main may already have read it), and main could not be restarted: ${result.resumeError}. ${resumeKey()} tries again.`, "warning", 12000)
          return notify("Cancel queued message", `Nothing cancelled: ${result.why}.`, "info")
        }, (error) => notify("Cancel queued message", `Could not cancel it: ${error?.message ?? error}`, "error"))
    }
    const placePromptDraft = (editorRef, text) => {
      if (!editorRef.current || !rt.input.isEditor(editorRef.current)) return false
      rt.input.setDraft(editorRef.current, text)
      return rt.input.draftOf(editorRef.current).text === text
    }
    const editWaiting = (sessionID) => {
      if (!sessionID) return notify("Edit queued message", "Open a chat first: Edit moves the newest queued message into the prompt.", "info")
      const editorRef = { current: undefined }
      return editQueued({ sessionID, lockDir,
        state: (id) => rt.sessions.state(id), waiting: (id) => rt.sessions.waiting(id),
        inspect: (id, messageID) => rt.sessions.inspect(id, messageID), stop: (id) => rt.sessions.stop(id),
        remove: (id, messageID) => rt.sessions.remove(id, messageID),
        resume: (id) => cancelRetry.resumeAfterCancel(id),
        prompt: () => { const snapshot = promptSnapshot(sessionID); editorRef.current = snapshot.editor; return snapshot },
        setDraft: (text) => placePromptDraft(editorRef, text) })
        .then((result) => {
          if (result.edited) return notify("Edit queued message", result.stopped ? "Queued message moved back to the prompt. Edit and press Enter to send (main's turn is paused until you send)." : "Queued message moved back to the prompt. Edit and press Enter to send.", "success", 6000)
          if (result.deleteFailed) return notify("Edit queued message", `Your message is in the prompt, but the original could not be confirmed removed (${result.why}) and may still be queued. Use Cancel queued message if it is still the newest queued message of yours.`, "warning", 15000)
          if (result.placementFailed && result.stopped && result.resumed) return notify("Edit queued message", "Could not put the queued message in the prompt; it is still queued. Main's current step was stopped and restarted.", "warning", 10000)
          if (result.placementFailed && result.stopped) return notify("Edit queued message", `Could not put the queued message in the prompt; it is still queued, and main could not be restarted: ${result.resumeError}. ${resumeKey()} tries again.`, "warning", 12000)
          if (result.placementFailed) return notify("Edit queued message", "Could not put the queued message in the prompt; it is still queued.", "warning", 8000)
          if (result.gone && result.stopped && result.resumed) return notify("Edit queued message", "That message is no longer queued (main may already have read it). Main's current step was stopped and restarted.", "info", 6000)
          if (result.gone && result.stopped) return notify("Edit queued message", `That message is no longer queued (main may already have read it), and main could not be restarted: ${result.resumeError}. ${resumeKey()} tries again.`, "warning", 12000)
          if (result.stopped && result.resumed) return notify("Edit queued message", `Cannot edit: ${result.why}. Your message is still queued; main's current step was stopped and restarted.`, "warning", 8000)
          if (result.stopped && result.resumeError) return notify("Edit queued message", `Cannot edit: ${result.why}. Your message is still queued, and main could not be restarted: ${result.resumeError}. ${resumeKey()} tries again.`, "warning", 12000)
          return notify("Edit queued message", `Cannot edit: ${result.why}.`, "info")
        }, (error) => notify("Edit queued message", `Could not edit it: ${error?.message ?? error}`, "error"))
    }
    const resuming = new Set()
    const resumeMain = (turn = interrupted()) => {
      const sessionID = rt.route.sessionID()
      if (!sessionID) return
      const pending = !turn ? cancelRetry.pending(sessionID) : undefined
      if (pending) {
        const key = pending.messageID ?? sessionID
        if (resuming.has(key)) return
        resuming.add(key)
        void cancelRetry.retry(sessionID)
          ?.then(() => { resuming.delete(key); notify("Main resumed", `Main picks up its turn interrupted at ${pending.clock}.`, "success", 5000) }, (error) => {
            resuming.delete(key)
            notify("Resume", `Main's turn was not resumed: ${error?.message ?? error}. ${resumeKey()} tries again.`, "error")
          })
        return
      }
      if (!turn || resuming.has(turn.messageID)) return
      resuming.add(turn.messageID)
      void rt.sessions.say(sessionID, { ...leadOf(sessionID), text: `Your last turn was interrupted at ${turn.clock} (${turn.why}) before it finished. Pick up where you left off.` })
        .then(() => { cancelRetry.clear(sessionID); notify("Main resumed", `Main picks up its turn interrupted at ${turn.clock}.`, "success", 5000) }, (error) => {
          resuming.delete(turn.messageID)
          notify("Resume", `Main's turn was not resumed: ${error?.message ?? error}. ${resumeKey()} tries again.`, "error")
        })
    }
    const autoResume = () => rt.prefs.get("nurel.resume_main", "ask") === "auto"
    // One place decides (src/status.js interruptionStep), in one effect, so a stop this UI watches
    // happen is held back before anything can tell or resume it: its chat is "stopping" until the
    // server is heard from again a few seconds on (the user's own stop, remembered in nurel.stopped)
    // or not (a quit, a crash or a host's restart took it down, and the turn is told).
    const toldInterrupts = new Set()
    const lastStates = new Map()
    createEffect(() => {
      const sessionID = rt.route.sessionID()
      const turn = interrupted()
      const now = sessionID ? sessionState(sessionID) : undefined
      const before = lastStates.get(sessionID)
      if (sessionID && now !== "unknown") lastStates.set(sessionID, now)
      if (sessionID && ["busy", "retry"].includes(now)) cancelRetry.clear(sessionID)
      const step = interruptionStep({ before, now, turn, told: Boolean(turn && toldInterrupts.has(turn.messageID)), auto: untrack(autoResume) })
      if (step === "watch") return untrack(() => watchStop(sessionID))
      if (!step) return
      toldInterrupts.add(turn.messageID)
      untrack(() => step === "resume" ? resumeMain(turn)
        : notify("Main was interrupted", `Main's last turn was interrupted at ${turn.clock} (${turn.why}): ${resumeKey()} resumes it, or click the notice beside the prompt.`, "warning", 20000))
    })
    const watchStop = (sessionID) => {
      setStopping(sessionID)
      setTimeout(() => {
        if (lifecycle.disposed) return
        const turn = interruptedTurn(rt.sessions.recent(sessionID, 6), new Set(stopsSeen()))
        if (turn?.kind !== "stopped") return void setStopping(undefined)
        void rt.sessions.info(sessionID).then(() => {
          if (!lifecycle.disposed) rt.prefs.set("nurel.stopped", [...stopsSeen().filter((id) => id !== turn.messageID), turn.messageID].slice(-20))
        }, () => {}).finally(() => { if (!lifecycle.disposed) setStopping(undefined) })
      }, 3000)
    }
    // Keys providers report missing (src/ui/key-dialog.jsx): set key is offered in Mission control's
    // PROVIDERS (k, or a click on the provider's line), the sidebar's notice and /key, and each key is
    // told once in a toast. A key saved here or with nurelcode key set changes the key store's
    // version (src/keys.js): every process's requests use it from their next one (currentKey), the
    // launch's checks ask its servers again (src/connector.js watchConnections) and the runtime
    // reloads once nothing runs (src/live-config-plugin.js), no restart. Saved here, this UI probes again.
    const missingKeys = createMemo(() => keyIssues(providerList()))
    const keySaved = (name) => {
      setProbe((value) => ({ ...value, health: Object.fromEntries(Object.entries(value.health).filter(([id]) => providerConfig()[id]?.apiKeyEnv !== name)) }))
      void runProbe()
    }
    // Opened after the key press or click that asked for it is handled, which must not reach the dialog.
    const setKey = (issue) => setTimeout(() => openSetKey({ rt, open: openDialog, notify, saved: keySaved },
      { name: issue.name, label: issue.labels, provider: providerConfig()[issue.ids[0]], machine: keyMachine() }), 0)
    // name: the key a provider's line names; otherwise the only one missing, or a choice of them.
    const chooseKey = (name) => {
      const issues = missingKeys().filter((issue) => !name || issue.name === name)
      if (issues.length === 1) return setKey(issues[0])
      if (!issues.length) return showInformation("Set key", `No provider reports a missing key${keyMachine() ? ` on ${keyMachine()}` : ""}. To replace a saved one, run nurelcode key set NAME in a terminal${keyMachine() ? ` there` : ""}: running NurelCode checks and requests use it from their next one, and agents once nothing runs, with no restart. A key exported in the shell NurelCode started from still wins.`)
      openDialog(() => <rt.dialog.Select title="Set a missing key" options={issues.map((issue) => ({ title: issue.name, value: issue.name, description: `${issue.labels}: ${issue.text}` }))}
        onSelect={(option) => setKey(issues.find((issue) => issue.name === option.value))} />)
    }
    const keysTold = new Set()
    createEffect(() => {
      for (const issue of missingKeys().filter((issue) => !keysTold.has(issue.name))) {
        keysTold.add(issue.name)
        notify("Missing key", `${issue.labels}: ${issue.text}. /key sets it (k in Mission control); no restart needed.`, "warning", 20000)
      }
    })
    // Every copy NurelCode offers (Services, Screens, Files, and any item picked in the Copy panel)
    // goes through copyItem. One that surely reached a clipboard is told in a toast (done(result)
    // words it); one that may not have (tmux's paste buffer, or a clipboard write the terminal may
    // ignore) goes to unsure with copyStatus's words for where it went, so no toast claims a copy
    // that did not happen. copyOut shows that in the Copy panel, with the text. items are
    // { label, text }; copyOut copies the first, and the panel offers every one to copy.
    const showCopy = (title, items, status) => openDialog(() => <CopyDialog title={title} items={items} status={status} />)
    const copyItem = (title, item, done, unsure) => rt.clipboard.copy(item.text).then(
      (result) => result.confirmed ? notify(title, done(result), "success") : unsure(copyStatus(result, process.env)),
      (error) => notify(title, `Could not copy the ${item.label}: ${error.message}`, "error"))
    const copyOut = (title, items, done) => copyItem(title, items[0], done, (status) => showCopy(`${title} · copy`, items, status))
    // The Mac companion (src/companion.js): with nurelcode ssh, or plain ssh after nurelcode companion
    // install, this NurelCode copies to the user's Mac, pastes its clipboard, takes files dragged into
    // macOS Terminal or sent with nurelcode send, and opens pictures, the review gallery and services there. One connection, found again after
    // each reconnect (the sidebar says "Mac connected"); without it each of these does what it does
    // without one, and a call that fails says why in one line and does that too.
    // NurelCode over SSH shows the command that forwards each service to the user's own machine.
    const sshService = process.env.SSH_CONNECTION || process.env.NURELCODE_SSH_HOST ? sshTarget(process.env, userInfo().username) : undefined
    const [mac, setMac] = createSignal()
    const terminalFocus = { focused: false }
    const shortcutApproval = {}
    const link = companionLink({
      onChange: (info) => { if (!lifecycle.disposed) setMac(info) },
      hello: () => ({ pid: process.pid, host: hostname(), user: userInfo().username, project: services.root(), focused: terminalFocus.focused }),
      onRequest: (message) => message.op === "deliver" ? deliverFromMac(message) : Promise.reject(new Error(`${message.op} is not offered here`)),
    })
    rt.clipboard.useMac(link)
    void link.start().catch(() => {})
    rt.lifecycle.onDispose(() => link.close())
    rt.lifecycle.onDispose(rt.input.onTerminalFocus((focused) => {
      terminalFocus.focused = focused
      // The Mac consent dialog takes focus while the SSH shortcut opens.
      if (focused || !shortcutApproval.pending) setTerminalVisible(focused)
      if (!focused) forgetSpokenDraft()
      if (!focused && talk() && !talk().advisor && !["Approve on your Mac", "Allow microphone on your Mac"].includes(talk().phase)) endTalk()
      link.notify("session.focus", { focused })
    }))
    const macOffers = (op) => Boolean(mac()?.ops.includes(op))
    // The chat prompt the Mac's files and clipboard go to: the one holding the keys, else the one a
    // NurelCode view passes its pastes to.
    const chatEditor = () => {
      const focused = rt.input.focused()
      if (rt.input.isEditor(focused) && !focus.boxes.has(focused) && rt.dialog.depth() === 0) return focused
      return rt.input.isEditor(focus.editor) ? focus.editor : undefined
    }
    // One opt-in conversation belongs to one visible Main chat or its /btw panel. The microphone
    // lives on the keyboard side of SSH. Input between turns is discarded.
    const [talk, setTalk] = createSignal()
    const [optionMode, setOptionMode] = createSignal(false)
    const [shortcutHint, setShortcutHint] = createSignal("")
    if (process.platform === "darwin" || sshService) {
      void import("./voice/preferences.js").then(module => module.voicePreferences()).then(preference => {
        if (!lifecycle.disposed) setOptionMode(preference.pushToTalk === "option")
      }).catch(() => {})
    }
    const unreadAdvice = () => (talk()?.advice?.serial ?? 0) > seenAdvice()
    createEffect(() => {
      if (advisorDock.state().open && advisorTab() === "Now") setSeenAdvice(talk()?.advice?.serial ?? 0)
    })
    const reopenAdvisor = () => {
      setAdvisorTab("Now")
      advisorDock.step("open")
    }
    const addBrief = () => {
      const brief = talk()?.advice && meetingBrief(talk().advice)
      if (!brief) return
      if (!appendDictation("Meeting notes for context only. Verify before acting. " + brief))
        return notify("Advisor", "Return to the chat prompt to add the brief.", "warning")
      if (dockShapes().advisor.full) advisorDock.step("hide")
    }
    const endTalk = () => {
      const current = talk()
      if (!current) return
      if (current.advisor) advisorDock.step("hide")
      setTalk(undefined)
      current.stop.abort()
    }
    const interruptTalk = () => {
      const current = talk()
      if (current?.skip) current.skip()
      else endTalk()
    }
    rt.lifecycle.onDispose(endTalk)
    createEffect(() => {
      const current = talk()
      if (!current) return
      if (current.owner && current.owner !== rt.route.sessionID() || current.mac && current.mac !== mac()
        || screen() || !current.advisor && (current.side ? !btw()?.focused : panelHeld()) || asking() || rt.dialog.depth() > 0) endTalk()
    })
    rt.lifecycle.onDispose(rt.input.prepend({ key(event) {
      if (!talk() || event.defaultPrevented || rt.dialog.depth() || screen() || panelHeld() || asking()) return
      if (event.name === "return" && talk().draft && !event.shift && rt.input.focused() === focus.editor) {
        // Stop capture before the submit binding. A late transcript must never
        // spill into the next draft.
        endTalk()
        return
      }
      if (event.name !== "escape") return
      event.preventDefault()
      event.stopPropagation()
      interruptTalk()
    } }))
    const appendDictation = words => {
      const editor = focus.editor
      if (!rt.input.isEditor(editor) || screen() || panelHeld() || rt.dialog.depth() || missionWaiting(missionView().current)) return false
      const draft = rt.input.draftOf(editor)
      const append = (draft.text && !/\s$/.test(draft.text) ? " " : "") + words
      // Direct insertion keeps attachments and never interprets voice as a file paste.
      if (editor.gotoBufferEnd && editor.insertText) {
        editor.gotoBufferEnd()
        editor.insertText(append)
      } else if (!draft.held) rt.input.setDraft(editor, draft.text + append)
      else return false
      return true
    }
    const talkAnswer = (owner, side, receipt) => {
      if (!side) {
        if (["busy", "retry"].includes(rt.sessions.state(owner))) return
        return rt.sessions.voiceAnswer(owner, receipt)
      }
      const entry = btwEntries().find(item => item.request.id === receipt)
      if (!entry || entry.request.owner !== owner) throw new Error("The side conversation changed.")
      if (entry.view.status === "refused") throw new Error(entry.view.label)
      if (entry.view.status === "answered") return btwRecords()[receipt]?.consultation?.result?.answer ?? ""
    }
    const readDraftReply = (source, receipt, side = false) => {
      const stop = new AbortController()
      const signal = stop.signal
      const show = (phase) => {
        if (!signal.aborted) setTalk({ stop, owner: source.owner, side, mac: source.mac, replyOnly: true, phase, skip: () => endTalk() })
      }
      const notice = message => notify("Talk", message, "warning")
      const check = () => {
        signal.throwIfAborted()
        if (lifecycle.disposed || talk() && talk().stop !== stop || rt.route.sessionID() !== source.owner
          || source.mac && source.mac !== mac() || screen() || rt.dialog.depth() || asking() || (side ? !btw()?.focused : panelHeld()))
          throw new Error("Chat changed. Playback cancelled.")
      }
      void source.readVoiceAnswer({ receipt, answer: id => talkAnswer(source.owner, side, id), check, show, notice,
        target: side ? "/btw" : "Main", signal, speech: source.speech, audio: source.audio }).catch(error => {
        if (!signal.aborted && !lifecycle.disposed) notice(error.message || "Playback unavailable. The answer is in chat.")
      }).finally(() => {
        source.audio.close?.()
        if (talk()?.stop === stop) endTalk()
      })
    }
    const sendVoiceDraft = async (source, text) => {
      try {
        const receipt = await rt.sessions.say(source.owner, { text, spoken: true, ...leadOf(source.owner), receipt: true })
        if (draft.voice === source) {
          draft.voice = undefined
          readDraftReply(source, receipt)
        }
        return true
      } catch (error) {
        notify("Talk", error.message || "Could not send your draft.", "error")
        return false
      }
    }
    // Failed recordings never go to disk or to another chat. Keep a bounded
    // retry window even if Connect is unavailable when /voice is opened.
    const recoveries = new Set()
    const clearRecoveries = () => {
      for (const item of recoveries) clearTimeout(item.timer)
      recoveries.clear()
    }
    rt.lifecycle.onDispose(clearRecoveries)
    createEffect(() => {
      rt.route.sessionID()
      clearRecoveries()
    })
    const beginTalk = async (previous, side = false, shortcut, advisor = false) => {
      let manual = false
      if (talk() || rt.route.sessionID() !== previous || lifecycle.disposed) return
      const stop = shortcut?.stop ?? new AbortController()
      const signal = stop.signal
      let draftMode = true
      const remote = macOffers("talk.open") && mac()
      const show = (phase, skip, finish, text, resume) => {
        const caption = text?.replace(/\s+/gu, " ").replace(/\p{C}/gu, "").trim().slice(-320)
        const preview = side ? { caption } : { transcript: caption }
        if (!signal.aborted) setTalk({ stop, phase, skip, finish, resume, side, manual, advisor, draft: !advisor && draftMode, ...preview, owner: rt.route.sessionID(), mac: remote })
      }
      try {
        if (!remote && (sshService || mac())) throw new Error("Update NurelCode on both machines, then reconnect with nurelcode ssh. For a private browser link, use /voice.")
        stopVoice()
        if (shortcut) shortcut.audio.opening(show)
        else show("Connecting")
        const { connectVoice } = await import("./voice-connect.js")
        const { converse, readVoiceAnswer, sendVoiceTurn } = await import("./voice/conversation.js")
        const { voicePreferences, talkRecognition } = await import("./voice/preferences.js")
        const [preference, settings] = await Promise.all([voicePreferences(), loadRegistry(filename, workspace)])
        if (resolveModel(settings, settings.main).provider.kind !== "nurel") throw new Error("Choose a Nurel Connect provider for Main before starting Talk.")
        draftMode = advisor || !preference.autoSend
        manual = !advisor && Boolean(preference.pushToTalk)
        const hold = Boolean(shortcut)
        setOptionMode(preference.pushToTalk === "option")
        if (shortcut && (!manual || preference.pushToTalk !== "option" || draftMode !== shortcut.draft)) return
        const connect = connectVoice(settings, { preference })
        const trial = talkRecognition(preference, advisor)
        const speech = trial ? (await import("./voice/trial.js")).trialVoice(connect, trial) : connect
        if (trial) {
          signal.throwIfAborted()
          signal.addEventListener("abort", speech.close, { once: true })
          await speech.check()
          if (!shortcut) notify("Talk", speech.label, "info")
        }
        const macVoice = !remote && process.platform === "darwin" && preference.macVoice
        const capabilities = trial === "tiny-en" && (draftMode || macVoice) ? {} : await speech.capabilities(signal)
        signal.throwIfAborted()
        if (trial !== "tiny-en" && !capabilities.transcription?.formats.includes("audio/wav"))
          throw new Error("Talk needs Connect transcription. Check /connect or choose local recognition in /voice.")
        if (!draftMode && !macVoice && !capabilities.speech?.voices?.length)
          throw new Error("Auto-send needs a playback voice. Check /connect or use /voice.")
        if (macVoice && !advisor) {
          const { macReply } = await import("./voice/mac.js")
          speech.reply = (text, current) => macReply(macVoice, text, current)
        }
        const owner = previous ?? await rt.sessions.newChat()
        signal.throwIfAborted()
        if (!previous) {
          if (rt.route.sessionID()) return
          rt.route.openSession(owner)
          const timers = await import("node:timers/promises")
          const until = Date.now() + 6000
          while (rt.route.sessionID() !== owner || !rt.sessions.loaded(owner)) {
            if (Date.now() > until || rt.route.sessionID() && rt.route.sessionID() !== owner) throw new Error("Open the Main chat, then start /talk.")
            await timers.setTimeout(80, undefined, { signal })
          }
        }
        const ready = () => !lifecycle.disposed && !signal.aborted && rt.route.sessionID() === owner
          && !screen() && !rt.dialog.depth() && !asking() && !rt.sessions.parent(owner)
          && (side ? btw()?.focused : !panelHeld() && !missionWaiting(missionView().current))
        if (!ready()) throw new Error("Return to your chat and answer any open requests before starting Talk.")
        signal.throwIfAborted()
        if (!shortcut) show(remote ? "Approve on your Mac" : "Opening microphone")
        if (advisor) {
          const { meetingAdvisor, runAdvisor } = await import("./voice/advisor.js")
          const advise = meetingAdvisor(settings, workspace, () => ({
            goal: goalHeader()?.statement?.slice(0, 600),
            progress: goalHeader()?.direction,
            tasks: teamView().tasks.slice(-8).map(item => ({ title: item.title?.slice(0, 160), state: item.state })),
            lastReply: rt.sessions.lastReply(owner).slice(0, 1200),
          }))
          const session = {}
          reopenAdvisor()
          while (!signal.aborted) {
            const pause = new AbortController()
            const capture = AbortSignal.any([signal, pause.signal])
            const display = (phase, advice, paused, toggle) => {
              if (!signal.aborted && owner === rt.route.sessionID())
                setTalk({ stop, owner, advisor, advice, phase, mac: remote, session, paused, toggle })
            }
            display(remote ? "Approve on your Mac" : "Opening microphone", session.view, false, () => pause.abort())
            try {
              const audio = remote
                ? await (await import("./voice/companion.js")).remoteAudio(link, randomBytes(16).toString("hex"), capture, { captureOnly: true, advisor: true })
                : await (await import("./voice/audio.js")).openAudio({ signal: capture, advisor: true, localTrial: trial === "tiny-en", captureOnly: true })
              await runAdvisor({ audio, speech, advise, signal: capture, session, show: advice => {
                const phase = [advice.phase, advice.transcribing && "transcribing", advice.thinking && "checking", advice.missed && "audio gaps"].filter(Boolean).join(" · ")
                display(phase, advice, false, () => pause.abort())
              } })
            } catch (error) {
              if (!capture.aborted) throw error
            }
            if (!pause.signal.aborted || signal.aborted) break
            const resume = Promise.withResolvers()
            display("Paused · mic off", session.view, true, resume.resolve)
            signal.addEventListener("abort", resume.resolve, { once: true })
            await resume.promise
            signal.removeEventListener("abort", resume.resolve)
          }
          return
        }
        const keepManual = manual && !side && !preference.releaseMic
        const audio = shortcut?.audio ?? (remote
          ? await (await import("./voice/companion.js")).remoteAudio(link, randomBytes(16).toString("hex"), signal, { captureOnly: draftMode, hold, keepManual })
          : await (await import("./voice/audio.js")).openAudio({ signal, hold, keepManual, localTrial: trial === "tiny-en", captureOnly: draftMode }))
        const ended = await converse({ signal, manual, hold, speech, audio, show, ready, notice: text => notify("Talk", text, "warning"), target: side ? "/btw" : "Main", captions: preference.captions !== false, acknowledgments: preference.acknowledgments,
          recover: ({ text, bytes, reason }) => {
            if (signal.aborted || !ready()) return
            if (text && !side && appendDictation(text)) return reason + ". Added to draft for review."
            const item = { owner, text, bytes, speech, side, timer: undefined }
            if (recoveries.size >= 3) {
              const oldest = recoveries.values().next().value
              clearTimeout(oldest.timer)
              recoveries.delete(oldest)
            }
            recoveries.add(item)
            item.timer = setTimeout(() => recoveries.delete(item), 10 * 60000)
            item.timer.unref?.()
            return reason + ". Use /voice → Recover recording within 10 minutes in this chat."
          },
          insert: draftMode ? text => {
            const source = preference.draftReplies !== false && audio.draftPlayer
              ? { owner, mac: remote, speech, audio: audio.draftPlayer, readVoiceAnswer } : undefined
            if (!source && preference.draftReplies !== false) notify("Talk", "No playback device. This reply will be text only.", "warning")
            if (side) {
              source?.audio.arm?.()
              endTalk()
              askBtw(text, source)
              return
            }
            if (!appendDictation(text)) throw new Error("The chat prompt is unavailable. Nothing sent.")
            source?.audio.arm?.()
            draft.voice = source
          } : undefined,
          openSide: () => batch(() => {
            if (!workspace) throw new Error("Open a project to ask a side question.")
            // Update the mic target and panel focus together. Either alone
            // would look like a focus change and close the recorder.
            side = true
            show("Opening /btw")
            focusTalkPanel()
          }),
          send: async (text) => {
            if (side) {
              const request = await publishCouncilRequest("btw", text, "urgent", { spoken: true, signal })
              if (!ready()) {
                await closeBtwRequests([request], false)
                return
              }
              showBtw(request, true, true)
              void signalBtw(request)
              return request.id
            }
            // Keep a busy Main's turn separate. Esc cancels this unsent
            // message without touching the running request.
            return sendVoiceTurn({ signal, ready, sessions: rt.sessions, owner, text, leadOf,
              waiting: () => show("Waiting for Main · unsent", undefined, undefined, text) })
          },
          started: receipt => !side && rt.sessions.voiceStarted(owner, receipt),
          answer: receipt => talkAnswer(owner, side, receipt),
        })
        if (ended && !signal.aborted) notify("Talk", ended, "info")
      } catch (error) {
        if (!signal.aborted && shortcut) notify("Voice", error.message || "Recording cancelled.", "warning")
        if (!signal.aborted && !shortcut) showInformation("Talk · unable to continue", error.message || "Check your input and Nurel Connect.")
      } finally {
        shortcut?.audio.close()
        if (talk()?.stop === stop) endTalk()
      }
    }
    const openAdvisor = () => {
      if (talk()?.advisor) return reopenAdvisor()
      const owner = rt.route.sessionID()
      if (talk()) endTalk()
      openDialog(() => <rt.dialog.Confirm title="Start Meeting Advisor?"
        message="Get everyone’s consent first. The mic stays on when collapsed or using other apps. Nurel Connect receives meeting speech. Auto adds relevant project context, including matching tracked code, data and docs on disk, goal, tasks and Main’s last reply. Choose Conversation in the panel to exclude project context. Gateway retention may apply. No auto-send. Esc stops and clears Advisor."
        onConfirm={() => {
          rt.dialog.close()
          if (rt.route.sessionID() === owner) void beginTalk(owner, false, undefined, true)
        }} />)
    }
    const openVoice = async () => {
      endTalk()
      try {
        const { connectVoice } = await import("./voice-connect.js")
        const { voicePreferences, saveVoicePreferences, recognitionChoices, talkRecognition } = await import("./voice/preferences.js")
        const [preference, settings] = await Promise.all([voicePreferences(), loadRegistry(filename, workspace).catch(() => undefined)])
        const speech = connectVoice(settings, { preference })
        const voices = settings?.providers?.[settings.main?.split("/")[0]]?.kind === "nurel"
          ? await speech.choices(AbortSignal.timeout(4500)).catch(() => []) : []
        if (lifecycle.disposed) return
        const selected = voices.find(item => item.voice === preference.voice && item.model === preference.model)
        const local = !sshService && !mac()
        const device = local && process.platform === "darwin"
        const current = device && preference.macVoice ? "macVoices" : selected ? local ? "connectVoices" : "voice." + selected.voice
          : voices.length ? "auto" : "draft"
        const preview = new AbortController()
        const sampleText = "Hi there. Here's how I'll sound when we talk."
        const browse = (list, active) => {
          if (!list.length) return notify("Talk", "No voices available.", "warning")
          const audition = index => {
            const choice = list[index]
            const stop = new AbortController()
            const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(15000)])
            const next = (index + 1) % list.length
            const previous = (index + list.length - 1) % list.length
            selectOnce({ title: "Sample · " + choice.voice, onClose: () => stop.abort(), options: [
              { title: "Use this voice", value: "use", description: choice.locale ? "Mac Talk only" : "Connect · Talk and compatible phone replies" },
              ...(list.length > 1 ? [
                { title: "Next", value: "next", description: list[next].voice },
                { title: "Previous", value: "previous", description: list[previous].voice },
              ] : []),
              { title: "Play again", value: "replay" },
              { title: "Back to voices", value: "browse" },
            ], onSelect: async item => {
              stop.abort()
              if (item.value === "browse") return browse(list, choice.voice)
              if (item.value !== "use") return audition(item.value === "next" ? next : item.value === "previous" ? previous : index)
              const update = choice.locale ? { macVoice: choice.voice } : { macVoice: undefined, model: choice.model, voice: choice.voice }
              await saveVoicePreferences({ ...preference, ...update }).then(() => {
                rt.dialog.close()
                notify("Talk", "Response voice · " + choice.voice, "success")
              }, error => notify("Talk", error.message, "error"))
            } })
            const sample = choice.locale
              ? import("./voice/mac.js").then(({ macReply }) => macReply(choice.voice, sampleText, signal))
              : speech.speak({ text: sampleText, voice: choice.voice, model: choice.model }, signal)
            void sample.then(async wav => {
              const { previewVoice } = await import("./voice/audio.js")
              if (!signal.aborted && !lifecycle.disposed && rt.dialog.depth() && !talk()) await previewVoice(wav, signal)
            }).catch(error => {
              if (!stop.signal.aborted && !lifecycle.disposed) notify("Voice preview", error.message, "error")
            })
          }
          selectOnce({ title: "Voices · Enter to preview · Esc cancels", current: active,
            options: list.map(voice => ({ title: voice.voice, value: voice.voice,
              description: voice.locale ?? [voice.description, voice.model.replace(/[^a-z0-9._/-]/gi, "").slice(0, 48),
                voice.stream && "streaming"].filter(Boolean).join(" · ") })),
            onSelect: item => audition(list.findIndex(voice => voice.voice === item.value)),
          })
        }
        const recognition = recognitionChoices.find(item => item.value === talkRecognition(preference)) ?? recognitionChoices[0]
        const localCaptions = ["tiny-en", "hybrid-en"].includes(recognition.value)
        const recoverable = Array.from(recoveries).reverse()
        selectOnce({ title: "Voice · settings and dictation", current, onClose: () => preview.abort(), options: [
          { title: "Talk recognition", value: "recognition", description: recognition.title + " · terminal only" },
          { title: "Meeting Advisor", value: "advisor", description: "Listen continuously · silent answers, risks and a live brief" },
          ...recoverable.map((item, index) => ({
            title: "Recover recording" + (index ? " · earlier " + index : ""),
            description: "Add to draft only · " + (item.text ? "transcript available" : "retry transcription"),
            value: "recover." + index,
          })),
          ...(local && voices.length ? [{ title: "Browse Connect voices", value: "connectVoices",
            description: voices.length + " available · preview before saving" + (selected ? " · " + selected.voice : "") }] : []),
          ...(device ? [{ title: "Browse Mac voices", value: "macVoices", description: preference.macVoice ?? "Preview installed voices · local Talk only" }] : []),
          ...(local && localWSL() ? [{ title: "Set up Windows audio", value: "wslAudio",
            description: "Check WSLg input and playback · confirm any package installation in Windows" }] : []),
          ...(local ? [{ title: "Microphone", value: "mic", description: preference.microphone?.replace(/^[^:]+:/, "") ?? "System default" }] : []),
          { title: "Push to talk", value: "pushToTalk", description: preference.pushToTalk === "option" ? "Hold right Option" : preference.pushToTalk === "button" ? "Click to start and finish" : "Off · hands-free" },
          { title: "Auto-send", value: "autoSend", description: preference.autoSend ? "On · switch to editable drafts" : "Off · review before sending" },
          { title: "Spoken draft replies", value: "draftReplies", description: preference.draftReplies === false ? "Off · text only" : "On · hear the summary after sending a Talk draft" },
          { title: "Live captions", value: "captions", description: preference.captions === false ? "Off · enable speech previews" : localCaptions ? "On · local speech previews" : "On · send short speech previews to Connect" },
          ...(local ? [{ title: "Between turns", value: "releaseMic", description: preference.releaseMic ? "Release mic · switch to continuous" : "Keep mic open · muted between manual turns" }] : []),
          { title: "Dictate a draft", value: "draft", description: "Open the private browser page to edit before sending" },
          { title: "Auto", value: "auto", description: voices.length ? "Prefer a fast interactive voice" : "No Connect voices available · check /connect" },
          ...(local ? [] : voices).map(item => ({ title: item.voice, value: "voice." + item.voice,
            description: [item.model.replace(/[^a-z0-9._/-]/gi, "").slice(0, 48), item.interactive && "fast", item.stream && "streaming"].filter(Boolean).join(" · ") })),
          ...(local && (voices.length || device && preference.macVoice) ? [{ title: "Preview current voice", value: "preview",
            description: device && preference.macVoice || selected?.voice || "Auto" }] : []),
          ...(local ? [{ title: "Playback", value: "player", description: preference.systemPlayer ? "System player · switch to Auto" : "Auto · use system player instead" }] : []),
          ...(local ? [{ title: "Speak to interrupt", value: "bargeIn", description: preference.bargeIn ? "On · echo cancellation · turn off" : "Off · keep mic open during replies" }] : []),
          { title: "While Main works", value: "cue", description: preference.acknowledgments ? "One short acknowledgment · turn off" : "Silent · turn on" },
        ], onSelect: async (item) => {
          try {
            if (item.value === "recognition") {
              if (process.env.NURELCODE_VOICE_TRIAL) return notify("Voice", "Restart without NURELCODE_VOICE_TRIAL to change recognition.", "info")
              return selectOnce({ title: "Talk recognition · Advisor and phone unchanged", current: recognition.value, options: recognitionChoices,
                onSelect: async choice => {
                  try {
                    const recognition = choice.value === "auto" ? undefined : choice.value
                    if (recognition) {
                      const { trialVoice } = await import("./voice/trial.js")
                      await trialVoice(speech, recognition).check()
                    }
                    if (lifecycle.disposed || !rt.dialog.depth()) return
                    await saveVoicePreferences({ ...preference, recognition })
                    rt.dialog.close()
                    notify("Talk", choice.title + (preference.autoSend ? " · Auto-send on" : " · Editable drafts"), "success")
                  } catch (error) {
                    notify("Voice", error.message, "error")
                  }
                },
              })
            }
            if (item.value === "advisor") return openAdvisor()
            if (item.value.startsWith("recover.")) {
              const entry = recoverable[Number(item.value.slice(8))]
              if (!recoveries.has(entry)) return notify("Voice", "This recording has expired.", "warning")
              const text = entry.text ?? await entry.speech.transcribe({ bytes: entry.bytes, mime: "audio/wav" }, preview.signal)
              if (preview.signal.aborted || !recoveries.has(entry) || entry.owner !== rt.route.sessionID()) return
              entry.text = text
              rt.dialog.close()
              if (entry.side) askBtw(text)
              else if (!appendDictation(text)) return notify("Voice", "Return to this chat and retry recovery in /voice.", "warning")
              clearTimeout(entry.timer)
              recoveries.delete(entry)
              notify("Voice", "Recording recovered to draft. Nothing sent.", "success")
              return
            }
            if (item.value === "pushToTalk") {
              const owner = rt.route.sessionID()
              return selectOnce({ title: "How to talk", current: preference.pushToTalk ?? "live", options: [
                { title: "Hands-free", value: "live", description: "Pause to finish a phrase" },
                { title: "Talk button", value: "button", description: "Click to record and finish · Esc ends Talk" },
                ...(device || macOffers("talk.finish") ? [{ title: "Hold right Option", value: "option", description: "From chat, hold to record with live captions · release to " + (preference.autoSend ? "send" : "add to draft") }] : []),
              ], onSelect: async mode => {
                await saveVoicePreferences({ ...preference, pushToTalk: mode.value === "live" ? undefined : mode.value }).then(() => {
                  if (lifecycle.disposed || owner !== rt.route.sessionID() || !rt.dialog.depth()) return
                  setOptionMode(mode.value === "option")
                  rt.dialog.close()
                  if (mode.value === "option") return
                  notify("Voice", mode.title + " · click Talk to begin · " + (preference.autoSend ? "Auto-send on" : "Editable drafts"), "success")
                }, error => notify("Voice", error.message, "error"))
              } })
            }
            if (item.value === "wslAudio") {
              await setupWindowsAudio()
              return notify("Talk", "Follow the audio check in the Windows terminal, then start /talk.")
            }
            if (item.value === "mic") {
              const { microphones } = await import("./voice/audio.js")
              const inputs = await microphones(preview.signal)
              if (preview.signal.aborted || lifecycle.disposed) return
              const current = inputs.find(input => input.id === preference.microphone)
              return selectOnce({ title: "Talk · microphone", current: current?.id ?? "default", options: [
                { title: "System default", value: "default", description: preference.microphone && !current
                  ? "Saved input unavailable · choose a microphone" : "Follow the system input setting" },
                ...inputs.map(input => ({ title: input.label, value: input.id })),
              ], onSelect: async input => {
                const microphone = inputs.find(device => device.id === input.value)?.id
                await saveVoicePreferences({ ...preference, microphone }).then(() => {
                  rt.dialog.close()
                  notify("Microphone", input.title, "success")
                }, error => notify("Microphone", error.message, "error"))
              } })
            }
            if (item.value === "draftReplies") {
              const draftReplies = preference.draftReplies === false
              await saveVoicePreferences({ ...preference, draftReplies })
              if (!draftReplies) forgetSpokenDraft()
              rt.dialog.close()
              notify(item.title, draftReplies ? "On for new Talk drafts" : "Off · text replies only for drafts", "success")
              return
            }
            if (item.value === "autoSend") {
              const autoSend = !preference.autoSend
              await saveVoicePreferences({ ...preference, autoSend })
              rt.dialog.close()
              notify(item.title, autoSend ? preference.pushToTalk ? "On · finishing a recording sends it to Main." : "On · Talk sends after a pause. Nearby speech can be sent too." : "Off · review your draft before sending.", "success")
              return
            }
            if (item.value === "bargeIn") {
              const bargeIn = !preference.bargeIn
              await saveVoicePreferences({ ...preference, bargeIn, ...(bargeIn && { releaseMic: false }) })
              rt.dialog.close()
              notify(item.title, bargeIn ? "Speak over a reply to interrupt playback. Main keeps working." : "Off · Esc still skips replies", "success")
              return
            }
            if (item.value === "captions" || item.value === "releaseMic") {
              const enabled = item.value === "captions" ? preference.captions === false : !preference.releaseMic
              await saveVoicePreferences({ ...preference, [item.value]: enabled, ...(item.value === "releaseMic" && enabled && { bargeIn: false }) })
              rt.dialog.close()
              notify(item.title, item.value === "captions" ? enabled ? "Speech previews on" : "Only complete turns"
                : enabled ? "Release microphone" : "Keep microphone open and discard input", "success")
              return
            }
            if (item.value === "player") {
              await saveVoicePreferences({ ...preference, systemPlayer: !preference.systemPlayer })
              rt.dialog.close()
              notify("Playback", preference.systemPlayer ? "Auto" : "System player · waits for the full reply audio", "success")
              return
            }
            if (item.value === "draft") {
              rt.dialog.close()
              await openDictation()
              return
            }
            if (item.value === "preview") {
              const { previewVoice } = await import("./voice/audio.js")
              const signal = AbortSignal.any([preview.signal, AbortSignal.timeout(15000)])
              const wav = device && preference.macVoice
                ? await (await import("./voice/mac.js")).macReply(preference.macVoice, sampleText, signal)
                : await speech.reply(sampleText, signal, "wav")
              if (!lifecycle.disposed && rt.dialog.depth() && !talk()) await previewVoice(wav, signal)
              return
            }
            if (item.value === "connectVoices") return browse(voices, selected?.voice)
            if (item.value === "macVoices") {
              const { macVoices } = await import("./voice/mac.js")
              const list = await macVoices(preview.signal)
              if (!preview.signal.aborted && !lifecycle.disposed) browse(list, preference.macVoice)
              return
            }
            const choice = voices.find(voice => item.value === "voice." + voice.voice)
            const toggle = item.value === "cue"
            const next = toggle ? { ...preference, acknowledgments: !preference.acknowledgments }
              : { ...preference, macVoice: undefined, voice: choice?.voice, model: choice?.model }
            await saveVoicePreferences(next)
            rt.dialog.close()
            notify("Talk", toggle ? (next.acknowledgments ? "Short acknowledgments on" : "Short acknowledgments off")
              : "Response voice · " + (choice?.voice ?? "Auto"), "success")
          } catch (error) {
            if (!preview.signal.aborted) notify("Talk", error.message, "error")
          }
        } })
      } catch (error) { notify("Talk", error.message, "error") }
    }
    const sideTalkTarget = () => {
      const owner = rt.route.sessionID()
      return owner && workspace && !rt.sessions.parent(owner) && btw()?.focused
    }
    const focusTalkPanel = () => {
      if (!btw()) setBtw({ entries: [], pinned: false, focused: false })
      focusBtw()
    }
    const openBtwTalk = () => {
      if (talk()) return endTalk()
      const owner = rt.route.sessionID()
      if (!owner || !workspace || rt.sessions.parent(owner)) return btwFailed(new Error("Open a Main chat first."))
      focusTalkPanel()
      return beginTalk(owner, true)
    }
    const openTalk = () => {
      if (talk()?.resume) return talk().resume()
      if (talk()?.manual && talk().skip && !talk().side) endTalk()
      if (talk()) return endTalk()
      if (sideTalkTarget()) return openBtwTalk()
      return beginTalk(rt.route.sessionID())
    }
    // Voice stays attached to one chat. The companion only opens a forwarded
    // browser page. Microphone access requires a separate local button press.
    const voice = { opening: false, current: undefined }
    const stopVoice = () => voice.current?.close()
    rt.lifecycle.onDispose(stopVoice)
    createEffect(() => {
      const session = rt.route.sessionID()
      if (voice.current && voice.current.owner !== session) stopVoice()
    })
    // Changes to a session's activity or panel contents must not restart
    // the native listener. Only track transitions into and out of chat.
    const canHold = createMemo(() => {
      if (!optionMode() || !terminalVisible() || talk() && !(talk().replyOnly && !talk().mac && !talk().side) || screen() || panelHeld() || asking() || rt.dialog.depth()) return false
      const editor = promptEditor()
      const owner = rt.route.sessionID()
      return rt.input.isEditor(editor) && focusedEditor() === editor && !(owner && rt.sessions.parent(owner))
    })
    createEffect(() => {
      if (!canHold()) return
      const owner = rt.route.sessionID()
      const remote = mac()
      if (remote ? !macOffers("talk.finish") : sshService || process.platform !== "darwin") return
      const stop = new AbortController()
      const signal = stop.signal
      let transferred = false
      onCleanup(() => {
        if (!transferred) stop.abort()
        setShortcutHint("")
      })
      const start = async () => {
        const { voicePreferences, talkRecognition } = await import("./voice/preferences.js")
        const { waitForSpeech } = await import("./voice/shortcut.js")
        const preference = await voicePreferences()
        if (signal.aborted || preference.pushToTalk !== "option") return
        const draft = !preference.autoSend
        if (remote) shortcutApproval.pending = stop
        const audio = remote
          ? await (await import("./voice/companion.js")).remoteAudio(link, randomBytes(16).toString("hex"), signal, { captureOnly: draft, hold: true, keepManual: !preference.releaseMic }).finally(() => {
            if (shortcutApproval.pending === stop) shortcutApproval.pending = undefined
          })
          : await (await import("./voice/audio.js")).openAudio({ signal, hold: true, keepManual: !preference.releaseMic, localTrial: talkRecognition(preference) === "tiny-en", captureOnly: draft })
        try {
          const input = await waitForSpeech(audio, signal, preference.captions !== false, phase => {
            if (!signal.aborted) setShortcutHint(phase.startsWith("Release") ? " Release ⌥ " : draft ? " Hold right ⌥ · draft " : " Hold right ⌥ · send ")
          })
          signal.throwIfAborted()
          // A native key event can race the renderer's queued focus event.
          // Reconcile now so returning to the same prompt starts a new wait.
          if (lifecycle.disposed) return
          setFocusedEditor(rt.input.focused())
          if (!canHold() || signal.aborted || rt.route.sessionID() !== owner) return
          transferred = true
          if (talk()?.replyOnly) endTalk()
          await beginTalk(owner, false, { stop, audio: input, draft })
        } finally {
          if (!transferred) {
            audio.close()
            if (!signal.aborted) setShortcutHint("")
          }
        }
      }
      void start().catch(error => {
        if (!signal.aborted) {
          setShortcutHint(" ⌥ unavailable ")
          notify("Voice", error.message, "warning")
        }
      })
    })
    const openDictation = async () => {
      endTalk()
      if (voice.opening) return
      voice.opening = true
      stopVoice()
      const owner = rt.route.sessionID()
      const active = () => !lifecycle.disposed && rt.route.sessionID() === owner
      try {
        const { startVoice } = await import("./voice/server.js")
        const { connectVoice } = await import("./voice-connect.js")
        const registry = await loadRegistry(filename, workspace).catch(() => ({ providers: {} }))
        if (!active()) return
        const server = await startVoice({
          active, connect: connectVoice(registry), look: { theme: theme(), themes: themes() },
          latest: () => rt.sessions.lastReply(owner),
          insert: (words) => {
            if (!appendDictation(words)) return false
            notify("Voice", "Added to the draft. Review before sending.", "success")
            return true
          },
          onClose: (port) => {
            if (voice.current?.port === port) voice.current = undefined
            if (macOffers("service.close")) void link.request("service.close", { port }).catch(() => {})
          },
        })
        voice.current = { ...server, owner }
        if (!active()) return stopVoice()
        if (macOffers("service.open")) {
          const forwarded = await link.request("service.open", { port: server.port, host: "127.0.0.1", path: "/" + new URL(server.url).hash }, { timeout: 20000 })
            .then(() => true, () => false)
          if (!active() || voice.current?.port !== server.port) return
          if (forwarded) return notify("Voice", "Voice opened on your Mac. Start dictation there.", "success")
        }
        const local = !sshService && imageViewer() ? await openLocally(imageViewer(), server.url) : undefined
        if (!active() || voice.current?.port !== server.port) return
        if (["opened", "handed-off"].includes(local?.state)) return notify("Voice", "Voice opened in your browser.", "success")
        showCopy("Voice · private link", [
          ...sshService ? [{ label: "Forward this port first", text: forwardCommand({ port: server.port, addresses: ["127.0.0.1"] }, sshService, { ipv4Loopback: true }) }] : [],
          { label: "Open in your own browser", text: server.url },
        ])
      } catch {
        stopVoice()
        if (active()) notify("Voice", "Could not open a private voice session. Try /voice again.", "warning")
      } finally { voice.opening = false }
    }
    // Files from the Mac go into the chat as pasted here: a picture or PDF attaches from its path;
    // another file is saved in the project's .nurel/attachments and its path pasted. Without a chat
    // prompt every file is saved there. A note names what was saved.
    const takeFromMac = async (editor, files) => {
      const saved = []
      for (const file of files) {
        const kept = await saveFromMac({ name: file.name, bytes: Buffer.from(String(file.data ?? ""), "base64"), workspace: services.root(), project: !editor })
        saved.push(kept)
        if (editor && rt.input.isEditor(editor)) await rt.input.pasteText(editor, kept.attach ? kept.file : `${kept.file} `)
      }
      const filed = saved.filter((kept) => !editor || !kept.attach)
      if (filed.length) notify("From your Mac", `Saved ${filed.map((kept) => path.relative(services.root(), kept.file)).join(", ")}`, "success")
      return saved
    }
    const deliverFromMac = async (message) => {
      const editor = chatEditor()
      const [kept] = await takeFromMac(editor, [message])
      return { file: kept.file, attached: Boolean(editor) && kept.attach }
    }
    // A paste through the companion that takes a moment (a big picture over a slow link) is told at
    // once, so it never looks lost, and told done once it is attached; `paste` resolves whether it was.
    // Anything else (nothing to paste, a failure) is the caller's to tell, over this notice. A quick
    // paste shows nothing.
    const fromMac = (what, paste) => {
      const shown = { yes: false }
      const timer = setTimeout(() => {
        shown.yes = true
        notify("Paste", `Pasting ${what}…`, "info", 60000)
      }, 300)
      return paste.finally(() => clearTimeout(timer)).then((pasted) => {
        if (shown.yes && pasted) notify("Paste", `Pasted ${what}`, "success", 2000)
        return pasted
      })
    }
    // A file dragged into macOS Terminal arrives as its Mac path: fetched from the Mac, it attaches as
    // if pasted here; when it cannot be, the paste goes on as text, as it came.
    const attachMacFiles = (editor, files, original) => fromMac(files.length === 1 ? path.basename(files[0]) : `${files.length} files`,
      Promise.all(files.map((file) => link.request("file.read", { path: file }, { timeout: 60000 }))).then((read) => takeFromMac(editor, read)).then(() => true))
      .catch((error) => {
        notify("Paste", `${files.length === 1 ? path.basename(files[0]) : `${files.length} files`} could not be fetched from your Mac (${error.message}); pasted as text`, "warning")
        if (rt.input.isEditor(editor)) void rt.input.pasteText(editor, original)
      })
    // Only the chat prompt's own pastes are looked at here (a view passes its pastes to pasteToChat),
    // while it holds the keys with no dialog open, and only those that are nothing but Mac paths
    // missing here; every other paste goes on untouched.
    rt.lifecycle.onDispose(rt.input.prepend({ paste: (event) => {
      const focused = rt.input.focused()
      if (event.defaultPrevented || !macOffers("file.read") || rt.dialog.depth() > 0 || !rt.input.isEditor(focused) || focus.boxes.has(focused)) return
      const text = new TextDecoder().decode(event.bytes)
      const files = macPaths(text)
      if (!files) return
      event.preventDefault()
      event.stopPropagation()
      void attachMacFiles(focused, files, text)
    } }))
    // While a companion is connected the runtime's paste key, and the empty paste it takes as that key,
    // read the picture on the Mac's clipboard (or a picture file copied in the Finder), which attaches
    // as [Image N]; the companion gives pictures only, text pasting through the terminal's own paste.
    // Without a companion nothing is taken; a read that fails falls back to the runtime's own paste.
    // A picture that was read but could not be kept here pastes nothing else, and a press while one
    // is on its way is not taken again (it would attach it twice).
    const pasting = { takeover: undefined, busy: false }
    const nativePaste = (editor) => pasting.takeover ? pasting.takeover.native(editor) : rt.trigger(TUI_COMMANDS.paste)
    const pasteNote = (outcome, error) => {
      const note = macPasteNote(outcome, { key: rt.nativeKey(TUI_COMMANDS.paste), error, host: sshService?.host })
      notify("Paste", note.message, note.variant)
    }
    const pasteFromMac = () => {
      const editor = chatEditor()
      if (!editor) {
        nativePaste()
        return true
      }
      if (pasting.busy) {
        pasteNote("busy")
        return true
      }
      pasting.busy = true
      void fromMac("the picture", link.request("clipboard.read", {}, { timeout: 60000 }).then(
        (reply) => reply.type !== "image" ? { outcome: "empty" }
          : takeFromMac(editor, [{ name: "clipboard.png", data: reply.png }]).then(() => ({ outcome: "pasted" }), (error) => ({ outcome: "unsaved", error: error.message })),
        (error) => ({ outcome: "unread", error: error.message })).then((result) => {
        if (result.outcome !== "pasted") pasteNote(result.outcome, result.error)
        if (result.outcome === "unread") nativePaste(editor)
        return result.outcome === "pasted"
      })).finally(() => { pasting.busy = false })
      return true
    }
    createEffect(() => {
      if (macOffers("clipboard.read")) {
        const takeover = rt.input.takePaste(pasteFromMac)
        pasting.takeover = takeover
        onCleanup(() => {
          pasting.takeover = undefined
          takeover()
        })
        return
      }
      if (!sshService) return
      // Over SSH without a companion the paste key reads this machine's clipboard: it pastes as it
      // always does, and when nothing has come of it after a moment the chat says why.
      const takeover = rt.input.takePaste(() => {
        const editor = chatEditor()
        const before = editor && JSON.stringify(rt.input.draftOf(editor))
        takeover.native(editor)
        if (editor) setTimeout(() => {
          if (!lifecycle.disposed && rt.input.isEditor(editor) && JSON.stringify(rt.input.draftOf(editor)) === before) pasteNote("unseen")
        }, 1500)
        return true
      })
      onCleanup(takeover)
    })
    // The services opened on the Mac went with the companion's connection.
    createEffect(() => { if (!mac()) services.dropForwards() })
    // A picture opens in Preview on the Mac; the review gallery and a service open in its browser,
    // their port forwarded through the session's ssh connection. Each resolves whether it did.
    const openPictureOnMac = (title, name, bytes) => {
      if (bytes.length > FILE_LIMIT) {
        notify(title, `${name} is over ${FILE_LIMIT / 1048576} MB, too large to open on your Mac`, "warning")
        return Promise.resolve(false)
      }
      return link.request("open.image", { name, data: Buffer.from(bytes).toString("base64") }, { timeout: 60000 }).then(() => {
        notify(title, `Opened ${name} in Preview on your Mac`, "success")
        return true
      }, (error) => {
        notify(title, `${name} did not open on your Mac (${error.message})`, "warning")
        return false
      })
    }
    // How o opens a service, as the review gallery opens: with a Mac companion in the Mac's browser, its
    // port forwarded through ssh; where the UI runs on the service's own machine, in that machine's browser.
    const serviceOpener = () => macOffers("service.open") ? "mac" : !sshService && imageViewer() ? "here" : undefined
    const openService = (row) => {
      if (row.mac) return void services.unforward(row).then(() => notify("Services", `Closed ${row.name} on :${row.port} on your Mac`, "success"))
      if (serviceOpener() === "here") return void viewLocally(row.url, `${row.url} in your browser`, "Services")
      if (!serviceOpener()) return notify("Services", sshService ? `o opens it on your Mac once you run nurelcode companion install ${sshService.host} there (then plain ssh forwards it); f copies the ssh -L command meanwhile`
        : "This machine has no browser to open it in: c copies its address", "warning")
      void services.forward(row).then((entry) => entry && notify("Services", `${row.name} on :${row.port} is open on your Mac at ${entry.url} while you stay connected; o again closes it`, "success"),
        (error) => notify("Services", `Could not open :${row.port} on your Mac (${error.message})${sshService ? "; f copies the ssh -L command" : ""}`, "warning"))
    }
    // The runtime's prompt stays open once it confirms, and many of these actions work a while
    // before they close it (a request published, a record saved): each acts on its prompt's first
    // confirmation only, so an Enter pressed again meanwhile does nothing twice. The guard is made
    // outside the JSX: the runtime compiles a call in a component prop into a getter, which
    // would make a fresh guard for each confirmation.
    const promptOnce = (fields, action) => councilShow(() => {
      const state = { done: false }
      const confirm = (text) => {
        if (state.done) return
        state.done = true
        return action(text)
      }
      return <rt.dialog.Prompt title={fields.title} value={fields.value} placeholder={fields.placeholder} onConfirm={confirm} />
    })
    // A list whose choice writes takes one choice at a time: the runtime's list stays open while
    // the choice is written, and Enter again meanwhile would write it twice (two grants, two
    // changes). A choice that failed leaves the list to choose again.
    const selectOnce = (fields) => openDialog(() => {
      const state = { busy: false }
      const select = (choice) => {
        if (state.busy) return
        state.busy = true
        void Promise.resolve(fields.onSelect(choice)).finally(() => { state.busy = false })
      }
      return <rt.dialog.Select title={fields.title} options={fields.options} current={fields.current} onSelect={select} />
    }, fields.onClose)
    const councilFailed = (error) => notify("Council", error.message, "error")
    const councilDone = (message) => { rt.dialog.close(); notify("Council", message, "success"); void refreshCouncil(true) }
    // Members run in the root Instance: a model its configuration lacks joins when the runtime reloads.
    const joins = (reference) => !held() || api.state.provider.some((item) => reference.startsWith(`${item.id}/`) && Object.hasOwn(item.models ?? {}, reference.slice(item.id.length + 1)))
      ? "" : ` once its model loads, ${until()}`
    const councilShow = openDialog
    const FORK_HINT = "Forks share main's cached context on SGLang; on a priced provider forking re-sends main's context."
    // The configured models with tool calling, those running now first and the others marked with
    // why (asked when the list opens, as the agent manager's picker asks).
    const councilModelChoice = (title, models, current, onChoose) => modelChoices(filename, "agent").then((choices) => choices.registered, () => models).then((listed) => {
      if (!listed.length) return councilFailed(new Error("No configured model supports tool calling. Add one with nurelcode agent add; see nurelcode agent add -h."))
      councilShow(() => <rt.dialog.Select title={title} current={current}
        options={listed.map((model) => ({ title: model.reference, value: model.reference, category: model.running === false ? "Not running now" : "Models",
          description: `${model.name} · ${model.destination}${model.slot === undefined ? "" : ` · slot ${model.slot}`}${model.running === false ? ` · ${model.status}` : ""}` }))}
        onSelect={(option) => onChoose(option.value)} />)
    })
    const councilEffortChoice = (title, current, onChoose) => councilShow(() => <rt.dialog.Select title={title} current={current}
      options={COUNCIL_EFFORTS.map((level) => ({ title: level, value: level, description: level === "default" ? "The model's own default" : `Thinking effort ${level} on this member's turns` }))}
      onSelect={(option) => onChoose(option.value)} />)
    // Name, model, description and effort, then the fork question when the model is main's.
    // A name that cannot be used is refused at once, with one that can filled in.
    const addCouncilMember = async () => {
      const [registry, admin] = await Promise.all([loadRegistry(filename, workspace), agentAdmin(filename, workspace)])
      const suggest = (typed) => {
        const base = suggestAgentName(typed).slice(0, 28).replace(/-+$/, "") || "member"
        return [base, ...Array.from({ length: 98 }, (_, index) => `${base}-${index + 2}`)].find((name) => !councilNameProblem(name, registry))
      }
      const askName = (value) => promptOnce({ title: "New council member · name", value, placeholder: "Lowercase letters, digits and hyphens, for example skeptic" }, (typed) => {
        const name = typed.trim()
        const problem = councilNameProblem(name, registry)
        if (problem) {
          const suggestion = suggest(name)
          councilFailed(new Error(suggestion ? `${problem}. For example: ${suggestion}` : problem))
          // Reopen after this Enter has been handled, or the same key submits the new prompt.
          setTimeout(() => askName(suggestion ?? ""), 0)
          return
        }
        councilModelChoice(`${name} · choose a model`, admin.modelsByKind.agent, undefined, (model) => askDescription(name, model))
      })
      const askDescription = (name, model) => promptOnce({ title: `${name} · description`, placeholder: "What this member checks, for example: skeptical verifier, assume it is broken" }, (typed) => {
        const description = typed.trim()
        if (!description) {
          councilFailed(new Error("A council member needs a description; it tells the member its part"))
          setTimeout(() => askDescription(name, model), 0)
          return
        }
        councilEffortChoice(`${name} · thinking effort`, "default", (effort) => {
          const create = (forkContext) => createCouncilMember(filename, workspace, { name, model, description, effort, forkContext })
            .then(() => councilDone(`Added ${name} on ${model}${forkContext ? ", forking main's context" : ""}. New consultations include it${joins(model)}.`), councilFailed)
          if (model !== registry.main) return create(false)
          councilShow(() => <rt.dialog.Confirm title="Fork main's context for this member?" label="No, start cold"
            message={`${FORK_HINT}\nConfirm to fork; "No, start cold" gives it a brief built from the records instead. Esc cancels.`}
            onConfirm={() => { void create(true) }} onCancel={() => { void create(false) }} />)
        })
      })
      askName("")
    }
    // Each change carries the definition the screen showed, so an edit made elsewhere meanwhile is refused.
    const toggleCouncilMember = (card, enabled = !card.enabled) => setCouncilMember(filename, workspace, card.name, { enabled }, card.revision)
      .then(() => councilDone(enabled ? `${card.name} is on; new consultations include it.` : `${card.name} is off; new consultations leave it out.`), councilFailed)
    const toggleCouncilFork = (card) => setCouncilMember(filename, workspace, card.name, { forkContext: !card.forkContext }, card.revision)
      .then(() => councilDone(card.forkContext ? `${card.name} starts cold from the next consultation.` : `${card.name} forks main's context from the next consultation. ${FORK_HINT}`), councilFailed)
    const editCouncilMember = (card) => councilShow(() => <rt.dialog.Select title={`${card.name} · council · ${card.enabled ? "on" : "off"}`}
      options={[
        { title: "Change model", value: "model", description: `${card.model} · ${card.modelName} · ${card.destination}` },
        { title: "Edit description", value: "description", description: card.description },
        { title: "Thinking effort", value: "effort", description: card.effort },
        { title: `Fork switch · ${card.forkContext ? "on" : "off"}`, value: "fork", description: FORK_HINT },
        { title: card.enabled ? "Disable" : "Enable", value: "enabled", description: card.enabled ? "Keep its definition; leave it out of new consultations" : "Include it in new consultations again" },
        { title: "Remove", value: "remove", description: "Delete this member's definition; past consultations and objections stay" },
      ]}
      onSelect={(option) => {
        // message: what to say once saved, or a function saying it then (whose choice it became).
        const change = (changes, message) => setCouncilMember(filename, workspace, card.name, changes, card.revision)
          .then(async () => councilDone(typeof message === "function" ? await message() : message), councilFailed)
        if (option.value === "model") return agentAdmin(filename, workspace).then((admin) => councilModelChoice(`${card.name} · choose a model`, admin.modelsByKind.agent, card.model,
          (model) => change({ model }, async () => `${card.name} now uses ${model} from the next consultation${joins(model)}, ${await chosenFor(filename, workspace, `council.members.${card.name}.model`)}.`)), councilFailed)
        if (option.value === "description") return promptOnce({ title: `${card.name} · description`, value: card.description }, (text) => change({ description: text.trim() }, `Updated ${card.name}.`))
        if (option.value === "effort") return councilEffortChoice(`${card.name} · thinking effort`, card.effort, (effort) => change({ effort }, async () => `${card.name} thinks at ${effort} effort from the next consultation, ${await chosenFor(filename, workspace, `council.members.${card.name}.effort`)}.`))
        if (option.value === "fork") return toggleCouncilFork(card)
        if (option.value === "enabled") return toggleCouncilMember(card)
        return councilShow(() => <rt.dialog.Confirm title={`Remove ${card.name}?`} message="Its definition is deleted from the registry. Past consultations and objections are kept."
          onConfirm={() => { void removeCouncilMember(filename, workspace, card.name, card.revision).then(() => councilDone(`Removed ${card.name} from the council.`), councilFailed) }} />)
      }} />)
    const editCouncilSettings = async () => {
      const admin = await agentAdmin(filename, workspace)
      const settings = admin.councilSettings
      const save = (changes, message) => setCouncilSettings(filename, workspace, changes, admin.councilSettingsRevision).then(() => councilDone(message), councilFailed)
      const entries = [["completionCheck", "Completion check", "When main reports the work complete, the council verifies every acceptance criterion"],
        ["sandboxSetup", "Sandbox setup", "Run the project's checkout setup in each member's sandbox; if it fails, members keep their commands"],
        ["postsPerMember", "Posts per member", "Discussion posts each member may make, 1-30"],
        ["stepsPerTurn", "Steps per turn", "Model steps a member may take in one turn, 4-200; applies to the next consultation"]]
      councilShow(() => <rt.dialog.Select title="Council settings"
        options={entries.map(([key, title, description]) => ({ title: `${title} · ${typeof settings[key] === "boolean" ? settings[key] ? "on" : "off" : settings[key]}`, value: key, description }))}
        onSelect={(option) => {
          const entry = entries.find(([key]) => key === option.value)
          if (typeof settings[entry[0]] === "boolean") return save({ [entry[0]]: !settings[entry[0]] }, `${entry[1]} ${settings[entry[0]] ? "off" : "on"}.`)
          promptOnce({ title: `Council · ${entry[1].toLowerCase()}`, value: String(settings[entry[0]]), placeholder: entry[2] }, (text) => save({ [entry[0]]: Number(text.trim()) }, `${entry[1]}: ${text.trim()}.`))
        }} />)
    }
    // A question from the user is a request record the server-side council plugin picks up. The
    // answer goes to the main session on screen, which also gets the council's result.
    const publishCouncilRequest = async (kind, question, urgency, options) => {
      const owner = rt.route.sessionID()
      if (!owner) throw new Error("Open a session first: the council reports to the main session on screen")
      if (!workspace) throw new Error("The project folder is unknown, so there is nowhere to record the question")
      if (question.length > 4000) throw new Error("Keep the question under 4000 characters")
      // The user's own request: the one place this UI creates team records.
      council.store ??= await teamStore(workspace)
      const id = `creq-${randomBytes(4).toString("hex")}`
      const request = { version: 1, id, kind, question, urgency, owner, createdAt: Date.now(), status: "pending" }
      if (kind === "btw" && options) {
        options.signal?.throwIfAborted()
        if (owner !== rt.route.sessionID()) throw new Error("Chat changed. Reopen /btw.")
        request.previous = btwEntries().filter(item => item.request.owner === owner && item.view.status === "answered")
          .slice(-3).map(item => item.view.consultation)
        if (options.spoken) request.spoken = true
      }
      await council.store.records("council-requests").publish(`${id}.json`, request)
      return request
    }
    const askCouncil = () => promptOnce({ title: `Ask the council · ${councilUrgency()} urgency`, placeholder: "What should the council check or decide?" }, (text) => {
      const question = text.trim()
      if (!question) {
        councilFailed(new Error("Type a question for the council"))
        return setTimeout(askCouncil, 0)
      }
      publishCouncilRequest("council", question, councilUrgency()).then(() => councilDone("Asked the council; members start within a few seconds"), councilFailed)
    })
    const URGENCY = { background: "starts only when the team's lanes have room", normal: "queues behind the team's work", urgent: "queues ahead of new team requests" }
    const cycleUrgency = () => {
      const next = Object.keys(URGENCY)[(Object.keys(URGENCY).indexOf(councilUrgency()) + 1) % 3]
      setCouncilUrgency(next)
      notify("Council", `The next question is ${next}: it ${URGENCY[next]}.`, "info")
    }
    const acknowledgeCouncilObjection = (item) => councilStore().then((store) => {
      if (!store) throw new Error("This project has no team records")
      return acknowledgeObjection(store, item.id)
    }).then(() => councilDone(`Acknowledged ${item.id}; it leaves the list.`), councilFailed)
    // A member's details, kept current while they show: what it does in the consultation and what
    // the board waits for, its seat's context and speed measured as an agent's are, and its
    // settings. Its keys take agentAction's steps, as its Mission control card's do.
    const showCouncilMember = (row) => {
      const id = `council:${row.name}`
      const current = () => councilList().find((item) => item.name === row.name) ?? row
      // One off and seated nowhere has no Mission control card: its look and state stand in.
      const card = () => councilMembers().find((item) => item.id === id) ?? { id, enabled: current().enabled, ...memberLook(current(), avatarFiles()), activity: current().activity,
        statusText: [current().label, current().status].filter(Boolean).join(" · "), stateColor: current().stateColor, series: [] }
      openDialog(() => {
        const ticks = useTick()
        return <DetailDialog rt={rt} design={design} tick={ticks} actions={() => agentActions(card())} onAction={(key) => agentAction(card(), key)} onTask={() => {}}
          view={(now) => councilDetailView({ row: current(), card: card(), ...councilLive()[row.name], hint: `${FORK_HINT} In /council, f flips the fork switch.`, now })} />
      })
    }
    // From Mission control: Enter opens the member (its keys take agentAction's steps).
    const openCouncilMember = (id) => {
      const card = councilList().find((item) => `council:${item.name}` === id)
      if (card) showCouncilMember(card)
    }
    const showCouncilPost = (post, consultation) => {
      if (!post) return
      const row = councilBoard(consultation, [post])[0]
      showInformation(`${consultation?.id ?? "Board"} · post ${post.seq}`, [
        `${row?.who ?? "?"} · ${post.kind}${post.verdict ? ` · ${post.verdict}` : ""}${post.pass ? " · passes" : ""}`, new Date(post.at).toLocaleString(), "", post.text ?? "",
        ...(post.points?.length ? ["", "Points:", ...post.points.map((point) => `- ${point}`)] : []),
        ...(post.evidence?.length ? ["", "Evidence:", ...post.evidence.map((item) => `- ${item}`)] : []),
        ...(post.request ? ["", `Requests an investigation${post.request.scope ? ` (${post.request.scope})` : ""}: ${post.request.question}`] : []),
        ...(post.askLetter ? ["", `Asks ${post.askLetter} to answer next`] : []),
        ...(post.objections?.length ? ["", "Objections:", ...post.objections.map((item) => `- ${item.severity ?? "medium"}: ${item.text}`)] : []),
      ].join("\n"))
    }
    const showObjection = (item) => showInformation(`${item.id} · ${item.severity}`, [
      `${item.status} · from ${item.member} in ${item.consultation}${item.status === "overruled" ? " · press k in the list to acknowledge" : ""}`, "", item.text,
      ...(item.evidence?.length ? ["", "Evidence:", ...item.evidence.map((entry) => `- ${entry}`)] : []),
      ...(item.response ? ["", `Main ${item.response.action === "fixed" ? "fixed it" : "overruled it"}: ${item.response.reason}`] : []),
    ].join("\n"))
    // The bridge's settings, state and the newest messages of its exchange; a broken file reads as none.
    // Unchanged records re-render nothing (the footer's bridge line is keyed on them); without a
    // bridge set up they are read every 15 s, which `nurelcode bridge` in a terminal waits for.
    const bridgeRead = { at: 0, last: "" }
    const refreshBridge = async () => {
      if (!workspace) return
      bridgeRead.at = Date.now()
      const settings = await bridgeSettings(workspace).catch(() => undefined)
      const state = settings && await readBridgeState(workspace, settings).catch(() => undefined)
      const messages = settings && showing("bridge") ? await Promise.all((await listMessages(settings, { unreadable: true })).filter((item) => item.unreadable || [settings.as, ...settings.peers].includes(item.from)
        && [settings.as, ...settings.peers, "all"].includes(item.to)).slice(-200).map((item) => readMessage(settings, item).catch(() => undefined))).then((list) => list.filter(Boolean)) : []
      const text = JSON.stringify([settings, state, messages])
      if (lifecycle.disposed || text === bridgeRead.last) return
      bridgeRead.last = text
      setBridgeData({ settings, state, messages })
    }
    const bridgeTimer = setInterval(() => { if (showing("bridge") || bridgeData().settings || Date.now() - bridgeRead.at >= 15000) void refreshBridge() }, 3000)
    bridgeTimer.unref?.()
    rt.lifecycle.onDispose(() => clearInterval(bridgeTimer))
    const bridgeFailed = (error) => { rt.dialog.close(); setScreenNote({ text: error.message, variant: "error" }) }
    const bridgeDone = (message) => { rt.dialog.close(); setScreenNote({ text: message, variant: "success" }); void refreshBridge() }
    const setupBridge = () => {
      const current = bridgeData().settings
      promptOnce({ title: "Bridge · shared exchange folder", value: current?.exchange ?? "", placeholder: "/path/to/collab (a collab board folder; its messages folder is used)" }, (exchange) => {
        if (!exchange.trim().startsWith("/")) return bridgeFailed(new Error("Give the exchange as an absolute folder"))
        // Each next question opens after this Enter has been handled: on 1.4.3 the confirmed
        // dialog closes after its handler runs, and would close a dialog opened inside it.
        setTimeout(() => promptOnce({ title: "Bridge · peer names", value: current?.peers.join(", ") ?? "", placeholder: "claude (comma-separated, lowercase)" }, (peers) => {
          setTimeout(() => promptOnce({ title: "Bridge · peer tasks merge: auto or manual", value: current?.merge ?? "auto" }, (merge) => {
            const existing = Boolean(current)
            initBridge(workspace, { exchange: exchange.trim(), peers: peers.split(",").map((name) => name.trim()).filter(Boolean), as: current?.as ?? "nurel", merge: merge.trim() || "auto" })
              .then(() => bridgeDone(existing ? "Bridge settings saved; main follows them within seconds" : "Bridge set up. Restart nurelcode once so main gets its bridge tools"), bridgeFailed)
          }), 0)
        }), 0)
      })
    }
    const toggleBridge = () => {
      const current = bridgeData().settings
      if (!current) return setupBridge()
      setBridgeEnabled(workspace, current.enabled === false).then((next) => bridgeDone(next.enabled ? "Bridge on: main receives peer messages again" : "Bridge off: peer messages wait in the exchange"), bridgeFailed)
    }
    const writeToPeer = (row) => {
      const current = bridgeData().settings
      if (!current) return setupBridge()
      const to = row?.inbound ? row.who : current.peers[0]
      promptOnce({ title: `Write to ${to} as the user`, placeholder: "Your message to the peer; it is marked as from the user" }, (words) => {
        if (!words.trim()) return bridgeFailed(new Error("Type a message for the peer first"))
        postToBridge(current, { to, kind: "note", subject: row ? `Re: ${row.subject}` : "From the user", refs: row ? `#${row.number}` : undefined, by: "user", body: words.trim() })
          .then((number) => bridgeDone(`Posted #${number} to ${to}`), bridgeFailed)
      })
    }
    const showBridgeMessage = (row) => showInformation(`#${row.number} · ${row.kind}`, [`${row.inbound ? `${row.who} to ${row.to}` : `main to ${row.to}`}${row.time ? ` · ${new Date(row.time).toLocaleString()}` : ""}${row.refs ? ` · re ${row.refs}` : ""}`, "", row.subject, "", row.body ?? ""].join("\n"))
    function BridgeOverlay() {
      const ref = holdFocus()
      return <box ref={ref} focusable position="absolute" left={0} top={0} width="100%" height="100%" zIndex={100}>
        <BridgeScreen rt={rt} design={design} data={bridgeData} note={screenNote} onBack={closeScreen}
          onSetup={setupBridge} onToggle={toggleBridge} onWrite={writeToPeer} onOpen={showBridgeMessage} />
      </box>
    }
    function CouncilOverlay() {
      const ticks = useTick()
      const ref = holdFocus()
      return <box ref={ref} focusable position="absolute" left={0} top={0} width="100%" height="100%" zIndex={100}>
        <CouncilScreen rt={rt} design={design} tick={ticks} data={councilData} live={councilMembers} avatars={avatarFiles} cast={cast} pick={councilPick} onPick={setCouncilPick} urgency={councilUrgency} note={screenNote}
          onAdd={() => { addCouncilMember().catch(councilFailed) }} onEdit={editCouncilMember} onToggle={toggleCouncilMember} onFork={toggleCouncilFork}
          onAsk={askCouncil} onUrgency={cycleUrgency} onSettings={() => { editCouncilSettings().catch(councilFailed) }} onAcknowledge={acknowledgeCouncilObjection}
          onMember={showCouncilMember} onPost={showCouncilPost} onObjection={showObjection} onBack={closeScreen} />
      </box>
    }
    // /btw: a side question answered from a fork of main by the server, shown in a panel docked
    // beside the chat. Each request record is the only link: the server writes the consultation and
    // status onto it, and closing writes closeRequested (with pinned) for the server to cancel and
    // clean up. The panel holds the keys only while focused, so the chat beside it stays usable.
    const [btw, setBtw] = createSignal()
    const [btwRecords, setBtwRecords] = createSignal({})
    const btwFailed = (error) => notify("/btw", error.message, "error")
    const btwEntries = createMemo(() => (btw()?.entries ?? []).map((request) => {
      const records = btwRecords()[request.id] ?? {}
      const sessionID = records.consultation?.members?.[0]?.sessionID
      return { request, question: request.question, view: btwView({ request: records.request ?? request, consultation: records.consultation, turn: records.turn,
        messages: sessionID ? api.state.session.messages(sessionID) : [], partsOf: (id) => api.state.part(id) }) }
    }))
    // Answered and refused questions are final, so only the others are read again.
    const btwPolling = { busy: false }
    const refreshBtw = () => {
      // Nothing is allocated while no panel shows: each second's garbage costs the runtime a collection.
      if (!btw()?.entries.length) return
      const open = btwEntries().filter((entry) => !["answered", "refused"].includes(entry.view.status)).map((entry) => entry.request)
      if (!open.length || btwPolling.busy || lifecycle.disposed) return
      btwPolling.busy = true
      return councilStore().then(async (store) => {
        if (!store) return
        const read = await Promise.all(open.map(async (request) => {
          const saved = await store.records("council-requests").read(`${request.id}.json`)
          const id = saved?.consultation ?? (await listConsultations(store)).find((item) => item.key === request.id)?.id
          const consultation = id ? await readConsultation(store, id) : undefined
          const turn = consultation ? (await listTurns(store, consultation.id)).filter(Boolean).at(-1) : undefined
          return [request.id, { request: saved ?? request, consultation, turn }]
        }))
        const shown = new Set(btw()?.entries.map((request) => request.id))
        const next = Object.fromEntries([...Object.entries(btwRecords()), ...read].filter(([id]) => shown.has(id)))
        if (!lifecycle.disposed && JSON.stringify(next) !== JSON.stringify(btwRecords())) setBtwRecords(next)
      }).catch(() => {}).finally(() => { btwPolling.busy = false })
    }
    {
      const timer = setInterval(() => { void refreshBtw() }, 1000)
      rt.lifecycle.onDispose(() => clearInterval(timer))
    }
    // The server writes onto the same records, so the latest of each is merged under the store lock.
    const closeBtwRequests = (requests, pinned) => !requests.length ? Promise.resolve() : councilStore().then((store) => Promise.all(requests.map((request) => store?.withStoreLock(async (transaction) => {
      const name = `council-requests/${request.id}.json`
      const current = await transaction.readRecord(name, { optional: true })
      await transaction.writeRecord(name, { ...(current ?? request), closeRequested: true, pinned })
    })))).then(() => { if (pinned) notify("/btw", "Closed; the side session is kept", "info") }, btwFailed)
    const stepBtw = (action) => {
      const pinned = btw()?.pinned === true
      const next = btwStep(btw(), action)
      setBtw(next.panel)
      return closeBtwRequests(next.closed, pinned)
    }
    // A question shown here takes the dock (the Files panel waits underneath), and the keys only
    // when asked to: from its own dialog, or on a terminal too narrow to dock it beside the chat.
    const showBtw = (request, focus, followUp = false) => {
      setDock("btw")
      if (focus) stepFiles("leave")
      void stepBtw({ type: "ask", request, focus, followUp })
      void refreshBtw()
    }
    // Ctrl+X W or a click moves the keys into the panel, which takes the dock and the screen.
    const focusBtw = () => {
      rt.dialog.close()
      setScreenNote(undefined)
      leaveScreens()
      setDock("btw")
      stepFiles("leave")
      void stepBtw({ type: "focus" })
    }
    // An unpinned panel gives way to anything else that takes the screen or the dock; a pinned one waits underneath.
    createEffect(() => {
      if (screen() || filesPanel().open && dock() === "files") untrack(() => { void stepBtw({ type: "covered" }) })
    })
    // The same signal an inline /btw sends (below): the server opens the request now instead of at its next sweep.
    const signalBtw = (request) => Promise.resolve().then(() => api.client.tui.publish({ body: { type: EVENT_TYPES.command, properties: { command: `nurel.btw:${request.id}` } } })).catch(() => {})
    const askBtw = (value = "", source) => promptOnce({ title: "/btw · a side question", value, placeholder: "Answered from main's context; main's turn is untouched" }, (text) => {
      const question = text.trim()
      if (!question) {
        btwFailed(new Error("Type a side question"))
        return setTimeout(askBtw, 0)
      }
      // Urgent: the user is waiting for this answer, so it queues ahead of new team requests.
      publishCouncilRequest("btw", question, "urgent", source ? { spoken: true } : {}).then((request) => {
        rt.dialog.close()
        setScreenNote(undefined)
        showBtw(request, true, true)
        void signalBtw(request)
        if (source) readDraftReply(source, request.id, true)
      }, btwFailed)
    })
    // `/btw <question>` typed in the chat never reaches main: where this machine holds the project's
    // team records it is published here, as the dialog publishes its question, so it is saved even
    // while the runtime cannot be reached. Attached to a remote runtime, it goes to the server's
    // inline-commands plugin, which records it there; only a call that failed keeps it. Either way
    // the prompt keeps a line that was not taken (claimSubmit, above). The panel docks beside the
    // chat, which keeps the keys.
    const askBtwInline = (sessionID, question) => councilStore().then(async (store) => {
      // The runtime's client resolves a call that reached no server with no response.
      if (!store) return sendInline(sessionID, `/btw ${question}`).then((reply) => { if (!reply?.response) throw new Error("The runtime did not answer") })
      const request = await publishCouncilRequest("btw", question, "urgent")
      showBtw(request, rt.terminal.size().width < DOCK_MIN)
      void signalBtw(request)
    }).then(() => true, (error) => {
      notify("/btw", `${error.message}. Your question is kept: press Enter to ask it again.`, "error")
      return false
    })
    // Another client's /btw reaches the server's inline-commands plugin, which records it and sends
    // nurel.btw:<id>, as this UI's own requests do. The plugin confirms a goal sent from here with
    // nurel.goal:<id> (sendGoal, above).
    if (api.event?.on) {
      const stop = api.event.on(EVENT_TYPES.command, (event) => {
        sendGoal.heard(event.properties?.command)
        const id = /^nurel\.btw:(creq-[a-f0-9]{8})$/.exec(event.properties?.command ?? "")?.[1]
        if (!id || btw()?.entries.some((request) => request.id === id)) return
        councilStore().then((store) => store?.records("council-requests").read(`${id}.json`)).then((request) => {
          if (lifecycle.disposed || request?.kind !== "btw" || request.owner !== rt.route.sessionID()) return
          showBtw(request, rt.terminal.size().width < DOCK_MIN)
        }).catch(btwFailed)
      })
      if (typeof stop === "function") rt.lifecycle.onDispose(stop)
    }
    const sendBtw = () => {
      const entry = btwEntries().findLast((item) => item.view.answer)
      if (!entry) return notify("/btw", "No answer yet; send it once the answer arrives", "warning")
      // Main continues with the agent and model it last used.
      const latest = api.state.session.messages(entry.request.owner).findLast((message) => message.role === "user")
      return api.client.session.promptAsync({ sessionID: entry.request.owner, agent: latest?.agent ?? "nurel", ...(latest?.model ? { model: latest.model } : {}),
        parts: [{ type: "text", text: `[From /btw] Q: ${entry.question}\nA: ${entry.view.answer}` }] }).then((reply) => {
        if (reply?.error) throw new Error(`Main did not take the message: ${JSON.stringify(reply.error).slice(0, 200)}`)
        notify("/btw", "Sent to main", "success")
      }).catch(btwFailed)
    }
    const btwToCouncil = () => {
      const entry = btwEntries().at(-1)
      if (entry) publishCouncilRequest("council", entry.question, councilUrgency())
        .then(() => notify("Council", "Asked the council; members start within a few seconds", "success"), councilFailed)
    }
    // Docked on the right like the Files panel, and as wide; a terminal too narrow to dock it shows
    // it over the chat, and only while it holds the keys.
    function BtwDock() {
      const dimensions = useTerminalDimensions()
      const toggle = keys.matcher("nurel.btw")
      const held = () => btw()?.focused === true && !asking()
      const shape = () => panelView({ open: true, focused: held(), full: false }, dimensions().width - dockReserve().left - dockReserve().right)
      const [holder, setHolder] = createSignal()
      return <box ref={(element) => { setHolder(element); rt.clipboard.watch(element) }} focusable visible={shape().shown} position="absolute" left={dimensions().width - dockReserve().right - shape().width} top={0}
        width={shape().width} height={dimensions().height - dockReserve().bottom} zIndex={shape().full ? 100 : 90} onMouseDown={pressFocus(() => btw()?.focused, focusBtw)}>
        <Show when={held() && holder()}><PanelFocus holder={holder} /></Show>
        <BtwPanel rt={rt} design={design} width={() => shape().width} entries={btwEntries} pinned={() => btw()?.pinned === true} focused={held} note={screenNote}
          toggleKey={toggle} toggleLabel={keyHint(keys.print("nurel.btw"))}
          talk={() => talk()?.side ? talk() : undefined} onTalk={openBtwTalk} onInterrupt={interruptTalk}
          onSend={sendBtw} onAsk={() => askBtw()} onCouncil={btwToCouncil} onPin={() => { void stepBtw({ type: "pin" }) }} onLeave={() => { void stepBtw({ type: "leave" }) }}
          onClose={() => { void stepBtw({ type: "close" }) }} />
      </box>
    }
    // The Files panel browses the runtime's project folder, docked beside the chat or zoomed over it.
    // It holds focus only while focused, so the chat beside it stays usable and keeps its draft.
    // Hidden, it stays mounted at the size it last showed, keeping an open file.
    const askConfirm = (fields) => openDialog(() => <rt.dialog.Confirm title={fields.title} message={fields.message} onConfirm={fields.onConfirm} />)
    const [filePress, setFilePress] = createSignal()
    createEffect(() => {
      if (!filesPanel().focused || asking() || screen()) setFilePress(undefined)
    })
    const referenceFiles = (paths) => {
      if (!paths.length || rt.dialog.depth() || asking() || screen()) return
      const editor = chatEditor()
      if (!editor) return notify("Files", "Open a chat prompt to add a file reference.", "warning")
      const prefix = editor.plainText && !/\s$/.test(editor.plainText) ? " " : ""
      stepFiles("leave")
      void rt.input.pasteText(editor, `${prefix}${chatReferences(paths)} `).catch((error) => notify("Files", error.message, "warning"))
    }
    // Capture the path at press time. A tree refresh during the drag can put a
    // different file under the same row. Only the chat area accepts the drop.
    const startFilePress = (event, paths, click) => {
      if (event.button !== 0 || dockShapes().docks.files.full) return
      setFilePress({ paths, x: event.x, y: event.y, click, session: rt.route.sessionID() })
    }
    const endFilePress = (event) => {
      const held = filePress()
      if (!held) return
      event.stopPropagation?.()
      event.preventDefault?.()
      setFilePress(undefined)
      if (event.type !== "up" || held.session !== rt.route.sessionID() || !filesPanel().focused || asking() || rt.dialog.depth()) return
      if (event.y === held.y && Math.abs(event.x - held.x) <= 1) return held.click(event)
      const layout = dockShapes()
      if (!layout.docks.files.shown || layout.docks.files.full) return
      const room = layout.reserve
      if (event.x < room.left || event.x >= dockScreen().width - room.right || event.y < 0 || event.y >= dockScreen().height - room.bottom) return
      // The runtime can also dispatch this release to the message under the drop, opening
      // Message Actions. No dialog was open above. Check before the next input, while the
      // same session owns the drop, and leave NurelCode dialogs and asks alone.
      queueMicrotask(() => {
        if (lifecycle.disposed || !filesPanel().focused || held.session !== rt.route.sessionID() || asking() || screen()) return
        if (rt.dialog.depth() === 1 && !rt.dialog.current()) rt.dialog.close()
        referenceFiles(held.paths)
      })
    }
    const snapFiles = (side) => { raiseDock("files", side); filesDock.step(side) }
    // Docked, a line on the side toward the chat holds the edge that is dragged to size it, as the
    // terminal's border does.
    function FilesPanel(props) {
      const toggle = keys.matcher("nurel.files")
      const seen = createMemo((last) => props.shape().shown ? props.shape() : last ?? { ...props.shape(), width: 80, height: 24 })
      const [holder, setHolder] = createSignal()
      const [lit, setLit] = createSignal(false)
      const edge = () => seen().full ? undefined : { left: "right", right: "left", bottom: "top" }[seen().side]
      const inner = () => ({ width: Math.max(1, seen().width - (edge() && edge() !== "top" ? 1 : 0)), height: Math.max(1, seen().height - (edge() === "top" ? 1 : 0)) })
      const border = () => design().glyphs.border
      return <box ref={(element) => { setHolder(element); rt.clipboard.watch(element) }} focusable visible={props.shape().shown && !(seen().full && asking())} position="absolute"
        left={seen().x} top={seen().y} width={Math.max(1, seen().width)} height={Math.max(1, seen().height)} zIndex={seen().full ? 100 : 90}
        onMouseDown={pressFocus(() => filesPanel().focused, openFiles)} onMouseUp={props.drag.end} onMouseDrag={props.drag.move}>
        <Show when={filesPanel().focused && holder() && !asking()}><PanelFocus holder={holder} /></Show>
        <box border={edge() ? [edge()] : false} borderColor={lit() || props.drag.active() ? rt.colors.accent : filesPanel().focused ? rt.colors.primary : rt.colors.border}
          customBorderChars={{ topLeft: border().h, topRight: border().h, bottomLeft: border().h, bottomRight: border().h, horizontal: border().h, vertical: border().v,
            leftT: border().v, rightT: border().v, topT: border().h, bottomT: border().h, cross: border().h }} width={Math.max(1, seen().width)} height={Math.max(1, seen().height)}>
        <FilesScreen api={api} rt={rt} design={design} root={api.state.path.directory} remote={filesRemote} memory={filesMemory} note={screenNote} waiting={() => missionWaiting(missionView().current)}
          notify={notify} prompt={promptOnce} ask={askConfirm} shape={seen}
          width={() => inner().width} height={() => inner().height} focused={() => filesPanel().focused && props.shape().shown && !asking()} full={() => seen().full}
          toggleKey={toggle} toggleLabel={keyHint(keys.print("nurel.files"))}
          onEscape={() => stepFiles("back")} onLeave={() => stepFiles("leave")} onEnlarge={() => stepFiles("zoom")} onClose={() => stepFiles("hide")}
          onSnap={snapFiles} onSize={(delta) => stepDockSize("files", delta)} onSplit={splitDocks} onSwap={swapDocks} onZoom={() => stepFiles("zoom")} onHide={() => stepFiles("hide")} onChord={runChord}
          truecolor={truecolor} blocks={blocks} protocol={protocol()} findingsOf={findingsOf} onOpenImage={openImageFull} onCopyImage={copyImage} onTask={showShotTask}
          onReference={referenceFiles} onFilePress={startFilePress} onFileRelease={endFilePress} pressed={filePress}
          library={imageLibrary} onTags={editTags} onLink={fileLink} />
        </box>
        <DockEdge shape={seen} drag={props.drag} onLit={setLit} />
      </box>
    }
    // The terminal dock's commands. Opening it takes the keys from the other views; leaving gives
    // them back to the chat (a zoomed dock steps back beside it); hiding keeps the shells running.
    // The views drawn beside it stay (DOCKED), the terminal docked beside them; the others go.
    const openTerminal = () => {
      rt.dialog.close(); setScreenNote(undefined); stepFiles("leave")
      if (screen() && !DOCKED.includes(screen().name)) leaveScreens()
      if (btw()?.focused) void stepBtw({ type: "leave" })
      raiseDock("terminal")
      terminalDock.step("open")
      void terms.adopt().then(() => { if (!terms.list().length) void terms.open() })
    }
    const leaveTerminal = () => terminalDock.step("leave")
    const toggleTerminal = () => termDock().open && termDock().focused ? leaveTerminal() : openTerminal()
    const hideTerminal = () => terminalDock.step("hide")
    const snapTerminal = (side) => { raiseDock("terminal", side); terminalDock.step(side) }
    const sizeTerminal = (delta) => stepDockSize("terminal", delta)
    const zoomTerminal = () => terminalDock.step("zoom")
    const closeTerminal = () => {
      const shown = terms.current()
      if (!shown) return hideTerminal()
      const done = () => { terms.close(shown.key); if (!terms.list().length) hideTerminal() }
      if (shown.status !== "running") return done()
      // The question opens once the key that asked (Ctrl+X W in the dock) is handled.
      setTimeout(() => askConfirm({ title: "Close this terminal?", message: `${shown.title} is still running; closing it ends the shell${terms.remote ? ` on ${terms.where}` : ""}.`, onConfirm: done }), 0)
    }
    // The terminal switcher (Ctrl+X S in the dock, or the palette): an open tab to jump to, one
    // closed lately to open again, or a new shell or command; the dock then holds the keys. Each
    // acts once the dialog's Enter is handled: closed during it, the dialog hands focus back to
    // the chat prompt, which would take that Enter and send its draft.
    const switchTerminal = () => openDialog(() => <rt.dialog.Select title="Terminals" current={terms.current() ? `open:${terms.current().key}` : undefined}
      options={switcherOptions(terms.list(), terms.closed(), { home: process.env.HOME, leader: rt.input.leaderKey()?.label })} onSelect={(option) => setTimeout(() => pickTerminal(option.value), 0)} />)
    const pickTerminal = (value) => {
      if (value === "run") return runInTerminal()
      if (value === "new") void terms.open()
      if (value.startsWith("open:")) terms.select(value.slice("open:".length))
      if (value.startsWith("closed:")) void terms.reopen(Number(value.slice("closed:".length)))
      openTerminal()
    }
    // A command run as a tab of its own, named by it: its output stays there once it ends, and
    // Enter in the tab runs it again.
    const runInTerminal = () => promptOnce({ title: "Run in a new terminal tab", placeholder: "npm test" }, (text) => setTimeout(() => {
      if (text.trim()) void terms.open({ command: text.trim() })
      openTerminal()
    }, 0))
    // Any other view taking the keys or the screen takes them from the terminal.
    createEffect(() => { if (screen() || filesPanel().focused || btw()?.focused) untrack(() => { if (termDock().focused) leaveTerminal() }) })
    // The terminal holds the keys only while focused; a press on it gives them to it. Its hints say
    // where the keys go back to (the view beside it, else the chat) and, while it does not hold
    // them, where they are.
    function TerminalPanel(props) {
      const toggle = keys.matcher("nurel.terminal")
      const [holder, setHolder] = createSignal()
      const back = () => DOCKED.includes(screen()?.name) ? screen().name : "chat"
      return <box ref={(element) => { setHolder(element); rt.clipboard.watch(element) }} focusable visible={props.shape().shown && !(props.shape().full && asking())} position="absolute" left={props.shape().x} top={props.shape().y}
        width={Math.max(1, props.shape().width)} height={Math.max(1, props.shape().height)} zIndex={props.shape().full ? 110 : 80} onMouseDown={pressFocus(() => termDock().focused, openTerminal)}>
        <Show when={termDock().focused && holder() && !asking()}><PanelFocus holder={holder} /></Show>
        <Show when={props.shape().shown}>
          <TerminalDock rt={rt} design={design} terms={terms} shape={props.shape} focused={() => termDock().focused && !asking()} note={screenNote} drag={props.drag}
            toggleKey={toggle} toggleLabel={keyHint(keys.print("nurel.terminal"))} onSwitch={switchTerminal} onRun={runInTerminal}
            back={back} elsewhere={() => filesPanel().focused ? "files" : btw()?.focused ? "/btw" : back()}
            onLeave={leaveTerminal} onHide={hideTerminal} onFocus={openTerminal} onSnap={snapTerminal} onSize={sizeTerminal} onSplit={splitDocks} onSwap={swapDocks} onZoom={zoomTerminal} onClose={closeTerminal} onChord={runChord} />
        </Show>
      </box>
    }
    // A docked panel holding the keys takes the leader itself, so the runtime never sees the chord:
    // the panel offers each chord it does not use here, and NurelCode's own commands run on their
    // keys (Ctrl+X J in the Files panel opens the terminal, Ctrl+X F in the terminal the Files panel).
    // Each runs at once, while its key is handled: the keys after it in the same read go to the view
    // it opened, not the one it left. None opens a dialog (each closes any open).
    const runChord = (name) => {
      const commands = { "nurel.terminal": toggleTerminal, "nurel.files": openFiles, "nurel.mission": openMission, "nurel.workflow": openWorkflow, "nurel.council": openCouncil, "nurel.btw": focusBtw }
      const id = Object.keys(commands).find((key) => keys.get(key) === `<leader>${name}`)
      if (id) commands[id]()
    }
    // An edge dragged with the mouse sizes its strip, the divider between two panels their shares;
    // either is kept once the button comes up, and while it is dragged a layer over the whole screen
    // takes the pointer. The drags live here, not in the docks' component: the runtime draws
    // NurelCode's overlays again as their state changes, and each step of a drag changes it.
    const dockDrags = {
      advisor: dockDrag({ value: () => dockShapes().advisor.size,
        to: point => { const shape = dockShapes().advisor; return dragSize(shape.side, point, dockScreen(), shape.range) },
        onSize: size => advisorDock.size(dockShapes().advisor.side, size), onDone: advisorDock.keep }),
      ...Object.fromEntries(["files", "terminal"].map((id) => [id, dockDrag({ value: () => dockShapes().docks[id].size,
        to: (point) => { const layout = dockShapes(); const shape = layout.docks[id]; return dragSize(shape.side, point, layout.inner, shape.range) }, onSize: (size) => sizeDocks(id, size), onDone: keepDocks })])),
      divider: dockDrag({ value: dockSplit, to: (point) => { const divider = dockShapes().divider; return divider && dragSplit(divider, point) }, onSize: setDockSplit, onDone: () => keepSplit(dockSplit()) }),
    }
    // A press anywhere on the chat (its prompt, its messages, its sidebar) gives it the keys from the
    // docked panel holding them, as Ctrl+X J does from the terminal; the prompt took focus on the
    // press already. A press on a panel gives the keys to that panel.
    const panelHeld = createMemo(() => termDock().focused || filesPanel().focused || btw()?.focused === true)
    const pressChat = () => {
      setTerminalVisible(true)
      if (rt.dialog.depth() > 0) return
      if (termDock().focused) leaveTerminal()
      if (filesPanel().focused) stepFiles("leave")
      if (btw()?.focused) void stepBtw({ type: "leave" })
    }
    // Both docks sit in the room the chat made for them (layout.reserve, asked through an anchor box
    // that stays while the docks may show), or over the chat where the runtime's layout gives none.
    // Presses on the chat are heard through the same anchor, only while a panel holds the keys.
    function Docks() {
      const dimensions = useTerminalDimensions()
      const layout = createMemo(() => dockShapes(dimensions()))
      const [meetingBox, setMeetingBox] = createSignal()
      createEffect(() => {
        if (layout().advisor.full && panelHeld()) advisorDock.step("hide")
      })
      const [anchor, setAnchor] = createSignal()
      const none = { left: 0, right: 0, bottom: 0 }
      createEffect(() => {
        const room = layout().reserve
        setDockReserve(anchor() && rt.layout.reserve(anchor(), room) ? room : none)
      })
      createEffect(() => {
        if (anchor() && (panelHeld() || optionMode() && !terminalVisible())) onCleanup(rt.layout.onPress(anchor(), pressChat))
      })
      // Text selected on the chat or the home screen is copied through the same anchor, found again
      // as the layout changes.
      createEffect(() => {
        if (anchor() && layout()) onCleanup(rt.clipboard.watchScreen(anchor()))
      })
      createEffect(() => rt.prefs.sidebarAside(dockReserve().left + dockReserve().right > 0))
      onCleanup(() => { if (anchor()) rt.layout.reserve(anchor(), none); setDockReserve(none); rt.prefs.sidebarAside(false) })
      return <>
        <box ref={setAnchor} position="absolute" left={0} top={0} width={1} height={1} visible={false} />
        <Show when={layout().advisor.shown && talk()?.advisor && !asking() && !screen() && !rt.dialog.depth()}>
          <box ref={setMeetingBox} focusable position="absolute" left={layout().advisor.x} top={layout().advisor.y} width={layout().advisor.width} height={layout().advisor.height}
            zIndex={layout().advisor.full ? 115 : 85} backgroundColor={rt.colors.backgroundPanel}>
            <Show when={layout().advisor.full && meetingBox()}><PanelFocus holder={meetingBox} /></Show>
            <AdvisorPanel rt={rt} shape={() => layout().advisor} drag={dockDrags.advisor} current={talk}
              tab={advisorTab} select={setAdvisorTab} unread={unreadAdvice} stop={endTalk} add={addBrief}
              collapse={() => advisorDock.step("hide")}
              zoom={() => advisorDock.step(layout().advisor.full && !advisorDock.state().full ? "hide" : "zoom")} />
          </box>
        </Show>
        <Show when={termDock().open}><TerminalPanel shape={() => layout().docks.terminal} drag={dockDrags.terminal} /></Show>
        <Show when={filesMounted()}><FilesPanel shape={() => layout().docks.files} drag={dockDrags.files} /></Show>
        <Show when={layout().divider}>{(divider) => <DockDivider divider={divider} drag={dockDrags.divider} theme={() => rt.colors} glyphs={() => design().glyphs} />}</Show>
        <Show when={!(layout().tabs?.full && asking()) && layout().tabs}>{(tabs) => <DockTabs tabs={tabs} theme={() => rt.colors} glyphs={() => design().glyphs} click={rt.input.click} labels={{ files: "Files", terminal: "Terminal" }}
          hint={() => { const key = keyHint(keys.print(`nurel.${tabs().ids.find((id) => id !== tabs().active)}`)); return key ? `${key} switch` : "" }}
          onPick={(id) => id === "files" ? openFiles() : openTerminal()} />}</Show>
      </>
    }
    // Mounted while a docked panel (Files or /btw) is focused: holds focus on the panel (or the Files
    // editor) and gives it back to the chat when the panel leaves the keys.
    function PanelFocus(props) {
      const ref = holdFocus()
      createEffect(() => ref(props.holder()))
      return null
    }
    // `o` in the Changes view shows the file in the Files view, its folders opened.
    function ChangesOverlay() {
      const ref = holdFocus()
      const openFile = (file) => {
        const parts = file.split("/").slice(0, -1)
        filesMemory.expanded = [...new Set([...filesMemory.expanded, ...parts.map((_, index) => parts.slice(0, index + 1).join("/"))])]
        filesMemory.selected = file
        openFiles()
      }
      return <box ref={ref} focusable position="absolute" left={0} top={0} width="100%" height="100%" zIndex={100}>
        <ChangesScreen api={api} rt={rt} design={design} root={api.state.path.directory} waiting={() => missionWaiting(missionView().current)} note={screenNote} onOpenFile={openFile} onBack={closeScreen} />
      </box>
    }
    // What attributes each listening process (src/ui/services-model.js serviceRows): this UI's
    // process, its terminal tabs' shells, the team's tasks, the agent behind each known session
    // (main's own, and the helpers it started) and the command an agent's Bash call ran.
    const serviceContext = () => {
      const sessionID = rt.route.sessionID()
      const helpers = Object.entries(specialistSessions(roster, callsOf(sessionID))).flatMap(([agent, ids]) => ids.map((id) => [id, agent]))
      return { self: process.pid, home: homedir(), tasks: teamView().tasks, gallery: galleryInfo() && { ...galleryInfo(), shared: galleryShared() },
        terminals: terms.list().map((terminal, index) => ({ pid: terminal.handle?.pid, index: index + 1, title: tabLabel({ title: terminal.title, screenTitle: terminal.screen?.title }), key: terminal.key })),
        agents: Object.fromEntries([...helpers, ...sessionID ? [[sessionID, "main"]] : []]), calls: (session, call) => bashCall(session, call)?.state?.input?.command }
    }
    // The call among the session's latest 200 messages the UI holds, newest first.
    const bashCall = (session, call) => call ? api.state.session.messages(session).slice(-200).reverse().flatMap((message) => api.state.part(message.id)).find((part) => part.type === "tool" && part.callID === call) : undefined
    // Cancellation can leave the last tool without a terminal part update.
    createEffect(() => {
      const calls = activeCalls()
      if (!calls.size) return
      const next = new Map([...calls].filter(([, call]) => sessionState(call.sessionID) !== "idle"))
      if (next.size !== calls.size) setActiveCalls(next)
    })
    // An agent's Bash call ending may have started or stopped a server: the list reads soon after.
    rt.lifecycle.onDispose(api.event.on("message.part.updated", (event) => {
      const part = event.properties?.part
      if (part?.type === "tool" && part.sessionID && part.id && part.tool) {
        const active = untrack(activeCalls)
        const running = part.state?.status === "running"
        if (running !== active.has(part.id)) {
          const next = new Map(active)
          if (running) next.set(part.id, { type: part.type, sessionID: part.sessionID, id: part.id, messageID: part.messageID, tool: part.tool, state: { status: part.state.status } })
          if (!running) next.delete(part.id)
          if (next.size > 128) next.delete(next.keys().next().value)
          setActiveCalls(next)
        }
      }
      if (part?.type === "tool" && part.tool === "bash" && ["completed", "error"].includes(part.state?.status) && (showing("services") || sidebarShown() > 0)) setTimeout(services.refresh, 300)
      if (part?.type === "tool" && ["workflow_app_view", "workflow_blender", "workflow_godot"].includes(part.tool) && part.state?.status === "completed" && (showing("screens") || showing("workflow"))) setTimeout(readShots, 300)
    }))
    // Over SSH and inside tmux NurelCode copies each mouse selection (rt.clipboard): the note says
    // where it went, never a copy that may not have reached the user's clipboard.
    rt.clipboard.onSelection((result) => {
      if (lifecycle.disposed) return
      const note = selectionNote(result, mac() ? undefined : sshService)
      notify("Copy", note.text, note.variant)
    })
    // Where the chat names the runtime's paste key for pictures (pasteHint): over SSH only while the
    // companion reads the Mac's clipboard for that key (pasteFromMac above). Display only: the paste
    // itself is untouched.
    const pasteHints = createMemo(() => pasteHint({ key: rt.nativeKey(TUI_COMMANDS.paste), env: process.env, ssh: Boolean(sshService), mac: macOffers("clipboard.read") }))
    // While the stored choice hides the session's sidebar (the user's, or the one saved on the machine
    // the session runs on), the chat names the runtime's key that shows it again; none when it is unbound.
    const sidebarKey = rt.nativeKey(TUI_COMMANDS.sidebar)
    const sidebarHint = () => sidebarKey && rt.prefs.sidebarHidden() ? `${sidebarKey} sidebar` : undefined
    // What NurelCode has of a service's output: its terminal tab's screen, the file it writes to,
    // or what its agent's Bash call printed before it returned.
    const serviceLog = async (row) => {
      const terminal = row.origin.terminal && terms.list().find((item) => item.key === row.origin.terminal)
      if (terminal?.screen) {
        const lines = terminal.screen.text()
        return { source: `terminal ${terms.list().indexOf(terminal) + 1}'s screen`, lines: lines.slice(0, lines.findLastIndex((line) => line) + 1) }
      }
      if (row.outputs.length) return { source: row.outputs[0], lines: await readTail(row.outputs[0]) }
      const output = row.origin.call && bashCall(row.origin.session, row.origin.call)?.state?.output
      if (typeof output === "string") return { source: "what its Bash call printed", lines: output.split(/\r?\n/).slice(-40) }
      return undefined
    }
    const copyService = (text, what) => copyOut("Services", [{ label: what, text }], (result) => copiedNote(result, what, text))
    // n shares a service on the network after asking (src/lan-share.js: one of this machine's
    // network addresses, chosen in the dialog, forwarded to the service's loopback one), or stops
    // its share. The addresses and the firewall are read afresh for the dialog.
    const shareService = (row) => {
      // The review gallery's own share (o over SSH in /screens) stops here too; n never starts one.
      if (row.origin.gallery && row.network?.kind === "shared") return stopGalleryShare()
      if (row.network?.kind === "shared") return void services.unshare(row).then(() => notify("Services", `Stopped sharing ${row.name} on :${row.port} on your network`, "success"))
      void services.readNetwork().then((network) => {
        if (lifecycle.disposed) return
        const refusal = shareRefusal(row, network.addresses[0]?.address)
        if (refusal) return notify("Services", refusal, "warning")
        openDialog(() => <ShareDialog rt={rt} design={design} row={row} addresses={network.addresses} firewall={network.firewall} onShare={(address) => startServiceShare(row, address)} />)
      })
    }
    // Once a share listens, the note says where to open it (and, the firewall read again, whether
    // other devices can), for 20 s, and its address goes to the clipboard; a copy nothing confirms
    // opens the Copy panel with the note instead. A share that did not start says why.
    const startServiceShare = (row, address) => services.share(row, address).then(async (share) => {
      if (!share || lifecycle.disposed) return
      const [network, copy] = await Promise.all([services.readNetwork(), rt.clipboard.copy(share.url).catch(() => undefined)])
      if (lifecycle.disposed) return
      const note = shareNote(row, share, network.firewall, copy)
      notify("Services", note.text, note.variant, 20000)
      if (!copy?.confirmed) showCopy("Services · shared on your network", [{ label: "network URL", text: share.url }], `${note.text} ${copyStatus(copy, process.env)}`)
    }, (error) => { if (!lifecycle.disposed) notify("Services", shareFailure(row, address.address, error), "error", 20000) })
    // Enter shows every field of a service in the Copy panel, which copies any of them (or the mouse selects it).
    const showService = (row, forward) => showCopy(`Services · ${row.name} on :${row.port}`, [{ label: "URL", text: row.url },
      ...row.network ? [{ label: row.network.kind === "shared" ? "network (shared by NurelCode)" : "network", text: row.network.url }] : [],
      ...row.network?.kind === "shared" ? [{ label: "firewall", text: firewallNote(services.firewall(), row.network.port) }] : [],
      ...row.mac ? [{ label: "on your Mac", text: row.mac.url }] : [],
      ...forward ? [{ label: "forward it to your machine", text: forward }] : [], { label: "port", text: String(row.port) }, { label: "pid", text: String(row.pid) },
      { label: "listens on", text: row.addresses.join(", ") }, { label: "command", text: row.command },
      { label: "started by", text: [row.origin.label, row.origin.command].filter(Boolean).join(" · ") }, { label: "folder", text: row.cwd },
      ...row.outputs.map((file) => ({ label: "log", text: file }))].filter((item) => item.text), copyStatus(undefined, process.env))
    // The ports listed are this machine's; a TUI attached to a server elsewhere opens its terminals there.
    const servicesElsewhere = () => terms.remote && !/^(?:127\.|localhost|\[::1\])/.test(terms.where) ? terms.where : undefined
    // t opens a terminal tab in the folder a service runs in, docked beside the view, holding the keys.
    const terminalAt = (row) => {
      if (!row.cwd) return notify("Services", `NurelCode does not know the folder pid ${row.pid} runs in`, "warning")
      if (servicesElsewhere()) return notify("Services", `The terminal runs on ${servicesElsewhere()}, not on this machine where ${row.name} runs`, "warning")
      void terms.open({ cwd: row.cwd, title: `${row.name} :${row.port}` })
      openTerminal()
    }
    // Only what NurelCode or its agents started for this project stops, after asking, and only
    // while it is still that process (src/services.js stopService checks again before each signal).
    const stopServiceRow = (row) => {
      if (!row.owned) return notify("Services", row.origin.kind === "self" ? "That is NurelCode itself." : `NurelCode did not start pid ${row.pid}: stop it where it runs.`, "warning")
      const stop = () => {
        const context = { ...serviceContext(), root: services.root(), key: projectKey(services.root()) }
        stopService(row.service, { allowed: (current) => stoppable(originOf(current, context)) }).then((result) => {
          notify("Services", result.gone ? `pid ${row.pid} had already stopped` : result.stopped ? `Stopped ${row.name} on :${row.port}${result.forced ? " (it ignored TERM: killed)" : ""}`
            : result.refused ? `pid ${row.pid} outlived TERM and is no longer what NurelCode started, so it was not killed` : `pid ${row.pid} did not stop`, result.stopped ? "success" : "error")
          services.refresh()
        }, (error) => notify("Services", error.message, "error"))
      }
      askConfirm({ title: `Stop ${row.name} on :${row.port}?`, message: `pid ${row.pid} · started by ${row.origin.label} · ${row.where.label}.\nIt gets TERM, then KILL if it still runs after 3 s.`,
        onConfirm: () => setTimeout(stop, 0) })
    }
    // The app view's check of a service, as main's workflow_app_view takes it: a headless browser's
    // screenshot (kept in .nurel/screenshots) with what the page reported.
    const checkService = async (row) => {
      const { findBrowser, localURL, viewApp } = await import("./app-view.js")
      const { managedBrowser } = await import("./plugins/browser/install.js")
      const url = await Promise.resolve().then(() => localURL(row.url)).catch((error) => error)
      if (url instanceof Error) return notify("Services", `${url.message}; the app view checks local servers only`, "warning")
      const browser = await findBrowser() ?? (process.env.NURELCODE_BROWSER ? undefined : await managedBrowser())
      if (!browser) return notify("Services", "The app view has no browser here yet: ask main to check the app once (it installs NurelCode's browser after asking), or set NURELCODE_BROWSER.", "warning")
      notify("Services", `Checking ${url} in the app view…`, "info")
      const view = await viewApp(url, { browser })
      const file = (await saveFrames(services.root(), [view.png])).files[0]
      await recordShot(services.root(), path.basename(file, ".png"), { source: "services", agent: "you", url: view.url, requested: url, title: view.title, viewport: { width: view.width, height: view.height },
        question: null, description: null, consoleErrors: view.consoleErrors, consoleWarnings: view.consoleWarnings, pageErrors: view.pageErrors, failedRequests: view.failedRequests })
      const problems = [...view.pageErrors.map((text) => `exception: ${text}`), ...view.consoleErrors.map((text) => `console: ${text}`), ...view.failedRequests.map((text) => `request: ${text}`)]
      showInformation(`App view · ${view.url}`, [`Title: ${view.title || "(none)"}`, `Screenshot: ${file}`, "",
        problems.length ? `${problems.length} problem${problems.length === 1 ? "" : "s"} reported:` : "The page reported no errors.", ...problems.slice(0, 12)].join("\n"))
    }
    // A plugin's add installs it after asking; remove deletes what add installed, after asking too. A
    // model-backed plugin's add chooses its model as the agent manager's Add a helper does; one a Nurel
    // Connect role backs is the gateway's to serve.
    const addPlugin = (plugin) => {
      if (plugin.installed) return notify("Plugins", `${plugin.title} is installed; nothing to add`, "info")
      if (plugin.needs?.model) return addMediaHelper(plugin.id)
      if (!plugin.needs?.install) return notify("Plugins", plugin.state === "ready" ? `${plugin.title} is served by Nurel Connect; nothing to add` : `${plugin.title} is not set up by NurelCode: ${plugin.detail}`, plugin.state === "ready" ? "info" : "warning")
      askConfirm({ title: `Add the ${plugin.id} plugin?`, message: `Installs ${plugin.needs.install}.\n${plugin.detail}\nNo root is needed; agents get its tools once NurelCode reloads.`,
        onConfirm: () => setTimeout(() => plugins.add(plugin.id), 0) })
    }
    const removePlugin = (plugin) => {
      if (!plugin.needs?.install && !plugin.backing?.specialist) return notify("Plugins", `${plugin.title} has no helper of NurelCode's to remove${plugin.backing ? `: ${backingLine(plugin.backing)} backs it` : ""}`, "info")
      askConfirm({ title: `Remove the ${plugin.id} plugin?`, message: plugin.needs?.install ? `Deletes what nurelcode plugin add ${plugin.id} installed. A browser, Blender or Godot found elsewhere on this machine stays.`
        : `Turns the ${plugin.backing.specialist} helper off; its model and settings stay in your agents, where Manage agents can remove it.`,
        onConfirm: () => setTimeout(() => plugins.remove(plugin.id), 0) })
    }
    function PluginsOverlay() {
      return <ViewBox>{(dimensions) => <PluginsScreen rt={rt} design={design} plugins={plugins} note={screenNote} dimensions={dimensions} active={viewActive}
        onChord={runChord} onKeys={showKeyHints} onAdd={addPlugin} onRemove={removePlugin} onBack={closeScreen} />}</ViewBox>
    }
    function ServicesOverlay() {
      return <ViewBox>{(dimensions) => <ServicesScreen rt={rt} design={design} services={services} note={screenNote} ssh={sshService} waiting={() => missionWaiting(missionView().current)}
        dimensions={dimensions} active={viewActive} onChord={runChord} onKeys={showKeyHints} elsewhere={servicesElsewhere()}
        logOf={serviceLog} onCopy={copyService} onShow={showService} onTerminal={terminalAt} onShare={shareService} onStop={stopServiceRow} onBack={closeScreen}
        opener={serviceOpener} onOpen={openService}
        onCheck={(row) => { checkService(row).catch((error) => notify("Services", `The app view could not check ${row.url}: ${error.message}`, "error")) }} />}</ViewBox>
    }
    // What the screenshots gallery and the image viewer need: a review's findings (the team view's
    // for a review it shows, else its verdict record, read once), a task's details, a file a finding
    // names opened in the Files panel at its line, and full size: this machine's image viewer, or
    // over SSH (or with none) the review gallery's page, its address copied with the ssh command
    // that forwards it.
    const [verdicts, setVerdicts] = createSignal({})
    const verdictReads = new Set()
    const findingsOf = (shot) => {
      const id = shot?.review?.id
      if (!id) return undefined
      const shown = teamView().tasks.find((task) => task.review?.id === id)?.review?.verdict
      if (shown) return shown.findings
      if (!verdictReads.has(id) && workspace) {
        verdictReads.add(id)
        void teamStore(workspace, { initialize: false }).then((store) => store.records("review-verdicts").read(`${id}.json`)).then((verdict) => {
          if (typeof verdict?.findings === "string" && !lifecycle.disposed) setVerdicts((value) => ({ ...value, [id]: verdict.findings }))
        }, () => {})
      }
      return verdicts()[id]
    }
    const showShotTask = (task) => showTask(teamView().tasks.find((item) => item.id === task.id) ?? { id: task.id, title: task.title, agent: task.agent, state: task.state })
    const openFileAt = (ref) => {
      if (filesMemory.open) filesMemory.open(ref)
      else filesMemory.pending = ref
      openFiles()
    }
    const revealShot = (shot, frame) => openFileAt({ path: `.nurel/screenshots/${shot.frames[Math.min(frame, shot.frames.length - 1)].name}` })
    const imageViewer = () => desktopOpener()
    const openDesktop = () => {
      const runDesktop = (action, input) => {
        rt.dialog.close()
        if (action === "show") notify("WSL desktop", "Checking Windows and Linux tools…", "info")
        return import("./desktop.js").then(module => module.desktop(action, input, services.root()))
          .catch(error => error.message).then(result => {
            if (!lifecycle.disposed) showInformation("WSL desktop", result)
          })
      }
      selectOnce({ title: "WSL desktop · trusted projects only", options: [
        { title: "Check desktop support", value: "show", description: "Editors, browser, graphics and audio" },
        { title: "Open project folder", value: "folder" },
        ...imageViewer() === "windows" ? [{ title: "Paste Windows image", value: "paste", description: "Attach a screenshot to the current draft" }] : [],
        { title: "Open Godot editor", value: "godot" },
        { title: "Play Godot project", value: "play" },
        { title: "Open Blender", value: "blender" },
        { title: "Preview local services", value: "services" },
      ], onSelect: ({ value }) => {
        if (value === "paste") {
          rt.dialog.close()
          const editor = chatEditor()
          const session = rt.route.sessionID()
          if (!editor) return notify("Paste", "Open a chat draft first.", "warning")
          return windowsAction("image").then(async data => {
            if (lifecycle.disposed || chatEditor() !== editor || rt.route.sessionID() !== session) return
            if (!data || data === "oversize") return notify("Paste", data ? "Clipboard picture exceeds 16 MB." : "Copy a Windows screenshot first.", "warning")
            const bytes = Buffer.from(data, "base64")
            if (bytes.toString("hex", 0, 8) !== "89504e470d0a1a0a") throw new Error("Windows did not return a PNG.")
            const kept = await saveFromMac({ name: "clipboard.png", bytes, workspace: services.root() })
            if (!lifecycle.disposed && chatEditor() === editor && rt.route.sessionID() === session) await rt.input.pasteText(editor, kept.file)
          }).catch(error => notify("Paste", error.message, "warning"))
        }
        if (value === "services") {
          rt.dialog.close()
          return openServices()
        }
        if (["blender", "godot", "play"].includes(value)) {
          rt.dialog.close()
          return promptOnce({ title: value === "blender" ? "Project .blend file, or blank for Blender" : "Godot project directory",
            value: value === "blender" ? "" : ".", placeholder: "Relative to this project" }, text => runDesktop(value, text || undefined))
        }
        return runDesktop(value)
      } })
    }
    // Tells whether target opened in this machine's viewer or browser, was handed off unconfirmed or
    // failed, and resolves openLocally's outcome.
    const viewLocally = (target, what, title = "Screens") => openLocally(imageViewer(), target).then((outcome) => {
      if (lifecycle.disposed) return outcome
      if (outcome.state === "opened") notify(title, `Opened ${what}`, "success")
      if (outcome.state === "handed-off") notify(title, `Asked to open ${what}; it has not confirmed it opened`, "warning")
      if (outcome.state === "failed") notify(title, `Could not open ${what}: ${outcome.reason}`, "error")
      return outcome
    })
    // ^d and ^u in Files: a download link or a folder's manager page served by the gallery's server, in a panel with
    // every way to reach it from the machine the user sits at (src/ui/file-links-model.js): the Mac
    // companion's browser or this machine's, the link copied, the ssh -L command, the network share
    // (the gallery's own, after asking) and for a download scp. ^u opens its manager page at once in
    // the Mac companion's browser or this machine's, where either can take it. A panel attached to a
    // runtime elsewhere cannot serve the files, and offers scp alone.
    const fileLink = (request) => {
      if (request.elsewhere) {
        const panel = linkElsewhere({ kind: request.kind, relative: request.path, folder: request.folder, reason: request.elsewhere, absolute: path.join(request.root, request.path), server: servicesElsewhere()?.replace(/:\d+$/, "") })
        return openDialog(() => <FileLinkDialog theme={() => rt.colors} glyphs={() => design().glyphs} rt={rt} panel={panel} run={() => copyLink(panel.texts.scp, "scp command")} />)
      }
      void openGallery().then((server) => server.links.create(request).then((made) => showFileLink(server, made, request, undefined, true)))
        .catch((error) => { if (!lifecycle.disposed) notify("Files", error.message, "warning") })
    }
    const copyLink = (text, what) => rt.clipboard.copy(text).then((result) => result.confirmed ? { text: copiedNote(result, what, text), variant: "success" }
      : { text: copyStatus(result, process.env), variant: "warning" }, (error) => ({ text: `Could not copy the ${what}: ${error.message}`, variant: "error" }))
    const showFileLink = (server, made, request, status, opening = false) => {
      if (lifecycle.disposed) return
      const lan = galleryShareRefusal(services.lan()) ? undefined : services.lan()
      const panel = linkPanel({ link: made, port: server.port, shared: galleryShared(), ssh: sshService, mac: macOffers("service.open"), browser: !sshService && Boolean(imageViewer()),
        lan, absolute: path.join(request.root, made.relative), firewall: services.firewall(), limit: server.links.limit })
      const what = made.kind === "manage" ? `the file manager for ${made.relative || "the project folder"}` : `the link to ${made.relative || made.name}`
      const start = opening ? panel.start : undefined
      const actions = {
        copy: () => copyLink(panel.texts.copy, "link"),
        forward: () => copyLink(panel.texts.forward, "ssh -L command"),
        scp: () => copyLink(panel.texts.scp, "scp command"),
        "open-here": () => openLocally(imageViewer(), panel.items[0].text).then((outcome) => linkOpenedHere(made, outcome)),
        "open-mac": () => link.request("service.open", { port: server.port, host: "localhost", path: made.href }, { timeout: 20000 }).then(
          (reply) => ({ text: linkOpened(made, { mac: true, url: reply.url }), variant: "success" }),
          (error) => ({ text: `It did not open on your Mac (${error.message}): f copies the ssh -L command to run on your Mac, then c copies the link to open there`, variant: "warning" })),
        limit: () => {
          rt.dialog.close()
          setTimeout(() => promptOnce({ title: "Files · upload limit per file on this machine (MB)", value: String(gallery.uploadLimitMB),
            placeholder: "Whole MB or default for 1024 MB" }, async (text) => {
            rt.dialog.close()
            const status = await updateRegistry(filename, (registry) => updateMachine(registry, { "upload-limit-mb": text.trim().toLowerCase() }), { machine: true })
              .then((saved) => {
                gallery.uploadLimitMB = saved.machine?.uploadLimitMB ?? MACHINE_DEFAULTS.uploadLimitMB
                return { text: `Upload limit saved at ${gallery.uploadLimitMB} MB per file. Reload the browser page to use it.`, variant: "success" }
              }, (error) => ({ text: error.message, variant: "error" }))
            showFileLink(server, made, request, status)
          }), 0)
        },
        revoke: () => {
          server.links.revoke(made.token)
          rt.dialog.close()
          notify("Files", `Revoked ${what}`, "success")
        },
        unshare: () => {
          rt.dialog.close()
          stopGalleryShare()
          setTimeout(() => showFileLink(server, made, request), 0)
        },
        share: () => {
          rt.dialog.close()
          const question = linkShareQuestion(lan, server.port)
          askConfirm({ title: question.title, message: question.message, onConfirm: () => setTimeout(() => {
            if (lifecycle.disposed) return
            // Writable, as its question says: its managers upload and change files there.
            server.share(lan, { writable: true }).then(async (share) => {
              if (lifecycle.disposed) return
              setGalleryShared(share)
              services.refresh()
              await services.readNetwork()
              showFileLink(server, made, request, { text: `Shared on ${share.host}:${share.port} while NurelCode runs; n again stops it`, variant: "success" })
            }, (error) => { if (!lifecycle.disposed) notify("Files", `Could not share NurelCode's links on ${lan}: ${error.message}`, "error") })
          }, 0) })
        },
      }
      const pending = start && actions[start]()
      openDialog(() => <FileLinkDialog theme={() => rt.colors} glyphs={() => design().glyphs} rt={rt} panel={panel} pending={pending} run={(action) => actions[action]()}
        status={status ?? (start ? { text: panel.opening, variant: "info" } : panel.reach && { text: panel.reach, variant: "info" })} />)
    }
    // The gallery's address: its network share's while one runs, else, here, the browser opens it;
    // over SSH (or with no browser) it is copied with the ssh command that forwards it, and `why`
    // says why it is not shared on the network.
    const openGalleryPage = (shot, why) => openGallery().then(async (server) => {
      if (lifecycle.disposed) return
      if (galleryShared()) return showGalleryAddress(galleryShared(), shot)
      const url = `${server.url}${shot ? `#${shot.id}` : ""}`
      // With a Mac companion the page opens in the Mac's browser, its port forwarded through ssh.
      const page = new URL(url)
      const opened = macOffers("service.open") && await link.request("service.open", { port: server.port, host: "localhost", path: `${page.pathname}${page.search}${page.hash}` }, { timeout: 20000 })
        .then((reply) => {
          if (!lifecycle.disposed) notify("Screens", `Opened the review gallery on your Mac at ${reply.url}`, "success")
          return true
        }, (error) => {
          if (!lifecycle.disposed) notify("Screens", `The review gallery did not open on your Mac (${error.message})`, "warning")
          return false
        })
      if (lifecycle.disposed || opened) return
      // A browser here that does not take the page leaves its address copied, saying why.
      const here = !sshService && imageViewer() ? await openLocally(imageViewer(), url) : undefined
      if (lifecycle.disposed) return
      if (here?.state === "opened") return notify("Screens", "Opened the review gallery in your browser", "success")
      if (here?.state === "handed-off") return notify("Screens", `Sent the review gallery to your browser; it has not confirmed it opened. If nothing appeared, open ${url}`, "warning")
      const forward = sshService ? forwardCommand({ port: server.port, addresses: ["127.0.0.1"] }, sshService) : undefined
      const failed = here && `It did not open in your browser (${here.reason})`
      return rt.clipboard.copy(url).then((result) => {
        if (lifecycle.disposed) return
        if (result.confirmed) return notify("Screens", `${failed ? `${failed} · ` : ""}Review gallery ${url}${forward ? ` · forward it first: ${forward}` : ""} · ${result.via === "mac" ? "address copied to your Mac's clipboard" : `address copied with ${result.via}`}`, failed ? "warning" : "success")
        showCopy("Screens · copy", [{ label: "review gallery address", text: url }, ...forward ? [{ label: "forward it to your machine first", text: forward }] : [], ...why ? [{ label: "not on your network", text: why }] : [],
          ...failed ? [{ label: "not opened here", text: failed }] : []], copyStatus(result, process.env))
      }, (error) => { if (!lifecycle.disposed) notify("Screens", `Could not copy the review gallery address: ${error.message}`, "error") })
    }, (error) => { if (!lifecycle.disposed) notify("Screens", `The review gallery could not start: ${error.message}`, "error") })
    // Over SSH, o offers the review gallery on this machine's network address (src/lan-share.js
    // lanAddress, the address n in /services shares on) after asking: the gallery itself listens
    // there, read-only, with its token, and its address shows in the Copy panel for the terminal to
    // open or the mouse to select. o again stops it, as do n on its /services row and NurelCode
    // exiting. Without a network address it falls back to the address to forward.
    const shareGalleryPage = (shot) => {
      if (lifecycle.disposed) return
      if (galleryShared()) return stopGalleryShare()
      const lan = services.lan()
      const refusal = galleryShareRefusal(lan)
      if (refusal) return void openGalleryPage(shot, refusal)
      void openGallery().then((server) => {
        if (lifecycle.disposed) return
        const question = galleryShareQuestion(lan, server.port)
        askConfirm({ title: question.title, message: question.message, onConfirm: () => setTimeout(() => {
          if (lifecycle.disposed) return
          server.share(lan).then((share) => {
            if (lifecycle.disposed) return
            setGalleryShared(share)
            services.refresh()
            showGalleryAddress(share, shot)
          }, (error) => { if (!lifecycle.disposed) notify("Screens", `Could not share the review gallery on ${lan}: ${error.message}`, "error") })
        }, 0) })
      }, (error) => { if (!lifecycle.disposed) notify("Screens", `The review gallery could not start: ${error.message}`, "error") })
    }
    const stopGalleryShare = () => {
      if (lifecycle.disposed) return
      const share = galleryShared()
      if (!share) return
      setGalleryShared(undefined)
      void gallery.server?.unshare().then(() => {
        if (lifecycle.disposed) return
        services.refresh()
        notify("Screens", `Stopped sharing the review gallery on ${share.host}:${share.port}: o over SSH shares it again`, "success")
      })
    }
    // The shared gallery's address in the Copy panel, also when the clipboard surely took it: there
    // the terminal can open it as a link, or the mouse select it.
    const showGalleryAddress = (share, shot) => {
      if (lifecycle.disposed) return
      const url = `${share.url}${shot ? `#${shot.id}` : ""}`
      void rt.clipboard.copy(url).then((result) => result, () => undefined).then((result) => {
        if (lifecycle.disposed) return
        showCopy("Screens · review gallery on your network", [{ label: "review gallery address, with its private token", text: url }],
          `Shared on ${share.host}:${share.port} while NurelCode runs; o again stops it. ${result?.confirmed ? `${copiedNote(result, "address", url)}.` : copyStatus(result, process.env)}`)
      })
    }
    // o: on the Mac while a companion is connected, else this machine's image viewer, or over SSH
    // the review gallery shared on the network.
    const showShotFull = (shot, frame, title = "Screens") => {
      const file = shot.frames[Math.min(frame, shot.frames.length - 1)]?.file
      const here = () => {
        if (file && !sshService && imageViewer()) return void viewLocally(file, `${path.basename(file)} in the system's image viewer`)
        if (sshService) return shareGalleryPage(shot)
        void openGalleryPage(shot)
      }
      if (!file || !macOffers("open.image")) return here()
      void readFile(file).then((bytes) => openPictureOnMac(title, path.basename(file), bytes), () => false).then((opened) => { if (!opened) here() })
    }
    // e in an image viewer: the user's tags of an image the library keeps, typed as words. save(tags)
    // keeps them in the library the record came from (the server's, for the Files panel attached
    // from elsewhere) and resolves the record as kept now; by default this machine's.
    const editTags = (record, save = (tags) => updateImage(services.root(), record.hash, { tags }).finally(readImages)) => promptOnce({ title: `${record.id} · your tags`, value: record.tags.join(" "), placeholder: "Words such as hero login-page; #hero in a message names its images" }, (typed) => {
      rt.dialog.close()
      void save(typed.split(/[\s,]+/).filter(Boolean)).then((updated) => {
        if (!updated) return notify("Images", `${record.id} is no longer in the image library`, "warning")
        notify("Images", updated.tags.length ? `${record.id}: ${updated.tags.map((tag) => `#${tag}`).join(" ")}` : `${record.id} has no tags now`, "success")
      }, (error) => notify("Images", error.message, "error"))
    })
    const copyShot = (shot, frame) => {
      if (sshService && !macOffers("clipboard.write")) return void openGalleryPage(shot)
      const file = shot.frames[Math.min(frame, shot.frames.length - 1)].file
      void copyOut("Screens", [{ label: "path", text: file }], (result) => copiedNote(result, "path", file))
    }
    // An image open in the Files panel, which says whether this machine holds the project's files
    // (image.local). Where it does, a screenshot goes full size as in /screens and another image
    // opens from its file in this machine's image viewer. Where it does not, a file at the image's
    // path here is not the server's, whatever it holds: the viewer opens a private copy of the bytes
    // the runtime read (imageCopies, removed as the UI closes), and c copies the server's path,
    // saying so.
    const imageCopies = privateCopies()
    rt.lifecycle.onDispose(() => imageCopies.dispose())
    const shotOfImage = (image) => image.local && image.shot ? listShots(services.root()).then((list) => list.find((item) => item.id === image.shot.id)) : Promise.resolve(undefined)
    const openImageFull = (image) => void shotOfImage(image).then(async (shot) => {
      if (shot) return showShotFull(shot, Math.max(0, shot.frames.findIndex((frame) => frame.name === path.basename(image.path))), "Files")
      if (macOffers("open.image") && image.bytes && await openPictureOnMac("Files", path.basename(image.path), image.bytes)) return
      const file = path.join(api.state.path.directory, image.path)
      if (sshService || !imageViewer()) return notify("Files", `Only screenshots open full size here (in the review gallery); ${image.path} is at ${file}${image.local ? "" : " on the server"}`, "warning")
      return viewLocally(image.local ? file : await imageCopies.write(image.path, image.bytes), `${path.basename(image.path)} in the system's image viewer`, "Files")
    }).catch((error) => notify("Files", error.message, "error"))
    const copyImage = (image) => void shotOfImage(image).then((shot) => {
      if (shot) return copyShot(shot, Math.max(0, shot.frames.findIndex((frame) => frame.name === path.basename(image.path))))
      const file = path.join(api.state.path.directory, image.path)
      const what = image.local ? "path" : "server's path"
      return copyOut("Files", [{ label: what, text: file }], (result) => copiedNote(result, what, file))
    }).catch((error) => notify("Files", `Could not copy: ${error.message}`, "error"))
    function ScreensOverlay() {
      return <ViewBox>{(dimensions) => <ScreensScreen rt={rt} design={design} shots={shots} dimensions={dimensions} active={viewActive} onChord={runChord} onKeys={showKeyHints} tasks={() => teamView().tasks} focus={screensFocus()} root={services.root} note={screenNote}
          waiting={() => missionWaiting(missionView().current)} ssh={sshService} shared={galleryShared} truecolor={truecolor} blocks={blocks} protocol={protocol()} findingsOf={findingsOf}
          mac={() => macOffers("open.image")} onOpen={showShotFull} onCopy={copyShot} onTask={showShotTask} onFile={openFileAt} onReveal={revealShot} onGallery={(shot) => { void openGalleryPage(shot) }}
          library={imageLibrary} onTags={editTags} onRefresh={readShots} onBack={closeScreen} />}</ViewBox>
    }
    // The user writes to a team coder or reviewer by team mail from the coordinator; nothing is
    // ever typed into their native sessions, which the team broker owns. The last few messages
    // sent to each agent stay in its live view while this UI runs.
    const sentMail = new Map()
    const messageAgent = (target, onSent) => {
      if (!target.mail) return notify("Message", target.refusal, "warning")
      promptOnce({ title: `Message ${target.title} · urgent team mail`, placeholder: "Sent as your words; an idle coder wakes for it" }, (typed) => {
        rt.dialog.close()
        const text = typed.trim()
        if (!text) return notify("Message", "Nothing was sent: the message was empty", "warning")
        return councilStore().then(async (store) => {
          if (!store) throw new Error("This project has no team records, so there is no task to message")
          const { mailFromUser } = await import("./team-user-mail.js")
          return mailFromUser(store, { sessionID: rt.route.sessionID(), directory: workspace }, { to: target.mail.to, text })
        }).then(() => {
          onSent(text)
          notify("Message", target.kind === "coder" ? `Sent to ${target.title}. An idle coder wakes for it shortly; a working one sees it at its next tool call.`
            : `Sent to ${target.title}; it sees it at its next tool call.`, "success")
        }, (error) => notify("Message", error.message, "error"))
      })
    }
    // Read one tail at a time and cancel the old request when the agent changes sessions.
    // The runtime saves text when a part ends. Overlay the live parts this UI receives
    // for sessions in its own project folder twice a second while they work.
    function WatchOverlay(props) {
      const ref = holdFocus()
      const id = props.open.id
      // Mission control's view model changes many times a second while agents work, each time with a
      // new target; compared by what it says, the target (and the read it starts) changes only when
      // the agent's session or what the view says about it does.
      const target = createMemo(() => watchTarget({ id, status: missionView().current, sessionID: missionView().sessionID, tasks: [...teamView().tasks, ...teamView().held ?? []], children: missionView().children,
        busy: (session) => ["busy", "retry"].includes(sessionState(session)), council: councilList(), consultations: councilData().consultations }),
      undefined, { equals: (previous, next) => JSON.stringify(previous) === JSON.stringify(next) })
      const [snapshot, setSnapshot] = createSignal({ messages: [] })
      const [sent, setSent] = createSignal(sentMail.get(id))
      const [beat, setBeat] = createSignal(0)
      const session = createMemo(() => target().sessionID)
      createEffect(() => {
        const sessionID = session()
        setSnapshot({ sessionID, messages: [] })
        if (!sessionID) return
        const controller = new AbortController()
        // A transport that ignores the abort signal must not freeze Watch or replace a newer read.
        const poll = { request: undefined, since: 0 }
        const read = () => {
          const now = Date.now()
          if (lifecycle.disposed || controller.signal.aborted || poll.request && now - poll.since < 10000
            || !watchReadDue(untrack(target), untrack(snapshot), now)) return
          const request = withTimeout(4000, (signal) => api.client.session.messages({ sessionID, limit: WATCH_MESSAGES }, { signal }), controller.signal)
            .then(watchReply, (error) => ({ error: error?.message ?? String(error) }))
          poll.request = request
          poll.since = now
          void request.then((result) => {
            if (poll.request !== request || controller.signal.aborted || lifecycle.disposed || untrack(session) !== sessionID) return
            poll.request = undefined
            setSnapshot((previous) => ({ sessionID, messages: result.messages ?? previous.messages, error: result.error, missing: result.missing === true, at: Date.now() }))
          })
        }
        read()
        const timer = setInterval(read, 1000)
        onCleanup(() => { clearInterval(timer); controller.abort() })
      })
      const timer = setInterval(() => setBeat((value) => value + 1), 500)
      onCleanup(() => clearInterval(timer))
      // The terminal UI's live records are read untracked: tracked, every streamed token re-ran the
      // view (a long reply took longer to lay out than the next token took to arrive, and the
      // terminal UI stopped taking keys). The beat lays them over twice a second while the session works.
      const messages = createMemo(() => {
        const shot = snapshot()
        const current = target()
        if (current.local && current.sessionID && sessionState(current.sessionID) !== "idle") beat()
        return untrack(() => watchMessages(shot.sessionID === current.sessionID ? shot.messages : [], current.local && current.sessionID
          ? api.state.session.messages(current.sessionID).slice(-WATCH_MESSAGES).map((info) => ({ info, parts: api.state.part(info.id) })) : []))
      })
      const card = () => [...missionView().agents, ...councilMembers()].find((agent) => agent.id === id)
      const awaiting = createMemo(() => card()?.awaitingOutput)
      const lines = createMemo(() => {
        const awaitingOutput = awaiting()
        const shown = messages()
        const mail = sent()?.to === target().mail?.to ? sent()?.notes : undefined
        return untrack(() => watchLines(shown, { now: Date.now(), root: workspace, sent: mail, awaitingOutput }))
      })
      const state = createMemo(() => {
        const shown = messages()
        const observed = target().local && target().sessionID ? sessionState(target().sessionID) : undefined
        return untrack(() => watchState(shown, observed))
      })
      const send = () => {
        const current = untrack(target)
        messageAgent(current, (text) => {
          const to = current.mail.to
          const prior = sentMail.get(id)
          const next = { to, notes: [...(prior?.to === to ? prior.notes : []), { at: Date.now(), text }].slice(-5) }
          sentMail.set(id, next)
          setSent(next)
        })
      }
      return <box ref={ref} focusable position="absolute" left={0} top={0} width="100%" height="100%" zIndex={100}>
        <WatchScreen rt={rt} design={design} card={card} target={target} lines={lines} state={state}
          error={() => snapshot().error} missing={() => snapshot().missing} note={screenNote} waiting={() => missionWaiting(missionView().current)}
          onBack={closeScreen} onAnswer={leaveScreens} onMessage={send} />
      </box>
    }
    // Objections stay in the sidebar until main fixes them or the user acknowledges an overruled one.
    const councilNotices = () => {
      const open = councilData().objections.filter((item) => item.status === "open").length
      const overruled = councilData().objections.filter((item) => item.status === "overruled").length
      const active = activeConsultation(councilData().consultations)
      return [
        ...(open ? [{ text: `${open} open objection${open === 1 ? "" : "s"} · /council`, color: "warning", onClick: openCouncil }] : []),
        ...(overruled ? [{ text: `${overruled} overruled objection${overruled === 1 ? "" : "s"} · /council`, color: "warning", onClick: openCouncil }] : []),
        ...(active ? [{ text: `Council: ${active.id} ${active.phase}`, color: "textMuted", onClick: openCouncil }] : []),
      ]
    }
    function SidebarPanel() {
      const ticks = useCoveredTick()
      setSidebarShown((count) => count + 1)
      onCleanup(() => setSidebarShown((count) => count - 1))
      const problems = createMemo(() => api.state.mcp().filter((item) => ["failed", "needs_auth", "needs_client_registration"].includes(item.status)))
      const notices = () => [
        ...(screenReset() ? [resetNotice.title, resetNotice.help].map((text) => ({ text, color: "warning" })) : []),
        ...(teamView().loading ? [{ text: "Reading saved task state…", color: "textMuted" }] : []),
        ...(teamView().error ? [{ text: "Task state unavailable · /workflow", color: "error" }] : []),
        ...(teamView().unavailable ? [{ text: `${teamView().unavailable} task records unavailable · /workflow`, color: "warning" }] : []),
        ...(teamView().omitted ? [{ text: `${teamView().omitted} more tasks · /workflow`, color: "textMuted" }] : []),
        ...(pending().length ? [{ text: `${pending().length} agent proposal${pending().length === 1 ? " awaits" : "s await"} you · /agents`, color: "warning",
          onClick: () => { manageAgents().catch((error) => rt.dialog.toast({ title: "Agents", message: error.message, variant: "error" })) } }] : []),
        ...(unapplied() || running().problem ? [{ text: waitNotice(), color: "warning" }] : []),
        ...(goalState()?.error ? [{ text: "Goal ledger unreadable · nurelcode goal", color: "error" }] : []),
        ...(problems().length ? [{ text: `${problems().length} tool connection issue${problems().length === 1 ? "" : "s"} · /status`, color: "error" }] : []),
        ...(noMain ? [{ text: "No model server · /endpoint", color: "warning", onClick: openServer }] : []),
        ...missingKeys().map((issue) => ({ text: `${issue.text} · set key`, color: "error", onClick: () => setKey(issue) })),
        ...(connect().main ? [{ text: `${connect().main.model} (main) unavailable · /models`, color: "error", onClick: () => rt.trigger(TUI_COMMANDS.models) }] : []),
        ...[notesNotice(notes())].filter(Boolean).map((notice) => ({ ...notice, onClick: showNotes })),
        ...[teamView().gate].filter(Boolean).map((gate) => ({ text: `${gate.title} · details`, color: "warning", onClick: () => showInformation(gate.title, gate.body) })),
        ...[blocked()].filter(Boolean).map((block) => ({ text: `Merge waits: ${block.short} · details`, color: "warning", onClick: () => showInformation("Merge waits", block.body) })),
        ...productionNotices(teamView().production).map((notice) => ({ ...notice, onClick: openProduction })),
        ...councilNotices(),
        ...holders().map((holder) => ({ text: earlierNotice(holder, keys.print("nurel.earlier")), color: "warning", onClick: () => { void chooseEarlier(holder.sessionID) } })),
        ...[interrupted()].filter(Boolean).map((turn) => ({ text: `Main interrupted at ${turn.clock} · resume`, color: "warning", onClick: () => resumeMain(turn) })),
      ]
      // A convened council sits with the team while it works; between consultations it takes no rows.
      return <Sidebar rt={rt} design={design} tick={ticks} animating={animating} events={commsEvents} arrivedAt={arrivedAt}
        agents={() => [...missionView().agents, ...activeConsultation(councilData().consultations) ? councilMembers() : []]}
        providers={providerList} goal={goalHeader} notices={notices} requestCap={() => teamView().requestCap} banner={() => [pauseHeadline(teamView().pause), requestCapBanner(teamView().requestCap)].filter(Boolean).join(" · ") || undefined}
        pipeline={() => PIPELINE.map(([name]) => [name, missionTasks(teamView().tasks, looks()).filter((task) => task.column === name).length])}
        colorOf={(id) => lookOf(id).color} iconOf={(id) => lookOf(id).icon} kindColor={(kind) => KIND_COLOR[kind] ?? "text"}
        onOpen={(id) => id.startsWith("council:") ? openCouncilMember(id) : openAgentById(id)} onHeld={chooseEarlier} onMission={openMission} missionKey={keys.print("nurel.mission")}
        onTask={(id) => showTask({ id })} onMessage={showMessage} taskTitle={(id) => teamView().tasks.find((task) => task.id === id)?.title ?? ""}
        onGoal={() => { chooseGoal().catch((error) => rt.dialog.toast({ title: "Goal", message: error.message, variant: "error" })) }}
        lessons={reviewWaiting} onLessons={openLessons}
        services={services.summary} onServices={openServices} />
    }
    // While the launch starts (the runtime still loading its agents, or their servers connecting) the
    // home screen shows the team coming up in place of the logo; the logo returns once it is ready.
    const starting = createMemo(() => !rt.answered() || connect().active)
    function StartingTeam() {
      const ticks = useTick(true)
      const view = createMemo(() => loadingView({ record: connection().record, cards: missionView().agents, now: connection().now, answered: rt.answered() }))
      const dimensions = useHomeDimensions(dockReserve)
      return <Loading rt={rt} design={design} tick={ticks} view={view} dimensions={dimensions} />
    }
    const openGoal = () => { chooseGoal().catch((error) => rt.dialog.toast({ title: "Goal", message: error.message, variant: "error" })) }
    const openLessons = () => { chooseLessons().catch((error) => rt.dialog.toast({ title: "Lessons", message: error.message, variant: "error" })) }
    const openProduction = () => { chooseProduction().catch((error) => rt.dialog.toast({ title: "Production", message: error.message, variant: "error" })) }
    // /permissions: what each kind of agent may do here (src/permissions-command.js), and this project's
    // saved choice to skip prompts (src/permissions.js). Turning them off says what it means and asks
    // first; on or off applies from the next launch, which /restart starts now.
    const choosePermissions = async () => {
      const [{ permissionsText, skipConfirmation }, { projectLevel, setProjectLevel }] = await Promise.all([import("./permissions-command.js"), import("./permissions.js")])
      const level = await projectLevel(workspace)
      const registry = await loadRegistry(filename, workspace).catch(() => undefined)
      const change = (next) => setProjectLevel(workspace, next).then(() => notify("Permissions", `${next === "skip" ? "Prompts are off in this project" : "Prompts are back on in this project"} from its next launch: /restart applies it now.`, "success"),
        (error) => notify("Permissions", error.message, "error"))
      openDialog(() => <rt.dialog.Select title={`Permissions · prompts ${level === "skip" ? "skipped here" : "ask"}`} options={[
        { title: "What each agent may do here", value: "show", description: "Allowed, asked or denied, by kind of agent" },
        level === "skip" ? { title: "Turn permission prompts back on", value: "ask", description: "Main and chat agents ask you again" }
          : { title: "Skip permission prompts in this project…", value: "skip", description: "Says what it means and asks first" }]}
        onSelect={(option) => {
          if (option.value === "show") return openDialog(() => <InformationDialog title="Permissions" message={permissionsText({ workspace, registry, level })} />)
          if (option.value === "ask") return void change("ask").then(() => rt.dialog.close())
          openDialog(() => <rt.dialog.Confirm title="Skip permission prompts?" message={skipConfirmation(workspace)} onConfirm={() => { rt.dialog.close(); void change("skip") }} />)
        }} />)
    }
    const openPermissions = () => { choosePermissions().catch((error) => rt.dialog.toast({ title: "Permissions", message: error.message, variant: "error" })) }
    const openThemes = () => { rt.dialog.close(); chooseTheme() }
    const openAgents = () => { rt.dialog.close(); manageAgents().catch((error) => rt.dialog.toast({ title: "Agents", message: error.message, variant: "error" })) }
    const openConnectRoles = () => { rt.dialog.close(); chooseConnectRoles().catch((error) => notify("Connect roles", error.message, "error")) }
    // Keep the index short enough to see every section together in a tall terminal.
    const showHelp = () => {
      const key = (id) => keys.print(id) ? ` (${keys.print(id)})` : ""
      const palette = rt.nativeKey(TUI_COMMANDS.palette)
      openDialog(() => <InformationDialog title="NurelCode help" message={[
        `Start nurelcode in your project. Use /${palette ? ` or ${palette} to search the palette` : " to browse commands"}.`,
        "Workflow · Press ? for keys in Mission control and Workflow",
        `  /mission        Mission control${key("nurel.mission")} · /terminal or /t${key("nurel.terminal")}`,
        `  /workflow       Tasks, conversations and timeline${key("nurel.workflow")}`,
        `  /council        Ask advisors${key("nurel.council")} · /bridge links peers`,
        `  /earlier        Resume tasks${key("nurel.earlier")} · /production approvals`,
        "Goals · /finish-level for Ship, Solid or Polish · /goal [goal]",
        "  /swarm          Explore options · /research uses read-only Swarm",
        "  /relentless     Run limits, overnight and queue · /lessons for rules",
        "Project · Press ? for keys in Screens, Plugins and Services",
        `  /files          Edit or attach${key("nurel.files")} · /changes shows Git diffs`,
        "  /screens        Captures · g opens the gallery, assets and Agent views",
        localWSL() && !sshService && !servicesElsewhere()
          ? "  /plugins        Tools · /services for ports · /desktop for Windows apps"
          : "  /plugins        Manage tools · /services shows ports, logs and sharing",
        "  /permissions    Access · /asks for questions · /clear-project cleanup",
        "Models · Run nurelcode doctor in a shell to check setup",
        "  /connect        Link a gateway · /connect-roles maps roles to models",
        "  /endpoint       Add a server · /providers to edit · /key to add a key",
        "  /agents         Team · /models for Main · /effort for reasoning",
        "  /connections    Server status · /notes shows launch issues and fixes",
        "Session · Run nurelcode help in a shell for CLI commands",
        `  /btw [question] Ask a side question${key("nurel.btw")} · p pins the panel`,
        "  /advisor        Silent meeting guidance and live notes",
        "  /talk           Talk to Main · /voice for settings and dictation · /phone to pair",
        "  /thinking       expand or collapse · /themes, /avatars and /welcome",
        queuedHelpLine({ sendNow: sendNowKey(), cancel: keys.print("nurel.cancel_queued"), edit: keys.print("nurel.edit_queued") }),
        "  /update         Check versions · /restart this session · /nurel-help",
        `Documentation: ${fileURLToPath(new URL("../README.md", import.meta.url))}`,
      ].join("\n")} />)
    }
    // What the runtime waits on the user for: its permission asks and the question tool's questions
    // (src/ui/ask-model.js). One the chat shows, the runtime draws under its messages; while it waits,
    // NurelCode's views give way so it is seen and the keys reach it: a full-screen view steps aside
    // and comes back once it is answered, a docked panel holding the keys hands them to it and takes
    // them back, a zoomed one steps aside, and a dialog closes (one of NurelCode's, or one asked for
    // meanwhile, opens once it is answered). One no chat on screen shows (main's while the user is in
    // another chat or a child's, one a grandchild asks) reaches the user as NurelCode's own prompt.
    const [askTick, setAskTick] = createSignal(0)
    rt.lifecycle.onDispose(rt.asks.onChange(() => setAskTick((value) => value + 1)))
    const waitingAsks = createMemo(() => { askTick(); return rt.asks.waiting() }, [], { equals: (a, b) => a.length === b.length && a.every((ask, index) => ask.id === b[index].id) })
    const asking = createMemo(() => waitingAsks().some((ask) => rt.asks.shown(ask)))
    askHold.asking = asking
    createEffect(() => {
      if (asking()) return untrack(() => {
        // NurelCode's own prompt for an ask elsewhere is not kept: it shows again while that ask still waits.
        if (rt.dialog.current() && !rt.dialog.current().settings?.ask) askHold.dialog = rt.dialog.current()
        if (rt.dialog.isOpen()) rt.dialog.close({ keep: true })
      })
      const dialog = askHold.dialog
      askHold.dialog = undefined
      if (dialog) untrack(() => rt.dialog.open(dialog.render, dialog.settings))
    })
    // The runtime's prompt names NurelCode's own asks (git_init, browser_install) only by their
    // permission: a toast beside it says what the call does, once for each.
    const askToasted = new Set()
    createEffect(() => waitingAsks().filter((ask) => rt.asks.shown(ask) && !rt.asks.described(ask) && !askToasted.has(ask.id)).forEach((ask) => {
      askToasted.add(ask.id)
      const detail = askDetail(ask, untrack(() => rt.asks.origin(ask)))
      if (detail) rt.dialog.toast({ ...detail, variant: "warning", duration: 20000 })
    }))
    const askSeen = new Map()
    const askAside = new Set()
    const [askClock, setAskClock] = createSignal(Date.now())
    const [askAsideTick, setAskAsideTick] = createSignal(0)
    createEffect(() => {
      const asks = waitingAsks()
      const now = Date.now()
      asks.filter((ask) => !askSeen.has(ask.id)).forEach((ask) => askSeen.set(ask.id, now))
      ;[...askSeen.keys()].filter((id) => !asks.some((ask) => ask.id === id)).forEach((id) => { askSeen.delete(id); askAside.delete(id) })
      // Looked at again once a new ask has waited out the grace.
      if (!asks.length) return
      const timer = setTimeout(() => setAskClock(Date.now()), ASK_GRACE + 50)
      onCleanup(() => clearTimeout(timer))
    })
    const elsewhere = createMemo(() => { askAsideTick(); return asksElsewhere(waitingAsks(), { shown: rt.asks.shown, seen: askSeen, now: askClock(), aside: askAside }) })
    const askNotice = { id: undefined, answered: false }
    const showAsk = (ask) => {
      const origin = rt.asks.origin(ask)
      const prompt = askPrompt(ask, origin)
      // Each choice acts once the dialog's Enter is handled: closed during it, the dialog hands focus
      // back to the chat prompt, which would take that Enter and send its draft.
      const choose = (option) => setTimeout(() => {
        askNotice.answered = true
        rt.dialog.close()
        if (option.value === "open") return rt.route.openSession(origin.chat)
        rt.asks.reply(ask, option.value).catch((error) => notify("Permission", error.message, "error"))
      }, 0)
      rt.dialog.open(guarded(() => <rt.dialog.Select title={prompt.title} options={prompt.options.map((option) => ({ ...option, category: prompt.what }))} onSelect={choose} />), {
        size: "large", ask: ask.id,
        // Put aside with Esc, it waits on: /asks shows it again.
        onClose: () => {
          if (askNotice.answered || askNotice.id !== ask.id || asking()) return
          askAside.add(ask.id)
          setAskAsideTick((value) => value + 1)
          notify(prompt.title, `It still waits for your answer${ask.kind === "permission" ? ", and so does its turn" : ""}. /asks shows it again.`, "warning", 12000)
        },
      })
    }
    createEffect(() => {
      const ask = elsewhere()[0]
      if (ask?.id === askNotice.id) return
      const open = askNotice.id !== undefined && rt.dialog.current()?.settings?.ask === askNotice.id
      askNotice.id = ask?.id
      askNotice.answered = false
      if (!ask) return void (open && untrack(() => rt.dialog.close()))
      untrack(() => showAsk(ask))
    })
    const showAsks = () => {
      if (!waitingAsks().some((ask) => !rt.asks.shown(ask))) return notify("Waiting asks", waitingAsks().length ? "The one waiting is in the chat on screen." : "Nothing waits on your answer.", "info")
      askAside.clear()
      askNotice.id = undefined
      setAskAsideTick((value) => value + 1)
    }
    // Each slot is guarded the same way (guarded above); the plugin draws them in its places.
    const slots = Object.fromEntries(Object.entries({
      homeLogo: () => <Show when={starting()} fallback={<Logo />}><StartingTeam /></Show>,
      homeBottom: () => <Home />,
      promptRight: (slot) => <Line sessionID={slot.sessionID} />,
      sidebar: () => <SidebarPanel />,
      // One screen at a time. The /btw panel and the Files panel share the dock, the one opened last on top; a
      // pinned /btw panel waits under any screen.
      overlay: () => <>
        <Show keyed when={talk()?.transcript && talk().owner === rt.route.sessionID() && promptEditor()}>
          {editor => <TalkTranscript editor={editor} rt={rt} text={() => talk()?.transcript ?? ""} />}
        </Show>
        <Show when={showing("mission") && !asking()}><MissionOverlay /></Show>
        <Show when={showing("workflow") && !asking()}><WorkflowOverlay /></Show>
        <Show when={showing("council") && !asking()}><CouncilOverlay /></Show>
        <Show when={showing("phone") && !asking()}><PhoneOverlay /></Show>
        <Show when={showing("bridge") && !asking()}><BridgeOverlay /></Show>
        <Docks />
        <Show when={filePress() && filesPanel().focused && !asking() && !screen()}>
          {/* Use terminal cells. A percentage layer can leave a chat message under the release. */}
          <box position="absolute" left={0} top={0} width={dockScreen().width} height={dockScreen().height} zIndex={200} backgroundColor="#80808010"
            onMouseDrag={(event) => event.stopPropagation?.()} onMouseUp={endFilePress} onMouseDown={endFilePress} onMouseMove={endFilePress} />
        </Show>
        <Show when={Object.values(dockDrags).find((drag) => drag.active())}>{(drag) => <DockDragLayer drag={drag()} />}</Show>
        <Show when={!asking() && showing("watch") && screen()} keyed>{(open) => <WatchOverlay open={open} />}</Show>
        <Show when={btw() && !screen() && (dock() === "btw" || !filesPanel().open)}><BtwDock /></Show>
        <Show when={showing("changes") && !asking()}><ChangesOverlay /></Show>
        <Show when={showing("services") && !asking()}><ServicesOverlay /></Show>
        <Show when={showing("screens") && !asking()}><ScreensOverlay /></Show>
        <Show when={showing("plugins") && !asking()}><PluginsOverlay /></Show>
      </>,
      sidebarFooter: () => <box flexDirection="column">
        <Show when={connect().active}><text fg={rt.colors.textMuted} wrapMode="none"><span style={{ fg: rt.colors.warning }}>◌</span> Connecting to agents… {connect().ready}/{connect().total} ready</text></Show>
        <Show when={terms.list().length}><box onMouseUp={rt.input.click(toggleTerminal)}>
          <text fg={rt.colors.textMuted} wrapMode="none"><span style={{ fg: terms.running() ? rt.colors.success : rt.colors.textMuted }}>▣</span> Terminal · {terms.running()} running{terms.remote ? ` on ${terms.where}` : ""} · {keys.print("nurel.terminal") || "/terminal"}</text></box></Show>
        <Show when={mac()}><text fg={rt.colors.textMuted} wrapMode="none"><span style={{ fg: rt.colors.success }}>●</span> Mac connected</text></Show>
        <Show when={pasteHints().sidebar}><text fg={rt.colors.textMuted} wrapMode="none">○ {pasteHints().sidebar}</text></Show>
        <Show when={plugins.attention()[0]} keyed>{(plugin) => <box onMouseUp={rt.input.click(openPlugins)}>
          <text fg={rt.colors.textMuted} wrapMode="none"><span style={{ fg: plugin.state === "broken" ? rt.colors.error : rt.colors.warning }}>⬡</span> Plugins · {plugin.id} {plugins.doing()[plugin.id]?.text ?? plugin.label} · /plugins</text></box>}</Show>
        <Show when={bridgeStatus(bridgeData().settings, bridgeData().state)} keyed>{(status) => <box onMouseUp={rt.input.click(openBridge)}>
          <text fg={colorOf(rt.colors, status.color)} wrapMode="none">{status.text} · /bridge</text></box>}</Show>
        <Show when={release()} keyed>{(found) => <box onMouseUp={rt.input.click(openUpdate)}>
          <text fg={rt.colors.textMuted} wrapMode="none">NurelCode {found.label} available · /update</text></box>}</Show>
        <text fg={rt.colors.textMuted}>
          <span style={{ fg: rt.colors.primary }}>● NurelCode</span> {manifest.version}
        </text>
      </box>,
    }).map(([name, render]) => [name, guarded(render)]))
    // The commands' layer is registered again whenever what the list reads changes (the auto-resume
    // toggle names what it does next), as the runtime registers its own commands again. Only the list
    // is tracked: registering reads the runtime's own commands, which change as layers register.
    const commandList = () => [...localWSL() && !sshService && !servicesElsewhere() ? [{
      title: "WSL desktop", id: "nurel.desktop", category: "Project", slash: "desktop",
      description: "Open Windows apps and check desktop support", run: openDesktop,
    }] : [], {
      title: "Mission control", id: "nurel.mission", category: "Workflow", slash: "mission",
      description: "Every agent, their messages and providers on one screen", key: keys.every("nurel.mission"), run: openMission,
    }, {
      title: "Council", id: "nurel.council", category: "Workflow", slash: "council",
      description: "Advisor models that check main's work: members, questions, board and objections", key: keys.every("nurel.council"),
      enabled: Boolean(filename && workspace), run: openCouncil,
    }, {
      title: "Bridge", id: "nurel.bridge", category: "Workflow", slash: "bridge",
      description: "Main coordinating work for an external model or harness: set up, conversation, on/off", enabled: Boolean(workspace), run: openBridge,
    }, {
      title: "Terminal", id: "nurel.terminal", category: "Workflow", slash: "terminal", aliases: ["t", "term", "shell"],
      description: "Shells docked beside the chat (left, right or below) or zoomed; on the session's server when attached", key: keys.every("nurel.terminal"), run: toggleTerminal,
    }, {
      title: "Terminal tabs", id: "nurel.terminal.switch", category: "Workflow",
      description: "Jump to an open shell, reopen one closed lately, or run a command in a tab of its own", run: switchTerminal,
    }, {
      title: "Files", id: "nurel.files", category: "Project", slash: "files",
      description: "Search, edit, download or add project paths to your chat draft", key: keys.every("nurel.files"), run: openFiles,
    }, {
      title: "Changes", id: "nurel.changes", category: "Project", slash: "changes",
      description: "What changed in git: branch, changed files and their diffs", run: openChanges,
    }, {
      title: "Clear project", id: "nurel.project.clear", category: "Project", slash: "clear-project",
      description: "Review what project cleanup removes and how to confirm from a closed session",
      run: () => showInformation("Clear project", [
        projectFolder, "",
        "From the project root, preview what would be removed.",
        "nurelcode project clear", "",
        "Check Connect support without deleting anything.",
        "nurelcode project clear --check", "",
        "Before applying, stop this project's services and close all NurelCode clients and hosts on this account.",
        "Clear sessions, prompts, drafts, tagged runtime logs, project settings and .nurel, including generated files and private worktrees. Keep source outside .nurel.",
        "nurelcode project clear --apply", "",
        "Add --everything to erase source and local Git history too. The terminal requires the full project path to confirm.",
        "Each Connect gateway must verify zero remaining exchanges, caches and logs. If verification fails, keep the same project identity and retry.",
        "--local-only skips remote deletion. Backups, untagged history and removed providers remain separate.",
      ].join("\n")),
    }, {
      title: "Meeting Advisor", id: "nurel.advisor", category: "Session", slash: "advisor",
      description: "Open silent meeting guidance, transcript and project references.", run: openAdvisor,
    }, {
      title: "Talk to Main", id: "nurel.talk", category: "Session", slash: "talk",
      description: "Dictate into the prompt. Press Enter to send or enable Auto-send in /voice.", run: () => talk() ? endTalk() : openTalk(),
    }, {
      title: "Voice settings and dictation", id: "nurel.voice", category: "Session", slash: "voice",
      description: "Choose a response voice, adjust acknowledgments or dictate an editable draft.", run: openVoice,
    }, {
      title: "Pair a phone", id: "nurel.phone", category: "Session", slash: "phone", aliases: ["mobile"],
      description: "Pair over ZeroTier or a trusted LAN for Chat, Mission and Gallery", run: openPhone,
    }, {
      title: "Services", id: "nurel.services", category: "Project", slash: "services", aliases: ["ports"],
      description: "Ports this project's agents and terminals listen on: who started each, its URL and the ssh command that forwards it; copy, check or stop one", run: openServices,
    }, {
      title: "Screens", id: "nurel.screens", category: "Project", slash: "screens", aliases: ["screenshots", "gallery"],
      description: "Browse captures by task and review. Press g for the gallery, assets and Agent views.", run: () => openScreens(),
    }, {
      // The runtime's palette entry has no slash route; take its name with NurelCode's /plugins.
      title: "Plugins", id: TUI_COMMANDS.plugins, category: "Project", slash: "plugins",
      description: "Check, add or remove browser, Blender, Godot and media tools. See which agents can use each tool.", run: openPlugins,
    }, {
      title: "Side question", id: "nurel.btw", category: "Session", slash: "btw",
      description: "Ask from main's context in a panel beside the chat (or type /btw and the question); main's turn is untouched", enabled: Boolean(filename && workspace),
      run() { askBtw() },
    }, {
      // Ctrl+X W toggles: the panel itself never takes the leader or the key after it.
      title: "Side question panel", id: "nurel.btw.panel", key: keys.every("nurel.btw"), hidden: true, enabled: Boolean(filename && workspace),
      run() {
        if (!btw()) return askBtw()
        if (btw().focused) return void stepBtw({ type: "leave" })
        focusBtw()
      },
    }, {
      title: "Waiting asks", id: "nurel.asks", category: "Project", slash: "asks",
      description: "A permission or question an agent waits on that no chat on screen shows: answer it, or open its chat", run: showAsks,
    }, {
      title: "Return to main chat", id: "nurel.return_main", category: "Session",
      description: "Leave a review or agent view without interrupting its work",
      run() {
        if (!backToMain()) notify("Main chat", "You are already in the main chat.", "info")
      },
    }, {
      title: "Resume main's interrupted turn", id: "nurel.resume", category: "Session", key: keys.every("nurel.resume"),
      description: "Main's last turn a quit, a crash or a host's restart cut short: send main the message that picks it up",
      run() {
        rt.dialog.close()
        const sessionID = rt.route.sessionID()
        if (!interrupted() && !(sessionID && cancelRetry.pending(sessionID))) return notify("Resume", "Main's last turn in this chat was not interrupted: there is nothing to resume.", "info")
        resumeMain()
      },
    }, {
      title: "Send queued message now", id: "nurel.send_now", category: "Session", key: keys.every("nurel.send_now"),
      description: "A message you wrote while main works waits for main's next step: stop the step and send it now",
      run() {
        rt.dialog.close()
        void sendQueued()
      },
    }, {
      title: "Cancel queued message", id: "nurel.cancel_queued", category: "Session", key: keys.every("nurel.cancel_queued"),
      description: "Take back the newest queued message; stops and restarts main's current step if one is running",
      run() {
        rt.dialog.close()
        void cancelWaiting()
      },
    }, {
      title: "Edit queued message", id: "nurel.edit_queued", category: "Session", key: keys.every("nurel.edit_queued"),
      description: "Take back the newest queued message into the prompt to edit (stops main's step if running; does not restart)",
      run() {
        const sessionID = rt.route.sessionID()
        rt.dialog.close()
        // Wait one tick after closing the palette so the chat prompt regains focus before preflight.
        setTimeout(() => void editWaiting(sessionID), 0)
      },
    }, {
      title: autoResume() ? "Ask before resuming interrupted turns" : "Resume interrupted turns automatically", id: "nurel.resume.auto", category: "Session",
      description: autoResume() ? "Now main's interrupted turn resumes as soon as a NurelCode UI finds it; tell and wait instead" : "Now main's interrupted turn waits for you to resume it; resume it as soon as a NurelCode UI finds it",
      run() {
        rt.dialog.close()
        const auto = !autoResume()
        rt.prefs.set("nurel.resume_main", auto ? "auto" : "ask")
        notify("Interrupted turns", auto ? "Main's interrupted turn now resumes as soon as NurelCode finds it." : `Main's interrupted turn now waits for you: ${resumeKey()} or a click resumes it.`, "success")
        if (auto && interrupted()) resumeMain()
      },
    }, {
      title: "Earlier session's tasks", id: "nurel.earlier", category: "Workflow", slash: "earlier", key: keys.every("nurel.earlier"),
      description: "An earlier main session holds tasks: switch to it, take them over here, or leave them paused", enabled: Boolean(workspace),
      run() { void chooseEarlier() },
    }, {
      // The one Themes command: the runtime's own /themes and theme key, taken over to open NurelCode's
      // Themes, so the list shows it once.
      title: "Themes", replaces: TUI_COMMANDS.themes, description: "Preview and save this chat’s theme. From home, set the default.", run: openThemes,
    }, {
      title: "Avatars", id: "nurel.avatars", category: "Session", slash: "avatars", enabled: Boolean(filename),
      description: "Who wears which avatar: main, coders, reviewers and the council, previewed as you choose", run() { rt.dialog.close(); chooseAvatars() },
    }, {
      title: "Meet the team", id: "nurel.welcome", category: "Session", slash: "welcome",
      description: "NurelCode's agents, their avatars and what each does, then a theme", run() { rt.dialog.close(); openWelcome(noMain && filename ? openServer : undefined) },
    }, {
      // The runtime's /agents (and its key) lists its own build and plan agents, which a NurelCode
      // team does not use: the team's agent manager opens there instead.
      title: "Manage agents", replaces: TUI_COMMANDS.agents, hidden: true, enabled: Boolean(filename),
      description: "Change an agent's model or description, add or remove one",
      run: openAgents,
    }, ...filename ? [TUI_COMMANDS.models, ...TUI_COMMANDS.modelCycles].map((command) => ({
      // The runtime's own /models and its keys that cycle recent and favourite models pick a model for
      // the chat prompt alone, which NurelCode does not run (src/live-config-plugin.js): main's model
      // picker opens there instead, so a pick is main's in every chat of this project, saved as the agent manager saves it.
      title: "Main's model", replaces: command, description: "Choose main's model for this project, from its next message",
      run() { rt.dialog.close(); manageAgents({ name: "nurel", model: true }).catch(failedAgents) },
    })) : [], {
      title: "Restart NurelCode", id: "nurel.restart", category: "Session", slash: "restart",
      description: "Start NurelCode again on this session", run() { rt.dialog.close(); restartNow() },
    }, {
      // Under the runtime's own update command's name, which it takes the place of (src/ui/update-model.js).
      ...UPDATE_COMMAND, run: openUpdate,
    }, {
      title: "NurelCode help", id: "nurel.help", category: "Session", slash: "nurel-help",
      description: "Browse commands by topic, shortcuts and setup help", run: showHelp,
    }, {
      title: "Workflow", id: "nurel.workflow", category: "Workflow", slash: "workflow",
      description: "The team's work: tasks by stage, agent-to-agent conversations, the team log and the merge gate", key: keys.every("nurel.workflow"),
      run: openWorkflow,
    }, {
      title: "Add a model server", id: "nurel.endpoint", category: "Models", slash: "endpoint",
      description: "Name a model server's URL, choose one of the models it serves and save it", enabled: Boolean(filename), run: openServer,
    }, {
      // Under the runtime's own /connect's name ("Connect provider", its own providers, which the
      // registry never reads), which it takes the place of in the palette and the slash list.
      title: "Nurel Connect", id: TUI_COMMANDS.connect, category: "Models", slash: "connect",
      description: "Connect a Nurel Connect gateway: its URL, your key (shown only as dots), @main, coders, creative coders, code reviewers and the council",
      enabled: Boolean(filename), run: openNurelConnect,
    }, {
      title: "Set a missing key", id: "nurel.key", category: "Models", slash: "key",
      description: "Paste a key a provider reports missing, shown only as dots: checked with the provider, saved as nurelcode key set saves it, used without a restart",
      enabled: Boolean(filename), run() { rt.dialog.close(); chooseKey() },
    }, {
      title: "Manage providers", id: "nurel.providers", category: "Models", slash: "providers",
      description: "Test, edit, disable, enable or remove model servers across projects", enabled: Boolean(filename), run: () => manageProviders(),
    }, {
      title: "Connections", id: "nurel.connections", category: "Models", slash: "connections",
      description: "How the launch's checks of each server and agent went, as they are now", run: showConnections,
    }, {
      title: "Launch notes", id: "nurel.notes", category: "Models", slash: "notes",
      description: "What this launch found, in full: models and servers that cannot serve, project and session notes, each with what to do", run: showNotes,
    }, {
      title: "Connect roles", id: "nurel.connect.roles", category: "Models", slash: "connect-roles",
      description: "Nurel Connect: the models behind @main, @coder, @reviewer, @creative, @vision and other roles, for your key", enabled: Boolean(filename), run: openConnectRoles,
    }, {
      title: "Thinking effort", id: "nurel.effort", category: "Models", slash: "effort",
      description: "Choose effort for the main model or a specialist", enabled: Boolean(filename),
      run() { chooseEffort().catch(failed) },
    }, {
      title: "Goal", id: "nurel.goal", category: "Goals", slash: "goal",
      description: "Type /goal and the goal to set it at once, or /goal alone to see it, undo main's criterion changes, decide proposals or set a new one", enabled: Boolean(workspace),
      run: openGoal,
    }, {
      title: "Research mode", id: "nurel.research", category: "Goals", slash: "research",
      description: "Review the goal and limits for a read-only Swarm investigation, or check the current run", enabled: Boolean(workspace),
      run() { chooseRelentless(true).catch(goalFailed) },
    }, {
      title: "Relentless mode", id: "nurel.relentless", category: "Goals", slash: "relentless",
      description: "Research with Swarm, run overnight, set limits and queue saved goals", enabled: Boolean(workspace),
      run() { chooseRelentless().catch(goalFailed) },
    }, {
      title: "Swarm and goals", id: "nurel.swarm", category: "Goals", slash: "swarm",
      description: "Choose a goal and let spare coders investigate different approaches", enabled: Boolean(workspace),
      run() { chooseWork().catch(goalFailed) },
    }, {
      title: "Set finish level", id: "nurel.finish", category: "Goals", slash: "finish-level",
      description: "How far the team takes the goal: Ship, Solid or Polish, for the goal, one criterion or new goals; applies at once, undo in /goal", enabled: Boolean(workspace),
      run() { chooseFinish().catch((error) => rt.dialog.toast({ title: "Finish level", message: error.message, variant: "error" })) },
    }, {
      title: "Lessons", id: "nurel.lessons", category: "Goals", slash: "lessons",
      description: "The team's working rules and project settings: what main changed, newest first, to undo; pin and tag lessons", enabled: Boolean(workspace),
      run: openLessons,
    }, {
      title: "Production", id: "nurel.production", category: "Workflow", slash: "production",
      description: "Production steps waiting for a decision: what changes, the risk, why; approve, deny, ask a reviewer, auto-approve", enabled: Boolean(workspace),
      run: openProduction,
    }, {
      title: "Permissions", id: "nurel.permissions", category: "Project", slash: "permissions",
      description: "What each agent may do here, allowed, asked or denied; skip permission prompts in this project, or turn them back on", enabled: Boolean(workspace),
      run: openPermissions,
    }, ...wordCommands(slashWords)]
    createEffect(() => {
      const items = commandList()
      onCleanup(untrack(() => rt.commands(items)))
    })
    return { slots }
  },
}
