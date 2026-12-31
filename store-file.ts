// A session's store file, read beside its running worker and replaced while none runs.
// It reads three tables of Pi Roam's own by name (`entries`, `tasks`, `submissions`): a release that renames them fails every read here,
// so nothing is published or replaced.

import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { missing } from "./missing.ts";
import type { Sent } from "./slots.ts";

/** Where a session's worker keeps what it sent, beside the store. */
export const SENT = "session-sync";

const ENTRIES = '"pi.harness.durable:entries"';
const TASKS = '"pi.harness.durable:tasks"';
const SUBMISSIONS = '"pi.harness.durable:submissions"';

/** The newest entry's id (0: none) and whether an agent works, sleeps or waits. */
export type Activity = { readonly entry: number; readonly working: boolean };

/** What a store file holds now; no entry and no work when there is no file yet. */
export async function activity(file: string): Promise<Activity> {
	if (!(await exists(file))) {
		return { entry: 0, working: false };
	}
	const store = new DatabaseSync(file, { readOnly: true, timeout: 2000 });
	try {
		// A worker that only starts has made none of the harness's tables yet; one of them missing alone is a release this
		// plugin doesn't know, and fails below.
		const made = store.prepare("SELECT 1 FROM sqlite_master WHERE name LIKE 'pi.harness.durable:%' LIMIT 1").get();
		if (made === undefined) {
			return { entry: 0, working: false };
		}
		const { entry } = store.prepare(`SELECT coalesce(max(id), 0) AS entry FROM ${ENTRIES}`).get() as {
			entry: number;
		};
		const open = store.prepare(`SELECT 1 FROM ${TASKS} WHERE status <> 'terminal' LIMIT 1`).get();
		// A message accepted but in no entry yet: replacing the store now would lose it.
		const waiting = store.prepare(`SELECT 1 FROM ${SUBMISSIONS} WHERE status IN ('queued', 'placed') LIMIT 1`).get();
		return { entry, working: open !== undefined || waiting !== undefined };
	} finally {
		store.close();
	}
}

/** What the worker of the session with store `file` keeps of the turns it sent; `undefined` when it sent none. */
export async function sentOf(file: string): Promise<Sent | undefined> {
	const text = await readFile(join(dirname(file), SENT, "turns.json"), "utf8").catch(() => undefined);
	return text === undefined ? undefined : (JSON.parse(text) as Sent);
}

/** A compressed whole copy of a store at one moment, its worker running or not, and that copy's newest entry. */
export async function snapshot(
	file: string,
	scratch: string,
): Promise<{ readonly body: Uint8Array; readonly activity: Activity }> {
	await mkdir(scratch, { recursive: true, mode: 0o700 });
	const copy = join(scratch, `${randomBytes(6).toString("hex")}.sqlite`);
	try {
		// Made private before SQLite writes it: an empty file is a database to `VACUUM INTO`.
		await writeFile(copy, "", { mode: 0o600 });
		const store = new DatabaseSync(file, { readOnly: true, timeout: 2000 });
		try {
			store.prepare("VACUUM INTO ?").run(copy);
		} finally {
			store.close();
		}
		return { body: await promisify(gzip)(await readFile(copy)), activity: await activity(copy) };
	} finally {
		await rm(copy, { force: true });
	}
}

/** The entry `entry` of the store `file` by its content; `undefined` when it has none of that number. */
export async function entryOf(file: string, entry: number): Promise<string | undefined> {
	if (!(await exists(file))) {
		return undefined;
	}
	const store = new DatabaseSync(file, { readOnly: true, timeout: 2000 });
	try {
		const made = store.prepare("SELECT 1 FROM sqlite_master WHERE name = 'pi.harness.durable:entries'").get();
		const row =
			made && (store.prepare(`SELECT record FROM ${ENTRIES} WHERE id = ?`).get(entry) as { record: string });
		return row && createHash("sha256").update(row.record).digest("hex");
	} finally {
		store.close();
	}
}

const incomingOf = (file: string) => join(dirname(file), "incoming.sqlite");

/** Puts the snapshot `body` beside the store `file` and checks it; its newest entry `entry` by its content. */
export async function bring(file: string, body: Uint8Array, entry: number): Promise<string | undefined> {
	const directory = dirname(file);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	await chmod(directory, 0o700);
	const incoming = incomingOf(file);
	await rm(incoming, { force: true });
	await writeFile(incoming, await promisify(gunzip)(body), { mode: 0o600, flush: true });
	const store = new DatabaseSync(incoming, { readOnly: true });
	try {
		const check = store.prepare("PRAGMA quick_check").get() as Record<string, unknown>;
		if (Object.values(check)[0] !== "ok") {
			throw new Error("session-sync: the copy received is damaged");
		}
	} finally {
		store.close();
	}
	if ((await activity(incoming)).entry !== entry) {
		throw new Error("session-sync: the copy received is not the one named");
	}
	return entryOf(incoming, entry);
}

/**
 * Puts what `bring` checked in the place of the store `file`, whose worker is stopped. The store it replaces is kept
 * beside it as `before-sync.sqlite`, until the next one.
 */
export async function swap(file: string): Promise<void> {
	const directory = dirname(file);
	const incoming = incomingOf(file);
	if (await exists(file)) {
		// What the log still holds goes into the file before it moves, or the copy kept would lack it.
		const old = new DatabaseSync(file);
		try {
			old.exec("PRAGMA wal_checkpoint(TRUNCATE)");
		} finally {
			old.close();
		}
		await rename(file, join(directory, "before-sync.sqlite"));
	}
	// A log left beside the new file would be replayed into it.
	for (const suffix of ["-wal", "-shm"]) {
		await rm(`${file}${suffix}`, { force: true });
	}
	await rename(incoming, file);
	// The stream its changes went to is the old store's (`outgoing.ts`).
	await rm(join(directory, SENT), { recursive: true, force: true });
}

/** Both at once: `bring`, then `swap`. */
export async function replace(file: string, body: Uint8Array, entry: number): Promise<void> {
	await bring(file, body, entry);
	await swap(file);
}

async function exists(file: string): Promise<boolean> {
	return stat(file).then(
		() => true,
		(error: unknown) => {
			if (missing(error)) {
				return false;
			}
			throw error;
		},
	);
}
