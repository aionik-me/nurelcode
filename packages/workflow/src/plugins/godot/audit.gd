extends SceneTree
# NurelCode's physics and scene audit of a Godot 4 scene. It lives outside the user's project and runs
# headless (no window, no rendering):
#   godot --headless --path PROJECT --script /abs/audit.gd -- --scene res://x.tscn --frames 120 --out /abs/report.json [--markers A,B]
# It instantiates the scene under root, records every physics body, steps physics `frames` times and
# writes a JSON report: where each body started and ended, which moved, slept or still move, which
# ended below the lowest floor or fell through it, which have no collision shape or a non-uniform
# scale, the pairs whose shapes still penetrate, and with --markers whether navigation connects each
# marker to the next. Units are Godot's own: meters in 3D (Y up), pixels in 2D (Y down). It always
# quits 0; a scene it cannot load gives { scene, error }. Optional fields say what its bounds left
# unsettled (checked.incomplete; an overlap with depthAtLeast, a lower bound, or unverified, with no
# depth) and how far an off-mesh start lies from the mesh (a navigation entry's gapFrom).

# The user's project may raise GDScript warnings to errors, and its settings apply to this script too.
@warning_ignore_start("untyped_declaration", "inferred_declaration", "unsafe_property_access", "unsafe_method_access", "unsafe_cast", "unsafe_call_argument", "return_value_discarded", "unused_variable", "unused_parameter", "shadowed_variable", "shadowed_variable_base_class", "shadowed_global_identifier", "integer_division", "narrowing_conversion", "redundant_await", "missing_await", "static_called_on_instance", "unsafe_void_return", "inference_on_variant", "unused_private_class_variable", "standalone_expression", "confusable_local_declaration", "confusable_local_usage")

# Bounds: bodies read, body pairs depth-tested, entries listed per list, frames stepped, warnings kept.
const MAX_BODIES := 300
const MAX_SURFACES := 512
const MAX_PAIRS := 2000
# The overlap check's shape queries: hits per page, pages over the whole audit, and contact pairs per pair.
const PAGE := 32
const MAX_QUERIES := 4000
const MAX_CONTACTS := 64
const MAX_LISTED := 50
const MAX_FRAMES := 3600
const MAX_WARNINGS := 20
# A static surface read as a floor: named so, or flat (its height under a fifth of its narrowest width).
const FLOOR_NAMES: Array[String] = ["floor", "ground", "terrain"]
const FLAT := 0.2
# Physics runs this many times faster than real time; each step keeps the project's own delta, so the
# simulation is the one the game runs.
const SPEEDUP := 16
# The audit gives up when its own steps stop advancing this long (an error stopped it).
const STALL_MS := 15000
# Per dimension: moved (distance), penetration slop for sinking and overlaps, still-moving speed, a
# drop that means falling out of the world, and navigation's reach and snap distances.
const TOLERANCE := {
	"3d": {"move": 0.01, "depth": 0.04, "speed": 0.05, "fall": 20.0, "reach": 0.5, "snap": 2.0},
	"2d": {"move": 1.0, "depth": 2.0, "speed": 5.0, "fall": 2000.0, "reach": 8.0, "snap": 32.0},
}
const ALL_LAYERS := 0xFFFFFFFF
# Physics frames navigation may wait for its map to include the scene's regions.
const NAV_FRAMES := 240


class Capture extends Logger:
	# Errors logged while the audit runs: the scene's own script errors become warnings, and the
	# audit's own explain a stop. Loggers may be called from any thread.
	var mutex := Mutex.new()
	var errors: Array[Dictionary] = []

	func _log_error(_function: String, file: String, line: int, code: String, rationale: String, _editor_notify: bool, error_type: int, _script_backtraces: Array[ScriptBacktrace]) -> void:
		mutex.lock()
		if errors.size() < 200:
			errors.append({"file": file, "line": line, "message": rationale if rationale != "" else code, "script": error_type == ERROR_TYPE_SCRIPT})
		mutex.unlock()

	func take() -> Array[Dictionary]:
		mutex.lock()
		var taken := errors
		errors = []
		mutex.unlock()
		return taken


var capture := Capture.new()
var out_path := ""
var scene_path := ""
var scene_root: Node
var phase := "starting"
var progress_at := 0
var finished := false
var warnings: Array[String] = []


func _initialize() -> void:
	OS.add_logger(capture)
	progress_at = Time.get_ticks_msec()
	audit()


func _process(_delta: float) -> bool:
	if not finished and Time.get_ticks_msec() - progress_at > STALL_MS:
		var own: Array = capture.take().filter(func(entry: Dictionary) -> bool: return entry.file == own_path())
		var reason: String = (": %s (line %d)" % [own[0].message, own[0].line]) if own.size() else ""
		finish({"scene": scene_path, "error": "The audit stopped while %s%s" % [phase, reason]})
	return false


