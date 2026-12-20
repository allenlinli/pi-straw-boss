# Dispatch

Dispatch links a parent's request to a subagent run and reports how that run ended.

## Language

**Parent**: The session that launches or resumes a subagent for this run.
A different session can resume the same conversation later.

**Subagent run**: One launch or resume that the host tracks under a run ID.
The name of a subagent can recur across runs.

**Attempt**: One start of a subagent within a run.
A run can have multiple attempts if the host falls back to another model.

**Review claim**: The right of one invocation to dispatch a particular review once.
The invocation can lose the claim while the host prepares a terminal.

**Run end**: A result or a request for help that the host attributes to a specific run.
The end of a run does not establish that the parent has read its message or accepted its work.
