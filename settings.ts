// How this Pi is set up to sync: `~/.config/pi/session-sync.json`, read when the plugin loads. Without it the plugin
// does nothing. A file of its own and no thing: two Pis are set up once, by their owner.

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { arr, int, obj, opt, str, union } from "@earendil-works/pi-roam/v1";
import type { Static } from "@earendil-works/pi-roam/v1";
import { checkValue } from "@earendil-works/pi-roam/v1/server";
import { missing } from "./missing.ts";

/** A Pi's name: one path segment of its streams. */
const Device = str({ min: 1, max: 40, pattern: "^[a-z0-9][a-z0-9-]*$" });

/** A secret as it is, or the program (its whole path) and arguments that print it, such as fnox: then no file here holds it. */
const Secret = union([
	str({ min: 1, max: 1000 }),
	obj({ command: arr(str({ min: 1, max: 1000 }), { min: 1, max: 20 }) }),
]);

/**
 * `device` is this Pi's name and `peer` the other one's. `streams` is the service both reach: its address, the token it
 * lets them in by, and the key everything is encrypted with, which only the two Pis have. `peerMachine` is the machine
 * the other Pi runs on, as a machine thing of this one, so projects on its disk are here too; `everyMs`: at most this
 * long between two passes; `aliveMs`: how often a working Pi says that it is there (three times that without a word: it is
 * gone).
 */
const Settings = obj({
	device: Device,
	peer: Device,
	streams: obj({
		url: str({ min: 1, max: 1000, pattern: "^https?://" }),
		token: Secret,
		key: Secret,
	}),
	peerMachine: opt(str({ min: 1, max: 200 })),
	everyMs: opt(int({ min: 100 })),
	aliveMs: opt(int({ min: 100 })),
});
type Written = Static<typeof Settings>;
export type Settings = Omit<Written, "streams"> & {
	readonly streams: { readonly url: string; readonly token: string; readonly key: string };
};

/** The settings of the Pi whose user's home is `home`; `undefined` without the file; a wrong one throws. */
export async function settingsIn(home: string): Promise<Settings | undefined> {
	const file = join(home, ".config", "pi", "session-sync.json");
	const text = await readFile(file, "utf8").catch((error: unknown) => {
		if (missing(error)) {
			return undefined;
		}
		throw error;
	});
	if (text === undefined) {
		return undefined;
	}
	const settings: unknown = JSON.parse(text);
	const wrong = checkValue(Settings, settings);
	if (wrong !== undefined) {
		throw new Error(`session-sync: ${file}: ${wrong}`);
	}
	const written = settings as Written;
	const { device, peer } = written;
	if (device === peer) {
		throw new Error(`session-sync: ${file}: the two Pis need two names`);
	}
	const { url, token, key } = written.streams;
	// The token first: who changes both writes it last, so a new one never comes with the old key.
	const letsIn = await secret("token", token, home);
	const streams = { url, token: letsIn, key: await secret("key", key, home) };
	if (streams.key.length < 20) {
		throw new Error("session-sync: the key is too short");
	}
	return { ...written, streams };
}

/** The secret `written` stands for. What a program printed is in no error. */
async function secret(name: string, written: Static<typeof Secret>, home: string): Promise<string> {
	if (typeof written === "string") {
		return written;
	}
	const [program, ...args] = written.command;
	const env = { ...process.env, HOME: home };
	const said = await promisify(execFile)(program, args, { cwd: home, env, timeout: 20_000 }).then(
		({ stdout }) => stdout.trim(),
		(error: unknown) => {
			const code = error instanceof Error && "code" in error ? error.code : "unknown";
			throw new Error(`session-sync: the program that has the ${name} failed (${String(code)})`);
		},
	);
	if (said === "") {
		throw new Error(`session-sync: the program that has the ${name} printed nothing`);
	}
	return said;
}
