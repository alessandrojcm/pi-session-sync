// What becomes of a turn, and of what waits for it, when a Pi or the service goes away in the middle. Two real Pis.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, it } from "node:test";
import { uuidv7 } from "@earendil-works/pi-roam/v1";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import { OtherPi } from "../contract.ts";
import {
	as,
	begin,
	changeSecrets,
	cutOff,
	end,
	eventually,
	fly,
	folderOf,
	heard,
	mac,
	make,
	named,
	sessions,
	settle,
	talk,
} from "./pis.ts";
import type { Pi } from "./pis.ts";

const slow = (seconds: number) =>
	`\u0001call bash ${JSON.stringify({ command: `[ -e slow ] && sleep 90; sleep ${seconds}; echo slept` })}`;
const SCRIPT = ["first answer", slow(3), "slept well"];

before(() => begin([], SCRIPT));
after(end);

const there = <T>(pi: Pi, session: SessionId, fn: (other: { turn: string | undefined; waiting: Array<string> }) => T) =>
	as(pi, async (ctx) => {
		const other = await ctx.get(OtherPi, { session });
		return fn({ turn: other.turn.value?.state, waiting: other.waiting.value.map(({ text }) => text) });
	});
const say = (pi: Pi, session: SessionId, text: string) =>
	as(pi, async (ctx) => (await ctx.get(OtherPi, { session })).say({ id: uuidv7(), text }, ctx));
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

it("goes on here without a turn that isn't over, which the other Pi drops", async () => {
	const { onMac, onFly } = await both("Apart");
	// The mac's turn is not over before it hears that fly went on.
	await writeFile(join((await folderOf(mac, onMac))!, "slow"), "");
	void talk(mac, onMac, "said on the mac").catch(() => {});
	await becomes(fly, onFly, "working");
	await as(fly, async (ctx) => {
		const other = await ctx.get(OtherPi, { session: onFly });
		await other.say({ id: uuidv7(), text: "said on fly" }, ctx);
		await other.goOn(ctx);
	});
	const said = ["about Apart", "first answer", "said on fly", "(no text)", "slept well"];
	assert.deepEqual(await heard(fly, onFly, "slept well"), said);
	assert.deepEqual(await heard(mac, onMac, "said on fly"), said);
	await settle();
	for (const [pi, session] of [
		[fly, onFly],
		[mac, onMac],
	] as const) {
		assert.deepEqual(await talk(pi, session), said);
		assert.equal((await sessions(pi)).filter(({ name }) => name.startsWith("Apart")).length, 1);
	}
	// And it goes on as any other.
	await talk(mac, onMac, "after it");
	await heard(fly, onFly, "after it");
});

it("lets the first of two start who send at once, and the other one's message wait", async () => {
	const { onMac, onFly } = await both("At once");
	const send = (pi: Pi, session: SessionId, text: string) =>
		as(pi, async (ctx) => {
			const other = await ctx.get(OtherPi, { session });
			// As the page's field does.
			if (await other.claim({}, ctx)) {
				await talk(pi, session, text).catch(() => {});
			} else {
				await other.say({ id: uuidv7(), text }, ctx);
			}
		});
	await Promise.all([send(mac, onMac, "from the mac"), send(fly, onFly, "from fly")]);
	for (const text of ["from the mac", "from fly"]) {
		await heard(mac, onMac, text);
		await heard(fly, onFly, text);
	}
	await settle();
	assert.deepEqual(await talk(mac, onMac), await talk(fly, onFly));
	for (const pi of [mac, fly]) {
		assert.equal((await sessions(pi)).filter(({ name }) => name.startsWith("At once")).length, 1);
	}
});

it("brings everything once the service is back", async () => {
	const { onMac, onFly } = await both("Cut off");
	const back = cutOff("mac", "fly");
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

it("says that the other Pi is gone, goes on from the last answer when asked to, and stays one when it is back", async () => {
	const { onMac, onFly } = await both("Gone");
	// The mac's command is long, so that its turn is not over when it is back.
	await writeFile(join((await folderOf(mac, onMac))!, "slow"), "");
	void talk(mac, onMac, "never answered").catch(() => {});
	await becomes(fly, onFly, "working");
	await say(fly, onFly, "said meanwhile");
	const back = cutOff("mac");
	await becomes(fly, onFly, "offline");
	assert.deepEqual(await there(fly, onFly, ({ waiting }) => waiting), ["said meanwhile"]);
	assert.deepEqual(await talk(fly, onFly), ["about Gone", "first answer"]);
	await as(fly, async (ctx) => (await ctx.get(OtherPi, { session: onFly })).goOn(ctx));
	const said = await heard(fly, onFly, "slept well");
	assert.deepEqual(said, ["about Gone", "first answer", "said meanwhile", "(no text)", "slept well"]);
	assert.ok((await talk(mac, onMac)).includes("never answered"));
	back();
	assert.deepEqual(await heard(mac, onMac, "said meanwhile"), said);
	await settle();
	for (const [pi, session] of [
		[fly, onFly],
		[mac, onMac],
	] as const) {
		assert.deepEqual(await talk(pi, session), said);
		assert.equal((await sessions(pi)).filter(({ name }) => name.startsWith("Gone")).length, 1);
	}
});

it("keeps both when the other Pi had ended its turn while it was away", async () => {
	const { onMac, onFly } = await both("Late");
	const turn = talk(mac, onMac, "said on the mac");
	await becomes(fly, onFly, "working");
	const back = cutOff("mac");
	await turn;
	await heard(mac, onMac, "slept well");
	await say(fly, onFly, "said on fly");
	await as(fly, async (ctx) => (await ctx.get(OtherPi, { session: onFly })).goOn(ctx));
	await heard(fly, onFly, "slept well");
	back();
	for (const pi of [fly, mac]) {
		await eventually(
			() => sessions(pi),
			(all) => all.filter(({ name }) => name.startsWith("Late")).length === 2,
			"both versions",
		);
	}
});

it("goes on with a new token and key while a turn is on, one session still", async () => {
	const { onMac, onFly } = await both("Rotated");
	const turn = talk(mac, onMac, "said before");
	await becomes(fly, onFly, "working");
	await changeSecrets("another token", "another key that only the two Pis have");
	await turn;
	await heard(fly, onFly, "slept well");
	await settle();
	await talk(fly, onFly, "said after");
	await heard(mac, onMac, "said after");
	await settle();
	assert.deepEqual(await talk(mac, onMac), await talk(fly, onFly));
	for (const pi of [mac, fly]) {
		assert.equal((await sessions(pi)).filter(({ name }) => name.startsWith("Rotated")).length, 1);
	}
});
