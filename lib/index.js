import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import s from "@deepseek-ai/schemastery";
import { setTimeout as setTimeout$1 } from "node:timers/promises";
import { execFile, spawn } from "node:child_process";
import { z } from "zod";
import { MessageId, freezeMessage } from "@deepseek-ai/dsh-llm";
import { createInterface } from "node:readline";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
// src/config.ts
/** Where the plugin keeps its state when the profile names no directory. */
const DEFAULT_STATE_DIR = join(homedir(), ".dsh", "dingtalk-todo");
/** Plugin configuration; DSH generates the settings form from this schema. */
const Config = s.object({
	stateDir: s.string().default(DEFAULT_STATE_DIR).description("Directory holding the self-chat cursor, deduplicated message ids, and the recent items the status page shows."),
	cli: s.string().default("").description("The personal-identity `dws` CLI: a command name on PATH or an absolute path. Sign in first, so `dws contact get-self` reports your identity."),
	listenAtMentions: s.boolean().default(true).description("Watch the live stream of messages that @-mention you."),
	watchSelfChat: s.boolean().default(true).description("Poll the messages you send to yourself and pass them through the same understanding."),
	pollSeconds: s.number().min(5).max(3600).step(1).default(30).description("Self-chat polling interval, in seconds."),
	ignoreSenders: s.array(s.string()).default([]).description("Senders to ignore completely, matched against the sender name on each message. Leave empty to accept everyone."),
	ignoreBots: s.boolean().default(true).description("Ignore bot senders: a sender that the group bot list or the platform bot search reports as a bot never creates a todo."),
	allowSenders: s.array(s.string()).default([]).description("Senders that are always treated as people, overriding the bot detection.")
}).description("Listens to your DingTalk @-mentions and the messages you send yourself, asks its own agent Session what each message asks of you, and archives it into a private DingTalk todo.");
// src/commands.ts
const TIMEOUT_MS = 9e4;
/** A `dws` invocation failure, capturing its diagnostics and API error code without echoing arguments (which may contain message text). */
var CliError = class extends Error {
	code;
	exitCode;
	constructor(message, code, exitCode) {
		super(message);
		this.code = code;
		this.exitCode = exitCode;
	}
};
/** Extracts a sanitized error from a failed subprocess. */
function commandError(error, program) {
	if (error instanceof Error && error.name === "AbortError") return error;
	const rawCode = error?.code;
	const exitCode = typeof rawCode === "number" ? rawCode : void 0;
	const stderr = error?.stderr;
	if (typeof stderr === "string") {
		const text = stderr.trim();
		let parsed;
		try {
			parsed = JSON.parse(text.slice(text.indexOf("{")));
		} catch {}
		const apiCode = parsed?.error?.code;
		if (parsed?.error?.message) return new CliError(`${parsed.error.message}${apiCode ? ` (${apiCode})` : ""}`, apiCode, exitCode);
		if (text) return new CliError(text.slice(0, 2e3), Number(/\bHTTP (\d{3})\b/.exec(text)?.[1]) || void 0, exitCode);
	}
	const killed = error?.killed;
	const signal = error?.signal;
	if (killed && signal === "SIGTERM") return new CliError(`dws timed out after ${TIMEOUT_MS / 1e3} s`, void 0, exitCode);
	if (signal) return new CliError(`dws was stopped by ${signal}`, void 0, exitCode);
	return new CliError(`${basename(program)} failed`, void 0, exitCode);
}
const SelfSchema = z.object({ result: z.array(z.object({ orgEmployeeModel: z.object({
	userId: z.string().min(1),
	openDingTalkId: z.string().min(1),
	orgUserName: z.string().optional(),
	orgMasterDisplayName: z.string().optional()
}) })).min(1) });
/** The configured CLI, or `dws` from PATH when none is configured. */
function program(cli) {
	return cli.trim() || "dws";
}
function exec(cli, args, signal) {
	return new Promise((resolve, reject) => {
		execFile(cli, args, {
			timeout: TIMEOUT_MS,
			maxBuffer: 16777216,
			signal,
			env: { ...process.env }
		}, (error, stdout) => {
			if (error) reject(commandError(error, cli));
			else resolve(stdout);
		});
	});
}
/**
* Verifies the `dws` CLI is signed in as the operator's own account and reads its identity.
* This is the plugin's startup check: it fails until the operator has signed in with `dws`.
*/
async function resolveIdentity(cli, signal) {
	const text = await exec(cli, [
		"contact",
		"get-self",
		"--format",
		"json"
	], signal);
	let value;
	try {
		value = JSON.parse(text.slice(text.indexOf("{")));
	} catch {
		throw new CliError("dws contact get-self 返回的不是 JSON；请先确认 dws 已登录");
	}
	const parsed = SelfSchema.safeParse(value);
	if (!parsed.success) throw new CliError("dws 没有返回你的钉钉身份；请先用 dws 登录个人身份");
	const profile = parsed.data.result[0].orgEmployeeModel;
	return {
		cli,
		userId: profile.userId,
		openDingtalkId: profile.openDingTalkId,
		name: profile.orgUserName || profile.orgMasterDisplayName || profile.userId
	};
}
/**
* Looks up bots by name. Finding the sender among the platform's bot accounts is how the plugin tells an app account
* (a monitoring or alert bot) apart from a person, without keeping a hand-maintained list.
*/
async function resolveBots(cli, query, signal) {
	return ((await dws(cli, [
		"chat",
		"bot",
		"find",
		"--query",
		query
	], signal)).result?.bots ?? []).flatMap((bot) => {
		const name = typeof bot.name === "string" ? bot.name.trim() : "";
		const openDingtalkId = bot.botOpenDingTalkId ?? bot.openDingTalkId ?? "";
		return name ? [{
			name,
			openDingtalkId
		}] : [];
	});
}
/**
* Lists the bots installed in one group. Group membership is the accurate source for senders the global bot search does
* not index: a system notification account such as 系统发布通知 shows up here but not in `chat bot find`.
*/
async function resolveGroupBots(cli, conversationId, signal) {
	if (!conversationId.trim()) return [];
	return ((await dws(cli, [
		"chat",
		"+chat-bots",
		"--group",
		conversationId
	], signal)).bots ?? []).flatMap((bot) => typeof bot.name === "string" && bot.name.trim() ? [bot.name.trim()] : []);
}
/** Runs a `dws` subcommand as the operator's own account and parses its JSON output. */
async function dws(cli, args, signal) {
	const output = await exec(cli, [
		...args,
		"--format",
		"json"
	], signal);
	try {
		return JSON.parse(output);
	} catch {
		throw new CliError(`dws ${args[0] ?? ""} 返回的不是 JSON`);
	}
}
// src/agent.ts
/**
* The analysis half of the plugin: one persistent DSH agent Session that reads each DingTalk message with the full agent
* (its system prompt, its model and its tools) and answers with the category/title/description JSON. Anything that goes
* wrong here is reported to the caller, which falls back to the plain LLM path, so a message is never dropped because the
* Session machinery is unavailable.
*/
/** The Session the plugin keeps for analysis; it shows up in the sidebar as「钉钉待办分析」. */
const ANALYSIS_SESSION = "dsh-dingtalk-todo:analysis";
/** One analysis turn should take seconds; a model that hangs must not wedge the listener. */
const TURN_TIMEOUT_MS = 6e4;
/** Serializes analysis turns on one persistent Session so two DingTalk messages never interleave. */
var Analyst = class {
	agent;
	chain = Promise.resolve();
	turns = 0;
	ctx;
	cwd;
	constructor(ctx, cwd) {
		this.ctx = ctx;
		this.cwd = cwd;
	}
	/** Runs one analysis turn and resolves with the assistant's text; rejects so the caller can fall back. */
	analyze(prompt) {
		const turn = this.chain.then(() => this.turn(prompt));
		this.chain = turn.catch(() => {});
		return turn;
	}
	async turn(prompt) {
		const agent = await this.ensure();
		this.turns += 1;
		agent.followup(freezeMessage({
			id: MessageId(`dsh-dingtalk-todo:${process.pid}:${this.turns}`),
			role: "user",
			content: [{
				type: "text",
				text: prompt
			}],
			source: {
				kind: "dsh-dingtalk-todo",
				form: "relay"
			}
		}));
		await Promise.race([agent.whenIdle(), setTimeout$1(TURN_TIMEOUT_MS).then(() => {
			throw new Error(`agent 分析超过 ${TURN_TIMEOUT_MS / 1e3} 秒`);
		})]);
		return lastAssistantText(agent);
	}
	async ensure() {
		if (this.agent) return this.agent;
		const controller = this.ctx.sessionController;
		if (!controller) throw new Error("sessionController 不可用，退回 LLM 分析");
		const sessionId = ANALYSIS_SESSION;
		let resolved = await controller.resolveAgent(sessionId);
		if ("error" in resolved) {
			if (resolved.error.code !== "session/not-found") throw new Error(`分析会话不可用：${resolved.error.code}`);
			try {
				await controller.create({
					sessionId,
					cwd: this.cwd
				});
			} catch {}
			resolved = await controller.resolveAgent(sessionId);
		}
		const agent = "agent" in resolved ? resolved.agent : void 0;
		if (!agent) throw new Error(`分析会话不可用：${"error" in resolved ? resolved.error.code : "unknown"}`);
		this.agent = agent;
		try {
			await controller.rename({
				sessionId,
				title: "钉钉待办分析"
			});
		} catch {}
		return agent;
	}
};
/** The newest assistant message's text, which is the JSON answer the analysis prompt asks for. */
function lastAssistantText(agent) {
	const events = agent.session.snapshotEvents();
	for (let index = events.length - 1; index >= 0; index -= 1) {
		const event = events[index];
		if (event.type !== "assistant/message") continue;
		const text = event.data.message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n").trim();
		if (text) return text;
	}
	throw new Error("agent 分析没有返回文本");
}
// src/text.ts
const PREFIX = {
	todo: "【待办】",
	notice: "【通知】",
	memo: "【备忘】"
};
const PRIORITY = {
	todo: "30",
	notice: "20",
	memo: "10"
};
/** First-line fallback summary for a todo title. */
function summarize(text, max = 40) {
	const clean = text.replace(/\s+/g, " ").trim();
	if (!clean) return "(无文字内容)";
	return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}
