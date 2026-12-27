extends SceneTree

# workflow_godot's compile check (src/plugins/godot/run.js): each res:// path in the file named
# after --, one per line, is loaded fresh (never from the cache), so Godot parses and type-checks a
# script and resolves a scene's resources, printing each error with its file and line. A scene is
# loaded, never instantiated. The marker after each path goes to stderr as Godot's errors do, so the
# errors before it are that path's. Then each res:// path in the second file (what the scripts and
# scenes load) is asked of ResourceLoader, which finds an asset only once it is imported, and
# answered with a NURELCODE_REF marker.

func _initialize() -> void:
	var args := OS.get_cmdline_user_args()
	for path in FileAccess.get_file_as_string(args[0]).split("\n", false):
		var loaded := ResourceLoader.load(path, "", ResourceLoader.CACHE_MODE_IGNORE)
		# Loading can succeed even when the scene cannot be instantiated or exported.
		# Inspect its stored root without executing any project constructors.
		if loaded is PackedScene:
			var state := (loaded as PackedScene).get_state()
			if state.get_node_count() == 0 or not state.get_node_path(0, true).is_empty():
				printerr("ERROR: Invalid scene root. The first node cannot specify a parent. Use parent=\".\" on its direct children.")
				loaded = null
		printerr("NURELCODE_CHECK %s %s" % ["ok" if loaded != null else "failed", path])
	if args.size() > 1:
		for path in FileAccess.get_file_as_string(args[1]).split("\n", false):
			printerr("NURELCODE_REF %s %s" % ["ok" if ResourceLoader.exists(path) else "missing", path])
	quit(0)
