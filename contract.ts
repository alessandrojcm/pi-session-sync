// What the plugin's own facets say to each other: a session's worker to the server (where its turns go), and a page to
// the server (what the other Pi does in a session, and what waits until it is done). No other plugin's business.

import {
	arr,
	bool,
	int,
	lit,
	method,
	nul,
	obj,
	oneOf,
	opt,
	Server,
	SessionId,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import type { Static } from "@earendil-works/pi-roam/v1";
import { sessionSyncPlugin } from "./plugin.ts";

/** Where a worker sends its session's turns: this Pi's name and the stream service; `null` while sync isn't set up. */
export const Outgoing = sessionSyncPlugin.remote("outgoing", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({ session: SessionId }),
	state: { to: union([obj({ device: str(), url: str(), token: str(), key: str(), aliveMs: int() }), nul()]) },
	methods: {
		/** A turn ended and all of it was sent: its session is ready to be published. */
		ended: method(),
	},
});

const Item = union([
	obj({ kind: lit("said"), key: str(), text: str() }),
	obj({ kind: lit("answer"), key: str(), text: str() }),
	obj({ kind: lit("tool"), key: str(), name: str(), about: str(), state: oneOf("running", "done", "failed") }),
]);

/** One thing in a turn: what a person said, what the agent wrote, or a tool it called. */
export type Item = Static<typeof Item>;

/**
 * A turn on the other Pi: its name, whether it is heard from, what it does and what came of it so far, oldest first;
 * `more`: earlier things are left out.
 */
export const Turn = obj({
	device: str(),
	state: oneOf("working", "arriving", "offline"),
	doing: oneOf("thinking", "writing", "tools"),
	items: arr(Item),
	more: opt(bool()),
	entry: int(),
});
export type Turn = Static<typeof Turn>;

/** A message that waits here until the other Pi's turn ended. */
export const Waiting = obj({ id: str(), text: str(), name: str() });
export type Waiting = Static<typeof Waiting>;

/** What the other Pi does in `session` now (`null`: nothing), and the messages that wait for it to end. */
export const OtherPi = sessionSyncPlugin.remote("other-pi", {
	version: 1,
	params: { session: SessionId },
	hostAddress: () => Server(),
	admission: obj({ sends: bool() }),
	state: { turn: union([Turn, nul()]), waiting: arr(Waiting) },
	methods: {
		/** Says `text` once the other Pi is done; said twice with one `id`, it waits once. */
		say: method(obj({ id: str({ min: 1, max: 100 }), text: str({ min: 1, max: 1_000_000 }) })),
		takeBack: method(obj({ id: str() })),
		/** Whether a message may start a turn here now; `false`: the other Pi began one, so it is to wait (`say`). */
		claim: method(obj({}), bool()),
		/** Goes on here without what the other Pi does now: it drops that turn, unless it ended it already. */
		goOn: method(),
	},
});
