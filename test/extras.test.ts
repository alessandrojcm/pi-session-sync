// What both Pis hold after each changed something beside the transcript.
import assert from "node:assert/strict";
import { it } from "node:test";
import { merged, NONE, same, whole } from "../extras.ts";
import type { Extras, SyncedContext } from "../extras.ts";
import { KINDS, valueMerged } from "../kinds.ts";
import { together } from "../texts.ts";

const place = (folder: string) => ({ kind: "device", device: "mac", folder }) as const;
const project = (change: Partial<SyncedContext> = {}): Extras => ({
	threads: {},
	things: {},
	project: {
		goal: "",
		memory: "",
		reacts: true,
		notes: {},
		plans: {},
		outputs: {},
		files: [],
		pins: [],
		artifacts: [],
		views: [],
		places: [],
		...change,
	},
});

it("keeps what each Pi changed", () => {
	const base = project({ goal: "old", files: [place("/a"), place("/b")] });
	const mine = project({ goal: "new", files: [place("/a"), place("/b"), place("/mine")] });
	const theirs = project({ goal: "old", files: [place("/b"), place("/theirs")] });
	const both = merged(base, mine, theirs).project!;
	assert.equal(both.goal, "new");
	assert.deepEqual(both.files, [place("/b"), place("/theirs"), place("/mine")]);
});

it("keeps the memory lines of both, and drops one either took out", () => {
	const base = project({ memory: "- a\n- b" });
	const both = merged(base, project({ memory: "- a\n- b\n- mine" }), project({ memory: "- b\n- theirs" }));
	assert.equal(both.project!.memory, "- b\n- theirs\n- mine");
});

it("never grows the memory past what a project takes", () => {
	const long = (word: string) => Array.from({ length: 1000 }, (_, i) => `- ${word}${i}`).join("\n");
	const theirs = long("t");
	const both = merged(NONE, project({ memory: long("m") }), project({ memory: theirs })).project!.memory;
	assert.ok(both.length <= 12_000 && both.startsWith(theirs));
});

it("lists every thread either has, resolved or reopened by whoever changed it", () => {
	const threads = (one: boolean, more = {}): Extras => ({
		threads: { "2": { name: "One", archived: one }, ...more },
		things: {},
		project: null,
	});
	const both = merged(threads(false), threads(true), threads(false, { "9": { name: "Two", archived: false } }));
	assert.deepEqual(both.threads, { "2": { name: "One", archived: true }, "9": { name: "Two", archived: false } });
	assert.equal(merged(threads(true), threads(true), threads(false)).threads["2"].archived, false);
});

it("settles: merging again what the other Pi took changes nothing", () => {
	const both = merged(NONE, project({ memory: "- m", goal: "x" }), project({ memory: "- t", goal: "y" }));
	assert.ok(same(merged(both, both, both), both));
	assert.ok(same(merged(NONE, project({ goal: "x" }), NONE), project({ goal: "x" })));
});

it("puts changes of different lines of a text together, and says where they meet", () => {
	const base = "one\ntwo\nthree\nfour";
	assert.equal(together(base, "ONE\ntwo\nthree\nfour", "one\ntwo\nthree\nfour\nfive"), "ONE\ntwo\nthree\nfour\nfive");
	assert.equal(together(base, "one\ntwo\nthree\nFOUR", "one\nfour"), undefined);
	assert.equal(together(base, base, "x"), "x");
	assert.equal(together(base, "x", base), "x");
	assert.equal(together(undefined, "a", "b"), undefined);
	assert.equal(together("a", "a\nb", "a\nc"), undefined);
	// The other Pi has this one's change already, beside its own.
	assert.equal(together(base, "ONE\ntwo\nthree\nfour", "ONE\ntwo\nthree\nFOUR"), "ONE\ntwo\nthree\nFOUR");
	// Several stretches each.
	assert.equal(
		together("a\nb\nc\nd\ne\nf\ng", "A\nb\nc\nd\nE\nf\ng", "a\nb\nC\nd\ne\nf\ng\nh"),
		"A\nb\nC\nd\nE\nf\ng\nh",
	);
});

it("puts two changes of a widget's state together key by key", () => {
	const base = { done: { a: false, b: false, c: true }, title: "x" };
	const mine = { done: { a: true, b: false }, title: "x" };
	const theirs = { done: { a: false, b: true, c: true }, title: "y", more: 1 };
	assert.deepEqual(valueMerged(base, mine, theirs, "mine"), { done: { a: true, b: true }, title: "y", more: 1 });
	assert.equal(valueMerged("x", "a", "b", "mine"), "a");
	assert.equal(valueMerged("x", "a", "b", "theirs"), "b");
});

it("puts two changes of a board together item by item", () => {
	const item = (id: string, x: number) => [id, { id, x }] as const;
	const board = (...items: Array<readonly [string, object]>) => JSON.stringify(Object.fromEntries(items));
	const base = board(item("a", 0), item("b", 0), item("c", 0), item("d", 0));
	// Mine moved a, erased b and c, added e; theirs moved b and d, added f.
	const mine = board(item("a", 1), item("d", 0), item("e", 0));
	const theirs = board(item("a", 0), item("b", 2), item("c", 0), item("d", 2), item("f", 0));
	const { body, lost } = KINDS.board.merge(base, mine, theirs, "theirs");
	assert.equal(lost, undefined);
	assert.deepEqual(
		JSON.parse(body),
		Object.fromEntries([item("a", 1), item("b", 2), item("d", 2), item("e", 0), item("f", 0)]),
	);
});

it("reads what another version wrote, which may lack a part", () => {
	const old = { threads: { "2": { name: "One", archived: false } }, documents: {}, project: null } as Partial<Extras>;
	assert.deepEqual(whole(old).things, {});
	assert.deepEqual(merged(whole(undefined), whole(old), whole({})).threads, old.threads);
});
