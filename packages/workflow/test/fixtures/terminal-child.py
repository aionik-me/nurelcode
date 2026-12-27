"""Owned terminal programs for cleanup tests; no runtime, network or user files."""
import json
import os
import subprocess
import sys
import time
import tty
from pathlib import Path

mode, filename, token = sys.argv[1:]
tty.setraw(0)
# The parent polls for this file and immediately parses it to verify ownership.
record = Path(filename + ".tmp")
record.write_text(json.dumps({"pid": os.getpid(), "token": token}))
record.replace(filename)

if mode == "leak":
    # Exit successfully while one bounded child stays in the PTY's group. The
    # helper must expose it before its usual final kill removes the evidence.
    subprocess.Popen([sys.executable, "-I", "-c", "import json,os,signal,time; from pathlib import Path; "
                      "signal.signal(signal.SIGHUP, signal.SIG_IGN); "
                      f"Path({(filename + '.descendant')!r}).write_text(json.dumps({{'pid': os.getpid(), 'token': {token!r}}})); "
                      "time.sleep(5)"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    until = time.monotonic() + 2
    while not Path(filename + ".descendant").exists() and time.monotonic() < until:
        time.sleep(.01)
    os.write(1, b"TERMINAL CHILD READY\n")
    sys.exit(0)

if mode == "early-exit":
    os.write(1, b"TERMINAL CHILD READY\n")
    sys.exit(0)

if mode in ["ready", "courtesy"]:
    os.write(1, b"\x1b[6n\x1b[c\x1b[?u")
    received = bytearray()
    while b"\x1b[?0u" not in received:
        received.extend(os.read(0, 1024))
    os.write(1, b"TERMINAL CHILD READY\n")
    if mode == "courtesy":
        while b"\x1b" not in os.read(0, 1024):
            pass
        Path(filename + ".courtesy").write_text(token)
        while True:
            time.sleep(1000)
    while b"\x03" not in os.read(0, 1024):
        pass
    sys.exit(0)

if mode == "overflow":
    for _ in range(65):
        os.write(1, b"X" * 65536)
    while True:
        os.write(1, b"X" * 65536)
        time.sleep(.05)

if mode == "input":
    while True:
        os.write(1, b"\x1b[6n\x1b[c\x1b[?u")
        time.sleep(.001)

while True:
    time.sleep(1000)
