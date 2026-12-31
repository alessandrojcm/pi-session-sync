// The page of one Pi while the other one works in the session it shows: a whole page, as the turn, the message that
// waits and the change back to Pi's own composer are one thing to a reader.
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, it } from "node:test";
import { BACKGROUND_CONTEXT as context, SIGN_IN_STORAGE } from "@earendil-works/pi-roam/v1";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { BROWSER_SKIP, Browser, DESKTOP, PHONE } from "@earendil-works/pi-roam/v1/testing";
import { begin, end, fly, heard, mac, make, named, settle, talk } from "./pis.ts";
import type { Pi } from "./pis.ts";

const slow = `\u0001call bash ${JSON.stringify({ command: "sleep 3; echo slept" })}`;
const SCRIPT = ["The first answer.", slow, "## Slept well\n\nIt took **six seconds**:\n\n- one\n- two"];
/** Where to leave pictures of the page, to look at. */
const SHOTS = process.env.SHOTS;

let page: Browser | undefined;
before(async () => {
	if (BROWSER_SKIP === false) {
		await begin([], SCRIPT);
	}
});
after(async () => {
	await page?.close();
	await end();
});

const shot = async (name: string) => {
	if (SHOTS !== undefined) {
		await page!.screenshot(join(SHOTS, `${name}.png`));
	}
};

async function open(pi: Pi, session: SessionId): Promise<Browser> {
	const { person, name } = pi.owner;
	const issued = await pi.t.host.root(
		async (ctx) =>
			(await ctx.get(SignIns, {})).issue(
				{ person, name, provider: "test", subject: person, label: "browser test", kind: "browser" },
				ctx,
			),
		context,
	);
	const browser = await Browser.start();
	const origin = `http://127.0.0.1:${pi.t.port}`;
	await browser.open(`${origin}/_pi-roam/signed-in`);
	await browser.size(DESKTOP);
	await browser.evaluate(`localStorage.setItem(${JSON.stringify(SIGN_IN_STORAGE)}, ${JSON.stringify(issued.token)})`);
	await browser.open(`${origin}/w/${pi.root}/${session}`);
	return browser;
}

it("shows the turn, keeps what is written for after it, and goes on here", { skip: BROWSER_SKIP }, async () => {
	const onMac = await make(mac, "Trip");
	await talk(mac, onMac, "one");
	const onFly = await named(fly, "Trip");
	await heard(fly, onFly, "The first answer.");
	await settle();
	page = await open(fly, onFly);
	await page.wait(
		`document.body.innerText.includes("The first answer.") && document.querySelector("[data-composer]")`,
	);
	assert.deepEqual([fly.t.errors, mac.t.errors], [[], []]);
	assert.ok(
		!(await page.text("body")).includes("plugin failed"),
		JSON.stringify([fly.t.plugins.value, fly.t.pageErrors]).slice(0, 6000),
	);
	await shot("1-before");
	const turn = talk(mac, onMac, "How did you sleep?");
	await page.wait(`document.querySelector('[data-session-sync-tool="running"]')`);
	assert.match(await page.text("[data-session-sync-turn]"), /How did you sleep\?[\s\S]*sleep 3[\s\S]*mac/);
	await shot("2-working");
	await page.click("[data-composer] [contenteditable], [data-composer] textarea");
	await page.type("[data-composer] [contenteditable], [data-composer] textarea", "And now on fly");
	await page.enter();
	await page.wait(`document.querySelector("[data-session-sync-waiting]")`);
	await shot("3-waiting");
	await page.size(PHONE);
	await page.wait(`document.querySelector("[data-session-sync-waiting]")`);
	await shot("3-phone");
	await page.size(DESKTOP);
	await turn;
	await page.wait(`document.body.innerText.includes("fly answer 1")`);
	await page.wait(`!document.querySelector("[data-session-sync-turn]") && document.querySelector("[data-composer]")`);
	await shot("4-after");
	const text = await page.text("body");
	for (const once of ["How did you sleep?", "Slept well", "And now on fly"]) {
		assert.equal(text.split(once).length, 2, `${once} once in:\n${text}`);
	}
	assert.equal((await heard(mac, onMac, "fly answer 1")).at(-2), "And now on fly");
});