func audit() -> void:
	var options := parse_args(OS.get_cmdline_user_args())
	out_path = options.get("out", "")
	scene_path = options.get("scene", "")
	if options.has("error"):
		finish({"scene": scene_path, "error": options.error})
		return
	# The root viewport enters the tree only after _initialize returns.
	if not root.is_inside_tree() or options.has("track"):
		await process_frame
	# Headless Godot defaults to a square 64x64 window. Match the web
	# viewport before _ready, or use the project's own configured size.
	if options.has("viewport"):
		var size: PackedStringArray = options.viewport.split("x")
		if size.size() != 2 or not size[0].is_valid_int() or not size[1].is_valid_int() or int(size[0]) < 320 or int(size[0]) > 1920 or int(size[1]) < 240 or int(size[1]) > 1200:
			finish({"scene": scene_path, "error": "--viewport needs WIDTHxHEIGHT in 320x240 to 1920x1200"})
			return
		root.size = Vector2i(int(size[0]), int(size[1]))
	elif root.size == Vector2i(64, 64) and root.content_scale_size.x > 0 and root.content_scale_size.y > 0:
		root.size = root.content_scale_size
	phase = "loading the scene"
	var instance = load_scene(scene_path)
	if instance is String:
		finish({"scene": scene_path, "error": instance})
		return
	scene_root = instance
	root.add_child(instance)
	current_scene = instance
	var replay := prepare_replay(options) if options.has("track") or options.has("play") or options.has("watch") or options.has("at") or options.has("front") or options.has("radius") or options.has("span") else {}
	if replay.has("error"):
		finish({"scene": scene_path, "error": replay.error})
		return
	var controls := check_key_locations(replay)
	if not controls.is_empty():
		finish({"scene": scene_path, "error": controls})
		return
	var dim := dimension(instance)
	var tol: Dictionary = TOLERANCE[dim]
	var body_class := "PhysicsBody3D" if dim == "3d" else "PhysicsBody2D"
	var found: Array[Node] = instance.find_children("*", body_class, true, false)
	if instance.is_class(body_class):
		found.push_front(instance)
	var other_count: int = instance.find_children("*", "PhysicsBody2D" if dim == "3d" else "PhysicsBody3D", true, false).size()
	if other_count:
		warn("The scene also has %d %s physics bodies; only its %s bodies are audited." % [other_count, "2D" if dim == "3d" else "3D", dim.to_upper()])
	var gravity = ProjectSettings.get_setting("physics/3d/default_gravity_vector", Vector3.DOWN) if dim == "3d" else ProjectSettings.get_setting("physics/2d/default_gravity_vector", Vector2.DOWN)
	if not gravity.normalized().is_equal_approx(Vector3.DOWN if dim == "3d" else Vector2.DOWN):
		warn("The project's default gravity is not straight down the Y axis; floor heights here assume it is.")
	var records: Array[Dictionary] = []
	for node in found.slice(0, MAX_BODIES):
		records.append(read_body(node, dim))
	var nav := prepare_navigation(instance, dim) if options.markers.size() else {}

	phase = "stepping physics"
	var frames: int = options.frames
	var window := clampi(frames / 4, 1, 10)
	var base_ticks := Engine.physics_ticks_per_second
	# Gameplay can read the tick rate and time scale directly. Preserve both during replays.
	var speed := 1 if replay.size() else SPEEDUP
	Engine.physics_ticks_per_second = base_ticks * speed
	Engine.time_scale = Engine.time_scale * speed
	Engine.max_physics_steps_per_frame = 1 if replay.size() else maxi(Engine.max_physics_steps_per_frame, speed)
	# The k-th physics_frame comes after k steps: physics_frame is emitted before each step.
	for step in frames + 1:
		# Input edges latch for the next physics tick. Inject between ticks, never inside
		# physics_frame (already too late for is_action_just_pressed in this tick).
		if replay.size():
			if step > 0:
				await physics_frame
				await process_frame
		else:
			await physics_frame
		progress_at = Time.get_ticks_msec()
		if nav.size():
			track_navigation(nav)
		# A scene may free itself or change scene while it runs; what it freed has no end to report.
		if not is_instance_valid(scene_root) or not scene_root.is_inside_tree():
			finish({"scene": scene_path, "error": "The scene freed itself (or changed scene) after %d physics frames, so it has nothing left to audit." % step})
			return
		if replay.size():
			replay_step(replay, step)
		# With a short idle phase, the usual window still includes intentional movement.
		var released: bool = replay.size() > 0 and step == replay.last_input and step < frames
		if step == frames - window or released:
			for record in records:
				if is_instance_valid(record.node) and (step == frames - window or record.node == replay.target):
					record.window = position(record.node)
	var alive: Array[Dictionary] = []
	alive.assign(records.filter(func(record: Dictionary) -> bool: return is_instance_valid(record.node)))
	if alive.size() < records.size():
		warn("%d bodies were freed while physics stepped; they are not listed." % (records.size() - alive.size()))
	records = alive
	# Read after stepping: CSG builds its collision only once the scene has been in the tree a frame.
	# The headless loader accepts a shape under a MeshInstance or Sprite, but it
	# never registers with physics unless its immediate parent owns collisions.
	var suffix := dim.to_upper()
	for kind in ["CollisionShape", "CollisionPolygon"]:
		for shape in instance.find_children("*", kind + suffix, true, false):
			if not shape.get_parent().is_class("CollisionObject" + suffix):
				warn("%s is under %s. Put it directly under a physics body or Area%s. For a solid floor, make the visual and shape siblings under StaticBody%s." % [path_of(shape), shape.get_parent().get_class(), suffix, suffix])
	var floor_found := find_floor(instance, dim)
	for record in records:
		finish_body(record, dim, tol, floor_found)
	phase = "testing overlaps"
	var pairs := find_overlaps(instance, records, dim, tol)
	var navigation := []
	if options.markers.size():
		phase = "querying navigation"
		navigation = await navigate(instance, dim, options.markers, nav, tol)
	Engine.time_scale = Engine.time_scale / speed
	Engine.physics_ticks_per_second = base_ticks

	var script_errors := []
	for entry in capture.take():
		if entry.script and entry.file != own_path():
			script_errors.append("%s:%d: %s" % [entry.file, entry.line, entry.message])
			warn("%s:%d: %s" % [entry.file, entry.line, entry.message])
	var overlapping := {}
	for pair in pairs.overlaps.filter(func(pair: Dictionary) -> bool: return not pair.has("related")):
		overlapping[pair.a] = true
		overlapping[pair.b] = true
	var bodies: Array = records.map(func(record: Dictionary) -> Dictionary: return record.entry)
	var flagged := func(entry: Dictionary) -> bool:
		return entry.has("belowFloor") or entry.has("fellThrough") or entry.has("noCollisionShape") or entry.has("nonUniformScale") or entry.has("stillMoving") or overlapping.has(entry.path)
	bodies.sort_custom(func(a: Dictionary, b: Dictionary) -> bool:
		return flagged.call(a) and not flagged.call(b) or flagged.call(a) == flagged.call(b) and a.path < b.path)
	if not floor_found.size():
		warn("No floor was found (no flat StaticBody, CSG, TileMapLayer or GridMap, and nothing named floor, ground or terrain), so nothing is checked against one.")
	if bodies.size() > MAX_LISTED:
		var unlisted := bodies.slice(MAX_LISTED).filter(func(entry: Dictionary) -> bool: return flagged.call(entry)).size()
		warn("%d more bodies are not listed (%d of them flagged)." % [bodies.size() - MAX_LISTED, unlisted])
	var report := {
		"scene": scene_path,
		"frames": frames,
		"dimension": dim,
		"units": "m" if dim == "3d" else "px",
		"floor": {"level": num(floor_found.height if dim == "3d" else -floor_found.height), "from": floor_found.from} if floor_found.size() else null,
		"bodies": bodies.slice(0, MAX_LISTED),
		"overlaps": pairs.overlaps.slice(0, MAX_LISTED),
		"warnings": warnings,
		"checked": {"bodies": records.size(), "pairs": pairs.tested, "skippedBodies": found.size() - records.size(), "skippedPairs": pairs.skipped, "frames": frames},
	}
	if script_errors.size():
		report.scriptErrors = script_errors.slice(0, 5)
	if dim == "3d" and is_instance_valid(scene_root) and scene_root.is_inside_tree():
		var materials := {"surfaces": 0, "unassigned": 0, "albedoMaps": 0, "normalMaps": 0, "shaders": 0, "incomplete": false}
		report.meshSources = mesh_sources(scene_root, null, materials)
		if report.meshSources.inTree:
			report.materials = materials
	if replay.size():
		report.trace = replay.trace
	# Something the bounds kept out: bodies past MAX_BODIES, pairs past MAX_PAIRS, or unfinished queries.
	if pairs.incomplete or found.size() > records.size():
		report.checked.incomplete = true
	if options.markers.size():
		report.navigation = navigation.slice(0, MAX_LISTED)
	finish(report)


func parse_args(args: PackedStringArray) -> Dictionary:
	var options := {"frames": 120, "markers": PackedStringArray()}
	var index := 0
	while index < args.size():
		var arg := args[index]
		var key := arg.get_slice("=", 0)
		var inline := arg.contains("=")
		var value := arg.substr(key.length() + 1) if inline else (args[index + 1] if index + 1 < args.size() else "")
		index += 2 if not inline and key in ["--scene", "--out", "--frames", "--markers", "--track", "--play", "--watch", "--at", "--front", "--radius", "--span", "--viewport"] else 1
		if key == "--scene":
			options.scene = value if value.begins_with("res://") or value.begins_with("uid://") else "res://" + value.trim_prefix("/")
		elif key == "--out":
			options.out = value
		elif key == "--frames":
			if not value.is_valid_int() or int(value) < 1:
				options.error = "--frames takes a whole number of physics frames, 1 or more (got \"%s\")." % value
			options.frames = mini(int(value), MAX_FRAMES)
			if int(value) > MAX_FRAMES:
				warn("--frames %s was capped at %d." % [value, MAX_FRAMES])
		elif key in ["--track", "--play", "--watch", "--at", "--front", "--radius", "--span", "--viewport"]:
			options[key.trim_prefix("--")] = value
		elif key == "--markers":
			options.markers = PackedStringArray(Array(value.split(",", false)).map(func(name: String) -> String: return name.strip_edges()))
			if options.markers.size() == 1:
				warn("--markers takes two or more node names; navigation is checked from each to the next.")
	if not options.has("scene") and not options.has("error"):
		options.error = "--scene res://path.tscn is required."
	if not options.has("out"):
		options.error = "--out /absolute/report.json is required."
	return options


# An InputEventAction replay bypasses the keyboard map. Check ordinary keys
# against Godot's matcher without dispatching extra input into the scene.
func check_key_locations(replay: Dictionary) -> String:
	var used := {}
	for part in replay.get("phases", []):
		for action in part.actions:
			used[action] = true
	for action in InputMap.get_actions():
		var keys := 0
		var broken: Array[String] = []
		for binding in InputMap.action_get_events(action):
			if not binding is InputEventKey:
				continue
			keys += 1
			if binding.location == KEY_LOCATION_UNSPECIFIED:
				continue
			var code: int = binding.physical_keycode if binding.physical_keycode else binding.keycode
			if not (code in [KEY_ESCAPE, KEY_LEFT, KEY_RIGHT, KEY_UP, KEY_DOWN, KEY_SPACE, KEY_ENTER, KEY_TAB] or (code >= KEY_A and code <= KEY_Z) or (code >= KEY_0 and code <= KEY_9)):
				continue
			var normal := binding.duplicate() as InputEventKey
			normal.location = KEY_LOCATION_UNSPECIFIED
			normal.pressed = true
			if not normal.is_action_pressed(action):
				broken.append(OS.get_keycode_string(code))
		if broken.is_empty():
			continue
		var issue := "InputMap action '%s' misses ordinary %s presses. Clear the left/right key location (location = 0). Action replays bypass physical key matching." % [action, ", ".join(broken.slice(0, 8))]
		if used.has(action) and broken.size() == keys:
			return issue
		warn(issue)
	return ""


