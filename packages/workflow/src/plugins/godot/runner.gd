extends SceneTree
# NurelCode's GDScript test runner. It lives outside the user's project, adds nothing to it, and runs
# headless:
#   godot --headless --path PROJECT --script /abs/runner.gd -- --dir res://test --out /abs/results.json [--filter NAME] [--timeout-ms 10000]
# It finds every test_*.gd and *_test.gd under --dir (recursively; a folder holding .gdignore is skipped), makes an
# instance of each (a Node is added under root so _ready runs, and freed after) and calls its test_*
# methods in source order, with before_all, before_each, after_each and after_all when the script has
# them. A test takes `t`, the assertions object below: t.ok(cond, msg), t.eq(a, b, msg),
# t.near(a, b, eps, msg) and t.fail(msg); the first failure is recorded with its line when the build
# keeps stacks. Async tests are awaited up to --timeout-ms each. A script error in a test makes it an
# error, and a script that fails to load or parse is one error entry. It writes
# { total, passed, failed, errors, tests: [{ script, name, status, message?, line?, ms }] } (failed
# counts fails and timeouts) and quits 0; the caller reads the JSON.
# GDScript cannot cancel a coroutine, so a test or hook that times out ends the run: nothing else may
# run beside it. The report then says incomplete: true and lists what did not run in notRun
# ([{ script, name, reason }]); a run cut by the discovery, script or test limit also says so in
# truncated ({ maxFound?, maxScripts?, maxTests?, scriptsNotRun, testsNotRun, notRunUnlisted? }).
# Each script it loads and each test it starts is marked on stderr (NURELCODE_AT loading PATH,
# NURELCODE_AT running PATH NAME), so when Godot ends abnormally the last mark says what it was last
# running: that test, its before_each or after_each, or the cleanup after it.

# The user's project may raise GDScript warnings to errors, and its settings apply to this script too.
@warning_ignore_start("untyped_declaration", "inferred_declaration", "unsafe_property_access", "unsafe_method_access", "unsafe_cast", "unsafe_call_argument", "return_value_discarded", "unused_variable", "unused_parameter", "shadowed_variable", "shadowed_variable_base_class", "shadowed_global_identifier", "integer_division", "narrowing_conversion", "redundant_await", "missing_await", "static_called_on_instance", "unsafe_void_return", "inference_on_variant", "unused_private_class_variable", "standalone_expression", "confusable_local_declaration", "confusable_local_usage")

const MAX_SCRIPTS := 500
const MAX_TESTS := 2000
const MAX_MESSAGE := 500
const MAX_NOT_RUN := 200
# Discovery stops here: a folder this full is not a test folder.
const MAX_FOUND := 10000
const DEFAULT_TIMEOUT_MS := 10000
# The runner gives up when it stops advancing this much longer than a test may take (an error
# stopped it); the results so far are written with the reason.
const STALL_MARGIN_MS := 15000


class Capture extends Logger:
	# Script errors logged while a test runs make it an error. Loggers may be called from any thread.
	var mutex := Mutex.new()
	var errors: Array[Dictionary] = []

	func _log_error(_function: String, file: String, line: int, code: String, rationale: String, _editor_notify: bool, error_type: int, _script_backtraces: Array[ScriptBacktrace]) -> void:
		if error_type != ERROR_TYPE_SCRIPT:
			return
		mutex.lock()
		if errors.size() < 100:
			errors.append({"file": file, "line": line, "message": rationale if rationale != "" else code})
		mutex.unlock()

	func take() -> Array[Dictionary]:
		mutex.lock()
		var taken := errors
		errors = []
		mutex.unlock()
		return taken


