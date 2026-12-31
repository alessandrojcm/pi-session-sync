// Documents, widgets and boards on two real Pis: at Global, in a project and in a session.
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it } from "node:test";
import { BACKGROUND_CONTEXT as context, ThingsList, uuidv7 } from "@earendil-works/pi-roam/v1";
import type { Ctx, PiRoamPrincipal, ThingId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { McpServerKind } from "@earendil-works/pi-roam/v1/mcp";
import { makeThing, Things } from "@earendil-works/pi-roam/v1/server";
import { KINDS } from "../kinds.ts";
import type { SyncedKind } from "../kinds.ts";
import { begin, end, eventually, fly, mac, make, named, project, published, settle, talk } from "./pis.ts";
import type { Pi } from "./pis.ts";

before(() => begin());
after(end);

// biome-ignore lint/suspicious/noExplicitAny: a body is what its kind says, and the cases know which.
type Body = any;
type One = { thing: ThingId; kind: SyncedKind; name: string; body: Body };
const parse = (kind: SyncedKind, body: string) => (kind === "document" ? body : JSON.parse(body));
const root = <T>(pi: Pi, step: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>) => pi.t.host.root(step, context);

/** What lives at `workspace`, by name. */
const things = (pi: Pi, workspace: WorkspaceId): Promise<Array<One>> =>
	root(pi, async (ctx) => {
		const all: Array<One> = [];
		for (const { kind, Kind, read } of Object.values(KINDS)) {
			const held = await ctx.get(ThingsList, { workspace, kind: Kind.name, from: "here" });
			const list = await held.list.watch(ctx);
			for (const { thing: id, name } of list.value.rows) {
				const thing = id;
				const body = await read({ workspace, thing }, ctx);
				all.push({ thing, kind, name, body: body === undefined ? "this Pi's alone" : parse(kind, body) });
			}
			await list.stop();
		}
		return all.sort((a, b) => a.name.localeCompare(b.name));
	});
const shown = async (pi: Pi, workspace: WorkspaceId) =>
	(await things(pi, workspace)).map(({ name, body }) => [name, body]);
const put = (pi: Pi, workspace: WorkspaceId, name: string, kind: SyncedKind, body: unknown) =>
	root(pi, async (ctx) => {
		const things = await ctx.get(Things, {});
		const by = { kind: "person", person: pi.owner.person } as const;
		const text = kind === "document" ? (body as string) : JSON.stringify(body);
		if (kind !== "document") {
			return KINDS[kind].make({ workspace, name, key: uuidv7() }, text, ctx);
		}
		// As a person makes one: under an id of its own.
		await makeThing(things, KINDS.document.Kind as never, { workspace, name, input: { markdown: text }, by }, ctx);
	});
const change = async (pi: Pi, workspace: WorkspaceId, name: string, to: (body: Body) => unknown) => {
	const { thing, kind } = (await things(pi, workspace)).find((one) => one.name === name)!;
	await root(pi, async (ctx) => {
		const now = (await KINDS[kind].read({ workspace, thing }, ctx))!;
		const next = to(parse(kind, now));
		await KINDS[kind].write(
			{ workspace, thing },
			now,
			kind === "document" ? (next as string) : JSON.stringify(next),
			ctx,
		);
	});
};
const remove = async (pi: Pi, workspace: WorkspaceId, name: string) => {
	const { thing } = (await things(pi, workspace)).find((one) => one.name === name)!;
	await root(pi, async (ctx) => (await ctx.get(Things, {})).remove({ thing }, ctx));
};

const id = () => uuidv7();
const [rect, text] = [id(), id()];
const style = { color: "blue", stroke: "thin", fill: "none" };
const box = { x: 0, y: 0, w: 100, h: 50, rotation: 0 };
const BOARD = {
	[rect]: { id: rect, ...box, style, body: { kind: "rect" } },
	[text]: { id: text, ...box, y: 80, style, body: { kind: "text", text: "shop", size: 16 } },
};
const WIDGET = { html: "<p>one</p>\n<p>two</p>\n<p>three</p>", state: { milk: false, eggs: false } };

/** Waits until both places hold what `done` accepts, then that both hold the same. */
const agree = async (a: WorkspaceId, b: WorkspaceId, done: (all: Array<One>) => boolean, what: string) => {
	await eventually(() => things(mac, a), done, `${what} on the mac`);
	await eventually(() => things(fly, b), done, `${what} on fly`);
	await settle();
	assert.deepEqual(await shown(mac, a), await shown(fly, b));
};
const body = (all: Array<One>, name: string) => all.find((one) => one.name === name)?.body;

/** The same story at any place both have. */
const story = async (a: WorkspaceId, b: WorkspaceId) => {
	await put(mac, a, "Board", "board", BOARD);
	await put(mac, a, "List", "widget", WIDGET);
	await put(fly, b, "Notes", "document", "one\n\ntwo\n\nthree");
	await agree(a, b, (all) => all.length === 3 && Object.keys(body(all, "Board")).length === 2, "all three");
	assert.deepEqual(await shown(fly, b), [
		["Board", BOARD],
		["List", WIDGET],
		["Notes", "one\n\ntwo\n\nthree"],
	]);
	// Both at once, at different parts.
	const more = id();
	await Promise.all([
		change(mac, a, "Board", (all) => ({ ...all, [rect]: { ...all[rect], x: 300 } })),
		change(fly, b, "Board", (all) => ({
			...all,
			[text]: { ...all[text], body: { ...all[text].body, text: "garage" } },
			[more]: { id: more, ...box, style, body: { kind: "ellipse" } },
		})),
		change(mac, a, "List", (all) => ({ html: all.html.replace("one", "ONE"), state: { ...all.state, milk: true } })),
		change(fly, b, "List", (all) => ({
			html: all.html.replace("three", "THREE"),
			state: { ...all.state, eggs: true },
		})),
	]);
	await agree(
		a,
		b,
		(all) => {
			const [board, list] = [body(all, "Board"), body(all, "List")];
			return (
				board[rect]?.x === 300 &&
				board[text]?.body.text === "garage" &&
				board[more] !== undefined &&
				list.html === "<p>ONE</p>\n<p>two</p>\n<p>THREE</p>" &&
				list.state.milk &&
				list.state.eggs
			);
		},
		"both changes",
	);
	// The same line at once: both versions stay, once each.
	await Promise.all([change(mac, a, "Notes", () => "mac's"), change(fly, b, "Notes", () => "fly's")]);
	await agree(
		a,
		b,
		(all) => ["mac's", "fly's"].every((words) => all.some((one) => one.body === words)),
		"both versions",
	);
	assert.equal((await things(mac, a)).length, 4);
	// Deleted on one, and one deleted while the other Pi changes it.
	await remove(fly, b, "List");
	await Promise.all([
		remove(mac, a, "Board"),
		change(fly, b, "Board", (all) => ({ ...all, [rect]: { ...all[rect], x: 7 } })),
	]);
	await agree(
		a,
		b,
		(all) => body(all, "List") === undefined && body(all, "Board")?.[rect]?.x === 7,
		"the widget gone and the changed board kept",
	);
};

it("keeps what lives at Global the same", () => story(mac.root, fly.root));

it("keeps what lives in a project the same", async () => {
	const folder = await realpath(await mkdtemp(join(tmpdir(), "session-sync-project-")));
	const onMac = await project(mac, "Shop", folder);
	const onFly = (await named(fly, "Shop")) as string as WorkspaceId;
	await story(onMac, onFly);
	await rm(folder, { recursive: true });
});

it("keeps what lives in a session the same", async () => {
	const onMac = await make(mac, "Trip");
	await talk(mac, onMac, "hello");
	const onFly = await named(fly, "Trip");
	await settle();
	await story(onMac as string as WorkspaceId, onFly as string as WorkspaceId);
});

it("carries a session's MCP server by its address, never a program, and none of Global's", async () => {
	const onMac = (await make(mac, "Tools")) as string as WorkspaceId;
	await talk(mac, onMac as string as Parameters<typeof talk>[1], "hello");
	const onFly = (await named(fly, "Tools")) as string as WorkspaceId;
	await settle();
	// Nothing answers there: a server is synced whether it is reached or not.
	const web = { alias: "docs", url: "http://127.0.0.1:9/mcp" };
	await put(mac, onMac, "Docs", "server", web);
	await put(mac, mac.root, "Everywhere", "server", web);
	await root(mac, async (ctx) => {
		const by = { kind: "person", person: mac.owner.person } as const;
		const input = { transport: { kind: "stdio" as const, command: "cat", args: [] } };
		await makeThing(await ctx.get(Things, {}), McpServerKind, { workspace: onMac, name: "Program", input, by }, ctx);
	});
	const shows = async (wanted: unknown) =>
		eventually(
			() => shown(fly, onFly),
			(all) => JSON.stringify(all) === JSON.stringify(wanted),
			"the server on fly",
		);
	await shows([["Docs", web]]);
	await change(fly, onFly, "Docs", (server) => ({ ...server, alias: "manual" }));
	await eventually(
		() => shown(mac, onMac),
		(all) => (all[0][1] as typeof web).alias === "manual",
		"the new alias on the mac",
	);
	await remove(mac, onMac, "Docs");
	await shows([]);
	assert.deepEqual(await shown(mac, onMac), [["Program", "this Pi's alone"]]);
	assert.equal(
		(await things(fly, fly.root)).some(({ kind }) => kind === "server"),
		false,
	);
	await remove(mac, mac.root, "Everywhere");
});

const notes = async (pi: Pi) =>
	(await shown(pi, pi.root)).filter(([name]) => String(name).startsWith("Draft")).map((one) => one.join(": "));

it("goes on with a document changed again right after the other Pi took the last change", async () => {
	await put(mac, mac.root, "Draft", "document", "start");
	await eventually(
		() => notes(fly),
		(all) => all.length === 1,
		"the draft on fly",
	);
	await settle();
	for (const round of [1, 2, 3]) {
		await change(mac, mac.root, "Draft", () => `${round}, first`);
		await eventually(
			() => notes(fly),
			(all) => all.includes(`Draft: ${round}, first`),
			"the first change on fly",
		);
		await change(mac, mac.root, "Draft", () => `${round}, second`);
		await eventually(
			() => notes(fly),
			(all) => all.includes(`Draft: ${round}, second`),
			"the second change on fly",
		);
		await settle();
		assert.deepEqual(
			[await notes(mac), await notes(fly)],
			[[`Draft: ${round}, second`], [`Draft: ${round}, second`]],
		);
	}
});

it("keeps both when both Pis changed one line, once, whichever finds out first", async () => {
	await settle();
	await Promise.all([
		change(mac, mac.root, "Draft", () => "by the mac"),
		change(fly, fly.root, "Draft", () => "by fly"),
	]);
	await settle();
	await settle();
	const both = ["Draft: by fly", "Draft (mac): by the mac"];
	assert.deepEqual([await notes(mac), await notes(fly)], [both, both]);
});

it("stands still when nothing changes", async () => {
	await settle();
	const files = () =>
		Promise.all(["mac", "fly"].map((device) => published(device).then((files) => files.text("places.json"))));
	const before = await files();
	await settle();
	assert.deepEqual(await files(), before);
	assert.deepEqual([mac.t.errors, fly.t.errors], [[], []]);
});
