// The sync itself: every few seconds, each live session is compared with what the other Pi published, and published,
// pulled or split (`versions.ts` decides). One pass at a time; a session that fails is reported and tried again at the
// next pass, the others going on.
//
// A session is only touched while no agent works in it. A pull stops its worker, looks once more for news that came
// meanwhile, puts the other Pi's copy in place and lets the worker start again. Nothing here deletes a session: one
// deleted on one Pi is archived on the other (`states.ts`).

import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	BACKGROUND_CONTEXT,
	contribute,
	defineFacet,
	epochNow,
	idOf,
	PI_WORKSPACE,
	reportError,
	SelectionList,
	sessionOf,
	sleep,
	ThingsList,
	until,
	Workspace,
	withAbortSignal,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import type { Context, Ctx, PiRoamPrincipal, Reference, SessionId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { makeWorkspace, ServerRuntime, serveSelections, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentKind, SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { Carried } from "./carried.ts";
import type { Plan } from "./carried.ts";
import { Claims } from "./claims.ts";
import { textOf, whole } from "./extras.ts";
import type { Extras } from "./extras.ts";
import { Incoming } from "./incoming.ts";
import { KINDS, PLACE_KINDS } from "./kinds.ts";
import type { SyncedKind } from "./kinds.ts";
import { JsonFile, Links } from "./links.ts";
import { Made } from "./made.ts";
import { GLOBAL, Places } from "./places.ts";
import type { PlaceLink } from "./places.ts";
import { sessionSyncPlugin } from "./plugin.ts";
import { Projects } from "./projects.ts";
import type { ProjectLink } from "./projects.ts";
import { serveOtherPi, serveOutgoing } from "./served.ts";
import { settingsIn } from "./settings.ts";
import type { Settings } from "./settings.ts";
import { Shared } from "./shared.ts";
import { Marks } from "./marks.ts";
import { ALIVE_MS } from "./slots.ts";
import { States } from "./states.ts";
import type { Known, PublishedStates, State } from "./states.ts";
import { activity, bring, entryOf, replace, sentOf, snapshot, swap } from "./store-file.ts";
import { StreamError, Streams } from "./streams.ts";
import { Texts } from "./texts.ts";
import { decide, lineage } from "./versions.ts";
import type { Head, Link, Place, SyncedModel } from "./versions.ts";
import { Desk } from "./waiting.ts";
import type { Kept } from "./waiting.ts";

/** Every live session: archived ones are left alone. */
const LiveSessions = sessionSyncPlugin.selection("live-sessions", {
	kinds: [SessionWorkspace],
	depth: "everything",
	sort: [],
});

/** Every live project. */
const LiveProjects = sessionSyncPlugin.selection("live-projects", { kinds: [Project], depth: "everything", sort: [] });

/** Between two passes, and after one that found the service out of reach. */
const EVERY_MS = 10_000;
const AWAY_MS = 5000;

/** Between two looks for the settings, while there are none. */
const LOOK_MS = 1000;

/** Every how many passes the texts no link names any more are dropped. */
const TIDY_PASSES = 1000;

export default defineFacet((host) => {
	const desk = new Desk();
	serveSelections(host, [LiveSessions, LiveProjects]);
	serveOutgoing(host, desk);
	serveOtherPi(host, desk);
	contribute(host, sessionSyncPlugin.id("sync"), (self) => {
		const runtime = self.registry(ServerRuntime);
		self.onLive(async (ctx) => {
			// Not set up on this Pi: nothing to do until its file is there.
			const settings = await settingsOnce(runtime.value.home, ctx);
			if (settings === undefined) {
				return;
			}
			const sync = new Sync(runtime.value, settings, desk);
			await sync.open();
			void sync.incoming.run(ctx).catch((error: unknown) => {
				if (!ctx.abortSignal?.aborted) {
					reportError("session-sync: the other Pi's turns can't be followed", error, ctx);
				}
			});
			let away = false;
			while (!ctx.abortSignal?.aborted) {
				try {
					await sync.pass(ctx);
					away = false;
				} catch (error) {
					if (ctx.abortSignal?.aborted) {
						return;
					}
					// Not let in: the token was changed, and the key maybe with it.
					if (error instanceof StreamError && error.status === 401 && (await sync.renew())) {
						continue;
					}
					// Said once: a laptop offline all night is no news.
					if (!away) {
						reportError("session-sync: the stream service is out of reach; trying again", error, ctx);
					}
					away = true;
				}
				if (away) {
					await sleep(AWAY_MS, ctx);
				} else {
					await sync.rest(settings.everyMs ?? EVERY_MS, ctx);
				}
			}
		});
	});
});

/** The settings, once there are any: the file may come later, and so may the program that has the secrets. */
async function settingsOnce(home: string, ctx: Context): Promise<Settings | undefined> {
	let failed = false;
	while (!ctx.abortSignal?.aborted) {
		try {
			const found = await settingsIn(home);
			if (found !== undefined) {
				return found;
			}
			await sleep(LOOK_MS, ctx);
		} catch (error) {
			if (!failed) {
				reportError("session-sync: the settings can't be read; trying again", error, ctx);
			}
			failed = true;
			await sleep(AWAY_MS, ctx);
		}
	}
	return undefined;
}

type Live = { readonly session: SessionId; readonly title: string; readonly parent: WorkspaceId };

class Sync {
	readonly #runtime: ServerRuntime;
	readonly #settings: Settings;
	readonly #shared: Shared;
	readonly #links: Links;
	readonly #projects: Projects;
	readonly #carried: Carried;
	readonly #texts: Texts;
	readonly #places: Places;
	readonly #states: States;
	/** What each session held beside its transcript at the last pass: news once it stood still for one. */
	readonly #held = new Map<string, string>();
	#passes = 0;
	#release: string | undefined;
	/** The entry each session had at the last pass: a session is published once it stood still for one. */
	readonly #seen = new Map<string, number>();
	/** What was last reported of a session, so a failure that stays is said once. */
	readonly #reported = new Map<string, string>();

	/** Sessions whose turn just ended here: published at once. */
	readonly #ended = new Set<string>();
	readonly #desk: Desk;
	/** Sessions this Pi holds until their turn's news is published. */
	readonly #holding = new Set<string>();
	/** By name, the other Pi's turn this one went on without, still to be told. */
	readonly #leaving = new Map<string, string>();
	readonly #claims: Claims;
	readonly #marks: Marks;
	readonly #streams: Streams;
	#token: string;
	/** The other Pi's turns. */
	readonly incoming: Incoming;
	#wake: () => void = () => {};
	#woken = false;

	constructor(runtime: ServerRuntime, settings: Settings, desk: Desk) {
		this.#desk = desk;
		this.#marks = new Marks(runtime);
		this.#runtime = runtime;
		this.#settings = settings;
		const streams = new Streams(settings.streams);
		this.#streams = streams;
		this.#token = settings.streams.token;
		this.#shared = new Shared(streams);
		this.#claims = new Claims(streams, settings.device);
		this.#links = new Links(join(runtime.dataDir, "session-sync.json"));
		const projects = new JsonFile<ProjectLink>(join(runtime.dataDir, "session-sync-projects.json"));
		this.#projects = new Projects(runtime, settings, projects);
		this.#texts = new Texts(join(runtime.dataDir, "session-sync-texts"));
		const made = (kinds: ReadonlyArray<SyncedKind>) => new Made(runtime, settings, this.#texts, kinds);
		this.incoming = new Incoming({
			streams,
			peer: settings.peer,
			aliveMs: settings.aliveMs ?? ALIVE_MS,
			folder: join(runtime.dataDir, "session-sync-turns"),
			here: (theirs) => this.#hereOf(theirs),
			changed: (session, turn) => {
				desk.turn(session, turn);
				void this.#marks.set(session, turn !== null && turn.state !== "offline");
			},
			ended: () => this.wake(),
		});
		const file = <T>(name: string) => new JsonFile<T>(join(runtime.dataDir, name));
		this.#places = new Places(settings, made(PLACE_KINDS), this.#texts, file<PlaceLink>("session-sync-places.json"));
		this.#states = new States(runtime, file<State>("session-sync-states.json"));
		this.#carried = new Carried(runtime, this.#projects, made(Object.keys(KINDS) as Array<SyncedKind>), {
			agent: async (session, root) => (await agentOf(session, root)).agent,
			shared: (model, context) => this.#sharedModel(model, context),
			local: (model, context) => this.#localModel(model, context),
		});
	}

	/** Ready to follow the other Pi, and to be asked by pages. */
	async open(): Promise<void> {
		await this.#links.load();
		// Left as they were when this Pi stopped, or the plugin was loaded anew.
		for (const [, { session }] of this.#links.entries()) {
			void this.#marks.set(session, false);
		}
		await this.#desk.open(new JsonFile<Kept>(join(this.#runtime.dataDir, "session-sync-waiting.json")), {
			device: this.#settings.device,
			...this.#settings.streams,
			aliveMs: this.#settings.aliveMs ?? ALIVE_MS,
		});
		this.#desk.wake = () => this.wake();
		this.#desk.goOn = (session) => this.#goOn(session);
		this.#desk.claim = (session) => this.#claim(session);
		this.#desk.ended = (session) => {
			this.#ended.add(session);
			this.#holding.add(session);
			this.wake();
		};
	}

	/** Reads the token and the key again; whether there is another token. */
	async renew(): Promise<boolean> {
		const found = await settingsIn(this.#runtime.home).catch(() => undefined);
		if (found === undefined || found.streams.token === this.#token) {
			return false;
		}
		this.#token = found.streams.token;
		this.#streams.use(found.streams);
		this.#desk.use(found.streams);
		return true;
	}

	/** Lets the next pass begin now. */
	wake(): void {
		this.#woken = true;
		this.#wake();
	}

	/** This Pi's session for `theirs` of the other Pi. */
	#hereOf(theirs: string) {
		const name = Object.entries(this.#shared.sessions(this.#settings.peer)).find(([, id]) => id === theirs)?.[0];
		const link = name === undefined ? undefined : this.#links.get(name);
		if (link === undefined) {
			return undefined;
		}
		return { session: link.session, file: this.#file(link.session as SessionId) };
	}

	#nameOf(session: string): string | undefined {
		return this.#links.find((link) => link.session === session);
	}

	/** Whether a turn may start here in `session` now: the other Pi has none, and this one has all it said. */
	async #claim(session: string): Promise<boolean> {
		if (this.incoming.busy(session)) {
			return false;
		}
		const name = this.#nameOf(session);
		// Nothing the other Pi has yet; or a turn of this Pi's own goes on, which the message joins.
		if (name === undefined || this.#links.get(name)!.head === null) {
			return true;
		}
		if ((await activity(this.#file(session as SessionId))).working) {
			return true;
		}
		if (!(await this.#claims.claim(name))) {
			return false;
		}
		// The other one's last turn may have been published a moment ago: it comes here first.
		await this.#shared.refresh([this.#settings.peer], timeLimit(3000)).catch(() => {});
		const [mine, theirs] = [this.#links.get(name)?.head, this.#shared.head(this.#settings.peer, name)];
		if (theirs === null || !mine || lineage(mine).includes(theirs.version)) {
			return !this.incoming.busy(session);
		}
		this.wake();
		return false;
	}

	/** Goes on here without the other Pi's turn, and leaves word of it. */
	#goOn(session: string): void {
		const turn = this.incoming.dismiss(session);
		const name = this.#nameOf(session);
		if (turn !== undefined && name !== undefined) {
			this.#leaving.set(name, turn);
		}
		this.wake();
	}

	/** Tells which turns this Pi went on without, and drops this Pi's own that the other one went on without. */
	async #leave(context: Context): Promise<void> {
		const { device, peer } = this.#settings;
		for (const [name, turn] of this.#leaving) {
			await this.#shared.leave(device, name, turn, context);
			this.#leaving.delete(name);
		}
		for (const [name, turn] of Object.entries(this.#shared.left(peer))) {
			const link = this.#links.get(name);
			if (link === undefined || link.head === null) {
				continue;
			}
			const session = link.session as SessionId;
			const sent = await sentOf(this.#file(session));
			// Ended before that was heard: its answer is work of its own, and both versions stay.
			if (sent?.turn !== turn || sent.over) {
				continue;
			}
			await this.#guard(session, context, () => this.#drop(name, link, link.head!, context));
		}
	}

	/** Puts a session back to what both Pis last had, the turn it is in stopped and gone. */
	async #drop(name: string, link: Link, head: Head, context: Context): Promise<void> {
		const session = link.session as SessionId;
		const theirs = this.#shared.head(this.#settings.peer, name);
		// What the other Pi made of it since, where its first word on it is there already.
		const next = theirs !== null && lineage(theirs).slice(1).includes(head.version) ? theirs : head;
		const body = await this.#shared.snapshot(name, next, context);
		const runner = await this.#runtime.runner(context);
		if (runner === undefined) {
			return;
		}
		await runner.stop(session);
		try {
			await replace(this.#file(session), body, next.entry);
			// Behind its link by one version at most, which the pull below brings with all that belongs to it.
			await this.#links.set(name, { ...link, entry: next.entry });
		} finally {
			runner.retry(session);
		}
	}

	/** Says what waited here for the other Pi's turn, where that turn is over and its news arrived. */
	async #say(context: Context): Promise<void> {
		for (const [session, messages] of this.#desk.waiting()) {
			if (!(await this.#claim(session))) {
				// Asked again soon: a claim of the other Pi's that no turn came of lapses without a word.
				setTimeout(() => this.wake(), 1000).unref();
				continue;
			}
			for (const [id, { text, person, name }] of messages) {
				await this.#runtime.host.root(async (root) => {
					const control = await root.get(SessionControl, { session: session as SessionId });
					const author = { kind: "person", person, name } as const;
					await control.send({ text, author, requestId: `session-sync:${id}`, whenBusy: "followUp" }, root);
				}, context);
				await this.#desk.drop(session, id);
			}
		}
	}

	/** Until the next pass: `ms` at most, less when the other Pi published something. */
	async rest(ms: number, context: Context): Promise<void> {
		const over = new AbortController();
		const signal = context.abortSignal ?? null;
		const ends = signal === null ? over.signal : AbortSignal.any([signal, over.signal]);
		const news = (async () => {
			// An answer without news only means that the service let go of the request.
			let came = false;
			while (!ends.aborted && !came) {
				came = await this.#shared.news(this.#settings.peer, ends);
			}
		})().catch(() => aborted(ends));
		try {
			const woken = new Promise<void>((resolve) => {
				this.#wake = resolve;
				if (this.#woken) {
					resolve();
				}
			});
			await Promise.race([sleep(ms, context), news, woken]);
		} finally {
			over.abort();
		}
	}

	async pass(context: Context): Promise<void> {
		const { device, peer } = this.#settings;
		const shared = this.#shared;
		this.#woken = false;
		await shared.refresh([device, peer], context);
		this.#release ??= await releaseOf(this.#runtime.worker.entry);
		await this.#links.load();
		if (this.#passes++ % TIDY_PASSES === 0) {
			await this.#texts.keep(new Set([...textsOf(this.#links.all()), ...(await this.#places.texts())]));
		}
		await this.#leave(context);
		// Who is still there first: what comes back is looked at below as any other.
		await this.#guard("states", context, () => this.#follow(shared, context));
		const theirs = new Set(shared.names(peer));
		// Projects first: a session finds its own there.
		await this.#guard("projects", context, async () => {
			const rows = await this.#rows(LiveProjects.name, context);
			await this.#projects.pass(
				shared,
				rows.map(({ workspace, title }) => ({ workspace, title })),
				context,
			);
		});
		const places = new Map([[GLOBAL, await this.#pi(context)], ...this.#projects.places()]);
		await this.#guard("places", context, () =>
			this.#places.pass(shared, places, (key, step) => this.#guard(key, context, step), context),
		);
		const rows = await this.#rows(LiveSessions.name, context);
		const live = rows.map(({ workspace, title, parent }) => ({ session: sessionOf(workspace), title, parent }));
		for (const { session, title, parent } of live) {
			await this.#guard(session, context, async () => {
				const name = this.#links.find((link) => link.session === session) ?? (await this.#links.add(session));
				const head = theirs.has(name) ? shared.head(peer, name) : null;
				await this.#one(shared, name, { session, title, parent }, head, context);
			});
		}
		const sessions = Object.fromEntries([...this.#links.entries()].map(([name, { session }]) => [name, session]));
		await shared.publishSessions(device, sessions, context);
		for (const name of theirs) {
			// Known: live here (done above), or archived or deleted here (`states.ts` brings it back).
			if (this.#links.get(name) !== undefined) {
				continue;
			}
			await this.#guard(name, context, async () => {
				const head = shared.head(peer, name);
				// Named by both and shared by neither yet, or a copy of ours the other Pi took under its own shared.
				if (head !== null && this.#readable(head)) {
					await this.#adopt(shared, name, head, context);
				}
			});
		}
		for (const session of this.#holding) {
			const name = this.#nameOf(session);
			const { entry, working } = await activity(this.#file(session as SessionId));
			if (working || name === undefined || entry > this.#links.get(name)!.entry) {
				continue;
			}
			this.#holding.delete(session);
			await this.#claims.release(name);
		}
		await this.incoming.refresh();
		await this.#guard("waiting messages", context, () => this.#say(context));
	}

	/** Archives here what is gone on the other Pi, brings back what lives there again, and says the same of this one's. */
	async #follow(shared: Shared, context: Context): Promise<void> {
		const { device, peer } = this.#settings;
		await this.#states.load();
		const theirs = shared.states(peer);
		const sessions = [...this.#links.entries()].map(([name, { session }]): Known => ({
			key: `session:${name}`,
			workspace: session as WorkspaceId,
			retire: () => this.#retire(shared, name, context),
			forget: () => this.#links.drop(name),
		}));
		const projects = (await this.#projects.known()).map(([key, workspace]): Known => ({
			key: `project:${key}`,
			workspace,
			retire: () => this.#retireProject(workspace, theirs, context),
			forget: () => this.#projects.forget(key),
		}));
		// A project comes back before the sessions in it, and goes after them.
		const back = projects.filter(({ key }) => theirs[key]?.alive === true);
		const guard = (key: string, step: () => Promise<void>) => this.#guard(key, context, step);
		await this.#states.pass(back, theirs, guard, context);
		await this.#states.pass(sessions, theirs, guard, context);
		await this.#states.pass(
			projects.filter((project) => !back.includes(project)),
			theirs,
			guard,
			context,
		);
		const mine = this.#states.all();
		await shared.publishStates(device, mine, context);
		// Gone on both, and deleted on one: its transcript leaves the folder too.
		for (const [name, link] of Array.from(this.#links.entries())) {
			const [here, there] = [mine[`session:${name}`], theirs[`session:${name}`]];
			if (link.cleared || here?.alive !== false || there?.alive !== false) {
				continue;
			}
			if (here.deleted === undefined && there.deleted === undefined) {
				continue;
			}
			await shared.forget(device, name, context);
			await this.#links.set(name, { ...link, cleared: true });
		}
	}

	/** Archives a session gone on the other Pi, unless it went on here. */
	async #retire(shared: Shared, name: string, context: Context): Promise<"done" | "went on" | "wait"> {
		const link = this.#links.get(name)!;
		const session = link.session as SessionId;
		const now = await activity(this.#file(session));
		if (now.working || link.doing !== undefined) {
			return "wait";
		}
		const { device, peer } = this.#settings;
		const theirs = shared.head(peer, name);
		const news = now.entry > link.entry;
		const step = decide({ mine: link.head, news, theirs, device, peer });
		// The other Pi's last words come here first.
		if (step === "pull") {
			return "wait";
		}
		if (link.head === null || step !== "nothing" || theirs?.version !== link.head.version) {
			return "went on";
		}
		const row = (await this.#rows(LiveSessions.name, context)).find(
			({ workspace }) => sessionOf(workspace) === session,
		);
		if (row === undefined) {
			return "wait";
		}
		if (!(await this.#states.archive(row.workspace, true, context, row.parent))) {
			return "wait";
		}
		// A message that came in between the look and the archive is no goodbye.
		const after = await activity(this.#file(session));
		if (!after.working && after.entry === now.entry) {
			return "done";
		}
		await this.#states.archive(row.workspace, false, context);
		return "went on";
	}

	/** Archives a project gone on the other Pi, once no session in it lives on. */
	async #retireProject(
		workspace: WorkspaceId,
		theirs: PublishedStates,
		context: Context,
	): Promise<"done" | "went on" | "wait"> {
		const inside = (await this.#rows(LiveSessions.name, context)).filter(({ parent }) => parent === workspace);
		if (inside.length > 0) {
			const known = new Map([...this.#links.entries()].map(([name, { session }]) => [session, name]));
			// One gone on the other Pi too is still to be archived; any other lives on, and keeps its project.
			const stays = inside.some((row) => {
				const key = `session:${known.get(sessionOf(row.workspace))}`;
				const said = theirs[key];
				return said === undefined || said.alive || said.at <= (this.#states.get(key)?.at ?? 0);
			});
			return stays ? "went on" : "wait";
		}
		const row = (await this.#rows(LiveProjects.name, context)).find((project) => project.workspace === workspace);
		if (row === undefined) {
			return "wait";
		}
		return (await this.#states.archive(workspace, true, context, row.parent)) ? "done" : "wait";
	}

	/** One session this Pi has, against what the other Pi published of it. */
	async #one(shared: Shared, name: string, live: Live, theirs: Head | null, context: Context): Promise<void> {
		let link = await this.#settled(shared, name, context);
		if (link.head !== null && theirs?.version === link.head.version) {
			link = { ...link, ...agreedOn(link.head) };
			await this.#links.set(name, link);
		}
		const now = await activity(this.#file(live.session));
		const still = this.#seen.get(live.session) === now.entry || this.#ended.has(live.session);
		this.#seen.set(live.session, now.entry);
		if (now.working) {
			return;
		}
		this.#ended.delete(live.session);
		const news = now.entry > link.entry;
		const { device, peer } = this.#settings;
		const step = decide({ mine: link.head, news, theirs, device, peer });
		switch (step) {
			case "nothing": {
				await this.#tellAgain(shared, name, live, link, context);
				// A new title, project, thread's state or context alone: the other Pi, having these entries, takes no copy.
				if (link.head === null) {
					return;
				}
				const moved = this.#projectOf(live, link) !== (link.head.project ?? null);
				const known = whole(link.head.extras);
				const held = textOf(await this.#carried.read(live.session, known, context));
				// Someone may be typing in a document or using a widget: each version takes a copy of the whole session.
				const changed = held !== textOf(known) && this.#held.get(live.session) === held;
				this.#held.set(live.session, held);
				if (link.head.title !== live.title || moved || changed || link.cleared) {
					await this.#publish(shared, name, live, link, context);
				} else {
					await this.#settle(name, live, link, link.head, context);
				}
				return;
			}
			case "publish":
				// An empty session is no news, and one still moving is published once it stands still.
				if (now.entry > 0 && still) {
					await this.#publish(shared, name, live, link, context);
				}
				return;
			case "pull":
				if (this.#readable(theirs!)) {
					await this.#pull(shared, name, live, link, theirs!, context);
				}
				return;
			case "split": {
				if (!this.#readable(theirs!)) {
					return;
				}
				// This Pi's version goes on under a name of its own; the next look at the old name brings the other's.
				await this.#links.rename(name);
				await this.#retitle(live.session, `${live.title} (${device})`, context);
				await this.#adopt(shared, name, theirs!, context);
				return;
			}
		}
	}

	/** Publishes what both have again where the service has it no more, or a service that is new never had it. */
	async #tellAgain(shared: Shared, name: string, live: Live, link: Link, context: Context): Promise<void> {
		const { device } = this.#settings;
		if (link.head === null || link.cleared || shared.head(device, name)?.version === link.head.version) {
			return;
		}
		if (link.head.by !== device) {
			return shared.publish(device, name, link.head, undefined, this.#texts, context);
		}
		const { body, activity: at } = await snapshot(
			this.#file(live.session),
			join(this.#runtime.stateDir, "session-sync"),
		);
		if (at.working || at.entry !== link.entry) {
			return;
		}
		await shared.publish(device, name, link.head, body, this.#texts, context);
	}

	/** The key of the project `live` is in: as last shared, unless someone here moved it since. */
	#projectOf(live: Live, link: Link): string | null {
		if (link.head !== null && link.parent === live.parent) {
			return link.head.project ?? null;
		}
		return this.#projects.keyOf(live.parent);
	}

	/**
	 * Puts a session where `head` says: in its project, its agent at its place. What this Pi can't reach yet (a Sprite
	 * before its account is connected) waits, and is no move: nothing of it is told to the other Pi.
	 */
	async #settle(name: string, live: Live, link: Link, head: Head, context: Context): Promise<void> {
		let parent = live.parent;
		const wanted = head.project ?? null;
		if (wanted !== this.#projects.keyOf(live.parent)) {
			const to = wanted === null ? await this.#pi(context) : this.#projects.workspaceOf(wanted);
			if (to !== undefined && to !== live.parent) {
				await this.#runtime.host.root(async (root) => {
					const from = withTicks(await root.get(Workspace, { workspace: live.parent }), "move");
					await from?.moveWorkspace({ workspace: live.session as string as WorkspaceId, to }, root);
				}, context);
				parent = to;
			}
		}
		const located = link.located === true || (await this.#locate(live.session, head, context));
		await this.#links.set(name, { ...link, parent, located });
	}

	/** Moves the session's agent to `head`'s place; `false` while that can't be reached here. */
	async #locate(session: SessionId, { place }: Head, context: Context): Promise<boolean> {
		if (place === undefined || place === null) {
			return true;
		}
		const location = await this.#projects.locationOf(place, context);
		if (location === undefined) {
			return false;
		}
		await this.#runtime.host.root(async (root) => {
			const { agent, main } = await agentOf(session, root);
			const now = agent.location.value;
			if (now?.machine === location.machine && now.folder === location.folder) {
				return;
			}
			await withTicks(agent, "configure")?.moveLocation({ conversation: main, location }, root);
		}, context);
		return true;
	}

	/** Where the session's agent works, for the other Pi: a Sprite, or a folder of a project both have. */
	async #placeOf(session: SessionId, project: string | null, context: Context): Promise<Place | null> {
		const location = await this.#runtime.host.root(
			async (root) => (await agentOf(session, root)).agent.location.value,
			context,
		);
		if (location === null) {
			return null;
		}
		const place = await this.#projects.placeOf(location, context);
		return place?.kind === "device" && project === null ? null : place;
	}

	#pi(context: Context): Promise<WorkspaceId> {
		return this.#runtime.host.root(async (root) => (await root.get(Things, {})).pi({}, root), context);
	}

	/** The link of `name`, what was under way when this Pi last stopped finished or forgotten. */
	async #settled(shared: Shared, name: string, context: Context): Promise<Link> {
		const link = this.#links.get(name)!;
		const { doing, ...before } = link;
		if (doing === undefined) {
			return link;
		}
		if (doing.kind === "publish") {
			// Published or not, it is this version now: `#tellAgain` publishes it where it isn't there.
			await this.#links.set(name, { ...before, head: doing.head, entry: doing.entry });
		} else {
			// In place if the other's newest entry is in the store, also when something was said here since.
			const { head, last } = doing;
			const here = last !== undefined && (await entryOf(this.#file(link.session as SessionId), head.entry)) === last;
			if (here) {
				const plan = await this.#merging(shared, name, link.session as SessionId, before, doing.head, context);
				await this.#carried.register(plan, context);
				await this.#carried.place(plan, context);
				await this.#acknowledge(shared, name, before, doing.head, context);
				await this.#chooseModel(link.session as SessionId, doing.head.model, context);
			} else {
				await this.#links.set(name, before);
			}
		}
		return this.#links.get(name)!;
	}

	async #publish(shared: Shared, name: string, live: Live, link: Link, context: Context): Promise<void> {
		const { device } = this.#settings;
		const renamedOnly = link.head !== null && (await activity(this.#file(live.session))).entry === link.entry;
		const taken = await snapshot(this.#file(live.session), join(this.#runtime.stateDir, "session-sync"));
		// Work began between the look and the copy: the next pass takes it whole.
		if (taken.activity.working) {
			return;
		}
		const project = this.#projectOf(live, link);
		const version = randomBytes(12).toString("hex");
		const head: Head = {
			version,
			before: lineage(link.head),
			by: device,
			// The other Pi counts its news from the entry it has: a new name leaves it.
			entry: renamedOnly ? link.head.entry : taken.activity.entry,
			title: live.title,
			model: await this.#modelOf(live.session, context),
			project,
			place: await this.#placeOf(live.session, project, context),
			content: renamedOnly ? (link.head.content ?? link.head.version) : version,
			extras: await this.#carried.read(live.session, whole(link.head?.extras), context),
			release: this.#release!,
			at: epochNow(),
		};
		const { session } = live;
		await this.#links.set(name, { ...link, doing: { kind: "publish", head, entry: taken.activity.entry } });
		await shared.publish(device, name, head, taken.body, this.#texts, context);
		const { agreed, agreedAs } = link;
		await this.#links.set(name, {
			session,
			head,
			entry: taken.activity.entry,
			parent: live.parent,
			located: true,
			...(agreed === undefined ? {} : { agreed }),
			...(agreedAs === undefined ? {} : { agreedAs }),
		});
	}

	async #pull(shared: Shared, name: string, live: Live, link: Link, head: Head, context: Context): Promise<void> {
		const file = this.#file(live.session);
		const plan = await this.#merging(shared, name, live.session, link, head, context);
		if (link.head === null || head.entry !== link.head.entry) {
			// Its turn was followed as it happened: all of it is here.
			const body =
				(await this.incoming.body(live.session, head.entry)) ?? (await shared.snapshot(name, head, context));
			const model = await this.#localModel(head.model, context);
			const runner = await this.#runtime.runner(context);
			if (runner === undefined) {
				return;
			}
			await runner.stop(live.session);
			try {
				// Someone wrote here while the copy travelled: theirs is no longer simply newer. The next pass decides anew.
				const now = await activity(file);
				if (now.working || now.entry > link.entry) {
					return;
				}
				const last = await bring(file, body, head.entry);
				await this.#links.set(name, { ...link, doing: pulling(head, last) });
				await swap(file);
				// Before its worker runs again: it ends the work of a thread nobody registered here, and a message sent
				// at once goes to the model.
				await this.#carried.register(plan, context);
				await this.#setModel(live.session, model, context);
			} finally {
				runner.retry(live.session);
			}
		} else {
			await this.#carried.register(plan, context);
		}
		await this.#carried.place(plan, context);
		// A name or a place given here since both last had one stays, and is news at the next pass, unless the other Pi
		// gave one too.
		const last = link.head;
		const base = last !== null && head.before.includes(last.version) ? agreedOn(last).agreedAs : link.agreedAs;
		if (head.title !== live.title && head.title !== base?.title) {
			await this.#retitle(live.session, head.title, context);
		}
		const project = head.project ?? null;
		const stays = base !== undefined && project === base.project && this.#projectOf(live, link) !== project;
		const { parent: _parent, ...others } = link;
		await this.#acknowledge(shared, name, stays ? others : { ...link, parent: live.parent }, head, context);
	}

	/** Makes a session here for one the other Pi has. */
	async #adopt(shared: Shared, name: string, head: Head, context: Context): Promise<void> {
		// Everything that may fail for a while comes before the session is made.
		const body = await shared.snapshot(name, head, context);
		const runner = await this.#runtime.runner(context);
		if (runner === undefined) {
			return;
		}
		const model = await this.#localModel(head.model, context);
		const parent = (head.project ? this.#projects.workspaceOf(head.project) : undefined) ?? (await this.#pi(context));
		const session = await this.#runtime.host.root(async (root) => {
			const things = await root.get(Things, {});
			const made = await makeWorkspace(
				things,
				SessionWorkspace,
				{
					workspace: parent,
					name: head.title,
					// Private: it holds what was said on the other Pi, where others may not have been let in.
					input: { shared: false, ...(model === undefined ? {} : { model }) },
					by: { kind: "person", person: await things.owner({}, root) },
				},
				root,
			);
			return sessionOf(made.workspace);
		}, context);
		// Linked before its history arrives: cut off here, the next pass pulls it into this session, not a second one.
		await this.#links.set(name, { session, head: null, entry: 0, parent, doing: { kind: "pull", head } });
		const plan = await this.#merging(shared, name, session, { session, head: null, entry: 0 }, head, context);
		await runner.stop(session);
		try {
			const last = await bring(this.#file(session), body, head.entry);
			await this.#links.set(name, { session, head: null, entry: 0, parent, doing: pulling(head, last) });
			await swap(this.#file(session));
			await this.#carried.register(plan, context);
			await this.#setModel(session, model, context);
		} finally {
			runner.retry(session);
		}
		await this.#carried.place(plan, context);
		await this.#acknowledge(shared, name, { session, head: null, entry: 0, parent }, head, context);
	}

	/** What merges the extras `head` brings into what this Pi has; nothing from an older plugin. */
	async #merging(
		shared: Shared,
		name: string,
		session: SessionId,
		link: Link,
		head: Head,
		context: Context,
	): Promise<Plan> {
		if (head.extras === undefined) {
			return { session, threads: [], things: { base: {}, theirs: {} }, project: null };
		}
		const theirs = whole(head.extras);
		for (const { text } of Object.values(theirs.things)) {
			await this.#texts.fetch(text, () => shared.text(this.#settings.peer, name, text, context));
		}
		const mine = link.head;
		const known = whole(mine?.extras);
		// The other Pi went on from this one's version, or both did from the one they agreed on.
		const base = mine !== null && head.before.includes(mine.version) ? known : whole(link.agreed);
		const now = await this.#carried.read(session, known, context);
		return this.#carried.plan(session, { base, now, theirs }, context);
	}

	/** Both Pis are at `head` now; said in this Pi's own shared, so its older version there misleads nobody. */
	async #acknowledge(shared: Shared, name: string, link: Link, head: Head, context: Context): Promise<void> {
		await shared.publish(this.#settings.device, name, head, undefined, this.#texts, context);
		const { session, parent } = link;
		// Its project and place come at the next pass (`#settle`).
		await this.#links.set(name, {
			session,
			head,
			entry: head.entry,
			...(parent === undefined ? {} : { parent }),
			...agreedOn(head),
		});
	}

	/** Runs one session's step; a failure is reported once and leaves the others going. */
	async #guard(key: string, context: Context, step: () => Promise<void>): Promise<void> {
		try {
			await step();
			this.#reported.delete(key);
		} catch (error) {
			if (context.abortSignal?.aborted) {
				throw error;
			}
			const text = String(error);
			if (this.#reported.get(key) === text) {
				return;
			}
			this.#reported.set(key, text);
			reportError(`session-sync: ${key} did not sync; trying again`, error, context);
		}
	}

	/** Whether this Pi's release wrote `head`: another one may keep sessions in another shape. */
	#readable(head: Head): boolean {
		return head.release === this.#release;
	}

	#file(session: SessionId): string {
		return join(this.#runtime.dataDir, "workers", session, "store.sqlite");
	}

	/** The live workspaces of selection `selection`. */
	async #rows(selection: typeof LiveSessions.name, context: Context) {
		return this.#runtime.host.root(async (root) => {
			const held = await root.get(SelectionList, {
				screen: sessionSyncPlugin.id("sync"),
				selection,
				workspace: PI_WORKSPACE,
			});
			const list = await held.list.watch(root);
			list.start(async () => {});
			try {
				for (let rows = -1; held.list.value.moreAfter && held.list.value.rows.length > rows;) {
					rows = held.list.value.rows.length;
					await held.more(root);
				}
				return held.list.value.rows.map(({ row, name, parent }) => ({
					workspace: row as WorkspaceId,
					title: name,
					parent,
				}));
			} finally {
				await list.stop();
			}
		}, context);
	}

	async #retitle(session: SessionId, title: string, context: Context): Promise<void> {
		await this.#runtime.host.root(async (root) => {
			const rename = withTicks(await root.get(Workspace, { workspace: session }), "rename");
			await rename?.setName({ name: title.slice(0, 200) }, root);
		}, context);
	}

	/** The session's model as both Pis can name it; `null` when it has none here. */
	async #modelOf(session: SessionId, context: Context): Promise<SyncedModel | null> {
		const choice = await this.#runtime.host.root(
			async (root) => (await agentOf(session, root)).agent.model.value,
			context,
		);
		return choice === null ? null : ((await this.#sharedModel(choice, context)) ?? null);
	}

	#sharedModel(choice: ModelChoice, context: Context): Promise<SyncedModel | undefined> {
		return this.#runtime.host.root(async (root) => {
			const { offered } = await this.#offered(root);
			const providerType = await typeOf(offered, choice.provider, choice.model, root);
			return providerType === undefined
				? undefined
				: { providerType, model: choice.model, thinking: choice.thinking };
		}, context);
	}

	/** The same model through an account of this Pi, the nearest; `undefined` when none here has it. */
	#localModel(model: SyncedModel | null, context: Context): Promise<ModelChoice | undefined> {
		if (model === null) {
			return Promise.resolve(undefined);
		}
		return this.#runtime.host.root(async (root) => {
			const { offered, providers } = await this.#offered(root);
			for (const provider of providers.toReversed()) {
				const choice = { provider, model: model.model, thinking: model.thinking } as ModelChoice;
				if ((await typeOf(offered, provider, choice.model, root)) === model.providerType) {
					return choice;
				}
			}
			return undefined;
		}, context);
	}

	/**
	 * Points the session's main conversation at this Pi's account for `model`: the history names the other Pi's. Without
	 * one here it stays as it is, and the session asks for a model. Not news: no entry comes of it.
	 */
	async #chooseModel(session: SessionId, model: SyncedModel | null, context: Context): Promise<void> {
		await this.#setModel(session, await this.#localModel(model, context), context);
	}

	async #setModel(session: SessionId, choice: ModelChoice | undefined, context: Context): Promise<void> {
		if (choice === undefined) {
			return;
		}
		await this.#runtime.host.root(async (root) => {
			const { agent, main } = await agentOf(session, root);
			await withTicks(agent, "configure")?.setModel({ conversation: main, model: choice }, root);
		}, context);
	}

	/** The model providers a new session here is offered, nearest last. */
	async #offered(root: Ctx<PiRoamPrincipal>) {
		const pi = await (await root.get(Things, {})).pi({}, root);
		const offered = await root.get(SessionModels, { workspace: pi, agents: "new" });
		await until(offered.complete, (complete) => complete, root);
		return { offered, providers: offered.providers.value };
	}
}

