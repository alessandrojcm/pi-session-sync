// A Pi's published files, and the other Pi reading them, whatever happens to the service in between.

import { choice, expect, host, test } from "@anomaly/tear/mbt";
import type { Choice } from "@anomaly/tear/mbt";
import { Files } from "../../files.ts";
import { Service, ticks } from "./service.ts";
import type { Line } from "./service.ts";

type Act =
	| { op: "write"; path: string; text: string | null }
	| { op: "blob"; path: string }
	| { op: "churn" }
	| { op: "refresh" }
	| { op: "read"; way: number }
	| { op: "line"; fails: Line["fails"] }
	| { op: "pace"; way: number }
	| { op: "lose" }
	| { op: "pass" };
type App = {
	service: Service;
	mine: Files;
	line: ReturnType<Service["line"]>;
	theirs: Files;
	their: Line;
	wanted: Map<string, string>;
	doing: Promise<unknown>;
};
type Snap = { wanted: Record<string, string>; read: Record<string, string> };

const heldBy = async (files: Files) =>
	Object.fromEntries(
		await Promise.all(
			files.paths().map(async (path) => {
				const text = files.text(path);
				const bytes =
					text === undefined ? await files.bytes(path).catch((error: unknown) => String(error)) : undefined;
				return [path, text ?? (typeof bytes === "string" ? bytes : "a blob")] as const;
			}),
		),
	);

/** What the next pass of each Pi does with a good line, once all else is done: read, publish what is wanted, read. */
async function pass({ mine, theirs, line, their, wanted }: App): Promise<Snap> {
	await ticks(1000);
	Object.assign(line, { fails: "no", way: 1 });
	their.way = 1;
	await mine.refresh();
	const held = await heldBy(mine);
	for (const path of new Set([...Object.keys(held), ...wanted.keys()])) {
		const want = wanted.get(path);
		if (want !== held[path]) {
			await (want === "a blob" ? mine.putBytes(path, new Uint8Array([1])) : mine.write({ [path]: want ?? null }));
		}
	}
	await theirs.refresh();
	return { wanted: Object.fromEntries(wanted), read: await heldBy(theirs) };
}

async function perform(app: App, act: Act): Promise<string | Snap> {
	const { mine, theirs, service, line, wanted } = app;
	switch (act.op) {
		case "write":
			if (act.text === null) {
				wanted.delete(act.path);
			} else {
				wanted.set(act.path, act.text);
			}
			return mine.write({ [act.path]: act.text }).then(
				() => "ok",
				() => "failed",
			);
		case "blob":
			wanted.set(act.path, "a blob");
			return mine.putBytes(act.path, new Uint8Array([1])).then(
				() => "ok",
				() => "failed",
			);
		// Nearly long enough for a new log: one of the next writes begins it.
		case "churn":
			for (let i = 0; i < 1995; i++) {
				await mine.write({ often: String(i) }).catch(() => {});
			}
			wanted.set("often", "1994");
			return "ok";
		case "refresh":
			return mine.refresh().then(
				() => "ok",
				() => "failed",
			);
		case "read":
			app.their.way = act.way;
			return theirs.refresh().then(
				() => "ok",
				() => "failed",
			);
		case "line":
			line.fails = act.fails;
			return "ok";
		case "pace":
			line.way = act.way;
			return "ok";
		case "pass":
			return pass(app);
		case "lose":
			service.lose();
			return "ok";
	}
}

const pis = host<App, Act, string | Snap, null>({
	open: () => {
		const service = new Service();
		const [line, their] = [service.line(), service.line()];
		return {
			service,
			line,
			their,
			mine: new Files(line, "mac"),
			theirs: new Files(their, "mac"),
			wanted: new Map(),
			doing: Promise.resolve(),
		};
	},
	// A Pi does one thing at a time with its own files; the other one reads whenever it likes.
	act: (app, act) => {
		if (act.op === "read" || act.op === "lose" || act.op === "line" || act.op === "pace") {
			return perform(app, act);
		}
		const done = app.doing.then(() => perform(app, act));
		app.doing = done;
		return done;
	},
	observe: () => null,
});

export default test<Act, null, { pis: typeof pis }>({
	id: "published-log",
	maxSteps: 14,
	concurrency: 2,
	hosts: { pis },
	state: () => null,
	choices(): Array<Choice<Act>> {
		return [
			...["a", "b"].flatMap((path) => [
				choice<Act>({ op: "write", path, text: "1" }, 2),
				choice<Act>({ op: "write", path, text: "2" }, 2),
				choice<Act>({ op: "write", path, text: null }, 2),
				choice<Act>({ op: "blob", path }, 2),
			]),
			choice<Act>({ op: "churn" }),
			choice<Act>({ op: "refresh" }, 2),
			...[1, 4, 9, 20].map((way) => choice<Act>({ op: "read", way }, 2)),
			choice<Act>({ op: "line", fails: "no" }, 2),
			choice<Act>({ op: "line", fails: "before" }),
			choice<Act>({ op: "line", fails: "after" }, 2),
			...[1, 5, 14, 30, 45, 65].map((way) => choice<Act>({ op: "pace", way })),
			choice<Act>({ op: "lose" }),
			choice<Act>({ op: "pass" }, 5),
		];
	},
	act(w, act) {
		w.hosts.pis.send(act);
	},
	reply(_w, sent, reply) {
		if (sent.action.op !== "pass") {
			return;
		}
		const { wanted, read } = reply as Snap;
		expect(read, "reader-has-what-was-published").toEqual(wanted);
	},
	check() {},
});
