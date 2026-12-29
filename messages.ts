// The texts people read in a session the other Pi works in.

import { sessionSyncPlugin } from "./plugin.ts";

export const messages = sessionSyncPlugin.messages({
	en: {
		thinking: (device: string) => `Working on ${device}`,
		writing: (device: string) => `Writing on ${device}`,
		tools: (device: string) => `Running a command on ${device}`,
		arriving: (device: string) => `Done on ${device}, bringing it here…`,
		offline: (device: string) => `${device} is offline, before it finished`,
		earlier: "Earlier steps are left out",
		queued: "Sent once it is done",
		queuedOffline: "Waits until it is back",
		goOn: "Continue here",
		goOnHint: "What it was doing stays in a copy of this session.",
		takeBack: "Remove",
		placeholder: "Send the next message…",
		live: (device: string) => `What happens on ${device} now`,
		failed: "failed",
	},
});
