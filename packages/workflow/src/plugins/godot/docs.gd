extends SceneTree

# workflow_godot docs (./docs.js): the descriptions of Godot's class reference, which --doctool leaves
# empty in a release build. The editor ships them in its binary and writes them to its help cache
# (editor_doc_cache-*.res) when it starts; this reads that cache (the first argument) and writes each
# class's brief description, keywords and deprecation, and the start of each member's description
# and its deprecation, as JSON to the second argument. Exits 1 when the cache held no classes.

const SECTIONS := ["methods", "properties", "signals", "constants", "annotations", "constructors"]


func _initialize() -> void:
	var args := OS.get_cmdline_user_args()
	var cache := ResourceLoader.load(args[0], "", ResourceLoader.CACHE_MODE_IGNORE)
	var classes := {}
	for item in (cache.get_meta("classes", []) if cache else []):
		if not item is Dictionary or not item.has("name"):
			continue
		var members := {}
		for section in SECTIONS:
			for member in item.get(section, []):
				if member is Dictionary and member.has("name") and not members.has(member["name"]):
					members[member["name"]] = [str(member.get("description", "")).left(600), member.get("deprecated")]
		classes[item["name"]] = {
			"brief": str(item.get("brief_description", "")),
			"keywords": str(item.get("keywords", "")),
			"deprecated": item.get("deprecated"),
			"members": members,
		}
	var file := FileAccess.open(args[1], FileAccess.WRITE)
	file.store_string(JSON.stringify(classes))
	file.close()
	quit(0 if classes else 1)
