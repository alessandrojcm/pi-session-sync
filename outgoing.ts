// One session's turns, sent while its agents work: each change its store saves, a moment later. On the session's worker.

import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { reportError } from "@earendil-works/pi-roam/v1";
import type { ChordStore, Context } from "@earendil-works/pi-roam/v1";
import { FileSyncStateStore, NodeExecutionEnv, uploadSession } from "@earendil-works/pi-roam/v1/worker";
import type { SessionSyncUploader } from "@earendil-works/pi-roam/v1/worker";
import { nowOf, turnsOf } from "./slots.ts";
import type { Now, Said, Sent } from "./slots.ts";
import { SENT } from "./store-file.ts";
import type { Streams } from "./streams.ts";

/** Changes saved within this time go together. */
const TOGETHER_MS = 150;
/** After a send that failed. */
const AGAIN_MS = 2000;
/** A slot bigger than this is a blob. */
const INLINE = 256 * 1024;
/** A stream that grew past this is begun anew at the next turn: who follows it reads it from the start. */
const LONG = 24 * 1024 * 1024;

export class Turns {
	readonly #store: ChordStore;
	readonly #streams: Streams;
	readonly #device: string;
	readonly #session: string;
	readonly #aliveMs: number;
	readonly #folder: string;
	readonly #state: FileSyncStateStore;
	#sent: Sent | undefined;
	#wake: () => void = () => {};

	constructor(options: {
		readonly store: ChordStore;
		readonly streams: Streams;
		readonly device: string;
		readonly session: string;
		readonly dir: string;
		readonly aliveMs: number;
	}) {
		this.#store = options.store;
		this.#streams = options.streams;
		this.#device = options.device;
		this.#session = options.session;
		this.#aliveMs = options.aliveMs;
		this.#folder = join(options.dir, SENT);
		this.#state = new FileSyncStateStore(new NodeExecutionEnv({ cwd: options.dir }), this.#folder);
	}

	/** Something was saved, or the work ended. */
	changed(): void {
		this.#wake();
	}

	/** Sends one turn: until `working` says it is over, all that was saved sent by then. */
	async send(working: () => Promise<boolean>, context: Context): Promise<void> {
		const signal = context.abortSignal;
		await this.#which();
		let begun = false;
		let failed = false;
		for (let last = 0; !signal?.aborted;) {
			const changed = new Promise<void>((resolve) => {
				this.#wake = resolve;
			});
			// Asked before the send, so what ended the work is in it.
			const goes = await working();
			// Kept before it is told: a turn that ended while the service was away did end.
			if (!goes) {
				await this.#save({ ...this.#sent!, over: true });
			}
			try {
				if (!begun) {
					await this.#begin(context);
					begun = true;
				}
				const sent = await this.#flush(context);
				if (sent) {
					last = Date.now();
				} else if (goes && Date.now() - last >= this.#aliveMs) {
					await this.#say({ at: Date.now(), alive: true }, signal);
					last = Date.now();
				}
				if (!goes) {
					await this.#say({ at: Date.now(), over: true }, signal);
					await this.#tell(false, signal);
					return;
				}
				failed = false;
			} catch (error) {
				if (signal?.aborted) {
					return;
				}
				if (!failed) {
					reportError("session-sync: a turn isn't sent; trying again", error, context);
				}
				// oxlint-disable-next-line no-useless-assignment -- read when the next round fails too: said once.
				failed = true;
				// The service may have lost what it had: looked at again before the next send.
				begun = false;
				// The service was away: a turn nobody could follow needs no end.
				if (!goes) {
					return;
				}
				await pause(AGAIN_MS, undefined, signal);
				continue;
			}
			await pause(this.#aliveMs, changed, signal);
			await pause(TOGETHER_MS, undefined, signal);
		}
	}

	async #begin(context: Context): Promise<void> {
		const signal = context.abortSignal;
		await this.#store.setOutbox(true, context);
		if (this.#sent!.bytes > LONG || !(await this.#there(signal))) {
			await this.#anew(signal);
		}
		await this.#tell(true, signal);
	}

