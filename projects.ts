// Projects on both Pis: one is the same when it is the same folder of the same machine. Each Pi publishes its own list
// (`<root>/<device>/projects.json`); a project the other one has is made here once its machine can be reached here. A
// project on a disk only one Pi reaches is left out. Its files are never copied: both Pis work in the same folder.

import { randomBytes } from "node:crypto";
import { BACKGROUND_CONTEXT, reportError, Workspace, withAbortSignal, withTicks } from "@earendil-works/pi-roam/v1";
import type { Context, FolderPath, KindName, ThingId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { makeWorkspace, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import type { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { nearestDefaults } from "@earendil-works/pi-roam/v1/server/sessions";
import type { JsonFile } from "./links.ts";
import type { Settings } from "./settings.ts";
import type { Shared } from "./shared.ts";
import { SpriteMachines } from "./sprite-machines.ts";
import type { Place, ProjectHead } from "./versions.ts";

const SPRITE = "fly.sprites.sprite" as KindName;

/** How long a machine that failed to attach is left alone: each try asks its service. */
const AGAIN_MS = 5 * 60_000;

/** Which project here is which in the folder, with the title both had last and since when. */
export type ProjectLink = { readonly workspace: string; readonly title: string; readonly at: number };

type Location = { readonly machine: MachineId; readonly folder: FolderPath };
type Local = { readonly workspace: WorkspaceId; readonly title: string };

export class Projects {
	readonly #runtime: ServerRuntime;
	readonly #settings: Settings;
	readonly #links: JsonFile<ProjectLink>;
	/** The projects live here at the last pass, by workspace. */
	#live = new Map<string, Local>();
	readonly #waiting = new Map<string, number>();

	constructor(runtime: ServerRuntime, settings: Settings, links: JsonFile<ProjectLink>) {
		this.#runtime = runtime;
		this.#settings = settings;
		this.#links = links;
	}

	/** The machine the other Pi runs on, as this one knows it. */
	get #peerMachine(): string | undefined {
		return this.#settings.peerMachine;
	}

	/** The key of the live project `workspace` in the folder; `null` for one that isn't synced, or no project. */
	keyOf(workspace: string): string | null {
		if (!this.#live.has(workspace)) {
			return null;
		}
		return this.#links.find(({ workspace: linked }) => linked === workspace) ?? null;
	}

	/** The live project here of key `key`; `undefined` while there is none. */
	workspaceOf(key: string): WorkspaceId | undefined {
		const link = this.#links.get(key);
		return link === undefined ? undefined : this.#live.get(link.workspace)?.workspace;
	}

	/** The live projects both Pis may have, by key. */
	places(): Map<string, WorkspaceId> {
		const places = new Map<string, WorkspaceId>();
		for (const [key, { workspace }] of this.#links.entries()) {
			const live = this.#live.get(workspace);
			if (live !== undefined) {
				places.set(key, live.workspace);
			}
		}
		return places;
	}

	/** Every project this Pi ever shared, by key, live or not. */
	async known(): Promise<Array<[string, WorkspaceId]>> {
		await this.#links.load();
		return [...this.#links.entries()].map(([key, { workspace }]) => [key, workspace as WorkspaceId]);
	}

	/** Lets the next pass make the project of `key` anew. */
	forget(key: string): Promise<void> {
		return this.#links.drop(key);
	}

	async pass(shared: Shared, live: ReadonlyArray<Local>, context: Context): Promise<void> {
		const { device, peer } = this.#settings;
		await this.#links.load();
		this.#live = new Map(live.map((project) => [project.workspace, project]));
		const theirs = shared.projects(peer);
		const mine: Record<string, ProjectHead> = {};
		const here = new Map<string, string>();
		let unknown = false;
		for (const { workspace, title } of live) {
			let place: Place | null;
			try {
				const location = await this.#startOf(workspace, context);
				place = location === null ? null : await this.placeOf(location, context);
			} catch (error) {
				if (context.abortSignal?.aborted) {
					throw error;
				}
				// Just deleted, or its machine's plugin is loading: unknown now, so nothing new is made this pass.
				unknown = true;
				continue;
			}
			if (place === null) {
				continue;
			}
			here.set(textOf(place), workspace);
			const twin = Object.keys(theirs).find((key) => textOf(theirs[key].place) === textOf(place));
			const old = this.#links.find((link) => link.workspace === workspace);
			// Both had it before they met, each under a key of its own: the first by name stays, on both.
			const key = [old, twin].filter((one) => one !== undefined).sort()[0] ?? randomBytes(12).toString("hex");
			let link = (old === undefined ? undefined : this.#links.get(old)) ?? {
				workspace,
				title,
				at: old === undefined && twin !== undefined ? 0 : Date.now(),
			};
			if (link.title !== title) {
				link = { workspace, title, at: Date.now() };
			}
			const other = theirs[key] ?? (twin === undefined ? undefined : theirs[twin]);
			if (other !== undefined && other.at > link.at) {
				if (other.title !== title) {
					await this.#retitle(workspace, other.title, context);
				}
				link = { workspace, title: other.title, at: other.at };
			}
			if (old !== undefined && old !== key) {
				await this.#links.drop(old);
			}
			await this.#links.set(key, link);
			mine[key] = { title: link.title, at: link.at, place };
		}
		for (const [key, head] of Object.entries(theirs)) {
			// Linked and not live: archived or deleted here, which stays this Pi's choice.
			if (this.#links.get(key) !== undefined || here.has(textOf(head.place))) {
				continue;
			}
			if (unknown) {
				break;
			}
			const location = await this.locationOf(head.place, context);
			if (location === undefined) {
				continue;
			}
			await this.#tried(key, context, async () => {
				const workspace = await this.#make(head, location, context);
				await this.#links.set(key, { workspace, title: head.title, at: head.at });
				this.#live.set(workspace, { workspace, title: head.title });
				mine[key] = head;
			});
		}
		if (unknown) {
			return;
		}
		await shared.publishProjects(device, mine, context);
	}

	/** `location` as both Pis can name it; `null` for a machine only this Pi knows. */
	async placeOf({ machine, folder }: Location, context: Context): Promise<Place | null> {
		const { device, peer } = this.#settings;
		if (machine === this.#peerMachine) {
			return { kind: "device", device: peer, folder };
		}
		return this.#runtime.host.root(async (root) => {
			if (machine === (await root.get(OneThing, { kind: ThisDevice.name })).thing.value) {
				return { kind: "device", device, folder };
			}
			if ((await (await root.get(Things, {})).kindOf({ thing: machine }, root)) !== SPRITE) {
				return null;
			}
			const address = await (await root.get(SpriteMachines, {})).addressOf({ machine }, root);
			return address === null ? null : { kind: "sprite", ...address, folder };
		}, within(context));
	}

	/** `place` on a machine of this Pi, a Sprite attached when it wasn't; `undefined` while it can't be reached here. */
	async locationOf(place: Place, context: Context): Promise<Location | undefined> {
		const { device } = this.#settings;
		const shared = this.#peerMachine;
		const folder = place.folder as FolderPath;
		if (place.kind === "device") {
			if (place.device !== device) {
				return shared === undefined ? undefined : { machine: shared as MachineId, folder };
			}
			const own = await this.#runtime.host.root(
				async (root) => (await root.get(OneThing, { kind: ThisDevice.name })).thing.value,
				within(context),
			);
			return own === "" ? undefined : { machine: own as string as MachineId, folder };
		}
		let machine: ThingId | null = null;
		await this.#tried(place.id, context, async () => {
			const sprites = await this.#sprites(context);
			// A new Sprite connection takes a while: bounded by the plugin itself.
			if (sprites) {
				machine = await this.#runtime.host.root(
					async (root) =>
						(await root.get(SpriteMachines, {})).machineFor({ name: place.name, id: place.id }, root),
					context,
				);
			}
		});
		return machine === null ? undefined : { machine: machine as string as MachineId, folder };
	}

	/** Whether the Sprites plugin is on here: a hold on a plugin that isn't there would wait for it. */
	#sprites(context: Context): Promise<boolean> {
		return this.#runtime.host
			.root(
				async (root) => root.get(SpriteMachines, {}).then(() => true),
				withAbortSignal(AbortSignal.timeout(2000), context),
			)
			.catch(() => false);
	}

	/** Runs `step`, unless it failed a moment ago; a failure is reported and tried again later. */
	async #tried(key: string, context: Context, step: () => Promise<void>): Promise<void> {
		if ((this.#waiting.get(key) ?? 0) > Date.now()) {
			return;
		}
		try {
			await step();
			this.#waiting.delete(key);
		} catch (error) {
			if (context.abortSignal?.aborted) {
				throw error;
			}
			this.#waiting.set(key, Date.now() + AGAIN_MS);
			reportError(`session-sync: ${key} can't be attached here; trying again in 5 minutes`, error, context);
		}
	}

	/** Where the project's sessions start; `null` when that is no folder. */
	#startOf(workspace: WorkspaceId, context: Context): Promise<Location | null> {
		return this.#runtime.host.root(async (root) => {
			const { location } = await nearestDefaults(workspace, root);
			return location?.kind === "folder" ? location.location : null;
		}, within(context));
	}

	#make(head: ProjectHead, location: Location, context: Context): Promise<WorkspaceId> {
		return this.#runtime.host.root(async (root) => {
			const things = await root.get(Things, {});
			const by = { kind: "person", person: await things.owner({}, root) } as const;
			// Private, as the sessions brought here are.
			const input = { ...location, private: true };
			return (
				await makeWorkspace(
					things,
					Project,
					{ workspace: await things.pi({}, root), name: head.title, input, by },
					root,
				)
			).workspace;
		}, context);
	}

	async #retitle(workspace: WorkspaceId, title: string, context: Context): Promise<void> {
		await this.#runtime.host.root(
			async (root) => withTicks(await root.get(Workspace, { workspace }), "rename")?.setName({ name: title }, root),
			context,
		);
	}
}

/** A look that needs no other machine ends within a few seconds, or its plugin isn't there. */
function within(context: Context = BACKGROUND_CONTEXT): Context {
	return withAbortSignal(AbortSignal.timeout(10_000), context);
}

/** A place as one text: the same for the same folder. A Sprite is its id; its name is only how it is found. */
function textOf(place: Place): string {
	return JSON.stringify([place.kind, place.kind === "sprite" ? place.id : place.device, place.folder]);
}
