// A project with threads on two real Pis. It needs the Projects plugin with `contexts.ts` (the fork's), whose folder
// `PROJECTS_PLUGIN` names; without it these cases are skipped.
import assert from "node:assert/strict";
import { cp, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { after, before, it } from "node:test";
import { BACKGROUND_CONTEXT as context, idOf, ThingsList, until, uuidv7, withTicks } from "@earendil-works/pi-roam/v1";
import type { Ctx, PiRoamPrincipal, SessionId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { DocumentKind } from "@earendil-works/pi-roam/v1/markdown-documents";
import type { DocumentId } from "@earendil-works/pi-roam/v1/markdown-documents";
import { makeThing, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind } from "@earendil-works/pi-roam/v1/sessions";
import { callAnswer } from "@earendil-works/pi-roam/v1/testing";
import { ProjectContexts } from "../project-contexts.ts";
import type { Head } from "../versions.ts";
import {
	as,
	begin,
	end,
	eventually,
	fly,
	mac,
	make,
	named,
	published,
	publishedNames,
	sessions,
	settle,
	talk,
} from "./pis.ts";
import type { Pi } from "./pis.ts";

const PROJECTS = process.env.PROJECTS_PLUGIN;
let base: string;

before(async () => {
	if (PROJECTS === undefined) {
		return;
	}
	base = await realpath(await mkdtemp(join(tmpdir(), "session-sync-projects-")));
	const left = new Set(["node_modules", ".git", "test", "demo", "docs"]);
	const filter = (path: string) => !left.has(relative(PROJECTS, path).split("/")[0]);
	await cp(PROJECTS, base, { recursive: true, filter });
	const spawn = `return await tools.pi__subagents__tools__spawn({ name: "Real thread", task: "do it" });`;
	await begin([base], ["hello", callAnswer("codemode", { code: spawn })]);
});
after(async () => {
	await end();
	if (base !== undefined) {
		await rm(base, { recursive: true, force: true });
	}
});

const agentIn = async (session: SessionId, ctx: Ctx<PiRoamPrincipal>) => {
	const things = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
	const { rows } = await until(things.list, (list) => list.rows.length > 0, ctx);
	return ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, rows[0])! });
};

/** The session's threads, open and resolved, by name. */
const threads = (pi: Pi, session: SessionId) =>
	as(pi, async (ctx) => {
		const agent = await agentIn(session, ctx);
		const read = async (which: "subagents" | "archivedSubagents") => {
			const list = await agent[which].watch(ctx);
			const rows = list.value.rows.map(({ name, conversation }) => ({ name, conversation }));
			await list.stop();
			return rows;
		};
		return { open: await read("subagents"), resolved: await read("archivedSubagents") };
	});

const contextOf = (pi: Pi, session: SessionId) =>
	pi.t.host.root(async (ctx) => (await ctx.get(ProjectContexts, {})).read({ session }, ctx), context);

/** Changes the project of `session` as its people and agents would, one value at a time. */
const change = async (pi: Pi, session: SessionId, to: object) => {
	const now = (await contextOf(pi, session)) ?? EMPTY;
	await pi.t.host.root(
		async (ctx) => (await ctx.get(ProjectContexts, {})).write({ session, context: { ...now, ...to } }, ctx),
		context,
	);
};
const EMPTY = {
	goal: "",
	memory: "",
	reacts: true,
	notes: {},
	plans: {},
	outputs: {},
	files: [],
	pins: [],
	artifacts: [],
	views: [],
	places: [],
};

/** Everything in a thread as text; with `say`, says it first and waits for the answer. */
const inThread = (pi: Pi, session: SessionId, conversation: ConversationKey, say?: string) =>
	as(pi, async (ctx) => {
		const feed = await ctx.get(AgentConversation, { session, conversation });
		const read = withTicks(feed, "read")!;
		await until(read.view, (view) => view !== null, ctx);
		const all = async () => JSON.stringify((await read.entries({ limit: 100, order: "ascending" }, ctx)).items);
		if (say === undefined) {
			return all();
		}
		const answers = (text: string) => text.split('"pi.assistant"').length;
		const before = answers(await all());
		await withTicks(feed, "send")!.submit({ parts: [say], whenBusy: "followUp", requestId: uuidv7() }, ctx);
		return eventually(all, (now) => answers(now) > before, "the thread's answer");
	});

