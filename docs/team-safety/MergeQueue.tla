--------------------------- MODULE MergeQueue ---------------------------
EXTENDS Naturals
CONSTANT Policy
VARIABLES queue, task, observer, owner, writes
vars == <<queue, task, observer, owner, writes>>

(* One task and one request. A second process may return late from either
   the settlement check or the coordinator's production gate. *)
Init ==
  /\ queue = "queued" /\ task = "ready" /\ owner = "none"
  /\ observer = "idle" /\ writes = 0
Inspect ==
  /\ observer = "idle" /\ queue = "queued" /\ task = "ready"
  /\ observer' \in {"checking", "enqueueing"}
  /\ UNCHANGED <<queue, task, owner, writes>>
Return ==
  /\ observer \in {"checking", "enqueueing"} /\ observer' = "done"
  /\ LET stale == IF observer = "checking" THEN Policy = "wait" ELSE Policy = "enqueue" /\ queue = "merged"
     IN queue' = IF stale \/ (queue = "queued" /\ task = "ready") THEN "queued" ELSE queue
  /\ UNCHANGED <<task, owner, writes>>
Claim ==
  /\ queue = "queued" /\ task = "ready"
  /\ queue' = "running" /\ task' = "integrating" /\ owner' = "worker"
  /\ UNCHANGED <<observer, writes>>
ReplaceClaim ==
  /\ queue = "running" /\ owner = "worker"
  /\ owner' = "replacement"
  /\ UNCHANGED <<task, queue, observer, writes>>
Authorize ==
  /\ task = "integrating"
  /\ IF owner = "worker" \/ Policy = "authorize"
     THEN /\ writes' = writes + 1 /\ task' = "merged" /\ queue' = "merged"
     ELSE /\ task' = "withdrawn" /\ UNCHANGED <<queue, writes>>
  /\ UNCHANGED <<observer, owner>>
Done == task \in {"merged", "withdrawn"} /\ observer \in {"idle", "done"}
Next == Inspect \/ Return \/ Claim \/ ReplaceClaim \/ Authorize \/ (Done /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Safety == /\ task = "integrating" => queue = "running"
          /\ writes > 0 => queue = "merged" /\ task = "merged" /\ owner = "worker"
          /\ writes <= 1
Progress == <>Done
=============================================================================
