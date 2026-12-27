---- MODULE Mobile ----
EXTENDS Naturals
VARIABLES auth, tab, online, pending, visible, send, used, pairing, attempt, inFlight
delivery == <<send, attempt, inFlight>>
vars == <<auth, tab, online, pending, visible, delivery, used, pairing>>
Tabs == {"mission","gallery","chat"}
Init == /\ auth = FALSE /\ tab = "chat" /\ online = TRUE
        /\ pending = {} /\ visible = "none" /\ send = "idle" /\ used = FALSE /\ pairing = "open"
        /\ attempt = 0 /\ inFlight = {}
Claim == /\ online /\ pairing = "open" /\ pairing' = "claimed"
         /\ UNCHANGED <<auth, tab, online, pending, visible, delivery, used>>
Approve == /\ pairing = "claimed" /\ pairing' = "approved"
           /\ UNCHANGED <<auth, tab, online, pending, visible, delivery, used>>
Expire == /\ ~used /\ used' = TRUE /\ pairing' = "closed"
          /\ UNCHANGED <<auth, tab, online, pending, visible, delivery>>
Pair == /\ online /\ pairing = "approved" /\ auth' = TRUE /\ used' = TRUE /\ pairing' = "paired"
        /\ UNCHANGED <<tab, online, pending, visible, delivery>>
Browse == /\ auth /\ \E t \in Tabs : tab' = t
          /\ visible' = "none" /\ UNCHANGED <<auth, online, pending, delivery, used, pairing>>
Fetch == /\ auth /\ online /\ pending' = pending \cup {tab}
         /\ UNCHANGED <<auth, tab, online, visible, delivery, used, pairing>>
Reply == /\ \E t \in pending : /\ pending' = pending \ {t}
                              /\ visible' = IF auth /\ online /\ tab = t THEN t ELSE visible
         /\ UNCHANGED <<auth, tab, online, delivery, used, pairing>>
\* Two distinct request identities suffice to overlap an old POST and a new
\* send. Reuse an identity only once its outstanding response has settled.
Submit == /\ auth /\ online /\ tab = "chat" /\ send = "idle" /\ send' = "sending"
          /\ attempt' \in {1,2} \ inFlight /\ inFlight' = inFlight \cup {attempt'}
          /\ UNCHANGED <<auth, tab, online, pending, visible, used, pairing>>
Complete == /\ \E n \in inFlight :
                  /\ inFlight' = inFlight \ {n}
                  /\ IF send = "sending" /\ n = attempt
                     THEN send' \in {"idle","uncertain"}
                     ELSE send' = send
            /\ UNCHANGED <<auth, tab, online, pending, visible, used, pairing, attempt>>
Resolve == /\ auth /\ online /\ send = "uncertain" /\ send' = "idle"
           /\ UNCHANGED <<auth, tab, online, pending, visible, used, pairing, attempt, inFlight>>
Link == /\ online' = ~online
        /\ send' = IF send = "sending" THEN "uncertain" ELSE send
        /\ UNCHANGED <<auth, tab, pending, visible, used, pairing, attempt, inFlight>>
Lock == /\ pairing' = "closed" /\ auth /\ auth' = FALSE /\ visible' = "none" /\ send' = "idle"
        /\ UNCHANGED <<tab, pending, online, used, attempt, inFlight>>
Next == Claim \/ Approve \/ Expire \/ Pair \/ Browse \/ Fetch \/ Reply \/ Submit \/ Complete \/ Resolve \/ Link \/ Lock
Approved == [][(~auth /\ auth') => pairing = "approved"]_vars
Scoped == visible = "none" \/ (auth /\ visible = tab)
ConnectedSend == send # "sending" \/ (auth /\ online /\ attempt \in inFlight)
NoReplay == [][(send = "uncertain") => send' # "sending"]_vars
LateReply == [][(inFlight' # inFlight /\ inFlight' \subseteq inFlight /\ attempt \in inFlight') => send' = send]_vars
Locked == [][(~auth /\ used) => ~auth']_vars
Spec == Init /\ [][Next]_vars
====