const deviceOf = (pi: Pi) =>
	pi.t.host.root(async (ctx) => (await ctx.get(OneThing, { kind: ThisDevice.name })).thing.value as string, context);

const skip = PROJECTS === undefined;
let onMac: SessionId;
let onFly: SessionId;
let thread: ConversationKey;

it("lists a session's threads and its project on the other Pi", { skip }, async () => {
	onMac = await make(mac, "Garden");
	const machine = await deviceOf(mac);
	await change(mac, onMac, { goal: "Grow tomatoes", memory: "- clay soil", files: [{ machine, path: "/plan.md" }] });
	await talk(mac, onMac, "hi");
	await talk(mac, onMac, "start a thread");
	const { open } = await eventually(
		() => threads(mac, onMac),
		(all) => all.open.length === 1,
		"the thread",
	);
	thread = open[0].conversation;
	onFly = await named(fly, "Garden");
	const there = await eventually(
		() => threads(fly, onFly),
		(all) => all.open.length === 1,
		"the thread on fly",
	);
	assert.deepEqual(there, { open: [{ name: "Real thread", conversation: thread }], resolved: [] });
	const now = await eventually(
		() => contextOf(fly, onFly),
		(project) => project !== null,
		"the project on fly",
	);
	// Fly's own device stands for the mac it reaches (`start`).
	assert.deepEqual(
		[now!.goal, now!.memory, now!.files],
		["Grow tomatoes", "- clay soil", [{ machine: await deviceOf(fly), path: "/plan.md" }]],
	);
});

it("goes on with a thread there, and brings its answer back", { skip }, async () => {
	assert.match(await inThread(fly, onFly, thread, "go on, from fly"), /go on, from fly/);
	await eventually(
		() => inThread(mac, onMac, thread),
		(all) => all.includes("go on, from fly"),
		"fly's words on the mac",
	);
	assert.equal((await threads(mac, onMac)).open.length, 1);
});

it("carries a thread resolved and a project changed with nothing said", { skip }, async () => {
	await settle();
	await as(fly, async (ctx) =>
		withTicks(await agentIn(onFly, ctx), "archive")!.archiveAgent({ conversation: thread, archived: true }, ctx),
	);
	await change(fly, onFly, { goal: "Grow beans", files: [] });
	await eventually(
		() => threads(mac, onMac),
		(all) => all.open.length === 0 && all.resolved.length === 1,
		"the thread resolved on the mac",
	);
	const now = await eventually(
		() => contextOf(mac, onMac),
		(project) => project!.goal === "Grow beans",
		"fly's instructions on the mac",
	);
	assert.deepEqual(now!.files, []);
});

it("keeps what both Pis added at once, in one session", { skip }, async () => {
	await settle();
	await Promise.all([
		change(mac, onMac, { memory: "- clay soil\n- from mac" }),
		change(fly, onFly, { memory: "- clay soil\n- from fly" }),
	]);
	for (const [pi, session] of [
		[mac, onMac],
		[fly, onFly],
	] as const) {
		await eventually(
			() => contextOf(pi, session),
			(project) => ["- clay soil", "- from mac", "- from fly"].every((line) => project!.memory.includes(line)),
			"both lines",
		);
	}
	await settle();
	assert.equal((await contextOf(mac, onMac))!.memory, (await contextOf(fly, onFly))!.memory);
	assert.deepEqual([(await sessions(mac)).length, (await sessions(fly)).length], [1, 1]);
});

/** The session's documents: their names and texts. */
const documents = (pi: Pi, session: SessionId) =>
	pi.t.host.root(async (ctx) => {
		const workspace = session as string as WorkspaceId;
		const things = await ctx.get(ThingsList, { workspace, kind: DocumentKind.name, from: "here" });
		const list = await things.list.watch(ctx);
		const rows = list.value.rows.map((row) => ({ thing: idOf(DocumentKind, row)!, name: row.name }));
		await list.stop();
		const read = async ({ thing, name }: (typeof rows)[number]) => {
			const document = await ctx.get(DocumentKind.contract, { workspace, thing });
			return { thing, name, text: (await withTicks(document, "read")!.readText({}, ctx)).markdown };
		};
		return (await Promise.all(rows.map(read))).sort((a, b) => a.name.localeCompare(b.name));
	}, context);
