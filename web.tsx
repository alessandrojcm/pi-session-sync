// On the page: a session's composer shows what the other Pi does in it (`remote-turn.tsx`), around Pi's own composer.

import { contribute, defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { Components, componentOf } from "@earendil-works/pi-roam/v1/web";
import { SessionComposer, type SessionComposerProps } from "@earendil-works/pi-roam/v1/web/transcript";
import type { ComponentType } from "react";
import { messages } from "./messages.ts";
import { sessionSyncPlugin } from "./plugin.ts";
import { withOtherPi } from "./remote-turn.tsx";

export default defineFacet((host, self) => {
	self.contribute(Translations, messages.translations);
	contribute(host, sessionSyncPlugin.id("composer"), (own) => {
		// A replacement isn't given what it replaces, so it is read before this one takes its place.
		const components = own.registry(Components);
		const mine = own.writable<readonly ReturnType<typeof componentOf>[]>([]);
		own.contribute(Components, mine);
		own.onLive(async (ctx) => {
			const watch = await components.watch(ctx);
			const look = () => {
				const found = components.value?.get(SessionComposer.name)?.value.component as unknown;
				if (found === undefined || mine.value.length > 0) return;
				const wrapped = withOtherPi(found as ComponentType<SessionComposerProps>);
				mine.set([componentOf(SessionComposer, wrapped, { replaces: true })]);
			};
			try {
				watch.start(async () => look());
				look();
				await new Promise<void>((resolve) =>
					ctx.abortSignal?.addEventListener("abort", () => resolve(), { once: true }),
				);
			} finally {
				await watch.stop();
			}
		});
	});
});
