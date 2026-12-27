import os
import pty
import subprocess
import tempfile
import select
import time
import fcntl
import termios
import struct
import json
import signal
import sqlite3
import resource
import sys
import hashlib
from pathlib import Path
NODE = sys.argv[1]
EXE = sys.argv[2]
active = None

def stop(signal_number, _frame):
    if active is not None and active.poll() is None:
        os.killpg(active.pid, signal.SIGKILL)
    raise SystemExit(128 + signal_number)
signal.signal(signal.SIGINT, stop)
signal.signal(signal.SIGTERM, stop)

def owned(args, timeout, cwd=None, env=None):
    global active
    # No input: the runtime's headless run reads a piped standard input to its end before it starts, and
    # one inherited from whatever ran this check (a pipe nobody closes) kept the seed run waiting for good.
    proc = subprocess.Popen(args, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True)
    active = proc
    try:
        out, err = proc.communicate(timeout=timeout)
        assert proc.returncode == 0, err[-1000:]
        return out
    finally:
        if proc.poll() is None:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.communicate(timeout=3)
        active = None
version = owned([EXE, '--version'], 5).strip()
assert version in ['1.4.3', '1.19.4'], f'Expected runtime 1.19.4 (pinned) or 1.4.3, got {version}'
root = Path(tempfile.mkdtemp(prefix='nurel-tui-stress-')).resolve()
os.chmod(root, 0o700)
print('Evidence: ' + str(root), flush=True)
# The setup is told the runtime and its version, so it readies the runtime's folders with that runtime's
# plugin packages: without them every start here installed them from the network first, in a minute or more.
owned([NODE, str(Path(__file__).with_name('setup.js')), str(root), EXE, version], 30)
env = json.loads((root / 'environment.json').read_text())
(root / 'environment.json').unlink()
seed = owned([EXE, 'run', '--format', 'json', '--agent', 'nurel', 'Seed isolated TUI fixture'], 60, cwd=root / 'project', env=env)
sid = next((json.loads(line)['sessionID'] for line in seed.splitlines() if line.startswith('{') and json.loads(line).get('sessionID')))
# The runtime's session database is NurelCode's own (runtimeDatabase in src/engine/index.js).
db = root / 'data/nurelcode/runtime/opencode.db'
connection = sqlite3.connect(db)
seed_message = connection.execute("SELECT data FROM message WHERE session_id=? AND json_extract(data,'$.role')='assistant' LIMIT 1", (sid,)).fetchone()
assert seed_message
assistant = json.loads(seed_message[0])
connection.close()
results = []

