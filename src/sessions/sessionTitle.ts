import { basename } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { REQUEST_ENTRY_TYPE, type RequestEntryData } from "../../shared/protocol";

export const NEW_SESSION_LABEL = "新的 Pi 会话";

const MAX_TITLE_LENGTH = 80;
const MAX_GENERATED_TITLE_LENGTH = 50;
const MAX_PROMPT_USER_CHARS = 1_200;
const MAX_PROMPT_ASSISTANT_CHARS = 1_200;
const MAX_CONTEXT_FILE_HINTS = 3;
const MAX_USER_TURNS_FOR_TITLE = 3;
const NO_MESSAGES_PLACEHOLDER = "(no messages)";
const SKILL_OPEN_LINE_RE = /^<skill\s+[^>]*\bname="([^"]+)"[^>]*>$/;
const SKILL_ANY_OPEN_LINE_RE = /^<skill(?:\s[^>]*)?>$/;
const SKILL_COMMAND_RE = /^\/skill:([^\s]+)(?:\s+([\s\S]*))?$/;
const CONTEXT_CHILD_TAG_RE = /^<[a-zA-Z][a-zA-Z0-9-]*(?:\s|>|\/>)/;
const CONTEXT_PATH_ATTR_RE = /<(?:file|selection|folder)\b[^>]*\bpath="([^"]+)"/g;
const THINK_BLOCK_RE = /<think>[\s\S]*?<\/think>/gi;
const LEADING_PREFIX_RE = /^(?:(?:#{1,6}\s+)|(?:[-*•]\s+)|(?:\d+[.)、]\s+)|(?:(?:会话标题|对话标题|标题|session\s+title|chat\s+title|title)\s*[:：]\s*))/i;
const TRAILING_PUNCT_RE = /[。！!；;：:，,]+$|\.{1,}$/;
const MEANINGFUL_CHAR_RE = /[\p{L}\p{N}]/u;

const QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [
	['"', '"'],
	["'", "'"],
	["`", "`"],
	["“", "”"],
	["‘", "’"],
	["《", "》"],
	["「", "」"],
	["『", "』"],
	["【", "】"],
	["[", "]"],
];

export const AUTO_TITLE_SYSTEM_PROMPT = [
	"你是一个会话标题生成器。根据用户的请求和助手回复，为这段对话生成一个简短、准确、易辨识的会话标题。",
	"规则：",
	"1. 与用户请求使用相同的语言（用户用中文就输出中文标题，用英文就输出英文标题）。",
	"2. 长度简洁：中文一般 6–18 个字，英文一般 3–7 个词，最长不超过 40 个字符。",
	"3. 只输出标题本身，不要加引号、书名号、序号、前缀（如“标题：”）、句号、Markdown 格式或任何解释。",
	"4. 不要回答或继续对话，不要调用任何工具。",
].join("\n");

export interface ParsedModelRef {
	readonly provider?: string;
	readonly modelId: string;
}

export interface AutoTitleInput {
	readonly userMessages: readonly string[];
	readonly skillName?: string;
	readonly fileHints?: readonly string[];
	readonly assistantReply?: string;
}

interface ParsedSkill {
	readonly name: string;
	readonly rest: string;
}

interface CleanedUserMessage {
	readonly skillName?: string;
	readonly text: string;
	readonly fileHints: readonly string[];
}

function parseLeadingSkillBlock(text: string): ParsedSkill | undefined {
	const lines = text.split("\n");
	const openMatch = SKILL_OPEN_LINE_RE.exec(lines[0]);
	if (!openMatch) {
		return undefined;
	}
	const name = openMatch[1];
	let depth = 1;
	for (let index = 1; index < lines.length; index++) {
		const line = lines[index];
		if (SKILL_ANY_OPEN_LINE_RE.test(line)) {
			depth++;
		} else if (line === "</skill>") {
			depth--;
			if (depth === 0) {
				return { name, rest: lines.slice(index + 1).join("\n").trim() };
			}
		}
	}
	return { name, rest: "" };
}

function unescapeXmlAttr(value: string): string {
	return value.replaceAll("&lt;", "<").replaceAll("&quot;", '"').replaceAll("&amp;", "&");
}

function extractContextFileHints(contextText: string): string[] {
	const hints: string[] = [];
	const seen = new Set<string>();
	for (const match of contextText.matchAll(CONTEXT_PATH_ATTR_RE)) {
		const rawPath = unescapeXmlAttr(match[1]).replace(/\\/g, "/");
		const name = basename(rawPath).trim();
		if (name.length > 0 && !seen.has(name.toLowerCase())) {
			seen.add(name.toLowerCase());
			hints.push(name);
			if (hints.length >= MAX_CONTEXT_FILE_HINTS) {
				break;
			}
		}
	}
	return hints;
}

function splitTrailingVscodeContext(text: string): { readonly body: string; readonly contextBlock: string } {
	const trimmed = text.trim();
	if (trimmed.length === 0) {
		return { body: "", contextBlock: "" };
	}
	const lines = trimmed.split("\n");
	if (lines[lines.length - 1] !== "</vscode-context>") {
		return { body: trimmed, contextBlock: "" };
	}
	for (let index = 0; index < lines.length - 1; index++) {
		if (
			lines[index] === "<vscode-context>"
			&& (lines[index + 1] === "</vscode-context>" || CONTEXT_CHILD_TAG_RE.test(lines[index + 1]))
		) {
			return {
				body: lines.slice(0, index).join("\n").trim(),
				contextBlock: lines.slice(index).join("\n"),
			};
		}
	}
	return { body: trimmed, contextBlock: "" };
}

function stripRedundantSkillPrefix(text: string, skillName: string): string {
	for (const prefix of [`/${skillName}`, `/skill:${skillName}`]) {
		if (text === prefix) {
			return "";
		}
		if (text.startsWith(prefix) && /^\s/.test(text.slice(prefix.length))) {
			return text.slice(prefix.length).trimStart();
		}
	}
	return text;
}

function cleanUserMessage(raw: string): CleanedUserMessage {
	const normalized = raw.replace(/\r\n?/g, "\n").trim();
	if (normalized.length === 0 || normalized === NO_MESSAGES_PLACEHOLDER) {
		return { text: "", fileHints: [] };
	}

	let skillName: string | undefined;
	let rest = normalized;

	const skillBlock = parseLeadingSkillBlock(normalized);
	if (skillBlock) {
		skillName = skillBlock.name;
		rest = skillBlock.rest;
	}

	const { body, contextBlock } = splitTrailingVscodeContext(rest);
	const fileHints = contextBlock.length > 0 ? extractContextFileHints(contextBlock) : [];
	let cleaned = body;

	if (skillName === undefined) {
		const commandMatch = SKILL_COMMAND_RE.exec(cleaned);
		if (commandMatch) {
			skillName = commandMatch[1];
			cleaned = (commandMatch[2] ?? "").trim();
		}
	}

	if (skillName !== undefined) {
		cleaned = stripRedundantSkillPrefix(cleaned, skillName);
	}

	return { skillName, text: cleaned.trim(), fileHints };
}

function firstNonEmptyLine(text: string): string {
	for (const rawLine of text.split("\n")) {
		const line = rawLine.trim();
		if (line.length > 0) {
			return line;
		}
	}
	return "";
}

function truncateText(text: string, maxLength: number): string {
	return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

function extractTextBlocks(content: unknown): string {
	if (typeof content === "string") {
		return content;
	}
	if (!Array.isArray(content)) {
		return "";
	}
	return content
		.filter((block): block is { type: "text"; text: string } => typeof block === "object" && block !== null && (block as { type?: unknown }).type === "text" && typeof (block as { text?: unknown }).text === "string")
		.map((block) => block.text)
		.join("\n");
}

/**
 * 从会话首条用户消息或原始输入提取可读的默认标题：
 * - 剥离 Pi 展开后的 `<skill name="..." location="...">...</skill>` 包装块
 * - 剥离扩展附加的 `<vscode-context>...</vscode-context>` 上下文块
 * - 将未展开的 `/skill:<name>` 规范化为 `/<name>`
 * - 仅调用技能无附加文字时显示 `/<name>`，有附加文字时显示 `/<name> <首行>`
 */
export function sessionTitleFromMessage(raw: string, maxLength = MAX_TITLE_LENGTH): string | undefined {
	const cleaned = cleanUserMessage(raw);
	const line = firstNonEmptyLine(cleaned.text);
	if (cleaned.skillName !== undefined) {
		const combined = line.length > 0 ? `/${cleaned.skillName} ${line}` : `/${cleaned.skillName}`;
		return truncateText(combined, maxLength);
	}
	return line.length > 0 ? truncateText(line, maxLength) : undefined;
}

export function defaultSessionLabel(firstMessage: string, fallback = NEW_SESSION_LABEL, maxLength = MAX_TITLE_LENGTH): string {
	return sessionTitleFromMessage(firstMessage, maxLength) ?? fallback;
}

/** 解析 `piHarness.autoTitleModel` 配置：支持 `provider/modelId` 或单独 `modelId` */
export function parseModelRef(spec: string): ParsedModelRef | undefined {
	const trimmed = spec.trim();
	if (trimmed.length === 0) {
		return undefined;
	}
	const slash = trimmed.indexOf("/");
	if (slash < 0) {
		return { modelId: trimmed };
	}
	const provider = trimmed.slice(0, slash).trim();
	const modelId = trimmed.slice(slash + 1).trim();
	if (provider.length === 0 || modelId.length === 0) {
		return undefined;
	}
	return { provider, modelId };
}

/** 从会话当前分支提取用于生成标题的精简上下文（剥离技能全文与大文件上下文块） */
export function extractAutoTitleInput(branch: readonly SessionEntry[]): AutoTitleInput | undefined {
	const requestRecords = new Map<string, RequestEntryData>();
	for (const entry of branch) {
		if (entry.type === "custom" && entry.customType === REQUEST_ENTRY_TYPE) {
			const data = entry.data as RequestEntryData;
			requestRecords.set(data.userEntryId, data);
		}
	}

	const userMessages: string[] = [];
	const fileHints: string[] = [];
	const seenHints = new Set<string>();
	let skillName: string | undefined;
	let userTurnIndex = 0;
	const firstTurnAssistantTexts: string[] = [];
	const fallbackAssistantTexts: string[] = [];

	const addHint = (name: string): void => {
		const trimmed = name.trim();
		if (trimmed.length === 0 || fileHints.length >= MAX_CONTEXT_FILE_HINTS) {
			return;
		}
		const key = trimmed.toLowerCase();
		if (!seenHints.has(key)) {
			seenHints.add(key);
			fileHints.push(trimmed);
		}
	};

	for (const entry of branch) {
		if (entry.type !== "message") {
			continue;
		}
		if (entry.message.role === "user") {
			userTurnIndex++;
			if (userMessages.length < MAX_USER_TURNS_FOR_TITLE) {
				const rawText = extractTextBlocks(entry.message.content);
				const cleaned = cleanUserMessage(rawText);
				if (skillName === undefined && cleaned.skillName !== undefined) {
					skillName = cleaned.skillName;
				}
				for (const hint of cleaned.fileHints) {
					addHint(hint);
				}
				const record = requestRecords.get(entry.id);
				if (record) {
					for (const reference of record.references) {
						if (reference.kind === "file" || reference.kind === "selection") {
							addHint(basename(reference.name.replace(/\\/g, "/")));
						}
					}
				}
				const messageText = cleaned.text.length > 0
					? cleaned.text
					: (record ? cleanUserMessage(record.userText).text : "");
				if (messageText.length > 0) {
					userMessages.push(messageText);
				}
			}
		} else if (entry.message.role === "assistant") {
			const assistant = entry.message as { content: unknown; stopReason?: string };
			if (assistant.stopReason === "error" || assistant.stopReason === "aborted") {
				continue;
			}
			const text = extractTextBlocks(assistant.content).trim();
			if (text.length === 0) {
				continue;
			}
			if (userTurnIndex === 1) {
				firstTurnAssistantTexts.push(text);
			} else if (fallbackAssistantTexts.length < 2) {
				fallbackAssistantTexts.push(text);
			}
		}
	}

	const assistantPool = firstTurnAssistantTexts.length > 0 ? firstTurnAssistantTexts : fallbackAssistantTexts;
	let assistantReply: string | undefined;
	if (assistantPool.length > 0) {
		const joined = assistantPool.join("\n\n");
		// 首轮含多次工具调用时，若中间过程文字过长，优先保留最终总结回复
		const chosen = joined.length > MAX_PROMPT_ASSISTANT_CHARS ? assistantPool[assistantPool.length - 1] : joined;
		assistantReply = truncateText(chosen, MAX_PROMPT_ASSISTANT_CHARS);
	}

	if (userMessages.length === 0 && skillName === undefined && fileHints.length === 0 && assistantReply === undefined) {
		return undefined;
	}

	return {
		userMessages,
		...(skillName !== undefined ? { skillName } : {}),
		...(fileHints.length > 0 ? { fileHints } : {}),
		...(assistantReply !== undefined ? { assistantReply } : {}),
	};
}

/** 构造发往标题生成模型的精简提示词 */
export function buildAutoTitlePrompt(input: AutoTitleInput): string | undefined {
	const userLines: string[] = [];
	if (input.skillName) {
		userLines.push(`[使用的技能: /${input.skillName}]`);
	}
	if (input.fileHints && input.fileHints.length > 0) {
		userLines.push(`[相关文件: ${input.fileHints.join(", ")}]`);
	}
	if (input.userMessages.length > 0) {
		userLines.push(truncateText(input.userMessages.join("\n---\n"), MAX_PROMPT_USER_CHARS));
	}
	const userSection = userLines.join("\n").trim();
	const assistantSection = input.assistantReply ? truncateText(input.assistantReply.trim(), MAX_PROMPT_ASSISTANT_CHARS) : "";

	if (userSection.length === 0 && assistantSection.length === 0) {
		return undefined;
	}

	const parts = ["请为以下对话生成一个简短标题："];
	if (userSection.length > 0) {
		parts.push(`<user>\n${userSection}\n</user>`);
	}
	if (assistantSection.length > 0) {
		parts.push(`<assistant>\n${assistantSection}\n</assistant>`);
	}
	return parts.join("\n\n");
}

/** 清洗模型返回的标题：移除思考标签、格式前缀、外层引号与多余标点，超长截断 */
export function sanitizeGeneratedTitle(raw: string, maxLength = MAX_GENERATED_TITLE_LENGTH): string | undefined {
	const withoutThink = stripVTControlCharacters(raw).replace(THINK_BLOCK_RE, " ").replace(/\r\n?/g, "\n");
	let candidate = "";
	for (const rawLine of withoutThink.split("\n")) {
		const line = rawLine.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
		if (line.length === 0 || line.startsWith("```") || /^[-*_]{3,}$/.test(line)) {
			continue;
		}
		candidate = line;
		break;
	}
	if (candidate.length === 0) {
		return undefined;
	}

	let previous = "";
	while (candidate !== previous) {
		previous = candidate;
		candidate = candidate.replace(LEADING_PREFIX_RE, "").replace(TRAILING_PUNCT_RE, "").trim();
		for (const [open, close] of QUOTE_PAIRS) {
			if (candidate.startsWith(open) && candidate.endsWith(close) && candidate.length > open.length + close.length) {
				candidate = candidate.slice(open.length, candidate.length - close.length).trim();
			}
		}
	}

	candidate = candidate.replace(/\s+/g, " ").trim();
	if (candidate.length < 2 || !MEANINGFUL_CHAR_RE.test(candidate)) {
		return undefined;
	}
	return truncateText(candidate, maxLength);
}
