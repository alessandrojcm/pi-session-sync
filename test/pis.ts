// Two real Pi servers with the plugin, syncing through one stream service by themselves, for tests that only act and wait.
import { setTimeout as sleep } from "node:timers/promises";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import type { IncomingMessage, Server } from "node:http";
import { request as secure } from "node:https";
import { connect } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { connect as connectSecure } from "node:tls";
import { DurableStreamTestServer } from "@durable-streams/server";
import {
	BACKGROUND_CONTEXT as context,
	idOf,
	sessionOf,
	ThingsList,
	until,
	uuidv7,
	Workspace,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import type { Ctx, PiRoamPrincipal, SessionId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { makeWorkspace, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	ids,
	owner as ownerOf,
	TEST_MODEL_PROVIDER,
	testModelProvider,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import type { PagePerson, TestServer } from "@earendil-works/pi-roam/v1/testing";
import { Files } from "../files.ts";
import { Streams } from "../streams.ts";

/** A copy of the test model provider whose models write slowly, to see an answer grow. */
const SLOW = process.env.SLOW_MODEL;

export type Pi = {
	t: TestServer;
	owner: PagePerson;
	root: WorkspaceId;
	model: { provider: never; model: never; thinking: "off" };
};

/** The service both reach, as a third party sees it. */
let service: DurableStreamTestServer | undefined;
/** Each Pi's own line to it. */
const lines: { mac?: Line; fly?: Line } = {};
let space: string;
/** `STREAMS`: another service to test with, such as `service/` run by wrangler, that lets `test` in. */
export const outside = process.env.STREAMS;
export const streams = (device: "mac" | "fly" = "mac") => ({
	url: `${lines[device]!.address}/${space}`,
	token: process.env.STREAMS_TOKEN ?? "test",
	key: "a key only the two Pis have",
});
export let mac: Pi;
export let fly: Pi;

async function start(
	device: "mac" | "fly",
	peer: string,
	plugins: ReadonlyArray<string>,
	script: ReadonlyArray<string>,
	reaches: string,
): Promise<Pi> {
	const t = await testServer(
		{
			plugins: [...(SLOW === undefined ? [TEST_MODEL_PROVIDER] : []), ...plugins],
			...(SLOW === undefined ? {} : { shipped: [SLOW] }),
			idleMs: 2000,
		},
		context,
	);
	const owner = await ownerOf(t, context);
	const root = await t.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
	const answers = Array.from({ length: 20 }, (_, i) => `${device} answer ${i + 1}`);
	const provider = await testModelProvider(
		t,
		{ workspace: root, by: owner, script: [...script, ...answers] },
		context,
	);
	// Both run on this computer: its own device stands for the other Pi's, as a machine it `reaches`.
	const machine =
		device === reaches
			? await t.host.root(
					async (ctx) =>
						(await until(
							(await ctx.get(OneThing, { kind: ThisDevice.name })).thing,
							(thing) => thing !== "",
							ctx,
						)) as string,
					context,
				)
			: undefined;
	await mkdir(join(t.home, ".config", "pi"), { recursive: true });
	await writeFile(
		join(t.home, ".config", "pi", "session-sync.json"),
		JSON.stringify({
			device,
			peer,
			streams: streams(device),
			aliveMs: 1000,
			everyMs: Number(process.env.EVERY_MS ?? 300),
			...(machine === undefined ? {} : { peerMachine: machine }),
		}),
	);
	return {
		t,
		owner,
		root,
		model: { provider: provider as never, model: ids.model("faux-1") as never, thinking: "off" },
	};
}

/** What `device` published, as the other Pi reads it. */
export async function published(device: string): Promise<Files> {
	const files = new Files(new Streams(streams()), device);
	await files.refresh();
	return files;
}

/** The names of the sessions `device` published. */
export const publishedNames = async (device: string) =>
	(await published(device))
		.paths()
		.flatMap((path) => (path.endsWith("/head.json") ? [path.slice(0, -"/head.json".length)] : []));

/** A few passes: what is said once a thing stood still for one is said by then. */
const QUIET_MS = 1500;

const ROOT = join(import.meta.dirname, "..");

/** Starts both, with `plugins` beside this one; each one's model says `script` first, then numbers its answers. */
/** `reaches`: which of them reaches the other's disk. */
export async function begin(
	plugins: ReadonlyArray<string> = [],
	script: ReadonlyArray<string> = [],
	reaches: "mac" | "fly" = "fly",
): Promise<void> {
	if (outside === undefined) {
		service = new DurableStreamTestServer({ port: 0 });
	}
	const to = outside ?? (await service!.start());
	space = uuidv7();
	lines.mac = await new Line(to).open();
	lines.fly = await new Line(to).open();
	fly = await start("fly", "mac", [ROOT, ...plugins], script, reaches);
	mac = await start("mac", "fly", [ROOT, ...plugins], script, reaches);
}

export async function end(): Promise<void> {
	await fly?.t.close(context);
	await mac?.t.close(context);
	for (const line of Object.values(lines)) {
		line.close();
	}
	await service?.stop();
}

/** A line to the service at `to` that a test can cut. */
class Line {
	address = "";
	down = false;
	/** How often the service lost everything: each time, all is at another place in it. */
	lost = 0;
	/** The token it lets in from now on, once it was changed. */
	token: string | undefined;
	readonly #server: Server;
	readonly #sockets = new Set<Duplex>();

	constructor(to: string) {
		this.#server = createServer((asked, answer) => {
			if (this.down) {
				return void asked.socket.destroy();
			}
			if (!this.#letsIn(asked)) {
				return void answer.writeHead(401).end();
			}
			const { method, headers } = asked;
			const url = this.#place(asked.url!);
			if (method !== "GET" && method !== "HEAD") {
				written = Date.now();
			}
			const ask = to.startsWith("https:") ? secure : request;
			const on = ask(`${to}${url}`, { method, headers: { ...headers, host: new URL(to).host } }, (got) => {
				answer.writeHead(got.statusCode!, got.headers);
				got.pipe(answer);
			});
			on.on("error", () => answer.destroy());
			answer.on("close", () => on.destroy());
			asked.pipe(on);
		});
		// The line that rings, as it is.
		this.#server.on("upgrade", (asked, socket) => {
			if (this.down || !this.#letsIn(asked)) {
				return void socket.destroy();
			}
			const { hostname, host, port, protocol } = new URL(to);
			const begin = () => {
				const headers = Object.entries({ ...asked.headers, host }).map(([name, value]) => `${name}: ${value}`);
				on.write(`GET ${this.#place(asked.url!)} HTTP/1.1\r\n${headers.join("\r\n")}\r\n\r\n`);
				socket.pipe(on).pipe(socket);
			};
			const on =
				protocol === "https:"
					? connectSecure({ host: hostname, port: 443, servername: hostname }, begin)
					: connect(Number(port), hostname, begin);
			this.#sockets.add(socket);
			for (const end of [on, socket]) {
				end.on("error", () => {});
				end.on("close", () => {
					on.destroy();
					socket.destroy();
					this.#sockets.delete(socket);
				});
			}
		});
	}

	/** Whether `asked` has the token; the service itself goes on with the first one. */
	#letsIn({ headers }: IncomingMessage): boolean {
		const lets = this.token === undefined || headers.authorization === `Bearer ${this.token}`;
		headers.authorization = `Bearer ${streams().token}`;
		return lets;
	}

	#place(url: string): string {
		return this.lost === 0 ? url : url.replace(/^\/[^/]*/, (space) => `${space}-${this.lost}`);
	}

	async open(): Promise<this> {
		await once(this.#server.listen(0, "127.0.0.1"), "listening");
		this.address = `http://127.0.0.1:${(this.#server.address() as { port: number }).port}`;
		return this;
	}

	cut(): void {
		this.down = true;
		this.#server.closeAllConnections();
		for (const socket of this.#sockets) {
			socket.destroy();
		}
	}

	close(): void {
		this.cut();
		this.#server.close();
	}
}

