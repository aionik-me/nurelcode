"""Drives Native /compact and /undo with NurelCode's real TUI plugin in a private PTY.
The terminal decoder follows src/runtime-probe/tui-terminal.py. Evidence is retained
in the runtime fixture; all model replies and session files belong to that fixture.
"""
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

root, refusal = Path(sys.argv[1]), sys.argv[2]
command = sys.argv[sys.argv.index("--") + 1:]
columns, rows = 150, 45
output = bytearray()
deadline = time.monotonic() + 90
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))
process = subprocess.Popen(command, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
os.close(slave)


def interrupted(number, _frame):
    raise SystemExit(128 + number)


signal.signal(signal.SIGINT, interrupted)
signal.signal(signal.SIGTERM, interrupted)


def pump(timeout=0.05):
    if not select.select([master], [], [], timeout)[0]:
        return False
    try:
        data = os.read(master, 65536)
    except OSError:
        return False
    output.extend(data)
    assert len(output) < 4 * 1024 * 1024, "Unexpectedly large private UI capture"
    if b"\x1b[6n" in data:
        os.write(master, b"\x1b[1;1R")
    if b"\x1b[c" in data or b"\x1b[>c" in data:
        os.write(master, b"\x1b[?1;2c\x1b[>0;0;0c")
    if b"\x1b[?u" in data:
        os.write(master, b"\x1b[?0u")
    return bool(data)


def screen():
    cells = [[" "] * columns for _ in range(rows)]
    row, column, saved = 0, 0, (0, 0)
    for token in re.findall(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b.|[^\x1b]", output.decode("utf8", errors="replace")):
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
                cells[row][max(0, start):max(0, end)] = [" "] * max(0, end - max(0, start))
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
    return ["".join(line) for line in cells]


def records(name):
    path = root / name
    if not path.exists():
        return []
    result = []
    for line in path.read_text().splitlines():
        try:
            result.append(json.loads(line))
        except json.JSONDecodeError:
            pass  # An observer may be appending the final line during this read.
    return result


def settle():
    quiet, end = time.monotonic(), min(deadline, time.monotonic() + 1)
    while process.poll() is None and time.monotonic() < end and time.monotonic() - quiet < 0.15:
        if pump(0.03): quiet = time.monotonic()


def wait(label, condition, seconds):
    end = min(deadline, time.monotonic() + seconds)
    while process.poll() is None and time.monotonic() < end:
        pump()
        assert not any(text in "\n".join(screen()) for text in ["TypeError", "Orphan text error", "A fatal error occurred"]), "Native UI rendering failed"
        if condition():
            snap(label)
            return
    snap(label, False)
    raise AssertionError(f"{label} did not happen; child exit={process.poll()}")


def snap(label, found=True):
    print(json.dumps({"screen": label, "found": found, "lines": screen()}), flush=True)


def keys(value):
    for character in value:
        os.write(master, character.encode())
        end = time.monotonic() + 0.035
        while time.monotonic() < end: pump(0.01)


def slash(value):
    keys(value)
    settle()
    os.write(master, b"\r")
    settle()


def generation():
    return [row for row in records("native-input.jsonl") if row.get("hook") == "generation"][-1]


def reverted(marker):
    return next((row["properties"]["info"] for row in records("session-events.jsonl")
                 if row.get("type") == "session.updated" and (row.get("properties", {}).get("info", {}).get("revert") or {}).get("messageID") == marker), None)


def recovered(marker):
    current = generation()
    return current["messageID"] != marker and any(
        row.get("type") == "message.updated" and row.get("properties", {}).get("info", {}).get("role") == "assistant"
        and row["properties"]["info"].get("agent") == "nurel" and row["properties"]["info"].get("parentID") == current["messageID"]
        and row["properties"]["info"].get("time", {}).get("completed") and not row["properties"]["info"].get("error")
        for row in records("session-events.jsonl"))


try:
    wait("original conversation", lambda: all(text in "\n".join(screen()) for text in ["UNDO ORIGINAL EVIDENCE.", "Review in progress; ready for compaction.", "NurelCode", "TEAM"]), 45)
    slash("/compact")
    error = "Private fixture summary refusal"
    wait("refused compaction", lambda: error in "\n".join(screen()), 20)
    failed = generation()
    slash("/undo")
    wait("actual undo reverted the failed marker", lambda: reverted(failed["messageID"]), 10)
    settle()
    keys("Continue from the original verified finding.")
    os.write(master, b"\r")
    wait("normal turn completed after undo", lambda: recovered(failed["messageID"]), 20)
    result = {"sessionID": failed["sessionID"], "failedMarkerID": failed["messageID"], "revertedID": reverted(failed["messageID"])["revert"]["messageID"], "recovered": True}
    (root / "ui-result.json").write_text(json.dumps(result, indent=2))
finally:
    for key in [b"\x1b", b"\x03", b"\x03", b"\x03"]:
        if process.poll() is None:
            os.write(master, key)
            end = time.monotonic() + 1.5
            while process.poll() is None and time.monotonic() < end: pump()
    end = time.monotonic() + 10
    while process.poll() is None and time.monotonic() < end: pump()
    if process.poll() is None:
        os.killpg(process.pid, signal.SIGKILL)
        process.wait(timeout=3)
    while pump(0.01): pass
    (root / "terminal.bin").write_bytes(output)
    (root / "terminal-exit.json").write_text(json.dumps({"exit": process.returncode}))
    os.close(master)
# A finished flow is not enough: the runtime it drove must also have quit cleanly when asked.
if process.returncode != 0:
    raise SystemExit(f"The runtime exited {process.returncode} instead of quitting cleanly")
