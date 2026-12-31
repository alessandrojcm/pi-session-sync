// Archiving, deleting and restoring on one of two real Pis, and what the other one does.
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it } from "node:test";
import { BACKGROUND_CONTEXT as context, Workspace, withTicks } from "@earendil-works/pi-roam/v1";
import type { Ctx, PiRoamPrincipal, Reference, SessionId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { Things } from "@earendil-works/pi-roam/v1/server";
import {
	as,
	begin,
	end,
	eventually,
	fly,
	heard,
	loseEverything,
	mac,
	make,
	named,
	project,
	publishedNames as published,
	sessions,
	settle,
	talk,
} from "./pis.ts";
import type { Pi } from "./pis.ts";

before(() => begin());
after(end);

const place = (id: SessionId) => id as string as WorkspaceId;
type Move = NonNullable<ReturnType<typeof moveOf>>;
const moveOf = (place: Reference<typeof Workspace>) => withTicks(place, "move");
const at = <T>(pi: Pi, parent: WorkspaceId, act: (move: Move, ctx: Ctx<PiRoamPrincipal>) => Promise<T>) =>
	as(pi, async (ctx) => act(moveOf(await ctx.get(Workspace, { workspace: parent }))!, ctx));
const remove = (pi: Pi, workspace: WorkspaceId, parent = pi.root) =>
	at(pi, parent, (move, ctx) => move.removeWorkspace({ workspace }, ctx));
const archive = (pi: Pi, workspace: WorkspaceId, archived: boolean, parent = pi.root) =>
	at(pi, parent, (move, ctx) => move.archiveWorkspace({ workspace, archived }, ctx));
/** `true`: archived, `false`: alive, `undefined`: deleted. */
const archivedOf = (pi: Pi, workspace: WorkspaceId) =>
	pi.t.host.root(
		async (ctx) => (await (await ctx.get(Things, {})).archivedOf({ workspaces: [workspace] }, ctx))[0]?.archived,
		context,
	);
const becomes = (pi: Pi, workspace: WorkspaceId, archived: boolean | undefined, what: string) =>
	eventually(
		() => archivedOf(pi, workspace),
		(now) => now === archived,
		what,
	);

/** A session both have, with one answer in it. */
const both = async (name: string) => {
	const onMac = await make(mac, name);
	await talk(mac, onMac, `about ${name}`);
	const onFly = await named(fly, name);
	await heard(fly, onFly, `about ${name}`);
	await settle();
	return { onMac, onFly };
};

it("archives on the other Pi what was archived, and restores it there", async () => {
	const { onMac, onFly } = await both("Attic");
	await archive(mac, place(onMac), true);
	await becomes(fly, place(onFly), true, "archived on fly");
	await archive(fly, place(onFly), false);
	await becomes(mac, place(onMac), false, "restored on the mac");
	await talk(mac, onMac, "still here");
	await heard(fly, onFly, "still here");
});

it("goes on as before with a service that has nothing", async () => {
	const { onMac, onFly } = await both("Moved");
	loseEverything();
	for (const device of ["mac", "fly"]) {
		await eventually(
			() => published(device),
			(names) => names.length > 0,
			`${device} telling again`,
		);
	}
	await settle();
	await archive(mac, place(onMac), true);
	await becomes(fly, place(onFly), true, "archived on fly");
	await settle();
	assert.equal(await archivedOf(mac, place(onMac)), true);
	await archive(fly, place(onFly), false);
	await becomes(mac, place(onMac), false, "restored on the mac");
	await talk(fly, onFly, "on the new one");
	await heard(mac, onMac, "on the new one");
});

it("archives on the other Pi what was deleted, takes back what was published, and brings it back when restored", async () => {
	const before = (await published("mac")).length;
	const { onMac, onFly } = await both("Mistake");
	await remove(mac, place(onMac));
	await becomes(fly, place(onFly), true, "archived on fly");
	for (const device of ["mac", "fly"]) {
		await eventually(
			() => published(device),
			(names) => names.length === before,
			`its transcript gone from what ${device} published`,
		);
	}
	await settle();
	assert.equal(await archivedOf(mac, place(onMac)), undefined);
	await archive(fly, place(onFly), false);
	const again = await named(mac, "Mistake");
	await heard(mac, again, "about Mistake");
	await talk(mac, again, "back");
	await heard(fly, onFly, "back");
	await settle();
	assert.equal((await sessions(mac)).filter(({ name }) => name === "Mistake").length, 1);
});

it("keeps a session that went on there, and brings it back", async () => {
	const { onMac, onFly } = await both("Busy");
	const talking = talk(fly, onFly, "one more thing");
	await heard(fly, onFly, "one more thing");
	await remove(mac, place(onMac));
	await talking;
	const again = await named(mac, "Busy");
	await heard(mac, again, "one more thing");
	await settle();
	assert.equal(await archivedOf(fly, place(onFly)), false);
	assert.equal((await sessions(mac)).filter(({ name }) => name === "Busy").length, 1);
});

it("archives a deleted project there with its sessions, and brings both back", async () => {
	const folder = await realpath(await mkdtemp(join(tmpdir(), "session-sync-project-")));
	const onMac = await project(mac, "Shed", folder);
	const inside = await make(mac, "Tools", onMac);
	await talk(mac, inside, "a hammer");
	const onFly = place(await named(fly, "Shed"));
	const [copy] = await eventually(
		() => sessions(fly, onFly),
		(all) => all.length === 1,
		"its session on fly",
	);
	await heard(fly, copy.id, "a hammer");
	await settle();
	await remove(mac, onMac);
	await becomes(fly, onFly, true, "the project archived on fly");
	await settle();
	assert.equal(
		(await sessions(mac)).some(({ name }) => name === "Shed" || name === "Tools"),
		false,
	);
	await archive(fly, onFly, false);
	await eventually(
		() => sessions(mac),
		(all) => all.some(({ name }) => name === "Shed"),
		"the project back on the mac",
	);
	await rm(folder, { recursive: true });
});

it("leaves alone what was gone before this Pi kept a list, and settles", async () => {
	await settle();
	const names = async (pi: Pi) => (await sessions(pi)).map(({ name }) => name);
	assert.deepEqual(await names(mac), await names(fly));
	await settle();
	assert.deepEqual([mac.t.errors, fly.t.errors], [[], []]);
});
