"""Run a program in an owned PTY and preserve its output and JSON exit status.
Usage: terminal.py COLUMNS ROWS SETTLE_SECONDS [--until TEXT] [--timeout SECONDS] [--topology] -- COMMAND [ARGS...]

The default observation budget preserves the probe's 90 s readiness and 30 s
settling windows. Cleanup takes at most another 18 s, below the 150 s caller.
Cancellation and failed observations skip courtesy keys and reap immediately.
All PTY writes are nonblocking, capture is capped, and final draining is bounded.
"""
import argparse
import contextlib
import fcntl
import json
import math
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

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("columns", type=int)
parser.add_argument("rows", type=int)
parser.add_argument("settle", type=float)
parser.add_argument("--until")
parser.add_argument("--timeout", type=float, default=120)
parser.add_argument("--topology", action="store_true")
separator = sys.argv.index("--") if "--" in sys.argv else len(sys.argv)
args = parser.parse_args(sys.argv[1:separator])
command = sys.argv[separator + 1:]
group_snapshot = runpy.run_path(os.path.join(os.path.dirname(__file__), "process-topology.py"))["group_snapshot"] if args.topology else None
if not command or not 0 < args.columns < 65536 or not 0 < args.rows < 65536 or not math.isfinite(args.settle) or args.settle < 0 or not math.isfinite(args.timeout) or args.timeout <= 0:
    parser.error("needs a command, positive dimensions/deadline and nonnegative settling seconds")
marker = args.until.encode() if args.until else None
output = bytearray()
state = {"signal": None, "overflow": False, "errors": [], "error": None, "timedOut": False}
queries = bytearray()
master, slave, process = None, None, None


def interrupted(number, _frame):
    # Recording instead of raising also covers child startup and courtesy waits.
    state["signal"] = number


signal.signal(signal.SIGTERM, interrupted)
signal.signal(signal.SIGINT, interrupted)


def send(value, strict=True):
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


def pump(timeout=0.05, strict=True):
    try:
        if not select.select([master], [], [], timeout)[0]:
            return False
        data = os.read(master, 65536)
    except OSError:
        return False
    remaining = 4 * 1024 * 1024 - len(output)
    output.extend(data[:remaining])
    state["overflow"] |= len(data) > remaining
    if state["overflow"]:
        state["error"] = state["error"] or "Terminal output exceeded the 4 MiB capture limit"
        if strict:
            raise RuntimeError(state["error"])
    # Queries may cross read boundaries. Never repeat a reply for a complete query
    # retained in the short tail from the preceding read.
    before = len(queries)
    queries.extend(data)
    for query in re.finditer(rb"\x1b\[(?:6n|\??c|>c|\?u)", queries):
        if query.end() <= before:
            continue
        send(b"\x1b[1;1R" if query[0] == b"\x1b[6n" else b"\x1b[?0u" if query[0] == b"\x1b[?u" else b"\x1b[>0;0;0c" if query[0] == b"\x1b[>c" else b"\x1b[?1;2c", strict)
    del queries[:-3]
    return bool(data)


def matched():
    return marker is None or marker in re.sub(rb"\x1b\[[0-?]*[ -/]*[@-~]", b"", output)


def wait(seconds):
    end = time.monotonic() + seconds
    while process.poll() is None and not state["signal"] and not state["error"] and time.monotonic() < end:
        pump(strict=False)


try:
    master, slave = pty.openpty()
    os.set_blocking(master, False)
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", args.rows, args.columns, 0, 0))
    if not state["signal"]:
        process = subprocess.Popen(command, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
    os.close(slave)
    slave = None
    started = time.monotonic()
    deadline = started + args.timeout
    ready = min(deadline, started + 90)
    while process and process.poll() is None and not state["signal"] and not matched() and time.monotonic() < ready:
        pump()
    if process and process.poll() is None and not state["signal"] and not matched():
        state["timedOut"] = True
        state["error"] = "Timed out waiting for the expected terminal text"
    quiet = time.monotonic()
    settling = min(deadline, quiet + 30)
    while process and process.poll() is None and not state["signal"] and not state["error"] and time.monotonic() < settling and time.monotonic() - quiet < args.settle:
        if pump():
            quiet = time.monotonic()
except Exception as error:
    state["error"] = state["error"] or str(error)
finally:
    try:
        if process and not state["signal"] and not state["error"]:
            for key in [b"\x1b", b"\x03", b"\x03"]:
                if process.poll() is not None or state["signal"] or state["error"]:
                    break
                if not send(key, strict=False):
                    break
                wait(1.5)
            wait(10)
    finally:
        # A signal during courtesy waits skips them. Reaping still runs after any
        # failed capture/write, and cancellation cleanup stays below the 5 s grace.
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
                while master is not None and time.monotonic() < end and pump(strict=False):
                    pass
            finally:
                for descriptor in [master, slave]:
                    if descriptor is not None:
                        with contextlib.suppress(OSError):
                            os.close(descriptor)
                status = {"exit": process.returncode if process else None, "pid": process.pid if process else None,
                          "forced": forced, "matched": matched(), **state,
                          **({"topology": topology} if args.topology else {})}
                if not status["matched"] and not status["error"] and not status["signal"]:
                    status["error"] = "The expected terminal text did not appear"
                sys.stdout.buffer.write(bytes(output))
                sys.stderr.write(json.dumps(status) + "\n")

sys.exit(128 + state["signal"] if state["signal"] else 1 if status["error"] or status["exit"] != 0 else 0)
