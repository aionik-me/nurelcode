# Drives the real TUI on this machine, attached to the runtime server in test/remote-docker.js's
# Linux container, through a PTY (the helpers of ../agent-manager-ui/run.py), and reads each
# change inside the container with `docker exec`. This machine never holds the project folder.
import codecs
import fcntl
import hashlib
import json
import os
import pty
import re
import select
import signal
import struct
import subprocess
import sys
import termios
import time
import unicodedata
import urllib.request
from pathlib import Path

EXE, URL, CONTAINER, SESSION, TUI, EVIDENCE = sys.argv[1:7]
tui = Path(TUI)
evidence = Path(EVIDENCE)
PROJECT = "/srv/remote/project"
NAMES = ["notes.txt", "readme.txt", "fresh.txt", "big.txt", "unicode.txt"]
env = json.loads((tui / "environment.json").read_text())
(tui / "environment.json").unlink()
output = bytearray()
steps = []
columns, rows = 140, 40
# The ceiling of a wait on the TUI attaching, which a busy machine (other suites, a CPU hog) can hold
# for minutes: how long it takes is not what those steps check, only that it comes.
ATTACHING = 300
# The ceiling of every other wait on the UI or the server. No step here checks a speed, and a busy
# machine holds a redraw or a request through the runtime for tens of seconds.
WAITING = 120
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


def remote(name):
    # The file as the container holds it; None when it is not there.
    result = subprocess.run(["docker", "exec", CONTAINER, "cat", f"{PROJECT}/{name}"], capture_output=True, timeout=20)
    return result.stdout.decode() if result.returncode == 0 else None


def remote_shell(script, data=None):
    return subprocess.run(["docker", "exec", "-i", CONTAINER, "sh", "-c", script], input=data, capture_output=True, timeout=20, check=True).stdout.decode()


def remote_sha(name):
    return remote_shell(f"sha256sum {PROJECT}/{name}").split(" ")[0]


def api(route):
    return json.loads(urllib.request.urlopen(URL + route, timeout=10).read())


def record(label, **facts):
    steps.append({"step": label, **facts})
    print(label + (" " + json.dumps(facts) if facts else ""), flush=True)


def no_local_copy():
    # Not at the server's path, and none of its files among the TUI's own.
    found = [os.path.join(folder, name) for folder, _, files in os.walk(tui) for name in files if name in NAMES]
    assert not os.path.exists(PROJECT) and not found, ("This machine holds the project's files", found)
    return True


def launch():
    global master, process, columns, rows
    output.clear()
    layouts.clear()
    columns, rows = 140, 40
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))
    # Started in the TUI's own folder, as from another machine: no --dir, so it opens the server's.
    process = subprocess.Popen([EXE, "attach", URL, "--session", SESSION], cwd=tui, env={**env, "PWD": str(tui)},
                               stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
    os.close(slave)


def quit_tui():
    global master
    # The graceful exit may fail itself (a closed PTY); the process group is reaped after it.
    try:
        for key, wait in [(b"\x1b", 0.15), (b"\x03", 0.5), (b"\x03", 10)]:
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
            process.wait(timeout=3)
        os.close(master)
        master = None


def pump(timeout=0.05):
    if not select.select([master], [], [], timeout)[0]:
        return
    data = os.read(master, 65536)
    output.extend(data)
    assert len(output) < 8 * 1024 * 1024, "Unexpectedly large UI capture"
    if b"\x1b[6n" in data:
        os.write(master, b"\x1b[1;1R")
    # Each device-attributes query gets its own answer, as a terminal gives it: the one not asked for
    # reads as a stray key, and one between a leader and its key cancels the chord.
    if b"\x1b[c" in data or b"\x1b[0c" in data:
        os.write(master, b"\x1b[?1;2c")
    if b"\x1b[>c" in data or b"\x1b[>0c" in data:
        os.write(master, b"\x1b[>0;0;0c")
    if b"\x1b[?u" in data:
        os.write(master, b"\x1b[?0u")


def rendered():
    return re.sub(rb"\x1b\[[0-?]*[ -/]*[@-~]", b"", output)


def wait_for(label, condition, timeout=WAITING):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline and process.poll() is None:
        pump()
        assert not any(marker in rendered() for marker in [b"is not a function", b"TypeError", b"Orphan text error", b"A fatal error occurred"]), "Native UI rendering failed"
        if condition():
            record(label)
            return
    raise AssertionError(f"{label} did not happen; child exit={process.poll()}")


def until(label, condition, timeout=WAITING):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        pump(0.1)
        if condition():
            return
    raise AssertionError(f"{label} did not happen within {timeout} s")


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


def unfinished(source):
    # Where an escape sequence still arriving starts (its Esc and what followed, with no final byte or
    # terminator yet), or the source's end: drawn now, its parameters would show as text.
    last = source.rfind("\x1b")
    for at in [source.rfind("\x1b", 0, max(last, 0)), last]:
        if at >= 0 and re.fullmatch(r"\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*\x1b?)?", source[at:]):
            return at
    return len(source)


def screen():
    # Terminal cells rebuilt from the cursor-positioned output, as run.py does, reading only what was
    # drawn since the last read at this size (redrawn() alternates two widths): a condition reads the
    # screen several times a poll and redrawn() repaints every cell each time, and laying out
    # megabytes of frames again took longer on a busy machine than the waits allowed.
    layout = layouts.pop((rows, columns), None) or {**blank(columns), "read": 0, "pending": "", "decoder": codecs.getincrementaldecoder("utf8")(errors="replace")}
    layouts[(rows, columns)] = layout
    if len(layouts) > 4:
        layouts.pop(next(iter(layouts)))
    source = layout["pending"] + layout["decoder"].decode(bytes(output[layout["read"]:]))
    layout["read"] = len(output)
    cut = unfinished(source)
    layout["pending"] = source[cut:]
    draw(layout, source[:cut])
    return ["".join(line) for line in layout["cells"]]


def resize(height, width):
    global rows, columns
    rows, columns = height, width
    fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))
    os.killpg(process.pid, signal.SIGWINCH)
    for _ in range(8): pump(0.05)


