-------------------------- MODULE Workspace --------------------------
EXTENDS Naturals

(* A single launch from a child directory. The other actor may start work
   in the parent, or replace the checkout, while a decision is pending.
   "here" and "parent" stand for canonical paths, not their spellings. *)
CONSTANT Policy
VARIABLES layout, intent, stage, chosen, consent, session, parentBusy,
          changed, initOK, initialized, agent, writeRoot
vars == <<layout, intent, stage, chosen, consent, session, parentBusy,
          changed, initOK, initialized, agent, writeRoot>>

Layouts == {"parentMarker", "parentGit", "markedChildInGit", "nestedGit",
            "linkedTree", "standalone", "agentTree", "unreadable"}
Intents == {"open", "new", "explicitHere", "resumeParent", "resumeAgent", "batch"}
Ambiguous == layout \in {"parentMarker", "parentGit"}
ChildGit == layout \in {"nestedGit", "linkedTree", "agentTree"}
ParentGit == layout \in {"parentGit", "markedChildInGit"}
Unsafe == layout \in {"agentTree", "unreadable"}
Resume == intent \in {"resumeParent", "resumeAgent"}
Done == stage \in {"stopped", "finished"}
(* parentBusy is an overlapping writer, not merely a running host.
   Even an independent Git checkout can physically sit in its path. *)
Overlaps == chosen = "here" /\ parentBusy
Stale == changed /\ Policy # "promptOnly"

Init ==
  /\ layout \in Layouts /\ intent \in Intents /\ parentBusy \in BOOLEAN
  /\ stage = "resolve" /\ chosen = "none" /\ consent = "none"
  /\ session = <<"none","none">> /\ agent = "none" /\ writeRoot = "none"
  /\ changed = FALSE /\ initOK = FALSE /\ initialized = FALSE

Resolve ==
  /\ stage = "resolve"
  /\ LET result == CASE Resume -> "parent"
                     [] Unsafe -> "stop"
                     [] intent = "explicitHere" -> "here"
                     [] Policy = "lastSession" /\ intent = "new" -> "unrelated"
                     [] Policy = "inherit" /\ Ambiguous -> "parent"
                     [] Ambiguous /\ intent = "batch" -> "stop"
                     [] Ambiguous -> "ask"
                     [] OTHER -> "here"
     IN /\ stage' = CASE result = "stop" -> "stopped"
                       [] result = "ask" -> "choose"
                       [] OTHER -> "attach"
        /\ chosen' = IF stage' = "attach" THEN result ELSE "none"
  /\ UNCHANGED <<layout,intent,consent,session,parentBusy,changed,initOK,initialized,agent,writeRoot>>

Choose ==
  /\ stage = "choose"
  /\ consent' \in {"cancel", "here", "parent"}
  /\ chosen' = IF consent' = "cancel" THEN "none" ELSE consent'
  /\ stage' = IF consent' = "cancel" THEN "stopped" ELSE "attach"
  /\ UNCHANGED <<layout,intent,session,parentBusy,changed,initOK,initialized,agent,writeRoot>>

Chat == CASE Resume -> "ownerMain"
             [] intent = "new" -> "fresh"
             [] OTHER -> "localDefault"

Attach ==
  /\ stage = "attach"
  /\ stage' = IF Stale THEN "stopped" ELSE "chat"
  /\ session' = IF Stale THEN <<"none","none">> ELSE <<chosen, Chat>>
  /\ UNCHANGED <<layout,intent,chosen,consent,parentBusy,changed,initOK,initialized,agent,writeRoot>>

(* No implicit conversion of a child folder into a nested repository. *)
HasRepo == IF chosen = "parent" THEN ParentGit ELSE ChildGit
RequestTeam ==
  /\ stage = "chat"
  /\ stage' = CASE Stale \/ Overlaps -> "stopped"
                 [] HasRepo -> "admit"
                 [] chosen = "here" /\ ParentGit -> "stopped"
                 [] OTHER -> "askGit"
  /\ UNCHANGED <<layout,intent,chosen,consent,session,parentBusy,changed,initOK,initialized,agent,writeRoot>>