# Hold each chord for an exact number of physics ticks. The remaining ticks measure coasting.
func prepare_replay(options: Dictionary) -> Dictionary:
	var path := NodePath(options.get("track", ""))
	var target := scene_root.get_node_or_null(path) if not path.is_empty() and not path.is_absolute() and not path.get_subname_count() else null
	if not (target is Node3D or target is Node2D) or (target != scene_root and not scene_root.is_ancestor_of(target)):
		return {"error": "--track needs a Node3D or Node2D path relative to the scene root (use . for the root), got '%s'." % options.get("track", "")}
	var radius := 0.0
	if options.has("radius"):
		radius = float(options.radius)
		if not options.radius.is_valid_float() or not is_finite(radius) or radius <= 0:
			return {"error": "--radius needs the positive rolling radius in world units."}
	var anchor: Node
	if options.has("span"):
		var other := NodePath(options.span)
		if not other.is_absolute() and not other.is_empty() and not other.get_subname_count() and not ".." in options.span.split("/"):
			anchor = scene_root.get_node_or_null(other)
		if not anchor or anchor == target or not ((target is Node3D and anchor is Node3D) or (target is Node2D and anchor is Node2D)):
			return {"error": "--span needs another scene node of the same dimension."}
	var front := {}
	if options.has("front"):
		front = visual_front(target, options.front)
		if front.has("error"):
			return front
	elif target is Node3D:
		for child in target.find_children("*", "Node3D", true, false):
			if child.name.to_lower() in ["front", "nose", "visor", "eye", "beak"] and child.get_parent() is Node3D:
				front = {"node": child, "hint": str(target.get_path_to(child))}
				break
	var checkpoints := {}
	if options.has("at"):
		for part in options.at.split(","):
			var tick := int(part)
			if not part.is_valid_int() or tick < 0 or tick > options.frames or checkpoints.has(tick) or checkpoints.size() >= 8:
				return {"error": "--at needs 1-8 distinct physics ticks between 0 and %d." % options.frames}
			checkpoints[tick] = true
	var watches := {}
	if options.has("watch"):
		var keys: PackedStringArray = options.watch.split(",")
		if keys.size() > 8:
			return {"error": "--watch takes up to eight Node:property pairs."}
		for key in keys:
			var pair := key.strip_edges().split(":")
			if pair.size() != 2 or pair[0].is_empty() or not pair[1].is_valid_identifier() or pair[0].begins_with("/") or ".." in pair[0].split("/"):
				return {"error": "--watch needs relative Node:property pairs, e.g. .:score,Player:health."}
			var node := scene_root.get_node_or_null(NodePath(pair[0]))
			if not node or (node != scene_root and not scene_root.is_ancestor_of(node)) or not pair[1] in node:
				return {"error": "No watched property '%s' in the scene." % key}
			if watch_value(node.get(pair[1])) == null:
				return {"error": "Watch a boolean, finite number, short string or vector for '%s'." % key}
			watches[key.strip_edges()] = {"node": node, "field": pair[1]}
	var keys := {}
	var phases := []
	var last_input := 0
	var end := 0
	if options.has("play"):
		var sequence: PackedStringArray = options.play.split(",")
		if sequence.size() > 16:
			return {"error": "--play takes up to 16 phases."}
		for part in sequence:
			var pair := part.strip_edges().split(":")
			if pair.size() != 2 or not pair[1].is_valid_int() or int(pair[1]) < 1 or int(pair[1]) > MAX_FRAMES:
				return {"error": "--play takes action:ticks phases, e.g. ui_right:30,ui_right+ui_accept:1,-:15."}
			var actions := PackedStringArray() if pair[0] == "-" else pair[0].split("+")
			for action in actions:
				if actions.count(action) > 1:
					return {"error": "Repeated action '%s' in a chord." % action}
				if action.begins_with("key/") and not InputMap.has_action(action):
					var code := OS.find_keycode_from_string(action.substr(4))
					if code == KEY_NONE or code == KEY_UNKNOWN or OS.get_keycode_string(code) != action.substr(4):
						return {"error": "Use a Godot key name like key/W or key/Up, got '%s'." % action}
					keys[action] = code
					continue
				if action.is_empty() or not InputMap.has_action(action):
					return {"error": "Unknown InputMap action '%s'. Available actions include %s." % [action, ", ".join(InputMap.get_actions().slice(-48))]}
			end += int(pair[1])
			if actions.size():
				last_input = end
			phases.append({"end": end, "actions": actions})
	if end > options.frames:
		return {"error": "--play needs %d frames. Increase frames or shorten the sequence." % end}
	if end < options.frames:
		phases.append({"end": options.frames, "actions": PackedStringArray()})
	return {"target": target, "keys": keys, "front": front, "last_input": last_input, "phases": phases,
		"radius": radius, "anchor": anchor, "has_anchor": anchor != null,
		"watches": watches, "checkpoints": checkpoints, "min": position(target), "max": position(target), "contacts": [],
		"changes": {}, "peak": 0.0, "peak_at": 0, "previous": position(target), "distance": 0.0, "floor_ticks": 0, "gap": false,
		"trace": {"path": path_of(target), "units": "m" if target is Node3D else "px", "ticksPerSecond": Engine.physics_ticks_per_second, "samples": []}}


func watch_value(value: Variant) -> Variant:
	if value is bool or value is int or (value is float and is_finite(value)):
		return value
	if (value is String or value is StringName) and len(str(value)) <= 100:
		return str(value)
	if (value is Vector2 or value is Vector3) and value.is_finite():
		return vec(value)
	return null


# Keep the final state even when a continuously varying value fills the change log.
func watch_step(replay: Dictionary, step: int) -> void:
	if step == 0:
		replay.trace.state = {}
		replay.trace.events = []
	var changes := {}
	for key in replay.watches:
		var watch: Dictionary = replay.watches[key]
		var node = watch.node
		var value = watch_value(node.get(watch.field)) if is_instance_valid(node) and node.is_inside_tree() else null
		if value == null:
			replay.gap = true
			warn("Watched property '%s' became unavailable." % key)
		var previous = replay.trace.state.get(key)
		if typeof(previous) != typeof(value) or previous != value:
			if step > 0:
				replay.changes[key] = replay.changes.get(key, 0) + 1
			replay.trace.state[key] = value
			changes[key] = value
	if changes.size():
		if replay.trace.events.size() < 32:
			replay.trace.events.append({"frame": step, "changes": changes})
		else:
			replay.trace.eventsTruncated = true


# The controller's own yaw cannot establish which end of its art is the front.
# Resolve an explicit marker or signed local visual axis once per replay.
func visual_front(target: Node, spec: String) -> Dictionary:
	var parts := spec.split(":")
	if parts.size() > 2 or parts[0].is_empty() or parts[0].begins_with("/") or ".." in parts[0].split("/"):
		return {"error": "--front needs a relative marker path or signed visual axis like Model:+Z."}
	var node := target.get_node_or_null(NodePath(parts[0]))
	if not ((target is Node3D and node is Node3D) or (target is Node2D and node is Node2D)) or not target.is_ancestor_of(node):
		return {"error": "--front '%s' must name a visual child or marker under the tracked node in the same dimension." % spec}
	if parts.size() == 1:
		return {"node": node, "spec": spec}
	var axes := {"+X": Vector2.RIGHT, "-X": Vector2.LEFT, "+Y": Vector2.DOWN, "-Y": Vector2.UP}
	if target is Node3D:
		axes = {"+X": Vector3.RIGHT, "-X": Vector3.LEFT, "+Y": Vector3.UP, "-Y": Vector3.DOWN, "+Z": Vector3.BACK, "-Z": Vector3.FORWARD}
	if not axes.has(parts[1]):
		return {"error": "--front '%s' needs a signed local axis in the tracked dimension." % spec}
	return {"node": node, "spec": spec, "axis": axes[parts[1]]}


# Use the phase-start view for both endpoints. Camera follow must not cancel travel.
func movement_frame(target: Node) -> Variant:
	if target is Node2D:
		return target.get_canvas_transform()
	var camera := target.get_viewport().get_camera_3d()
	if not camera:
		return null
	var right := Vector2(camera.global_basis.x.x, camera.global_basis.x.z)
	return null if right.is_zero_approx() else Transform2D(-right.angle(), Vector2.ZERO)