	/** Which turn this is: the last one goes on when it never ended, its Pi having stopped in the middle. */
	async #which(): Promise<void> {
		const last = this.#sent ?? (await this.#load());
		const turn = last?.over === false ? last.turn : randomBytes(12).toString("hex");
		await this.#save({ turns: randomBytes(12).toString("hex"), bytes: 0, blobs: [], ...last, turn, over: false });
	}

	async #there(signal: AbortSignal | undefined): Promise<boolean> {
		return this.#streams.exists(turnsOf(this.#device, this.#sent!.turns), signal);
	}

	/** Begins another stream, the whole store first. */
	async #anew(signal: AbortSignal | undefined): Promise<void> {
		const before = this.#sent!;
		await this.#save({ ...before, turns: randomBytes(12).toString("hex"), bytes: 0, blobs: [] });
		await this.#streams.create(turnsOf(this.#device, this.#sent!.turns), signal);
		for (const old of [turnsOf(this.#device, before.turns), ...before.blobs]) {
			await this.#streams.remove(old, signal);
		}
	}

	/** Sends what was saved since the last send; whether there was any. */
	async #flush(context: Context): Promise<boolean> {
		for (let tries = 0; ; tries++) {
			const result = await uploadSession({
				sessionId: this.#sent!.turns,
				device: this.#device,
				source: this.#store,
				store: this.#uploader,
				state: this.#state,
				context,
			});
			if (result.type === "uploaded" || result.type === "idle") {
				return result.type === "uploaded";
			}
			// The store isn't what was sent any more (a power loss took its last changes): from the start.
			if (tries > 0) {
				throw new Error(`session-sync: a session's changes can't be sent: ${result.type}`);
			}
			await this.#anew(context.abortSignal);
			await this.#tell(true, context.abortSignal);
		}
	}

	readonly #uploader: SessionSyncUploader = {
		putBatch: async (_turns, after, to, device, body, context, options) => {
			const pieces: Array<Uint8Array> = [];
			for await (const piece of body) {
				pieces.push(piece);
			}
			const bytes = Buffer.concat(pieces);
			let packed: { data: string } | { blob: string };
			if (bytes.length <= INLINE) {
				packed = { data: bytes.toString("base64") };
			} else {
				packed = { blob: `${this.#device}/turns/${this.#sent!.turns}-${after}` };
				await this.#streams.put(packed.blob, bytes, context.abortSignal);
			}
			const slot = { after, to, device, ...(options?.archive ? { archive: true as const } : {}), body: packed };
			await this.#say({ at: Date.now(), slot }, context.abortSignal);
			const sent = this.#sent!;
			const blobs = "blob" in packed ? [...sent.blobs, packed.blob] : sent.blobs;
			await this.#save({ ...sent, bytes: sent.bytes + bytes.length, blobs });
			return { type: "created" };
		},
	};

	#say(said: Said, signal: AbortSignal | undefined): Promise<void> {
		return this.#streams.append(turnsOf(this.#device, this.#sent!.turns), [said], signal);
	}

	#tell(working: boolean, signal: AbortSignal | undefined): Promise<void> {
		const now: Now = {
			session: this.#session,
			turns: this.#sent!.turns,
			turn: this.#sent!.turn,
			working,
			at: Date.now(),
		};
		return this.#streams.append(nowOf(this.#device), [now], signal);
	}

	async #load(): Promise<Sent | undefined> {
		const text = await readFile(join(this.#folder, "turns.json"), "utf8").catch(() => undefined);
		return text === undefined ? undefined : (JSON.parse(text) as Sent);
	}

	async #save(sent: Sent): Promise<void> {
		this.#sent = sent;
		await mkdir(this.#folder, { recursive: true, mode: 0o700 });
		const file = join(this.#folder, "turns.json");
		await writeFile(`${file}.tmp`, JSON.stringify(sent), { mode: 0o600 });
		await rename(`${file}.tmp`, file);
	}
}

/** Until `ms` passed, `early` resolved or the signal aborts. */
function pause(ms: number, early: Promise<void> | undefined, signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve) => {
		const done = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal?.addEventListener("abort", done, { once: true });
		if (signal?.aborted) {
			done();
		}
		void early?.then(done);
	});
}
