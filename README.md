# Session sync

Keeps every session the same on two of your Pis, through a folder on one of your machines.

Every 10 seconds each Pi compares its live sessions with what the other one published. News is sent once no agent works
in the session, and taken once none works in it here. Nothing has to be opened or pressed.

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
  An address is kept in the shared folder as it is, a key in it too.
- **Archiving and deleting:** a session or project archived or deleted on one Pi is archived on the other, and restoring
  it there brings it back on both. One that went on there since stays, and comes back. A deleted session's transcript
  leaves the shared folder; the other Pi's archive keeps its own until it is deleted there. A document, widget or board
  deleted on one Pi is deleted on the other, unless it was changed there since: then it comes back. What was gone before
  version 0.3.0 stays as it is.
- A session is synced only while none of its agents works, its threads included.
- **Not synced:** projects on a disk only one Pi reaches (their sessions are, at Global; "Set up" says how to reach it), other files, logins, plugins
  and skills.
- **Both went on at once:** both versions stay, on both Pis, one of them titled `<title> (<device>)`.
- Both Pis must run the same Pi Roam release: until they do, what the other one wrote waits. One with an older version of
  this plugin still syncs the sessions, without their threads, documents and projects.

## Set up

`~/.config/pi/session-sync.json` on each Pi; without it the plugin does nothing:

```json
{ "device": "mac", "peer": "fly", "folder": "/Users/me/.pi-roam-sync" }
```

On the Pi that reaches the folder over another machine, `"machine"` is that machine's thing id. The folder must exist.
`"peerMachine"` is the thing id of the machine the other Pi itself runs on (left out: `"machine"`): with it, projects on
that Pi's own disk are here too.
It holds whole transcripts: keep it private (0700).

`sprite-machines.ts` is a copy of the Sprites plugin's `machines.ts`, and `project-contexts.ts` one of the Projects fork's
`contexts.ts`: change both together. `PROJECTS_PLUGIN=<the fork's folder> npm test` runs the cases with threads too, and
`OLD_PLUGIN=<a folder>` puts another version on one of the two Pis.

## How it is safe

- Each Pi writes only its own folder (`<folder>/<device>/`), and every version names the ones it came from, so a split is
  seen and never overwritten (`versions.ts`).
- A session's store is replaced only with its worker stopped, after the copy was checked; the one it replaces stays beside
  it as `before-sync.sqlite`, until the next one.
- It reads three of Pi Roam's own tables and replaces store files, which is no public API: run the tests before updating
  Pi Roam (`npm test`).

What each session, project and place last shared, and what is still there, is in the `session-sync*.json` files in the
Pi's data directory. Don't delete them: every session would
be synced as a new one.
