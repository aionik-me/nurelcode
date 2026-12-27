--------------------------- MODULE Approvals ---------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Policy
VARIABLES stage, records, starts, changed
vars == <<stage, records, starts, changed>>
Callers == {1, 2}
Init ==
  /\ stage = [i \in Callers |-> "inspect"]
  /\ records = {} /\ starts = {} /\ changed = FALSE

Inspect(i) ==
  /\ stage[i] = "inspect"
  /\ stage' = [stage EXCEPT ![i] = IF records = {} THEN "publish" ELSE "duplicate"]
  /\ UNCHANGED <<records, starts, changed>>

Publish(i) ==
  /\ stage[i] = "publish"
  /\ LET accept == Policy = "unchecked" \/ records = {} IN
       /\ records' = IF accept THEN records \cup {i} ELSE records
       /\ stage' = [stage EXCEPT ![i] = IF accept THEN "pending" ELSE "duplicate"]
  /\ UNCHANGED <<starts, changed>>

Decide(i) ==
  /\ stage[i] = "pending"
  /\ \E decision \in {"grant", "approve", "deny"} :
       stage' = [stage EXCEPT ![i] = decision]
  /\ UNCHANGED <<records, starts, changed>>

Edit ==
  /\ ~changed /\ changed' = TRUE
  /\ UNCHANGED <<stage, records, starts>>

Start(i) ==
  /\ stage[i] \in {"grant", "approve"}
  /\ LET valid == ~changed \/ (Policy = "grant" /\ stage[i] = "grant") IN
       /\ starts' = IF valid THEN starts \cup {i} ELSE starts
       /\ stage' = [stage EXCEPT ![i] = IF ~valid THEN "stale" ELSE IF changed THEN "bad" ELSE "running"]
  /\ UNCHANGED <<records, changed>>

Finish(i) ==
  /\ stage[i] = "running"
  /\ \E outcome \in {"completed", "unknown"} : stage' = [stage EXCEPT ![i] = outcome]
  /\ UNCHANGED <<records, starts, changed>>

Done == \A i \in Callers : stage[i] \in {"completed","unknown","duplicate","deny","stale","bad"}
Next == (\E i \in Callers : Inspect(i) \/ Publish(i) \/ Decide(i) \/ Start(i) \/ Finish(i))
        \/ Edit \/ (Done /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Safety == /\ Cardinality(records) <= 1 /\ Cardinality(starts) <= 1
          /\ \A i \in Callers : stage[i] # "bad"
          /\ Done => Cardinality(records) = 1
Progress == <>Done
=============================================================================
