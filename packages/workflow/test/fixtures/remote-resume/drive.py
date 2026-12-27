# Drives nurelcode remote on this machine in a PTY, signed in over ssh to test/remote-resume-docker.js's
# container, where the terminal UI runs and draws into this PTY. Each step reads the screen as the
# terminal would show it, and what changed in the container with docker exec.
import codecs
import fcntl
import json
import os
import pty
import re
import select
import shlex
import signal
import struct
import subprocess
import sys
import termios
import time
import unicodedata
from pathlib import Path

NODE, ENTRY, SSH, CONTAINER, MAC, EVIDENCE = sys.argv[1:7]
ssh = json.loads(SSH)
# nurelcode remote's environment: this machine's side has a home of its own (test/remote-resume-docker.js).
mac = json.loads((Path(MAC).parent / "mac.json").read_text())
evidence = Path(EVIDENCE)
HOME = "/home/node"
# How long the screen may stay blank while a UI attaches (read every 0.1 s), and how soon its first
# frame must show: measured at about 0.5 s for an attach over ssh, so 3 s is headroom. The blank is
# the runtime's UI starting in the container: about a second on an Apple Silicon Mac, 1.7 to
# 2.15 s on a 2013 Xeon E5-1650 v2 at a load of 10 to 16, where a bare Node.js start is still under 0.05 s
# and so scales nothing; 3 s covers both and still refuses a screen left blank for seconds.
# Both are for an idle machine. A busy one (other suites, a CPU hog) slows every program's start alike,
# here and in the container, so they are scaled by how much slower a bare start is, measured just
# before each bounded step (limits()).
BLANK_LIMIT = 3.0
FIRST_FRAME_LIMIT = 3.0
# A bare Node.js start takes well under this on an idle machine.
IDLE_NODE_START = 0.1
# The ceiling of a wait on the host or its UI starting, which a busy machine can hold for minutes: how
# long they take is not what those steps check, only that they come.
STARTING = 300
# Typed, never sent, when the connection drops.
DRAFT = "Draft kept over the drop"
output = bytearray()
# Everything drawn before each fresh start of the screen's reading (reset).
earlier = []
steps = []
columns, rows = 140, 40
# What screen() has laid out of `output` at each window size it was read at, newest last.
layouts = {}
process = None
master = None


def interrupted(number, _frame):
    if process is not None and process.poll() is None:
        os.killpg(process.pid, signal.SIGKILL)
    raise SystemExit(128 + number)


signal.signal(signal.SIGINT, interrupted)
signal.signal(signal.SIGTERM, interrupted)


def record(label, **facts):
    steps.append({"step": label, **facts})
    print(label + (" " + json.dumps(facts) if facts else ""), flush=True)


def container(script, user="node"):
    done = subprocess.run(["docker", "exec", "-u", user, "-e", f"HOME={HOME}", CONTAINER, "sh", "-c", script], capture_output=True, timeout=30)
    assert done.returncode == 0, (script, done.returncode, done.stderr.decode()[-2000:])
    return done.stdout.decode()


def reset():
    earlier.append(bytes(output))
    output.clear()
    layouts.clear()


def launch(*args):
    start([NODE, ENTRY, "remote", *args, "node@127.0.0.1", *ssh], mac)


