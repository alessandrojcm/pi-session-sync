// Which session or project here is which name in the folder, and what each last shared: one file each, written whole and
// renamed into place at each change. In the data directory, not the state one: on a Mac that is in Logs, which cleaners
// empty.

import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Link } from "./versions.ts";
import { missing } from "./store-file.ts";

export class JsonFile<T> {
	readonly #file: string;
	#items: Map<string, T> | undefined;

	constructor(file: string) {
		this.#file = file;
	}

	/** Reads the file at the first call. A damaged one throws: starting over would make everything twice. */
	async load(): Promise<void> {
		if (this.#items !== undefined) {
			return;
		}
		const text = await readFile(this.#file, "utf8").catch((error: unknown) => {
			if (missing(error)) {
				return "{}";
			}
			throw error;
		});
		this.#items = new Map(Object.entries(JSON.parse(text) as Record<string, T>));
	}

	get(key: string): T | undefined {
		return this.#all.get(key);
	}

	all(): Iterable<T> {
		return this.#all.values();
	}

	entries(): Iterable<[string, T]> {
		return this.#all.entries();
	}

	/** The first key whose item passes `test`. */
	find(test: (item: T) => boolean): string | undefined {
		for (const [key, item] of this.#all) {
			if (test(item)) {
				return key;
			}
		}
		return undefined;
	}

	/** Sets `key`; written only when it changes something. */
	async set(key: string, item: T): Promise<void> {
		if (JSON.stringify(this.#all.get(key)) === JSON.stringify(item)) {
			return;
		}
		this.#all.set(key, item);
		await this.#save();
	}

	async drop(key: string): Promise<void> {
		if (this.#all.delete(key)) {
			await this.#save();
		}
	}

	get #all(): Map<string, T> {
		if (this.#items === undefined) {
			throw new Error("session-sync: links not loaded");
		}
		return this.#items;
	}

	async #save(): Promise<void> {
		await mkdir(dirname(this.#file), { recursive: true });
		const temporary = `${this.#file}.tmp`;
		await writeFile(temporary, JSON.stringify(Object.fromEntries(this.#all)), { mode: 0o600, flush: true });
		await rename(temporary, this.#file);
	}
}

/** The sessions' links. */
export class Links extends JsonFile<Link> {
	/** Gives `session` a name in the folder. */
	async add(session: string): Promise<string> {
		const name = randomBytes(12).toString("hex");
		await this.set(name, { session, head: null, entry: 0 });
		return name;
	}

	/** Gives the session named `name` a new name, nothing shared under it yet: the old one is the other Pi's. */
	async rename(name: string): Promise<void> {
		const { session } = this.get(name)!;
		await this.drop(name);
		await this.add(session);
	}
}
