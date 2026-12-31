// One Pi's published files as a log: each line sets a file or takes it away, the last one counts. Small files are in
// the line; a big one is a blob of its own beside the log, put there before the line that names it. Only its own Pi
// writes a log, so nothing is ever written twice at once.
//
// A log grows with every line, so its writer begins a new one now and then, with what is there now; `<device>/logs`
// says which one counts.

import { randomBytes } from "node:crypto";
import type { Streams } from "./streams.ts";

type File = { readonly text: string } | { readonly blob: string };
type Line = { readonly path: string; readonly file: File | null };

/** Read again after this long, also when nothing is said to have come. */
const ANYWAY_MS = 10 * 60_000;

/** How long a first word is waited for at a time. */
const APPEARS_MS = 5000;

/** Lines after which a log is written anew, once most of them are superseded. */
const LONG = 2000;

export class Files {
	readonly #streams: Streams;
	readonly #device: string;
	#files = new Map<string, File>();
	/** The log read, the pointer's and the log's offsets, and how many lines it has. */
	#log: string | undefined;
	#pointer: string | undefined;
	#offset: string | undefined;
	#lines = 0;
	/** What the service's line said at the last read, and when that was. */
	#mark: string | undefined;
	#readAt = 0;
	#reading: Promise<void> = Promise.resolve();

	constructor(streams: Streams, device: string) {
		this.#streams = streams;
		this.#device = device;
	}

	/** Reads what was published since the last time. */
	refresh(signal?: AbortSignal): Promise<void> {
		// One at a time: an older read taken after a newer one would bring back what was replaced.
		const read = this.#reading.then(() => this.#refresh(signal));
		this.#reading = read.catch(() => {});
		return read;
	}

	async #refresh(signal: AbortSignal | undefined): Promise<void> {
		// Asked before the read: what comes during it is read the next time.
		const mark = () => this.#streams.mark([`${this.#device}/logs`, ...(this.#log === undefined ? [] : [this.#log])]);
		const now = mark();
		if (now !== undefined && now === this.#mark && Date.now() - this.#readAt < ANYWAY_MS) {
			return;
		}
		const log = this.#log;
		await this.#read(signal);
		this.#mark = log === this.#log ? now : undefined;
		this.#readAt = Date.now();
	}

	async #read(signal: AbortSignal | undefined): Promise<void> {
		for (let again = false; ; again = true) {
			const pointers = await this.#streams.read<string>(`${this.#device}/logs`, this.#pointer, signal);
			// Gone: the service lost everything, or nothing was ever published.
			if (pointers === undefined) {
				return this.#forget(undefined);
			}
			const newest = pointers.items.at(-1);
			if (newest !== undefined && newest !== this.#log) {
				this.#forget(newest);
			}
			this.#pointer = pointers.next;
			if (this.#log === undefined) {
				return;
			}
			const page = await this.#streams.read<Line>(this.#log, this.#offset, signal);
			if (page !== undefined) {
				this.#take(page.items);
				this.#offset = page.next;
				return;
			}
			// A new log began between the two reads; or the service lost this one, and its writer begins anew.
			this.#forget(undefined);
			if (again) {
				return;
			}
		}
	}

	/** Waits for something newer than what was read, for as long as the service holds a request: whether it came. */
	async news(signal: AbortSignal): Promise<boolean> {
		const [name, from] =
			this.#log === undefined ? [`${this.#device}/logs`, this.#pointer] : [this.#log, this.#offset];
		// Nothing published yet.
		if (from === undefined) {
			await this.#streams.appears(name, APPEARS_MS, signal);
			return !signal.aborted && this.#streams.exists(name, signal);
		}
		// Nothing rang since the last read: waited for without asking, so a service nobody uses can sleep.
		const names = [`${this.#device}/logs`, name];
		const rung = this.#streams.rings(names, signal);
		const now = this.#streams.mark([...new Set(names)]);
		if (now !== undefined && now === this.#mark) {
			await rung;
			return !signal.aborted;
		}
		const page = await this.#streams.follow(name, from, undefined, signal);
		// The log is gone: a new one began.
		return page === undefined || page.items.length > 0;
	}

	/** Every path under `folder` (`""`: all). */
	paths(folder = ""): Array<string> {
		return [...this.#files.keys()].filter((path) => path.startsWith(folder));
	}

	/** A small file's text. */
	text(path: string): string | undefined {
		const file = this.#files.get(path);
		return file !== undefined && "text" in file ? file.text : undefined;
	}

	/** A big file's bytes. */
	async bytes(path: string, signal?: AbortSignal): Promise<Uint8Array> {
		const file = this.#files.get(path);
		const found = file !== undefined && "blob" in file ? await this.#streams.get(file.blob, signal) : undefined;
		if (found === undefined) {
			throw new Error(`session-sync: ${this.#device}/${path} is missing`);
		}
		return found;
	}

	async putBytes(path: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
		const blob = `${this.#device}/blobs/${randomBytes(12).toString("hex")}`;
		await this.#streams.put(blob, bytes, signal);
		await this.write({ [path]: { blob } }, signal);
	}

	/** Sets files and takes others away (`null`), in one step. */
	async write(files: Readonly<Record<string, string | { readonly blob: string } | null>>, signal?: AbortSignal) {
		const lines: Array<Line> = [];
		const unused: Array<string> = [];
		for (const [path, file] of Object.entries(files)) {
			const old = this.#files.get(path);
			if (file === null && old === undefined) {
				continue;
			}
			if (typeof file === "string" && old !== undefined && "text" in old && old.text === file) {
				continue;
			}
			lines.push({ path, file: typeof file === "string" ? { text: file } : file });
			if (old !== undefined && "blob" in old) {
				unused.push(old.blob);
			}
		}
		if (lines.length === 0) {
			return;
		}
		if (this.#log === undefined || (this.#lines > LONG && this.#lines > 4 * this.#files.size)) {
			await this.#begin(signal);
		}
		await this.#streams.append(this.#log!, lines, signal);
		this.#take(lines);
		// After the line that no longer names them: a reader in between finds them missing and asks again.
		for (const blob of unused) {
			await this.#streams.remove(blob, signal);
		}
	}

	/** Begins a new log with what is there, and drops the one before. */
	async #begin(signal?: AbortSignal): Promise<void> {
		const before = this.#log;
		const log = `${this.#device}/log-${randomBytes(6).toString("hex")}`;
		const lines = [...this.#files].map(([path, file]): Line => ({ path, file }));
		await this.#streams.create(log, signal);
		await this.#streams.append(log, lines, signal);
		await this.#streams.append(`${this.#device}/logs`, [log], signal);
		this.#log = log;
		this.#offset = undefined;
		this.#lines = lines.length;
		if (before !== undefined) {
			await this.#streams.remove(before, signal);
		}
	}

	#forget(log: string | undefined): void {
		this.#files = new Map();
		this.#log = log;
		this.#pointer = undefined;
		this.#offset = undefined;
		this.#lines = 0;
	}

	#take(lines: ReadonlyArray<Line>): void {
		this.#lines += lines.length;
		for (const { path, file } of lines) {
			if (file === null) {
				this.#files.delete(path);
			} else {
				this.#files.set(path, file);
			}
		}
	}
}
