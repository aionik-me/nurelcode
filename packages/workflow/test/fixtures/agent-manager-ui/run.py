import atexit
import base64
import codecs
import errno
import fcntl
import json
import os
import pty
import re
import select
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time
import unicodedata
import zlib
from pathlib import Path

sys.dont_write_bytecode = True

NODE, EXE = sys.argv[1:3]
scenario = sys.argv[3] if len(sys.argv) > 3 else "manager"
assert scenario in ["manager", "model-pick", "primary-switch", "openrouter-switch", "cards", "setup-failure", "proposals", "help-panel", "info-panels", "goals", "screens", "files-remote", "watch", "paste", "connect", "connection-watch", "onboarding", "big-session", "bridge", "terminal", "terminal-remote", "home", "live-roster", "council-metrics", "workflow", "team-setup", "connect-roles", "services", "screens-gallery", "image-refresh", "plugins", "companion", "startup", "permissions", "sidebar-attach", "keeper", "keeper-exit", "send-now"], scenario
root = Path(tempfile.mkdtemp(prefix="nurel-agent-manager-ui-")).resolve()
os.chmod(root, 0o700)
print("Evidence: " + str(root), flush=True)
active = None
server = None
output = bytearray()
# What screen() has laid out of `output` at each terminal size it was read at, newest last.
layouts = {}
steps = []
columns = 140
rows = 40
# The first frame waits on the runtime's start, which a busy machine (other suites running) can hold
# for tens of seconds, and one with every core taken for minutes; what follows it is timed as before.
# Only a ceiling: each step it bounds goes on as soon as its condition holds.
STARTUP = 180
# A bare Node.js start takes well under this on an idle machine. A busy one (other suites, a CPU hog)
# slows every start alike, so the bounds on how soon a launch draws, written for an idle machine, are
# scaled by how much slower than this a bare start is in the same run, just before it (node_slowdown).
IDLE_NODE_START = 0.1


def interrupted(number, _frame):
    for owned_process in [active, server]:
        if owned_process is not None and owned_process.poll() is None:
            os.killpg(owned_process.pid, signal.SIGKILL)
    raise SystemExit(128 + number)


signal.signal(signal.SIGINT, interrupted)
signal.signal(signal.SIGTERM, interrupted)


def owned(args, timeout, cwd=None, env=None):
    global active
    # The runtime's run command reads a stdin that is not a terminal until it closes; an
    # inherited open one would hold the seed forever.
    process = subprocess.Popen(args, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               text=True, start_new_session=True)
    active = process
    try:
        stdout, stderr = process.communicate(timeout=timeout)
        assert process.returncode == 0, stderr[-2000:]
        return stdout
    finally:
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGKILL)
            process.communicate(timeout=3)
        active = None


def node_slowdown():
    # How many times slower than on an idle machine a program starts here now: the median of five bare
    # Node.js starts, never below 1, so an idle machine is held to the bound as written.
    took = []
    for _ in range(5):
        began = time.monotonic()
        owned([NODE, "-e", ""], STARTUP)
        took.append(time.monotonic() - began)
    return max(1.0, sorted(took)[2] / IDLE_NODE_START)


ORNITH_SEAT = "ses_0ornithseat00000000000000"
GHOST_SEAT = "ses_0ghostseat000000000000000"
REMOVED_SEAT = "ses_0removedskepticseat0000"
SAGE_SEAT = "ses_0sageseat0000000000000000"
SKEPTIC_SEAT = "ses_0skepticseat0000000000000"
OWL_SEAT = "ses_0owlseat00000000000000000"
SERVICE_TASK = "task-0123456789abcdef0123456789abcdef"


def seed_big_session(db, sid):
    # A long chat written straight into the runtime's database, as tui-stress does: about 3,000
    # messages of turns with reasoning, tool calls and replies, helpers main started (task and
    # workflow_agent_start calls with child sessions), a compaction and its summary, and at the
    # end the kinds of parts that are heavy to show: a step of 24 parallel reads, a long reply, a
    # pasted image's data URL, a failed tool and a one-line 64 KB file write. The terminal UI
    # holds the newest 100 messages of a session; the runtime serves the rest.
    import random
    import sqlite3
    rng = random.Random(7)
    connection = sqlite3.connect(db)
    template = json.loads(connection.execute("SELECT data FROM message WHERE session_id=? AND json_extract(data,'$.role')='assistant' LIMIT 1", (sid,)).fetchone()[0])
    template.pop("id", None)
    project, directory = connection.execute("SELECT project_id, directory FROM session WHERE id=?", (sid,)).fetchone()
    connection.execute("DELETE FROM part WHERE session_id=?", (sid,))
    connection.execute("DELETE FROM message WHERE session_id=?", (sid,))
    clock = [int(time.time() * 1000) - 6 * 3600 * 1000]
    counters = {}

    def tick():
        clock[0] += 300
        return clock[0]

    def write(session, info, parts):
        # Ids ascend in time across every session, below the runtime's own for new messages.
        counters[session] = counters.get(session, 0) + 1
        created = tick()
        mid = f"msg_0{created:015x}"
        info = {**info, "sessionID": session, "time": {"created": created, **({"completed": created + 200} if info["role"] == "assistant" else {})}}
        connection.execute("INSERT INTO message(id,session_id,time_created,time_updated,data) VALUES(?,?,?,?,?)", (mid, session, created, created, json.dumps(info)))
        for n, part in enumerate(parts):
            connection.execute("INSERT INTO part(id,message_id,session_id,time_created,time_updated,data) VALUES(?,?,?,?,?,?)",
                               (f"prt_{mid[4:]}{n:03d}", mid, session, created, created, json.dumps({**part, "sessionID": session, "messageID": mid})))
        return mid

    def user(session, parts):
        return write(session, {"role": "user", "agent": "nurel", "model": {"providerID": "lan", "modelID": "glm"}}, parts)

    def assistant(session, parent, parts, **extra):
        tokens = {"input": rng.randint(20000, 90000), "output": rng.randint(100, 2000), "reasoning": rng.randint(0, 800), "cache": {"read": rng.randint(0, 60000), "write": 0}}
        return write(session, {**template, "parentID": parent, "tokens": tokens, "finish": "tool-calls", "cost": 0, **extra}, parts)

    def text(kind, size):
        line = "Checked the fixture evidence and the next step follows from it; nothing here is live. "
        return {"type": kind, "text": (line * (size // len(line) + 1))[:size], "time": {"start": clock[0], "end": clock[0] + 1}}

    def tool(name, args, output, status="completed", metadata=None):
        state = {"status": status, "input": args, "time": {"start": clock[0], "end": clock[0] + 1}}
        state.update({"error": output} if status == "error" else {"output": output, "title": name, "metadata": metadata or {}})
        return {"type": "tool", "tool": name, "callID": f"call_{rng.getrandbits(48):012x}", "state": state}

    def ordinary():
        name = rng.choice(["bash", "read", "grep", "edit", "glob"])
        args = {"bash": {"command": f"npm test -- --grep case-{rng.randint(1, 400)}", "description": "Run a focused test"}, "read": {"filePath": f"{directory}/src/module-{rng.randint(1, 90)}.js"},
                "grep": {"pattern": f"export function \\w+{rng.randint(1, 9)}", "path": directory}, "edit": {"filePath": f"{directory}/src/module-{rng.randint(1, 90)}.js", "oldString": "const a = 1", "newString": "const a = 2"},
                "glob": {"pattern": "src/**/*.js"}}[name]
        return tool(name, args, "fixture output line\n" * rng.randint(20, 600))

    def child(title, steps):
        session = f"ses_0child{len(counters):04d}{rng.getrandbits(48):012x}"
        connection.execute("INSERT INTO session(id,project_id,parent_id,slug,directory,title,version,time_created,time_updated) VALUES(?,?,?,?,?,?,?,?,?)",
                           (session, project, sid, f"fixture-{len(counters)}", directory, title, VERSION, clock[0], clock[0]))
        parent = user(session, [{"type": "text", "text": f"{title}: check the fixture work and report."}])
        for _ in range(steps):
            assistant(session, parent, [{"type": "step-start"}, text("reasoning", rng.randint(200, 1500)), ordinary(), {"type": "step-finish", "reason": "tool-calls"}])
        assistant(session, parent, [{"type": "text", "text": f"{title} found nothing blocking."}], finish="stop")
        return session

    def helper_call(turn):
        agent = ["code-review", "project-check", "discover", "code-review-b"][turn % 4]
        session = child(f"{agent}: fixture review {turn}", 10)
        if turn % 2:
            return tool("task", {"description": f"Review turn {turn}", "prompt": "Review the latest change for regressions.", "subagent_type": agent},
                        f"task_id: {session}\n\n<task_result>No blocking findings.</task_result>", metadata={"sessionId": session, "summary": []})
        return tool("workflow_agent_start", {"agent": agent, "prompt": "Check the latest change."}, json.dumps({"id": session, "status": "running"}), metadata={"agent": agent, "sessionId": session})

    def turn_of(turn, steps, tools):
        parent = user(sid, [{"type": "text", "text": f"Turn {turn}: continue with the fixture task and keep the evidence current."}])
        for step in range(steps):
            parts = [{"type": "step-start"}, text("reasoning", rng.randint(300, 3000))]
            parts += [ordinary() for _ in range(rng.randint(1, tools))]
            if step == 0 and turn % 6 == 0:
                parts.append(helper_call(turn))
            if step == steps - 1:
                parts.append(text("text", rng.randint(200, 1500)))
            parts.append({"type": "step-finish", "reason": "tool-calls"})
            assistant(sid, parent, parts)
        return parent

    turn = 0
    while counters.get(sid, 0) < 2800:
        turn_of(turn, rng.randint(2, 7), 3)
        turn += 1
    compacted = user(sid, [{"type": "compaction", "auto": True}])
    assistant(sid, compacted, [{"type": "text", "text": "Summary of the work so far: the fixture task is half done; the evidence is current."}], summary=True, finish="stop")
    while counters[sid] < 2940:
        turn_of(turn, rng.randint(3, 8), 6)
        turn += 1
    parent = user(sid, [{"type": "text", "text": "Read every module before the next step."}])
    assistant(sid, parent, [{"type": "step-start"}] + [tool("read", {"filePath": f"{directory}/src/module-{n}.js"}, "fixture line\n" * 400) for n in range(24)] + [{"type": "step-finish", "reason": "tool-calls"}])
    assistant(sid, parent, [text("reasoning", 6000), text("text", 120000)], finish="stop")
    image = "data:image/png;base64," + "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" * 22000
    turn_of(turn + 1, 4, 6)
    parent = user(sid, [{"type": "text", "text": "Here is the screenshot of the failure."}, {"type": "file", "mime": "image/png", "filename": "failure.png", "url": image}])
    assistant(sid, parent, [{"type": "step-start"}, text("reasoning", 1200), tool("bash", {"command": "npm run build"}, "Error: build failed: exit code 1", status="error"), {"type": "step-finish", "reason": "tool-calls"}])
    assistant(sid, parent, [{"type": "step-start"}, text("reasoning", 900), helper_call(turn + 2), {"type": "step-finish", "reason": "tool-calls"}])
    assistant(sid, parent, [{"type": "step-start"}, tool("write", {"filePath": f"{directory}/fixtures/data.json", "content": json.dumps({"rows": [{"id": n, "path": f"/srv/data/{n}/item.json"} for n in range(1700)]}, separators=(",", ":"))}, "Wrote file successfully."), {"type": "step-finish", "reason": "tool-calls"}])
    result = "\n".join(f"preview-row-{i:02d}" for i in range(1, 16))
    assistant(sid, parent, [tool("bash", {"command": "npm run checks"}, result, metadata={"output": result})])
    assistant(sid, parent, [text("reasoning", 800), {"type": "text", "text": "BIG-SESSION-READY: the fixture history is loaded."}], finish="stop")
    connection.execute("INSERT INTO session(id,project_id,parent_id,slug,directory,title,version,time_created,time_updated) VALUES(?,?,?,?,?,?,?,?,?)",
                       (ORNITH_SEAT, project, sid, "fixture-ornith", directory, "Council B · ornith · council-0b1c2d3e", VERSION, clock[0], clock[0]))
    parent = user(ORNITH_SEAT, [{"type": "text", "text": "ORNITH-SEAT: check the plan against the goal."}])
    for _ in range(12):
        assistant(ORNITH_SEAT, parent, [{"type": "step-start"}, text("reasoning", 900), ordinary(), {"type": "step-finish", "reason": "tool-calls"}])
    assistant(ORNITH_SEAT, parent, [{"type": "text", "text": "ORNITH-SEAT: the plan is sound."}], finish="stop")
    connection.execute("UPDATE session SET title=? WHERE id=?", ("Large fixture session", sid))
    connection.commit()
    stored = connection.execute("SELECT count(*) FROM message WHERE session_id=?", (sid,)).fetchone()[0]
    parts = connection.execute("SELECT count(*) FROM part WHERE session_id=?", (sid,)).fetchone()[0]
    children = connection.execute("SELECT count(*) FROM session WHERE parent_id=?", (sid,)).fetchone()[0]
    connection.close()
    print(f"Seeded a long chat: {stored} messages, {parts} parts, {children} child sessions", flush=True)


def seed_council_seats(db, sid):
    # The seats of a running consultation, written straight into the runtime's database as the long
    # chat's are: sage's cold session mid-turn (its first step's reply recorded, with 112,000 tokens
    # in and 800 out), skeptic's fork of main (main's copied reply of 200,900 tokens, then its own
    # turn and reply of 50,300, then the reminder it was sent) and owl's, which has posted. Returns
    # the turns' message ids, which the consultation's turn records name.
    import sqlite3
    connection = sqlite3.connect(db)
    template = json.loads(connection.execute("SELECT data FROM message WHERE session_id=? AND json_extract(data,'$.role')='assistant' LIMIT 1", (sid,)).fetchone()[0])
    template.pop("id", None)
    project, directory = connection.execute("SELECT project_id, directory FROM session WHERE id=?", (sid,)).fetchone()
    clock = [int(time.time() * 1000) - 600000]

    def write(session, info, text):
        clock[0] += 300
        created = clock[0]
        mid = f"msg_0{created:015x}"
        info = {**info, "sessionID": session, "time": {"created": created, **({"completed": created + 200} if info["role"] == "assistant" else {})}}
        connection.execute("INSERT INTO message(id,session_id,time_created,time_updated,data) VALUES(?,?,?,?,?)", (mid, session, created, created, json.dumps(info)))
        connection.execute("INSERT INTO part(id,message_id,session_id,time_created,time_updated,data) VALUES(?,?,?,?,?,?)",
                           (f"prt_{mid[4:]}000", mid, session, created, created, json.dumps({"type": "text", "text": text, "sessionID": session, "messageID": mid})))
        return mid

    def user(session, text):
        return write(session, {"role": "user", "agent": "council", "model": {"providerID": "bench", "modelID": "council"}}, text)

    def reply(session, parent, model, used, out, cached=0):
        return write(session, {**template, "parentID": parent, "providerID": "bench", "modelID": model, "finish": "tool-calls", "cost": 0,
                               "tokens": {"input": used, "output": out, "reasoning": 0, "cache": {"read": cached, "write": 0}}}, "Checked the fixture plan.")

    for seat, title in [(SAGE_SEAT, "Council A · sage · council-0c0ffee5"), (SKEPTIC_SEAT, "Council B · skeptic · council-0c0ffee5"), (OWL_SEAT, "Council C · owl · council-0c0ffee5")]:
        connection.execute("INSERT INTO session(id,project_id,parent_id,slug,directory,title,version,time_created,time_updated) VALUES(?,?,?,?,?,?,?,?,?)",
                           (seat, project, sid, seat[-12:], directory, title, VERSION, clock[0], clock[0]))
    turns = {"sage": user(SAGE_SEAT, "[Council turn] Is the fixture plan sound?")}
    reply(SAGE_SEAT, turns["sage"], "council", 100000, 800, 12000)
    reply(SKEPTIC_SEAT, user(SKEPTIC_SEAT, "Main's own question, copied with its chat"), "fork", 200000, 900)
    turns["skeptic"] = user(SKEPTIC_SEAT, "[Council turn] Is the fixture plan sound?")
    reply(SKEPTIC_SEAT, turns["skeptic"], "fork", 50000, 300)
    turns["reminder"] = user(SKEPTIC_SEAT, "[Council · member B] File your post with workflow_council_post.")
    turns["owl"] = user(OWL_SEAT, "[Council turn] Is the fixture plan sound?")
    reply(OWL_SEAT, turns["owl"], "council", 30000, 500)
    connection.commit()
    connection.close()
    return turns


# The pinned runtime 1.19.4, or 1.4.3, which NurelCode still supports: every check below holds on both.
VERSION = owned([EXE, "--version"], STARTUP).strip()
assert VERSION in ["1.4.3", "1.19.4"], f"Expected runtime 1.19.4 or 1.4.3, got {VERSION}"
# The runtime keeps the sessions in NurelCode's own database (runtimeDatabase in src/engine/index.js).
DATABASE = root / "data" / "nurelcode" / "runtime" / "opencode.db"
setup = Path(__file__).parent.parent / "tui-stress/setup.js"
if scenario in ["keeper", "keeper-exit"]:
    from keeper_exit import quit_ui
    from keeper_provider import start_provider
    keeper_provider, keeper_closing = start_provider(root)

    def close_keeper_provider():
        keeper_closing.set()
        keeper_provider.shutdown()
        keeper_provider.server_close()

    atexit.register(close_keeper_provider)
    owned([NODE, str(Path(__file__).with_name("keeper-setup.js")), str(root), EXE, VERSION, str(keeper_provider.server_address[1])], STARTUP)
else:
    owned([NODE, str(setup), str(root), EXE, VERSION, scenario], STARTUP)
if scenario == "info-panels":
    owned([NODE, str(Path(__file__).with_name("info-setup.js")), str(root)], STARTUP)
if scenario == "model-pick":
    owned([NODE, str(Path(__file__).with_name("model-pick-setup.js")), str(root)], STARTUP)
if scenario in ["primary-switch", "openrouter-switch", "cards", "setup-failure"]:
    owned([NODE, str(Path(__file__).with_name("primary-setup.js")), str(root), scenario], STARTUP)
if scenario == "permissions":
    owned([NODE, str(Path(__file__).with_name("permission-setup.js")), str(root)], STARTUP)
if scenario == "send-now":
    owned([NODE, str(Path(__file__).with_name("send-now-setup.js")), str(root)], STARTUP)
env = json.loads((root / "environment.json").read_text())
(root / "environment.json").unlink()
if scenario == "help-panel" and sys.platform == "linux":
    # Test WSL desktop routing without launching a real Windows helper.
    for key in ("SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY", "NURELCODE_SSH_HOST"):
        env.pop(key, None)
    env.update(WSL_DISTRO_NAME="Ubuntu", NURELCODE_DESKTOP="linux")
if scenario in ["paste", "home", "keeper", "keeper-exit", "connect", "screens"]:
    # Local launches wherever the checks run (an SSH login's variables would hide the paste hint
    # and append "on user@host" to missing-key lines in PROVIDERS):
    # --paste as in macOS Terminal, whose chat prompt names Ctrl+V for pictures.
    env = {key: value for key, value in env.items() if key not in ["SSH_CONNECTION", "SSH_CLIENT", "NURELCODE_SSH_HOST"]}
    if scenario in ["paste", "keeper", "keeper-exit"]:
        env["TERM_PROGRAM"] = "Apple_Terminal"
ui = json.loads((root / "tui.json").read_text())
ui["plugin"].append([Path(__file__).with_name("probe.js").resolve().as_uri(), {"trace": str(root / "dialogs.jsonl"), "reads": str(root / "reads.jsonl"), "frames": str(root / "frames.jsonl")}])
if scenario == "connection-watch":
    options = next(item[1] for item in ui["plugin"] if isinstance(item, list) and item[0].endswith("/src/tui.jsx"))
    main = options["roster"]["main"]
    options["connection"] = str(root / "connection.fifo")
    os.mkfifo(root / "connection.fifo", 0o600)

    def connection_record(reason):
        entry = {"server": main["destination"], "state": "unreachable", "since": 1, "reason": reason}
        return {"version": 1, "pid": os.getpid(), "started": 1, "updated": 1, "done": True, "finished": 1, "warnings": [],
                "servers": {main["destination"]: {"state": "ready", "since": 1, "checked": 1}},
                "models": {main["reference"]: entry}, "agents": {main["id"]: {**entry, "model": main["reference"]}}}

    (root / "connection-old.json").write_text(json.dumps(connection_record("STALE-READ")))
    (root / "connection-new.json").write_text(json.dumps(connection_record("FRESH-SAMPLE")))
(root / "tui.json").write_text(json.dumps(ui))
if scenario in ["primary-switch", "openrouter-switch"]:
    owned([EXE, "run", "--format", "json", "--agent", "thinker", "PRIMARY-FRESH"], 20,
          cwd=root / "project", env=env)
# A fresh data folder starts with the runtime's one-time database migration, slow on a busy machine.
seeded = time.monotonic()
seed = owned([EXE, "run", "--format", "json", "--agent", "nurel", "Seed isolated agent manager"], 120,
             cwd=root / "project", env=env)
print(f"Seeded in {time.monotonic() - seeded:.1f} s", flush=True)
session = next(json.loads(line)["sessionID"] for line in seed.splitlines()
               if line.startswith("{") and json.loads(line).get("sessionID"))
watch = None
if scenario == "watch":
    # A second seeded session stands in for the backend coder's: a session of the project the
    # TUI never opens, read only through the runtime.
    coder_seed = owned([EXE, "run", "--format", "json", "--agent", "nurel", "Seed coder session"], 120, cwd=root / "project", env=env)
    coder_session = next(json.loads(line)["sessionID"] for line in coder_seed.splitlines()
                         if line.startswith("{") and json.loads(line).get("sessionID"))
    owned([NODE, str(Path(__file__).with_name("watch-setup.js")), str(root), session, coder_session], STARTUP)
    watch = json.loads((root / "watch.json").read_text())
    # The displayed coder is metadata-only. Install an explicit backend probe so
    # its exit handshake tests native worker IPC rather than an absent listener.
    config = json.loads(env["OPENCODE_CONFIG_CONTENT"])
    config["plugin"].append([Path(__file__).with_name("exit-probe.js").resolve().as_uri(),
                             {"trace": str(root / "watch-exit.json")}])
    env["OPENCODE_CONFIG_CONTENT"] = json.dumps(config)
workflow_state = None
if scenario == "workflow":
    # Team tasks in several stages, their mail and the team log, for main's seeded chat. This
    # runner's process owns the gate claim, so it stays live while the view is checked.
    owned([NODE, str(Path(__file__).with_name("workflow-setup.js")), str(root), session, str(os.getpid())], STARTUP)
    workflow_state = json.loads((root / "workflow-state.json").read_text())
    # Seed the actual review checkout. A newer task has the same reviewer but has already reached testing.
    review_seed = owned([EXE, "run", "--format", "json", "--agent", "nurel", "Review the rate limits"], 120,
                        cwd=Path(workflow_state["reviewDirectory"]), env=env)
    review_session = next(json.loads(line)["sessionID"] for line in review_seed.splitlines()
                          if line.startswith("{") and json.loads(line).get("sessionID"))
    owned([NODE, str(Path(__file__).with_name("workflow-setup.js")), str(root), session, str(os.getpid()), "bind-review", review_session], STARTUP)
screens_state = None
page_port = None
if scenario == "screens-gallery":
    # A team task of main's chat under review, and a page on this machine for main to check: red over
    # blue (both exact colors of the 256-color palette) with a console error. The view runs this
    # machine's Chrome or Chromium, named for it, never NurelCode's own install; no COLORTERM, so the
    # preview takes 256 colors.
    import http.server, threading
    owned([NODE, str(Path(__file__).with_name("screens-setup.js")), str(root), session], STARTUP)
    screens_state = json.loads((root / "screens-state.json").read_text())
    env["NURELCODE_BROWSER"] = screens_state["browser"]
    env.pop("COLORTERM", None)

    class FixturePage(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            body = (b"<!doctype html><title>SG page</title><style>html,body{margin:0;height:100%}div{height:50%}</style>"
                    b"<div style='background:#ff0000'></div><div style='background:#0000ff'></div><script>console.error('SG-CONSOLE-ERROR fixture')</script>")
            self.send_response(200 if self.path == "/" else 404)
            self.send_header("content-type", "text/html")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    page = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FixturePage)
    threading.Thread(target=page.serve_forever, daemon=True).start()
    page_port = page.server_address[1]
if scenario == "big-session":
    seed_big_session(DATABASE, session)
    owned([NODE, str(Path(__file__).with_name("big-session-setup.js")), str(root), session, ORNITH_SEAT, GHOST_SEAT], STARTUP)
if scenario == "council-metrics":
    # The council members' llama.cpp server, a stand-in on this machine at a port the system picks:
    # its /slots says slot 0 (sage) is reading its prompt and slot 1 (skeptic) generating at about
    # 38 tokens a second. Nothing is generated and no live server is asked.
    import http.server, threading
    began = time.monotonic()

    class SlotServer(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            elapsed = time.monotonic() - began
            slots = [{"id": 0, "id_task": 501, "is_processing": True, "n_ctx": 262144, "n_prompt_tokens": 12288, "n_prompt_tokens_processed": 12288 + int(elapsed * 10),
                      "n_prompt_tokens_cache": 0, "next_token": [{"has_next_token": False, "n_decoded": 0}]},
                     {"id": 1, "id_task": 777, "is_processing": True, "n_ctx": 262144, "n_prompt_tokens": 50000, "n_prompt_tokens_processed": 0,
                      "n_prompt_tokens_cache": 50000, "next_token": [{"has_next_token": True, "n_decoded": int(elapsed * 38)}]}]
            body, status = (slots, 200) if self.path.startswith("/slots") else ({"status": "ok"}, 200) if self.path == "/health" \
                else ({"data": [{"id": "fixture-council"}, {"id": "fixture-fork"}]}, 200) if self.path.startswith("/v1/models") else ({}, 404)
            data = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    bench = http.server.ThreadingHTTPServer(("127.0.0.1", 0), SlotServer)
    threading.Thread(target=bench.serve_forever, daemon=True).start()
    seats = seed_council_seats(DATABASE, session)
    owned([NODE, str(Path(__file__).with_name("council-setup.js")), str(root), session, str(bench.server_address[1]), SAGE_SEAT, SKEPTIC_SEAT, OWL_SEAT,
           seats["sage"], seats["skeptic"], seats["reminder"], seats["owl"]], STARTUP)
registry_file = root / "registry.json"
original = json.loads(registry_file.read_text())


# The registry as the fixture's project sees it (src/registry.js loadRegistry): a model, agent or effort
# chosen in the UI is that project's own, laid over the shared defaults.
def view():
    script = "const { loadRegistry } = await import(process.argv[1]); process.stdout.write(JSON.stringify(await loadRegistry(process.argv[2], process.argv[3])))"
    registry_js = (Path(__file__).parent.parent.parent.parent / "src/registry.js").as_uri()
    return json.loads(subprocess.run([NODE, "--input-type=module", "-e", script, registry_js, str(registry_file), str(root / "project")],
                                     capture_output=True, text=True, check=True, timeout=10).stdout)


if scenario == "manager":
    # Its server publishes its output limit (as llama.cpp --n-predict does), within which main asks for its room.
    original["providers"]["lan"]["models"]["alternate"] = {
        **original["providers"]["lan"]["models"]["glm"], "id": "fixture-alternate", "name": "UI alternate model", "serverOutput": 16384}
if scenario == "plugins":
    # The image plugin backed by an image helper on an images endpoint; a vision model set up but no
    # vision helper on and a text-only main, so nothing reads images; no Nurel Connect gateway, so video
    # and mesh need their roles. Every server is on a name that never resolves: nothing on this
    # machine is asked (another program may own its usual ports).
    original["providers"]["image-local"].update({"baseURL": "http://images.invalid/v1", "models": {"painter": {"id": "painter", "image": True}}})
    original["specialists"]["text-to-image"].update({"enabled": True, "model": "image-local/painter"})
    original["providers"]["ollama"]["baseURL"] = "http://ollama.invalid:11434/v1"
    original["providers"]["ollama"]["models"]["eyes"] = {"id": "eyes:latest", "vision": True}
registry_file.write_text(json.dumps(original))
proposals = root / "project" / ".nurel" / "agent-proposals"
if scenario == "proposals":
    # Two pending decisions and one damaged record; the manager must keep working.
    proposals.mkdir(parents=True, exist_ok=True)
    (proposals / "prop-0a1b2c3d.json").write_text(json.dumps({"version": 1, "id": "prop-0a1b2c3d", "at": 1, "by": "nurel",
        "action": "description", "agent": "code-review", "description": "Proposed review focus", "reason": "Reviews should name the risk first",
        "status": "pending"}))
    (proposals / "prop-1a2b3c4d.json").write_text(json.dumps({"version": 1, "id": "prop-1a2b3c4d", "at": 2, "by": "nurel",
        "action": "description", "agent": "project-check", "description": "Rejected description must not apply", "reason": "This proposal will be rejected",
        "status": "pending"}))
    (proposals / "prop-badbad00.json").write_text(json.dumps({"version": 1, "id": "prop-badbad00", "at": 0, "by": "nurel",
        "action": "invalid", "agent": "code-review", "reason": "Malformed record fixture", "status": "pending"}))
    # A goal with one change to decide, and two working rules main proposed (stored in the same ledger,
    # as the previous release did; the second with a tag): /goal and the GOAL section count only the change.
    at = "2026-10-20T10:00:00.000Z"
    (root / "project" / ".nurel" / "goal.json").write_text(json.dumps({"version": 1, "revision": 3,
        "goal": {"id": "G1", "statement": "Ship the login flow", "constraints": [], "nonGoals": [], "status": "active", "createdAt": at, "nextCriterion": 0},
        "criteria": [], "checkpoints": [], "history": [], "counters": {"goal": 1, "proposal": 3, "evidence": 0}, "proposals": [
            {"id": "P1", "action": "add", "payload": {"text": "Login rejects SQL injection"}, "reason": "Security", "by": "nurel", "at": at, "status": "pending", "goal": "G1"},
            {"id": "P2", "action": "lesson", "payload": {"text": "Coders: never rename, create, or switch git branches in a task worktree.", "roles": ["coder"]},
             "reason": "Task-859b1a6c froze after its coder renamed the branch", "by": "nurel", "at": at, "status": "pending", "goal": None},
            {"id": "P3", "action": "lesson", "payload": {"text": "Run the workflow tests from packages/workflow.", "tags": ["tests"]}, "reason": "A coder ran them from the root",
             "by": "nurel", "at": at, "status": "pending", "goal": None}]}))
if scenario in ["screens", "paste", "files-remote", "terminal-remote"]:
    (root / "project" / "notes.txt").write_text("first line\nsecond line\n")


def solid_png(rgb):
    # Uncompressed PNG data keeps pictures of one size the exact same size.
    def chunk(kind, body):
        return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body) & 0xffffffff)
    raw = (b"\0" + bytes(rgb) * 128) * 64
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 128, 64, 8, 2, 0, 0, 0)) \
        + chunk(b"IDAT", zlib.compress(raw, 0)) + chunk(b"IEND", b"")


if scenario == "files-remote":
    # An image on the server, kept by the server's image library as an agent's read of it keeps it
    # (src/image-library.js addImage), for the Files panel's image viewer attached from elsewhere.
    (root / "project" / "pic.png").write_bytes(solid_png((30, 120, 200)))
    remote_image = subprocess.run([NODE, "--input-type=module", "-e", f"import {{ addImage }} from {(Path(__file__).parent.parent.parent.parent / 'src/image-library.js').resolve().as_uri()!r}; "
                                   f"import {{ readFile }} from 'node:fs/promises'; console.log((await addImage({str(root / 'project')!r}, await readFile({str(root / 'project' / 'pic.png')!r}), {{ source: 'read', path: 'pic.png' }})).id)"],
                                  capture_output=True, text=True, timeout=30, check=True).stdout.strip()
    assert re.fullmatch(r"IMG-[0-9a-f]{4,}", remote_image), remote_image

if scenario == "image-refresh":
    image_versions = [solid_png((255, 0, 0)), solid_png((0, 255, 0))]
    assert len(image_versions[0]) == len(image_versions[1]) and image_versions[0] != image_versions[1]
    (root / "project" / "image-refresh.png").write_bytes(image_versions[0])

if scenario == "services":
    # A team task's worktree folder for the server to run in (the view names it), as coders get.
    (root / "project" / ".nurel" / "worktrees" / SERVICE_TASK).mkdir(parents=True)
if scenario in ["terminal", "terminal-remote", "paste", "services", "companion", "permissions"]:
    # A plain shell the fixture controls: no rc files of the user's, a prompt the checks can find.
    # A test PTY is not the parent Apple Terminal session. Its logout history
    # messages can overwrite the split pane's last command before inspection.
    env.pop("TERM_SESSION_ID", None)
    env = {**env, "SHELL": "/bin/sh", "ENV": "/dev/null", "BASH_SILENCE_DEPRECATION_WARNING": "1"}
if scenario in ["terminal", "terminal-remote", "services", "screens-gallery", "screens", "files-remote"]:
    # As over SSH (but /screens and --files-remote, which run on this machine), so NurelCode also
    # copies a selection with OSC 52. The runtime's own copy runs its clipboard tool (osascript on
    # macOS), and NurelCode's on this machine pbcopy: stand-ins first on PATH record and drop what
    # they copy, so the user's real clipboard is never written.
    copy_bin = root / "copy-bin"
    copy_bin.mkdir()
    # /services runs as over SSH inside tmux (set-clipboard external, allow-passthrough off): a tmux
    # stand-in records what NurelCode loads into its paste buffer and answers its option queries off.
    # In /screens, ^u opens the Files manager in this machine's browser at once, and in --files-remote
    # o opens an image in this machine's image viewer: open and xdg-open stand-ins record what they
    # were given instead of opening the user's browser or viewer.
    for tool in ["osascript", "pbcopy", "wl-copy", "xclip", "xsel", *(["tmux"] if scenario == "services" else []), *(["open", "xdg-open"] if scenario in ["screens", "files-remote"] else [])]:
        (copy_bin / tool).write_text(f"#!{sys.executable} -I\n" + f"""import json, os, sys
reads = os.path.basename(sys.argv[0]) != "tmux" or sys.argv[1:2] == ["load-buffer"]
data = "" if not reads or sys.stdin is None or sys.stdin.isatty() else sys.stdin.read()
with open({str(root / "copied.jsonl")!r}, "a") as file:
    file.write(json.dumps({{"tool": os.path.basename(sys.argv[0]), "args": sys.argv[1:], "input": data}}) + "\\n")
if os.path.basename(sys.argv[0]) == "tmux" and sys.argv[1:2] in [["show"], ["show-options"]]:
    print("off")
""")
        (copy_bin / tool).chmod(0o755)
    env = {**env, "PATH": str(copy_bin) + os.pathsep + env.get("PATH", ""), **({} if scenario in ["screens", "files-remote"] else {"SSH_CONNECTION": "10.11.12.13 50000 10.11.12.1 22"})}
    if scenario == "screens" and sys.platform == "linux":
        # Exercise the local xdg-open stand-in even on a headless test host.
        env["DISPLAY"] = ":99"
    if scenario == "services":
        env = {**env, "TMUX": str(root / "tmux-socket") + ",4242,0", "TMUX_PANE": "%3"}
if scenario == "services":
    # What n reads of the network, from stand-ins first on PATH that record each call: macOS's
    # `route -n get default` names a real interface of this machine (one NurelCode lists as a local
    # network), and the firewall blocks all incoming connections (socketfilterfw) or, on Linux, ufw
    # is active. The real route and firewall are never what the checks depend on, and NurelCode may
    # only read them.
    net_bin = root / "net-bin"
    net_bin.mkdir()
    real_interface = subprocess.run([NODE, "--input-type=module", "-e", f"import {{ shareAddresses }} from {(Path(__file__).parent.parent.parent.parent / 'src/lan-share.js').resolve().as_uri()!r}; import os from 'node:os'; "
                                     "console.log(shareAddresses({}, os.networkInterfaces(), undefined).filter((item) => item.label === 'local network').at(-1)?.name ?? '')"],
                                    capture_output=True, text=True, timeout=20).stdout.strip()
    answers = {
        "route": f"   route to: default\ndestination: default\n       mask: default\n    gateway: 192.0.2.1\n  interface: {real_interface}\n" if real_interface else "route: writing to routing socket: not in table\n",
        "socketfilterfw --getglobalstate": "Firewall is blocking all non-essential incoming connections. (State = 2)\n",
        "socketfilterfw --getblockall": "Firewall is blocking all non-essential incoming connections.\n",
        "ufw": "Status: active\n",
    }
    for tool in ["route", "socketfilterfw", "ufw"]:
        (net_bin / tool).write_text(f"#!{sys.executable} -I\n" + f"""import json, os, sys
name = os.path.basename(sys.argv[0])
with open({str(root / "net.jsonl")!r}, "a") as file:
    file.write(json.dumps({{"tool": name, "args": sys.argv[1:]}}) + "\\n")
answers = {answers!r}
sys.stdout.write(answers.get(" ".join([name, *sys.argv[1:2]]), answers.get(name, "")))
""")
        (net_bin / tool).chmod(0o755)
    env["PATH"] = str(net_bin) + os.pathsep + env.get("PATH", "")
if scenario in ["paste", "companion", "connect", "keeper", "keeper-exit"]:
    # A 1x1 PNG to paste by path, and the clipboard the runtime's Ctrl+V reads: its own Clipboard.read
    # runs osascript (wl-paste or xclip on Linux), so stand-ins first on this runtime's PATH answer
    # with the PNG and record each call. The user's real clipboard is never read or written. --connect
    # pastes them while Launch notes is open and once it has closed.
    chunk = lambda kind, data: struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    (root / "project" / "paste-fixture.png").write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 6, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(b"\x00\x2a\x7f\xd4\xff")) + chunk(b"IEND", b""))
    clipboard = root / "clipboard-bin"
    clipboard.mkdir()
    for tool in ["osascript", "pbpaste", "wl-paste", "xclip"]:
        (clipboard / tool).write_text(f"#!{sys.executable} -I\n" + f"""import json, os, re, sys
name = os.path.basename(sys.argv[0])
with open({str(root / "clipboard.jsonl")!r}, "a") as file:
    file.write(json.dumps({{"tool": name, "args": sys.argv[1:]}}) + "\\n")
image = open({str(root / "project" / "paste-fixture.png")!r}, "rb").read()
target = re.search(r'POSIX file "([^"]+)"', " ".join(sys.argv[1:]))
if name == "pbpaste":
    pass
elif name != "osascript":
    sys.stdout.buffer.write(image)
elif target and 'as "PNGf"' in " ".join(sys.argv[1:]):
    assert os.path.dirname(os.path.realpath(target.group(1))) == {str(root / "tmp")!r}, "clipboard image must stay in this fixture's TMPDIR"
    open(target.group(1), "wb").write(image)
""")
        (clipboard / tool).chmod(0o755)
    if sys.platform == "darwin":
        (clipboard / "ffmpeg").write_text(f"#!{sys.executable} -I\n" + """import sys
assert "-list_devices" in sys.argv
print("[AVFoundation indev @ 1] AVFoundation audio devices:", file=sys.stderr)
print("[AVFoundation indev @ 1] [0] Studio microphone", file=sys.stderr)
print("[AVFoundation indev @ 1] [1] Travel microphone", file=sys.stderr)
sys.exit(251)
""")
        (clipboard / "ffmpeg").chmod(0o755)
        (clipboard / "afplay").write_text(f"#!{sys.executable} -I\n" + f"""import sys
assert open(sys.argv[1], "rb").read(4) == b"RIFF"
with open({str(root / "samples")!r}, "a") as f: f.write("x")
""")
        (clipboard / "afplay").chmod(0o755)
    env["PATH"] = str(clipboard) + os.pathsep + env.get("PATH", "")
if scenario == "companion":
    # As over SSH with a Mac companion: nurelcode companion serves a folder standing in for the Mac
    # (its clipboard holds a picture, its files a dragged screenshot; what it opens or copies is
    # recorded in calls.jsonl), never the real clipboard, Preview or browser. Its socket needs a short
    # path (macOS allows 104 bytes): the stand-in Mac's home is under /tmp, and NurelCode looks there.
    PNG = (root / "project" / "paste-fixture.png").read_bytes()
    mac = root / "mac"
    (mac / "files" / "Users" / "nurel-mac" / "Desktop").mkdir(parents=True)
    (mac / "clipboard.png").write_bytes(PNG)
    (mac / "files" / "Users" / "nurel-mac" / "Desktop" / "Screen Shot.png").write_bytes(PNG)
    (mac / "mockup.png").write_bytes(PNG)
    (mac / "notes from mac.txt").write_text("sent from the Mac\n")
    import http.server, threading, uuid
    audio = bytes.fromhex("524946462c00000057415645666d7420100000000100010080bb0000007701000200100064617461080000000000ffff01000000")
    (mac / "talk.wav").write_bytes(audio)
    draft_audio = audio[:-2] + bytes([1, 0])
    (mac / "draft.wav").write_bytes(draft_audio)
    voice_turns = []
    acknowledgments = {"One moment.", "Let me think.", "Give me a second.", "I'm on it.", "Just a moment."}

    class TalkServer(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            if self.path.endswith("/speech/capabilities"):
                result = dict(model="narrator", max_chars=420, response_formats=["wav"], voices=[dict(id="one"), dict(id="two")])
            elif self.path.endswith("/transcriptions/capabilities"):
                result = dict(model="listener", max_bytes=10000, input_formats=["wav"])
            else:
                result = {}
            self.reply(json.dumps(result).encode())

        def do_POST(self):
            data = self.rfile.read(int(self.headers["content-length"]))
            if self.path.endswith("/chat/completions") and self.headers.get("X-Nurel-Agent", "").endswith("/advisor"):
                request = json.loads(data)
                assert "tools" not in request and self.headers.get("X-Nurel-Project")
                assert "Tell me about the harbor." in request["messages"][-1]["content"][0]["text"]
                answer = json.dumps(dict(topics=[dict(id=0, title="Harbor tides", brief="Harbor access is unresolved.")], say="We should verify the tide window.", source=""))
                self.reply(json.dumps(dict(choices=[dict(message=dict(content=answer), finish_reason="stop")])).encode())
            elif self.path.endswith("/transcriptions") and draft_audio in data:
                self.reply(json.dumps(dict(text="Harbor draft caption")).encode())
            elif self.path.endswith("/transcriptions") and audio in data:
                if (mac / "offline").exists():
                    return self.send_error(503)
                text = "Hold Main for side talk" if (mac / "hold-main").exists() else "Tell me about the harbor."
                if (mac / "side-prefix").exists():
                    (mac / "side-prefix").unlink()
                    text = "By the way, " + text
                self.reply(json.dumps(dict(text=text)).encode())
            elif self.path.endswith("/speech"):
                voice_turns.append(json.loads(data))
                if len([turn for turn in voice_turns if turn["input"] not in acknowledgments]) == 1:
                    time.sleep(1)
                self.reply(audio, "audio/wav")
            else:
                self.send_error(400)

        def reply(self, data, mime="application/json"):
            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    talk_gateway = http.server.ThreadingHTTPServer(("127.0.0.1", 0), TalkServer)
    threading.Thread(target=talk_gateway.serve_forever, daemon=True).start()
    atexit.register(talk_gateway.server_close)
    atexit.register(talk_gateway.shutdown)
    env.update(NUREL_PROJECT_SCOPE=str(uuid.uuid4()), TEST_TALK_KEY="fixture")
    original["providers"]["lan"].pop("contextSource", None)
    original["providers"]["lan"].update(kind="nurel", apiKeyEnv="TEST_TALK_KEY", baseURL=f"http://127.0.0.1:{talk_gateway.server_port}/v1")
    registry_file.write_text(json.dumps(original))
    mac_home = Path(tempfile.mkdtemp(prefix="nc-", dir="/tmp"))
    entry = str(Path(__file__).parent.parent.parent.parent / "src/entry.js")
    mac_env = {**os.environ, "HOME": str(mac_home), "NURELCODE_COMPANION_FAKE": str(mac)}
    # One screenshot for /screens: its frame alone, as the app view saves it.
    shots = root / "project" / ".nurel" / "screenshots"
    shots.mkdir(parents=True, exist_ok=True)
    shot = shots / f"view-{int(time.time() * 1000)}-c0ffee12.png"
    shot.write_bytes(PNG)
    server = subprocess.Popen([NODE, entry, "companion"], env=mac_env, stdin=subprocess.DEVNULL, stdout=(root / "companion.log").open("w"), stderr=subprocess.STDOUT, start_new_session=True)
    companion_socket = mac_home / ".local" / "state" / "nurelcode" / "mac-companion" / "companion.sock"
    deadline = time.monotonic() + 20
    while not companion_socket.exists():
        assert time.monotonic() < deadline and server.poll() is None, "The stand-in companion did not start: " + (root / "companion.log").read_text()[-2000:]
        time.sleep(0.05)
    env = {**env, "SSH_CONNECTION": "10.11.12.13 50000 10.11.12.1 22", "NURELCODE_COMPANION_DIR": str(companion_socket.parent)}
# The home scenario opens on the home screen, as a plain launch does; the others on the seeded session.
launch = [EXE, "--agent", "nurel"] if scenario == "home" else [EXE, "-s", session, "--agent", "nurel"]
serving = {"loading": True, "requests": [], "held": 0, "release": False}
if scenario == "connect":
    # nurelcode itself launches the TUI here, as a user's terminal does, against a llama.cpp
    # stand-in that answers "Loading model" until the check says otherwise, and a reviewer whose
    # Ollama server is down. Both are on this machine at ports the system picks; nothing live. A
    # spare server's port is reserved, closed until the check starts a stand-in there.
    import http.server, socket, threading

    class LoadingServer(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            serving["requests"].append((self.command, self.path, serving["loading"]))
            body = self.rfile.read(int(self.headers.get("content-length") or 0)) if self.command == "POST" else b""
            if self.command == "POST" and self.path == "/v1/chat/completions" and not serving["loading"]:
                # The latest user message of each of main's chat turns (a title request has no tools).
                asked = json.loads(body or b"{}")
                if asked.get("tools"):
                    serving["chats"].append(json.dumps(next((message.get("content") for message in reversed(asked.get("messages", [])) if message.get("role") == "user"), "")))
                # One streamed reply for whatever is asked (the chat, or a title); main's chat turn
                # asking HOLD-TURN streams until the check releases it.
                chunk = lambda delta, finish: {"id": "fixture", "object": "chat.completion.chunk", "created": 0, "model": "fixture-tui",
                                               "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}
                if b"HOLD-TURN" in body and b'"tools"' in body:
                    serving["held"] += 1
                    self.send_response(200)
                    self.send_header("content-type", "text/event-stream")
                    self.end_headers()
                    try:
                        self.wfile.write(f"data: {json.dumps(chunk({'role': 'assistant', 'content': 'HELD-'}, None))}\n\n".encode())
                        self.wfile.flush()
                        while not serving["release"]:
                            time.sleep(0.1)
                        self.wfile.write("".join(f"data: {json.dumps(item)}\n\n" for item in [chunk({"content": "RELEASED"}, None),
                            {**chunk({}, "stop"), "usage": {"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12}}]).encode() + b"data: [DONE]\n\n")
                    except (BrokenPipeError, ConnectionResetError):
                        pass
                    return
                data = "".join(f"data: {json.dumps(item)}\n\n" for item in [chunk({"role": "assistant", "content": "CONNECTED-REPLY"}, None),
                    {**chunk({}, "stop"), "usage": {"prompt_tokens": 10, "completion_tokens": 1, "total_tokens": 11}}]).encode() + b"data: [DONE]\n\n"
                self.send_response(200)
                self.send_header("content-type", "text/event-stream")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
            body, status = ({"error": {"message": "Loading model", "code": 503}}, 503) if serving["loading"] \
                else ({"status": "ok"}, 200) if self.path == "/health" \
                else ({"data": [{"id": "fixture-tui"}]}, 200) if self.path.startswith("/v1/models") \
                else ([{"id": 0, "n_ctx": 524288}], 200) if self.path.startswith("/slots") \
                else ({"default_generation_settings": {"n_ctx": 524288, "params": {"n_predict": -1}}, "total_slots": 1}, 200) if self.path.startswith("/props") \
                else ({}, 404)
            data = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        do_POST = do_GET

    serving["chats"] = []
    fixture = http.server.ThreadingHTTPServer(("127.0.0.1", 0), LoadingServer)
    threading.Thread(target=fixture.serve_forever, daemon=True).start()
    closed = socket.socket()
    closed.bind(("127.0.0.1", 0))
    closed_port = closed.getsockname()[1]
    closed.close()
    spare = socket.socket()
    spare.bind(("127.0.0.1", 0))
    serving["spare"] = spare.getsockname()[1]
    spare.close()
    connect = json.loads(registry_file.read_text())
    connect["providers"]["lan"]["baseURL"] = f"http://127.0.0.1:{fixture.server_address[1]}/v1"
    connect["providers"]["ollama"]["baseURL"] = f"http://127.0.0.1:{closed_port}/v1"
    connect["providers"]["ollama"]["models"]["review"] = {"id": "fixture-review", "tools": True, "context": 32768, "contextMode": "manual"}
    connect["specialists"]["code-review"].update({"enabled": True, "model": "ollama/review"})
    registry_file.write_text(json.dumps(connect))
    launch = [NODE, str(Path(__file__).parent.parent.parent.parent / "src/entry.js"), "--registry", str(registry_file),
              "--workspace", str(root / "project"), "--opencode", EXE]
    # nurelcode writes the runtime's config and TUI config itself, as for a user. The key set key saves
    # goes to the file key store under this fixture's config folder, never a keychain.
    env = {**{key: value for key, value in env.items() if key not in ["OPENCODE_CONFIG_CONTENT", "OPENCODE_TUI_CONFIG", "OPENCODE_DISABLE_TERMINAL_TITLE",
                                                                      "NUREL_WORKFLOW_ROSTER", "NUREL_WORKFLOW_REGISTRY", "NUREL_WORKFLOW_WARNINGS"]}, "NURELCODE_KEY_STORE": "file"}
if scenario == "onboarding":
    # A first launch: nurelcode itself launches with no registry at all, as a fresh checkout leaves
    # it, and starts the one init makes, with no model server. The server the user adds in the UI is
    # a stand-in on this machine at a port the system picks; nothing live.
    import http.server, threading

    class ModelServer(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            serving["requests"].append((self.command, self.path))
            if self.command == "POST":
                self.rfile.read(int(self.headers.get("content-length") or 0))
            if self.command == "POST" and self.path == "/v1/chat/completions":
                chunk = lambda delta, finish: {"id": "fixture", "object": "chat.completion.chunk", "created": 0, "model": "onboarded-model",
                                               "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}
                data = "".join(f"data: {json.dumps(item)}\n\n" for item in [chunk({"role": "assistant", "content": "ONBOARDED-REPLY"}, None),
                    {**chunk({}, "stop"), "usage": {"prompt_tokens": 10, "completion_tokens": 1, "total_tokens": 11}}]).encode() + b"data: [DONE]\n\n"
                self.send_response(200)
                self.send_header("content-type", "text/event-stream")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
            body, status = ({"object": "list", "data": [{"id": "onboarded-model", "object": "model"}, {"id": "other-model", "object": "model"}]}, 200) \
                if self.path.startswith("/v1/models") else ({}, 404)
            data = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        do_POST = do_GET

    fixture = http.server.ThreadingHTTPServer(("127.0.0.1", 0), ModelServer)
    threading.Thread(target=fixture.serve_forever, daemon=True).start()
    registry_file.unlink()
if scenario == "live-roster":
    # Main's model server is a stand-in on this machine at a port the system picks, for an agent's
    # restart: a chat line with HOLD-TURN streams until the runtime stops reading it, anything else
    # (a title) gets one short reply. Nothing live.
    import http.server, threading

    class StreamServer(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, body, status):
            data = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            listed = self.path.startswith("/v1/models")
            self.reply({"object": "list", "data": [{"id": "fixture-tui", "object": "model"}]} if listed else {}, 200 if listed else 404)

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)) or b"{}")
            if self.path != "/v1/chat/completions":
                return self.reply({}, 404)
            last = next((message for message in reversed(body.get("messages", [])) if message.get("role") == "user"), {})
            hold = bool(body.get("tools")) and "HOLD-TURN" in json.dumps(last.get("content"))
            chunk = lambda delta, finish=None: ("data: " + json.dumps({"id": "fixture", "object": "chat.completion.chunk", "created": 0, "model": "fixture-tui",
                "choices": [{"index": 0, "delta": delta, "finish_reason": finish}], **({"usage": {"prompt_tokens": 10, "completion_tokens": 1, "total_tokens": 11}} if finish else {})}) + "\n\n").encode()
            self.send_response(200)
            self.send_header("content-type", "text/event-stream")
            self.end_headers()
            if not hold:
                self.wfile.write(chunk({"role": "assistant", "content": "LIVE-REPLY"}) + chunk({}, "stop") + b"data: [DONE]\n\n")
                return
            serving["held"] += 1
            try:
                for index in range(600):
                    self.wfile.write(chunk({"content": f"HOLD-CHUNK {index}. "}))
                    self.wfile.flush()
                    time.sleep(0.2)
                self.wfile.write(chunk({}, "stop") + b"data: [DONE]\n\n")
            except (BrokenPipeError, ConnectionResetError):
                serving["aborted"] += 1

    serving.update(held=0, aborted=0)
    fixture = http.server.ThreadingHTTPServer(("127.0.0.1", 0), StreamServer)
    threading.Thread(target=fixture.serve_forever, daemon=True).start()
    streamed = json.loads(registry_file.read_text())
    streamed["providers"]["lan"]["baseURL"] = f"http://127.0.0.1:{fixture.server_address[1]}/v1"
    registry_file.write_text(json.dumps(streamed))
TEAM_KEY = "nk-test-key-for-a-fake-gateway"
if scenario == "connect-roles":
    # Nurel Connect's roles from inside the app: nurelcode launches on a registry set up on the
    # stand-in nurel gateway --team-setup uses (team-gateway.js, on this machine at a port the system
    # picks), as connect leaves one: main on @main, two coders on @coder, code-review on @reviewer.
    # A role choice changes the document it serves. Its key is made up and reaches the launch in the
    # environment, never a keychain.
    # The check moves @main to another model as the gateway's operator would (operator.json), and reads
    # what main's requests carried (gateway-chats.jsonl).
    server = subprocess.Popen([NODE, str(Path(__file__).with_name("team-gateway.js")), str(registry_file), str(root / "operator.json"), str(root / "gateway-chats.jsonl")],
                              stdout=subprocess.PIPE, text=True, start_new_session=True)
    gateway_url = server.stdout.readline().strip()
    assert gateway_url.startswith("http://127.0.0.1:"), gateway_url
    env = {**env, "NURELCODE_KEY_STORE": "file", "NUREL_CONNECT_KEY": TEAM_KEY}
if scenario in ["onboarding", "live-roster", "connect-roles", "connect"]:
    # The installed launcher generates its own TUI config, so the seed config's
    # observer is absent. Append only that observer, then exec the real binary.
    # The managed plugin's roster, registry, connection and relaunch stay intact.
    observer = root / "observe-entry-runtime.py"
    observer.write_text(f"#!{sys.executable}\n" + f"""import json, os, sys
from pathlib import Path
binary = {EXE!r}
if "--version" not in sys.argv[1:]:
    file = Path(os.environ["OPENCODE_TUI_CONFIG"]).resolve()
    assert file.is_relative_to(Path({str(root)!r})), "only this fixture's generated TUI config may be observed"
    before = json.loads(file.read_text())
    after = {{**before, "plugin": [*before["plugin"], [{Path(__file__).with_name("probe.js").resolve().as_uri()!r}, {{"trace": {str(root / "dialogs.jsonl")!r}, "reads": {str(root / "reads.jsonl")!r}}}]]}}
    file.write_text(json.dumps(after))
    with open({str(root / "launch-observer.jsonl")!r}, "a") as log:
        log.write(json.dumps({{"pid": os.getpid(), "binary": binary, "argv": sys.argv[1:], "config": str(file), "before": before, "after": after}}) + "\\n")
os.execv(binary, [binary, *sys.argv[1:]])
""")
    observer.chmod(0o700)
    # The live roster check asks no server: its fixture registry names none it could reach.
    launch = [NODE, str(Path(__file__).parent.parent.parent.parent / "src/entry.js"), "--registry", str(registry_file),
              "--workspace", str(root / "project"), "--opencode", str(observer), *(["--skip-checks"] if scenario == "live-roster" else [])]
    env = {key: value for key, value in env.items() if key not in ["OPENCODE_CONFIG_CONTENT", "OPENCODE_TUI_CONFIG", "OPENCODE_DISABLE_TERMINAL_TITLE",
                                                                   "NUREL_WORKFLOW_ROSTER", "NUREL_WORKFLOW_REGISTRY", "NUREL_WORKFLOW_WARNINGS"]}
if scenario == "startup":
    # nurelcode itself launches, as a user's terminal starts it: its loading screen, then the runtime's.
    # With --allow-all, which the home screen marks.
    launch = [NODE, str(Path(__file__).parent.parent.parent.parent / "src/entry.js"), "--registry", str(registry_file), "--workspace", str(root / "project"), "--opencode", EXE, "--allow-all"]
    env = {key: value for key, value in env.items() if key not in ["OPENCODE_CONFIG_CONTENT", "OPENCODE_TUI_CONFIG", "OPENCODE_DISABLE_TERMINAL_TITLE",
                                                                   "NUREL_WORKFLOW_ROSTER", "NUREL_WORKFLOW_REGISTRY", "NUREL_WORKFLOW_WARNINGS"]}
    # /update works on a scratch clone of a release at this NurelCode's version, up to date with its own
    # origin (NURELCODE_UPDATE_CHECKOUT), never on this checkout. An update moves only to a release, a
    # nurelcode-v* tag on origin's main (src/update.js), so each of the seed's commits is tagged as one.
    release_version = json.loads((Path(__file__).parent.parent.parent.parent / "package.json").read_text())["version"]
    seed = root / "update-seed"
    for file, text in [("bin/nurelcode", "#!/bin/sh\n"), ("package.json", json.dumps({"version": release_version})),
                       ("packages/workflow/package.json", json.dumps({"version": release_version, "type": "module"}))]:
        (seed / file).parent.mkdir(parents=True, exist_ok=True)
        (seed / file).write_text(text)
    git_env = {**os.environ, "GIT_AUTHOR_NAME": "Release", "GIT_AUTHOR_EMAIL": "release@example.invalid", "GIT_COMMITTER_NAME": "Release", "GIT_COMMITTER_EMAIL": "release@example.invalid"}
    for args, cwd in [(["init", "--quiet", "--bare", "--initial-branch=main", str(root / "update-origin.git")], root), (["init", "--quiet", "--initial-branch=main"], seed),
                      (["add", "-A"], seed), (["-c", "commit.gpgsign=false", "commit", "--quiet", "-m", f"chore(release): prepare NurelCode {release_version} metadata"], seed),
                      (["tag", f"nurelcode-v{release_version}"], seed), (["push", "--quiet", str(root / "update-origin.git"), "main", f"nurelcode-v{release_version}"], seed),
                      (["clone", "--quiet", str(root / "update-origin.git"), str(root / "update-checkout")], root)]:
        owned(["git", *args], STARTUP, cwd=cwd, env=git_env)
    env["NURELCODE_UPDATE_CHECKOUT"] = str(root / "update-checkout")
team_summary = None
if scenario == "team-setup":
    # A new user's ./setup.sh against a nurel gateway, in a terminal of its own, then nurelcode itself
    # launches on what it saved, as the user's terminal does. The gateway is a stand-in on this
    # machine (team-gateway.js); its key is made up and goes to the file key store under this
    # fixture's config folder, never a keychain. Setup's answers: coders in words (asked again), two
    # code reviewers, no other server, the council it shows kept.
    server = subprocess.Popen([NODE, str(Path(__file__).with_name("team-gateway.js"))], stdout=subprocess.PIPE, text=True, start_new_session=True)
    gateway_url = server.stdout.readline().strip()
    assert gateway_url.startswith("http://127.0.0.1:"), gateway_url
    team_registry = root / "team-registry.json"
    env = {**{key: value for key, value in env.items() if key not in ["OPENCODE_CONFIG_CONTENT", "OPENCODE_TUI_CONFIG", "OPENCODE_DISABLE_TERMINAL_TITLE",
                                                                    "NUREL_WORKFLOW_ROSTER", "NUREL_WORKFLOW_REGISTRY", "NUREL_WORKFLOW_WARNINGS"]}, "NURELCODE_KEY_STORE": "file"}
    answers = [("Look for model servers on your network?", "no"), ("Main model server URL (Enter to skip): ", gateway_url), ("Your key for ", TEAM_KEY),
               ("How many coders? [4, 0 for none] ", "four"), ("How many coders? [4, 0 for none] ", "4"), ("How many code reviewers? [1, 0 for none] ", "2"),
               ("Add another server for agents? (URL or Enter to skip): ", ""), ("How many council members? ", "")]
    # A setup that fails here leaves no gateway behind: the checks' own cleanup has not begun.
    try:
        setup_master, setup_slave = pty.openpty()
        fcntl.ioctl(setup_slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 160, 0, 0))
        team_setup = subprocess.Popen([NODE, str(Path(__file__).parent.parent.parent.parent / "src/setup.js"), "--registry", str(team_registry), "--runtime", EXE,
                                       "--no-install", "--no-shell", "--bin-dir", str(root / "team-bin")], cwd=root, env=env, stdin=setup_slave, stdout=setup_slave, stderr=setup_slave,
                                      start_new_session=True)
        active = team_setup
        os.close(setup_slave)
        transcript, answered, seen = bytearray(), 0, 0
        deadline = time.monotonic() + 180
        while time.monotonic() < deadline:
            if select.select([setup_master], [], [], 0.1)[0]:
                try:
                    chunk = os.read(setup_master, 65536)
                except OSError:
                    chunk = b""
                if not chunk:
                    break
                transcript.extend(chunk)
            # Each answer goes once its question shows after the previous answer and waits at its prompt
            # (readline moves the cursor after a prompt, so the text is read without escapes).
            shown = re.sub(rb"\x1b\[[0-?]*[ -/]*[@-~]", b"", bytes(transcript))
            if answered < len(answers) and answers[answered][0].encode() in shown[seen:] and shown.rstrip(b" ").endswith((b":", b"]")):
                time.sleep(0.1)
                os.write(setup_master, answers[answered][1].encode() + b"\r")
                seen = len(shown)
                answered += 1
            if team_setup.poll() is not None and not select.select([setup_master], [], [], 0.2)[0]:
                break
        try:
            team_setup.wait(timeout=10)
        except subprocess.TimeoutExpired:
            os.killpg(team_setup.pid, signal.SIGKILL)
            team_setup.wait(timeout=5)
        active = None
        os.close(setup_master)
        team_transcript = re.sub(r"\r+\n", "\n", re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", transcript.decode("utf8", errors="replace")))
        (root / "team-setup.txt").write_text(team_transcript)
        assert team_setup.returncode == 0 and answered == len(answers), f"setup exited {team_setup.returncode} after {answered} answers:\n{team_transcript[-3000:]}"
        assert TEAM_KEY not in team_transcript, "the key is never shown"
        assert re.search(r"How many coders\? \[4, 0 for none\] four\nType a number from 0 to 16\.\nHow many coders\? \[4, 0 for none\] 4", team_transcript), team_transcript
        team_summary = re.search(r"Your team, as Mission control shows it:\n((?:  .*\n)+)", team_transcript)
        assert team_summary, team_transcript
        team_summary = team_summary.group(1)
        for line in ["  Main            @main · qwen36", "  Coders          4 on @coder · qwen36 (coder-1, coder-2, coder-3, coder-4)",
                     "  Code reviewers  2 on @reviewer · ornith (code-review, reviewer)", "  Council         skeptic on pr-262k, pragmatist on pr-524k, inventor on qwen36-a"]:
            assert line + "\n" in team_summary, (line, team_summary)
        print("Setup's team step answered and summarized", flush=True)
    except BaseException:
        os.killpg(server.pid, signal.SIGKILL)
        raise
    launch = [NODE, str(Path(__file__).parent.parent.parent.parent / "src/entry.js"), "--registry", str(team_registry), "--workspace", str(root / "project"), "--opencode", EXE]
if scenario == "sidebar-attach":
    # Start on a finished review child. It has no chat prompt of its own.
    import sqlite3
    review = owned([EXE, "run", "--format", "json", "--agent", "nurel", "Review child fixture"], 120,
                   cwd=root / "project", env=env)
    child_id = next(json.loads(line)["sessionID"] for line in review.splitlines()
                    if line.startswith("{") and json.loads(line).get("sessionID"))
    with sqlite3.connect(DATABASE) as db:
        db.execute("UPDATE session SET parent_id = ? WHERE id = ?", (session, child_id))
    session = child_id
    # As on a machine whose saved sidebar choice is hide, in a terminal as wide as the user's: the
    # attached UI starts without its sidebar, and Ctrl+X B shows and hides it.
    columns, rows = 236, 65
    settings_file = Path(env["XDG_STATE_HOME"]) / "opencode" / "kv.json"
    settings_file.parent.mkdir(parents=True, exist_ok=True)
    settings_file.write_text(json.dumps({**(json.loads(settings_file.read_text()) if settings_file.exists() else {}), "sidebar": "hide"}))
if scenario in ["keeper", "keeper-exit"]:
    columns, rows = 236, 65
    settings_file = Path(env["XDG_STATE_HOME"]) / "opencode" / "kv.json"
    settings_file.parent.mkdir(parents=True, exist_ok=True)
    settings_file.write_text(json.dumps({**(json.loads(settings_file.read_text()) if settings_file.exists() else {}), "sidebar": "auto"}))
if scenario in ["files-remote", "terminal-remote", "sidebar-attach", "keeper", "keeper-exit"]:
    # The runtime serves the project, and the TUI attaches to it from a "machine" without the
    # project folder: a sandbox denies the TUI's process the folder, as another machine lacks it.
    import shutil, socket, urllib.request
    assert scenario in ["sidebar-attach", "keeper", "keeper-exit"] or shutil.which("sandbox-exec"), "--files-remote hides the project folder from the TUI with macOS's sandbox-exec"
    probe_socket = socket.socket()
    probe_socket.bind(("127.0.0.1", 0))
    port = probe_socket.getsockname()[1]
    probe_socket.close()
    server = subprocess.Popen([EXE, "serve", "--hostname", "127.0.0.1", "--port", str(port)], cwd=root / "project", env=env, stdin=subprocess.DEVNULL,
                              stdout=(root / "serve.log").open("w"), stderr=subprocess.STDOUT, start_new_session=True)
    deadline = time.monotonic() + 60
    while True:
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{port}/session", timeout=1).read()
            break
        except Exception:
            assert time.monotonic() < deadline and server.poll() is None, "The server did not start: " + (root / "serve.log").read_text()[-2000:]
            time.sleep(0.25)
    # Without --dir the TUI opens the server's own folder, as attaching to another machine does
    # (the runtime's attach resolves a --dir on this machine first, which the sandbox refuses).
    launch = ["sandbox-exec", "-p", f'(version 1)(allow default)(deny file-read* file-write* (subpath "{(root / "project").resolve()}"))',
              EXE, "attach", f"http://127.0.0.1:{port}", "--session", session]
    env = {**env, "PWD": str(root)}
    if scenario in ["sidebar-attach", "keeper", "keeper-exit"]:
        # Attached as nurelcode host attach attaches it: the folder is there, the sandbox is not.
        launch = [EXE, "attach", f"http://127.0.0.1:{port}", "--dir", str(root / "project"), "--session", session]
trace_start = len((root / "trace.jsonl").read_text().splitlines())
# Measured just before the launch whose loading screen is timed, under the load that launch meets.
slowdown = node_slowdown() if scenario == "startup" else 1.0
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))
process = subprocess.Popen(launch, cwd=root if scenario in ["files-remote", "terminal-remote"] else root / "project", env=env,
                           stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
launched = time.monotonic()
active = process
os.close(slave)


def pump(timeout=0.05, pending=None):
    if not select.select([master], [], [], timeout)[0]:
        return
    data = os.read(master, 65536)
    output.extend(data)
    # A runaway redraw would pass any bound within seconds; /screens, the longest scenario, draws about 4 MB.
    assert len(output) < (32 if scenario == "keeper" else 6) * 1024 * 1024, "Unexpectedly large UI capture"

    def reply(data):
        if pending is None:
            os.write(master, data)
        else:
            pending.extend(data)

    if b"\x1b[6n" in data:
        reply(b"\x1b[1;1R")
    # Each device-attributes query gets its own answer, as a terminal gives it: the one not asked for
    # reads as a stray key, and one between a leader and its key cancels the chord.
    if b"\x1b[c" in data or b"\x1b[0c" in data:
        reply(b"\x1b[?1;2c")
    if b"\x1b[>c" in data or b"\x1b[>0c" in data:
        reply(b"\x1b[>0;0;0c")
    if b"\x1b[?u" in data:
        reply(b"\x1b[?0u")


def paste_command(command):
    # A long paste can fill the PTY while a redraw blocks the renderer's next read.
    # Drain frames between partial writes and queue device replies after the paste.
    pending = bytearray(f"\x1b[200~{command}\x1b[201~".encode())
    deadline = time.monotonic() + 10
    blocking = os.get_blocking(master)
    os.set_blocking(master, False)
    try:
        while pending:
            assert time.monotonic() < deadline, f"Terminal paste stalled with {len(pending)} bytes left"
            try:
                sent = os.write(master, pending)
                del pending[:sent]
            except BlockingIOError:
                pump(0.01, pending)
    finally:
        os.set_blocking(master, blocking)


# Steps without a time bound of their own wait up to 10 s: a busy machine (other suites beside this one)
# can hold an asynchronous read or a redraw for seconds. Steps that prove a speed name their bound.
def wait_for(label, condition, timeout=10):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline and process.poll() is None:
        pump()
        assert not any(marker in rendered() for marker in [b"is not a function", b"TypeError", b"Orphan text error", b"A fatal error occurred"]), "Native UI rendering failed"
        if condition():
            steps.append(label)
            print(label, flush=True)
            return
    # The screen as the wait ended, so a failed release check shows what was drawn instead.
    print("Screen when the wait ended:\n" + "\n".join(screen()), flush=True)
    raise AssertionError(f"{label} did not happen; child exit={process.poll()}")


def rendered(offset=0):
    # Native labels can switch color mid-sentence, including the submit shortcut.
    return re.sub(rb"\x1b\[[0-?]*[ -/]*[@-~]", b"", output[offset:])


def screen():
    # Reconstruct cursor-positioned terminal cells to locate a real card. This
    # observes the PTY; it never calls the component's click handler directly.
    # Each size's layout reads only the output since its last read: a condition reads the screen
    # several times a poll, and laying out a capture of megabytes again each time took longer than
    # the bounds the timed checks hold the UI to. redrawn() alternates two widths, so a few are kept.
    layout = layouts.pop((rows, columns), None) or {"read": 0, "pending": "", "decoder": codecs.getincrementaldecoder("utf8")(errors="replace"),
                                                    "cells": [[" "] * columns for _ in range(rows)], "row": 0, "column": 0, "saved": (0, 0)}
    layouts[(rows, columns)] = layout
    if len(layouts) > 4:
        layouts.pop(next(iter(layouts)))
    source = layout["pending"] + layout["decoder"].decode(bytes(output[layout["read"]:]))
    layout["read"] = len(output)
    tokens = list(re.finditer(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b.|[^\x1b]", source))
    # A frame still arriving can end in the middle of an escape sequence, whose parameters would
    # otherwise be drawn as text over the cells being repainted: it waits for the rest.
    cut = unfinished(source, tokens)
    layout["pending"] = source[cut:]
    cells, row, column, saved = layout["cells"], layout["row"], layout["column"], layout["saved"]
    for match in tokens:
        if match.start() >= cut:
            break
        token = match[0]
        if token.startswith("\x1b["):
            final = token[-1]
            raw = token[2:-1]
            values = [int(value or "0") for value in raw.split(";")] if re.fullmatch(r"[\d;]*", raw) else []
            number = (values[0] or 1) if values else 1
            if final in "Hf" and values:
                row, column = (values[0] or 1) - 1, ((values[1] or 1) if len(values) > 1 else 1) - 1
            elif final == "A": row -= number
            elif final == "B": row += number
            elif final == "C": column += number
            elif final == "D": column -= number
            elif final == "G": column = number - 1
            elif final == "d": row = number - 1
            elif final == "J" and values == [2]: cells = [[" "] * columns for _ in range(rows)]
            elif final == "K" and 0 <= row < rows:
                start, end = (0, columns) if values == [2] else (0, column + 1) if values == [1] else (column, columns)
                cells[row][max(0, start):max(0, end)] = [" "] * max(0, end - max(0, start))
            elif final == "s": saved = (row, column)
            elif final == "u": row, column = saved
        elif token.startswith("\x1b"):
            continue
        elif token == "\r": column = 0
        elif token == "\n": row += 1
        elif token == "\b": column = max(0, column - 1)
        elif ord(token) >= 32 and not unicodedata.combining(token):
            width = 2 if unicodedata.east_asian_width(token) in ["W", "F"] else 1
            if 0 <= row < rows and 0 <= column < columns:
                cells[row][column] = token
                if width == 2 and column + 1 < columns: cells[row][column + 1] = ""
            column += width
    layout.update(cells=cells, row=row, column=column, saved=saved)
    return ["".join(line) for line in cells]


def unfinished(source, tokens):
    # Where an escape sequence still being written starts (its Esc and what followed, with no final
    # byte or terminator yet), or the source's end. Its Esc starts the last token that starts with
    # one, or is the source's last character, which no token matched (src/runtime-probe/tui-terminal.py).
    escape = next((match.start() for match in reversed(tokens) if match[0].startswith("\x1b")), None)
    end = tokens[-1].end() if tokens else 0
    return next((at for at in [escape, end if end < len(source) else None]
                 if at is not None and re.fullmatch(r"\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*\x1b?)?", source[at:])), len(source))


def click_card(label):
    # Let the frame finish publishing its hit-test map before sending mouse input.
    end = time.monotonic() + 0.25
    while time.monotonic() < end:
        pump(0.025)
    lines = screen()
    # The confirmation is at the end of its footer; "ok" may also occur in a
    # temporary workspace path rendered elsewhere on the same screen.
    found = (
        [(row, match.start()) for row, line in enumerate(lines) if (match := re.search(r"\bok\b(?=\s*$|\s{2,})", line))]
        if label == "ok"
        else [(row, line.index(label)) for row, line in enumerate(lines) if label in line]
    )
    assert len(found) == 1, (label, lines)
    row, column = found[0]
    return click_cell(label, row, column + 1, lines)


def click_cell(label, row, column, lines):
    # A real SGR press and release on one screen cell (zero-based row and column).
    with (root / "clicks.jsonl").open("a") as file:
        file.write(json.dumps({"label": label, "row": row + 1, "column": column + 1, "screen": lines}) + "\n")
    offset = len(output)
    os.write(master, f"\x1b[<0;{column + 1};{row + 1}M".encode())
    end = time.monotonic() + 0.08
    while time.monotonic() < end:
        pump(0.02)
    os.write(master, f"\x1b[<0;{column + 1};{row + 1}m".encode())
    return offset


def settle():
    # Until the UI has drawn the keys sent so far: its output stays quiet for 0.1 s (at most 0.75 s).
    quiet, limit = time.monotonic(), time.monotonic() + 0.75
    while time.monotonic() - quiet < 0.1 and time.monotonic() < limit:
        before = len(output)
        pump(0.02)
        if len(output) != before:
            quiet = time.monotonic()


def command(text, before_submit=None):
    global columns
    offset = len(output)
    for index, character in enumerate(text):
        # A key event carries the whole UTF-8 character; spacing its bytes would
        # look like incomplete input to the terminal parser.
        os.write(master, character.encode())
        # A frame can make select return immediately; retain actual key spacing
        # while draining frames so native slash-command input is not overrun.
        deadline = time.monotonic() + 0.035
        while time.monotonic() < deadline:
            pump(min(0.02, max(0, deadline - time.monotonic())))
        # A slash command's name ends at its first space, which closes 1.19.3's slash list; that list
        # handles the space after the prompt has it and, if more text has arrived by then, clears the
        # prompt (/btw Third check sent as "hird check" on a busy machine). The arguments follow once
        # the prompt holds the space and the UI has drawn it.
        if character == " " and text.startswith("/") and " " not in text[:index]:
            probe_until(lambda state: (state.get("text") or "").endswith(" "), "The prompt never held the slash command's name", 10)
            settle()
    # Enter goes once the UI has drawn the last key: 1.19.3 filters its slash list a frame after the
    # text changes, and an Enter before that picks from the list for the shorter text (/connect for
    # /connections on a busy machine). While a reply streams the output is never quiet, so settle()
    # alone can end before that frame (/mission opened /models): a bare slash command first waits
    # until the prompt's row (after its ┃ bar) shows all of it. A launcher-path TUI has no probe.
    if text.startswith("/") and " " not in text:
        wait_for(f"The prompt shows {text}", redrawn(lambda: any(line.split("┃", 1)[1].strip().startswith(text) for line in screen() if "┃" in line)), 10)
    settle()
    if before_submit:
        before_submit()
    os.write(master, b"\r")
    # A terminal frame is incremental: a label may otherwise be split across cursor
    # updates. Resize this owned PTY to capture the whole dialog after each action.
    for _ in range(3):
        pump(0.05)
    columns += 1 if columns % 2 == 0 else -1
    fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))
    os.killpg(process.pid, signal.SIGWINCH)
    return offset


def probe_lines():
    # A report includes the whole palette and can span several writes. Wait for
    # the newline before decoding UTF-8 or JSON. A malformed complete report still fails.
    file = root / "dialogs.jsonl"
    return file.read_bytes().split(b"\n")[:-1] if file.exists() else []


def probe_until(accept, failure, timeout=5):
    # Ask the probe plugin (F7) for the host's dialog and focus state until accept(state) holds.
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        count = len(probe_lines())
        os.write(master, b"\x1b[18~")
        for _ in range(3):
            pump(0.05)
        lines = probe_lines()
        if len(lines) > count and accept(json.loads(lines[-1])):
            return
    raise AssertionError(failure + ": " + (lines[-1].decode() if lines else "no probe response"))


def prompt_ready():
    # Registry rename can precede the dialog's asynchronous close/focus restore.
    # Observe the native host before typing the next slash command.
    probe_until(lambda state: not state["open"] and state.get("focused") and state.get("text") == "", "Native prompt did not regain focus")


def dialog_ready():
    # A dialog focuses its search or text field a moment after it draws; keys typed before that
    # reach nothing (on a busy machine the moment is long).
    probe_until(lambda state: state["open"] and state.get("focused"), "The dialog's field did not take focus")


def manager():
    prompt_ready()
    offset = command("/agents")
    # With a larger team the add row can be below the list's visible window.
    wait_for("Manage agents opened", lambda: b"Manage agents" in rendered(offset))
    dialog_ready()


def edit(name):
    manager()
    offset = command(name)
    wait_for(f"{name} actions opened", lambda: b"Edit description" in rendered(offset))
    dialog_ready()


def agent(name):
    return view()["specialists"].get(name, {})


def running():
    # The team the runtime runs, as its root Instance last said (src/live-config.js): the fixture's
    # live folder, or the one the launcher made in this fixture's TMPDIR.
    files = [root / "live" / "running.json", *sorted((root / "tmp").glob("nurelcode-live-*/running.json"), key=lambda file: file.stat().st_mtime)]
    present = [file for file in files if file.exists()]
    return json.loads(present[-1].read_text()) if present else {}


def runs(name, **expected):
    # The runtime runs the agent as saved: on, in its role, on its model.
    entry = next((item for item in running().get("roster", {}).get("specialists", []) if item["id"] == name), None)
    return entry is not None and all(entry.get(key) == value for key, value in expected.items())


def resize(height, width):
    global rows, columns
    rows, columns = height, width
    fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))
    os.killpg(process.pid, signal.SIGWINCH)
    for _ in range(8): pump(0.05)


def save_screen(name):
    (root / (name + ".txt")).write_text("\n".join(screen()))
    (root / (name + ".ansi")).write_bytes(output)
    (root / (name + ".size.json")).write_text(json.dumps({"columns": columns, "rows": rows}))


def check_detail_margin(label):
    # The details dialog keeps clear of the terminal's edges: its header ends with esc, at least
    # 4 columns and its padding from the right edge, and its ok row leaves its padding row and 2
    # free rows below.
    redrawn(lambda: True)()
    lines = screen()
    esc = [line.rindex("esc") for line in lines if "esc" in line and "COORDINATOR" in line]
    ok = [row for row, line in enumerate(lines) if re.search(r"\bok\b", line)]
    assert esc and ok, (label, lines)
    assert esc[0] + 3 <= columns - 4 - 3, (label, "details run to the right edge", lines)
    assert ok[-1] <= rows - 4, (label, "details run to the bottom edge", lines)
    steps.append(f"Details keep a margin from the viewport at {label}")


def check_help_panel():
    wait_for("Native session rendered", lambda: b"PTY-STRESS-MARKER" in rendered(), STARTUP)
    if sys.platform == "linux":
        prompt_ready()
        command("/desktop")
        wait_for("WSL desktop menu opens", lambda: any("Check desktop support" in line for line in screen()))
        os.write(master, b"\r")
        wait_for("Desktop checks appear in the terminal", lambda: any("Windows interop" in line for line in screen()), 20)
        escape()
    for height, width in [(24, 80), (32, 100), (45, 140)]:
        resize(height, width)
        prompt_ready()
        command("/nurel-help")
        resize(height, width)
        wait_for(f"Help opens at {width}x{height}", lambda: any("NurelCode help" in line for line in screen()))
        wait_for(f"Help confirmation stays visible at {width}x{height}", lambda: any(re.search(r"\bok\b", line) for line in screen()))
        save_screen(f"help-{width}x{height}-top")
        if width == 80:
            assert any("Ship, Solid or Polish" in line for line in screen()), "Finish levels were clipped"
        if width == 140:
            displayed = "\n".join(screen())
            commands = [item for item in focus_state()["commands"] if item["name"].startswith("nurel.") or item["name"] in
                        ["theme.switch", "plugins.list", "agent.list", "model.list", "opencode.update", "provider.connect"]]
            missing = {item["slash"].split()[0] for item in commands if item.get("slash")} - set(re.findall(r"/([a-z-]+)", displayed))
            assert not missing, f"Help is missing slash commands: {sorted(missing)}"
            assert "ctrl+p to search the palette" in displayed, "The palette shortcut is missing"
        os.write(master, b"\x1b[F")
        wait_for("Documentation is reachable with End", lambda: any("Documentation:" in line for line in screen()))
        assert any("NurelCode help" in line for line in screen()), "Scrolling moved the title off screen"
        assert any(re.search(r"\bok\b", line) for line in screen()), "Scrolling hid the confirmation"
        save_screen(f"help-{width}x{height}-end")
        os.write(master, b"\x1b[H")
        wait_for("Home restores the first help line", lambda: any("Start nurelcode" in line for line in screen()))
        if width == 80:
            os.write(master, b"\x1b[B")
            wait_for("Down scrolls the help content", lambda: not any("Start nurelcode" in line for line in screen()))
            os.write(master, b"\x1b[A")
            wait_for("Up restores the help content", lambda: any("Start nurelcode" in line for line in screen()))
            # Page Down until the last line shows (the help text grows with the commands), then as many
            # Page Ups back to the first line.
            pages = 0
            while pages < 6 and not any("Documentation:" in line for line in screen()):
                os.write(master, b"\x1b[6~"); pages += 1; pump(0.3)
            wait_for("Page Down reaches documentation", lambda: any("Documentation:" in line for line in screen()))
            for _ in range(pages):
                os.write(master, b"\x1b[5~"); pump(0.1)
            wait_for("Page Up restores the first help line", lambda: any("Start nurelcode" in line for line in screen()))
            # Wheel until the last line shows, however long the help text has grown.
            for _ in range(60):
                if any("Documentation:" in line for line in screen()):
                    break
                os.write(master, b"\x1b[<65;20;12M"); pump(0.05)
            wait_for("Mouse wheel reaches documentation", lambda: any("Documentation:" in line for line in screen()))
            resize(45, 140)
            wait_for("Open help fits after enlarging", lambda: any("Documentation:" in line for line in screen()) and any("Start nurelcode" in line for line in screen()))
            resize(height, width)
            wait_for("Confirmation survives shrinking", lambda: any(re.search(r"\bok\b", line) for line in screen()))
        if width == 140: click_card("ok")
        else: os.write(master, b"\r" if width == 80 else b"\x1b")
        # A bare Escape must be decoded before the next probe's escape sequence.
        wait_for("Help dismisses", lambda: not any("NurelCode help" in line for line in screen()))
        prompt_ready()
    resize(24, 80)
    for view, label in [("screens", "gallery page"), ("services", "all of yours"), ("plugins", "check")]:
        command("/" + view)
        title = view.capitalize() + " keys"
        wait_for(f"/{view} keeps help and back visible at 80 columns", redrawn(lambda: any(re.search(r"\? +keys +esc +back", line) for line in screen())))
        os.write(master, b"?")
        wait_for(f"? lists shortcuts in {view}", redrawn(lambda: any(title in line for line in screen())
                 and any(label in line for line in screen()) and any("refresh" in line for line in screen())))
        save_screen(view + "-keys")
        escape()
        wait_for(f"Esc leaves {view} help in the same view", redrawn(lambda: not any(title in line for line in screen()) and any(view.upper() in line for line in screen())))
        escape()
        prompt_ready()
    command("/connections")
    resize(24, 80)
    wait_for("Short information renders", lambda: any("This launch checked" in line for line in screen()))
    wait_for("Short information final text stays visible", lambda: any("checks them again." in line for line in screen()))
    wait_for("Short information confirmation is visible", lambda: any(re.search(r"\bok\b", line) for line in screen()))
    lines = screen()
    heading = next(index for index, line in enumerate(lines) if "Connections" in line and "esc" in line)
    confirmation = next(index for index, line in enumerate(lines) if re.search(r"\bok\b", line))
    save_screen("short-information-80x24")
    assert confirmation - heading <= 10, "Short information filled the viewport with blank space"
    os.write(master, b"\r")
    prompt_ready()
    offset = command("/goal")
    wait_for("/goal offers saved, suggested and custom targets", lambda: all(name in rendered(offset) for name in [b"Choose a saved goal", b"Ask Main to suggest goals", b"Write a new goal"]))
    offset = command("Write a new goal")
    wait_for("Custom opens the goal statement", lambda: b"set a new goal" in rendered(offset))
    os.write(master, b"\x1b")
    wait_for("Esc closes the statement", redrawn(lambda: not any("set a new goal" in line for line in screen())))
    prompt_ready()
    resize(45, 140)
    check_thinking_words()
    check_dialog_keys()
    assert json.loads(registry_file.read_text()) == original, "Help/keyboard checks edited the registry"
    trace = [json.loads(line) for line in (root / "trace.jsonl").read_text().splitlines()[trace_start:]]
    assert not any(item.get("event") == "request" and item.get("tools") for item in trace), "Help submitted a chat"


def thinking_mode():
    # The runtime's own preference, in NurelCode's state folder: "show" expanded, "hide" collapsed.
    files = list((root / "tmp").glob("nurelcode-live-*/state/**/kv.json"))
    if not files:
        files = [file for file in (root / "state").rglob("kv.json") if "nurelcode" in file.parts]
    return json.loads(max(files, key=lambda file: file.stat().st_mtime).read_text()).get("thinking_mode") if files else None


def check_thinking_words():
    # /thinking takes a word: the slash list offers each word and runs the one picked, and the chat
    # takes one typed, from a beginning only it has too. /thinking alone stays the toggle.
    prompt_ready()
    command("/thinking collapse")
    wait_for("/thinking collapse typed in the chat collapses thinking", lambda: thinking_mode() == "hide")
    # Picked twice: the toggle would have collapsed it again the second time.
    for attempt in ["expands thinking", "leaves it expanded"]:
        prompt_ready()
        for letter in "/thinking": os.write(master, letter.encode()); pump(0.05)
        wait_for("The slash list offers each thinking word", redrawn(lambda: all(any(f"/thinking {word} " in line for line in screen()) for word in ["expand", "collapse"])))
        save_screen("thinking-words-list")
        # Every row of the list, in the order the Down key walks them from the first, which is selected.
        offered = [found.group(1) for found in (re.search(r"^\W*(/[a-z][\w-]*(?: [a-z]+)?)\s{2,}\S", line) for line in screen()) if found]
        assert offered[0] == "/thinking" and offered.count("/thinking expand") == 1, offered
        for _ in range(offered.index("/thinking expand")):
            os.write(master, b"\x1b[B"); pump(0.1)
        settle()
        os.write(master, b"\r")
        prompt_ready()
        wait_for(f"Picking /thinking expand from the list {attempt}", lambda: thinking_mode() == "show")
    command("/thinking")
    wait_for("/thinking alone still toggles: collapsed", lambda: thinking_mode() == "hide")
    prompt_ready()
    command("/thinking")
    wait_for("/thinking alone still toggles: expanded", lambda: thinking_mode() == "show")
    prompt_ready()
    command("/thinking c")
    wait_for("A beginning only one word has is that word", lambda: thinking_mode() == "hide")
    prompt_ready()
    command("/thinking sideways")
    wait_for("Another word is refused with the forms it takes", lambda: any("is not a /thinking word" in line for line in screen())
        and "/thinking expand or /thinking collapse" in re.sub(r"[\s│┃]+", " ", " ".join(screen())))
    probe_until(lambda state: state.get("text") == "/thinking sideways", "The refused line did not stay in the prompt")
    assert thinking_mode() == "hide", thinking_mode()
    for _ in "/thinking sideways": os.write(master, b"\x7f"); pump(0.02)
    prompt_ready()


def check_thinking_home():
    # A word command is the UI's own: the home screen, which has no session, takes it too.
    prompt_ready()
    command("/thinking expand")
    wait_for("/thinking expand works on the home screen", lambda: thinking_mode() == "show")
    prompt_ready()
    command("/thinking collapse")
    wait_for("/thinking collapse works on the home screen", lambda: thinking_mode() == "hide")
    prompt_ready()


def check_dialog_keys():
    manager()
    for letter in "image": os.write(master, letter.encode()); pump(0.05)
    # Both helpers are listed unfiltered and after each letter too, with other rows (Add an agent, and
    # Main after "i"), and the search filters as it is typed: the arrows wait until the field holds
    # the whole search and the frame shows it, the two image helpers its only rows.
    probe_until(lambda state: state["open"] and state.get("focused") and state.get("text") == "image", "The manager's search field did not hold the search")
    wait_for("Manager image choices rendered", lambda: all(any(name in line for line in screen()) for name in ["image-to-text", "text-to-image"])
             and any(re.search(r"(?<![\w-])image(?![\w-])", line) and "-to-" not in line for line in screen())
             and not any("Add an agent" in line or "Main · nurel" in line for line in screen()))
    choices = [name for line in screen() for name in ["image-to-text", "text-to-image"] if name in line]
    assert len(choices) == 2, choices
    # Arrow keys walk to text-to-image, whichever of the two is listed first. Both are helpers to add
    # (off without a model): choosing one asks for its model first, and as no image model is set up
    # here the manager says so (src/tui-app.jsx chooseModel). image-to-text's refusal is another: no
    # server serves a model that takes images.
    offset = len(output)
    for _ in range(choices.index("text-to-image")):
        os.write(master, b"\x1b[B"); pump(0.2)
    os.write(master, b"\r")
    wait_for("Other dialogs keep arrow keys after help closes", lambda: any("No image model is set up" in line for line in screen()))
    assert b"No server you set up" not in rendered(offset), "Enter chose image-to-text: the arrow did not reach the filtered list"
    # The refusal leaves the manager open; Esc closes it and the chat prompt takes the keys back.
    escape()
    prompt_ready()


def check_info_panels():
    wait_for("Native session rendered", lambda: b"PTY-STRESS-MARKER" in rendered(), STARTUP)
    for height, width in [(24, 80), (45, 140)]:
        resize(height, width)
        prompt_ready()
        command("/workflow")
        resize(height, width)
        workflow_view = lambda: any(re.search(r"NURELCODE\s+workflow", line) for line in screen())
        wait_for(f"Workflow opens at {width}x{height}", redrawn(workflow_view))
        wait_for("Workflow says the session has no team tasks yet, with its keys", redrawn(lambda: any("No team tasks in this session yet." in line for line in screen())
            and any(re.search(r"\besc\s+back\b", line) for line in screen())))
        save_screen(f"workflow-{width}x{height}-top")
        escape()
        wait_for("Esc closes the Workflow view", redrawn(lambda: not workflow_view()))
        prompt_ready()
        command("/goal")
        resize(height, width)
        wait_for("Goal dialog opens", lambda: any("Set a new goal" in line for line in screen()) and any("Goal G1" in line for line in screen()))
        # The goal's statement, the entry below Set a new goal, opens its details.
        os.write(master, b"\x1b[B"); pump(0.2); os.write(master, b"\r")
        wait_for("Goal details open", redrawn(lambda: any("Goal G1" in line for line in screen()) and not any("Set a new goal" in line for line in screen())))
        wait_for("Goal confirmation stays visible", lambda: any(re.search(r"\bok\b", line) for line in screen()))
        os.write(master, b"\x1b[F")
        wait_for("Long goal final explanation is reachable", lambda: any("The coordinator proposes changes" in line for line in screen()))
        save_screen(f"goal-{width}x{height}-end")
        os.write(master, b"\r")
        prompt_ready()
    click_card("Main")
    wait_for("Agent details load asynchronously", lambda: any(re.search(r"first byte +\d", line) for line in screen()))
    wait_for("Agent details show their header and sections", redrawn(lambda: all(any(header in line for line in screen())
        for header in ["COORDINATOR", "─ CONTEXT ─", "─ SPEED ─", "─ SETTINGS ─"]) and any(re.search(r"tokens +[\d,]+ / [\d,]+", line) for line in screen())))
    save_screen("agent-140x45")
    check_detail_margin("140x45")
    resize(24, 80)
    wait_for("Agent confirmation survives shrinking", lambda: any(re.search(r"\bok\b", line) for line in screen()))
    os.write(master, b"\x1b[F")
    wait_for("Agent final settings are reachable", lambda: any("repeat guard" in line for line in screen()))
    save_screen("agent-80x24-end")
    check_detail_margin("80x24")
    resize(45, 140)
    os.write(master, b"\r")
    prompt_ready()
    check_dialog_keys()
    assert json.loads(registry_file.read_text()) == original, "Information dialogs edited the registry"
    trace = [json.loads(line) for line in (root / "trace.jsonl").read_text().splitlines()[trace_start:]]
    assert not any(item.get("event") == "request" and item.get("tools") for item in trace), "Information dialogs submitted a chat"


def check_manager():
    wait_for("Native session rendered", lambda: b"PTY-STRESS-MARKER" in rendered(), STARTUP)
    edit("code-review")
    offset = command("Edit description")
    wait_for("Description form rendered", lambda: b"enter submit" in rendered(offset))
    assert json.loads(registry_file.read_text()) == original, "Opening dialogs changed the registry"
    command(" UI checked")
    wait_for("Pre-filled description edited and saved", lambda: agent("code-review").get("description") == original["specialists"]["code-review"]["description"] + " UI checked")

    edit("code-review")
    offset = command("Change model")
    wait_for("Model choices rendered", lambda: b"lan/alternate" in rendered(offset))
    command("lan/alternate")
    wait_for("Existing agent model changed", lambda: agent("code-review").get("model") == "lan/alternate")
    assert agent("code-review")["enabled"] is False

    edit("code-review")
    command("Enable")
    wait_for("Existing agent enabled", lambda: agent("code-review").get("enabled") is True)
    edit("code-review")
    command("Disable")
    wait_for("Existing agent disabled", lambda: agent("code-review").get("enabled") is False)
    trace = [json.loads(line) for line in (root / "trace.jsonl").read_text().splitlines()[trace_start:]]
    assert not any(item.get("event") == "request" and item.get("tools") for item in trace), "Dialog interaction submitted a chat"

    # A role changes as a model does: nothing runs, so the runtime runs code-review as a chat agent at
    # once, and Tab reaches it in this session; its message goes to its model (lan/alternate).
    requests = lambda: [item for item in map(json.loads, (root / "trace.jsonl").read_text().splitlines()[trace_start:]) if item.get("event") == "request" and item.get("tools")]
    edit("code-review")
    command("Enable")
    wait_for("code-review enabled again", lambda: agent("code-review").get("enabled") is True)
    edit("code-review")
    offset = command("Change role")
    wait_for("Its role choices rendered", lambda: "code-review · choose a role".encode() in rendered(offset))
    offset = command("Chat agent")
    wait_for("code-review saved as a chat agent", lambda: agent("code-review").get("role") == "primary")
    wait_for("The runtime runs it as a chat agent without a restart", lambda: runs("code-review", role="primary", enabled=True), 20)
    prompt_ready()
    os.write(master, b"\t")
    settle()
    offset = command("Talk to the new chat agent")
    wait_for("Tab reached code-review and its message went to its model", lambda: [item["model"] for item in requests()] == ["fixture-alternate"]
             and b"PTY-STRESS-MARKER" in rendered(offset), 20)
    prompt_ready()
    os.write(master, b"\t")
    settle()
    edit("code-review")
    command("Change role")
    command("Reviewer")
    wait_for("code-review is a reviewer again", lambda: "role" not in agent("code-review"))
    edit("code-review")
    command("Disable")
    wait_for("code-review is off again", lambda: agent("code-review").get("enabled") is False)
    wait_for("The runtime follows it back", lambda: runs("code-review", role="reviewer", enabled=False), 20)
    chats = len(requests())

    manager()
    offset = command("Add an agent")
    wait_for("New agent name form rendered", lambda: b"enter submit" in rendered(offset))
    offset = command("ui_review")
    wait_for("Invalid name rejected before model selection", lambda: "New agent · name".encode() in rendered(offset)
             and b'"ui_review" cannot be an agent name' in rendered(offset))
    assert b"choose a model" not in rendered(offset), "Invalid name advanced to model selection"
    assert b"choose a role" not in rendered(offset), "Invalid name advanced to role selection"
    assert not agent("ui_review") and not agent("ui-review"), "Invalid name changed the registry"
    count = len(probe_lines())
    os.write(master, b"\x1b[18~")
    wait_for("Valid name suggestion prefilled in the name dialog", lambda:
             len(lines := probe_lines()) > count and (state := json.loads(lines[-1])).get("open")
             and state.get("focused") and state.get("text") == "ui-review")
    offset = command("")
    wait_for("New agent role choices rendered", lambda: "ui-review · choose a role".encode() in rendered(offset))
    offset = command("Reviewer")
    wait_for("New agent model choices rendered", lambda: b"lan/glm" in rendered(offset))
    offset = command("lan/glm")
    wait_for("New agent description form rendered", lambda: b"enter submit" in rendered(offset))
    command("Review UI integration")
    wait_for("New agent saved", lambda: agent("ui-review").get("description") == "Review UI integration")
    assert agent("ui-review")["enabled"] is True and agent("ui-review")["model"] == "lan/glm"
    edit("ui-review")
    command("Change role")
    command("Coder")
    wait_for("UI agent switched to coder", lambda: agent("ui-review").get("role") == "coder")

    def specialties():
        edit("ui-review")
        offset = command("Specialties")
        wait_for("Coder routing settings opened", lambda: b"Edit specialties" in rendered(offset))
        dialog_ready()

    specialties()
    offset = command("Edit specialties")
    wait_for("Tags prompt rendered", lambda: b"enter submit" in rendered(offset))
    command("ui, graphics")
    wait_for("Specialties saved", lambda: agent("ui-review").get("specialties") == ["ui", "graphics"])
    specialties()
    command("Assignment")
    command("Require")
    wait_for("Assignment saved", lambda: agent("ui-review").get("assignment") == "require")
    specialties()
    command("Learning")
    wait_for("Learning disabled", lambda: agent("ui-review").get("learning") is False)
    specialties()
    command("Clear specialties")
    wait_for("Specialties cleared with the requirement", lambda: not {"specialties", "assignment"}.intersection(agent("ui-review")))
    edit("ui-review")
    offset = command("Remove")
    wait_for("Removal confirmation rendered", lambda: b"Confirm" in rendered(offset))
    assert agent("ui-review"), "Opening confirmation deleted the agent"
    os.write(master, b"\r")
    wait_for("New agent removed", lambda: not agent("ui-review"))

    # A text helper is added from Add a helper: a name, a model (one without tool calling too) and when
    # main should ask it. It is no agent, so no role is asked for.
    manager()
    offset = command("Text helper")
    wait_for("Text helper name form rendered", lambda: "New text helper · name".encode() in rendered(offset))
    offset = command("maths")
    wait_for("Text helper model choices rendered, with no role asked", redrawn(lambda: any("maths · choose a model" in line for line in screen()) and any("lan/glm" in line for line in screen())))
    assert b"choose a role" not in rendered(offset), "A text helper was asked for a role"
    offset = command("lan/glm")
    wait_for("Text helper description form rendered", lambda: b"enter submit" in rendered(offset))
    command("Proofs and derivations")
    wait_for("Text helper saved", lambda: agent("maths").get("description") == "Proofs and derivations")
    assert agent("maths")["kind"] == "text" and agent("maths")["enabled"] is True and agent("maths")["model"] == "lan/glm" and "role" not in agent("maths"), agent("maths")
    manager()
    for letter in "maths": os.write(master, letter.encode()); pump(0.05)
    wait_for("The text helper is listed under Helpers", redrawn(lambda: any("Helpers" in line for line in screen()) and any("lan/glm" in line and "Proofs and derivations" in line for line in screen())))
    offset = len(output)
    os.write(master, b"\r")
    wait_for("The text helper's actions open, with no role to change", lambda: b"Edit description" in rendered(offset))
    assert b"Change role" not in rendered(offset), "A text helper was offered a role"
    dialog_ready()
    offset = command("Remove")
    wait_for("Text helper removal confirmation rendered", lambda: b"Confirm" in rendered(offset))
    os.write(master, b"\r")
    wait_for("Text helper removed", lambda: not agent("maths"))

    saved = view()
    assert saved["main"] == original["main"] and saved["providers"] == original["providers"]
    for name in ["image-to-text", "text-to-image"]:
        assert saved["specialists"][name] == original["specialists"][name]

    assert len(requests()) == chats, "Dialog interaction submitted a chat"

    # Main's model changes from its settings as an agent's does: the same picker, the model it is on
    # marked, the registry saved. Nothing runs, so the runtime takes it up at once (lan/alternate is
    # not in the configuration it launched with: it reloads, the UI staying on this session), and
    # main's next message reaches that model. No view asks for a restart.
    manager()
    offset = command("Main")
    wait_for("Main's settings offer a model change", lambda: "Main · nurel · coordinator".encode() in rendered(offset) and b"Change model" in rendered(offset))
    dialog_ready()
    offset = command("Change model")
    # A differential frame can reuse Main's title cells; inspect the current screen, not new bytes.
    wait_for("Main's model choices rendered, its own marked", lambda: any("Main · choose a model" in line for line in screen())
             and any("lan/alternate" in line for line in screen()) and any("current" in line for line in screen()))
    command("lan/alternate")
    wait_for("Main's model saved", lambda: view()["main"] == "lan/alternate")
    # The notice wraps: "Main now runs on lan/alternate from its next message, in this project only; ...".
    wait_for("The notice says main runs on it from its next message, in this project", lambda: any("Main now runs on lan/alternate" in line for line in screen())
             and any("this project" in line for line in screen()))
    running = lambda: json.loads((root / "live" / "running.json").read_text())
    wait_for("The runtime reloaded onto main's new model without a restart", lambda: running()["roster"]["coordinator"]["reference"] == "lan/alternate", 20)
    has = lambda text: any(text in line for line in screen())
    wait_for("No view waits for a restart", redrawn(lambda: not has("waits for") and not has("/restart")))
    # The reload remounts nothing the user sees: no screen-reset warning, and the theme stays.
    assert not has("Screen was reset"), screen()
    manager()
    offset = command("Main")
    wait_for("Main's settings show the model main runs on", lambda: b"Change model" in rendered(offset)
             and redrawn(lambda: has("lan/alternate · UI alternate model"))())
    assert not has("when the team is idle") and not has("/restart"), screen()
    escape()
    saved = view()
    assert {**saved, "main": original["main"]} == {**original, "specialists": saved["specialists"]}, "Main's model change modified unrelated registry settings"
    prompt_ready()
    offset = command("Reach main's new model")
    wait_for("Main's next message went to its new model", lambda: [item["model"] for item in requests()[chats:]] == ["fixture-alternate"]
             and b"PTY-STRESS-MARKER" in rendered(offset), 20)
    prompt_ready()
    offset = command("/mission")
    wait_for("Main's card shows the model it runs on and its context window", redrawn(lambda: has("UI alternate model") and has("512K")), 15)
    assert not has("/restart") and not has("Screen was reset"), screen()
    save_screen("manager-main-live")
    escape()
    check_cut_off()


def check_cut_off():
    log = lambda: [json.loads(line) for line in (root / "trace.jsonl").read_text().splitlines()]
    cuts = lambda mode: [item for item in log() if item.get("event") == "cut-off" and item.get("mode") == mode]
    # The model's requests since a trace line: main's turns and the runtime's summaries.
    asks = lambda start: ["summary" if item["summary"] else "main" for item in log()[start:] if item.get("event") == "request" and (item.get("tools") or item.get("summary"))]
    has = lambda text: any(text in line for line in screen())
    prompt_ready()
    offset = command("Cut-off fixture turn")
    wait_for("The cut-off turn continued once and acted", lambda: b"CUT-OFF-ACTED" in rendered(offset), 30)
    calls = cuts("turn")
    assert [(item["continued"], item["nudge"], item["after"]) for item in calls] == [(False, None, "user"), (True, "output", "user"), (True, "output", "tool")], calls
    assert calls[0]["maxTokens"] == 16384, ("NurelCode asked for the server's output limit", calls)
    save_screen("cut-off-continued")
    prompt_ready()
    offset = command("Cut-off fixture twice")
    wait_for("A second cut-off in a row is reported", redrawn(lambda: has("output twice")), 30)
    save_screen("cut-off-twice")
    until = time.monotonic() + 3
    while time.monotonic() < until: pump(0.05)
    assert [item["continued"] for item in cuts("twice")] == [False, True], ("one continue, then nothing", cuts("twice"))
    prompt_ready()
    start = len(log())
    offset = command("Cut-off fixture full")
    wait_for("The full turn was compacted, continued once and acted", lambda: b"FULL-CONTEXT-ACTED" in rendered(offset), 30)
    calls = cuts("full")
    assert [(item["continued"], item["nudge"], item["after"]) for item in calls] == [(False, None, "user"), (True, "context", "user"), (True, "context", "tool")], calls
    assert asks(start) == ["main", "summary", "main", "main"], ("compacted once, then NurelCode's continue and no continue of the runtime's", asks(start))
    save_screen("cut-off-full-continued")
    prompt_ready()
    start = len(log())
    offset = command("Cut-off fixture full twice")
    wait_for("A second full context in a row is reported", redrawn(lambda: has("context twice") or has("full twice")), 30)
    save_screen("cut-off-full-twice")
    until = time.monotonic() + 3
    while time.monotonic() < until: pump(0.05)
    assert [item["continued"] for item in cuts("full twice")] == [False, True], ("one continue, then nothing", cuts("full twice"))
    assert asks(start) == ["main", "summary", "main", "summary"], ("each full reply compacted, one continue between them", asks(start))
    steps.append("A turn cut off while thinking continued once and acted; cut off again, it was reported and stopped")
    steps.append("A turn that filled the context was compacted, continued once and acted; filled again, it was reported and stopped")


def prompt_model():
    # The model the runtime's chat prompt names under the input ("Nurel · MODEL PROVIDER"): the
    # lowest such line, below every reply's header.
    found = [line.split("Nurel · ", 1)[1].strip() for line in screen() if "Nurel · " in line]
    if not found:
        return None
    named = found[-1]
    for model in ["UI alternate model", "GLM 5.3 on LAN"]:
        if named.startswith(model):
            return model
    return named


def check_model_pick():
    wait_for("Native model-pick session rendered", lambda: b"PTY-STRESS-MARKER" in rendered(), STARTUP)
    prompt_ready()
    # The provider's requests since the pick: a redraw can repeat an earlier reply's marker, so the
    # trace says when a message went.
    before = len([json.loads(line) for line in (root / "trace.jsonl").read_text().splitlines() if json.loads(line).get("event") == "request"])
    traced = lambda: [json.loads(line) for line in (root / "trace.jsonl").read_text().splitlines() if json.loads(line).get("event") == "request"][before:]
    # /models opens NurelCode's picker for main's model in place of the runtime's own list.
    command("/models")
    dialog_ready()
    wait_for("The main model picker offers the alternate model", redrawn(lambda: any("lan/alternate" in line for line in screen()) and any("UI alternate model" in line for line in screen())))
    save_screen("model-pick-list")
    offset = command("lan/alternate")
    wait_for("The /models pick is main's saved model", lambda: view()["main"] == "lan/alternate")
    wait_for("The notice says main runs on it from its next message", lambda: any("Main now runs on lan/alternate" in line for line in screen()) or b"Main now runs on lan/alternate from its next message" in rendered(offset))
    save_screen("model-pick-saved")
    saved = view()
    assert {**saved, "main": original["main"]} == {**original, "specialists": saved["specialists"]}, "Main's model change modified unrelated registry settings"
    # Main's next message runs on its new model, whatever the chat's prompt sends.
    prompt_ready()
    command("MODEL-PICK-PROOF")
    wait_for("Main sent its message after the pick", lambda: len(traced()) == 1, 20)
    assert [(item["model"], item["tools"]) for item in traced()] == [("fixture-alternate", True)], traced()
    prompt_ready()
    command("MODEL-PICK-AGAIN")
    wait_for("Main sent its next message to its new model", lambda: len(traced()) == 2, 20)
    assert [item["model"] for item in traced()] == ["fixture-alternate", "fixture-alternate"], traced()
    prompt_ready()
    assert view() == saved, "Main's messages after the pick changed the registry"
    # The chat's prompt names the model main runs on, not the one the session view first showed.
    wait_for("The chat's prompt names main's new model", redrawn(lambda: prompt_model() == "UI alternate model"), 10)
    save_screen("model-pick-next-turn")
    steps.append("/models as main's picker: saved main, notice, both following messages on the new main and an unchanged registry verified")

    import sqlite3
    replies = {}

    def completed(marker):
        connection = sqlite3.connect(f"file:{DATABASE}?mode=ro", uri=True)
        connection.execute("PRAGMA query_only=ON")
        records = connection.execute("""
            SELECT json_extract(reply.data, '$.providerID'), json_extract(reply.data, '$.modelID'),
                   json_extract(reply.data, '$.time.completed') > 0,
                   json_extract(reply.data, '$.finish'), json_extract(reply.data, '$.error')
            FROM message AS reply JOIN part AS input
              ON input.message_id = json_extract(reply.data, '$.parentID')
            WHERE reply.session_id = ? AND json_extract(reply.data, '$.role') = 'assistant'
              AND json_extract(input.data, '$.type') = 'text'
              AND json_extract(input.data, '$.text') = ?
        """, (session, marker)).fetchall()
        connection.close()
        replies[marker] = records
        return records

    # A request alone does not prove the runtime finished that assistant on the selected model.
    for marker in ["MODEL-PICK-PROOF", "MODEL-PICK-AGAIN"]:
        wait_for(f"{marker} completed on the selected main", lambda: completed(marker) == [("lan", "alternate", 1, "stop", None)], 20)
    (root / "model-pick-replies.json").write_text(json.dumps(replies, indent=2))

    def f2_picker():
        prompt_ready()
        os.write(master, b"\x1bOQ")
        dialog_ready()
        wait_for("F2 opens NurelCode's main model picker", redrawn(lambda:
            any("choose a model" in line for line in screen())
            and any("lan/alternate" in line for line in screen())
            and any(original["main"] in line for line in screen())))

    f2_picker()
    save_screen("model-pick-f2-list")
    os.write(master, b"\x1b")
    # Resolve a lone Escape before the F7 probe can turn it into an Alt-function key.
    settle()
    prompt_ready()
    assert view() == saved, "Cancelling F2 changed main's model"
    assert len(traced()) == 2, "Opening or cancelling F2 sent a model request"
    steps.append("Real F2 opens main's picker; Escape preserves the registry and restores the empty prompt's focus")

    # Several explicit choices before another assistant must keep their authority, including
    # returning to a former main whose replies already exist in this same chat.
    for reference in [original["main"], "lan/alternate", original["main"]]:
        f2_picker()
        command(reference)
        wait_for(f"F2 saved main as {reference}", lambda: view()["main"] == reference)
        prompt_ready()
        assert len(traced()) == 2, "Choosing main's model sent a model request"
    repicked = view()
    assert {**repicked, "main": original["main"]} == {**original, "specialists": repicked["specialists"]}, "F2 modified unrelated registry settings"
    command("MODEL-PICK-F2-PROOF")
    wait_for("The F2 pick sends the next message to the former main", lambda: len(traced()) == 3, 20)
    assert [(item["model"], item["tools"]) for item in traced()] == [("fixture-alternate", True), ("fixture-alternate", True), ("fixture-tui", True)], traced()
    wait_for("The F2 assistant completed on the former main", lambda: completed("MODEL-PICK-F2-PROOF") == [("lan", "glm", 1, "stop", None)], 20)
    prompt_ready()
    wait_for("The chat's prompt names the former main again", redrawn(lambda: prompt_model() == "GLM 5.3 on LAN"), 10)
    assert view() == repicked, "The F2-selected message changed the registry"
    (root / "model-pick-replies.json").write_text(json.dumps(replies, indent=2))
    save_screen("model-pick-f2-next-turn")
    steps.append("Real F2 choices before another assistant return to former main; provider request and completed Native assistant agree, with registry unchanged by the message")

    # A choice made while main's turn runs, which holds the runtime's reload; the reviewer keeps the former
    # model in its configuration, so the prompt keeps what it took. Main's next message runs on the new
    # model, and while that turn runs the chat's prompt names it.
    prompt_ready()
    command("Stream fixture review MODEL-PICK-HELD")
    wait_for("Main streams its reply on its model", lambda: len(traced()) == 4 and traced()[-1]["model"] == "fixture-tui", 20)
    wait_for("The reply streams", redrawn(lambda: any("STREAM-STRESS-CHUNK" in line for line in screen())), 10)
    f2_picker()
    command("lan/alternate")
    wait_for("F2 saved main as lan/alternate while main's turn runs", lambda: view()["main"] == "lan/alternate")
    prompt_ready()
    # Esc twice interrupts the runtime's turn.
    escape()
    escape()
    wait_for("The former model's turn ends", lambda: [row[:3] for row in completed("Stream fixture review MODEL-PICK-HELD")] == [("lan", "glm", 1)], 20)
    prompt_ready()
    command("Stream fixture review MODEL-PICK-NEXT")
    wait_for("Main streams its next reply on the new model", lambda: len(traced()) == 5 and traced()[-1]["model"] == "fixture-alternate", 20)
    wait_for("The chat's prompt names main's new model while that turn runs", redrawn(lambda: prompt_model() == "UI alternate model"), 10)
    save_screen("model-pick-held")
    assert len(traced()) == 5 and not any(row[2] for row in completed("Stream fixture review MODEL-PICK-NEXT")), "The checked turn ended before the prompt was read"
    steps.append("A choice made while main's turn holds the reload: main's next turn runs on it, and the chat's prompt names it while that turn runs")


def check_primary_switch():
    wait_for("Native team session rendered", lambda: b"PTY-STRESS-MARKER" in rendered(), STARTUP)
    for marker, expected in [("PRIMARY-NUREL", "nurel"), ("PRIMARY-THINKER", "thinker"), ("PRIMARY-BACK", "nurel")]:
        prompt_ready()
        if expected == "thinker" or marker == "PRIMARY-BACK":
            os.write(master, b"\t")
            for _ in range(3):
                pump(0.05)
        offset = command(marker)
        wait_for(f"{expected} completed team status, file read and goal status", lambda: (marker + "-DONE").encode() in rendered(offset), 15)
    trace = [json.loads(line) for line in (root / "trace.jsonl").read_text().splitlines()]
    sessions = {}
    for marker, expected in [("PRIMARY-FRESH", "thinker"), ("PRIMARY-NUREL", "nurel"),
                             ("PRIMARY-THINKER", "thinker"), ("PRIMARY-BACK", "nurel")]:
        chats = [item for item in trace if item.get("event") == "chat" and item.get("text", "").strip() == marker]
        assert len(chats) == 1 and chats[0]["agent"] == expected, (marker, chats)
        sessions[marker] = chats[0]["sessionID"]
        requests = [item for item in trace if item.get("event") == "request" and item.get("marker") == marker]
        assert len(requests) == 4, (marker, requests)
        cloud = scenario == "openrouter-switch" and expected == "thinker"
        model = "vendor/primary-with/slashes:free" if cloud else "fixture-primary" if expected == "thinker" else "fixture-tui"
        url = "https://openrouter-fixture.invalid/api/v1/chat/completions" if cloud else "http://fixture.invalid/v1/chat/completions"
        assert all(item["model"] == model and item.get("slot") == (None if cloud else 0)
                   and item["url"] == url and not item["internalHeaders"] for item in requests), (marker, requests)
        assert all(item["authenticated"] == cloud for item in requests), (marker, "wrong provider authentication")
        if cloud:
            assert all("slot" not in item for item in requests), (marker, "LAN slot field sent to OpenRouter")
        assert all({"read", "edit", "write", "bash", "workflow_task_start", "workflow_task_status", "workflow_goal_status"}.issubset(item["tools"])
                   for item in requests), (marker, "missing primary tools")
        results = requests[-1]["results"]
        assert len(results) == 3 and "[]" in json.dumps(results[0]["content"]), (marker, results)
        assert "Fixture evidence." in json.dumps(results[1]["content"]), (marker, results)
        content = results[2]["content"]
        goal = json.loads(content if isinstance(content, str) else "".join(part.get("text", "") for part in content))
        assert "goal" in goal and isinstance(goal.get("criteria"), list) and isinstance(goal.get("proposals"), list), (marker, goal)
    assert sessions["PRIMARY-FRESH"] != sessions["PRIMARY-NUREL"] == sessions["PRIMARY-THINKER"] == sessions["PRIMARY-BACK"], sessions
    assert json.loads(registry_file.read_text()) == original, "Chat switching changed registry settings"
    steps.append("Fresh primary admission and nurel/thinker/nurel Tab cycle verified from native requests")


def check_cards():
    wait_for("Native agent cards rendered", lambda: any("Click an agent for details" in line for line in screen()), STARTUP)
    # The panel draws its cards over a few frames on a busy machine; the theme may load before the
    # plain panel ever shows.
    wait_for("The default main card rendered", lambda: any("● Main ·" in line or "● Main idle" in line for line in screen()))
    manager()
    offset = command("Main")
    # Main's settings, the menu its Mission control card's edit opens: its look and its thinking effort.
    wait_for("Main's settings rendered", lambda: "Main · nurel · coordinator".encode() in rendered(offset) and b"Thinking effort" in rendered(offset))
    dialog_ready()
    offset = command("Icon & color")
    wait_for("Main agent icon choices rendered", lambda: "Main · icon".encode() in rendered(offset))
    offset = command("★")
    wait_for("Main agent color choices rendered", lambda: "★ Main · color".encode() in rendered(offset))
    offset = command("info")
    # After the color comes the avatar; the role's default keeps the registry look to icon and color.
    wait_for("Main agent avatar choices rendered", lambda: "★ Main · avatar".encode() in rendered(offset))
    command("Role default")
    wait_for("Main agent appearance persisted", lambda: json.loads(registry_file.read_text()).get("appearance", {}).get("nurel") == {"icon": "★", "color": "info"})
    prompt_ready()
    # Once the theme loads, the sidebar draws its cards in it: icon, name and state.
    wait_for("Main card redrew without restart", lambda: any("★ Main idle" in line for line in screen()))
    offset = click_card("★ Main idle")
    wait_for("Mouse click opened details with updated icon", lambda: "★ Main".encode() in rendered(offset) and b"COORDINATOR" in rendered(offset))
    wait_for("The details header shows the agent's state and sections", redrawn(lambda: any("★ Main" in line and "COORDINATOR" in line and "idle" in line for line in screen())
        and any("─ CONTEXT ─" in line for line in screen())))
    escape()
    manager()
    steps.append("Closing clicked details restored normal manager rendering")
    saved = view()
    saved.pop("appearance")
    assert saved == original, "Appearance changes modified unrelated registry settings"
    escape()
    check_avatar_picker()
    check_mission_actions()
    trace = [json.loads(line) for line in (root / "trace.jsonl").read_text().splitlines()[trace_start:]]
    assert not any(item.get("event") == "request" and item.get("tools") for item in trace), "Card interaction submitted a chat"


def check_avatar_picker():
    # The avatar picker (src/ui/avatar-picker.jsx) under real clicks: a click picks the row drawn under
    # the pointer and the list holds still; the arrows keep their cells whatever the option's name, so
    # the same cell clicked again steps exactly one avatar each time, each saved at once; an option
    # beside the row, clicked, is the one worn, and the options hold still around it.
    script = "const { AGENT_PACKS } = await import(process.argv[1]); process.stdout.write(JSON.stringify(AGENT_PACKS))"
    avatars_js = (Path(__file__).parent.parent.parent.parent / "src/ui/avatars.js").as_uri()
    packs = json.loads(subprocess.run([NODE, "--input-type=module", "-e", script, avatars_js], capture_output=True, text=True, check=True, timeout=10).stdout)
    appearance = lambda: json.loads(registry_file.read_text()).get("appearance", {})
    before = appearance()
    prompt_ready()
    command("/avatars")
    # Every cell is read at one width, the picker painted whole at it once: redrawn() alternates two
    # widths, which moves the dialog by a cell, and a click must land where the picker last drew.
    width = columns
    resize(rows, width + 1)
    resize(rows, width)

    def drawn():
        # The picker as drawn: its footer's position and count, and each row drawn with its title, screen
        # row, whether it is selected, and its option line's arrow columns and name. The back arrow is
        # drawn under the title, past the selection marker.
        settle()
        lines = screen()
        footer = next((match for line in lines if (match := re.search(r"who · .*avatar · enter done · (\d+)/(\d+)", line))), None)
        # The selected row's title follows its marker, with the back arrow under it.
        title = next((column for row, line in enumerate(lines[:-1]) for match in re.finditer(r"› (?=\S.* · )", line)
                      if lines[row + 1][(column := match.end()):column + 1].strip()), None)
        if footer is None or title is None:
            return lines, None, []
        found = []
        for row, line in enumerate(lines[:-1]):
            option = re.match(r"(\S) +(.*?) +(\S)(?:  |\s*$)", lines[row + 1][title:])
            if line[title - 2:title] in ["› ", "  "] and line[title:title + 1].strip() and " · " in line[title:] and option:
                found.append({"title": line[title:].split(" · ")[0], "row": row, "selected": line[title - 2] == "›",
                              "back": title, "head": title + option.start(3), "name": option[2]})
        return lines, (int(footer[1]), int(footer[2])), found

    view = {}
    def seen(condition):
        # Holds when the picker as drawn meets condition(position, rows); keeps what it read.
        def check():
            view["lines"], view["position"], view["rows"] = drawn()
            return view["position"] is not None and condition(view["position"], view["rows"])
        return check

    # The council's rows come from a read the picker starts: the list is whole once it is in.
    wait_for("The avatar picker opened on Main with the team and the council", seen(lambda position, found: position[0] == 1 and position[1] >= 7
        and len(found) >= 4 and found[0]["title"] == "Main" and found[0]["selected"]))
    lines, rows_drawn = view["lines"], view["rows"]
    # The arrows keep their cells whatever the name between them.
    assert len({(row["back"], row["head"]) for row in rows_drawn}) == 1, ("Every row's arrows share their cells", rows_drawn)
    assert len({len(row["name"]) for row in rows_drawn}) > 1, ("The rows show names of different lengths", rows_drawn)
    steps.append("Every row's arrows share their cells across names of different lengths")
    # A click on the fourth row drawn selects it, and every row stays where it was drawn.
    target = rows_drawn[3]
    place = [(row["title"], row["row"]) for row in rows_drawn]
    click_cell(f"the {target['title']} row", target["row"], target["back"] + 1, lines)
    wait_for(f"A click selected the {target['title']} row, the fourth drawn, and the list held still", seen(lambda position, found: position[0] == 4
        and [(row["title"], row["row"]) for row in found] == place and [row["title"] for row in found if row["selected"]] == [target["title"]]))
    lines = view["lines"]

    # The forward arrow, clicked in the same cell again and again, steps one avatar each time, across
    # names of different lengths: the role's default, then the packs in turn, each saved at once.
    head, back = (target["row"] + 1, target["head"]), (target["row"] + 1, target["back"])
    key = None
    for count, pack in enumerate(packs[:4], 1):
        click_cell(f"the {target['title']} row's forward arrow", *head, lines)
        if key is None:
            changed = lambda: [name for name, look in appearance().items() if look.get("avatar") == pack and before.get(name, {}).get("avatar") != pack]
            wait_for("The forward arrow saved the row's first pack", lambda: len(changed()) == 1)
            key = changed()[0]
        wait_for(f"Forward arrow click {count} wore {pack}", lambda: appearance().get(key, {}).get("avatar") == pack)
        wait_for(f"Forward arrow click {count} shows {pack}, the arrows and the list where they were", seen(lambda position, found:
            [(row["name"], row["back"], row["head"]) for row in found if row["selected"]] == [(pack, back[1], head[1])]
            and [(row["title"], row["row"]) for row in found] == place))
        lines = view["lines"]
    steps.append("The forward arrow kept its cell across names of different lengths and stepped one avatar a click")

    # The options beside the row hold still around the one clicked: two side by side are two avatars
    # in turn, and the first clicked again is worn again. They start two cells after the forward arrow's.
    gallery = target["head"] + 3
    worn = []
    for column in [1, 2, 1]:
        previous = appearance().get(key, {}).get("avatar")
        click_cell(f"the option {column + 1} beside {target['title']}", target["row"] + 1, gallery + column * 9 + 3, lines)
        wait_for(f"The option {column + 1} clicked was worn", lambda: appearance().get(key, {}).get("avatar") not in [previous, None])
        worn.append(appearance()[key]["avatar"])
        wait_for(f"The option {column + 1} clicked shows {worn[-1]}", seen(lambda position, found: [row["name"] for row in found if row["selected"]] == [worn[-1]]))
        lines = view["lines"]
    assert worn[0] in packs and packs.index(worn[1]) == packs.index(worn[0]) + 1 and worn[2] == worn[0], ("The options held still around the one clicked", worn)
    steps.append("An option beside the row, clicked, was worn and the options held still")

    # The back arrow in its cell steps back the same way, to the role's default, which saves no avatar.
    for expected in [*reversed(packs[:packs.index(worn[2])]), None]:
        click_cell(f"the {target['title']} row's back arrow", *back, lines)
        wait_for(f"The back arrow wore {expected or 'the default'}", lambda: appearance().get(key, {}).get("avatar") == expected)
        wait_for(f"The back arrow shows {expected or 'the default'} in place", seen(lambda position, found: [(row["back"], row["head"]) for row in found if row["selected"]] == [(back[1], head[1])]
            and (expected is None or [row["name"] for row in found if row["selected"]] == [expected])))
        lines = view["lines"]
    escape()
    prompt_ready()
    assert appearance().get(key, {}).get("avatar") == before.get(key, {}).get("avatar"), ("The back arrow returned the row to its avatar", appearance())
    steps.append("The back arrow kept its cell and stepped back to the role's default")


def escape():
    # A lone Esc waits out the terminal's escape timeout before the next key can follow it.
    os.write(master, b"\x1b")
    end = time.monotonic() + 0.4
    while time.monotonic() < end:
        pump(0.025)


def check_mission_actions():
    # Mission control counts agents, agents off and council members apart and names a server set up
    # under a generic name by its address. An agent's actions are the same on its card (keys and
    # clicks), in its details opened from the sidebar and in Manage agents, with the same result.
    entry = lambda name, **changes: {**original["specialists"][name], **changes}
    prompt_ready()
    command("/mission")
    # image-to-text is off without a model: not on the team, so neither a card nor counted off.
    counts = "AGENTS 4 agents · 1 off · 2 council · 0 working · 5 providers"
    wait_for("Mission control counts agents, agents off and council members apart", redrawn(lambda: any(line.startswith(counts) for line in screen())))
    assert not any("VISION" in line or "image to text" in line for line in screen()), ("A helper to add has no card", screen())
    wait_for("A server set up under a generic name is named by its address", redrawn(lambda: any("fixture.invalid:8001" in line[-45:] and "server" not in line[-45:] for line in screen())))
    redrawn(lambda: True)()
    save_screen("mission-counts")

    # The cards list the registry's agents as saved now, agents on first, so they re-sort as agents
    # turn off and on: Tab walks the selection to a card, and its title shows the head.
    def select(role):
        for _ in range(10):
            if any(f"▶ {role} " in line for line in redrawn(screen)()):
                break
            os.write(master, b"\t")
            settle()
        wait_for(f"The {role} card is selected", redrawn(lambda: any(f"▶ {role} " in line for line in screen())))

    def chips(role):
        # The chips are four rows below the card's title, between the card's left edge and its right
        # edge (or the next panel's left edge: a repaint after a resize can leave out a corner),
        # before its model's name.
        lines = redrawn(screen)()
        top = next(row for row, line in enumerate(lines) if f"▶ {role} " in line)
        left = max(0, lines[top].index(f"▶ {role} ") - 4)
        right = min([match.start() for match in re.finditer(r"[╮╗┐╭╔┌+]", lines[top]) if match.start() > left + 2] + [len(lines[top])])
        return lines, top, left, [label for label in ["watch", "restart", "edit", "disable", "enable"] if re.search(rf"\b{label}\b", lines[top + 4][left:right])]

    def click_chip(role, label):
        lines, top, left, _ = chips(role)
        column = lines[top + 4].find(label, left)
        assert column >= 0, (f"The {role} card shows a {label} chip", lines)
        click_cell(f"the {role} card's {label} chip", top + 4, column + 1, lines)

    keys = lambda pattern: any(re.search(pattern, line) for line in screen())
    select("REVIEWER")
    wait_for("The keys offer disable for the selected card", redrawn(lambda: keys(r"\bd +disable\b")))
    offset = len(output)
    os.write(master, b"d")
    wait_for("d disabled the selected card's agent, nothing else changed", lambda: agent("code-review") == entry("code-review", enabled=False))
    # Toasts draw under Mission control, so it says itself what an action did, on a line of its own
    # for 8 s once the registry has taken the change. A coding team's reviewer leaves at once: no
    # review starts on it from now on, and nothing asks for a restart.
    wait_for("Mission control says what d did", lambda: b"code-review disabled." in rendered(offset), 30)
    assert not any("code-review disabled. Applies" in line for line in screen()), screen()
    # The cards follow the registry: the card is off at once, counted off, and its keys turn it on;
    # no key restarts the app (only /restart does), and an agent off has no turn to restart.
    wait_for("The card is off at once, counted off, and its keys offer enable", redrawn(lambda: any(line.startswith("AGENTS 3 agents · 2 off · 2 council") for line in screen())
        and any("▶ REVIEWER " in line for line in screen()) and keys(r"\bd +enable\b") and not keys(r"\bv +watch\b") and not keys(r"\br +restart\b")), 30)
    os.write(master, b"d")
    wait_for("d again turns it back on", lambda: agent("code-review") == entry("code-review"), 30)
    # Idle, it has no turn to restart: only an agent at work offers its restart (check_agent_restart).
    wait_for("Back on, it is counted on, with watch again and no restart while idle", redrawn(lambda: any(line.startswith(counts) for line in screen())
        and keys(r"\bv +watch +e +edit +d +disable\b") and not keys(r"\br +restart\b") and chips("REVIEWER")[3] == ["watch", "edit", "disable"]), 30)

    select("CODER")
    offset = len(output)
    os.write(master, b"e")
    wait_for("e opens the agent's settings, as Manage agents does", lambda: "fixture-coder · Coder · on".encode() in rendered(offset) and b"Thinking effort" in rendered(offset), 30)
    dialog_ready()
    assert b"stuck turn and start it again" not in rendered(offset), "An idle coder's settings offer no restart, as its card offers none"
    escape()
    probe_until(lambda state: not state["open"], "The agent's settings did not close")
    click_chip("CODER", "disable")
    wait_for("Clicking a card's disable chip disabled its agent", lambda: agent("fixture-coder") == entry("fixture-coder", enabled=False))
    wait_for("Its card shows off at once, counted off", redrawn(lambda: any(line.startswith("AGENTS 3 agents · 2 off · 2 council") for line in screen())
        and chips("CODER")[3] == ["edit", "enable"]), 30)

    select("IMAGE")
    click_chip("IMAGE", "enable")
    wait_for("Clicking an off card's enable chip enabled its agent on its model", lambda: agent("text-to-image") == entry("text-to-image", enabled=True))
    # Nothing runs, so the runtime takes it up at once (it reloads, Mission control staying open):
    # counted on, its card offers what a running agent's does, and nothing asks for a restart.
    wait_for("The runtime runs it without a restart", lambda: runs("text-to-image", enabled=True), 30)
    # Idle, it has no turn to restart: watch, edit and disable.
    wait_for("Its card shows it on, counted on, with watch, edit and disable", redrawn(lambda: any(line.startswith("AGENTS 4 agents · 1 off · 2 council") for line in screen())
        and not keys("not started") and not keys("when the team is idle") and not keys("/restart") and chips("IMAGE")[3] == ["watch", "edit", "disable"]), 30)
    wait_for("Its keys offer the same", redrawn(lambda: keys(r"^\s*tab +select +\S+ +open +v +watch +e +edit +d +disable\b")), 30)

    # Manage agents offers the helper without a model under Add a helper, saying where images go
    # meanwhile; choosing it asks for its model first, then turns it on.
    escape()
    wait_for("Mission control closed for Manage agents", redrawn(lambda: not any(line.startswith("AGENTS") for line in screen())))
    manager()
    for letter in "image-to": os.write(master, letter.encode()); pump(0.05)
    wait_for("Manage agents offers image-to-text under Add a helper, saying where images go", redrawn(lambda: any("Add a helper" in line for line in screen())
        and any("image-to-text" in line and "Images go to a model that reads them" in line for line in screen())))
    offset = len(output)
    os.write(master, b"\r")
    # The chooser opens once the servers were asked for their models (none of them answers here).
    wait_for("Adding a helper asks for its model first", lambda: "Image reading · choose a model".encode() in rendered(offset), 30)
    assert agent("image-to-text") == entry("image-to-text"), "Asking for a model changed the agent"
    dialog_ready()
    command("ollama/eyes")
    wait_for("The chosen model is set and the agent enabled", lambda: agent("image-to-text") == entry("image-to-text", enabled=True, model="ollama/eyes"))
    wait_for("The runtime runs it on that model without a restart", lambda: runs("image-to-text", enabled=True, reference="ollama/eyes"), 30)
    prompt_ready()
    command("/mission")
    select("VISION")
    wait_for("Its card shows it on, counted on, and its keys offer disable", redrawn(lambda: any(line.startswith("AGENTS 5 agents · 1 off · 2 council") for line in screen())
        and chips("VISION")[3] == ["watch", "edit", "disable"] and keys(r"^\s*tab +select +\S+ +open +v +watch +e +edit +d +disable\b") and not keys("/restart")), 30)
    # The capture waits out the frame: a frame's rows can still be arriving when a check passes.
    settle()
    redrawn(lambda: True)()
    settle()
    save_screen("mission-actions")
    escape()
    wait_for("Mission control closed", redrawn(lambda: not any(line.startswith("AGENTS") for line in screen())))
    prompt_ready()

    # The sidebar row opens the agent's details, which offer the same actions.
    lines = redrawn(screen)()
    row = next((row for row, line in enumerate(lines) if "thinker" in line[-40:]), None)
    assert row is not None, ("The sidebar lists thinker", lines)
    click_cell("thinker's sidebar row", row, columns - 40 + lines[row][-40:].index("thinker") + 1, lines)
    # The details show the card's actions beside the agent (Mission control's keys start with select);
    # idle, it has no turn to restart there either.
    actions = lambda: next(((row, line) for row, line in enumerate(screen()) if re.search(r"\bv +watch +e +edit +d +disable\b", line) and "select" not in line and "restart" not in line), None)
    wait_for("The details offer the card's actions", redrawn(lambda: actions() is not None), 30)
    row, line = actions()
    click_cell("the details' disable", row, re.search(r"\bd +disable\b", line).end() - 3, screen())
    wait_for("Disable in the sidebar row's details disabled the agent, nothing else changed", lambda: agent("thinker") == entry("thinker", enabled=False), 30)
    prompt_ready()

    # Manage agents turns each back as it was, with the same steps.
    for name, choice in [("fixture-coder", "Enable"), ("thinker", "Enable"), ("text-to-image", "Disable"), ("image-to-text", "Disable")]:
        edit(name)
        command(choice)
        wait_for(f"Manage agents: {choice} {name}", lambda: agent(name).get("enabled") is (choice == "Enable"))
    saved = view()
    assert saved["specialists"] == {**original["specialists"], "image-to-text": entry("image-to-text", model="ollama/eyes")}, "The actions changed more than enabled"


def check_setup_failure():
    wait_for("Native setup-failure session rendered", lambda: b"PTY-STRESS-MARKER" in rendered(), STARTUP)
    prompt_ready()
    offset = command("SETUP-FAILURE")
    # The setup runs and fails (exit 7), which does not end the task: its coder starts with the output
    # on its assignment (src/team-setup.js) and tells main what the setup needs, urgently. Urgent mail
    # wakes an idle main under manual merge too, never a busy one. Main's task call holds until that
    # coder's turn has ended (failure-provider.js): the busy main reads it in-band in that call's
    # result, so no wake, and recovers in the same turn. Once main is idle, the mail is already read.
    wait_for("Main heard the coder's setup problem in-band, cancelled the task and started a replacement with the corrected setup",
             lambda: b"FAILURE-RECOVERY-DONE" in rendered(offset), 65)
    before = json.loads((root / "failure-before.json").read_text())
    report = json.loads((root / "failure-report.json").read_text())
    old, current = report["old"], report["current"]
    assert before["task"]["sessionID"] and before["task"]["state"] == "running" and before["task"]["phase"] == "executing", before
    assert before["task"]["counters"]["modelRequests"] == 2 and before["task"]["counters"]["toolCalls"] == 1 and before["runner"]["status"] == "idle", before
    assert before["setup"]["status"] == "failed" and before["setup"]["result"]["code"] == 7, before
    assert not before["wakes"], "The busy coordinator was interrupted for team mail"
    assert old["state"] == "cancelled" and old["sessionID"] == before["task"]["sessionID"], old
    assert old["snapshot"] == before["task"]["snapshot"] and old["counters"] == before["task"]["counters"], old
    assert report["oldSetup"] == before["setup"], report["oldSetup"]
    assert current["id"] != old["id"] and current["state"] == "running" and current["sessionID"], current
    assert current["title"] == old["title"] and current["prompt"] == old["prompt"], current
    assert current["snapshot"]["permission"]["taskPaths"] == old["snapshot"]["permission"]["taskPaths"], current
    assert old["deadlineAt"] == before["task"]["deadlineAt"] and old["snapshot"]["team"]["merge"] == "manual", old
    assert current["snapshot"]["team"]["setup"] == "printf 'Replacement setup passed\\n'", current
    assert report["setup"]["status"] == "passed" and report["runner"]["status"] == "idle", report
    assert current["counters"]["modelRequests"] == 1 and current["counters"]["toolCalls"] == 0, current
    assert any(message["info"].get("finish") == "stop" and message["info"].get("agent") == "nurel-writer" for message in report["messages"]), report
    assert any("The checkout setup failed (exit 7): npm ci requires a package-lock.json; fixture-coder starts with its output" in str(entry.get("detail")) for entry in report["log"]), report["log"]
    # From the old coder: its urgent request, then NurelCode's note that its turn ended unsubmitted.
    # A setup that ran and failed is no task failure, so NurelCode itself sends main nothing urgent.
    mail = [message for message in report["mail"] if message["from"].get("taskID") == old["id"]]
    assert len(mail) == 2 and mail[0]["urgent"] and mail[0]["intent"] == "request" and "FAILURE-SETUP-NEEDS" in mail[0]["body"], mail
    assert not mail[1]["urgent"] and mail[1]["intent"] == "finding" and "ended its turn without submitting a candidate" in mail[1]["body"], mail
    assert [message["id"] for message in report["mail"] if message.get("urgent")] == [mail[0]["id"]], report["mail"]
    assert not report["wakes"], report["wakes"]
    trace = [json.loads(line) for line in (root / "trace.jsonl").read_text().splitlines()]
    # No team wake of any form (src/team-plugin.js urgentWake): mail from an agent, or NurelCode's own notice.
    assert not [item for item in trace if item.get("event") == "chat" and re.search(r"\[Team\] (?:Urgent mail from |An urgent NurelCode notice|Urgent NurelCode notices)", item.get("text", ""))], trace
    # A tool's JSON can be followed by a note of mail that arrived during the call.
    parsed = lambda result: json.loads(result["content"].split("\n\n")[0])
    # The old coder's two native requests carry the setup's output: the message, then its final.
    noted = [item for item in trace if item.get("event") == "request" and item.get("slot") == 2 and "Checkout setup failed before you started" in item["user"]]
    assert len(noted) == 2 and "exited 7" in noted[0]["user"] and "npm ci requires a package-lock.json" in noted[0]["user"], noted
    assert not noted[0]["results"] and parsed(noted[1]["results"][0])["id"] == mail[0]["id"], noted
    coordinator = [item for item in trace if item.get("event") == "request" and item.get("slot") == 0 and "SETUP-FAILURE" in item.get("user", "")]
    assert len(coordinator) == 7, len(coordinator)
    results = coordinator[-1]["results"]
    assert len(results) == 6, results
    assert parsed(results[0])["id"] == old["id"] and "[2 new messages from fixture-coder — read with workflow_inbox]" in results[0]["content"], results[0]
    assert [message["id"] for message in parsed(results[1])["messages"]] == [message["id"] for message in mail], results[1]
    status = parsed(results[2])
    assert status["id"] == old["id"] and status["state"] == "running" and status["phase"] == "executing" and status["sessionID"] == before["task"]["sessionID"], status
    assert parsed(results[3])["cancelled"] is True, results[3]
    assert parsed(results[4])["id"] == current["id"], results[4]
    assert "Verified the failed setup started its coder" in results[5]["content"], results[5]
    steps.append("Verified the failed setup started its coder, whose mail reached the busy main in-band with no wake, frozen old task and corrected native replacement")


def check_proposals():
    wait_for("Native session rendered", lambda: b"PTY-STRESS-MARKER" in rendered(), STARTUP)
    wait_for("Sidebar counts only the two valid proposals", lambda: any("2 agent proposals await you" in line for line in screen()), 12)
    manager()
    offset = len(output)
    wait_for("Proposal listed in the manager", lambda: b"Proposals from nurel" in rendered(offset - 20000) and b"code-review: new description" in rendered(offset - 20000))
    offset = command("code-review: new description")
    wait_for("Decision dialog rendered", lambda: b"Approve" in rendered(offset) and b"Reject" in rendered(offset))
    assert json.loads(registry_file.read_text()) == original, "Opening a proposal changed the registry"
    command("Approve")
    wait_for("Approved proposal applied", lambda: agent("code-review").get("description") == "Proposed review focus")
    stored = json.loads((proposals / "prop-0a1b2c3d.json").read_text())
    assert stored["status"] == "accepted" and isinstance(stored.get("decidedAt"), int), stored
    saved = view()
    saved["specialists"]["code-review"]["description"] = original["specialists"]["code-review"]["description"]
    assert saved == original, "Approving changed more than the proposal"
    prompt_ready()
    wait_for("Sidebar names the remaining proposal", lambda: any("1 agent proposal awaits you" in line for line in screen()), 12)
    approved = view()
    manager()
    offset = command("project-check: new description")
    wait_for("Second decision dialog rendered", lambda: b"Approve" in rendered(offset) and b"Reject" in rendered(offset))
    command("Reject")
    wait_for("Rejected proposal recorded", lambda: json.loads((proposals / "prop-1a2b3c4d.json").read_text()).get("status") == "rejected")
    assert view() == approved, "Rejecting changed the registry"
    assert json.loads((proposals / "prop-badbad00.json").read_text())["action"] == "invalid", "Reading rewrote the damaged record"
    prompt_ready()
    wait_for("Sidebar hint cleared after both decisions", lambda: not any("agent proposal" in line for line in screen()), 12)
    check_lessons()
    check_settings()
    trace = [json.loads(line) for line in (root / "trace.jsonl").read_text().splitlines()[trace_start:]]
    assert not any(item.get("event") == "request" and item.get("tools") for item in trace), "Proposal decisions submitted a chat"


def check_lessons():
    # The goal is what the user wants; lessons are how the team works. /goal and the sidebar's GOAL
    # section count only the goal's change, and the working rules main proposed wait apart, in
    # /lessons, where the user accepts one as proposed and another in their own words.
    ledger_file = root / "project" / ".nurel" / "goal.json"
    lessons_file = root / "project" / ".nurel" / "lessons.md"
    wait_for("The GOAL section counts only the goal's change", redrawn(lambda: any("1 proposal awaits you · /goal" in line for line in screen())), 12)
    wait_for("A line of its own names the lessons to review", redrawn(lambda: any("2 lessons to review · /lessons" in line for line in screen())), 12)
    prompt_ready()
    command("/goal")
    wait_for("/goal lists the goal's change", redrawn(lambda: any("Goal changes awaiting you" in line for line in screen()) and any("P1 add" in line for line in screen())))
    dialog_ready()
    lines = screen()
    save_screen("goal-without-lessons")
    assert not any("P2" in line or "P3" in line or "working rule" in line or "lesson" in line.lower() for line in lines), "A lesson showed in /goal"
    escape()
    prompt_ready()
    command("/lessons")
    wait_for("/lessons lists the proposed rules and the room accepted ones take", redrawn(lambda: any("Working rules proposed to you" in line for line in screen())
        and any("P2 a working rule for coders: Coders: never rename" in line for line in screen()) and any("Lessons · 0/12,000 characters" in line for line in screen())))
    save_screen("lessons")
    dialog_ready()
    command("P2 a working rule")
    wait_for("A rule's decision offers accept, reword and reject", redrawn(lambda: any("P2 · decide" in line for line in screen()) and any("Reword it first" in line for line in screen())))
    dialog_ready()
    command("Accept")
    wait_for("The accepted rule is written for coders", lambda: lessons_file.exists() and "- [L1] (coder) Coders: never rename, create, or switch git branches in a task worktree." in lessons_file.read_text())
    ledger = json.loads(ledger_file.read_text())
    assert [(item["id"], item["status"]) for item in ledger["proposals"]] == [("P1", "pending"), ("P2", "accepted"), ("P3", "pending")], ledger["proposals"]
    prompt_ready()
    wait_for("One lesson is left to review", redrawn(lambda: any("1 lesson to review · /lessons" in line for line in screen())), 12)
    command("/lessons")
    wait_for("/lessons lists the accepted rule with its roles", redrawn(lambda: any("L1 (coder) Coders: never rename" in line for line in screen())
        and any("P3 a working rule for main, coders and reviewers (#tests)" in line for line in screen())))
    dialog_ready()
    command("P3 a working rule")
    wait_for("The second rule's decision opens", redrawn(lambda: any("P3 · decide" in line for line in screen())))
    dialog_ready()
    command("Reword")
    wait_for("The rewording opens", redrawn(lambda: any("P3 · the rule in your words" in line for line in screen())))
    probe_until(lambda state: state["open"] and state.get("text") == "Run the workflow tests from packages/workflow.", "The rewording did not open on the proposed words")
    command(" Always.", before_submit=lambda: probe_until(lambda state: state.get("text") == "Run the workflow tests from packages/workflow. Always.", "The typed words did not follow the proposed ones"))
    wait_for("The rule is written in the user's words, with its tag", lambda: "- [L2] (main, coder, reviewer) {tests} Run the workflow tests from packages/workflow. Always." in lessons_file.read_text())
    assert json.loads(ledger_file.read_text())["proposals"][2]["proposedText"] == "Run the workflow tests from packages/workflow."
    prompt_ready()
    wait_for("The lesson line clears while the goal's change still waits", redrawn(lambda: not any("to review · /lessons" in line for line in screen())
        and any("1 proposal awaits you · /goal" in line for line in screen())), 12)
    check_pins(lessons_file)


def check_pins(lessons_file):
    # Each role's prompt gets only so many lessons: /lessons shows how much of its budget the pinned and
    # newest take, and the user pins a lesson there and changes its tags.
    prompt_ready()
    command("/lessons")
    wait_for("/lessons shows each role's prompt budget and the accepted rules' tags", redrawn(lambda: any("Prompt budget per role" in line for line in screen())
        and any("coder" in line and "/2,500 characters · 2 of 2 lessons" in line for line in screen())
        and any("L2 (main, coder, reviewer) #tests Run the workflow tests" in line for line in screen())))
    save_screen("lessons-budget")
    dialog_ready()
    command("#tests Run the workflow")
    wait_for("An accepted rule offers a pin and its tags", redrawn(lambda: any("Lesson L2" in line for line in screen()) and any("Pin it" in line for line in screen())
        and any("Edit its tags" in line for line in screen())))
    dialog_ready()
    command("Pin it")
    wait_for("The pin is written", lambda: "- [L2] (main, coder, reviewer) {pinned, tests} Run the workflow tests from packages/workflow. Always." in lessons_file.read_text())
    prompt_ready()
    command("/lessons")
    wait_for("/lessons shows the pin and counts it in the budget", redrawn(lambda: any("L2 (main, coder, reviewer) pinned #tests" in line for line in screen())
        and any("main" in line and "· 1 pinned" in line for line in screen())))
    dialog_ready()
    command("pinned #tests Run")
    wait_for("The pinned rule offers to unpin it", redrawn(lambda: any("Unpin it" in line for line in screen())))
    dialog_ready()
    command("Edit its tags")
    wait_for("The tags open", redrawn(lambda: any("L2 · tags" in line for line in screen())))
    probe_until(lambda state: state["open"] and state.get("text") == "tests", "The tags did not open on the rule's own")
    command(", web", before_submit=lambda: probe_until(lambda state: state.get("text") == "tests, web", "The typed tag did not follow the rule's own"))
    wait_for("The tags are written", lambda: "- [L2] (main, coder, reviewer) {pinned, tests, web} Run the workflow tests from packages/workflow. Always." in lessons_file.read_text())
    prompt_ready()


def check_settings():
    # A team setting main proposed (workflow_team_propose) waits in /lessons too, worded as the user
    # decides it; accepting applies it to the registry as nurelcode team set does, and the line clears.
    ledger_file = root / "project" / ".nurel" / "goal.json"
    ledger = json.loads(ledger_file.read_text())
    ledger["counters"]["proposal"] += 1
    ledger["revision"] += 1
    ident = "P%d" % ledger["counters"]["proposal"]
    ledger["proposals"].append({"id": ident, "action": "setting", "payload": {"setting": "team.worktreeSetup", "value": "npm --prefix web ci"},
        "reason": "Web tests exit 127: the candidate tree has no web/node_modules", "by": "nurel", "at": "2026-10-20T10:00:00.000Z", "status": "pending", "goal": None})
    # Replaced whole, as the ledger's own writes do, so the UI never reads half a file.
    temporary = ledger_file.with_name("goal.json.fixture.tmp")
    temporary.write_text(json.dumps(ledger))
    os.replace(temporary, ledger_file)
    assert (json.loads(registry_file.read_text()).get("team") or {}).get("worktreeSetup") is None, "The fixture registry already has a worktree setup"
    wait_for("A line of its own names the team setting to review", redrawn(lambda: any("1 team setting to review · /lessons" in line for line in screen())), 12)
    prompt_ready()
    command("/lessons")
    wait_for("/lessons lists main's proposed team setting", redrawn(lambda: any("Team settings proposed to you" in line for line in screen())
        and any(ident + " Main proposes: team worktree setup = npm --prefix web ci" in line for line in screen())))
    save_screen("team-settings")
    dialog_ready()
    command(ident + " Main proposes")
    wait_for("The setting's decision offers accept and reject", redrawn(lambda: any(ident + " · Main proposes" in line for line in screen()) and any("Reject" in line for line in screen())))
    assert (json.loads(registry_file.read_text()).get("team") or {}).get("worktreeSetup") is None, "Opening a team setting changed the registry"
    dialog_ready()
    command("Accept")
    wait_for("The accepted team setting is in the registry", lambda: (json.loads(registry_file.read_text()).get("team") or {}).get("worktreeSetup") == "npm --prefix web ci")
    assert [item["status"] for item in json.loads(ledger_file.read_text())["proposals"] if item["id"] == ident] == ["accepted"]
    prompt_ready()
    wait_for("The team setting line clears", redrawn(lambda: not any("to review · /lessons" in line for line in screen())), 12)


def redrawn(condition):
    # Frames are incremental; resizing the owned PTY repaints every cell before checking.
    def check():
        resize(rows, columns + (1 if columns % 2 == 0 else -1))
        return condition()
    return check


def settled_frame():
    # Resizes the owned PTY and waits out the runtime's handling of it, which a check polling with
    # redrawn() leaves pending: after its debounce the runtime asks the terminal's pixel size (CSI 14
    # t), clears where presses land and draws a whole frame. A press before that frame lands on
    # nothing. A resize back to the size the runtime has (the one before it went unhandled) changes
    # nothing there, so the size steps again. Returns the offset the frame was drawn after, once the
    # UI is quiet again.
    deadline = time.monotonic() + 10
    while True:
        offset = len(output)
        resize(rows, columns + (1 if columns % 2 == 0 else -1))
        step = time.monotonic() + 2
        while time.monotonic() < step and process.poll() is None:
            marker = output.find(b"\x1b[14t", offset)
            if marker >= 0 and output.find(b"\x1b[?2026l", marker) >= 0:
                settle()
                return offset
            pump(0.02)
        assert time.monotonic() < deadline and process.poll() is None, "The runtime drew no frame for the resize"


def exact_frame(height, width):
    # Flush any pending resize first. Coordinates are compared only at the requested size,
    # after the runtime acknowledged its resize and completed the frame, never on an old title.
    offset = settled_frame()
    if (rows, columns) == (height, width):
        return offset
    offset = len(output)
    resize(height, width)
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline and process.poll() is None:
        marker = output.find(b"\x1b[14t", offset)
        if marker >= 0 and output.find(b"\x1b[?2026l", marker) >= 0:
            settle()
            return offset
        pump(0.02)
    raise AssertionError(f"The runtime drew no complete frame at {width}x{height}")


def click_settled(label, find):
    # A click on a whole, settled frame: find(lines) gives the cell's (row, column) on it.
    settled_frame()
    lines = screen()
    row, column = find(lines)
    return click_cell(label, row, column, lines)


def focus_state():
    # What holds the keyboard, as the probe sees it (it hears F7 even while a panel takes keys).
    count = len(probe_lines())
    # A lone Esc just sent is a key only once the runtime's 20 ms escape timeout has passed; F7
    # arriving inside it would read as Alt+F7 and take the Esc with it.
    pump(0.03)
    os.write(master, b"\x1b[18~")
    deadline = time.monotonic() + 1
    while time.monotonic() < deadline:
        pump(0.05)
        lines = probe_lines()
        if len(lines) > count:
            return json.loads(lines[-1])
    # No answer: something else holds the keys and stopped the probe's key.
    return {}


def leader(letter):
    # The runtime's leader (Ctrl+X), then the bound key, as two key presses.
    os.write(master, b"\x18")
    for _ in range(4): pump(0.05)
    os.write(master, letter)
    for _ in range(4): pump(0.05)


def panel_lines():
    # The Files panel docked on the right takes half the screen's width.
    return [line[columns - columns // 2:] for line in screen()]


def editor_takes_keys(label):
    # Positive readiness for an editor shortcut. A redrawn() check leaves a resize pending, and the
    # chat's hint gone or "unsaved changes" gone proves nothing about who holds the keys. On a whole,
    # settled frame, a cursor move that only the focused editor handles must show in its status line.
    settled_frame()
    status = next((match for line in panel_lines() if (match := re.search(r"Ln (\d+), Col (\d+)\b", line))), None)
    assert status, "The editor's status line is not drawn"
    key, moved = (b"\x1b[C", rf"Ln {status[1]}, Col 2\b") if status[2] == "1" else (b"\x1b[H", rf"Ln {status[1]}, Col 1\b")
    os.write(master, key)
    wait_for(label, lambda: any(re.search(moved, line) for line in panel_lines()))


def check_screens():
    # Every full-screen view takes the keyboard while open and gives it back to the chat prompt
    # when it closes. The Files panel docks beside the chat: it holds the keys only while focused,
    # its editor saves and reverts from the keyboard alone, and the chat keeps its draft.
    wait_for("Native session rendered", lambda: b"PTY-STRESS-MARKER" in rendered(), STARTUP)
    notes = root / "project" / "notes.txt"
    # First, while no other screen has taken focus yet: closing or leaving the side panel must still
    # give the keys back to the chat prompt.
    check_btw()
    prompt_ready()
    command("/files")
    wait_for("Files panel docks beside the chat", lambda: any("notes.txt" in line for line in panel_lines()) and any("live-window.txt" in line for line in panel_lines())
        and any("Files" in line and "Changes" in line for line in panel_lines()))
    save_screen("files-docked")
    assert any("PTY-STRESS-MARKER" in line[:columns // 2] for line in screen()), "The docked panel covered the chat"
    for letter in "notes": os.write(master, letter.encode()); pump(0.05)
    wait_for("Quick search ranks the file first", lambda: any("search notes" in line for line in panel_lines())
        and next((line for line in panel_lines() if "notes" in line and "search" not in line and "FILES" not in line), "").strip(" │|").lstrip().startswith("notes.txt"))
    os.write(master, b"\r")
    wait_for("Editor opens the file in the panel", lambda: any("Ln 1, Col 1" in line for line in panel_lines()))
    os.write(master, b"X")
    wait_for("Editor marks the change", lambda: any("unsaved changes" in line for line in panel_lines()) and any("modified" in line for line in panel_lines()))
    os.write(master, b"\x13")
    wait_for("Ctrl+S saved the file", lambda: notes.read_text() == "Xfirst line\nsecond line\n")
    os.write(master, b"Y")
    wait_for("A second edit is unsaved", lambda: any("unsaved changes" in line for line in panel_lines()))
    os.write(master, b"\x12")
    wait_for("Ctrl+R reverted the unsaved edit", redrawn(lambda: any("Reverted notes.txt" in line for line in screen()) and any("saved" in line and "unsaved" not in line for line in panel_lines())
        and any("Xfirst line" in line and "XY" not in line for line in panel_lines())))
    assert notes.read_text() == "Xfirst line\nsecond line\n", "Revert wrote to disk"
    os.write(master, b"\x1a")
    wait_for("Ctrl+Z brings the reverted edit back", redrawn(lambda: any("XYfirst line" in line for line in panel_lines()) and any("unsaved changes" in line for line in panel_lines())))
    os.write(master, b"\x12")
    wait_for("Reverted again", redrawn(lambda: not any("XYfirst" in line for line in panel_lines()) and not any("unsaved changes" in line for line in panel_lines())))
    os.write(master, b"\x0f")
    wait_for("Ctrl+O enlarges the editor", redrawn(lambda: any("esc dock" in line for line in screen()) and any("Ln 1" in line for line in screen())))
    os.write(master, b"\x1b")
    wait_for("Esc docks it again with the file open", redrawn(lambda: not any("esc dock" in line for line in screen()) and any("Ln 1" in line for line in panel_lines())))
    os.write(master, b"\x1b")
    wait_for("Esc hands the keys to the chat, the panel stays", redrawn(lambda: any("^x f or click to use" in line for line in panel_lines()) and any("Ln 1" in line for line in panel_lines())))
    prompt_ready()
    for letter in "draft words": os.write(master, letter.encode()); pump(0.04)
    wait_for("The chat takes typing beside the panel", lambda: focus_state().get("text") == "draft words")
    # The probe hears keys only while the chat has them (the panel stops them), so the panel's
    # focus shows on screen and in where typing lands.
    leader(b"f")
    wait_for("Ctrl+X F moves the keys into the panel", redrawn(lambda: not any("click to use" in line for line in panel_lines())))
    editor_takes_keys("The editor takes keys before typing and Ctrl+G")
    # No wait between typing and Ctrl+G: the editor must take the shortcut even
    # while the unsaved edit's redraw is pending.
    os.write(master, b"Z\x07")
    wait_for("Ctrl+G immediately after typing opens Go to line", lambda: any("Go to line" in line for line in screen()))
    dialog_ready()
    command("1")
    wait_for("Typing and Go to line keep the unsaved edit", redrawn(lambda: not any("Go to line" in line for line in screen())
        and any("Z" in line and "first line" in line for line in panel_lines()) and any("unsaved changes" in line for line in panel_lines())))
    editor_takes_keys("The editor takes keys after Go to line closes")
    os.write(master, b"\x12")
    wait_for("Ctrl+R reverted it", redrawn(lambda: any("Reverted notes.txt" in line for line in screen())
        and any("saved" in line and "unsaved" not in line for line in panel_lines())
        and not any("Z" in line and "first line" in line for line in panel_lines())))
    editor_takes_keys("The editor takes keys again before Ctrl+G")
    # Confirming a prompt must finish handling Enter before it gives focus back to the chat.
    # The pinned runtime otherwise submits the unsent draft with that same key press.
    os.write(master, b"\x07")
    wait_for("Ctrl+G opens Go to line over the editor", lambda: any("Go to line" in line for line in screen()))
    dialog_ready()
    command("1")
    wait_for("Go to line confirms without leaving its dialog open", redrawn(lambda: not any("Go to line" in line for line in screen())
        and any("Ln 1, Col 1" in line for line in panel_lines())))
    leader(b"f")
    wait_for("Ctrl+X F inside the panel gives the keys back, draft kept", lambda: focus_state().get("text") == "draft words")
    assert notes.read_text() == "Xfirst line\nsecond line\n", "Typing beside the panel reached the file"
    for _ in "draft words": os.write(master, b"\x7f"); pump(0.03)
    prompt_ready()
    leader(b"f")
    wait_for("Back in the panel", redrawn(lambda: not any("click to use" in line for line in panel_lines())))
    os.write(master, b"\x17")
    wait_for("Ctrl+W closes the saved file back to the tree", redrawn(lambda: not any("Ln 1" in line for line in panel_lines()) and any(" FILES " in line for line in panel_lines())))
    os.write(master, b"\t")
    wait_for("Tab shows the Changes tab", redrawn(lambda: any("Changes view coming" in line for line in panel_lines()) or any("CHANGES" in line.upper() and "FILES" not in line for line in panel_lines())))
    os.write(master, b"\t")
    wait_for("Tab returns to Files", redrawn(lambda: any(" FILES " in line for line in panel_lines())))
    os.write(master, b"\x1b")
    wait_for("Esc cleared the search", redrawn(lambda: any(" FILES " in line for line in panel_lines()) and not any("match" in line for line in panel_lines())))
    check_file_links(notes)
    check_files_organise(root / "project", False)
    check_files_click_focus(root / "project")
    check_files_dock_editor()
    check_dock_pair()
    os.write(master, b"\x17")
    wait_for("Files closed", redrawn(lambda: not any("FILES" in line for line in screen())))
    prompt_ready()
    command("/council")
    wait_for("Council screen opened", lambda: any("COUNCIL" in line.upper() and "MEMBERS" in line.upper() for line in screen()) or any("MEMBERS" in line for line in screen()))
    os.write(master, b"\x1b")
    wait_for("Council screen closed", redrawn(lambda: not any("MEMBERS" in line for line in screen())))
    prompt_ready()
    command("/mission")
    wait_for("Mission control opened", lambda: any("AGENTS" in line for line in screen()))
    os.write(master, b"f")
    wait_for("f in Mission control opens the Files panel", redrawn(lambda: any("FILES" in line for line in panel_lines()) and any("notes.txt" in line for line in panel_lines())))
    os.write(master, b"\x17")
    wait_for("Files from Mission control closed", redrawn(lambda: not any("FILES" in line for line in screen())))
    check_services_here()
    # Last, so its repository and many repaints leave the earlier steps' timing as it was.
    check_changes(notes)
    check_resume_toggle()
    check_one_screen()
    prompt_ready()
    trace = [json.loads(line) for line in (root / "trace.jsonl").read_text().splitlines()[trace_start:]]
    # /btw now invokes the council in separate sessions. Main must remain idle throughout.
    requests = [item for item in trace if item.get("event") == "request" and item.get("tools")]
    assert all(item.get("sessionID") and item["sessionID"] != session for item in requests), ("Opening the screens submitted a chat", requests)
    # After that check: setting a goal wakes the idle main, the one chat turn of this run.
    check_goal()


def check_services_here():
    # A server of this project on the machine the UI runs on (no ssh here): o opens its page in this
    # machine's browser, as the review gallery does; the open stand-in records the address instead.
    copied = root / "copied.jsonl"
    browser = sys.platform == "darwin" or bool(env.get("DISPLAY") or env.get("WAYLAND_DISPLAY"))
    server = subprocess.Popen([sys.executable, "-I", "-u", "-m", "http.server", "0", "--bind", "127.0.0.1"], cwd=root / "project",
                              stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    try:
        port = int(re.search(r"port (\d+)", server.stdout.readline())[1])
        prompt_ready()
        command("/services")
        wait_for("/services lists this project's own server", redrawn(lambda: any(" SERVICES · " in line for line in screen())
            and any(re.search(rf"[│|] [ ▸>]{port}\b", line) for line in screen())), 15)
        # The review gallery's own server may be listed first: ↓ selects this one.
        for _ in range(4):
            if any(re.search(rf"[│|] [▸>]{port}\b", line) for line in screen()):
                break
            os.write(master, b"\x1b[B")
            pump(0.3)
        wait_for("↓ selects it", redrawn(lambda: any(re.search(rf"[│|] [▸>]{port}\b", line) for line in screen())), 5)
        if browser:
            wait_for("Where the service runs, its keys offer o to open it in the browser", redrawn(lambda: any("open in browser" in line for line in screen())), 10)
            os.write(master, b"o")
            opened = lambda: [item["args"] for item in map(json.loads, copied.read_text().splitlines()) if item["tool"] in ["open", "xdg-open"]] if copied.exists() else []
            wait_for("o opens its page in this machine's browser", redrawn(lambda: [f"http://localhost:{port}"] in opened()
                and any(f"Opened http://localhost:{port} in your browser" in line for line in screen())), 10)
        else:
            assert not any("open in browser" in line or "open on your Mac" in line for line in screen()), "Without a browser here the keys offer no o"
            steps.append("Without a browser here the keys offer no o")
        os.write(master, b"\x1b")
        wait_for("Esc closes /services", redrawn(lambda: not any(" SERVICES · " in line for line in screen())), 10)
    finally:
        server.terminate()
        server.wait(5)


def check_file_links(notes):
    # Ctrl+D on a file makes a download link and Ctrl+U a manager page for its folder, each shown in
    # the link panel with the ways to reach it; c copies the link (to the local clipboard stand-in), and real
    # HTTP requests through them move the right bytes: a GET, the manager's listing, multipart POSTs
    # into its folder and a subfolder it makes, and a new folder. What the manager changes shows in
    # the tree at once, its uploads in one note.
    import urllib.request
    for letter in "notes": os.write(master, letter.encode()); pump(0.04)
    wait_for("Quick search selects notes.txt for a link", lambda: any("search notes" in line for line in panel_lines()))
    os.write(master, b"\x04")
    wait_for("Ctrl+D shows the download link's panel", lambda: any("Download notes.txt" in line for line in screen())
        and any("c  copy the link" in line for line in screen()) and any("o  open it in this machine's browser" in line for line in screen())
        and any("x  revoke the link now" in line for line in screen()) and any(re.search(r"http://localhost:\d+/get/[A-Za-z0-9_-]{32}/notes\.txt", line) for line in screen()))
    save_screen("file-link-download")
    url = next(match[0] for line in screen() if (match := re.search(r"http://localhost:\d+/get/[A-Za-z0-9_-]{32}/notes\.txt", line)))
    copied = root / "copied.jsonl"
    before = len(copied.read_text().splitlines()) if copied.exists() else 0
    os.write(master, b"c")
    clipboard = "pbcopy" if sys.platform == "darwin" else "wl-copy" if env.get("WAYLAND_DISPLAY") else "xclip"
    wait_for("c copies the link, and the panel says so", lambda: any(f"Copied the link with {clipboard}" in line for line in screen())
        and copied.exists() and any(item["tool"] == clipboard and item.get("input") == url for item in map(json.loads, copied.read_text().splitlines()[before:])))
    body = pumped_urlopen(url, timeout=10).read()
    assert body == notes.read_bytes(), (body, notes.read_bytes())
    steps.append("A real HTTP GET of the link fetched notes.txt's bytes")
    os.write(master, b"\x1b")
    wait_for("Esc closes the link panel, Files keeps the keys", redrawn(lambda: not any("Download notes.txt" in line for line in screen()) and any(" FILES " in line for line in panel_lines())
        and not any("click to use" in line for line in panel_lines())))
    os.write(master, b"\x15")
    wait_for("Ctrl+U on a file shows its folder's manager page", lambda: any("Manage the project folder in a browser" in line for line in screen())
        and any(re.search(r"http://localhost:\d+/m/[A-Za-z0-9_-]{32}/", line) for line in screen()))
    opened = lambda: [item for item in map(json.loads, copied.read_text().splitlines()) if item["tool"] in ["open", "xdg-open"]] if copied.exists() else []
    wait_for("and opens it in this machine's browser at once, saying what the page does", lambda: any("Opened the file manager for the project folder" in line for line in screen())
        and any(re.fullmatch(r"http://localhost:\d+/m/[A-Za-z0-9_-]{32}/", " ".join(item["args"])) for item in opened()))
    save_screen("file-link-manage")
    page = next(match[0] for line in screen() if (match := re.search(r"http://localhost:\d+/m/[A-Za-z0-9_-]{32}/", line)))
    html = pumped_urlopen(page, timeout=10).read()
    assert b"multipart/form-data" in html and b"webkitdirectory" in html, "The manager page uploads files and folders"
    listing = json.loads(pumped_urlopen(urllib.request.Request(page + "entries", headers={"Accept": "application/json"}), timeout=10).read())
    assert "notes.txt" in [item["name"] for item in listing["entries"]], listing
    steps.append("The manager link's page and its listing of the project folder answer over HTTP")
    assert b"const limit = 1073741824" in html
    os.write(master, b"l")
    wait_for("L opens the Files upload limit setting", lambda: any("upload limit per file on this machine" in line for line in screen()))
    os.write(master, b"\x15")
    for letter in "2048":
        os.write(master, letter.encode())
        pump(0.06)
    os.write(master, b"\r")
    wait_for("The link shows the saved upload limit", lambda: any("Upload limit saved at 2048 MB" in line for line in screen()))
    assert b"const limit = 2147483648" in pumped_urlopen(page, timeout=10).read(), "The existing link uses the new setting"
    boundary = "----nurel-pty-boundary"
    form = b"".join([f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{name}"\r\nContent-Type: application/octet-stream\r\n\r\n'.encode() + data + b"\r\n"
                     for name, data in [("pty-upload.bin", bytes(range(256)) * 64), ("notes.txt", b"uploaded notes\n")]]) + f"--{boundary}--\r\n".encode()
    reply = json.loads(pumped_urlopen(urllib.request.Request(page + "upload", data=form, method="POST", headers={"Content-Type": f"multipart/form-data; boundary={boundary}", "Accept": "application/json"}), timeout=20).read())
    assert [(item["name"], item["as"]) for item in reply["saved"]] == [("pty-upload.bin", "pty-upload.bin"), ("notes.txt", "notes-2.txt")], reply
    assert (root / "project" / "pty-upload.bin").read_bytes() == bytes(range(256)) * 64
    assert (root / "project" / "notes-2.txt").read_bytes() == b"uploaded notes\n"
    assert notes.read_text() == "Xfirst line\nsecond line\n", "An upload overwrote notes.txt"
    steps.append("A real multipart POST through the manager link saved both files, notes.txt under a free name")
    os.write(master, b"\x1b")
    wait_for("The uploads are noted together and found by the search in Files", redrawn(lambda: not any("Manage the project folder" in line for line in screen())
        and any("Uploaded 2 files (" in line and "into the project folder, 1 renamed" in line for line in screen())
        and any("notes-2.txt" in line and "search" not in line for line in panel_lines())))
    os.write(master, b"\x1b")
    wait_for("Esc clears the search; the tree lists both uploads", redrawn(lambda: not any("search notes" in line for line in panel_lines())
        and any("pty-upload.bin" in line for line in panel_lines()) and any("notes-2.txt" in line for line in panel_lines())))
    # A dropped folder's file goes up into its subfolder, made below the page's folder; a new folder
    # is made as the page makes one. The tree lists both without a refresh.
    nested = f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="one.txt"\r\nContent-Type: text/plain\r\n\r\none\r\n--{boundary}--\r\n'.encode()
    reply = json.loads(pumped_urlopen(urllib.request.Request(page + "upload?dir=pty-album%2Fsub", data=nested, method="POST", headers={"Content-Type": f"multipart/form-data; boundary={boundary}", "Accept": "application/json"}), timeout=20).read())
    assert [item["as"] for item in reply["saved"]] == ["one.txt"], reply
    assert (root / "project" / "pty-album" / "sub" / "one.txt").read_text() == "one"
    made = json.loads(pumped_urlopen(urllib.request.Request(page + "op", data=json.dumps({"op": "mkdir", "path": "pty-made"}).encode(), method="POST",
        headers={"Content-Type": "application/json", "Accept": "application/json"}), timeout=20).read())
    assert made == {"status": "ok", "path": "pty-made"}, made
    assert (root / "project" / "pty-made").is_dir()
    wait_for("The manager's new folders show in the tree at once", redrawn(lambda: any("pty-album/" in line for line in panel_lines()) and any("pty-made/" in line for line in panel_lines())))
    steps.append("A folder upload and a new folder through the manager link landed and showed in the tree")
    for letter in "pty-album": os.write(master, letter.encode()); pump(0.04)
    wait_for("Search selects the uploaded folder", lambda: any("search pty-album" in line for line in panel_lines()))
    os.write(master, b"\x07")
    wait_for("Ctrl+G opens the project manager at the selected folder", lambda: any("#pty-album" in line for line in screen()) and any("Manage the project folder" in line for line in screen()))
    os.write(master, b"\x1b")
    wait_for("Esc closes the project manager link", redrawn(lambda: any("search pty-album" in line for line in panel_lines()) and not any("Manage the project folder" in line for line in screen())))
    os.write(master, b"\x1b[1;5H")
    wait_for("Ctrl+Home returns to the root", redrawn(lambda: any("type to search" in line for line in panel_lines())))
    (root / "project" / "pty-upload.bin").unlink()
    (root / "project" / "notes-2.txt").unlink()
    shutil.rmtree(root / "project" / "pty-album")
    (root / "project" / "pty-made").rmdir()
    os.write(master, b"\x12")
    wait_for("Ctrl+R lists the project without the uploads", redrawn(lambda: not any("pty-upload.bin" in line for line in panel_lines()) and not any("pty-made/" in line for line in panel_lines())))


def check_files_organise(project, remote):
    # The tree organises files from the keyboard, on this machine or on the server alike: Ctrl+F
    # makes a folder, Ctrl+E moves a file into it (its path edited in the prompt), Ctrl+K deletes it
    # after the one-line question into .nurel/trash, Ctrl+Z restores it, and Ctrl+A marks two files
    # that Ctrl+E then moves into the folder together and Ctrl+Z moves back. The search line names
    # the keys, and the tree follows each item to where it went.
    where = "on the server" if remote else "on disk"
    for name, text in [("move-me.txt", "move me\n"), ("mark-a.txt", "a\n"), ("mark-b.txt", "b\n")]:
        (project / name).write_text(text)
    os.write(master, b"\x12")
    wait_for("The tree lists the files to organise", redrawn(lambda: any("move-me.txt" in line for line in panel_lines()) and any("mark-b.txt" in line for line in panel_lines())))
    assert any("^f folder" in line and "^k delete" in line and "^z undo" in line for line in panel_lines()), "The search line names the organising keys"
    for letter in "move-me": os.write(master, letter.encode()); pump(0.04)
    wait_for("Quick search finds move-me.txt", lambda: any("search move-me" in line for line in panel_lines()))
    os.write(master, b"\x1b")
    wait_for("Esc shows it selected in the tree", redrawn(lambda: not any("search move-me" in line for line in panel_lines())))
    os.write(master, b"\x06")
    wait_for("Ctrl+F asks for the new folder's name", redrawn(lambda: any("New folder in the project folder" in line for line in screen())))
    dialog_ready()
    command("pty-folder")
    wait_for(f"Ctrl+F made the folder {where}", lambda: (project / "pty-folder").is_dir(), 10)
    wait_for("The tree selects the new folder", redrawn(lambda: any("Made pty-folder/" in line for line in screen()) and any("pty-folder/" in line for line in panel_lines())), 10)
    for letter in "move-me": os.write(master, letter.encode()); pump(0.04)
    wait_for("Quick search finds move-me.txt again", lambda: any("search move-me" in line for line in panel_lines()))
    os.write(master, b"\x1b")
    wait_for("And selects it in the tree", redrawn(lambda: not any("search move-me" in line for line in panel_lines())))
    os.write(master, b"\x05")
    wait_for("Ctrl+E asks where to, its path filled in", redrawn(lambda: any("Rename or move move-me.txt" in line for line in screen())))
    dialog_ready()
    for _ in range(len("move-me.txt") + 4): os.write(master, b"\x7f"); pump(0.02)
    command("pty-folder/moved.txt")
    moved = project / "pty-folder" / "moved.txt"
    wait_for(f"Ctrl+E moved the file into the folder {where}", lambda: moved.exists() and not (project / "move-me.txt").exists(), 10)
    wait_for("The tree follows it into the folder", redrawn(lambda: any("Moved move-me.txt to pty-folder/moved.txt" in line for line in screen()) and any("moved.txt" in line for line in panel_lines())), 10)
    save_screen("files-organise-moved" + ("-remote" if remote else ""))
    os.write(master, b"\x0b")
    wait_for("Ctrl+K asks before deleting, on one line", redrawn(lambda: any("Delete pty-folder/moved.txt?" in line for line in panel_lines())))
    save_screen("files-organise-delete" + ("-remote" if remote else ""))
    os.write(master, b"y")
    wait_for(f"y deleted it into the trash {where}", lambda: not moved.exists() and any(project.glob(".nurel/trash/*/pty-folder/moved.txt")), 10)
    wait_for("The delete is noted with its undo", redrawn(lambda: any("Moved pty-folder/moved.txt to the trash" in line for line in screen()) and not any("Delete pty-folder" in line for line in panel_lines())), 10)
    os.write(master, b"\x1a")
    wait_for(f"Ctrl+Z restored it {where}", lambda: moved.exists() and moved.read_text() == "move me\n", 10)
    wait_for("The restore is noted", redrawn(lambda: any("Undid deleting pty-folder/moved.txt" in line for line in screen())), 10)
    for letter in "mark-": os.write(master, letter.encode()); pump(0.04)
    wait_for("Quick search lists the two files to mark", lambda: any("search mark-" in line for line in panel_lines()) and any("mark-b.txt" in line for line in panel_lines()))
    os.write(master, b"\x01"); pump(0.1)
    os.write(master, b"\x01")
    wait_for("Ctrl+A marked both", redrawn(lambda: any("2 marked" in line for line in panel_lines())))
    if not remote:
        import io, zipfile
        os.write(master, b"\x04")
        address = r"http://localhost:\d+/get/[A-Za-z0-9_-]{32}/selection\.zip"
        wait_for("Ctrl+D offers a ZIP of the marks", lambda: any(re.search(address, line) for line in screen()))
        url = next(match[0] for line in screen() if (match := re.search(address, line)))
        with zipfile.ZipFile(io.BytesIO(pumped_urlopen(url, timeout=10).read())) as archive:
            assert sorted(archive.namelist()) == ["mark-a.txt", "mark-b.txt"]
            assert archive.read("mark-b.txt") == b"b\n"
        os.write(master, b"\x1b")
        wait_for("Closing the ZIP keeps both marks", redrawn(lambda: any("2 marked" in line for line in panel_lines())))
    os.write(master, b"\x05")
    wait_for("Ctrl+E asks for the folder to move them into", redrawn(lambda: any("Move 2 marked into the folder" in line for line in screen())))
    dialog_ready()
    assert focus_state().get("text") == "", "The move destination must follow the marks, even if Ctrl+A advanced to another folder"
    command("pty-folder")
    wait_for(f"Both moved into the folder {where}", lambda: (project / "pty-folder" / "mark-a.txt").exists() and (project / "pty-folder" / "mark-b.txt").exists(), 10)
    wait_for("The move is noted", redrawn(lambda: any("Moved 2 items into pty-folder/" in line for line in screen())), 10)
    os.write(master, b"\x1a")
    wait_for(f"Ctrl+Z moved both back {where}", lambda: (project / "mark-a.txt").exists() and (project / "mark-b.txt").exists() and not (project / "pty-folder" / "mark-a.txt").exists(), 10)
    steps.append(f"Ctrl+F, Ctrl+E, Ctrl+K with y, Ctrl+Z and Ctrl+A organised files {where}")
    os.write(master, b"\x1b")
    wait_for("Esc cleared the search", redrawn(lambda: not any("search mark-" in line for line in panel_lines())))
    shutil.rmtree(project / "pty-folder")
    shutil.rmtree(project / ".nurel" / "trash")
    (project / "mark-a.txt").unlink()
    (project / "mark-b.txt").unlink()
    os.write(master, b"\x12")
    wait_for("Ctrl+R lists the project as it was", redrawn(lambda: not any("pty-folder/" in line for line in panel_lines()) and not any("mark-a.txt" in line for line in panel_lines())))


def check_files_click_focus(project):
    # A click on a row of the docked Files panel gives it the keys while the chat holds them. The
    # row's click keeps its release from the panel, which once left every Ctrl key to the chat
    # prompt (Ctrl+U cleared its line) and none to the panel. live-window.txt is selected first, so
    # the click selects click-me.txt rather than opening it.
    (project / "click-me.txt").write_text("click me\n")
    os.write(master, b"\x12")
    wait_for("Ctrl+R lists click-me.txt", redrawn(lambda: any("click-me.txt" in line for line in panel_lines())))
    for letter in "live-window": os.write(master, letter.encode()); pump(0.04)
    wait_for("Quick search finds live-window.txt", lambda: any("search live-window" in line for line in panel_lines()))
    os.write(master, b"\x1b")
    wait_for("Esc selects live-window.txt in the tree", redrawn(lambda: not any("search live-window" in line for line in panel_lines())))
    os.write(master, b"\x1b")
    wait_for("Esc hands the keys to the chat, Files stays docked", redrawn(lambda: any("click to use" in line for line in panel_lines()) and any("click-me.txt" in line for line in panel_lines())))
    prompt_ready()
    for letter in "click draft": os.write(master, letter.encode()); pump(0.04)
    wait_for("The chat takes a draft beside the panel", lambda: focus_state().get("text") == "click draft")
    left = columns - columns // 2
    click_settled("click-me.txt row", lambda lines: next((row, line.index("click-me.txt", left)) for row, line in enumerate(lines) if "click-me.txt" in line[left:]))
    wait_for("A click on the row moves the keys into Files, the row selected", redrawn(lambda: not any("click to use" in line for line in panel_lines()) and not any("Ln 1" in line for line in panel_lines())))
    os.write(master, b"\x0e")
    wait_for("Ctrl+N after the click asks for a new file's name", redrawn(lambda: any("New file in the project folder" in line for line in screen())))
    dialog_ready()
    os.write(master, b"\x1b")
    wait_for("Esc closes the name prompt, Files keeps the keys", redrawn(lambda: not any("New file in" in line for line in screen()) and not any("click to use" in line for line in panel_lines())))
    # A terminal speaking the kitty keyboard protocol sends Esc as CSI 27 u, so Esc and the key typed
    # right after it can arrive in one read, as here, and the runtime's parser hands both on at once
    # (a plain ESC and x in one read would be Alt+X). Esc gives the chat the keys while it is
    # handled, so the x is the chat's, never the Files search's.
    os.write(master, b"\x1b[27ux")
    wait_for("A key in the same read as Esc goes to the chat, not the Files search", redrawn(lambda: any("click to use" in line for line in panel_lines())
        and not any("search x" in line for line in panel_lines())))
    wait_for("and ends the chat's draft", lambda: focus_state().get("text") == "click draftx")
    os.write(master, b"\x7f")
    wait_for("Backspace takes it out of the draft", lambda: focus_state().get("text") == "click draft")
    leader(b"f")
    wait_for("Ctrl+X F gives Files the keys again", redrawn(lambda: not any("click to use" in line for line in panel_lines())))
    # With the mouse moving, a motion report can reach the terminal's same read as the Esc; the
    # runtime's parser alone would take the pair for one unknown Alt sequence and lose the Esc.
    os.write(master, b"\x1b\x1b[<35;30;12M")
    wait_for("Esc gives the keys back to the chat even with a mouse motion report right behind it", redrawn(lambda: any("click to use" in line for line in panel_lines())))
    wait_for("and its draft is untouched by Ctrl+N", lambda: focus_state().get("text") == "click draft")
    for _ in "click draft": os.write(master, b"\x7f"); pump(0.03)
    prompt_ready()
    leader(b"f")
    wait_for("Ctrl+X F moves the keys back into Files", redrawn(lambda: not any("click to use" in line for line in panel_lines())))
    for letter in "click-me": os.write(master, letter.encode()); pump(0.04)
    wait_for("The row to reference is selected", lambda: any("search click-me" in line for line in panel_lines()))
    os.write(master, b"\x14")
    wait_for("Ctrl+T adds the selected path without sending", lambda: focus_state().get("text", "").strip() == "`./click-me.txt`")
    for letter in "review": os.write(master, letter.encode()); pump(0.04)
    before = focus_state()["text"]
    leader(b"f")
    wait_for("Files refocuses for a drag", redrawn(lambda: any("search click-me" in line for line in panel_lines())))
    settled_frame()
    y, x = next((row, line.index("click-me.txt", left)) for row, line in enumerate(screen()) if "click-me.txt" in line[left:])
    for button, column, suffix in [(0, x, "M"), (32, x + 3, "M"), (32, 18, "M"), (0, 18, "m")]:
        os.write(master, f"\x1b[<{button};{column + 1};{y + 1}{suffix}".encode())
        for _ in range(3): pump(0.04)
    wait_for("Dragging the row into chat preserves the draft and adds one reference", lambda: focus_state().get("text", "").strip() == before + " `./click-me.txt`")
    assert not focus_state()["open"], "The file drop opened the underlying message's actions"
    for _ in focus_state()["text"]: os.write(master, b"\x7f"); pump(0.02)
    prompt_ready()
    leader(b"f")
    os.write(master, b"\x1b[1;5H")
    wait_for("Ctrl+Home clears search and returns to the project tree", redrawn(lambda: any("type to search" in line for line in panel_lines())))
    (project / "click-me.txt").unlink()
    os.write(master, b"\x12")
    wait_for("Ctrl+R lists the project without click-me.txt", redrawn(lambda: not any("click-me.txt" in line for line in panel_lines())))
    steps.append("A click on a Files row while the chat held the keys gave Files the keys: Ctrl+N asked for a new file and the chat draft stayed")


def files_tabs():
    # Where the Files panel's tab row is: (row, column of "Files"), or None while it is hidden.
    return next(((row, line.index("Files  Changes")) for row, line in enumerate(screen()) if "Files  Changes" in line), None)


def colors_of(offset, words):
    # The foreground color each word was drawn in since `offset`, read from the raw frames:
    # runtimes emit truecolor or a 256-color index, and the screen helper keeps neither.
    source = output[offset:].decode("utf8", errors="replace")
    chars, fg = [], None
    for token in re.findall(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b.|[^\x1b]", source):
        if token.startswith("\x1b[") and token.endswith("m"):
            values = [int(value or "0") for value in token[2:-1].split(";") if value.isdigit() or value == ""]
            index = 0
            while index < len(values):
                if values[index] in (38, 48) and index + 4 < len(values) and values[index + 1] == 2:
                    if values[index] == 38:
                        fg = tuple(values[index + 2:index + 5])
                    index += 5
                    continue
                if values[index] in (38, 48) and index + 2 < len(values) and values[index + 1] == 5:
                    if values[index] == 38:
                        fg = ("indexed", values[index + 2])
                    index += 3
                    continue
                if values[index] in (0, 39): fg = None
                index += 1
        elif not token.startswith("\x1b") and token >= " ":
            chars.append((token, fg))
    text = "".join(char for char, _ in chars)
    return {word: chars[text.rindex(word)][1] if word in text else None for word in words}


def check_files_dock_editor():
    # The Files panel docks as the terminal does: Ctrl+X and an arrow snaps it below or beside the
    # chat, which reflows into the rest; ] makes it bigger; q hides it with its open file kept, and
    # Ctrl+X F brings it back as it was. With the terminal docked on its side too they share the
    # strip. Its editor colors code in the theme's syntax colors, finds and replaces (undone at
    # once), wraps on Alt+Z, and opens and scrolls a 50,000-line file quickly.
    project = root / "project"
    sample = project / "sample.js"
    big = project / "big.js"
    sample.write_text('const greeting = "hello needle" // say hi\nfunction shout(name) {\n  return greeting + name + "needle"\n}\n')
    big.write_text("".join(f"const v{index} = f({index}) // n\n" for index in range(50000)))
    listed = lambda name: any(line.strip(" │|").lstrip().startswith(name) for line in panel_lines() if "search" not in line)
    os.write(master, b"\x12")
    wait_for("Ctrl+R lists the new files", redrawn(lambda: listed("sample.js") and listed("big.js")))
    offset = len(output)
    for letter in "sample.js": os.write(master, letter.encode()); pump(0.04)
    wait_for("Quick search finds sample.js", lambda: any("search sample.js" in line for line in panel_lines()) and listed("sample.js"))
    os.write(master, b"\r")
    wait_for("The editor opens sample.js", redrawn(lambda: any("Ln 1, Col 1" in line for line in panel_lines()) and any("say hi" in line for line in panel_lines())), 10)
    # The cursor stands on the first line's first letter, so the keyword is read on the second line.
    found = colors_of(offset, ["function", "greeting", '"hello', "// say"])
    print(f"Syntax colors: {found}", flush=True)
    assert found["function"] and found['"hello'] and found["// say"], found
    assert len({found["function"], found['"hello'], found["// say"]}) == 3, f"keywords, strings and comments draw in their own colors: {found}"
    steps.append("Keywords, strings and comments draw in the theme's syntax colors")
    os.write(master, b"\x06")
    for letter in "needle": os.write(master, letter.encode()); pump(0.03)
    wait_for("Ctrl+F finds as it is typed", redrawn(lambda: any("find" in line and "needle" in line and "1/2" in line for line in panel_lines())))
    os.write(master, b"\r")
    wait_for("Enter goes to the next match", redrawn(lambda: any("2/2" in line for line in panel_lines())))
    os.write(master, b"\t")
    for letter in "pin": os.write(master, letter.encode()); pump(0.03)
    os.write(master, b"\x01")
    wait_for("Ctrl+A in the replace field replaces every match", redrawn(lambda: any("Replaced 2 matches" in line for line in screen())
        and any('"hello pin"' in line for line in panel_lines()) and any("unsaved changes" in line for line in panel_lines())))
    os.write(master, b"\x1a")
    wait_for("Ctrl+Z undoes the replacement as one step", redrawn(lambda: any('"hello needle"' in line for line in panel_lines()) and not any("unsaved changes" in line for line in panel_lines())))
    os.write(master, b"\x1b")
    wait_for("Esc closes the search bar", redrawn(lambda: not any("find needle" in line for line in panel_lines())))
    os.write(master, b"\x1bz")
    wait_for("Alt+Z turns soft wrap on", redrawn(lambda: any("Ln " in line and " wrap" in line and "no wrap" not in line for line in panel_lines())))
    os.write(master, b"\x1bz")
    wait_for("Alt+Z turns it off", redrawn(lambda: any("Ln " in line and "no wrap" in line for line in panel_lines())))
    # Docking, from the keys alone.
    beside = files_tabs()
    leader(b"\x1b[B")
    wait_for("Ctrl+X Down docks Files below the chat, which reflows above it", redrawn(lambda: (files_tabs() or (0, 0))[0] > rows // 2 and (files_tabs() or (0, 9))[1] <= 2
        and any("PTY-STRESS-MARKER" in line for line in screen()[:rows // 2])))
    below = files_tabs()[0]
    save_screen("files-below")
    leader(b"]")
    wait_for("Ctrl+X ] makes it bigger", redrawn(lambda: files_tabs() and files_tabs()[0] <= below - 3))
    bigger = files_tabs()[0]
    leader(b"q")
    wait_for("Ctrl+X Q hides it and the chat takes the room", redrawn(lambda: files_tabs() is None and any("PTY-STRESS-MARKER" in line for line in screen())))
    leader(b"f")
    wait_for("Ctrl+X F brings it back at its side and size, the file still open", redrawn(lambda: files_tabs() and files_tabs()[0] == bigger and any("sample.js" in line for line in screen()[bigger:])
        and any("Ln " in line for line in screen()[bigger:])))
    leader(b"[")
    leader(b"\x1b[D")
    wait_for("Ctrl+X Left docks it left of the chat, which reflows to its right", redrawn(lambda: files_tabs() and files_tabs()[0] <= 1 and files_tabs()[1] <= 2
        and any(line.find("PTY-STRESS-MARKER") > columns // 3 for line in screen())))
    save_screen("files-left")
    leader(b"\x1b[C")
    wait_for("Ctrl+X Right docks it on the right again, as wide as before", redrawn(lambda: files_tabs() and abs(files_tabs()[1] - beside[1]) <= 1))
    # The terminal docked on the same side shares the strip: Files above, the terminal below.
    leader(b"j")
    wait_for("The terminal on the same side shares the strip below Files, the chat beside both", redrawn(lambda: files_tabs() is not None
        and any("TERMINAL" in line for line in panel_lines()[rows // 3:]) and files_tabs()[0] < next(row for row, line in enumerate(screen()) if "TERMINAL" in line)
        and any("PTY-STRESS-MARKER" in line[:columns // 2] for line in screen())), 15)
    save_screen("files-terminal-stacked")
    leader(b"q")
    wait_for("Ctrl+X Q hides the terminal; Files takes the strip again", redrawn(lambda: not any("TERMINAL" in line for line in screen()) and files_tabs() is not None))
    save_screen("files-after-terminal")
    leader(b"f")
    wait_for("Ctrl+X F gives Files the keys", redrawn(lambda: files_tabs() is not None and not any("click to use" in line for line in panel_lines())))
    os.write(master, b"\x17")
    wait_for("Ctrl+W closes sample.js", redrawn(lambda: not any("Ln 1" in line for line in panel_lines()) and any(" FILES " in line for line in panel_lines())))
    # A lone Esc and the next letter read together are Alt and the letter: Esc only clears a search shown.
    if any("search sample.js" in line for line in panel_lines()):
        os.write(master, b"\x1b")
        wait_for("Esc clears the search", redrawn(lambda: not any("search sample.js" in line for line in panel_lines())))
    # A 50,000-line file opens and scrolls quickly: only the rows on screen are drawn.
    for letter in "big.js": os.write(master, letter.encode()); pump(0.03)
    wait_for("Quick search finds big.js", lambda: any("search big.js" in line for line in panel_lines()) and listed("big.js"))
    def timed(label, keys, check, timeout=15):
        offset, started = len(output), time.monotonic()
        last = started
        os.write(master, keys)
        while time.monotonic() - started < timeout:
            before = len(output)
            pump(0.01)
            if len(output) != before: last = time.monotonic()
            elif len(output) > offset and time.monotonic() - last > 0.25:
                if check(): break
                last = time.monotonic()
        assert check(), f"{label} did not happen"
        steps.append(label)
        print(f"{label} ({last - started:.3f} s)", flush=True)
        return last - started
    opened = timed("The 50,000-line file opens", b"\r", lambda: any("50001 lines" in line for line in panel_lines()))
    ended = timed("Ctrl+End goes to its last line", b"\x1b[1;5F", lambda: any("Ln 50001" in line for line in panel_lines()) and any("v49999" in line for line in panel_lines()))
    paged = timed("Ten pages up", b"\x1b[5~" * 10, lambda: any(re.search(r"Ln 49[0-9]{3},", line) for line in panel_lines()))
    homed = timed("Ctrl+Home goes back to the top", b"\x1b[1;5H", lambda: any("Ln 1, Col 1" in line for line in panel_lines()) and any("v0 = f(0)" in line for line in panel_lines()))
    timings["big-file"] = {"open": round(opened, 3), "end": round(ended, 3), "pages": round(paged, 3), "home": round(homed, 3)}
    print(f"50,000-line file: opened in {opened:.2f} s, Ctrl+End {ended:.2f} s, ten pages {paged:.2f} s, Ctrl+Home {homed:.2f} s (end to end through the PTY)", flush=True)
    assert opened < 5 and ended < 1.5 and paged < 1.5 and homed < 1.5, timings["big-file"]
    os.write(master, b"\x17")
    wait_for("Ctrl+W closes big.js", redrawn(lambda: any(" FILES " in line for line in panel_lines())))
    sample.unlink()
    big.unlink()


def check_dock_pair():
    # The terminal and the Files panel open together in either order, at a normal size and at a tmux
    # pane's: the one opened second joins after the first, which does not move, with a divider between
    # them that a drag or Ctrl+X , . moves; Ctrl+X E swaps them. Too narrow for a strip of both, they
    # share it as tabs: a row names both, and a click or the other's key shows the other. Neither ever
    # hides the other. It starts and ends with the Files panel holding the keys, the terminal hidden.
    height, width = rows, columns
    def drawn(condition):
        def check():
            exact_frame(height, width)
            return condition()
        return check
    def mouse(button, column, row, release=False):
        os.write(master, f"\x1b[<{button};{column + 1};{row + 1}{'m' if release else 'M'}".encode())
        for _ in range(3): pump(0.03)
    terminal_row = lambda: (dock_top(screen()) or (None,))[0]
    files_row = lambda: (files_tabs() or (None,))[0]
    both = lambda: files_tabs() is not None and dock_top(screen()) is not None
    tab_row = lambda lines: next((row for row, line in enumerate(lines) if re.search(r"Files\s*[│|]\s*Terminal", line)), None)
    leader(b"q")
    wait_for("Ctrl+X Q hides the Files panel", drawn(lambda: files_tabs() is None and dock_top(screen()) is None))
    for height, width in [(40, 140), (30, 100)]:
        resize(height, width)
        size = f"At {width}x{height}"
        leader(b"j")
        wait_for(f"{size} Ctrl+X J docks the terminal alone", drawn(lambda: dock_top(screen()) is not None and files_tabs() is None), 15)
        assert (rows, columns) == (height, width), "Dock coordinates must be read at the requested PTY size"
        first = dock_top(screen())
        assert screen()[first[0]][-1] in "╮╗+", "The terminal's right border is clipped"
        save_screen(f"dock-pair-terminal-alone-{width}")
        leader(b"f")
        wait_for(f"{size} Ctrl+X F in the terminal opens Files below it, the terminal where it was", drawn(lambda: both() and dock_top(screen()) == first and files_row() > first[0]), 15)
        assert screen()[first[0]][-1] in "╮╗+", "The joined terminal's right border is clipped"
        assert screen()[files_row() + 1][-1] in "╮╗+", "The joined Files frame's right border is clipped"
        assert all(glyph in "─-" for glyph in screen()[files_row() - 1][first[1] + 2:columns - 2].strip()), "No divider line between the terminal and Files"
        save_screen(f"dock-pair-terminal-first-{width}")
        upper = files_row()
        leader(b".")
        wait_for(f"{size} Ctrl+X . moves the divider down", drawn(lambda: both() and files_row() >= upper + 2 and dock_top(screen()) == first))
        leader(b",")
        wait_for(f"{size} Ctrl+X , moves it back", drawn(lambda: both() and files_row() == upper))
        if width == 140:
            drawn(lambda: True)()
            settle()
            row = files_row() - 1
            mouse(0, columns - 20, row)
            for _ in range(4): pump(0.05)
            for step in [2, 4, 6]: mouse(32, columns - 20, row + step)
            mouse(0, columns - 20, row + 6, release=True)
            wait_for("Dragging the divider down moves it", drawn(lambda: both() and files_row() >= upper + 4 and dock_top(screen()) == first), 10)
            leader(b",")
            leader(b",")
            wait_for("Ctrl+X , twice moves it back up", drawn(lambda: both() and files_row() <= upper + 2))
            upper = files_row()
        leader(b"e")
        wait_for(f"{size} Ctrl+X E swaps them, Files above the terminal", drawn(lambda: both() and files_row() < terminal_row()))
        save_screen(f"dock-pair-swapped-{width}")
        leader(b"e")
        wait_for(f"{size} Ctrl+X E swaps them back", drawn(lambda: both() and dock_top(screen()) == first and files_row() == upper))
        leader(b"q")
        wait_for(f"{size} Ctrl+X Q hides Files, the terminal where it was", drawn(lambda: files_tabs() is None and dock_top(screen()) == first))
        leader(b"j")
        leader(b"q")
        wait_for(f"{size} the terminal hidden too", drawn(lambda: dock_top(screen()) is None and files_tabs() is None))
        leader(b"f")
        wait_for(f"{size} Ctrl+X F docks Files alone", drawn(lambda: files_tabs() is not None and dock_top(screen()) is None))
        assert (rows, columns) == (height, width), "Files coordinates must be read at the requested PTY size"
        alone = files_tabs()
        save_screen(f"dock-pair-files-alone-{width}")
        leader(b"j")
        wait_for(f"{size} Ctrl+X J in Files opens the terminal below it, Files where it was", drawn(lambda: both() and files_tabs() == alone and terminal_row() > alone[0]), 15)
        save_screen(f"dock-pair-files-first-{width}")
        leader(b"q")
        wait_for(f"{size} Ctrl+X Q hides the terminal, Files where it was", drawn(lambda: dock_top(screen()) is None and files_tabs() == alone))
        leader(b"f")
        leader(b"q")
        wait_for(f"{size} Files hidden too", drawn(lambda: dock_top(screen()) is None and files_tabs() is None))
    height, width = 30, 64
    resize(height, width)
    leader(b"f")
    wait_for("At 64x30 Files docks below the chat, too narrow beside it", drawn(lambda: files_tabs() is not None and files_row() > rows // 2))
    leader(b"j")
    wait_for("At 64x30 the terminal joins Files as a tab: a row names both, the terminal shows", drawn(lambda: tab_row(screen()) is not None and dock_top(screen()) is not None and files_tabs() is None), 15)
    assert "switch" in screen()[tab_row(screen())], "The tab row names no key to switch"
    save_screen("dock-pair-tabs")
    click_settled("The Files tab", lambda lines: (tab_row(lines), lines[tab_row(lines)].index("Files") + 1))
    wait_for("A click on the Files tab shows Files", drawn(lambda: tab_row(screen()) is not None and files_tabs() is not None and dock_top(screen()) is None))
    leader(b"j")
    wait_for("Ctrl+X J shows the terminal again", drawn(lambda: tab_row(screen()) is not None and dock_top(screen()) is not None and files_tabs() is None))
    leader(b"q")
    wait_for("Ctrl+X Q hides the terminal; Files takes the strip again", drawn(lambda: tab_row(screen()) is None and files_tabs() is not None and dock_top(screen()) is None))
    height, width = 40, 140
    resize(height, width)
    leader(b"f")
    wait_for("Ctrl+X F gives Files the keys again", drawn(lambda: files_tabs() is not None and not any("click to use" in line for line in panel_lines())))


def check_files_remote():
    # Attached from a machine without the project folder, the Files panel saves on the server
    # through its hidden session: the edit reaches the server's file once it reads back as saved,
    # a file changed there meanwhile asks before it is overwritten, Revert reads the server's
    # text, and a new file is created there. No message is stored and no turn starts.
    import sqlite3
    wait_for("Attached session rendered", lambda: b"PTY-STRESS-MARKER" in rendered(), STARTUP)
    notes = root / "project" / "notes.txt"
    database = DATABASE
    count = lambda query, *args: sqlite3.connect(database).execute(query, args).fetchone()[0]
    chat_messages = count("SELECT count(*) FROM message WHERE session_id=?", session)
    hidden_file = root / "project" / "deep" / "inner" / "hidden.md"
    hidden_file.parent.mkdir(parents=True, exist_ok=True)
    hidden_file.write_text("deep secret\n")
    prompt_ready()
    command("/files")
    wait_for("Files panel says files save on the server", redrawn(lambda: any("Saving on the server" in line for line in panel_lines()) and any("notes.txt" in line for line in panel_lines())), 15)
    save_screen("files-remote-docked")
    for letter in "notes": os.write(master, letter.encode()); pump(0.05)
    wait_for("Quick search finds the file", lambda: any("search notes" in line for line in panel_lines()))
    os.write(master, b"\r")
    wait_for("The server's copy opens for editing", redrawn(lambda: any("Ln 1, Col 1" in line for line in panel_lines()) and not any("read-only" in line for line in panel_lines())), 10)
    # The editor and the dock work the same on the server's copy: search, then snap below and back.
    os.write(master, b"\x06")
    for letter in "second": os.write(master, letter.encode()); pump(0.03)
    wait_for("Ctrl+F finds in the server's copy", redrawn(lambda: any("find" in line and "second" in line and "1/1" in line for line in panel_lines())))
    os.write(master, b"\x1b")
    wait_for("Esc closes the search bar", redrawn(lambda: not any("replace all" in line for line in panel_lines())))
    leader(b"\x1b[B")
    wait_for("Ctrl+X Down docks the panel below the chat", redrawn(lambda: (files_tabs() or (0, 0))[0] > rows // 2 and any("notes.txt" in line for line in screen()[rows // 2:])))
    leader(b"\x1b[C")
    wait_for("Ctrl+X Right docks it beside the chat again", redrawn(lambda: files_tabs() is not None and files_tabs()[1] > columns // 3 and any("notes.txt" in line for line in panel_lines())))
    os.write(master, b"\x1b[1;5H")
    wait_for("Ctrl+Home goes back to the first line", redrawn(lambda: any("Ln 1, Col 1" in line for line in panel_lines())))
    os.write(master, b"X")
    wait_for("Editor marks the change", lambda: any("unsaved changes" in line for line in panel_lines()))
    os.write(master, b"\x13")
    wait_for("Ctrl+S saved the server's file", lambda: notes.read_text() == "Xfirst line\nsecond line\n", 10)
    wait_for("Reported saved on the server once verified", redrawn(lambda: any("saved on the server" in line for line in panel_lines())
        and any("Saved notes.txt on the server" in line for line in screen())))
    notes.write_text("changed elsewhere\n")
    os.write(master, b"Y")
    wait_for("A second edit is unsaved", lambda: any("unsaved changes" in line for line in panel_lines()))
    os.write(master, b"\x13")
    wait_for("A file changed on the server asks before it is overwritten", redrawn(lambda: any("changed on disk" in line for line in screen())), 10)
    os.write(master, b"\x1b")
    wait_for("Cancel keeps the edits open, unsaved", redrawn(lambda: not any("Save your version over it" in line for line in screen()) and any("unsaved changes" in line for line in panel_lines())))
    assert notes.read_text() == "changed elsewhere\n", "A refused save wrote the file"
    os.write(master, b"\x12")
    wait_for("Ctrl+R loads the server's text", redrawn(lambda: any("changed elsewhere" in line for line in panel_lines()) and not any("unsaved changes" in line for line in panel_lines())), 10)
    os.write(master, b"\x17")
    wait_for("Ctrl+W closes the file back to the tree", redrawn(lambda: not any("Ln 1" in line for line in panel_lines()) and any(" FILES " in line for line in panel_lines())))
    os.write(master, b"\x0e")
    wait_for("Ctrl+N asks for the new file's name", redrawn(lambda: any("New file in" in line for line in screen())))
    for letter in "fresh.txt": os.write(master, letter.encode()); pump(0.04)
    os.write(master, b"\r")
    wait_for("The new file opens", redrawn(lambda: any("not created yet" in line for line in panel_lines())), 10)
    for letter in "made remotely": os.write(master, letter.encode()); pump(0.04)
    os.write(master, b"\x13")
    fresh = root / "project" / "fresh.txt"
    wait_for("Ctrl+S created it on the server", lambda: fresh.exists() and fresh.read_text() == "made remotely", 10)
    # The server writes the file before its answer reaches the UI; until then the edit is unsaved.
    wait_for("Reported created on the server", redrawn(lambda: any("saved on the server" in line for line in panel_lines())
        and any("Saved fresh.txt on the server" in line for line in screen())))
    os.write(master, b"\x17")
    wait_for("Closed", redrawn(lambda: any(" FILES " in line for line in panel_lines())))
    os.write(master, b"\x1b")
    wait_for("Esc cleared the search", redrawn(lambda: not any("search notes" in line for line in panel_lines())))
    check_files_organise(root / "project", True)
    # This machine cannot serve the server's files: Ctrl+D says so and offers scp of the server's path.
    for letter in "notes": os.write(master, letter.encode()); pump(0.04)
    wait_for("Quick search selects notes.txt for a link", lambda: any("search notes" in line for line in panel_lines()))
    os.write(master, b"\x04")
    # A long server path wraps in the dialog: check the whole command across its screen lines.
    wait_for("Ctrl+D attached elsewhere offers scp, not a link", lambda: any("Download notes.txt" in line for line in screen())
        and any("not on this machine" in line for line in screen()) and any("c  copy the scp command" in line for line in screen())
        and any("scp SERVER:/" in line for line in screen())
        and re.sub(r"\s", "", f"scp SERVER:{root / 'project' / 'notes.txt'} .") in re.sub(r"[\s│┃]", "", "\n".join(screen())))
    save_screen("files-remote-link")
    os.write(master, b"\x1b")
    wait_for("Esc closes the scp panel", redrawn(lambda: not any("Download notes.txt" in line for line in screen()) and any("search notes" in line for line in panel_lines())))
    os.write(master, b"\x15")
    wait_for("Ctrl+U attached elsewhere offers scp and says the keys still organise the server's files", lambda: any("Manage the project folder in a browser" in line for line in screen())
        and any("scp FILE SERVER:/" in line for line in screen()) and any("still makes folders" in line for line in screen()))
    os.write(master, b"\x1b")
    wait_for("Esc closes it", redrawn(lambda: not any("Manage the project folder" in line for line in screen())))
    os.write(master, b"\x1b")
    wait_for("Esc cleared the search again", redrawn(lambda: not any("search notes" in line for line in panel_lines())))
    # An image of the server's opens in the viewer with the server's image library record, its id
    # and source, sent through a file request. This machine does not hold the server's folder, so o
    # opens a private copy of the bytes the runtime read, in NurelCode's own temporary folder, never
    # a file at the server's path here; c copies the server's path and says so; e keeps the tags in
    # the server's library. Esc goes back to the tree at once: a key in the same read is the tree's.
    for letter in "pic.png": os.write(master, letter.encode()); pump(0.04)
    wait_for("Quick search finds the server's image", lambda: any("search pic.png" in line for line in panel_lines()))
    os.write(master, b"\r")
    wait_for("The image opens in the viewer with the server's library record", redrawn(lambda: any(f"{remote_image} · read pic.png" in line for line in panel_lines())), 15)
    save_screen("files-remote-image")
    copied = lambda: [json.loads(line) for line in (root / "copied.jsonl").read_text().splitlines()] if (root / "copied.jsonl").exists() else []
    before = len(copied())
    os.write(master, b"o")
    wait_for("o opens the image in this machine's viewer", lambda: any(call["tool"] == "open" for call in copied()[before:]), 15)
    opened = Path(next(call for call in copied()[before:] if call["tool"] == "open")["args"][0])
    assert opened.name == "pic.png" and opened.read_bytes() == (root / "project" / "pic.png").read_bytes(), f"o opened other bytes than the server's: {opened}"
    assert opened.parent.parent.name.startswith("nurelcode-copies-") and opened.parent.parent.parent.resolve() == (root / "tmp").resolve(), f"o opened {opened}, not a private copy"
    assert opened.parent.parent.stat().st_mode & 0o777 == 0o700 and opened.stat().st_mode & 0o777 == 0o600, f"{oct(opened.parent.parent.stat().st_mode)} {oct(opened.stat().st_mode)}"
    wait_for("and says it opened", redrawn(lambda: any("Opened pic.png" in line for line in screen())))
    before = len(copied())
    os.write(master, b"c")
    wait_for("c copies the server's path, saying it is the server's", redrawn(lambda: any("Copied the server's path" in line for line in screen())), 10)
    assert any(call["tool"] == "pbcopy" and call["input"] == str(root / "project" / "pic.png") for call in copied()[before:]), copied()[before:]
    os.write(master, b"e")
    wait_for("e asks for the server image's tags", redrawn(lambda: any(f"{remote_image} · your tags" in line for line in screen())), 10)
    os.write(master, b"fr-hero")
    time.sleep(0.3)
    os.write(master, b"\r")
    wait_for("The tags are kept in the server's library and shown beside the picture", redrawn(lambda: not any("your tags" in line for line in screen())
        and any(f"{remote_image} · read pic.png · #fr-hero" in line for line in panel_lines())), 15)
    index = root / "project" / ".nurel" / "images" / "index.jsonl"
    assert any(json.loads(line).get("op") == "set" and json.loads(line).get("tags") == ["fr-hero"] for line in index.read_text().splitlines()), "The tags are not in the server's library"
    # A terminal speaking the kitty keyboard protocol sends Esc as CSI 27 u, so Esc and the next key
    # can arrive in one read, as here.
    os.write(master, b"\x1b[27up")
    wait_for("Esc closes the viewer at once: the p in the same read is the tree's search", redrawn(lambda: any("search pic.pngp" in line for line in panel_lines())
        and not any(f"{remote_image} · read" in line for line in panel_lines())))
    os.write(master, b"\x1b")
    wait_for("Esc cleared the image's search", redrawn(lambda: not any("search pic" in line for line in panel_lines())))
    # Enter right after typing, before the server's matches arrive, still opens a file in a folder
    # the tree has not listed.
    for letter in "hidden": os.write(master, letter.encode()); pump(0.02)
    os.write(master, b"\r")
    wait_for("Enter before the server's matches opens a file in an unlisted folder", redrawn(lambda: any("Ln 1, Col 1" in line for line in panel_lines())
        and any("deep secret" in line for line in panel_lines())), 10)
    os.write(master, b"\x17")
    wait_for("Closed the hidden file", redrawn(lambda: any(" FILES " in line for line in panel_lines())))
    os.write(master, b"\x17")
    wait_for("Files closed", redrawn(lambda: not any("FILES" in line for line in screen())))
    prompt_ready()
    hidden = sqlite3.connect(database).execute("SELECT id, parent_id FROM session WHERE title='NurelCode files'").fetchall()
    assert len(hidden) == 1 and hidden[0][1] == "ses_nurelcode_hidden", hidden
    assert count("SELECT count(*) FROM message WHERE session_id=?", hidden[0][0]) == 0, "A file request was stored"
    assert count("SELECT count(*) FROM message WHERE session_id=?", session) == chat_messages, "A file request reached the chat"
    trace = [json.loads(line) for line in (root / "trace.jsonl").read_text().splitlines()[trace_start:]]
    assert not any(item.get("event") == "request" for item in trace), "A file request started a turn"


def echo_latency():
    # A key typed in the docked terminal shows at once: from the key's write to the first frame that
    # draws it (the shell echoes it into the dock's screen), median of 15 typed a typist's pace
    # apart. Ctrl+U clears them again.
    times = []
    for letter in "qzjkvwxyqzjkvwx":
        pause = time.monotonic() + 0.12
        while time.monotonic() < pause: pump(0.02)
        offset = len(output)
        start = time.monotonic()
        os.write(master, letter.encode())
        while letter.encode() not in rendered(offset):
            assert time.monotonic() - start < 3, "A typed key never showed in the docked terminal"
            pump(0.002)
        times.append(time.monotonic() - start)
    os.write(master, b"\x15")
    for _ in range(4): pump(0.05)
    median = sorted(times)[len(times) // 2]
    print(f"Typed keys echo in the dock in {median * 1000:.1f} ms (median of {len(times)}; max {max(times) * 1000:.1f} ms)", flush=True)
    steps.append(f"echo median {median * 1000:.1f} ms")
    assert median < 0.25, f"A typed key took {median * 1000:.0f} ms to show in the docked terminal"


def dock_top(lines):
    # The docked terminal's title row and the column of its left border, or None while it is hidden.
    top = next((index for index, line in enumerate(lines) if " TERMINAL" in line), None)
    return None if top is None else (top, lines[top].index(" TERMINAL") - 2)


def divider_column(lines):
    # The line between side-by-side panes: a column of "│" down the dock's rows.
    found = dock_top(lines)
    if found is None: return None
    top, left = found
    counts = {}
    for line in lines[top + 2:top + 14]:
        for column, glyph in enumerate(line):
            if glyph == "│" and column > left: counts[column] = counts.get(column, 0) + 1
    column = max(counts, key=counts.get, default=None)
    return column if column is not None and counts[column] >= 10 else None


def divider_row(lines):
    # The line between stacked panes, which names the lower pane's tab.
    return next((index for index, line in enumerate(lines) if re.search(r"── sh ─{3,}", line)), None)


def side_by_side(left_text, right_text):
    lines = screen()
    middle = divider_column(lines)
    lefts = [match.start() for line in lines for match in re.finditer(re.escape(left_text), line)]
    rights = [match.start() for line in lines for match in re.finditer(re.escape(right_text), line)]
    return middle is not None and lefts and rights and max(lefts) < middle < min(rights)


def stacked(upper_text, lower_text):
    lines = screen()
    middle = divider_row(lines)
    uppers = [row for row, line in enumerate(lines) if upper_text in line]
    lowers = [row for row, line in enumerate(lines) if lower_text in line]
    return divider_column(lines) is None and middle is not None and uppers and lowers and max(uppers) < middle < min(lowers)


def split_panes(lines):
    # What each pane of a split dock shows, [left, right] side by side or [upper, lower] stacked;
    # None while the dock shows one tab.
    found = dock_top(lines)
    if found is None: return None
    top, left = found
    column, row = divider_column(lines), divider_row(lines)
    if column is not None: return ["\n".join(line[left + 1:column] for line in lines[top + 2:]), "\n".join(line[column + 1:] for line in lines[top + 2:])]
    if row is not None: return ["\n".join(line[left + 1:] for line in lines[top + 2:row]), "\n".join(line[left + 1:] for line in lines[row + 1:])]
    return None


def check_single_split(press, seen, stacked_panes):
    # From the only tab the split key opens a new shell beside it (below it, in a dock under the
    # chat) with the keys; Ctrl+X O moves them back to the tab and Ctrl+X V again shows one. `press`
    # is the key's bytes: twice in one read is how a busy machine reads a press repeated before it
    # drew the first, which used to undo the split before it showed and leave the new shell alone
    # in the dock, a new tab and no split. `seen` is what the tab shows; the new shell ends after.
    # What is typed is checked on its own line: each check's resize redraws a shell's prompt, which
    # in a pane narrower than the prompt can land on the line above it.
    def typed(text):
        for letter in text: os.write(master, letter.encode()); pump(0.02)
        os.write(master, b"\r")

    def dock():
        lines = screen()
        found = dock_top(lines)
        return [] if found is None else [line[found[1]:] for line in lines[found[0]:]]

    panes = lambda: split_panes(screen()) or ["", ""]
    tabs = lambda: len(re.findall(r"\b[1-9] sh\b", dock()[1])) if len(dock()) > 1 else 0
    first, second = ("upper", "lower") if stacked_panes else ("left", "right")
    os.write(master, press)
    wait_for(f"Ctrl+X V{' pressed twice' if press.count(b'v') > 1 else ''} from the only tab splits it: the tab {first}, a new shell {second}",
             redrawn(lambda: tabs() == 2 and seen in panes()[0] and seen not in panes()[1] and "$" in panes()[1]), 15)
    save_screen(f"terminal-single-split-{second}")
    typed("echo new-pane")
    wait_for(f"Typing goes to the new shell, {second}", redrawn(lambda: "new-pane" in panes()[1] and "new-pane" not in panes()[0]), 15)
    if not stacked_panes:
        leader(b"o")
        typed("echo tab-pane")
        wait_for(f"Ctrl+X O moves the keys to the tab, {first}", redrawn(lambda: "tab-pane" in panes()[0] and "tab-pane" not in panes()[1]), 15)
    leader(b"v")
    shown = "new-pane" if stacked_panes else "tab-pane"
    wait_for("Ctrl+X V again shows the tab with the keys alone", redrawn(lambda: split_panes(screen()) is None and tabs() == 2
        and any(shown in line for line in dock()) and not any(text in line for line in dock() for text in {"new-pane", "tab-pane"} - {shown})), 10)
    if not stacked_panes:
        leader(b"2")
    typed("exit")
    wait_for("The new shell ends", redrawn(lambda: any("new-pane" in line for line in dock()) and any("restart" in line for line in dock())), 15)
    leader(b"w")
    wait_for("Ctrl+X W closes it: the tab alone again", redrawn(lambda: tabs() == 1 and any(seen in line for line in dock())), 10)
    settle()


def check_terminal_tabs(right):
    # What a power user switches, reopens and splits, on the dock at the right holding the keys with
    # one shell (nurel-42 in it) and the second just closed: reopen, the switcher, a command's own
    # tab, two panes, a selection copied with OSC 52 and the dock's edge dragged.
    def typed(text):
        for letter in text: os.write(master, letter.encode()); pump(0.02)
        os.write(master, b"\r")

    def spots(text):
        return [(row, match.start()) for row, line in enumerate(screen()) for match in re.finditer(re.escape(text), line)]

    def dock_left():
        line = next((line for line in screen() if " TERMINAL" in line), "")
        return line.index(" TERMINAL") - 2 if line else -1

    def mouse(button, column, row, release=False):
        # An SGR mouse report at a zero-based cell: a press, a move with the button held (32) or a release.
        os.write(master, f"\x1b[<{button};{column + 1};{row + 1}{'m' if release else 'M'}".encode())
        for _ in range(3): pump(0.03)

    leader(b"r")
    wait_for("Ctrl+X R reopens the closed tab below what it showed", redrawn(lambda: any("── reopened" in line for line in right()) and any("2 sh" in line for line in right())), 15)
    typed("echo again-$((2*21))")
    wait_for("The reopened tab runs a new shell", lambda: any("again-42" in line for line in right()), 15)
    typed("exit")
    wait_for("Its shell exits", redrawn(lambda: any("restart" in line for line in right())), 15)
    leader(b"w")
    wait_for("Ctrl+X W closes it again", redrawn(lambda: not any("2 sh" in line for line in right()) and any("nurel-42" in line for line in right())), 10)
    leader(b"s")
    wait_for("Ctrl+X S lists the open tab with its last command, and the closed one", redrawn(lambda: any("Recently closed" in line for line in screen())
        and any("last: echo refocused" in line for line in screen())), 15)
    save_screen("terminal-switcher")
    dialog_ready()
    os.write(master, b"\x1b[B")
    for _ in range(4): pump(0.05)
    os.write(master, b"\r")
    wait_for("Picked in the switcher, the closed tab opens again with all it showed", redrawn(lambda: sum("── reopened" in line for line in right()) >= 2
        and any("again-42" in line for line in right()) and any("2 sh" in line for line in right())), 15)

    leader(b"p")
    wait_for("Ctrl+X P asks for a command to run in a tab of its own", redrawn(lambda: any("Run in a new terminal tab" in line for line in screen())), 15)
    dialog_ready()
    for letter in "echo pinned-$$": os.write(master, letter.encode()); pump(0.03)
    settle()
    os.write(master, b"\r")
    pinned = lambda: [match.group(0) for line in right() for match in re.finditer(r"pinned-\d+", line)]
    wait_for("The command runs in a tab named by it, which keeps its output and shows it ended well", redrawn(lambda: pinned()
        and any("echo pinned-$$ ✓" in line for line in right()) and any("run again" in line for line in right())), 15)
    first = pinned()
    save_screen("terminal-command")
    # The prompt dialog closed moments ago; on a busy machine 1.19.3 can still be taking down its keys.
    settle()
    for _ in range(6): pump(0.05)
    os.write(master, b"\r")
    wait_for("Enter in the ended tab runs its command again", redrawn(lambda: pinned() and pinned() != first and any("pinned-$$ ✓" in line for line in right())), 15)
    leader(b"w")
    wait_for("Ctrl+X W closes the command's tab", redrawn(lambda: not pinned() and any("2 sh" in line for line in right())), 10)

    leader(b"v")
    wait_for("Ctrl+X V splits the dock: both shells at once, side by side", redrawn(lambda: side_by_side("again-42", "nurel-42")), 15)
    save_screen("terminal-split")
    # A hostname-based prompt can fill the whole split pane. Use a short
    # prompt and wait for shell output, not the echoed input, before resizing.
    typed("PS1='> '")
    settle()
    typed("echo pane-$((1+0))")
    settle()
    wait_for("The second pane has the keys", redrawn(lambda: side_by_side("again-42", "pane-1")), 15)
    leader(b"o")
    typed("PS1='> '")
    settle()
    typed("echo pane-$((1+1))")
    settle()
    wait_for("Ctrl+X O moves the keys to the first pane, on the left", redrawn(lambda: side_by_side("pane-2", "pane-1")), 15)
    leader(b"-")
    wait_for("Ctrl+X - stacks the panes, the first above", redrawn(lambda: stacked("pane-2", "pane-1")), 15)
    save_screen("terminal-split-stacked")
    row, column = spots("pane-1")[-1]
    click_cell("The lower pane", row, column, screen())
    for _ in range(4): pump(0.05)
    typed("echo clicked-$((3+4))")
    wait_for("A click in the lower pane gives it the keys", redrawn(lambda: stacked("pane-2", "clicked-7")), 15)
    leader(b"v")
    wait_for("Ctrl+X V again shows the current tab alone", redrawn(lambda: divider_row(screen()) is None and divider_column(screen()) is None
        and any("clicked-7" in line for line in right()) and not any("pane-2" in line for line in right())), 10)

    # Over SSH a selection in the dock reaches the terminal's clipboard as well: NurelCode writes the
    # plain OSC 52 sequence (ended with ST), besides the runtime's own copy. The text is found on a
    # whole, settled frame.
    redrawn(lambda: True)()
    settle()
    lines = screen()
    row, column = next((row, column) for row, column in spots("clicked-7") if "echo" not in lines[row])
    offset = len(output)
    mouse(0, column, row)
    mouse(32, column + 4, row)
    mouse(32, column + 9, row)
    mouse(0, column + 9, row, release=True)
    copied = lambda: [base64.b64decode(found).decode("utf8", "replace") for found in re.findall(rb"\x1b\]52;c;([A-Za-z0-9+/=]*)\x1b\\", output[offset:])]
    wait_for("Text selected in the dock goes to the terminal's clipboard as OSC 52", lambda: any("clicked-7" in text for text in copied()), 10)
    tools = [json.loads(line)["tool"] for line in (root / "copied.jsonl").read_text().splitlines()] if (root / "copied.jsonl").exists() else []
    print(f"OSC 52 written by NurelCode: {copied()!r}; the runtime's own copy ran {tools} (stand-ins)", flush=True)

    def settled_edge():
        # The dock's left border on a whole, settled frame, where a press lands on it.
        redrawn(lambda: True)()
        settle()
        return dock_left()

    edge, top = settled_edge(), next(index for index, line in enumerate(screen()) if " TERMINAL" in line)
    mouse(0, edge, top + 5)
    for _ in range(4): pump(0.05)
    for step in [3, 7, 11, 14]: mouse(32, edge - step, top + 5)
    mouse(0, edge - 14, top + 5, release=True)
    wait_for("Dragging the dock's edge toward the chat widens it", redrawn(lambda: 0 <= dock_left() <= edge - 10), 10)
    widened = dock_left()
    save_screen("terminal-dragged")
    leader(b"\x1b[B")
    wait_for("Snapped below the chat, the dock takes that side's own size", redrawn(lambda: any("TERMINAL" in line for line in screen()[rows // 2:])), 10)
    leader(b"\x1b[C")
    wait_for("Snapped right again, the dragged width stayed with its side", redrawn(lambda: abs(dock_left() - widened) <= 1), 10)
    edge = settled_edge()
    mouse(0, edge, top + 5)
    for _ in range(4): pump(0.05)
    for step in [3, 7, 11, 14]: mouse(32, edge + step, top + 5)
    mouse(0, edge + 14, top + 5, release=True)
    wait_for("Dragged back, the dock is narrower again", redrawn(lambda: dock_left() >= edge + 10), 10)


def check_terminal_focus(right):
    # Where the keys are shows, and a click moves them. The dock holding them says "typing in
    # terminal" first on its hint row and lights its title in the accent that note is drawn in,
    # while the chat prompt hides its cursor. A press on the chat's prompt or on its messages gives
    # the chat the keys at once: the next keys reach its prompt, which shows its cursor, and the
    # dock, dimmed, says "typing in chat"; a click in the dock gives them back. Ctrl+X Esc goes back
    # to the chat as Ctrl+X J does, and Esc alone still reaches a full-screen program in the shell.
    def typed(text):
        # Ctrl+U first: the line starts empty whatever reached the shell before.
        os.write(master, b"\x15")
        for letter in text: os.write(master, letter.encode()); pump(0.02)
        os.write(master, b"\r")

    def cursor_shown():
        # The prompt's cursor is the terminal's own; the shell's is drawn in the dock's cells.
        found = re.findall(rb"\x1b\[\?25([hl])", output)
        return bool(found) and found[-1] == b"h"

    def chat_spot(text, past=0):
        # Where `text` is in the chat beside the dock, `past` cells into it, on the lines given.
        return lambda lines: next((row, line.index(text) + past) for row, line in enumerate(lines) if text in line[:columns - columns // 2])

    def dock_says(text):
        return redrawn(lambda: any(text in line for line in right()))

    def painted(words):
        # The color each word is drawn in, read from the whole frame a resize paints.
        return colors_of(settled_frame(), words)

    def pane():
        # The dock's shell as plain frames show it: no resize while vi waits out its escape delay.
        lines = screen()
        found = dock_top(lines)
        return [] if found is None else [line[found[1]:] for line in lines[found[0]:]]

    def chat_holds(label):
        wait_for(label, dock_says("typing in chat · "), 10)
        probe_until(lambda state: state.get("focused") and state.get("text") == "draft words", f"{label}: the chat prompt does not hold the keys")

    def chat_types(label):
        os.write(master, b"zq")
        probe_until(lambda state: state.get("text") == "draft wordszq", f"{label}: the keys did not reach the chat prompt")
        os.write(master, b"\x7f\x7f")
        probe_until(lambda state: state.get("text") == "draft words", "The keys typed into the chat were not deleted again")
        steps.append(label)
        print(label, flush=True)

    # A PTY read can end halfway through the shortcut. Wait for the whole hint in the same row.
    wait_for("The dock holding the keys says so first on its hint row",
             redrawn(lambda: any(re.search(r"typing in terminal · +\^x j +chat", line) for line in right())), 10)
    lit = painted(["typing in terminal", "TERMINAL"])
    print(f"Colors while the dock holds the keys: {lit}", flush=True)
    assert lit["TERMINAL"] is not None and lit["TERMINAL"] == lit["typing in terminal"], f"The dock's title is not in the accent: {lit}"
    assert not cursor_shown(), "The chat prompt shows its cursor while the dock holds the keys"

    click_settled("The chat prompt", chat_spot("draft words", len("draft words")))
    chat_holds("A click on the chat prompt gives the chat the keys at once")
    chat_types("Typed after the click, the keys reach the chat prompt")
    dim = painted(["typing in chat", "TERMINAL"])
    print(f"Colors while the chat holds the keys: {dim}", flush=True)
    assert dim["TERMINAL"] != lit["TERMINAL"], f"The dock still looks as if it held the keys: {dim}"
    assert cursor_shown(), "The chat prompt shows no cursor while it holds the keys"
    save_screen("terminal-focus-chat")

    click_settled("The dock's shell", lambda lines: (dock_top(lines)[0] + 6, dock_top(lines)[1] + 10))
    wait_for("A click in the dock gives it the keys back", dock_says("typing in terminal · "), 10)
    typed("echo clicked-$((40+2))")
    wait_for("Typed after the click, the keys reach the shell", lambda: any("clicked-42" in line for line in right()), 15)
    assert not cursor_shown(), "The chat prompt kept its cursor"

    click_settled("The chat's messages", chat_spot("PTY-STRESS-MARKER", 3))
    chat_holds("A click on the chat's messages gives the chat the keys")
    chat_types("Typed after it, the keys reach the chat prompt")

    leader(b"j")
    wait_for("Ctrl+X J from the chat gives the dock the keys", dock_says("typing in terminal · "), 10)
    typed("echo toggled-$((40+3))")
    wait_for("The shell runs what is typed next", lambda: any("toggled-43" in line for line in right()), 15)
    leader(b"\x1b")
    chat_holds("Ctrl+X Esc in the dock gives the chat the keys")
    leader(b"j")
    wait_for("Ctrl+X J again, the dock holds the keys", dock_says("typing in terminal · "), 10)

    # A full-screen program in the shell keeps Esc; a click still takes the keys to the chat, and
    # Ctrl+X J gives them back to the program. vi waits its escape delay after an Esc (100 ms, as
    # vim's defaults.vim sets it) for the rest of a key code, and starts the wait again on each
    # resize, so nothing resizes the dock while that Esc is pending.
    typed("vi -u NONE -N -n --cmd 'set ttimeout ttimeoutlen=100'")
    wait_for("vi runs full screen in the dock", redrawn(lambda: sum(line[1:2] == "~" for line in pane()) >= 5), 15)
    settled_frame()
    for letter in "iesc-in-vi": os.write(master, letter.encode()); pump(0.02)
    wait_for("vi takes typed text in insert mode", lambda: any("esc-in-vi" in line for line in pane()) and any("-- INSERT --" in line for line in pane()), 10)
    escape()
    wait_for("Esc alone reaches vi, which leaves insert mode", lambda: any("esc-in-vi" in line for line in pane()) and not any("-- INSERT --" in line for line in pane()), 10)
    settled_frame()
    assert any("esc-in-vi" in line for line in pane()) and not any("-- INSERT --" in line for line in pane()), "vi is back in insert mode on a whole frame"
    click_settled("The chat prompt beside vi", chat_spot("draft words", len("draft words")))
    chat_holds("A click on the chat prompt takes the keys from vi to the chat")
    chat_types("Typed after it, the keys reach the chat, not vi")
    leader(b"j")
    wait_for("Ctrl+X J gives vi the keys back", dock_says("typing in terminal · "), 10)
    for letter in ":q!": os.write(master, letter.encode()); pump(0.02)
    os.write(master, b"\r")
    wait_for("vi quits on what is typed next", redrawn(lambda: not any("esc-in-vi" in line for line in right())), 10)
    typed("echo after-vi-$((3*3))")
    wait_for("The shell runs again after vi", lambda: any("after-vi-9" in line for line in right()), 15)


def check_terminal(remote):
    # Ctrl+X J docks a terminal beside the chat and gives it the keys; the chat reflows into the rest
    # (nothing of it hidden) and keeps its draft. The shell takes every key, Ctrl+C and pastes
    # included, while NurelCode keeps running; the dock snaps left, below and zoomed, holds tabs,
    # and hidden keeps its shells. Attached from a machine without the project folder, the shell
    # runs on the server, in the project, and stays there after the TUI leaves.
    wait_for("Attached session rendered", lambda: b"PTY-STRESS-MARKER" in rendered(), STARTUP)
    prompt_ready()
    for letter in "draft words": os.write(master, letter.encode()); pump(0.03)
    wait_for("The chat holds a draft", lambda: focus_state().get("text") == "draft words")
    half = columns // 2
    right = lambda: [line[columns - half:] for line in screen()]
    leader(b"j")
    wait_for("Ctrl+X J docks the terminal on the right", redrawn(lambda: any("TERMINAL" in line for line in right())), 15)
    save_screen("terminal-docked")
    check_terminal_focus(right)
    lines = screen()
    assert any("PTY-STRESS-MARKER" in line[:columns - half] for line in lines), "The docked terminal hid the chat"
    for letter in "echo nurel-$((6*7))": os.write(master, letter.encode()); pump(0.02)
    os.write(master, b"\r")
    wait_for("The shell runs a command typed in the dock", lambda: any("nurel-42" in line for line in right()), 15)
    echo_latency()
    if remote:
        for letter in "pwd; cat notes.txt": os.write(master, letter.encode()); pump(0.02)
        os.write(master, b"\r")
        wait_for("The shell runs on the server, in the project the TUI cannot read", lambda: any("first line" in line for line in right()), 15)
    for letter in "sleep 30": os.write(master, letter.encode()); pump(0.02)
    os.write(master, b"\r")
    for _ in range(10): pump(0.05)
    os.write(master, b"\x03")
    for letter in "echo after-ctrl-c": os.write(master, letter.encode()); pump(0.02)
    os.write(master, b"\r")
    wait_for("Ctrl+C reaches the shell's program, not NurelCode", lambda: any("after-ctrl-c" in line for line in right()) and process.poll() is None, 15)
    os.write(master, b"\x1b[200~echo pasted-ok\x1b[201~")
    for _ in range(4): pump(0.05)
    os.write(master, b"\r")
    wait_for("A paste goes to the shell", lambda: any("pasted-ok" in line for line in right()), 15)
    check_single_split(b"\x18v", "nurel-42", stacked_panes=False)
    leader(b"j")
    wait_for("Ctrl+X J gives the keys back to the chat, its draft kept", lambda: focus_state().get("text") == "draft words")
    assert any("TERMINAL" in line for line in right()), "Leaving the terminal hid it"
    leader(b"j")
    for letter in "echo refocused": os.write(master, letter.encode()); pump(0.02)
    os.write(master, b"\r")
    wait_for("Ctrl+X J moves the keys into the terminal again", lambda: any("refocused" in line for line in right()), 10)
    leader(b"\x1b[D")
    wait_for("Ctrl+X Left snaps it left, the chat beside it", redrawn(lambda: any("TERMINAL" in line[:half] for line in screen())
        and any("PTY-STRESS-MARKER" in line[half:] for line in screen())), 10)
    redrawn(lambda: True)()
    save_screen("terminal-left")
    leader(b"\x1b[B")
    wait_for("Ctrl+X Down docks it below the chat", redrawn(lambda: any("TERMINAL" in line for line in screen()[rows // 2:])
        and not any("TERMINAL" in line for line in screen()[:rows // 3])), 10)
    check_single_split(b"\x18v\x18v", "refocused", stacked_panes=True)
    redrawn(lambda: True)()
    # Past half the screen the chat is the shorter one; it must still give the room back, both when
    # the dock shrinks and when it hides.
    header = lambda: next((index for index, line in enumerate(screen()) if "TERMINAL" in line), None)
    low = header()
    for _ in range(3): leader(b"]")
    wait_for("Ctrl+X ] grows the bottom dock past half the screen", redrawn(lambda: header() is not None and header() < rows // 2), 10)
    for _ in range(3): leader(b"[")
    wait_for("Ctrl+X [ shrinks it back from past half", redrawn(lambda: header() is not None and abs(header() - low) <= 1), 10)
    for _ in range(3): leader(b"]")
    wait_for("Grown past half again", redrawn(lambda: header() is not None and header() < rows // 2), 10)
    leader(b"q")
    wait_for("Hidden from past half, the chat takes the whole height back", redrawn(lambda: not any("TERMINAL" in line for line in screen())
        and max(index for index, line in enumerate(screen()) if line.strip()) >= rows - 3), 10)
    leader(b"j")
    # On a busy machine the dock can take a moment to mount and take the keys.
    wait_for("Ctrl+X J shows it again, still past half", redrawn(lambda: header() is not None and header() < rows // 2), 10)
    for _ in range(3): leader(b"[")
    wait_for("Shown again below at its first size", redrawn(lambda: header() is not None and abs(header() - low) <= 1), 10)
    save_screen("terminal-bottom")
    # Below the chat as beside it: a click on the chat gives it the keys, one in the dock takes them
    # back; zoomed, Ctrl+X Esc gives the chat the keys and docks it below again.
    bottom = lambda text: redrawn(lambda: any(text in line for line in screen()[rows // 2:]))
    click_settled("The chat above the dock", lambda lines: next((row, line.index("PTY-STRESS-MARKER") + 3) for row, line in enumerate(lines) if "PTY-STRESS-MARKER" in line))
    wait_for("A click on the chat above the dock gives the chat the keys", bottom("typing in chat · "), 10)
    probe_until(lambda state: state.get("focused") and state.get("text") == "draft words", "The chat above the dock does not hold the keys")
    click_settled("The dock below the chat", lambda lines: (next(row for row, line in enumerate(lines) if "TERMINAL" in line) + 4, 10))
    wait_for("A click in the dock below gives it the keys",
             redrawn(lambda: any(re.search(r"typing in terminal · +\^x j +or click chat to type there", line) for line in screen()[rows // 2:])), 10)
    leader(b"z")
    wait_for("Ctrl+X Z zooms it over the whole screen", redrawn(lambda: "TERMINAL" in screen()[0] and not any("PTY-STRESS-MARKER" in line for line in screen())), 10)
    leader(b"\x1b")
    wait_for("Ctrl+X Esc from the zoomed dock gives the chat the keys, the dock below it again", redrawn(lambda: any("PTY-STRESS-MARKER" in line for line in screen())
        and any("typing in chat · " in line for line in screen()[rows // 2:])), 10)
    probe_until(lambda state: state.get("focused") and state.get("text") == "draft words", "Ctrl+X Esc from the zoomed dock left the chat without the keys")
    leader(b"j")
    wait_for("Ctrl+X J gives the dock below the keys again", bottom("typing in terminal · "), 10)
    leader(b"z")
    wait_for("Ctrl+X Z zooms it again", redrawn(lambda: "TERMINAL" in screen()[0] and not any("PTY-STRESS-MARKER" in line for line in screen())), 10)
    leader(b"z")
    wait_for("Ctrl+X Z again docks it back", redrawn(lambda: any("PTY-STRESS-MARKER" in line for line in screen())), 10)
    leader(b"\x1b[C")
    wait_for("Ctrl+X Right snaps it right again", redrawn(lambda: any("TERMINAL" in line for line in right()) and any("nurel-42" in line for line in right())), 10)
    # The tab row's + button and the footer's hints are buttons too. Below the chat the dock's hint
    # row has room for the snap hint after the note that says where the keys are.
    click_settled("The + button", lambda lines: next((row + 1, lines[row + 1].index("+", columns - half)) for row, line in enumerate(lines) if "TERMINAL" in line))
    wait_for("Clicking + opens a second tab", redrawn(lambda: any("2 " in line and "1 " in line for line in right())), 15)
    leader(b"\x1b[B")
    wait_for("Ctrl+X Down docks it below the chat, its snap hint shown", redrawn(lambda: any("TERMINAL" in line for line in screen()[rows // 2:])
        and any(" snap" in line for line in screen()[rows // 2:])), 10)
    click_settled("The snap hint", lambda lines: next((row, line.index(" snap") + 1) for row, line in enumerate(lines) if " snap" in line))
    wait_for("Clicking the snap hint moves the dock left of the chat", redrawn(lambda: any("TERMINAL" in line[:half] for line in screen())
        and any("PTY-STRESS-MARKER" in line[half:] for line in screen())), 10)
    leader(b"\x1b[C")
    wait_for("Ctrl+X Right snaps it right after the click", redrawn(lambda: any("TERMINAL" in line for line in right())), 10)
    for letter in "exit": os.write(master, letter.encode()); pump(0.02)
    os.write(master, b"\r")
    wait_for("An exited shell says so and offers a restart", redrawn(lambda: any("restart" in line for line in right())), 15)
    leader(b"w")
    wait_for("Ctrl+X W closes the exited tab; the first shell is still there", redrawn(lambda: any("nurel-42" in line for line in right())
        and not any("2 sh" in line for line in right()) and not any("restart" in line for line in right())), 10)
    check_terminal_tabs(right)
    leader(b"q")
    wait_for("Ctrl+X Q hides the dock and the chat takes the keys", redrawn(lambda: not any("TERMINAL" in line for line in screen()) and focus_state().get("text") == "draft words"), 10)
    leader(b"j")
    wait_for("Opened again, the hidden shell kept its screen", redrawn(lambda: any("nurel-42" in line for line in right())), 10)
    leader(b"j")
    wait_for("Back in the chat before leaving", lambda: focus_state().get("text") == "draft words")
    for _ in "draft words": os.write(master, b"\x7f"); pump(0.03)
    prompt_ready()
    # Opened from a slash command typed in the chat the dock takes the keys, as Ctrl+X J and the
    # palette give them; its hide button gives the chat the keys back.
    command("/terminal")
    wait_for("/terminal typed in the chat docks the terminal holding the keys", redrawn(lambda: any("typing in terminal · " in line for line in screen())), 15)
    for letter in "echo slash-$((5*5))": os.write(master, letter.encode()); pump(0.02)
    os.write(master, b"\r")
    wait_for("The shell runs what is typed next", lambda: any("slash-25" in line for line in screen()), 15)
    click_settled("The dock's hide button", lambda lines: (dock_top(lines)[0] + 1, lines[dock_top(lines)[0] + 1].rindex("✕")))
    wait_for("Its hide button hides the dock", redrawn(lambda: not any("TERMINAL" in line for line in screen())), 10)
    prompt_ready()
    if remote:
        import urllib.request
        listed = json.loads(urllib.request.urlopen(f"http://127.0.0.1:{port}/pty", timeout=5).read())
        assert any(item.get("status") == "running" for item in listed), f"The server's shell is not running: {listed}"
        print("The shell runs on the server, listed by its terminal routes", flush=True)


def check_services():
    # A small HTTP server started from a terminal tab, in a task's worktree, is one of the project's
    # services: the sidebar counts it and opens /services, which lists its port, address, the tab that
    # started it and the worktree, with its log (the tab's screen). As over SSH inside tmux (its
    # set-clipboard external and allow-passthrough off, where an application's OSC 52 never reaches
    # the user's clipboard) f puts the forward command in tmux's paste buffer, writes no OSC 52 and,
    # since nothing confirms it reached the user's clipboard, opens the Copy panel with the text and
    # the terminal's mouse released for a native selection; closed, the mouse is NurelCode's again
    # and clicks work. Enter shows every field there. Ctrl+X J docks a terminal beside the view, which
    # reflows and gets the keys back with Ctrl+X J; t opens a tab in the service's folder. n shares it
    # on the network after asking (reachable on this machine's network address), n again stops that,
    # and a share ends by itself when its service stops. x stops it after asking, and the port closes.
    import getpass, socket, threading, urllib.request
    wait_for("Session rendered", lambda: b"PTY-STRESS-MARKER" in rendered(), STARTUP)
    prompt_ready()
    half = columns // 2
    right = lambda: [line[columns - half:] for line in screen()]
    left = lambda: [line[:columns - half] for line in screen()]
    leader(b"j")
    wait_for("Ctrl+X J docks the terminal", redrawn(lambda: any("TERMINAL" in line for line in right())), 15)
    script = "require('http').createServer((q,s)=>s.end('services-ok')).listen(0,'127.0.0.1',function(){console.log('SERVICE-PORT',this.address().port)})"
    script += " /* " + " ".join(f"COPY_PAGE_{index:03d}_0123456789" for index in range(96)) + " */"
    paste_command(f'cd .nurel/worktrees/{SERVICE_TASK} && "{NODE}" -e "{script}" &')
    for _ in range(4): pump(0.05)
    os.write(master, b"\r")
    found = {}
    def started():
        match = re.search(r"SERVICE-PORT (\d+)", "\n".join(right()))
        if match: found["port"] = int(match.group(1))
        return bool(match)
    wait_for("The tab starts a server in the task's worktree", redrawn(started), 20)
    port = found["port"]
    leader(b"q")
    wait_for("The sidebar counts the service and its port", redrawn(lambda: any(re.search(rf"SERVICES 1 +:{port}\b", line) for line in screen())), 25)
    click_card("SERVICES 1")
    row = lambda: next((line for line in screen() if re.search(rf"\b{port}\b", line) and "terminal 1" in line), "")
    wait_for("A click opens /services, listing the server", redrawn(lambda: any(" SERVICES · " in line for line in screen()) and row()), 15)
    for _ in range(10): pump(0.05)
    redrawn(lambda: True)()
    for _ in range(10): pump(0.05)
    save_screen("services-view")
    assert "loopback" in row() and "worktree task-01234567" in row() and "node" in row(), row()
    forward = f"ssh -L {port}:localhost:{port} {getpass.getuser()}@10.11.12.1"
    assert any(forward in line for line in screen()), f"The forward command is not shown: {forward}"
    lines = screen()
    log = next((index for index, line in enumerate(lines) if "LOG · terminal 1's screen" in line), None)
    assert log is not None and any(f"SERVICE-PORT {port}" in line for line in lines[log:]), "The tab's screen is not its log"
    copied = lambda: [json.loads(line) for line in (root / "copied.jsonl").read_text().splitlines()] if (root / "copied.jsonl").exists() else []
    buffered = lambda text: any(item["tool"] == "tmux" and item["args"] == ["load-buffer", "-w", "-"] and item["input"] == text for item in copied())
    offset = len(output)
    os.write(master, b"f")
    wait_for("f puts the forward command in tmux's paste buffer (load-buffer -w)", lambda: buffered(forward), 10)
    wait_for("Unconfirmed, it opens the Copy panel saying so, with the command in full", redrawn(lambda: any("In tmux's paste buffer: prefix ] pastes it" in line for line in screen())
        and any(forward in line for line in screen()) and any("Terminal.app does not" in line for line in screen())), 10)
    save_screen("services-copy-panel")
    assert b"\x1b]52;" not in output[offset:], "No plain OSC 52, which tmux with set-clipboard external ignores"
    assert not any("Copied the ssh command" in line for line in screen()), "No toast claims the copy"
    assert b"?1000l" in output[offset:] and b"?1006l" in output[offset:], "The Copy panel hands the mouse to the terminal"
    offset = len(output)
    escape()
    wait_for("Esc closes the Copy panel and takes the mouse back", redrawn(lambda: b"?1000h" in output[offset:] and b"?1006h" in output[offset:]
        and not any("In tmux's paste buffer" in line for line in screen()) and any(" SERVICES · " in line for line in screen())), 10)
    check_copy_paging(copied)
    # Own the other row too: this unmarked fixture process listens outside the project's folder.
    # The check never needs another application's service metadata. Others are listed by port, so the
    # lowest free one keeps this row in view however many services a busy machine runs.
    with socket.socket() as other_service:
        bind_lowest(other_service)
        other_service.listen(1)
        other_port = other_service.getsockname()[1]
        os.write(master, b"a")
        wait_for("a lists all of yours", redrawn(lambda: any("other of yours" in line for line in screen())
            and any(re.match(rf"^│ +{other_port}\b", line) for line in screen())), 10)
        settled_frame()
        lines = screen()
        header = next(index for index, line in enumerate(lines) if "PORT" in line and "ADDRESS" in line)
        other = next(index for index in range(header + 1, len(lines)) if re.match(rf"^│ +{other_port}\b", lines[index]))
        click_cell("Another service's row", other, lines[other].index(str(other_port)), lines)
        wait_for("Clicks work again after the panel: a click selects that row", redrawn(lambda: any(re.match(rf"^│ ▸{other_port}\b", line) for line in screen())), 10)
        os.write(master, b"a")
        wait_for("a lists this project's again, its service selected", redrawn(lambda: not any("other of yours" in line for line in screen()) and "▸" in row()), 10)
    os.write(master, b"c")
    wait_for("c copies its URL the same way", lambda: buffered(f"http://localhost:{port}"), 10)
    wait_for("Its Copy panel shows the URL", redrawn(lambda: any("In tmux's paste buffer" in line for line in screen()) and any(f"http://localhost:{port}" in line for line in screen())), 10)
    # The Copy panel is a picker: Enter or c copies the highlighted item, 1-9 that one, the same way.
    url = f"http://localhost:{port}"
    loads = lambda text: sum(1 for item in copied() if item["tool"] == "tmux" and item["args"] == ["load-buffer", "-w", "-"] and item["input"] == text)
    before = loads(url)
    os.write(master, b"\r")
    wait_for("Enter in the Copy panel copies its highlighted item, the URL, again", lambda: loads(url) > before, 10)
    wait_for("Unconfirmed, the panel stays open saying so", redrawn(lambda: any("In tmux's paste buffer" in line for line in screen()) and any("or c copies it" in line for line in screen())), 10)
    escape()
    wait_for("Esc closes the Copy panel", redrawn(lambda: not any("In tmux's paste buffer" in line for line in screen())), 10)
    # At this size the panel holds the first fields; its title, status and keys stay in view while
    # the highlight scrolls the rest (URL, forward, port, pid, listens on, command, started by, folder).
    os.write(master, b"\r")
    title = f"Services · node on :{port}"
    pinned = lambda: any(title in line for line in screen()) and any("Select the text below with the mouse" in line for line in screen()) and any("or c copies it" in line for line in screen())
    wait_for("Enter offers every field to copy, its title, status and keys in view", redrawn(lambda: pinned()
        and any(re.search(r"▸ 1  URL\b", line) for line in screen()) and any(forward in line for line in screen())
        and any(re.search(r"\b3  port\b", line) for line in screen()) and any(re.search(r"\b4  pid\b", line) for line in screen())), 10)
    save_screen("services-copy-any-field")
    for _ in range(7):
        os.write(master, b"j")
        for _ in range(2): pump(0.05)
    wait_for("j moves the highlight down to the folder, scrolling it into view, the title, status and keys still shown", redrawn(lambda: pinned()
        and any(re.search(r"▸ 8  folder\b", line) for line in screen()) and not any(re.search(r"\b1  URL\b", line) for line in screen())), 10)
    save_screen("services-copy-scrolled")
    before = loads(forward)
    os.write(master, b"2")
    wait_for("2 copies the forward command", lambda: loads(forward) > before, 10)
    wait_for("Unconfirmed, the panel stays, saying where it went, the forward command highlighted and in view", redrawn(lambda: any("In tmux's paste buffer" in line for line in screen())
        and any(re.search(r"▸ 2  forward it to your machine\b", line) for line in screen()) and any("or c copies it" in line for line in screen())), 10)
    assert not any("Copied the forward" in line for line in screen()), "No toast claims the copy"
    before = loads(url)
    os.write(master, b"k")
    for _ in range(2): pump(0.05)
    os.write(master, b"c")
    wait_for("k moves the highlight up to the URL and c copies it", lambda: loads(url) > before, 10)
    escape()
    wait_for("Esc closes that", redrawn(lambda: not any("or c copies it" in line for line in screen())), 10)
    # The terminal docks beside the view, which reflows, and the keys go back and forth.
    leader(b"j")
    wait_for("Ctrl+X J docks the terminal beside the view, which keeps its list", redrawn(lambda: any("TERMINAL" in line for line in right()) and any(" SERVICES · " in line for line in left())
        and any(re.search(rf"\b{port}\b", line) for line in left())), 15)
    save_screen("services-terminal")
    for letter in "echo from-services-$((6*7))": os.write(master, letter.encode()); pump(0.02)
    os.write(master, b"\r")
    wait_for("Typed into the terminal beside the view, the shell runs it", redrawn(lambda: any("from-services-42" in line for line in right())), 15)
    assert not any("other of yours" in line for line in screen()), "The view took none of the keys typed in the terminal"
    leader(b"j")
    os.write(master, b"a")
    wait_for("Ctrl+X J gives the view the keys back", redrawn(lambda: any("other of yours" in line for line in left())), 10)
    os.write(master, b"a")
    wait_for("The view keeps them", redrawn(lambda: not any("other of yours" in line for line in left())), 10)
    os.write(master, b"t")
    wait_for("t opens a terminal tab named after the service, holding the keys", redrawn(lambda: any(f"node :{port}" in line for line in right())), 15)
    # Print the path below .nurel/ so a short /tmp prefix cannot wrap the task ID across two rows.
    for letter in 'echo "${PWD##*/.nurel/}"': os.write(master, letter.encode()); pump(0.02)
    os.write(master, b"\r")
    wait_for("Its shell starts in the service's folder", redrawn(lambda: any(f"worktrees/{SERVICE_TASK}" in line for line in right())), 15)
    leader(b"q")
    wait_for("Ctrl+X Q hides the terminal and the view takes the whole screen again", redrawn(lambda: not any("TERMINAL" in line for line in screen()) and any(" SERVICES · " in line for line in screen())), 10)
    # Sharing on the network: the addresses NurelCode offers, as it reads them (the default route
    # from the route stand-in on macOS, /proc/net/route on Linux), and what the firewall stand-ins say.
    net_env = {**os.environ, "PATH": str(root / "net-bin") + os.pathsep + os.environ.get("PATH", "")}
    addresses = json.loads(subprocess.run([NODE, "--input-type=module", "-e", f"import {{ defaultInterface, shareAddresses }} from {(Path(__file__).parent.parent.parent.parent / 'src/lan-share.js').resolve().as_uri()!r}; import os from 'node:os'; "
                                           "console.log(JSON.stringify(shareAddresses({ SSH_CONNECTION: '10.11.12.13 50000 10.11.12.1 22' }, os.networkInterfaces(), await defaultInterface())))"],
                                          env=net_env, capture_output=True, text=True, timeout=20).stdout)
    print(f"Addresses offered: {[(item['address'], item['name'], item['label']) for item in addresses]}", flush=True)
    firewall = {"darwin": "Your Mac's firewall blocks all incoming connections", "linux": "ufw is active here"}.get(sys.platform)
    # Up but blocked on macOS (block all), up with the rule to add on Linux (ufw).
    started_note = {"darwin": "but it is blocked", "linux": "ufw is active here"}.get(sys.platform)
    choice = lambda item: f"{item['address']} · {item['name']} · {item['label']}"
    current = {}
    offset = len(output)
    os.write(master, b"n")
    if not addresses:
        wait_for("n on a machine without a network address says so", lambda: b"no network address to share on" in rendered(offset), 10)
    if addresses:
        current["address"] = addresses[0]["address"]
        wait_for("n asks before sharing, naming who can open it, each address with its interface and network, the default route's first and chosen, and what the firewall keeps out",
                 redrawn(lambda: any(f"Share node on :{port} on your network?" in line for line in screen()) and any(f"http://{current['address']}:{port}" in line for line in screen())
                         and any(f"▸ 1  {choice(addresses[0])}" in line for line in screen()) and all(any(choice(item) in line for line in screen()) for item in addresses[:9])
                         and (firewall is None or any(firewall in line for line in screen()))), 15)
        save_screen("services-share-dialog")
        if addresses[0]["via"] == "route":
            assert addresses[0]["label"] == "your network (default route)", addresses[0]
        if sys.platform == "darwin":
            calls = [json.loads(line) for line in (root / "net.jsonl").read_text().splitlines()]
            assert {"tool": "route", "args": ["-n", "get", "default"]} in calls, calls
            assert all(call["args"] in [["--getglobalstate"], ["--getblockall"]] for call in calls if call["tool"] == "socketfilterfw"), f"The firewall is only read: {calls}"
        shared = {}
        def started():
            match = re.search(rf"Sharing node at http://{re.escape(current['address'])}:(\d+)", "\n".join(screen()))
            if match: shared["port"] = int(match.group(1))
            return bool(match)
        def confirm(label):
            os.write(master, b"\r")
            # As over SSH in tmux nothing confirms the copy: the Copy panel shows the note with the address.
            wait_for(label, redrawn(lambda: started() and buffered(f"http://{current['address']}:{shared['port']}") and any("Services · shared on your network" in line for line in screen())
                                    and (started_note is None or any(started_note in line for line in screen()))), 15)
            save_screen("services-share-started")
            escape()
            wait_for("Esc closes the Copy panel; the view's note still names the address to open", redrawn(lambda: not any("Services · shared on your network" in line for line in screen()) and started()), 10)
        def network():
            match = re.search(rf"network +http://{re.escape(current['address'])}:(\d+)", "\n".join(screen()))
            # The share's own listener is this UI's process: it is no row of its own.
            return bool(match) and int(match.group(1)) == shared["port"] and f"⇄ http://{current['address']}:{shared['port']}" in row() \
                and not any("NurelCode (this UI)" in line for line in screen()) and (firewall is None or any(line.lstrip("│ ").startswith("firewall") for line in screen()))
        confirm("Confirmed, the share starts: its note names the address to open (and that the firewall blocks it, and how to allow it), which is copied")
        wait_for("The row and its details show the network URL, and the details the firewall", redrawn(network), 15)
        save_screen("services-shared")
        # A machine whose firewall refuses incoming connections on its network address (macOS's
        # "block all incoming connections") refuses this machine's own too: there the share's
        # listener is checked instead, and the Linux test node proves it reachable.
        listeners = lambda: subprocess.run(["lsof", "-nP", f"-iTCP@{current['address']}:{shared['port']}", "-sTCP:LISTEN", "-t"], capture_output=True, text=True).stdout.split()
        def opens_here(address):
            probe = socket.socket()
            probe.bind((address, 0))
            probe.listen(1)
            threading.Thread(target=lambda: (lambda pair: (pair[0].sendall(b"probe-ok"), pair[0].close()))(probe.accept()), daemon=True).start()
            try:
                with socket.create_connection((address, probe.getsockname()[1]), timeout=3) as client:
                    return client.recv(16) == b"probe-ok"
            except OSError:
                return False
            finally:
                probe.close()
        def reached():
            if not opens_here(current["address"]):
                print(f"This machine's firewall refuses connections to {current['address']}; the share listens there (lsof: pids {listeners()})", flush=True)
                return b"services-ok"
            print(f"Reached the service through the share at http://{current['address']}:{shared['port']}", flush=True)
            return urllib.request.urlopen(f"http://{current['address']}:{shared['port']}/", timeout=5).read()
        assert listeners() == [str(process.pid)], f"The UI's process does not listen on {current['address']}:{shared['port']}: {listeners()}"
        assert reached() == b"services-ok", "The share does not reach the service"
        def refused():
            if not opens_here(current["address"]):
                return not listeners()
            try:
                socket.create_connection((current["address"], shared["port"]), timeout=2).close()
                return False
            except OSError:
                return True
        offset = len(output)
        os.write(master, b"n")
        wait_for("n again stops sharing and closes the network port", redrawn(lambda: f"Stopped sharing node on :{port}".encode() in rendered(offset) and refused() and "⇄" not in row()), 10)
        offset = len(output)
        os.write(master, b"n")
        wait_for("n asks again", redrawn(lambda: any(f"Share node on :{port} on your network?" in line for line in screen())), 10)
        if len(addresses) > 1:
            # Another address is chosen with its number: the question names it.
            os.write(master, b"2")
            current["address"] = addresses[1]["address"]
            wait_for(f"2 chooses {choice(addresses[1])}", redrawn(lambda: any(f"▸ 2  {choice(addresses[1])}" in line for line in screen())
                                                                   and any(f"http://{current['address']}:{port}" in line for line in screen())), 10)
        confirm("Shared again, on the chosen address")
        wait_for("Shared again", redrawn(network), 15)
        assert listeners() == [str(process.pid)], f"The UI's process does not listen on {current['address']}:{shared['port']}: {listeners()}"
        assert reached() == b"services-ok"
    with socket.create_connection(("127.0.0.1", port), timeout=5) as client:
        client.sendall(b"GET / HTTP/1.0\r\n\r\n")
        assert b"services-ok" in client.recv(4096), "The listed server does not answer"
    offset = len(output)
    os.write(master, b"x")
    wait_for("x asks before stopping it", lambda: f"Stop node on :{port}?".encode() in rendered(offset), 10)
    os.write(master, b"\r")
    # The stop's note and the share's end (the next read of the ports) come in either order, each
    # replacing the other's line: each check notes which it saw.
    ended = f"Stopped sharing node on :{port} on your network: it no longer listens there"
    seen = set()
    def notes():
        lines = screen()
        seen.update(name for name, text in [("stop", f"Stopped node on :{port}"), ("share ended", ended)] if any(text in line for line in lines))
        return seen
    wait_for("Confirmed, it stops and leaves the list", redrawn(lambda: not row() and bool(notes())), 20)
    def closed():
        try:
            socket.create_connection(("127.0.0.1", port), timeout=2).close()
            return False
        except OSError:
            return True
    wait_for("Its port is closed", closed, 10)
    if addresses:
        wait_for("Its share ended by itself, the network port closed within seconds", redrawn(lambda: refused() and bool(notes())), 10)
        print(f"Notes seen: {sorted(seen)}", flush=True)
    escape()
    wait_for("Esc leaves the view", redrawn(lambda: not any(" SERVICES · " in line for line in screen())), 10)
    prompt_ready()
    command("/services")
    wait_for("/services opens the view, with nothing listening now", redrawn(lambda: any("Nothing of this project listens" in line for line in screen())), 15)
    escape()
    wait_for("Esc closes it again", redrawn(lambda: not any(" SERVICES · " in line for line in screen())), 10)
    prompt_ready()
    # Mission control makes room for the terminal too, and stays open beside it.
    leader(b"o")
    wait_for("Ctrl+X O opens Mission control", redrawn(lambda: any("mission control" in line for line in screen())), 15)
    leader(b"j")
    wait_for("Ctrl+X J docks the terminal beside Mission control, which stays", redrawn(lambda: any("TERMINAL" in line for line in right()) and any("mission control" in line for line in left())), 15)
    for letter in "echo from-mission-$((6*7))": os.write(master, letter.encode()); pump(0.02)
    os.write(master, b"\r")
    wait_for("The shell beside Mission control runs a command", redrawn(lambda: any("from-mission-42" in line for line in right())), 15)
    leader(b"j")
    escape()
    wait_for("Ctrl+X J gives Mission control the keys back: Esc closes it, the terminal stays docked", redrawn(lambda: not any("mission control" in line for line in screen()) and any("TERMINAL" in line for line in right())), 10)
    leader(b"j")
    wait_for("Ctrl+X J moves the keys into the terminal", redrawn(lambda: any(" chat " in line for line in right()) and not any("type here" in line for line in right())), 10)
    leader(b"q")
    wait_for("Ctrl+X Q hides it", redrawn(lambda: not any("TERMINAL" in line for line in screen())), 10)
    prompt_ready()
    check_screen_message()


def check_copy_paging(copied):
    original = (rows, columns)
    exact_frame(*original)
    offset = len(output)
    os.write(master, b"\r")
    wait_for("The long-command Copy panel opens", lambda: any(re.search(r"▸ 1  URL\b", line) for line in screen()), 10)
    exact_frame(24, 80)
    expected = {f"{index:03d}" for index in range(96)}
    before = len(copied())
    os.write(master, b"6")
    def command_copy():
        return next((item["input"] for item in copied()[before:] if item["tool"] == "tmux"
            and item["args"] == ["load-buffer", "-w", "-"]
            and set(re.findall(r"COPY_PAGE_(\d{3})", item["input"])) == expected), None)
    wait_for("The complete long command reaches the paste buffer", command_copy, 10)
    command = command_copy()
    assert b"?1000l" in output[offset:] and b"?1006l" in output[offset:], "The Copy panel must leave the mouse to the terminal"
    seen = set()
    pages = []
    def page(name):
        settle()
        save_screen("services-copy-" + name)
        markers = copy_markers(screen())
        seen.update(markers)
        pages.append({"frame": "services-copy-" + name, "markers": sorted(markers)})
        (root / "copy-pages.json").write_text(json.dumps({"pages": pages, "visible": sorted(seen)}, indent=2))
    page("long-before")
    for direction, key in [("up", b"\x1b[5~"), ("down", b"\x1b[6~")]:
        previous = tuple(screen()[7:])
        unchanged = 0
        # The fixture has fewer than 80 value lines. Stop at either edge only
        # after three unchanged views, without changing the PTY size mid-key.
        for index in range(80):
            os.write(master, key)
            for _ in range(3): pump(0.05)
            page(f"long-{direction}-{index:02d}")
            current = tuple(screen()[7:])
            unchanged = unchanged + 1 if current == previous else 0
            previous = current
            if unchanged >= 3: break
    assert seen == expected, f"The Copy panel hid command markers: {sorted(expected - seen)}"
    before = len(copied())
    os.write(master, b"\r")
    wait_for("Enter after paging still copies the same complete command", lambda: any(item["tool"] == "tmux"
        and item["args"] == ["load-buffer", "-w", "-"] and item["input"] == command for item in copied()[before:]), 10)
    settle()
    offset = len(output)
    escape()
    wait_for("The long-command panel closes and restores the mouse", lambda: b"?1000h" in output[offset:]
        and b"?1006h" in output[offset:] and not any("or c copies it" in line for line in screen())
        and any(" SERVICES · " in line for line in screen()), 10)
    exact_frame(*original)


def bind_lowest(sock):
    # A failed bind leaves the socket unbound, so the next port can be tried on it.
    for port in range(1024, 65536):
        try:
            return sock.bind(("127.0.0.1", port))
        except OSError:
            continue
    raise AssertionError("No free loopback port to bind")


def copy_markers(lines):
    # The long-value dialog at exactly 80x24: its items' rows lie between the status's last line and
    # the keys, value cells 8..75, the scrollbar in 76. A whole-screen reader put the scrollbar's thumb
    # between fragments of a wrapped marker and falsely lost five.
    text = "\n".join(lines)
    assert "or c copies it" in text and "Select the text below with the mouse" in text, "Paging dismissed the Copy panel or hid its status/keys"
    items = lines[next(i for i, line in enumerate(lines) if "while dragging." in line) + 1:next(i for i, line in enumerate(lines) if "or c copies it" in line)]
    assert len(lines) == 24 and items and all(len(line) == 80 for line in items), "Copy paging must use the exact 80x24 frame and show item rows"
    tracks = {index for line in items for index, char in enumerate(line) if char in "▀▄█"}
    assert tracks <= {76}, f"The Copy viewport moved: scrollbar columns {sorted(tracks)}"
    value = "".join(line[8:76].replace(" ", "") for line in items)
    assert not any(char in value for char in "▀▄█│"), "The reader included a scrollbar or border"
    return set(re.findall(r"COPY_PAGE_(\d{3})", value))


def block_colors(offset):
    # The colors of each half block (▀) drawn since `offset`, read from the raw frames: truecolor or
    # a 256-color index, foreground (the top pixel) and background (the bottom one).
    source = output[offset:].decode("utf8", errors="replace")
    found = {"fg": set(), "bg": set()}
    current = {"fg": None, "bg": None}
    for token in re.findall(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b.|[^\x1b]", source):
        if token.startswith("\x1b[") and token.endswith("m"):
            values = [int(value or "0") for value in token[2:-1].split(";") if value.isdigit() or value == ""]
            index = 0
            while index < len(values):
                key = {38: "fg", 48: "bg"}.get(values[index])
                if key and index + 4 < len(values) and values[index + 1] == 2:
                    current[key] = tuple(values[index + 2:index + 5])
                    index += 5
                    continue
                if key and index + 2 < len(values) and values[index + 1] == 5:
                    current[key] = ("indexed", values[index + 2])
                    index += 3
                    continue
                if values[index] == 0: current.update(fg=None, bg=None)
                index += 1
        elif token == "▀":
            found["fg"].add(current["fg"])
            found["bg"].add(current["bg"])
    return found


def pumped_urlopen(*args, **kwargs):
    # The gallery runs in the TUI process: keep draining its PTY while waiting for HTTP.
    import io, threading, urllib.request
    result = {}
    def receive():
        try:
            with urllib.request.urlopen(*args, **kwargs) as response:
                result["bytes"] = response.read()
        except BaseException as error:
            result["error"] = error
    thread = threading.Thread(target=receive, daemon=True)
    thread.start()
    while thread.is_alive():
        pump(0.025)
    thread.join()
    if "error" in result:
        raise result["error"]
    return io.BytesIO(result["bytes"])


def check_plugins():
    # /plugins lists NurelCode's plugins with their states (in this private home Blender is not
    # installed; the browser and Godot are ready on one found here, or not installed; image is
    # ready on its helper, and vision, video and mesh need a model). The selected plugin's details say
    # why it is in that state, what backs it and the tools agents get while it is ready. a on Blender
    # asks first, naming what it installs; Esc cancels it and nothing is installed. a on vision opens
    # the agent manager's model picker for image reading; Esc closes it with nothing changed. Esc then
    # leaves the view and the chat prompt has the keys again.
    wait_for("Session rendered", lambda: b"PTY-STRESS-MARKER" in rendered(), STARTUP)
    prompt_ready()
    command("/plugins")
    joined = lambda: "\n".join(screen())
    row = lambda name: next((line for line in screen() if re.search(r"[ ▸>]" + name + r"\s{2,}", line)), "")
    wait_for("/plugins lists every plugin with its state", redrawn(lambda: " PLUGINS " in joined() and "not installed" in row("blender")
        and re.search(r"(ready|not installed)", row("browser")) and re.search(r"(ready|not installed)", row("godot")) and "ready" in row("image") and all("needs a model" in row(name) for name in ["vision", "video", "mesh"])), 20)
    save_screen("plugins-list")
    os.write(master, b"j")
    wait_for("Blender's details say why it is not installed and what agents get once it is", redrawn(lambda: "nurelcode plugin add blender installs it into" in joined()
        and "main: workflow_blender · coder: workflow_blender (while ready)" in joined()), 10)
    os.write(master, b"a")
    wait_for("a asks before installing, naming what it installs", redrawn(lambda: "Add the blender plugin?" in joined() and "Installs the pinned Blender LTS" in joined()), 10)
    save_screen("plugins-add-confirm")
    escape()
    wait_for("Esc cancels the add and the view stays", redrawn(lambda: "Add the blender plugin?" not in joined() and " PLUGINS " in joined()), 10)
    for _ in range(10): pump(0.05)
    assert not list((root / "data" / "nurelcode" / "blender").glob("*/install.json")), "a cancelled add installs nothing"
    assert "not installed" in row("blender"), "the status stays not installed"
    save_screen("plugins-status")
    os.write(master, b"j")
    wait_for("Godot's details name what agents get while it is ready", redrawn(lambda: "main: workflow_godot · coder: workflow_godot (while ready)" in joined()), 10)
    os.write(master, b"j")
    wait_for("FFmpeg's details name what agents get while it is ready", redrawn(lambda: "main: workflow_video_compose, workflow_video_check · coder: workflow_video_compose, workflow_video_check (while ready)" in joined()), 10)
    os.write(master, b"j")
    wait_for("Image generation's details name the helper behind it and its tools", redrawn(lambda: "the text-to-image helper on image-local/painter" in joined()
        and "main: workflow_image · coder: workflow_image (while ready)" in joined() and "an image model, or Nurel Connect's @image role" in joined()), 10)
    save_screen("plugins-image")
    saved = registry_file.read_text()
    os.write(master, b"j")
    wait_for("Image reading's details say nothing reads images and how to change that", redrawn(lambda: "Main's model lan/glm takes no images" in joined() and "a vision model" in joined()), 10)
    os.write(master, b"a")
    wait_for("a on vision opens the model picker for image reading", redrawn(lambda: "Image reading · choose a model" in joined() and "ollama/eyes" in joined()), 20)
    save_screen("plugins-vision-picker")
    escape()
    wait_for("Esc closes the picker and the view stays", redrawn(lambda: "Image reading · choose a model" not in joined() and " PLUGINS " in joined()), 10)
    for _ in range(10): pump(0.05)
    assert registry_file.read_text() == saved, "a cancelled vision add changes nothing"
    os.write(master, b"j")
    wait_for("Video generation's details name the role the inference server must serve", redrawn(lambda: "No Nurel Connect gateway is set up here" in joined()
        and "Nurel Connect's @video role" in joined() and "workflow_video (while ready)" in joined()), 10)
    os.write(master, b"j")
    wait_for("Video editing's details name @video-edit", redrawn(lambda: "Nurel Connect's @video-edit role" in joined() and "workflow_video_edit (while ready)" in joined()), 10)
    os.write(master, b"j")
    wait_for("Image to 3D's details name @mesh", redrawn(lambda: "Nurel Connect's @mesh role" in joined() and "workflow_mesh (while ready)" in joined()), 10)
    save_screen("plugins-mesh")
    escape()
    wait_for("Esc leaves /plugins", redrawn(lambda: " PLUGINS " not in joined()), 10)
    prompt_ready()


def check_image_refresh():
    # Reopen changed bytes at one path and length, then inspect the real rendered pixels.
    wait_for("Native image cache session rendered", lambda: b"PTY-STRESS-MARKER" in rendered(), STARTUP)
    prompt_ready()
    leader(b"f")
    wait_for("Files panel lists the private cache image", redrawn(lambda: any("image-refresh.png" in line for line in panel_lines())), 15)
    for letter in "image-refresh.png": os.write(master, letter.encode()); pump(0.025)
    wait_for("The private cache image is selected", redrawn(lambda: any("search image-refresh.png" in line for line in panel_lines())), 10)
    before = len(output)
    os.write(master, b"\r")
    image_open = lambda: any("back to files" in line for line in panel_lines()) and sum(line.count("▀") >= 10 for line in panel_lines()) >= 3
    wait_for("The original red PNG opens in the actual Files image viewer", redrawn(image_open), 15)
    until = time.monotonic() + 0.3
    while time.monotonic() < until: pump(0.025)
    red = block_colors(before)
    red_present = (255, 0, 0) in red["fg"] or ("indexed", 196) in red["fg"] or ("indexed", 9) in red["fg"]
    green_present = (0, 255, 0) in red["fg"] or ("indexed", 46) in red["fg"] or ("indexed", 10) in red["fg"]
    assert red_present and not green_present, red
    escape()
    wait_for("Esc returns to the Files tree", redrawn(lambda: not any("back to files" in line for line in panel_lines())), 10)
    (root / "project" / "image-refresh.png").write_bytes(image_versions[1])
    assert (root / "project" / "image-refresh.png").read_bytes() == image_versions[1]
    offset = len(output)
    os.write(master, b"\r")
    wait_for("The overwritten same-length PNG is reopened", redrawn(image_open), 15)
    until = time.monotonic() + 0.6
    while time.monotonic() < until: pump(0.025)
    green = block_colors(offset)
    fresh = (0, 255, 0) in green["fg"] or ("indexed", 46) in green["fg"] or ("indexed", 10) in green["fg"]
    receipt = {"file": str(root / "project" / "image-refresh.png"), "samePNGByteLength": len(image_versions[0]) == len(image_versions[1]), "PNGBytes": len(image_versions[0]),
        "originalRedPositive": red_present, "secondGreenVisible": fresh,
        "firstColors": {key: [list(value) if isinstance(value, tuple) else value for value in values] for key, values in red.items()},
        "secondColors": {key: [list(value) if isinstance(value, tuple) else value for value in values] for key, values in green.items()}}
    (root / "cache-result.json").write_text(json.dumps(receipt, indent=2))
    save_screen("cache-after-overwrite")
    leader(b"q")
    prompt_ready()
    assert fresh, "The actual viewer retained the old decoded pixels after a same-length PNG overwrite"
    steps.append("Reopening the overwritten PNG displays its new green pixels")
    trace = [json.loads(line) for line in (root / "trace.jsonl").read_text().splitlines()[trace_start:]]
    assert not any(item.get("event") == "request" for item in trace), "Image refresh started a model turn"
    steps.append("Image refresh leaves the model request log unchanged")


def check_screens_gallery():
    # Main checks the fixture's page for its team task with the app view. The screenshot's record
    # names the task, its review and what the page reported; /screens lists it under the task and
    # its review round with a preview in half blocks (256 colors here: red over blue) and what was
    # asked and reported beside it. The reviewer's own shot of the candidate it reviews (served from
    # its review checkout by the setup) is listed under the same review round, with that commit. z
    # zooms the shot to the whole view and back (Esc unzooms first). Over SSH, o asks, then shares
    # the review gallery on this machine's network address (as /services shares a service) and
    # shows and copies that address with its token (OSC 52, in the Copy panel); the page answers
    # there, and o again stops the share. Without a network address, o gives the gallery's
    # localhost address with its forward command instead. The page serves the shot with its token
    # only; /services lists the gallery with its forward command. t opens the task's details, whose
    # screenshots (i) lead back; the Workflow view's task row counts them and i opens them; Enter
    # shows the shot in the Files panel's image viewer with its record, where z zooms too; image
    # paste into the chat still attaches afterwards.
    import getpass, socket, threading, urllib.error, urllib.request
    state = screens_state
    wait_for("Session rendered", lambda: b"PTY-STRESS-MARKER" in rendered(), STARTUP)
    prompt_ready()
    offset = command(f"View fixture app http://127.0.0.1:{page_port}/ {state['task']}")
    wait_for("Main's app view call finishes", lambda: b"VIEW-DONE" in rendered(offset), 120)
    records = [json.loads(path.read_text()) for path in (root / "project" / ".nurel" / "screenshots").glob("view-*.json")]
    assert len(records) == 2, records
    record = next(item for item in records if item["agent"] == "nurel")
    assert (record["agent"], record["task"]["id"], record["review"]["id"], record["review"]["round"]) == ("nurel", state["task"], state["review"], state["round"]), record
    assert any("SG-CONSOLE-ERROR" in text for text in record["consoleErrors"]), record["consoleErrors"]
    reviewed = next(item for item in records if item["agent"] == "code-review")
    assert (reviewed["id"], reviewed["source"], reviewed["task"]["id"], reviewed["review"]["id"], reviewed["candidate"]["commit"], reviewed["serve"]["command"], reviewed["title"]) \
        == (state["reviewShot"], "review", state["task"], state["review"], state["candidate"], state["serve"], "SG-REVIEW candidate page"), reviewed
    prompt_ready()
    offset = command("/screens")
    listed = lambda: any(" SCREENS · " in line for line in screen()) and any("SG-LOGIN" in line for line in screen()) \
        and any(f"review {state['round']} · code-review" in line for line in screen())
    wait_for("/screens lists the shot under its task and review round", redrawn(listed), 20)
    wait_for("Its preview is drawn in half blocks", redrawn(lambda: sum(line.count("▀") >= 10 for line in screen()) >= 4), 20)
    colors = block_colors(offset)
    assert ((255, 0, 0) in colors["fg"] or ("indexed", 196) in colors["fg"]) and ((0, 0, 255) in colors["fg"] or ("indexed", 21) in colors["fg"]), colors
    save_screen("screens-gallery")
    os.write(master, b"l")
    wait_for("l pins the current capture", redrawn(lambda: any("Pinned" in line for line in screen())), 8)
    os.write(master, b"l")
    wait_for("l resumes following live captures", redrawn(lambda: any("Live" in line and "256 colors" in line for line in screen())), 8)
    text = "\n".join(screen())
    for expected in ["Is the fixture page red over blue?", "SG-CONSOLE-ERROR", "256 colors", "under review", "full size", "zoom", f"code-review · {state['candidate'][:7]}"]:
        assert expected in text, f"/screens does not show {expected}"
    # z: the picture alone in the whole view, many more rows and columns of blocks; z goes back, and
    # zoomed, Esc unzooms rather than leaving.
    blocks = lambda: [line.count("▀") for line in screen()]
    before = blocks()
    zoomed = lambda: not any("SG-LOGIN" in line for line in screen()) and not any("Is the fixture page red over blue?" in line for line in screen()) \
        and any("unzoom" in line for line in screen()) and sum(count >= 100 for count in blocks()) >= 30
    os.write(master, b"z")
    wait_for("z zooms the shot to the whole view, without the list or its record", redrawn(zoomed), 15)
    save_screen("screens-gallery-zoomed")
    assert sum(count >= 10 for count in blocks()) > sum(count >= 10 for count in before), (before, blocks())
    os.write(master, b"z")
    wait_for("z goes back to the list and the record", redrawn(lambda: listed() and any("Is the fixture page red over blue?" in line for line in screen())), 15)
    os.write(master, b"z")
    wait_for("z zooms it again", redrawn(zoomed), 15)
    escape()
    wait_for("Esc unzooms and stays in /screens", redrawn(lambda: listed() and any("Is the fixture page red over blue?" in line for line in screen())), 15)
    # The shot's frame is an image of the image library (src/image-library.js), kept by its content:
    # its id, and the caption a vision model wrote (seeded here, with the model named), show beside
    # it after r; e asks for its tags, which are kept in the library and shown there too.
    import hashlib
    frame = root / "project" / ".nurel" / "screenshots" / record["frames"][0]
    digest = hashlib.sha256(frame.read_bytes()).hexdigest()
    index = root / "project" / ".nurel" / "images" / "index.jsonl"
    events = [json.loads(line) for line in index.read_text().splitlines()]
    image_id = next(event["record"]["id"] for event in events if event.get("op") == "add" and event["record"]["hash"] == digest)
    assert (root / "project" / ".nurel" / "images" / f"{digest}.png").stat().st_ino == frame.stat().st_ino, "The library keeps the frame by a hard link"
    with index.open("a") as handle:
        handle.write(json.dumps({"v": 1, "op": "set", "hash": digest, "caption": {"status": "done", "text": "SG-CAPTION red band over a blue band", "tags": ["sg-bands"], "ocr": "", "model": "fixture/vision", "at": 1}}) + "\n")
    wait_for("/screens picks up the caption and image id without manual refresh", redrawn(lambda: any(f"{image_id} · screenshot" in line for line in screen())
        and any("SG-CAPTION" in line for line in screen()) and any("fixture/vision" in line for line in screen()) and any("sg-bands" in line for line in screen())), 15)
    os.write(master, b"e")
    wait_for("e asks for the image's tags", redrawn(lambda: any(f"{image_id} · your tags" in line for line in screen())), 10)
    os.write(master, b"sg-hero login")
    time.sleep(0.3)
    os.write(master, b"\r")
    wait_for("The tags are kept and shown beside the picture", redrawn(lambda: not any(f"{image_id} · your tags" in line for line in screen()) and any(f"{image_id} · screenshot · #sg-hero #login sg-bands" in line for line in screen())), 15)
    assert any(json.loads(line).get("op") == "set" and json.loads(line).get("tags") == ["sg-hero", "login"] for line in index.read_text().splitlines()), "The tags are not in the library's index"
    save_screen("screens-gallery-tags")
    wait_for("/screens still lists the shot under its task", redrawn(listed), 10)
    # The reviewer's shot, under the same review round: the candidate it shows and how it was served.
    offset = len(output)
    os.write(master, b"j")
    chosen = lambda: any("commit" in line and f"{state['candidate'][:10]} · served by" in line for line in screen()) and any("by code-review in its review checkout" in line for line in screen()) \
        and any("SG-REVIEW candidate page" in line for line in screen()) and any("Is the candidate's login page shown?" in line for line in screen())
    wait_for("j selects the reviewer's shot of the candidate, with its commit and serve command", redrawn(chosen), 15)
    wait_for("Its preview shows the candidate's green page", redrawn(lambda: sum(line.count("▀") >= 10 for line in screen()) >= 4
        and ((0, 255, 0) in block_colors(offset)["fg"] or ("indexed", 46) in block_colors(offset)["fg"])), 20)
    save_screen("screens-gallery-review")
    os.write(master, b"k")
    wait_for("k goes back to main's shot", redrawn(lambda: any("Is the fixture page red over blue?" in line for line in screen())), 15)
    # Over SSH, o offers the review gallery on this machine's network address, as NurelCode chooses
    # it (src/lan-share.js shareAddresses, the first one), after asking.
    lan = subprocess.run([NODE, "--input-type=module", "-e", f"import {{ defaultInterface, shareAddresses }} from {(Path(__file__).parent.parent.parent.parent / 'src/lan-share.js').resolve().as_uri()!r}; import os from 'node:os'; "
                          "console.log(shareAddresses({ SSH_CONNECTION: '10.11.12.13 50000 10.11.12.1 22' }, os.networkInterfaces(), await defaultInterface())[0]?.address ?? '')"], capture_output=True, text=True, timeout=20).stdout.strip()
    offset = len(output)
    os.write(master, b"o")
    found = {}
    def copied(pattern):
        # The address as the OSC 52 clipboard write carries it, whole however the panel wraps it.
        # Only a write that has ended (its ST): one still arriving is not whole base64 yet.
        for match in re.finditer(rb"\x1b\]52;c;([A-Za-z0-9+/=]+)(?:\x1b\\|\x07)", output[offset:]):
            address = re.fullmatch(pattern, base64.b64decode(match.group(1)).decode("utf8", errors="replace"))
            if address:
                found.update(port=int(address.group(1)), token=address.group(2), url=address.group(0))
                return True
        return False
    if lan:
        wait_for("Over SSH, o asks before sharing the review gallery on this machine's network address", lambda: b"Open the review gallery on your network?" in rendered(offset) and f"http://{lan}:".encode() in rendered(offset), 15)
        os.write(master, b"\r")
        wait_for("Confirmed, the gallery's network address with its token is copied (OSC 52)", lambda: copied(rf"http://{re.escape(lan)}:(\d+)/\?t=([A-Za-z0-9_-]+)#view-\d+-[0-9a-f]{{8}}"), 15)
        # The panel wraps its status line: each part is matched on its own line.
        wait_for("The Copy panel shows that address, how long it is shared, and that it went to the terminal as OSC 52", redrawn(lambda: any(found["url"][:40] in line for line in screen())
            and any(f"Shared on {lan}:{found['port']} while NurelCode runs; o again stops it." in line for line in screen()) and any("Sent to your terminal as a clipboard" in line for line in screen())), 10)
        save_screen("screens-gallery-shared")
        escape()
        wait_for("Esc closes the Copy panel", redrawn(lambda: not any("Sent to your terminal as a clipboard" in line for line in screen())), 10)
        # As for a /services share: where this machine's firewall refuses its own network address,
        # the gallery's listener there is checked instead.
        listeners = lambda: subprocess.run(["lsof", "-nP", f"-iTCP@{lan}:{found['port']}", "-sTCP:LISTEN", "-t"], capture_output=True, text=True).stdout.split()
        probe = socket.socket()
        probe.bind((lan, 0))
        probe.listen(1)
        threading.Thread(target=lambda: (lambda pair: (pair[0].sendall(b"probe-ok"), pair[0].close()))(probe.accept()), daemon=True).start()
        try:
            with socket.create_connection((lan, probe.getsockname()[1]), timeout=3) as client:
                open_here = client.recv(16) == b"probe-ok"
        except OSError:
            open_here = False
        probe.close()
        assert listeners() == [str(process.pid)], f"The UI's process does not listen on {lan}:{found['port']}: {listeners()}"
        assert "0.0.0.0" not in subprocess.run(["lsof", "-nP", "-a", "-p", str(process.pid), "-iTCP", "-sTCP:LISTEN"], capture_output=True, text=True).stdout.replace(f"{lan}:", ""), "The gallery listens on every interface"
        if open_here:
            shared_page = pumped_urlopen(found["url"], timeout=10).read().decode()
            assert "SG-LOGIN render the login page" in shared_page, shared_page[:2000]
            try:
                pumped_urlopen(f"http://{lan}:{found['port']}/", timeout=10)
                raise AssertionError("The shared gallery served its page without its token")
            except urllib.error.HTTPError as error:
                assert error.code == 403, error.code
        print(f"Reached the review gallery at http://{lan}:{found['port']}" if open_here else f"This machine's firewall refuses connections to {lan}; the gallery listens there", flush=True)
        offset = len(output)
        os.write(master, b"o")
        wait_for("o again stops sharing the gallery and closes its network port", redrawn(lambda: b"Stopped sharing the review gallery" in rendered(offset) and not listeners()), 10)
        # The network address expires on unshare. Ask for the independent local address.
        offset = len(output)
        os.write(master, b"g")
    wait_for("The gallery copies its localhost address for forwarding", lambda: copied(r"http://localhost:(\d+)/\?t=([A-Za-z0-9_-]+)#view-\d+-[0-9a-f]{8}"), 15)
    gallery_forward = f"ssh -L {found['port']}:localhost:{found['port']} {getpass.getuser()}@10.11.12.1"
    wait_for("The Copy panel shows the forward command and any sharing limitation", redrawn(lambda: any("Sent to your terminal as a clipboard write (OSC 52)" in line for line in screen())
        and any(gallery_forward in line for line in screen()) and (lan or any("no network address to share the review gallery on" in line for line in screen()))), 10)
    escape()
    wait_for("Esc closes the Copy panel", redrawn(lambda: not any("Sent to your terminal as a clipboard write" in line for line in screen())), 10)
    page = pumped_urlopen(f"http://127.0.0.1:{found['port']}/?t={found['token']}", timeout=10).read().decode()
    assert "SG-LOGIN render the login page" in page and "/shot/view-" in page and "SG-CONSOLE-ERROR" in page, page[:2000]
    review_card = page.partition(f'id="{state["reviewShot"]}"')[2].partition("</article>")[0]
    details = " ".join(re.sub(r"<[^>]+>", " ", review_card).split())
    assert re.search(rf"Candidate {state['candidate'][:10]}\s*, served by", details), "The reviewer's gallery card is missing its candidate or server"
    shot = re.search(r'href="(/shot/view-[^"]+)"', review_card).group(1).replace("&amp;", "&")
    assert pumped_urlopen(f"http://127.0.0.1:{found['port']}{shot}", timeout=10).read().startswith(b"\x89PNG"), "The gallery does not serve the shot"
    for target in ["/", "/shot/" + shot.split("/")[-1].split("?")[0]]:
        try:
            pumped_urlopen(f"http://127.0.0.1:{found['port']}{target}", timeout=10)
            raise AssertionError(f"The gallery served {target} without its token")
        except urllib.error.HTTPError as error:
            assert error.code == 403, error.code
    os.write(master, b"t")
    wait_for("t opens the task's details with its screenshots", redrawn(lambda: any("2 · i opens them" in line for line in screen())), 15)
    os.write(master, b"i")
    wait_for("i in its details opens /screens again", redrawn(lambda: listed() and not any("i opens them" in line for line in screen())), 15)
    escape()
    wait_for("Esc leaves /screens", redrawn(lambda: not any(" SCREENS · " in line for line in screen())), 10)
    prompt_ready()
    command("/services")
    forward = f"ssh -L {found['port']}:localhost:{found['port']} {getpass.getuser()}@10.11.12.1"
    wait_for("/services lists the review gallery with the command that forwards it", redrawn(lambda: any("review gallery" in line for line in screen()) and any(forward in line for line in screen())), 20)
    escape()
    wait_for("Esc leaves /services", redrawn(lambda: not any(" SERVICES · " in line for line in screen())), 10)
    prompt_ready()
    command("/workflow")
    wait_for("The Workflow view's task row counts its screenshots", redrawn(lambda: any("screens 2" in line and "▣" in line for line in screen())), 20)
    os.write(master, b"i")
    wait_for("i there opens /screens", redrawn(listed), 15)
    os.write(master, b"\r")
    viewer = lambda: any(".nurel/screenshots/view-" in line for line in screen()) and sum(line.count("▀") >= 10 for line in screen()) >= 3 \
        and any("SG-CONSOLE-ERROR" in line for line in screen())
    wait_for("Enter shows the shot in the Files panel's image viewer, its record beside it", redrawn(viewer), 20)
    save_screen("screens-files")
    # Docked beside the chat the panel is narrow: its picture keeps its width-limited size, the record goes.
    os.write(master, b"z")
    wait_for("z zooms the Files panel's picture over its record", redrawn(lambda: not any("SG-CONSOLE-ERROR" in line for line in screen()) and any("unzoom" in line for line in panel_lines())
        and sum(line.count("▀") >= 10 for line in panel_lines()) >= 10), 15)
    escape()
    wait_for("Esc unzooms it, still in the image viewer", redrawn(viewer), 15)
    escape()
    wait_for("Esc goes back to the Files tree", redrawn(lambda: not any("back to files" in line for line in screen()) and any("type to search files" in line or "search " in line for line in screen())), 10)
    escape()
    prompt_ready()
    # Image paste into the chat prompt still works after the views zoomed: a pasted image path attaches.
    picture = sorted((root / "project" / ".nurel" / "screenshots").glob("view-*.png"))[0]
    os.write(master, b"\x1b[200~" + str(picture).encode() + b"\x1b[201~")
    wait_for("A pasted image path attaches [Image 1] to the chat draft after zooming", lambda: (lambda state: not state.get("open") and state.get("focused") is True and state.get("text") == "[Image 1] ")(focus_state()), 15)
    wait_for("The chat shows [Image 1]", redrawn(lambda: any("[Image 1]" in line for line in screen())), 10)
    for _ in range(12):
        if focus_state().get("text") == "": break
        os.write(master, b"\x7f")
        pump(0.1)
    prompt_ready()


def check_btw():
    # /btw docks a side panel beside the chat like the Files panel. A question typed inline in the
    # chat never reaches main (the trace check at the end of the screens run sees no chat request);
    # the panel docks with the chat keeping the keys. Pinned, a follow-up from the panel or the
    # chat joins it and it outlasts a full-screen view; Esc closes it. The fixture's council
    # can answer in separate sessions.
    prompt_ready()
    command("/btw Inline check")
    wait_for("Inline /btw docks the side panel beside the chat", redrawn(lambda: any("Q: Inline check" in line for line in panel_lines())
        and any("^x w or click to use" in line for line in panel_lines())), 20)
    save_screen("btw-docked")
    lines = screen()
    assert any("PTY-STRESS-MARKER" in line[:columns // 2] for line in lines), "The docked side panel covered the chat"
    assert not any("Inline check" in line[:columns - max(56, columns // 2)] for line in lines), "The inline question reached main's chat"
    # A server error would print over the TUI.
    assert b"inline-commands-plugin.js" not in rendered(), "The refused inline question printed an error over the TUI"
    for letter in "draft words": os.write(master, letter.encode()); pump(0.04)
    wait_for("The chat takes typing beside the side panel", lambda: focus_state().get("text") == "draft words")
    leader(b"w")
    wait_for("Ctrl+X W moves the keys into the side panel", redrawn(lambda: not any("click to use" in line for line in panel_lines()) and any("ask more" in line for line in panel_lines())))
    os.write(master, b"p")
    wait_for("p pins the side panel", redrawn(lambda: any("/btw · pinned" in line for line in panel_lines())))
    offset = len(output)
    os.write(master, b"a")
    wait_for("a asks a follow-up from the panel", lambda: b"a side question" in rendered(offset))
    command("Follow-up check")
    wait_for("The follow-up joins the pinned panel", redrawn(lambda: any("Q: Inline check" in line for line in panel_lines()) and any("Q: Follow-up check" in line for line in panel_lines())), 20)
    leader(b"w")
    wait_for("Ctrl+X W in the panel gives the keys back, draft kept", lambda: focus_state().get("text") == "draft words")
    for _ in "draft words": os.write(master, b"\x7f"); pump(0.03)
    prompt_ready()
    command("/mission")
    wait_for("Mission control covers the pinned panel", redrawn(lambda: any("AGENTS" in line for line in screen()) and not any("Q: Inline check" in line for line in screen())))
    os.write(master, b"\x1b")
    wait_for("The pinned panel returns after Mission control", redrawn(lambda: not any("AGENTS" in line for line in screen()) and any("Q: Follow-up check" in line for line in panel_lines())))
    prompt_ready()
    command("/btw Third check")
    wait_for("An inline follow-up joins the pinned panel", redrawn(lambda: all(any(f"Q: {name} check" in line for line in panel_lines()) for name in ["Inline", "Follow-up", "Third"])), 20)
    assert b"inline-commands-plugin.js" not in rendered(), "The refused inline question printed an error over the TUI"
    leader(b"w")
    wait_for("Back in the side panel", redrawn(lambda: not any("click to use" in line for line in panel_lines())))
    os.write(master, b"\x1b")
    wait_for("Esc closes the side panel", redrawn(lambda: not any("Q: Third check" in line for line in screen())), 30)
    prompt_ready()
    offset = command("/btw")
    wait_for("/btw alone opens the side question prompt", lambda: b"a side question" in rendered(offset))
    command("Quick check")
    wait_for("Asked from the prompt, the panel takes the keys", redrawn(lambda: any("Q: Quick check" in line for line in panel_lines()) and not any("click to use" in line for line in panel_lines())), 20)
    os.write(master, b"x")
    wait_for("x closes the side panel", redrawn(lambda: not any("Q: Quick check" in line for line in screen())), 30)


def check_goal():
    # /goal and a statement typed in the chat sets the goal at once and never becomes a chat message:
    # a toast confirms it, and the idle main is woken once, in the user's words, to propose acceptance
    # criteria. /goal alone offers a choice of targets, and its statement
    # takes the same path; once there is a goal it opens the goal dialog, with Set a new goal.
    def turns(start):
        # Main's turns since start: each a request with tools, and whether the session went idle after the last.
        trace = [json.loads(line) for line in (root / "trace.jsonl").read_text().splitlines()[start:]]
        requests = [index for index, item in enumerate(trace) if item.get("event") == "request" and item.get("tools")]
        return len(requests), bool(requests) and any(item.get("event") == "idle" for item in trace[requests[-1]:])
    start = len((root / "trace.jsonl").read_text().splitlines())
    prompt_ready()
    offset = command("/goal")
    wait_for("/goal offers saved, suggested and custom targets", lambda: all(name in rendered(offset) for name in [b"Choose a saved goal", b"Ask Main to suggest goals", b"Write a new goal"]))
    offset = command("Write a new goal")
    wait_for("Custom opens the goal statement", lambda: b"set a new goal" in rendered(offset))
    offset = command("Dialog goal check")
    wait_for("The dialog's goal is set and confirmed", lambda: b"Goal G1 set: Dialog goal check" in rendered(offset), 20)
    wait_for("The idle main is woken once for criteria", lambda: turns(start) == (1, True), 30)
    prompt_ready()
    offset = command("/goal Inline goal check")
    wait_for("An inline /goal is set and confirmed at once", lambda: b"Goal G2 set: Inline goal check" in rendered(offset), 20)
    wait_for("The idle main is woken once more", lambda: turns(start) == (2, True), 30)
    # A wake is NurelCode's synthetic part, not the user's words, and the runtime's chat does not draw
    # it (the toasts tell the user): each wake's request carried its goal's statement to main.
    goals = [item.get("goal") for item in map(json.loads, (root / "trace.jsonl").read_text().splitlines()[start:]) if item.get("event") == "request" and item.get("tools")]
    assert goals == ["G1: Dialog goal check", "G2: Inline goal check"], ("Main was told of each goal", goals)
    lines = redrawn(screen)()
    save_screen("goal-set")
    assert not any("/goal Inline goal check" in line or "/goal Dialog goal check" in line for line in lines), "A /goal line reached main's chat"
    assert b"inline-commands-plugin.js" not in rendered(), "The refused /goal printed an error over the TUI"
    goal = json.loads((root / "project" / ".nurel" / "goal.json").read_text())
    assert goal["goal"]["id"] == "G2" and goal["goal"]["statement"] == "Inline goal check" and "criteriaAsk" not in goal["goal"], goal["goal"]
    prompt_ready()
    command("/goal")
    wait_for("/goal alone opens the goal dialog with Set a new goal", redrawn(lambda: any("Set a new goal" in line for line in screen()) and any("Goal G2" in line for line in screen())))
    save_screen("goal-dialog")
    os.write(master, b"\x1b")
    wait_for("Esc closes the goal dialog", redrawn(lambda: not any("Set a new goal" in line for line in screen())))
    prompt_ready()
    offset = command("/finish-level")
    wait_for("Finish level links to goal selection", lambda: b"Choose a goal or manage Swarm" in rendered(offset))
    offset = command("Choose a goal")
    wait_for("Swarm shows its target", lambda: b"Start Swarm on G2" in rendered(offset))
    offset = command("Choose a saved")
    wait_for("The previous goal is available", lambda: b"Dialog goal check" in rendered(offset))
    offset = command("Dialog goal")
    wait_for("The preview names the goal being archived", lambda: b"Archive G2" in rendered(offset))
    assert json.loads((root / "project" / ".nurel" / "goal.json").read_text())["goal"]["id"] == "G2"
    offset = command("Archive G2")
    wait_for("A fresh copy can start Swarm", lambda: b"Start Swarm on G3" in rendered(offset))
    dialog_ready()
    save_screen("swarm-goal")
    escape()
    prompt_ready()
    assert turns(start) == (2, True), "Opening the picker or copying a goal submitted a chat"
    offset = command("/swarm")
    wait_for("The swarm command targets the fresh goal", lambda: b"Start Swarm on G3" in rendered(offset))
    command("Start Swarm")
    wait_for("Swarm starts exactly one Main turn", lambda: turns(start) == (3, True), 30)
    prompt_ready()
    offset = command("/swarm")
    wait_for("Swarm can be stopped", lambda: b"Turn off Swarm for G3" in rendered(offset))
    command("Turn off Swarm")
    wait_for("Turning off Swarm leaves the goal in place", lambda: "swarm" not in json.loads((root / "project" / ".nurel" / "goal.json").read_text())["goal"])
    assert turns(start) == (3, True), "Stopping Swarm submitted a chat"
    prompt_ready()
    config = root / "config" / "nurelcode"
    default = config / "theme.json"
    before = default.read_bytes() if default.exists() else None
    offset = command("/themes")
    wait_for("The picker offers a session override", lambda: b"Use default theme" in rendered(offset))
    dialog_ready()
    command("Paper")
    session_files = config / "session-themes"
    wait_for("Paper was saved for this session", lambda: any(json.loads(item.read_text()).get("theme") == "paper" for item in session_files.glob("*.json")))
    assert (default.read_bytes() if default.exists() else None) == before
    probe_until(lambda state: state.get("theme") == "paper", "The session did not adopt Paper")
    prompt_ready()
    leader(b"n")
    probe_until(lambda state: state.get("theme") == "nurelcode", "New chat inherited the previous session theme")
    prompt_ready()
    command("/sessions")
    wait_for("The session can be reopened", redrawn(lambda: any("pin/unpin" in line for line in screen())))
    dialog_ready()
    os.write(master, b"\r")
    probe_until(lambda state: not state["open"] and state.get("theme") == "paper", "Reopened session did not restore Paper")
    prompt_ready()
    offset = command("/themes")
    wait_for("The session picker reopens", lambda: b"Use default theme" in rendered(offset))
    dialog_ready()
    os.write(master, b"\x1b[B")
    probe_until(lambda state: state.get("theme") != "paper", "The session did not preview a different theme")
    escape()
    probe_until(lambda state: not state["open"] and state.get("theme") == "paper", "Esc did not restore the session theme")
    assert json.loads((session_files / (session + ".json")).read_text())["theme"] == "paper"
    prompt_ready()
    offset = command("/themes")
    wait_for("A session can return to its default", lambda: b"Use default theme" in rendered(offset))
    dialog_ready()
    command("Use default theme")
    wait_for("The session override was cleared", lambda: not list(session_files.glob("*.json")))
    probe_until(lambda state: state.get("theme") == "nurelcode", "Default theme did not return")
    prompt_ready()
    goal_file = root / "project" / ".nurel" / "goal.json"
    offset = command("/relentless")
    wait_for("Run controls are available for a confirmed goal", lambda: b"Start Relentless" in rendered(offset))
    dialog_ready()
    offset = command("Start Relentless")
    if scenario == "screens":
        # Side questions create a team store even in this solo fixture. Without a coder and a
        # reviewer, sending another Main message alone cannot start a run. --goals has both.
        wait_for("Relentless explains the missing team setup", lambda: b"Check /agents" in rendered(offset))
        assert "relentless" not in json.loads(goal_file.read_text())["goal"]
        assert turns(start) == (3, True), "A refused run submitted a chat"
        escape()
        prompt_ready()
        return
    wait_for("Relentless starts attached", lambda: json.loads(goal_file.read_text())["goal"].get("relentless", {}).get("overnight") is False)
    prompt_ready()
    offset = command("/relentless")
    wait_for("Progress includes the automatic turn budget", lambda: b"automatic turns" in rendered(offset))
    dialog_ready()
    command("Turn off Relentless")
    wait_for("The run is off", lambda: "relentless" not in json.loads(goal_file.read_text())["goal"])
    prompt_ready()
    offset = command("/relentless")
    wait_for("Overnight work has a separate opt-in", lambda: b"Run overnight" in rendered(offset))
    dialog_ready()
    command("Run overnight")
    run = lambda: json.loads(goal_file.read_text())["goal"].get("relentless", {})
    wait_for("Overnight starts directly with eight hours", lambda: run().get("overnight") and run()["minutes"] == 480)
    assert [run()[field] for field in ("turns", "tokens", "retries")] == [96, 4000000, 6]
    prompt_ready()
    offset = command("/relentless")
    wait_for("Overnight reports its time and turn budget", lambda: b"480 min left" in rendered(offset) and b"0/96 automatic turns" in rendered(offset))
    wait_for("Overnight separates budget usage and cache reads", lambda: b"0/4,000,000 budget tokens" in rendered(offset) and b"cached input tokens excluded" in rendered(offset))
    dialog_ready()
    command("Turn off Relentless")
    wait_for("Overnight is off", lambda: not run())

    prompt_ready()
    offset = command("/research")
    wait_for("Research opens the same budget choices directly", lambda: b"Start research" in rendered(offset) and b"Research overnight" in rendered(offset))
    dialog_ready()
    escape()
    prompt_ready()
    assert not run(), "Viewing or dismissing /research started a run"
    offset = command("/relentless")
    wait_for("Research has its own opt-in", lambda: b"Research mode" in rendered(offset))
    dialog_ready()
    offset = command("Research mode")
    wait_for("Research offers attached and overnight budgets", lambda: b"Start research" in rendered(offset) and b"Research overnight" in rendered(offset))
    dialog_ready()
    assert not run(), "Opening research options started a run"
    command("Research overnight")
    wait_for("Research starts on the overnight budget", lambda: run().get("research") and run()["overnight"] and run()["minutes"] == 480)
    prompt_ready()
    offset = command("/swarm")
    wait_for("Swarm points to Research instead of offering a conflicting toggle", lambda: b"Research manages Swarm" in rendered(offset))
    dialog_ready()
    offset = command("Research manages Swarm")
    wait_for("The run identifies Research and its budget", lambda: b"Relentless Research" in rendered(offset) and b"0/96 automatic turns" in rendered(offset))
    dialog_ready()
    command("Turn off Relentless")
    wait_for("Research is off", lambda: not run())

    def edit_overnight():
        prompt_ready()
        offset = command("/relentless")
        wait_for("Overnight limits can be edited", lambda: b"Set overnight limits" in rendered(offset))
        dialog_ready()
        offset = command("Set overnight limits")
        wait_for("The overnight prompt shows all four limits", lambda: b"minutes  turns  tokens  retries" in rendered(offset))
        probe_until(lambda state: state.get("focused") and state.get("text") == "480 96 4000000 6", "Overnight limits were not prefilled")

    edit_overnight()
    escape()
    prompt_ready()
    assert not run(), "Esc authorized overnight work"
    edit_overnight()
    os.write(master, b"\x15")
    probe_until(lambda state: state.get("text") == "", "The overnight field did not clear")
    command("0")
    wait_for("Zero removes all three budgets and preserves the pause", lambda: run().get("overnight")
             and [run()[field] for field in ("minutes", "turns", "tokens", "retries", "until")] == [0, 0, 0, 6, None])
    prompt_ready()
    offset = command("/relentless")
    wait_for("Open-ended usage stays visible", lambda: b"no deadline" in rendered(offset) and b"0/unlimited budget tokens" in rendered(offset))
    dialog_ready()
    command("Turn off Relentless")
    wait_for("The open-ended run stops", lambda: not run())
    assert turns(start) == (3, True), "Changing modes during quiet time submitted a chat"


def check_changes(notes):
    # The Changes view lists edits to committed files on the fixture's branch: Enter opens the
    # first one's diff, n and p move between its hunks, a click opens another file's diff and Esc
    # steps back out. The repository is made while the UI runs, so the runtime keeps its non-git
    # project (its git file listing is slow on a busy machine) and the view reads it with local
    # git, as it does whenever this machine holds the project folder.
    plain_git = {**{key: value for key, value in os.environ.items() if not key.startswith("GIT_")}, "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1"}
    long = notes.with_name("long.txt")
    lines = [f"row {number}" for number in range(1, 31)]
    notes.write_text("first line\nsecond line\n")
    long.write_text("\n".join(lines) + "\n")
    for args in [["init", "-q", "-b", "main"], ["add", "notes.txt", "long.txt"], ["commit", "-q", "-m", "Fixture start"]]:
        subprocess.run(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", *args],
                       cwd=notes.parent, env=plain_git, check=True, stdin=subprocess.DEVNULL, capture_output=True)
    notes.write_text("Xfirst line\nsecond line\nthird line from the changes check\n")
    long.write_text("\n".join("ROW 2" if line == "row 2" else "ROW 28" if line == "row 28" else line for line in lines) + "\n")
    prompt_ready()
    command("/changes")
    wait_for("Changes lists both edits on main", redrawn(lambda: any("CHANGES" in line for line in screen()) and any(line.strip(" │|").startswith("main") for line in screen())
        and any(re.search(r"\bM  notes\.txt +\+2 -1", line) for line in screen()) and any(re.search(r"\bM  long\.txt +\+2 -2", line) for line in screen())), 10)
    assert any("UNSTAGED 2" in line for line in screen()) and any("UNTRACKED" in line for line in screen()), screen()
    save_screen("changes-list")
    os.write(master, b"\r")
    wait_for("Enter opens long.txt's diff at its first hunk", redrawn(lambda: any("+ ROW 2" in line for line in screen()) and any("hunk 1/2" in line for line in screen())))
    os.write(master, b"n")
    wait_for("n moves to the next hunk", redrawn(lambda: any("hunk 2/2" in line for line in screen()) and any("+ ROW 28" in line for line in screen())))
    save_screen("changes-diff")
    os.write(master, b"p")
    wait_for("p moves back", redrawn(lambda: any("hunk 1/2" in line for line in screen())))
    os.write(master, b"\x1b")
    wait_for("Esc returns to the list", redrawn(lambda: any("UNSTAGED 2" in line for line in screen()) and not any("hunk 1/2" in line for line in screen())))
    click_card("notes.txt")
    wait_for("A click opens notes.txt's diff with the added line", redrawn(lambda: any("+ third line from the changes check" in line for line in screen())
        and any("- first line" in line for line in screen()) and any("@@ -1,2 +1,3 @@" in line for line in screen()) and any("hunk 1/1" in line for line in screen())))
    os.write(master, b"\x1b")
    wait_for("Esc leaves the diff", redrawn(lambda: any("UNSTAGED 2" in line for line in screen())))
    os.write(master, b"\x1b")
    wait_for("Changes closed", redrawn(lambda: not any("CHANGES" in line for line in screen())))


def run_palette(title):
    # A palette entry run as the user runs it: Ctrl+P, its title typed, Enter on the first match.
    os.write(master, b"\x10")
    dialog_ready()
    for key in title.encode():
        os.write(master, bytes([key]))
        for _ in range(2): pump(0.05)
    wait_for(f"The palette offers {title}", lambda: any(title in line for line in screen()))
    settle()
    os.write(master, b"\r")
    for _ in range(4): pump(0.05)


def check_resume_toggle():
    # The palette names what the auto-resume toggle does next, each time it is used.
    def title():
        return next((item["title"] for item in focus_state().get("commands", []) if item["name"] == "nurel.resume.auto"), None)
    prompt_ready()
    wait_for("The toggle offers to resume interrupted turns automatically", lambda: title() == "Resume interrupted turns automatically")
    run_palette("Resume interrupted turns automatically")
    wait_for("Used, the toggle offers to ask again", lambda: title() == "Ask before resuming interrupted turns")
    run_palette("Ask before resuming interrupted turns")
    wait_for("Used again, it offers to resume automatically once more", lambda: title() == "Resume interrupted turns automatically")


def check_one_screen():
    # One full-screen view at a time, however it opens: Changes run from the palette over Bridge takes
    # the screen from it. Esc returns to the view a view was opened over, then to the chat: Bridge
    # after Changes, Mission control after /services opened from it.
    changes_shown = lambda: any("CHANGES" in line for line in screen())
    bridge_shown = lambda: any(" Conversation " in line for line in screen())
    mission_shown = lambda: any("mission control" in line for line in screen())
    services_shown = lambda: any(" SERVICES · " in line for line in screen())
    prompt_ready()
    command("/bridge")
    wait_for("Bridge opened", redrawn(bridge_shown))
    run_palette("Changes")
    wait_for("Changes takes the screen from Bridge", redrawn(lambda: changes_shown() and not bridge_shown()))
    escape()
    wait_for("Esc returns from Changes to Bridge, which it was opened over", redrawn(lambda: bridge_shown() and not changes_shown()))
    escape()
    wait_for("Esc closes Bridge, and nothing is left under it", redrawn(lambda: not bridge_shown() and not changes_shown()))
    prompt_ready()
    command("/mission")
    wait_for("Mission control opened", redrawn(mission_shown))
    os.write(master, b"s")
    wait_for("s in Mission control opens /services", redrawn(lambda: services_shown() and not mission_shown()))
    escape()
    wait_for("Esc returns from /services to Mission control", redrawn(lambda: mission_shown() and not services_shown()))
    escape()
    wait_for("Esc closes Mission control", redrawn(lambda: not mission_shown()))


def check_screen_message():
    # A message raised while a full-screen view is open shows in it, never as a toast drawn under it:
    # text selected with the mouse in Changes goes to tmux's paste buffer, and Changes says so.
    def mouse(button, column, row, release=False):
        os.write(master, f"\x1b[<{button};{column + 1};{row + 1}{'m' if release else 'M'}".encode())
        for _ in range(3): pump(0.03)
    changes_shown = lambda: any("CHANGES" in line for line in screen())
    prompt_ready()
    command("/changes")
    wait_for("Changes says the project is not a git repository", redrawn(lambda: changes_shown() and any("Not a git repository" in line for line in screen())))
    redrawn(lambda: True)()
    settle()
    lines = screen()
    row = next(row for row, line in enumerate(lines) if "Not a git repository" in line)
    column = lines[row].index("Not a git repository")
    mouse(0, column, row)
    mouse(32, column + 4, row)
    mouse(32, column + 10, row)
    mouse(0, column + 10, row, release=True)
    wait_for("Changes says where the selection went", redrawn(lambda: changes_shown() and any("tmux's paste buffer" in line for line in screen())))
    escape()
    wait_for("Changes closed", redrawn(lambda: not changes_shown()))


def check_covered_frames():
    # Under a full-screen view the sidebar and the line beside the prompt hold still. An agent at work
    # keeps the clock running and the sidebar's rows move with it in the chat, but under Bridge, which
    # shows nothing moving, no frame is drawn. The probe samples the frames drawn twice a second.
    samples = root / "frames.jsonl"
    def drawn(seconds):
        start = time.time() * 1000
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            pump(0.05)
        inside = [item["frames"] for item in map(json.loads, samples.read_text().splitlines()) if item["at"] >= start]
        assert len(inside) >= 2, f"The probe sampled the frames drawn {len(inside)} times in {seconds} s"
        return inside[-1] - inside[0]
    bridge_shown = lambda: any(" Conversation " in line for line in screen())
    resize(50, 200)
    wait_for("The sidebar shows beside the chat", redrawn(lambda: any("TEAM" in line[columns - 44:] for line in screen())))
    settle()
    moving = drawn(8)
    assert moving >= 6, f"Only {moving} frames were drawn in 8 s in the chat with an agent at work: nothing moved to measure"
    prompt_ready()
    command("/bridge")
    wait_for("Bridge opened", redrawn(bridge_shown))
    settle()
    covered = drawn(8)
    assert covered <= 4, f"{covered} frames were drawn in 8 s under Bridge, which shows nothing moving"
    steps.append(f"With an agent at work, {moving} frames were drawn in 8 s in the chat and {covered} under Bridge")
    escape()
    wait_for("Bridge closed", redrawn(lambda: not bridge_shown()))
    resize(40, 140)


def comms_graph():
    # The comms graph as drawn: the cells inside its box below the view chips, and which of them
    # node boxes cover. Icon glyphs also appear in avatars and panels, so only uncovered cells
    # of the graph can be link icons. The runtime repaints a resized terminal a moment later (longer
    # on a busy machine), so the graph is read from Mission control drawn at the current size: its
    # header spans the width and its keys end the screen. A press on the frame before lands on the
    # old layout.
    deadline = time.monotonic() + 10
    while True:
        end = time.monotonic() + 0.25
        while time.monotonic() < end:
            pump(0.025)
        lines = screen()
        if lines[0][columns - 1:columns] == "╮" and "esc  back" in lines[rows - 1]:
            break
        assert time.monotonic() < deadline, ("Mission control is drawn at the terminal's size", lines)
    top = next(row for row, line in enumerate(lines) if "─ COMMS" in line)
    left = lines[top].index("╭─ COMMS")
    right = lines[top].index("╮", left)
    bottom = next((row for row in range(top + 1, rows) if lines[row][left:left + 1] == "╰"), None)
    assert bottom is not None, ("The comms graph's box closes on screen", lines)
    boxes = [(row, next(end for end in range(row + 1, bottom) if lines[end][match.start():match.start() + 1] == "╰"), match.start(), match.end() - 1)
             for row in range(top + 2, bottom) for match in re.finditer(r"╭─+╮", lines[row]) if left < match.start() and match.end() <= right]
    covered = lambda row, column: any(top_row <= row <= end_row and first <= column <= last for top_row, end_row, first, last in boxes)
    return {"lines": lines, "rows": range(top + 2, bottom), "columns": range(left + 1, right), "covered": covered}


def check_comms():
    # Mission control's comms graph: a link carries an icon for what it last carried (the
    # user's team mail to the coder shows as a message), never text along the line. Pointing at
    # the icon names it above the graph; clicking it opens the message, the coder's short task
    # label opens the task, and the wheel scrolls a column with more agents than fit.
    task = watch["taskID"]
    mission = lambda: any("mission control" in line for line in screen())
    graph = comms_graph()
    save_screen("mission-comms")
    icons = [(row, column) for row in graph["rows"] for column in graph["columns"]
             if graph["lines"][row][column:column + 1] in ["▶", "◎", "⧗", "✗", "✓", "⊕", "✉", "ℹ", "●"] and not graph["covered"](row, column)]
    assert len(icons) == 1, ("one link carried something", graph["lines"])
    assert graph["lines"][icons[0][0]][icons[0][1]] == "✉", ("the team mail's link shows the message icon", graph["lines"])
    assert not any("Please add a test" in line for line in graph["lines"][graph["rows"].start:graph["rows"].stop]), "no message text runs along the links"
    # SGR pointer motion with no button held (code 35), on the icon and then off it.
    header = graph["rows"].start - 1
    os.write(master, f"\x1b[<35;{icons[0][1] + 1};{icons[0][0] + 1}M".encode())
    wait_for("Pointing at the link icon names it above the graph", lambda: "✉ message · Main → backend · From the user" in screen()[header])
    save_screen("mission-comms-hover")
    os.write(master, f"\x1b[<35;{graph['columns'].start + 1};{graph['rows'].stop}M".encode())
    wait_for("Pointing off the icon brings the hint back", lambda: "point at an icon to name it" in screen()[header])
    click_cell("comms link icon", *icons[0], graph["lines"])
    wait_for("Clicking the link icon opens its newest message", redrawn(lambda: any(f"mail · {task} · request" in line for line in screen())))
    wait_for("The message details show the message", lambda: any("From the user: Please add a test" in line for line in screen()))
    escape()
    wait_for("Esc closes the message back to Mission control", redrawn(lambda: mission() and not any(f"mail · {task}" in line for line in screen())))
    os.write(master, b"u")
    wait_for("The urgent shortcut opens the latest urgent message", redrawn(lambda: any("From the user: Please add a test" in line for line in screen())))
    escape()
    wait_for("Esc closes the urgent message", redrawn(lambda: mission() and not any(f"mail · {task}" in line for line in screen())))
    graph = comms_graph()
    labels = [(row, graph["lines"][row].index("WATCH-TASK")) for row in graph["rows"] if "WATCH-TASK" in graph["lines"][row][graph["columns"].start:graph["columns"].stop]]
    assert len(labels) == 1 and graph["covered"](*labels[0]), ("the coder's node shows its short task", graph["lines"])
    click_cell("comms task label", labels[0][0], labels[0][1] + 1, graph["lines"])
    wait_for("Clicking the node's task label opens the task", redrawn(lambda: any(f"{task} · backend" in line for line in screen())
        and any("─ TASK ─" in line for line in screen())))
    assert any("WATCH-TASK" in line and "running" in line for line in screen()), "The task's details name it and show its state"
    escape()
    wait_for("Esc closes the task back to Mission control", redrawn(lambda: mission() and not any(f"{task} · backend" in line for line in screen())))
    if any(re.search(r"a \d+ idle", line) for line in screen()):
        os.write(master, b"a")
        wait_for("Idle agents expand in the graph", redrawn(lambda: any("a group" in line for line in screen())))
    # Four coders share the middle column; 30 rows leave the graph room for three of them.
    resize(30, 140)
    graph = comms_graph()
    hint = lambda: next((match.group(0) for line in screen()[graph["rows"].start:graph["rows"].stop]
                         for match in [re.search(r"[▲▼] ?\d+.*?(?= {3}|│|$)", line)] if match), "")
    wait_for("A short terminal shows the hidden coder below instead of +N more", redrawn(lambda: hint() == "▼ 1 below"))
    # SGR wheel down then up (buttons 65 and 64) over the graph's first cell.
    graph = comms_graph()
    os.write(master, f"\x1b[<65;{graph['columns'].start + 2};{graph['rows'].start + 1}M".encode())
    wait_for("The wheel scrolls the comms graph down", redrawn(lambda: hint() == "▲ 1 above"))
    graph = comms_graph()
    os.write(master, f"\x1b[<64;{graph['columns'].start + 2};{graph['rows'].start + 1}M".encode())
    wait_for("The wheel scrolls it back up", redrawn(lambda: hint() == "▼ 1 below"))
    zoom = lambda: any("z unzoom" in line for line in screen())
    os.write(master, b"z")
    wait_for("Zoom gives the graph the whole panel and fits the fourth coder", redrawn(lambda: zoom() and "tests coder" in "\n".join(screen())
        and not any("AGENTS" in line or "▼ 1 below" in line for line in screen())))
    save_screen("mission-comms-zoom")
    os.write(master, b"g")
    wait_for("Sequence keeps the zoom", redrawn(lambda: zoom() and any("recent" in line for line in screen())))
    os.write(master, b"g")
    wait_for("Graph comes back zoomed", redrawn(lambda: zoom() and any("point at an icon" in line for line in screen())))
    escape()
    wait_for("Esc restores the dashboard without closing it", redrawn(lambda: mission() and not zoom() and hint() == "▼ 1 below"))
    graph = comms_graph()
    header = graph["rows"].start - 1
    click_cell("zoom", header, graph["lines"][header].index("z zoom") + 2, graph["lines"])
    wait_for("Clicking the zoom chip expands comms", redrawn(zoom))
    resize(24, 80)
    wait_for("Comms stays zoomed at a narrow width", redrawn(lambda: zoom() and any("COMMS" in line for line in screen())))
    os.write(master, b"z")
    wait_for("Unzoom restores the narrow tabs", redrawn(lambda: not zoom() and any("agents" in line and "comms" in line for line in screen())))
    resize(40, 140)


def check_watch():
    # An agent's live view from Mission control: main's own session as it streams, a team
    # coder's session read through the runtime, a message to the coder by team mail, Esc back to
    # Mission control with the same card selected, and the chat prompt's focus once it closes.
    wait_for("Native session rendered", lambda: b"PTY-STRESS-MARKER" in rendered(), STARTUP)
    check_covered_frames()
    prompt_ready()
    command("Stream fixture review")
    wait_for("Main streams the fixture review", lambda: b"STREAM-STRESS-CHUNK" in rendered(), 20)
    command("/mission")
    wait_for("Mission control opened", redrawn(lambda: any("mission control" in line for line in screen())))
    wait_for("Agents title shows above the cards", redrawn(lambda: any("AGENTS" in line for line in screen())))
    watching = lambda name: any("watching" in line and name in line for line in screen())
    chunk = lambda: max([int(found) for found in re.findall(r"STREAM-STRESS-CHUNK (\d+)", "\n".join(screen()))] or [-1])
    position = lambda label: next(((row, line.index(label)) for row, line in enumerate(screen()) if label in line), (rows, 0))
    # Cards sort working agents first; pick the coder by where its card is drawn.
    coder_key = b"1" if position("backend") < position("Main") else b"2"
    main_key = b"2" if coder_key == b"1" else b"1"
    os.write(master, main_key)
    pump(0.2)
    os.write(master, b"v")
    wait_for("v opens the selected card's live view", redrawn(lambda: watching("Main")))
    wait_for("The live view shows main's own session", redrawn(lambda: chunk() >= 0), 10)
    first = chunk()
    wait_for("The live view follows main's output as it streams", redrawn(lambda: chunk() > first + 3), 15)
    save_screen("watch-main")
    os.write(master, b"m")
    wait_for("Main is not messaged: it is the chat itself", redrawn(lambda: any("Main is this chat" in line for line in screen())))
    escape()
    wait_for("Esc returns to Mission control", redrawn(lambda: any("mission control" in line for line in screen()) and not watching("Main")))
    coder_key = b"1" if position("backend") < position("Main") else b"2"
    os.write(master, coder_key)
    pump(0.2)
    os.write(master, b"v")
    wait_for("The coder's live view shows its session read through the runtime", redrawn(lambda: watching("backend")
        and any("Seed coder session" in line for line in screen()) and any("PTY-STRESS-MARKER" in line for line in screen())), 10)
    assert any("WATCH-TASK (running)" in line for line in screen()), "The live view did not name the coder's task"
    save_screen("watch-coder")
    offset = len(output)
    os.write(master, b"m")
    wait_for("m opens the message prompt", lambda: b"Message backend" in rendered(offset))
    command("Please add a test")
    mailbox = Path(watch["directory"]) / "mail" / watch["taskID"]
    wait_for("The message is urgent team mail from the coordinator in the user's words", lambda: (mailbox / "000000000001.json").exists())
    sent = json.loads((mailbox / "000000000001.json").read_text())
    assert sent["by"] == "user" and sent["body"] == "Please add a test" and sent["urgent"] is True and sent["intent"] == "request", sent
    assert sent["from"] == {"role": "coordinator", "sessionID": session}, sent
    wakes = Path(watch["directory"]) / "wakes" / (watch["taskID"] + ".json")
    wait_for("The coder's wake is queued for the root to deliver", lambda: wakes.exists())
    wake = json.loads(wakes.read_text())
    assert wake["requestedThrough"] == "000000000001" and wake["admittedThrough"] == "000000000000", wake
    wait_for("The live view shows the sent message", redrawn(lambda: any("You, by urgent team mail: Please add a test" in line for line in screen())))
    save_screen("watch-sent")
    escape()
    wait_for("Esc returns to Mission control from the coder", redrawn(lambda: any("mission control" in line for line in screen()) and not watching("backend")))
    os.write(master, b"v")
    wait_for("Mission control kept the watched card selected", redrawn(lambda: watching("backend")))
    escape()
    wait_for("Back in Mission control", redrawn(lambda: any("mission control" in line for line in screen()) and not watching("backend")))
    # The details show the card's actions beside the agent (Mission control's keys start with select):
    # its task runs, so its restart is among them.
    offers_watch = lambda: any(re.search(r"\bv +watch +r +restart +e +edit\b", line) and "select" not in line for line in screen())
    os.write(master, b"\r")
    wait_for("Enter opens the agent's details, which offer its live view", redrawn(offers_watch))
    wait_for("The coder's details show its current task as a card", redrawn(lambda: any("─ CURRENT TASK ─" in line for line in screen())
        and any(re.search(r"requests +.*\d+/\d+", line) for line in screen())))
    save_screen("coder-details")
    # The current task's title opens the task's own details; Esc returns to Mission control.
    lines = screen()
    top = next(row for row, line in enumerate(lines) if "─ CURRENT TASK ─" in line)
    click_cell("details task title", top + 1, lines[top + 1].index("WATCH-TASK", lines[top].index("─ CURRENT TASK ─")) + 1, lines)
    opened = lambda: any(f"{watch['taskID']} · backend" in line for line in screen())
    wait_for("Clicking the current task's title opens the task", redrawn(opened))
    save_screen("task-details")
    escape()
    wait_for("Esc closes the task opened from the details", redrawn(lambda: any("mission control" in line for line in screen()) and not opened()))
    os.write(master, b"\r")
    wait_for("Enter opens the agent's details again", redrawn(offers_watch))
    os.write(master, b"v")
    wait_for("v in the details opens the live view", redrawn(lambda: watching("backend")))
    escape()
    wait_for("Esc from a live view opened in the details returns to Mission control", redrawn(lambda: any("mission control" in line for line in screen()) and not watching("backend")))
    check_comms()
    escape()
    wait_for("Mission control closed", redrawn(lambda: not any("mission control" in line for line in screen())))
    prompt_ready()
    steps.append("The chat prompt regained focus after the live views and Mission control closed")
    trace = [json.loads(line) for line in (root / "trace.jsonl").read_text().splitlines()[trace_start:]]
    assert len([item for item in trace if item.get("event") == "request" and item.get("streaming")]) == 1, "Watching or messaging submitted a chat"


timings = {}


def check_big_session():
    # Mission control and the live view over a 3,000-message chat while main streams: Mission
    # control opens and each Tab moves the selection within its bound, Main's watch chip (a real
    # mouse click) opens main's live view without a crash and it scrolls at once, and council
    # members whose seats are gone say so instead of reading the runtime every second.
    def timed(label, condition, timeout, bound):
        started = time.monotonic()
        wait_for(label, condition, timeout)
        timings[label] = round(time.monotonic() - started, 2)
        print(f"  {timings[label]:.2f} s (bound {bound} s)", flush=True)
        assert timings[label] < bound, f"{label} took {timings[label]:.1f} s; the bound is {bound} s"

    def typed(text):
        for character in text:
            os.write(master, character.encode())
            deadline = time.monotonic() + 0.035
            while time.monotonic() < deadline:
                pump(min(0.02, max(0, deadline - time.monotonic())))

    def reads(seat):
        # The UI's reads of the seat's messages through the runtime's client (probe.js).
        file = root / "reads.jsonl"
        return sum(json.loads(line).get("sessionID") == seat for line in file.read_text().splitlines()) if file.exists() else 0

    # Frames are incremental: a label drawn where the screen before had the same letters comes out
    # in pieces, so Mission control is known by two labels nothing before it shares cells with.
    mission = lambda offset=0: b"AGENTS" in rendered(offset) and b"PROVIDERS" in rendered(offset)
    watching = lambda name: any("watching" in line and name in line for line in screen())
    wait_for("Native session rendered", lambda: b"BIG-SESSION-READY" in rendered(), STARTUP)
    prompt_ready()
    def shown(label):
        return any(label in line for line in screen())
    wait_for("Long shell output has an expansion control", lambda: shown("Click to expand") and shown("preview-row-04"))
    assert not shown("preview-row-15")
    click_card("Click to expand")
    wait_for("A click reveals the final row", lambda: shown("Click to collapse") and shown("preview-row-15"))
    click_card("Click to collapse")
    wait_for("A second click folds the result", lambda: shown("Click to expand") and not shown("preview-row-15"))
    # A busy terminal UI can still be taking keys as the next arrive; send only the whole request.
    typed("Stream fixture review")
    wait_for("The prompt holds the whole request", lambda: focus_state().get("text") == "Stream fixture review", 15)
    os.write(master, b"\r")
    wait_for("Main streams over the long chat", lambda: b"STREAM-STRESS-CHUNK" in rendered(), 30)
    typed("/mission")
    offset = len(output)
    os.write(master, b"\r")
    timed("Mission control opens over a 3,000-message chat", lambda: mission(offset), 30, 3)
    # The fixture resizes to get full frames; that can move a marker with no selection change.
    # Identify the selected card by this fixture's agent labels, excluding its changing status/avatar.
    names = re.compile(r"\b(?:Main|Code review b|Code review|Project check|discover|image to text|text to image|skeptic|ornith|ghost)\b", re.I)

    def head():
        lines = redrawn(screen)()
        selected = next(((row, line) for row, line in enumerate(lines) if "═ ▶" in line), None)
        if selected is None:
            return None
        row, line = selected
        marker = line.index("▶")
        left = line.rfind("╔", 0, marker)
        if left < 0:
            return None
        body = lines[row + 1]
        # A repainted top corner can be clipped; the body still bounds this card's label.
        right = next((column for column in range(left + 1, len(body)) if body[column] in "│║"), len(body))
        name = names.search(body[left + 1:right])
        return name.group().casefold() if name else None

    initial = head()
    assert initial is not None and head() == initial, "A redraw without a key changed the selected agent"
    steps.append("A redraw without a key preserves the selected agent identity")
    selections = []
    for move in range(1, 7):
        before = head()
        os.write(master, b"\t")
        # A streaming redraw can repeat the old marker; time the actual selected agent changing.
        timed(f"Tab {move} moves the selection", lambda: (current := head()) is not None and current != before, 15, 1.5)
        wait_for(f"Tab {move} selected another card", lambda: head() != before, 5)
        after = head()
        assert after is not None and after != before, "Tab did not select another agent"
        selections.append({"before": before, "after": after, "seconds": timings[f"Tab {move} moves the selection"]})
    (root / "big-tab-selections.json").write_text(json.dumps({"redrawWithoutKey": initial, "moves": selections}, indent=2))
    # 1 selects Main, which scrolls its card back into view; its watch chip is three rows below
    # its name, in the card grid between the AGENTS heading and the comms graph.
    os.write(master, b"1")
    end = time.monotonic() + 0.4
    while time.monotonic() < end:
        pump(0.025)
    lines = redrawn(screen)()
    save_screen("big-mission")
    grid = range(next(row for row, line in enumerate(lines) if line.startswith("AGENTS")), next(row for row, line in enumerate(lines) if "COMMS" in line))
    name = next(((row, line.index("Main")) for row, line in enumerate(lines) if row in grid and "Main" in line), None)
    column = lines[name[0] + 3].find("watch", max(0, name[1] - 12)) if name else -1
    assert column >= 0, ("Main's card shows a watch chip", lines)
    click_cell("Main's watch chip", name[0] + 3, column + 1, lines)
    timed("Main's watch chip opens main's live view", redrawn(lambda: watching("Main")), 30, 3)
    wait_for("The live view shows main's streaming reply", redrawn(lambda: any("STREAM-STRESS-CHUNK" in line for line in screen())), 15)
    save_screen("big-watch-main")
    offset = len(output)
    os.write(master, b"\x1b[A")
    timed("Up scrolls main's live view", lambda: b"more below" in rendered(offset) or b"new output below" in rendered(offset), 15, 1.5)
    os.write(master, b"\x1b[F")
    wait_for("End follows main's output again", redrawn(lambda: not any("more below" in line or "new output below" in line for line in screen())), 15)
    offset = len(output)
    os.write(master, b"\x1b")
    timed("Esc returns from main's live view to Mission control", lambda: mission(offset), 15, 3)
    # Council cards follow the working team. Unconfigured helpers have no card, so their positions
    # vary with the roster; wrap from Main to the three final council cards instead of numbering them.
    settled_frame()
    os.write(master, b"1")
    for _ in range(3):
        settled_frame()
        os.write(master, b"\x1b[Z")
    pump(0.3)
    os.write(master, b"v")
    wait_for("The skeptic's live view opens", redrawn(lambda: watching("skeptic")), 15)
    wait_for("A removed fork seat says so", redrawn(lambda: any("removed" in line for line in screen())), 10)
    save_screen("big-watch-removed")
    end = time.monotonic() + 3
    while time.monotonic() < end:
        pump(0.05)
    assert reads(REMOVED_SEAT) == 0, f"the removed seat was read {reads(REMOVED_SEAT)} times"
    os.write(master, b"\x1b")
    wait_for("Esc returns from the skeptic", redrawn(lambda: any("mission control" in line for line in screen()) and not watching("skeptic")))
    settled_frame()
    os.write(master, b"\t")
    pump(0.3)
    os.write(master, b"v")
    wait_for("The ornith's live view reads its seat through the runtime", redrawn(lambda: watching("ornith") and any("ORNITH-SEAT" in line for line in screen())), 15)
    # Mission control's view model changes many times a second while main streams; the seat is
    # still read about once a second, not once for each change.
    before = reads(ORNITH_SEAT)
    end = time.monotonic() + 4
    while time.monotonic() < end:
        pump(0.05)
    assert reads(ORNITH_SEAT) - before <= 6, f"the seat was read {reads(ORNITH_SEAT) - before} times in 4 s"
    steps.append(f"The seat was read {reads(ORNITH_SEAT) - before} times in 4 s while main streamed")
    os.write(master, b"\x1b")
    wait_for("Esc returns from the ornith", redrawn(lambda: any("mission control" in line for line in screen()) and not watching("ornith")))
    settled_frame()
    os.write(master, b"\t")
    pump(0.3)
    os.write(master, b"v")
    wait_for("The ghost's live view opens", redrawn(lambda: watching("ghost")), 15)
    wait_for("A seat the runtime no longer has says so once", redrawn(lambda: any("isn't available here" in line for line in screen())), 10)
    save_screen("big-watch-missing")
    end = time.monotonic() + 5
    while time.monotonic() < end:
        pump(0.05)
    assert reads(GHOST_SEAT) == 1, f"the missing seat was read {reads(GHOST_SEAT)} times in 5 s; once is enough"
    steps.append("The missing seat was read once, not every second")
    os.write(master, b"\x1b")
    wait_for("Esc returns from the ghost", redrawn(lambda: any("mission control" in line for line in screen()) and not watching("ghost")))
    os.write(master, b"\x1b")
    wait_for("Mission control closed", redrawn(lambda: not any("mission control" in line for line in screen())))
    prompt_ready()
    trace = [json.loads(line) for line in (root / "trace.jsonl").read_text().splitlines()[trace_start:]]
    assert len([item for item in trace if item.get("event") == "request" and item.get("streaming")]) == 1, "Watching submitted a chat"


def check_paste():
    # Image paste into the chat prompt must always work. A bracketed paste of an image's path (what a
    # terminal sends for Cmd+V of a copied or dropped file), an empty paste (Cmd+V of an image-only
    # clipboard) and Ctrl+V (the runtime's own clipboard read) each attach [Image N] to the chat
    # draft: at a fresh prompt, after every view NurelCode draws over the chat closes, beside a
    # docked Files or /btw panel that leaves the keys to the chat, and while Mission control or the
    # /btw panel holds the keys (the paste is in the draft once they come back). The draft keeps
    # every image; sent, they reach the session as file parts and the model as the bridge's notes.
    # It also runs with the package's test suite, beside other tests, so each step has room to wait.
    step = lambda label, condition, timeout=15: wait_for(label, condition, timeout)
    step("Native session rendered", lambda: b"PTY-STRESS-MARKER" in rendered(), STARTUP)
    if sys.platform == "darwin":
        command("/voice")
        step("Voice settings offer microphone selection", redrawn(lambda: any("Microphone" in line and "System default" in line for line in screen())))
        os.write(master, b"Microphone")
        settle()
        os.write(master, b"\r")
        step("Talk lists both microphones", redrawn(lambda: all(any(name in line for line in screen()) for name in ["Studio microphone", "Travel microphone"])))
        os.write(master, b"Travel")
        settle()
        os.write(master, b"\r")
        preference = root / "config" / "nurelcode" / "voice.json"
        step("Picking a mic saves its name and returns focus to chat", lambda: preference.exists() and json.loads(preference.read_text()).get("microphone") == "mac:Travel microphone")
        prompt_ready()
        saved = preference.read_bytes()
        command("/voice")
        step("Talk offers Mac samples", redrawn(lambda: any("Browse Mac voices" in line for line in screen())))
        def pick_sample(name):
            os.write(master, name)
            settle()
            os.write(master, b"\r")
        pick_sample(b"Browse Mac")
        step("Installed voices open for preview", redrawn(lambda: any("Enter to preview" in line for line in screen())))
        os.write(master, b"\r")
        samples = root / "samples"
        step("Preview plays a real WAV before saving", lambda: samples.exists() and samples.read_text() == "x")
        pick_sample(b"Next")
        step("Compare a second voice without saving", lambda: samples.read_text() == "xx")
        assert preference.read_bytes() == saved
        pick_sample(b"Back to voices")
        step("Return to browsing without saving", redrawn(lambda: any("Enter to preview" in line for line in screen())))
        os.write(master, b"\r")
        step("Hear the selected voice again", lambda: samples.read_text() == "xxx")
        assert preference.read_bytes() == saved
        pick_sample(b"Use this voice")
        step("Explicit selection preserves the microphone", lambda: json.loads(preference.read_text()).get("macVoice")
            and json.loads(preference.read_text()).get("microphone") == "mac:Travel microphone")
        prompt_ready()
    # macOS Terminal's Cmd+V sends nothing for an image-only clipboard, so its chat prompt names the
    # runtime's paste key; locally no line says to connect a Mac companion. The hint only shows.
    step("macOS Terminal's chat prompt says ctrl+v pastes images", redrawn(lambda: any("· ctrl+v pastes images" in line for line in screen())
         and not any("nurelcode companion install on Mac" in line for line in screen())))
    image = root / "project" / "paste-fixture.png"
    notes = root / "project" / "notes.txt"
    clipboard = root / "clipboard.jsonl"
    images = []
    held = []
    seen = {}
    sends = {"path": ("Pasting the image's path", b"\x1b[200~" + str(image).encode() + b"\x1b[201~"),
             "empty": ("An empty paste", b"\x1b[200~\x1b[201~"), "ctrl+v": ("Ctrl+V", b"\x16")}

    def draft(count):
        return "".join(f"[Image {number}] " for number in range(1, count + 1))

    def chat(text):
        # The chat prompt holds the keys, outside any dialog, with this draft.
        seen.update(state=focus_state())
        return not seen["state"].get("open") and seen["state"].get("focused") is True and seen["state"].get("text") == text

    def checked(label, condition, timeout=15):
        try:
            step(label, condition, timeout)
        except AssertionError as error:
            raise AssertionError(f"Image paste broke: {error}; the focused element reported {seen.get('state')}") from None

    def reads():
        return [json.loads(line) for line in clipboard.read_text().splitlines()] if clipboard.exists() else []

    def attach(how, state, holding=False):
        # While a view holds the keys it also keeps the probe's key, so the draft is checked once
        # the keys come back (released).
        number = len(images) + 1
        label, data = sends[how]
        before = len(reads())
        if not holding: checked(f"The chat prompt has the keys {state}", lambda: chat(draft(number - 1)))
        os.write(master, data)
        if how != "path":
            checked(f"{label} reaches the runtime's clipboard read {state}", lambda: any(call["tool"] != "osascript" or 'as "PNGf"' in " ".join(call["args"]) for call in reads()[before:]))
        images.append(number)
        if holding: return held.append(f"{label} {state} attached [Image {number}]")
        checked(f"{label} attaches [Image {number}] {state}", lambda: chat(draft(number)))
        # The prompt wraps a long draft between words, so the screen is checked while the draft is short.
        if number == 1: step("The chat shows [Image 1]", redrawn(lambda: any("[Image 1]" in line for line in screen())))

    def released(state):
        checked(f"{', '.join(held)}, in the chat draft {state}", lambda: chat(draft(len(images))))
        held.clear()

    attach("path", "at a fresh prompt")
    attach("ctrl+v", "at a fresh prompt")
    attach("empty", "at a fresh prompt")
    leader(b"o")
    step("Ctrl+X O opens Mission control", redrawn(lambda: any("mission control" in line for line in screen())))
    attach("path", "while Mission control is open", holding=True)
    os.write(master, b"\x1b")
    step("Mission control closed", redrawn(lambda: not any("mission control" in line for line in screen())))
    released("after Mission control closed")
    attach("path", "after Mission control closed")
    # Docked beside the chat, with a file open in its editor and then with its tree, the Files panel leaves keys and pastes to the chat.
    leader(b"f")
    step("Ctrl+X F docks the Files panel with the keys", redrawn(lambda: any("notes.txt" in line for line in panel_lines()) and not any("click to use" in line for line in panel_lines())))
    for letter in "notes": os.write(master, letter.encode()); pump(0.05)
    step("Quick search finds notes.txt", lambda: any("search notes" in line for line in panel_lines()))
    os.write(master, b"\r")
    step("The panel's editor opens notes.txt", lambda: any("Ln 1, Col 1" in line for line in panel_lines()))
    os.write(master, b"\x1b")
    step("Esc leaves the keys to the chat, the file open beside it", redrawn(lambda: any("^x f or click to use" in line for line in panel_lines()) and any("Ln 1" in line for line in panel_lines())))
    attach("path", "beside the docked Files panel")
    attach("ctrl+v", "beside the docked Files panel")
    assert notes.read_text() == "first line\nsecond line\n", "A paste beside the docked Files panel reached its editor"
    assert not any("unsaved changes" in line for line in panel_lines()), "A paste beside the docked Files panel reached its editor"
    leader(b"f")
    step("Ctrl+X F moves the keys back into the panel", redrawn(lambda: not any("click to use" in line for line in panel_lines())))
    os.write(master, b"\x17")
    step("Ctrl+W closes the file", redrawn(lambda: not any("Ln 1" in line for line in panel_lines()) and any(" FILES " in line for line in panel_lines())))
    leader(b"f")
    step("Ctrl+X F leaves the keys to the chat beside the panel's tree", redrawn(lambda: any("^x f or click to use" in line for line in panel_lines()) and any(" FILES " in line for line in panel_lines())))
    attach("path", "beside the docked Files panel's tree")
    attach("ctrl+v", "beside the docked Files panel's tree")
    assert not any("paste-fixture" in line for line in panel_lines() if "search" in line), "A paste beside the docked Files panel reached its search"
    leader(b"f")
    step("Ctrl+X F moves the keys into the panel's tree", redrawn(lambda: not any("click to use" in line for line in panel_lines())))
    os.write(master, b"\x17")
    step("Ctrl+W closes the Files panel", redrawn(lambda: not any("FILES" in line for line in screen())))
    attach("path", "after the Files panel closed")
    leader(b"k")
    step("Ctrl+X K opens the council screen", redrawn(lambda: any("MEMBERS" in line for line in screen())))
    os.write(master, b"\x1b")
    step("The council screen closed", redrawn(lambda: not any("MEMBERS" in line for line in screen())))
    attach("path", "after the council screen closed")
    leader(b"o")
    step("Mission control opens again", redrawn(lambda: any("mission control" in line for line in screen())))
    os.write(master, b"v")
    step("v opens the selected agent's live view", redrawn(lambda: any("watching" in line for line in screen())))
    os.write(master, b"\x1b")
    step("Esc returns from the live view to Mission control", redrawn(lambda: any("mission control" in line for line in screen()) and not any("watching" in line for line in screen())))
    os.write(master, b"\x1b")
    step("Mission control closed after the live view", redrawn(lambda: not any("mission control" in line for line in screen())))
    attach("path", "after a live view and Mission control closed")
    click_card("Main")
    step("A click on the main agent's card opens its details", redrawn(lambda: any("COORDINATOR" in line and "esc" in line for line in screen())))
    os.write(master, b"\x1b")
    step("Esc closes the details", redrawn(lambda: not any("COORDINATOR" in line and "esc" in line for line in screen())))
    attach("path", "after the agent's details closed")
    # A slash command needs an empty prompt; the command list opens the Changes view with the draft kept.
    os.write(master, b"\x10")
    step("Ctrl+P opens the command list", lambda: focus_state().get("open") is True)
    command("Changes")
    step("The command list opens the Changes view", redrawn(lambda: any("CHANGES" in line for line in screen())))
    os.write(master, b"\x1b")
    step("The Changes view closed", redrawn(lambda: not any("CHANGES" in line for line in screen())))
    attach("path", "after the Changes view closed")
    # The /btw side panel: holding the keys it leaves Ctrl+V to the runtime and passes a paste to the
    # chat; docked beside the chat, pinned or not, it leaves the keys to the chat; closed, too.
    offset = len(output)
    leader(b"w")
    step("Ctrl+X W with no side panel asks a side question", lambda: b"a side question" in rendered(offset))
    command("Paste check")
    step("The side panel docks holding the keys", redrawn(lambda: any("Q: Paste check" in line for line in panel_lines()) and not any("click to use" in line for line in panel_lines())), 20)
    attach("ctrl+v", "while the side panel holds the keys", holding=True)
    attach("path", "while the side panel holds the keys", holding=True)
    leader(b"w")
    step("Ctrl+X W leaves the keys to the chat beside the side panel", redrawn(lambda: any("^x w or click to use" in line for line in panel_lines())))
    released("beside the docked side panel")
    attach("path", "beside the docked side panel")
    leader(b"w")
    step("Ctrl+X W moves the keys into the side panel", redrawn(lambda: not any("click to use" in line for line in panel_lines()) and any("Q: Paste check" in line for line in panel_lines())))
    os.write(master, b"p")
    step("p pins the side panel", redrawn(lambda: any("/btw · pinned" in line for line in panel_lines())))
    leader(b"w")
    step("The keys go back to the chat beside the pinned panel", redrawn(lambda: any("^x w or click to use" in line for line in panel_lines())))
    attach("path", "beside the pinned side panel")
    attach("ctrl+v", "beside the pinned side panel")
    leader(b"w")
    step("Back in the pinned side panel", redrawn(lambda: not any("click to use" in line for line in panel_lines()) and any("/btw · pinned" in line for line in panel_lines())))
    os.write(master, b"\x1b")
    step("Esc closes the side panel", redrawn(lambda: not any("Q: Paste check" in line for line in screen())), 30)
    attach("path", "after the side panel closed")
    # Opening a shell installs its input handlers. With the chat holding the keys,
    # both a visible dock and its later disposal must leave image paste intact.
    leader(b"j")
    step("Ctrl+X J opens the terminal during image paste", redrawn(lambda: any("TERMINAL" in line for line in screen())), 20)
    leader(b"j")
    checked("The chat has its image draft beside the terminal", lambda: chat(draft(len(images))))
    attach("path", "beside the docked terminal")
    attach("ctrl+v", "beside the docked terminal")
    # Files opened beside it joins the terminal's strip, the terminal where it was; with both docked
    # and the keys back in the chat, an image still attaches.
    docked = dock_top(screen())
    leader(b"f")
    step("Ctrl+X F docks Files below the terminal, which stays where it was", redrawn(lambda: files_tabs() is not None and dock_top(screen()) == docked and files_tabs()[0] > docked[0]))
    leader(b"f")
    attach("path", "beside the docked terminal and Files panel")
    attach("ctrl+v", "beside the docked terminal and Files panel")
    leader(b"f")
    step("Ctrl+X F gives Files the keys", redrawn(lambda: not any("click to use" in line for line in panel_lines())))
    # Ctrl+X J in Files gives the terminal the keys while its J is handled: the key typed right after
    # it in the same read (the e of a command) reaches the shell, not the Files search.
    os.write(master, b"\x18")
    for _ in range(4): pump(0.05)
    os.write(master, b"je")
    for letter in "cho paste-chord-$((2*4))": os.write(master, letter.encode()); pump(0.02)
    os.write(master, b"\r")
    step("The key after Ctrl+X J in Files, in the same read, reaches the shell", lambda: any("paste-chord-8" in line for line in screen()))
    leader(b"f")
    step("Ctrl+X F in the terminal gives Files the keys again, its search untouched", redrawn(lambda: not any("click to use" in line for line in panel_lines()) and not any("search e" in line for line in panel_lines())))
    os.write(master, b"\x17")
    step("Ctrl+W closes Files; the terminal stays", redrawn(lambda: files_tabs() is None and dock_top(screen()) == docked))
    leader(b"j")
    # A focused terminal owns F7 too, so prove its focus through the actual shell.
    for letter in "echo paste-focus-$((3*7))": os.write(master, letter.encode()); pump(0.02)
    os.write(master, b"\r")
    step("The terminal executes a command before hiding", lambda: any("paste-focus-21" in line for line in screen()))
    # Ctrl+X Q hides the terminal while its Q is handled: the key typed right after it in the same
    # read reaches the chat's draft, not the hidden shell.
    os.write(master, b"\x18")
    for _ in range(4): pump(0.05)
    os.write(master, b"qz")
    checked("The terminal hides and the image draft stays in the chat, with the key typed in the same read as Ctrl+X Q", redrawn(lambda: not any("TERMINAL" in line for line in screen())
        and chat(f"{draft(len(images))}z")))
    os.write(master, b"\x7f")
    checked("Backspace takes it out of the draft", lambda: chat(draft(len(images))))
    attach("path", "after the terminal closed")
    attach("ctrl+v", "after the terminal closed")
    # An agent saved meanwhile (here, as another process saves it): nothing runs, so the runtime
    # reloads onto it (src/live-config-plugin.js). The chat, its session and its image draft stay, and
    # a paste after the reload attaches as before.
    reloaded = running().get("at")
    added = json.loads(registry_file.read_text())
    added["specialists"]["paste-review"] = {"kind": "agent", "enabled": True, "model": "lan/glm", "description": "Added while an image draft waits", "steps": 8}
    registry_file.write_text(json.dumps(added))
    step("The runtime reloads onto the agent saved meanwhile", lambda: running().get("at") != reloaded and runs("paste-review", enabled=True), 30)
    checked("The image draft stays in the chat across the reload", lambda: chat(draft(len(images))))
    attach("path", "after the runtime reloaded")
    attach("ctrl+v", "after the runtime reloaded")
    # Sent, every image reaches the session as a file part and the text-only model as a saved file's note.
    count = len(images)
    os.write(master, b"\r")
    trace = lambda: [json.loads(line) for line in (root / "trace.jsonl").read_text().splitlines()[trace_start:]]
    step(f"Sent, the {count} images reach the model's request", lambda: any(item.get("event") == "request" and item.get("tools") and item.get("attached") == count for item in trace()), 30)
    step(f"The session holds the sent message's {count} images as file parts", lambda: focus_state().get("sent") == ["image/png"] * count, 15)
    prompt_ready()
    # The side question asked above is answered by a fork of main (it has no coding team to refuse
    # it), so its request reached the model too, with no image; the images went once, in their message.
    sent = [item.get("attached") for item in trace() if item.get("event") == "request" and item.get("tools")]
    assert sent == [0, count], ("Only the side question and the message with the images reached the model", sent)
    steps.append(f"{count} pastes attached and were sent as image file parts")


def check_companion():
    # With a Mac companion connected (the stand-in above), as over nurelcode ssh: the sidebar says
    # "Mac connected"; in /screens c copies the shot's path to the Mac's clipboard (a confirmed copy:
    # no Copy panel) and o opens the picture in Preview there; a server started in the terminal opens
    # in the Mac's browser with o in /services (its port forwarded, the page loaded) and closes there
    # when it stops. Then Ctrl+V, told while its read waits, attaches the Mac's clipboard picture as [Image 1] without the
    # runtime's own clipboard read, a file dragged into macOS Terminal (its Mac path pasted) attaches
    # as [Image 2] with a notification on the Mac, and nurelcode send on the Mac attaches a picture as [Image 3] and saves a text
    # file in the project's attachments, its path pasted.
    import shutil
    step = lambda label, condition, timeout=15: wait_for(label, condition, timeout)
    step("Native session rendered", lambda: b"PTY-STRESS-MARKER" in rendered(), STARTUP)
    prompt_ready()
    step("The sidebar says Mac connected", redrawn(lambda: any("Mac connected" in line for line in screen())), 20)
    calls = lambda: [json.loads(line) for line in (mac / "calls.jsonl").read_text().splitlines()] if (mac / "calls.jsonl").exists() else []
    called = lambda op, **fields: [call for call in calls() if call["op"] == op and all(call.get(key) == value for key, value in fields.items())]
    # The helper opens the ordinary loopback browser service. A confirmed
    # transcript goes only to the draft, even if a response is retried.
    import urllib.parse, urllib.request
    command("/voice")
    step("Voice offers editable dictation", redrawn(lambda: any("Dictate a draft" in line for line in screen())), 10)
    os.write(master, b"draft")
    settle()
    os.write(master, b"\r")
    voice_pages = lambda: [item for item in called("open.url") if "/#" in item["url"] and "Voice" in item.get("body", "")]
    step("Dictate a draft opens the browser on the connected Mac", voice_pages, 18)
    voice = urllib.parse.urlsplit(voice_pages()[0]["url"])
    assert voice.hostname in ["localhost", "127.0.0.1"] and voice.fragment and called("service.open", port=voice.port)
    def voice_action(route):
        req = urllib.request.Request(f"http://{voice.netloc}/{route}",
            data=json.dumps({"text": "Voice draft", "id": "789def01-56ac-41bc-8f12-c55384c0898f"}).encode(),
            headers={"Authorization": "Bearer " + voice.fragment, "Content-Type": "application/json"})
        return pumped_urlopen(req, timeout=8).read()
    for _ in range(2): assert json.loads(voice_action("insert"))["inserted"]
    step("Confirmed dictation inserts once without sending", lambda: focus_state().get("text") == "Voice draft")
    voice_action("end")
    step("End session releases the voice forward", lambda: called("service.close", port=voice.port))
    os.write(master, b"\x7f" * len("Voice draft"))
    step("The voice draft remains editable", lambda: focus_state().get("text") == "")
    command("/voice")
    step("Talk lists voices from Connect", redrawn(lambda: any("narrator" in line and "two" in line for line in screen())), 10)
    os.write(master, b"two")
    settle()
    os.write(master, b"\r")
    step("Choose a voice without opening the microphone", redrawn(lambda: any("Response voice" in line and "two" in line for line in screen())), 10)
    prompt_ready()
    def toggle_auto_send():
        command("/voice")
        step("Voice offers Auto-send", redrawn(lambda: any("Auto-send" in line for line in screen())))
        os.write(master, b"auto-send")
        settle()
        os.write(master, b"\r")
        prompt_ready()
    toggle_auto_send()
    (mac / "typed").touch()
    settle()
    lines = screen()
    row = next(i for i, line in enumerate(lines) if " Talk " in line and "Ready" in line)
    assert not called("talk.open")
    offset = click_cell("Talk beside the prompt", row, lines[row].index(" Talk ") + 2, lines)
    step("One Talk click requests local Mac approval", lambda: called("talk.open"), 10)
    assert b"Start conversation" not in rendered(offset)
    def speech_in_prompt():
        lines = screen()
        if not any("Harbor draft caption" in line for line in lines): return False
        state = focus_state()
        return state.get("text") == "" and [i for i, line in enumerate(lines) if "Harbor draft caption" in line] == [state.get("editorRow")]
    step("Interim speech appears only on the Main input row with an empty draft", speech_in_prompt)
    save_screen("talk-prompt")
    os.write(master, b"keep my draft")
    def speech_over_draft():
        lines = screen()
        row = next((i for i, line in enumerate(lines) if "keep my draft" in line), -1)
        return row > 0 and [i for i, line in enumerate(lines) if "Harbor draft caption" in line] == [row - 1]
    step("Typed text stays editable under a single voice preview", speech_over_draft)
    save_screen("talk-draft")
    assert any("End Talk" in line for line in screen())
    assert focus_state()["text"] == "keep my draft"
    step("Main prepares spoken playback", lambda: any(turn["input"] not in acknowledgments for turn in voice_turns) and any("Preparing reply" in line for line in screen()), 18)
    lines = screen()
    footer = next(i for i, line in enumerate(lines) if "Preparing reply" in line)
    answer = next(turn["input"] for turn in voice_turns if turn["input"] not in acknowledgments)
    assert answer[:24] not in " ".join(lines[footer:]), "Spoken reply was duplicated in the footer"
    save_screen("talk-answer")
    step("Two spoken turns each receive their own Main answer", lambda: len(called("talk.play")) == 2, 24)
    step("Recorder closure releases the microphone", lambda: called("talk.close"))
    assert all(turn.get("voice") == "two" and turn["model"] == "narrator" for turn in voice_turns), voice_turns
    assert len([turn for turn in voice_turns if turn["input"] not in acknowledgments]) == 2 and len(called("talk.listen")) == 3
    voice_requests = [item["voice"] for item in map(json.loads, (root / "trace.jsonl").read_text().splitlines()[trace_start:]) if item.get("tools") and "voice" in item]
    assert voice_requests == [True, True], voice_requests
    step("Talk leaves only the user's own draft behind", lambda: focus_state().get("text") == "keep my draft" and not any("Harbor draft caption" in line for line in screen()))
    os.write(master, b"\x7f" * len("keep my draft"))
    prompt_ready()
    (mac / "hold-main").touch()
    (mac / "typed").touch()
    lines = screen()
    row = next(i for i, line in enumerate(lines) if " Talk " in line and "Ready" in line)
    click_cell("Talk to start a longer request", row, lines[row].index(" Talk ") + 2, lines)
    # The busy footer shifts the prompt by one row when Main takes the request.
    step("End Talk identifies the paused mic while Main works", lambda: any("Hold Main for side talk" in line for line in screen()) and any("End Talk" in line and "Main working" in line and "mic paused" in line for line in screen()))
    settle()
    (mac / "hold-main").unlink()
    save_screen("talk-working")
    lines = screen()
    row = next(i for i, line in enumerate(lines) if "End Talk" in line)
    click_cell("End Talk while Main is busy", row, lines[row].index("End Talk") + 2, lines)
    step("Busy Main keeps ordinary Talk", lambda: len(called("talk.close")) == 2 and any("🎙 Talk " in line for line in screen()) and not any("Talk /btw" in line for line in screen()))
    (mac / "typed").touch()
    lines = screen()
    row = next(i for i, line in enumerate(lines) if "🎙 Talk " in line)
    click_cell("Talk to busy Main without a prefix", row, lines[row].index(" Talk ") + 2, lines)
    step("Ordinary speech waits for Main without opening the side panel", lambda: any("Waiting for Main" in line and "unsent" in line for line in screen()))
    os.write(master, b"\x1b")
    step("Esc cancels just the unsent turn", lambda: len(called("talk.close")) == 3 and any("🎙 Talk " in line and "Ready" not in line for line in screen()))
    (mac / "side-prefix").touch()
    (mac / "typed").touch()
    lines = screen()
    row = next(i for i, line in enumerate(lines) if "🎙 Talk " in line)
    offset = click_cell("Talk beside busy Main, then say By the way", row, lines[row].index(" Talk ") + 2, lines)
    step("Side Talk uses its own microphone session", lambda: len(called("talk.open")) == 4)
    step("The completed prefix opens the side panel", lambda: any("Q: Tell me about" in line for line in screen()), 18)
    step("Both side turns finish and release the microphone", lambda: len(called("talk.close")) == 4, 28)
    requests = [item for item in map(json.loads, (root / "trace.jsonl").read_text().splitlines()[trace_start:]) if item.get("voice") and item.get("tools")]
    assert len(requests) == 4 and all(item["sessionID"] != session for item in requests[2:]), requests
    assert requests[-1].get("followUp"), requests
    assert len([turn for turn in voice_turns if turn["input"] not in acknowledgments]) == 4, voice_turns
    os.write(master, b"\x1b")
    step("Close side Talk and return to the original chat", redrawn(lambda: not any("Q: Tell me about" in line for line in screen()) and any(" Talk " in line and "Ready" in line for line in screen())), 20)
    prompt_ready()
    toggle_auto_send()
    os.write(master, b"Typed first.")
    step("Manual draft ready", lambda: focus_state().get("text") == "Typed first.")
    (mac / "typed").touch()
    settle()
    lines = screen()
    row = next(i for i, line in enumerate(lines) if "🎙 Talk " in line and "Ready" in line)
    click_cell("Talk in draft mode", row, lines[row].index(" Talk ") + 2, lines)
    expected = "Typed first. Tell me about the harbor. Tell me about the harbor."
    step("Both pauses append to the editable draft", lambda: focus_state().get("text") == expected, 16)
    step("Draft dictation stops without posting", lambda: len(called("talk.close")) == 5)
    os.write(master, b"\x7f")
    step("Draft speech can be edited", lambda: focus_state().get("text") == expected[:-1])
    assert len([item for item in map(json.loads, (root / "trace.jsonl").read_text().splitlines()[trace_start:]) if item.get("voice") and item.get("tools")]) == 4
    assert not called("talk.reply")
    os.write(master, b"\r")
    step("Enter on an edited draft reads one summary without reopening the mic", lambda: len(called("talk.reply")) == 1, 20)
    requests = [item for item in map(json.loads, (root / "trace.jsonl").read_text().splitlines()[trace_start:]) if item.get("voice") and item.get("tools")]
    assert len(requests) == 5 and requests[-1]["sessionID"] == session and requests[-1]["editedVoiceDraft"], requests
    assert len(called("talk.open")) == 5 and len(voice_turns) >= 5
    assert voice_turns[-1]["input"] == "The harbor is open." and voice_turns[-1]["voice"] == "two", voice_turns
    prompt_ready()
    os.write(master, b"Tell me about the harbor. Typed only.\r")
    step("The next typed request stays silent", lambda: any(item.get("voice") is False and item.get("tools") for item in map(json.loads, (root / "trace.jsonl").read_text().splitlines()[trace_start:])))
    prompt_ready()
    (mac / "side-prefix").touch()
    (mac / "typed").touch()
    command("/talk")
    step("Draft BTW waits for manual confirmation", lambda: any("a side question" in line and "/btw" in line for line in screen()))
    dialog_ready()
    assert len(called("talk.reply")) == 1
    os.write(master, b"\r")
    step("Confirmed side draft plays its own answer", lambda: len(called("talk.reply")) == 2, 20)
    requests = [item for item in map(json.loads, (root / "trace.jsonl").read_text().splitlines()[trace_start:]) if item.get("voice") and item.get("tools")]
    assert len(requests) == 6 and requests[-1]["sessionID"] != session, requests
    settle()
    os.write(master, b"\x1b")
    step("Leave the side panel after the reply", redrawn(lambda: not any("Q: Tell me about" in line for line in screen()) and any(" Talk " in line and "Ready" in line for line in screen())))
    prompt_ready()
    before = len(called("talk.open"))
    played = len(voice_turns)
    command("/advisor")
    step("Advisor asks before listening", redrawn(lambda: any("Start Meeting Advisor?" in line for line in screen())))
    assert len(called("talk.open")) == before
    (mac / "typed").touch()
    lines = screen()
    row = next(i for i, line in enumerate(lines) if "Cancel  Confirm" in line)
    click_cell("Consent to meeting audio", row, lines[row].index("Confirm") + 2, lines)
    step("Advisor shows silent guidance", redrawn(lambda: any("verify the tide window" in line for line in screen())), 15)
    assert not focus_state().get("text") and len(voice_turns) == played
    save_screen("meeting-advisor")
    def advisor_button(name):
        lines = screen()
        row = next(i for i, line in enumerate(lines) if name in line and line.index(name) > columns // 2)
        click_cell("Advisor " + name, row, lines[row].index(name) + 1, lines)
        settle()
    advisor_button("Hold")
    step("Reading keeps the microphone open", redrawn(lambda: any("HELD" in line for line in screen()) and len(called("talk.close")) == before))
    advisor_button("Live")
    advisor_button("Topics")
    advisor_button("Harbor tides")
    step("Topic details show the running notes", redrawn(lambda: any("Harbor access is unresolved" in line for line in screen())))
    advisor_button("Now")
    advisor_button("Project")
    step("Project context is explicit", redrawn(lambda: any("Project context" in line for line in screen())))
    advisor_button("Conversation")
    step("Conversation excludes project facts", redrawn(lambda: any("Conversation only" in line for line in screen())))
    advisor_button("Auto")
    step("Auto returns to the discussion", redrawn(lambda: any("verify the tide window" in line for line in screen())))
    edge = screen()[0].index("● ADVISOR") - 2
    for button, column, end in [(0, edge, "M"), (32, edge + 4, "M"), (32, edge + 8, "M"), (0, edge + 8, "m")]:
        os.write(master, f"\x1b[<{button};{column + 1};7{end}".encode())
        for _ in range(3): pump(0.04)
    step("Drag resizes Advisor", redrawn(lambda: "● ADVISOR" in screen()[0] and screen()[0].index("● ADVISOR") >= edge + 7))
    resize(26, 80)
    step("Narrow terminal places Advisor below chat", redrawn(lambda: any("● ADVISOR" in line for line in screen()[10:])))
    resize(40, 140)
    step("Advisor docks right again", redrawn(lambda: "● ADVISOR" in screen()[0]))
    advisor_button("Transcript")
    step("Show speech separate from the draft", redrawn(lambda: any("Tell me about the harbor." in line[columns // 2:] for line in screen())))
    advisor_button("History")
    step("History holds the earlier response", redrawn(lambda: any("verify the tide window" in line[columns // 2:] for line in screen())))
    advisor_button("Brief")
    step("Show live brief", redrawn(lambda: any("Harbor access is unresolved" in line for line in screen())))
    advisor_button("Zoom")
    step("Maximize Advisor", redrawn(lambda: any("Restore" in line for line in screen())))
    advisor_button("Restore")
    advisor_button("Collapse")
    step("Collapse keeps Advisor running", redrawn(lambda: not any("ADVISOR" in line for line in screen())))
    assert len(called("talk.close")) == before
    command("/advisor")
    step("Reopen the same meeting", redrawn(lambda: any("verify the tide window" in line for line in screen())))
    assert len(called("talk.open")) == before + 1
    advisor_button("Pause")
    step("Pause releases capture", redrawn(lambda: len(called("talk.close")) == before + 1 and any("Resume" in line for line in screen())))
    (mac / "typed").touch()
    advisor_button("Resume")
    step("Resume reopens with notes intact", redrawn(lambda: len(called("talk.open")) == before + 2 and any("verify the tide window" in line for line in screen())))
    before += 1
    lines = screen()
    row = next(i for i, line in enumerate(lines) if "Add brief" in line)
    click_cell("Add the brief for review", row, lines[row].index("Add brief") + 2, lines)
    step("Brief remains unsent", lambda: "Harbor access is unresolved." in focus_state().get("text", ""))
    escape()
    step("Esc clears the panel and closes Advisor", redrawn(lambda: len(called("talk.close")) == before + 1 and not any("Stop Advisor" in line for line in screen())))
    os.write(master, b"\x7f" * len(focus_state()["text"]))
    prompt_ready()
    command("/voice")
    step("Voice offers Push to talk", redrawn(lambda: any("Push to talk" in line for line in screen())))
    os.write(master, b"push to talk")
    settle()
    os.write(master, b"\r")
    step("The Mac companion supports holding right Option", redrawn(lambda: any("Hold right Option" in line for line in screen())))
    os.write(master, b"talk button")
    settle()
    os.write(master, b"\r")
    prompt_ready()
    (mac / "typed").touch()
    command("/talk")
    step("Manual capture waits for a click", redrawn(lambda: any("Add draft" in line for line in screen())), 12)
    settle()
    assert not focus_state().get("text")
    lines = screen()
    row = next(i for i, line in enumerate(lines) if "Add draft" in line)
    click_cell("Finish the recording", row, lines[row].index("Add draft") + 2, lines)
    step("Remote push to talk adds one editable draft", lambda: focus_state().get("text") == "Tell me about the harbor.", 12)
    opened = len(called("talk.open"))
    listened = len(called("talk.listen"))
    step("Talk stays muted between drafts", redrawn(lambda: any("Muted" in line and " Talk " in line for line in screen())))
    settle()
    assert len(called("talk.listen")) == listened
    lines = screen()
    row = next(i for i, line in enumerate(lines) if "Muted" in line and " Talk " in line)
    click_cell("Unmute the same microphone", row, lines[row].index(" Talk ") + 2, lines)
    step("Second capture is active", redrawn(lambda: any("Add draft" in line for line in screen())))
    lines = screen()
    row = next(i for i, line in enumerate(lines) if "Add draft" in line)
    click_cell("Finish the second recording", row, lines[row].index("Add draft") + 2, lines)
    step("Append without another mic approval", lambda: focus_state().get("text") == "Tell me about the harbor. Tell me about the harbor.", 12)
    assert len(called("talk.open")) == opened and len(called("talk.listen")) == listened + 1
    step("Ready to release the muted mic", redrawn(lambda: any("Muted" in line and "End Talk" in line for line in screen())))
    lines = screen()
    row = next(i for i, line in enumerate(lines) if "Muted" in line and "End Talk" in line)
    closed = len(called("talk.close"))
    click_cell("End the muted session", row, lines[row].index("End Talk") + 2, lines)
    step("End Talk releases the microphone", lambda: len(called("talk.close")) == closed + 1)
    os.write(master, b"\x01\x0b")
    step("Clear the draft", lambda: not focus_state().get("text"))
    command("/voice")
    step("Reopen push to talk", redrawn(lambda: any("Push to talk" in line for line in screen())))
    os.write(master, b"push to talk")
    settle()
    os.write(master, b"\r")
    step("Hold option is available", redrawn(lambda: any("Hold right Option" in line for line in screen())))
    os.write(master, b"right option")
    settle()
    (mac / "typed").touch()
    os.write(master, b"\r")
    def shortcut_ready():
        return any("Hold right" in line and "draft" in line for line in screen())
    step("Right Option is ready directly in chat", redrawn(shortcut_ready), 12)
    command("/voice")
    dialog_ready()
    step("Voice settings suspend the shortcut", redrawn(lambda: not shortcut_ready()))
    escape()
    prompt_ready()
    step("The same editor gets right Option back after settings", redrawn(shortcut_ready))
    # A terminal can send focus-out for a separate settings window and
    # resume delivering keys without sending the matching focus-in.
    os.write(master, b"\x1b[O")
    step("A window switch suspends right Option", redrawn(lambda: any("paused" in line and "⌥" in line for line in screen())))
    os.write(master, b"\x10")
    dialog_ready()
    escape()
    prompt_ready()
    step("Palette round trip recovers even without a focus report", redrawn(shortcut_ready))
    (mac / "option-down").touch()
    step("Holding shows live words before release", redrawn(lambda: any("Harbor draft caption" in line for line in screen())), 12)
    assert not focus_state().get("text")
    (mac / "option-down").unlink()
    (mac / "option-up").touch()
    step("Release adds exactly one editable draft", lambda: focus_state().get("text") == "Tell me about the harbor.", 12)
    (mac / "option-up").unlink()
    os.write(master, b"\x1b")
    step("Escape returns to shortcut-ready chat", redrawn(shortcut_ready), 12)
    os.write(master, b"\x01\x0b")
    step("Clear the voice draft", lambda: not focus_state().get("text"))
    toggle_auto_send()
    step("Changing Auto-send refreshes the shortcut", redrawn(lambda: any("Hold right" in line and "send" in line for line in screen())), 12)
    os.write(master, b"\x1b[O")
    step("Blur closes the shortcut before auto-send", redrawn(lambda: any("paused" in line and "⌥" in line for line in screen())))
    os.write(master, b"\x1b[I")
    step("Focus alone restores auto-send", redrawn(lambda: any("Hold right" in line and "send" in line for line in screen())))
    played = len(called("talk.play"))
    (mac / "option-down").touch()
    step("Auto-send previews the words before release", redrawn(lambda: any("Harbor draft caption" in line for line in screen())), 12)
    assert len(called("talk.play")) == played
    (mac / "option-down").unlink()
    (mac / "option-up").touch()
    step("Release sends to Main and plays one answer", lambda: len(called("talk.play")) == played + 1, 20)
    (mac / "option-up").unlink()
    step("Another hold is available without a click", redrawn(lambda: any("Hold right Option to talk" in line for line in screen())), 12)
    for offline in (False, True):
        (mac / "option-limit").touch()
        (mac / "option-down").touch()
        step("A long turn shows its caption", redrawn(lambda: any("Harbor draft caption" in line for line in screen())), 12)
        (mac / "option-down").unlink()
        if offline: (mac / "offline").touch()
        (mac / "option-up").touch()
        if offline:
            step("Failed transcript offers recovery", redrawn(lambda: any("Recover recording" in line for line in screen())), 12)
            (mac / "offline").unlink()
            command("/voice")
            dialog_ready()
            step("Recovery stays in this chat", redrawn(lambda: any("retry transcription" in line for line in screen())))
            os.write(master, b"recover recording")
            step("Recover only to draft", lambda: focus_state().get("text") == "recover recording")
            settle()
            os.write(master, b"\r")
        step("Timeout preserves one draft even with auto-send enabled", lambda: focus_state().get("text") == "Tell me about the harbor.", 12)
        (mac / "option-limit").unlink()
        (mac / "option-up").unlink()
        assert len(called("talk.play")) == played + 1
        os.write(master, b"\x01\x0b")
        prompt_ready()
    prompt_ready()
    command("/screens")
    step("/screens lists the shot", redrawn(lambda: any(" SCREENS" in line.upper() for line in screen()) and any("open on your Mac" in line for line in screen())), 20)
    os.write(master, b"c")
    step("c copies the shot's path to the Mac's clipboard", lambda: (mac / "copied.txt").exists() and (mac / "copied.txt").read_text().endswith(shot.name))
    step("A confirmed copy, told on the view's line: no Copy panel", redrawn(lambda: any("Copied the path to your Mac's clipboard" in line for line in screen())))
    assert not any("or c copies it" in line for line in screen()), "No Copy panel for a copy the Mac took"
    os.write(master, b"o")
    step("o opens the picture in Preview on the Mac", lambda: any(call["size"] == len(PNG) and call["file"].endswith(".png") for call in called("open.image")))
    step("and says so", redrawn(lambda: any("in Preview on your Mac" in line for line in screen())))
    save_screen("companion-screens")
    escape()
    step("Esc closes /screens", redrawn(lambda: not any("open on your Mac" in line for line in screen())))
    prompt_ready()
    half = columns // 2
    right = lambda: [line[columns - half:] for line in screen()]
    leader(b"j")
    step("Ctrl+X J docks the terminal", redrawn(lambda: any("TERMINAL" in line for line in right())))
    script = "require('http').createServer((q,s)=>s.end('companion-ok')).listen(0,'127.0.0.1',function(){console.log('SERVICE-PORT',this.address().port)})"
    paste_command(f'"{NODE}" -e "{script}" &')
    for _ in range(4): pump(0.05)
    os.write(master, b"\r")
    found = {}
    def started():
        match = re.search(r"SERVICE-PORT (\d+)", "\n".join(right()))
        if match: found["port"] = int(match.group(1))
        return bool(match)
    step("The tab starts a server", redrawn(started), 20)
    port = found["port"]
    leader(b"q")
    step("Ctrl+X Q hides the terminal", redrawn(lambda: not any("TERMINAL" in line for line in screen())))
    prompt_ready()
    command("/services")
    row = lambda: next((line for line in screen() if re.search(rf"\b{port}\b", line) and "terminal 1" in line), "")
    step("/services lists the server, with o to open it on the Mac", redrawn(lambda: row() and any("open on your Mac" in line for line in screen())), 25)
    os.write(master, b"o")
    step("o forwards its port and opens it in the Mac's browser, where the page loads", lambda: called("service.open", port=port) and any(call.get("body") == "companion-ok" for call in called("open.url", url=f"http://127.0.0.1:{port}/")), 20)
    step("Its details say it is open on the Mac", redrawn(lambda: any(f"http://127.0.0.1:{port}/" in line and "open on your Mac through ssh" in line for line in screen())))
    save_screen("companion-services")
    offset = len(output)
    os.write(master, b"x")
    step("x asks before stopping it", lambda: f"Stop node on :{port}?".encode() in rendered(offset), 10)
    os.write(master, b"\r")
    step("Stopped, its forward on the Mac closes", lambda: called("service.close", port=port), 20)
    escape()
    step("Esc leaves /services", redrawn(lambda: not any(" SERVICES · " in line for line in screen())))
    prompt_ready()
    # Ctrl+U in Files opens the folder's file manager in the Mac's browser at once, its port
    # forwarded, where the page loads; the link panel says what the page does.
    command("/files")
    step("Files docks beside the chat", redrawn(lambda: any("paste-fixture.png" in line for line in panel_lines())), 20)
    for letter in "paste-fixture": os.write(master, letter.encode()); pump(0.04)
    step("Quick search selects paste-fixture.png", redrawn(lambda: any("search paste-fixture" in line for line in panel_lines())))
    os.write(master, b"\x15")
    step("Ctrl+U forwards the manager's port and opens its page in the Mac's browser, where it loads", lambda: any(re.fullmatch(r"http://127\.0\.0\.1:\d+/m/[A-Za-z0-9_-]{32}/", call.get("url", ""))
        and call.get("status") == 200 and call.get("body", "").startswith("<!doctype html>") for call in called("open.url")), 20)
    step("and says so, with what the page does", redrawn(lambda: any("Opened the file manager for the project folder in your Mac's" in line for line in screen())))
    save_screen("companion-file-manager")
    escape()
    step("Esc closes the link panel", redrawn(lambda: not any("Manage the project folder in a browser" in line for line in screen())))
    escape()
    step("Esc clears the search", redrawn(lambda: not any("search paste-fixture" in line for line in panel_lines())))
    os.write(master, b"\x17")
    step("Ctrl+W closes Files", redrawn(lambda: not any(" FILES " in line for line in panel_lines())))
    prompt_ready()
    def chat(text):
        state = focus_state()
        return not state.get("open") and state.get("focused") is True and state.get("text") == text
    # A read that takes a moment (a big picture over a slow link) is told at once, and done only once
    # the picture is attached; a slow read that finds no picture is told so, never as pasted.
    pasted = lambda: any("Pasted the picture" in line for line in screen())
    (mac / "clipboard.png").rename(mac / "clipboard.held")
    (mac / "clipboard-wait").write_text("")
    (mac / "typed").touch()
    os.write(master, b"\x16")
    step("Ctrl+V reads the Mac's clipboard", lambda: called("clipboard.read"))
    step("and says it is pasting while the read waits", redrawn(lambda: any("Pasting the picture…" in line for line in screen())))
    (mac / "clipboard-wait").unlink()
    step("A clipboard with no picture is told so", redrawn(lambda: any("holds no picture" in line for line in screen())))
    assert not pasted() and chat(""), "Nothing pasted is never told as pasted"
    (mac / "clipboard.held").rename(mac / "clipboard.png")
    (mac / "clipboard-wait").write_text("")
    (mac / "typed").touch()
    os.write(master, b"\x16")
    step("Ctrl+V again says it is pasting while the read waits", redrawn(lambda: any("Pasting the picture…" in line for line in screen())))
    (mac / "clipboard-wait").unlink()
    step("then says it pasted", redrawn(pasted))
    assert chat("[Image 1] "), "Pasted is told once the picture is attached as [Image 1]"
    reads = (root / "clipboard.jsonl").read_text().splitlines() if (root / "clipboard.jsonl").exists() else []
    assert not reads, f"The runtime read this machine's clipboard too: {reads}"
    # macOS Terminal types a dragged file's path, its spaces escaped, as a bracketed paste.
    (mac / "offered.txt").write_text("/Users/nurel-mac/Desktop/Screen Shot.png")
    (mac / "typed").touch()
    os.write(master, b"\x1b[200~/Users/nurel-mac/Desktop/Screen\\ Shot.png \x1b[201~")
    step("A dragged file's Mac path is fetched from the Mac", lambda: called("file.read", path="/Users/nurel-mac/Desktop/Screen Shot.png"))
    step("and attaches as [Image 2]", lambda: chat("[Image 1] [Image 2] "))
    assert any(call["text"].endswith(" fetched Desktop/Screen Shot.png") for call in called("notify")), "The Mac tells the user each file fetched from it"
    sent = owned([NODE, entry, "send", str(mac / "mockup.png"), str(mac / "notes from mac.txt")], 60, env=mac_env)
    assert re.search(r"Sent mockup\.png to NurelCode in .+: attached to its prompt", sent), sent
    assert re.search(r"Sent notes from mac\.txt to NurelCode in .+: saved at .+/\.nurel/attachments/notes-from-mac\.txt", sent), sent
    saved = Path(os.path.realpath(root / "project")) / ".nurel" / "attachments" / "notes-from-mac.txt"
    step("A sent picture attaches as [Image 3], a sent text file's path follows it", lambda: chat(f"[Image 1] [Image 2] [Image 3] {saved} "))
    assert saved.read_text() == "sent from the Mac\n"
    steps.append(f"Mac companion: {len(calls())} calls, " + ", ".join(sorted(set(call["op"] for call in calls()))))
    shutil.rmtree(mac_home, ignore_errors=True)


def card_lines(name):
    # A Mission control card's rows from its name and status down to its chips, three rows below,
    # between its left and right edges.
    lines = redrawn(screen)()
    row = next((row for row, line in enumerate(lines) if re.search(re.escape(name) + r"\s+(not st|ready|off|idle|running|unreachable|connecting|thinking|writing|reading|reviewing|waiting|stopped)", line)), None)
    if row is None or row + 3 >= len(lines):
        return []
    left = max([index for index in range(lines[row].index(name)) if lines[row][index] in "│║┃|"], default=-1)

    def inside(text):
        text = text[left + 1:]
        return text[:next((index for index, cell in enumerate(text) if cell in "│║┃|"), len(text))]
    return [inside(lines[row + offset]) for offset in range(4)]


def card_chips(name):
    chips = card_lines(name)[3:]
    return [label for label in ["watch", "restart", "edit", "disable", "enable"] if any(re.search(rf"\b{label}\b", line) for line in chips)]


def select_card(name):
    # Tab walks Mission control's selection to the card whose title (with the head) sits above its name.
    def selected():
        lines = redrawn(screen)()
        row, head = next(((row, match) for row, line in enumerate(lines[:-1]) if (match := re.search(r"[▶▸>→▹►] [A-Z]+ ", line))), (None, None))
        if head is None:
            return False
        right = next((match.start() for match in re.finditer(r"[╭╔┌┏+]", lines[row]) if match.start() > head.start()), len(lines[row]))
        return 0 <= lines[row + 1].find(name, max(0, head.start() - 4)) < right
    for _ in range(10):
        if selected():
            break
        os.write(master, b"\t")
        settle()
    wait_for(f"The {name} card is selected", selected, 15)


def check_connection_watch():

    fifo = root / "connection.fifo"
    writer = {"fd": None}

    def open_writer():
        if writer["fd"] is not None:
            return True
        try:
            writer["fd"] = os.open(fifo, os.O_WRONLY | os.O_NONBLOCK)
        except OSError as error:
            if error.errno != errno.ENXIO:
                raise
        return writer["fd"] is not None

    try:
        wait_for("The original TUI has opened the connection FIFO", open_writer, STARTUP)
        payload = (root / "connection-old.json").read_bytes()
        assert os.write(writer["fd"], payload) == len(payload)
        prompt_ready()
        command("/mission")
        wait_for("Mission control opens while the connection read is held", redrawn(lambda: any("mission control" in line.lower() for line in screen()[:4])), 15)
        (root / "connection-replacement.json").write_bytes((root / "connection-new.json").read_bytes())
        os.replace(root / "connection-replacement.json", fifo)
        # Keep the old read waiting for EOF across five watch intervals, so the newer
        # file's only change notification reaches the production reader while busy.
        until = time.monotonic() + 5.2
        while time.monotonic() < until:
            pump(0.05)
        save_screen("connection-held-after-replacement")
        assert not any("STALE-READ" in line or "FRESH-SAMPLE" in line for line in screen()), "The original read finished before EOF"
        os.close(writer["fd"])
        writer["fd"] = None
        wait_for("A connection sample reaches the actual agent card", redrawn(lambda: any("STALE-READ" in line or "FRESH-SAMPLE" in line for line in screen())), 10)
        save_screen("connection-first-sample")
        wait_for("The latest file survives a change during a pending read", redrawn(lambda: any("FRESH-SAMPLE" in line for line in screen()) and not any("STALE-READ" in line for line in screen())), 5)
        save_screen("connection-current-sample")
    finally:
        if writer["fd"] is not None:
            os.close(writer["fd"])
        if process.poll() is None and any("mission control" in line.lower() for line in screen()[:4]):
            escape()


def check_connect():
    # A plain launch opens on the home screen, up and typable while main's server still loads: the
    # launch connects beside it, shows each agent's state where agents are listed and says by the
    # prompt that main's server is loading. Once the server is ready the indicator goes, a down
    # reviewer stays unreachable, and what the launch used to print arrives as one toast and a
    # sidebar notice.
    step = lambda label, condition, timeout=15: wait_for(label, condition, timeout)
    step("The home screen is up while main's server is loading", lambda: any("Connecting to your agents… 0/2 ready" in line for line in screen()), STARTUP)
    assert serving["loading"], "main's server was still loading"
    # The launch's own notes arrive as a short toast over the home screen for 15 s (src/tui-app.jsx):
    # three rows at most, pointing to /notes. The reviewer here runs on a model the team had not used
    # (ollama/review; the seed run knew only main's), so a note suggests tuning it (src/tune-triggers.js),
    # in full in /notes below. The toast covers the reviewer's avatar and name, so the team is checked
    # once it has gone by itself.
    step("The launch's notes toast is short and points to /notes", lambda: b"Launch notes" in rendered() and b"/notes shows" in rendered())
    save_screen("connect-launch-toast")
    step("The launch's notes toast goes by itself", redrawn(lambda: not any("/notes shows" in line for line in screen())), 30)
    # In place of the logo, the team comes up: each agent's avatar, name and state as its server answers.
    # Main's eye is matched by its visor's top in any glyph tier (src/ui/avatars.js), beside the reviewer's ears.
    step("The home screen shows the team coming up: avatars, names and each agent's state", redrawn(lambda: any("NurelCode · connecting to models · 0/2 ready" in line for line in screen())
         and any(any(top in line for top in ("▗▄▄▄▄▄▖", "╭─────╮", " _____ ", ".-----.")) and "/\\_/\\" in line for line in screen()) and any(re.search(r"\bMain\b\s+Code review\b", line) for line in screen())
         and any(re.search(r"loading \d+s\s+unreachable", line) for line in screen()) and not any("build with focus" in line for line in screen())))
    save_screen("connect-loading-view")
    step("Below the prompt: main's server is loading and a message will wait for it",
         redrawn(lambda: any(re.search(r"main's server is loading \(\d+s\); your message will send when it's ready", line) for line in screen())))
    step("The home screen lists the down reviewer as unreachable", redrawn(lambda: any(re.search(r"◎ Code review unreachable", line) for line in screen())))
    typed = "typed while connecting"
    for character in typed:
        os.write(master, character.encode())
        pump(0.03)
    step("The chat prompt takes typing at once", redrawn(lambda: any(typed in line for line in screen())))
    save_screen("connect-home")
    for _ in typed:
        os.write(master, b"\x7f")
        pump(0.02)
    step("The home draft is cleared", redrawn(lambda: not any(typed in line for line in screen())))
    # The seeded session, from the runtime's session list, shows the sidebar.
    command("/sessions")
    step("The session list opens", redrawn(lambda: any("TUI fixture" in line for line in screen())))
    os.write(master, b"\r")
    step("The sidebar shows main loading, dim", redrawn(lambda: any(re.search(r"Main\s+loading", line) for line in screen())), 20)
    step("The sidebar footer counts the agents connecting", redrawn(lambda: any("Connecting to agents… 0/2 ready" in line for line in screen())))
    step("Beside the session prompt: main's server is loading", redrawn(lambda: any(re.search(r"main's server loading \d+s · sends when ready", line) for line in screen())))
    step("The reviewer whose server is down is unreachable", redrawn(lambda: any(re.search(r"Code review\s+unreachable", line) for line in screen())))
    for character in typed:
        os.write(master, character.encode())
        pump(0.03)
    step("The session prompt takes typing while connecting", redrawn(lambda: any(typed in line for line in screen())))
    save_screen("connect-loading")
    # Sent now, the message meets the loading server; the runtime retries it until the server answers.
    os.write(master, b"\r")
    step("The message sent while loading reaches main's server, which refuses it", lambda: ("POST", "/v1/chat/completions", True) in serving["requests"], 20)
    step("Beside the prompt it still says the message will send when the server is ready", redrawn(lambda: any(re.search(r"main's server loading \d+s · sends when ready", line) for line in screen())))
    save_screen("connect-sent")
    serving["loading"] = False
    step("Connected: the indicator goes once main's server is ready", redrawn(lambda: not any("Connecting to agents" in line for line in screen())), 20)
    step("The message sent while loading got its reply", redrawn(lambda: any("CONNECTED-REPLY" in line for line in screen())), 30)
    step("The checks' notes arrive as one short toast naming the down reviewer's model", redrawn(lambda: any("ollama/review unavailable on" in line for line in screen())
                                                                                                  and any("/notes shows them in full" in line for line in screen())))
    save_screen("connect-checks-toast")
    step("Main's row is ready, the down reviewer still unreachable", redrawn(lambda: not any(re.search(r"Main\s+loading", line) for line in screen())
                                                                            and any(re.search(r"Code review\s+unreachable", line) for line in screen())))
    step("The sidebar keeps the notes behind /notes", redrawn(lambda: any(re.search(r"\d+ launch notes? · /notes", line) for line in screen())))
    save_screen("connect-ready")
    # Launch notes lists every note in full, by group: the down server with its model, who uses it and
    # what to do, and the tuning suggestion the first toast only counted.
    command("/notes")
    step("/notes lists every note in full", redrawn(lambda: any("Launch notes" in line for line in screen()) and any("Models and servers" in line for line in screen())
                                                    and any(re.search(r"127\.0\.0\.1:\d+ · 1 model unavailable", line) for line in screen())
                                                    and any(re.search(r"ollama/review \(used by [^)]*\) cannot be used", line) for line in screen())
                                                    and any("→ Those agents wait until it answers again" in line for line in screen())
                                                    and any("• Tuning suggested for fixture-review" in line for line in screen())))
    save_screen("connect-notes")
    # At 80x24 it fits the terminal whole: its title and esc, the notes scrolling, and below them its
    # keys and ok with the dialog's padding row still on screen.
    shape = (rows, columns)
    resize(24, 80)
    step("At 80x24 Launch notes shows its title, notes, keys and ok", lambda: any(re.search(r"Launch notes\s+esc", line) for line in screen())
         and any("Models and servers" in line for line in screen()) and any(re.search(r"\d+ notes?\b.*\bok\b", line) for line in screen()))
    lines = screen()
    heading = next(index for index, line in enumerate(lines) if re.search(r"Launch notes\s+esc", line))
    confirmation = next(index for index, line in enumerate(lines) if re.search(r"\d+ notes?\b.*\bok\b", line))
    assert 6 <= heading < confirmation <= 22, f"Launch notes at 80x24 runs off the terminal: title row {heading}, ok row {confirmation}"
    save_screen("connect-notes-80x24")
    resize(*shape)
    # Image paste while Launch notes is the dialog on top (the runtime stacks no dialog over another:
    # each replaces the one before), as --paste sends it: an image's path pasted, an empty paste and
    # Ctrl+V. The runtime takes the keys from the chat prompt while a dialog is open, and Launch notes
    # takes no paste, so each goes nowhere: Launch notes stays open with its notes as they were, and
    # no draft or clipboard read follows, then or once it has closed (src/ui/launch-notes.jsx).
    image = root / "project" / "paste-fixture.png"
    sends = [("Pasting the image's path", b"\x1b[200~" + str(image).encode() + b"\x1b[201~"), ("An empty paste", b"\x1b[200~\x1b[201~"), ("Ctrl+V", b"\x16")]
    reads = lambda: [json.loads(line) for line in (root / "clipboard.jsonl").read_text().splitlines()] if (root / "clipboard.jsonl").exists() else []

    def notes_shown():
        # Launch notes' rows from its title to its ok, between the title's first column and the ok's last.
        lines = redrawn(screen)()
        heading = next((index for index, line in enumerate(lines) if re.search(r"Launch notes\s+esc", line)), None)
        if heading is None:
            return []
        confirmation = next((index for index in range(heading, len(lines)) if re.search(r"\d+ notes?\b.*\bok\b", lines[index])), None)
        if confirmation is None:
            return []
        left, right = lines[heading].index("Launch notes"), lines[confirmation].rindex("ok") + 2
        return [line[left:right] for line in lines[heading:confirmation + 1]]

    def settled_notes():
        # Read until two reads agree: on a busy machine the frame after a resize (back from 80x24
        # here) arrives in parts, and a read amid it holds the narrow layout and fewer notes.
        reads_ = [notes_shown()]
        while len(reads_) < 20 and (len(reads_) < 2 or reads_[-1] != reads_[-2]):
            reads_.append(notes_shown())
        return reads_[-1]

    shown = settled_notes()
    assert shown, "Launch notes is open before the pastes"
    held = lambda state: {key: state.get(key) for key in ["open", "depth", "focused", "text"]}
    on_top = held(focus_state())
    assert on_top == {"open": True, "depth": 1, "focused": None, "text": None}, f"Launch notes is not the one dialog, with the keys off the chat prompt: {on_top}"
    before = len(reads())
    for _, data in sends:
        os.write(master, data)
        settle()
    # A path's image is attached once it is read, a moment after the paste: room for one that arrives late.
    until = time.monotonic() + 1.5
    while time.monotonic() < until:
        pump(0.05)
    after = held(focus_state())
    assert after == on_top, f"An image paste moved the keys or closed Launch notes: {after}"
    pasted = settled_notes()
    assert pasted == shown, "An image paste changed what Launch notes shows:\n" + "\n".join(pasted)
    assert not any("[Image" in line for line in screen()), "An image paste reached a chat draft while Launch notes was on top"
    assert len(reads()) == before, f"Ctrl+V read the clipboard while Launch notes was on top: {reads()[before:]}"
    steps.append("While Launch notes is on top, an image's path pasted, an empty paste and Ctrl+V change nothing in it and reach no draft")
    save_screen("connect-notes-pasted")
    os.write(master, b"\x1b")
    step("Launch notes closes", redrawn(lambda: not any("Models and servers" in line for line in screen())))
    probe_until(lambda state: not state["open"] and state.get("focused") and state.get("text") == "",
                "Closed, Launch notes left the chat prompt without the keys, or a paste sent while it was open in its draft")
    steps.append("Closed, the chat prompt has the keys and an empty draft")

    # Once it has closed, image paste works as --paste checks it: each attaches [Image N] to the chat
    # draft, the Ctrl+V through the runtime's clipboard read, and sent they reach the session as file
    # parts and the text-only model as the attachment bridge's notes.
    def chat(text):
        state = focus_state()
        return not state.get("open") and state.get("focused") is True and state.get("text") == text

    for number, (label, data) in enumerate([sends[0], sends[2]], start=1):
        before = len(reads())
        os.write(master, data)
        if label == "Ctrl+V":
            step(f"{label} reaches the runtime's clipboard read after Launch notes closed", lambda: any(call["tool"] != "osascript" or 'as "PNGf"' in " ".join(call["args"]) for call in reads()[before:]))
        step(f"{label} attaches [Image {number}] after Launch notes closed", lambda: chat("".join(f"[Image {index}] " for index in range(1, number + 1))))
        if number == 1: step("The chat shows [Image 1]", redrawn(lambda: any("[Image 1]" in line for line in screen())))
    asked = len(serving["chats"])
    os.write(master, b"\r")
    step("Sent, the session holds the message's 2 images as file parts", lambda: focus_state().get("sent") == ["image/png"] * 2, 20)
    step("Main's server gets the 2 images as the attachment bridge's notes", lambda: any(text.count("[Attached image") == 2 for text in serving["chats"][asked:]), 30)
    prompt_ready()
    command("/connections")
    step("/connections lists each server and agent with its state", redrawn(lambda: any("Servers" in line for line in screen())
                                                                            and any(re.search(r"Code review · ollama/review\s+unreachable \(Cannot reach", line) for line in screen())
                                                                            and any(re.search(r"Main · lan/glm\s+ready", line) for line in screen())))
    save_screen("connect-dialog")
    os.write(master, b"\x1b")
    step("The dialog closes", redrawn(lambda: not any("Servers" in line for line in screen())))
    prompt_ready()
    # From here the record follows the session, with no restart. The reviewer is moved from a terminal
    # to a model on a spare server that is down: it is checked at once and its card is unreachable
    # with that server's reason, as is the server in PROVIDERS; once the server answers, a background
    # recheck shows both ready on their own.
    spare = serving["spare"]
    has = lambda pattern: any(re.search(pattern, line) for line in screen())
    added = json.loads(registry_file.read_text())
    added["providers"]["spare"] = {"kind": "openai-compatible", "baseURL": f"http://127.0.0.1:{spare}/v1",
                                   "models": {"model": {"id": "spare-model", "name": "spare model", "tools": True, "context": 32768, "contextMode": "manual"}}}
    staged = registry_file.with_name("registry.staged.json")
    staged.write_text(json.dumps(added))
    os.replace(staged, registry_file)
    # Run in the project's folder, as a user's terminal there runs it: a model chosen elsewhere is that folder's.
    owned([NODE, str(Path(__file__).parent.parent.parent.parent / "src/entry.js"), "--registry", str(registry_file), "agent", "update", "code-review", "--model", "spare/model"], 30, cwd=root / "project", env=env)
    command("/mission")
    step("Mission control opens", redrawn(lambda: has("mission control")))
    select_card("Code review")
    os.write(master, b"\r")
    # The details give the reason in full, where the card's line is cut.
    step("Without a restart, the moved reviewer is checked at once: unreachable, with the spare server's reason",
         redrawn(lambda: has(rf"Cannot reach http://127\.0\.0\.1:{spare}/v1/models") and has(r"unreachable")), 20)
    escape()
    step("Its details close", redrawn(lambda: has("mission control") and not has(rf"Cannot reach http://127\.0\.0\.1:{spare}/v1/models: ECONNREFUSED")))
    step("Its card says it too", redrawn(lambda: has(r"Code review\s+unreachable")))
    step("PROVIDERS says the spare server is unreachable and keys its marks", redrawn(lambda: has(rf"spare\s+unreachable\s+127\.0\.0\.1:{spare}") and has(r"lan\s+ready\b")
                                                                               and has("checking or loading") and has("not checked")))
    save_screen("connect-moved-unreachable")

    class SpareServer(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            listed = self.path.startswith("/v1/models")
            data = json.dumps({"data": [{"id": "spare-model"}]} if listed else {}).encode()
            self.send_response(200 if listed else 404)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    back = http.server.ThreadingHTTPServer(("127.0.0.1", spare), SpareServer)
    threading.Thread(target=back.serve_forever, daemon=True).start()
    step("Once the spare server answers, a background recheck shows the reviewer and the server ready on their own",
         redrawn(lambda: has(r"Code review\s+ready") and has(rf"spare\s+ready\s+127\.0\.0\.1:{spare}")), 45)
    save_screen("connect-moved-ready")
    # A gateway whose key this machine lacks, added from a terminal with no agent on it (the stand-in
    # gateway --team-setup uses): PROVIDERS says the key is missing and offers set key (k). The key,
    # pasted into its dialog, shows only as dots, is checked with the gateway and saved in this
    # fixture's key file; the running checks ask the gateway again at once and it shows ready, with no
    # restart. The key is never on screen, nor in the key file as written, nor in the runtime's log.
    keyed = subprocess.Popen([NODE, str(Path(__file__).with_name("team-gateway.js"))], stdout=subprocess.PIPE, text=True, start_new_session=True)
    try:
        keyed_url = keyed.stdout.readline().strip()
        assert keyed_url.startswith("http://127.0.0.1:"), keyed_url
        added = json.loads(registry_file.read_text())
        added["providers"] = {"keyed": {"kind": "nurel", "baseURL": f"{keyed_url}/v1", "apiKeyEnv": "NUREL_CONNECT_KEY",
                                        "gateway": {"id": "nurel-system", "name": "nurel (system)"}, "models": {}}, **added["providers"]}
        staged.write_text(json.dumps(added))
        os.replace(staged, registry_file)
        step("PROVIDERS says the new gateway's key is missing and offers set key", redrawn(lambda: has(r"keyed\s+needs key") and has(r"Missing NUREL_CONNECT_KEY · k sets it")
                                                                                       and has(r"\bk\s+set key\b")), 30)
        save_screen("connect-key-missing")
        os.write(master, b"k")
        step("k opens set key's dialog", redrawn(lambda: has("Set NUREL_CONNECT_KEY") and has("Paste your key here")))
        # Pasted as a terminal pastes, with the line end a copy often carries.
        os.write(master, b"\x1b[200~" + TEAM_KEY.encode() + b"\n\x1b[201~")
        step("The pasted key shows only as dots and a count", redrawn(lambda: has(rf"\({len(TEAM_KEY)} characters\)")))
        save_screen("connect-key-pasted")
        os.write(master, b"\r")
        step("Saved and checked: without a restart the gateway is ready and set key is no longer offered",
             redrawn(lambda: has(r"keyed\s+ready") and not has(r"\bk\s+set key\b") and not has("Set NUREL_CONNECT_KEY")), 30)
        save_screen("connect-key-saved")
        keys_file = root / "config" / "nurelcode" / "keys.json"
        assert keys_file.exists() and json.loads(keys_file.read_text())["version"] == 2, "saved, sealed, in this fixture's key file"
        logs = [path for path in root.rglob("*.log") if path.is_file()]
        assert not any(TEAM_KEY.encode() in path.read_bytes() for path in [keys_file, *logs]), "the key is in no file written as text"
        assert TEAM_KEY.encode() not in bytes(output) and TEAM_KEY.encode() not in rendered(), "the key was never drawn"
    finally:
        keyed.terminate()
    # An agent's restart is offered only while it has a turn: idle Main offers none, Main streaming does.
    select_card("Main")
    step("Idle Main's keys and card offer no restart", redrawn(lambda: has(r"\bv\s+watch\s+e\s+edit\b") and not has(r"\br\s+restart\b") and card_chips("Main") == ["watch", "edit"]))
    escape()
    step("Mission control closes", redrawn(lambda: not has("mission control")))
    settle()
    command("HOLD-TURN: stream until released")
    step("Main's turn streams from the stand-in server", lambda: serving["held"] == 1, 30)
    command("/mission")
    step("Mission control opens while Main works", redrawn(lambda: has("mission control")))
    select_card("Main")
    # A healthy running turn shows no restart on its card; its details offer it.
    step("While Main's turn runs healthily, its card and keys offer no restart", redrawn(lambda: has(r"\bv\s+watch\s+e\s+edit\b") and not has(r"\br\s+restart\b") and card_chips("Main") == ["watch", "edit"]), 15)
    os.write(master, b"\r")
    step("Its details offer the restart of the running turn", redrawn(lambda: any(re.search(r"\bv +watch +r +restart +e +edit\b", line) and "select" not in line for line in screen())), 15)
    save_screen("connect-restart-offered")
    escape()
    serving["release"] = True
    step("Main's turn ends: idle again, with no restart", redrawn(lambda: has(r"\bv\s+watch\s+e\s+edit\b") and not has(r"\br\s+restart\b")), 30)
    escape()
    step("Mission control closes again", redrawn(lambda: not has("mission control")))
    settle()
    back.shutdown()
    command("/new")
    # The launch's warning toasts can still cover the end of the tagline.
    step("Home again, connected: the logo is back in place of the team coming up", redrawn(lambda: any("NurelCode  /  build" in line for line in screen())
         and not any("connecting to models" in line for line in screen())))
    assert ("GET", "/health", True) in serving["requests"] and ("POST", "/v1/chat/completions", False) in serving["requests"], serving["requests"]


HOME_SHORTCUTS = [("Mission control", "/mission", "ctrl+x o"), ("Terminal", "/t", "ctrl+x j"), ("Workflow", "/workflow", "ctrl+x d"), ("Files", "/files", "ctrl+x f"), ("Agents", "/agents", "ctrl+x a"),
                  ("Council", "/council", "ctrl+x k"), ("Themes", "/themes", "ctrl+x t"), ("Goal", "/goal", None), ("Paste images", "", "ctrl+v"), ("Help", "/nurel-help", None)]


def check_home():
    # A plain launch's home screen: below the runtime's prompt the team (main on, the optional code
    # reviewer off, each with its icon), how many are on, and a panel of NurelCode's shortcuts, each
    # with its command and the key the keymap binds, in two columns, then one, then one line of keys
    # on a short terminal. A click on a shortcut opens it. None of the hints that no longer fit.
    step = lambda label, condition, timeout=15: wait_for(label, condition, timeout)
    shortcut = lambda label, slash, key: re.compile(re.escape(label) + r"\s+" + re.escape(slash) + (r"\s+" + re.escape(key) if key else r"(\s|$)"))
    panel = lambda: all(any(shortcut(*item).search(line) for line in screen()) for item in HOME_SHORTCUTS)
    step("The home screen shows the shortcut panel", lambda: any("Shortcuts" in line for line in screen()), STARTUP)
    step("Each shortcut shows its command and its key", redrawn(panel))
    lines = screen()
    save_screen("home-140")
    rows = [line for line in lines if shortcut("Mission control", "/mission", "ctrl+x o").search(line)]
    assert len(rows) == 1 and shortcut("Terminal", "/t", "ctrl+x j").search(rows[0]), ("two columns at 140 columns, Terminal beside Mission control", lines)
    # The image helpers are off without a model: not on the team, neither listed nor counted off.
    step("The team shows main on and the optional agents off, counted as Mission control counts them", redrawn(lambda: any("1 agent · 1 off · 0 working" in line for line in screen())
         and any(re.search(r"● Main\s+◎ Code review off(\s|$)", line) for line in screen()) and not any("image to text" in line or "text to image" in line for line in screen())))
    text = "\n".join(screen())
    for stale in ["0 agents", "/workflow agents", "/effort thinking"]:
        assert stale not in text, (stale, text)
    for height, width, columns in [(40, 200, 2), (40, 120, 2), (40, 80, 2), (40, 70, 1)]:
        resize(height, width)
        step(f"At {width}x{height} the panel has {columns} column{'s' if columns > 1 else ''}", redrawn(lambda: panel() and (columns == 2) == any(
            shortcut("Mission control", "/mission", "ctrl+x o").search(line) and "Terminal" in line for line in screen())))
        save_screen(f"home-{width}x{height}")
    resize(24, 80)
    # The line keeps the commands that fit before help, in the panel's order.
    step("A short terminal shows one line of the commands instead of the panel", redrawn(lambda: not any("Shortcuts" in line for line in screen())
         and any(re.search(r"/mission\s+/t\s+/workflow\s+/files\s+/agents\s+/council\s+/nurel-help", line) for line in screen())))
    save_screen("home-80x24")
    prompt_ready()
    click_card("/workflow")
    step("A click on /workflow in that line opens the Workflow view", redrawn(lambda: any(re.search(r"NURELCODE\s+workflow", line) for line in screen())))
    escape()
    step("Esc closes the Workflow view", redrawn(lambda: not any(re.search(r"NURELCODE\s+workflow", line) for line in screen())))
    resize(14, 60)
    step("A tiny terminal hides the shortcuts", redrawn(lambda: not any("Shortcuts" in line or re.search(r"/mission\s+/t", line) for line in screen())))
    resize(40, 140)
    step("The panel is back at 140x40", redrawn(panel))
    prompt_ready()
    click_card("/goal")
    step("A click on /goal opens the target picker", redrawn(lambda: any("Choose a saved goal" in line for line in screen())
         and any("Write a new goal" in line for line in screen())))
    dialog_ready()
    command("Write a new goal")
    step("Write a new goal opens the goal prompt", redrawn(lambda: any("set a new goal" in line for line in screen())))
    os.write(master, b"\x1b")
    step("Esc closes the goal", redrawn(lambda: not any("set a new goal" in line for line in screen())))
    prompt_ready()
    click_card("Mission control")
    step("A click on Mission control opens it, with the home screen's numbers", redrawn(lambda: any(line.startswith("AGENTS 1 agent · 1 off ·") for line in screen())))
    os.write(master, b"\x1b")
    step("Esc returns to the home screen", redrawn(lambda: not any("AGENTS" in line for line in screen()) and panel()))
    prompt_ready()
    click_card("/nurel-help")
    step("A click on Help opens NurelCode help with Mission control and the terminal in it", redrawn(lambda: any("NurelCode help" in line for line in screen())
         and any(re.search(r"/mission\s+Mission control.*\(ctrl\+x o\).* /terminal or /t \(ctrl\+x j\)", line) for line in screen())))
    os.write(master, b"\x1b")
    step("Help closes", redrawn(lambda: not any("NurelCode help" in line for line in screen())))
    prompt_ready()
    click_card("Agents")
    step("A click on Agents opens the agent manager", redrawn(lambda: any("Manage agents" in line for line in screen())))
    os.write(master, b"\x1b")
    step("The agent manager closes", redrawn(lambda: not any("Manage agents" in line for line in screen())))
    # A light theme in ASCII glyphs: the panel's border and the team's icons in ASCII.
    prompt_ready()
    click_card("Themes")
    step("A click on Themes opens them with the current theme near the top", redrawn(lambda: any("Themes" in line for line in screen())
         and any("Current theme" in line for line in screen()) and any("NurelCode dark · emerald on dark forest" in line for line in screen())))
    dialog_ready()
    command("Glyphs")
    step("Glyphs in Themes opens the glyph choice", redrawn(lambda: any("Measure the terminal's font" in line for line in screen())))
    dialog_ready()
    command("ascii")
    # Returning from Glyphs keeps the current theme visible; its real row stays near the top.
    # The saved choice checks the tier without requiring the Glyphs row to stay on screen too.
    theme_choice = root / "config" / "nurelcode" / "theme.json"
    step("Themes returns with the current NurelCode theme visible after choosing glyphs", redrawn(lambda: not any("Measure the terminal's font" in line for line in screen())
         and any("NurelCode dark · emerald on dark forest" in line for line in screen())
         and theme_choice.exists() and json.loads(theme_choice.read_text()) == {"theme": "nurelcode", "glyphs": "ascii"}))
    save_screen("themes-current-after-glyphs")
    dialog_ready()
    os.write(master, b"\x1b[B")
    probe_until(lambda state: state.get("theme") == "castle-keep", "Moving below the current theme did not preview Castle Keep")
    step("Previewing another theme keeps the opening theme in its Current theme group", redrawn(lambda: any("Current theme" in line for line in screen())
         and any("NurelCode dark · emerald on dark forest" in line for line in screen()) and any("Castle Keep" in line for line in screen())))
    save_screen("themes-preview-keeps-order")
    os.write(master, b"\x1b")
    step("Esc closes the theme preview", redrawn(lambda: not any("Castle Keep" in line for line in screen())))
    probe_until(lambda state: not state["open"] and state.get("theme") == "nurelcode", "Leaving the preview did not restore the opening theme")
    prompt_ready()
    click_card("Themes")
    step("Reopening Themes after cancelling a preview keeps NurelCode current", redrawn(lambda: any("Current theme" in line for line in screen())
         and any("NurelCode dark · emerald on dark forest" in line for line in screen())))
    dialog_ready()
    command("Paper")
    step("The home screen draws in ASCII under the Paper theme", redrawn(lambda: not any("Castle Keep" in line for line in screen())
         and any(re.search(r"\.-+ Shortcuts -+\.", line) for line in screen()) and any(re.search(r"'-{20,}'", line) for line in screen()) and any(re.search(r"\| Mission control\s+/mission\s+ctrl\+x o", line) for line in screen())
         and any(re.search(r"o Main\s+\S Code review off", line) for line in screen())))
    probe_until(lambda state: not state["open"] and state.get("theme") == "paper", "Keeping Paper did not select it in the runtime")
    step("Keeping Paper saves the theme and retains the chosen glyph tier", lambda: json.loads(theme_choice.read_text()) == {"theme": "paper", "glyphs": "ascii"})
    save_screen("home-paper-ascii")
    prompt_ready()
    trace = [json.loads(line) for line in (root / "trace.jsonl").read_text().splitlines()[trace_start:]]
    assert not any(item.get("event") == "request" and item.get("tools") for item in trace), "The home screen submitted a chat"


def check_bridge():
    # /bridge sets up main's bridge to an external peer from the terminal: the folder, the peer and
    # merging, typed into its dialogs; a peer's message posted to the exchange appears in the
    # conversation; w writes to the peer as the user; o turns the bridge off and on again; and the
    # sidebar keeps a line about it that opens the panel.
    step = lambda label, condition, timeout=15: wait_for(label, condition, timeout)
    step("Native session rendered", lambda: b"PTY-STRESS-MARKER" in rendered(), STARTUP)
    exchange = root / "collab"
    settings = root / "project" / ".nurel" / "bridge.json"
    prompt_ready()
    command("/bridge")
    step("The bridge panel opens, not set up yet", redrawn(lambda: any("not set up: press s" in line for line in screen())))
    save_screen("bridge-empty")
    def answer(text):
        dialog_ready()
        for character in text:
            os.write(master, character.encode())
            pump(0.02)
        os.write(master, b"\r")
        pump(0.2)
    os.write(master, b"s")
    step("Setup asks for the exchange folder", redrawn(lambda: any("Bridge · shared exchange folder" in line for line in screen())))
    answer(str(exchange))
    step("Then the peer's name", redrawn(lambda: any("Bridge · peer names" in line for line in screen())))
    answer("claude")
    step("Then how peer tasks merge", redrawn(lambda: any("Bridge · peer tasks merge" in line for line in screen())))
    # The dialog proposes auto; Enter keeps it.
    dialog_ready()
    os.write(master, b"\r")
    step("The bridge is set up and says main needs one restart for its tools", redrawn(lambda: any("Bridge set up" in line for line in screen())), 10)
    saved = json.loads(settings.read_text())
    assert [saved["exchange"], saved["peers"], saved["merge"], saved["enabled"]] == [str(exchange), ["claude"], "auto", True], saved
    step("The header names both sides", redrawn(lambda: any("nurel ↔ claude · on · merges auto" in line for line in screen())))
    (exchange / "messages" / "0001-claude-to-nurel.md").write_text("from: claude\nto: nurel\nsubject: Add a dark theme\ntime: 2026-10-17T12:00:00Z\n\nCriteria: a toggle in settings\n")
    step("The peer's message appears as a request", redrawn(lambda: any("claude →" in line and "request" in line and "Add a dark theme" in line for line in screen())), 15)
    save_screen("bridge-conversation")
    os.write(master, b"w")
    step("w asks for a message to the peer, as the user", redrawn(lambda: any("Write to claude as the user" in line for line in screen())))
    answer("Please add acceptance criteria")
    reply = exchange / "messages" / "0002-nurel-to-claude.md"
    step("The user's words reach the exchange, answering #1", lambda: reply.exists() and "From the user: Please add acceptance criteria" in reply.read_text() and "refs: #1" in reply.read_text(), 10)
    step("And show in the conversation", redrawn(lambda: any("→ claude" in line and "Re: Add a dark theme" in line for line in screen())), 10)
    os.write(master, b"o")
    step("o turns the bridge off", lambda: json.loads(settings.read_text())["enabled"] is False, 10)
    step("The header says off", redrawn(lambda: any("nurel ↔ claude · off" in line for line in screen())))
    os.write(master, b"o")
    step("o turns it on again", lambda: json.loads(settings.read_text())["enabled"] is True, 10)
    os.write(master, b"\x1b")
    step("Esc closes the panel", redrawn(lambda: not any("Conversation" in line for line in screen())))
    step("The sidebar keeps a line about the bridge", redrawn(lambda: any("Bridge · claude" in line and "/bridge" in line for line in screen())), 10)
    save_screen("bridge-sidebar")


def check_startup():
    # A launch in a terminal: NurelCode's loading screen at once, drawn by nurelcode before the runtime
    # has started, in the current theme and saying what it does; the runtime starts on it and
    # NurelCode's view of the team coming up, with the chat prompt, follows within moments of the
    # runtime's own first frame; then the full home. Each step is in the launch's startup timeline.
    step = lambda label, condition, timeout=15: wait_for(label, condition, timeout)
    entry = str(Path(__file__).parent.parent.parent.parent / "src/entry.js")
    timeline = lambda: json.loads(owned([NODE, entry, "startup", "--launches", "1", "--json"], STARTUP, env=env))["launches"][0]
    runtime_screen = b"\x1b[?1049h\x1b[>4;1m"
    # The whole frame: the status, then the footer, which the screen draws last.
    step("NurelCode's loading screen shows before the runtime starts", lambda: b"tarting the runtime" in rendered() and b"local first" in rendered(), STARTUP)
    shown = time.monotonic() - launched
    timings["loading screen"] = round(shown, 3)
    timings["slowdown"] = round(slowdown, 2)
    # Within 1.5 s on an idle machine, as many times longer as a bare start is slower in this run.
    limit = 1.5 * slowdown
    print(f"Loading screen after {shown * 1000:.0f} ms (bound {limit:.2f} s, starts {slowdown:.1f}x as slow as idle)", flush=True)
    assert runtime_screen not in output, "the loading screen comes before anything of the runtime's"
    assert shown < limit, f"the loading screen took {shown:.2f} s; the bound is {limit:.2f} s (1.5 s, starts here {slowdown:.1f}x as slow as idle)"
    lines = screen()
    assert any(re.search(r"NurelCode · [Ss]tarting the runtime", line) for line in lines) and any("local first ·" in line for line in lines), lines
    save_screen("startup-loading")
    step("The runtime starts on it", lambda: runtime_screen in output, STARTUP)
    started = time.monotonic()
    step("NurelCode's view and the chat prompt follow the runtime's first frame", lambda: any("Ask anything" in line for line in screen())
         and any("local first ·" in line for line in screen()), STARTUP)
    timings["first frame after the runtime started"] = round(time.monotonic() - started, 3)
    save_screen("startup-first-frame")
    step("The full home follows", lambda: any("Shortcuts" in line for line in screen()), STARTUP)
    step("Launched with --allow-all, the home screen marks it", lambda: any(re.search(r"\ballow-all\b", line) for line in screen()))
    save_screen("startup-allow-all")
    launch = timeline()
    names = [item["name"] for item in launch["steps"]] + [item["name"] for item in launch["marks"]]
    assert all(name in names for name in ["registry", "runtime version", "tui config", "spawn", "tui first frame", "inline-commands-plugin init"]), names
    assert launch["screenMs"] < launch["spawnMs"] < launch["firstFrameMs"], launch
    step("The timeline names when the chat showed", lambda: (shown_at := timeline()).get("chatMs") is not None and shown_at["chatMs"] >= shown_at["firstFrameMs"], STARTUP)
    # /update is NurelCode's, in the place of the runtime's own: the slash list offers it, never "Update
    # OpenCode", and on a checkout up to date with its origin it says so, offering no restart; a newer
    # release is offered with a question, and Esc leaves the checkout as it was.
    typed = len(output)
    command("/update", lambda: step("The slash list offers /update", lambda: b"/update" in rendered(typed)))
    assert b"Update OpenCode" not in rendered(typed), "the runtime's own update is offered"
    step("/update opens Update NurelCode and says it is already up to date", redrawn(lambda: any("Update NurelCode" in line for line in screen())
         and any("is already up to date." in line for line in screen())), STARTUP)
    assert not any("Restart now" in line for line in screen()), "a current NurelCode is offered no restart"
    save_screen("update-current")
    escape()
    step("Esc closes it", redrawn(lambda: not any("Update NurelCode" in line for line in screen())))
    # A newer release on its origin is offered, and nothing updates until the user says yes.
    checkout = root / "update-checkout"
    before = owned(["git", "rev-parse", "HEAD"], STARTUP, cwd=checkout).strip()
    for file, text in [("package.json", json.dumps({"version": "99.0.0"})), ("packages/workflow/package.json", json.dumps({"version": "99.0.0", "type": "module"}))]:
        (root / "update-seed" / file).write_text(text)
    for args in [["add", "-A"], ["-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "chore(release): prepare NurelCode 99.0.0 metadata"],
                 ["tag", "nurelcode-v99.0.0"], ["push", "--quiet", str(root / "update-origin.git"), "main", "nurelcode-v99.0.0"]]:
        owned(["git", *args], STARTUP, cwd=root / "update-seed", env=git_env)
    typed = len(output)
    command("/update", lambda: step("The slash list offers /update again", lambda: b"/update" in rendered(typed)))
    step("/update offers the newer release and asks first", redrawn(lambda: any("99.0.0" in line and "is available" in line for line in screen())
         and any("Update now?" in line for line in screen()) and any("Update now" in line and "?" not in line for line in screen())), STARTUP)
    save_screen("update-offer")
    escape()
    step("Esc leaves it for later", redrawn(lambda: not any("Update NurelCode" in line for line in screen())))
    assert owned(["git", "rev-parse", "HEAD"], STARTUP, cwd=checkout).strip() == before, "/update updated without the user's yes"


def check_onboarding():
    # A first launch without a model server: the UI is up at once and says so, and the welcome
    # replaces the runtime's own provider list: the team with their avatars, before anything is set
    # up. Esc skips it to the dialog that adds a model server, and it is remembered; /welcome shows
    # it again and walks on to a theme (previewed as the list moves), then that dialog.
    # The server's URL, then a model it serves; saved, NurelCode restarts on it by itself and the
    # chat reaches that server.
    step = lambda label, condition, timeout=15: wait_for(label, condition, timeout)
    # The image helpers are not on a new team, so the welcome introduces neither.
    team = ["Main", "Coders", "Code reviewers", "Skeptic", "Pragmatist", "Inventor"]
    welcome = lambda: any("Welcome to NurelCode" in line for line in screen())
    server_dialog = lambda: any("Add a model server for the main model" in line for line in screen())
    step("The home screen says no model server is configured", lambda: any("No model server configured" in line and "/endpoint" in line for line in screen()), STARTUP)
    started = json.loads(registry_file.read_text())
    assert started["main"] is None and started["providers"] == {}, "the launch started the registry init makes"
    step("The welcome opens first, with every role, its avatar and what it does", redrawn(lambda: welcome()
         and all(any(f" {name} · " in line for line in screen()) for name in team)
         and any("╭───╮" in line for line in screen()) and any("/\\_/\\" in line for line in screen())
         # The council in its own looks: the owl, the gear and the flask, none a role's.
         and any("{o,o}" in line or "{O,o}" in line or "{o,O}" in line for line in screen()) and any("<(" in line or "-(" in line for line in screen())
         and any("Talks with you, plans the work" in line for line in screen())
         and not any("Image to text" in line or "Text to image" in line for line in screen())), 20)
    assert not server_dialog(), "the model server waits for the welcome"
    save_screen("onboarding-welcome")
    # The coders' bot mouths (writing) change from frame to frame.
    mouths = lambda: re.findall(r"╰[─▪▫]{3}╯", "\n".join(screen()))
    first = mouths()
    step("The team's avatars move while the welcome shows", redrawn(lambda: mouths() and mouths() != first))
    # A terminal too short for the avatars lists the roles one a line, each with what it does.
    resize(24, 80)
    lines = {"Main": "Talks", "Coders": "Build", "Code reviewers": "Read", "Skeptic": "Assumes", "Pragmatist": "Finds", "Inventor": "Reframes"}
    step("A short terminal lists every role on a line of its own", redrawn(lambda: welcome() and not any("╭───╮" in line for line in screen())
         and all(any(re.search(rf"\S {name}\s+{first}\b", line) for line in screen()) for name, first in lines.items())))
    save_screen("onboarding-welcome-short")
    resize(40, 140)
    step("A tall one shows the avatars again", redrawn(lambda: welcome() and any("╭───╮" in line for line in screen())))
    os.write(master, b"\x1b")
    step("Esc skips the welcome to the dialog that adds a model server", redrawn(lambda: server_dialog() and not welcome()))
    kv = lambda: [json.loads(file.read_text()) for file in (root / "state").rglob("kv.json")]
    # Project history uses isolated live state until the launcher settles settings on restart.
    step("The active UI recorded the welcome", lambda: any(json.loads(file.read_text()).get("nurel.welcome") is True
         for file in (root / "tmp").glob("nurelcode-live-*/state/**/kv.json")))
    os.write(master, b"\x1b")
    step("Esc closes that dialog too; the home screen still says no model server", redrawn(lambda: not server_dialog()
         and any("No model server configured" in line for line in screen())))
    prompt_ready()
    check_thinking_home()
    command("/welcome")
    step("/welcome shows the welcome again", redrawn(welcome))
    os.write(master, b"\r")
    step("Enter goes on to the themes", redrawn(lambda: not welcome() and any(re.search(r"\bThemes\b", line) for line in screen())))
    dialog_ready()
    os.write(master, b"\x1b[B")
    settle()
    os.write(master, b"\r")
    step("The theme is saved", lambda: (root / "config" / "nurelcode" / "theme.json").exists())
    step("Then the dialog that adds a model server opens", redrawn(server_dialog))
    step("It shows where servers usually are", redrawn(lambda: any("http://127.0.0.1:11434/v1" in line for line in screen())))
    save_screen("onboarding-dialog")
    dialog_ready()
    url = f"http://127.0.0.1:{fixture.server_address[1]}/v1"
    for character in url:
        os.write(master, character.encode())
        pump(0.02)
    os.write(master, b"\r")
    step("The server's models are listed to choose main from", redrawn(lambda: any("Main model · 2 models on 127.0.0.1" in line for line in screen())
                                                                        and any("onboarded-model" in line for line in screen())), 20)
    assert ("GET", "/v1/models") in serving["requests"], serving["requests"]
    save_screen("onboarding-models")
    os.write(master, b"\r")
    # The toast wraps its message: "Main model: local/onboarded-model, as the default for every project
    # without a choice of its own. Restarting NurelCode on it…".
    step("Saved: NurelCode says it restarts on the new main model", redrawn(lambda: any("Main model: local/onboarded-model" in line for line in screen())
                                                                         and any("Restarting" in line for line in screen())))
    saved = json.loads(registry_file.read_text())
    assert saved["main"] == "local/onboarded-model", saved["main"]
    assert saved["providers"]["local"]["baseURL"] == url, saved["providers"]
    assert any(name.startswith("registry-before-endpoint-add-") for name in os.listdir(root / "backups")), "the previous registry was backed up"
    step("NurelCode starts again by itself, now with a model server", redrawn(lambda: not any("No model server" in line for line in screen())
         and any(re.search(r"● Ready|Connecting to your agents", line) for line in screen())), 60)
    step("The welcome is remembered on this machine", lambda: any(values.get("nurel.welcome") is True for values in kv()))
    save_screen("onboarding-restarted")
    # The Ready gauge can draw before focus and the input buffer have settled.
    # Observe the host, then use the same paced keys/one Enter as other scenarios.
    prompt_ready()
    command("hello onboarded", before_submit=lambda: probe_until(
        lambda state: not state["open"] and state.get("focused") and state.get("text") == "hello onboarded",
        "The restarted prompt did not hold the complete chat before its single Enter", 10))
    steps.append("The restarted prompt held the complete chat before one Enter")
    print(steps[-1], flush=True)
    step("The chat reaches the server added in the UI", redrawn(lambda: any("ONBOARDED-REPLY" in line for line in screen())), 40)
    assert ("POST", "/v1/chat/completions") in serving["requests"], serving["requests"]
    save_screen("onboarding-chat")


def check_live_roster():
    # The user's flow: an agent added from Mission control's agents key runs at once, without a
    # restart: nothing runs, so the runtime reloads onto it (src/live-config-plugin.js), staying on this
    # session, and Mission control and the sidebar's team show it ready and count it; one added from a
    # terminal does the same. r in Mission control is the selected agent's own restart, never the
    # app's; /restart still starts NurelCode again on the same session. An agent's restart stops its
    # turn alone (check_agent_restart). Turned off, an agent is off at once; removed, it leaves at once.
    step = lambda label, condition, timeout=15: wait_for(label, condition, timeout)
    has = lambda pattern: any(re.search(pattern, line) for line in screen())
    starts = lambda: len((root / "launch-observer.jsonl").read_text().splitlines())

    step("The home screen is up", lambda: has(r"● Ready"), STARTUP)
    command("/sessions")
    step("The session list opens", redrawn(lambda: has("TUI fixture")))
    os.write(master, b"\r")
    step("The session opens beside the sidebar's team", redrawn(lambda: has(r"TEAM") and has(r"Main\s+idle")), 20)
    command("/mission")
    step("Mission control opens with one agent on", redrawn(lambda: has("mission control") and has(r"AGENTS 1 agent\b")))
    os.write(master, b"m")
    step("Its agents key opens the agent manager", redrawn(lambda: has("Manage agents")))
    dialog_ready()
    offset = command("Add an agent")
    step("The new agent's name is asked", lambda: b"enter submit" in rendered(offset))
    offset = command("live-review")
    step("Then its role", lambda: "live-review · choose a role".encode() in rendered(offset))
    offset = command("Reviewer")
    step("Then its model", lambda: b"lan/glm" in rendered(offset))
    offset = command("lan/glm")
    step("Then its description", lambda: b"enter submit" in rendered(offset))
    command("Live roster check")
    step("The agent is saved", lambda: agent("live-review").get("enabled") is True)
    step("Without a restart, the runtime runs it", lambda: runs("live-review", enabled=True), 30)
    step("Mission control shows its card ready and counts it", redrawn(lambda: has(r"live review\s+(ready|idle)") and has(r"AGENTS 2 agents\b")
         and not has("not st") and not has("when the team is idle") and not has("/restart")), 30)
    step("Mission control offers no app restart in its keys", redrawn(lambda: has(r"^\s*tab\s+select\b") and not has(r"^\s*r\s+restart\s+tab\s+select\b")))
    step("Running now and idle, its card offers watch, edit and disable", redrawn(lambda: card_chips("live review") == ["watch", "edit", "disable"]))
    select_card("live review")
    step("Selected, its keys offer watch, edit and disable", redrawn(lambda: has(r"^\s*tab\s+select\s+\S+\s+open\s+v\s+watch\s+e\s+edit\s+d\s+disable\b")))
    save_screen("live-mission-added")
    # Another process: nurelcode agent add in a terminal.
    added = subprocess.run([NODE, str(Path(__file__).parent.parent.parent.parent / "src/entry.js"), "--registry", str(registry_file), "agent", "add", "cli-review",
                            "--model", "lan/glm", "--description", "Added from a terminal"], cwd=root / "project", env=env, stdin=subprocess.DEVNULL,
                           capture_output=True, text=True, timeout=60)
    assert added.returncode == 0, added.stderr[-2000:]
    step("An agent added from a terminal runs as the registry changes", lambda: runs("cli-review", enabled=True), 30)
    step("Mission control shows it ready and counts it", redrawn(lambda: has(r"cli review\s+(ready|idle)") and has(r"AGENTS 3 agents\b")), 30)
    os.write(master, b"\x1b")
    step("Esc closes Mission control", redrawn(lambda: not has("mission control")))
    step("The sidebar's team rows show both ready", redrawn(lambda: has(r"live review\s+ready") and has(r"cli review\s+ready")))
    step("No line waits for a restart", redrawn(lambda: not has("agent change") and not has("/restart")))
    save_screen("live-sidebar-added")
    before = starts()
    manager()
    step("The agent manager lists both with nothing waiting", redrawn(lambda: has("live-review") and has("cli-review") and not has("when the team is idle") and not has("/restart")))
    # A bare Escape must be decoded before the next probe's escape sequence.
    os.write(master, b"\x1b")
    step("Esc closes the agent manager", redrawn(lambda: not has("Manage agents")))
    assert starts() == before and process.poll() is None, "adding agents restarted NurelCode"
    prompt_ready()
    command("/mission")
    step("Mission control opens again", redrawn(lambda: has("mission control")))
    # r is the selected agent's own restart, never the app's: Main, idle, has no turn to stop, so its
    # keys offer none and r does nothing.
    select_card("Main")
    step("Idle Main's keys offer no restart", redrawn(lambda: has(r"\bv\s+watch\s+e\s+edit\b") and not has(r"\br\s+restart\b")))
    offset = len(output)
    os.write(master, b"r")
    settle()
    assert b"has no turn running" not in rendered(offset) and b"Stop Main's running turn?" not in rendered(offset), "r on idle Main did something"
    assert starts() == before and process.poll() is None, "r restarted NurelCode"
    os.write(master, b"\x1b")
    step("Esc closes Mission control", redrawn(lambda: not has("mission control")))
    # Save a different theme for this chat, then restart the whole app on it.
    prompt_ready()
    offset = command("/themes")
    step("The open chat has its own theme picker", lambda: b"Use default theme" in rendered(offset))
    dialog_ready()
    command("Paper")
    pinned = root / "config" / "nurelcode" / "session-themes" / (session + ".json")
    step("Paper is pinned to the chat before restart", lambda: pinned.exists() and json.loads(pinned.read_text())["theme"] == "paper")
    prompt_ready()
    command("/restart")
    step("/restart restarts NurelCode", lambda: starts() > before, 30)
    restart = json.loads((root / "launch-observer.jsonl").read_text().splitlines()[-1])
    argv = restart["argv"]
    assert "--session" in argv and argv[argv.index("--session") + 1] == session, ("the restart opens the same session", argv)
    assert restart["before"]["theme"] == "paper", "the session theme must reach the runtime before its first frame"
    # The old process's last frame stays on the terminal until the new one draws: on a loaded machine
    # the new runtime takes longer than a probe's 5 s to come up, so wait for its probe first.
    probe_until(lambda state: not state["open"] and state.get("focused") and state.get("text") == "", "The restarted NurelCode did not come up", STARTUP)
    probe_until(lambda state: state.get("theme") == "paper", "The restarted runtime lost the session theme")
    step("The restarted chat kept Paper", lambda: json.loads(pinned.read_text())["theme"] == "paper")
    step("The restarted runtime runs both, on the same session", redrawn(lambda: has(r"live review\s+ready") and has(r"cli review\s+ready")
                                                                       and not has("agent change")), STARTUP)
    save_screen("live-restarted")
    check_agent_restart(step, has, select_card, card_chips, starts)
    # Mission control's d takes Manage agents' steps; the card follows the registry at once.
    select_card("live review")
    step("Running now and idle, its card and keys offer watch and no restart", redrawn(lambda: card_chips("live review") == ["watch", "edit", "disable"]
         and has(r"\bv\s+watch\s+e\s+edit\s+d\s+disable\b") and not has(r"\br\s+restart\b")))
    offset = len(output)
    os.write(master, b"d")
    step("d in Mission control turns the agent off", lambda: agent("live-review").get("enabled") is False)
    step("Its card is off at once, counted off, with no restart of any kind", redrawn(lambda: has(r"live review\s+off") and has(r"AGENTS 2 agents · \d+ off\b")
         and card_chips("live review") == ["edit", "enable"] and has(r"^\s*tab\s+select\s+\S+\s+open\s+e\s+edit\s+d\s+enable\b") and not has(r"\br\s+restart\b")))
    step("Mission control says what d did", lambda: b"live-review disabled." in rendered(offset), 30)
    assert not any("live-review disabled. Applies" in line for line in screen()), screen()
    save_screen("live-mission-disabled")
    os.write(master, b"\x1b")
    step("Esc closes Mission control", redrawn(lambda: not has("mission control")))
    step("The sidebar shows it off at once", redrawn(lambda: has(r"live review\s+off")))
    step("The runtime drops it without a restart", lambda: runs("live-review", enabled=False), 30)
    step("No line waits for a restart", redrawn(lambda: not has("agent change") and not has("/restart")))
    edit("live-review")
    offset = command("Remove")
    step("Its removal is confirmed first", lambda: b"Confirm" in rendered(offset))
    os.write(master, b"\r")
    step("The agent is removed", lambda: not agent("live-review"))
    step("It leaves the sidebar at once", redrawn(lambda: not has("live review") and has(r"cli review\s+ready")))
    assert not runs("live-review", enabled=True), "a removed agent does not run"
    save_screen("live-removed")


def check_council_metrics():
    # A consultation in its opening: sage, cold, mid-turn while its server reads its prompt; skeptic,
    # a fork of main, generating after a reminder; owl posted and waiting. Each member's card shows
    # what it does or what the board waits for, the context its seat holds (the fork's own reply,
    # not main's copied chat) and its tokens/s or prompt reading: in the sidebar while the council
    # sits, pointed at (its last turn and first byte) and in its details on a click, in Mission
    # control and on the council screen.
    side = lambda: [line[-42:] for line in screen()]
    has_side = lambda pattern: any(re.search(pattern, line) for line in side())
    has = lambda pattern: any(re.search(pattern, line) for line in screen())

    def under(pattern):
        # The sidebar line below a member's row: its numbers.
        lines = side()
        row = next((index for index, line in enumerate(lines[:-1]) if re.search(pattern, line)), None)
        return lines[row + 1] if row is not None else ""

    def row_of(pattern):
        # A member's sidebar row on a repainted screen, as (row, column of its name, the screen's lines).
        for _ in range(10):
            lines = redrawn(screen)()
            found = next(((index, columns - 42 + match.start()) for index, line in enumerate(lines) if (match := re.search(pattern, line[-42:]))), None)
            if found:
                return (*found, lines)
            settle()
        raise AssertionError(f"No sidebar row matches {pattern}: {lines}")

    wait_for("Native session rendered", lambda: b"PTY-STRESS-MARKER" in rendered(), STARTUP)
    wait_for("The convened council sits in the sidebar, each member saying what it does or waits for", redrawn(lambda: has_side(r"sage\s+A · opening · \d+[sm]")
        and has_side(r"skeptic\s+B · opening reminder · \d+[sm]") and has_side(r"owl\s+C · waits for A, B · \d+[sm]")), 30)
    wait_for("Sage's server reads its prompt, beside the context its seat holds", redrawn(lambda: re.search(r"reading 1\d(\.\d)?K\s+ctx 43% 110\.2K/256K", under(r"sage\s+A ·"))), 30)
    wait_for("Skeptic generates; only the fork's own reply counts toward its context", redrawn(lambda: re.search(r"\d+ tok/s\s+ctx 19% 49\.1K/256K", under(r"skeptic\s+B ·"))), 30)
    wait_for("Owl, waiting, shows the context its seat holds", redrawn(lambda: re.search(r"ctx 12% 29\.8K/256K", under(r"owl\s+C ·"))))
    assert not has_side(r"ctx 7\d%"), "main's copied chat counted toward the fork's context"
    settle()
    redrawn(lambda: True)()
    save_screen("council-sidebar")

    # Pointed at, a row shows its last turn and first byte; the pointer leaving brings the numbers back.
    row, column, _ = row_of(r"sage\s+A ·")
    os.write(master, f"\x1b[<35;{column + 2};{row + 1}M".encode())
    wait_for("Pointing at sage shows its last turn and first byte", lambda: re.search(r"Last turn 109\.4K in · 800 out", under(r"sage\s+A ·")), 10)
    save_screen("council-sidebar-hover")
    os.write(master, b"\x1b[<35;2;2M")
    wait_for("Leaving the row brings its numbers back", lambda: re.search(r"reading 1\d(\.\d)?K", under(r"sage\s+A ·")), 10)

    # A click opens its details: what it does, what its seat holds and how fast it answered.
    row, column, lines = row_of(r"sage\s+A ·")
    click_cell("sage's sidebar row", row, column + 1, lines)
    wait_for("Sage's details say what it does, its context and its first byte", redrawn(lambda: has(r"sage") and has("COUNCIL") and has(r"opening turn, running \d+[sm]")
        and has(r"43% · 110\.2K / 256K") and has(r"first byte\s+1\.2 s")), 15)
    save_screen("council-details")
    escape()
    probe_until(lambda state: not state["open"], "The member's details did not close")

    # Mission control's council cards show the same.
    prompt_ready()
    command("/mission")
    wait_for("Mission control counts the members apart, the two at work as working", redrawn(lambda: has(r"AGENTS .*· 3 council · 2 working")), 15)
    # The council's cards follow the team's: selecting the last scrolls them into view. Its digit is the
    # number of cards, which AGENTS counts (agents on, off and council; src/ui/mission-model.js): the
    # team here is main and the reviewer, as image helpers without a model are not on it.
    counted = next(match for line in screen() if (match := re.search(r"AGENTS (\d+) agents? · (?:(\d+) off · )?(\d+) council", line)))
    last = sum(int(count or 0) for count in counted.groups())
    assert last <= 9, counted[0]
    os.write(master, str(last).encode())
    wait_for("The last council card is selected", redrawn(lambda: has(r"▶ COUNCIL")))
    wait_for("Each member's card shows what it does, its numbers and its context", redrawn(lambda: has(r"sage A · opening · \d+[sm]") and has(r"reading 1\d(\.\d)?K")
        and has(r"ctx\s+\S+\s+43% 110\.2K/256K") and has(r"skeptic B · opening reminder") and has(r"\d+ tok/s") and has(r"ctx\s+\S+\s+19% 49\.1K/256K")
        and has(r"owl C · waits for A, B")), 15)
    settle()
    redrawn(lambda: True)()
    save_screen("council-mission")
    escape()
    wait_for("Mission control closed", redrawn(lambda: not has("mission control")))

    # The council screen's cards: what the board waits for in full, the numbers and the context gauge.
    prompt_ready()
    command("/council")
    wait_for("The council screen's cards show each member's turn, numbers and context", redrawn(lambda: has("MEMBERS") and has(r"opening turn, running \d+[sm]")
        and has(r"opening turn, running \d+[sm] · reminder sent") and has(r"waits for A sage, B skeptic · \d+[sm]")
        and has(r"reading 1\d(\.\d)?K") and has(r"\d+ tok/s") and has(r"ctx\s+\S+\s+43% 110\.2K/256K") and has(r"ctx\s+\S+\s+19% 49\.1K/256K")), 15)
    settle()
    redrawn(lambda: True)()
    save_screen("council-screen")
    escape()
    wait_for("The council screen closed", redrawn(lambda: not has("MEMBERS")))
    prompt_ready()
    trace = [json.loads(line) for line in (root / "trace.jsonl").read_text().splitlines()[trace_start:]]
    assert not any(item.get("event") == "request" for item in trace), "Showing the council sent a request"

def check_agent_restart(step, has, select_card, card_chips, starts):
    # An agent's own restart stops that agent's turn and nothing else: main's streaming turn stops
    # after a question, in the same app process (no new launch), and the other agents stay as they
    # were; on an idle agent it asks nothing and stops nothing.
    launched = json.loads((root / "launch-observer.jsonl").read_text().splitlines()[-1])["pid"]
    before = starts()
    prompt_ready()
    command("HOLD-TURN: stream until stopped")
    step("Main's turn streams from the stand-in server", lambda: serving["held"] == 1, 30)
    command("/mission")
    step("Mission control opens while Main works, both agents counted on", redrawn(lambda: has("mission control") and has(r"AGENTS 3 agents\b")), 15)
    select_card("Main")
    # A healthy turn's card shows no restart, but r still reaches it (its details list it).
    step("Main's keys show no restart for a healthy turn", redrawn(lambda: has(r"\bv\s+watch\s+e\s+edit\b") and not has(r"\br\s+restart\b")))
    offset = len(output)
    os.write(master, b"r")
    step("r asks before stopping Main's running turn", lambda: b"Stop Main's running turn?" in rendered(offset), 15)
    save_screen("live-agent-restart-asked")
    os.write(master, b"\r")
    step("Confirmed, Main's turn stops at the server", lambda: serving["aborted"] == 1, 30)
    # The stop acknowledgement can precede the idle event. Require both the acknowledgement and the idle card.
    step("Mission control acknowledges the stop", lambda: b"Stopped Main's turn; it is ready for your next message." in rendered(offset)
         or b"Stop requested for Main." in rendered(offset), 30)
    step("Main's card is idle again", redrawn(lambda: has(r"Main\s+idle")), 30)
    assert starts() == before and process.poll() is None, "an agent's restart restarted NurelCode"
    os.kill(launched, 0)
    steps.append(f"The same app process (pid {launched}) runs on: no new launch")
    step("The other agents are untouched", redrawn(lambda: card_chips("live review") == ["watch", "edit", "disable"] and has(r"cli review\s+ready")))
    assert serving["held"] == 1, "Main's turn was not sent again"
    step("Idle again, Main's keys offer no restart", redrawn(lambda: has(r"\bv\s+watch\s+e\s+edit\b") and not has(r"\br\s+restart\b")))
    # Idle, an agent has no turn to stop: no restart is offered, and r asks and stops nothing.
    select_card("live review")
    step("An idle agent's keys offer no restart", redrawn(lambda: not has(r"\br\s+restart\b")))
    offset = len(output)
    os.write(master, b"r")
    settle()
    assert b"Restart live review?" not in rendered(offset) and b"has no turn running" not in rendered(offset) and serving["aborted"] == 1 and starts() == before
    save_screen("live-agent-restarted")


def check_workflow():
    # The Workflow view (/workflow, Ctrl+X D): the pipeline of team tasks by stage with the selected
    # task's history, its details and its coder's; the agents' conversations as threads, in full (a
    # message longer than the log keeps is read from its mailbox), filtered by agent and task, and a
    # new message arriving while it is open; the team log as a timeline filtered by kind; the health
    # strip; the stacked layout of a narrow terminal. Esc returns to the chat, which submits nothing.
    has = lambda pattern: any(re.search(pattern, line) for line in screen())
    count = lambda text: sum(line.count(text) for line in screen())
    view = lambda: has(r"NURELCODE\s+workflow")
    # redrawn() leaves a resize pending; its replacement key map must be published
    # before this check sends navigation to the selected pane.
    press = lambda keys: (settled_frame(), os.write(master, keys), settle())
    wait_for("Native session rendered", lambda: b"PTY-STRESS-MARKER" in rendered(), STARTUP)
    prompt_ready()
    command("/workflow")
    wait_for("/workflow opens the Workflow view over the chat", redrawn(view))
    wait_for("The pipeline groups every task by stage", redrawn(lambda: all(has(pattern) for pattern in [r"QUEUED 1\b", r"CODING 3\b", r"REVIEW 1\b", r"GATE · TESTING 1\b",
        "WF-QUEUED", "WF-CODING", "WF-DOCS", "WF-FIX", "WF-REVIEW", "WF-GATE"])))
    wait_for("Each task shows its state with its time there, its coder, reviewer and gate state", redrawn(lambda: has(r"WF-GATE logout tests\s+testing \d+[sm]\b")
        and has(r"WF-CODING build the users API\s+running \d+[sm]\b") and has(r"tests coder → \S Code review · gate queued \d+[sm]") and has(r"api coder → \S Code review\b")))
    wait_for("A stuck task says why, from the root's note", redrawn(lambda: has(r"! Waiting for workspace test capacity") and has(r"NurelCode: The root could not resume")))
    wait_for("The health strip shows the gate queue, the lock wait and the stuck task", redrawn(lambda: has(r"GATE none running · 1 queued \(oldest \d+[sm]\)")
        and has(r"LOCK wait timed out 1m of 1m on main") and has(r"STUCK 1 task")))
    save_screen("workflow-pipeline")
    click_card("WF-GATE")
    wait_for("Clicking a task shows its history: transitions, the verdict, the lock and the gate", redrawn(lambda: has(r"TASK · WF-GATE")
        and has(r"reviewer \S Code review · attempt 1") and has(r"approved → testing") and has(r"Code review approved") and has(r"merge lock") and has(r"gate queued")))
    save_screen("workflow-task")
    os.write(master, b"\r")
    wait_for("Enter opens the task's details", redrawn(lambda: has(r"─ TASK ─") and has(workflow_state["tasks"]["gated"])))
    escape()
    wait_for("Esc closes the details back to the Workflow view", redrawn(lambda: view() and not has(r"─ TASK ─")))
    press(b"o")
    wait_for("o opens the selected task's coder", redrawn(lambda: has(r"\bCODER\b") and has(r"tests coder")))
    escape()
    wait_for("Esc closes the coder back to the Workflow view", redrawn(lambda: view() and not has(r"\bCODER\b")))
    resize(30, 100)
    wait_for("A narrow terminal stacks the task under the list", redrawn(lambda: has(r"PIPELINE · 6") and has(r"TASK · WF-GATE")
        and next(row for row, line in enumerate(screen()) if "PIPELINE · 6" in line) < next(row for row, line in enumerate(screen()) if "TASK · WF-GATE" in line)))
    save_screen("workflow-100x30")
    resize(40, 140)
    press(b"2")
    wait_for("Conversations list the agents' threads with icons, intents and counts", redrawn(lambda: has(r"CONVERSATIONS · 5\b")
        and has(r"Main → \S backend · request · urgent · 3") and has(r"backend → \S docs coder · handoff") and has(r"Main → \S docs coder · request")
        and has(r"Code review → \S ui coder · review") and has(r"Code review → \S tests coder · review")))
    wait_for("Following, the newest thread shows in full beside the list", redrawn(lambda: has(r"THREAD · Review of WF-GATE") and has("Logout tests cover the cookie.")))
    save_screen("workflow-conversations")
    click_card("WF-THREAD-REQUEST")
    wait_for("A thread opens with every message in full: request, urgent question, reply", redrawn(lambda: has(r"THREAD · Please add GET /users")
        and has(r"Main → \S backend · request · \d\d:\d\d:\d\d") and has(r"backend → \S Main · question · urgent") and has(r"Main → \S backend · reply")
        and has("WF-THREAD-QUESTION") and has("WF-THREAD-REPLY-FULL-TEXT")))
    save_screen("workflow-thread")
    click_card("WF-LONG-REQUEST")
    wait_for("The long request opens at its start", redrawn(lambda: has(r"THREAD · WF-LONG-REQUEST")))
    for _ in range(12):
        if has("END-OF-LONG-MESSAGE"):
            break
        press(b"\x1b[6~")
    wait_for("Page Down reaches the end of the long message, read in full from its mailbox", redrawn(lambda: has("END-OF-LONG-MESSAGE") and not has("reading the full message")))
    save_screen("workflow-long-message")
    os.write(master, b"\r")
    wait_for("Enter reads the thread across the screen", redrawn(lambda: has(r"THREAD · WF-LONG-REQUEST") and not has(r"CONVERSATIONS ·")))
    escape()
    wait_for("Esc brings the list back", redrawn(lambda: has(r"CONVERSATIONS · 5\b") and view()))
    for _ in range(16):
        if has(r"agent: docs coder"):
            break
        press(b"a")
    wait_for("a filters the threads by agent", redrawn(lambda: has(r"agent: docs coder") and has(r"CONVERSATIONS · 2 of 5")
        and has(r"backend → \S docs coder · handoff") and not has("WF-THREAD-REQUEST")))
    save_screen("workflow-filter-agent")
    press(b"x")
    wait_for("x clears the filter", redrawn(lambda: has(r"CONVERSATIONS · 5\b") and has("WF-THREAD-REQUEST") and has(r"agent: all")))
    press(b"s")
    wait_for("s filters the threads by task", redrawn(lambda: has(r"task: WF-GATE logout tests") and has(r"CONVERSATIONS · 1 of 5") and not has("WF-HANDOFF")))
    press(b"x")
    press(b"l")
    wait_for("l follows the conversations live again", redrawn(lambda: has(r"● live") and has(r"THREAD · Review of WF-GATE")))
    owned([NODE, str(Path(__file__).with_name("workflow-setup.js")), str(root), session, str(os.getpid()), "live"], STARTUP)
    wait_for("A new message appears in the open view and, followed, shows in full", redrawn(lambda: has(r"CONVERSATIONS · 6\b")
        and has(r"backend → \S Main · update") and has(r"THREAD · LIVE-MESSAGE") and count("LIVE-MESSAGE") >= 3), 20)
    save_screen("workflow-live")
    press(b"3")
    wait_for("The timeline lists the team log: transitions, verdicts, mail, notes and the lock", redrawn(lambda: has(r"TIMELINE · \d+") and has(r"new → queued · WF-QUEUED")
        and has(r"verdict found problems · WF-FIND") and has(r"mail → Main · update") and has(r"note The root could not resume") and has(r"lock merge lock · wait timed out")))
    save_screen("workflow-timeline")
    press(b"k")
    wait_for("k filters the timeline by kind", redrawn(lambda: has(r"kind: tasks") and has(r"approved → testing") and not has(r"verdict found problems") and not has(r"mail → Main")))
    for _ in range(5):
        if has(r"kind: warnings"):
            break
        press(b"k")
    wait_for("The warnings are the lock wait and the root's failed resume", redrawn(lambda: has(r"kind: warnings") and has(r"TIMELINE · 2\b")
        and has(r"lock merge lock") and has(r"note The root could not resume") and not has(r"new → queued")))
    save_screen("workflow-timeline-warnings")
    os.write(master, b"\r")
    wait_for("Enter on an event goes to its task in the pipeline", redrawn(lambda: has(r"PIPELINE · 6") and has(r"TASK · WF-GATE")))
    press(b"x")
    os.write(master, b"?")
    wait_for("? lists the Workflow view's keys", redrawn(lambda: has("Workflow keys") and has(r"ctrl\+x d or /workflow opens this view")))
    escape()
    wait_for("The keys close back to the view", redrawn(lambda: view() and not has("Workflow keys")))
    escape()
    wait_for("Esc closes the Workflow view", redrawn(lambda: not view()))
    prompt_ready()
    leader(b"d")
    wait_for("Ctrl+X D opens the Workflow view where it was", redrawn(lambda: view() and has(r"TASK · WF-GATE")))
    escape()
    wait_for("Esc closes it again", redrawn(lambda: not view()))
    prompt_ready()
    steps.append("The chat prompt regained focus after the Workflow view closed")
    resize(70, 220)
    command("/mission")
    wait_for("Mission lists the working reviewer", redrawn(lambda: has("mission control") and has(r"Code review\s+review")))
    lines = screen()
    row = next(index for index, line in enumerate(lines) if re.search(r"Code review\s+review", line))
    click_cell("Code review", row, lines[row].index("Code review") + 1, lines)
    wait_for("The reviewer offers Watch", redrawn(lambda: has(r"\bv +watch +r +restart +e +edit\b")))
    press(b"v")
    wait_for("Watch follows the active review past a newer task in testing", redrawn(lambda: has(r"watching.*Code review")
        and has(r"WF-REVIEW rate limits \(reviewing\)") and has("Review the rate limits") and has("PTY-STRESS-MARKER")), 15)
    save_screen("watch-reviewer")
    escape()
    wait_for("Leaving the review returns to Mission", redrawn(lambda: has("mission control") and not has("watching.*Code review")))
    escape()
    prompt_ready()
    trace = [json.loads(line) for line in (root / "trace.jsonl").read_text().splitlines()[trace_start:]]
    assert not any(item.get("event") == "request" and item.get("tools") for item in trace), "The Workflow view submitted a chat"


def check_team_setup():
    # The first launch after setup's team step shows the team the summary promised: on the home
    # screen and in Mission control the coders, the code reviewers and the council counted apart,
    # each card naming its model (a code reviewer's @reviewer too), the council in its own looks
    # (an owl, a gear, a flask) on the plain models setup chose, and no council set up behind the
    # user's back at launch. /council shows the same members on the same models.
    step = lambda label, condition, timeout=15: wait_for(label, condition, timeout)
    has = lambda pattern: any(re.search(pattern, line) for line in screen())
    step("The home screen is up after setup", lambda: has(r"Shortcuts"), STARTUP)
    step("The launch has connected to the team", redrawn(lambda: not has(r"Connecting to your agents|connecting to models")), 60)
    # The image helpers setup leaves without a model are not on the team, so nothing is counted off.
    step("The home screen counts the council apart, as Mission control does", redrawn(lambda: has(r"7 agents · 3 council · 0 working")))
    assert not has(r"Council set up:"), "the launch set up no council: setup's team step did"
    save_screen("team-home")
    resize(60, 250)
    command("/mission")
    # Frames are incremental: the whole grid is read once a repaint has drawn every card.
    step("Mission control counts what the summary said, a card each", redrawn(lambda: has(r"^AGENTS 7 agents · 3 council · 0 working · 1 provider")
         and "\n".join(screen()).count("─ COUNCIL ─") == 3 and not has(r"Shortcuts")))
    lines = screen()
    save_screen("team-mission")
    text = "\n".join(lines)
    assert text.count("─ CODER ─") == 4 and text.count("─ REVIEWER ─") == 2 and text.count("─ COUNCIL ─") == 3, text
    assert len(re.findall(r"disable\s+@coder · qwen36", text)) == 4, text
    assert len(re.findall(r"disable\s+@reviewer\b", text)) == 2, ("each code reviewer names its model", text)
    for model in ["pr-262k", "pr-524k", "qwen36-a"]:
        assert re.search(rf"disable\s+{re.escape(model)}\s", text), (model, text)
    assert re.search(r"\{[oO-],[oO-]\}", text) and re.search(r"[<-]\( . \)[>-]", text) and re.search(r"[/╱▟][_█]{5}[\\╲▙]", text), ("the council's own avatars", text)
    for name in ["skeptic", "pragmatist", "inventor"]:
        row = next(index for index, line in enumerate(lines) if re.search(rf"\b{name} idle", line))
        # A role's card can share the row: the avatar is what lies between the card's edge and its name.
        column = re.search(rf"\b{name} idle", lines[row]).start()
        avatar = lines[row][lines[row].rfind("│", 0, column) + 1:column]
        assert "/\\_/\\" not in avatar and "╭───╮" not in avatar, (f"{name} looks like no role", lines[row])
    escape()
    step("Esc closes Mission control", redrawn(lambda: not has(r"^AGENTS ")))
    command("/council")
    step("/council shows the members on the models setup chose", redrawn(lambda: has(r"\bskeptic idle") and has(r"pr-262k · 127\.0\.0\.1:\d+ · effort")
         and has(r"pr-524k · 127\.0\.0\.1:\d+ · effort") and has(r"qwen36-a · 127\.0\.0\.1:\d+ · effort")))
    save_screen("team-council")
    escape()
    step("Esc closes the council screen", redrawn(lambda: not has(r"NURELCODE\s+council")))


def check_connect_roles():
    # Nurel Connect's roles from inside the app, on the stand-in gateway (pennyroyal down, so @coder
    # answers with qwen36). /connections and the agent manager point to Connect roles, which lists each
    # role with its chain, where it comes from, what answers it now and its context. @coder's chain is
    # built from the gateway's models (glm refused: no tool calls) and saved for the key; the registry
    # follows the gateway's document at once and both coder cards name the model answering now, with
    # no restart. Back to the gateway's choice, they follow again.
    step = lambda label, condition, timeout=15: wait_for(label, condition, timeout)
    has = lambda pattern: any(re.search(pattern, line) for line in screen())
    coders = lambda model: len(re.findall(rf"disable\s+@coder · {re.escape(model)}\b", "\n".join(screen())))
    coder = lambda: json.loads(registry_file.read_text())["providers"]["nurel"]["models"]["coder"]
    step("The home screen is up", lambda: has(r"Shortcuts"), STARTUP)
    step("The launch has connected to the team", redrawn(lambda: not has(r"Connecting to your agents|connecting to models")), 60)
    resize(60, 250)
    command("/mission")
    step("Mission control's coder cards name @coder · qwen36", redrawn(lambda: has(r"^AGENTS ") and coders("qwen36") == 2))
    escape()
    step("Esc closes Mission control", redrawn(lambda: not has(r"^AGENTS ")))
    prompt_ready()
    command("/connections")
    step("/connections names the roles and Connect roles", redrawn(lambda: has(r"Nurel Connect roles") and has(r"@main qwen36 · @coder qwen36 · @reviewer ornith")
         and has(r"/connect-roles chooses the models behind each role for your key")))
    escape()
    prompt_ready()
    command("/connect-roles")
    step("Connect roles lists each role: chain, source, what answers now and its context", redrawn(lambda: has(r"Connect roles · nurel \(system\) · example-user")
         and has(r"@coder\s+qwen36 → pennyroyal · the operator's choice · qwen36 \(qwen36-a\) answers now, 262,144 tokens")
         and has(r"@main\s+pennyroyal → qwen36 · the operator's choice") and has(r"@reviewer\s+ornith → pennyroyal · the operator's choice · ornith answers now")))
    save_screen("connect-roles")
    dialog_ready()
    command("@coder")
    step("@coder's chain starts from the gateway's models, running ones apart, glm marked", redrawn(lambda: has(r"@coder · choose the model to ask first")
         and has(r"Running now") and has(r"Not running now") and has(r"Not for this role · no tool calls")))
    save_screen("connect-roles-chain")
    dialog_ready()
    command("glm")
    step("glm is refused for @coder: it takes no tool calls", redrawn(lambda: has(r"glm takes no tool calls") and has(r"@coder · choose the model to ask first")))
    for _ in range(3):
        os.write(master, b"\x7f")
        settle()
    command("pr-262k")
    step("pr-262k heads the chain; the rest can follow it", redrawn(lambda: has(r"@coder · pr-262k") and has(r"Save pr-262k") and has(r"Then ask · running now")))
    dialog_ready()
    command("qwen36-b")
    step("qwen36-b follows it", redrawn(lambda: has(r"@coder · pr-262k → qwen36-b") and has(r"Save pr-262k → qwen36-b")))
    dialog_ready()
    command("Save")
    step("Saved for the key, the registry follows the gateway at once", lambda: coder()["name"] == "@coder · pr-262k" and coder()["gateway"]["serves"] == "pr-262k", 20)
    prompt_ready()
    command("/mission")
    step("Both coder cards name the model answering @coder now, without a restart", redrawn(lambda: has(r"^AGENTS ") and coders("pr-262k") == 2 and coders("qwen36") == 0), 45)
    save_screen("connect-roles-mission")
    escape()
    step("Esc closes Mission control again", redrawn(lambda: not has(r"^AGENTS ")))
    manager()
    step("The agent manager offers Connect roles with the model answering each role", redrawn(lambda: has(r"Nurel Connect") and has(r"Connect roles\s+@main qwen36 · @coder pr-262k · @reviewer ornith")))
    command("Connect roles")
    step("Connect roles shows @coder as the key's own choice", redrawn(lambda: has(r"@coder\s+pr-262k → qwen36-b · your choice · pr-262k answers now, 262,144 tokens")))
    dialog_ready()
    command("@coder")
    step("A role chosen for the key can go back to the gateway's choice", redrawn(lambda: has(r"Go back to the gateway's choice")))
    dialog_ready()
    command("Go back")
    step("Back to the gateway's choice, the registry follows again", lambda: coder()["name"] == "@coder · qwen36", 20)
    prompt_ready()
    command("/mission")
    step("The coder cards follow back to qwen36", redrawn(lambda: has(r"^AGENTS ") and coders("qwen36") == 2), 45)
    escape()
    step("Esc closes Mission control", redrawn(lambda: not has(r"^AGENTS ")))
    # @video is a role of video engines: listed without a context, its chain built from the engines
    # alone (no chat model offered), saved for the key.
    prompt_ready()
    command("/connect-roles")
    step("Connect roles lists @video with its engines and no context", redrawn(lambda: has(r"@video\s+ltx-2\.5 → fasth3 · the operator's choice · ltx-2\.5 answers now")
         and not has(r"ltx-2\.5 answers now, ")))
    dialog_ready()
    command("@video")
    step("@video's chain offers its engines only", redrawn(lambda: has(r"@video · choose the engine to use first") and has(r"fasth3 ready · video engine")
         and has(r"ltx-2\.5 ready · video engine") and not has(r"tokens · (no )?tools") and not has(r"Not for this role")))
    save_screen("connect-roles-video")
    dialog_ready()
    command("fasth3")
    step("fasth3 heads @video's chain", redrawn(lambda: has(r"Save fasth3") and has(r"a plain take runs on the first")))
    dialog_ready()
    command("ltx-2.5")
    dialog_ready()
    command("Save")
    prompt_ready()
    command("/connect-roles")
    step("@video is saved for the key with fasth3 first", redrawn(lambda: has(r"@video\s+fasth3 → ltx-2\.5 · your choice · fasth3 answers now")), 20)
    save_screen("connect-roles-video-saved")
    escape()
    prompt_ready()
    check_role_switch(step, has)


def check_role_switch(step, has):
    # The gateway's operator moves @main from qwen36 (256K) to pr-524k (512K) while main works with
    # the user. Main's next reply comes from pr-524k at the gateway's new rev, and model sync follows it.
    # Without a restart the sidebar, Mission control and the chat footer then all name pr-524k, with
    # its window as the context's denominator; the cache log calls the reread a model switch; main
    # hears of it once, in a note on its next message, and its system prompt stays the same.
    log = root / "gateway-chats.jsonl"
    chats = lambda: [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []
    main_model = lambda: json.loads(registry_file.read_text())["providers"]["nurel"]["models"]["main"]
    note = "@main is now served by pr-524k (was qwen36); context 512K"
    sidebar = lambda window, share: has(rf"ctx {share}% 186\.6K/{window}|Context 186\.6K / {window} · {share}%")
    prompt_ready()
    command("Say ok")
    step("Main answers from the model serving @main, qwen36", redrawn(lambda: has(r"Nurel · @main · qwen36")), 45)
    step("The sidebar holds main's context in qwen36's window", redrawn(lambda: sidebar("256K", 73)), 20)
    (root / "operator.json").write_text(json.dumps({"rev": 37, "roles": {"main": ["pr-524k", "qwen36"]}}))
    prompt_ready()
    command("Say ok again")
    step("The reply at the gateway's new rev has model sync follow @main to pr-524k", lambda: main_model()["name"] == "@main · pr-524k" and main_model()["context"] == 524288, 30)
    step("Once main is idle the runtime takes it up: the chat footer names pr-524k", redrawn(lambda: has(r"Nurel · @main · pr-524k") and not has(r"@main · qwen36")), 45)
    step("The sidebar shows main's context in pr-524k's window", redrawn(lambda: sidebar("512K", 36)), 20)
    cache = root / "project" / ".nurel" / "cache-log.jsonl"
    step("The cache log calls main's reread a model switch, not the server's", lambda: cache.exists()
         and any(entry.get("cause") == "model-switch" and entry.get("detail") == "qwen36 → pr-524k" for entry in map(json.loads, cache.read_text().splitlines())), 20)
    save_screen("connect-roles-switch")
    command("/mission")
    step("Mission control's main card names pr-524k with the same window", redrawn(lambda: has(r"^AGENTS ") and has(r"@main · pr-524k") and not has(r"@main · qwen36")
         and has(r"36% 186\.6K/512K")), 45)
    save_screen("connect-roles-switch-mission")
    escape()
    step("Esc closes Mission control at the end", redrawn(lambda: not has(r"^AGENTS ")))
    sent = len(chats())
    assert sent >= 2 and not any(note in json.dumps(chat) for chat in chats()), "no note before main's next message"
    prompt_ready()
    command("Say ok once more")
    step("Main's next message carries the switch once, its prompt unchanged", lambda: len(chats()) > sent and json.dumps(chats()[-1]).count(note) == 1
         and chats()[-1]["messages"][0] == chats()[0]["messages"][0], 30)
    step("Main answers again from pr-524k", redrawn(lambda: has(r"Nurel · @main · pr-524k") and not has(r"@main · qwen36")), 45)


def check_send_now():
    # Exercises queued-message findability (narrow terminal, rebound key, help/palette agreement),
    # Send now, Cancel queued message while busy, and Edit queued message (dirty-prompt refusal then
    # clean-prompt restore and user resubmission) against send-now-provider.js.
    requests = root / "requests.jsonl"

    def rows():
        return [json.loads(line) for line in requests.read_text().splitlines()] if requests.exists() else []

    def main_rows(start):
        return [row for row in rows()[start:] if row.get("type") == "main"]

    probe_until(lambda state: not state["open"] and state.get("focused") and state.get("text") == "", "The chat prompt did not take the keys", 30)
    # Verify /nurel-help shows the rebound Send now key and lists Cancel and Edit.
    command("/nurel-help")
    wait_for("Help opens with queued controls and rebound key", redrawn(lambda: any("NurelCode help" in line for line in screen())))
    os.write(master, b"\x1b[F")
    wait_for("Help lists Send (ctrl+x s), Cancel and Edit", redrawn(lambda: any("Send (ctrl+x s), Cancel or Edit queued message" in line for line in screen())), 15)
    os.write(master, b"\x1b")
    wait_for("Help closes", redrawn(lambda: not any("NurelCode help" in line for line in screen())), 15)
    probe_until(lambda state: not state["open"] and state.get("focused") and state.get("text") == "", "The chat prompt did not regain focus", 15)

    # Narrow terminal: queue hint with rebound key comes first and survives truncation.
    resize(24, 80)
    seen = len(rows())
    command("SLOW_FIRST ask, take your time")
    wait_for("Main's first reply streams", lambda: any(row.get("turn") == 0 for row in main_rows(seen)), 30)
    probe_until(lambda state: not state["open"] and state.get("focused") and state.get("text") == "", "The chat prompt did not take the keys back", 15)
    command("SECOND_MESSAGE please answer this now")
    wait_for("Narrow 80-col status line shows QUEUED and rebound send-now key", redrawn(lambda: any("QUEUED" in line for line in screen())
        and any("1 queued" in line and "ctrl+x s sends now" in line for line in screen())), 20)
    save_screen("send-now-queued")
    os.write(master, b"\x18")
    pump(0.1)
    os.write(master, b"s")
    wait_for("Main's next request carries the queued message", lambda: any(row.get("second") for row in main_rows(seen)), 20)
    wait_for("Main's answer to it is drawn and nothing is queued", redrawn(lambda: any("ANSWER " in line for line in screen())
        and not any("QUEUED" in line for line in screen()) and not any("sends now" in line for line in screen())), 20)
    save_screen("send-now-answered")
    for _ in range(20):
        pump(0.1)
    redrawn(lambda: True)()
    settle()
    save_screen("send-now-later")
    drawn = [line for line in screen() if "SECOND_MESSAGE" in line]
    assert len(drawn) == 1, ("The message sent now is drawn once", screen())
    assert [row.get("second") for row in main_rows(seen)] == [False, True], main_rows(seen)

    # Restore normal width for palette-driven Cancel and Edit checks.
    resize(36, 120)
    probe_until(lambda state: not state["open"] and state.get("focused") and state.get("text") == "", "Prompt ready for cancel check", 15)

    # Cancel queued message while busy: stops step, removes CANCEL_ME, resumes main without CANCEL_ME.
    seen_cancel = len(rows())
    command("SLOW_CANCEL stream while I queue a mistake")
    wait_for("Cancel turn streams", lambda: any(row.get("turn") == 0 for row in main_rows(seen_cancel)), 30)
    probe_until(lambda state: not state["open"] and state.get("focused") and state.get("text") == "", "Prompt ready for queued cancel message", 15)
    command("CANCEL_ME do not send this")
    wait_for("CANCEL_ME shows QUEUED", redrawn(lambda: any("QUEUED" in line for line in screen()) and any("sends now" in line for line in screen())), 20)
    run_palette("Cancel queued message")
    wait_for("Main resumes without the cancelled message", lambda: len(main_rows(seen_cancel)) >= 2, 25)
    wait_for("Cancel clears QUEUED and answers resumed turn", redrawn(lambda: not any("QUEUED" in line for line in screen())
        and any("ANSWER 2" in line for line in screen())), 20)
    assert all(not row.get("cancelled") for row in main_rows(seen_cancel)), ("Cancelled message never reached model", main_rows(seen_cancel))
    save_screen("send-now-cancelled")

    # Edit queued message: refused before stopping when prompt is dirty; succeeds when clean without resuming.
    seen_edit = len(rows())
    probe_until(lambda state: not state["open"] and state.get("focused") and state.get("text") == "", "Prompt ready for edit check", 15)
    command("SLOW_EDIT stream while I queue a draft")
    wait_for("Edit turn streams", lambda: any(row.get("turn") == 0 for row in main_rows(seen_edit)), 30)
    probe_until(lambda state: not state["open"] and state.get("focused") and state.get("text") == "", "Prompt ready for queued edit message", 15)
    command("EDIT_ME original text")
    wait_for("EDIT_ME shows QUEUED", redrawn(lambda: any("QUEUED" in line for line in screen()) and any("sends now" in line for line in screen())), 20)
    for ch in "unsent draft":
        os.write(master, ch.encode())
        pump(0.02)
    wait_for("Dirty draft is in prompt", lambda: focus_state().get("text") == "unsent draft", 10)
    dirty_offset = len(output)
    run_palette("Edit queued message")
    wait_for("Dirty prompt refuses edit before stopping", lambda: b"clear or send what is in the prompt" in rendered(dirty_offset), 15)
    assert focus_state().get("text") == "unsent draft", ("Dirty draft stayed untouched", focus_state())
    assert any("QUEUED" in line for line in screen()), ("Queued message stayed queued after dirty refusal", screen())
    for _ in "unsent draft":
        os.write(master, b"\x7f")
        pump(0.02)
    wait_for("Prompt cleared", lambda: focus_state().get("text") == "", 10)
    run_palette("Edit queued message")
    wait_for("Edit moves queued text back into prompt as an unsent draft", lambda: focus_state().get("text") == "EDIT_ME original text", 20)
    wait_for("Edit leaves nothing queued", redrawn(lambda: not any("QUEUED" in line for line in screen())), 15)
    assert len(main_rows(seen_edit)) == 1, ("Edit does not auto-resume main before user submits", main_rows(seen_edit))
    save_screen("send-now-edited")
    for ch in " revised":
        os.write(master, ch.encode())
        pump(0.02)
    os.write(master, b"\r")
    wait_for("Resubmitted edited draft reaches model and is answered", lambda: any(row.get("edited") for row in main_rows(seen_edit)), 20)
    wait_for("Edited draft answer is drawn", redrawn(lambda: any("ANSWER 3" in line for line in screen())), 20)


def check_permissions():
    # Every ask the user must answer shows as the runtime's permission prompt in front of them, at
    # once, and the keyboard answers it, whatever NurelCode view is open: main's own tool asks (bash
    # "git init *", a read outside the project, workflow_git_init's own ask) in the chat; over a
    # full-screen view, which steps aside while it waits and comes back once it is answered; beside a
    # docked panel holding the keys, which hands them to the prompt and takes them back after; under a
    # dialog, which closes and opens again after. An ask of a session the chat does not show (main's,
    # once the user started a new chat) reaches them as NurelCode's prompt naming who asks and what.
    # NURELCODE_PERMISSION_SURVEY=1 records each case instead of asserting (findings in permissions.json).
    survey = os.environ.get("NURELCODE_PERMISSION_SURVEY") == "1"
    findings = []
    trace_file = root / "trace.jsonl"
    (root / "go").mkdir(exist_ok=True)

    def traced(kind, **match):
        items = [json.loads(line) for line in trace_file.read_text().splitlines()] if trace_file.exists() else []
        return [item for item in items if item.get("event") == kind and all(item.get(key) == value for key, value in match.items())]

    def asked(tag):
        return [item for item in traced("permission.asked") if (item.get("tool") or {}).get("callID") == f"call_{tag}"]

    def replied(request):
        return [item for item in traced("permission.replied") if request in [item.get("requestID"), item.get("permissionID"), item.get("id")]]

    def shown(text="Permission required"):
        return any(text in line for line in screen())

    def within(seconds, condition):
        # How long until condition() holds, polling frames, or None once `seconds` pass.
        start = time.monotonic()
        while time.monotonic() - start < seconds and process.poll() is None:
            pump(0.02)
            if condition():
                return round(time.monotonic() - start, 2)
        return None

    def probe(timeout=4):
        # What holds the keys, as the probe answers F7; a loaded machine can take seconds to answer.
        count = len(probe_lines())
        os.write(master, b"\x1b[18~")
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            pump(0.05)
            lines = probe_lines()
            if len(lines) > count:
                return json.loads(lines[-1])
        return {}

    def chat_ready():
        # The chat prompt holds the keys outside any dialog; a dialog left open is closed first.
        state = {}
        for _ in range(6):
            state = probe()
            if state.get("open"):
                escape()
                continue
            if state.get("focused") and state.get("text") == "":
                return
            settle()
        raise AssertionError(f"The chat prompt did not get the keys back: {state}")

    def ask(tag, kind, label, view=None):
        # view: { open(), opened(), back() } for a view the ask arrives over; back() is how the user
        # leaves it to answer, as the view says (survey runs only), and returned() that it came back.
        chat_ready()
        command(f"Permission fixture {kind} {tag}")
        wait_for(f"{label}: main's turn waits to call {kind}", lambda: traced("ask-wait", tag=tag), 30)
        if view:
            view["open"]()
            wait_for(f"{label}: the view is open", view["opened"], 15)
        offset = len(output)
        (root / "go" / tag).touch()
        wait_for(f"{label}: the runtime asks", lambda: asked(tag), 30)
        request = asked(tag)[0]
        sent = traced("ask-call", tag=tag)[0]["at"]
        record = {"case": label, "tool": traced("ask-call", tag=tag)[0]["tool"], "permission": request.get("permission"), "server_ms": request["at"] - sent}
        # When the terminal first drew the prompt, then whether it is on screen, uncovered, once drawn whole.
        record["shown_s"] = within(8, lambda: b"Permission required" in rendered(offset))
        record["visible"] = record["shown_s"] is not None and (shown() or redrawn(shown)())
        record["focus_when_shown"] = probe(2)
        save_screen(f"permission-{tag}")
        os.write(master, b"\r")
        record["answered_in_view"] = within(5, lambda: replied(request["id"])) is not None
        if not record["answered_in_view"] and survey and view and view.get("back"):
            view["back"]()
            record["shown_after_back_s"] = within(6, shown)
            os.write(master, b"\r")
            record["answered_after_back"] = within(5, lambda: replied(request["id"])) is not None
        # A survey goes on past a case it could not answer: whatever is open closes until the
        # prompt shows, which Enter answers.
        for _ in range(8 if survey else 0):
            if replied(request["id"]):
                break
            if shown():
                os.write(master, b"\r")
                if within(2, lambda: replied(request["id"])) is not None:
                    record["answered_by"] = "closing what covered it"
                    break
            escape()
            settle()
        record["reply"] = (replied(request["id"]) or [{}])[0].get("reply")
        if record["reply"]:
            wait_for(f"{label}: main's turn ends", lambda: traced("ask-result", tag=tag) or record["reply"] == "reject", 30)
            record["view_back"] = within(6, view["returned"]) is not None if view and view.get("returned") else None
        findings.append(record)
        (root / "permissions.json").write_text(json.dumps(findings, indent=2))
        print(json.dumps(record), flush=True)
        if survey:
            # Back to the chat: dialogs and views close, a docked panel's keys go back.
            if view and view.get("cleanup"):
                try:
                    view["cleanup"]()
                except AssertionError as error:
                    record["cleanup"] = str(error)
            for _ in range(4):
                if not probe().get("open"):
                    break
                escape()
            return record
        assert record["visible"] and record["shown_s"] < 3, f"{label}: the permission prompt did not show at once: {record}"
        assert record["answered_in_view"] and record["reply"] == "once", f"{label}: Enter did not answer the prompt: {record}"
        assert record["server_ms"] < 3000, f"{label}: the ask came {record['server_ms']} ms after the tool call: {record}"
        if view and view.get("returned"):
            assert record["view_back"], f"{label}: the view did not come back after the answer: {record}"
            steps.append(f"{label}: the view came back after the answer")
        if view and view.get("cleanup"): view["cleanup"]()
        steps.append(f"{label}: shown in {record['shown_s']} s, answered from the keyboard")
        return record

    def closed(marker):
        return lambda: not any(marker in line for line in screen())

    def full_view(slash, marker):
        return {"open": lambda: command(slash), "opened": lambda: any(marker in line for line in screen()),
                "back": lambda: os.write(master, b"\x1b"), "returned": lambda: any(marker in line for line in screen()),
                "cleanup": lambda: (escape(), wait_for(f"{slash} closed", redrawn(closed(marker)), 10))}

    wait_for("Native session rendered", lambda: b"PTY-STRESS-MARKER" in rendered(), STARTUP)
    findings.append({"case": "the server plugins' client", **(traced("client") or [{}])[0]})
    print(json.dumps(findings[-1]), flush=True)
    ask("chat-bash", "bash", "Main's bash git init in the chat")
    ask("chat-read", "read", "Main's read outside the project in the chat")
    mission = full_view("/mission", "AGENTS")
    mission["back"] = lambda: os.write(master, b"w")
    ask("mission", "bash", "Over Mission control", mission)
    workflow = full_view("/workflow", "No team tasks in this session yet.")
    workflow["back"] = lambda: os.write(master, b"w")
    ask("workflow", "bash", "Over the Workflow view", workflow)
    ask("council", "bash", "Over the council screen", full_view("/council", "MEMBERS"))
    ask("changes", "bash", "Over the Changes view", full_view("/changes", "CHANGES"))
    ask("services", "bash", "Over /services", full_view("/services", "SERVICES"))
    ask("plugins", "bash", "Over /plugins", full_view("/plugins", " PLUGINS "))
    ask("files", "bash", "Beside the docked Files panel holding the keys", {
        "open": lambda: command("/files"), "opened": redrawn(lambda: any(" FILES " in line for line in panel_lines()) and not any("click to use" in line for line in panel_lines())),
        "back": lambda: leader(b"f"), "returned": redrawn(lambda: any(" FILES " in line for line in panel_lines()) and not any("click to use" in line for line in panel_lines())),
        "cleanup": lambda: (os.write(master, b"\x17"), wait_for("Files closed", redrawn(lambda: not any("FILES" in line for line in screen())), 10))})
    ask("terminal", "bash", "Beside the docked terminal holding the keys", {
        "open": lambda: leader(b"j"), "opened": redrawn(lambda: any("typing in terminal · " in line for line in screen())),
        "back": lambda: leader(b"j"), "returned": redrawn(lambda: any("typing in terminal · " in line for line in screen())),
        "cleanup": lambda: (leader(b"q"), wait_for("Ctrl+X Q hides the terminal", redrawn(lambda: not any("TERMINAL" in line for line in screen())), 10))})
    ask("btw", "bash", "Beside the /btw panel holding the keys", {
        "open": lambda: (command("/btw Side check"), wait_for("The side panel docked", redrawn(lambda: any("Q: Side check" in line for line in panel_lines())), 20), leader(b"w")),
        "opened": redrawn(lambda: any("Q: Side check" in line for line in panel_lines()) and not any("click to use" in line for line in panel_lines())),
        "back": lambda: leader(b"w"), "returned": redrawn(lambda: any("Q: Side check" in line for line in panel_lines()) and not any("click to use" in line for line in panel_lines())),
        "cleanup": lambda: (escape(), wait_for("The side panel closed", redrawn(lambda: not any("Q: Side check" in line for line in screen())), 30))})
    ask("manager", "bash", "Under the agent manager", {
        "open": lambda: command("/agents"), "opened": lambda: shown("Manage agents"), "back": lambda: (escape(), escape()),
        "returned": lambda: shown("Manage agents"), "cleanup": chat_ready})
    ask("help", "bash", "Under NurelCode help", {
        "open": lambda: command("/nurel-help"), "opened": lambda: shown("NurelCode help"), "back": escape,
        "returned": lambda: shown("NurelCode help"), "cleanup": chat_ready})
    git_init = ask("git-init", "git_init", "workflow_git_init's own ask in the chat")
    if not survey:
        # The runtime's prompt names it "Call tool git_init" only: a toast beside it says what it does.
        assert any("Permission required · git_init" in line for line in (root / "permission-git-init.txt").read_text().splitlines()), \
            f"No toast said what workflow_git_init's ask does: {git_init}"
        steps.append("A toast says what workflow_git_init's ask does")
    if not survey:
        # An ask NurelCode refuses for the user, as the council refuses a member's, tells the agent why:
        # the stand-in plugin rejects it through NurelCode's reply with a reason, which reaches the model
        # with the tool's result, and nothing is left waiting on the user.
        chat_ready()
        command("Permission fixture bash refused")
        wait_for("Refused: main's turn waits to call bash", lambda: traced("ask-wait", tag="refused"), 30)
        (root / "go" / "refused").touch()
        wait_for("A refused ask reaches the model with its reason", lambda: any("FIXTURE-REFUSAL: nobody watches this session" in result
                 for item in traced("ask-result", tag="refused") for result in item["results"]), 30)
        assert traced("refused")[0]["error"] is None and [item.get("reply") for item in replied(asked("refused")[0]["id"])] == ["reject"], traced("refused")
    # Last: the user starts a new chat while main's turn still runs, so main's ask is in a session the
    # chat does not show, where the runtime draws no prompt.
    chat_ready()
    command("Permission fixture bash elsewhere")
    wait_for("Elsewhere: main's turn waits to call bash", lambda: traced("ask-wait", tag="elsewhere"), 30)
    leader(b"n")
    wait_for("Ctrl+X N starts a new chat", redrawn(lambda: not shown("PTY-STRESS-MARKER")), 10)
    offset = len(output)
    (root / "go" / "elsewhere").touch()
    wait_for("Elsewhere: the runtime asks", lambda: asked("elsewhere"), 30)
    request = asked("elsewhere")[0]
    record = {"case": "Main's ask while the chat shows a new session", "shown_s": within(8, lambda: b"needs your permission" in rendered(offset)) or within(1, lambda: b"Permission required" in rendered(offset))}
    record["visible"] = record["shown_s"] is not None and (shown("needs your permission") or redrawn(lambda: shown("needs your permission"))())
    record["focus"] = probe(2)
    save_screen("permission-elsewhere")
    os.write(master, b"\r")
    record["answered"] = within(5, lambda: replied(request["id"])) is not None
    record["reply"] = (replied(request["id"]) or [{}])[0].get("reply")
    findings.append(record)
    (root / "permissions.json").write_text(json.dumps(findings, indent=2))
    print(json.dumps(record), flush=True)
    if survey:
        print("Permission survey:\n" + json.dumps(findings, indent=2), flush=True)
        return
    assert record["visible"] and record["answered"] and record["reply"] == "once", f"Main's ask in a session the chat does not show did not reach the user: {record}"
    wait_for("Elsewhere: main's turn ends", lambda: traced("ask-result", tag="elsewhere"), 30)
    steps.append("Main's ask in a session the chat does not show reached the user as NurelCode's prompt and was answered")


def quit_keeper_ui():
    result = {"started": time.time(), "completed": False, "scenario": scenario, "focus": focus_state()}
    save_screen("keeper-exit-before")
    shown = rendered()
    result["beforeAbortErrorDump"] = b"TYPE_MISMATCH_ERR" in shown and b"operation was aborted" in shown
    offset = len(output)
    try:
        result.update(quit_ui(process, master, pump))
        result["completed"] = True
    finally:
        # poll() may see exit before the last queued terminal bytes have been read.
        drain_until = time.monotonic() + 0.5
        while time.monotonic() < drain_until and select.select([master], [], [], 0)[0]:
            try:
                pump(0)
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                break
        tail = rendered(offset)
        result.update(bytesAfterRequest=len(output) - offset, abortErrorDump=b"TYPE_MISMATCH_ERR" in tail and b"operation was aborted" in tail,
                      finished=time.time())
        (root / "keeper-exit.json").write_text(json.dumps(result, indent=2))
        (root / "keeper-exit-tail.ansi").write_bytes(output[offset:])
        save_screen("keeper-exit-after")
    return result


def check_keeper_exit():
    # A short, separate actual Native diagnostic. It proves no five-minute outcome.
    wait_for("Exit diagnostic: private main is drawn", lambda: b"PTY-STRESS-MARKER" in rendered(), STARTUP)
    prompt_ready()
    offset = command("KEEPER-START idle")
    wait_for("Exit diagnostic: the actual last coder is stopped", lambda: b"KEEPER-IDLE-STOPPED" in rendered(offset), 90)
    prompt_ready()
    os.write(master, b"KEEPER-DRAFT typing ")
    probe_until(lambda value: value.get("focused") and "KEEPER-DRAFT typing" in (value.get("text") or ""), "The exit diagnostic draft never took focus")
    os.write(master, b"\x16")
    probe_until(lambda value: "[Image 1]" in (value.get("text") or ""), "The exit diagnostic did not attach its isolated PNG", 15)
    os.write(master, b"\r")
    wait_for("Exit diagnostic: the image draft reaches main", lambda: b"KEEPER-TYPING-DRAFT-SENT" in rendered(offset), 30)
    probe_until(lambda value: value.get("text") == "" and "image/png" in value.get("sent", []), "The sent PNG draft did not clear and get acknowledged", 15)
    offset = command("KEEPER-START unattached")
    wait_for("Exit diagnostic: main's next turn is drawn", lambda: b"KEEPER-UNATTACHED-STOPPED" in rendered(offset), 30)
    result = quit_keeper_ui()
    assert result["exit"] == 0, result
    assert not result["beforeAbortErrorDump"] and not result["abortErrorDump"], "The image/exit flow drew a DOMException AbortError dump; keeper-exit.json and raw ANSI preserve it"


def check_keeper():
    import sqlite3

    global process, active, master, launched
    team = root / "project" / ".nurel" / "team"
    report = {"started": time.time(), "completed": False, "quietBoundMs": 30000, "checks": [], "cases": [],
              "scope": "Actual root/Native coder/HTTP provider/presence/PTY; canned inference only. No clock or keeper-state writes."}
    sampled = [0]

    def records(folder):
        return [json.loads(file.read_text()) for file in sorted((team / folder).glob("*.json"))]

    def keeper():
        file = team / "goal-keeper" / "current.json"
        return json.loads(file.read_text()) if file.exists() else {}

    def events(name=None, mode=None):
        text = (root / "trace.jsonl").read_text()
        found = [json.loads(line) for line in text[:text.rfind("\n") + 1].splitlines()]
        errors = [item for item in found if item.get("event") == "provider-error"]
        assert not errors, errors
        return [item for item in found if (name is None or item.get("event") == name) and (mode is None or item.get("case") == mode)]

    def sample(label):
        if time.monotonic() - sampled[0] < 1:
            return
        sampled[0] = time.monotonic()
        value = {"at": time.time(), "monotonic": time.monotonic(), "phase": label, "keeper": keeper(), "attached": records("attached"), "wakes": len(records("goal-keeper-wakes"))}
        with (root / "keeper-observations.jsonl").open("a") as file:
            file.write(json.dumps(value) + "\n")

    def poll(label, condition, timeout=20, attached=True, required=True):
        until = time.monotonic() + timeout
        while time.monotonic() < until:
            assert server is not None and server.poll() is None, "The keeper's owned runtime server exited"
            if attached:
                assert process.poll() is None, "The attached keeper UI exited"
                pump(0.05)
            else:
                time.sleep(0.05)
            events()
            sample(label)
            value = condition()
            if value:
                steps.append(label)
                print(label, flush=True)
                return value
        if required:
            raise AssertionError(label + " timed out")
        return False

    def expect(label, passed):
        report["checks"].append({"label": label, "passed": bool(passed), "at": time.time()})
        print(("PASS " if passed else "FAIL ") + label, flush=True)
        (root / "keeper.json").write_text(json.dumps(report, indent=2))

    def compact(text):
        return re.sub(r"\s+", " ", text.replace("┃", " ").replace("│", " ")).strip()

    def chat():
        return compact(" ".join(line[:columns - 44] for line in screen()))

    def sidebar():
        return compact(" ".join(line[columns - 44:] for line in screen()))

    def begin(mode):
        prompt_ready()
        command("KEEPER-START " + mode)
        poll(mode + ": main stopped the actual last coder", lambda: "KEEPER-" + mode.upper() + "-STOPPED" in chat(), 90)
        task = poll(mode + ": stopped task and confirmed runner stop are recorded", lambda: next((task for task in records("tasks")
            if task.get("phase") == "stopped" and task.get("state") == "running" and (team / "runners" / (task["id"] + ".json")).exists()
            and json.loads((team / "runners" / (task["id"] + ".json")).read_text()).get("nativeStop", {}).get("status") == "confirmed"), None))
        initial = poll(mode + ": the root established its real quiet timer", lambda: (value if value.get("generation") and not value.get("pending")
            and not value.get("attention") and not value.get("paused") and value.get("owner", {}).get("sessionID") == session
            and task["id"] in value.get("progress", {}).get("tasks", []) else None) if (value := keeper()) else None, 30)
        case = {"case": mode, "started": time.time(), "taskID": task["id"], "initial": initial, "wakeIDsBefore": [item["id"] for item in records("goal-keeper-wakes")]}
        report["cases"].append(case)
        expect(mode + ": C1 has no evidence", not json.loads((root / "project" / ".nurel" / "goal.json").read_text())["criteria"][0]["evidence"])
        expect(mode + ": right-hand GOAL area shows the unmet goal before the wake", "GOAL G1" in sidebar() and "0/1 met" in sidebar())
        save_screen("keeper-" + mode + "-quiet-start")
        return case

    def finish(case, quiet_since):
        mode = case["case"]
        wake = poll(mode + ": one real keeper wake reaches the canned provider", lambda: next(iter(events("keeper-wake", mode)), None), 390)
        expect(mode + ": the wake followed 30 real quiet seconds without falling back to five minutes",
               report["quietBoundMs"] <= wake["at"] - quiet_since < 120000)
        paused = poll(mode + ": the exact reply records its blocker and pauses the keeper", lambda: value if (value := keeper()).get("paused")
            and not value.get("pending") and "KEEPER-" + mode.upper() + "-BLOCKER" in value.get("note", "") else None, 45)
        poll(mode + ": its assistant reply is visible", lambda: "KEEPER-" + mode.upper() + "-REPLIED" in chat())
        wakes = [item for item in records("goal-keeper-wakes") if item["id"] not in case["wakeIDsBefore"]]
        expect(mode + ": exactly one durable wake and one provider dispatch", len(wakes) == 1 and len(events("keeper-wake", mode)) == 1)
        assert len(wakes) == 1, wakes
        with sqlite3.connect(DATABASE.as_uri() + "?mode=ro", uri=True) as connection:
            connection.execute("PRAGMA query_only=ON")
            parts = [json.loads(row[0]) for row in connection.execute("SELECT data FROM part WHERE session_id=? AND message_id=?", (session, wakes[0]["messageID"]))]
        synthetic = [part["text"] for part in parts if part.get("type") == "text" and part.get("synthetic") is True and "[Team] Goal G1 is open" in part.get("text", "")]
        expect(mode + ": the actual wake is stored as synthetic text", len(synthetic) == 1)
        # Synthetic inputs follow the existing hidden team-wake convention. The
        # actual resulting assistant turn above must be drawn; no echo is scripted.
        shown = poll(mode + ": the sidebar shows the keeper's pause", lambda: "GOAL G1" in sidebar() and "Paused for direction" in sidebar(), 15, required=False)
        expect(mode + ": sidebar shows keeper state", shown)
        case.update(wake=wakes[0], synthetic=synthetic, quietElapsedMs=wake["at"] - quiet_since, paused=paused)
        save_screen("keeper-" + mode + "-wake")
        requests = len(events("request"))
        root_wakes = records("root-wakes")
        until = time.monotonic() + 61
        while time.monotonic() < until:
            pump(0.05)
            sample(mode + ": no duplicate wake")
        expect(mode + ": no keeper or other model wake for the following minute", len(events("keeper-wake", mode)) == 1
            and len(records("goal-keeper-wakes")) == len(case["wakeIDsBefore"]) + 1
            and len(events("request")) == requests and records("root-wakes") == root_wakes)

    try:
        poll("Keeper: private seeded session and GOAL sidebar are visible", lambda: "PTY-STRESS-MARKER" in chat() and "GOAL G1" in sidebar(), STARTUP)
        idle = begin("idle")
        finish(idle, idle["initial"]["quietSince"])

        typing = begin("typing")
        prompt_ready()
        os.write(master, b"KEEPER-DRAFT typing ")
        probe_until(lambda value: value.get("focused") and "KEEPER-DRAFT typing" in (value.get("text") or ""), "The keeper draft never took focus")
        os.write(master, b"\x16")
        probe_until(lambda value: value.get("focused") and "[Image 1]" in (value.get("text") or ""), "Image paste into the keeper draft failed", 15)
        poll("Typing: the real UI publishes drafting presence", lambda: any(item.get("sessionID") == session and item.get("drafting") is True for item in records("attached")))
        typing["typingStarted"] = time.time()
        until = time.monotonic() + 305
        next_key, alternate = time.monotonic(), False
        while time.monotonic() < until:
            assert server.poll() is None and process.poll() is None, "The typing case lost its owned runtime or UI"
            pump(0.05)
            if time.monotonic() >= next_key:
                os.write(master, b"\x7f" if alternate else b"x")
                alternate = not alternate
                next_key = time.monotonic() + 0.75
            assert not events("keeper-wake", "typing"), "The keeper interrupted an active draft"
            sample("typing: draft held across the real bound")
        expect("Typing: five real minutes of active draft send no wake", not events("keeper-wake", "typing"))
        expect("Typing: sidebar names the held draft", "draft is being written" in sidebar())
        probe_until(lambda value: value.get("focused") and "KEEPER-DRAFT typing" in (value.get("text") or "") and "[Image 1]" in value["text"], "Typing or keeper activity lost the image draft")
        save_screen("keeper-typing-held")
        typing["draftSentAt"] = int(time.time() * 1000)
        old_owner = keeper()["owner"]["messageID"]
        os.write(master, b"\r")
        poll("Typing: the image draft reaches the actual provider", lambda: events("draft-sent", "typing"))
        probe_until(lambda value: "image/png" in value.get("sent", []), "The real sent draft has no PNG file part", 15)
        expect("Typing: image reaches the model attachment bridge", events("draft-sent", "typing")[0]["attached"] == 1)
        fresh = poll("Typing: genuine user submission resets keeper ownership and its quiet timer", lambda: value if (value := keeper()).get("owner", {}).get("messageID") != old_owner
            and value.get("quietSince", 0) >= typing["draftSentAt"] - 1000 and not value.get("attention") and not value.get("pending") else None, 30)
        typing["afterSend"] = fresh
        expect("Typing: no wake races the user submission", not events("keeper-wake", "typing"))
        finish(typing, fresh["quietSince"])

        detached = begin("unattached")
        # Detach an idle UI deliberately; the separate --keeper-exit diagnostic
        # also exercises Ctrl+C as a fast completed reply is being drawn.
        from urllib.parse import urlencode

        def main_idle():
            with pumped_urlopen(f"http://127.0.0.1:{port}/session/status?" + urlencode({"directory": str(root / "project")}), timeout=1) as response:
                states = json.load(response)
            return isinstance(states, dict) and all(isinstance(value, dict) and value.get("type") in ["idle", "busy", "retry"] for value in states.values()) \
                and (session not in states or states[session]["type"] == "idle")

        poll("Unattached: the backend confirms main is idle before its intended detach", main_idle, 20)
        save_screen("keeper-before-detach")
        exited = quit_keeper_ui()
        expect("Unattached: the first attached UI exits cleanly while its terminal is drained", exited["exit"] == 0)
        expect("Unattached: Ctrl+C shows no AbortError dump", not exited["abortErrorDump"])
        poll("Unattached: its real presence record is removed", lambda: not records("attached"), 60, attached=False)
        detached["detachedAt"] = time.time()
        until = time.monotonic() + 305
        while time.monotonic() < until:
            assert server.poll() is None, "Detaching the UI stopped the keeper's runtime server"
            assert not events("keeper-wake", "unattached"), "The keeper dispatched without its attached owner"
            sample("unattached: no wake across the real bound")
            time.sleep(0.1)
        held = keeper()
        expect("Unattached: five real minutes send no wake", not events("keeper-wake", "unattached"))
        expect("Unattached: root records a visible next-action requirement", held.get("attention") and "main is unattached" in held.get("note", ""))
        detached["held"] = held
        (root / "keeper-unattached-note.json").write_text(json.dumps(held, indent=2))
        new_master, new_slave = pty.openpty()
        fcntl.ioctl(new_slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))
        try:
            reattached = subprocess.Popen(launch, cwd=root / "project", env=env, stdin=new_slave, stdout=new_slave, stderr=new_slave, start_new_session=True)
        except BaseException:
            os.close(new_master)
            raise
        finally:
            os.close(new_slave)
        os.close(master)
        master, process, active, launched = new_master, reattached, reattached, time.monotonic()
        layouts.clear()
        poll("Unattached: the same session is attached again", lambda: any(item.get("sessionID") == session for item in records("attached")), STARTUP)
        # Observe both at once: a later root sweep may clear the unattached state
        # while the UI is being drawn. A sequential fifteen-second wait misses it.
        shown = {"chat": False, "sidebar": False}

        def next_action_shown():
            if compact(held.get("note", "")) in chat() and not shown["chat"]:
                shown["chat"] = True
                save_screen("keeper-reattached-note-chat")
            if "GOAL G1" in sidebar() and "main is unattached" in sidebar() and not shown["sidebar"]:
                shown["sidebar"] = True
                save_screen("keeper-reattached-note-sidebar")
            return all(shown.values())

        poll("Unattached: next-action note is drawn on reattach and in its sidebar", next_action_shown, 20, required=False)
        expect("Unattached: reattach shows the actionable note in chat", shown["chat"])
        expect("Unattached: reattach shows the actionable sidebar state", shown["sidebar"])
        expect("Unattached: attaching creates no premature wake", not events("keeper-wake", "unattached"))
        save_screen("keeper-reattached")
        report["completed"] = True
    finally:
        report["finished"] = time.time()
        report["passed"] = report["completed"] and bool(report["checks"]) and all(item["passed"] for item in report["checks"])
        (root / "keeper.json").write_text(json.dumps(report, indent=2))
    failed = [item["label"] for item in report["checks"] if not item["passed"]]
    assert not failed, "Keeper presence checks failed: " + "; ".join(failed)


def check_sidebar_attach():
    wait_for("Attached to a review child", lambda: any("Review child fixture" in line for line in screen()), STARTUP)
    save_screen("child-session")
    os.write(master, b"\x10")
    dialog_ready()
    escape()
    wait_for("Esc closes the palette without leaving the child", lambda: not focus_state()["open"]
             and any("Review child fixture" in line for line in screen()))
    escape()
    escape()
    wait_for("Esc returns to the parent chat", lambda: any("Seed isolated agent manager" in line for line in screen()))
    prompt_ready()
    os.write(master, b"still editable")
    probe_until(lambda state: state.get("text") == "still editable", "The main prompt did not accept input after Esc")
    os.write(master, b"\x15")
    # NurelCode's sidebar heads its team with TEAM, in the sidebar's 42 columns at the right.
    def sidebar_shown():
        return any("TEAM" in line[columns - 44:] for line in screen())

    def hinted():
        return any(re.search(r"x b sidebar\s*$", line) for line in screen())

    wait_for("Attached on a saved hidden sidebar: the chat shows, the sidebar does not, and the prompt's line names the key that shows it",
             lambda: hinted() and not sidebar_shown(), STARTUP)
    save_screen("sidebar-hidden")
    leader(b"b")
    wait_for("Ctrl+X B shows the sidebar, and the hint goes", lambda: sidebar_shown() and not hinted())
    save_screen("sidebar-shown")
    os.write(master, b"\x10")
    dialog_ready()
    for key in b"sidebar":
        os.write(master, bytes([key]))
        for _ in range(2): pump(0.05)
    wait_for("The palette offers to hide the sidebar it shows", lambda: any("Hide sidebar" in line for line in screen()))
    escape()
    leader(b"b")
    wait_for("Ctrl+X B hides it again, and the prompt's line names the key once more", lambda: hinted() and not sidebar_shown())
    wait_for("The choice is saved as the user left it", lambda: json.loads(settings_file.read_text()).get("sidebar") == "hide")
    leader(b"b")
    wait_for("Ctrl+X B shows it once more", lambda: sidebar_shown() and not hinted())
    wait_for("Shown, the choice is saved too", lambda: json.loads(settings_file.read_text()).get("sidebar") == "auto")
    # Ctrl held for the second key as well: Ctrl+X, then Ctrl+B, hides it and shows it again.
    leader(b"\x02")
    wait_for("Ctrl+X, then Ctrl+B, hides the sidebar", lambda: hinted() and not sidebar_shown())
    leader(b"\x02")
    wait_for("Ctrl+X, then Ctrl+B, shows it again", lambda: sidebar_shown() and not hinted())
    # NurelCode's own leader keys too: Ctrl+X, then Ctrl+O, opens Mission control; Esc leaves it.
    leader(b"\x0f")
    wait_for("Ctrl+X, then Ctrl+O, opens Mission control", lambda: any("PROVIDERS" in line for line in screen()))
    escape()
    wait_for("Esc leaves Mission control", lambda: not any("PROVIDERS" in line for line in screen()) and sidebar_shown())
    assert not any("refused NurelCode's commands" in line for line in screen()), "The runtime refused a key"


failure = None
try:
    if scenario == "model-pick":
        check_model_pick()
    elif scenario in ["primary-switch", "openrouter-switch"]:
        check_primary_switch()
    elif scenario == "cards":
        check_cards()
    elif scenario == "setup-failure":
        check_setup_failure()
    elif scenario == "proposals":
        check_proposals()
    elif scenario == "help-panel":
        check_help_panel()
    elif scenario == "info-panels":
        check_info_panels()
    elif scenario == "goals":
        wait_for("Native session rendered", lambda: b"PTY-STRESS-MARKER" in rendered(), STARTUP)
        check_goal()
    elif scenario == "screens":
        check_screens()
    elif scenario == "files-remote":
        check_files_remote()
    elif scenario == "watch":
        check_watch()
    elif scenario == "paste":
        check_paste()
    elif scenario == "companion":
        check_companion()
    elif scenario == "connect":
        check_connect()
    elif scenario == "connection-watch":
        check_connection_watch()
    elif scenario == "startup":
        check_startup()
    elif scenario == "onboarding":
        check_onboarding()
    elif scenario == "big-session":
        check_big_session()
    elif scenario == "home":
        check_home()
    elif scenario == "bridge":
        check_bridge()
    elif scenario in ["terminal", "terminal-remote"]:
        check_terminal(scenario == "terminal-remote")
    elif scenario == "services":
        check_services()
    elif scenario == "image-refresh":
        check_image_refresh()
    elif scenario == "plugins":
        check_plugins()
    elif scenario == "screens-gallery":
        check_screens_gallery()
    elif scenario == "live-roster":
        check_live_roster()
    elif scenario == "council-metrics":
        check_council_metrics()
    elif scenario == "workflow":
        check_workflow()
    elif scenario == "team-setup":
        check_team_setup()
    elif scenario == "connect-roles":
        check_connect_roles()
    elif scenario == "permissions":
        check_permissions()
    elif scenario == "send-now":
        check_send_now()
    elif scenario == "sidebar-attach":
        check_sidebar_attach()
    elif scenario == "keeper":
        check_keeper()
    elif scenario == "keeper-exit":
        check_keeper_exit()
    else:
        check_manager()
    if scenario in ["manager", "screens", "watch", "plugins"]:
        commands = focus_state()["commands"]
        (root / "commands.json").write_text(json.dumps(commands, indent=2))
        assert len(commands) >= 10, "The native palette registry was not populated"
        for field in ["name", "title", "slash"]:
            values = [item[field].strip().casefold() for item in commands if isinstance(item.get(field), str) and item[field].strip()]
            duplicates = sorted({value for value in values if values.count(value) > 1})
            assert not duplicates, f"Visible native commands have duplicate {field}: {duplicates}"
        takeovers = {"theme.switch": "Themes", "plugins.list": "Plugins", "agent.list": "Manage agents", "model.list": "Main's model",
                     "opencode.update": "Update NurelCode", "provider.connect": "Nurel Connect"}
        for name, title in takeovers.items():
            offered = [item for item in commands if item["name"] == name]
            assert len(offered) == 1 and offered[0]["title"] == title, f"The runtime takeover did not offer {title} exactly once: {offered}"
        assert next(item for item in commands if item["name"] == "plugins.list").get("slash") == "plugins", "The Plugins takeover must keep /plugins"
        for item in commands:
            if not item["name"].startswith("nurel.") and item["name"] not in takeovers:
                continue
            if item.get("handler") is None:
                continue
            shared = [other["name"] for other in commands if other.get("handler") == item["handler"]]
            assert len(shared) == 1, f"Visible entries share a NurelCode handler: {shared}"
        steps.append("The native palette and slash list offer unique commands and NurelCode takeovers")
except BaseException as error:
    failure = error
    # The screen as the failure left it, before the exit keys below change it.
    try:
        save_screen("failure")
    except BaseException:
        pass
finally:
    # The graceful exit may fail itself (a closed PTY, the output limit); whatever it raises,
    # the child's process group is always reaped and the PTY closed after it.
    try:
        if failure is not None and process.poll() is None:
            os.write(master, b"\x1b[18~")
            for _ in range(4):
                pump(0.05)
        if process.poll() is None:
            os.write(master, b"\x1b")
            for _ in range(3):
                pump(0.05)
            # A UI that let go of its terminal is already exiting: the closed PTY refuses a key (EIO),
            # or reading it does, and the UI gets only the time to finish, no second Ctrl+C.
            def quit_key():
                try:
                    os.write(master, b"\x03")
                    return False
                except OSError as error:
                    if error.errno != errno.EIO:
                        raise
                    return True
            leaving = len(output)
            closed = quit_key()
            end = time.monotonic() + 0.5
            while time.monotonic() < end and process.poll() is None and not closed:
                try:
                    pump()
                except OSError:
                    closed = True
            if process.poll() is None:
                # The second Ctrl+C is for a UI the first did not reach. One that left its screen since
                # is already exiting, slowly on a busy machine: its terminal is back as it was and would
                # echo the key after the UI's last output.
                if b"\x1b[?1049l" not in output[leaving:]:
                    closed = closed or quit_key()
                # A graceful exit stops the team's coders first; the exit bridge waits up to 4 s, and
                # 1.19.3 then disposes each plugin and Instance (up to 5 s each) before it exits.
                exiting = time.monotonic()
                end = exiting + 20
                while time.monotonic() < end and process.poll() is None:
                    if closed:
                        time.sleep(0.05)
                        continue
                    try:
                        pump()
                    except OSError:
                        closed = True
        if process.poll() is not None and "exiting" in locals():
            print(f"Exited {time.monotonic() - exiting:.1f} s after Ctrl+C", flush=True)
    except BaseException as error:
        failure = failure or error
    finally:
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait(timeout=3)
        if server is not None and server.poll() is None:
            os.killpg(server.pid, signal.SIGTERM)
            try:
                server.wait(timeout=10)
            except subprocess.TimeoutExpired:
                os.killpg(server.pid, signal.SIGKILL)
                server.wait(timeout=3)
        os.close(master)
        active = None
    if scenario == "startup" and process.returncode == 0:
        try:
            # The runtime left its screen on exit and the launcher turned the terminal's reports off.
            assert b"\x1b[?1049l" in output[-2000:] and output.endswith(b"\x1b[?1004l\x1b[?2004l"), bytes(output[-200:])
        except BaseException as error:
            failure = failure or error
    # Users never see the runtime's name: no frame of the launch, home or session screens draws it, not
    # even one before NurelCode's plugin draws over the runtime's own content (its sidebar footer once
    # showed "• OpenCode 1.19.4" for a frame). Screen text and terminal titles only, case-sensitive: the
    # runtime's package, binary and data paths are lowercase.
    if scenario in ["paste", "startup", "home"]:
        try:
            shown = rendered()
            found = [shown[max(0, match.start() - 60):match.end() + 20] for match in re.finditer(rb"OpenCode", shown)]
            assert not found, f"The runtime's name was drawn {len(found)} times: {found[:3]}"
        except BaseException as error:
            failure = failure or error
    if scenario == "watch" and process.returncode == 0:
        try:
            received = json.loads((root / "watch-exit.json").read_text())
            assert received.get("kind") == "ui-only-exit", "The native exit probe did not receive the cleanup request"
        except BaseException as error:
            failure = failure or error
    (root / "agent-manager.ansi").write_bytes(output)
    (root / "summary.json").write_text(json.dumps({"scenario": scenario, "session": session, "steps": steps, "timings": timings,
        "exit": process.returncode, "error": str(failure) if failure else None}, indent=2))
if failure:
    raise failure
assert process.returncode == 0, process.returncode
# A passing run's evidence goes (each holds a runtime's data and caches; hundreds of runs once
# filled the disk); a failing run keeps it to inspect, as does NUREL_KEEP_EVIDENCE=1.
if os.environ.get("NUREL_KEEP_EVIDENCE") != "1":
    import shutil
    shutil.rmtree(root, ignore_errors=True)
print("Verified isolated native agent manager", flush=True)
