// What each Pi publishes, over the stream service: of a session `<name>/head.json` and `<name>/<version>.gz`, a
// compressed copy of its store, and beside them `<name>/<hash>.txt`, what its documents, widgets and boards hold; of
// the places the same under `places/`; the lists of its projects and of what is still there. A head is published after
// what it names. Each Pi writes its own files only.

import type { Context } from "@earendil-works/pi-roam/v1";
import { Files } from "./files.ts";
import type { PlaceVersions, PublishedPlaces } from "./places.ts";
import type { PublishedStates } from "./states.ts";
import type { Streams } from "./streams.ts";
import type { Texts } from "./texts.ts";
import type { Head, ProjectHead } from "./versions.ts";

const PROJECTS = "projects.json";
const PLACES = "places.json";
const PLACE_VERSIONS = "place-versions.json";
const PLACE_TEXTS = "places";
const STATES = "states.json";
const SESSIONS = "sessions.json";
const LEFT = "left.json";
const HEAD = "head.json";

/** A text longer than this is a blob of its own, no line in the log. */
const INLINE = 16 * 1024;

export class Shared {
	readonly #streams: Streams;
	readonly #devices = new Map<string, Files>();

	constructor(streams: Streams) {
		this.#streams = streams;
	}

	/** Reads what `devices` published since the last time; everything below answers from it. */
	async refresh(devices: ReadonlyArray<string>, context: Context): Promise<void> {
		await Promise.all(devices.map((device) => this.#of(device).refresh(context.abortSignal)));
	}

	/** Whether `device` published something new, once it did (see `Files.news`). */
	news(device: string, signal: AbortSignal): Promise<boolean> {
		return this.#of(device).news(signal);
	}

	/** The names `device` published. */
	names(device: string): Array<string> {
		return this.#of(device)
			.paths()
			.filter((path) => path.endsWith(`/${HEAD}`))
			.map((path) => path.slice(0, -HEAD.length - 1));
	}

	/** What `device` published of `name`; `null` for nothing. */
	head(device: string, name: string): Head | null {
		return this.#json<Head | null>(device, `${name}/${HEAD}`, null);
	}

	/** Which session of `device` each name is, on that Pi. */
	sessions(device: string): Record<string, string> {
		return this.#json(device, SESSIONS, {});
	}

	publishSessions(device: string, sessions: Record<string, string>, context: Context): Promise<void> {
		return this.#of(device).write({ [SESSIONS]: JSON.stringify(sessions) }, context.abortSignal);
	}

	/** The turn of the other Pi that `device` went on without, by the session's name: the last one of each. */
	left(device: string): Record<string, string> {
		return this.#json(device, LEFT, {});
	}

	leave(device: string, name: string, turn: string, context: Context): Promise<void> {
		const left = { ...this.left(device), [name]: turn };
		return this.#of(device).write({ [LEFT]: JSON.stringify(left) }, context.abortSignal);
	}

	/** The projects `device` published, by key. */
	projects(device: string): Record<string, ProjectHead> {
		return this.#json(device, PROJECTS, {});
	}

	publishProjects(device: string, projects: Record<string, ProjectHead>, context: Context): Promise<void> {
		return this.#of(device).write({ [PROJECTS]: JSON.stringify(projects) }, context.abortSignal);
	}

	/** Whether what `device` has is still there. */
	states(device: string): PublishedStates {
		return this.#json(device, STATES, {});
	}

	publishStates(device: string, states: PublishedStates, context: Context): Promise<void> {
		return this.#of(device).write({ [STATES]: JSON.stringify(states) }, context.abortSignal);
	}

	/** What `device`'s places hold. */
	places(device: string): PublishedPlaces {
		return this.#json(device, PLACES, {});
	}

	/** Which versions these are. */
	placeVersions(device: string): PlaceVersions {
		return this.#json(device, PLACE_VERSIONS, {});
	}

	placeText(device: string, hash: string, context: Context): Promise<string> {
		return this.#text(device, `${PLACE_TEXTS}/${hash}.txt`, context);
	}

	/** Publishes what this Pi's places hold, their texts first; those nothing names any more go with it. */
	async publishPlaces(
		device: string,
		places: PublishedPlaces,
		versions: PlaceVersions,
		texts: Pick<Texts, "get">,
		context: Context,
	): Promise<void> {
		const hashes = Object.values(places).flatMap((things) => Object.values(things).map(({ text }) => text));
		const lines = await this.#putTexts(device, PLACE_TEXTS, hashes, texts, context);
		const gone = this.#others(device, PLACE_TEXTS, new Set(hashes.map((hash) => `${hash}.txt`)));
		const told = { [PLACES]: JSON.stringify(places), [PLACE_VERSIONS]: JSON.stringify(versions) };
		await this.#of(device).write({ ...lines, ...told, ...gone }, context.abortSignal);
	}

	/** Takes everything `device` published of `name` back: it was deleted. */
	async forget(device: string, name: string, context: Context): Promise<void> {
		await this.#of(device).write(this.#others(device, name, new Set()), context.abortSignal);
	}

	/** Publishes `head` of `name`; with `body`, its snapshot first. What it no longer names goes with it. */
	async publish(
		device: string,
		name: string,
		head: Head,
		body: Uint8Array | undefined,
		texts: Pick<Texts, "get">,
		context: Context,
	): Promise<void> {
		const files = this.#of(device);
		if (body !== undefined) {
			await files.putBytes(`${name}/${head.version}.gz`, body, context.abortSignal);
		}
		const hashes = Object.values(head.extras?.things ?? {}).map(({ text }) => text);
		const lines = await this.#putTexts(device, name, hashes, texts, context);
		const kept = [HEAD, `${head.version}.gz`, ...hashes.map((hash) => `${hash}.txt`)];
		const gone = this.#others(device, name, new Set(kept));
		await files.write({ ...lines, [`${name}/${HEAD}`]: JSON.stringify(head), ...gone }, context.abortSignal);
	}

	/** The snapshot `head` of `name` names. */
	snapshot(name: string, head: Head, context: Context): Promise<Uint8Array> {
		return this.#of(head.by).bytes(`${name}/${head.version}.gz`, context.abortSignal);
	}

	/** The text `hash` that `head` of `name`, published by `device`, names. */
	text(device: string, name: string, hash: string, context: Context): Promise<string> {
		return this.#text(device, `${name}/${hash}.txt`, context);
	}

	/** The lines that set the texts `hashes` under `folder`, those not there yet; a long one put there at once. */
	async #putTexts(
		device: string,
		folder: string,
		hashes: ReadonlyArray<string>,
		texts: Pick<Texts, "get">,
		context: Context,
	): Promise<Record<string, string>> {
		const files = this.#of(device);
		const there = new Set(files.paths(`${folder}/`));
		const lines: Record<string, string> = {};
		for (const hash of new Set(hashes)) {
			const path = `${folder}/${hash}.txt`;
			if (there.has(path)) {
				continue;
			}
			const text = await texts.get(hash);
			if (text === undefined) {
				throw new Error("session-sync: a text to publish is missing");
			}
			if (text.length <= INLINE) {
				lines[path] = text;
			} else {
				await files.putBytes(path, new TextEncoder().encode(text), context.abortSignal);
			}
		}
		return lines;
	}

	/** The lines that take away every file under `folder` but `kept`. */
	#others(device: string, folder: string, kept: ReadonlySet<string>): Record<string, null> {
		const paths = this.#of(device).paths(`${folder}/`);
		return Object.fromEntries(paths.filter((path) => !kept.has(path.slice(folder.length + 1))).map((p) => [p, null]));
	}

	async #text(device: string, path: string, context: Context): Promise<string> {
		const files = this.#of(device);
		return files.text(path) ?? utf8(await files.bytes(path, context.abortSignal));
	}

	#json<T>(device: string, path: string, none: T): T {
		const text = this.#of(device).text(path);
		return text === undefined ? none : (JSON.parse(text) as T);
	}

	#of(device: string): Files {
		let files = this.#devices.get(device);
		if (files === undefined) {
			files = new Files(this.#streams, device);
			this.#devices.set(device, files);
		}
		return files;
	}
}

const utf8 = (bytes: Uint8Array) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
