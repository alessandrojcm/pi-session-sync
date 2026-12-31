// What a project holds beside its threads' conversations, for the server code of a plugin that keeps two Pis the same:
// read whole, written whole. Machines and artifacts (things of the session) are this Pi's own; whoever carries it to
// another Pi names them anew. Imports nothing but the names, so a plugin that uses it carries a copy of this file.

import {
	arr,
	bool,
	int,
	map,
	method,
	nul,
	obj,
	oneOf,
	opt,
	plugin,
	SessionId,
	str,
	ThingId,
	union,
} from "@earendil-works/pi-roam/v1";
import type { Static } from "@earendil-works/pi-roam/v1";

/** A file or folder on a machine. */
const At = obj({ machine: str(), path: str() });

/** A thing of the session, with its name when it was chosen. */
const Artifact = obj({ thing: ThingId, name: str() });

export const ProjectContext = obj({
	goal: str(),
	memory: str(),
	reacts: bool(),
	notes: map(obj({ line: str(), at: int() })),
	plans: map(obj({ steps: arr(str()), done: int() })),
	outputs: map(obj({ status: opt(oneOf("ready", "waiting")), files: arr(At), pulls: arr(str()) })),
	files: arr(At),
	/** The pinned files. */
	pins: arr(At),
	/** The pinned artifacts, and the custom views. */
	artifacts: arr(Artifact),
	views: arr(obj({ id: str(), name: opt(str()), artifact: opt(Artifact) })),
	places: arr(obj({ machine: str(), name: str(), folder: str(), vms: bool() })),
});
export type ProjectContext = Static<typeof ProjectContext>;

export const ProjectContexts = plugin("benv.projects").local("contexts", {
	version: 1,
	params: {},
	members: {
		/** The project of `session`; `null` where it is none. */
		read: method(obj({ session: SessionId }), union([nul(), ProjectContext])),
		/** Makes `session` hold `context`: a project from now on, listed for the Pi's owner, when it was none. */
		write: method(obj({ session: SessionId, context: ProjectContext }), nul()),
	},
});