def start(argv, env):
    global master, process
    reset()
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))
    process = subprocess.Popen(argv, cwd=MAC, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
    os.close(slave)


def limits():
    # The bounds for this machine now: {first_frame_s, blank_s, slowdown}. The slowdown is how many times
    # slower than on an idle machine a bare Node.js starts, the median of five starts here and five in
    # the container (timed by its own clock), whichever is slower, and never below 1.
    def median(starts):
        return sorted(starts)[2]

    def here():
        began = time.monotonic()
        subprocess.run([NODE, "-e", ""], check=True, timeout=60)
        return time.monotonic() - began

    there = [int(container("a=$(date +%s%N); node -e ''; b=$(date +%s%N); echo $((b - a))")) / 1e9 for _ in range(5)]
    slowdown = max(1.0, max(median([here() for _ in range(5)]), median(there)) / IDLE_NODE_START)
    return {"first_frame_s": round(FIRST_FRAME_LIMIT * slowdown, 2), "blank_s": round(BLANK_LIMIT * slowdown, 2), "slowdown": round(slowdown, 2)}


def bounded(facts, what, bounds):
    assert facts["first_frame_s"] <= bounds["first_frame_s"], (f"The first frame came late while {what}", facts, bounds)
    assert facts["blank_longest_s"] <= bounds["blank_s"], (f"The screen stayed blank while {what}", facts, bounds)


def self_check():
    # The bounds must catch a late first frame: a stand-in that draws only a second after its bound fails them.
    global master
    bounds = limits()
    late_by = bounds["first_frame_s"] + 1
    start(["/bin/sh", "-c", f"sleep {late_by}; i=0; while [ $i -lt 30 ]; do echo 'NurelCode stand-in frame line'; i=$((i+1)); done; sleep 1"], mac)
    late = watch(f"Self-check: a stand-in UI draws its first frame after {late_by} s", lambda: shows("stand-in frame line"), late_by + 60, blank_from=time.monotonic())
    try:
        bounded(late, "the stand-in drew", bounds)
        raise AssertionError(f"The bounds passed a first frame {late_by} s late", bounds)
    except AssertionError as error:
        if "came late" not in str(error):
            raise
    record("Self-check: the bounds refuse a late first frame", first_frame_s=late["first_frame_s"], bounds=bounds)
    process.wait(timeout=10)
    os.close(master)
    master = None


def pump(timeout=0.05):
    if not select.select([master], [], [], timeout)[0]:
        return
    try:
        data = os.read(master, 65536)
    except OSError:
        return
    output.extend(data)
    assert len(output) < 32 * 1024 * 1024, "Unexpectedly large UI capture"
    if b"\x1b[6n" in data:
        os.write(master, b"\x1b[1;1R")
    # Each device-attributes query gets its own answer, as a terminal gives it. Both answers to either
    # left the one not asked for as a stray key: the runtime asks the primary after its graphics probe,
    # about 2 s in, and a stray key between Ctrl+X and I cancelled the chord.
    if b"\x1b[c" in data or b"\x1b[0c" in data:
        os.write(master, b"\x1b[?1;2c")
    if b"\x1b[>c" in data or b"\x1b[>0c" in data:
        os.write(master, b"\x1b[>0;0;0c")
    if b"\x1b[?u" in data:
        os.write(master, b"\x1b[?0u")


def text(data=None):
    # What was drawn, without its escape sequences (window titles included).
    return re.sub(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b.", "", (output if data is None else data).decode("utf8", errors="replace"))


def blank(columns):
    return {"cells": [[" "] * columns for _ in range(rows)], "row": 0, "column": 0, "saved": (0, 0), "columns": columns}


def draw(layout, source):
    # Applies what `source` (whole escape sequences and characters) draws to the layout's cells.
    columns = layout["columns"]
    cells, row, column, saved = layout["cells"], layout["row"], layout["column"], layout["saved"]
    for token in re.findall(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b.|[^\x1b]", source):
        if token.startswith("\x1b["):
            final = token[-1]
            raw = token[2:-1]
            values = [int(value or "0") for value in raw.split(";")] if re.fullmatch(r"[\d;]*", raw) else []
            number = (values[0] or 1) if values else 1
            if raw in ("?1049h", "?1049l"): cells = [[" "] * columns for _ in range(rows)]
            elif final in "Hf" and values: row, column = (values[0] or 1) - 1, ((values[1] or 1) if len(values) > 1 else 1) - 1
            elif final in "Hf": row, column = 0, 0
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
        elif token.startswith("\x1b7"): saved = (row, column)
        elif token.startswith("\x1b8"): row, column = saved
        elif token.startswith("\x1b"):
            continue
        elif token == "\r": column = 0
        elif token == "\n":
            row += 1
            if row >= rows:
                cells = cells[1:] + [[" "] * columns]
                row = rows - 1
        elif token == "\b": column = max(0, column - 1)
        elif ord(token) >= 32 and not unicodedata.combining(token):
            width = 2 if unicodedata.east_asian_width(token) in ["W", "F"] else 1
            if 0 <= row < rows and 0 <= column < columns:
                cells[row][column] = token
                if width == 2 and column + 1 < columns: cells[row][column + 1] = ""
            column += width
    layout.update(cells=cells, row=row, column=column, saved=saved)


def unfinished(source):
    # Where an escape sequence still arriving starts (its Esc and what followed, with no final byte or
    # terminator yet), or the source's end: drawn now, its parameters would show as text.
    last = source.rfind("\x1b")
    for at in [source.rfind("\x1b", 0, max(last, 0)), last]:
        if at >= 0 and re.fullmatch(r"\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*\x1b?)?", source[at:]):
            return at
    return len(source)


def screen(columns=None, data=None):
    # Terminal cells rebuilt from the cursor-positioned output, as test/fixtures/remote-docker/drive.py does.
    # columns: as wide a screen as the window's (by default), or wider, to find what the UI drew past its
    # edge; data: what was drawn (all since the screen was last read afresh by default). The default
    # reads only what was drawn since its last read: a condition reads the screen several times a
    # poll, and laying out a megabyte of frames again each time (a loading screen animates) took
    # longer than the frames took to arrive, so on a busy machine the UI it had drawn was never seen.
    if columns is not None or data is not None:
        whole = blank(columns or globals()["columns"])
        draw(whole, (output if data is None else data).decode("utf8", errors="replace"))
        return ["".join(line) for line in whole["cells"]]
    layout = layouts.pop((rows, globals()["columns"]), None) or {**blank(globals()["columns"]), "read": 0, "pending": "", "decoder": codecs.getincrementaldecoder("utf8")(errors="replace")}
    layouts[(rows, globals()["columns"])] = layout
    if len(layouts) > 4:
        layouts.pop(next(iter(layouts)))
    source = layout["pending"] + layout["decoder"].decode(bytes(output[layout["read"]:]))
    layout["read"] = len(output)
    cut = unfinished(source)
    layout["pending"] = source[cut:]
    draw(layout, source[:cut])
    return ["".join(line) for line in layout["cells"]]


def shows(needle, lines=None):
    return any(needle in line for line in (lines if lines is not None else screen()))


def filled(lines):
    return sum(1 for line in lines for cell in line if cell.strip())


def watch(label, condition, timeout, blank_from=None):
    # Until condition() holds, reading the screen every 0.1 s: how soon anything showed (from
    # blank_from, a monotonic time) and the longest the screen stayed blank once something had.
    deadline = time.monotonic() + timeout
    first = None
    blank = {"since": None, "longest": 0.0}
    while time.monotonic() < deadline:
        for _ in range(2):
            pump(0.05)
        assert not any(marker in text() for marker in ["is not a function", "TypeError", "A fatal error occurred"]), "Native UI rendering failed"
        lines = screen()
        now = time.monotonic()
        if filled(lines) >= 12:
            first = first if first is not None else now
            if blank["since"] is not None:
                blank["longest"] = max(blank["longest"], now - blank["since"])
                blank["since"] = None
        elif first is not None and blank["since"] is None:
            blank["since"] = now
        if condition():
            facts = {"blank_longest_s": round(blank["longest"], 2)}
            if blank_from is not None:
                facts["first_frame_s"] = round((first if first is not None else now) - blank_from, 2)
            record(label, **facts)
            return facts
        if process.poll() is not None:
            break
    raise AssertionError(f"{label} did not happen within {timeout} s; nurelcode remote exit={process.poll()}")


def keys(data, pause=0.04):
    for chunk in [data[index:index + 1] for index in range(len(data))]:
        os.write(master, chunk)
        drain(pause)


def drain(seconds):
    # Reads what the UI draws for `seconds`, however busy it is.
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        pump(0.02)


def say(message):
    keys(message.encode())
    for _ in range(6):
        pump(0.05)
    os.write(master, b"\r")


def save_screen(name):
    (evidence / f"{name}.txt").write_text("\n".join(line.rstrip() for line in screen()) + "\n")


def window(width, height):
    # The terminal the next launch starts in.
    global columns, rows
    columns, rows = width, height


def resize(width):
    # The window changes width: the terminal sets the PTY's size and tells its foreground processes,
    # which nurelcode remote's ssh passes on to the container's PTY, where the UI redraws in the new
    # width. What it draws from then on is read afresh.
    global columns
    columns = width
    reset()
    fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))
    os.killpg(process.pid, signal.SIGWINCH)


def drawn_width():
    # The rightmost column the UI drew text in, from its newest full frame on (one placing text on
    # nearly every row, as the UI draws once it takes the screen or after a resize): past the window's
    # width when the UI on the container lays out for a wider terminal than this one. Frames a resize
    # overtook, drawn for the width before it reached the container, come before that frame and do not
    # count, as a terminal clips them to its window; nor does what a launch printed before the UI.
    frames = bytes(output).split(b"\x1b[?2026h")
    full = max((index for index, frame in enumerate(frames) if len(set(re.findall(rb"\x1b\[(\d+);\d+H", frame))) >= rows - 2), default=0)
    return max((len(line.rstrip()) for line in screen(400, b"\x1b[?2026h".join(frames[full:]))), default=0)


def fits():
    # The UI draws within this window: something was drawn, and nothing past its right edge.
    return 0 < drawn_width() <= columns


def sidebar_shown():
    # NurelCode's sidebar panel heads its team with TEAM, in the right-hand columns.
    return any("TEAM" in line[columns - 44:] for line in screen())


def host_record():
    # The project's host record (its name a hash of 16 hex digits), not the files nurelcode remote's runs keep beside it.
    return json.loads(container(f"cat {HOME}/.local/state/nurelcode/hosts/[0-9a-f]*.json"))


def runs_attached():
    # The attaches of nurelcode remote's runs that still run in the container, by their records' pids.
    return int(container(f"n=0; for f in {HOME}/.local/state/nurelcode/hosts/run-*[0-9a-f].json; do p=$(sed -n 's/^{{\"v\":1,\"pid\":\\([0-9]*\\).*/\\1/p' \"$f\"); [ -n \"$p\" ] && kill -0 \"$p\" 2>/dev/null && n=$((n + 1)); done; echo $n").strip())


def host_settings():
    return json.loads(container(f"cat {HOME}/.local/state/nurelcode/runtime/opencode/kv.json"))


def stored(sql, *values):
    # Rows of the runtime's session database in the container (NurelCode's own folder, which the host's
    # first start moves it to), read-only by the module nurelcode host list reads it with.
    query = json.dumps({"file": f"{HOME}/.local/share/nurelcode/runtime/opencode.db", "queries": [[sql, list(values)]]})
    return json.loads(container(f"node /nurelcode/packages/workflow/src/engine/v1/store.js {shlex.quote(query)}"))[0]


def answer(text):
    # A dialog's field takes keys a moment after it draws (test/fixtures/agent-manager-ui/run.py
    # dialog_ready): typed once the UI has had that moment, and sent once the dialog shows all of it.
    drain(0.5)
    keys(text.encode())
    watch(f"The dialog holds {text}", lambda: shows(text), 10)
    os.write(master, b"\r")


def quit_remote():
    global master
    try:
        for key, wait in [(b"\x1b", 0.3), (b"\x03", 1), (b"\x03", 15)]:
            if process.poll() is not None:
                break
            os.write(master, key)
            end = time.monotonic() + wait
            while time.monotonic() < end and process.poll() is None:
                pump()
    except OSError:
        pass
    finally:
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait(timeout=5)
        os.close(master)
        master = None


def run():
    self_check()
    # 1. Attach: a new chat in the container's project, over ssh.
    bounds = limits()
    started = time.monotonic()
    launch("--new", "--dir", f"{HOME}/project")
    first = watch("Attached: the chat prompt shows over ssh", lambda: shows("NurelCode") and (shows("Ask anything") or shows("Ready")), STARTING, blank_from=started)
    save_screen("01-attached")
    bounded(first, "the UI attached", bounds)
    say("Hello fixture")
    watch("Main answers in the attached chat", lambda: shows("FIXTURE-REPLY"), 60)
    watch("The sidebar shows, as this machine's setting has it", sidebar_shown, 10)
    save_screen("02-chat")
    session = json.loads(container(f"{HOME}/.local/bin/nurelcode host list --json"))["sessions"][0]["id"]
    record("The chat's session on the host", session=session, host_settings=host_settings())
    assert host_settings().get("sidebar") == "hide", "The attach changed the container's own sidebar choice"

    # 1b. The window narrows and widens again: the UI on the container follows this terminal's width,
    # its sidebar going below 121 columns and coming back above, never drawn past the window's edge.
    resize(100)
    watch("Narrowed to 100 columns: the UI redraws within them, without its sidebar", lambda: fits() and shows("Ready") and not sidebar_shown(), 20)
    save_screen("02b-narrow")
    resize(140)
    watch("Widened to 140 columns: the sidebar shows again, within the window", lambda: fits() and sidebar_shown(), 20)
    # 1c. The user hides the sidebar with Ctrl+X B: the chat names the key that shows it; the same key
    # shows it again.
    keys(b"\x18")
    keys(b"b")
    watch("Ctrl+X B hides the sidebar, and the chat names the key that shows it", lambda: not sidebar_shown() and shows("x b sidebar"), 15)
    save_screen("02c-hidden")
    keys(b"\x18")
    keys(b"b")
    watch("Ctrl+X B shows it again", lambda: sidebar_shown() and not shows("x b sidebar"), 15)

    # 2. A drop while a message is being typed: the container ends the connection's sshd; nurelcode
    # remote attaches again at once, to the same chat, with the unsent message back in the chat prompt.
    keys(DRAFT.encode())
    watch("The unsent message shows in the chat prompt", lambda: shows(DRAFT), 10)
    # The UI keeps what it has on screen a moment after each change.
    drain(1)
    bounds = limits()
    reset()
    original = host_record()
    assert original["nurelcode"]["version"] == "0.7.0-beta.0"
    container("git -C /nurelcode merge --ff-only updated")
    dropped = time.monotonic()
    container("pkill -KILL -f '^sshd: node'", user="root")
    watch("The dropped connection is made again", lambda: "Reconnected to node@127.0.0.1; resuming the session." in text(), STARTING)
    back = watch("Back on the same chat after the drop, with the unsent message in the chat prompt", lambda: shows("FIXTURE-REPLY") and shows("Hello fixture") and shows(DRAFT), STARTING, blank_from=dropped)
    record("Back after the drop", seconds=round(time.monotonic() - dropped, 2))
    assert back["blank_longest_s"] <= bounds["blank_s"], ("The screen stayed blank while the UI came back after the drop", back, bounds)
    watch("The sidebar shows after the reconnect, within the window", lambda: fits() and sidebar_shown(), 20)
    assert runs_attached() == 1, ("An attach the drop left runs beside the new one", runs_attached())
    assert host_record()["pid"] == original["pid"], "An update must not restart the serving host"
    matching = container(f"cat {HOME}/.local/state/nurelcode/hosts/nurel-tui-*/release/packages/workflow/package.json")
    assert json.loads(matching)["version"] == original["nurelcode"]["version"]
    record("Reattached with the host's matching UI after an update", pid=original["pid"])
    save_screen("03-reconnected")
    # The message is the user's to send: deleted here, the fixture's own come next.
    keys(b"\x7f" * len(DRAFT))
    watch("The chat prompt is empty again", lambda: not shows(DRAFT), 15)

    # 3. The host killed in the middle of main's turn, as the out-of-memory killer would end it.
    # The window narrowed while attached, to a width that still shows the sidebar: the UI the host's
    # next start brings must lay out for this width, not for the one the connection started in.
    resize(130)
    watch("Narrowed to 130 columns: the sidebar still shows, within the window", lambda: fits() and sidebar_shown(), 20)
    bounds = limits()
    say("Slow fixture turn")
    watch("Main's turn is streaming", lambda: shows("SLOW-CHUNK 8 "), 60)
    killed = host_record()
    # The pattern does not match this shell's own command line.
    container(f"kill -9 {killed['pid']}; pkill -9 -f '[ ]serve --hostname 127[.]0[.]0[.]1' || true", user="root")
    record("Killed the host and its server mid-turn", pid=killed["pid"])
    reset()
    restarted = time.monotonic()
    back = watch("The host starts again and the UI comes back on the chat, saying main was interrupted",
                 lambda: shows("Main interrupted at") and shows("resumes"), STARTING, blank_from=restarted)
    save_screen("04-interrupted")
    bounded(back, "the UI came back", bounds)
    assert "starting it again on this session" in text(), "The host's end was not said"
    assert host_record()["pid"] != killed["pid"], "No new host"
    watch("The UI the host's new start brought shows the sidebar, within the window's 130 columns", lambda: fits() and sidebar_shown(), 20)
    # Pressed the moment the notice draws: what it advertises works from then on.
    keys(b"\x18")
    keys(b"i")
    watch("Ctrl+X I resumes main's turn", lambda: shows("FIXTURE-RESUMED"), 60)
    assert not any(re.search(r"┃\s+i\s*$", line) for line in screen()), "The i went into the chat prompt's draft"
    watch("The notice goes once main resumed", lambda: not shows("Main interrupted at"), 15)
    save_screen("05-resumed")
    model = container("cat /tmp/model.log", user="root")
    assert model.count('"kind":"resume"') == 1, ("Main's turn was not resumed exactly once", model.count('"kind":"resume"'))

    # 4. The Files panel over ssh, with the same keys as --files-remote in test/tui-agent-manager.js:
    # the container's project in its tree, notes.txt edited and saved, a new file and a new folder
    # made, each read back in the container. Closed, the chat has the keys again, and no message was
    # stored and no turn started.
    watch("Main is idle before the Files panel opens", lambda: any(item["id"] == session and item["working"] == 0
                                                                   for item in json.loads(container(f"{HOME}/.local/bin/nurelcode host list --json"))["sessions"]), 60)
    messages = stored("SELECT count(*) AS count FROM message WHERE session_id = ?", session)[0]["count"]
    requests = container("cat /tmp/model.log", user="root").count("\n")
    keys(b"/files")
    watch("The prompt shows /files", lambda: any(line.split("┃", 1)[1].strip().startswith("/files") for line in screen() if "┃" in line), 10)
    # The runtime filters its slash list a frame after the prompt's text changes; Enter picks from it.
    drain(0.3)
    os.write(master, b"\r")
    watch("The Files panel lists the container's project", lambda: shows(" FILES ") and shows("notes.txt"), 30)
    save_screen("06-files")
    keys(b"notes")
    watch("Quick search finds notes.txt", lambda: shows("search notes"), 10)
    os.write(master, b"\r")
    watch("The container's notes.txt opens for editing", lambda: shows("Ln 1, Col 1") and not shows("read-only"), 15)
    record("The Files panel saves", where="on the server" if shows("saved on the server") else "on the machine its UI runs on")
    keys(b"X")
    watch("The editor marks the change", lambda: shows("unsaved changes"), 10)
    keys(b"\x13")
    watch("Ctrl+S saved notes.txt in the container", lambda: container(f"cat {HOME}/project/notes.txt") == "XRemote resume fixture project.\n", 15)
    watch("Reported saved once verified", lambda: shows("Saved notes.txt") and not shows("unsaved changes"), 10)
    save_screen("07-files-saved")
    keys(b"\x17")
    watch("Ctrl+W closes the file back to the tree", lambda: shows(" FILES ") and not shows("Ln 1, Col"), 10)
    keys(b"\x0e")
    watch("Ctrl+N asks for the new file's name", lambda: shows("New file in the project folder"), 10)
    answer("fresh.txt")
    watch("The new file opens", lambda: shows("not created yet"), 15)
    keys(b"made remotely")
    keys(b"\x13")
    watch("Ctrl+S created fresh.txt in the container", lambda: container(f"cat {HOME}/project/fresh.txt 2>/dev/null || true") == "made remotely", 15)
    watch("Reported created", lambda: shows("Saved fresh.txt") and not shows("unsaved changes"), 10)
    keys(b"\x17")
    watch("Closed back to the tree", lambda: shows(" FILES ") and not shows("Ln 1, Col"), 10)
    keys(b"\x1b")
    watch("Esc cleared the search", lambda: not shows("search notes"), 10)
    keys(b"\x06")
    watch("Ctrl+F asks for the new folder's name", lambda: shows("New folder in the project folder"), 10)
    answer("remote-folder")
    watch("Ctrl+F made the folder in the container", lambda: "remote-folder/" in container(f"ls -Ap {HOME}/project").split(), 15)
    watch("The new folder is noted", lambda: shows("Made remote-folder/"), 10)
    # The note may cover the tree's rows until it goes.
    watch("The tree lists the new folder", lambda: any("remote-folder/" in line and "Made" not in line for line in screen()), 15)
    save_screen("08-files-made")
    record("The container's project after the Files panel's changes", listing=container(f"ls -Ap {HOME}/project").split())
    keys(b"\x17")
    watch("Ctrl+W closes the Files panel back to the chat", lambda: not shows("FILES") and shows("FIXTURE-RESUMED"), 10)
    keys(b"back in the chat")
    watch("The chat prompt has the keys again", lambda: any(line.split("┃", 1)[1].strip().startswith("back in the chat") for line in screen() if "┃" in line), 10)
    keys(b"\x7f" * len("back in the chat"))
    watch("The draft is erased, never sent", lambda: not shows("back in the chat"), 10)
    save_screen("09-files-closed")
    hidden = stored("SELECT s.id, (SELECT count(*) FROM message m WHERE m.session_id = s.id) AS count FROM session s WHERE s.title = ?", "NurelCode files")
    assert all(item["count"] == 0 for item in hidden), ("A file request was stored", hidden)
    assert stored("SELECT count(*) AS count FROM message WHERE session_id = ?", session)[0]["count"] == messages, "A file request reached the chat"
    assert container("cat /tmp/model.log", user="root").count("\n") == requests, "A file request started a turn"
    record("No message stored and no turn started", chat_messages=messages, file_sessions=len(hidden))

    # 5. Quit: the host keeps the container's own look setting; the runtime's name never showed.
    quit_remote()
    record("nurelcode remote ended", exit=process.returncode)
    assert host_settings().get("sidebar") == "hide", ("The container's sidebar choice changed", host_settings())
    shown = "".join(text(data) for data in [*earlier, bytes(output)])
    assert not re.search(r"opencode", shown, re.IGNORECASE), "The runtime's name was shown: " + shown[max(0, re.search(r"opencode", shown, re.IGNORECASE).start() - 200):][:400]
    record("The runtime's name never showed", characters=len(shown))

    # 6. No look carried (this machine saved none, as when the user ran it on HOST): the container's own
    # choice, a hidden sidebar, applies in a 236x65 window. The chat names the key that shows it; Ctrl+X B
    # shows it, the palette then offers to hide it, and Ctrl+X B hides it again, which the container keeps.
    (Path(MAC) / ".local/state/nurelcode/runtime/opencode/kv.json").unlink()
    window(236, 65)
    launch("--session", session)
    watch("Attached without a carried look: the sidebar hidden as the container saved it, the chat naming its key",
          lambda: shows("x b sidebar") and not sidebar_shown() and fits(), STARTING)
    save_screen("10-uncarried")
    keys(b"\x18")
    keys(b"b")
    watch("Ctrl+X B shows the sidebar, within the window", lambda: sidebar_shown() and fits() and not shows("x b sidebar"), 15)
    save_screen("11-shown")
    keys(b"\x10")
    keys(b"sidebar")
    watch("The palette offers to hide the sidebar it shows", lambda: shows("Hide sidebar"), 15)
    keys(b"\x1b", pause=0.5)
    keys(b"\x18")
    keys(b"b")
    watch("Ctrl+X B hides it again, and the chat names the key", lambda: not sidebar_shown() and shows("x b sidebar"), 15)
    quit_remote()
    assert host_settings().get("sidebar") == "hide", ("The container's sidebar choice is not as the user left it", host_settings())


failure = None
try:
    run()
except BaseException as error:
    failure = error
    try:
        save_screen("failure")
    except BaseException:
        pass
finally:
    if master is not None:
        quit_remote()
    (evidence / "remote.ansi").write_bytes(b"".join([*earlier, bytes(output)]))
    (evidence / "summary.json").write_text(json.dumps({"steps": steps, "error": repr(failure) if failure else None}, indent=2))
if failure:
    raise failure
print("Verified attaching, reconnecting, resuming main's interrupted turn and the Files panel's changes over ssh", flush=True)