class Assertions extends RefCounted:
	# The `t` each test receives. Each assertion returns whether it held; the first failure is kept.
	var tree: SceneTree
	var runner_path := ""
	var failed := false
	var message := ""
	var line := -1

	func ok(condition: Variant, msg: String = "") -> bool:
		return true if condition else _fail(msg if msg != "" else "expected a true condition")

	func eq(actual: Variant, expected: Variant, msg: String = "") -> bool:
		return true if same(actual, expected) else _fail(_with(msg, "expected %s, got %s" % [_show(expected), _show(actual)]))

	func near(actual: Variant, expected: Variant, eps: float = 0.0001, msg: String = "") -> bool:
		var numbers := typeof(actual) in [TYPE_INT, TYPE_FLOAT] and typeof(expected) in [TYPE_INT, TYPE_FLOAT]
		var vectors := typeof(actual) == typeof(expected) and typeof(actual) in [TYPE_VECTOR2, TYPE_VECTOR3, TYPE_VECTOR4]
		if not numbers and not vectors:
			return _fail(_with(msg, "near compares numbers or vectors of one kind, got %s and %s" % [type_string(typeof(actual)), type_string(typeof(expected))]))
		var off: float = absf(actual - expected) if numbers else actual.distance_to(expected)
		return true if off <= eps else _fail(_with(msg, "expected %s within %s, got %s" % [_show(expected), _show(eps), _show(actual)]))

	# For rounds where the first terminal outcome wins. The caller records actual
	# signals in events. Each action must independently finish a fresh round.
	func terminal_cases(reset: Callable, actions: Dictionary, current_state: Callable, events: Array) -> bool:
		if actions.size() < 2:
			return _fail("terminal_cases needs at least two outcomes")
		# An autoload can outlive this test. Restore it even when a pair fails.
		var passed: bool = await _terminal_pairs(reset, actions, current_state, events)
		await reset.call()
		events.clear()
		return passed

	func _terminal_pairs(reset: Callable, actions: Dictionary, current_state: Callable, events: Array) -> bool:
		for first in actions:
			for second in actions:
				events.clear()
				await reset.call()
				var initial = await current_state.call()
				if actions.has(initial) or not events.is_empty():
					return _fail("reset left terminal state %s or events %s" % [_show(initial), _show(events)])
				var sequence := []
				for outcome in [first, second]:
					sequence.append(outcome)
					await actions[outcome].call()
					var actual = await current_state.call()
					if not same(actual, first) or events.size() != 1 or not same(events[0], first):
						return _fail("after %s expected only %s, got state %s and events %s" % [_show(sequence), _show(first), _show(actual), _show(events)])
		return true

	func fail(msg: String = "failed") -> bool:
		return _fail(msg)

	static func same(a: Variant, b: Variant) -> bool:
		# GDScript's == stops the calling function on operands of unrelated types; those differ here.
		var numeric := [TYPE_INT, TYPE_FLOAT]
		var textual := [TYPE_STRING, TYPE_STRING_NAME, TYPE_NODE_PATH]
		if typeof(a) in numeric and typeof(b) in numeric:
			return a == b
		if typeof(a) in textual and typeof(b) in textual:
			return String(a) == String(b)
		return typeof(a) == typeof(b) and a == b

	func _fail(msg: String) -> bool:
		if failed:
			return false
		failed = true
		message = msg.left(MAX_MESSAGE)
		# The first frame outside the runner is the test's line; release builds keep no stack.
		for frame in get_stack():
			if frame.source != runner_path:
				line = frame.line
				break
		return false

	func _with(msg: String, detail: String) -> String:
		return detail if msg == "" else "%s: %s" % [msg, detail]

	func _show(value: Variant) -> String:
		var shown := var_to_str(value)
		return shown if shown.length() <= 200 else shown.left(200) + "…"


var capture := Capture.new()
var out_path := ""
var timeout_ms := DEFAULT_TIMEOUT_MS
var results: Array[Dictionary] = []
var current := "starting":
	set(value):
		current = value
		printerr("NURELCODE_AT " + value)
var progress_at := 0
var finished := false
# Why the run stopped early (a timeout), and what did not run because of it or of a limit.
var stopped := ""
var not_run: Array[Dictionary] = []
var not_run_count := 0
var truncated := {}
var scripts_run := 0
var discovery_cut := false


func _initialize() -> void:
	OS.add_logger(capture)
	progress_at = Time.get_ticks_msec()
	run()


func _process(_delta: float) -> bool:
	if not finished and Time.get_ticks_msec() - progress_at > timeout_ms + STALL_MARGIN_MS:
		var own: Array = capture.take().filter(func(entry: Dictionary) -> bool: return entry.file == own_path())
		finish("The runner stopped while %s%s" % [current, (": %s (line %d)" % [own[0].message, own[0].line]) if own.size() else ""])
	return false


