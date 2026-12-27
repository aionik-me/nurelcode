extends RefCounted
# Not a test file: only test_*.gd files are run.


func test_not_collected(t) -> void:
	t.fail("helper.gd is not a test file")
