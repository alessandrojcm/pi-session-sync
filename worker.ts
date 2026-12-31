// On a session's worker: while its agents work, what its store saves goes to the other Pi (`outgoing.ts`).

import { join } from "node:path";
import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { WorkerBusy, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { Outgoing } from "./contract.ts";
import { Turns } from "./outgoing.ts";
import { sessionSyncPlugin } from "./plugin.ts";
import { activity } from "./store-file.ts";
import { Streams } from "./streams.ts";

export default defineFacet((host) => {
	contribute(host, sessionSyncPlugin.id("turns"), (self) => {
		const runtime = self.registry(WorkerRuntime);
		const harness = self.registry(SessionHarness);
		const outgoing = self.get(Outgoing, {});
		// The end of a turn is still to be sent once the agents are done.
		const sending = self.writable(0);
		self.contribute(WorkerBusy, sending);
		self.onLive(async (ctx) => {
			const { store, dir, session } = runtime.value;
			const file = join(dir, "store.sqlite");
			let wake = () => {};
			const stop = store.onCommitted(
				() => wake(),
				() => {},
			);
			let turns: Turns | undefined;
			let streams: Streams | undefined;
			const working = async () => {
				// Asked before each send: the token and the key may have changed in the middle of a turn.
				if (outgoing.to.value !== null) {
					streams?.use(outgoing.to.value);
				}
				return harness.value?.active.value === true || (await activity(file)).working;
			};
			try {
				while (!ctx.abortSignal?.aborted) {
					const changed = new Promise<void>((resolve) => {
						wake = resolve;
						ctx.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
					});
					const to = outgoing.to.value;
					if (to !== null && (await working())) {
						streams ??= new Streams(to);
						streams.use(to);
						turns ??= new Turns({
							store,
							streams,
							device: to.device,
							session,
							dir,
							aliveMs: to.aliveMs,
						});
						const sender = turns;
						wake = () => sender.changed();
						sending.set(1);
						try {
							await sender.send(working, ctx);
							await outgoing.ended(ctx).catch(() => {});
						} finally {
							if (!ctx.abortSignal?.aborted) {
								sending.set(0);
							}
						}
						continue;
					}
					await changed;
				}
			} finally {
				stop();
			}
		});
	});
});
