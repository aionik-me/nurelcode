extends Node

var late := false


func before_each() -> void:
	late = false


func test_first_times_out(_t) -> void:
	await get_tree().create_timer(3.0).timeout
	late = true


func test_second_is_not_changed_by_the_timed_out_test(t) -> void:
	await get_tree().create_timer(0.25).timeout
	t.ok(not late, "the first test resumed after its timeout and changed this test's fixture")
