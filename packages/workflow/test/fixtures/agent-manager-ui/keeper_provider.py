"""Canned loopback inference; never implements a task, keeper, presence or UI action."""
import http.server
import json
import re
import threading
import time
import uuid


def start_provider(root):
    lock = threading.Lock()
    entered = {name: threading.Event() for name in ["idle", "typing", "unattached"]}
    closing = threading.Event()
    state = {"case": None, "taskID": None}

    def record(event):
        with lock, (root / "trace.jsonl").open("a") as trace:
            trace.write(json.dumps({"at": int(time.time() * 1000), **event}) + "\n")

    def call(name, args):
        return {"tool_calls": [{"index": 0, "id": "keeper_" + uuid.uuid4().hex, "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}]}

    class Provider(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args):
            pass

        def do_GET(self):
            data = [{"id": index, "is_processing": False} for index in range(3)] if self.path == "/slots" else {"status": "ok"} if self.path == "/health" \
                else {"object": "list", "data": [{"id": name, "object": "model"} for name in ["keeper-main", "keeper-coder"]]}
            body = json.dumps(data).encode()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            try:
                assert self.path == "/v1/chat/completions", self.path
                body = json.loads(self.rfile.read(int(self.headers["content-length"])))
                last = next((index for index in range(len(body["messages"]) - 1, -1, -1) if body["messages"][index]["role"] == "user"), -1)
                user = json.dumps(body["messages"][last].get("content")) if last >= 0 else ""
                results = [message for message in body["messages"][last + 1:] if message["role"] == "tool"]
                if body["model"] == "keeper-coder":
                    mode = re.search(r"KEEPER-CODER-(idle|typing|unattached)", user).group(1)
                    record({"event": "coder-entered", "case": mode})
                    entered[mode].set()
                    self.send_response(200)
                    self.send_header("content-type", "text/event-stream")
                    self.send_header("connection", "close")
                    self.end_headers()
                    self.wfile.write(b'data: {"id":"keeper-coder","choices":[{"index":0,"delta":{"content":"Waiting for the owned stop."},"finish_reason":null}]}\n\n')
                    self.wfile.flush()
                    # The real workflow_task_stop must cancel this actual HTTP stream.
                    until = time.monotonic() + 90
                    try:
                        while not closing.wait(0.25) and time.monotonic() < until:
                            self.wfile.write(b": held coder\n\n")
                            self.wfile.flush()
                    except (BrokenPipeError, ConnectionResetError):
                        record({"event": "coder-transport-closed", "case": mode})
                    self.close_connection = True
                    return
                assert body["model"] == "keeper-main", body["model"]
                marker = re.search(r"KEEPER-START (idle|typing|unattached)", user)
                wake = "[Team] Goal G1 is open and nothing is running" in user
                if marker:
                    mode = marker.group(1)
                    state["case"] = mode
                    if not results and mode != "idle":
                        # Reuse the same stopped last coder: creating idle tasks for
                        # each view would change the capacity and progress breaker.
                        assert state["taskID"], "Run the attached idle case first"
                        record({"event": "last-coder-stopped", "case": mode, "taskID": state["taskID"]})
                        delta = {"content": "KEEPER-" + mode.upper() + "-STOPPED"}
                    elif not results:
                        delta = call("workflow_task_start", {"agent": "fixture-coder", "title": "KEEPER-" + mode,
                            "prompt": "KEEPER-CODER-" + mode + ": wait for the coordinator to stop this last coder.", "paths": ["live-window.txt"], "serves": "C1"})
                    elif len(results) == 1:
                        task = re.search(r"task-[a-f0-9]{32}", json.dumps(results[0])).group(0)
                        state["taskID"] = task
                        assert entered[mode].wait(20), "The actual coder never reached its provider"
                        delta = call("workflow_task_stop", {"task_id": task, "reason": "Owned keeper presence fixture"})
                    else:
                        assert len(results) == 2, results
                        record({"event": "last-coder-stopped", "case": mode})
                        delta = {"content": "KEEPER-" + mode.upper() + "-STOPPED"}
                elif wake:
                    mode = state["case"]
                    assert mode in entered
                    if not results:
                        # Preserve the actual synthetic input, never echo it as assistant text.
                        record({"event": "keeper-wake", "case": mode, "text": body["messages"][last]["content"]})
                        delta = call("workflow_goal_record", {"type": "checkpoint", "summary": "C1 is still unmet in the owned fixture",
                            "blockers": "KEEPER-" + mode.upper() + "-BLOCKER: choose the next requirement", "next": "Reply in main to continue"})
                    else:
                        assert len(results) == 1, results
                        delta = {"content": "KEEPER-" + mode.upper() + "-REPLIED"}
                elif "KEEPER-DRAFT typing" in user:
                    record({"event": "draft-sent", "case": "typing", "attached": user.count("[Attached image")})
                    delta = {"content": "KEEPER-TYPING-DRAFT-SENT"}
                else:
                    delta = {"content": "PTY-STRESS-MARKER KEEPER-SEED"}
                record({"event": "request", "case": state["case"], "tools": len(body.get("tools", [])), "toolResults": len(results)})
                chunk = {"id": "keeper-fixture", "choices": [{"index": 0, "delta": delta, "finish_reason": "tool_calls" if "tool_calls" in delta else "stop"}],
                    "usage": {"prompt_tokens": 100, "completion_tokens": 10, "total_tokens": 110}}
                data = ("data: " + json.dumps(chunk) + "\n\ndata: [DONE]\n\n").encode()
                self.send_response(200)
                self.send_header("content-type", "text/event-stream")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError):
                self.close_connection = True
            except Exception as error:
                record({"event": "provider-error", "error": repr(error)})
                self.close_connection = True
                self.send_error(500, "Owned keeper fixture failed")

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Provider)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, closing
