// What lives at a place rather than in a session: the documents, widgets and boards of Global and of the projects both
// Pis have. There is no history to follow here, so each Pi publishes what its places hold (`<device>/places.json`), and
// takes what changed in the other's since it last looked. Both may change one thing at once and each sees the other's
// change, so whose stays is settled by the Pis' names.

import type { Context, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { same, textOf } from "./extras.ts";
import type { JsonFile } from "./links.ts";
import type { AllMade, Made } from "./made.ts";
import type { Settings } from "./settings.ts";
import type { Shared } from "./shared.ts";
import type { Texts } from "./texts.ts";

/** What this Pi published of a place last, and what it took of the other's. */
export type PlaceLink = { readonly mine: AllMade; readonly theirs: AllMade };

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
	#published: string | undefined;

	constructor(settings: Settings, made: Made, texts: Texts, links: JsonFile<PlaceLink>) {
		this.#settings = settings;
		this.#made = made;
		this.#texts = texts;
		this.#links = links;
	}

	/** The texts a merge may still need. */
	async texts(): Promise<Array<string>> {
		await this.#links.load();
		return [...this.#links.all()].flatMap(({ mine, theirs }) =>
			[...Object.values(mine), ...Object.values(theirs)].map(({ text }) => text),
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
		const theirs = shared.places(peer);
		for (const [key, workspace] of places) {
			await guard(`place ${key}`, () => this.#one(shared, key, workspace, theirs[key], context));
		}
		const mine: Record<string, AllMade> = {};
		for (const key of places.keys()) {
			const link = this.#links.get(key);
			if (link !== undefined) {
				mine[key] = link.mine;
			}
		}
		const text = textOf(mine);
		if (text === this.#published) {
			return;
		}
		await shared.publishPlaces(device, mine, this.#texts, context);
		this.#published = text;
	}

	async #one(
		shared: Shared,
		key: string,
		workspace: WorkspaceId,
		theirs: AllMade | undefined,
		context: Context,
	): Promise<void> {
		const { device, peer } = this.#settings;
		let link = this.#links.get(key) ?? { mine: {}, theirs: {} };
		const news = theirs !== undefined && !same(theirs, link.theirs);
		if (news) {
			for (const { text } of Object.values(theirs)) {
				await this.#texts.fetch(text, () => shared.placeText(peer, text, context));
			}
			const prefer = device < peer ? "mine" : "theirs";
			await this.#made.take(workspace, { base: link.theirs, theirs, prefer }, context);
			link = { ...link, theirs };
		}
		const now = await this.#made.read(workspace, { ...link.mine, ...link.theirs }, context);
		const held = textOf(now);
		// What was just taken is said at once: deleted here a moment later, the other Pi has to know it was here.
		if (news || this.#held.get(key) === held) {
			link = { ...link, mine: now };
		}
		this.#held.set(key, held);
		await this.#links.set(key, link);
	}
}
