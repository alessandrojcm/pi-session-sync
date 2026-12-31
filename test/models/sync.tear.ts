// One session on two Pis that talk, rename and sync in any order: `decide` as `server.ts` carries it out, on sessions
// that are only a title and what was said. What a step does here follows `#one`, `#settled`, `#publish`, `#pull` and
// `#adopt`, in the order they save things: a Pi may stop after any of them.

import { assert, choice, host, test } from "@anomaly/tear/mbt";
import type { Choice } from "@anomaly/tear/mbt";
import { decide, lineage } from "../../versions.ts";
import type { Head, Link } from "../../versions.ts";

type Name = "fly" | "mac";
type Act =
	| { op: "say"; pi: Name }
	| { op: "rename"; pi: Name }
	| { op: "look"; pi: Name }
	| { op: "sync"; pi: Name }
	| { op: "stop"; pi: Name; after: number }
	| { op: "lose" }
	| { op: "settle" };
type Session = { id: string; title: string; said: Array<string> };
type Published = { heads: Map<string, Head>; bodies: Map<string, Array<string>> };
type Seen = Map<string, Head>;

/**
 * Leaves out what was found and is not fixed yet, to look past it: a session written in between a stop and the next pass,
 * and a service that loses everything around a stop.
 */
const KNOWN = process.env.KNOWN !== undefined;

class Pi {
	readonly sessions: Array<Session> = [];
	readonly links = new Map<string, Link>();
	published: Published = { heads: new Map(), bodies: new Map() };
	/** What the other Pi had published when this one last looked. */
	seen: Seen = new Map();
	/** After how many saved things it stops; `undefined`: it doesn't. */
	stopsAfter: number | undefined;
	readonly name: Name;
	readonly world: World;
	constructor(name: Name, world: World) {
		this.name = name;
		this.world = world;
	}

	get other(): Pi {
		return this.world.pis[this.name === "mac" ? "fly" : "mac"];
	}

	look(): void {
		this.seen = new Map(this.other.published.heads);
	}

	/** One pass with what was seen; a session whose snapshot is gone by now is left for the next one. */
	sync(): void {
		for (const session of [...this.sessions]) {
			const name = [...this.links].find(([, link]) => link.session === session.id)?.[0] ?? this.#add(session.id);
			this.#guard(() => this.#one(name, session, this.seen.get(name) ?? null));
		}
		for (const [name, head] of this.seen) {
			if (!this.links.has(name)) {
				this.#guard(() => this.#adopt(name, head));
			}
		}
	}

