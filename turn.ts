// What the other Pi does in a session now, read from a copy of its store: what was said since this Pi last had the
// session, the answer as far as it is written, and which tools run. The copy is Pi Roam's own tables, read by name; one
// it doesn't have fails the read, and nothing is shown.

import { DatabaseSync } from "node:sqlite";
import { arr, bool, int, lit, obj, oneOf, opt, type Static, str, union } from "@earendil-works/pi-roam/v1";

const TEXT_MAX = 20_000;
const LINE_MAX = 300;
const ITEMS_MAX = 60;

const Item = union([
	obj({ kind: lit("said"), key: str(), text: str() }),
	obj({ kind: lit("answer"), key: str(), text: str() }),
	obj({ kind: lit("tool"), key: str(), name: str(), about: str(), state: oneOf("running", "done", "failed") }),
]);

/** One thing in a turn: what a person said, what the agent wrote, or a tool it called. */
export type Item = Static<typeof Item>;

/**
 * A turn on the other Pi: its name, whether it is heard from, what it does and what came of it so far, oldest first;
 * `more`: earlier things are left out.
 */
export const Turn = obj({
	device: str(),
	state: oneOf("working", "arriving", "offline"),
	doing: oneOf("thinking", "writing", "tools"),
	items: arr(Item),
	more: opt(bool()),
	entry: int(),
});
export type Turn = Static<typeof Turn>;

type Block = {
	readonly type: string;
	readonly text?: string;
	readonly id?: string;
	readonly name?: string;
	readonly arguments?: unknown;
};
type Message = {
	readonly role?: string;
	readonly content?: string | readonly Block[];
	readonly toolCallId?: string;
	readonly isError?: boolean;
};
type Live = {
	readonly generation?: { readonly message?: Message };
	readonly tools?: readonly { readonly callId: string; readonly status: string }[];
};

/** What happened in the main conversation of the store `file` after entry `since`. */
export function readTurn(file: string, since: number): Pick<Turn, "doing" | "items" | "more" | "entry"> {
	const store = new DatabaseSync(file, { readOnly: true, timeout: 2000 });
	try {
		const rows = store
			.prepare(
				`SELECT id, record FROM "pi.harness.durable:entries" WHERE id > ? AND conversation_id =
				(SELECT min(id) FROM "pi.harness.durable:conversations") ORDER BY id`,
			)
			.all(since) as { id: number; record: string }[];
		const { entry } = store
			.prepare(`SELECT coalesce(max(id), 0) AS entry FROM "pi.harness.durable:entries"`)
			.get() as {
			entry: number;
		};
		const entries = rows.map(({ id, record }) => ({
			id,
			...(JSON.parse(record) as { kind: string; model?: Message[] }),
		}));
		return { ...told(entries, liveOf(store)), entry };
	} finally {
		store.close();
	}
}

/** The main conversation's `pi.live`: its newest whole value with what changed since. */
function liveOf(store: DatabaseSync): Live {
	const rows = store
		.prepare(
			`SELECT r.kind, r.content FROM chord_revisions r JOIN chord_documents d ON d.id = r.document_id
			WHERE d.kind = 'pi.live' AND d.retired_at IS NULL AND d.namespace =
			'conversation:' || (SELECT min(id) FROM "pi.harness.durable:conversations") ORDER BY r.seq`,
		)
		.all() as { kind: "base" | "delta"; content: string }[];
	let value: unknown = {};
	for (const { kind, content } of rows)
		value = kind === "base" ? JSON.parse(content) : changed(value, JSON.parse(content) as Op[]);
	return value as Live;
}

type Path = readonly (string | number)[];
type Op =
	| readonly ["r", unknown]
	| readonly ["s", Path, unknown]
	| readonly ["d", Path]
	| readonly ["a", Path, string]
	| readonly ["t", Path, number]
	| readonly ["p", Path, number, number, readonly unknown[]]
	| readonly ["m", Path, readonly number[]];

