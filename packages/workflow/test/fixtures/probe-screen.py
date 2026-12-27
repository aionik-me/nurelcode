"""Owned VT100 program for the production TUI probe's rendered-screen control."""
import json
import os
import select
import sys
import time
import tty
from pathlib import Path

mode, filename, token = sys.argv[1:]
tty.setraw(0)
# Publish only a complete record so the host can immediately verify ownership.
record = Path(filename + ".tmp")
record.write_text(json.dumps({"pid": os.getpid(), "token": token}))
record.replace(filename)
os.write(1, ("\x1b[2J\x1b[1;1HPROBE-SLOT-homeLogo"
             "\x1b[2;1HPROBE-SLOT-homeBottom\x1b[3;1HPROBE-SLOT-homeFooter"
             "\x1b[4;1HabcXYZ\x1b[3D123\x1b[5;1Hwide:界Z é"
             "\x1b[6;1H\x1b[3DabcXYZ\x1b[7;158Habcdef"
             "\x1b[8;1Habcdefghijkl\x1b[8;5H\x1b[0K").encode())
if mode == "channel-screen":
    # No chat key may be sent while the channel handshake is still pending.
    while not Path(filename + ".channel").exists():
        if select.select([0], [], [], 0.02)[0] and os.read(0, 1024):
            Path(filename + ".early").write_text(token)
    os.write(1, b"\x1b[9;1HPROBE-CHANNEL-DONE")
while b"/" not in os.read(0, 1024):
    pass
# The slash is emitted only after the helper found and captured the home screen.
Path(filename + ".screen").write_text(token)
while True:
    time.sleep(1000)
