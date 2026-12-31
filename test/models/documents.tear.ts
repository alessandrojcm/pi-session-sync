// One document on two Pis, edited and synced in any order, by the real merge of texts: what a pass does here
// follows `Places.#one`, `Made.#one` and `textMerged`.

import { assert, choice, host, test } from "@anomaly/tear/mbt";
import type { Choice } from "@anomaly/tear/mbt";
import { sending, start } from "../../ancestry.ts";
import type { Exchange } from "../../ancestry.ts";
import { together } from "../../texts.ts";

type Name = "fly" | "mac";
type Act = { op: "edit"; pi: Name; line: number } | { op: "pass"; pi: Name } | { op: "lose" } | { op: "settle" };
type Version = { id: string; over: string | undefined; text: string };
type Pi = {
	text: string;
	copies: Array<string>;
	exchange: Exchange<string> & { theirsId: string | undefined };
	/** What it held at its last pass, and what it published. */
	held: string;
	published: Version | undefined;
};
type World = { mac: Pi; fly: Pi; edits: number; ids: number; apart: boolean; last: string; words: string };
type Settled = { mac: Array<string>; fly: Array<string>; apart: boolean; last: string; words: string; quiet: boolean };

const START = "one\ntwo\nthree";
const OTHER = { mac: "fly", fly: "mac" } as const;

function merge(base: string, mine: string, theirs: string, prefer: "mine" | "theirs") {
	const both = together(base, mine, theirs);
	if (both !== undefined) {
		return { body: both };
	}
	return prefer === "mine" ? { body: mine, lost: theirs } : { body: theirs, lost: mine };
}

function pass(world: World, name: Name): void {
	const [pi, their] = [world[name], world[OTHER[name]].published];
	const prefer = name === "fly" ? "mine" : "theirs";
	const news = their !== undefined && their.text !== pi.exchange.theirs;
	if (news) {
		const { body, lost } = merge(start(pi.exchange, their.over), pi.text, their.text, prefer);
		if (lost !== undefined && !pi.copies.includes(lost)) {
			pi.copies.push(lost);
		}
		pi.text = body;
	}
	if (their !== undefined) {
		pi.exchange = { ...pi.exchange, theirs: their.text, theirsId: their.id, theirsOver: their.over };
	}
	if (news || pi.held === pi.text) {
		const { sent, theirsId } = pi.exchange;
		const next = sending(sent, pi.text, theirsId, Object.is, () => `${name}${++world.ids}`);
		pi.exchange = { ...pi.exchange, sent: next };
	}
	pi.held = pi.text;
	const last = pi.exchange.sent.at(-1);
	pi.published = last && { id: last.id, over: last.over, text: last.state };
}

const all = ({ text, copies }: Pi) => [text, ...copies];

const pis = host<World, Act, Settled | null, { mac: Array<string>; fly: Array<string> }>({
	open: () => {
		const pi = (): Pi => ({
			text: START,
			copies: [],
			exchange: { sent: [], theirs: START, theirsId: undefined, theirsOver: undefined },
			held: START,
			published: undefined,
		});
		return { mac: pi(), fly: pi(), edits: 0, ids: 0, apart: false, last: START, words: "" };
	},
	act: (world, act) => {
		switch (act.op) {
			case "edit": {
				const pi = world[act.pi];
				// Someone who edits what the other Pi has not, or lacks what it has, may well meet the other's change.
				world.apart ||= world.last !== pi.text;
				const lines = pi.text.split("\n");
				world.words = `${act.pi} ${++world.edits}`;
				lines[act.line] = world.words;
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
			case "settle": {
				let before = "";
				let quiet = false;
				for (let round = 0; round < 10; round++) {
					pass(world, "mac");
					pass(world, "fly");
					const now = JSON.stringify([world.mac.published, world.fly.published]);
					quiet = now === before;
					before = now;
				}
				const { apart, last, words } = world;
				return { mac: all(world.mac), fly: all(world.fly), apart, last, words, quiet };
			}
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
			choice<Act>({ op: "lose" }),
		];
	},
	act(w, act) {
		w.hosts.pis.send(act);
	},
	reply(_w, sent, reply) {
		if (sent.action.op !== "settle") {
			return;
		}
		const { mac, fly, apart, last, words, quiet } = reply as Settled;
		assert(quiet, "comes-to-rest", "still publishing after 10 rounds");
		assert(
			[...mac, ...fly].some((text) => text.includes(words)),
			"last-words-stay",
			JSON.stringify({ mac, fly, words }),
		);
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