func run() -> void:
	var options := parse_args(OS.get_cmdline_user_args())
	out_path = options.get("out", "")
	timeout_ms = options.get("timeout", DEFAULT_TIMEOUT_MS)
	if options.has("error"):
		finish(options.error)
		return
	# The root viewport enters the tree only after _initialize returns; Node tests need it.
	if not root.is_inside_tree():
		await process_frame
	if not DirAccess.dir_exists_absolute(options.dir):
		finish("There is no folder %s." % options.dir)
		return
	var scripts: Array[String] = []
	discover(options.dir, scripts)
	scripts.sort()
	if discovery_cut:
		truncated.maxFound = MAX_FOUND
	# Scripts the filter rules out are never loaded, and neither count toward nor are lost to a limit.
	for path in scripts:
		if not may_match(path, options.filter):
			continue
		if stopped != "":
			skip(path, declared_tests(path, options.filter), stopped)
		elif scripts_run >= MAX_SCRIPTS:
			skip_capped(path, declared_tests(path, options.filter), "maxScripts", MAX_SCRIPTS, true)
		elif results.size() >= MAX_TESTS:
			skip_capped(path, declared_tests(path, options.filter), "maxTests", MAX_TESTS, true)
		else:
			await run_script(path, options.filter)
	finish("")


func parse_args(args: PackedStringArray) -> Dictionary:
	var options := {"dir": "res://test", "filter": ""}
	var index := 0
	while index < args.size():
		var arg := args[index]
		var key := arg.get_slice("=", 0)
		var inline := arg.contains("=")
		var value := arg.substr(key.length() + 1) if inline else (args[index + 1] if index + 1 < args.size() else "")
		index += 2 if not inline and key in ["--dir", "--out", "--filter", "--timeout-ms"] else 1
		if key == "--dir":
			options.dir = (value if value.begins_with("res://") else "res://" + value.trim_prefix("/")).trim_suffix("/")
		elif key == "--out":
			options.out = value
		elif key == "--filter":
			options.filter = value
		elif key == "--timeout-ms":
			if not value.is_valid_int() or int(value) < 1:
				options.error = "--timeout-ms takes a whole number of milliseconds, 1 or more (got \"%s\")." % value
			options.timeout = maxi(int(value), 1)
	if not options.has("out"):
		options.error = "--out /absolute/results.json is required."
	return options


func discover(dir: String, found: Array[String]) -> void:
	var access := DirAccess.open(dir)
	if access == null or access.file_exists(".gdignore"):
		return
	# Sorted, so a run cut at MAX_FOUND always inspects the same scripts. A test script or folder
	# left uninspected past it is recorded.
	var files := Array(access.get_files())
	files.sort()
	for file in files:
		if file.get_extension() == "gd" and (file.begins_with("test_") or file.ends_with("_test.gd")):
			if found.size() >= MAX_FOUND:
				discovery_cut = true
				return
			found.append(dir.path_join(file))
	var folders := Array(access.get_directories())
	folders.sort()
	for sub in folders:
		if sub.begins_with("."):
			continue
		if found.size() >= MAX_FOUND:
			discovery_cut = true
			return
		discover(dir.path_join(sub), found)


func run_script(path: String, filter: String) -> void:
	current = "loading %s" % path
	scripts_run += 1
	var started := Time.get_ticks_usec()
	capture.take()
	var script = ResourceLoader.load(path, "", ResourceLoader.CACHE_MODE_REUSE)
	if not script is GDScript or not script.can_instantiate():
		record(path, "(load)", "error", started, describe(capture.take(), path, "%s did not load as an instantiable GDScript." % path))
		return
	var methods := {}
	for method in script.get_script_method_list():
		if not methods.has(method.name):
			methods[method.name] = {"args": method.args.size(), "optional": method.default_args.size()}
	var tests: Array = ordered_tests(script.source_code, methods.keys()).filter(func(name: String) -> bool:
		return filter == "" or name.contains(filter) or path.contains(filter))
	if tests.is_empty():
		return
	var instance = script.new()
	if instance is Node:
		root.add_child(instance)
	# A script error in _init, or in a Node's _ready, leaves no fixture to test with.
	var logged := capture.take()
	if instance == null or logged.size():
		record(path, "(load)", "error", started, describe(logged, path, "%s could not be instantiated." % path))
		if instance is Object and not instance is RefCounted:
			instance.free()
		return
	var setup := await call_hook(instance, "before_all", methods, path)
	if setup.get("timeout", false):
		record(path, "before_all", "timeout", started, setup)
		stop(path, "before_all")
		skip(path, tests + (["after_all"] if methods.has("after_all") else []), stopped)
	elif setup.size():
		record(path, "before_all", "error", started, setup)
		skip(path, tests, "before_all failed, so the script's tests did not run.")
	else:
		for index in tests.size():
			if stopped != "":
				skip(path, tests.slice(index), stopped)
				break
			if results.size() >= MAX_TESTS:
				skip_capped(path, tests.slice(index), "maxTests", MAX_TESTS, false)
				break
			await run_test(instance, path, tests[index], methods)
		if stopped != "" and methods.has("after_all"):
			skip(path, ["after_all"], stopped)
		elif stopped == "":
			var teardown_start := Time.get_ticks_usec()
			var teardown := await call_hook(instance, "after_all", methods, path)
			if teardown.get("timeout", false):
				record(path, "after_all", "timeout", teardown_start, teardown)
				stop(path, "after_all")
			elif teardown.size():
				record(path, "after_all", "error", teardown_start, teardown)
	# A freed Node's pending coroutine cannot resume into its code.
	if is_instance_valid(instance) and not instance is RefCounted:
		instance.free()


