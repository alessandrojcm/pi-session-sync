// What a session holds outside its store, and so is no transcript entry: its threads' registration (without it the other
// Pi has their history and doesn't list them) and its project's context. No I/O.
//
// Unlike a transcript it is merged, value by value, against what both Pis last had: an instruction changed on one Pi and
// a file added on the other both stay.

import type { SyncedKind } from "./kinds.ts";
import type { Place, SyncedModel } from "./versions.ts";

/** A thread as both Pis can name it. Its model, place and tools are its first ones: later changes stay where made. */
export type SyncedThread = {
	readonly name: string;
	readonly archived: boolean;
	readonly forkedAt?: number;
	readonly model?: SyncedModel;
	readonly place?: Place;
	readonly tools?: ReadonlyArray<string> | null;
};

/** A file or folder as both Pis can name it. */
export type SyncedFile = Place;

type Output = {
	readonly status?: "ready" | "waiting";
	readonly files: ReadonlyArray<SyncedFile>;
	readonly pulls: ReadonlyArray<string>;
};

export type SyncedView = { readonly id: string; readonly name?: string; readonly shows?: string };

/** A document, widget or board: its name, and what it holds, a text by its hash (`kinds.ts`, `texts.ts`). */
export type SyncedThing = { readonly kind: SyncedKind; readonly name: string; readonly text: string };

export type SyncedContext = {
	readonly goal: string;
	readonly memory: string;
	readonly reacts: boolean;
	readonly notes: Readonly<Record<string, { readonly line: string; readonly at: number }>>;
	readonly plans: Readonly<Record<string, { readonly steps: ReadonlyArray<string>; readonly done: number }>>;
	readonly outputs: Readonly<Record<string, Output>>;
	readonly files: ReadonlyArray<SyncedFile>;
	readonly pins: ReadonlyArray<SyncedFile>;
	/** The pinned artifacts by shared name, and the custom views that are empty or show one. */
	readonly artifacts: ReadonlyArray<string>;
	readonly views: ReadonlyArray<SyncedView>;
	readonly places: ReadonlyArray<{ readonly at: Place; readonly name: string; readonly vms: boolean }>;
};

export type Extras = {
	readonly threads: Readonly<Record<string, SyncedThread>>;
	/** What was made in the session by shared name (`made.ts`, which merges it itself). */
	readonly things: Readonly<Record<string, SyncedThing>>;
	/** `null`: no project, as far as this Pi can tell (one without the Projects plugin can't). */
	readonly project: SyncedContext | null;
};

export const NONE: Extras = { threads: {}, things: {}, project: null };

/** `extras` as another version of this plugin wrote them, whatever that one didn't know left empty. */
export const whole = (extras: Partial<Extras> | undefined): Extras => ({ ...NONE, ...extras });

/** The longest shared memory the Projects plugin takes. */
const MEMORY_MAX = 12_000;

/** How many custom views a project keeps. */
const VIEWS_KEPT = 12;

/** One value's text, the same whatever order its fields came in. */
export function textOf(value: unknown): string {
	return JSON.stringify(value, (_key, item: unknown) =>
		typeof item === "object" && item !== null && !Array.isArray(item)
			? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
			: item,
	);
}

export const same = (a: unknown, b: unknown): boolean => textOf(a) === textOf(b);

/** The one that changed since `base`; both did: the other Pi's. */
function one<T>(base: T | undefined, mine: T, theirs: T): T {
	return base !== undefined && same(theirs, base) ? mine : theirs;
}

/** Every item both have or one added; one that either took away is gone. Theirs first, then this Pi's own. */
function items<T>(base: ReadonlyArray<T>, mine: ReadonlyArray<T>, theirs: ReadonlyArray<T>): ReadonlyArray<T> {
	// Their order too, which only one of them changed.
	if (same(theirs, base) || same(mine, base)) {
		return same(theirs, base) ? mine : theirs;
	}
	const [had, here, there] = [base, mine, theirs].map((list) => new Set(list.map(textOf))) as [
		Set<string>,
		Set<string>,
		Set<string>,
	];
	return [
		...theirs.filter((item) => here.has(textOf(item)) || !had.has(textOf(item))),
		...mine.filter((item) => !there.has(textOf(item)) && !had.has(textOf(item))),
	];
}

