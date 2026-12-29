// The Sprites this Pi reaches, for its other plugins' server code: which Sprite a machine is, and a machine for a Sprite
// that exists already. It never makes a Sprite, and no token crosses it. Imports nothing but the names, so a plugin that
// uses it carries a copy of this file.

import { method, nul, obj, plugin, str, ThingId, union } from "@earendil-works/pi-roam/v1";

/** A Sprite by its name and its id: one made again under the same name is another. */
export const SpriteAddress = obj({ name: str(), id: str() });

export const SpriteMachines = plugin("fly.sprites").local("machines", {
	version: 1,
	params: {},
	members: {
		/** The Sprite of `machine`; `null` for a machine that is none. */
		addressOf: method(obj({ machine: ThingId }), union([nul(), SpriteAddress])),
		/**
		 * The machine here for a Sprite, attached at Global with this Pi's own saved access when there is none yet;
		 * `null` while Fly isn't connected here.
		 */
		machineFor: method(SpriteAddress, union([nul(), ThingId])),
	},
});
