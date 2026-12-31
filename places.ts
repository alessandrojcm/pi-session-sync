// What lives at a place rather than in a session: the documents, widgets and boards of Global and of the projects both
// Pis have. There is no history to follow here, so each Pi publishes what its places hold (`<device>/places.json`), and
// takes what changed in the other's since it last looked. Both may change one thing at once and each sees the other's
// change, so whose stays is settled by the Pis' names, and what counts as a change by what both had before
// (`ancestry.ts`).

import { randomBytes } from "node:crypto";
import type { Context, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { sending, start } from "./ancestry.ts";
import type { Sent } from "./ancestry.ts";
import { same, textOf } from "./extras.ts";
import type { JsonFile } from "./links.ts";
import type { AllMade, Made } from "./made.ts";
import type { Settings } from "./settings.ts";
import type { Shared } from "./shared.ts";
import type { Texts } from "./texts.ts";

/** What this Pi published of a place last, and what it took of the other's; the rest of `Exchange` since 0.7.0. */
export type PlaceLink = {
	readonly mine: AllMade;
	readonly theirs: AllMade;
	readonly theirsId?: string;
	readonly theirsOver?: string;
	readonly sent?: ReadonlyArray<Sent<AllMade>>;
};

/** Beside what a place holds: the version's name, and which of the other Pi's is in it (`ancestry.ts`). */
export type PlaceVersion = { readonly id: string; readonly over?: string };
export type PlaceVersions = Readonly<Record<string, PlaceVersion>>;

/** What a Pi publishes of its places, by their shared names. */
export type PublishedPlaces = Readonly<Record<string, AllMade>>;

/** Global's name in the folder; a project goes by its key. */
export const GLOBAL = "global";

export class Places {
	readonly #settings: Settings;
	readonly #made: Made;
	readonly #texts: Texts;
	readonly #links: JsonFile<PlaceLink>;
	/** What each place held at the last pass: news once it stood still for one. */
	readonly #held = new Map<string, string>();

	constructor(settings: Settings, made: Made, texts: Texts, links: JsonFile<PlaceLink>) {
		this.#settings = settings;
		this.#made = made;
		this.#texts = texts;
		this.#links = links;
	}

	/** The texts a merge may still need. */
	async texts(): Promise<Array<string>> {
		await this.#links.load();
		return [...this.#links.all()].flatMap(({ mine, theirs, sent = [] }) =>
			[mine, theirs, ...sent.map(({ state }) => state)].flatMap((all) => Object.values(all).map(({ text }) => text)),
		);
	}

	/** `guard` runs one place's step, a failing one leaving the others theirs. */
	async pass(
		shared: Shared,
		places: ReadonlyMap<string, WorkspaceId>,
		guard: (key: string, step: () => Promise<void>) => Promise<void>,
		context: Context,
	): Promise<void> {
		const { device, peer } = this.#settings;
		await this.#links.load();
		const [theirs, versions] = [shared.places(peer), shared.placeVersions(peer)];
		for (const [key, workspace] of places) {
			await guard(`place ${key}`, () => this.#one(shared, key, workspace, theirs[key], versions[key], context));
		}
		const mine: Record<string, AllMade> = {};
		const names: Record<string, PlaceVersion> = {};
		for (const key of places.keys()) {
			const link = this.#links.get(key);
			if (link === undefined) {
				continue;
			}
			mine[key] = link.mine;
			const last = link.sent?.at(-1);
			if (last !== undefined) {
				names[key] = { id: last.id, ...(last.over === undefined ? {} : { over: last.over }) };
			}
		}
		await shared.publishPlaces(device, mine, names, this.#texts, context);
	}

	async #one(
		shared: Shared,
		key: string,
		workspace: WorkspaceId,
		theirs: AllMade | undefined,
		version: PlaceVersion | undefined,
		context: Context,
	): Promise<void> {
		const { device, peer } = this.#settings;
		let link = this.#links.get(key) ?? { mine: {}, theirs: {} };
		let copies: AllMade = {};
		const news = theirs !== undefined && !same(theirs, link.theirs);
		if (news) {
			for (const { text } of Object.values(theirs)) {
				await this.#texts.fetch(text, () => shared.placeText(peer, text, context));
			}
			const prefer = device < peer ? "mine" : "theirs";
			const { sent = [], theirsOver } = link;
			const base = start({ sent, theirs: link.theirs, theirsOver }, version?.over);
			copies = await this.#made.take(workspace, { base, had: link.theirs, theirs, prefer }, context);
			link = { ...link, theirs };
		}
		// Also of one that holds the same: by a later name, or with a later version of this Pi's in it.
		if (theirs !== undefined) {
			link = { ...link, ...versionOf(version) };
		}
		const now = await this.#made.read(workspace, { ...link.mine, ...link.theirs, ...copies }, context);
		const held = textOf(now);
		// What was just taken is said at once: deleted here a moment later, the other Pi has to know it was here.
		if (news || this.#held.get(key) === held) {
			const sent = sending(link.sent ?? [], now, link.theirsId, same, () => randomBytes(8).toString("hex"));
			link = { ...link, mine: now, sent };
		}
		this.#held.set(key, held);
		await this.#links.set(key, link);
	}
}

const versionOf = (version: PlaceVersion | undefined) => ({
	...(version === undefined ? {} : { theirsId: version.id }),
	...(version?.over === undefined ? {} : { theirsOver: version.over }),
});
