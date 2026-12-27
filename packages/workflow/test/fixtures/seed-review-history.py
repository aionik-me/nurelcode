"""Seed only the isolated runtime fixture database while its process is stopped."""
import json
import sqlite3
import sys

db = sqlite3.connect(sys.argv[1])
session = sys.argv[2]
rows = db.execute("SELECT time_created, data FROM message WHERE session_id=? ORDER BY time_created DESC", (session,)).fetchall()
stamp = rows[0][0] + 1
template = next(json.loads(row[1]) for row in rows if json.loads(row[1])["role"] == "assistant")
template.pop("error", None)
template["finish"] = "stop"
template["time"] = {"created": stamp, "completed": stamp}
for index in range(2000):
    suffix = f"{stamp * 4096 + index:012x}"[-12:] + f"{index:014d}"
    message = "msg_" + suffix
    part = "prt_" + suffix
    db.execute("INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES (?,?,?,?,?)", (message, session, stamp, stamp, json.dumps(template)))
    db.execute("INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) VALUES (?,?,?,?,?,?)", (part, message, session, stamp, stamp, json.dumps({"type": "text", "text": f"Routine project progress {index}."})))
db.commit()
db.close()