# Thirty degrees of tolerance allow curved travel and a small turning lag.
const ALIGNED := 0.8660254037844386
const DIRECTIONS := {
	"up": ["ui_up", "move_up", "move_forward", "key/W", "key/Up"],
	"down": ["ui_down", "move_down", "move_back", "move_backward", "key/S", "key/Down"],
	"left": ["ui_left", "move_left", "key/A", "key/Left"],
	"right": ["ui_right", "move_right", "key/D", "key/Right"],
}


func measure_heading(replay: Dictionary, sample: Dictionary) -> void:
	var target = replay.target
	var motion = position(target) - replay.origin
	if not motion.is_finite() or motion.is_zero_approx():
		return
	# Idle drift, knockback and restart teleports do not imply a facing error.
	var steering := false
	for action in sample.held:
		if DIRECTIONS.values().any(func(group): return action in group):
			steering = true
			break
	if replay.view != null:
		var delta: Vector2 = replay.view.basis_xform(Vector2(motion.x, motion.z) if target is Node3D else motion)
		if delta.is_finite() and not delta.is_zero_approx():
			var unit := delta.normalized()
			sample.direction = "diagonal"
			if absf(unit.x) >= ALIGNED:
				sample.direction = "right" if unit.x > 0 else "left"
			if absf(unit.y) >= ALIGNED:
				sample.direction = "down" if unit.y > 0 else "up"
			if steering and sample.held.size() == 1:
				var opposite: String = {"up": "down", "down": "up", "left": "right", "right": "left"}.get(sample.direction, "")
				if sample.held[0] in DIRECTIONS.get(opposite, []):
					sample.directionWarning = "%s travels %s on %s. Check key bindings and camera-relative input." % [replay.trace.path, sample.direction, sample.held[0]]
					warn(sample.directionWarning)
	var front: Dictionary = replay.front
	var node = front.get("node")
	if not is_instance_valid(node) or not target.is_ancestor_of(node) or not node.is_visible_in_tree():
		return
	if front.has("hint") and (not steering or not node.get_parent() is Node3D):
		return
	var heading = position(node) - position(target)
	if front.has("axis"):
		var axis = front.axis
		if node is Sprite2D or node is AnimatedSprite2D:
			if node.flip_h:
				axis.x *= -1
			if node.flip_v:
				axis.y *= -1
		heading = node.global_basis * axis if node is Node3D else node.global_transform.basis_xform(axis)
	elif front.has("hint"):
		# A named detail is only a hint. Its offset from its parent can never pass an assertion.
		heading = position(node) - position(node.get_parent())
		heading.y = 0
		motion.y = 0
	if not heading.is_finite() or heading.is_zero_approx() or motion.is_zero_approx():
		return
	var alignment: float = heading.normalized().dot(motion.normalized())
	if not front.has("hint"):
		sample.alignment = num(alignment)
		sample.facing = "along" if alignment >= ALIGNED else "opposite" if alignment <= -ALIGNED else "sideways" if absf(alignment) <= 0.5 else "oblique"
	if steering and alignment <= -ALIGNED:
		sample.facingWarning = "%s may face backwards. %s points against travel. Verify the asset front and rotate the visual child if unintended." % [replay.trace.path, front.get("hint", front.get("spec"))]
		warn(sample.facingWarning)


# Derive motion from the tracked transform, including animated child nodes
# whose body velocity would miss foot slide, a detached part or a snap.
func track_rotation(target: Node) -> Variant:
	if target is Node2D:
		return target.global_rotation
	var basis: Basis = target.global_transform.basis
	if not basis.is_finite() or basis.determinant() == 0.0:
		return null
	return basis.orthonormalized().get_rotation_quaternion()


func record_extreme(replay: Dictionary, key: String, value: float, step: int) -> void:
	if not is_finite(value):
		replay.invalid[key] = true
		return
	if not replay.motion.has(key) or (value < replay.motion[key].value if key in ["minAccelY", "minSpan"] else value > replay.motion[key].value):
		replay.motion[key] = {"value": value, "tick": step}


func measure_motion(replay: Dictionary, step: int, current: Variant) -> void:
	var target: Node = replay.target
	var dt := target.get_physics_process_delta_time()
	var rotation = track_rotation(target)
	record_extreme(replay, "maxDrift", current.distance_to(replay.origin), step)
	if replay.has_anchor:
		if is_instance_valid(replay.anchor) and replay.anchor.is_inside_tree():
			var span: float = current.distance_to(position(replay.anchor))
			record_extreme(replay, "minSpan", span, step)
			record_extreme(replay, "maxSpan", span, step)
		else:
			replay.invalid.minSpan = true
			replay.invalid.maxSpan = true
	if not is_finite(dt) or dt <= 0.0:
		replay.velocity = null
		replay.invalid_time = true
		replay.rotation = rotation
		return
	var velocity = (current - replay.previous) / dt
	record_extreme(replay, "peakSpeed", velocity.length(), step)
	# Velocities span adjacent tick intervals. Preserve the previous one
	# through phase changes so release/turn impulses cannot disappear.
	if replay.velocity != null:
		var acceleration = (velocity - replay.velocity) * (2.0 / (dt + replay.dt))
		record_extreme(replay, "peakAcceleration", acceleration.length(), step)
		record_extreme(replay, "minAccelY", acceleration.y, step)
		record_extreme(replay, "maxAccelY", acceleration.y, step)
	if rotation == null or replay.rotation == null:
		replay.invalid.peakTurnRate = true
		replay.invalid.peakSlip = true
	else:
		# Tangential speed of the contact point relative to a stationary,
		# level surface. The shortest rotation is ambiguous at a half turn.
		var angle: float
		var slip: float
		if target is Node2D:
			angle = angle_difference(replay.rotation, rotation)
			slip = absf(velocity.x - angle * replay.radius / dt)
		else:
			var change: Quaternion = rotation * replay.rotation.inverse()
			if change.w < 0:
				change = -change
			var axis := Vector3(change.x, change.y, change.z)
			angle = 2.0 * atan2(axis.length(), change.w)
			if replay.radius > 0:
				var contact: Vector3 = velocity + (axis.normalized() * (angle / dt)).cross(Vector3.DOWN * replay.radius)
				slip = Vector2(contact.x, contact.z).length()
		record_extreme(replay, "peakTurnRate", rad_to_deg(absf(angle)) / dt, step)
		if replay.radius > 0:
			if absf(angle) >= PI - 0.00001:
				replay.invalid.peakSlip = true
			record_extreme(replay, "peakSlip", slip, step)
	replay.rotation = rotation
	replay.velocity = velocity
	replay.dt = dt