/**
 * Which kind of account `provider` is ("anthropic"), as pi-ai's definition of its model `model` says, the same on every
 * Pi; `undefined` when it doesn't offer that model.
 */
async function typeOf(
	offered: Reference<typeof SessionModels>,
	provider: ModelChoice["provider"],
	model: ModelChoice["model"],
	root: Ctx<PiRoamPrincipal>,
): Promise<string | undefined> {
	try {
		const definition = (await withTicks(offered, "worker")?.definition({ provider, model }, root)) as
			| { readonly provider?: unknown }
			| undefined;
		return typeof definition?.provider === "string" ? definition.provider : undefined;
	} catch (error) {
		if (root.abortSignal?.aborted) {
			throw error;
		}
		return undefined;
	}
}

/** The session's agent thing, and its main conversation. */
async function agentOf(session: SessionId, root: Ctx<PiRoamPrincipal>) {
	const things = await root.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
	const { rows } = await until(things.list, (list) => list.rows.length > 0, root);
	const agent = await root.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, rows[0])! });
	const main = (await until(agent.main, (key) => key !== null, root))!;
	return { agent, main };
}

/** Pi Roam's release: the version of the package the worker's entry file is in. */
async function releaseOf(entry: string): Promise<string> {
	for (let folder = dirname(entry); folder !== dirname(folder); folder = dirname(folder)) {
		const text = await readFile(join(folder, "package.json"), "utf8").catch(() => undefined);
		if (text === undefined) {
			continue;
		}
		const { name, version } = JSON.parse(text) as { name?: string; version?: string };
		if (name === "@earendil-works/pi-roam" && version !== undefined) {
			return version;
		}
	}
	throw new Error("session-sync: Pi Roam's release is unknown");
}

/** Until `signal` aborts. */
function aborted(signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) {
			resolve();
		}
		signal.addEventListener("abort", () => resolve(), { once: true });
	});
}

/** A context that ends after `ms`. */
function timeLimit(ms: number): Context {
	return withAbortSignal(AbortSignal.timeout(ms), BACKGROUND_CONTEXT);
}

const pulling = (head: Head, last: string | undefined) =>
	({ kind: "pull", head, ...(last === undefined ? {} : { last }) }) as const;

/** What a link keeps of a head both Pis have. */
function agreedOn(head: Head) {
	const agreedAs = { title: head.title, project: head.project ?? null };
	return { agreedAs, ...(head.extras === undefined ? {} : { agreed: head.extras }) };
}

/** The documents' texts the links name. */
function textsOf(links: Iterable<Link>): Set<string> {
	const extras: Array<Extras | undefined> = [];
	for (const { head, agreed, doing } of links) {
		extras.push(head?.extras, agreed, doing?.head.extras);
	}
	return new Set(extras.flatMap((one) => Object.values(one?.things ?? {}).map(({ text }) => text)));
}
