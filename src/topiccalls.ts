// A route hands work off before a tower run wakes. A decision about the sender's own topic must reach the tower instead.
export const topicRequest = (message: string) => `call_tower ${JSON.stringify({ why: "blocked", reply: true, message })}`;
export const handOffWork = (route: string) => `call_tower ${JSON.stringify({ why: "route", route, reply: false, message: "<the work, with the boss's words verbatim>" })}`;