func replay_step(replay: Dictionary, step: int) -> void:
	if replay.watches.size():
		watch_step(replay, step)
	var phases: Array = replay.phases
	var target = replay.target
	var present: bool = is_instance_valid(target) and target.is_inside_tree()
	var character: bool = present and (target is CharacterBody3D or target is CharacterBody2D)
	# Sample travel every tick. Identical endpoints can hide a bounce or drift after release.
	if not present:
		replay.gap = true
		warn("Tracked node left the tree during the audit.")
	elif step > 0 and not replay.gap:
		var current = position(target)
		measure_motion(replay, step, current)
		var displacement: float = current.distance_to(replay.previous)
		if displacement > replay.peak:
			replay.peak = displacement
			replay.peak_at = step
		replay.distance += displacement
		replay.previous = current
		replay.min = replay.min.min(current)
		replay.max = replay.max.max(current)
		if character:
			if target.is_on_floor():
				replay.floor_ticks += 1
			elif not replay.has("first_air"):
				replay.first_air = step
			for index in target.get_slide_collision_count():
				var collider = target.get_slide_collision(index).get_collider()
				if is_instance_valid(collider) and collider is Node and collider.is_inside_tree() and replay.contacts.size() < 6:
					var path := path_of(collider)
					if not replay.contacts.has(path):
						replay.contacts.append(path)
	# Checkpoints observe a held action without splitting it or resetting phase totals.
	if replay.checkpoints.has(step):
		var point := {"frame": step}
		if present:
			point.position = vec(position(target))
			if character:
				point.onFloor = target.is_on_floor()
			if target is Node3D:
				point.bounds = framing(target, true)
		else:
			point.missing = true
		if replay.watches.size():
			point.state = replay.trace.state.duplicate()
		if not replay.trace.has("checkpoints"):
			replay.trace.checkpoints = []
		replay.trace.checkpoints.append(point)
	if step != 0 and step != phases[0].end:
		# Stop projecting once this phase's first interior miss is known.
		if present and target is Node3D and not replay.has("cameraMiss"):
			var check := framing(target)
			if check.framing != "inside frame":
				replay.cameraMiss = {"frame": step, "framing": check.framing}
		return
	var before := PackedStringArray()
	if step != 0:
		before = phases.pop_front().actions
	var sample := {"frame": step, "held": before}
	if present:
		sample.position = vec(position(target))
		if target is Node3D:
			sample.bounds = framing(target, true)
		if character:
			sample.onFloor = target.is_on_floor()
	else:
		sample.missing = true
	if replay.has("cameraMiss"):
		sample.cameraMiss = replay.cameraMiss
		replay.erase("cameraMiss")
	if replay.gap:
		sample.incomplete = true
	elif step > 0:
		measure_heading(replay, sample)
		sample.distance = num(replay.distance)
		sample.peakStep = num(replay.peak)
		if not replay.invalid_time and replay.velocity != null and replay.velocity.is_finite():
			sample.endVelocity = vec(replay.velocity)
		sample.motion = {}
		for key in replay.motion:
			if not replay.invalid.has(key) and (key == "maxDrift" or not replay.invalid_time):
				var measured: Dictionary = replay.motion[key]
				sample.motion[key] = {"value": num(measured.value), "tick": measured.tick}
		if replay.peak_at:
			sample.peakAt = replay.peak_at
		if replay.has("first_air"):
			sample.firstAir = replay.first_air
		if replay.watches.size():
			sample.changes = replay.changes
			sample.state = replay.trace.state.duplicate()
		sample.min = vec(replay.min)
		sample.max = vec(replay.max)
		if replay.contacts.size():
			sample.contacts = replay.contacts
		if character:
			sample.floorTicks = replay.floor_ticks
	replay.contacts = []
	replay.distance = 0.0
	replay.peak = 0.0
	replay.peak_at = 0
	replay.motion = {}
	replay.invalid = {}
	replay.invalid_time = false
	if step == 0 or replay.gap:
		replay.velocity = null
		replay.rotation = track_rotation(target) if present else null
	replay.changes = {}
	replay.erase("first_air")
	replay.floor_ticks = 0
	replay.gap = not present
	if present:
		replay.previous = position(target)
		replay.origin = replay.previous
		replay.view = movement_frame(target)
		replay.min = replay.previous
		replay.max = replay.previous
	replay.trace.samples.append(sample)
	var after: PackedStringArray = phases[0].actions if phases.size() else PackedStringArray()
	# Send edges only. A held direction must stay pressed across a jump.
	for action in before + after:
		if before.has(action) != after.has(action):
			var event: InputEvent
			if replay.keys.has(action):
				event = InputEventKey.new()
				event.physical_keycode = replay.keys[action]
				event.keycode = replay.keys[action]
			else:
				event = InputEventAction.new()
				event.action = action
			event.pressed = after.has(action)
			Input.parse_input_event(event)
	# Buffered events otherwise wait for a render frame, which can span several physics steps.
	Input.flush_buffered_events()


# One end-of-run sample. An imported file on disk or an unused preload tells
# us nothing about the scene. Visibility in the tree still needs a camera check.
func mesh_sources(instance: Node, camera: Camera3D = null, materials: Dictionary = {}) -> Dictionary:
	var meshes := instance.find_children("*", "MeshInstance3D", true, false)
	if instance is MeshInstance3D:
		meshes.push_front(instance)
	var models := {}
	var result := {"inTree": 0, "primitives": 0, "models": [], "incomplete": meshes.size() > MAX_BODIES}
	if materials:
		materials.incomplete = result.incomplete
	for node in meshes.slice(0, MAX_BODIES):
		if not node.mesh or not node.is_visible_in_tree() or (camera and not (camera.cull_mask & node.layers)):
			continue
		result.inTree += 1
		# Inspect active resources once at the scene boundary. Never unpack mesh
		# arrays or read textures back from the GPU during replay sampling.
		if materials:
			var count: int = node.mesh.get_surface_count()
			var checked := mini(count, MAX_SURFACES - materials.surfaces)
			if checked < count:
				materials.incomplete = true
			materials.surfaces += checked
			for surface in checked:
				var active: Material = node.get_active_material(surface)
				if active == null:
					materials.unassigned += 1
				elif active is ShaderMaterial:
					materials.shaders += 1
				elif active is BaseMaterial3D:
					if active.albedo_texture:
						materials.albedoMaps += 1
					if active.normal_enabled and active.normal_texture:
						materials.normalMaps += 1
		if node.mesh is PrimitiveMesh:
			result.primitives += 1
		var source: String = node.mesh.resource_path.get_slice("::", 0)
		var parent: Node = node
		while not source.get_extension().to_lower() in ["glb", "gltf", "blend"]:
			if parent == null:
				source = ""
				break
			source = parent.scene_file_path
			parent = parent.get_parent()
		if source.is_empty() or models.has(source):
			continue
		if models.size() >= 12 or source.length() > 240:
			result.incomplete = true
			continue
		models[source] = true
	result.models = models.keys()
	return result


# Project the world bounds of visible meshes into the active camera. A conservative estimate,
# independent of the renderer. Only phase boundaries and checkpoints pay for sight rays.
func framing(target: Node3D, detailed := false) -> Dictionary:
	var camera := target.get_viewport().get_camera_3d()
	var meshes := target.find_children("*", "MeshInstance3D", true, false)
	if target is MeshInstance3D:
		meshes.push_front(target)
	var box := AABB()
	var count := 0
	var culled := 0
	for mesh in meshes.slice(0, MAX_BODIES):
		if not mesh.mesh or not mesh.is_visible_in_tree():
			continue
		if camera and not (camera.cull_mask & mesh.layers):
			culled += 1
			continue
		var part: AABB = mesh.global_transform * mesh.get_aabb()
		box = box.merge(part) if count else part
		count += 1
	var result := {"meshes": count}
	if meshes.size() > MAX_BODIES:
		result.incomplete = true
	if culled:
		result.masked = culled
	if count:
		result.size = vec(box.size)
		result.minY = num(box.position.y)
	if detailed and count:
		var sources := mesh_sources(target, camera)
		result.models = sources.models
		result.primitives = sources.primitives
		if sources.incomplete:
			result.incomplete = true
	if not camera or not count:
		result.framing = "no active Camera3D" if not camera else "no visible MeshInstance3D on camera layers"
		return result
	var viewport := camera.get_viewport().get_visible_rect().size
	var view := camera.get_camera_transform().affine_inverse()
	var rect := Rect2()
	var near := 0
	var far := 0
	for index in 8:
		var corner := box.get_endpoint(index)
		var depth := -(view * corner).z
		if depth < camera.near:
			near += 1
			continue
		if depth > camera.far:
			far += 1
		var uv := camera.unproject_position(corner) / viewport
		rect = rect.expand(uv) if index > 0 else Rect2(uv, Vector2.ZERO)
	if near or far == 8:
		result.framing = "outside depth range" if near == 8 or far == 8 else "crosses near plane"
		return result
	result.screenRect = vec(rect.position) + vec(rect.size)
	var screen := Rect2(Vector2.ZERO, Vector2.ONE)
	result.framing = "outside frame" if not screen.intersects(rect, true) else "clipped bounds" if far or not screen.encloses(rect) else "inside frame"
	if detailed and result.framing == "inside frame":
		result.sight = camera_sight(camera, target, box)
	return result


# A projected box can be inside the frame yet behind a wall. Probe three
# heights against physical bodies with visible geometry. This cannot prove
# pixel visibility (transparent materials, decorative meshes, UI overlays).
func camera_sight(camera: Camera3D, target: Node3D, box: AABB) -> Dictionary:
	var space := target.get_world_3d().direct_space_state
	var blockers := []
	var blocked := 0
	for fraction in [0.2, 0.5, 0.8]:
		var point := box.get_center()
		point.y = box.position.y + box.size.y * fraction
		var origin := camera.project_ray_origin(camera.unproject_position(point))
		var hit := space.intersect_ray(PhysicsRayQueryParameters3D.create(origin, point))
		var body = hit.get("collider")
		if not body is Node3D or body == target or target.is_ancestor_of(body) or body.is_ancestor_of(target):
			continue
		if not body.is_visible_in_tree():
			continue
		var visible := false
		for part in body.find_children("*", "MeshInstance3D", true, false).slice(0, MAX_BODIES):
			if part.mesh and part.is_visible_in_tree() and camera.cull_mask & part.layers:
				visible = true
				break
		if visible:
			blocked += 1
			var blocker := path_of(body)
			if not blockers.has(blocker):
				blockers.append(blocker)
	return {"blocked": blocked, "rays": 3, "blockers": blockers}


