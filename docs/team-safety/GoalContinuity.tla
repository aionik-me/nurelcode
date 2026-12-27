--------------------------- MODULE GoalContinuity ---------------------------
EXTENDS Naturals
CONSTANT Policy
VARIABLES goal, plan, checks, task, phase, seen, paused, ask, change, wakes
vars == <<goal, plan, checks, task, phase, seen, paused, ask, change, wakes>>

(* One ledger, one plan bound to G1, one possible user replacement and
   two quiet replies per unchanged goal. A wake continues its own goal. *)
Init ==
  /\ goal = 1 /\ plan \in {"draft", "active", "stale", "settled"}
  /\ checks = "open" /\ task \in {"busy", "idle"}
  /\ phase = "watch" /\ seen = <<>> /\ paused \in BOOLEAN
  /\ ask = FALSE /\ change = FALSE /\ wakes = 0

Outstanding == goal = 1 /\ plan # "settled"
Ready == checks = "pass" /\ task = "idle" /\ ~Outstanding
View == <<goal, checks, task, IF Policy = "unbound" THEN "" ELSE plan, paused>>
Finish == IF Policy = "criteria" THEN checks = "pass" ELSE Ready

Evidence ==
  /\ phase \in {"watch", "reserved"} /\ checks = "open"
  /\ checks' \in {"pass", "fail"}
  /\ UNCHANGED <<goal, plan, task, phase, seen, paused, ask, change, wakes>>
Change ==
  /\ phase \in {"watch", "reserved"} /\ ~change /\ change' = TRUE
  /\ \/ /\ goal' = 2 /\ checks' = "open" /\ UNCHANGED <<plan, task, paused>>
     \/ /\ plan' = "settled" /\ UNCHANGED <<goal, checks, task, paused>>
     \/ /\ checks' = "stale" /\ UNCHANGED <<goal, plan, task, paused>>
     \/ /\ task' = "idle" /\ UNCHANGED <<goal, plan, checks, paused>>
     \/ /\ paused' = TRUE /\ UNCHANGED <<goal, plan, checks, task>>
  /\ wakes' = IF goal' # goal THEN 0 ELSE wakes
  /\ UNCHANGED <<phase, seen, ask>>
Observe ==
  /\ phase = "watch" /\ seen' = View
  /\ phase' = IF Finish THEN "done" ELSE IF paused \/ task = "busy" \/ wakes = 2 THEN "held" ELSE "reserved"
  /\ UNCHANGED <<goal, plan, checks, task, paused, ask, change, wakes>>
Validate ==
  /\ phase = "reserved"
  /\ phase' = IF seen = View THEN "wake" ELSE "watch"
  /\ wakes' = IF seen = View THEN wakes + 1 ELSE wakes
  /\ UNCHANGED <<goal, plan, checks, task, seen, paused, ask, change>>
(* checks is the last outstanding main obligation. Removing its ledger
   entry cannot change the underlying requested deliverable. *)
Agent ==
  /\ phase = "wake"
  /\ phase' = "watch"
  /\ ask' = (Policy = "replace")
  /\ UNCHANGED <<goal, plan, checks, task, seen, paused, change, wakes>>

DropLast ==
  /\ phase = "wake" /\ Policy = "narrow" /\ checks # "pass" /\ ~Outstanding
  /\ phase' = "done"
  /\ UNCHANGED <<goal, plan, checks, task, seen, paused, ask, change, wakes>>

Terminal == phase \in {"done", "held"}
Next == Evidence \/ Change \/ Observe \/ Validate \/ Agent \/ DropLast \/ (Terminal /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Safety ==
  /\ phase = "done" => Ready
  /\ phase = "held" => (paused \/ task = "busy" \/ wakes = 2)
  /\ phase = "wake" => (~Ready /\ ~paused /\ task = "idle" /\ seen[1] = goal)
  /\ ~ask /\ wakes <= 2
Progress == <>Terminal
=============================================================================
