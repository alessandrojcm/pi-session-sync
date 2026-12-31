# Session sync

Keeps every session the same on two of your Pis, as it happens.

Each Pi sends what it saves to a small stream service both reach, and follows what the other one sends. Nothing has to
be opened or pressed, and neither Pi has to be awake for the other: one that slept takes what it missed.

- **A turn on the other Pi** shows in the session as it goes on, about a second behind: what was said, the answer as it
  is written, and the tools that run.
- **A message sent meanwhile** waits in the session. Once the other Pi is done, its turn becomes part of the session here
  and the message goes to the agent of the Pi it was sent on. It takes no files.
- **Sent on both at once:** the first one's turn begins, the other message waits for it. The Pis ask each other before a
  message begins a turn; one that is offline can't ask, and begins.
- **The other Pi gone in the middle** (asleep, offline): the session says so after half a minute, and the message waits.
  "Continue here" goes on from the last finished turn. The other Pi drops its unfinished one when it is back; what its
  tools did by then stays done.
- **Sessions:** the whole history, the title, the project it is in and the model (through an account of the same type on
  this Pi). A copy starts Private; outside a project, in a scratch folder.
- **Projects:** those on a Fly Sprite, or on a machine both Pis reach. Files are never copied: both Pis work in the same
  folder, so agents of both at once can overwrite each other. A Sprite is attached with this Pi's own Fly access
  (Sprite projects, connected once on each Pi); until then its project waits and its sessions show at Global.
- **Threads:** a session's subagents are listed on both Pis, open or resolved, and go on from either. One's model, folder
  and tools are its first ones: a later change stays on the Pi it was made on.
- **Documents, widgets and boards:** those in a session, at Global and in a project both Pis have, once nobody changed
  them for a moment. Both Pis' changes come together: a text line by line, a widget's state key by key, a board item by
  item. Where both changed the same lines, both versions stay, one in a copy titled `<title> (<device>)`. Each has
  another id on each Pi, so a link to one in a conversation opens only on the Pi it was made on. Not carried: a widget's
  older versions, and who drew what on a board.
- **Projects with threads:** the instructions, memory, files, pins, custom views and machines of the Projects plugin
  (`benv.projects`, the fork with `contexts.ts`, on both Pis). What names a machine only one Pi reaches stays there.
- **MCP servers:** those added in a session or a project with threads and reached at a web address. Each Pi signs in for
  itself. A server that is a program, one from above, and which of those from above are switched off, stay each Pi's own.
  An address goes with it as it is, a key in it too.
- **Archiving and deleting:** a session or project archived or deleted on one Pi is archived on the other, and restoring
  it there brings it back on both. One that went on there since stays, and comes back. A deleted session's transcript
  leaves the service; the other Pi's archive keeps its own until it is deleted there. A document, widget or board
  deleted on one Pi is deleted on the other, unless it was changed there since: then it comes back. What was gone before
  version 0.3.0 stays as it is.
- A finished turn is taken over once none of the session's agents works, its threads included.
- **Not synced:** projects on a disk only one Pi reaches (their sessions are, at Global; "Set up" says how to reach it), other files, logins, plugins
  and skills.
- **Both went on apart**, each with an answer the other one lacks, as a Pi that was offline can: both versions stay, on
  both Pis, one of them titled `<title> (<device>)`.
- Both Pis must run the same Pi Roam release and this version of the plugin: until they do, what the other one wrote
  waits.

## Install

It is an unofficial plugin for [Pi Roam](https://pi.dev), made for one person's two Pis. On each of them:

```sh
pi-roam plugin install git:github.com/alessandrojcm/pi-session-sync
```

## Set up

The service first, once: `service/` is a Cloudflare Worker with one Durable Object (`npx wrangler deploy` there, then
`npx wrangler secret put TOKEN`). It speaks the part of the [Durable Streams protocol](https://durablestreams.com) the
plugin uses, and rings over a WebSocket instead of long polls, so it sleeps while nothing happens.

Then `~/.config/pi/session-sync.json` on each Pi, for its user alone (0600); without it the plugin does nothing:

```json
{
	"device": "mac",
	"peer": "fly",
	"streams": { "url": "https://pi-session-sync.example.workers.dev", "token": "...", "key": "..." }
}
```

`token` is the service's; `key` is any long random text, the same on both Pis and nowhere else. Who has both reads every
session. Either may be a program that prints it instead, by its whole path, so the secret is in no file here:
`"token": { "command": ["/path/to/fnox", "-c", "/path/to/fnox.toml", "get", "SESSION_SYNC_TOKEN"] }`.

To change both: a new `TOKEN` for the service, `DELETE /` with it (what is there can't be read with a new key; the Pis
tell it all again), then on each Pi the key first and the token last. They notice by themselves.

`"peerMachine"` is the thing id of the machine the other Pi itself runs on: with it, projects on that Pi's own
disk are here too.

`sprite-machines.ts` is a copy of the Sprites plugin's `machines.ts`, and `project-contexts.ts` one of the Projects fork's
`contexts.ts`: change both together. `PROJECTS_PLUGIN=<the fork's folder> npm test` runs the cases with threads too.

## How it is safe

- Each Pi writes only its own streams (`<device>/...`), and every version names the ones it came from, so a split is
  seen and never overwritten (`versions.ts`).
- A session's store is replaced only with its worker stopped, after the copy was checked; the one it replaces stays beside
  it as `before-sync.sqlite`, until the next one.
- The service holds nothing it can read: everything is encrypted (AES-256-GCM) for the stream it is in (`streams.ts`).
- The other Pi's turn is written into a copy apart from the session (`incoming.ts`), so its unfinished work is never
  taken up here.
- It turns on the change log of each session's store that worked (`outbox`), which Pi's own backup would use too: don't
  turn that on beside this plugin.
- It reads some of Pi Roam's own tables and replaces store files, which is no public API: run the tests before updating
  Pi Roam (`npm test`).

What each session, project and place last shared, and what is still there, is in the `session-sync*.json` files in the
Pi's data directory. Don't delete them: every session would
be synced as a new one.

## Develop

```sh
npm install --ignore-scripts
npm run format
npm run check                         # types, oxfmt, oxlint (oxlint.config.ts says which rules are off, and why)
npm test                              # two real Pis against the protocol's reference server
npm run test:models                   # any order of what both Pis do, stops and lost answers among it (needs Bun)
PI_ROAM_BROWSER_TESTS=1 npm test      # the page too, in a real browser
STREAMS=http://127.0.0.1:8787 npm test   # against service/, run by `npx wrangler dev` with TOKEN=test in .dev.vars
```

Where the tests say that a file is "outside the plugin's root", keep `node_modules` outside this folder and link to it.
