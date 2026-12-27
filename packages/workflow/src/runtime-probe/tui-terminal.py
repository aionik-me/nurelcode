"""Drives a candidate runtime's TUI with the TUI probe plugin (tui-probe.jsx) for `nurelcode runtime
verify` (checks C15-C18): it waits for the probe's slot markers, types its slash commands and keys,
opens each dialog size at two terminal sizes and holds keys in the probe's overlay, as a user would.
Each screen it looked at goes to stdout as a JSON line {"screen", "columns", "rows", "found", "lines"}.
Usage: tui-terminal.py [--channel] [--topology] -- COMMAND [ARGS...]

The program runs in its own process group in a private pseudo-terminal with the environment and
working directory this script got, and is asked to quit at the end (Esc, then Ctrl+C until it
exits); the group is killed if it has not exited 10 s later. Cancellation and
capture/input failures skip courtesy waits and reap immediately. Derived from
test/fixtures/agent-manager-ui/run.py."""
import codecs
import contextlib
import fcntl
import json
import os
import pty
import re
import runpy
import select
import signal
import struct
import subprocess
import sys
import termios
import time
import unicodedata

command = sys.argv[sys.argv.index("--") + 1:]
topology_enabled = "--topology" in sys.argv[1:sys.argv.index("--")]
group_snapshot = runpy.run_path(os.path.join(os.path.dirname(__file__), "process-topology.py"))["group_snapshot"] if topology_enabled else None
size = {"columns": 160, "rows": 48}
output = bytearray()
queries = bytearray()
state = {"signal": None, "overflow": False, "errors": [], "error": None}
# What screen() has laid out so far: the cells, the cursor, and the output read into them.
view = {"size": None}
master, slave, process = None, None, None


def interrupted(number, _frame):
    # A signal during Popen must still leave its returned child available to reap.
    state["signal"] = number


signal.signal(signal.SIGTERM, interrupted)
signal.signal(signal.SIGINT, interrupted)


def check():
    if state["signal"]:
        raise InterruptedError("The terminal probe was cancelled")
    if state["error"]:
        raise RuntimeError(state["error"])
    if process is not None and process.poll() is not None:
        raise RuntimeError("The terminal program exited before the probe finished")


def send(value, strict=True):
    if strict:
        check()
    try:
        if os.write(master, value) != len(value):
            raise BlockingIOError("PTY input queue could not accept a complete terminal reply")
        return True
    except OSError as error:
        if len(state["errors"]) < 10:
            state["errors"].append(str(error))
        state["error"] = state["error"] or str(error)
        if strict:
            raise
        return False


def pump(timeout, strict=True):
    if strict:
        check()
    if not select.select([master], [], [], timeout)[0]:
        return False
    received, end = False, time.monotonic() + 0.02
    # Drain a short burst before rebuilding the screen; a continuous writer must
    # still hit a capture bound instead of keeping this call alive indefinitely.
    while time.monotonic() < end:
        if strict:
            check()
        try:
            data = os.read(master, 65536)
        except BlockingIOError:
            # PTY writes can arrive in short bursts. Use the remaining drain
            # budget before rebuilding the entire accumulated screen again.
            if not select.select([master], [], [], max(0, end - time.monotonic()))[0]:
                break
            continue
        except OSError:
            break
        if not data:
            break
        received = True
        remaining = 4 * 1024 * 1024 - len(output)
        output.extend(data[:remaining])
        state["overflow"] |= len(data) > remaining
        if state["overflow"]:
            state["error"] = state["error"] or "Terminal output exceeded the 4 MiB capture limit"
            if strict:
                raise RuntimeError(state["error"])
            break
        # Retain only an incomplete query tail, including across PTY reads.
        before = len(queries)
        queries.extend(data)
        if process is not None and process.poll() is None:
            for query in re.finditer(rb"\x1b\[(?:6n|\??c|>c|\?u)", queries):
                if query.end() <= before:
                    continue
                send(b"\x1b[1;1R" if query[0] == b"\x1b[6n" else b"\x1b[?0u" if query[0] == b"\x1b[?u" else b"\x1b[>0;0;0c" if query[0] == b"\x1b[>c" else b"\x1b[?1;2c", strict)
        del queries[:-3]
    return received