	/** One thing saved for good. */
	#saved(): void {
		if (this.stopsAfter !== undefined && this.stopsAfter-- === 0) {
			throw new Error("stopped");
		}
	}

	#link(name: string, link: Link): void {
		this.links.set(name, link);
		this.#saved();
	}

	/** What was under way when it stopped: finished, or forgotten. */
	#settled(name: string, session: Session, theirs: Head | null): Link {
		const { doing, ...before } = this.links.get(name)!;
		if (doing === undefined) {
			return before;
		}
		if (doing.kind === "publish") {
			const done = this.published.heads.get(name)?.version === doing.head.version;
			this.#link(name, done ? { ...before, head: doing.head, entry: doing.entry } : before);
		} else {
			const entry = session.said.length;
			if (theirs !== null && entry === doing.head.entry && entry !== before.entry) {
				this.#acknowledge(name, session, doing.head);
			} else {
				this.#link(name, before);
			}
		}
		return this.links.get(name)!;
	}

	#guard(step: () => void): void {
		try {
			step();
		} catch (error) {
			if (!(error instanceof Error) || error.message !== "missing") {
				throw error;
			}
		}
	}

	#add(session: string): string {
		const name = this.world.id("name");
		this.links.set(name, { session, head: null, entry: 0 });
		return name;
	}

	#one(name: string, session: Session, theirs: Head | null): void {
		const link = this.#settled(name, session, theirs);
		const news = session.said.length > link.entry;
		switch (decide({ mine: link.head, news, theirs, device: this.name, peer: this.other.name })) {
			case "nothing":
				if (link.head === null) {
					return;
				}
				if (!this.published.heads.has(name)) {
					this.#put(name, link.head, link.head.by === this.name ? session.said : undefined);
				}
				if (link.head.title !== session.title) {
					this.#publish(name, session, link);
				}
				return;
			case "publish":
				if (session.said.length > 0) {
					this.#publish(name, session, link);
				}
				return;
			case "pull": {
				const head = theirs!;
				if (link.head === null || head.entry !== link.head.entry) {
					const said = this.#body(name, head);
					this.#link(name, { ...link, doing: { kind: "pull", head } });
					session.said = said;
					this.#saved();
				}
				const base = link.head !== null && head.before.includes(link.head.version) ? link.head.title : undefined;
				if (head.title !== session.title && head.title !== base) {
					session.title = head.title;
				}
				this.#acknowledge(name, session, head);
				return;
			}
			case "split":
				this.links.delete(name);
				this.#saved();
				this.#add(session.id);
				this.#saved();
				session.title = `${session.title} (${this.name})`;
				this.#adopt(name, theirs!);
		}
	}

	#publish(name: string, { id, title, said }: Session, link: Link): void {
		const only = link.head !== null && said.length === link.entry;
		const version = this.world.id("v");
		const head: Head = {
			version,
			before: lineage(link.head),
			by: this.name,
			entry: only ? link.head.entry : said.length,
			title,
			content: only ? (link.head.content ?? link.head.version) : version,
			model: null,
			release: "",
			at: 0,
		};
		this.#link(name, { ...link, doing: { kind: "publish", head, entry: said.length } });
		this.#put(name, head, said);
		this.#link(name, { session: id, head, entry: said.length });
	}

	#adopt(name: string, head: Head): void {
		const said = this.#body(name, head);
		const session: Session = { id: this.world.id("session"), title: head.title, said: [] };
		this.sessions.push(session);
		this.#saved();
		this.#link(name, { session: session.id, head: null, entry: 0, doing: { kind: "pull", head } });
		session.said = said;
		this.#saved();
		this.#acknowledge(name, session, head);
	}

	#acknowledge(name: string, session: Session, head: Head): void {
		this.#put(name, head, undefined);
		this.#link(name, { session: session.id, head, entry: head.entry });
	}

	#put(name: string, head: Head, said: Array<string> | undefined): void {
		if (said !== undefined) {
			this.published.bodies.set(`${name}/${head.version}`, [...said]);
		}
		for (const key of this.published.bodies.keys()) {
			if (key.startsWith(`${name}/`) && key !== `${name}/${head.version}`) {
				this.published.bodies.delete(key);
			}
		}
		this.published.heads.set(name, head);
		this.#saved();
	}

	#body(name: string, head: Head): Array<string> {
		const by = this.world.pis[head.by as Name];
		const said = by.published.bodies.get(`${name}/${head.version}`);
		if (said === undefined) {
			throw new Error("missing");
		}
		return [...said];
	}
}

class World {
	#count = 0;
	readonly pis: Record<Name, Pi> = { mac: new Pi("mac", this), fly: new Pi("fly", this) };
	readonly said: Array<string> = [];
	/** Whether something was ever said on a Pi that lacked what was said on the other one. */
	apart = false;

	constructor() {
		this.pis.mac.sessions.push({ id: this.id("session"), title: "Trip", said: ["hello"] });
		this.said.push("hello");
	}

	id(kind: string): string {
		return `${kind}${++this.#count}`;
	}

	say(pi: Pi): void {
		const session = pi.sessions.find(({ said }) => said.length > 0);
		if (session === undefined || (KNOWN && [...pi.links.values()].some(({ doing }) => doing !== undefined))) {
			return;
		}
		const words = `${pi.name} ${this.id("said")}`;
		const here = new Set(pi.sessions.flatMap(({ said }) => said));
		this.apart ||= pi.other.sessions.some(({ said }) => said.some((one) => !here.has(one)));
		session.said.push(words);
		this.said.push(words);
	}

