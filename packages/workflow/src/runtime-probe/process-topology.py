"""Read-only process-group evidence taken before a PTY helper cleans up."""
import os
import subprocess


def group_snapshot(group):
    try:
        result = subprocess.run(
            ["ps", "-A", "-o", "pid=,pgid=,stat=,lstart="],
            env={**os.environ, "LC_ALL": "C", "TZ": "UTC0"},
            capture_output=True, text=True, check=True, timeout=0.75,
        )
        rows = []
        for line in result.stdout.splitlines():
            fields = line.split(maxsplit=3)
            if len(fields) != 4 or not fields[0].isdigit() or not fields[1].isdigit():
                raise ValueError("Unreadable process-group metadata")
            if int(fields[1]) == group and not fields[2].startswith("Z"):
                rows.append({"pid": int(fields[0]), "state": fields[2], "started": fields[3]})
        if not result.stdout.strip():
            raise ValueError("Empty process-group metadata")
        return {"group": group, "beforeCleanup": rows, "error": None}
    except Exception as error:
        return {"group": group, "beforeCleanup": [], "error": str(error)[:300]}
