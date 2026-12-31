// Sessions and projects kept the same by two real Pis: the test only talks and waits.
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it } from "node:test";
import { Workspace, withTicks } from "@earendil-works/pi-roam/v1";
import type { SessionId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import {
	as,
	begin,
	end,
	eventually,
	fly,
	folderOf,
	heard,
	mac,
	make,
	move,
	named,
	project,
	restartMac,
	sessions,
	settle,
	talk,
} from "./pis.ts";

before(() => begin());
after(end);

let onFly: SessionId;
let onMac: SessionId;

it("brings a session to the other Pi, and each one's news to the other, over and over", async () => {
	onFly = await make(fly, "Trip");
	await talk(fly, onFly, "one, on fly");
	onMac = await named(mac, "Trip");
	assert.deepEqual(await heard(mac, onMac, "fly answer 1"), ["one, on fly", "fly answer 1"]);
	assert.deepEqual((await talk(mac, onMac, "two, on mac")).slice(2), ["two, on mac", "mac answer 2"]);
	await heard(fly, onFly, "mac answer 2");
	assert.deepEqual((await talk(fly, onFly, "three, on fly")).slice(4), ["three, on fly", "fly answer 3"]);
	await heard(mac, onMac, "fly answer 3");
	assert.deepEqual((await talk(mac, onMac, "four, on mac")).slice(6), ["four, on mac", "mac answer 4"]);
	await heard(fly, onFly, "mac answer 4");
});

it("stands still when nobody writes, opened or not", async () => {
	const heads = async () => (await Promise.all([talk(fly, onFly), talk(mac, onMac)])).map((said) => said.length);
	await settle();
	assert.deepEqual(await heads(), [8, 8]);
	assert.deepEqual([(await sessions(fly)).length, (await sessions(mac)).length], [1, 1]);
});

it("carries a new title", async () => {
	await as(mac, async (ctx) =>
		withTicks(await ctx.get(Workspace, { workspace: onMac }), "rename")!.setName({ name: "Trip to Rome" }, ctx),
	);
	assert.equal(await named(fly, "Trip to Rome"), onFly);
});

it("stays one session when it is renamed on one Pi while it goes on on the other", async () => {
	for (const [pi, session, other, its] of [
		[fly, onFly, mac, onMac],
		[mac, onMac, fly, onFly],
	] as const) {
		for (const wait of [0, 400, 900]) {
			await settle();
			const title = `Trip ${pi === fly ? "fly" : "mac"} ${wait}`;
			const rename = as(pi, async (ctx) =>
				withTicks(await ctx.get(Workspace, { workspace: session }), "rename")!.setName({ name: title }, ctx),
			);
			await sleep(wait);
			await Promise.all([rename, talk(other, its, `during ${title}`)]);
			await named(other, title);
			await heard(pi, session, `during ${title}`);
			await settle();
			assert.deepEqual([(await sessions(mac)).length, (await sessions(fly)).length], [1, 1], title);
		}
	}
});

it("keeps both versions, on both Pis, when both went on at once", async () => {
	await settle();
	await Promise.all([talk(fly, onFly, "split, on fly"), talk(mac, onMac, "split, on mac")]);
	const both = (all: Array<{ name: string }>) => all.length === 2;
	await eventually(() => sessions(fly), both, "two sessions on fly");
	await eventually(() => sessions(mac), both, "two sessions on mac");
	await settle();
	for (const pi of [fly, mac]) {
		const all = await sessions(pi);
		assert.equal(all.length, 2, JSON.stringify(all));
		const said = (await Promise.all(all.map(({ id }) => talk(pi, id))))
			.map((texts) => texts.at(-2) ?? "")
			.toSorted((a, b) => a.localeCompare(b));
		assert.deepEqual(said, ["split, on fly", "split, on mac"], JSON.stringify(all));
	}
	assert.deepEqual(
		(await sessions(fly)).map(({ name }) => name),
		(await sessions(mac)).map(({ name }) => name),
	);
});

it("brings a project to the other Pi with its sessions in it, both working in one folder", async () => {
	const folder = await realpath(await mkdtemp(join(tmpdir(), "session-sync-project-")));
	const [fresh, count] = [await project(mac, "Shop", folder), (await sessions(mac)).length];
	const inside = await make(mac, "Checkout", fresh);
	await talk(mac, inside, "in the project");
	const place = (await named(fly, "Shop")) as string as WorkspaceId;
	const copy = (
		await eventually(
			() => sessions(fly, place),
			(all) => all.length === 1,
			"its session on fly",
		)
	)[0];
	await heard(fly, copy.id, "in the project");
	assert.deepEqual([await folderOf(mac, inside), await folderOf(fly, copy.id)], [folder, folder]);
	// And back: a new title, a session moved out and one moved in.
	await as(fly, async (ctx) =>
		withTicks(await ctx.get(Workspace, { workspace: place }), "rename")!.setName({ name: "Shop 2" }, ctx),
	);
	assert.equal(await named(mac, "Shop 2"), fresh);
	await move(fly, copy.id, place, fly.root);
	assert.equal(await named(mac, "Checkout"), inside);
	await move(mac, inside, mac.root, fresh);
	await eventually(
		() => sessions(fly, place),
		(all) => all[0]?.id === copy.id,
		"the session back in its project on fly",
	);
	await settle();
	assert.equal((await sessions(mac)).length, count);
	// Made on both before they met: one project, not two.
	const twin = await realpath(await mkdtemp(join(tmpdir(), "session-sync-project-")));
	await Promise.all([project(mac, "Twin", twin), project(fly, "Twin", twin)]);
	await settle();
	for (const pi of [mac, fly]) {
		assert.equal((await sessions(pi)).filter(({ name }) => name === "Twin").length, 1);
	}
	for (const made of [folder, twin]) {
		await rm(made, { recursive: true });
	}
	for (const pi of [mac, fly]) {
		for (const { id, name } of await sessions(pi)) {
			if (["Shop 2", "Twin"].includes(name)) {
				await as(pi, async (ctx) =>
					withTicks(await ctx.get(Workspace, { workspace: pi.root }), "move")!.removeWorkspace(
						{ workspace: id as string as WorkspaceId },
						ctx,
					),
				);
			}
		}
	}
});

it("goes on after a restart, with nothing twice", async () => {
	await restartMac();
	await settle();
	assert.deepEqual([(await sessions(mac)).length, (await sessions(fly)).length], [2, 2]);
	const left = (await sessions(mac))[0];
	const there = await named(fly, left.name);
	await talk(fly, there, "after the restart");
	await heard(mac, left.id, "after the restart");
	assert.deepEqual([fly.t.errors, mac.t.errors], [[], []]);
});
