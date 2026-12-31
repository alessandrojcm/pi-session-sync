// One document on two Pis, edited and synced in any order, by the real merge of texts: what a pass does here
// follows `Places.#one`, `Made.#one` and `textMerged`.

import { assert, choice, host, test } from "@anomaly/tear/mbt";
import type { Choice } from "@anomaly/tear/mbt";
import { together } from "../../texts.ts";

type Name = "fly" | "mac";
type Act = { op: "edit"; pi: Name; line: number } | { op: "pass"; pi: Name } | { op: "lose" } | { op: "settle" };
type Pi = {
	text: string;
	copies: Array<string>;
	/** What it published, what the other Pi last had for it, and what it held at its last pass. */
	link: { mine: string; theirs: string };
	held: string;
	published: string | undefined;
	told: string | undefined;
};
type World = { mac: Pi; fly: Pi; edits: number; apart: boolean; last: string };
type Settled = { mac: Array<string>; fly: Array<string>; apart: boolean; last: string };

const START = "one\ntwo\nthree";
const OTHER = { mac: "fly", fly: "mac" } as const;

function merge(base: string, mine: string, theirs: string, prefer: "mine" | "theirs") {
	const both = together(base, mine, theirs);
	if (both !== undefined) {
		return { body: both, lost: false };
	}
	return prefer === "mine" ? { body: mine, lost: false } : { body: theirs, lost: true };
}

function pass(world: World, name: Name): void {
	const [pi, their] = [world[name], world[OTHER[name]].published];
	const news = their !== undefined && their !== pi.link.theirs;
	if (news) {
		const prefer = name === "fly" ? "mine" : "theirs";
		const { body, lost } = merge(pi.link.theirs, pi.text, their, prefer);
		if (lost) {
			pi.copies.push(pi.text);
		}
		pi.text = body;
		pi.link.theirs = their;
	}
	if (news || pi.held === pi.text) {
		pi.link.mine = pi.text;
	}
	pi.held = pi.text;
	if (pi.told !== pi.link.mine) {
		pi.published = pi.told = pi.link.mine;
	}
}

const all = ({ text, copies }: Pi) => [text, ...copies];

const pis = host<World, Act, Settled | null, { mac: Array<string>; fly: Array<string> }>({
	open: () => {
		const pi = (): Pi => ({
			text: START,
			copies: [],
			link: { mine: START, theirs: START },
			held: START,
			published: START,
			told: START,
		});
		return { mac: pi(), fly: pi(), edits: 0, apart: false, last: START };
	},
	act: (world, act) => {
		switch (act.op) {
			case "edit": {
				const pi = world[act.pi];
				// Someone who edits what the other Pi has not, or lacks what it has, may well meet the other's change.
				world.apart ||= world.last !== pi.text;
				const lines = pi.text.split("\n");
				lines[act.line] = `${act.pi} ${++world.edits}`;
				pi.text = lines.join("\n");
				world.last = pi.text;
				return null;
			}
			case "pass":
				pass(world, act.pi);
				return null;
			case "lose":
				world.mac.published = world.fly.published = undefined;
				return null;
			case "settle":
				for (let round = 0; round < 8; round++) {
					pass(world, "mac");
					pass(world, "fly");
				}
				return { mac: all(world.mac), fly: all(world.fly), apart: world.apart, last: world.last };
		}
	},
	observe: (world) => ({ mac: all(world.mac), fly: all(world.fly) }),
});

export default test<Act, null, { pis: typeof pis }>({
	id: "documents",
	maxSteps: 12,
	hosts: { pis },
	state: () => null,
	choices(): Array<Choice<Act>> {
		return [
			...(["mac", "fly"] as const).flatMap((pi) => [
				choice<Act>({ op: "pass", pi }, 4),
				...[0, 1].map((line) => choice<Act>({ op: "edit", pi, line })),
			]),
			choice<Act>({ op: "settle" }, 2),
			...(process.env.LOSE ? [choice<Act>({ op: "lose" })] : []),
		];
	},
	act(w, act) {
		w.hosts.pis.send(act);
	},
	reply(_w, sent, reply) {
		if (sent.action.op !== "settle") {
			return;
		}
		const { mac, fly, apart, last } = reply as Settled;
		assert(mac[0] === fly[0], "same-on-both", JSON.stringify({ mac, fly }));
		if (!apart) {
			assert(
				mac.length + fly.length === 2,
				"no-copy",
				`a copy though every edit followed the last one: ${JSON.stringify({ mac, fly })}`,
			);
			assert(mac[0] === last, "last-edit-stays", JSON.stringify({ mac, last }));
		}
	},
	check() {},
});
