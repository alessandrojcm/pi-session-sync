// The other Pi's turns, followed as they happen: each into a copy of that session's store, apart from this Pi's own, so
// no agent here takes the other's unfinished work for its own. The copy is what the page shows a turn from, and once
// the turn ended it is what this Pi goes on with.

import { mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, reportError, sqliteBackend } from "@earendil-works/pi-roam/v1";
import type { ChordStore, Context } from "@earendil-works/pi-roam/v1";
import { openNodeSqliteDatabase, pullSession } from "@earendil-works/pi-roam/v1/server";
import type { SessionSyncStore } from "@earendil-works/pi-roam/v1/server";
import type { Turn } from "./contract.ts";
import { nowOf, turnsOf } from "./slots.ts";
import type { Now, Said, Slot } from "./slots.ts";
import { activity, snapshot } from "./store-file.ts";
import type { Streams } from "./streams.ts";
import { readTurn } from "./turn.ts";

/** A working Pi that left out this many signs of life is off, asleep or cut off. */
const MISSED = 3;
const AGAIN_MS = 3000;

/** This Pi's side of a session of the other Pi's: its id here and its store file. */
export type Here = { readonly session: string; readonly file: string };

export class Incoming {
	readonly #streams: Streams;
	readonly #peer: string;
	readonly #aliveMs: number;
	readonly #folder: string;
	readonly #here: (theirs: string) => Here | undefined;
	readonly #changed: (session: string, turn: Turn | null) => void;
	readonly #ended: () => void;
	/** By the other Pi's session. */
	readonly #turns = new Map<string, Following>();

	constructor(options: {
		readonly streams: Streams;
		readonly peer: string;
		readonly aliveMs: number;
		readonly folder: string;
		/** This Pi's session for one of the other's; `undefined` while it has none. */
		readonly here: (theirs: string) => Here | undefined;
		/** What the other Pi does in this Pi's `session` is now `turn`. */
		readonly changed: (session: string, turn: Turn | null) => void;
		/** A turn ended there: its session's news is to come. */
		readonly ended: () => void;
	}) {
		this.#streams = options.streams;
		this.#peer = options.peer;
		this.#aliveMs = options.aliveMs;
		this.#folder = options.folder;
		this.#here = options.here;
		this.#changed = options.changed;
		this.#ended = options.ended;
	}