/** The service begins anew with nothing, whoever listened to it cut off. */
export function loseEverything(): void {
	const back = cutOff("mac", "fly");
	for (const line of Object.values(lines)) {
		line.lost++;
	}
	back();
}

/** Another token, another key and an empty service, as when they were read by someone; each Pi's settings after it. */
export async function changeSecrets(token: string, key: string): Promise<void> {
	for (const line of Object.values(lines)) {
		line.token = token;
	}
	loseEverything();
	for (const { t } of [mac, fly]) {
		const file = join(t.home, ".config", "pi", "session-sync.json");
		const settings = JSON.parse(await readFile(file, "utf8")) as { streams: object };
		const print = (text: string) => ({ command: [process.execPath, "-p", JSON.stringify(text)] });
		const changed = { ...settings, streams: { ...settings.streams, token: print(token), key: print(key) } };
		await writeFile(file, JSON.stringify(changed));
	}
}

/** What the lists show of `session`: `working` is the sidebar's mark. */
export const attentionOf = (pi: Pi, session: SessionId) =>
	pi.t.host.root(
		async (ctx) => (await (await ctx.get(Things, {})).factsOf({ rows: [session] }, ctx))[0]?.attention,
		context,
	);

/** Cuts `devices` off from the service; what it answers joins them again. */
export function cutOff(...devices: Array<"mac" | "fly">): () => void {
	const cut = devices.map((device) => lines[device]!);
	for (const line of cut) {
		line.cut();
	}
	return () => {
		for (const line of cut) {
			line.down = false;
		}
	};
}

export async function restartMac(): Promise<void> {
	mac = { ...mac, t: await mac.t.restart(context) };
}

export const as = async <T>(pi: Pi, fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>) =>
	(await pi.t.client(pi.owner, context)).root(fn, context);

