extends Node
# A test that resumes after its timeout: the runner must stop rather than run after_each, the next
# test or after_all beside it. Each prints if it ran.


func after_each() -> void:
	print("after_each ran beside the timed-out test")


func after_all() -> void:
	print("after_all ran beside the timed-out test")


func test_resumes_late(_t) -> void:
	await get_tree().create_timer(3.0).timeout
	print("the timed-out test resumed")


func test_after(t) -> void:
	t.ok(true)
