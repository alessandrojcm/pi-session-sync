// What the plugin's own facets say to each other: a session's worker to the server (where its turns go), and a page to
// the server (what the other Pi does in a session, and what waits until it is done). No other plugin's business.

import { arr, bool, method, nul, obj, Server, SessionId, type Static, str, union } from "@earendil-works/pi-roam/v1";
import { sessionSyncPlugin } from "./plugin.ts";
import { Turn } from "./turn.ts";

/** Where a worker sends its session's turns: this Pi's name and the stream service; `null` while sync isn't set up. */
export const Outgoing = sessionSyncPlugin.remote("outgoing", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({ session: SessionId }),
	state: { to: union([obj({ device: str(), url: str(), token: str(), key: str() }), nul()]) },
	methods: {
		/** A turn ended and all of it was sent: its session is ready to be published. */
		ended: method(),
	},
});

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
		/** Goes on here without what the other Pi does now: both versions stay. */
		goOn: method(),
	},
});
