extends Node3D
# A scene script with a bug: the audit reports its error as a warning and carries on.


func _ready() -> void:
	var missing: Node = get_node_or_null("Missing")
	missing.queue_free()