def screen():
    # The terminal's cells, rebuilt from the cursor moves and text the program wrote. Each call reads
    # only the output since the last one, so polling a long capture costs what arrived, not the whole
    # capture again; a resize lays the whole capture out again at the new size.
    check()
    columns, rows = size["columns"], size["rows"]
    if view["size"] != (columns, rows):
        view.update(size=(columns, rows), read=0, pending="", decoder=codecs.getincrementaldecoder("utf8")(errors="replace"),
                    cells=[[" "] * columns for _ in range(rows)], row=0, column=0, saved=(0, 0))
    text = view["pending"] + view["decoder"].decode(bytes(output[view["read"]:]))
    view["read"] = len(output)
    tokens = list(re.finditer(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b.|[ -~]+|[^\x1b]", text))
    cut = unfinished(text, tokens)
    view["pending"] = text[cut:]
    cells, row, column, saved = view["cells"], view["row"], view["column"], view["saved"]
    for match in tokens:
        if match.start() >= cut:
            break
        if state["signal"] or state["error"]:
            check()
        token = match[0]
        if token.startswith("\x1b["):
            final, raw = token[-1], token[2:-1]
            values = [int(value or "0") for value in raw.split(";")] if re.fullmatch(r"[\d;]*", raw) else []
            number = (values[0] or 1) if values else 1
            if final in "Hf" and values: row, column = (values[0] or 1) - 1, ((values[1] or 1) if len(values) > 1 else 1) - 1
            elif final == "A": row -= number
            elif final == "B": row += number
            elif final == "C": column += number
            elif final == "D": column -= number
            elif final == "G": column = number - 1
            elif final == "d": row = number - 1
            elif final == "J" and values == [2]: cells = [[" "] * columns for _ in range(rows)]
            elif final == "K" and 0 <= row < rows:
                start, end = (0, columns) if values == [2] else (0, column + 1) if values == [1] else (column, columns)
                start, end = min(columns, max(0, start)), min(columns, max(0, end))
                cells[row][start:end] = [" "] * max(0, end - start)
            elif final == "s": saved = (row, column)
            elif final == "u": row, column = saved
        elif token.startswith("\x1b"): continue
        elif token == "\r": column = 0
        elif token == "\n": row += 1
        elif token == "\b": column = max(0, column - 1)
        elif token.isascii() and token.isprintable():
            # ASCII has unit width. Copy only the visible slice instead of
            # interpreting every character in an arbitrarily long output run.
            if 0 <= row < rows:
                start = max(0, column)
                visible = token[max(0, -column):max(0, columns - column)]
                if visible:
                    cells[row][start:start + len(visible)] = list(visible)
            column += len(token)
        elif ord(token) >= 32 and not unicodedata.combining(token):
            width = 2 if unicodedata.east_asian_width(token) in ["W", "F"] else 1
            if 0 <= row < rows and 0 <= column < columns:
                cells[row][column] = token
                if width == 2 and column + 1 < columns: cells[row][column + 1] = ""
            column += width
    view.update(cells=cells, row=row, column=column, saved=saved)
    return ["".join(line) for line in cells]


def unfinished(text, tokens):
    # Where an escape sequence the program is still writing starts (its Esc and what followed, with
    # no final byte or terminator yet), so it waits for the rest instead of drawing as text; the
    # text's end otherwise. Its Esc starts the last token that starts with one, or is the text's last
    # character, which no token matched.
    escape = next((match.start() for match in reversed(tokens) if match[0].startswith("\x1b")), None)
    end = tokens[-1].end() if tokens else 0
    return next((at for at in [escape, end if end < len(text) else None]
                 if at is not None and re.fullmatch(r"\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*\x1b?)?", text[at:])), len(text))


def settle(longest=1.0):
    # Until the program's output has been quiet for 0.15 s (at most `longest` seconds).
    quiet, limit = time.monotonic(), time.monotonic() + longest
    while process.poll() is None and time.monotonic() - quiet < 0.15 and time.monotonic() < limit:
        if pump(0.03):
            quiet = time.monotonic()


def wait(markers, seconds):
    # Whether every one of `markers` (or the one marker) is on screen within `seconds`.
    wanted = [markers] if isinstance(markers, str) else markers
    end = time.monotonic() + seconds
    while process.poll() is None and time.monotonic() < end:
        pump(0.05)
        lines = screen()
        if all(any(marker in line for line in lines) for marker in wanted):
            return True
    return False


def snap(label, found=True):
    print(json.dumps({"screen": label, "columns": size["columns"], "rows": size["rows"], "found": found, "lines": screen()}), flush=True)


def keys(data, pause=0.04):
    for character in data:
        send(character.encode() if isinstance(character, str) else bytes([character]))
        end = time.monotonic() + pause
        while time.monotonic() < end:
            pump(0.02)


def slash(name):
    # Typed as a user does, then Enter once the runtime has drawn its slash list for the whole name.
    keys(name)
    settle()
    send(b"\r")
    settle()


def resize(rows, columns):
    check()
    size.update(rows=rows, columns=columns)
    fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))
    os.killpg(process.pid, signal.SIGWINCH)
    settle()