const write = (pi: Pi, session: SessionId, thing: DocumentId, markdown: string) =>
	pi.t.host.root(async (ctx) => {
		const document = await ctx.get(DocumentKind.contract, { workspace: session as string as WorkspaceId, thing });
		await withTicks(document, "write")!.writeText({ markdown }, ctx);
	}, context);

it("carries a document, its pin and its view, and both Pis' edits of it", { skip }, async () => {
	const by = { kind: "person", person: mac.owner.person } as const;
	const input = { markdown: "# Plan\n\nsow\n\nwater\n\nharvest" };
	const { thing } = await mac.t.host.root(
		async (ctx) =>
			makeThing(
				await ctx.get(Things, {}),
				DocumentKind,
				{ workspace: onMac as string as WorkspaceId, name: "Plan", input, by },
				ctx,
			),
		context,
	);
	const artifact = { thing, name: "Plan" };
	await change(mac, onMac, { artifacts: [artifact], views: [{ id: "0000000a", artifact }] });
	const [there] = await eventually(
		() => documents(fly, onFly),
		(all) => all.length === 1,
		"the document on fly",
	);
	assert.deepEqual([there.name, there.text], ["Plan", input.markdown]);
	const pinned = await eventually(
		() => contextOf(fly, onFly),
		(project) => project!.artifacts.length === 1,
		"its pin on fly",
	);
	assert.deepEqual([pinned!.artifacts[0].thing, pinned!.views[0].artifact!.thing], [there.thing, there.thing]);
	await settle();
	// Different lines at once: one text with both.
	await Promise.all([
		write(mac, onMac, thing, "# Plan\n\nsow beans\n\nwater\n\nharvest"),
		write(fly, onFly, there.thing, "# Plan\n\nsow\n\nwater\n\nharvest in June"),
	]);
	const both = "# Plan\n\nsow beans\n\nwater\n\nharvest in June";
	const pis = [
		[mac, onMac],
		[fly, onFly],
	] as const;
	for (const [pi, session] of pis) {
		await eventually(
			() => documents(pi, session),
			(all) => all.length === 1 && all[0].text === both,
			"both edits",
		);
	}
	await settle();
	// The same line at once: both versions, on both Pis.
	await Promise.all([write(mac, onMac, thing, "mac's"), write(fly, onFly, there.thing, "fly's")]);
	for (const [pi, session] of pis) {
		await eventually(
			() => documents(pi, session),
			(all) => all.length === 2 && ["mac's", "fly's"].every((text) => all.some((one) => one.text === text)),
			"both versions",
		);
	}
	await settle();
	const texts = async (pi: Pi, session: SessionId) =>
		(await documents(pi, session)).map(({ name, text }) => [name, text]);
	assert.deepEqual(await texts(mac, onMac), await texts(fly, onFly));
});

it("deletes a document there too, with its pin", { skip }, async () => {
	const all = await documents(fly, onFly);
	const plan = all.find(({ name }) => name === "Plan")!;
	await fly.t.host.root(async (ctx) => (await ctx.get(Things, {})).remove({ thing: plan.thing }, ctx), context);
	await eventually(
		() => documents(mac, onMac),
		(left) => left.length === 1 && left[0].name !== "Plan",
		"the document gone on the mac",
	);
	await settle();
	assert.equal((await documents(fly, onFly)).length, 1);
});

it("stands still when nothing changes", { skip }, async () => {
	await settle();
	const heads = async () =>
		Promise.all(
			["mac", "fly"].map(async (device) => {
				const [name] = await publishedNames(device);
				return (JSON.parse((await published(device)).text(`${name}/head.json`)!) as Head).version;
			}),
		);
	const before = await heads();
	await settle();
	assert.deepEqual(await heads(), before);
	assert.equal(before[0], before[1]);
	assert.deepEqual([mac.t.errors, fly.t.errors], [[], []]);
});