// src/loops.ts
/**
* The two DingTalk listeners: a live `user_im_message_receive_at` stream (messages that @-mention the operator) and a
* self-chat poll (messages the operator sends to themselves). Each message is understood by an LLM, categorized as a
* task, a notice or a memo, and archived into one private, categorized todo through the personal-identity `dws` CLI.
*/
const UNDERSTAND_SYSTEM = `你是钉钉个人助理的分诊器。先判断这条消息与用户本人有没有关系，再判断要用户干什么。

相关性（relevant）：
- true：明确点名要求用户本人处理、答复、确认、准备、提交；或直接涉及用户本人负责的事、他参与的项目、他发起的请求。
- false：@所有人 的例行通知、公告、播报、报表；别人之间的讨论或安排；群里的闲聊；机器人/系统播报；用户只是被抄送。
- 只有明确符合 false 的描述时才判 false；实在拿不准、看不出是否点名要求你时，按 true 处理，宁可多记一条，也不要漏掉真待办。

有关时（relevant 为 true），按内容归入三类之一：
- todo（待办）：需要用户本人去做、处理、跟进、答复、准备、提交的事。
- notice（通知）：不需要用户动手，主要是知会、同步、公告、别人的安排或信息。
- memo（备忘）：不需要行动但值得留存的信息、资料、链接、记录（尤其用户发给自己的内容）。

只输出一行 JSON，不要代码块、不要解释。有关时：
{"relevant":true,"category":"todo","title":"不超过30字，具体说明要做什么","description":"前因后果：谁、在哪、要求什么、背景/为什么"}
无关时：
{"relevant":false,"category":"notice","reason":"一句话说明为什么与用户无关"}

规则：
- title 不带【】前缀，也不写"待办/通知/备忘"字样。
- 消息没有文字（图片/文件）时，按上下文写标题，如"收到一张图片：<描述>"。
- 引用链是本条回复的原文（一路往上，可能含合并转发的多条），附近几条消息是同一会话里本条前后的内容：两者都只是上下文。
- 上下文与本条对不上号时（闲聊、别人的事、时间对不上、明显不是这件事），**当作不存在**：不要据此改写标题，不要把其中的任务安到本条头上，也不要凭空补充背景。
- 按语义判断，不要依赖关键词。`;
function promptFor(input) {
	return [
		`来源: ${input.source === "self" ? "用户发给自己" : input.all ? "群聊里 @所有人（也算 @我）" : "群聊里 @我"}`,
		`发送人: ${input.sender}`,
		input.time ? `时间: ${input.time}` : "",
		input.quoteChain?.length ? `引用链（本条回复的原文，一路往上，可能含合并转发的多条）:\n${input.quoteChain.map((line, index) => `${index + 1}. ${line}`).join("\n")}` : "",
		input.forward?.length ? `转发的消息:\n${input.forward.map((line, index) => `${index + 1}. ${line}`).join("\n")}` : "",
		input.nearby?.length ? `附近几条消息（仅作上下文，无关则忽略）:\n${input.nearby.map((line, index) => `${index + 1}. ${line}`).join("\n")}` : "",
		`正文: ${input.text || "(无文字内容)"}`
	].filter(Boolean).join("\n");
}
const UnderstoodSchema = z.object({
	relevant: z.boolean().optional(),
	category: z.enum([
		"todo",
		"notice",
		"memo"
	]),
	title: z.string().optional(),
	description: z.string().optional(),
	reason: z.string().optional()
});
/** Reads the model's one-line JSON answer; an unusable answer falls back to the raw message so nothing is lost. */
/** Parses the last balanced {...} in the text, so tool chatter or a preamble around the JSON is tolerated. */
function lastJsonObject(raw) {
	for (let end = raw.lastIndexOf("}"); end > 0; end = raw.lastIndexOf("}", end - 1)) {
		let depth = 0;
		for (let start = end; start >= 0; start -= 1) {
			const char = raw[start];
			if (char === "}") depth += 1;
			else if (char === "{") {
				depth -= 1;
				if (depth === 0) return raw.slice(start, end + 1);
			}
		}
	}
}
function parseUnderstood(raw, input) {
	const candidate = lastJsonObject(raw);
	if (candidate) try {
		const parsed = UnderstoodSchema.safeParse(JSON.parse(candidate));
		if (parsed.success) return {
			relevant: parsed.data.relevant !== false,
			category: parsed.data.category,
			title: parsed.data.title?.trim() || summarize(input.text),
			detail: parsed.data.description?.trim() || input.text,
			reason: parsed.data.reason?.trim() || void 0
		};
	} catch {}
	return {
		relevant: true,
		category: input.source === "self" ? "memo" : "todo",
		title: summarize(input.text),
		detail: input.text
	};
}
/** The prompt an agent Session gets: the same instructions the plain LLM path uses, plus a no-tool reminder. */
function analysisPrompt(input) {
	return `${UNDERSTAND_SYSTEM}\n\n你可以按需使用工具查证或补信息；查完必须用一行 JSON 收尾，不要解释、不要代码块。\n\n${promptFor(input)}`;
}
/** One analysis call; the runtime owns the retry policy so a failure never silently downgrades to another model. */
async function attempt(rt, input, signal) {
	return rt.understand(input, signal);
}
const messageOf$1 = (error) => error instanceof Error ? error.message : String(error);
/** Rejects as soon as `signal` aborts, so a listener parked on the identity wait still stops promptly. */
function abortable$1(promise, signal) {
	if (signal.aborted) return Promise.reject(/* @__PURE__ */ new Error("stopped"));
	return new Promise((resolve, reject) => {
		const onAbort = () => {
			signal.removeEventListener("abort", onAbort);
			reject(/* @__PURE__ */ new Error("stopped"));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then((value) => {
			signal.removeEventListener("abort", onAbort);
			resolve(value);
		}, (error) => {
			signal.removeEventListener("abort", onAbort);
			reject(error);
		});
	});
}
function consumerRetry(previous, ranMs) {
	return ranMs >= 6e4 ? 1e3 : Math.min((previous ?? 1e3) * 2, 6e4);
}
const AtMentionEventSchema = z.object({
	event_id: z.string(),
	event_type: z.string().optional(),
	message_id: z.string().optional(),
	conversation_id: z.string().optional(),
	content: z.string().default(""),
	sender: z.string().optional(),
	sender_open_dingtalk_id: z.string().optional(),
	create_time: z.string().optional(),
	quoted_message: z.unknown().optional(),
	forward_messages: z.array(z.unknown()).optional()
}).passthrough();
function quotedText(quoted) {
	if (typeof quoted === "string") return quoted;
	if (quoted && typeof quoted === "object") {
		const record = quoted;
		for (const key of [
			"content",
			"text",
			"title",
			"description"
		]) {
			const value = record[key];
			if (typeof value === "string" && value.trim()) return value.trim();
		}
	}
	return "";
}
const QUOTE_KEYS = [
	"quotedMessage",
	"quoted_message",
	"quoted",
	"replyMessage",
	"reply_message",
	"referenceMessage",
	"reference",
	"content",
	"text",
	"body",
	"data"
];
const FORWARD_KEYS = [
	"forwardMessages",
	"forward_messages",
	"messages",
	"items",
	"list"
];
/** Walks the quoted-message chain (and merged-forward payloads) so the model sees what the reply is about. */
function quoteChainOf(quoted, depth = 0, seen = /* @__PURE__ */ new WeakSet(), out = []) {
	if (!quoted || depth > 5 || out.length >= 20) return out;
	if (typeof quoted === "string") {
		const text = quoted.trim();
		if (text) out.push(text.slice(0, 400));
		return out;
	}
	if (typeof quoted !== "object") return out;
	if (seen.has(quoted)) return out;
	seen.add(quoted);
	const record = quoted;
	const text = quotedText(record);
	if (text) {
		const sender = [
			record.sender,
			record.senderName,
			record.sender_name
		].find((value) => typeof value === "string" && value.trim());
		const head = [[record.createTime, record.create_time].find((value) => typeof value === "string" && value.trim()), sender].filter(Boolean).join(" ");
		const line = head ? `${head}：${text}` : text;
		if (!out.includes(line)) out.push(line.slice(0, 400));
	}
	for (const key of FORWARD_KEYS) {
		const nested = record[key];
		if (Array.isArray(nested)) for (const item of nested) quoteChainOf(item, depth + 1, seen, out);
	}
	for (const key of QUOTE_KEYS) {
		const nested = record[key];
		if (nested && typeof nested === "object") quoteChainOf(nested, depth + 1, seen, out);
	}
	return out;
}
function forwardTexts(forward) {
	if (!forward?.length) return [];
	return forward.map((item) => quotedText(item)).filter((text) => text.length > 0);
}
/** Group messages that reach the operator through @所有人 instead of a personal @. */
const ALL_MENTION = /@所有人|@全体成员|@all\b/i;
/** Whether the configured ignore list covers this sender: exact match, or the sender name contains an entry. */
function ignoredSender(senders, sender) {
	const value = sender.trim().toLowerCase();
	if (!value) return false;
	return senders.some((item) => {
		const name = item.trim().toLowerCase();
		return name.length > 0 && (value === name || value.includes(name));
	});
}
/** Whether any bot with that name is the sender: exact, or the sender carries the bot name with a suffix. */
function botMatch(sender, bots) {
	const value = sender.trim();
	if (!value) return false;
	return bots.some((bot) => {
		const name = bot.name.trim();
		return name.length > 0 && (value === name || value.includes(name));
	});
}
/** The bot names of one group, fetched once per conversation and cached in the state file. */
async function groupBotNames(rt, conversationId) {
	if (!conversationId.trim()) return [];
	const cached = rt.state.groupBots[conversationId];
	if (cached) return cached;
	let names = [];
	try {
		names = await resolveGroupBots(rt.program, conversationId, rt.signal);
	} catch {
		return [];
	}
	rt.state.groupBots = {
		...rt.state.groupBots,
		[conversationId]: names
	};
	rt.touch();
	return names;
}
/** Classifies a sender as a bot once per name (cached in the state file); lookup failures keep the message. */
async function botSender(rt, sender, conversationId) {
	if (!rt.config.ignoreBots || !sender.trim()) return false;
	if (ignoredSender(rt.config.allowSenders, sender)) return false;
	if (conversationId) {
		if (botMatch(sender, (await groupBotNames(rt, conversationId)).map((name) => ({ name })))) {
			rt.state.bots = {
				...rt.state.bots,
				[sender]: true
			};
			rt.touch();
			return true;
		}
	}
	const cached = rt.state.bots[sender];
	if (cached !== void 0) return cached;
	let isBot = false;
	try {
		isBot = botMatch(sender, await resolveBots(rt.program, sender, rt.signal));
	} catch {
		return false;
	}
	rt.state.bots = {
		...rt.state.bots,
		[sender]: isBot
	};
	rt.touch();
	return isBot;
}
/** Whether an event from the two streams is an @ of the operator: a personal @, or @所有人 in the all-members stream. */
function wantedMention(event) {
	return event.event_type !== "user_im_message_receive_group_all" || ALL_MENTION.test(event.content);
}
const NEARBY_LIMIT = 5;
/** Reads messages immediately before/after one, so the model can see the thread. Best effort: never fails the archive. */
async function nearbyMessages(rt, conversationId, time, currentId, limit = NEARBY_LIMIT) {
	if (!conversationId || !time) return [];
	const read = async (direction) => {
		try {
			return ((await dws(rt.program, [
				"chat",
				"message",
				"list",
				"--group",
				conversationId,
				"--time",
				time,
				"--direction",
				direction,
				"--limit",
				String(limit)
			])).result?.messages ?? []).flatMap((raw) => {
				const parsed = SelfMessageSchema.safeParse(raw);
				if (!parsed.success || parsed.data.openMessageId === currentId || !parsed.data.content?.trim()) return [];
				const at = parsed.data.createTime ?? "";
				const sender = parsed.data.sender ?? "";
				return [`${at}${sender ? ` ${sender}` : ""}：${parsed.data.content.trim().slice(0, 120)}`];
			});
		} catch {
			return [];
		}
	};
	const older = (await read("older")).reverse();
	const newer = await read("newer");
	return [...older, ...newer];
}
function atMentionNote(event) {
	const parts = [`来自 ${event.sender || event.sender_open_dingtalk_id || "未知"} ${event.event_type === "user_im_message_receive_group_all" ? "@所有人" : "@我"}`];
	if (event.create_time) parts.push(`时间: ${event.create_time}`);
	const quote = quotedText(event.quoted_message);
	if (quote) parts.push(`引用: ${quote}`);
	return parts.join("\n");
}
async function handleAtMention(rt, event, signal) {
	const self = rt.user();
	if (event.sender_open_dingtalk_id && event.sender_open_dingtalk_id === self.openDingtalkId) return;
	if (rt.state.atSeen[event.event_id]) return;
	const key = event.message_id ?? event.event_id;
	if (rt.state.msgSeen[key]) return;
	const all = event.event_type === "user_im_message_receive_group_all";
	if (!wantedMention(event)) return;
	if (ignoredSender(rt.config.ignoreSenders, event.sender ?? event.sender_open_dingtalk_id ?? "")) return;
	if (await botSender(rt, event.sender ?? "", event.conversation_id)) return;
	rt.state.atSeen = {
		...rt.state.atSeen,
		[event.event_id]: true
	};
	rt.state.msgSeen = {
		...rt.state.msgSeen,
		[key]: true
	};
	rt.touch();
	const input = {
		source: "at",
		all,
		sender: event.sender || event.sender_open_dingtalk_id || "未知",
		time: event.create_time || "",
		text: event.content,
		quoteChain: quoteChainOf(event.quoted_message),
		forward: forwardTexts(event.forward_messages),
		nearby: await nearbyMessages(rt, event.conversation_id, event.create_time, event.message_id)
	};
	let understood;
	try {
		understood = await attempt(rt, input, signal);
	} catch (error) {
		rt.status.set("at", "error", `理解失败，原文归档：${messageOf$1(error)}`);
		understood = {
			relevant: true,
			category: "todo",
			title: summarize(input.text),
			detail: `${input.text}\n\n（AI 理解失败，原文归档）`
		};
	}
	if (!understood.relevant) {
		rt.skip(understood, "at", atMentionNote(event));
		return;
	}
	await rt.archive(understood, "at", atMentionNote(event), signal).catch((error) => {
		rt.status.set("at", "error", messageOf$1(error));
	});
}
async function consume(rt, signal) {
	const self = rt.user();
	const child = spawn(self.cli, [
		"event",
		"consume",
		"user_im_message_receive_at",
		"user_im_message_receive_group_all",
		"--flatten",
		"-f",
		"ndjson"
	], {
		stdio: [
			"pipe",
			"pipe",
			"pipe"
		],
		env: { ...process.env }
	});
	const stdout = createInterface({ input: child.stdout });
	const stderr = createInterface({ input: child.stderr });
	let diagnostic = "";
	let ready = false;
	let chain = Promise.resolve();
	const stop = () => {
		child.stdin?.end();
		child.kill("SIGTERM");
	};
	signal.addEventListener("abort", stop, { once: true });
	const timeout = setTimeout(() => {
		diagnostic = "钉钉事件流 45 秒内没有就绪";
		stop();
	}, 45e3);
	stderr.on("line", (line) => {
		diagnostic = line.slice(0, 4e3);
		if (line.startsWith("[event] ready")) {
			ready = true;
			clearTimeout(timeout);
			rt.status.set("at", "running", "正在监听 @我 / @所有人 的消息");
		} else if (/warn|error|drop|fail/i.test(line)) rt.status.set("at", "error", line);
	});
	stdout.on("line", (line) => {
		if (!line.trim()) return;
		chain = chain.then(async () => {
			let value;
			try {
				value = JSON.parse(line);
			} catch {
				return;
			}
			const parsed = AtMentionEventSchema.safeParse(value);
			if (parsed.success) await handleAtMention(rt, parsed.data, signal);
		}).catch((error) => {
			rt.status.set("at", "error", messageOf$1(error));
		});
	});
	try {
		await new Promise((resolve, reject) => {
			child.once("error", reject);
			child.once("close", (code) => {
				if (signal.aborted) resolve();
				else reject(/* @__PURE__ */ new Error(`钉钉事件流退出（code=${code}, ready=${ready}）：${diagnostic}`));
			});
		});
	} finally {
		clearTimeout(timeout);
		signal.removeEventListener("abort", stop);
		stdout.close();
		stderr.close();
		await chain;
	}
}
async function watchMentions(rt) {
	if (!rt.config.listenAtMentions) {
		rt.status.set("at", "paused", "已关闭");
		return;
	}
	try {
		await abortable$1(rt.awaitUser(), rt.signal);
	} catch {
		return;
	}
	rt.status.set("at", "starting", "正在连接钉钉事件流");
	let retry;
	while (!rt.signal.aborted) {
		const began = Date.now();
		try {
			await consume(rt, rt.signal);
		} catch (error) {
			if (!rt.signal.aborted) rt.status.set("at", "error", messageOf$1(error));
		}
		retry = consumerRetry(retry, Date.now() - began);
		if (rt.signal.aborted) break;
		await setTimeout$1(retry, void 0, { signal: rt.signal }).catch(() => {});
	}
	rt.status.set("at", "paused", "已停止");
}
const SelfMessageSchema = z.object({
	openMessageId: z.string().optional(),
	content: z.string().optional().default(""),
	messageType: z.string().optional(),
	createTime: z.string().optional(),
	sender: z.string().optional()
}).passthrough();
z.object({
	success: z.boolean().optional(),
	result: z.object({
		messages: z.array(z.unknown()).default([]),
		hasMore: z.boolean().default(false)
	}).optional()
}).passthrough();
/** Current local clock in DingTalk's `yyyy-MM-dd HH:mm:ss` cursor format (Asia/Shanghai). */
function nowLocal() {
	const parts = new Intl.DateTimeFormat("en-CA", {
		timeZone: "Asia/Shanghai",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
		hour12: false
	}).formatToParts(/* @__PURE__ */ new Date());
	const get = (type) => parts.find((part) => part.type === type)?.value ?? "";
	return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}:${get("second")}`;
}
async function handleSelfMessage(rt, message, signal, nearby = [], quoteChain = []) {
	const input = {
		source: "self",
		sender: "我",
		time: message.createTime || "",
		text: message.content || "",
		nearby,
		quoteChain
	};
	let understood;
	try {
		understood = await attempt(rt, input, signal);
	} catch (error) {
		rt.status.set("self", "error", `理解失败，原文归档：${messageOf$1(error)}`);
		understood = {
			relevant: true,
			category: "memo",
			title: summarize(input.text || message.messageType || ""),
			detail: `${input.text || "(无文字内容)"}\n\n（AI 理解失败，原文归档）`
		};
	}
	understood = {
		...understood,
		relevant: true
	};
	const kind = message.messageType ? ` · ${message.messageType}` : "";
	await rt.archive(understood, "self", message.createTime ? `发给自己${kind} · ${message.createTime}` : `发给自己${kind}`, signal).catch((error) => {
		rt.status.set("self", "error", messageOf$1(error));
	});
}
async function pollOnce(rt, signal) {
	const self = rt.user();
	let time = rt.state.selfCursor || nowLocal();
	let hasMore = true;
	while (hasMore) {
		const page = await dws(rt.program, [
			"chat",
			"message",
			"list",
			"--open-dingtalk-id",
			self.openDingtalkId,
			"--time",
			time,
			"--direction",
			"newer",
			"--limit",
			"50"
		], signal);
		if (page.success === false) throw new Error(`dws chat message list 失败：${JSON.stringify(page).slice(0, 500)}`);
		const messages = page.result?.messages ?? [];
		for (const raw of messages) {
			const parsed = SelfMessageSchema.safeParse(raw);
			if (!parsed.success || !parsed.data.openMessageId) continue;
			if (rt.state.selfSeen[parsed.data.openMessageId]) continue;
			rt.state.selfSeen = {
				...rt.state.selfSeen,
				[parsed.data.openMessageId]: true
			};
			const nearby = messages.flatMap((otherRaw) => {
				const other = SelfMessageSchema.safeParse(otherRaw);
				return other.success && other.data.openMessageId !== parsed.data.openMessageId && other.data.content?.trim() ? [`${other.data.createTime ?? ""}：${other.data.content.trim().slice(0, 120)}`] : [];
			}).reverse().slice(0, 6);
			try {
				await handleSelfMessage(rt, parsed.data, signal, nearby, quoteChainOf(raw));
			} catch (error) {
				rt.status.set("self", "error", messageOf$1(error));
			}
		}
		for (const raw of messages) {
			const parsed = SelfMessageSchema.safeParse(raw);
			if (parsed.success && parsed.data.createTime && parsed.data.createTime > time) time = parsed.data.createTime;
		}
		hasMore = page.result?.hasMore ?? false;
		if (!messages.length) break;
	}
	rt.state.selfCursor = time;
	rt.touch();
}
async function pollSelfChat(rt) {
	if (!rt.config.watchSelfChat) {
		rt.status.set("self", "paused", "已关闭");
		return;
	}
	try {
		await abortable$1(rt.awaitUser(), rt.signal);
	} catch {
		return;
	}
	while (!rt.signal.aborted) {
		try {
			await pollOnce(rt, rt.signal);
			rt.status.set("self", "running", `正在轮询发给我自己的消息（每 ${rt.config.pollSeconds} 秒）`);
		} catch (error) {
			if (!rt.signal.aborted) rt.status.set("self", "error", messageOf$1(error));
		}
		await setTimeout$1(rt.config.pollSeconds * 1e3, void 0, { signal: rt.signal }).catch(() => {});
	}
	rt.status.set("self", "paused", "已停止");
}
// src/state.ts
const emptyState = () => ({
	atSeen: {},
	msgSeen: {},
	selfCursor: "",
	selfSeen: {},
	bots: {},
	groupBots: {},
	recent: []
});
/** Keeps only the newest 20 items. */
const pushRecent = (list, item) => [...list, item].slice(-20);
/** Persists the cursor, deduplication and recent-item state as one JSON document. */
var Store = class {
	file;
	constructor(dir) {
		this.file = join(dir, "state.json");
	}
	read() {
		try {
			const parsed = JSON.parse(readFileSync(this.file, "utf8"));
			return {
				...emptyState(),
				...parsed
			};
		} catch {
			return emptyState();
		}
	}
	write(state) {
		try {
			mkdirSync(dirname(this.file), { recursive: true });
			const tmp = `${this.file}.${process.pid}.tmp`;
			writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
			renameSync(tmp, this.file);
		} catch {}
	}
};
// src/status.ts
/** The tiny status board the status page renders: whether the loops run and what each listener is doing. */
var StatusBoard = class {
	identity;
	problem;
	stopped = false;
	listeners = {
		at: {
			state: "starting",
			detail: "等待启动"
		},
		self: {
			state: "starting",
			detail: "等待启动"
		}
	};
	set(which, state, detail) {
		this.listeners[which] = {
			state,
			detail,
			at: (/* @__PURE__ */ new Date()).toISOString()
		};
	}
	stop() {
		this.stopped = true;
	}
	snapshot(input) {
		return {
			running: !this.stopped && this.identity !== void 0,
			...this.problem ? { problem: this.problem } : {},
			...this.identity ? { identity: {
				name: this.identity.name,
				userId: this.identity.userId
			} } : {},
			program: input.program,
			stateDir: input.stateDir,
			listeners: {
				at: { ...this.listeners.at },
				self: { ...this.listeners.self }
			},
			recent: input.recent
		};
	}
};
// src/runtime.ts
const messageOf = (error) => error instanceof Error ? error.message : String(error);
/** One analysis turn, retried on failure: an agent hiccup must not silently hand the message to a weaker path. */
const ANALYSIS_ATTEMPTS = 3;
/** Rejects as soon as `signal` aborts, so a stopped listener does not wait for an in-flight analysis. */
function abortable(promise, signal) {
	if (signal.aborted) return Promise.reject(/* @__PURE__ */ new Error("stopped"));
	return new Promise((resolve, reject) => {
		const onAbort = () => {
			signal.removeEventListener("abort", onAbort);
			reject(/* @__PURE__ */ new Error("stopped"));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then((value) => {
			signal.removeEventListener("abort", onAbort);
			resolve(value);
		}, (error) => {
			signal.removeEventListener("abort", onAbort);
			reject(error);
		});
	});
}
/** Owns the dws identity, the persisted state, the status board and the two listeners. */
var Runtime = class {
	config;
	status = new StatusBoard();
	state;
	store;
	analyst;
	controller = new AbortController();
	currentUser;
	userReady;
	resolveUser;
	loops = Promise.resolve();
	saveTimer;
	stopped = false;
	ctx;
	constructor(ctx, config) {
		this.ctx = ctx;
		this.config = config;
		this.store = new Store(config.stateDir);
		this.analyst = new Analyst(ctx, config.stateDir);
		this.state = this.store.read();
		this.userReady = new Promise((resolve) => {
			this.resolveUser = resolve;
		});
	}
	get signal() {
		return this.controller.signal;
	}
	get program() {
		return program(this.config.cli);
	}
	async start() {
		this.resolveIdentity();
		this.loops = Promise.allSettled([watchMentions(this), pollSelfChat(this)]);
		await Promise.race([this.userReady, setTimeout$1(3e3)]);
	}
	async stop() {
		if (this.stopped) return;
		this.stopped = true;
		if (this.saveTimer) {
			clearTimeout(this.saveTimer);
			this.saveTimer = void 0;
		}
		this.controller.abort();
		this.store.write(this.state);
		await this.loops.catch(() => {});
		this.status.stop();
	}
	user() {
		if (!this.currentUser) throw new Error("dws 身份尚未就绪");
		return this.currentUser;
	}
	awaitUser() {
		return this.userReady;
	}
	touch() {
		if (this.saveTimer) return;
		this.saveTimer = setTimeout(() => {
			this.saveTimer = void 0;
			this.store.write(this.state);
		}, 500);
		this.saveTimer.unref?.();
	}
	snapshot() {
		return this.status.snapshot({
			program: this.program,
			stateDir: this.config.stateDir,
			recent: this.state.recent
		});
	}
	summary() {
		return this.currentUser ? `已登录 ${this.currentUser.name}（${this.currentUser.userId}）；状态页 /dsh-dingtalk-todo` : `等待 dws 身份${this.status.problem ? `：${this.status.problem}` : ""}`;
	}
	/**
	* Analysis always goes through the plugin's own agent Session, so the message is read by the full agent (its prompt,
	* model and tools). A failed or timed-out turn is retried; when every retry fails the caller archives the raw text, so
	* nothing is dropped and no second, weaker model is consulted.
	*/
	async understand(input, signal) {
		const prompt = analysisPrompt(input);
		let lastError;
		for (let attempt = 1; attempt <= ANALYSIS_ATTEMPTS; attempt += 1) try {
			return parseUnderstood(await abortable(this.analyst.analyze(prompt), signal), input);
		} catch (error) {
			lastError = error;
			if (signal.aborted) break;
			this.status.set(input.source, "running", `agent 分析失败，第 ${attempt} 次重试`);
			if (attempt < ANALYSIS_ATTEMPTS) await setTimeout$1(attempt * 1e3, void 0, { signal }).catch(() => {});
		}
		throw lastError instanceof Error ? lastError : new Error(String(lastError));
	}
	async archive(understood, source, note, signal) {
		const self = this.user();
		const title = PREFIX[understood.category] + summarize(understood.title, 30);
		try {
			const taskId = (await dws(this.program, [
				"todo",
				"task",
				"create",
				"--title",
				title,
				"--executors",
				self.userId,
				"--priority",
				PRIORITY[understood.category]
			], signal)).result?.taskId;
			if (!taskId) throw new Error("dws todo task create 没有返回 taskId");
			const detail = [understood.detail, note].filter(Boolean).join("\n\n");
			await dws(this.program, [
				"todo",
				"comment",
				"add",
				"--task-id",
				taskId,
				"--content",
				detail
			], signal);
			this.record({
				at: (/* @__PURE__ */ new Date()).toISOString(),
				source,
				category: understood.category,
				title,
				taskId,
				ok: true
			});
		} catch (error) {
			this.record({
				at: (/* @__PURE__ */ new Date()).toISOString(),
				source,
				category: understood.category,
				title,
				ok: false,
				error: messageOf(error)
			});
			throw error;
		}
	}
	/** Unrelated messages are shown as skipped on the panel, so each @ is still accounted for. */
	skip(understood, source, note) {
		this.record({
			at: (/* @__PURE__ */ new Date()).toISOString(),
			source,
			category: understood.category,
			title: PREFIX[understood.category] + summarize(understood.title, 30),
			ok: true,
			status: "skipped",
			reason: understood.reason ?? note
		});
	}
	record(item) {
		this.state.recent = pushRecent(this.state.recent, item);
		this.touch();
	}
	async resolveIdentity() {
		while (!this.signal.aborted) try {
			const user = await resolveIdentity(this.program, this.signal);
			this.currentUser = user;
			this.status.identity = user;
			this.status.problem = void 0;
			this.resolveUser(user);
			return;
		} catch (error) {
			this.status.problem = messageOf(error);
			this.status.set("at", "paused", "等待 dws 身份");
			this.status.set("self", "paused", "等待 dws 身份");
			await setTimeout$1(15e3, void 0, { signal: this.signal }).catch(() => {});
		}
	}
};
// src/web.ts
const DATA = "/dsh-dingtalk-todo/state.json";
function send(res, status, body, type) {
	res.writeHead(status, {
		"content-type": type,
		"cache-control": "no-store"
	});
	res.end(body);
}
/** Registers the read-only JSON feed the sidebar panel polls; there is no standalone page. */
function registerStatusPage(webServer, snapshot, onError) {
	return webServer.register({
		kind: "exact",
		path: DATA,
		handler: (req, res) => {
			if (req.method !== "GET" && req.method !== "HEAD") {
				send(res, 405, "Method Not Allowed", "text/plain; charset=utf-8");
				return;
			}
			try {
				send(res, 200, JSON.stringify(snapshot()), "application/json; charset=utf-8");
			} catch (error) {
				onError(error);
				send(res, 500, "{\"error\":\"internal\"}", "application/json; charset=utf-8");
			}
		}
	});
}
// src/index.ts
const name = "dsh-dingtalk-todo";
const inject = ["sessionController", "webServer"];
async function apply(ctx, config) {
	const runtime = new Runtime(ctx, config);
	ctx.effect(() => async () => {
		await runtime.stop();
	}, "dsh-dingtalk-todo: stop the listeners");
	ctx.effect(() => registerStatusPage(ctx.webServer, () => runtime.snapshot(), (error) => {
		ctx.logger.warn("dsh-dingtalk-todo 状态页出错: %s", String(error));
	}), "dsh-dingtalk-todo: status page");
	await runtime.start();
	ctx.logger.info("dsh-dingtalk-todo: %s", runtime.summary());
}
export { Config, apply, inject, name };
