extends RefCounted

var calls: Array[String] = []


func before_all() -> void:
	calls.append("before_all")


func before_each() -> void:
	calls.append("before_each")


func after_each() -> void:
	calls.append("after_each")


func test_adds(t) -> void:
	t.eq(1 + 1, 2)
	t.near(0.1 + 0.2, 0.3)
	t.ok(true)


func test_compares_mixed_types(t) -> void:
	t.eq(1, "1", "an int is not a string")


func test_hooks_ran_in_order(t) -> void:
	t.eq(calls, ["before_all", "before_each", "after_each", "before_each", "after_each", "before_each"])


func test_without_t() -> void:
	pass


func test_keeps_the_first_failure(t) -> void:
	t.near(Vector2(1, 1), Vector2(1, 1.5), 0.1, "vectors")
	t.fail("only the first failure is kept")
