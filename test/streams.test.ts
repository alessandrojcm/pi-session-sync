// The stream service as both Pis use it, against the protocol's own reference server: no Pi runs.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, it } from "node:test";
import { DurableStreamTestServer } from "@durable-streams/server";
import { Files } from "../files.ts";
import { Streams } from "../streams.ts";

const outside = process.env.STREAMS;
const service = new DurableStreamTestServer({ port: 0 });
let url: string;
const token = process.env.STREAMS_TOKEN ?? "test";
const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
const key = "a key only the two Pis have";
const open = (over: { key?: string } = {}) => new Streams({ url, token, key, ...over });

before(async () => {
	url = `${outside ?? (await service.start())}/${randomUUID()}`;
});
after(() => (outside === undefined ? service.stop() : undefined));

it("gives back a log's items in order, from where one left off", async () => {
	const streams = open();
	assert.equal(await streams.read("mac/none"), undefined);
	await streams.append("mac/one", [{ a: 1 }, { a: 2 }]);
	const first = await streams.read("mac/one");
	assert.deepEqual(first?.items, [{ a: 1 }, { a: 2 }]);
	const waiting = streams.follow("mac/one", first.next, undefined, new AbortController().signal);
	await streams.append("mac/one", ["three"]);
	assert.deepEqual((await waiting)?.items, ["three"]);
	assert.deepEqual((await streams.read("mac/one", first.next))?.items, ["three"]);
});

it("keeps a blob of several pieces whole", async () => {
	const streams = open();
	const bytes = new Uint8Array(2_500_000).map((_, i) => (i * 31) % 251);
	await streams.put("mac/blobs/big", bytes);
	assert.deepEqual(Buffer.compare(Buffer.from((await streams.get("mac/blobs/big"))!), Buffer.from(bytes)), 0);
	await streams.remove("mac/blobs/big");
	assert.equal(await streams.get("mac/blobs/big"), undefined);
});

it("shows the service nothing, and takes nothing that was not written for that place with that key", async () => {
	const streams = open();
	await streams.append("mac/secret", [{ said: "the password is swordfish" }]);
	const raw = await (await fetch(`${url}/mac/secret?offset=-1`, { headers })).text();
	assert.ok(!raw.includes("swordfish"));
	await assert.rejects(open({ key: "another key, of somebody else" }).read("mac/secret"));
	await fetch(`${url}/mac/moved`, { method: "PUT", headers });
	await fetch(`${url}/mac/moved`, { method: "POST", headers, body: raw });
	await assert.rejects(streams.read("mac/moved"));
});

it("keeps files as the last line says, for a reader who comes late or was there all along", async () => {
	const [mine, theirs] = [new Files(open(), "pi"), new Files(open(), "pi")];
	await mine.refresh();
	await mine.write({ a: "1", b: "2" });
	await theirs.refresh();
	await mine.putBytes("c", new TextEncoder().encode("big"));
	await mine.write({ a: "3", b: null });
	for (const reader of [theirs, new Files(open(), "pi")]) {
		await reader.refresh();
		assert.deepEqual([reader.paths().sort(), reader.text("a"), reader.text("b")], [["a", "c"], "3", undefined]);
		assert.equal(new TextDecoder().decode(await reader.bytes("c")), "big");
	}
});

it("begins anew when its log is gone, and its readers follow", async () => {
	const [mine, theirs] = [new Files(open(), "lost"), new Files(open(), "lost")];
	await mine.refresh();
	await mine.write({ a: "1" });
	await theirs.refresh();
	const [log] = (await open().read<string>("lost/logs"))!.items;
	await open().remove(log);
	for (const files of [mine, theirs]) {
		await files.refresh();
		assert.deepEqual(files.paths(), []);
	}
	await mine.write({ a: "2" });
	await theirs.refresh();
	assert.equal(theirs.text("a"), "2");
});

it("asks a service that has nothing, or is gone, now and then only", async () => {
	const asked: Array<string> = [];
	const real = globalThis.fetch;
	globalThis.fetch = (...args) => {
		asked.push(String(args[0]));
		return real(...args);
	};
	try {
		for (const streams of [open(), new Streams({ url: "http://127.0.0.1:9", token: "test", key })]) {
			asked.length = 0;
			await streams.appears("nobody/now", 1000, AbortSignal.timeout(2000));
			assert.ok(asked.length <= 3, asked.join("\n"));
		}
	} finally {
		globalThis.fetch = real;
	}
});

it("begins a new log when the old one is long, and its readers go on", async () => {
	const [mine, theirs] = [new Files(open(), "long"), new Files(open(), "long")];
	await mine.refresh();
	await mine.write({ kept: "yes" });
	await theirs.refresh();
	const news = theirs.news(new AbortController().signal);
	for (let i = 0; i <= 2010; i += 10) {
		await mine.write(Object.fromEntries(Array.from({ length: 10 }, (_, j) => [`f${j}`, `${i}`])));
	}
	assert.equal(await news, true);
	const logs = (await open().read<string>("long/logs"))!.items;
	assert.equal(logs.length, 2);
	assert.equal(await open().read(logs[0]), undefined);
	await theirs.refresh();
	assert.deepEqual([theirs.text("kept"), theirs.text("f3"), theirs.paths().length], ["yes", "2010", 11]);
});
