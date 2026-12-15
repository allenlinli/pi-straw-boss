--------------------------- MODULE CrashHold ---------------------------
EXTENDS Naturals, FiniteSets
CONSTANTS Failures, Fixes
VARIABLES phase, waiting, chosen, saved, offered, verified, interrupted
vars == <<phase, waiting, chosen, saved, offered, verified, interrupted>>
Has(f) == f \in Fixes
Old == {1, 2}
Init == /\ phase = "checking" /\ waiting = Old /\ chosen = {} /\ saved = {}
        /\ offered = {} /\ verified = FALSE /\ interrupted = FALSE
Exit == /\ ~verified /\ verified' = TRUE
        /\ UNCHANGED <<phase, waiting, chosen, saved, offered, interrupted>>
\* Attach, or the release of a loop hold. A restart can see a pending
\* snapshot before the first rename, or after the last one.
Fence == /\ phase = "checking" /\ (verified \/ ~Has("Exit"))
         /\ phase' = "moving" /\ chosen' = waiting \cup saved
         /\ UNCHANGED <<waiting, saved, offered, verified, interrupted>>
Move == /\ phase = "moving" /\ chosen # saved
        /\ LET e == CHOOSE n \in chosen \ saved : TRUE IN
              /\ saved' = IF Has("Keep") THEN saved \cup {e} ELSE saved
              /\ waiting' = waiting \ {e}
        /\ UNCHANGED <<phase, chosen, offered, verified, interrupted>>
Finish == /\ phase = "moving" /\ chosen = saved /\ phase' = "ready"
          /\ UNCHANGED <<waiting, chosen, saved, offered, verified, interrupted>>
Arrive == /\ (phase = "ready" \/ (phase = "moving" /\ interrupted)) /\ 3 \notin (waiting \cup saved)
          /\ waiting' = waiting \cup {3}
          /\ UNCHANGED <<phase, chosen, saved, offered, verified, interrupted>>
Restart == /\ Failures /\ ~interrupted /\ phase # "checking" /\ interrupted' = TRUE
           /\ phase' = IF Has("Once") THEN phase ELSE "checking"
           /\ UNCHANGED <<waiting, chosen, saved, offered, verified>>
Poke == /\ verified /\ (phase # "checking" \/ ~Has("Before"))
        /\ (phase # "moving" \/ interrupted)
        /\ offered' = offered \cup (waiting \ (IF Has("Pending") THEN chosen ELSE saved))
        /\ UNCHANGED <<phase, waiting, chosen, saved, verified, interrupted>>
Next == Exit \/ Fence \/ Move \/ Finish \/ Arrive \/ Restart \/ Poke
Spec == Init /\ [][Next]_vars
Confirmed == chosen # {} => verified
Exact == 3 \notin chosen /\ 3 \notin saved
NoReplay == offered \intersect Old = {}
Review == Old \subseteq (waiting \cup saved)
=======================================================================
