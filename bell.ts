// One line to the stream service that rings when a stream got something, so nobody has to ask again and again. A
// service without one (the protocol's reference server) is asked by long polls instead (`streams.ts`).

const PING_MS = 30_000;
const AGAIN_MS = 3000;
const OPEN_MS = 10_000;

export class Bell {
	readonly #url: string;
	readonly #headers: Record<string, string>;
	readonly #waiting = new Map<string, Set<() => void>>();
	#socket: WebSocket | undefined;
	#opening: Promise<boolean> | undefined;
	/** Whether the service ever had such a line. */
	#has: boolean | undefined;
	#idle: NodeJS.Timeout | undefined;
	/** Which line this is, and how often each name rang on it. */
	#line = 0;
	#rings = new Map<string, number>();

	constructor(url: string, headers: Record<string, string>) {
		this.#url = `${url.replace(/^http/, "ws")}/`;
		this.#headers = headers;
	}

	/** Whether the line is up, or could be brought up; `false` for a service without one. */
	async up(): Promise<boolean> {
		if (this.#has === false) {
			return false;
		}
		if (this.#socket !== undefined) {
			return true;
		}
		this.#opening ??= this.#open().finally(() => {
			this.#opening = undefined;
		});
		const open = await this.#opening;
		if (!open && this.#has === true) {
			throw new Error("session-sync: the stream service's line is down");
		}
		return open;
	}

	/** Resolves once `name` rings, the line went down, or `signal` aborts. Asked before the read it is to cover. */
	next(name: string, signal: AbortSignal): Promise<void> {
		return new Promise((resolve) => {
			const waiting = this.#waiting.get(name) ?? new Set();
			this.#waiting.set(name, waiting);
			const done = () => {
				waiting.delete(done);
				if (waiting.size === 0 && this.#waiting.get(name) === waiting) {
					this.#waiting.delete(name);
				}
				signal.removeEventListener("abort", done);
				if (this.#waiting.size === 0) {
					this.#rest();
				}
				resolve();
			};
			waiting.add(done);
			signal.addEventListener("abort", done, { once: true });
			if (signal.aborted) {
				done();
			}
		});
	}

	/**
	 * Says the same as before as long as none of `names` rang since, on a line that never went down; `undefined` without
	 * a line, when nobody knows.
	 */
	mark(names: ReadonlyArray<string>): string | undefined {
		if (this.#socket === undefined) {
			return undefined;
		}
		return JSON.stringify([this.#line, names.map((name) => [name, this.#rings.get(name) ?? 0])]);
	}

	#ring(name?: string): void {
		if (name === undefined) {
			this.#rings = new Map();
		} else {
			this.#rings.set(name, (this.#rings.get(name) ?? 0) + 1);
		}
		const names = name === undefined ? [...this.#waiting.keys()] : [name];
		for (const each of names) {
			// A copy: each takes itself out of the set.
			for (const done of Array.from(this.#waiting.get(each) ?? [])) {
				done();
			}
		}
	}

	/** Closes a line nobody waited at for a while, so it holds no process open. */
	#rest(): void {
		clearTimeout(this.#idle);
		this.#idle = setTimeout(() => {
			if (this.#waiting.size === 0) {
				this.#socket?.close();
			}
		}, AGAIN_MS);
		this.#idle.unref();
	}

	#open(): Promise<boolean> {
		return new Promise((resolve) => {
			// Node's own WebSocket takes headers beside the protocols.
			const socket = new WebSocket(this.#url, { headers: this.#headers } as never);
			let heard = Date.now();
			let pings: NodeJS.Timeout | undefined;
			const late = setTimeout(() => socket.close(), OPEN_MS);
			const down = () => {
				clearTimeout(late);
				clearInterval(pings);
				resolve(false);
				// One that never came up says nothing: ringing then would have everyone ask again at once, and again.
				if (this.#socket !== socket) {
					return;
				}
				this.#socket = undefined;
				this.#line++;
				this.#ring();
			};
			socket.onopen = () => {
				clearTimeout(late);
				this.#has = true;
				this.#socket = socket;
				pings = setInterval(() => {
					// A line cut without a word: nothing came since two pings.
					if (Date.now() - heard > 2.5 * PING_MS) {
						socket.close();
						down();
					} else {
						socket.send("ping");
					}
				}, PING_MS);
				pings.unref();
				resolve(true);
			};
			socket.onmessage = ({ data }) => {
				heard = Date.now();
				if (data !== "pong") {
					this.#ring(String(data));
				}
			};
			socket.onerror = down;
			socket.onclose = down;
		});
	}

	/** The service answers and has no such line: it is asked otherwise from now on. */
	none(): void {
		this.#has ??= false;
	}
}