func load_scene(path: String) -> Variant:
	if not ResourceLoader.exists(path):
		return "There is no scene at %s." % path
	capture.take()
	var packed = ResourceLoader.load(path)
	# Engine errors name C++ sources, which mean nothing to the scene's author; resource paths stay.
	var logged: Array = capture.take().map(func(entry: Dictionary) -> String: return ("%s:%d: %s" % [entry.file, entry.line, entry.message]) if entry.file.begins_with("res://") else entry.message)
	var detail := (" " + "; ".join(logged.slice(0, 3))) if logged.size() else ""
	if not packed is PackedScene:
		return ("%s did not load as a scene.%s" % [path, detail]) if packed == null else "%s is a %s, not a scene." % [path, packed.get_class()]
	var instance = packed.instantiate()
	if instance == null:
		return "%s could not be instantiated.%s" % [path, " ".join(capture.take().map(func(entry: Dictionary) -> String: return entry.message).slice(0, 3))]
	return instance


func dimension(instance: Node) -> String:
	if instance is Node3D:
		return "3d"
	if instance is CanvasItem:
		return "2d"
	var count_3d := instance.find_children("*", "PhysicsBody3D", true, false).size()
	return "3d" if count_3d >= instance.find_children("*", "PhysicsBody2D", true, false).size() else "2d"


func read_body(node: Node, dim: String) -> Dictionary:
	var shapes: Array[Dictionary] = []
	for owner_id in node.get_shape_owners():
		if node.is_shape_owner_disabled(owner_id):
			continue
		for index in node.shape_owner_get_shape_count(owner_id):
			var shape = node.shape_owner_get_shape(owner_id, index)
			if shape != null:
				shapes.append({"shape": shape, "owner": owner_id})
	var record := {"node": node, "shapes": shapes, "start": position(node), "start_span": span(node, shapes, dim), "window": position(node)}
	record.entry = {"path": path_of(node), "type": node.get_class()}
	if shapes.is_empty():
		record.entry.noCollisionShape = true
	# Read before stepping: physics drops a rigid body's scale from its transform.
	var odd := uneven_scale(node, dim)
	for owner_id in node.get_shape_owners():
		var owner_node = node.shape_owner_get_owner(owner_id)
		if odd.is_empty() and owner_node is Node and owner_node != node:
			odd = uneven_scale(owner_node, dim)
	if odd.size():
		record.entry.nonUniformScale = odd
	return record


func finish_body(record: Dictionary, dim: String, tol: Dictionary, floor_found: Dictionary) -> void:
	var node: Node = record.node
	var entry: Dictionary = record.entry
	var end = position(node)
	var end_span := span(node, record.shapes, dim)
	var rigid := node is RigidBody3D or node is RigidBody2D
	var dynamic: bool = rigid and not node.freeze
	var speed: float = node.linear_velocity.length() if rigid else 0.0
	entry.start = vec(record.start)
	entry.end = vec(end)
	entry.moved = record.start.distance_to(end) > tol.move
	entry.sleeping = rigid and node.sleeping
	var still: bool = record.window.distance_to(end) > tol.move or dynamic and not node.sleeping and speed > tol.speed
	if still:
		entry.stillMoving = true
	var dropped := height(record.start, dim) - height(end, dim)
	var falling := still and height(record.window, dim) > height(end, dim)
	if dropped > tol.fall and falling:
		entry.fellThrough = true
	if floor_found.is_empty():
		return
	var level: float = floor_found.height
	var is_static := node is StaticBody3D or node is StaticBody2D
	# A static body may reach below the floor on purpose (a wall's footing); only one wholly under it is reported.
	if level - end_span.x > tol.depth and (not is_static or end_span.y < level - tol.depth):
		entry.belowFloor = num(level - end_span.x)
	if record.start_span.x >= level - tol.depth and end_span.y < level - tol.depth:
		entry.fellThrough = true


func find_overlaps(instance: Node, records: Array[Dictionary], dim: String, tol: Dictionary) -> Dictionary:
	# Each body's shapes against the space, after the last step. intersect_shape names what a shape
	# touches, a page of PAGE at a time: a full page asks again with those colliders excluded, until a
	# page comes back short (every collider found) or the audit's MAX_QUERIES run out. collide_shape's
	# contacts do not say whose they are, so a pair's depth comes from a collide_shape that excludes
	# every other collider the shape touches, which is only sound once all of them are known: a shape
	# the budget cut short measures nothing, and its pairs stay unverified candidates without a depth.
	# A depth whose contacts filled MAX_CONTACTS is a lower bound (depthAtLeast). Dynamic bodies go
	# first; a body whose shapes were all queried to the end measures its pairs in full, and is not
	# queried against again.
	var space = root.find_world_3d().direct_space_state if dim == "3d" else root.find_world_2d().direct_space_state
	var ordered := records.filter(func(record: Dictionary) -> bool: return not (record.node is StaticBody3D or record.node is StaticBody2D))
	ordered.append_array(records.filter(func(record: Dictionary) -> bool: return record.node is StaticBody3D or record.node is StaticBody2D))
	var processed := {}
	var found := {}
	var tested := 0
	var skipped := 0
	var queries := 0
	var cut: Array[String] = []
	for record in ordered:
		var node: Node = record.node
		var queried_all := true
		var cut_short := false
		# This body's measurements by pair: the deepest exact contact, the deepest of contacts that
		# filled the answer, and whether a shape cut short touched the pair.
		var measured := {}
		for item in record.shapes:
			if not queryable(item.shape):
				queried_all = false
				continue
			var params = PhysicsShapeQueryParameters3D.new() if dim == "3d" else PhysicsShapeQueryParameters2D.new()
			params.shape = item.shape
			params.transform = node.global_transform * node.shape_owner_get_transform(item.owner)
			params.collision_mask = ALL_LAYERS
			var hits: Array = []
			var seen: Array[RID] = [node.get_rid()]
			var enumerated := false
			while queries < MAX_QUERIES:
				params.exclude = seen
				var page: Array = space.intersect_shape(params, PAGE)
				queries += 1
				hits.append_array(page)
				for hit in page:
					if not seen.has(hit.rid):
						seen.append(hit.rid)
				if page.size() < PAGE:
					enumerated = true
					break
			if not enumerated:
				cut_short = true
				if not cut.has(path_of(node)):
					cut.append(path_of(node))
			var done := {}
			for hit in hits:
				var other = hit.collider
				if done.has(hit.rid) or not (other is Node) or other == node or processed.has(other) or not (other == instance or instance.is_ancestor_of(other)) or not interacts(node, other):
					continue
				done[hit.rid] = true
				var names := [path_of(node), path_of(other)]
				names.sort()
				var key := "%s|%s" % names
				if not measured.has(key):
					measured[key] = {"a": names[0], "b": names[1], "related": node.is_ancestor_of(other) or other.is_ancestor_of(node), "exact": -1.0, "lower": -1.0, "unverified": false}
				if not enumerated:
					measured[key].unverified = true
					continue
				if tested >= MAX_PAIRS:
					skipped += 1
					measured[key].unverified = true
					continue
				tested += 1
				var others: Array[RID] = []
				others.assign(seen.filter(func(rid: RID) -> bool: return rid != hit.rid))
				params.exclude = others
				var points: Array = space.collide_shape(params, MAX_CONTACTS)
				var depth := 0.0
				for index in range(0, points.size() - 1, 2):
					depth = maxf(depth, points[index].distance_to(points[index + 1]))
				var bound := "lower" if points.size() / 2 >= MAX_CONTACTS else "exact"
				measured[key][bound] = maxf(measured[key][bound], depth)
		# A body queried to the end measured each of its pairs in full: that replaces what a partial
		# look from the other side said. A partial look only adds to another partial one.
		var whole := queried_all and not cut_short
		for key in measured:
			var mine: Dictionary = measured[key]
			mine.whole = whole
			# Shapes left unqueried (concave, or cut short) may reach deeper: what was measured is a bound.
			if not whole:
				mine.lower = maxf(mine.lower, mine.exact)
				mine.exact = -1.0
				mine.unverified = mine.unverified or cut_short
			var known: Dictionary = found.get(key, {})
			if known.is_empty() or whole and not known.whole:
				found[key] = mine
			elif whole == known.whole:
				known.exact = maxf(known.exact, mine.exact)
				known.lower = maxf(known.lower, mine.lower)
				known.unverified = (known.unverified or mine.unverified) and not whole
		if whole:
			processed[node] = true
	var overlaps := []
	for key in found:
		var pair: Dictionary = found[key]
		var value: float = maxf(pair.exact, pair.lower)
		if value <= tol.depth and not pair.unverified:
			continue
		var entry := {"a": pair.a, "b": pair.b}
		if value > tol.depth:
			entry["depthAtLeast" if pair.lower >= pair.exact else "depth"] = num(value)
		if pair.unverified:
			entry.unverified = true
		if pair.related:
			entry.related = true
		overlaps.append(entry)
	var measure := func(entry: Dictionary) -> float: return entry.get("depth", entry.get("depthAtLeast", -1.0))
	overlaps.sort_custom(func(a: Dictionary, b: Dictionary) -> bool:
		return not a.has("related") and b.has("related") or a.has("related") == b.has("related") and measure.call(a) > measure.call(b))
	if cut.size():
		warn("The overlap check ran out of its %d shape queries before finding everything that touches %s; their pairs are unverified (no depth is claimed for them) and others may be missing." % [MAX_QUERIES, ", ".join(cut.slice(0, 5)) + (" and %d more" % (cut.size() - 5) if cut.size() > 5 else "")])
	return {"overlaps": overlaps, "tested": tested, "skipped": skipped, "incomplete": cut.size() > 0 or skipped > 0}


