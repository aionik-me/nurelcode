----------------------------- MODULE Locality -----------------------------
EXTENDS Naturals, Sequences, FiniteSets, TLC

\* Admission for a single contended backend. Queue order is ticket order.
\* Main is independent. Ticket owners 1 and 2 are review and an ordinary
\* worker (including a different route). Only 3..Sessions are long coder
\* turns on the same route. Arrival is entry to the eligible queue.
\* One slot is serialized to maximize contention. Neither the gateway nor
\* a worker is required to make progress before any fixed deadline.
CONSTANTS Sessions, Bound, Fair
Jobs == 1..Sessions
Coders == Jobs \ {1, 2}
VARIABLES q, skips, warm, active, cold
vars == <<q, skips, warm, active, cold>>
Pending == {q[i] : i \in 1..Len(q)}
Remove(j) == SelectSeq(q, LAMBDA x : x # j)
Clear(j) == [skips EXCEPT ![j] = 0]
Init == /\ q = <<>>
        /\ skips = [j \in Jobs |-> 0]
        /\ warm = 0
        /\ active = 0
        /\ cold \in BOOLEAN

Arrive(j) ==
    /\ j # active /\ j \notin Pending
    /\ q' = Append(q, j)
    /\ UNCHANGED <<skips, active, warm, cold>>

\* Cancellation, deadline expiry and process death all invalidate tickets.
\* Pruning never spends or resets bypass credit for a surviving waiter.
Withdraw(j) ==
    /\ j \in Pending
    /\ q' = Remove(j)
    /\ skips' = Clear(j)
    /\ UNCHANGED <<active, warm, cold>>

Ahead(j) == UNION { {q[i] : i \in 1..(k-1)} : k \in {n \in 1..Len(q) : q[n] = j} }

Select ==
    IF cold /\ warm \in Pending /\ Ahead(warm) \subseteq Coders
       /\ (~Fair \/ \A j \in Ahead(warm) : skips[j] < Bound)
    THEN warm ELSE Head(q)

Dispatch ==
    /\ active = 0 /\ q # <<>>
    /\ active' = Select
    /\ q' = Remove(active')
    /\ skips' = [j \in Jobs |->
          IF j = active' THEN 0
          ELSE IF j \in Ahead(active') /\ skips[j] < Bound THEN skips[j] + 1
          ELSE skips[j]]
    /\ UNCHANGED <<warm, cold>>

\* A failed worker leaves no reliable warm session. Pressure can change
\* independently on every release. The gateway grants the next slot eventually.
Release ==
    /\ active # 0
    /\ warm' \in IF active \in Coders THEN {active, 0} ELSE {warm, 0}
    /\ active' = 0
    /\ cold' \in BOOLEAN
    /\ UNCHANGED <<q, skips>>

Next == Dispatch \/ Release \/ (\E j \in Jobs : Arrive(j) \/ Withdraw(j))
Spec == Init /\ [][Next]_vars /\ WF_vars(Release) /\ WF_vars(Dispatch)

Safe ==
    /\ Pending \subseteq Jobs /\ Len(q) = Cardinality(Pending)
    /\ active \in (Jobs \cup {0}) \ Pending
    /\ warm \in Coders \cup {0}
    /\ skips \in [Jobs -> 0..Bound]
    /\ \A j \in Jobs \ Pending : skips[j] = 0
    /\ \A i \in 2..Len(q) : skips[q[i-1]] >= skips[q[i]]

\* Liveness includes removal of stale tickets. A waiter that never
\* withdraws can leave the queue only by being granted the slot.
Drain == \A j \in Jobs : (j \in Pending) ~> (j \notin Pending)
Ordering ==
    [][(active = 0 /\ active' # 0) =>
        /\ active' \in Pending
        /\ (active' # Head(q) =>
             /\ cold /\ active' = warm /\ active' \in Coders
             /\ \A j \in Ahead(active') : j \in Coders /\ skips[j] < Bound)
        /\ (skips[Head(q)] >= Bound => active' = Head(q))
        /\ (cold /\ warm \in Pending /\ Pending \subseteq Coders
              /\ skips[Head(q)] < Bound => active' = warm)
       ]_vars
=============================================================================
