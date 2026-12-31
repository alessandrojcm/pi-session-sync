// Rules that hold for every input, checked on generated ones.
import assert from "node:assert/strict";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/node";
import { apply, diffRevisions, track } from "@earendil-works/chord/delta";
import type { JsonValue } from "@earendil-works/chord/delta";
import { merged, NONE, textOf } from "../extras.ts";
import type { Extras, SyncedContext } from "../extras.ts";
import { valueMerged } from "../kinds.ts";
import { together } from "../texts.ts";
import { changed } from "../turn.ts";

/** As a store gives it back. */
// oxlint-disable-next-line unicorn/prefer-structured-clone -- through JSON, as the store does.
const stored = (value: unknown) => structuredClone(JSON.parse(JSON.stringify(value)));

const word = gen.constantFrom("a", "b", "ab", "");
const json = gen.recursive<JsonValue>(
	gen.oneOf(word, gen.int({ min: 0, max: 2 }), gen.constantFrom(null, true)),
	(inner) =>
		gen.oneOf(
			gen.array(inner, { minLength: 0, maxLength: 4 }),
			gen
				.array(gen.tuple(gen.constantFrom("x", "y", "z"), inner), { minLength: 0, maxLength: 3 })
				.map((entries) => Object.fromEntries(entries) as JsonValue),
		),
);
const doc = gen.record({ one: json, two: json, list: gen.array(json, { minLength: 0, maxLength: 5 }), text: word });

propTest(
	"applies a change of a store as Pi's own code does",
	property(doc, doc, (before, after) => {
		const ops = diffRevisions(before, after);
		assert.deepEqual(
			changed(structuredClone(before), stored(ops)),
			apply(structuredClone(before) as never, ops as never),
		);
	}),
);

const edit = gen.oneOf(
	gen.record({
		kind: gen.constantFrom("push", "pop", "shift", "reverse", "sort", "drop"),
		at: gen.int({ min: 0, max: 5 }),
		value: json,
	}),
	gen.record({
		kind: gen.constantFrom("insert", "set", "append", "cut", "field"),
		at: gen.int({ min: 0, max: 5 }),
		value: json,
	}),
);
type Doc = { one: JsonValue; two?: JsonValue; list: Array<JsonValue>; text: string };

propTest(
	"applies what a program did to a document as Pi's own code does",
	property(doc, gen.array(edit, { minLength: 1, maxLength: 6 }), (before, edits, cx) => {
		const tracker = track(structuredClone(before) as never as Doc);
		const change = tracker.beginChange();
		const state = change.state;
		for (const { kind, at, value } of edits) {
			cx.collect(kind);
			const { list } = state;
			if (kind === "push") {
				list.push(structuredClone(value));
			} else if (kind === "pop") {
				list.pop();
			} else if (kind === "shift") {
				list.shift();
			} else if (kind === "reverse") {
				list.reverse();
			} else if (kind === "sort") {
				list.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
			} else if (kind === "insert") {
				list.splice(Math.min(at, list.length), 1, structuredClone(value), "new");
			} else if (kind === "set") {
				state.one = structuredClone(value);
			} else if (kind === "append") {
				state.text += "more";
			} else if (kind === "cut") {
				state.text = state.text.slice(at);
			} else if (kind === "drop") {
				delete state.two;
			} else {
				state.two = structuredClone(value);
			}
		}
		const { ops, value } = change.prepare();
		assert.deepEqual(changed(structuredClone(before), stored(ops)), stored(value));
	}),
);

const text = gen
	.array(gen.constantFrom("a", "b", "c", ""), { minLength: 0, maxLength: 6 })
	.map((lines) => lines.join("\n"));

propTest(
	"merges two changes of a text the same way on both Pis, and takes the only one there is",
	property(text, text, text, (base, mine, theirs) => {
		assert.equal(together(base, mine, theirs), together(base, theirs, mine));
		assert.equal(together(base, base, theirs), theirs);
		assert.equal(together(base, mine, base), mine);
	}),
);

propTest(
	"keeps every line either Pi added to a text",
	property(text, gen.int({ min: 0, max: 6 }), gen.int({ min: 0, max: 6 }), (base, here, there) => {
		const added = (at: number, line: string) => base.split("\n").toSpliced(at, 0, line).join("\n");
		const both = together(base, added(here, "MINE"), added(there, "THEIRS"));
		if (both !== undefined) {
			assert.deepEqual(both.split("\n").toSorted(), [...base.split("\n"), "MINE", "THEIRS"].toSorted());
		}
	}),
);

propTest(
	"merges two changes of a value the same way on both Pis, and takes the only one there is",
	property(gen.option(json), json, json, (given, mine, theirs) => {
		const base = given ?? undefined;
		assert.equal(textOf(valueMerged(base, mine, theirs, "mine")), textOf(valueMerged(base, theirs, mine, "theirs")));
		if (base !== undefined) {
			assert.equal(textOf(valueMerged(base, base, theirs, "mine")), textOf(theirs));
			assert.equal(textOf(valueMerged(base, mine, base, "theirs")), textOf(mine));
		}
	}),
);

const place = gen.constantFrom("/a", "/b", "/c").map((folder) => ({ kind: "device", device: "mac", folder }) as const);
const context = gen
	.record({
		goal: word,
		memory: text,
		reacts: gen.bool(),
		files: gen.uniqueArray(place, { minLength: 0, maxLength: 3 }),
		pins: gen.uniqueArray(place, { minLength: 0, maxLength: 3 }),
		artifacts: gen.uniqueArray(gen.constantFrom("p", "q", "r"), { minLength: 0, maxLength: 3 }),
		views: gen.uniqueArray(gen.constantFrom("v", "w"), { minLength: 0, maxLength: 2 }),
	})
	.map(({ views, ...all }): SyncedContext => ({
		...all,
		notes: {},
		plans: {},
		outputs: {},
		views: views.map((id) => ({ id })),
		places: [],
	}));
const extras = context.map((project): Extras => ({ ...NONE, project }));

propTest(
	"merges a project's context: the only change is taken, and a merge taken over by the other Pi changes nothing more",
	property(extras, extras, extras, (base, mine, theirs) => {
		assert.equal(textOf(merged(base, base, theirs)), textOf(theirs));
		assert.equal(textOf(merged(base, mine, base)), textOf(mine));
		const both = merged(base, mine, theirs);
		assert.equal(textOf(merged(theirs, theirs, both)), textOf(both));
	}),
);
