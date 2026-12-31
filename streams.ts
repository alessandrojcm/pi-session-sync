// The service both Pis reach, spoken to by the Durable Streams protocol (https://durablestreams.com): append-only
// streams, read from an offset on and followed live. Everything is packed and encrypted here (AES-256-GCM, a key only
// the two Pis have), bound to its stream's name, so the service holds nothing it can read or move elsewhere.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { Bell } from "./bell.ts";

export type StreamSettings = { readonly url: string; readonly token: string; readonly key: string };

/** What a read found, and where the next one goes on; `value` items in the order they were appended. */
export type Page<T> = {
	readonly items: ReadonlyArray<T>;
	readonly next: string;
	/** For the next long poll. */
	readonly cursor?: string | undefined;
};

/** The service answered something else than asked for. */
export class StreamError extends Error {
	readonly status: number;
	constructor(what: string, status: number) {
		super(`session-sync: the stream service answered ${status} to ${what}`);
		this.status = status;
	}
}

const START = "-1";
/** A request that never ends is a lost connection; a live read waits longer than the service holds one open. */
const TIMEOUT_MS = 30_000;
const LIVE_MS = 90_000;
/** With a line that rings, asked anyway after this long. */
const RUNG_MS = 10 * 60_000;
/** A blob goes in pieces of this size: a service bounds one append. */
const PIECE = 1024 * 1024;
const NONCE = 12;
const TAG = 16;

export class Streams {
	readonly #base: string;
	readonly #headers: Record<string, string> = {};
	#key!: Buffer;
	readonly #bell: Bell;

	constructor({ url, token, key }: StreamSettings) {
		this.#base = url.replace(/\/+$/, "");
		this.use({ token, key });
		this.#bell = new Bell(this.#base, this.#headers);
	}

	/** Goes on with another token and key: they were changed. */
	use({ token, key }: Pick<StreamSettings, "token" | "key">): void {
		// The same object: the line that rings has it too.
		this.#headers.authorization = `Bearer ${token}`;
		this.#key = createHash("sha256").update(key).digest();
	}

	/** Makes the log `name` if it isn't there. */
	async create(name: string, signal?: AbortSignal): Promise<void> {
		await this.#ask("PUT", name, { type: "application/json", ok: [200, 201], signal });
	}

