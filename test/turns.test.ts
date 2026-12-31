// A turn on one Pi as the other one sees it while it goes on, and what is said there meanwhile. Two real Pis.
import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { uuidv7 } from "@earendil-works/pi-roam/v1";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import { OtherPi } from "../contract.ts";
import type { Turn } from "../contract.ts";
import {
	as,
	attentionOf,
	begin,
	end,
	eventually,
	fly,
	heard,
	mac,
	make,
	named,
	sessions,
	settle,
	talk,
} from "./pis.ts";
import type { Pi } from "./pis.ts";

const slow = (seconds: number) => `\u0001call bash ${JSON.stringify({ command: `sleep ${seconds}; echo slept` })}`;
// Answers go by how many the session has: the second message runs a command first, and so does the fourth.
const SCRIPT = ["first answer", slow(2), "slept well", "third answer", slow(2), "slept again"];

before(() => begin([], SCRIPT));
after(end);

let [onMac, onFly] = ["", ""] as Array<SessionId>;

/** What `pi`'s page is shown of the other Pi's turn in `session`, each time it changes, until `done`. */
const watched = (pi: Pi, session: SessionId, done: (seen: Array<Turn | null>) => boolean) =>
	as(pi, async (ctx) => {
		const other = await ctx.get(OtherPi, { session });
		const watch = await other.turn.watch(ctx);
		const seen: Array<Turn | null> = [watch.value];
		watch.start(async (call) => {
			if (call.kind === "value") {
				seen.push(call.value);
			}
		});
		await eventually(
			async () => seen,
			(all) => done(all),
			"the other Pi's turn",
		);
		await watch.stop();
		return seen;
	});
const waiting = (pi: Pi, session: SessionId) =>
	as(pi, async (ctx) => (await ctx.get(OtherPi, { session })).waiting.value.map(({ text }) => text));
const say = (pi: Pi, session: SessionId, text: string) =>
	as(pi, async (ctx) => (await ctx.get(OtherPi, { session })).say({ id: uuidv7(), text }, ctx));

it("shows a turn as it goes on, and ends with the session itself", async () => {
	onMac = await make(mac, "Trip");
	await talk(mac, onMac, "one");
	onFly = await named(fly, "Trip");
	await heard(fly, onFly, "first answer");
	const seeing = watched(fly, onFly, (all) => all.length > 2 && all.at(-1) === null);
	await talk(mac, onMac, "two");
	const seen = (await seeing).filter((turn) => turn !== null);
	assert.ok(seen.every(({ device }) => device === "mac"));
	assert.ok(
		seen.some(
			({ state, doing, items }) =>
				state === "working" &&
				doing === "tools" &&
				items[0]?.kind === "said" &&
				items[0].text === "two" &&
				items.some((item) => item.kind === "tool" && item.name === "bash" && item.about.startsWith("sleep 2")),
		),
		JSON.stringify(seen, null, 1),
	);
	assert.deepEqual(await heard(fly, onFly, "slept well"), ["one", "first answer", "two", "(no text)", "slept well"]);
	assert.equal((await sessions(fly)).length, 1);
});

it("goes on, on the Pi it was said on, with what was said while the other one worked", async () => {
	await settle();
	assert.deepEqual((await talk(fly, onFly, "three")).slice(-2), ["three", "third answer"]);
	await heard(mac, onMac, "third answer");
	const turn = talk(fly, onFly, "four");
	await watched(mac, onMac, (all) => all.at(-1)?.doing === "tools");
	await say(mac, onMac, "five, on the mac");
	assert.deepEqual(await waiting(mac, onMac), ["five, on the mac"]);
	await turn;
	const said = await heard(mac, onMac, "mac answer 1");
	assert.deepEqual(said.slice(-4), ["(no text)", "slept again", "five, on the mac", "mac answer 1"]);
	assert.deepEqual(await waiting(mac, onMac), []);
	assert.deepEqual(await heard(fly, onFly, "mac answer 1"), said);
	assert.deepEqual([(await sessions(mac)).length, (await sessions(fly)).length], [1, 1]);
	assert.deepEqual([mac.t.errors, fly.t.errors], [[], []]);
});

it("marks the session as working in the other Pi's sidebar too, until the turn ended", async () => {
	await settle();
	assert.equal(await attentionOf(fly, onFly), "none");
	const turn = talk(mac, onMac, "marked");
	for (const [state, what] of [
		["working", "the mark on fly"],
		["none", "no mark on fly"],
	]) {
		await eventually(
			() => attentionOf(fly, onFly),
			(attention) => attention === state,
			what,
		);
	}
	await turn;
	await heard(fly, onFly, "marked");
	await settle();
	assert.deepEqual([await attentionOf(mac, onMac), await attentionOf(fly, onFly)], ["none", "none"]);
});
