extends RefCounted


func test_not_collected(t) -> void:
	t.fail("a folder holding .gdignore is skipped")
