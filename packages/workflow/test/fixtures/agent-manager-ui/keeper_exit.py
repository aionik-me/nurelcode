"""Exit the owned attached UI while continuing to drain and answer its terminal."""
import errno
import os
import time


def quit_ui(process, master, pump):
    started = time.monotonic()
    os.write(master, b"\x03")
    second = False
    closed = False
    while process.poll() is None and time.monotonic() - started < 20:
        if not closed:
            try:
                pump(0.05)
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                closed = True
        if closed:
            time.sleep(0.01)
        if not second and not closed and process.poll() is None and time.monotonic() - started >= 0.5:
            os.write(master, b"\x03")
            second = True
    if process.poll() is None:
        raise AssertionError("The attached UI did not exit within 20 seconds while its PTY was drained and terminal queries answered")
    return {"exit": process.wait(timeout=1), "seconds": time.monotonic() - started, "secondCtrlC": second, "drained": True}
