// The stream service both Pis reach: the part of the Durable Streams protocol the plugin uses (create, append, read,
// delete; https://durablestreams.com), kept in one Durable Object. What it keeps is encrypted by the Pis.
//
// Instead of long polls, which would keep the object running and billed, a WebSocket at `/` (or at `<folder>/`)
// tells the name (in that folder) of each stream that got something. The object sleeps while nothing is appended, its sockets staying open.
//
// One object for all streams: they are one person's few Pis, and one line to listen at.

import { DurableObject } from "cloudflare:workers";

const JSON_TYPE = "application/json";
/** At most this much in one answer, but one message at least. */
const PAGE = 4 * 1024 * 1024;
const START = "-1";

export class StreamStore extends DurableObject {
	constructor(ctx, env) {
		super(ctx, env);
		ctx.storage.sql.exec(`
			CREATE TABLE IF NOT EXISTS streams (name TEXT PRIMARY KEY, type TEXT NOT NULL);
			CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, stream TEXT NOT NULL, body BLOB NOT NULL);
			CREATE INDEX IF NOT EXISTS by_stream ON messages (stream, id);
		`);
		// Answered without waking the object.
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
	}

	async fetch(request) {
		const url = new URL(request.url);
		const name = decodeURIComponent(url.pathname.slice(1));
		if (name === "" && request.method === "DELETE") {
			return this.#clear();
		}
		if (name === "" || name.endsWith("/")) {
			return this.#listen(request, name);
		}
		const sql = this.ctx.storage.sql;
		const found = sql.exec("SELECT type FROM streams WHERE name = ?", name).toArray()[0];
		switch (request.method) {
			case "PUT": {
				const type = request.headers.get("content-type") ?? "application/octet-stream";
				if (found !== undefined) {
					return answer(found.type === type ? 200 : 409, this.#tail(name));
				}
				sql.exec("INSERT INTO streams (name, type) VALUES (?, ?)", name, type);
				return answer(201, this.#tail(name));
			}
			case "POST": {
				if (found === undefined) {
					return answer(404);
				}
				if (request.headers.get("content-type") !== found.type) {
					return answer(409);
				}
				const body = await request.arrayBuffer();
				if (body.byteLength === 0) {
					return answer(400);
				}
				let messages = [body];
				if (found.type === JSON_TYPE) {
					const items = JSON.parse(new TextDecoder().decode(body));
					const encoder = new TextEncoder();
					messages = (Array.isArray(items) ? items : [items]).map((item) => encoder.encode(JSON.stringify(item)));
				}
				// Read again: the body took a while, and the stream may be gone since.
				const there = this.ctx.storage.transactionSync(() => {
					if (sql.exec("SELECT 1 FROM streams WHERE name = ?", name).toArray().length === 0) {
						return false;
					}
					for (const message of messages) {
						sql.exec("INSERT INTO messages (stream, body) VALUES (?, ?)", name, message);
					}
					return true;
				});
				if (!there) {
					return answer(404);
				}
				this.#ring(name);
				return answer(204, this.#tail(name));
			}
			case "HEAD":
				return answer(found === undefined ? 404 : 200, this.#tail(name));
			case "GET": {
				if (found === undefined) {
					return answer(404);
				}
				if (url.searchParams.has("live")) {
					return answer(501);
				}
				return this.#read(name, found.type, url.searchParams.get("offset") ?? START);
			}
			case "DELETE": {
				if (found === undefined) {
					return answer(404);
				}
				this.ctx.storage.transactionSync(() => {
					sql.exec("DELETE FROM messages WHERE stream = ?", name);
					sql.exec("DELETE FROM streams WHERE name = ?", name);
				});
				this.#ring(name);
				return answer(204);
			}
		}
		return answer(405);
	}

	webSocketMessage() {}

	webSocketClose(socket, code) {
		// 1005 and 1006 say that there was no code; neither may be sent.
		socket.close(code === 1005 || code === 1006 ? 1000 : code);
	}

	/** Throws everything away: what is there can't be read once the Pis have a new key. They tell it all again. */
	#clear() {
		this.ctx.storage.transactionSync(() => {
			// The numbers go on from where they are: an offset a Pi still has never means something new.
			this.ctx.storage.sql.exec("DELETE FROM messages");
			this.ctx.storage.sql.exec("DELETE FROM streams");
		});
		for (const socket of this.ctx.getWebSockets()) {
			socket.close(1000);
		}
		return answer(204);
	}

	#listen(request, folder) {
		if (request.headers.get("upgrade") !== "websocket") {
			return answer(426);
		}
		const [theirs, ours] = Object.values(new WebSocketPair());
		this.ctx.acceptWebSocket(ours);
		ours.serializeAttachment(folder);
		return new Response(null, { status: 101, webSocket: theirs });
	}

	#ring(name) {
		for (const socket of this.ctx.getWebSockets()) {
			try {
				const folder = socket.deserializeAttachment() ?? "";
				if (name.startsWith(folder)) {
					socket.send(name.slice(folder.length));
				}
			} catch {
				// Gone: its Pi reads anew when it is back.
			}
		}
	}

	#read(name, type, offset) {
		const after = Number(offset);
		if (!Number.isSafeInteger(after)) {
			return answer(400);
		}
		const parts = [];
		let size = 0;
		let last = Math.max(after, 0);
		let more = false;
		for (const { id, body } of this.ctx.storage.sql.exec(
			"SELECT id, body FROM messages WHERE stream = ? AND id > ? ORDER BY id",
			name,
			after,
		)) {
			if (size > 0 && size + body.byteLength > PAGE) {
				more = true;
				break;
			}
			parts.push(new Uint8Array(body));
			size += body.byteLength;
			last = id;
		}
		const comma = new TextEncoder().encode(",");
		const body =
			type === JSON_TYPE
				? new Blob(["[", ...parts.flatMap((part, i) => (i === 0 ? [part] : [comma, part])), "]"])
				: new Blob(parts);
		return new Response(body, {
			headers: {
				"content-type": type,
				"cache-control": "no-store",
				"stream-next-offset": String(last),
				...(more ? {} : { "stream-up-to-date": "true" }),
			},
		});
	}

	#tail(name) {
		const row = this.ctx.storage.sql.exec("SELECT max(id) AS id FROM messages WHERE stream = ?", name).one();
		return String(row.id ?? 0);
	}
}

const answer = (status, next) =>
	new Response(null, {
		status,
		headers: { "cache-control": "no-store", ...(next === undefined ? {} : { "stream-next-offset": next }) },
	});

/** Whether the request brings the token, told in the same time whatever it brings. */
async function letIn(request, token) {
	if (!token) {
		return false;
	}
	const digest = (text) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	const [given, wanted] = await Promise.all([
		digest(request.headers.get("authorization") ?? ""),
		digest(`Bearer ${token}`),
	]);
	return crypto.subtle.timingSafeEqual(given, wanted);
}

export default {
	async fetch(request, env) {
		if (!(await letIn(request, env.TOKEN))) {
			return answer(401);
		}
		return env.STREAMS.getByName("pis").fetch(request);
	},
};