func queryable(shape: Resource) -> bool:
	# Concave, height-map, boundary and ray shapes cannot be swept against the space as a query; the
	# convex body on the other side of such a pair finds it.
	return not (shape is ConcavePolygonShape3D or shape is HeightMapShape3D or shape is WorldBoundaryShape3D or shape is SeparationRayShape3D
		or shape is ConcavePolygonShape2D or shape is WorldBoundaryShape2D or shape is SeparationRayShape2D)


func interacts(a: Node, b: Node) -> bool:
	# Bodies whose layers and masks never meet pass through each other on purpose.
	var b_layer = b.get("collision_layer")
	var b_mask = b.get("collision_mask")
	if b_layer == null or b_mask == null:
		return true
	return (a.collision_layer & b_mask) != 0 or (b_layer & a.collision_mask) != 0


func find_floor(instance: Node, dim: String) -> Dictionary:
	# The lowest floor surface: the top of the lowest flat or floor-named static shape (also CSG with
	# collision, a TileMapLayer's or GridMap's lowest cells, and an upward world boundary). Lowest, so
	# a body under it is out of the world whatever platforms stand above it.
	var candidates: Array[Dictionary] = []
	var statics: Array[Node] = instance.find_children("*", "StaticBody3D" if dim == "3d" else "StaticBody2D", true, false)
	if instance.is_class("StaticBody3D" if dim == "3d" else "StaticBody2D"):
		statics.push_front(instance)
	for body in statics:
		if body is AnimatableBody3D or body is AnimatableBody2D:
			continue
		for owner_id in body.get_shape_owners():
			if body.is_shape_owner_disabled(owner_id):
				continue
			var owner_node = body.shape_owner_get_owner(owner_id)
			var named := floor_named(body) or owner_node is Node and floor_named(owner_node)
			var xf = body.global_transform * body.shape_owner_get_transform(owner_id)
			for index in body.shape_owner_get_shape_count(owner_id):
				var shape = body.shape_owner_get_shape(owner_id, index)
				if shape is WorldBoundaryShape3D or shape is WorldBoundaryShape2D:
					var up = (xf.basis * shape.plane.normal).normalized() if dim == "3d" else (xf.basis_xform(shape.normal)).normalized()
					if (up.y if dim == "3d" else -up.y) > 0.9:
						candidates.append({"height": height(xf * (shape.plane.normal * shape.plane.d) if dim == "3d" else xf * (shape.normal * shape.distance), dim), "from": path_of(body)})
				elif shape != null:
					add_floor(candidates, shape_points(shape, xf), dim, named, path_of(body))
	if dim == "3d":
		for node in instance.find_children("*", "CSGShape3D", true, false):
			if node.use_collision and node.is_root_shape():
				add_floor(candidates, box_points(node.global_transform, node.get_aabb()), dim, floor_named(node), path_of(node))
		for node in instance.find_children("*", "GridMap", true, false):
			var cells: Array = node.get_used_cells()
			if cells.size():
				var low: Vector3i = cells.reduce(func(best: Vector3i, cell: Vector3i) -> Vector3i: return cell if cell.y < best.y else best, cells[0])
				candidates.append({"height": node.to_global(node.map_to_local(low) + Vector3(0, node.cell_size.y / 2, 0)).y, "from": path_of(node)})
		# Scenery below a platform must not hide a fall through the real floor.
		if candidates.is_empty():
			for node in instance.find_children("*", "MeshInstance3D", true, false):
				if floor_named(node) and node.mesh and node.is_visible_in_tree():
					add_floor(candidates, box_points(node.global_transform, node.get_aabb()), dim, true, path_of(node))
			if candidates.size():
				warn("Only a visual floor was found. A mesh alone cannot support physics bodies. Check its collision shape.")
	else:
		for node in instance.find_children("*", "TileMapLayer", true, false):
			if node.tile_set != null and node.tile_set.get_physics_layers_count() > 0 and node.collision_enabled:
				var used: Rect2i = node.get_used_rect()
				if used.has_area():
					var cell := Vector2i(used.position.x, used.end.y - 1)
					var top: Vector2 = node.to_global(node.map_to_local(cell) - Vector2(0, node.tile_set.tile_size.y / 2.0))
					candidates.append({"height": -top.y, "from": path_of(node)})
	if candidates.is_empty():
		return {}
	return candidates.reduce(func(best: Dictionary, item: Dictionary) -> Dictionary: return item if item.height < best.height else best, candidates[0])


func add_floor(candidates: Array[Dictionary], points: Array, dim: String, named: bool, from: String) -> void:
	if points.is_empty():
		return
	var low: Variant = points[0]
	var high: Variant = points[0]
	for point in points:
		low = low.min(point)
		high = high.max(point)
	var size = high - low
	var width: float = minf(size.x, size.z) if dim == "3d" else size.x
	if named or width > 0.0 and size.y <= FLAT * width:
		candidates.append({"height": high.y if dim == "3d" else -low.y, "from": from})


func floor_named(node: Node) -> bool:
	var name := String(node.name).to_lower()
	return FLOOR_NAMES.any(func(prefix: String) -> bool: return name.begins_with(prefix))


func prepare_navigation(instance: Node, dim: String) -> Dictionary:
	# A region without a baked mesh is baked here, from its own source geometry, so the check can
	# answer; the warning says the game itself has none until it is baked. Returns the state
	# track_navigation follows to see when the map includes the regions.
	var regions: Array = instance.find_children("*", "NavigationRegion3D" if dim == "3d" else "NavigationRegion2D", true, false)
	for region in regions:
		var mesh = region.navigation_mesh if dim == "3d" else region.navigation_polygon
		if mesh != null and mesh.get_polygon_count() > 0:
			continue
		if mesh == null:
			warn("%s has no %s, so it adds no navigation." % [path_of(region), "NavigationMesh" if dim == "3d" else "NavigationPolygon"])
			continue
		if dim == "3d":
			region.bake_navigation_mesh(false)
		else:
			region.bake_navigation_polygon(false)
		warn("%s had no baked polygons; the audit baked them from its source geometry for this check only (%d polygons). Bake it in the editor or at runtime, or the game has no navigation there." % [path_of(region), mesh.get_polygon_count()])
	var server = NavigationServer3D if dim == "3d" else NavigationServer2D
	var map: RID = root.find_world_3d().navigation_map if dim == "3d" else root.find_world_2d().navigation_map
	var built: Array = regions.filter(func(region: Node) -> bool:
		var mesh = region.navigation_mesh if dim == "3d" else region.navigation_polygon
		return region.is_enabled() and mesh != null and mesh.get_polygon_count() > 0 and region.get_navigation_map() == map)
	return {"server": server, "map": map, "regions": regions, "built": built, "ready_at": -1, "ready": built.is_empty()}


func track_navigation(nav: Dictionary) -> void:
	# Path queries answer from the map's last iteration. Each region builds first (its iteration id
	# turns nonzero), and only a later map iteration includes it. Called every physics frame.
	if nav.ready:
		return
	var iteration: int = nav.server.map_get_iteration_id(nav.map)
	if nav.ready_at < 0 and nav.built.all(func(region: Node) -> bool: return nav.server.region_get_iteration_id(region.get_rid()) > 0):
		nav.ready_at = iteration
	nav.ready = nav.ready_at >= 0 and iteration > nav.ready_at


