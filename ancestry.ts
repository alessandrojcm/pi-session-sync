// What two versions of a place were both made from, which a merge has to start at. Each Pi publishes its version with
// a name of its own and the name of the other's version it has already taken in (`over`). No I/O.
//
// Starting at what the other Pi last had is not enough: when it only took this Pi's own last change, that change would
// look like one of its own, and meet what was written here since.

/** A version this Pi published: its name, what it held, and the other Pi's version that was in it. */
export type Sent<T> = { readonly id: string; readonly state: T; readonly over: string | undefined };

/** What is known of the exchange: what this Pi published, and what it last took of the other's. */
export type Exchange<T> = {
	readonly sent: ReadonlyArray<Sent<T>>;
	readonly theirs: T;
	/** The version of this Pi's that was in `theirs`. */
	readonly theirsOver: string | undefined;
};

/** How many of its versions a Pi remembers: the other one builds on one of the last few. */
const KEPT = 30;

/**
 * Where a merge with a new version of the other Pi's starts, that has this Pi's `over` in it: at that version, unless
 * the other's last one had it in it already. When each took the other's at once there is no one such version, and a
 * line both know may count as changed by both: a copy too many, and nothing lost.
 */
export function start<T>({ sent, theirs, theirsOver }: Exchange<T>, over: string | undefined): T {
	// An older version of this plugin doesn't say; or it is long ago.
	const mine = over === undefined || over === theirsOver ? undefined : sent.find(({ id }) => id === over);
	return mine === undefined ? theirs : mine.state;
}

/** The versions to remember once this Pi holds `state`, with the other's version `over` in it. */
export function sending<T>(
	sent: ReadonlyArray<Sent<T>>,
	state: T,
	over: string | undefined,
	same: (a: T, b: T) => boolean,
	id: () => string,
): ReadonlyArray<Sent<T>> {
	const last = sent.at(-1);
	// The same again keeps its name, or the two Pis would go on telling each other that they heard.
	if (last !== undefined && same(last.state, state)) {
		return last.over === over ? sent : [...sent.slice(0, -1), { ...last, over }];
	}
	return [...sent, { id: id(), state, over }].slice(-KEPT);
}
