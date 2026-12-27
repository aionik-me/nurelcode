"""Use the production terminal probe with the bridge fixture's 80 s budget."""
import runpy
import sys
from pathlib import Path

driver = Path(__file__).resolve().parents[2] / "src/runtime-probe/terminal.py"
options = sys.argv[1:]
sys.argv = [str(driver), "150", "45", "0.3", *([] if "--timeout" in options[:options.index("--")] else ["--timeout", "80"]), *options]
runpy.run_path(str(driver), run_name="__main__")
