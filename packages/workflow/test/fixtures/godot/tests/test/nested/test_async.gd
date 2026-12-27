extends Node

var readied := false


func _ready() -> void:
	readied = true


func test_ready_ran_in_tree(t) -> void:
	t.ok(readied and is_inside_tree(), "the runner adds a Node test under root")


func test_awaits_a_timer(t) -> void:
	await get_tree().create_timer(0.05).timeout
	t.eq(get_tree(), t.tree)


func test_script_error(t) -> void:
	var missing: Node = get_node_or_null("Missing")
	missing.queue_free()
	t.ok(true)


func test_error_after_await(t) -> void:
	await get_tree().process_frame
	var items := []
	t.ok(items[3] == null)
