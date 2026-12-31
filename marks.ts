// A session's working mark in the lists (the sidebar) while the other Pi works in it. The mark is what Pi's own sessions
// plugin says of a session when its agent here starts or ends; between those, this says it for the other Pi's.

import { BACKGROUND_CONTEXT, reportError } from "@earendil-works/pi-roam/v1";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import { setRowFacts, Things } from "@earendil-works/pi-roam/v1/server";
import type { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import type { SessionSummary } from "@earendil-works/pi-roam/v1/sessions";

export class Marks {
	readonly #runtime: ServerRuntime;
	/** One at a time, so an older word never overwrites a newer one. */
	#last: Promise<void> = Promise.resolve();
	#failed = false;

	constructor(runtime: ServerRuntime) {
		this.#runtime = runtime;
	}

	/** Shows `session` as working while the other Pi works in it (`there`), else as it is here. */
	set(session: string, there: boolean): Promise<void> {
		this.#last = this.#last.then(async () => {
			try {
				await this.#set(session as SessionId, there);
				this.#failed = false;
			} catch (error) {
				if (!this.#failed) {
					reportError("session-sync: a session's mark can't be set", error, BACKGROUND_CONTEXT);
				}
				this.#failed = true;
			}
		});
		return this.#last;
	}

	#set(row: SessionId, there: boolean): Promise<void> {
		return this.#runtime.host.root(async (root) => {
			const things = await root.get(Things, {});
			const [facts] = await things.factsOf({ rows: [row] }, root);
			const summary = facts?.summary as SessionSummary | null | undefined;
			// Archived or gone; or nothing was said of it yet.
			if (facts === undefined || !summary) {
				return;
			}
			const here = summary.run === "failed" ? "failed" : summary.busy > 0 ? "working" : "none";
			const attention = there ? "working" : here;
			if (attention !== facts.attention) {
				await setRowFacts(things, SessionWorkspace, { row, touchedAt: facts.touchedAt, attention, summary }, root);
			}
		}, BACKGROUND_CONTEXT);
	}
}
