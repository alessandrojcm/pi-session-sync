// Whose turn it is in a session, asked right before a message starts one: both Pis write to one log, and the order in
// it decides. A claim only bridges the moment until the other Pi sees the turn itself (`incoming.ts`); it is let go of
// once the turn's news is published, and lapses by itself.

import type { Streams } from "./streams.ts";

type Line = { readonly device: string; readonly at: number; readonly holds: boolean };

/** A claim nothing came of is over after this long, by its writer's clock. */
const LAPSES_MS = 20_000;
/** Sending waits this long at most; without an answer a Pi goes on alone. */
const ANSWER_MS = 3000;

/** The claim that holds after `lines`, when `held` did before them. */
export function holding(lines: ReadonlyArray<Line>, held?: Line): Line | undefined {
	for (const line of lines) {
		const free = held === undefined || held.device === line.device || line.at - held.at > LAPSES_MS;
		if (line.holds && free) {
			held = line;
		}
		if (!line.holds && held?.device === line.device) {
			held = undefined;
		}
	}
	return held;
}

/** Who holds a session after `lines`, at `now`; `undefined`: nobody. */
export function holder(lines: ReadonlyArray<Line>, now: number): string | undefined {
	const held = holding(lines);
	return held === undefined || now - held.at > LAPSES_MS ? undefined : held.device;
}

export class Claims {
	readonly #streams: Streams;
	readonly #device: string;
	/** How far each log was read, and which claim held then: a log is never cut, as a claim could go with it. */
	readonly #read = new Map<string, { readonly next: string; readonly held: Line | undefined }>();

	constructor(streams: Streams, device: string) {
		this.#streams = streams;
		this.#device = device;
	}

	/** Claims session `name`: whether it is this Pi's turn. Also when the service doesn't answer. */
	async claim(name: string): Promise<boolean> {
		const signal = AbortSignal.timeout(ANSWER_MS);
		try {
			for (;;) {
				const line = { device: this.#device, at: Date.now(), holds: true };
				await this.#streams.append(log(name), [line], signal);
				const held = await this.#held(name, signal);
				if (held !== undefined && line.at - held.at <= LAPSES_MS) {
					return held.device === this.#device;
				}
				// The other Pi held it as this claim came, which so doesn't count, and let go of it since: asked again.
			}
		} catch {
			return true;
		}
	}

	/** Lets go of session `name`; one that can't be told lapses. */
	async release(name: string): Promise<void> {
		const line = { device: this.#device, at: Date.now(), holds: false };
		await this.#streams.append(log(name), [line], AbortSignal.timeout(ANSWER_MS)).catch(() => {});
	}

	/** The claim that holds, by all that is in the log now. */
	async #held(name: string, signal: AbortSignal): Promise<Line | undefined> {
		const before = this.#read.get(name);
		const page = await this.#streams.read<Line>(log(name), before?.next, signal);
		// What was just written isn't there: the service lost the log, and counts from the start again.
		if (before !== undefined && (page === undefined || page.items.length === 0)) {
			this.#read.delete(name);
			return this.#held(name, signal);
		}
		const held = holding(page?.items ?? [], before?.held);
		if (page !== undefined) {
			this.#read.set(name, { next: page.next, held });
		}
		return held;
	}
}

const log = (name: string) => `claims/${name}`;