	async exists(name: string, signal?: AbortSignal): Promise<boolean> {
		return (await this.#ask("HEAD", name, { ok: [200, 404, 410], signal })).status === 200;
	}

	/** Appends `items` to the log `name`, all or none; made when it isn't there. */
	async append(name: string, items: ReadonlyArray<unknown>, signal?: AbortSignal): Promise<void> {
		if (items.length === 0) {
			return;
		}
		const body = JSON.stringify(await Promise.all(items.map((item) => this.#seal(name, item))));
		const send = (ok: Array<number>) => this.#ask("POST", name, { type: "application/json", body, ok, signal });
		if ((await send([200, 204, 404])).status !== 404) {
			return;
		}
		await this.create(name, signal);
		await send([200, 204]);
	}

	/** What the log `name` has after `from`; `undefined` where there is no such log. */
	async read<T>(name: string, from: string = START, signal?: AbortSignal): Promise<Page<T> | undefined> {
		const items: Array<T> = [];
		for (let next = from; ;) {
			const answer = await this.#ask("GET", name, { query: { offset: next }, ok: [200, 404, 410], signal });
			if (answer.status !== 200) {
				return undefined;
			}
			const page = await this.#page<T>(name, answer);
			items.push(...page.items);
			if (page.next === next || answer.headers.has("stream-up-to-date")) {
				return { items, next: page.next };
			}
			next = page.next;
		}
	}

	/** Waits for something after `from`, some minutes at most; no items when nothing came. */
	async follow<T>(
		name: string,
		from: string,
		cursor: string | undefined,
		signal: AbortSignal,
	): Promise<Page<T> | undefined> {
		if (await this.#bell.up()) {
			const over = new AbortController();
			const ends = AbortSignal.any([signal, over.signal, AbortSignal.timeout(RUNG_MS)]);
			try {
				// Waited for from before the read: what comes in between rings too.
				const rung = this.#bell.next(name, ends);
				const page = await this.read<T>(name, from, signal);
				if (page === undefined || page.items.length > 0) {
					return page;
				}
				await rung;
				return signal.aborted ? page : await this.read<T>(name, from, signal);
			} finally {
				over.abort();
			}
		}
		const query = { offset: from, live: "long-poll", ...(cursor === undefined ? {} : { cursor }) };
		const answer = await this.#ask("GET", name, { query, ok: [200, 204, 404, 410], signal, live: true });
		this.#bell.none();
		if (answer.status >= 400) {
			return undefined;
		}
		const page = answer.status === 204 ? { items: [], next: from } : await this.#page<T>(name, answer);
		return { ...page, cursor: answer.headers.get("stream-cursor") ?? undefined };
	}

	/** Waits for the log `name`, which isn't there yet, to get its first items; `ms` at most without a line that rings. */
	async appears(name: string, ms: number, signal: AbortSignal): Promise<void> {
		const line = await this.#bell.up().catch(() => false);
		const over = AbortSignal.any([signal, AbortSignal.timeout(line ? RUNG_MS : ms)]);
		// Without a line, the time is waited out.
		if (!line) {
			return new Promise((resolve) => {
				over.addEventListener("abort", () => resolve(), { once: true });
				if (over.aborted) {
					resolve();
				}
			});
		}
		const rung = this.#bell.next(name, over);
		// Made since it was looked for: there is nothing to wait for.
		if (!(await this.exists(name, signal).catch(() => false))) {
			await rung;
		}
	}

	/** Resolves once something came to one of `names`, or the line that says so went down. */
	async rings(names: ReadonlyArray<string>, signal: AbortSignal): Promise<void> {
		const over = new AbortController();
		const ends = AbortSignal.any([signal, over.signal]);
		await Promise.race(names.map((name) => this.#bell.next(name, ends)));
		over.abort();
	}

	/** Equal to an earlier one while nothing came to `names` since; `undefined` when that isn't known. */
	mark(names: ReadonlyArray<string>): string | undefined {
		return this.#bell.mark(names);
	}

	/** Puts `bytes` in the service as `name`, once: a blob's name is its content's. */
	async put(name: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
		const type = "application/octet-stream";
		// A blob cut off by a crash is there in part: made anew.
		await this.remove(name, signal);
		await this.#ask("PUT", name, { type, ok: [200, 201], signal });
		const sealed = this.#encrypt(name, bytes);
		for (let at = 0; at < sealed.length; at += PIECE) {
			await this.#ask("POST", name, { type, body: sealed.subarray(at, at + PIECE), ok: [200, 204], signal });
		}
	}

	async get(name: string, signal?: AbortSignal): Promise<Uint8Array | undefined> {
		const pieces: Array<Uint8Array> = [];
		for (let next = START; ;) {
			const answer = await this.#ask("GET", name, { query: { offset: next }, ok: [200, 404, 410], signal });
			if (answer.status !== 200) {
				return undefined;
			}
			pieces.push(new Uint8Array(await answer.arrayBuffer()));
			const after = answer.headers.get("stream-next-offset") ?? next;
			if (after === next || answer.headers.has("stream-up-to-date")) {
				return this.#decrypt(name, Buffer.concat(pieces));
			}
			next = after;
		}
	}

	async remove(name: string, signal?: AbortSignal): Promise<void> {
		await this.#ask("DELETE", name, { ok: [200, 204, 404, 410], signal });
	}

	async #page<T>(name: string, answer: Response): Promise<Page<T>> {
		const text = await answer.text();
		const sealed = (text === "" ? [] : JSON.parse(text)) as Array<string>;
		const items = await Promise.all(sealed.map((item) => this.#open<T>(name, item)));
		const next = answer.headers.get("stream-next-offset");
		if (next === null) {
			throw new Error("session-sync: the stream service gave no next offset");
		}
		return { items, next };
	}

	async #seal(name: string, item: unknown): Promise<string> {
		return this.#encrypt(name, await promisify(gzip)(JSON.stringify(item))).toString("base64");
	}

	async #open<T>(name: string, sealed: string): Promise<T> {
		const packed = this.#decrypt(name, Buffer.from(sealed, "base64"));
		return JSON.parse((await promisify(gunzip)(packed)).toString("utf8")) as T;
	}

	#encrypt(name: string, bytes: Uint8Array): Buffer {
		const nonce = randomBytes(NONCE);
		const cipher = createCipheriv("aes-256-gcm", this.#key, nonce).setAAD(Buffer.from(name));
		return Buffer.concat([nonce, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
	}

	#decrypt(name: string, sealed: Buffer): Buffer {
		if (sealed.length < NONCE + TAG) {
			throw new Error(`session-sync: ${name} is cut off`);
		}
		const decipher = createDecipheriv("aes-256-gcm", this.#key, sealed.subarray(0, NONCE))
			.setAAD(Buffer.from(name))
			.setAuthTag(sealed.subarray(-TAG));
		return Buffer.concat([decipher.update(sealed.subarray(NONCE, -TAG)), decipher.final()]);
	}

	async #ask(
		method: string,
		name: string,
		how: {
			readonly type?: string;
			readonly body?: string | Uint8Array;
			readonly query?: Record<string, string>;
			readonly ok: ReadonlyArray<number>;
			readonly signal?: AbortSignal | undefined;
			readonly live?: true;
		},
	): Promise<Response> {
		const query = how.query === undefined ? "" : `?${new URLSearchParams(how.query)}`;
		const timeout = AbortSignal.timeout(how.live ? LIVE_MS : TIMEOUT_MS);
		const answer = await fetch(`${this.#base}/${name}${query}`, {
			method,
			headers: { ...this.#headers, ...(how.type === undefined ? {} : { "content-type": how.type }) },
			...(how.body === undefined ? {} : { body: how.body as BodyInit }),
			signal: how.signal === undefined ? timeout : AbortSignal.any([how.signal, timeout]),
		});
		if (how.ok.includes(answer.status)) {
			return answer;
		}
		await answer.body?.cancel();
		throw new StreamError(`${method} ${name}`, answer.status);
	}
}
