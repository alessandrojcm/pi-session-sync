// What synced documents, widgets and boards hold, each as a text: each kept once under its hash, here and beside the head that names it, so a head stays
// small and a merge finds the text both Pis last had. And how two changes of one text come together.

import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { missing } from "./store-file.ts";

export const hashOf = (text: string): string => createHash("sha256").update(text).digest("hex");

export class Texts {
	readonly #directory: string;

	constructor(directory: string) {
		this.#directory = directory;
	}

	async put(text: string): Promise<string> {
		const hash = hashOf(text);
		if ((await this.get(hash)) !== undefined) {
			return hash;
		}
		await mkdir(this.#directory, { recursive: true, mode: 0o700 });
		const temporary = join(this.#directory, `${randomBytes(6).toString("hex")}.tmp`);
		await writeFile(temporary, text, { mode: 0o600 });
		await rename(temporary, join(this.#directory, hash));
		return hash;
	}

	async get(hash: string): Promise<string | undefined> {
		return readFile(join(this.#directory, hash), "utf8").catch((error: unknown) => {
			if (missing(error)) {
				return undefined;
			}
			throw error;
		});
	}

	/** Has the text `hash`, asking `from` when it isn't here. */
	async fetch(hash: string, from: () => Promise<string>): Promise<void> {
		if ((await this.get(hash)) !== undefined) {
			return;
		}
		if ((await this.put(await from())) !== hash) {
			throw new Error("session-sync: a text received is damaged");
		}
	}

	/** Forgets every text but `used`. */
	async keep(used: ReadonlySet<string>): Promise<void> {
		const files = await readdir(this.#directory).catch(() => []);
		for (const file of files) {
			if (!used.has(file)) {
				await rm(join(this.#directory, file), { force: true });
			}
		}
	}
}

/**
 * `mine` and `theirs`, both made from `base`, as one text, line by line: a stretch only one changed, or both the same
 * way, is taken as it is now. `undefined` where they changed one stretch differently, or nobody knows what they were
 * made from.
 */
export function together(base: string | undefined, mine: string, theirs: string): string | undefined {
	if (mine === theirs || theirs === base) {
		return mine;
	}
	if (mine === base) {
		return theirs;
	}
	if (base === undefined) {
		return undefined;
	}
	const [old, a, b] = [base.split("\n"), mine.split("\n"), theirs.split("\n")];
	const [inA, inB] = [kept(old, a), kept(old, b)];
	const both: Array<string> = [];
	const at = { old: 0, a: 0, b: 0 };
	// Up to each line all three have, and then to their ends.
	for (let line = 0; line <= old.length; line++) {
		const end = line === old.length;
		const [toA, toB] = end ? [a.length, b.length] : [inA[line], inB[line]];
		if (toA === undefined || toB === undefined) {
			continue;
		}
		const [was, one, other] = [old.slice(at.old, line), a.slice(at.a, toA), b.slice(at.b, toB)];
		if (equal(one, other) || equal(other, was)) {
			both.push(...one);
		} else if (equal(one, was)) {
			both.push(...other);
		} else {
			return undefined;
		}
		if (!end) {
			both.push(old[line]);
		}
		Object.assign(at, { old: line + 1, a: toA + 1, b: toB + 1 });
	}
	return both.join("\n");
}

const equal = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
	a.length === b.length && a.every((x, i) => x === b[i]);

/** The most comparisons of lines a merge makes: past it (two rewrites of a long text) their middles count as changed. */
const COMPARED_MAX = 4_000_000;

/** Where each line of `old` is in `now`: the longest run of lines both have, in order; none for a line that went. */
function kept(old: ReadonlyArray<string>, now: ReadonlyArray<string>): Array<number | undefined> {
	const at: Array<number | undefined> = Array.from({ length: old.length });
	const most = Math.min(old.length, now.length);
	let from = 0;
	for (; from < most && old[from] === now[from]; from++) {
		at[from] = from;
	}
	let [m, n] = [old.length, now.length];
	for (; m > from && n > from && old[m - 1] === now[n - 1]; m--, n--) {
		at[m - 1] = n - 1;
	}
	const [rows, columns] = [m - from, n - from];
	if (rows * columns > COMPARED_MAX) {
		return at;
	}
	const width = columns + 1;
	const longest = new Uint32Array((rows + 1) * width);
	for (let i = rows - 1; i >= 0; i--) {
		for (let j = columns - 1; j >= 0; j--) {
			longest[i * width + j] =
				old[from + i] === now[from + j]
					? longest[(i + 1) * width + j + 1] + 1
					: Math.max(longest[(i + 1) * width + j], longest[i * width + j + 1]);
		}
	}
	for (let i = 0, j = 0; i < rows && j < columns;) {
		if (old[from + i] === now[from + j]) {
			at[from + i++] = from + j++;
		} else if (longest[(i + 1) * width + j] >= longest[i * width + j + 1]) {
			i++;
		} else {
			j++;
		}
	}
	return at;
}
