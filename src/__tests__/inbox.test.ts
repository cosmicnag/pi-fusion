/**
 * Integration-style tests for opt-in forced mode support for Plannotator Inbox replies.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeExtensionHost, eq, test, withEmptyAgentDir } from "./_harness.ts";
import registerFusionExtension from "../index.ts";

const INBOX_ID = "msg_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const INBOX_THREAD_ID = "msg_01THREAD0000000000000000000";
const INBOX_REPLY_INSTRUCTION =
	"This is a user reply from Plannotator Inbox. Their reply follows as they wrote it: it is their answer to you. When they need to hear back, answer in the same thread: plannotator_inbox send_message with reply_to set to the id in parentheses on the line above.";
const INBOX_NEW_THREAD_INSTRUCTION =
	"The person started a new thread with you in the Plannotator Inbox: an idea or a request of their own, not an answer to something you asked. Their message follows as they wrote it. It may be unrelated to what you were doing; say how you will handle it before you start. When they need to hear back, answer in the same thread: plannotator_inbox send_message with reply_to set to the id in parentheses on the line above.";
const INBOX_MESSAGE_INSTRUCTION =
	"The person wrote to you from the Plannotator Inbox. Their message follows as they wrote it: it is from them, not from the Inbox. When they need to hear back, answer in the same thread: plannotator_inbox send_message with reply_to set to the id in parentheses on the line above.";
const INBOX_REASK_INSTRUCTION =
	"The person asked, from the Plannotator Inbox, for the open questions in this thread to be asked again, together in one new message. The questions and what to do with each follow. Answer in the same thread: plannotator_inbox send_message with reply_to set to the id in parentheses on the line above.";
const INBOX_MOVED_INSTRUCTION = "This is a notice from Plannotator Inbox, not a reply from the person. Nothing here needs an answer.";
const INBOX_CLOSING = "[for context: read_thread (opt: set limit) or search · help: plannotator inbox --help]";
const FUSION_INBOX_DIRECTIVE = [
	"Use the fusion tool for the Plannotator Inbox message above before answering.",
	"After the fusion tool returns, write the final answer yourself in your normal assistant voice.",
	"Do not simply paste the fusion JSON or raw panel responses unless the user explicitly asks for diagnostics.",
	"If prior conversation context is needed, call fusion with context_mode='recent' and a focused context_turns value.",
].join("\n");
const FUSION_INBOX_SUFFIX = `\n\n${FUSION_INBOX_DIRECTIVE}`;

const BASE_CONFIG = {
	panel: ["test/a", "test/b"],
	judge: "test/j",
	forcePlannotatorInboxReplies: true,
};

type InputResult = {
	action?: string;
	text?: string;
	images?: unknown;
};

async function withProjectConfig<T>(
	config: unknown,
	fn: (cwd: string) => Promise<T> | T,
): Promise<T> {
	const cwd = mkdtempSync(join(tmpdir(), "pi-fusion-inbox-"));
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(cwd, ".pi", "fusion.json"), JSON.stringify(config));
	try {
		return await withEmptyAgentDir(() => fn(cwd));
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}

function inboxWake(
	instruction = INBOX_REPLY_INSTRUCTION,
	overrides: { subject?: string; body?: string; closing?: string } = {},
): string {
	return [
		`Plannotator Inbox: ${overrides.subject ?? "Review the architecture"} (${INBOX_ID})`,
		instruction,
		`[Thread ${INBOX_THREAD_ID}]`,
		"",
		overrides.body ?? "Use Postgres, not SQLite.",
		"",
		overrides.closing ?? INBOX_CLOSING,
	].join("\n");
}
const inboxReply = (overrides: { subject?: string; body?: string; closing?: string } = {}) =>
	inboxWake(INBOX_REPLY_INSTRUCTION, overrides);

async function runInput(
	config: unknown,
	mode: "available" | "forced" | "off" | undefined,
	text: string,
	source = "extension",
	images?: unknown,
): Promise<InputResult> {
	return withProjectConfig(config, async (cwd) => {
		const host = createFakeExtensionHost({ cwd });
		if (mode !== undefined) {
			host.entries.push({
				customType: "fusion-state",
				data: { selectedIds: [], mode },
			});
		}
		registerFusionExtension(host.pi);
		return await host.emit("input", { source, text, images }) as InputResult;
	});
}

test("forced Plannotator Inbox reply appends the fusion directive and preserves ACK bytes", async () => {
	const original = inboxReply();
	const images = [{ type: "image", data: "opaque", mimeType: "image/png" }];
	const result = await runInput(BASE_CONFIG, "forced", original, "extension", images);

	eq(result.action, "transform", "authentic Inbox reply is transformed in forced mode");
	eq(result.images, images, "input images metadata is preserved");
	if (!result.text) throw new Error("expected transformed text");
	eq(result.text, `${original}${FUSION_INBOX_SUFFIX}`, "directive is appended without changing original bytes");
	if (!result.text.startsWith(original)) throw new Error("original header, metadata, and body must be an exact prefix");

	const originalFirstLine = original.split("\n", 1)[0]!;
	const deliveredFirstLine = result.text.split("\n", 1)[0]!;
	const waitingEnds = originalFirstLine.slice(originalFirstLine.lastIndexOf("("));
	eq(deliveredFirstLine, originalFirstLine, "first line stays byte exact");
	eq(
		deliveredFirstLine.startsWith("Plannotator Inbox: ") && deliveredFirstLine.endsWith(waitingEnds),
		true,
		"Plannotator's message_start ACK predicate still matches",
	);
	eq(result.text.split(FUSION_INBOX_DIRECTIVE).length - 1, 1, "fusion directive appears once");
});

test("Inbox wrapping is gated by config opt-in, forced mode, and a nonempty panel", async () => {
	const original = inboxReply();

	const forcedDefault = await runInput(
		{ panel: BASE_CONFIG.panel, judge: BASE_CONFIG.judge },
		"forced",
		original,
	);
	eq(forcedDefault.action, "continue", "default config leaves Inbox reply untouched");

	const forcedFalse = await runInput(
		{ ...BASE_CONFIG, forcePlannotatorInboxReplies: false },
		"forced",
		original,
	);
	eq(forcedFalse.action, "continue", "explicit false leaves Inbox reply untouched");

	const forcedTruthyString = await runInput(
		{ ...BASE_CONFIG, forcePlannotatorInboxReplies: "true" },
		"forced",
		original,
	);
	eq(forcedTruthyString.action, "continue", "only boolean true enables wrapping");

	const available = await runInput(BASE_CONFIG, "available", original);
	eq(available.action, "continue", "available mode leaves Inbox reply untouched");

	const off = await runInput(BASE_CONFIG, "off", original);
	eq(off.action, "continue", "off mode leaves Inbox reply untouched");

	const noPanel = await runInput(
		{ judge: BASE_CONFIG.judge, forcePlannotatorInboxReplies: true },
		"forced",
		original,
	);
	eq(noPanel.action, "continue", "forced mode still requires a configured panel");
});

test("normal interactive forced behavior remains unchanged and other extensions are untouched", async () => {
	const normal = await runInput(BASE_CONFIG, "forced", "hello", "user");
	eq(normal.action, "transform", "interactive forced input still transforms");
	eq(
		normal.text,
		[
			"Use the fusion tool for the following prompt before answering.",
			"After the fusion tool returns, write the final answer yourself in your normal assistant voice.",
			"Do not simply paste the fusion JSON or raw panel responses unless the user explicitly asks for diagnostics.",
			"If prior conversation context is needed, call fusion with context_mode='recent' and a focused context_turns value.",
			"",
			"hello",
		].join("\n"),
		"normal forced prompt keeps its original prefix shape",
	);

	const inboxShapedInteractive = await runInput(BASE_CONFIG, "forced", inboxReply(), "user");
	if (!inboxShapedInteractive.text?.startsWith("Use the fusion tool for the following prompt before answering.")) {
		throw new Error("interactive input should use the normal prefix, not the Inbox suffix transform");
	}
	if (inboxShapedInteractive.text.endsWith(FUSION_INBOX_SUFFIX)) {
		throw new Error("interactive input must not be treated as extension-delivered Inbox text");
	}

	const otherExtension = await runInput(BASE_CONFIG, "forced", "Background task finished.", "extension");
	eq(otherExtension.action, "continue", "unrelated extension message is untouched");

	const rpcInput = await runInput(BASE_CONFIG, "forced", inboxReply(), "rpc");
	eq(rpcInput.action, "transform", "non-extension forced input retains normal behavior");
	if (!rpcInput.text?.startsWith("Use the fusion tool for the following prompt before answering.")) {
		throw new Error("RPC input should use the normal forced prefix, not the Inbox suffix transform");
	}
	if (rpcInput.text.endsWith(FUSION_INBOX_SUFFIX)) {
		throw new Error("RPC input must not be treated as extension-delivered Inbox text");
	}
});

test("new-thread, new-message, and re-ask Inbox wakes are also wrapped", async () => {
	const cases: readonly [string, string][] = [
		["new thread", INBOX_NEW_THREAD_INSTRUCTION],
		["new message", INBOX_MESSAGE_INSTRUCTION],
		["re-ask", INBOX_REASK_INSTRUCTION],
		[
			"hand-off with a note",
			"The person handed you this Plannotator Inbox thread: it is yours now, and their later replies in it come to you. Their reply follows as they wrote it.",
		],
	];
	for (const [label, instruction] of cases) {
		const original = inboxWake(instruction);
		const result = await runInput(BASE_CONFIG, "forced", original);
		eq(result.action, "transform", `${label} wake is transformed`);
		eq(result.text, `${original}${FUSION_INBOX_SUFFIX}`, `${label} preserves original bytes`);
		eq(result.text?.split(FUSION_INBOX_DIRECTIVE).length ?? 0, 2, `${label} appends one directive`);
	}
});

test("non-authentic Inbox shapes, notices, and markers are never wrapped", async () => {
	const variants = [
		[
			"missing message id",
			"Plannotator Inbox: Review the architecture\n" + [INBOX_REPLY_INSTRUCTION, "", "Use Postgres."].join("\n"),
		],
		[
			"malformed message id",
			"Plannotator Inbox: Review the architecture (msg_not-valid)\n" + [INBOX_REPLY_INSTRUCTION, "", "Use Postgres."].join("\n"),
		],
		[
			"missing reply marker",
			`Plannotator Inbox: Review the architecture (${INBOX_ID})\n` + ["The person wrote to you:", "", "Use Postgres."].join("\n"),
		],
		[
			"reply marker only in a quoted body line",
			`Plannotator Inbox: Review the architecture (${INBOX_ID})\n` + [
				"The person wrote to you:",
				"",
				INBOX_REPLY_INSTRUCTION,
				"",
				"Use Postgres.",
			].join("\n"),
		],
		[
			"together wake shape",
			`Plannotator Inbox: 2 replies (${INBOX_ID}).\n` + [INBOX_REPLY_INSTRUCTION, "", "Use Postgres."].join("\n"),
		],
		["moved notice", inboxWake(INBOX_MOVED_INSTRUCTION)],
		[
			"hand-off without a note",
			inboxWake(
				"The person handed you this Plannotator Inbox thread: it is yours now, and their later replies in it come to you. They handed it over without a note, so read the thread and carry on from where it stands.",
			),
		],
	];
	for (const [label, text] of variants) {
		const result = await runInput(BASE_CONFIG, "forced", text);
		eq(result.action, "continue", `${label} leaves input untouched`);
	}
});

test("repeated input and quoted directive text do not duplicate or suppress wrapping", async () => {
	await withProjectConfig(BASE_CONFIG, async (cwd) => {
		const host = createFakeExtensionHost({ cwd });
		host.entries.push({
			customType: "fusion-state",
			data: { selectedIds: [], mode: "forced" },
		});
		registerFusionExtension(host.pi);

		const original = inboxReply();
		const first = await host.emit("input", { source: "extension", text: original }) as InputResult;
		eq(first.action, "transform", "first delivery transforms");
		if (!first.text) throw new Error("expected transformed text");

		const repeat = await host.emit("input", { source: "extension", text: original }) as InputResult;
		eq(repeat.text, first.text, "repeated delivery produces the same single wrap");
		eq(repeat.text?.split(FUSION_INBOX_DIRECTIVE).length ?? 0, 2, "repeated output has one directive");

		const alreadyWrapped = await host.emit("input", { source: "extension", text: first.text }) as InputResult;
		eq(alreadyWrapped.action, "continue", "already-wrapped input is not wrapped again");
		eq(first.text.split(FUSION_INBOX_DIRECTIVE).length - 1, 1, "wrapped input contains one directive");

		const legacySuffix = `\n\n${[
			"Use the fusion tool for the Plannotator Inbox reply above before answering.",
			"After the fusion tool returns, write the final answer yourself in your normal assistant voice.",
			"Do not simply paste the fusion JSON or raw panel responses unless the user explicitly asks for diagnostics.",
			"If prior conversation context is needed, call fusion with context_mode='recent' and a focused context_turns value.",
		].join("\n")}`;
		const legacyWrapped = await host.emit("input", { source: "extension", text: `${original}${legacySuffix}` }) as InputResult;
		eq(legacyWrapped.action, "continue", "legacy-wrapped Inbox input is not wrapped again");

		const quoted = inboxReply({
			body: `The person quoted another assistant's note:\n\n${FUSION_INBOX_DIRECTIVE}\n\nPlease keep that in mind.`,
		});
		const quotedResult = await host.emit("input", { source: "extension", text: quoted }) as InputResult;
		eq(quotedResult.action, "transform", "quoted directive text inside the reply does not suppress wrapping");
		eq(
			quotedResult.text,
			`${quoted}${FUSION_INBOX_SUFFIX}`,
			"directive is still appended after a reply that quotes it",
		);
	});
});