	/** Both sync until nothing moves; whether that came to pass. */
	settle(): boolean {
		for (let round = 0; round < 12; round++) {
			const before = JSON.stringify([this.held("mac"), this.held("fly"), this.#versions()]);
			for (const pi of [this.pis.mac, this.pis.fly]) {
				pi.look();
				pi.sync();
			}
			if (before === JSON.stringify([this.held("mac"), this.held("fly"), this.#versions()])) {
				return true;
			}
		}
		return false;
	}

	/** All that the next pass goes by. */
	#versions() {
		return [this.pis.mac, this.pis.fly].map((pi) => [[...pi.published.heads], [...pi.links]]);
	}

	held(name: Name): Array<string> {
		// An empty one is what a Pi leaves that stopped between making a session and noting which it is.
		return this.pis[name].sessions
			.filter(({ said }) => said.length > 0)
			.map(({ title, said }) => `${title}: ${said.join(", ")}`)
			.sort();
	}
}

type Settled = { quiet: boolean; mac: Array<string>; fly: Array<string>; said: Array<string>; apart: boolean };

const pis = host<World, Act, Settled | null, { mac: Array<string>; fly: Array<string> }>({
	open: () => new World(),
	act: (world, act) => {
		switch (act.op) {
			case "say":
				world.say(world.pis[act.pi]);
				return null;
			case "rename": {
				const session = world.pis[act.pi].sessions[0];
				if (session !== undefined) {
					session.title = world.id("Title ");
				}
				return null;
			}
			case "look":
				world.pis[act.pi].look();
				return null;
			case "sync":
				world.pis[act.pi].sync();
				return null;
			case "stop": {
				const pi = world.pis[act.pi];
				pi.stopsAfter = act.after;
				try {
					pi.sync();
				} catch (error) {
					if (!(error instanceof Error) || error.message !== "stopped") {
						throw error;
					}
				}
				pi.stopsAfter = undefined;
				return null;
			}
			case "lose":
				for (const pi of Object.values(world.pis)) {
					pi.published = { heads: new Map(), bodies: new Map() };
				}
				return null;
			case "settle": {
				const quiet = world.settle();
				return { quiet, mac: world.held("mac"), fly: world.held("fly"), said: [...world.said], apart: world.apart };
			}
		}
	},
	observe: (world) => ({ mac: world.held("mac"), fly: world.held("fly") }),
});

export default test<Act, null, { pis: typeof pis }>({
	id: "sync",
	maxSteps: 16,
	hosts: { pis },
	state: () => null,
	choices(): Array<Choice<Act>> {
		return [
			...(["mac", "fly"] as const).flatMap((pi) => [
				choice<Act>({ op: "say", pi }, 2),
				choice<Act>({ op: "rename", pi }),
				choice<Act>({ op: "look", pi }, 3),
				choice<Act>({ op: "sync", pi }, 3),
				...[0, 1, 2, 3, 4].map((after) => choice<Act>({ op: "stop", pi, after })),
			]),
			...(KNOWN ? [] : [choice<Act>({ op: "lose" })]),
			choice<Act>({ op: "settle" }, 2),
		];
	},
	act(w, act) {
		w.hosts.pis.send(act);
	},
	reply(_w, sent, reply) {
		if (sent.action.op !== "settle") {
			return;
		}
		const { quiet, mac, fly, said, apart } = reply as Settled;
		assert(quiet, "comes-to-rest", "still changing after 12 rounds");
		assert(
			JSON.stringify(mac) === JSON.stringify(fly),
			"same-on-both",
			`mac: ${mac.join(" | ")}; fly: ${fly.join(" | ")}`,
		);
		const missing = said.filter((words) => !mac.some((session) => session.includes(words)));
		assert(missing.length === 0, "nothing-lost", `lost: ${missing.join()}`);
		assert(apart || mac.length === 1, "one-session", `split though nobody spoke apart: ${mac.join(" | ")}`);
	},
	check() {},
});
