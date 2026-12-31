// The messages that wait for the other Pi's turn to end, kept in a file, and what the pages are told of both. Filled by
// the sync (`server.ts`), read by whoever has the session open (`OtherPi`).

import type { PersonId } from "@earendil-works/pi-roam/v1";
import type { Turn, Waiting } from "./contract.ts";
import type { JsonFile } from "./links.ts";

/** A waiting message as it is kept: where it goes, who said it, and when. */
export type Kept = {
	readonly session: string;
	readonly text: string;
	readonly person: PersonId;
	readonly name: string;
	readonly at: number;
};

export type Shown = { readonly turn: Turn | null; readonly waiting: ReadonlyArray<Waiting> };

export class Desk {
	#file: JsonFile<Kept> | undefined;
	readonly #turns = new Map<string, Turn>();
	readonly #listeners = new Set<(session: string) => void>();
	/** Where workers send turns; `null` until sync is set up. */
	to: { device: string; url: string; token: string; key: string; aliveMs: number } | null = null;
	/** What a page asked of the sync; does nothing while there is none. */
	goOn: (session: string) => void = () => {};
	claim: (session: string) => Promise<boolean> = async () => true;
	/** Something changed that the next pass should not wait for. */
	wake: () => void = () => {};
	/** A session's turn on this Pi ended. */
	ended: (session: string) => void = () => {};

	async open(file: JsonFile<Kept>, to: Desk["to"]): Promise<void> {
		await file.load();
		this.to = to;
		this.#tell("");
		this.#file = file;
		for (const { session } of file.all()) {
			this.#tell(session);
		}
	}

	/** Workers send turns by another token and key from now on. */
	use(secrets: { readonly token: string; readonly key: string }): void {
		this.to = this.to && { ...this.to, ...secrets };
		this.#tell("");
	}

	/** Calls `listener` at each change of a session; answers its removal. */
	listen(listener: (session: string) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	of(session: string): Shown {
		const waiting = this.#kept(session).map(([id, { text, name }]) => ({ id, text, name }));
		return { turn: this.#turns.get(session) ?? null, waiting };
	}

	turn(session: string, turn: Turn | null): void {
		if (JSON.stringify(this.#turns.get(session) ?? null) === JSON.stringify(turn)) {
			return;
		}
		if (turn === null) {
			this.#turns.delete(session);
		} else {
			this.#turns.set(session, turn);
		}
		this.#tell(session);
		if (turn === null) {
			this.wake();
		}
	}

	async say(id: string, kept: Kept): Promise<void> {
		if (this.#file === undefined) {
			throw new Error("session-sync: not set up on this Pi");
		}
		await this.#file.set(id, kept);
		this.#tell(kept.session);
		this.wake();
	}

	async drop(session: string, id: string): Promise<void> {
		if (this.#file?.get(id)?.session !== session) {
			return;
		}
		await this.#file.drop(id);
		this.#tell(session);
	}

	/** What waits, by session, oldest first. */
	waiting(): Map<string, Array<[string, Kept]>> {
		return Map.groupBy(
			[...(this.#file?.entries() ?? [])].sort(([, a], [, b]) => a.at - b.at),
			([, { session }]) => session,
		);
	}

	#kept(session: string): Array<[string, Kept]> {
		return this.waiting().get(session) ?? [];
	}

	#tell(session: string): void {
		for (const listener of this.#listeners) {
			listener(session);
		}
	}
}
