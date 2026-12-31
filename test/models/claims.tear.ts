// Two Pis that ask at once whose turn it is, on a line that works: never both.

import { assert, choice, host, test } from "@anomaly/tear/mbt";
import type { Choice } from "@anomaly/tear/mbt";
import { Claims } from "../../claims.ts";
import { Service } from "./service.ts";
import type { Line } from "./service.ts";

type Pi = "mac" | "fly";
type Act = { op: "claim" | "release"; pi: Pi; way: number };
/** Who was told that it is its turn, and hasn't let go of it. */
type State = { holds: Array<Pi> };

const pis = host<Record<Pi, { claims: Claims; line: Line }>, Act, boolean | null, null>({
	open: () => {
		const service = new Service();
		// Long enough to be thrown away at the next good moment.
		service.seed(
			"claims/trip",
			Array.from({ length: 500 }, (_, i) => ({ device: "mac", at: 0, holds: i % 2 === 0 })),
		);
		const pi = (device: Pi) => {
			const line = service.line();
			return { claims: new Claims(line, device), line };
		};
		return { mac: pi("mac"), fly: pi("fly") };
	},
	act: async (app, { op, pi, way }) => {
		const { claims, line } = app[pi];
		line.way = way;
		if (op === "claim") {
			return claims.claim("trip");
		}
		await claims.release("trip");
		return null;
	},
	observe: () => null,
});

export default test<Act, State, { pis: typeof pis }>({
	id: "claims",
	maxSteps: 12,
	concurrency: 2,
	hosts: { pis },
	state: () => ({ holds: [] }),
	choices(w): Array<Choice<Act>> {
		return (["mac", "fly"] as const).flatMap((pi) =>
			[1, 3, 8].map((way) => choice<Act>({ op: w.state.holds.includes(pi) ? "release" : "claim", pi, way })),
		);
	},
	act(w, act) {
		if (act.op === "release") {
			w.state.holds = w.state.holds.filter((pi) => pi !== act.pi);
		}
		w.hosts.pis.send(act);
	},
	reply(w, sent, reply) {
		if (sent.action.op === "claim" && reply === true) {
			w.state.holds.push(sent.action.pi);
		}
	},
	check(w) {
		// One Pi may ask again while it has it.
		assert(new Set(w.state.holds).size < 2, "one-at-a-time", `both hold it: ${w.state.holds.join()}`);
	},
});
