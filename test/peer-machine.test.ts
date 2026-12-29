// A project on fly's own disk, which the mac reaches as a machine of its own (`peerMachine`).
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it } from "node:test";
import type { WorkspaceId } from "@earendil-works/pi-roam/v1";
import {
	begin,
	end,
	eventually,
	fly,
	folderOf,
	heard,
	mac,
	make,
	named,
	project,
	sessions,
	settle,
	talk,
} from "./pis.ts";

before(() => begin([], [], "mac"));
after(end);

it("brings a project on the other Pi's disk here, its sessions working in its folder", async () => {
	const folder = await realpath(await mkdtemp(join(tmpdir(), "session-sync-project-")));
	const onFly = await project(fly, "Server", folder);
	const inside = await make(fly, "Logs", onFly);
	await talk(fly, inside, "rotate them");
	const onMac = (await named(mac, "Server")) as string as WorkspaceId;
	const [copy] = await eventually(
		() => sessions(mac, onMac),
		(all) => all.length === 1,
		"its session on the mac",
	);
	await heard(mac, copy!.id, "rotate them");
	await eventually(
		() => folderOf(mac, copy!.id),
		(where) => where === folder,
		"the session in the project's folder",
	);
	await talk(mac, copy!.id, "done here");
	await heard(fly, inside, "done here");
	await settle();
	assert.deepEqual([(await sessions(mac)).length, (await sessions(fly)).length], [1, 1]);
	await rm(folder, { recursive: true });
});
