"""Reopens an interrupted fixture conversation in the actual NurelCode TUI."""
import contextlib
import fcntl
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
from pathlib import Path

root = Path(sys.argv[1])
assert sys.argv[2] == "reopen"
command = sys.argv[sys.argv.index("--") + 1:]
columns, rows = 150, 45
output, queries = bytearray(), bytearray()
deadline = time.monotonic() + 90
state = {"signal": None, "error": None, "overflow": False, "cleanupError": None}
master, slave, process = None, None, None


def interrupted(number, _frame):
    # A signal during Popen must leave its returned child available to reap.
    state["signal"] = number


signal.signal(signal.SIGINT, interrupted)
signal.signal(signal.SIGTERM, interrupted)


def check():
    if state["signal"]:
        raise InterruptedError("The private UI driver was cancelled")
    if time.monotonic() >= deadline:
        raise TimeoutError("The private UI driver reached its deadline")
    if state["overflow"]:
        raise RuntimeError("Private UI output exceeded 4 MiB")
    if process is not None and process.poll() is not None:
        raise RuntimeError("The UI exited before its checks finished")


def send(value, strict=True):
    if strict:
        check()
    try:
        if os.write(master, value) != len(value):
            raise BlockingIOError("The PTY could not accept a complete input")
        return True
    except OSError:
        if strict:
            raise
        return False


def pump(timeout=0.05, strict=True):
    if strict:
        check()
    if not select.select([master], [], [], timeout)[0]:
        return False
    try:
        data = os.read(master, 65536)
    except OSError:
        return False
    remaining = 4 * 1024 * 1024 - len(output)
    output.extend(data[:remaining])
    state["overflow"] |= len(data) > remaining
    if state["overflow"] and strict:
        raise RuntimeError("Private UI output exceeded 4 MiB")
    before = len(queries)
    queries.extend(data)
    for match in re.finditer(rb"\x1b\[(?:6n|\??c|>c|\?u)", queries):
        if match.end() <= before:
            continue
        send(b"\x1b[1;1R" if match[0] == b"\x1b[6n" else b"\x1b[?0u" if match[0] == b"\x1b[?u"
             else b"\x1b[>0;0;0c" if match[0] == b"\x1b[>c" else b"\x1b[?1;2c", strict)
    del queries[:-3]
    return bool(data)


def screen():
    cells = [[" "] * columns for _ in range(rows)]
    row, column, saved = 0, 0, (0, 0)
    # Consume character-set selections whole; their trailing B is not text.
    for token in re.findall(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b.|[^\x1b]", output.decode("utf8", errors="replace")):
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
                start, end = max(0, min(columns, start)), max(0, min(columns, end))
                cells[row][start:end] = [" "] * max(0, end - start)
            elif final == "s": saved = (row, column)
            elif final == "u": row, column = saved
        elif token.startswith("\x1b"): continue
        elif token == "\r": column = 0
        elif token == "\n": row += 1
        elif token == "\b": column = max(0, column - 1)
        elif ord(token) >= 32 and not unicodedata.combining(token):
            width = 2 if unicodedata.east_asian_width(token) in ["W", "F"] else 1
            if 0 <= row < rows and 0 <= column < columns:
                cells[row][column] = token
                if width == 2 and column + 1 < columns: cells[row][column + 1] = ""
            column += width
    return "\n".join("".join(line) for line in cells)


def wait(label, condition, seconds):
    end = min(deadline, time.monotonic() + seconds)
    while time.monotonic() < end:
        pump()
        frame = screen()
        assert not any(text in frame for text in ["TypeError", "Orphan text error", "A fatal error occurred"]), "Native UI rendering failed"
        if condition(frame):
            print(json.dumps({"screen": label, "found": True, "lines": frame.splitlines()}), flush=True)
            return
    print(json.dumps({"screen": label, "found": False, "lines": screen().splitlines()}), flush=True)
    raise AssertionError(f"{label} did not happen; child exit={process.poll()}")


def keys(value):
    for character in value:
        send(character.encode())
        end = min(deadline, time.monotonic() + 0.035)
        while time.monotonic() < end:
            pump(0.01)


try:
    check()
    master, slave = pty.openpty()
    os.set_blocking(master, False)
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))
    process = subprocess.Popen(command, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
    os.close(slave)
    slave = None
    wait("reopened completed conversation", lambda frame: all(text in frame for text in ["Root fixture finished", "NurelCode", "TEAM"]), 45)
    keys("REOPEN-DRAFT-ONLY")
    wait("typing reaches the reopened prompt", lambda frame: "REOPEN-DRAFT-ONLY" in frame, 5)
    send(b"\x10")
    wait("the command palette opens", lambda frame: "Commands" in frame, 5)
    send(b"\x1b")
    wait("Esc restores the draft", lambda frame: "Commands" not in frame and "REOPEN-DRAFT-ONLY" in frame, 5)
    keys("-AFTER-ESC")
    wait("the reopened prompt retains the keys", lambda frame: "REOPEN-DRAFT-ONLY-AFTER-ESC" in frame, 5)
    marker = json.loads((root / "stream-restart-marker.json").read_text())
    (root / "ui-result.json").write_text(json.dumps({"sessionID": marker["sessionID"], "reopened": True, "typed": True, "palette": True, "escFocus": True}))
    # Discard only this driver's unsent draft, then use the runtime's normal exit.
    send(b"\x15")
    keys("/exit")
    send(b"\r")
    end = min(deadline, time.monotonic() + 10)
    while process.poll() is None and time.monotonic() < end:
        pump(0.03, strict=False)
    assert process.poll() == 0, "The reopened UI did not exit cleanly"
except BaseException as error:
    state["error"] = f"{type(error).__name__}: {error}"
    raise
finally:
    try:
        if process is not None:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGKILL)
            try:
                process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                state["cleanupError"] = "The owned UI did not reap after SIGKILL"
    finally:
        try:
            if master is not None:
                end = time.monotonic() + 0.5
                while time.monotonic() < end and pump(0.01, strict=False):
                    pass
        finally:
            (root / "terminal.bin").write_bytes(output)
            (root / "terminal-exit.json").write_text(json.dumps({"exit": process.returncode if process else None, "pid": process.pid if process else None, **state}))
            for descriptor in [master, slave]:
                if descriptor is not None:
                    os.close(descriptor)
