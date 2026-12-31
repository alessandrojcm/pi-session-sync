// Whose turn it is in a session, asked right before a message starts one: both Pis write to one log, and the order in
// it decides. A claim only bridges the moment until the other Pi sees the turn itself (`incoming.ts`); it is let go of
// once the turn's news is published, and lapses by itself.

import type { Streams } from "./streams.ts";

type Line = { readonly device: string; readonly at: number; readonly holds: boolean };

/** A claim nothing came of is over after this long, by its writer's clock. */
const LAPSES_MS = 20_000;
/** Sending waits this long at most; without an answer a Pi goes on alone. */
const ANSWER_MS = 3000;
/** Lines after which the log is thrown away, at a moment when nobody holds it. */
const LONG = 500;

/** Who holds a session after `lines`, at `now`; `undefined`: nobody. */
export function holder(lines: ReadonlyArray<Line>, now: number): string | undefined {
	let held: Line | undefined;
	for (const line of lines) {
		const free = held === undefined || held.device === line.device || line.at - held.at > LAPSES_MS;
		if (line.holds && free) {
			held = line;
		}
		if (!line.holds && held?.device === line.device) {
			held = undefined;
		}
	}
	return held === undefined || now - held.at > LAPSES_MS ? undefined : held.device;
}

export class Claims {
	readonly #streams: Streams;
	readonly #device: string;

	constructor(streams: Streams, device: string) {
		this.#streams = streams;
		this.#device = device;
	}

	/** Claims session `name`: whether it is this Pi's turn. Also when the service doesn't answer. */
	async claim(name: string): Promise<boolean> {
		const signal = AbortSignal.timeout(ANSWER_MS);
		try {
			const now = Date.now();
			await this.#streams.append(log(name), [{ device: this.#device, at: now, holds: true }], signal);
			const lines = (await this.#streams.read<Line>(log(name), undefined, signal))?.items ?? [];
			return (holder(lines, now) ?? this.#device) === this.#device;
		} catch {
			return true;
		}
	}

	/** Lets go of session `name`; one that can't be told lapses. */
	async release(name: string): Promise<void> {
		const signal = AbortSignal.timeout(ANSWER_MS);
		try {
			await this.#streams.append(log(name), [{ device: this.#device, at: Date.now(), holds: false }], signal);
			const lines = (await this.#streams.read<Line>(log(name), undefined, signal))?.items ?? [];
			if (lines.length > LONG && holder(lines, Date.now()) === undefined) {
				await this.#streams.remove(log(name), signal);
			}
		} catch {
			// Not told: it lapses.
		}
	}
}

const log = (name: string) => `claims/${name}`;