func run_test(instance: Object, path: String, name: String, methods: Dictionary) -> void:
	current = "running %s %s" % [path, name]
	var started := Time.get_ticks_usec()
	var shape: Dictionary = methods[name]
	if shape.args - shape.optional > 1:
		record(path, name, "error", started, {"message": "%s takes %d arguments; a test takes t or nothing." % [name, shape.args]})
		return
	var setup := await call_hook(instance, "before_each", methods, path)
	if setup.get("timeout", false):
		record(path, name, "timeout", started, setup)
		stop(path, "before_each of " + name)
		return
	if setup.size():
		record(path, name, "error", started, {"message": "before_each: " + setup.message, "line": setup.get("line", -1)})
		return
	var t := Assertions.new()
	t.tree = self
	t.runner_path = own_path()
	var outcome := await call_timed(instance, name, [t] if shape.args >= 1 else [], path)
	if outcome.timeout:
		record(path, name, "timeout", started, {"message": "The test did not finish within %d ms." % timeout_ms})
		stop(path, name)
		if methods.has("after_each"):
			skip(path, ["after_each"], stopped)
		return
	var teardown := await call_hook(instance, "after_each", methods, path)
	if teardown.get("timeout", false):
		record(path, name, "timeout", started, teardown)
		stop(path, "after_each of " + name)
	elif outcome.errors.size():
		record(path, name, "error", started, describe(outcome.errors, path, ""))
	elif t.failed:
		record(path, name, "fail", started, {"message": t.message, "line": t.line})
	elif teardown.size():
		record(path, name, "error", started, {"message": "after_each: " + teardown.message, "line": teardown.get("line", -1)})
	else:
		record(path, name, "pass", started, {})


func call_hook(instance: Object, hook: String, methods: Dictionary, path: String) -> Dictionary:
	# Empty when the hook is absent or ran cleanly, else what went wrong ({ message, line?, timeout? }).
	if not methods.has(hook):
		return {}
	var outcome := await call_timed(instance, hook, [], path)
	if outcome.timeout:
		return {"message": "%s did not finish within %d ms." % [hook, timeout_ms], "timeout": true}
	return describe(outcome.errors, path, "") if outcome.errors.size() else {}


func call_timed(instance: Object, method: String, args: Array, path: String) -> Dictionary:
	# Races the call against the timeout. A script error ends the called function (and resumes its
	# awaiter), so the error log decides; a call still pending at the deadline is a timeout, which
	# ends the run (stop), since its coroutine may yet resume.
	capture.take()
	var state := {"done": false, "at": 0}
	var invoke := func() -> void:
		await instance.callv(method, args)
		state.done = true
		state.at = Time.get_ticks_usec()
	# Use the same clock precision as record(). Rounding down can time out a test early.
	var deadline := Time.get_ticks_usec() + timeout_ms * 1000
	invoke.call()
	while not state.done and Time.get_ticks_usec() < deadline:
		await process_frame
		progress_at = Time.get_ticks_msec()
	progress_at = Time.get_ticks_msec()
	var errors: Array = capture.take().filter(func(entry: Dictionary) -> bool: return entry.file != own_path())
	# A frame that stalls past the deadline can let the call finish in it; it still took too long, and
	# counting it so keeps the outcome the same however the frames fall.
	return {"timeout": not state.done or state.at > deadline, "errors": errors}


func stop(path: String, what: String) -> void:
	stopped = "%s in %s timed out after %d ms and may still be running, so the runner stopped rather than run anything beside it." % [what, path, timeout_ms]