def seed_case(name, turns, reason_size, tool_size):
    connection = sqlite3.connect(db)
    connection.execute('DELETE FROM part WHERE session_id=?', (sid,))
    connection.execute('DELETE FROM message WHERE session_id=?', (sid,))
    start = 1791560000000
    for index in range(turns):
        stamp = start + index * 100
        mid = f'msg_{index:012x}'
        info = {**assistant, 'sessionID': sid, 'parentID': 'msg_seed', 'time': {'created': stamp, 'completed': stamp + 50}, 'tokens': {'input': 1000, 'output': 100, 'reasoning': 50, 'cache': {'read': 0, 'write': 0}}, 'finish': 'stop'}
        info.pop('id', None)
        parts = [{'type': 'reasoning', 'text': ('Thought line about verified evidence.\n' * (reason_size // 37 + 1))[:reason_size], 'time': {'start': stamp, 'end': stamp + 1}}, {'type': 'tool', 'tool': 'bash', 'callID': f'call_{index}', 'state': {'status': 'completed', 'input': {'command': 'fixture-only'}, 'output': ('Fixture output line\n' * (tool_size // 20 + 1))[:tool_size], 'title': 'Fixture command', 'metadata': {}, 'time': {'start': stamp, 'end': stamp + 1}}}, {'type': 'text', 'text': f'PTY-STRESS-MARKER {index}'}]
        if turns > 100 and index == turns - 30:
            info = {'role': 'user', 'sessionID': sid, 'time': {'created': stamp}, 'agent': 'nurel', 'model': {'providerID': 'lan', 'modelID': 'glm'}}
            parts = [{'type': 'compaction', 'auto': True}, {'type': 'text', 'text': 'Compact earlier work.'}]
        if turns > 100 and index == turns - 29:
            info.update({'summary': True, 'parentID': f'msg_{index - 1:012x}'})
            parts = [{'type': 'text', 'text': 'Synthetic handoff. The fixture evidence is unchanged; continue the requested task.'}]
        if name.startswith('team-') and index == turns - 1:
            parts.append({'type': 'tool', 'tool': 'workflow_task_start', 'callID': 'fixture_team', 'state': {'status': 'completed', 'input': {'agent': 'backend'}, 'output': json.dumps({'id': team_state['taskID']}), 'title': 'Start coding task', 'metadata': {}, 'time': {'start': stamp, 'end': stamp + 1}}})
        connection.execute('INSERT INTO message(id,session_id,time_created,time_updated,data) VALUES(?,?,?,?,?)', (mid, sid, stamp, stamp, json.dumps(info)))
        for n, part in enumerate(parts):
            part.update({'sessionID': sid, 'messageID': mid})
            pid = f'prt_{index:012x}_{n}'
            connection.execute('INSERT INTO part(id,message_id,session_id,time_created,time_updated,data) VALUES(?,?,?,?,?,?)', (pid, mid, sid, stamp, stamp, json.dumps(part)))
    connection.execute('UPDATE session SET title=? WHERE id=?', (f'TUI stress {name}', sid))
    connection.commit()
    connection.close()
    kv = root / 'state/nurelcode/runtime/opencode/kv.json'
    kv.parent.mkdir(parents=True, exist_ok=True)
    state = json.loads(kv.read_text()) if kv.exists() else {}
    state.update({'thinking_visibility': True, 'thinking_mode': 'full'})
    kv.write_text(json.dumps(state))

def transcript_digests():
    connection = sqlite3.connect(db)
    result = {f'{table}:{row[0]}': hashlib.sha256(row[1].encode()).hexdigest() for table in ['message', 'part'] for row in connection.execute(f'SELECT id,data FROM {table} WHERE session_id=?', (sid,))}
    connection.close()
    return result

def run_case(name):
    global active
    original = transcript_digests()
    keys_file = root / 'keys.jsonl'
    key_start = len(keys_file.read_text().splitlines()) if keys_file.exists() else 0
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 35, 130, 0, 0))
    before = resource.getrusage(resource.RUSAGE_CHILDREN)
    start = time.monotonic()
    proc = subprocess.Popen([EXE, '-s', sid, '--agent', 'nurel'], cwd=root / 'project', env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
    active = proc
    os.close(slave)
    output = bytearray()
    total = 0
    first = None
    shutdown = 'ctrl-c'
    resize_count = 0
    typed = 0
    stream_start = None
    interrupts = 0
    workflow_start = None
    workflow_typed = 0
    team_running = None
    team_running_at = None
    workflow_visible_at = None
    command = b'Stream fixture review\r' if name == 'interrupted-stream' else b'Exercise live window\r' if name == 'live-window' else b'\x1b[17~' if name == 'team-tasks' else b'/workflow\r'
    trace_start = len((root / 'trace.jsonl').read_text().splitlines())
    try:
        # Launch readiness and post-readiness interaction have separate bounded windows so a slower
        # cold start cannot consume the 2.2 s pre-typing delay before the first command byte is sent.
        # live-window: its 121 requests over a 1,200-turn history took 36 to 41 s on the release
        # machine at a load of 10 to 20 (released and candidate code alike, 2026-12-09), so 45 s
        # failed one run in three; on a 2013 Xeon E5-1650 v2 at a load of 10 to 15 it reached 72 and
        # 83 of them in 75 s (2026-12-10), about 110 s for the turn. 180 s keeps the case about a turn
        # that finishes, not about the machine or its load; the case ends when the turn does.
        launch_limit = 30
        interact_limit = 180 if name == 'live-window' else 20 if name == 'interrupted-stream' else 14
        while proc.poll() is None:
            elapsed = time.monotonic() - start
            if first is None:
                if elapsed >= launch_limit:
                    break
            elif elapsed - first >= interact_limit:
                break
            ready_elapsed = elapsed - first if first is not None else -1
            if resize_count < 3 and ready_elapsed > 0.2 + 0.6 * resize_count:
                sizes = [(35, 130), (45, 160), (35, 140)] if name.startswith('team-') else [(24, 80), (50, 160), (35, 110)]
                rows, cols = sizes[resize_count]
                fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))
                os.killpg(proc.pid, signal.SIGWINCH)
                resize_count += 1
            if typed < len(command) and ready_elapsed > 2.2 + 0.08 * typed:
                if name == 'team-tasks':
                    os.write(master, command)
                    typed = len(command)
                else:
                    os.write(master, command[typed:typed + 1])
                    typed += 1
            trace = [json.loads(line) for line in (root / 'trace.jsonl').read_text().splitlines()[trace_start:]]
            if name.startswith('team-'):
                # A running coder's card says thinking while its turn runs (running in older wording).
                if team_running is None and (b'running' in output or b'thinking' in output) and b'TEAM-TASK' in output:
                    team_running = time.monotonic() - start
                    team_running_at = time.time() * 1000
                if name == 'team-tasks' and team_running is not None and workflow_start is None:
                    os.write(master, b'\x1b[19~') # Hold a real metadata lock while opening /workflow.
                    workflow_start = time.monotonic() + 0.2
                if workflow_start is not None and workflow_typed < len(b'/workflow\r') and time.monotonic() > workflow_start + 0.08 * workflow_typed:
                    os.write(master, b'/workflow\r'[workflow_typed:workflow_typed + 1])
                    workflow_typed += 1
                # The Workflow view's tabs, and its task pane showing the coder's task.
                if b'conversations' in output and b'in this stage' in output and team_running is not None:
                    if workflow_visible_at is None:
                        workflow_visible_at = time.time() * 1000
                    lock_events = [json.loads(line) for line in keys_file.read_text().splitlines()[key_start:]]
                    if name != 'team-tasks' or (any(item.get('event') == 'team-lock-released' for item in lock_events) and b'Unconfirmed: ' in output):
                        break
            if name in ['small', 'moderate-history', 'huge-part'] and typed == len(command) and b'conversations' in output and ready_elapsed > 3.5:
                break
            if name == 'live-window':
                if workflow_start is None and any((item.get('event') == 'live-window-finished' for item in trace)):
                    workflow_start = time.monotonic() + 0.4
                if workflow_start is not None and workflow_typed < len(b'/workflow\r') and (time.monotonic() > workflow_start + 0.08 * workflow_typed):
                    os.write(master, b'/workflow\r'[workflow_typed:workflow_typed + 1])
                    workflow_typed += 1
                if workflow_typed == len(b'/workflow\r') and b'conversations' in output and (time.monotonic() > workflow_start + 1.5):
                    break
            if name == 'interrupted-stream':
                if workflow_typed == len(b'/workflow\r') and b'conversations' in output and time.monotonic() > workflow_start + 1.5:
                    break
                if stream_start is None and any((item.get('streaming') for item in trace)):
                    stream_start = time.monotonic()
                if stream_start is not None and interrupts < 2 and (time.monotonic() - stream_start > 0.5 + 0.3 * interrupts):
                    os.write(master, b'\x1b')
                    interrupts += 1
                    if interrupts == 1:
                        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', 28, 100, 0, 0))
                        os.killpg(proc.pid, signal.SIGWINCH)
                        resize_count += 1
                if workflow_start is None and any((item.get('event') == 'transport-aborted' for item in trace)):
                    workflow_start = time.monotonic() + 0.4
                if workflow_start is not None and workflow_typed < len(b'/workflow\r') and (time.monotonic() > workflow_start + 0.08 * workflow_typed):
                    os.write(master, b'/workflow\r'[workflow_typed:workflow_typed + 1])
                    workflow_typed += 1
            if select.select([master], [], [], 0.05)[0]:
                try:
                    data = os.read(master, 65536)
                except OSError:
                    break
                total += len(data)
                if len(output) < 8388608:
                    output.extend(data[:8388608 - len(output)])
                if first is None and b'PTY-STRESS-MARKER' in output:
                    first = time.monotonic() - start
                if b'\x1b[6n' in data:
                    os.write(master, b'\x1b[1;1R')
                if b'\x1b[c' in data or b'\x1b[>c' in data:
                    os.write(master, b'\x1b[?1;2c\x1b[>0;0;0c')
                if b'\x1b[?u' in data:
                    os.write(master, b'\x1b[?0u')
        alive = proc.poll() is None
        if alive:
            os.write(master, b'\x1b')
            time.sleep(0.1)
            os.write(master, b'\x03')
            time.sleep(0.5)
            os.write(master, b'\x03')
        # An exit with a coder at work stops its turn and settles its records first: about 4 s here, where
        # every other case leaves in a tenth of a second.
        stop = time.monotonic() + 15
        while time.monotonic() < stop and proc.poll() is None:
            if select.select([master], [], [], 0.05)[0]:
                try:
                    data = os.read(master, 65536)
                except OSError:
                    break
                total += len(data)
                if len(output) < 8388608:
                    output.extend(data[:8388608 - len(output)])
        # A read that fails is the UI closing its terminal, which on Linux comes before its process has
        # gone: it is still leaving by Ctrl+C, and has the rest of the window to do so.
        while time.monotonic() < stop and proc.poll() is None:
            time.sleep(0.05)
        if proc.poll() is None:
            shutdown = 'sigterm'
            os.killpg(proc.pid, signal.SIGTERM)
            stop = time.monotonic() + 2
            while time.monotonic() < stop and proc.poll() is None:
                if select.select([master], [], [], 0.05)[0]:
                    try:
                        data = os.read(master, 65536)
                    except OSError:
                        break
                    total += len(data)
                    if len(output) < 8388608:
                        output.extend(data[:8388608 - len(output)])
    finally:
        if proc.poll() is None:
            shutdown = 'sigkill'
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait(timeout=3)
        os.close(master)
        active = None
        (root / f'{name}.ansi').write_bytes(output)
    after = resource.getrusage(resource.RUSAGE_CHILDREN)
    connection = sqlite3.connect(db)
    last = connection.execute('SELECT data FROM message WHERE session_id=? ORDER BY id DESC LIMIT 1', (sid,)).fetchone()
    connection.close()
    error = json.loads(last[0]).get('error', {}).get('name') if last else None
    trace = [json.loads(line) for line in (root / 'trace.jsonl').read_text().splitlines()[trace_start:]]
    current = transcript_digests()
    keys = [json.loads(line) for line in keys_file.read_text().splitlines()[key_start:]]
    if name.startswith('team-'):
        assert team_running is not None, 'saved task never rendered as running'
        assert b'in this stage' in output and b'nurel-' in output and b' requests ' in output, 'task details not rendered'
        assert b'Backend' not in output, 'coder appeared as an ordinary read-only specialist'
        assert not any(item.get('event') == 'team-error' for item in keys), keys
        if name == 'team-tasks':
            assert b'queued' in output, 'initial durable queued state never rendered'
            assert any(item.get('event') == 'team-mutated' for item in keys), keys
            child_event = next((item for item in keys if item.get('event') == 'child-updated' and item.get('title') == 'TEAM-EVENT-MARKER'), None)
            assert child_event is not None, keys
            assert child_event['sessionID'] != sid and child_event['parentID'] == sid and child_event['directory'] == team_state['worktree'], child_event
            event_at = next(item['at'] for item in keys if item.get('event') == 'team-mutated')
            assert 0 <= team_running_at - event_at < 1000, 'visible child task did not refresh within one second of the durable mutation'
            held = next(item['at'] for item in keys if item.get('event') == 'team-lock-held')
            released = next(item['at'] for item in keys if item.get('event') == 'team-lock-released')
            assert held <= workflow_visible_at < released, 'workflow waited for the metadata lock instead of rendering its saved snapshot'
            assert b'Unconfirmed: ' in output and b'ui-damaged.json' in output, 'open workflow did not update with isolated damaged-record evidence'
            assert (root / 'project/.nurel/team/tasks/ui-damaged.json').read_text() == '{broken', 'view rebuilt damaged state'
        print(json.dumps({'case': name, 'runningSeconds': team_running, 'metadataToVisibleMs': team_running_at - event_at if name == 'team-tasks' else None, 'hostUpdateEvents': sum(item.get('event') == 'host-session-updated' for item in keys), 'coderOrdinaryRowAbsent': True, 'branchAndCandidateRendered': True}), flush=True)
    # The pinned runtime keeps collapsed thinking as thinking_mode "hide" (src/engine/v1/tui.js), and the
    # guard's toast says the thinking is collapsed while that session is on screen (src/tui-app.jsx).
    preferences = json.loads((root / 'state/nurelcode/runtime/opencode/kv.json').read_text())
    return {'case': name, 'thinkingHidden': preferences.get('thinking_mode') == 'hide', 'compatThinkingMode': preferences.get('thinking_mode'), 'visibleSavedReasoning': b'Thought line' in output, 'guardToast': b'Large saved thinking collapsed' in output, 'chatRequests': sum(bool(item.get('tools')) for item in trace), 'shutdown': shutdown, 'captureTruncated': total > 8388608, 'originalTranscriptPreserved': all((current.get(key) == value for key, value in original.items())), 'maxLoadedMessages': max((item.get('loadedMessages', 0) for item in keys)), 'storedMessages': len([key for key in current if key.startswith('message:')]), 'aliveAtProbeEnd': alive, 'storedLastError': error, 'transportAborted': any((item.get('event') == 'transport-aborted' for item in trace)), 'visibleStreamChunk': b'STREAM-STRESS-CHUNK' in output, 'exit': proc.returncode, 'firstMarkerSeconds': first, 'bytes': total, 'workflowDialogRendered': b'conversations' in output, 'resizeCount': resize_count, 'panic': b'panic' in output.lower(), 'cpuSeconds': round(after.ru_utime + after.ru_stime - before.ru_utime - before.ru_stime, 3), 'maxChildRSS': after.ru_maxrss}
for name, turns, reason_size, tool_size in [('small', 20, 512, 1024), ('moderate-history', 1200, 8192, 32768), ('huge-part', 20, 524288, 2097152), ('interrupted-stream', 1200, 8192, 32768), ('live-window', 1200, 8192, 32768), ('team-tasks', 20, 512, 1024), ('team-restart', 20, 512, 1024)]:
    if os.environ.get('NUREL_STRESS_CASE') and os.environ['NUREL_STRESS_CASE'] != name and not (os.environ['NUREL_STRESS_CASE'] == 'team-tasks' and name == 'team-restart'):
        continue
    # Only the team cases use this task. During a long live-window run the intentionally
    # unreachable fixture server would otherwise trigger the team's automatic outage pause.
    if name == 'team-tasks':
        owned([NODE, str(Path(__file__).with_name('team.js')), str(root), sid], 15)
        team_state = json.loads((root / 'team.json').read_text())
    seed_case(name, turns, reason_size, tool_size)
    result = run_case(name)
    results.append(result)
    print(json.dumps(result), flush=True)
    assert result['aliveAtProbeEnd'] and result['exit'] == 0 and (result['firstMarkerSeconds'] is not None) and result['workflowDialogRendered'] and (not result['panic']) and result['originalTranscriptPreserved'] and (result['shutdown'] == 'ctrl-c') and (not result['captureTruncated']), result
    assert result['maxLoadedMessages'] <= 100, result
    if name in ['small', 'moderate-history', 'huge-part', 'team-tasks', 'team-restart']:
        assert result['chatRequests'] == 0, result
    if name == 'huge-part':
        assert result['thinkingHidden'] and result['guardToast'] and not result['visibleSavedReasoning'], result
    if name == 'live-window':
        assert result['maxLoadedMessages'] == 100 and result['storedMessages'] >= 1322 and result['chatRequests'] == 121, result
    if name == 'interrupted-stream':
        assert result['transportAborted'] and result['visibleStreamChunk'] and (result['storedLastError'] == 'MessageAbortedError'), result
summary = {'directory': str(root), 'session': sid, 'results': results, 'thinkingKV': json.loads((root / 'state/nurelcode/runtime/opencode/kv.json').read_text()), 'trace': (root / 'trace.jsonl').read_text().splitlines()}
(root / 'summary.json').write_text(json.dumps(summary, indent=2))
# Every assertion above passed: the evidence goes unless NUREL_KEEP_EVIDENCE=1 (a failing run keeps it).
if os.environ.get('NUREL_KEEP_EVIDENCE') != '1':
    import shutil
    shutil.rmtree(root, ignore_errors=True)
else:
    print('Evidence: ' + str(root), flush=True)
