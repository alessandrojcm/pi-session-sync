// On the page: a session's composer shows what the other Pi does in it (`remote-turn.tsx`), around Pi's own composer.

import { contribute, defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { Components, componentOf } from "@earendil-works/pi-roam/v1/web";
import {
	Composer,
	type ComposerProps,
	SessionComposer,
	type SessionComposerProps,
} from "@earendil-works/pi-roam/v1/web/transcript";
import type { ComponentType } from "react";
import { messages } from "./messages.ts";
import { sessionSyncPlugin } from "./plugin.ts";
import { askingFirst, withOtherPi } from "./remote-turn.tsx";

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
				const of = <P,>(token: { readonly name: string } & ((props: P) => unknown)) =>
					components.value?.get(token.name)?.value.component as unknown as ComponentType<P> | undefined;
				const [session, field] = [of(SessionComposer), of(Composer)];
				if (session === undefined || field === undefined || mine.value.length > 0) return;
				mine.set([
					componentOf(SessionComposer, withOtherPi(session as ComponentType<SessionComposerProps>), {
						replaces: true,
					}),
					componentOf(Composer, askingFirst(field as ComponentType<ComposerProps>), { replaces: true }),
				]);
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
