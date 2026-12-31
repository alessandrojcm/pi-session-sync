// What a Pi decides, for every way two copies of a session can stand to each other.
import assert from "node:assert/strict";
import { it } from "node:test";
import { decide } from "../versions.ts";
import type { Head } from "../versions.ts";

const head = (version: string, ...before: Array<string>): Head => ({
	version,
	before,
	by: "a",
	entry: 1,
	title: "",
	model: null,
	release: "1",
	at: 0,
});
const as = (device: "a" | "b", mine: Head | null, news: boolean, theirs: Head | null) =>
	decide({ mine, news, theirs, device, peer: device === "a" ? "b" : "a" });

it("publishes what the other Pi lacks", () => {
	assert.equal(as("a", null, true, null), "publish");
	assert.equal(as("a", head("1"), false, null), "nothing");
	assert.equal(as("a", head("1"), true, head("1")), "publish");
	assert.equal(as("a", head("2", "1"), false, head("1")), "nothing");
});
it("pulls what went on from its own version, and splits when both went on", () => {
	assert.equal(as("a", head("1"), false, head("3", "2", "1")), "pull");
	assert.equal(as("a", head("1"), true, head("2", "1")), "split");
	assert.equal(as("a", null, false, head("1")), "pull");
});
it("lets exactly one of two Pis split when both published", () => {
	assert.equal(as("a", head("2", "1"), false, head("3", "1")), "nothing");
	assert.equal(as("b", head("3", "1"), false, head("2", "1")), "split");
});
it("gives way with a version that brings no transcript of its own", () => {
	const light = (version: string, content: string, ...before: Array<string>) => ({
		...head(version, ...before),
		content,
	});
	// Both changed only a title or a note: one of them takes the other's.
	assert.equal(as("a", light("2", "1", "1"), false, light("3", "1", "1")), "nothing");
	assert.equal(as("b", light("3", "1", "1"), false, light("2", "1", "1")), "pull");
	// One of them has an answer more: whichever Pi it is on, it stays.
	assert.equal(as("a", light("2", "1", "1"), false, head("3", "1")), "pull");
	assert.equal(as("b", head("3", "1"), false, light("2", "1", "1")), "nothing");
	assert.equal(as("b", head("3", "1"), true, light("2", "1", "1")), "publish");
	// Notes changed several times while the other Pi was away.
	assert.equal(as("a", light("4", "1", "2", "1"), false, head("3", "1")), "pull");
	assert.equal(as("a", light("2", "1", "1"), true, head("3", "1")), "split");
});
it("never splits over a title or a note, also while a session goes on here", () => {
	const light = (version: string, content: string, ...before: Array<string>) => ({
		...head(version, ...before),
		content,
	});
	assert.equal(as("a", head("1"), true, light("2", "1", "1")), "pull");
	assert.equal(as("b", head("1"), true, light("2", "1", "1")), "pull");
	// Both changed one, and one of them went on.
	assert.equal(as("a", light("2", "1", "1"), true, light("3", "1", "1")), "publish");
	assert.equal(as("b", light("3", "1", "1"), true, light("2", "1", "1")), "pull");
	assert.equal(as("b", light("3", "1", "1"), false, head("4", "2", "1")), "pull");
	// Two real answers still split.
	assert.equal(as("a", head("1"), true, head("2", "1")), "split");
});
