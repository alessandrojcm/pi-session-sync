// Whose turn it is, by the order of both Pis' claims.
import assert from "node:assert/strict";
import { it } from "node:test";
import { holder } from "../claims.ts";

const line = (device: string, at: number, holds = true) => ({ device, at, holds });

it("gives a session to the first of two who claim it at once", () => {
	assert.equal(holder([line("mac", 1), line("fly", 0)], 2), "mac");
	assert.equal(holder([line("mac", 1), line("fly", 0), line("mac", 2)], 2), "mac");
});

it("gives it on once it is let go of, by whoever holds it", () => {
	assert.equal(holder([line("mac", 1), line("fly", 2), line("fly", 3, false)], 4), "mac");
	assert.equal(holder([line("mac", 1), line("mac", 2, false)], 4), undefined);
	assert.equal(holder([line("mac", 1), line("mac", 2, false), line("fly", 3)], 4), "fly");
});

it("lets a claim lapse that nothing came of", () => {
	assert.equal(holder([line("mac", 0)], 30_000), undefined);
	assert.equal(holder([line("mac", 0), line("fly", 30_000)], 30_000), "fly");
});
