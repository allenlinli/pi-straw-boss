import { type Where, whereOf, slipsOfFiles } from "../src/server/carplace.ts";
import { emptyCar } from "../src/train/cars.ts";

/** The answer of carplace.ts for one car that rides, landed, or came back with `gate red`, for who only reads it. */
export function whereAt(is: "rides" | "landed" | "back", at: string, head = "a".repeat(40)): Where {
	const car = emptyCar({ project: "acme", app: "web", tickets: ["MP-1"], branch: "fix", head, coordinator: "gone" }), by = { session: "integ", name: "integ", role: "main" as const };
	car.states.push({ state: "received", at, by, train: "2026-12-24-ha", departs: "next" }, ...(is === "landed" ? [{ state: "landed" as const, at, by, version: "1", commit: head }] : is === "back" ? [{ state: "returned" as const, at, by, reason: "gate red" }] : []));
	const slips = slipsOfFiles([car]);
	return whereOf(slips[0]!, slips)!;
}
