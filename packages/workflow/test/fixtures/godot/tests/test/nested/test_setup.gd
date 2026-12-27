extends RefCounted


func before_all() -> void:
	var settings := {}
	settings.missing.call()


func test_skipped_after_failed_setup(t) -> void:
	t.fail("tests after a failed before_all do not run")
