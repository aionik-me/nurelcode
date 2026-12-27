------------------------------ MODULE Swarm -------------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Fixed
VARIABLES epoch, enabled, owner, paused, shown, attempted, running, stale
vars == <<epoch, enabled, owner, paused, shown, attempted, running, stale>>

(* Two observers (task start and keeper) can propose the same approach.
   One spare slot, two independent approaches, at most one off/on cycle.
   Keep the attempted set even after a report and a new enable epoch. *)
Observers == {"start", "keeper"}
Methods == {"alternative", "counterexample"}
Ready == enabled /\ owner /\ ~paused
Init ==
  /\ epoch = 1 /\ enabled = TRUE /\ owner = TRUE /\ paused = FALSE
  /\ shown = [i \in Observers |-> <<>>]
  /\ attempted = {} /\ running = {} /\ stale = FALSE

Observe(i,m) ==
  /\ Ready /\ running = {} /\ m \notin attempted /\ shown[i] = <<>>
  /\ shown' = [shown EXCEPT ![i] = <<epoch,m>>]
  /\ UNCHANGED <<epoch, enabled, owner, paused, attempted, running, stale>>

Consume(i) ==
  /\ shown[i] # <<>>
  /\ LET m == shown[i][2]
         valid == Ready /\ shown[i][1] = epoch /\ m \notin attempted /\ running = {}
         admit == ~Fixed \/ valid
     IN /\ shown' = [shown EXCEPT ![i] = <<>>]
        /\ running' = IF admit THEN running \cup {m} ELSE running
        /\ attempted' = IF admit THEN attempted \cup {m} ELSE attempted
        /\ stale' = (stale \/ (admit /\ ~valid))
  /\ UNCHANGED <<epoch, enabled, owner, paused>>

Change ==
  /\ \/ /\ enabled /\ epoch = 1 /\ enabled' = FALSE
        /\ UNCHANGED <<epoch, owner, paused>>
     \/ /\ ~enabled /\ enabled' = TRUE /\ epoch' = 2
        /\ UNCHANGED <<owner, paused>>
     \/ /\ owner /\ owner' = FALSE /\ UNCHANGED <<epoch, enabled, paused>>
     \/ /\ ~paused /\ paused' = TRUE /\ UNCHANGED <<epoch, enabled, owner>>
  /\ UNCHANGED <<shown, attempted, running, stale>>

Deliver ==
  /\ running # {} /\ running' = {}
  /\ UNCHANGED <<epoch, enabled, owner, paused, shown, attempted, stale>>

Inspect == \E i \in Observers, m \in Methods : Observe(i,m)
Next == Inspect \/ (\E i \in Observers : Consume(i)) \/ Deliver \/ Change \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars /\ WF_vars(Deliver) /\ WF_vars(Inspect)
        /\ (\A i \in Observers : WF_vars(Consume(i)))
Safety == ~stale /\ Cardinality(running) <= 1 /\ running \subseteq attempted
Progress == <>[](running = {} /\ (~Ready \/ attempted = Methods))
=============================================================================
