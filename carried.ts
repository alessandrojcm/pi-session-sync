// A session's `Extras` on this Pi: read as both Pis can name them, and put in place. Threads through the session's agent
// thing, whose worker needn't run; what was made in it through `made.ts`; a project through the Projects plugin's
// `ProjectContexts`, when it is on here.

import { withAbortSignal, withTicks } from "@earendil-works/pi-roam/v1";
import type {
	Context,
	Ctx,
	FolderPath,
	PiRoamPrincipal,
	Reference,
	SessionId,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import type { ConversationKey, ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import type { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import type { AddAgentInput, AgentKind } from "@earendil-works/pi-roam/v1/sessions";
import { merged, same } from "./extras.ts";
import type { Extras, SyncedContext, SyncedThread } from "./extras.ts";
import type { AllMade, Made } from "./made.ts";
import { ProjectContexts } from "./project-contexts.ts";
import type { ProjectContext } from "./project-contexts.ts";
import type { Projects } from "./projects.ts";
import type { Place, SyncedModel } from "./versions.ts";

type Agent = Reference<typeof AgentKind.contract>;
type At = { readonly machine: string; readonly path: string };

/** What the sync knows how to do with a model and a session's agent. */
export type Names = {
	agent(session: SessionId, root: Ctx<PiRoamPrincipal>): Promise<Agent>;
	/** The model as both Pis can name it, and back; `undefined` where there is none here. */
	shared(model: ModelChoice, context: Context): Promise<SyncedModel | undefined>;
	local(model: SyncedModel, context: Context): Promise<ModelChoice | undefined>;
};

type Planned = {
	readonly conversation: ConversationKey;
	readonly archived: boolean;
	/** What to register it with; none: it is listed here already. */
	readonly adds?: AddAgentInput;
};

/** What `plan` found out: the threads to change, and the project's context when that changes. */
export type Plan = {
	readonly session: SessionId;
	readonly threads: ReadonlyArray<Planned>;
	readonly things: { readonly base: AllMade; readonly theirs: AllMade };
	readonly project: SyncedContext | null;
};

/** How long the Projects plugin is taken as absent before it is looked for again. */
const AGAIN_MS = 60_000;

export class Carried {
	readonly #runtime: ServerRuntime;
	readonly #projects: Projects;
	readonly #made: Made;
	readonly #names: Names;
	#absentUntil = 0;

	constructor(runtime: ServerRuntime, projects: Projects, made: Made, names: Names) {
		this.#runtime = runtime;
		this.#projects = projects;
		this.#made = made;
		this.#names = names;
	}

	/** What `session` holds now; `known`, what was last shared, says what this Pi can't. */
	async read(session: SessionId, known: Extras, context: Context): Promise<Extras> {
		return {
			threads: await this.#threads(session, known, context),
			things: await this.#made.read(placeOf(session), known.things, context),
			project: await this.#project(session, known, context),
		};
	}

	/**
	 * What it takes to bring `theirs`, made from `base`, into `session`; `now` is what `read` answered. Whatever may be slow (a machine to
	 * attach, a plugin to look for) is done here, before the session's worker stops.
	 */
	async plan(
		session: SessionId,
		{ base, now, theirs }: { readonly base: Extras; readonly now: Extras; readonly theirs: Extras },
		context: Context,
	): Promise<Plan> {
		const next = merged(base, now, theirs);
		// The resolved ones first: each frees its name, which another thread may have taken since.
		const changed = Object.entries(next.threads)
			.filter(([key, { archived }]) => now.threads[key]?.archived !== archived)
			.sort(([, a], [, b]) => Number(b.archived) - Number(a.archived));
		const threads: Array<Planned> = [];
		for (const [key, thread] of changed) {
			const conversation = key as ConversationKey;
			const { archived } = thread;
			if (now.threads[key] !== undefined) {
				threads.push({ conversation, archived });
				continue;
			}
			const model = thread.model && (await this.#names.local(thread.model, context));
			const location = thread.place && (await this.#projects.locationOf(thread.place, context));
			threads.push({
				conversation,
				archived,
				adds: {
					conversation,
					name: thread.name,
					...(thread.forkedAt === undefined
						? {}
						: { forkedAt: thread.forkedAt as NonNullable<AddAgentInput["forkedAt"]> }),
					...(model === undefined ? {} : { model }),
					...(location === undefined ? {} : { location }),
					...(thread.tools === undefined ? {} : { tools: thread.tools === null ? null : [...thread.tools] }),
				},
			});
		}
		const { project } = next;
		const writes = project !== null && !same(now.project, project) && (await this.#on(context));
		return {
			session,
			threads,
			things: { base: base.things, theirs: theirs.things },
			project: writes ? project : null,
		};
	}

	/** Lists the threads this Pi has only the history of, and resolves or reopens those that were elsewhere. */
	async register({ session, threads }: Plan, context: Context): Promise<void> {
		if (threads.length === 0) {
			return;
		}
		await this.#runtime.host.root(async (root) => {
			const agent = await this.#names.agent(session, root);
			for (const { conversation, archived, adds } of threads) {
				if (adds !== undefined) {
					await withTicks(agent, "spawn")!.addAgent(adds, root);
				}
				if (adds === undefined || archived) {
					await withTicks(agent, "archive")!.archiveAgent({ conversation, archived }, root);
				}
			}
		}, context);
	}

	/** Puts what was made in the session in place, then the project's context, which names it. */
	async place({ session, things, project }: Plan, context: Context): Promise<void> {
		await this.#made.take(placeOf(session), { ...things, prefer: "theirs" }, context);
		if (project !== null) {
			await this.#setProject(session, project, things.theirs, context);
		}
	}

	async #threads(session: SessionId, known: Extras, context: Context): Promise<Record<string, SyncedThread>> {
		const { settings, archived } = await this.#runtime.host.root(async (root) => {
			const agent = await this.#names.agent(session, root);
			const [all, away] = [await agent.settings.watch(root), await agent.archivedSubagents.watch(root)];
			try {
				return {
					settings: all.value.rows.filter(({ name }) => name !== undefined),
					archived: new Set<string>(away.value.rows.map(({ conversation }) => conversation)),
				};
			} finally {
				await Promise.all([all.stop(), away.stop()]);
			}
		}, context);
		const threads: Record<string, SyncedThread> = {};
		for (const { conversation, name, model, location, tools, forkedAt } of settings) {
			const before = known.threads[conversation];
			if (before !== undefined) {
				threads[conversation] = { ...before, archived: archived.has(conversation) };
				continue;
			}
			const shared = model ? await this.#names.shared(model, context) : undefined;
			const place = location ? await this.#projects.placeOf(location, context) : null;
			threads[conversation] = {
				name: name!,
				archived: archived.has(conversation),
				...(forkedAt === undefined ? {} : { forkedAt }),
				...(shared === undefined ? {} : { model: shared }),
				...(place === null ? {} : { place }),
				...(tools === undefined ? {} : { tools }),
			};
		}
		return threads;
	}

	/** The project's context as both Pis can name it; what `known` has and this Pi can't reach stays in it. */
	async #project(session: SessionId, last: Extras, context: Context): Promise<SyncedContext | null> {
		const known = last.project;
		if (!(await this.#on(context))) {
			return known;
		}
		const now = await this.#local(session, context);
		if (now === null) {
			return known;
		}
		const { files, pins, places, outputs, artifacts, views, ...same } = now;
		const { keys } = await this.#made.names(placeOf(session), last.things, context);
		const shown = views.flatMap(({ id, name, artifact }) => {
			const shows = artifact === undefined ? undefined : keys.get(artifact.thing);
			// Another plugin's kind is this Pi's alone, and so is a view of one.
			if (artifact !== undefined && shows === undefined) {
				return [];
			}
			return [{ id, ...(name === undefined ? {} : { name }), ...(shows === undefined ? {} : { shows }) }];
		});
		return {
			...same,
			files: await this.#places(files.map(atOf), known?.files, context),
			pins: await this.#places(pins.map(atOf), known?.pins, context),
			artifacts: artifacts.flatMap(({ thing }) => keys.get(thing) ?? []),
			views: shown,
			places: await this.#machines(places, known?.places, context),
			outputs: Object.fromEntries(
				await Promise.all(
					Object.entries(outputs).map(
						async ([key, output]) =>
							[
								key,
								{
									...output,
									files: await this.#places(output.files.map(atOf), known?.outputs[key]?.files, context),
								},
							] as const,
					),
				),
			),
		};
	}

	async #setProject(session: SessionId, next: SyncedContext, all: AllMade, context: Context): Promise<void> {
		const now = await this.#local(session, context);
		const { files, pins, places, outputs, artifacts, views, ...same } = next;
		const { things, keys } = await this.#made.names(placeOf(session), all, context);
		const artifactOf = (key: string) => {
			const thing = things.get(key);
			return thing === undefined ? [] : [{ thing, name: all[key]?.name ?? "" }];
		};
		const ticked = await this.#only(now?.places ?? [], ({ machine, folder }) => ({ machine, folder }), context);
		for (const { at, name, vms } of places) {
			const location = await this.#projects.locationOf(at, context);
			// The machine under the name this Pi has for it, where it was ticked here.
			const had = now?.places.find(({ machine }) => machine === location?.machine);
			if (location !== undefined) {
				ticked.push({ ...location, name: had?.name ?? name, vms });
			}
		}
		const made: ProjectContext["outputs"] = {};
		for (const [key, output] of Object.entries(outputs)) {
			Object.assign(made, {
				[key]: {
					...output,
					pulls: [...output.pulls],
					files: await this.#files(output.files, now?.outputs[key]?.files, context),
				},
			});
		}
		const plans = Object.fromEntries(
			Object.entries(same.plans).map(([key, { steps, done }]) => [key, { steps: [...steps], done }]),
		);
		const whole: ProjectContext = {
			...same,
			notes: { ...same.notes },
			plans,
			files: await this.#files(files, now?.files, context),
			pins: await this.#files(pins, now?.pins, context),
			// Those only this Pi has stay.
			artifacts: [
				...(now?.artifacts ?? []).filter(({ thing }) => !keys.has(thing)),
				...artifacts.flatMap(artifactOf),
			],
			views: [
				...views.flatMap(({ id, name, shows }) => {
					const [artifact] = shows === undefined ? [] : artifactOf(shows);
					if (shows !== undefined && artifact === undefined) {
						return [];
					}
					return [
						{ id, ...(name === undefined ? {} : { name }), ...(artifact === undefined ? {} : { artifact }) },
					];
				}),
				...(now?.views ?? []).filter(({ artifact }) => artifact !== undefined && !keys.has(artifact.thing)),
			].slice(0, 12),
			places: ticked,
			outputs: made,
		};
		await this.#runtime.host.root(
			async (root) => (await root.get(ProjectContexts, {})).write({ session, context: whole }, root),
			context,
		);
	}

	/** `mine` as places, in the order last shared, with what was shared and can't be reached here. */
	async #places(
		mine: ReadonlyArray<{ readonly machine: string; readonly folder: string }>,
		known: ReadonlyArray<Place> | undefined,
		context: Context,
	): Promise<Array<Place>> {
		const here: Array<Place> = [];
		for (const at of mine) {
			const place = await this.#projects.placeOf(at as { machine: MachineId; folder: FolderPath }, context);
			if (place !== null) {
				here.push(place);
			}
		}
		return this.#with(here, known ?? [], (place) => place, context);
	}

	async #machines(
		mine: ProjectContext["places"],
		known: SyncedContext["places"] | undefined,
		context: Context,
	): Promise<SyncedContext["places"]> {
		const here: Array<SyncedContext["places"][number]> = [];
		for (const { machine, folder, name, vms } of mine) {
			const at = await this.#projects.placeOf({ machine, folder } as never, context);
			if (at === null) {
				continue;
			}
			// Each Pi has its own name for a machine: the one shared first stays.
			const had = known?.find((place) => same(place.at, at));
			here.push({ at, name: had?.name ?? name, vms });
		}
		return this.#with(here, known ?? [], ({ at }) => at, context);
	}

	async #with<T>(
		here: ReadonlyArray<T>,
		known: ReadonlyArray<T>,
		at: (item: T) => Place,
		context: Context,
	): Promise<Array<T>> {
		const kept: Array<T> = [];
		for (const item of known) {
			const found = here.some((one) => same(one, item));
			// Not here any more, though this Pi can go there: someone took it off.
			const gone = !found && (await this.#projects.locationOf(at(item), context)) !== undefined;
			if (!gone) {
				kept.push(item);
			}
		}
		return [...kept, ...here.filter((item) => !kept.some((one) => same(one, item)))];
	}

	/** `places` as files of this Pi's machines, after those only this Pi has. */
	async #files(
		places: ReadonlyArray<Place>,
		now: ReadonlyArray<At> | undefined,
		context: Context,
	): Promise<Array<At>> {
		const files = await this.#only(now ?? [], atOf, context);
		for (const place of places) {
			const location = await this.#projects.locationOf(place, context);
			if (location !== undefined) {
				files.push({ machine: location.machine, path: location.folder });
			}
		}
		return files;
	}

	/** Those of `items` on a machine the other Pi has no name for: never shared, so never taken away. */
	async #only<T>(
		items: ReadonlyArray<T>,
		at: (item: T) => { readonly machine: string; readonly folder: string },
		context: Context,
	): Promise<Array<T>> {
		const only: Array<T> = [];
		for (const item of items) {
			if ((await this.#projects.placeOf(at(item) as never, context)) === null) {
				only.push(item);
			}
		}
		return only;
	}

	#local(session: SessionId, context: Context): Promise<ProjectContext | null> {
		return this.#runtime.host.root(
			async (root) => (await root.get(ProjectContexts, {})).read({ session }, root),
			context,
		);
	}

	/** Whether the Projects plugin is on here: a hold on a plugin that isn't there would wait for it. */
	async #on(context: Context): Promise<boolean> {
		if (this.#absentUntil > Date.now()) {
			return false;
		}
		const on = await this.#runtime.host
			.root(
				async (root) => root.get(ProjectContexts, {}).then(() => true),
				withAbortSignal(AbortSignal.timeout(2000), context),
			)
			.catch(() => false);
		if (!on) {
			this.#absentUntil = Date.now() + AGAIN_MS;
		}
		return on;
	}
}

/** A session as the place its things live at. */
const placeOf = (session: SessionId) => session as string as WorkspaceId;

const atOf = ({ machine, path }: At) => ({ machine, folder: path });
