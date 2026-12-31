// A session's turns as a stream: the changes of its store in the order they were saved, as Pi Roam's own sync layer
// packs them. The stream begins with the whole store; a store replaced by the other Pi's begins another stream.

/** A piece of a store's history: its changes after `after` up to `to`, or with `archive` the whole store at `to`. */
export type Slot = {
	readonly after: number;
	readonly to: number;
	readonly device: string;
	readonly archive?: true;
	/** The packed changes, in base64; big ones are a blob. */
	readonly body: { readonly data: string } | { readonly blob: string };
};

/** What a turns stream holds: a slot, a sign of life, or the end of a turn. */
export type Said = { readonly at: number } & (
	| { readonly slot: Slot }
	| { readonly alive: true }
	| { readonly over: true }
);

/** What a Pi tells of its sessions: which one works, and the stream its turns are in. */
export type Now = {
	readonly session: string;
	readonly turns: string;
	/** Which turn: the same one also when it goes on after its Pi restarted. */
	readonly turn: string;
	readonly working: boolean;
	readonly at: number;
};

export const nowOf = (device: string) => `${device}/now`;
export const turnsOf = (device: string, turns: string) => `${device}/turns/${turns}`;

/**
 * What a worker keeps of the turns it sent, beside its store: their stream, its size and blobs, the last turn, and
 * whether that one ended, told or not.
 */
export type Sent = {
	readonly turns: string;
	readonly bytes: number;
	readonly blobs: ReadonlyArray<string>;
	readonly turn: string;
	readonly over: boolean;
};

/** A working Pi says something at least this often, where the settings don't say. */
export const ALIVE_MS = 10_000;
