// When a session's store may be replaced: never while a message, an agent or an unknown release is in it.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, it } from "node:test";
import { activity, replace, snapshot } from "../store-file.ts";

let folder: string;
before(async () => {
	folder = await mkdtemp(join(tmpdir(), "session-sync-store-"));
});
after(() => rm(folder, { recursive: true, force: true }));

function store(name: string, sql: string): string {
	const file = join(folder, name);
	const database = new DatabaseSync(file);
	database.exec(sql);
	database.close();
	return file;
}
const TABLES = `CREATE TABLE "pi.harness.durable:entries" (id INTEGER, record TEXT); CREATE TABLE "pi.harness.durable:tasks" (status TEXT);
	CREATE TABLE "pi.harness.durable:submissions" (status TEXT); INSERT INTO "pi.harness.durable:entries" VALUES (7, '{}');`;

it("counts a message accepted but not in the transcript yet as work", async () => {
	const idle = store("idle", `${TABLES} INSERT INTO "pi.harness.durable:submissions" VALUES ('done');`);
	assert.deepEqual(await activity(idle), { entry: 7, working: false });
	const queued = store("queued", `${TABLES} INSERT INTO "pi.harness.durable:submissions" VALUES ('queued');`);
	assert.deepEqual(await activity(queued), { entry: 7, working: true });
	const running = store("running", `${TABLES} INSERT INTO "pi.harness.durable:tasks" VALUES ('running');`);
	assert.deepEqual(await activity(running), { entry: 7, working: true });
});

it("tells a session just made from a release it doesn't know", async () => {
	assert.deepEqual(await activity(join(folder, "none")), { entry: 0, working: false });
	assert.deepEqual(await activity(store("new", "CREATE TABLE chord_meta (a)")), { entry: 0, working: false });
	await assert.rejects(activity(store("other", 'CREATE TABLE "pi.harness.durable:entries2" (id)')), /no such table/);
});

it("replaces a store by a checked copy, keeping the old one, and refuses another", async () => {
	const { body } = await snapshot(store("theirs", TABLES), join(folder, "scratch"));
	const mine = store("mine/../mine.sqlite", TABLES.replace("(7,", "(3,"));
	await assert.rejects(replace(mine, body, 8), /not the one named/);
	assert.equal((await activity(mine)).entry, 3);
	await replace(mine, body, 7);
	assert.equal((await activity(mine)).entry, 7);
	assert.equal((await activity(join(folder, "before-sync.sqlite"))).entry, 3);
});