export const make = (pi: Pi, name: string, workspace = pi.root) =>
	pi.t.host.root(async (ctx) => {
		const by = { kind: "person", person: pi.owner.person } as const;
		const input = { model: pi.model };
		return sessionOf(
			(await makeWorkspace(await ctx.get(Things, {}), SessionWorkspace, { workspace, name, input, by }, ctx))
				.workspace,
		);
	}, context);

export const project = (pi: Pi, name: string, folder: string) =>
	pi.t.host.root(async (ctx) => {
		const by = { kind: "person", person: pi.owner.person } as const;
		const input = { folder: ids.folder(folder) };
		return (await makeWorkspace(await ctx.get(Things, {}), Project, { workspace: pi.root, name, input, by }, ctx))
			.workspace;
	}, context);

/** Where the session's agent works. */
export const folderOf = (pi: Pi, session: SessionId) =>
	as(pi, async (ctx) => {
		const things = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
		const { rows } = await until(things.list, (list) => list.rows.length > 0, ctx);
		const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, rows[0])! });
		return agent.location.value?.folder;
	});

export const move = (pi: Pi, session: SessionId, from: WorkspaceId, to: WorkspaceId) =>
	as(pi, async (ctx) =>
		withTicks(await ctx.get(Workspace, { workspace: from }), "move")!.moveWorkspace(
			{ workspace: session as string as WorkspaceId, to },
			ctx,
		),
	);

/** The sessions the owner sees, by title. */
export const sessions = (pi: Pi, workspace = pi.root) =>
	as(pi, async (ctx) => {
		const place = await ctx.get(Workspace, { workspace });
		const rows = await place.children.watch(ctx);
		const found = rows.value.rows.map((row) => row as unknown as { workspace: WorkspaceId; name: string });
		await rows.stop();
		return found
			.map(({ workspace, name }) => ({ id: sessionOf(workspace), name }))
			.sort((a, b) => a.name.localeCompare(b.name));
	});

/** What was said in the session; with `text`, says it first and waits for the answer. */
export const talk = async (pi: Pi, session: SessionId, text?: string): Promise<Array<string>> => {
	for (;;) {
		try {
			return await talkOnce(pi, session, text);
		} catch (error) {
			// A read while a pull restarts the worker: its link closed, and the next one opens. A message is sent once.
			if (text !== undefined || (error as { code?: unknown }).code !== "unavailable") {
				throw error;
			}
		}
	}
};
const talkOnce = (pi: Pi, session: SessionId, text?: string): Promise<Array<string>> =>
	as(pi, async (ctx) => {
		const things = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
		const { rows } = await until(things.list, (list) => list.rows.length > 0, ctx);
		const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, rows[0])! });
		const main = (await until(agent.main, (key) => key !== null, ctx))!;
		const feed = await ctx.get(AgentConversation, { session, conversation: main });
		const read = withTicks(feed, "read")!;
		await until(read.view, (view) => view !== null, ctx);
		const said = async () => {
			const { items } = await read.entries({ limit: 100, order: "ascending" }, ctx);
			return (items as Array<{ kind: string; model?: unknown; data?: unknown }>)
				.filter(({ kind }) => kind === "pi.assistant" || kind === "pi.harness.input")
				.map(
					(entry) => [...JSON.stringify(entry).matchAll(/"text":"((?:[^"\\]|\\.)*)"/g)].at(-1)?.[1] ?? "(no text)",
				);
		};
		if (text === undefined) {
			return said();
		}
		const earlier = (await said()).length;
		await withTicks(feed, "send")!.submit({ parts: [text], whenBusy: "followUp", requestId: uuidv7() }, ctx);
		return eventually(said, (now) => now.length >= earlier + 2, `an answer to ${text}`);
	});

export async function eventually<T>(look: () => Promise<T>, done: (value: T) => boolean, what: string): Promise<T> {
	let last: T | undefined;
	// By looks, not by the clock: that goes on while the machine sleeps, and the Pis don't.
	for (let looks = 0; looks < 300; looks++) {
		await sleep(looks === 0 ? 0 : 100);
		last = await look();
		if (done(last)) {
			return last;
		}
	}
	throw new Error(
		`waited 30 s for ${what}; last: ${JSON.stringify(last)}; errors: ${JSON.stringify([fly.t.errors, mac.t.errors]).slice(0, 2000)}`,
	);
}

export const named = async (pi: Pi, name: string) =>
	(
		await eventually(
			() => sessions(pi),
			(all) => all.some((s) => s.name === name),
			`a session ${name}`,
		)
	).find((s) => s.name === name)!.id;
export const heard = (pi: Pi, session: SessionId, text: string) =>
	eventually(
		() => talk(pi, session),
		(said) => said.includes(text),
		text,
	);
/** When a Pi last wrote to the service. */
let written = 0;
/** Until neither Pi had anything to say for a few passes. */
export const settle = async () => {
	written = Date.now();
	while (Date.now() - written < QUIET_MS) {
		await sleep(100);
	}
};
