// What the server answers the plugin's workers and pages (`contract.ts`).

import { allow, constant, deny, forbidden } from "@earendil-works/pi-roam/v1";
import type {
	Admission,
	AdmitSelf,
	FacetHost,
	PiRoamPrincipal,
	SessionId,
	Watchable,
} from "@earendil-works/pi-roam/v1";
import { callerKey, SessionAccess } from "@earendil-works/pi-roam/v1/server";
import { OtherPi, Outgoing } from "./contract.ts";
import type { Desk } from "./waiting.ts";

export function serveOutgoing(host: FacetHost<PiRoamPrincipal>, desk: Desk): void {
	host.serve(
		Outgoing,
		(_params, _principal, { session }, self) => {
			const to = self.writable(desk.to);
			self.onLive((ctx) =>
				while_(
					ctx.abortSignal,
					desk.listen(() => to.set(desk.to)),
				),
			);
			return {
				to: self.derive([to], ([value]) => value),
				ended: async () => {
					desk.ended(session);
					return null;
				},
			};
		},
		{
			admit: (_params, principal) =>
				constant(
					principal.kind === "worker" ? allow({ session: principal.session }) : deny("a session's worker only"),
				),
		},
	);
}

export function serveOtherPi(host: FacetHost<PiRoamPrincipal>, desk: Desk): void {
	host.serve(
		OtherPi,
		({ session }, principal, { sends }, self) => {
			const now = desk.of(session);
			const [turn, waiting] = [self.writable(now.turn), self.writable([...now.waiting])];
			const show = () => {
				const { turn: does, waiting: waits } = desk.of(session);
				turn.set(does);
				waiting.set([...waits]);
			};
			self.onLive((ctx) => {
				const stop = desk.listen((changed) => changed === session && show());
				// What changed between the first look and now.
				show();
				return while_(ctx.abortSignal, stop);
			});
			const person = () => {
				if (principal.kind !== "person" || !sends) {
					throw forbidden("session-sync: this session is read only for you");
				}
				return principal;
			};
			return {
				turn: self.derive([turn], ([value]) => value),
				waiting: self.derive([waiting], ([value]) => value),
				say: async ({ id, text }) => {
					const { person: who, name } = person();
					await desk.say(id, { session, text, person: who, name, at: Date.now() });
					return null;
				},
				takeBack: async ({ id }) => {
					person();
					await desk.drop(session, id);
					return null;
				},
				claim: async () => {
					person();
					return desk.claim(session);
				},
				goOn: async () => {
					person();
					desk.goOn(session);
					return null;
				},
			};
		},
		{ admit: letIn },
	);
}

/** Who reads the session sees this, and who may write in it may write here: its agent thing's own answer. */
function letIn(
	{ session }: { readonly session: SessionId },
	principal: PiRoamPrincipal,
	self: AdmitSelf,
): Watchable<Admission<{ sends: boolean }>> {
	if (principal.kind === "server") {
		return constant(allow({ sends: false }));
	}
	if (principal.kind !== "person") {
		return constant(deny("session-sync: people only"));
	}
	const { answer } = self.get(SessionAccess, { session, callerKey: callerKey(principal) });
	return self.derive([answer], ([given]) =>
		given === null ? deny("session-sync: no access to this session") : allow({ sends: given.ticks.includes("send") }),
	);
}

/** Until `signal` aborts, then `stop`. */
async function while_(signal: AbortSignal | undefined, stop: () => void): Promise<void> {
	await new Promise<void>((resolve) => {
		if (signal?.aborted) {
			resolve();
		}
		signal?.addEventListener("abort", () => resolve(), { once: true });
	});
	stop();
}
