--------------------------- MODULE Recovery ---------------------------
EXTENDS Naturals
CONSTANT Fixed
VARIABLES phase, changed, crashed, child, linked, starts, required
vars == <<phase, changed, crashed, child, linked, starts, required>>

(* One history-blocked task and one durable recovery token. The fresh
   session must retain the parent's hard routing constraints and charge. *)
Init ==
  /\ phase = "intent" /\ changed = FALSE /\ crashed = FALSE
  /\ child = FALSE /\ linked = FALSE /\ starts = 0
  /\ required \in {{"pin"}, {"vision"}, {"window"}, {"pin","vision","window"}}

Cancel ==
  /\ phase = "intent" /\ phase' = "cancelled"
  /\ UNCHANGED <<changed, crashed, child, linked, starts, required>>
Reconfigure ==
  /\ ~changed /\ ~child /\ changed' = TRUE
  /\ UNCHANGED <<phase, crashed, child, linked, starts, required>>
Create ==
  /\ phase = "cancelled" /\ ~child
  /\ LET refuse == changed /\ Fixed IN
       /\ child' = ~refuse
       /\ phase' = IF refuse THEN "held" ELSE "admitted"
       /\ required' = IF Fixed THEN required ELSE {}
  /\ UNCHANGED <<changed, crashed, linked, starts>>
Crash ==
  /\ phase \in {"admitted", "linked"} /\ ~crashed
  /\ crashed' = TRUE /\ phase' = "sweep"
  /\ UNCHANGED <<changed, child, linked, starts, required>>
Recover ==
  /\ phase = "sweep"
  /\ phase' = IF linked THEN "linked" ELSE IF child THEN "admitted" ELSE "cancelled"
  /\ UNCHANGED <<changed, crashed, child, linked, starts, required>>
Link ==
  /\ phase = "admitted" /\ phase' = "linked" /\ linked' = TRUE
  /\ UNCHANGED <<changed, crashed, child, starts, required>>
Run ==
  /\ phase = "linked" /\ starts' = starts + 1 /\ phase' = "running"
  /\ UNCHANGED <<changed, crashed, child, linked, required>>
Done == phase \in {"running", "held"}
Next == Cancel \/ Reconfigure \/ Create \/ Crash \/ Recover \/ Link \/ Run \/ (Done /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Safety == /\ child => (required # {} /\ ~changed)
          /\ linked => child
          /\ starts <= 1
          /\ phase = "held" => changed
Progress == <>Done
=============================================================================
