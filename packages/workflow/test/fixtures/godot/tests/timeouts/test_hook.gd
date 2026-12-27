extends Node
# A before_each that resumes after its timeout: the runner stops rather than run the next test or
# after_all beside it.


func before_each() -> void:
	await get_tree().create_timer(3.0).timeout
	print("the timed-out before_each resumed")


func after_all() -> void:
	print("after_all ran beside the timed-out hook")


func test_first(t) -> void:
	t.ok(true)


func test_second(t) -> void:
	t.ok(true)