func navigate(instance: Node, dim: String, markers: PackedStringArray, nav: Dictionary, tol: Dictionary) -> Array:
	var server = nav.server
	var map: RID = nav.map
	var regions: Array = nav.regions
	for waited in NAV_FRAMES:
		if nav.ready:
			break
		await physics_frame
		progress_at = Time.get_ticks_msec()
		track_navigation(nav)
	if not nav.ready:
		warn("The navigation map did not include every region within %d physics frames; paths may be missing." % NAV_FRAMES)
	var entries := []
	for index in markers.size() - 1:
		var entry := {"from": markers[index], "to": markers[index + 1], "reachable": false}
		entries.append(entry)
		var from = find_marker(instance, markers[index], dim)
		var to = find_marker(instance, markers[index + 1], dim)
		if from == null or to == null:
			entry.error = "No %s node named %s in the scene." % ["Node3D" if dim == "3d" else "Node2D", markers[index] if from == null else markers[index + 1]]
			continue
		if regions.is_empty() or server.map_get_regions(map).is_empty():
			entry.error = "The scene has no %s with a navigation mesh." % ("NavigationRegion3D" if dim == "3d" else "NavigationRegion2D")
			continue
		var start = from.global_position
		var goal = to.global_position
		# A route runs between the mesh points closest to its ends, so both markers must lie on the mesh
		# (within snap) and the route must begin and end at those points (within reach).
		var route = server.map_get_path(map, start, goal, true, ALL_LAYERS)
		var near_start = server.map_get_closest_point(map, start)
		var near_goal = server.map_get_closest_point(map, goal)
		var start_on: bool = near_start.distance_to(start) <= tol.snap
		var reachable: bool = route.size() > 0 and start_on and near_goal.distance_to(goal) <= tol.snap \
			and route[0].distance_to(near_start) <= tol.reach and route[route.size() - 1].distance_to(near_goal) <= tol.reach
		entry.reachable = reachable
		if reachable:
			var length := 0.0
			for step in range(1, route.size()):
				length += route[step - 1].distance_to(route[step])
			entry.length = num(length)
		else:
			entry.gap = num((route[route.size() - 1] if route.size() else start).distance_to(goal))
			if not start_on:
				entry.gapFrom = num(near_start.distance_to(start))
	return entries


func find_marker(instance: Node, name: String, dim: String) -> Variant:
	var node = instance.get_node_or_null(NodePath(name)) if name.contains("/") else (instance if instance.name == name else instance.find_child(name, true, false))
	return node if node is Node3D and dim == "3d" or node is Node2D and dim == "2d" else null


func span(node: Node, shapes: Array[Dictionary], dim: String) -> Vector2:
	# The lowest and highest heights the body's shapes reach (its origin when it has none).
	var points := []
	for item in shapes:
		points.append_array(shape_points(item.shape, node.global_transform * node.shape_owner_get_transform(item.owner)))
	if points.is_empty():
		points.append(position(node))
	var heights: Array = points.map(func(point: Variant) -> float: return height(point, dim))
	return Vector2(heights.min(), heights.max())


func shape_points(shape: Resource, xf: Variant) -> Array:
	# World-space points whose extremes are the shape's: exact for boxes, rectangles, spheres, circles,
	# capsules and polygons, sampled for cylinders.
	if shape is BoxShape3D:
		return box_points(xf, AABB(-shape.size / 2, shape.size))
	if shape is SphereShape3D:
		return around([xf.origin], shape.radius * largest(xf.basis.get_scale()), true)
	if shape is CapsuleShape3D:
		return around([xf * Vector3(0, shape.height / 2 - shape.radius, 0), xf * Vector3(0, shape.radius - shape.height / 2, 0)], shape.radius * largest(xf.basis.get_scale()), true)
	if shape is CylinderShape3D:
		var rim := []
		for k in 16:
			var angle := TAU * k / 16
			for y in [-shape.height / 2, shape.height / 2]:
				rim.append(xf * Vector3(cos(angle) * shape.radius, y, sin(angle) * shape.radius))
		return rim
	if shape is ConvexPolygonShape3D:
		return Array(shape.points).map(func(point: Vector3) -> Vector3: return xf * point)
	if shape is ConcavePolygonShape3D:
		return Array(shape.get_faces()).map(func(point: Vector3) -> Vector3: return xf * point)
	if shape is HeightMapShape3D:
		return box_points(xf, AABB(Vector3(-(shape.map_width - 1) / 2.0, shape.get_min_height(), -(shape.map_depth - 1) / 2.0), Vector3(shape.map_width - 1, shape.get_max_height() - shape.get_min_height(), shape.map_depth - 1)))
	if shape is SeparationRayShape3D:
		return [xf.origin, xf * Vector3(0, 0, shape.length)]
	if shape is WorldBoundaryShape3D or shape is WorldBoundaryShape2D:
		return []
	if shape is CircleShape2D:
		return around([xf.origin], shape.radius * largest(xf.get_scale()), false)
	if shape is CapsuleShape2D:
		return around([xf * Vector2(0, shape.height / 2 - shape.radius), xf * Vector2(0, shape.radius - shape.height / 2)], shape.radius * largest(xf.get_scale()), false)
	if shape is ConvexPolygonShape2D:
		return Array(shape.points).map(func(point: Vector2) -> Vector2: return xf * point)
	if shape is ConcavePolygonShape2D:
		return Array(shape.segments).map(func(point: Vector2) -> Vector2: return xf * point)
	if shape is SegmentShape2D:
		return [xf * shape.a, xf * shape.b]
	if shape is SeparationRayShape2D:
		return [xf.origin, xf * Vector2(0, shape.length)]
	if shape is Shape2D:
		var rect: Rect2 = shape.get_rect()
		return [xf * rect.position, xf * Vector2(rect.end.x, rect.position.y), xf * rect.end, xf * Vector2(rect.position.x, rect.end.y)]
	return [xf.origin]


func box_points(xf: Transform3D, box: AABB) -> Array:
	var corners := []
	for k in 8:
		corners.append(xf * box.get_endpoint(k))
	return corners


func around(centers: Array, radius: float, three: bool) -> Array:
	var axes := [Vector3.RIGHT, Vector3.LEFT, Vector3.UP, Vector3.DOWN, Vector3.FORWARD, Vector3.BACK] if three else [Vector2.RIGHT, Vector2.LEFT, Vector2.UP, Vector2.DOWN]
	var points := []
	for center in centers:
		for axis in axes:
			points.append(center + axis * radius)
	return points


func largest(scale: Variant) -> float:
	var values: Array = [absf(scale.x), absf(scale.y)] + ([absf(scale.z)] if scale is Vector3 else [])
	return values.max()


func uneven_scale(node: Node, dim: String) -> Array:
	var scale = node.global_basis.get_scale().abs() if dim == "3d" else node.global_scale.abs()
	var values: Array = [scale.x, scale.y] + ([scale.z] if dim == "3d" else [])
	return vec(scale) if values.max() - values.min() > 1e-3 * values.max() else []


func position(node: Node) -> Variant:
	return node.global_position


func height(point: Variant, dim: String) -> float:
	return point.y if dim == "3d" else -point.y


func path_of(node: Node) -> String:
	return "." if node == scene_root else String(scene_root.get_path_to(node))


func num(value: float) -> float:
	var rounded := snappedf(value, 0.0001)
	return 0.0 if is_zero_approx(rounded) else rounded


func vec(value: Variant) -> Array:
	return [num(value.x), num(value.y), num(value.z)] if value is Vector3 else [num(value.x), num(value.y)]


func warn(message: String) -> void:
	if warnings.size() < MAX_WARNINGS and not warnings.has(message):
		warnings.append(message)


func own_path() -> String:
	return get_script().resource_path


func finish(report: Dictionary) -> void:
	if finished:
		return
	finished = true
	OS.remove_logger(capture)
	if report.has("error"):
		report = {"scene": report.scene, "error": report.error}
	var file := FileAccess.open(out_path, FileAccess.WRITE) if out_path != "" else null
	if file == null:
		printerr("NurelCode's Godot audit could not write its report to \"%s\": %s" % [out_path, report.get("error", error_string(FileAccess.get_open_error()))])
	else:
		file.store_string(JSON.stringify(report))
		file.close()
	quit()
