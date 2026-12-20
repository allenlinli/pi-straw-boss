/** The role of a session that joined the net. */
export type Role = "tower" | "main" | "member" | "train";

/** A workspace's tower and the head tower are distinct services, not distinct session roles. */
export type ServiceKind = "tower" | "head";