	/** Follows the other Pi until the context ends. */
	async run(context: Context): Promise<void> {
		const signal = context.abortSignal ?? new AbortController().signal;
		await rm(this.#folder, { recursive: true, force: true });
		await mkdir(this.#folder, { recursive: true, mode: 0o700 });
		const look = setInterval(() => void this.refresh(), this.#aliveMs / 2);
		try {
			await lines<Now>(this.#streams, nowOf(this.#peer), signal, context, async (items) => {
				// Only the last word on each session counts.
				for (const now of new Map(items.map((item) => [item.session, item])).values()) {
					this.#heard(now, context);
				}
			});
		} finally {
			clearInterval(look);
			await Promise.all([...this.#turns.values()].map((turn) => turn.close()));
			this.#turns.clear();
		}
	}

	/** Says anew what the other Pi does, as this Pi's own sessions moved on or time passed; drops turns that are done. */
	async refresh(): Promise<void> {
		for (const [theirs, turn] of this.#turns) {
			await this.#show(theirs, turn).catch(() => {});
		}
	}

	/** Whether the other Pi works in this Pi's `session`, or what it did there is still to arrive. */
	busy(session: string): boolean {
		return [...this.#turns].some(
			([theirs, turn]) => !turn.dismissed && !turn.arrived && this.#here(theirs)?.session === session,
		);
	}

	/** Lets this Pi go on in `session` without the turn the other one is in; which one that was. */
	dismiss(session: string): string | undefined {
		let left: string | undefined;
		for (const [theirs, turn] of this.#turns) {
			if (this.#here(theirs)?.session === session) {
				turn.dismissed = true;
				left = turn.turn;
				this.#changed(session, null);
			}
		}
		return left;
	}

	/** This Pi's `session` as the other Pi left it at entry `entry`, packed as a snapshot; `undefined` without it. */
	async body(session: string, entry: number): Promise<Uint8Array | undefined> {
		for (const [theirs, turn] of this.#turns) {
			if (!turn.over || turn.shown?.entry !== entry || this.#here(theirs)?.session !== session) {
				continue;
			}
			const taken = await snapshot(turn.file, this.#folder);
			if (taken.activity.entry === entry && !taken.activity.working) {
				return taken.body;
			}
		}
		return undefined;
	}

	#heard(now: Now, context: Context): void {
		const old = this.#turns.get(now.session);
		if (old !== undefined && old.turns === now.turns) {
			// The turn left behind may go on for a moment before the other Pi learns of it.
			if (now.working && now.turn !== old.turn) {
				old.dismissed = false;
			}
			old.turn = now.turn;
			return;
		}
		if (old !== undefined) {
			this.#turns.delete(now.session);
			void old.close();
		}
		// Over long ago: it came as a published version.
		if (!now.working) {
			return;
		}
		const turn = new Following(this.#streams, this.#peer, now, this.#folder);
		this.#turns.set(now.session, turn);
		void turn
			.follow(context, async () => {
				await this.#show(now.session, turn);
				if (turn.over) {
					this.#ended();
				}
			})
			.catch((error) => {
				if (!context.abortSignal?.aborted) {
					reportError(
						"session-sync: a turn of the other Pi can't be shown; it comes once it ended",
						error,
						context,
					);
				}
				if (this.#turns.get(now.session) === turn) {
					this.#turns.delete(now.session);
				}
				const here = this.#here(now.session);
				if (here !== undefined) {
					this.#changed(here.session, null);
				}
			});
	}

	/** Says what `turn` is now; one at a time, so an older look never overwrites a newer one. */
	#show(theirs: string, turn: Following): Promise<void> {
		const shown = turn.showing.then(() => this.#look(theirs, turn));
		turn.showing = shown.catch(() => {});
		return shown;
	}

	async #look(theirs: string, turn: Following): Promise<void> {
		const here = this.#here(theirs);
		// Not this Pi's yet, or arrived before: followed on, as the next turn goes on in the same stream.
		if (here === undefined || turn.at === 0 || (turn.arrived && turn.over)) {
			return;
		}
		const { entry } = await activity(here.file);
		const read = readTurn(turn.file, entry);
		turn.shown = { entry: read.entry };
		turn.arrived = turn.over && entry >= read.entry;
		if (turn.arrived || turn.dismissed) {
			return this.#changed(here.session, null);
		}
		const state = turn.over ? "arriving" : Date.now() - turn.heard > MISSED * this.#aliveMs ? "offline" : "working";
		this.#changed(here.session, { device: this.#peer, state, ...read });
	}
}

/** One stream of turns, and the copy of the store it makes. */
class Following {
	readonly turns: string;
	/** The turn it is in now, or was in last. */
	turn: string;
	readonly file: string;
	/** When it was last heard from, by this Pi's clock; and up to which change the copy is. */
	heard = Date.now();
	at = 0;
	over = false;
	dismissed = false;
	/** What the turn brought is in this Pi's own session. */
	arrived = false;
	showing: Promise<void> = Promise.resolve();
	shown: { readonly entry: number } | undefined;
	readonly #streams: Streams;
	readonly #peer: string;
	readonly #end = new AbortController();
	#slots: Array<Slot> = [];
	#store: ChordStore | undefined;

	constructor(streams: Streams, peer: string, { turns, turn }: Now, folder: string) {
		this.#streams = streams;
		this.#peer = peer;
		this.turns = turns;
		this.turn = turn;
		this.file = join(folder, `${turns}.sqlite`);
	}

	async follow(context: Context, changed: () => Promise<void>): Promise<void> {
		const signal = AbortSignal.any([this.#end.signal, ...(context.abortSignal ? [context.abortSignal] : [])]);
		let first = true;
		await lines<Said>(this.#streams, turnsOf(this.#peer, this.turns), signal, context, async (items) => {
			// What was there already may be old: its writer's clock says how old. What comes now is now.
			this.heard = first ? Math.min(Date.now(), items.at(-1)?.at ?? 0) : Date.now();
			first = false;
			for (const item of items) {
				if ("over" in item) {
					this.over = true;
				} else if ("slot" in item) {
					// A slot sent twice, its answer lost: the later one has all of the earlier.
					this.#slots = [...this.#slots.filter(({ after }) => after !== item.slot.after), item.slot];
					this.over = false;
					this.arrived = false;
				}
			}
			await this.#fold(context);
			await changed();
		});
	}

	async close(): Promise<void> {
		this.#end.abort();
		await this.#store?.close(BACKGROUND_CONTEXT).catch(() => {});
		this.#store = undefined;
		for (const end of ["", "-wal", "-shm"]) {
			await rm(`${this.file}${end}`, { force: true });
		}
	}

	/** Brings the copy up to the last slot. */
	async #fold(context: Context): Promise<void> {
		if ((this.#slots.at(-1)?.to ?? 0) <= this.at) {
			return;
		}
		const had = this.at;
		if (this.#store === undefined) {
			await (await open(this.file, "wx", 0o600)).close();
		}
		const { store, head } = await pullSession({
			sessionId: this.turns,
			store: this.#remote,
			local:
				this.#store === undefined
					? { kind: "empty", backend: sqliteBackend(await openNodeSqliteDatabase(this.file)) }
					: { kind: "store", store: this.#store },
			// The copy never has changes of its own.
			state: {
				get: async () => (had === 0 ? undefined : { syncedHead: had }),
				set: async () => {},
				delete: async () => {},
			},
			context,
		});
		this.#store = store as ChordStore;
		this.at = head;
		// Read once: only where each begins and ends is asked again.
		this.#slots = this.#slots.map((slot) => (slot.to <= head ? { ...slot, body: { data: "" } } : slot));
	}

	/** The slots, as Pi Roam's sync layer reads a session's history. */
	get #remote(): SessionSyncStore {
		const never = async (): Promise<never> => {
			throw new Error("session-sync: a copy is only read");
		};
		return {
			putBatch: never,
			getSnapshot: async () => undefined,
			getBatch: async (_turns, after, context) => {
				const body = this.#slots.find((slot) => slot.after === after)?.body;
				if (body === undefined) {
					return undefined;
				}
				const bytes =
					"data" in body
						? Buffer.from(body.data, "base64")
						: await this.#streams.get(body.blob, context.abortSignal);
				if (bytes === undefined) {
					throw new Error("session-sync: a part of a turn is missing");
				}
				return (async function* () {
					yield new Uint8Array(bytes);
				})();
			},
			list: async () => ({
				batches: this.#slots.map(({ after, to, device, archive }) => ({
					after,
					to,
					device,
					...(archive ? { archive } : {}),
				})),
				snapshots: [],
			}),
			sessions: never,
			putMeta: never,
			getMeta: async () => undefined,
		};
	}
}

/** Gives `take` each piece of the stream `name` as it comes, until `signal` aborts; one that isn't there is waited for. */
async function lines<T>(
	streams: Streams,
	name: string,
	signal: AbortSignal,
	context: Context,
	take: (items: ReadonlyArray<T>) => Promise<void>,
): Promise<void> {
	let next: string | undefined;
	let cursor: string | undefined;
	let failed = false;
	while (!signal.aborted) {
		try {
			const page =
				next === undefined
					? await streams.read<T>(name, undefined, signal)
					: await streams.follow<T>(name, next, cursor, signal);
			failed = false;
			if (page === undefined) {
				next = undefined;
				await streams.appears(name, AGAIN_MS, signal);
				continue;
			}
			// Taken before it counts as read: what fails to be taken ends the following.
			if (page.items.length > 0) {
				await take(page.items).catch((error) => {
					throw new Taken(error);
				});
			}
			next = page.next;
			cursor = "cursor" in page ? (page.cursor as string | undefined) : undefined;
		} catch (error) {
			if (signal.aborted) {
				return;
			}
			if (error instanceof Taken) {
				throw error.cause;
			}
			if (!failed) {
				reportError("session-sync: the stream service is out of reach; trying again", error, context);
			}
			failed = true;
			await rest(AGAIN_MS, signal);
		}
	}
}

/** What `take` threw, told apart from a service out of reach. */
class Taken extends Error {
	constructor(cause: unknown) {
		super("session-sync: not taken", { cause });
	}
}

function rest(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		signal.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				resolve();
			},
			{ once: true },
		);
	});
}