try:
    check()
    master, slave = pty.openpty()
    os.set_blocking(master, False)
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", size["rows"], size["columns"], 0, 0))
    check()
    process = subprocess.Popen(command, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
    os.close(slave)
    slave = None
    snap("home", wait(["PROBE-SLOT-homeLogo", "PROBE-SLOT-homeBottom", "PROBE-SLOT-homeFooter"]
                      + (["PROBE-CHANNEL-DONE"] if "--channel" in sys.argv[:sys.argv.index("--")] else []), 90))
    slash("/probe-session")
    snap("session", wait(["PROBE-SLOT-promptRight", "PROBE-SLOT-sidebar", "PROBE-SLOT-sidebarFooter"], 30))
    keys(["\x18", "j"], 0.2)
    settle()
    snap("key")
    keys(["\x10"], 0.3)
    settle()
    keys("probe")
    settle()
    snap("palette", wait("NurelCode probe", 5))
    keys(["\x1b"], 0.3)
    settle()
    # NurelCode's /update, in the place of the runtime's own: the palette and the slash list offer it,
    # and /update runs it.
    keys(["\x10"], 0.3)
    settle()
    keys("update")
    settle()
    snap("palette-update")
    keys(["\x1b"], 0.3)
    settle()
    keys("/update")
    settle()
    snap("slash-update")
    send(b"\r")
    settle()
    for rows, columns in [(48, 160), (24, 80)]:
        resize(rows, columns)
        for name, command_name in [("medium", "/probe-medium"), ("large", "/probe-large"), ("xlarge", "/probe-huge")]:
            slash(command_name)
            snap(f"dialog-{name}-{columns}", wait(f"PROBE-DIALOG-{name}", 10))
            keys(["\x1b"], 0.3)
            settle()
    resize(48, 160)
    keys("draft")
    settle()
    keys(["\x18", "i"], 0.2)
    found = wait("PROBE-OVERLAY", 10)
    for key in ["\x1b[H", "\x1b[F", "\r"]:
        send(key.encode())
        settle()
    snap("overlay", found)
    keys(["\x1b"], 0.3)
    settle(2)
    snap("after-overlay")
except Exception as error:
    state["error"] = state["error"] or str(error)
finally:
    try:
        if process and not state["signal"] and not state["error"]:
            for key in [b"\x1b", b"\x03", b"\x03", b"\x03"]:
                if process.poll() is not None or state["signal"] or state["error"]:
                    break
                if not send(key, strict=False):
                    break
                end = time.monotonic() + 1.5
                while process.poll() is None and not state["signal"] and not state["error"] and time.monotonic() < end:
                    pump(0.05, strict=False)
            end = time.monotonic() + 10
            while process.poll() is None and not state["signal"] and not state["error"] and time.monotonic() < end:
                pump(0.05, strict=False)
    finally:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        signal.signal(signal.SIGINT, signal.SIG_IGN)
        forced = process is not None and process.poll() is None
        topology = group_snapshot(process.pid) if group_snapshot and process else None
        try:
            if process:
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(process.pid, signal.SIGKILL)
                process.wait(timeout=3)
        finally:
            try:
                end = time.monotonic() + 0.5
                while master is not None and time.monotonic() < end and pump(0.01, strict=False):
                    pass
            finally:
                for descriptor in [master, slave]:
                    if descriptor is not None:
                        with contextlib.suppress(OSError):
                            os.close(descriptor)
                status = {"exit": process.returncode if process else None, "pid": process.pid if process else None,
                          "forced": forced, "capturedBytes": len(output), **state,
                          **({"topology": topology} if topology_enabled else {})}
                sys.stderr.write(json.dumps(status) + "\n")

sys.exit(128 + state["signal"] if state["signal"] else 1 if status["error"] or status["exit"] != 0 else 0)
