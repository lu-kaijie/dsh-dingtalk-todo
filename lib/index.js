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
	provider: s.string().default("deepseek-account").description("LLM provider used to understand and categorize each message."),
	model: s.string().default("deepseek-flash").description("LLM model used to understand and categorize each message.")
}).description("Listens to your DingTalk @-mentions and the messages you send yourself, asks an LLM what each message asks of you, and archives it into a private DingTalk todo.");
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
		name: profile.orgMasterDisplayName || profile.orgUserName || profile.userId
	};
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
const UNDERSTAND_SYSTEM = `你是钉钉个人助理的分诊器。你要"理解"一条钉钉消息到底要用户干什么，再把它归入三类之一。

- todo（待办）：需要用户本人去做、处理、跟进、答复、准备、提交的事。
- notice（通知）：不需要用户动手，主要是知会、同步、公告、别人的安排或信息。
- memo（备忘）：不需要行动但值得留存的信息、资料、链接、记录（尤其用户发给自己的内容）。

只输出一行 JSON，不要代码块、不要解释：
{"category":"todo","title":"不超过30字，具体说明要做什么","description":"前因后果：谁、在哪、要求什么、背景/为什么"}

规则：
- title 不带【】前缀，也不写"待办/通知/备忘"字样。
- 消息没有文字（图片/文件）时，按上下文写标题，如"收到一张图片：<描述>"。
- 附近几条消息只是参考上下文；与本条无关（闲聊、别人的事、对不上号）就忽略，绝不把无关内容写进标题或描述。
- 按语义判断，不要依赖关键词。`;
function promptFor(input) {
	return [
		`来源: ${input.source === "self" ? "用户发给自己" : input.all ? "群聊里 @所有人（也算 @我）" : "群聊里 @我"}`,
		`发送人: ${input.sender}`,
		input.time ? `时间: ${input.time}` : "",
		input.quote ? `被引用的消息: ${input.quote}` : "",
		input.forward?.length ? `转发的消息:\n${input.forward.map((line, index) => `${index + 1}. ${line}`).join("\n")}` : "",
		input.nearby?.length ? `附近几条消息（仅作上下文，无关则忽略）:\n${input.nearby.map((line, index) => `${index + 1}. ${line}`).join("\n")}` : "",
		`正文: ${input.text || "(无文字内容)"}`
	].filter(Boolean).join("\n");
}
const UnderstoodSchema = z.object({
	category: z.enum([
		"todo",
		"notice",
		"memo"
	]),
	title: z.string(),
	description: z.string().optional()
});
/** One LLM pass: understand the message and produce a category, a concrete todo title and its background. */
async function understand(llm, route, input, signal) {
	const resolved = await llm.resolveCallConfig({
		provider: route.provider,
		model: route.model
	});
	const chunks = [];
	for await (const chunk of llm.stream({
		provider: resolved.provider,
		model: resolved.model,
		temperature: 0,
		maxTokens: 400,
		system: UNDERSTAND_SYSTEM,
		signal,
		messages: [{
			role: "user",
			content: [{
				type: "text",
				text: promptFor(input)
			}]
		}]
	})) if (chunk.type === "text-delta") chunks.push(chunk.text);
	return parseUnderstood(chunks.join("").trim(), input);
}
/** Reads the model's one-line JSON answer; an unusable answer falls back to the raw message so nothing is lost. */
function parseUnderstood(raw, input) {
	const start = raw.indexOf("{");
	const end = raw.lastIndexOf("}");
	if (start >= 0 && end > start) try {
		const parsed = UnderstoodSchema.safeParse(JSON.parse(raw.slice(start, end + 1)));
		if (parsed.success) return {
			category: parsed.data.category,
			title: parsed.data.title.trim() || summarize(input.text),
			detail: parsed.data.description?.trim() || input.text
		};
	} catch {}
	return {
		category: input.source === "self" ? "memo" : "todo",
		title: summarize(input.text),
		detail: input.text
	};
}
/** The prompt an agent Session gets: the same instructions the plain LLM path uses, plus a no-tool reminder. */
function analysisPrompt(input) {
	return `${UNDERSTAND_SYSTEM}\n\n不要调用任何工具，直接给出一行 JSON。\n\n${promptFor(input)}`;
}
/** Understand with one retry; on total failure the caller archives the raw message so nothing is dropped. */
async function attempt(rt, input, signal) {
	return rt.understand(input, signal).catch(() => rt.understand(input, signal));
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
	if (quoted && typeof quoted === "object" && "content" in quoted) {
		const content = quoted.content;
		return typeof content === "string" ? content : "";
	}
	return "";
}
function forwardTexts(forward) {
	if (!forward?.length) return [];
	return forward.map((item) => quotedText(item)).filter((text) => text.length > 0);
}
/** Group messages that reach the operator through @所有人 instead of a personal @. */
const ALL_MENTION = /@所有人|@全体成员|@all\b/i;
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
		quote: quotedText(event.quoted_message),
		forward: forwardTexts(event.forward_messages),
		nearby: await nearbyMessages(rt, event.conversation_id, event.create_time, event.message_id)
	};
	let understood;
	try {
		understood = await attempt(rt, input, signal);
	} catch (error) {
		rt.status.set("at", "error", `理解失败，原文归档：${messageOf$1(error)}`);
		understood = {
			category: "todo",
			title: summarize(input.text),
			detail: `${input.text}\n\n（AI 理解失败，原文归档）`
		};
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
async function handleSelfMessage(rt, message, signal, nearby = []) {
	const input = {
		source: "self",
		sender: "我",
		time: message.createTime || "",
		text: message.content || "",
		nearby
	};
	let understood;
	try {
		understood = await attempt(rt, input, signal);
	} catch (error) {
		rt.status.set("self", "error", `理解失败，原文归档：${messageOf$1(error)}`);
		understood = {
			category: "memo",
			title: summarize(input.text || message.messageType || ""),
			detail: `${input.text || "(无文字内容)"}\n\n（AI 理解失败，原文归档）`
		};
	}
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
				await handleSelfMessage(rt, parsed.data, signal, nearby);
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
	get llm() {
		return this.ctx.llm;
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
	* Analysis goes through the plugin's own agent Session first, so the message is read by the full agent (its prompt,
	* model and tools). If the Session cannot answer in time—or the agent runtime is unavailable—the plain LLM path keeps
	* the promise that every message still becomes a todo.
	*/
	understand(input, signal) {
		const fallback = () => understand(this.llm, {
			provider: this.config.provider,
			model: this.config.model
		}, input, signal);
		return abortable(this.analyst.analyze(analysisPrompt(input)).then((raw) => parseUnderstood(raw, input)), signal).catch(fallback);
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
const PATH = "/dsh-dingtalk-todo";
const DATA = `${PATH}/state.json`;
function send(res, status, body, type) {
	res.writeHead(status, {
		"content-type": type,
		"cache-control": "no-store"
	});
	res.end(body);
}
function page(snapshot) {
	return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>钉钉待办助手</title>
<style>
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;background:#0b0c10;color:#e8eaed;font:14px/1.6 -apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Microsoft YaHei",sans-serif}
main{max-width:760px;margin:0 auto;padding:32px 20px 64px}
header{display:flex;align-items:center;gap:12px;margin-bottom:8px}
h1{font-size:20px;margin:0;font-weight:600}
.pill{padding:2px 10px;border-radius:999px;font-size:12px;border:1px solid #2a2e39}
.pill.ok{color:#4ade80;border-color:#1f3b2a;background:#0f1f16}
.pill.warn{color:#fbbf24;border-color:#3d3020;background:#1f1810}
.meta{margin:0 0 20px;color:#8b93a7;font-size:13px;word-break:break-all}
.problem{margin:0 0 20px;padding:10px 12px;border-radius:8px;background:#2a1212;border:1px solid #522;color:#fca5a5;font-size:13px;white-space:pre-wrap}
.card{background:#111318;border:1px solid #1f232c;border-radius:10px;padding:16px 18px;margin-bottom:16px}
h2{font-size:13px;margin:0 0 12px;color:#8b93a7;font-weight:600;letter-spacing:.04em;text-transform:uppercase}
.row{display:flex;align-items:center;gap:10px;padding:6px 0;border-top:1px solid #1a1e26}
.row:first-child{border-top:0}
.dot{width:8px;height:8px;border-radius:50%;background:#565d6d;flex:none}
.dot.ok{background:#4ade80}
.dot.warn{background:#fbbf24}
.dot.err{background:#f87171}
.name{min-width:84px;color:#c4c9d4}
.state{font-size:12px;color:#8b93a7;min-width:44px}
.detail{color:#6b7385;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.empty{color:#6b7385;font-size:13px}
.item{display:flex;align-items:baseline;gap:10px;padding:7px 0;border-top:1px solid #1a1e26;flex-wrap:wrap}
.item:first-child{border-top:0}
.title{flex:1;min-width:200px;color:#e8eaed;word-break:break-word}
.tag{font-size:11px;color:#8b93a7;border:1px solid #262b36;border-radius:6px;padding:1px 6px}
.time{font-size:11px;color:#5d6577;font-variant-numeric:tabular-nums}
.errtext{flex-basis:100%;padding-left:18px;font-size:12px;color:#f87171;word-break:break-word}
.foot{margin-top:24px;color:#4d5566;font-size:12px;word-break:break-all}
</style>
</head>
<body>
<main>
<header><h1>钉钉待办助手</h1><span id="pill" class="pill warn">…</span></header>
<p id="meta" class="meta"></p>
<section id="problem" class="problem" hidden></section>
<section class="card"><h2>监听</h2><div id="listeners"></div></section>
<section class="card"><h2>最近几条</h2><div id="recent"></div></section>
<p class="foot">dsh-dingtalk-todo · <span id="where"></span></p>
</main>
<script>
var initial = ${JSON.stringify(snapshot).replace(/</g, "\\u003c")};
function el(tag, cls, text) { var node = document.createElement(tag); if (cls) node.className = cls; if (text !== undefined) node.textContent = text; return node }
function render(s) {
  var pill = document.getElementById('pill');
  pill.textContent = s.running ? '运行中' : '暂停';
  pill.className = 'pill ' + (s.running ? 'ok' : 'warn');
  var bits = [];
  bits.push(s.identity ? '钉钉：' + s.identity.name + '（' + s.identity.userId + '）' : '钉钉：未登录');
  bits.push('dws：' + s.program);
  document.getElementById('meta').textContent = bits.join(' · ');
  var problem = document.getElementById('problem');
  if (s.problem) { problem.hidden = false; problem.textContent = s.problem } else { problem.hidden = true }
  var rows = [['@我 的消息', s.listeners.at], ['发给自己', s.listeners.self]];
  var wrap = document.getElementById('listeners');
  wrap.replaceChildren.apply(wrap, rows.map(function (pair) {
    var l = pair[1];
    var row = el('div', 'row');
    row.appendChild(el('span', 'dot ' + (l.state === 'running' ? 'ok' : l.state === 'error' ? 'err' : 'warn')));
    row.appendChild(el('span', 'name', pair[0]));
    row.appendChild(el('span', 'state', l.state === 'running' ? '运行中' : l.state === 'error' ? '出错' : '暂停'));
    row.appendChild(el('span', 'detail', l.detail));
    return row;
  }));
  var recent = document.getElementById('recent');
  if (!s.recent || s.recent.length === 0) {
    recent.className = 'empty';
    recent.textContent = '还没有归档任何消息。';
  } else {
    recent.className = '';
    recent.replaceChildren.apply(recent, s.recent.slice().reverse().map(function (item) {
      var row = el('div', 'item');
      row.appendChild(el('span', 'dot ' + (item.ok ? 'ok' : 'err')));
      row.appendChild(el('span', 'title', item.title));
      row.appendChild(el('span', 'tag', (item.source === 'self' ? '自己' : '群') + (item.ok ? '' : ' · 失败')));
      row.appendChild(el('span', 'time', String(item.at || '').replace('T', ' ').slice(0, 19)));
      if (!item.ok && item.error) row.appendChild(el('div', 'errtext', item.error));
      return row;
    }));
  }
  document.getElementById('where').textContent = s.stateDir;
}
render(initial);
setInterval(function () {
  fetch('/dsh-dingtalk-todo/state.json', { cache: 'no-store' })
    .then(function (r) { return r.ok ? r.json() : null })
    .then(function (s) { if (s) render(s) })
    .catch(function () {});
}, 4000);
<\/script>
</body>
</html>`;
}
/** Registers the small status page and its JSON feed; both are read-only. */
function registerStatusPage(webServer, snapshot, onError) {
	const json = webServer.register({
		kind: "exact",
		path: DATA,
		handler: (_req, res) => {
			try {
				send(res, 200, JSON.stringify(snapshot()), "application/json; charset=utf-8");
			} catch (error) {
				onError(error);
				send(res, 500, "{\"error\":\"internal\"}", "application/json; charset=utf-8");
			}
		}
	});
	const html = webServer.register({
		kind: "exact",
		path: PATH,
		handler: (req, res) => {
			if (req.method !== "GET" && req.method !== "HEAD") {
				send(res, 405, "Method Not Allowed", "text/plain; charset=utf-8");
				return;
			}
			try {
				send(res, 200, page(snapshot()), "text/html; charset=utf-8");
			} catch (error) {
				onError(error);
				send(res, 500, "Internal Server Error", "text/plain; charset=utf-8");
			}
		}
	});
	return () => {
		html();
		json();
	};
}
// src/index.ts
const name = "dsh-dingtalk-todo";
const inject = ["llm", "webServer"];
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
