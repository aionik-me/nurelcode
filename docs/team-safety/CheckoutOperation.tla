------------------------ MODULE CheckoutOperation ------------------------
CONSTANT Policy
VARIABLES phase, operation, applied, advanced, restart, collision
vars == <<phase, operation, applied, advanced, restart, collision>>

(* All conflicts have been staged. The paths in the candidate are clean.
   Only the per-worktree Git operation marker distinguishes this checkout. *)
Init ==
  /\ phase = "check" /\ operation = "none" /\ applied = FALSE /\ advanced = FALSE
  /\ restart = FALSE /\ collision = FALSE
BeginGit ==
  /\ phase \in {"check", "verify"} /\ operation = "none" /\ operation' = "active"
  /\ UNCHANGED <<phase, applied, advanced, restart, collision>>
FinishGit ==
  /\ operation = "active" /\ operation' = "ended"
  /\ phase' = IF phase = "waiting" THEN "check" ELSE phase
  /\ UNCHANGED <<applied, advanced, restart, collision>>
Check ==
  /\ phase = "check"
  /\ applied' = (Policy = "start" \/ operation # "active")
  /\ phase' = IF applied' THEN "verify" ELSE "waiting"
  /\ collision' = (applied' /\ operation = "active")
  /\ UNCHANGED <<operation, advanced, restart>>
Crash ==
  /\ phase = "verify" /\ ~restart /\ restart' = TRUE
  /\ UNCHANGED <<phase, operation, applied, advanced, collision>>
Verify ==
  /\ phase = "verify"
  /\ advanced' = (Policy = "advance" \/ operation # "active")
  /\ phase' = IF advanced' THEN "merged" ELSE "unknown"
  /\ collision' = (collision \/ (advanced' /\ operation = "active"))
  /\ UNCHANGED <<operation, applied, restart>>
Done == phase \in {"merged", "unknown"}
Next == BeginGit \/ FinishGit \/ Check \/ Crash \/ Verify \/ (Done /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Safety == /\ ~collision
          /\ advanced => applied
          /\ phase = "waiting" => ~applied
          /\ phase = "unknown" => applied /\ ~advanced
Progress == <>Done
=============================================================================