GitChoice ==
  /\ stage = "askGit" /\ initOK' \in BOOLEAN
  /\ stage' = IF initOK' THEN "initGit" ELSE "stopped"
  /\ UNCHANGED <<layout,intent,chosen,consent,session,parentBusy,changed,initialized,agent,writeRoot>>

GitInit ==
  /\ stage = "initGit"
  /\ initialized' = (~Stale /\ ~Overlaps)
  /\ stage' = IF initialized' THEN "admit" ELSE "stopped"
  /\ UNCHANGED <<layout,intent,chosen,consent,session,parentBusy,changed,initOK,agent,writeRoot>>

Admit ==
  /\ stage = "admit"
  /\ stage' = IF Stale \/ Overlaps THEN "stopped" ELSE "working"
  /\ agent' = IF stage' = "working" THEN session[1] ELSE "none"
  /\ UNCHANGED <<layout,intent,chosen,consent,session,parentBusy,changed,initOK,initialized,writeRoot>>

Publish ==
  /\ stage = "working"
  /\ stage' = IF Stale \/ Overlaps THEN "stopped" ELSE "finished"
  /\ writeRoot' = IF stage' = "finished" THEN agent ELSE "none"
  /\ UNCHANGED <<layout,intent,chosen,consent,session,parentBusy,changed,initOK,initialized,agent>>

(* One intervening checkout replacement or branch change and one concurrent
   parent start suffice to exercise each gap between the above actions. *)
Change ==
  /\ (Policy # "promptOnly" \/ consent = "here")
  /\ stage \notin {"resolve","stopped","finished"} /\ ~changed /\ changed' = TRUE
  /\ UNCHANGED <<layout,intent,stage,chosen,consent,session,parentBusy,initOK,initialized,agent,writeRoot>>

ParentStart ==
  /\ ~Done /\ ~parentBusy /\ parentBusy' = TRUE
  /\ (Policy = "checkOnce" \/ stage # "working" \/ chosen # "here")
  /\ UNCHANGED <<layout,intent,stage,chosen,consent,session,changed,initOK,initialized,agent,writeRoot>>

Next == Resolve \/ Choose \/ Attach \/ RequestTeam \/ GitChoice \/ GitInit \/ Admit
        \/ Publish \/ Change \/ ParentStart \/ (Done /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

Scope == /\ (session[1] # "none" => session[1] # "unrelated")
         /\ (session[1] # "none" => (session[1] = "parent" => Resume \/ consent = "parent"))
         /\ (Resume /\ session[1] # "none" => session = <<"parent","ownerMain">>)
         /\ (intent = "new" /\ session[1] # "none" => session[2] = "fresh")
         /\ (consent = "cancel" => session = <<"none","none">>)
         /\ (Unsafe /\ ~Resume => session = <<"none","none">>)
         /\ (intent = "batch" => stage # "choose")
Ownership == /\ (stage = "working" => ~Overlaps)
             /\ (session[1] # "none" => session[1] = chosen)
             /\ (agent # "none" => agent = session[1] /\ (HasRepo \/ initialized))
             /\ (initialized => initOK /\ ~HasRepo /\ ~(chosen = "here" /\ ParentGit))
             /\ (writeRoot # "none" => writeRoot = session[1] /\ ~Overlaps /\ ~changed)
(* A replacement after a successful action is legal. Only transitions
   performed after the replacement are forbidden. *)
NoStaleAction == [][changed => UNCHANGED <<session,initialized,agent,writeRoot>>]_vars
Terminates == <>Done
(* Ensure safety is not achieved by refusing every launch or every write. *)
Useful == []((stage = "attach" /\ ~changed) => <>(session[1] # "none" \/ changed))
Productive == []((stage = "admit" /\ ~changed /\ ~Overlaps) =>
                 <>(writeRoot # "none" \/ changed \/ Overlaps))
=====================================================================
