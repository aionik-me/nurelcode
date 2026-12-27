"""A small owned VT100 stream whose off-screen erase must stay viewport-sized."""
import json
import os
import sys
import time
import tty
from pathlib import Path

filename, token = sys.argv[1:]
tty.setraw(0)
Path(filename).write_text(json.dumps({"pid": os.getpid(), "token": token}))
# 100,000 columns exposes an oversized row without a large allocation experiment.
os.write(1, ("\x1b[2J\x1b[1;1HPROBE-SLOT-homeLogo"
             "\x1b[2;1HPROBE-SLOT-homeBottom\x1b[3;1HPROBE-SLOT-homeFooter"
             "\x1b[4;1Habcd\x1b[4;100000H\x1b[1K"
             "\x1b[5;1Hkeep\x1b[5;100000H\x1b[0K"
             "\x1b[6;1Hclear\x1b[6;100000H\x1b[2K"
             "\x1b[7;1Hleft\x1b[7;1H\x1b[10D\x1b[1K").encode())
while b"/" not in os.read(0, 1024):
    pass
Path(filename + ".screen").write_text(token)
while True:
    time.sleep(1000)
