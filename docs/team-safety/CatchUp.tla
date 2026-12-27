------------------------------ MODULE CatchUp ------------------------------
CONSTANT Policy
VARIABLES phase, claimed, journal, moved, expired
vars == <<phase, claimed, journal, moved, expired>>

(* A different task just merged. Private catch-up persists a reservation,
   then claims the task, then publishes its own Git journal. *)
Init ==
  /\ phase = "reserved" /\ claimed = FALSE /\ journal = FALSE /\ moved = TRUE /\ expired = FALSE
Claim ==
  /\ phase = "reserved" /\ ~claimed /\ claimed' = TRUE
  /\ UNCHANGED <<phase, journal, moved, expired>>
Prepare ==
  /\ phase = "reserved" /\ claimed /\ ~journal /\ journal' = TRUE
  /\ UNCHANGED <<phase, claimed, moved, expired>>
Crash ==
  /\ phase = "reserved" /\ phase' = "restart"
  /\ UNCHANGED <<claimed, journal, moved, expired>>
RestoreBase ==
  /\ phase = "restart" /\ moved /\ moved' = FALSE
  /\ UNCHANGED <<phase, claimed, journal, expired>>
Deadline ==
  /\ phase = "restart" /\ ~expired /\ expired' = TRUE
  /\ UNCHANGED <<phase, claimed, journal, moved>>
Sweep ==
  /\ phase = "restart"
  /\ phase' = CASE Policy = "deadline" /\ expired -> "skipped"
                [] (Policy # "deadline" \/ ~expired) /\ journal -> "held"
                [] ~journal /\ ~expired /\ moved -> "rebase"
                [] ~journal /\ ~expired /\ ~moved /\ Policy = "restore" -> "skipped"
                [] OTHER -> "queued"
  /\ claimed' = IF phase' = "queued" THEN FALSE ELSE claimed
  /\ UNCHANGED <<journal, moved, expired>>
Attempt ==
  /\ phase = "queued"
  /\ phase' = IF moved THEN "timeout" ELSE "merge"
  /\ UNCHANGED <<claimed, journal, moved, expired>>
Done == phase \in {"merge", "timeout", "held", "rebase", "skipped"}
Next == Claim \/ Prepare \/ Crash \/ RestoreBase \/ Deadline \/ Sweep \/ Attempt
        \/ (Done /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Safety == /\ phase # "skipped"
          /\ journal => claimed /\ phase \notin {"queued", "merge", "timeout", "rebase"}
          /\ phase = "merge" => ~moved
          /\ phase = "timeout" => moved /\ expired
          /\ phase = "rebase" => moved /\ ~expired
Progress == <>Done
=============================================================================