def redrawn(condition):
    # Frames are incremental; resizing the owned PTY repaints every cell before checking.
    def check():
        resize(rows, columns + (1 if columns % 2 == 0 else -1))
        return condition()
    return check


def panel():
    # The docked Files panel covers the right half of the screen.
    return [line[columns - max(56, columns // 2):] for line in screen()]


def shows(text, lines=None):
    return any(text in line for line in (lines if lines is not None else panel()))


def search_cleared():
    # The separator before the shortcuts depends on the terminal's glyph tier.
    return any("type to search" in line and "^a mark" in line for line in panel())


def keys(text):
    for letter in text:
        os.write(master, letter.encode())
        # A frame can make select return at once; keep real key spacing while draining frames, or
        # the runtime's slash-command input is overrun.
        deadline = time.monotonic() + 0.035
        while time.monotonic() < deadline:
            pump(min(0.02, max(0, deadline - time.monotonic())))


def settle():
    # Until the UI has drawn the keys sent so far: its output stays quiet for 0.1 s (at most 0.75 s).
    quiet, limit = time.monotonic(), time.monotonic() + 0.75
    while time.monotonic() - quiet < 0.1 and time.monotonic() < limit:
        before = len(output)
        pump(0.02)
        if len(output) != before:
            quiet = time.monotonic()


def command(text):
    keys(text)
    # Enter goes once the prompt holds the text and the UI has drawn it. The chat shows before
    # NurelCode's full UI has started (it loads after the first frame), and keys typed while it starts
    # reach the runtime in one read; an Enter in that read comes before the slash list opens (on the
    # text's change, a microtask later), so the prompt's submit takes it and drops it two timers
    # later, the list being open by then (/changes stayed in the prompt). Settled, the list has also
    # filtered: it filters a frame after the text changes, and an Enter before that picks from the
    # list for the shorter text.
    probe_until(lambda state: state.get("focused") and state.get("text") == text, f"The chat prompt never held {text}")
    settle()
    os.write(master, b"\r")
    for _ in range(3): pump(0.05)
    resize(rows, columns + (1 if columns % 2 == 0 else -1))


def probe_until(accept, failure, timeout=WAITING):
    # The fixture probe answers F7 with what holds the keys, once the UI has handled the keys before it.
    file = tui / "dialogs.jsonl"
    deadline = time.monotonic() + timeout
    lines = []
    while time.monotonic() < deadline:
        count = len(file.read_text().splitlines()) if file.exists() else 0
        os.write(master, b"\x1b[18~")
        for _ in range(3): pump(0.05)
        lines = file.read_text().splitlines() if file.exists() else []
        if len(lines) > count and accept(json.loads(lines[-1])):
            return
    raise AssertionError(failure + ": " + (lines[-1] if lines else "no probe response"))


def prompt_ready():
    # The chat prompt holds the keys, empty, with no dialog open.
    probe_until(lambda state: not state["open"] and state.get("focused") and state.get("text") == "", "The chat prompt did not get the keys back")


def save_screen(name):
    redrawn(lambda: True)()
    (evidence / f"{name}.txt").write_text("\n".join(line.rstrip() for line in screen()) + "\n")


def open_from_search(name, path):
    keys(name)
    # A file in a folder the tree has not listed comes from the server's file search, a moment later.
    wait_for(f"Quick search finds {path}", redrawn(lambda: shows(f"search {name}") and shows(path)))
    os.write(master, b"\r")
    wait_for(f"{path} opens for editing from the server", redrawn(lambda: shows("Ln 1, Col 1") and not shows("read-only")))


def save(path, expected, label):
    os.write(master, b"\x13")
    until(label, lambda: remote(path) == expected)
    wait_for(f"{label}: reported once verified", redrawn(lambda: shows("saved on the server") and shows(f"Saved {path} on the server", screen())))
    text = remote(path)
    record(label, **({"container": text} if len(text) <= 200 else {"bytes": len(text.encode()), "sha256": remote_sha(path)}), no_local_copy=no_local_copy())


def first_tui():
    wait_for("Attached: main's chat shows", lambda: b"REMOTE-MAIN-MARKER" in rendered(), ATTACHING)
    record("Container before", notes=remote("notes.txt"), readme=remote("readme.txt"), no_local_copy=no_local_copy())
    save_screen("01-attached")
    prompt_ready()
    command("/files")
    wait_for("The Files panel says saving happens on the server", redrawn(lambda: shows("Saving on the server") and shows("notes.txt") and shows("readme.txt")))
    save_screen("02-files")
    open_from_search("notes", "notes.txt")
    save_screen("03-opened")
    os.write(master, b"X")
    wait_for("The edit is unsaved", lambda: shows("unsaved changes"))
    save("notes.txt", "Xfirst line\nsecond line\n", "Ctrl+S saved notes.txt in the container")
    save_screen("04-saved")

    remote_shell(f"printf 'changed on the server\\n' > {PROJECT}/notes.txt")
    record("Another editor changed notes.txt in the container", container=remote("notes.txt"))
    os.write(master, b"Y")
    wait_for("A second edit is unsaved", lambda: shows("unsaved changes"))
    os.write(master, b"\x13")
    wait_for("Saving over the server's change asks first", redrawn(lambda: shows("changed on disk", screen()) and shows("Save your version over it", screen())))
    save_screen("05-conflict")
    os.write(master, b"\x1b")
    wait_for("Cancel keeps the edits open, unsaved", redrawn(lambda: not shows("Save your version over it", screen()) and shows("unsaved changes")))
    assert remote("notes.txt") == "changed on the server\n", "A refused save wrote the file"
    record("The refused save left the container's file alone", container=remote("notes.txt"))
    os.write(master, b"\x12")
    wait_for("Ctrl+R loads the server's text", redrawn(lambda: shows("changed on the server") and not shows("unsaved changes")))
    save_screen("06-reverted")
    assert remote("notes.txt") == "changed on the server\n", "Revert wrote the file"
    record("Revert wrote nothing in the container", container=remote("notes.txt"))
    os.write(master, b"Z")
    wait_for("An edit after the revert is unsaved", lambda: shows("unsaved changes"))
    save("notes.txt", "Zchanged on the server\n", "Ctrl+S after the revert saved over the server's version")

    remote_shell(f"printf 'second change on the server\\n' > {PROJECT}/notes.txt")
    record("Another editor changed notes.txt again", container=remote("notes.txt"))
    os.write(master, b"W")
    wait_for("An edit over the stale text is unsaved", lambda: shows("unsaved changes"))
    os.write(master, b"\x13")
    wait_for("The save asks before overwriting", redrawn(lambda: shows("Save your version over it", screen())))
    # The runtime's confirm dialog takes Enter as Confirm.
    os.write(master, b"\r")
    until("Confirm overwrote notes.txt in the container", lambda: remote("notes.txt") == "ZWchanged on the server\n")
    wait_for("Reported saved after the overwrite", redrawn(lambda: shows("saved on the server") and not shows("unsaved changes")))
    save_screen("07-overwritten")
    record("Confirm saved the editor's text over the server's change", container=remote("notes.txt"), no_local_copy=no_local_copy())
    os.write(master, b"\x17")
    wait_for("Ctrl+W closes the file back to the tree", redrawn(lambda: not shows("Ln 1") and shows(" FILES ")))

    os.write(master, b"\x0e")
    wait_for("Ctrl+N asks for the new file's name", redrawn(lambda: shows("New file in", screen())))
    keys("fresh.txt")
    os.write(master, b"\r")
    wait_for("The new file opens, not created yet", redrawn(lambda: shows("not created yet")))
    assert remote("fresh.txt") is None, "Naming the new file created it"
    keys("made remotely")
    save("fresh.txt", "made remotely", "Ctrl+S created fresh.txt in the container")
    save_screen("08-created")
    os.write(master, b"\x17")
    wait_for("Closed", redrawn(lambda: shows(" FILES ")))
    os.write(master, b"\x1b")
    wait_for("Esc clears the search; the tree lists the new file", redrawn(lambda: search_cleared() and shows("fresh.txt") and shows("readme.txt")))
    save_screen("09-tree")
    os.write(master, b"\x17")
    wait_for("Ctrl+W closes Files", redrawn(lambda: not shows("FILES", screen())))
    prompt_ready()


def second_tui():
    # As after a restart: the Changes view reads the server's git, and the hidden session is found again.
    wait_for("Re-attached: main's chat shows", lambda: b"REMOTE-MAIN-MARKER" in rendered(), ATTACHING)
    prompt_ready()
    command("/changes")
    wait_for("Changes lists the server's edits", redrawn(lambda: shows("CHANGES", screen()) and any(re.search(r"\bM\s+notes\.txt", line) for line in screen())
        and shows("fresh.txt", screen())))
    save_screen("10-changes")
    os.write(master, b"\r")
    wait_for("Enter opens notes.txt's diff from the server", redrawn(lambda: shows("+ ZWchanged on the server", screen()) and shows("- first line", screen())))
    save_screen("11-diff")
    os.write(master, b"\x1b")
    wait_for("Esc returns to the list", redrawn(lambda: not shows("+ ZWchanged", screen()) and shows("CHANGES", screen())))
    os.write(master, b"\x1b")
    wait_for("Changes closed", redrawn(lambda: not shows("CHANGES", screen())))
    prompt_ready()
    command("/files")
    wait_for("Files saves on the server again", redrawn(lambda: shows("Saving on the server") and shows("docs/")))
    for name, text in TEXTS.items():
        open_from_search(name, f"docs/{name}.txt")
        os.write(master, b"X")
        wait_for(f"docs/{name}.txt is unsaved", lambda: shows("unsaved changes"))
        save(f"docs/{name}.txt", "X" + text, f"Ctrl+S saved docs/{name}.txt in the container")
        assert remote_sha(f"docs/{name}.txt") == hashlib.sha256(("X" + text).encode()).hexdigest()
        save_screen(f"12-{name}")
        os.write(master, b"\x17")
        wait_for(f"Closed docs/{name}.txt", redrawn(lambda: shows(" FILES ")))
        os.write(master, b"\x1b")
        wait_for("Search cleared", redrawn(search_cleared))
    os.write(master, b"\x17")
    wait_for("Files closed", redrawn(lambda: not shows("FILES", screen())))
    prompt_ready()


# Near the editor's 512 KB limit (base64 in the request and in the result read back through the
# runtime), and multibyte UTF-8, both in a folder the tree has not listed.
TEXTS = {"big": "".join(f"line {n:06d} of a large server file, padded to fifty-six bytes\n" for n in range(8000)),
         "unicode": "héllo wörld ✓ 日本語 🚀\nzweite Zeile\n"}


def run():
    chat = len(api(f"/session/{SESSION}/message"))
    launch()
    first_tui()
    quit_tui()
    record("The first TUI exited", exit=process.returncode)
    (evidence / "tui-first.ansi").write_bytes(output)
    for name, text in TEXTS.items():
        remote_shell(f"mkdir -p {PROJECT}/docs && cat > {PROJECT}/docs/{name}.txt", text.encode())
    launch()
    second_tui()
    hidden = [item for item in api("/session") if item["title"] == "NurelCode files"]
    facts = {"hidden": [{"id": item["id"], "parentID": item.get("parentID")} for item in hidden], "main_messages": [chat, len(api(f"/session/{SESSION}/message"))],
             "readme": remote("readme.txt"), "git_status": remote_shell(f"cd {PROJECT} && git status --porcelain"),
             "model_requests": remote_shell("cat /srv/remote/trace.jsonl 2>/dev/null || true")}
    record("The server afterwards", **facts)
    assert len(hidden) == 1 and hidden[0].get("parentID") == "ses_nurelcode_hidden", ("One hidden files session, found again after the restart", hidden)
    assert len(api(f"/session/{hidden[0]['id']}/message")) == 0, "A file request was stored"
    assert facts["main_messages"][0] == facts["main_messages"][1], "A file request reached main's chat"
    assert facts["readme"] == "Remote project readme.\n", "readme.txt changed"
    assert facts["model_requests"] == "", "The fake provider got a model request"
    no_local_copy()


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
        quit_tui()
    (evidence / "tui.ansi").write_bytes(output)
    (evidence / "summary.json").write_text(json.dumps({"steps": steps, "error": repr(failure) if failure else None}, indent=2))
if failure:
    raise failure
print("Verified saving files on the server from a separate machine", flush=True)
