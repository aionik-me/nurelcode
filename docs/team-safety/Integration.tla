--------------------------- MODULE Integration ---------------------------
EXTENDS Naturals
CONSTANT Fixed
VARIABLES phase, branch, files, ref, crashed, interference
vars == <<phase, branch, files, ref, crashed, interference>>

Init ==
  /\ phase = "checked" /\ branch = "target" /\ files = "base"
  /\ ref = "base" /\ crashed = FALSE /\ interference = "none"
Checkout ==
  /\ phase = "checked" /\ phase' = "applied" /\ files' = "candidate"
  /\ UNCHANGED <<branch, ref, crashed, interference>>
Interfere ==
  /\ phase = "applied" /\ interference = "none"
  /\ interference' \in {"switch", "edit", "move"}
  /\ branch' = IF interference' = "switch" THEN "other" ELSE branch
  /\ files' = IF interference' = "edit" THEN "user" ELSE files
  /\ ref' = IF interference' = "move" THEN "other" ELSE ref
  /\ UNCHANGED <<phase, crashed>>
Crash ==
  /\ phase = "applied" /\ ~crashed /\ crashed' = TRUE
  /\ UNCHANGED <<phase, branch, files, ref, interference>>

(* The last observation and update form one abstract step. Changes AFTER
   observation are outside this boundary. Git compares the old ref itself. *)
Advance ==
  /\ phase = "applied"
  /\ LET exact == branch = "target" /\ files = "candidate"
         allowed == ref = "base" /\ (exact \/ ~(Fixed \/ crashed))
     IN /\ ref' = IF allowed THEN "candidate" ELSE ref
        /\ phase' = IF allowed /\ exact THEN "merged" ELSE "unknown"
  /\ UNCHANGED <<branch, files, crashed, interference>>
Done == phase \in {"merged", "unknown"}
Next == Checkout \/ Interfere \/ Crash \/ Advance \/ (Done /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Safety == /\ ref = "candidate" => phase = "merged" /\ interference = "none"
          /\ interference = "edit" => files = "user"
          /\ interference = "move" => ref = "other"
          /\ phase = "unknown" => interference # "none"
Progress == <>Done
=============================================================================
