// Served as a standalone module. Only the page supplies browser globals.
export function mobileClient(window, voiceControls, liveVoice, voiceTurns) {
  const document = window.document
  const by = (id) => document.getElementById(id)
  const tabs = [...document.querySelectorAll("[data-tab]")]
  const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
  const state = { tab: "chat", id: "", epoch: 0, online: false, locked: false, sending: "idle", shots: [], visible: [], failures: 0 }
  const voice = voiceControls?.(window, {
    session: () => state.id,
    ready: () => state.online && !state.locked && !state.stale && state.tab === "chat" && !document.hidden &&
      state.sending === "idle" && by("browse").getAttribute("aria-expanded") !== "true",
    idle: () => !state.working && !state.pending && !state.activity?.waiting,
    send: (text, hold) => submit("send", text, hold),
    changed: controls,
    expired: () => lock("Session ended. Use /phone or restart host web to pair again."),
  }, liveVoice, voiceTurns)

  function node(tag, text, style) {
    const item = document.createElement(tag)
    if (text) item.textContent = text
    if (style) item.className = style
    return item
  }

  function empty(title, hint) {
    const box = node("div", "", "blank")
    box.append(node("h2", title), node("p", hint))
    return box
  }

  function notice(message = "") {
    by("notice").hidden = !message
    by("notice").textContent = message
  }

  function controls() {
    const busy = state.stale || !state.online || state.sending !== "idle"
    by("sessions").disabled = state.stale || state.sending !== "idle" || !by("sessions").options.length
    by("new").disabled = busy
    by("browse").disabled = state.stale || state.sending !== "idle"
    by("direct").disabled = busy
    by("draft").readOnly = Boolean(state.stale)
    by("stale").hidden = !state.stale
    by("draft").disabled = state.sending === "sending"
    by("start").disabled = busy
    by("send").disabled = busy || voice?.capturing || !by("draft").value.trim()
    voice?.render()
    by("uncertain").hidden = state.sending !== "uncertain"
    by("resolve").disabled = !state.online
    by("link").className = state.online ? "live" : ""
    by("link").textContent = state.locked ? "Locked" : state.online ? "Live" : "Retrying"
  }

  async function request(route, body, poll, stop) {
    const timeout = AbortSignal.timeout(12000)
    const response = await fetch(route, { signal: stop ? AbortSignal.any([timeout, stop]) : timeout, redirect: "error",
      ...poll?.etag && { headers: { "If-None-Match": poll.etag } },
      ...body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } })
    if (poll && response.status === 304) return
    if (poll) poll.etag = response.headers.get("etag")
    if (!response.ok) throw Object.assign(new Error("Request failed"), { status: response.status })
    return response.json()
  }

  function lock(reason = "") {
    voice?.reset()
    disconnect()
    clearTimeout(state.timer)
    state.epoch++
    state.access = false
    state.pending = state.activity = state.etag = undefined
    state.sessions = []
    state.queryKey = state.galleryLimit = state.tiles = state.galleryTag = state.follow = undefined
    by("arrivals").hidden = true
    state.galleryScroll = 0
    nearby?.disconnect()
    by("all-shots").setAttribute("aria-pressed", "false")
    by("all-shots").textContent = "Show all captures"
    by("earlier").hidden = by("more").hidden = by("findings").hidden = true
    by("findings").setAttribute("aria-pressed", "false")
    browse(false)
    Object.assign(state, { locked: true, online: false, id: "", sending: "idle", shots: [], visible: [], working: false, options: "", stale: false })
    by("detail").close()
    by("turn").open = false
    for (const id of ["project", "sessions", "board", "messages", "activity", "preview", "grid", "count", "notice", "metrics", "recent", "steps"]) by(id).replaceChildren()
    for (const id of ["code", "draft", "search", "kind", "find"]) by(id).value = ""
    by("app").hidden = by("lock").hidden = true
    by("pair").hidden = false
    by("verify").hidden = true
    by("manual").hidden = false
    by("problem").textContent = reason
    controls()
  }

  by("lock").onclick = () => {
    lock("Disconnecting…")
    void request("logout", {}).then(() => lock("Disconnected. Use /phone or restart host web to pair again."),
      () => lock("Could not confirm disconnection. Stop sharing on the host to revoke access."))
  }
  by("pair").onsubmit = async (event) => {
    event.preventDefault()
    await pair(by("code").value.trim())
  }

  async function pair(code) {
    lock("Connecting…")
    by("manual").hidden = true
    try {
      let reply = code === undefined ? await request("confirm", {}) : await request("pair", { code })
      while (reply.number) {
        by("verify").hidden = false
        by("number").textContent = reply.number
        by("problem").textContent = "Approve in /phone only if these digits match."
        await new Promise((resolve) => setTimeout(resolve, 1000))
        reply = await request("confirm", {})
      }
      by("verify").hidden = true
      by("problem").textContent = "Paired · Opening chat…"
      state.locked = false
      navigate("chat")
    } catch (error) {
      if (!error.status) {
        state.locked = false
        return offline()
      }
      lock("Pairing failed. Check your network and request a fresh invitation in /phone or host web.")
    }
  }

  function offline() {
    voice?.reset()
    disconnect()
    if (state.locked) return
    state.epoch++
    state.online = false
    if (state.sending === "sending") state.sending = "uncertain"
    if (!state.access) {
      by("pair").hidden = false
      by("manual").hidden = by("verify").hidden = true
      by("problem").textContent = "Waiting for the project host. Retrying automatically…"
    }
    notice("Connection interrupted. Showing the last update and retrying automatically.")
    controls()
    clearTimeout(state.timer)
    state.timer = setTimeout(refresh, Math.min(30000, 1500 * 2 ** Math.min(5, state.failures++)))
  }

  function navigate(tab) {
    if (tab !== state.tab) voice?.reset()
    browse(false)
    disconnect()
    state.retryAt = 0
    if (state.tab === "gallery") state.galleryScroll = tab === "gallery" ? 0 : window.scrollY
    state.tab = tab
    state.etag = tab === "gallery" ? state.galleryTag : undefined
    by("detail").close()
    for (const button of tabs) {
      const current = button.dataset.tab === tab
      by(button.dataset.tab).hidden = !current
      if (current) button.setAttribute("aria-current", "page")
      else button.removeAttribute("aria-current")
    }
    by("app").dataset.page = tab
    by("library").hidden = tab !== "chat"
    by("switcher").hidden = tab === "gallery"
    window.scrollTo(0, tab === "gallery" ? state.galleryScroll || 0 : 0)
    void refresh()
  }
  for (const button of tabs) button.onclick = () => navigate(button.dataset.tab)
  by("browse").onclick = () => browse(by("browse").getAttribute("aria-expanded") !== "true")
  function browse(opening) {
    by("browse").setAttribute("aria-expanded", String(opening))
    if (opening) voice?.reset()
    voice?.render()
    if (state.tab === "mission") {
      by("library").hidden = !opening
      by("mission").hidden = opening
    }
    if (opening) {
      by("find").value = ""
      recent()
      by("find").focus()
    }
  }
  by("library").onkeydown = (event) => {
    if (event.key === "Escape" && by("browse").getAttribute("aria-expanded") === "true") {
      by("browse").click()
      by("browse").focus()
    }
  }
  by("find").oninput = recent
  function chatTitle(item) {
    const prefix = item.state === "busy" ? "● Working · " : item.state === "retry" ? "↻ Retrying · " : ""
    return prefix + item.title
  }

  function recent() {
    const query = by("find").value.toLowerCase()
    by("recent").replaceChildren(...(state.sessions ?? []).filter((item) => item.title.toLowerCase().includes(query)).map((item) => {
      const button = node("button", chatTitle(item), item.id === state.id ? "chosen" : "")
      button.onclick = () => {
        if (item.id === state.id) {
          browse(false)
          return
        }
        if (by("sessions").disabled) return
        by("sessions").value = item.id
        by("sessions").onchange()
      }
      return button
    }))
    if (!by("recent").childElementCount) by("recent").append(node("p", query ? "No matching chats" : "No chats yet"))
  }
  by("sessions").onchange = () => {
    if (by("draft").value && !window.confirm("Discard this draft and change sessions?")) {
      by("sessions").value = state.id
      return
    }
    select(by("sessions").value)
  }

  function select(id) {
    voice?.reset()
    state.id = id
    state.activity = state.pending = undefined
    by("metrics").textContent = ""
    by("steps").replaceChildren()
    by("turn").open = false
    recent()
    state.online = false
    controls()
    by("draft").value = ""
    by("earlier").hidden = true
    for (const key of ["board", "messages", "activity"]) by(key).replaceChildren()
    navigate(state.tab)
  }

  function disconnect() {
    state.source?.close()
    state.source = undefined
    state.streaming = false
    // A live row may have replaced its saved copy. Request the full snapshot on resume.
    if (state.live) state.etag = undefined
    state.live?.remove()
    state.live = state.cursor = undefined
    clearTimeout(state.watchdog)
    clearTimeout(state.change)
    state.change = undefined
    state.dirty = false
  }

  function connect() {
    const captures = state.tab === "gallery"
    if (!window.EventSource || state.source || (!state.id && !captures) || document.hidden || state.retryAt > Date.now()) return
    const source = new window.EventSource(captures ? "events?view=gallery" : "events?id=" + encodeURIComponent(state.id) + "&view=" + state.tab)
    state.source = source
    const fallback = () => {
      if (source !== state.source) return
      disconnect()
      state.retryAt = Date.now() + 5000
      updateActivity()
      schedule()
    }
    source.onerror = fallback
    state.watchdog = setTimeout(fallback, 5000)
    source.onmessage = (event) => {
      if (source !== state.source) return
      clearTimeout(state.watchdog)
      state.watchdog = setTimeout(fallback, 35000)
      const data = JSON.parse(event.data)
      if (data.ready) {
        state.streaming = true
        schedule()
      }
      if (data.ready || data.refresh) {
        // Keep bursts of tool events from starving an in-flight snapshot.
        state.change ??= setTimeout(() => {
          state.change = undefined
          if (state.refreshing) state.dirty = true
          else void refresh()
        }, state.tab === "mission" ? 600 : 100)
      }
      if (data.delta && state.tab === "chat") {
        const follow = atEnd()
        // The stream offset belongs to the text part, independent of which DOM
        // node currently displays it. A repeated announcement replays from 0.
        if (!state.cursor || state.cursor.part !== data.part || state.cursor.message !== data.message) {
          state.cursor = { part: data.part, message: data.message, text: "" }
          state.live?.remove()
          state.live = undefined
        }
        const cursor = state.cursor
        if (data.offset > cursor.text.length) return fallback()
        const append = data.offset === cursor.text.length
        cursor.text = append ? cursor.text + data.delta : cursor.text.slice(0, data.offset) + data.delta
        if (!state.live) {
          const prior = [...log.children].find((item) => item.dataset.key === data.message)
          state.live = node("article", "", "message assistant streaming")
          state.live.dataset.key = data.message
          state.live.append(node("small", "Main · Writing"), node("div", "", "copy"))
          log.querySelector(".blank")?.remove()
          if (prior) prior.replaceWith(state.live)
          else log.append(state.live)
          state.live.lastChild.textContent = prior?.source?.startsWith(cursor.text) ? prior.source : cursor.text
          updateActivity()
        } else {
          const output = state.live.lastChild
          if (append && output.firstChild?.length === data.offset) output.firstChild.appendData(data.delta)
          else if (!output.textContent.startsWith(cursor.text)) output.textContent = cursor.text
        }
        if (follow) log.scrollTop = log.scrollHeight
      }
    }
  }

  function refresh() {
    return refreshPanel().catch(offline)
  }

  async function refreshPanel() {
    clearTimeout(state.timer)
    if (state.locked || document.hidden || state.sending === "sending") return
    const epoch = ++state.epoch
    state.refreshing = epoch
    const tab = state.tab
    try {
      const poll = { etag: state.online && state.etag }
      const snapshot = await request(tab + (state.id && tab !== "gallery" ? "?id=" + encodeURIComponent(state.id) : ""), undefined, poll)
      if (epoch !== state.epoch) return
      if (!snapshot) {
        connect()
        updateActivity()
        return schedule()
      }
      // A new session arriving from another client must never inherit a draft
      // started when this project had no chat. Sending will create its own.
      const composing = !state.id && (by("draft").value || voice?.capturing || voice?.live) && snapshot.selected
      const data = composing ? { ...snapshot, selected: undefined, messages: [], activity: undefined, tasks: [] } : snapshot
      state.etag = composing ? undefined : poll.etag
      if (!state.online) notice()
      if (tab !== "gallery") state.stale = false
      state.online = true
      state.failures = 0
      state.access = true
      by("pair").hidden = true
      by("app").hidden = by("lock").hidden = false
      if (tab !== "gallery") {
        by("project").textContent = data.project
        const selected = data.selected?.id ?? ""
        if (selected !== state.id) voice?.reset()
        state.id = selected
        by("draft").placeholder = state.id ? "Message Main…" : "Start a chat with Main…"
        const options = JSON.stringify([state.id, Boolean(composing), ...data.sessions.map((item) => [item.id, item.title, item.state])])
        if (options !== state.options) {
          by("sessions").replaceChildren(...data.sessions.map((item) => new window.Option(item.id === state.id ? item.title : chatTitle(item), item.id)))
          if (composing) by("sessions").prepend(new window.Option("New chat · draft", ""))
          state.options = options
          state.sessions = data.sessions
          recent()
        }
        by("sessions").value = state.id
      }
      if (tab === "mission") mission(data)
      if (tab === "chat") chat(data)
      if (tab === "gallery") {
        const previous = state.galleryTag && new Map(state.shots.map((shot) => [shot.id, shot.frames.length]))
        state.shots = data.shots
        gallery(previous)
        state.galleryTag = poll.etag
        if (by("detail").open) state.follow?.()
      }
      controls()
      connect()
      schedule()
    } catch (error) {
      if (epoch !== state.epoch) return
      if (error.status === 428 && !state.access && tab === "chat") return pair()
      if (error.status === 401) return lock(state.access ? "Session ended. Use /phone or restart host web to pair again." : "")
      if (error.status === 409) return stale()
      offline()
    } finally {
      if (state.refreshing === epoch) {
        state.refreshing = undefined
        if (state.dirty && epoch === state.epoch) {
          state.dirty = false
          void refresh()
        }
      }
    }
  }

  function stale() {
    voice?.reset()
    disconnect()
    clearTimeout(state.timer)
    state.etag = undefined
    browse(false)
    state.stale = true
    state.working = false
    by("earlier").hidden = true
    state.activity = state.pending = undefined
    by("steps").replaceChildren()
    by("metrics").textContent = ""
    state.epoch++
    for (const key of ["board", "messages", "activity"]) by(key).replaceChildren()
    controls()
  }

  by("discard").onclick = () => {
    if (by("draft").value && !window.confirm("Discard your draft and choose another chat?")) return
    state.stale = false
    select("")
  }

  function mission(data) {
    const goal = node("article", "", "card lead")
    goal.append(node("span", "PROJECT GOAL · " + (data.goal?.status ?? "unset"), "tag"),
      node("strong", data.goal?.title ?? "What should Main work on?"))
    if (data.goal?.criteria.length) {
      const list = node("ul")
      const met = data.goal.criteria.filter((item) => item.state === "met").length
      const progress = node("progress")
      progress.max = data.goal.criteria.length
      progress.value = met
      progress.setAttribute("aria-label", "Criteria met")
      goal.append(node("small", met + " / " + progress.max + " criteria met"), progress)
      list.append(...data.goal.criteria.map((item) => {
        const row = node("li", "", item.state)
        row.append(node("span", item.state === "met" ? "✓ Met" : item.state), item.text)
        return row
      }))
      goal.append(list)
    }
    const tasks = data.tasks ?? []
    const groups = new Map()
    for (const task of tasks) {
      const label = task.approval || task.error || ["Needs fresh review", "Review stalled", "Waiting for Main", "Checkpoint stopped"].includes(task.wait) || ["blocked", "failed", "rejected", "timed-out", "stopped"].includes(task.state) ? "Check"
        : ["merged", "cancelled"].includes(task.state) ? "Closed" : "Open"
      if (!groups.has(label)) groups.set(label, [])
      groups.get(label).push(task)
    }
    const team = node("div", "", "column")
    team.append(node("h2", "Team activity"))
    const main = node("article", "", "card")
    main.classList.add("main-agent")
    main.append(by("pair").querySelector(".mascot").cloneNode(true), node("span", "MAIN · " + (data.selected?.state ?? "no session"), "tag"), node("h2", data.selected?.title ?? "Start a chat with ＋"))
    if (data.activity) {
      const info = data.activity
      main.append(node("small", [info.phase, info.rate && info.rate + " tok/s avg", info.context && info.context.toLocaleString() + " context tokens", info.partial && "Recent steps only"].filter(Boolean).join(" · ")))
    }
    team.append(main)
    if (tasks.length) {
      const stats = node("div", "", "stats")
      const active = tasks.filter((task) => task.active).length
      const attention = groups.get("Check")?.length ?? 0
      for (const [number, name, style] of [[active, "Working", "working"], [attention, "Check", attention ? "attention" : ""], [tasks.length, data.omitted ? "Shown" : "Total", ""]]) {
        const cell = node("div", "", style)
        cell.append(node("strong", String(number)), node("small", name))
        stats.append(cell)
      }
      team.append(stats)
    }
    if (data.omitted) team.append(node("small", data.omitted + " more in the terminal"))
    if (data.incomplete) team.append(node("p", "Some project details are unavailable."))
    for (const label of ["Check", "Open", "Closed"]) {
      const group = groups.get(label)
      if (!group) continue
      const section = node("details", "", "tasks")
      section.open = by("board").querySelector("." + label)?.open ?? (label !== "Closed")
      section.classList.add(label)
      const summary = node("summary", label === "Check" ? "Needs attention" : label)
      summary.append(node("span", String(group.length)))
      section.append(summary)
      for (const task of group) {
        const card = node("article", "", "card")
        card.append(node("span", task.agent + " · " + task.state, "tag"), node("h2", task.title))
        if (task.tool) card.append(node("span", (task.review === "In review" && task.reviewer ? task.reviewer + " · " : "") + task.tool, "tool"))
        if (task.wait && task.wait !== task.state && !task.approval) card.append(node("small", task.wait, "wait"))
        const checks = [task.review, task.reviewer, task.round && "Round " + task.round, task.tests && "Tests " + task.tests].filter(Boolean)
        if (checks.length) card.append(node("small", checks.join(" · ")))
        const counts = [task.calls != null && task.calls + " tool calls", task.requests != null && task.requests + " requests"].filter(Boolean)
        if (counts.length) card.append(node("small", counts.join(" · ")))
        if (task.approval) card.append(node("p", "Awaiting approval in the terminal", "error"))
        if (task.error) card.append(node("p", task.error, "error"))
        if (label !== "Closed" && state.id) {
          const ask = node("button", "Ask Main →")
          ask.disabled = state.sending !== "idle"
          ask.dataset.task = JSON.stringify([task.agent, task.title])
          ask.onclick = () => discuss("Regarding the task “" + task.title + "” (" + task.agent + ") — ")
          card.append(ask)
        }
        section.append(card)
      }
      team.append(section)
    }
    if (!data.tasks?.length && !data.incomplete) team.append(node("p", "Delegated tasks will appear here as the team works."))
    const column = node("div", "", "column")
    const active = data.sessions.filter((item) => item.state !== "idle" && item.id !== state.id)
    if (active.length) {
      column.append(node("h2", "Other active chats"))
      for (const item of active) {
        const jump = node("button", chatTitle(item), "jump")
        jump.onclick = () => {
          if (by("sessions").disabled) return
          by("sessions").value = item.id
          by("sessions").onchange()
        }
        jump.dataset.chat = item.id
        column.append(jump)
      }
    }
    column.prepend(goal)
    const focused = document.activeElement
    const summary = focused?.closest(".tasks")?.classList[1]
    by("board").replaceChildren(column, team)
    if (focused?.dataset.task || focused?.dataset.chat || summary) {
      const current = focused.dataset.task || focused.dataset.chat
        ? [...by("board").querySelectorAll("button")].find((item) => focused.dataset.task ? item.dataset.task === focused.dataset.task : item.dataset.chat === focused.dataset.chat)
        : by("board").querySelector("." + summary + " summary")
      current?.focus({ preventScroll: true })
    }
    by("direct").textContent = state.id ? "Message Main →" : "Start a chat →"
    by("direct").onclick = () => state.id ? navigate("chat") : by("new").click()
  }

  function schedule() {
    clearTimeout(state.timer)
    if (document.hidden || state.locked) return
    const active = state.working || state.pending && Date.now() - state.pending.at < 30000
    const chatDelay = state.streaming ? (active ? 5000 : 12000) : (active ? 1000 : 6000)
    const galleryDelay = state.streaming ? 30000 : 5000
    state.timer = setTimeout(refresh, state.tab === "gallery" ? galleryDelay : state.tab === "chat" ? chatDelay : 6000)
  }

  function updateActivity() {
    if (document.hidden || state.locked || state.tab !== "chat") return
    const info = state.activity
    const pending = state.pending
    const phase = state.live ? "Writing" : state.sending === "sending" ? "Sending…" : pending ? Date.now() - pending.at < 15000 ? "Sent · awaiting Main" : "No acknowledgement yet · check terminal"
      : info?.phase ?? (state.working ? "Working" : "Ready")
    if (by("activity").textContent !== phase) by("activity").textContent = phase
    by("pulse").className = info?.failed || info?.waiting ? "attention" : state.working || pending || state.sending === "sending" ? "working" : ""
    const start = pending?.at ?? (info?.ended || state.working || phase === "Waiting for Main" ? info?.started : undefined)
    const duration = start && Math.max(0, Math.round(((pending ? Date.now() : info.ended ?? Date.now()) - start) / 1000))
    const metrics = [start && (duration < 60 ? duration + "s" : Math.floor(duration / 60) + "m " + duration % 60 + "s"),
      !pending && info?.calls && info.calls + (info.calls === 1 ? " call" : " calls"), !pending && info?.tokens && info.tokens + " tokens",
      !pending && info?.rate && info.rate + " tok/s avg"].filter(Boolean).join(" · ")
    if (by("metrics").textContent !== metrics) by("metrics").textContent = metrics
  }

  // iOS can resize just the visual viewport when the keyboard opens.
  const viewport = window.visualViewport
  const fitChat = () => {
    if (viewport && viewport.scale === 1 && viewport.height < window.innerHeight - 60)
      document.body.style.setProperty("--chat-height", viewport.height + "px")
    else document.body.style.removeProperty("--chat-height")
  }
  viewport?.addEventListener("resize", fitChat)
  fitChat()

  const log = by("messages")
  const atEnd = () => log.scrollHeight - log.scrollTop - log.clientHeight < 80
  log.onscroll = () => { by("latest").hidden = atEnd() }
  new window.ResizeObserver(() => {
    if (state.tab === "chat" && by("latest").hidden) log.scrollTop = log.scrollHeight
  }).observe(log)
  by("latest").onclick = () => { log.scrollTop = log.scrollHeight }
  setInterval(() => {
    if (state.working || state.pending || state.activity?.phase === "Waiting for Main") updateActivity()
  }, 1000)

  // Only render a small, inert Markdown subset. Model output never becomes HTML.
  function reply(target, message) {
    target.parentElement.classList.toggle("truncated", Boolean(message.truncated))
    target.replaceChildren()
    if (message.role === "user") return target.append(message.text)
    for (const [index, block] of message.text.split(/^```/m).entries()) {
      if (index % 2) {
        const code = node("pre", block.replace(/^[\w.+-]*\n/, "").trimEnd())
        code.tabIndex = 0
        target.append(code)
        continue
      }
      for (const match of block.matchAll(/^#{1,6} [^\n]+|\*\*[^*\n]+\*\*|`[^`\n]+`|[^\n*`#]+|[\s\S]/gm)) {
        const value = match[0]
        if (value.startsWith("**")) target.append(node("strong", value.slice(2, -2)))
        else if (value.startsWith("`") && value.length > 1) target.append(node("code", value.slice(1, -1)))
        else if (value.startsWith("#") && value.length > 1) target.append(node("strong", value.replace(/^#+ /, ""), "heading"))
        else target.append(value)
      }
    }
  }

  // Keep session content out of persistent browser storage.
  function discuss(text) {
    const draft = by("draft")
    if (!state.id || state.stale || state.sending !== "idle") return
    const next = draft.value + (draft.value ? "\n" : "") + text
    if (next.length > draft.maxLength) return notice("Your current draft is too long to add that reference.")
    draft.value = next
    navigate("chat")
    draft.focus()
  }

  function chat(data) {
    state.working = Boolean(data.selected && data.selected.state !== "idle")
    state.activity = data.activity
    by("earlier").hidden = !data.older
    const steps = data.activity?.recent ?? []
    by("steps").replaceChildren(node("small", steps.length ? "Recent tools" : "No tool calls this turn"),
      ...steps.map((step) => {
        const row = node("div", step.tool.replace(/^workflow_/, "").replaceAll("_", " "))
        row.append(node("small", step.status, step.status === "error" ? "error" : ""))
        return row
      }))
    if (data.activity?.partial) by("steps").prepend(node("small", "Partial turn · showing recent activity only"))
    if (data.activity?.context) by("steps").append(node("small", data.activity.context.toLocaleString() + " context tokens"))
    if (data.activity?.tokens) by("steps").append(node("small", "Average output speed includes time waiting for the model during completed steps."))
    if (state.pending && data.messages.some((item) => item.id === state.pending.id)) state.pending = undefined
    updateActivity()
    const follow = !log.childElementCount || atEnd() || state.pending
    state.live?.remove()
    const saved = state.live && data.messages.find((message) => message.id === state.cursor.message)
    const advanced = saved && (saved !== data.messages.at(-1) || data.activity?.phase && data.activity.phase !== "Writing")
    if (state.live && (!state.working || advanced)) {
      state.live = undefined
      updateActivity()
    }
    // Never display a partial snapshot alongside its live counterpart.
    if (state.live && saved && saved.text.length > state.live.lastChild.textContent.length
      && saved.text.startsWith(state.live.lastChild.textContent)) state.live.lastChild.textContent = saved.text
    const history = state.live && saved ? data.messages.slice(0, -1) : data.messages
    const messages = state.pending ? [...history, state.pending] : history
    if (!messages.length && !state.live) {
      const intro = empty("What shall we build?", "Send a message to Main or pick a conversation above.")
      intro.prepend(by("pair").querySelector(".mascot").cloneNode(true))
      log.replaceChildren(intro)
    }
    messages.forEach((message, index) => {
      const current = log.children[index]
      const key = message.id ?? message.role + message.at
      if (current?.dataset.key === key) {
        if (current.source !== message.text || current.truncated !== message.truncated) {
          reply(current.lastChild, message)
          current.source = message.text
          current.truncated = message.truncated
        }
        return
      }
      const item = node("article", "", "message " + message.role)
      item.dataset.key = key
      item.append(node("small", (message.role === "user" ? "You" : "Main") + " · " + date.format(message.at)),
        node("div", "", "copy"))
      reply(item.lastChild, message)
      item.source = message.text
      item.truncated = message.truncated
      if (current) current.replaceWith(item)
      else log.append(item)
    })
    while (log.childElementCount > Math.max(state.live ? 0 : 1, messages.length)) log.lastChild.remove()
    if (state.live) log.append(state.live)
    if (follow) log.scrollTop = log.scrollHeight
    by("latest").hidden = atEnd()
    voice?.snapshot(data, Boolean(state.live))
  }

  async function submit(route, spoken, hold) {
    if (state.stale || state.sending !== "idle" || !state.online) return
    const liveTurn = typeof spoken === "string"
    if (liveTurn && (state.working || state.pending || state.activity?.waiting)) return
    if (route === "new") voice?.reset()
    if (voice?.capturing) return
    const ticket = route === "send" && voice?.sending(liveTurn, hold)
    if (liveTurn && !ticket) return
    const stop = ticket?.controller?.signal
    // A radio handoff can leave this POST in flight after the user has
    // checked the conversation and submitted another draft in the same tab.
    const epoch = ++state.epoch
    const text = spoken ?? by("draft").value
    let posting = false
    state.sending = "sending"
    clearTimeout(state.timer)
    controls()
    updateActivity()
    try {
      if (route === "send" && !state.id) {
        const created = await request("new", {}, undefined, stop)
        if (epoch !== state.epoch) return
        stop?.throwIfAborted()
        state.id = created.id
        connect()
      }
      posting = true
      const result = await request(route, route === "new" ? {} : { id: state.id, text, ...voice?.wants(ticket) && { speak: true } }, undefined, stop)
      if (epoch !== state.epoch) return
      state.sending = "idle"
      if (!liveTurn) by("draft").value = ""
      by("draft").placeholder = "Message Main…"
      if (route === "new") {
        state.tab = "chat"
        select(result.id)
      } else {
        state.pending = { role: "user", id: result.receipt, text, at: Date.now() }
        voice?.sent(ticket, state.id, result.receipt)
        state.etag = undefined
        updateActivity()
        void refresh()
      }
      controls()
      return Boolean(result.receipt)
    } catch (error) {
      if (epoch !== state.epoch) return
      if (stop?.aborted) {
        state.sending = posting ? "uncertain" : "idle"
        controls()
        void refresh()
        return
      }
      if (error.status === 409) {
        state.sending = "idle"
        return stale()
      }
      if (error.status === 401) return lock("Session ended. Use /phone or restart host web to pair again.")
      offline()
    }
  }

  by("new").onclick = () => {
    if (!by("draft").value || window.confirm("Discard this draft and start a new chat?")) void submit("new")
  }
  by("start").onclick = by("new").onclick
  by("draft").oninput = controls
  by("draft").onkeydown = (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && !event.isComposing) by("composer").requestSubmit()
  }
  by("composer").onsubmit = (event) => {
    event.preventDefault()
    if (!by("send").disabled) void submit("send")
  }
  by("resolve").onclick = () => {
    state.sending = "idle"
    controls()
  }

  // Native lazy loading can fetch a whole page of thumbnails on a phone.
  // Keep work near the reader and let the next batch arrive during scrolling.
  const nearby = window.IntersectionObserver && new window.IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting || state.tab !== "gallery" || state.locked || !target.isConnected) continue
      if (target === by("more")) {
        if (!target.hidden) moreTiles()
        continue
      }
      nearby.unobserve(target)
      target.src = "thumb/" + target.dataset.frame
    }
  }, { rootMargin: "500px 0px" })

  function gallery(previous) {
    const kind = by("kind").value
    const query = by("search").value.toLowerCase()
    const finding = (shot) => shot.warning || ["Needs fixes", "Reviewed with findings"].includes(shot.review)
    const findings = by("findings")
    const limited = findings.getAttribute("aria-pressed") === "true"
    findings.hidden = !limited && !state.shots.some(finding)
    state.visible = state.shots.filter((shot) => (!limited || finding(shot)) && (!kind || shot.kind === kind)
      && (!query || [shot.title, shot.agent, shot.description].join(" ").toLowerCase().includes(query)))
    const groups = new Map()
    for (const shot of state.visible) {
      const key = shot.group ?? shot.id
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(shot)
    }
    const grouped = groups.size < state.visible.length
    by("all-shots").hidden = !grouped
    const collapse = grouped && by("all-shots").getAttribute("aria-pressed") !== "true"
    by("count").textContent = collapse ? groups.size + " groups · " + state.visible.length + " captures" : state.visible.length
    state.tiles = collapse ? [...groups.values()] : state.visible.map((shot) => [shot])
    const queryKey = JSON.stringify([kind, query, by("all-shots").getAttribute("aria-pressed"), limited])
    if (state.queryKey !== queryKey || !state.galleryLimit) state.galleryLimit = 36
    state.queryKey = queryKey
    // Keep decoded images and scroll anchors in place when new shots arrive.
    const grid = by("grid")
    // Pin one visible tile by its measured position. Rows can have different
    // heights, and browsers disagree on native anchoring in a wrapping grid.
    const focused = document.activeElement
    const reading = previous && window.scrollY > 0 && grid.getBoundingClientRect().top < 0
    const anchor = reading && (grid.contains(focused) ? focused : [...grid.children].find((button) => button.getBoundingClientRect().bottom > 0))
    const before = anchor && anchor.getBoundingClientRect().top
    if (anchor) state.galleryLimit = Math.max(state.galleryLimit, 1 + state.tiles.findIndex((items) => items[0].id === anchor.dataset.capture))
    const batch = state.tiles.slice(0, state.galleryLimit)
    const keep = new Set(batch.map((items) => items[0].id))
    const retained = new Map()
    for (const button of [...grid.children]) {
      if (keep.has(button.dataset.capture)) {
        retained.set(button.dataset.capture, button)
        continue
      }
      if (button.dataset.capture) nearby?.unobserve(button.firstChild)
      button.remove()
    }
    let current = grid.firstChild
    for (const items of batch) {
      const button = tile(items, retained.get(items[0].id), !retained.size && grid.childElementCount < 4)
      if (current === button) current = current.nextSibling
      else grid.insertBefore(button, current)
    }
    if (document.activeElement !== focused && grid.contains(focused)) focused.focus({ preventScroll: true })
    by("more").hidden = state.tiles.length <= state.galleryLimit
    nearby?.observe(by("more"))
    if (!state.visible.length) grid.append(state.shots.length ? empty("No matches", "Try a different filter.") :
      empty("No captures yet", "Images, videos, renders and screenshots saved by NurelCode will appear here."))
    if (anchor?.isConnected) window.scrollBy(0, anchor.getBoundingClientRect().top - before)
    if (!reading) by("arrivals").hidden = true
    else if (state.visible.some((shot) => shot.frames.length > (previous.get(shot.id) ?? 0))) by("arrivals").hidden = false
  }

  by("arrivals").onclick = () => {
    window.scrollTo(0, 0)
    by("arrivals").hidden = true
    by("grid").firstElementChild?.focus({ preventScroll: true })
  }
  window.addEventListener("scroll", () => {
    if (state.tab === "gallery" && window.scrollY === 0) by("arrivals").hidden = true
  }, { passive: true })

  function tile(items, button = node("button", "", "tile"), eager = false) {
    const shot = items[0]
    if (!button.dataset.capture) {
      button.dataset.capture = shot.id
      const image = node("img")
      image.decoding = "async"
      image.loading = eager ? "eager" : "lazy"
      image.alt = ""
      button.append(image, node("strong"), node("small"))
    }
    const [image, title, label, stack] = button.children
    const frame = shot.run || shot.pending ? shot.frames.at(-1) : shot.frames[0]
    if (image.dataset.frame !== frame) {
      image.dataset.frame = frame
      if (nearby && !eager && !image.src) nearby.observe(image)
      else image.src = "thumb/" + frame
    }
    const meta = [shot.pending ? "● In progress" : shot.stage || (shot.clip ? "▶ video" : shot.kind),
      shot.test && "trial", shot.review || shot.agent, shot.frames.length > 1 && shot.frames.length + " frames"].filter(Boolean).join(" · ")
    button.classList.toggle("pending", Boolean(shot.pending))
    const group = items.length > 1 ? items.length + " captures" + (items.some((item) => item.warning) ? " · warning" : "") : ""
    if (title.textContent !== shot.title) title.textContent = shot.title
    if (label.textContent !== meta) label.textContent = meta
    if (!group) stack?.remove()
    else if (!stack) button.append(node("small", group, "stack"))
    else if (stack.textContent !== group) stack.textContent = group
    button.onclick = () => preview(shot, items.length > 1 ? items : state.visible)
    return button
  }

  function moreTiles() {
    const start = state.galleryLimit
    state.galleryLimit += 36
    by("grid").append(...state.tiles.slice(start, state.galleryLimit).map((items) => tile(items)))
    by("more").hidden = state.tiles.length <= state.galleryLimit
  }
  by("more").onclick = moreTiles
  by("findings").onclick = () => {
    const button = by("findings")
    button.setAttribute("aria-pressed", String(button.getAttribute("aria-pressed") !== "true"))
    gallery()
  }
  by("all-shots").onclick = () => {
    const toggle = by("all-shots")
    const expand = toggle.getAttribute("aria-pressed") !== "true"
    toggle.setAttribute("aria-pressed", String(expand))
    toggle.textContent = expand ? "Group captures" : "Show all captures"
    gallery()
  }

  function preview(shot, items, resume) {
    if (!shot) return
    const body = by("preview")
    const index = items.indexOf(shot)
    const browsing = items === state.visible
    const compare = by("compare")
    const related = shot.group && state.shots.filter((item) => item.group === shot.group)
    const adjacent = related?.length > 1 && (related[related.findIndex((item) => item.id === shot.id) + 1] ?? related.at(-2))
    compare.hidden = !adjacent
    const show = (src, video, selected = -1, follow = false) => {
      // Opening a live journey follows new checkpoints until the reader
      // explicitly selects a frame, switches to Compare or leaves the viewer.
      state.follow = shot.pending ? () => {
        const next = state.shots.find((item) => follow && shot.run ? item.run === shot.run : item.id === shot.id)
        if (!next || (next.pending && next.id === shot.id && next.frames.at(-1) === shot.frames.at(-1))) return
        const group = browsing && state.visible.includes(next) ? state.visible : state.shots.filter((item) => item.group === next.group)
        preview(next, group, { follow, selected })
      } : undefined
      compare.setAttribute("aria-pressed", "false")
      compare.textContent = "Compare"
      // A new checkpoint may only extend the strip while reading an earlier
      // frame. Keep the decoded image instead of fetching it again.
      const refocus = body.contains(document.activeElement)
      const shown = body.firstElementChild
      const media = !video && shown?.getAttribute("src") === src ? shown : node(video ? "video" : "img")
      if (media !== shown) media.src = src
      media.alt = shot.title
      media.controls = media.playsInline = true
      const open = node("a", video ? "Open video ↗" : "Open full image ↗")
      open.href = src
      open.target = "_blank"
      open.rel = "noopener"
      body.replaceChildren(media, node("h2", shot.title), node("small", date.format(shot.at) + " · " + (index + 1) + " / " + items.length), open)
      if (shot.pending) body.append(node("strong", "In progress · " + (shot.labels?.[selected] || "Frame " + (selected + 1)), "tag"))
      if (shot.frames.length > 1 || shot.clip) {
        const strip = node("div", "", "frames")
        body.append(strip)
        for (const [index, name] of shot.frames.entries()) {
          const frame = node("button", shot.labels?.[index] || "Frame " + (index + 1))
          frame.setAttribute("aria-pressed", String(index === selected))
          frame.onclick = () => show("frame/" + name, false, index)
          strip.append(frame)
          if (!follow && selected === index && (!resume || refocus)) frame.focus({ preventScroll: true })
        }
        if (selected >= 0) strip.scrollLeft = Math.max(0, strip.children[selected].offsetLeft - strip.offsetLeft - 8)
        if (shot.pending && !follow) {
          const latest = node("button", "Follow latest")
          latest.onclick = () => show("frame/" + shot.frames.at(-1), false, shot.frames.length - 1, true)
          strip.append(latest)
        }
        if (shot.clip && !video) {
          const play = node("button", "Watch clip")
          play.onclick = () => show("clip/" + shot.clip, true)
          body.append(play)
        }
      }
      if (shot.review) body.append(node("strong", shot.review, "tag"))
      if (shot.warning) body.append(node("p", shot.warning, "error"))
      body.append(node("p", shot.description))
      if (state.id && !state.stale && state.sending === "idle") {
        const ask = node("button", "Discuss with Main →", "primary")
        ask.onclick = () => discuss("Regarding screens: " + shot.id + (selected >= 0 ? ", frame " + (selected + 1) : "") + " — ")
        body.append(ask)
      }
    }
    const single = () => show(shot.clip ? "clip/" + shot.clip : "frame/" + shot.frames[0], Boolean(shot.clip), shot.clip ? -1 : 0)
    if (resume && !resume.follow && shot.frames[resume.selected]) show("frame/" + shot.frames[resume.selected], false, resume.selected)
    else if (shot.pending || shot.run) show("frame/" + shot.frames.at(-1), false, shot.frames.length - 1, true)
    else single()
    compare.onclick = () => {
      if (!adjacent || compare.getAttribute("aria-pressed") === "true") return single()
      state.follow = undefined
      compare.setAttribute("aria-pressed", "true")
      compare.textContent = "Back"
      const pair = node("div", "", "compare")
      for (const item of [shot, adjacent]) {
        const figure = node("figure")
        const link = node("a")
        link.href = "frame/" + item.frames[0]
        link.target = "_blank"
        link.rel = "noopener"
        const image = node("img")
        image.src = link.href
        image.alt = item.title
        link.append(image)
        figure.append(link, node("figcaption", item.title), node("small", date.format(item.at)))
        pair.append(figure)
      }
      body.replaceChildren(node("h2", "Compare first frames"), pair)
      if (state.id && !state.stale && state.sending === "idle") {
        const ask = node("button", "Discuss comparison →", "primary")
        ask.onclick = () => discuss("Compare screens " + shot.id + " and " + adjacent.id + " — ")
        body.append(ask)
      }
      by("detail").scrollTop = 0
    }
    by("previous").disabled = by("next").disabled = items.length < 2
    by("previous").onclick = () => preview(items.at(index - 1), items)
    by("next").onclick = () => preview(items[(index + 1) % items.length], items)
    if (!by("detail").open) by("detail").showModal()
    if (!resume) by("detail").scrollTop = 0
  }
  by("detail").onclose = () => {
    state.follow = undefined
    by("preview").replaceChildren()
    by("compare").onclick = by("previous").onclick = by("next").onclick = null
  }
  by("close").onclick = () => by("detail").close()
  by("search").oninput = by("kind").onchange = () => gallery()
  window.addEventListener("offline", offline)
  window.addEventListener("online", refresh)
  window.addEventListener("pagehide", () => voice?.reset())
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      clearTimeout(state.timer)
      voice?.reset()
      return disconnect()
    }
    // A conditional refresh can return 304 without repainting the controls.
    voice?.render()
    void refresh()
  })
  const invite = window.location.hash.slice(1)
  if (invite) window.history.replaceState(null, "", window.location.pathname)
  if (/^[a-f0-9]{32}$/.test(invite)) void pair(invite)
  else navigate("chat")
}
