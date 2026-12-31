// The stream service in memory, for models: the names `Streams` has, each answer a few turns of the event loop away. It
// can go away before or after it did what it was asked, as a network does.

import type { Streams } from "../../streams.ts";

type Item = { readonly at: number; readonly item: unknown };

/** How a Pi's line is: whether its requests get there and back, and how long each way takes. */
export type Line = { fails: "no" | "before" | "after"; way: number };

/** Lets the event loop go round `count` times. */
export async function ticks(count: number): Promise<void> {
	for (let i = 0; i < count; i++) {
		await Promise.resolve();
	}
}

export class Service {
	readonly #streams = new Map<string, Array<Item>>();
	readonly #blobs = new Map<string, Uint8Array>();
	readonly #rings = new Map<string, number>();
	#at = 0;

	/** A Pi's line to it. */
	line(): Streams & Line {
		const service = this;
		const asked = async <T>(does: () => T): Promise<T> => {
			await ticks(line.way);
			if (line.fails === "before") {
				throw new Error("out of reach");
			}
			const answer = does();
			await ticks(line.way);
			if (line.fails === "after") {
				throw new Error("no answer");
			}
			return answer;
		};
		const line = {
			fails: "no" as Line["fails"],
			way: 1,
			create: (name: string) => asked(() => service.#make(name)),
			exists: (name: string) => asked(() => service.#streams.has(name)),
			append: (name: string, items: ReadonlyArray<unknown>) => asked(() => service.#append(name, items)),
			read: (name: string, from = "-1") => asked(() => service.#read(name, Number(from))),
			remove: (name: string) => asked(() => service.#remove(name)),
			put: (name: string, bytes: Uint8Array) => asked(() => void service.#blobs.set(name, bytes)),
			get: (name: string) => asked(() => service.#blobs.get(name)),
			mark: (names: ReadonlyArray<string>) =>
				JSON.stringify(names.map((name) => [name, service.#rings.get(name) ?? 0])),
		};
		// The part of `Streams` that the code under test calls.
		return line as never;
	}

	seed(name: string, items: ReadonlyArray<unknown>): void {
		this.#append(name, items);
	}

	/** Everything is gone, and whoever listened is told. */
	lose(): void {
		for (const name of this.#streams.keys()) {
			this.#ring(name);
		}
		this.#streams.clear();
		this.#blobs.clear();
	}

	#make(name: string): void {
		if (!this.#streams.has(name)) {
			this.#streams.set(name, []);
		}
	}

	#append(name: string, items: ReadonlyArray<unknown>): void {
		if (items.length === 0) {
			return;
		}
		this.#make(name);
		this.#streams.get(name)!.push(...items.map((item) => ({ at: ++this.#at, item: structuredClone(item) })));
		this.#ring(name);
	}

	#read(name: string, from: number) {
		const found = this.#streams.get(name)?.filter(({ at }) => at > from);
		return found && { items: found.map(({ item }) => item), next: String(found.at(-1)?.at ?? Math.max(from, 0)) };
	}

	#remove(name: string): void {
		this.#blobs.delete(name);
		if (this.#streams.delete(name)) {
			this.#ring(name);
		}
	}

	#ring(name: string): void {
		this.#rings.set(name, (this.#rings.get(name) ?? 0) + 1);
	}
}
