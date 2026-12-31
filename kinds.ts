// The things people and agents make that are synced: Markdown documents, widgets and boards, and a session's MCP servers. Each has a body, one text
// that says everything it holds, the same on both Pis: how it is read, put in place, and how two changes of it come
// together. No plugin's own files: only their contracts.

import { withTicks } from "@earendil-works/pi-roam/v1";
import type { Ctx, JsonValue, PiRoamPrincipal, ThingId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { BoardKind } from "@earendil-works/pi-roam/v1/canvas";
import type { Item, ItemId, NewItem } from "@earendil-works/pi-roam/v1/canvas";
import { WidgetKind } from "@earendil-works/pi-roam/v1/html-widgets";
import { DocumentKind } from "@earendil-works/pi-roam/v1/markdown-documents";
import { McpServerKind } from "@earendil-works/pi-roam/v1/mcp";
import { makeThing, Things, thingIdFor } from "@earendil-works/pi-roam/v1/server";
import { same, textOf } from "./extras.ts";
import { together } from "./texts.ts";

export type SyncedKind = "document" | "widget" | "board" | "server";

/** Whose value stays where both changed one: only one of the two Pis may say "mine", or they would swap for ever. */
export type Prefer = "mine" | "theirs";

/** Two changes as one body; `lost`: whose change is not in it, and goes on in a copy. */
export type Merged = { readonly body: string; readonly lost?: Prefer };

type At = { readonly workspace: WorkspaceId; readonly thing: ThingId };
type Root = Ctx<PiRoamPrincipal>;
type New = { readonly workspace: WorkspaceId; readonly name: string; readonly key: string };

export type SyncedThings = {
	readonly kind: SyncedKind;
	readonly Kind: typeof DocumentKind | typeof WidgetKind | typeof BoardKind | typeof McpServerKind;
	/** The id of the copy kept under `key` on the Pi `pi`. */
	copy(pi: WorkspaceId, key: string): ThingId;
	/** Its body; `undefined` for one that is this Pi's alone. */
	read(at: At, root: Root): Promise<string | undefined>;
	/** Changes what differs between `now`, its body as just read, and `next`. */
	write(at: At, now: string, next: string, root: Root): Promise<void>;
	make(what: New, body: string, root: Root): Promise<void>;
	merge(base: string | undefined, mine: string, theirs: string, prefer: Prefer): Merged;
};

/** Two changes of a text; where they meet, `prefer`'s. */
function textMerged(base: string | undefined, mine: string, theirs: string, prefer: Prefer, max: number): Merged {
	const both = together(base, mine, theirs);
	if (both !== undefined && Buffer.byteLength(both) <= max) {
		return { body: both };
	}
	return prefer === "mine" ? { body: mine, lost: "theirs" } : { body: theirs, lost: "mine" };
}

/** The longest document and widget, in bytes: their own plugins' limits. */
const BYTES_MAX = 2 * 1024 * 1024;

const makerOf = async (root: Root) => {
	const things = await root.get(Things, {});
	return { things, by: { kind: "person", person: await things.owner({}, root) } as const };
};

const documents: SyncedThings = {
	kind: "document",
	Kind: DocumentKind,
	copy: (pi, key) => thingIdFor(pi, DocumentKind, key),
	read: async (at, root) =>
		(await withTicks(await root.get(DocumentKind.contract, at as never), "read")!.readText({}, root)).markdown,
	write: async (at, _now, markdown, root) => {
		await withTicks(await root.get(DocumentKind.contract, at as never), "write")!.writeText({ markdown }, root);
	},
	make: async ({ workspace, name, key }, markdown, root) => {
		const { things, by } = await makerOf(root);
		await makeThing(things, DocumentKind, { workspace, name, input: { markdown }, by, key }, root);
	},
	merge: (base, mine, theirs, prefer) => textMerged(base, mine, theirs, prefer, BYTES_MAX),
};

type State = { readonly [key: string]: JsonValue };
type Widget = { readonly html: string; readonly state: State };
const widgetOf = (body: string) => JSON.parse(body) as Widget;

/** How many keys of a widget's state one call changes (4,096 at most). */
const OPS = 1000;

const widgets: SyncedThings = {
	kind: "widget",
	Kind: WidgetKind,
	copy: (pi, key) => thingIdFor(pi, WidgetKind, key),
	read: async (at, root) => {
		const widget = await root.get(WidgetKind.contract, at);
		const { html } = await withTicks(widget, "source")!.readVersion({}, root);
		return textOf({ html, state: widget.widgetState!.value.value } satisfies Widget);
	},
	write: async (at, now, next, root) => {
		const widget = await root.get(WidgetKind.contract, at);
		const [before, after] = [widgetOf(now), widgetOf(next)];
		if (before.html !== after.html) {
			await withTicks(widget, "write")!.writeVersion({ html: after.html }, root);
		}
		const ops: Array<unknown> = [];
		for (const [key, value] of Object.entries(after.state)) {
			if (!Object.hasOwn(before.state, key) || !same(before.state[key], value)) {
				ops.push(["s", [key], value]);
			}
		}
		for (const key of Object.keys(before.state)) {
			if (!Object.hasOwn(after.state, key)) {
				ops.push(["d", [key]]);
			}
		}
		for (let from = 0; from < ops.length; from += OPS) {
			await withTicks(widget, "read")!.changeState({ ops: ops.slice(from, from + OPS) }, root);
		}
	},
	make: async ({ workspace, name, key }, body, root) => {
		const { things, by } = await makerOf(root);
		const { html, state } = widgetOf(body);
		const { thing } = await makeThing(things, WidgetKind, { workspace, name, input: { html }, by, key }, root);
		await widgets.write({ workspace, thing }, textOf({ html, state: {} }), textOf({ html, state }), root);
	},
	merge: (base, mine, theirs, prefer) => {
		const [old, a, b] = [base === undefined ? undefined : widgetOf(base), widgetOf(mine), widgetOf(theirs)];
		const html = textMerged(old?.html, a.html, b.html, prefer, BYTES_MAX);
		const state = valueMerged(old?.state, a.state, b.state, prefer) as State;
		return { body: textOf({ html: html.body, state }), ...(html.lost === undefined ? {} : { lost: html.lost }) };
	},
};

const isFields = (value: unknown): value is State =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Two changes of a JSON value: objects key by key, anything else whole. */
export function valueMerged(
	base: JsonValue | undefined,
	mine: JsonValue | undefined,
	theirs: JsonValue | undefined,
	prefer: Prefer,
): JsonValue | undefined {
	if (same(mine, theirs) || (base !== undefined && same(theirs, base))) {
		return mine;
	}
	if (base !== undefined && same(mine, base)) {
		return theirs;
	}
	if (isFields(mine) && isFields(theirs)) {
		const old = isFields(base) ? base : {};
		const both: Record<string, JsonValue> = {};
		for (const key of new Set([...Object.keys(theirs), ...Object.keys(mine)])) {
			const [was, a, b] = [old, mine, theirs].map((all) => (Object.hasOwn(all, key) ? all[key] : undefined));
			// Taken away by one: gone, unless the other changed it since.
			const gone = was !== undefined && (a === undefined ? same(b, was) : b === undefined && same(a, was));
			const value = gone
				? undefined
				: a === undefined || b === undefined
					? a === undefined
						? b
						: a
					: valueMerged(was, a, b, prefer);
			if (value !== undefined) {
				both[key] = value;
			}
		}
		return both;
	}
	// `null` is a value like any other; only what isn't there gives way.
	const [first, other] = prefer === "mine" ? [mine, theirs] : [theirs, mine];
	return first === undefined ? other : first;
}

/** A board's items by id, as either Pi adds one: who drew it and its stacking position are each Pi's own. */
type Drawn = Readonly<Record<string, NewItem>>;
const boardOf = (body: string) => JSON.parse(body) as Drawn;

/** How many items one call names. */
const ITEMS = 500;

const boards: SyncedThings = {
	kind: "board",
	Kind: BoardKind,
	copy: (pi, key) => thingIdFor(pi, BoardKind, key),
	read: async (at, root) => {
		const board = withTicks(await root.get(BoardKind.contract, at as never), "read")!;
		const { items } = await board.readItems({}, root);
		return textOf(Object.fromEntries(items.map(({ z: _z, author: _author, ...item }: Item) => [item.id, item])));
	},
	write: async (at, now, next, root) => {
		const board = withTicks(await root.get(BoardKind.contract, at as never), "draw")!;
		const [before, after] = [boardOf(now), boardOf(next)];
		// Another shape under one id is no change a board takes: it is drawn anew.
		const shapes = (item: NewItem) => (item.body.kind === "text" ? { ...item.body, text: "" } : item.body);
		const redrawn = Object.values(after).filter(
			(item) => before[item.id] !== undefined && !same(shapes(before[item.id]), shapes(item)),
		);
		const gone = Object.keys(before).filter((id) => after[id] === undefined) as Array<ItemId>;
		const erased = [...gone, ...redrawn.map(({ id }) => id)];
		for (let from = 0; from < erased.length; from += ITEMS) {
			await board.erase({ items: erased.slice(from, from + ITEMS) }, root);
		}
		// By their ids, which rise with time: about the order they were drawn in, the same on both Pis.
		const added = Object.values(after)
			.filter((item) => before[item.id] === undefined || redrawn.includes(item))
			.sort((a, b) => (a.id < b.id ? -1 : 1));
		for (let from = 0; from < added.length; from += ITEMS) {
			await board.add({ items: added.slice(from, from + ITEMS) }, root);
		}
		const changes = Object.values(after)
			.filter((item) => before[item.id] !== undefined && !redrawn.includes(item) && !same(before[item.id], item))
			.map(({ id, style, body, ...box }) => {
				const was = before[id].body;
				const text =
					body.kind === "text" && was.kind === "text" && body.text !== was.text ? { text: body.text } : {};
				return { item: id, ...box, ...style, ...text };
			});
		for (let from = 0; from < changes.length; from += ITEMS) {
			await board.change({ changes: changes.slice(from, from + ITEMS) }, root);
		}
	},
	make: async ({ workspace, name, key }, body, root) => {
		const { things, by } = await makerOf(root);
		const { thing } = await makeThing(things, BoardKind, { workspace, name, input: {}, by, key }, root);
		await boards.write({ workspace, thing }, "{}", body, root);
	},
	merge: (base, mine, theirs, prefer) => {
		const [old, a, b] = [base === undefined ? {} : boardOf(base), boardOf(mine), boardOf(theirs)];
		const both: Record<string, NewItem> = {};
		for (const id of new Set([...Object.keys(b), ...Object.keys(a)])) {
			const [was, one, other] = [old[id], a[id], b[id]];
			if (one !== undefined && other !== undefined) {
				both[id] = same(one, was) ? other : same(other, was) || prefer === "mine" ? one : other;
			}
			// Erased by one: gone, unless the other changed it since.
			else if (was === undefined || !same(one ?? other, was)) {
				both[id] = (one ?? other)!;
			}
		}
		return { body: textOf(both) };
	},
};

type McpServer = { readonly url: string; readonly alias: string };
const serverOf = (body: string) => JSON.parse(body) as McpServer;

/**
 * An MCP server by its address. A program is left out: what it runs is on one machine, and no sync starts programs on
 * another. So is one that signs in through another plugin's account. A sign-in stays on its Pi.
 */
const servers: SyncedThings = {
	kind: "server",
	Kind: McpServerKind,
	copy: (pi, key) => thingIdFor(pi, McpServerKind, key),
	read: async (at, root) => {
		const server = await root.get(McpServerKind.contract, at);
		const transport = withTicks(server, "configure")!.transport.value;
		if (transport?.kind !== "http" || server.source!.value !== null) {
			return undefined;
		}
		return textOf({ url: transport.url, alias: server.alias!.value } satisfies McpServer);
	},
	write: async (at, now, next, root) => {
		const server = withTicks(await root.get(McpServerKind.contract, at as never), "configure")!;
		const [before, after] = [serverOf(now), serverOf(next)];
		if (before.url !== after.url) {
			await server.setTransport({ transport: { kind: "http", url: after.url } }, root);
		}
		if (before.alias !== after.alias) {
			await server.setAlias({ alias: after.alias }, root);
		}
	},
	make: async ({ workspace, name, key }, body, root) => {
		const { things, by } = await makerOf(root);
		const { url } = serverOf(body);
		const input = { transport: { kind: "http", url } } as const;
		const { thing } = await makeThing(things, McpServerKind, { workspace, name, input, by, key }, root);
		await servers.write({ workspace, thing }, textOf({ url, alias: "" }), body, root);
	},
	merge: (base, mine, theirs, prefer) => ({
		body: textOf(
			valueMerged(base === undefined ? undefined : serverOf(base), serverOf(mine), serverOf(theirs), prefer),
		),
	}),
};

export const KINDS: Readonly<Record<SyncedKind, SyncedThings>> = {
	document: documents,
	widget: widgets,
	board: boards,
	server: servers,
};

/** What is synced of a project or Global: an MCP server there reaches every session below it, which is each Pi's own. */
export const PLACE_KINDS: ReadonlyArray<SyncedKind> = ["document", "widget", "board"];