type Fields<T> = Readonly<Record<string, T>>;

/** Each key's value by `each`; a key only one has was added there, or taken away here when both had it. */
function fields<T>(
	base: Fields<T>,
	mine: Fields<T>,
	theirs: Fields<T>,
	each: (base: T | undefined, mine: T, theirs: T) => T = one,
): Fields<T> {
	const merged: Record<string, T> = {};
	for (const key of new Set([...Object.keys(theirs), ...Object.keys(mine)])) {
		const [a, b] = [mine[key], theirs[key]];
		if (a !== undefined && b !== undefined) {
			merged[key] = each(base[key], a, b);
		} else if (base[key] === undefined) {
			merged[key] = (a ?? b)!;
		}
	}
	return merged;
}

/** A text both changed keeps both Pis' lines: the shared memory is a list of them. */
function lines(base: string | undefined, mine: string, theirs: string): string {
	if (same(mine, theirs) || (base !== undefined && (mine === base || theirs === base))) {
		return one(base, mine, theirs);
	}
	const both = items((base ?? "").split("\n"), mine.split("\n"), theirs.split("\n")).join("\n");
	// Together too long for a project's memory: the other Pi's as it is, and what fits of this one's.
	return both.length <= MEMORY_MAX ? both : both.slice(0, Math.max(theirs.length, both.lastIndexOf("\n", MEMORY_MAX)));
}

/** What this Pi should hold, given what both last had, what it holds now and what the other Pi published. */
export function merged(base: Extras, mine: Extras, theirs: Extras): Extras {
	// A thread is never taken away: its conversation is in the store both share.
	const threads = fields({}, mine.threads, theirs.threads, (_, a, b) => b && { ...a, ...b });
	for (const [key, thread] of Object.entries(threads)) {
		const [a, b] = [mine.threads[key], theirs.threads[key]];
		if (a === undefined || b === undefined) {
			continue;
		}
		(threads as Record<string, SyncedThread>)[key] = {
			...thread,
			archived: one(base.threads[key]?.archived, a.archived, b.archived),
		};
	}
	return {
		threads,
		things: theirs.things,
		project: context(base.project, mine.project, theirs.project),
	};
}

/** Custom views by their ids, in the other Pi's order. */
function views(base: ReadonlyArray<SyncedView>, mine: ReadonlyArray<SyncedView>, theirs: ReadonlyArray<SyncedView>) {
	if (same(theirs, base) || same(mine, base)) {
		return same(theirs, base) ? mine : theirs;
	}
	const by = (list: ReadonlyArray<SyncedView>) => Object.fromEntries(list.map((view) => [view.id, view]));
	return Object.values(fields(by(base), by(mine), by(theirs))).slice(0, VIEWS_KEPT);
}

function context(
	base: SyncedContext | null,
	mine: SyncedContext | null,
	theirs: SyncedContext | null,
): SyncedContext | null {
	// Taking a project off a session stays a choice of the Pi it was made on, as deleting a session does.
	if (mine === null || theirs === null) {
		return theirs ?? mine;
	}
	return {
		goal: one(base?.goal, mine.goal, theirs.goal),
		memory: lines(base?.memory, mine.memory, theirs.memory),
		reacts: one(base?.reacts, mine.reacts, theirs.reacts),
		notes: fields(base?.notes ?? {}, mine.notes, theirs.notes, (_, a, b) => (a.at > b.at ? a : b)),
		plans: fields(base?.plans ?? {}, mine.plans, theirs.plans),
		outputs: fields(base?.outputs ?? {}, mine.outputs, theirs.outputs),
		files: items(base?.files ?? [], mine.files, theirs.files),
		pins: items(base?.pins ?? [], mine.pins, theirs.pins),
		artifacts: items(base?.artifacts ?? [], mine.artifacts, theirs.artifacts),
		views: views(base?.views ?? [], mine.views, theirs.views),
		places: items(base?.places ?? [], mine.places, theirs.places),
	};
}
