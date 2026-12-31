# Changelog

## [0.7.2]

- A session the other Pi works in has the working mark in the sidebar here too.

## [0.7.1]

- The token and the key may come from a program, such as [fnox](https://fnox.jdx.dev), so no settings file holds them.
- A new token and key are taken up as they are changed, also in the middle of a turn. A session at work kept the old
  token, and its turns weren't sent.
- The service can be cleared (`DELETE /`, with the token), as a new key needs. **Deploy `service/` again.**

## [0.7.0]

- A document changed again right after the other Pi took the last change keeps the newer text. It went back to the
  older one, and the newer went into a copy.
- When both Pis changed one line of a document, the text that gives way is always kept in a copy, once.
- A message sent just as the other Pi's turn ends can't begin a second turn beside another one any more.
- An empty value (`null`) in a widget stays when both Pis changed the widget. Reordered pins and views stay in order.
- A Pi that stopped in the middle of a sync goes on where it was, whatever was written since.
- Found with models ([Tear](https://github.com/anomalyco/tear)), which are among the tests now.

## [0.6.1]

- Nothing new to see: checked with oxlint and Cloudflare's rules instead of Biome.

## [0.6.0]

- A turn on one Pi shows on the other as it goes on: what was said, the answer as it is written, the tools that run.
- A message sent to a session the other Pi works in waits there, and goes on on the Pi it was sent on once that is done.
- Messages sent on both Pis at once no longer split a session: the second one waits. Going on without a Pi that went
  away in the middle doesn't either: it drops its unfinished turn.
- The two Pis meet at a stream service instead of a folder on one of their machines, so neither has to be awake for the
  other. Everything is encrypted before it leaves a Pi. The settings change: see "Set up".

## [0.5.0]

- A session's own MCP servers are synced, those reached at a web address. Each Pi signs in for itself.

## [0.4.0]

- Projects on the other Pi's own disk are synced, where `peerMachine` in the settings names its machine.
- A title, note or document changed on one Pi while a session goes on on the other no longer splits it in two.

## [0.3.0]

- A session's threads (subagents) and the Projects plugin's project are synced with it.
- Documents, widgets and boards are synced: in sessions, in projects and at Global.
- Archiving, deleting and restoring reach the other Pi. A deleted session or project is archived there.
- Two Pis that changed only a title, a note or a document at once no longer split the session in two.
- A message sent right after a session arrived no longer waits for a model of the other Pi.

## [0.2.0]

- Projects on a Sprite or on a machine both Pis reach are synced, with their sessions in them.

## [0.1.0]

- Every live session is kept the same on two Pis.
