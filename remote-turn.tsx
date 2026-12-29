// The composer of a session the other Pi works in: what it does there now, what waits until it is done, and a field
// for the next message. Any other session has Pi's own composer.

import { Markdown } from "@earendil-works/elanor-markdown/react";
import { Button, Message } from "@earendil-works/elanor-react";
import { uuidv7 } from "@earendil-works/pi-roam/v1";
import type { SendPart } from "@earendil-works/pi-roam/v1/sessions";
import { type Held, useAction, useHeld, useMessages } from "@earendil-works/pi-roam/v1/web";
import {
	Composer,
	type ComposerHandle,
	type SessionComposerProps,
	WorkingMark,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { type ComponentType, useCallback, useImperativeHandle, useLayoutEffect, useMemo, useRef } from "react";
import { type Item, OtherPi, type Turn } from "./contract.ts";
import { messages } from "./messages.ts";
import styles from "./web.module.css";

const READ = ["turn", "waiting"] as const;

/** A composer around `BuiltIn`, Pi's own. */
export function withOtherPi(BuiltIn: ComponentType<SessionComposerProps>): ComponentType<SessionComposerProps> {
	return function SessionSyncComposer(props: SessionComposerProps) {
		const hold = useHeld(OtherPi, { session: props.session }, READ);
		const held = hold.kind === "ready" ? hold.held : undefined;
		const turn = held?.data.turn ?? null;
		// A message that waited goes out in a moment: the field stays until it is in the transcript.
		if (held === undefined || (turn === null && held.data.waiting.length === 0) || props.conversation !== "1")
			return <BuiltIn {...props} />;
		return <Remote {...props} held={held} turn={turn} />;
	};
}

function Remote({
	session,
	conversation,
	ref,
	held,
	turn,
}: SessionComposerProps & { readonly held: Held<typeof OtherPi, typeof READ>; readonly turn: Turn | null }) {
	const { t } = useMessages(messages);
	const action = useAction(held);
	const composer = useRef<ComposerHandle>(null);
	useImperativeHandle(ref, () => ({
		quote: (quote) => composer.current?.quote(quote),
		insert: (value) => composer.current?.insert(value),
		fill: (text) => composer.current?.fill(text),
		pickModel: () => {},
	}));
	const send = useCallback(
		(parts: readonly SendPart[], _how: unknown, ctx: Parameters<typeof held.plain.say>[1]) => {
			const text = parts.map((part) => (typeof part === "string" ? part : `@${part.label}`)).join("");
			return held.plain.say({ id: uuidv7(), text }, ctx);
		},
		[held],
	);
	const where = useMemo(() => ({ workspace: session, session, conversation }), [session, conversation]);
	const offline = turn?.state === "offline";
	return (
		<div data-session-sync-turn={turn?.state ?? "none"}>
			{turn === null ? null : <Happening turn={turn} />}
			{held.data.waiting.length === 0 ? null : (
				<div className={styles.waiting}>
					{held.data.waiting.map(({ id, text }) => (
						<Message.Root align="end" data-session-sync-waiting="" key={id} pending>
							<Message.Bubble>
								<Message.Text>{text}</Message.Text>
							</Message.Bubble>
							<div className={styles.note}>
								{turn === null ? null : t(offline ? "queuedOffline" : "queued")}
								<Button
									onClick={() => action.run((ctx) => held.plain.takeBack({ id }, ctx))}
									density="compact"
									hierarchy="tertiary"
								>
									{t("takeBack")}
								</Button>
							</div>
						</Message.Root>
					))}
				</div>
			)}
			{turn === null ? null : (
				<div aria-live="polite" className={styles.state}>
					<WorkingMark working={!offline} />
					<span>{t(turn.state === "working" ? turn.doing : turn.state, turn.device)}</span>
					{offline ? (
						<Button
							onClick={() => action.run((ctx) => held.plain.goOn(ctx))}
							pending={action.pending}
							hierarchy="secondary"
							title={t("goOnHint")}
						>
							{t("goOn")}
						</Button>
					) : null}
				</div>
			)}
			<Composer
				draft={`${session}/${conversation}`}
				placeholder={t("placeholder")}
				ref={composer}
				send={send}
				slots={[]}
				where={where}
			/>
		</div>
	);
}

/** What came of the turn so far, its newest end in sight as long as the reader doesn't scroll up. */
function Happening({ turn }: { readonly turn: Turn }) {
	const { t } = useMessages(messages);
	const box = useRef<HTMLDivElement>(null);
	const follows = useRef(true);
	useLayoutEffect(() => {
		if (follows.current && box.current !== null) box.current.scrollTop = box.current.scrollHeight;
	});
	if (turn.items.length === 0) return null;
	return (
		<section
			aria-label={t("live", turn.device)}
			className={styles.turn}
			onScroll={({ currentTarget: { scrollTop, scrollHeight, clientHeight } }) => {
				follows.current = scrollHeight - scrollTop - clientHeight < 24;
			}}
			ref={box}
		>
			{turn.more ? <div className={styles.tool}>{t("earlier")}</div> : null}
			{turn.items.map((item, index) => (
				<Shown
					item={item}
					key={`${item.kind} ${item.key}`}
					writing={turn.doing === "writing" && index === turn.items.length - 1}
				/>
			))}
		</section>
	);
}

function Shown({ item, writing }: { readonly item: Item; readonly writing: boolean }) {
	const { t } = useMessages(messages);
	switch (item.kind) {
		case "said":
			return (
				<Message.Root align="end">
					<Message.Bubble>
						<Message.Text>{item.text}</Message.Text>
					</Message.Bubble>
				</Message.Root>
			);
		case "answer":
			return (
				<div data-session-sync-answer="">
					<Markdown breaks text={item.text} writing={writing} />
				</div>
			);
		case "tool":
			return (
				<div className={styles.tool} data-session-sync-tool={item.state}>
					<WorkingMark working={item.state === "running"} />
					<span className={item.state === "failed" ? styles.failed : undefined}>
						{item.name}
						{item.state === "failed" ? ` (${t("failed")})` : ""}
					</span>
					<span>{item.about}</span>
				</div>
			);
	}
}
