// What one Pi publishes of a session, and what to do about what the other Pi published. No I/O.
//
// Each Pi writes its own folder only, so no two processes ever write one file. A version names the versions it came
// from, so either Pi can tell "the other one went on from mine" from "we both went on".

import type { Extras } from "./extras.ts";

/** A session as one Pi published it (`<device>/<name>/head.json`). */
export type Head = {
	/** This version, and the ones it came from, newest first. */
	readonly version: string;
	readonly before: ReadonlyArray<string>;
	/** The Pi that wrote the version's snapshot: the folder it is in. */
	readonly by: string;
	/** The newest transcript entry in it. */
	readonly entry: number;
	readonly title: string;
	readonly model: SyncedModel | null;
	/** The project it is in, by its key in the folder; `null` for none both Pis have. */
	readonly project?: string | null;
	/** Where its agent works, when the other Pi may work there too. */
	readonly place?: Place | null;
	/** The version whose transcript this one has, when it brings only a title, a project or `extras`. */
	readonly content?: string;
	/** Its threads and its project's context; none from a Pi whose plugin is older. */
	readonly extras?: Extras;
	/** The Pi Roam release that wrote the store: another release may not read it. */
	readonly release: string;
	readonly at: number;
};

/** A folder on a machine as both Pis can name it: a Sprite, or the machine one of the two Pis runs on. */
export type Place =
	| { readonly kind: "sprite"; readonly name: string; readonly id: string; readonly folder: string }
	| { readonly kind: "device"; readonly device: string; readonly folder: string };

/** A project as one Pi published it, with when its title was last changed. */
export type ProjectHead = { readonly title: string; readonly at: number; readonly place: Place };

/** A model by what is the same on both Pis: a provider's id is not. */
export type SyncedModel = {
	readonly providerType: string;
	readonly model: string;
	readonly thinking: string;
};

/** What this Pi knows of one of its sessions: its name in the folder, and what it last shared with the other Pi. */
export type Link = {
	readonly session: string;
	/** `null`: nothing shared yet. */
	readonly head: Head | null;
	/** The newest entry here when `head` was shared: one past it is this Pi's own news. */
	readonly entry: number;
	/** The workspace it was in here when `head` was shared: another one now is a move by someone here. */
	readonly parent?: string;
	/** The extras both Pis last had: what a merge is made against. */
	readonly agreed?: Extras;
	/** The title and project both Pis last had, for the same. */
	readonly agreedAs?: { readonly title: string; readonly project: string | null };
	/** What this Pi published of it was taken out of the folder, as it was deleted: it is published again if it lives. */
	readonly cleared?: true;
	/** Whether its agent works at `head`'s place here, or there is none to go to. */
	readonly located?: boolean;
	/** What was being done when this was written: a Pi that stops in the middle finishes or forgets it at its next pass. */
	readonly doing?:
		| { readonly kind: "publish"; readonly head: Head; readonly entry: number }
		| {
				readonly kind: "pull";
				readonly head: Head;
				/** The newest entry of what comes, by its content: whether it came is told by that, never by a number. */
				readonly last?: string;
		  };
};

/** What to do with a session both Pis may have. */
export type Step = "nothing" | "publish" | "pull" | "split";

/** How many earlier versions a head names. */
const KEPT = 200;

/** The versions a version after `head` came from. */
export function lineage(head: Head | null): Array<string> {
	return head === null ? [] : [head.version, ...head.before].slice(0, KEPT);
}

/** The version whose transcript `head` has: its own, or the one it only added a title or `extras` to. */
const contentOf = (head: Head): string => head.content ?? head.version;

/** Whether `one` brings no transcript entry that a version before `other` lacked: nothing of its own to lose. */
function light(one: Head, other: Head): boolean {
	return one.content !== undefined && other.before.includes(one.content);
}

/**
 * What to do, given what this Pi last shared (`mine`), whether it has news since (`news`), what the other Pi published
 * (`theirs`) and which Pi this is. Of two Pis that both published, the first by name keeps the session's name in the
 * folder and the other one splits: both compute the same answer. A version without a transcript of its own never
 * splits: it gives way, and what it brought is merged into the other.
 */
export function decide(args: {
	readonly mine: Head | null;
	readonly news: boolean;
	readonly theirs: Head | null;
	readonly device: string;
	readonly peer: string;
}): Step {
	const { mine, news, theirs, device, peer } = args;
	if (theirs === null) {
		return news || mine === null ? "publish" : "nothing";
	}
	if (mine === null) {
		return news ? "split" : "pull";
	}
	if (theirs.version === mine.version || mine.before.includes(theirs.version)) {
		return news ? "publish" : "nothing";
	}
	// One transcript on both: only a title or `extras` differ, which merge, also into a session that went on here.
	if (contentOf(theirs) === contentOf(mine)) {
		if (theirs.before.includes(mine.version) || device > peer) {
			return "pull";
		}
		return news ? "publish" : "nothing";
	}
	if (theirs.before.includes(mine.version)) {
		return news ? "split" : "pull";
	}
	// Both published from one version.
	if (light(mine, theirs)) {
		return news ? "split" : "pull";
	}
	if (light(theirs, mine)) {
		return news ? "publish" : "nothing";
	}
	return device < peer ? (news ? "publish" : "nothing") : "split";
}
