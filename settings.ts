// How this Pi is set up to sync: `~/.config/pi/session-sync.json`, read when the plugin loads. Without it the plugin
// does nothing. A file of its own and no thing: two Pis are set up once, by their owner.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { int, obj, opt, str } from "@earendil-works/pi-roam/v1";
import type { Static } from "@earendil-works/pi-roam/v1";
import { checkValue } from "@earendil-works/pi-roam/v1/server";
import { missing } from "./store-file.ts";

/** A Pi's name: one path segment of its streams. */
const Device = str({ min: 1, max: 40, pattern: "^[a-z0-9][a-z0-9-]*$" });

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
		token: str({ min: 1, max: 1000 }),
		key: str({ min: 20, max: 1000 }),
	}),
	peerMachine: opt(str({ min: 1, max: 200 })),
	everyMs: opt(int({ min: 100 })),
	aliveMs: opt(int({ min: 100 })),
});
export type Settings = Static<typeof Settings>;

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
	const { device, peer } = settings as Settings;
	if (device === peer) {
		throw new Error(`session-sync: ${file}: the two Pis need two names`);
	}
	return settings as Settings;
}
