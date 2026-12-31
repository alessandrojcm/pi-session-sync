// Which sessions and projects are still there: archiving, deleting and restoring, told between two Pis. Each Pi publishes
// for everything both have whether it is alive on it and since when (`<device>/states.json`); the later word counts.
//
// One deleted or archived on a Pi is archived on the other, never deleted, so nothing here can lose a history for good;
// one that went on there since stays, and comes back here. What was gone before this Pi kept such a list stays as it is.

import { ArchivedPlace, Workspace, withTicks } from "@earendil-works/pi-roam/v1";
import type { Context, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { Things } from "@earendil-works/pi-roam/v1/server";
import type { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import type { JsonFile } from "./links.ts";

/** Whether a session or project is alive on a Pi, and since when. */
export type State = { readonly alive: boolean; readonly at: number; readonly deleted?: true };

export type PublishedStates = Readonly<Record<string, State>>;

/** One that both Pis have, or had. */
export type Known = {
	readonly key: string;
	readonly workspace: WorkspaceId;
	/** Archives it here; `went on`: it changed here since the other Pi last had it; `wait`: not now, ask again. */
	retire(): Promise<"done" | "went on" | "wait">;
	/** Lets the next look make it anew: it was deleted here. */
	forget(): Promise<void>;
};

export class States {
	readonly #runtime: ServerRuntime;
	readonly #file: JsonFile<State>;

	constructor(runtime: ServerRuntime, file: JsonFile<State>) {
		this.#runtime = runtime;
		this.#file = file;
	}

	get(key: string): State | undefined {
		return this.#file.get(key);
	}

	async load(): Promise<void> {
		await this.#file.load();
	}

	/** What this Pi says of everything it knows. */
	all(): PublishedStates {
		return Object.fromEntries(this.#file.entries());
	}

	/** Brings `items` to what the later word says of each, this Pi's own changes noticed first; `guard` runs one's step. */
	async pass(
		items: ReadonlyArray<Known>,
		theirs: PublishedStates,
		guard: (key: string, step: () => Promise<void>) => Promise<void>,
		context: Context,
	): Promise<void> {
		if (items.length === 0) {
			return;
		}
		const archived = await this.#runtime.host.root(
			async (root) =>
				new Map(
					(
						await (
							await root.get(Things, {})
						).archivedOf({ workspaces: items.map((item) => item.workspace) }, root)
					).map((row) => [row.workspace, row.archived]),
				),
			context,
		);
		for (const item of items) {
			await guard(`state of ${item.key}`, () =>
				this.#one(item, archived.get(item.workspace), theirs[item.key], context),
			);
		}
	}

	/** `here`: whether it is archived here; in no line at all, it was deleted, itself or with a place above it. */
	async #one(item: Known, here: boolean | undefined, said: State | undefined, context: Context): Promise<void> {
		const { key, workspace } = item;
		const alive = here === false;
		let state = this.#file.get(key);
		if (state === undefined) {
			if (!alive) {
				return;
			}
			state = { alive, at: 0 };
		}
		if (state.alive !== alive) {
			state = { alive, at: Date.now(), ...(here === undefined ? { deleted: true as const } : {}) };
		}
		// Deleted from the archive since.
		else if (here === undefined && state.deleted === undefined) {
			state = { ...state, deleted: true };
		}
		await this.#file.set(key, state);
		if (said === undefined || said.at <= state.at || said.alive === state.alive) {
			return;
		}
		if (!said.alive) {
			const step = await item.retire();
			if (step === "done") {
				await this.#file.set(key, { alive: false, at: said.at });
			}
			// Said anew, so the other Pi takes it back.
			if (step === "went on") {
				await this.#file.set(key, { alive: true, at: Math.max(Date.now(), said.at + 1) });
			}
			return;
		}
		if (here === undefined) {
			await item.forget();
		} else if (!(await this.archive(workspace, false, context))) {
			return;
		}
		await this.#file.set(key, { alive: true, at: said.at });
	}

	/** Archives a workspace, or restores it; `false` where the place it was in isn't there now. */
	async archive(workspace: WorkspaceId, archived: boolean, context: Context, parent?: WorkspaceId): Promise<boolean> {
		const above = parent ?? (await this.#parentOf(workspace, context));
		return this.#runtime.host.root(async (root) => {
			const [place] = await (await root.get(Things, {})).archivedOf({ workspaces: [above] }, root);
			if (place?.archived !== false) {
				return false;
			}
			const move = withTicks(await root.get(Workspace, { workspace: above }), "move");
			await move!.archiveWorkspace({ workspace, archived }, root);
			return true;
		}, context);
	}

	/** Where an archived workspace was: told to people only, so asked as the Pi's owner. */
	async #parentOf(workspace: WorkspaceId, context: Context): Promise<WorkspaceId> {
		const { host } = this.#runtime;
		const person = await host.root(async (root) => (await root.get(Things, {})).owner({}, root), context);
		return host.root(async (root) => (await root.get(ArchivedPlace, { workspace })).parent.value, context, {
			principal: { kind: "person", person, name: "" },
		});
	}
}
