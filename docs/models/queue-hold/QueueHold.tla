----------------------------- MODULE QueueHold -----------------------------
EXTENDS Naturals, FiniteSets
CONSTANTS Failures, Fixes
VARIABLES phase, moved, review, changed, fresh, offered, lost
vars == <<phase, moved, review, changed, fresh, offered, lost>>
Selected == {1, 2}
Has(x) == x \in Fixes
Init == /\ phase = "preview" /\ moved = {} /\ review = {}
        /\ changed = FALSE /\ fresh = FALSE /\ offered = FALSE /\ lost = FALSE

Change == /\ Failures /\ phase = "preview" /\ ~changed /\ changed' = TRUE
          /\ UNCHANGED <<phase, moved, review, fresh, offered, lost>>
Append == /\ Failures /\ ~fresh /\ fresh' = TRUE
          /\ UNCHANGED <<phase, moved, review, changed, offered, lost>>
Begin == /\ phase = "preview" /\ (~changed \/ ~Has("Check"))
         /\ phase' = "moving"
         /\ UNCHANGED <<moved, review, changed, fresh, offered, lost>>
Move == /\ phase = "moving" /\ moved # Selected
        /\ moved' = moved \cup {Cardinality(moved) + 1}
        /\ lost' = (lost \/ (fresh /\ ~Has("Exact")))
        /\ UNCHANGED <<phase, review, changed, fresh, offered>>
Finish == /\ phase = "moving" /\ moved = Selected /\ phase' = "held"
          /\ UNCHANGED <<moved, review, changed, fresh, offered, lost>>
Restore == /\ phase = "held" /\ phase' = "restoring"
           /\ UNCHANGED <<moved, review, changed, fresh, offered, lost>>
Park == /\ phase = "restoring" /\ review # Selected
        /\ review' = review \cup {Cardinality(review) + 1}
        /\ UNCHANGED <<phase, moved, changed, fresh, offered, lost>>
Publish == /\ phase = "restoring" /\ review = Selected /\ phase' = "review"
           /\ UNCHANGED <<moved, review, changed, fresh, offered, lost>>
\* Restart at any durable boundary; retries resume at that boundary. An offline
\* writer holds the start lock, so a start cannot overlap a move or a park.
Restart == /\ Failures /\ phase # "preview"
           /\ offered' = (offered \/ (~Has("Fence") /\ moved # Selected)
                                  \/ (~Has("Park") /\ review # {}))
           /\ UNCHANGED <<phase, moved, review, changed, fresh, lost>>
Pressure == /\ Failures /\ ~lost /\ ~Has("Keep") /\ lost' = TRUE
            /\ UNCHANGED <<phase, moved, review, changed, fresh, offered>>
Next == Change \/ Append \/ Begin \/ Move \/ Finish \/ Restore \/ Park \/ Publish \/ Restart \/ Pressure
Spec == Init /\ [][Next]_vars
Checked == changed => phase = "preview"
Retained == ~lost
NoReplay == ~offered
=============================================================================