func skip(path: String, names: Array, reason: String) -> void:
	for name in names:
		not_run_count += 1
		if not_run.size() < MAX_NOT_RUN:
			not_run.append({"script": path, "name": name, "reason": reason})


func skip_capped(path: String, names: Array, limit: String, value: int, whole_script: bool) -> void:
	# A whole script skipped unloaded is counted even when its source names no test: it may inherit them.
	if names.is_empty() and not whole_script:
		return
	truncated[limit] = value
	truncated.scriptsNotRun = truncated.get("scriptsNotRun", 0) + (1 if whole_script else 0)
	truncated.testsNotRun = truncated.get("testsNotRun", 0) + names.size()
	var reason := "The runner runs at most %d test scripts; this one is beyond that." % value if limit == "maxScripts" else "The runner runs at most %d tests; they had all run before this one." % value
	skip(path, names if names.size() else ["(script)"], reason if names.size() else reason + " Its own source declares no test; any it inherits were not inspected.")


func may_match(path: String, filter: String) -> bool:
	# Whether a script, unloaded, may hold a test the filter selects: its path or a test its source
	# declares matches, or it extends another script whose tests only loading it would show.
	if filter == "" or path.contains(filter) or not declared_tests(path, filter).is_empty():
		return true
	var base := RegEx.create_from_string("(?m)^extends\\s+(\"[^\"]+\"|'[^']+'|\\w+)").search(FileAccess.get_file_as_string(path))
	return base != null and (base.get_string(1).begins_with("\"") or base.get_string(1).begins_with("'") or not ClassDB.class_exists(base.get_string(1)))


func declared_tests(path: String, filter: String) -> Array:
	# The tests a script's source declares (unloaded), as far as the filter selects them.
	return ordered_tests(FileAccess.get_file_as_string(path), [], true).filter(func(name: String) -> bool:
		return filter == "" or name.contains(filter) or path.contains(filter))


func ordered_tests(source: String, names: Array, any_declared: bool = false) -> Array:
	# Source order; inherited tests (absent from this file's source) follow in the engine's order.
	var tests: Array = names.filter(func(name: String) -> bool: return name.begins_with("test_"))
	var pattern := RegEx.create_from_string("(?m)^\\s*func\\s+(test_\\w+)\\s*\\(")
	var order: Array = pattern.search_all(source).map(func(found: RegExMatch) -> String: return found.get_string(1))
	if any_declared:
		return order
	var known: Array = order.filter(func(name: String) -> bool: return tests.has(name))
	return known + tests.filter(func(name: String) -> bool: return not known.has(name))


func describe(errors: Array, path: String, fallback: String) -> Dictionary:
	# The first logged error as a message, with its line when it is in the test script itself.
	if errors.is_empty():
		return {"message": fallback}
	var first: Dictionary = errors[0]
	if first.file == path:
		return {"message": String(first.message).left(MAX_MESSAGE), "line": first.line}
	return {"message": ("%s:%d: %s" % [first.file, first.line, first.message]).left(MAX_MESSAGE)}


func record(path: String, name: String, status: String, started_usec: int, detail: Dictionary) -> void:
	var entry := {"script": path, "name": name, "status": status}
	if detail.get("message", "") != "":
		entry.message = detail.message
	if detail.get("line", -1) > 0:
		entry.line = detail.line
	entry.ms = snappedf((Time.get_ticks_usec() - started_usec) / 1000.0, 0.01)
	results.append(entry)


func own_path() -> String:
	return get_script().resource_path


func finish(error: String) -> void:
	if finished:
		return
	finished = true
	OS.remove_logger(capture)
	var count := func(status: String) -> int: return results.filter(func(entry: Dictionary) -> bool: return entry.status == status).size()
	var report := {"total": results.size(), "passed": count.call("pass"), "failed": count.call("fail") + count.call("timeout"), "errors": count.call("error"), "tests": results}
	if error != "":
		report.error = error
	if not_run_count or truncated.size() or stopped != "":
		report.incomplete = true
	if not_run.size():
		report.notRun = not_run
	if not_run_count > not_run.size():
		truncated.notRunUnlisted = not_run_count - not_run.size()
	if truncated.size():
		report.truncated = truncated
	var file := FileAccess.open(out_path, FileAccess.WRITE) if out_path != "" else null
	if file == null:
		printerr("NurelCode's Godot test runner could not write its results to \"%s\": %s" % [out_path, error if error != "" else error_string(FileAccess.get_open_error())])
	else:
		file.store_string(JSON.stringify(report))
		file.close()
	quit()
