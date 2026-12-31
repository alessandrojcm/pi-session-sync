// The documents, widgets, boards and (in a session) MCP servers living at one place of this Pi (a session, a project, Global), as both Pis can name
// them. A thing's id is one Pi's own, so each goes by the Pi and the id it was first made with (`mac:<id>`), and a
// copy's id here derives from that name.
//
// One deleted on a Pi is deleted on the other, unless it was changed there since: then it comes back.

import { idOf, ThingsList } from "@earendil-works/pi-roam/v1";
import type { Context, Ctx, PiRoamPrincipal, ThingId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { Things } from "@earendil-works/pi-roam/v1/server";
import type { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import type { SyncedThing } from "./extras.ts";
import { KINDS } from "./kinds.ts";
import type { Prefer, SyncedKind } from "./kinds.ts";
import type { Texts } from "./texts.ts";

const NAME_MAX = 200;

/** A place's things by their shared names. */
export type AllMade = Readonly<Record<string, SyncedThing>>;

/** Which thing here is which: by shared name, and back. */
export type MadeNames = {
	readonly things: ReadonlyMap<string, ThingId>;
	readonly keys: ReadonlyMap<string, string>;
};

type Row = { readonly thing: ThingId; readonly kind: SyncedKind; readonly name: string };

export class Made {
	readonly #runtime: ServerRuntime;
	readonly #device: string;
	readonly #peer: string;
	readonly #texts: Texts;
	readonly #kinds: ReadonlyArray<SyncedKind>;

	/** `kinds`: what is synced at the places it is asked about. */
	constructor(
		runtime: ServerRuntime,
		{ device, peer }: { readonly device: string; readonly peer: string },
		texts: Texts,
		kinds: ReadonlyArray<SyncedKind>,
	) {
		this.#runtime = runtime;
		this.#device = device;
		this.#peer = peer;
		this.#texts = texts;
		this.#kinds = kinds;
	}

	/** Which of the place's things is which; one never shared gets its name now. */
	names(workspace: WorkspaceId, known: AllMade, context: Context): Promise<MadeNames> {
		return this.#root(
			async (root) => this.#named(workspace, await this.#rows(workspace, root), known, root),
			context,
		);
	}

	/** Everything living at the place now; `known` says what each was called. */
	read(workspace: WorkspaceId, known: AllMade, context: Context): Promise<Record<string, SyncedThing>> {
		return this.#root(async (root) => {
			const rows = await this.#rows(workspace, root);
			const { keys } = await this.#named(workspace, rows, known, root);
			const all: Record<string, SyncedThing> = {};
			for (const { thing, kind, name } of rows) {
				const body = await KINDS[kind].read({ workspace, thing }, root);
				if (body !== undefined) {
					all[keys.get(thing)!] = { kind, name, text: await this.#texts.put(body) };
				}
			}
			return all;
		}, context);
	}

	/**
	 * Brings what `theirs` changed since `base` into the things here, as they are at this moment. What the other Pi `had`
	 * and has no more was deleted there. Where both changed the
	 * same, `prefer` says whose stays; a text that doesn't goes on in a copy, by a name that both Pis
	 * would give it. Answers those copies.
	 */
	take(
		workspace: WorkspaceId,
		{
			base,
			had = base,
			theirs,
			prefer,
		}: { readonly base: AllMade; readonly had?: AllMade; readonly theirs: AllMade; readonly prefer: Prefer },
		context: Context,
	): Promise<AllMade> {
		return this.#root(async (root) => {
			const copies: Record<string, SyncedThing> = {};
			const rows = await this.#rows(workspace, root);
			const { things } = await this.#named(workspace, rows, { ...base, ...had, ...theirs }, root);
			for (const [key, their] of Object.entries(theirs)) {
				const row = rows.find(({ thing }) => thing === things.get(key));
				await this.#one({ workspace, key, row, base: base[key], their, prefer, copies }, root);
			}
			for (const [key, was] of Object.entries(had)) {
				const row = rows.find(({ thing }) => thing === things.get(key));
				if (theirs[key] !== undefined || row === undefined) {
					continue;
				}
				// Deleted there: here too, unless it is another one by now.
				const body = await KINDS[row.kind].read({ workspace, thing: row.thing }, root);
				if (body === undefined) {
					continue;
				}
				const now = await this.#texts.put(body);
				// As the other Pi had it when it deleted it.
				const last = base[key] ?? was;
				if (now === last.text && row.name === last.name) {
					await (await root.get(Things, {})).remove({ thing: row.thing }, root);
				}
			}
			return copies;
		}, context);
	}

	async #one(
		at: {
			readonly workspace: WorkspaceId;
			readonly key: string;
			readonly row: Row | undefined;
			readonly base: SyncedThing | undefined;
			readonly their: SyncedThing;
			readonly prefer: Prefer;
			readonly copies: Record<string, SyncedThing>;
		},
		root: Ctx<PiRoamPrincipal>,
	): Promise<void> {
		const { workspace, key, row, base, their, prefer, copies } = at;
		const kind = KINDS[their.kind];
		// Another kind from a newer version of this plugin: left to it.
		if (kind === undefined || !this.#kinds.includes(their.kind)) {
			return;
		}
		const next = await this.#text(their);
		if (row === undefined) {
			// Deleted here, and not changed there since: the other Pi hears of it.
			if (base !== undefined && base.text === their.text && base.name === their.name) {
				return;
			}
			await kind.make({ workspace, name: their.name, key: keyOf(workspace, key) }, next, root);
			return;
		}
		const { thing } = row;
		if (base?.text !== their.text) {
			const now = await kind.read({ workspace, thing }, root);
			// Made into something of this Pi's alone since.
			if (now === undefined) {
				return;
			}
			const { body, lost } = kind.merge(base && (await this.#texts.get(base.text)), now, next, prefer);
			if (lost !== undefined) {
				const [device, dropped] = lost === "mine" ? [this.#device, now] : [this.#peer, next];
				const name = `${row.name.slice(0, NAME_MAX - device.length - 3)} (${device})`;
				const text = await this.#texts.put(dropped);
				const copy = `${key}~${text.slice(0, 16)}`;
				const there = kind.copy(await (await root.get(Things, {})).pi({}, root), keyOf(workspace, copy));
				if (!(await this.#rows(workspace, root)).some((one) => one.thing === there)) {
					await kind.make({ workspace, name, key: keyOf(workspace, copy) }, dropped, root);
				}
				copies[copy] = { kind: their.kind, name, text };
			}
			if (body !== now) {
				await kind.write({ workspace, thing }, now, body, root);
			}
		}
		if (base?.name === their.name || row.name === their.name) {
			return;
		}
		if (base === undefined || row.name === base.name || prefer === "theirs") {
			await (await root.get(Things, {})).rename({ thing, name: their.name }, root);
		}
	}

	async #text({ name, text }: SyncedThing): Promise<string> {
		const body = await this.#texts.get(text);
		if (body === undefined) {
			throw new Error(`session-sync: what ${name} holds is missing`);
		}
		return body;
	}

	async #named(
		workspace: WorkspaceId,
		rows: ReadonlyArray<Row>,
		known: AllMade,
		root: Ctx<PiRoamPrincipal>,
	): Promise<MadeNames> {
		const pi = await (await root.get(Things, {})).pi({}, root);
		const [things, keys] = [new Map<string, ThingId>(), new Map<string, string>()];
		for (const [key, { kind }] of Object.entries(known)) {
			if (KINDS[kind] === undefined) {
				continue;
			}
			const copy = KINDS[kind].copy(pi, keyOf(workspace, key));
			const row = rows.find(({ thing }) => key === `${this.#device}:${thing}` || thing === copy);
			if (row === undefined) {
				continue;
			}
			things.set(key, row.thing);
			keys.set(row.thing, key);
		}
		for (const { thing } of rows) {
			if (keys.has(thing)) {
				continue;
			}
			const key = `${this.#device}:${thing}`;
			things.set(key, thing);
			keys.set(thing, key);
		}
		return { things, keys };
	}

	async #rows(workspace: WorkspaceId, root: Ctx<PiRoamPrincipal>): Promise<Array<Row>> {
		const all: Array<Row> = [];
		for (const { kind, Kind } of this.#kinds.map((name) => KINDS[name])) {
			const things = await root.get(ThingsList, { workspace, kind: Kind.name, from: "here" });
			const list = await things.list.watch(root);
			try {
				for (const row of list.value.rows) {
					all.push({ thing: idOf(Kind, row)!, kind, name: row.name });
				}
			} finally {
				await list.stop();
			}
		}
		return all;
	}

	#root<T>(step: (root: Ctx<PiRoamPrincipal>) => Promise<T>, context: Context): Promise<T> {
		return this.#runtime.host.root(step, context);
	}
}

/** What a copy's id here derives from: a session split in two has a copy in each. */
const keyOf = (workspace: WorkspaceId, key: string) => `session-sync:${workspace}:${key}`;
