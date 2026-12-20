# Coordination

Coordination keeps track of which pi sessions work together, where they are, and what work they have in progress.

## Language

**Session**: A pi conversation that can continue across a move or a resume.
A pane identifies a place where pi runs, not the conversation itself.

**Main**: The agent responsible for the work of a tab.
Its subagents can work in other tabs.

**Tower**: The service that coordinates work across a workspace's tabs.
The service can survive the end of an individual run.

**Seat**: The place a tower reserves for its standing pane.
After a restart, a pane with the same number can belong to someone else.

**Activity mark**: A summary of what a unit is doing at the time of an observation.
For example, an idle main can be *commanding* while a child works or a monitor runs.

**Unknown**: An activity mark for which the available observations establish no more specific state.
It is not evidence of an idle shell.