/** `value` after `ops`, Chord Delta's operations as a store keeps them; `value` itself is changed. */
export function changed(value: unknown, ops: readonly Op[]): unknown {
	let root = value;
	const at = (path: Path) =>
		path.reduce<unknown>((here, key) => (here as Record<string | number, unknown>)[key], root);
	for (const op of ops) {
		if (op[0] === "r") {
			root = op[1];
			continue;
		}
		const path = op[1];
		if (op[0] === "p") {
			(at(path) as unknown[]).splice(op[2], op[3], ...op[4]);
			continue;
		}
		if (op[0] === "m") {
			const list = at(path) as unknown[];
			const before = [...list];
			op[2].forEach((from, to) => {
				list[to] = before[from];
			});
			continue;
		}
		const holder = at(path.slice(0, -1)) as Record<string | number, unknown>;
		const key = path.at(-1)!;
		if (op[0] === "s") holder[key] = op[2];
		else if (op[0] === "a") holder[key] = `${holder[key]}${op[2]}`;
		else if (op[0] === "t") holder[key] = String(holder[key]).slice(op[2]);
		else if (Array.isArray(holder)) holder.splice(key as number, 1);
		else delete holder[key];
	}
	return root;
}

/** The turn `entries` and `live` make. */
export function told(
	entries: readonly { readonly id: number; readonly kind: string; readonly model?: readonly Message[] }[],
	live: Live,
): Pick<Turn, "doing" | "items" | "more"> {
	const items: Item[] = [];
	const tools = new Map<string, number>();
	const answer = (message: Message, key: string) => {
		blocks(message).forEach((block, index) => {
			if (block.type === "text" && block.text?.trim())
				items.push({ kind: "answer", key: `${key}:${index}`, text: cut(block.text, TEXT_MAX) });
			if (block.type !== "toolCall" || block.id === undefined) return;
			tools.set(block.id, items.length);
			const about = aboutOf(block.arguments);
			items.push({ kind: "tool", key: block.id, name: cut(block.name ?? "", 100), about, state: "running" });
		});
	};
	const ends = (call: string, state: "done" | "failed") => {
		const at = tools.get(call);
		const item = at === undefined ? undefined : items[at];
		if (item?.kind === "tool") items[at!] = { ...item, state };
	};
	for (const { id, kind, model } of entries)
		for (const message of model ?? []) {
			if (kind === "pi.harness.input") {
				const text = saidIn(message);
				if (text !== "") items.push({ kind: "said", key: `${id}`, text });
			} else if (kind === "pi.assistant") answer(message, `${id}`);
			else if (kind === "pi.tool-result" && message.toolCallId !== undefined)
				ends(message.toolCallId, message.isError === true ? "failed" : "done");
		}
	const written = live.generation?.message;
	if (written !== undefined) answer(written, "now");
	for (const { callId, status } of live.tools ?? [])
		if (status === "done" && running(items, tools, callId)) ends(callId, "done");
	const last = items.at(-1);
	const working = items.some((item) => item.kind === "tool" && item.state === "running");
	return {
		doing: working ? "tools" : written !== undefined && last?.kind === "answer" ? "writing" : "thinking",
		items: items.slice(-ITEMS_MAX),
		...(items.length > ITEMS_MAX ? { more: true } : {}),
	};
}

function running(items: readonly Item[], tools: ReadonlyMap<string, number>, call: string): boolean {
	const item = items[tools.get(call) ?? -1];
	return item?.kind === "tool" && item.state === "running";
}

const blocks = ({ content }: Message): readonly Block[] =>
	typeof content === "string" ? [{ type: "text", text: content }] : (content ?? []);

/** What a person said in an input: its texts but the blocks Pi puts around them (who sent it, the mentions). */
function saidIn(message: Message): string {
	const texts = blocks(message).flatMap(({ type, text }) => (type === "text" && text !== undefined ? [text] : []));
	return cut(
		texts
			.filter((text) => !/^<(sender|chat|mention)\b/.test(text))
			.join("\n")
			.trim(),
		TEXT_MAX,
	);
}

/** The one argument that says most of a tool's call: its command or path, else its first text. */
function aboutOf(args: unknown): string {
	if (args === null || typeof args !== "object") return "";
	const given = args as Record<string, unknown>;
	const text = [given.command, given.path, given.query, ...Object.values(given)].find(
		(value) => typeof value === "string",
	);
	return cut(((text as string | undefined) ?? "").split("\n")[0]!.trim(), LINE_MAX);
}

const cut = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
