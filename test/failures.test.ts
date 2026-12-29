// What becomes of a turn, and of what waits for it, when a Pi or the service goes away in the middle. Two real Pis.
import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { BACKGROUND_CONTEXT as context, type SessionId, uuidv7 } from "@earendil-works/pi-roam/v1";
import { OtherPi } from "../contract.ts";
import {
	as,
	begin,
	cutOff,
	end,
	eventually,
	fly,
	heard,
	mac,
	make,
	named,
	type Pi,
	sessions,
	settle,
	talk,
} from "./pis.ts";

const slow = (seconds: number) => `\u0001call bash ${JSON.stringify({ command: `sleep ${seconds}; echo slept` })}`;
const SCRIPT = ["first answer", slow(6), "slept well"];

before(() => begin([], SCRIPT));
after(end);

const there = <T>(pi: Pi, session: SessionId, fn: (other: { turn: string | undefined; waiting: string[] }) => T) =>
	as(pi, async (ctx) => {
		const other = await ctx.get(OtherPi, { session });
		return fn({ turn: other.turn.value?.state, waiting: other.waiting.value.map(({ text }) => text) });
	});
const becomes = (pi: Pi, session: SessionId, state: string | undefined) =>
	eventually(
		() => there(pi, session, ({ turn }) => turn),
		(turn) => turn === state,
		`a turn that is ${state}`,
	);
const both = async (name: string) => {
	const onMac = await make(mac, name);
	await talk(mac, onMac, `about ${name}`);
	const onFly = await named(fly, name);
	await heard(fly, onFly, "first answer");
	await settle();
	return { onMac, onFly };
};

it("goes on here without a turn that isn't over, and keeps both", async () => {
	const { onMac, onFly } = await both("Apart");
	const turn = talk(mac, onMac, "said on the mac");
	await becomes(fly, onFly, "working");
	await as(fly, async (ctx) => {
		const other = await ctx.get(OtherPi, { session: onFly });
		await other.say({ id: uuidv7(), text: "said on fly" }, ctx);
		await other.goOn(ctx);
	});
	await heard(fly, onFly, "said on fly");
	await turn;
	await heard(mac, onMac, "slept well");
	for (const pi of [fly, mac])
		await eventually(
			() => sessions(pi),
			(all) => all.filter(({ name }) => name.startsWith("Apart")).length === 2,
			"both versions",
		);
	await settle();
	for (const pi of [fly, mac]) {
		const all = (await sessions(pi)).filter(({ name }) => name.startsWith("Apart"));
		const said = await Promise.all(all.map(({ id }) => talk(pi, id)));
		assert.deepEqual(said.map((texts) => texts[2]).sort(), ["said on fly", "said on the mac"]);
	}
});

it("brings everything once the service is back", async () => {
	const { onMac, onFly } = await both("Cut off");
	const back = cutOff();
	const said = await talk(mac, onMac, "while it was away");
	assert.equal(said.at(-2), "while it was away");
	back();
	await heard(fly, onFly, "while it was away");
	await eventually(
		() => there(fly, onFly, ({ turn }) => turn),
		(turn) => turn === undefined,
		"no turn left over",
	);
});

it("says that the other Pi is gone, and goes on from the last answer when asked to", async () => {
	const { onMac, onFly } = await both("Gone");
	void talk(mac, onMac, "never answered").catch(() => {});
	await becomes(fly, onFly, "working");
	await as(fly, async (ctx) =>
		(await ctx.get(OtherPi, { session: onFly })).say({ id: uuidv7(), text: "said meanwhile" }, ctx),
	);
	await mac.t.close(context);
	await eventually(
		() => there(fly, onFly, ({ turn }) => turn),
		(turn) => turn === "offline",
		"offline",
	).catch(() => becomes(fly, onFly, "offline"));
	assert.deepEqual(await there(fly, onFly, ({ waiting }) => waiting), ["said meanwhile"]);
	assert.deepEqual(await talk(fly, onFly), ["about Gone", "first answer"]);
	await as(fly, async (ctx) => (await ctx.get(OtherPi, { session: onFly })).goOn(ctx));
	const said = await heard(fly, onFly, "slept well");
	assert.deepEqual(said, ["about Gone", "first answer", "said meanwhile", "(no text)", "slept well"]);
});
