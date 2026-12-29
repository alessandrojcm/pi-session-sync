// The shared folder: `<root>/<device>/<name>/head.json` and `<version>.gz`, a compressed copy of the session's store.
// `<hash>.txt` beside them say what
// the session's documents, widgets and boards hold, and `<root>/<device>/places/` holds those of places. Every file is written beside its place and renamed into it; the snapshot first, then the head that names it.

import { randomBytes } from "node:crypto";
import type { Context } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/server";
import type { PublishedPlaces } from "./places.ts";
import type { PublishedStates } from "./states.ts";
import type { Texts } from "./texts.ts";
import type { Head, ProjectHead } from "./versions.ts";

/** A name in the folder: one path segment. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/;

/** A Pi's list of projects, beside its sessions; what its places hold, and those texts' folder; what is still there. */
const PROJECTS = "projects.json";
const PLACES = "places.json";
const PLACE_TEXTS = "places";
const STATES = "states.json";

const CHUNK = 256 * 1024;

export class SharedFolder {
	readonly #env: ExecutionEnv;
	readonly #root: string;

	constructor(env: ExecutionEnv, root: string) {
		this.#env = env;
		this.#root = root;
	}

	/** The names `device` published. */
	async names(device: string, context: Context): Promise<string[]> {
		const listed = await this.#env.listDir(this.#path(device), context);
		if (!listed.ok) {
			if (codeOf(listed.error) !== "not_found") throw listed.error;
			// Its folder is missing: nothing published. The root missing or out of reach is a failure.
			take(await this.#env.listDir(this.#root, context));
			return [];
		}
		return listed.value
			.filter(({ kind, name }) => kind === "directory" && name !== PLACE_TEXTS && NAME.test(name))
			.map(({ name }) => name);
	}

	/** What `device` published of `name`; `null` for nothing. */
	async head(device: string, name: string, context: Context): Promise<Head | null> {
		const read = await this.#env.readTextFile(this.#path(device, name, "head.json"), context);
		if (!read.ok) {
			if (codeOf(read.error) === "not_found") return null;
			throw read.error;
		}
		return JSON.parse(read.value) as Head;
	}

	/** The projects `device` published, by key. */
	projects(device: string, context: Context): Promise<Record<string, ProjectHead>> {
		return this.#json(this.#path(device, PROJECTS), {}, context);
	}

	publishProjects(device: string, projects: Record<string, ProjectHead>, context: Context): Promise<void> {
		return this.#writeJson(device, PROJECTS, projects, context);
	}

	/** Whether what `device` has is still there. */
	states(device: string, context: Context): Promise<PublishedStates> {
		return this.#json(this.#path(device, STATES), {}, context);
	}

	publishStates(device: string, states: PublishedStates, context: Context): Promise<void> {
		return this.#writeJson(device, STATES, states, context);
	}

	/** What `device`'s places hold. */
	places(device: string, context: Context): Promise<PublishedPlaces> {
		return this.#json(this.#path(device, PLACES), {}, context);
	}

	async placeText(device: string, hash: string, context: Context): Promise<string> {
		return utf8(await this.#read(this.#path(device, PLACE_TEXTS, `${hash}.txt`), context));
	}

	/** Publishes what this Pi's places hold, their texts first; those nothing names any more go after. */
	async publishPlaces(
		device: string,
		places: PublishedPlaces,
		texts: Pick<Texts, "get">,
		context: Context,
	): Promise<void> {
		const hashes = Object.values(places).flatMap((things) => Object.values(things).map(({ text }) => text));
		take(await this.#env.createDir(this.#path(device, PLACE_TEXTS), { recursive: true }, context));
		await this.#writeTexts([device, PLACE_TEXTS], hashes, texts, context);
		await this.#writeJson(device, PLACES, places, context);
		await this.#tidy([device, PLACE_TEXTS], new Set(hashes.map((hash) => `${hash}.txt`)), context);
	}

	/** Takes everything `device` published of `name` out of the folder: it was deleted. */
	async forget(device: string, name: string, context: Context): Promise<void> {
		const removed = await this.#env.remove(this.#path(device, name), { force: true, recursive: true }, context);
		if (!removed.ok && codeOf(removed.error) !== "not_found") throw removed.error;
	}

	/** Publishes `head` of `name` in its writer's folder; with `body`, its snapshot first. Older snapshots go after. */
	async publish(
		device: string,
		name: string,
		head: Head,
		body: Uint8Array | undefined,
		texts: Pick<Texts, "get">,
		context: Context,
	): Promise<void> {
		take(await this.#env.createDir(this.#path(device, name), { recursive: true }, context));
		if (body !== undefined) await this.#write(this.#path(device, name, `${head.version}.gz`), body, context);
		const hashes = Object.values(head.extras?.things ?? {}).map(({ text }) => text);
		await this.#writeTexts([device, name], hashes, texts, context);
		await this.#write(this.#path(device, name, "head.json"), new TextEncoder().encode(JSON.stringify(head)), context);
		const kept = ["head.json", `${head.version}.gz`, ...hashes.map((hash) => `${hash}.txt`)];
		await this.#tidy([device, name], new Set(kept), context);
	}

	async #writeTexts(
		at: readonly string[],
		hashes: readonly string[],
		texts: Pick<Texts, "get">,
		context: Context,
	): Promise<void> {
		if (hashes.length === 0) return;
		const there = new Set(take(await this.#env.listDir(this.#path(...at), context)).map(({ name }) => name));
		for (const hash of new Set(hashes)) {
			if (there.has(`${hash}.txt`)) continue;
			const text = await texts.get(hash);
			if (text === undefined) throw new Error("session-sync: a text to publish is missing");
			await this.#write(this.#path(...at, `${hash}.txt`), new TextEncoder().encode(text), context);
		}
	}

	/** Removes every file of a folder but `kept`. */
	async #tidy(at: readonly string[], kept: ReadonlySet<string>, context: Context): Promise<void> {
		for (const { name } of take(await this.#env.listDir(this.#path(...at), context)))
			if (!kept.has(name)) await this.#env.remove(this.#path(...at, name), { force: true }, context);
	}

	async #json<T>(path: string, none: T, context: Context): Promise<T> {
		const read = await this.#env.readTextFile(path, context);
		if (read.ok) return JSON.parse(read.value) as T;
		if (codeOf(read.error) === "not_found") return none;
		throw read.error;
	}

	async #writeJson(device: string, file: string, value: unknown, context: Context): Promise<void> {
		take(await this.#env.createDir(this.#path(device), { recursive: true }, context));
		await this.#write(this.#path(device, file), new TextEncoder().encode(JSON.stringify(value)), context);
	}

	/** The snapshot `head` of `name` names. */
	snapshot(name: string, head: Head, context: Context): Promise<Uint8Array> {
		return this.#read(this.#path(head.by, name, `${head.version}.gz`), context);
	}

	/** The text `hash` that `head` of `name` names. */
	async text(name: string, head: Head, hash: string, context: Context): Promise<string> {
		return utf8(await this.#read(this.#path(head.by, name, `${hash}.txt`), context));
	}

	async #read(path: string, context: Context): Promise<Uint8Array> {
		const reader = take(await this.#env.openBinaryReader(path, undefined, context));
		try {
			const chunks: Uint8Array[] = [];
			for (let offset = 0; ; ) {
				const chunk = take(await reader.read(offset, CHUNK, context));
				if (chunk.length === 0) return Buffer.concat(chunks);
				chunks.push(chunk);
				offset += chunk.length;
			}
		} finally {
			await reader.close(context);
		}
	}

	async #write(path: string, body: Uint8Array, context: Context): Promise<void> {
		const temporary = `${path}.${randomBytes(4).toString("hex")}.tmp`;
		take(await this.#env.writeFile(temporary, new Uint8Array(), context));
		for (let offset = 0; offset < body.length; offset += CHUNK) {
			take(await this.#env.appendFile(temporary, body.subarray(offset, offset + CHUNK), context));
		}
		take(await this.#env.flushFile(temporary, context));
		take(await this.#env.renameFile(temporary, path, context));
	}

	#path(...parts: string[]): string {
		for (const part of parts)
			if (part !== "head.json" && !/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(part))
				throw new Error(`session-sync: bad name ${part}`);
		return [this.#root, ...parts].join("/");
	}
}

type Result<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: Error };

const utf8 = (bytes: Uint8Array) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);

function take<T>(result: Result<T>): T {
	if (!result.ok) throw result.error;
	return result.value;
}

function codeOf(error: Error): unknown {
	return (error as { readonly code?: unknown }).code;
}
