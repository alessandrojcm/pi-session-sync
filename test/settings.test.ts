// The settings file, with secrets that a program prints.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it } from "node:test";
import { settingsIn } from "../settings.ts";

let home: string;
before(async () => {
	home = await mkdtemp(join(tmpdir(), "session-sync-settings-"));
	await mkdir(join(home, ".config", "pi"), { recursive: true });
});
after(() => rm(home, { recursive: true, force: true }));

const runs = (script: string) => ({ command: [process.execPath, "-e", script] });
const written = (token: unknown, key: unknown) =>
	writeFile(
		join(home, ".config", "pi", "session-sync.json"),
		JSON.stringify({ device: "mac", peer: "fly", streams: { url: "https://streams.example", token, key } }),
	);

it("takes secrets as they are, or from the program that prints them", async () => {
	await written("a token", "a key only the two Pis have");
	const plain = await settingsIn(home);
	await written(runs("console.log('a token')"), runs("console.log('a key only the two Pis have')"));
	assert.deepEqual(await settingsIn(home), plain);
	assert.equal(plain?.streams.token, "a token");
});

it("never says what a program printed when it fails", async () => {
	await written(
		runs("console.log('swordfish'); console.error('swordfish'); process.exit(3)"),
		"a key only the two Pis have",
	);
	await assert.rejects(settingsIn(home), (error: Error) => {
		assert.match(error.message, /the token failed \(3\)/);
		assert.doesNotMatch(String(error.stack), /swordfish/);
		return true;
	});
	await written("a token", runs("0"));
	await assert.rejects(settingsIn(home), /printed nothing/);
});
