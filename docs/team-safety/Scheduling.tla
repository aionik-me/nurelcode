--------------------------- MODULE Scheduling ---------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Fixed
VARIABLES route, specialist, pinned, phase, chosen, owner, changed
vars == <<route, specialist, pinned, phase, chosen, owner, changed>>

(* Two simultaneous requests. Coder 1 is preferred, coder 2 is a ready
   substitute within the permission boundary. A named Require cannot move. *)
Tasks == {1, 2}
Init ==
  /\ route \in {"ready", "busy", "offline"}
  /\ specialist \in BOOLEAN
  /\ pinned \in BOOLEAN
  /\ phase = [i \in Tasks |-> "plan"]
  /\ chosen = [i \in Tasks |-> 0]
  /\ owner = [c \in Tasks |-> 0]
  /\ changed = FALSE

Eligible(c) == owner[c] = 0 /\
  IF c = 2 THEN ~pinned
  ELSE route # "offline" \/ ~(Fixed \/ specialist \/ pinned)

Plan(i) ==
  /\ phase[i] = "plan"
  /\ LET alternate == Eligible(2) /\ (~Eligible(1) \/ (route = "busy" /\ (Fixed \/ specialist)))
         pick == IF alternate THEN 2 ELSE IF Eligible(1) THEN 1 ELSE 0
     IN /\ chosen' = [chosen EXCEPT ![i] = pick]
        /\ phase' = [phase EXCEPT ![i] = IF pick = 0 THEN "held" ELSE "check"]
  /\ UNCHANGED <<route, specialist, pinned, owner, changed>>

Outage ==
  /\ ~changed /\ route # "offline"
  /\ \E i \in Tasks : phase[i] = "check"
  /\ changed' = TRUE /\ route' = "offline"
  /\ UNCHANGED <<specialist, pinned, phase, chosen, owner>>

Admit(i) ==
  /\ phase[i] = "check"
  /\ LET c == chosen[i]
         unavailable == c = 1 /\ route = "offline"
         result == IF owner[c] # 0 THEN "plan"
                   ELSE IF unavailable THEN (IF Fixed THEN "held" ELSE "bad")
                   ELSE "run"
     IN /\ phase' = [phase EXCEPT ![i] = result]
        /\ owner' = IF result = "run" THEN [owner EXCEPT ![c] = i] ELSE owner
  /\ UNCHANGED <<route, specialist, pinned, changed, chosen>>

Done == \A i \in Tasks : phase[i] \in {"held", "run", "bad"}
Next == (\E i \in Tasks : Plan(i) \/ Admit(i)) \/ Outage \/ (Done /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Safety ==
  /\ \A i \in Tasks : phase[i] # "bad"
  /\ \A i \in Tasks : phase[i] = "run" => owner[chosen[i]] = i /\ (~pinned \/ chosen[i] = 1)
  /\ (Done /\ ~changed /\ route = "ready" /\ ~pinned) =>
       Cardinality({i \in Tasks : phase[i] = "run"}) = 2
Progress == <>Done
=============================================================================
