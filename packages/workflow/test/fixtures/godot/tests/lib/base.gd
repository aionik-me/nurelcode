extends RefCounted
# A base whose test the scripts extending it inherit (not a test file itself).


func test_inherited(t) -> void:
	t.ok(true)
