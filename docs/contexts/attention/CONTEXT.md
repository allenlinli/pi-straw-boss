# Attention

Attention decides what the page brings to the user's notice and what the user can still see in a conversation.

## Language

**Unit**: The subject of an activity display, such as a main, a subagent, or a tower.
One unit can have several alerts.

**Alert**: A question or notice the page tracks across updates.
A pending dialog calls for an answer; a failed monitor raises a notice.

**Arrival**: A change that raises an alert.
Opening the page on an old failure does not count as a new failure.

**Channel**: The conversation shown for a unit.
A finished subagent can still have a live channel while its interactive pi session remains available.

**Activity note**: The detail that accompanies an activity mark, such as the name of a tool in use.
The page can hide that detail when the channel closes without changing the recorded result.
