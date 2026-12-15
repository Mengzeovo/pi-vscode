import * as assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { REQUEST_ENTRY_TYPE } from "../../shared/protocol";
import {
	buildAutoTitlePrompt,
	defaultSessionLabel,
	extractAutoTitleInput,
	NEW_SESSION_LABEL,
	parseModelRef,
	sanitizeGeneratedTitle,
	sessionTitleFromMessage,
} from "../../src/sessions/sessionTitle";

test("T1: 剥离 Pi 展开的 skill XML 块并保留技能名与用户问题首行", () => {
	const withPrompt = [
		'<skill name="paper-workflow" location="C:\\Users\\15369\\.agents\\skills\\paper-workflow\\SKILL.md">',
		"References are relative to C:\\Users\\15369\\.agents\\skills\\paper-workflow.",
		"",
		"# Paper Workflow",
		"Follow S0..S6.",
		"</skill>",
		"",
		"帮我润色第三章的方法部分",
		"第二行补充说明",
	].join("\n");
	assert.equal(sessionTitleFromMessage(withPrompt), "/paper-workflow 帮我润色第三章的方法部分");

	// Windows CRLF 换行与仅调用技能（无附加问题）
	const skillOnly = [
		'<skill name="paper-workflow" location="C:\\Users\\15369\\.agents\\skills\\paper-workflow\\SKILL.md">',
		"References are relative to C:\\Users\\15369\\.agents\\skills\\paper-workflow.",
		"</skill>",
	].join("\r\n");
	assert.equal(sessionTitleFromMessage(skillOnly), "/paper-workflow");

	// 技能正文内嵌套示例 <skill>...</skill> 时不提前截断
	const nestedExample = [
		'<skill name="writing-for-agents" location="/skills/writing-for-agents/SKILL.md">',
		"Example:",
		'<skill name="inner" location="/tmp/x">',
		"demo",
		"</skill>",
		"More docs",
		"</skill>",
		"",
		"优化 SKILL.md 结构",
	].join("\n");
	assert.equal(sessionTitleFromMessage(nestedExample), "/writing-for-agents 优化 SKILL.md 结构");

	// 未闭合的异常 <skill> 头回退为 /<name>，不暴露原始 XML
	const unclosed = '<skill name="paper-workflow" location="C:\\a\\SKILL.md">\nbody without close';
	assert.equal(sessionTitleFromMessage(unclosed), "/paper-workflow");
});

test("T2: 剥离 vscode-context 上下文块并正确处理组合与纯附件消息", () => {
	const skillAndContext = [
		'<skill name="paper-workflow" location="C:\\Users\\15369\\.agents\\skills\\paper-workflow\\SKILL.md">',
		"Skill body",
		"</skill>",
		"",
		"检查公式推导是否有笔误",
		"",
		"<vscode-context>",
		'<file path="D:\\paper\\sec3.tex" unsaved="false">',
		"\\begin{equation}",
		"x = y",
		"</file>",
		"</vscode-context>",
	].join("\n");
	assert.equal(sessionTitleFromMessage(skillAndContext), "/paper-workflow 检查公式推导是否有笔误");

	// 技能 + 纯附件（无文字）只显示技能名，不出现 <vscode-context>
	const skillWithOnlyContext = [
		'<skill name="paper-workflow" location="C:\\a\\SKILL.md">',
		"Skill body",
		"</skill>",
		"",
		"<vscode-context>",
		'<file path="D:\\paper\\main.tex" unsaved="false">',
		"content",
		"</file>",
		"</vscode-context>",
	].join("\n");
	assert.equal(sessionTitleFromMessage(skillWithOnlyContext), "/paper-workflow");

	// 仅附件无文字时回退默认标题
	const contextOnly = [
		"",
		"<vscode-context>",
		'<selection path="D:\\repo\\a.ts" lines="1-3" unsaved="true">',
		"const a = 1;",
		"</selection>",
		"</vscode-context>",
	].join("\n");
	assert.equal(sessionTitleFromMessage(contextOnly), undefined);
	assert.equal(defaultSessionLabel(contextOnly), NEW_SESSION_LABEL);

	// 附加文件本身包含 <vscode-context> 字样时依然完整剥离
	const fileContainingTag = [
		"帮我修改 requestContext.ts",
		"",
		"<vscode-context>",
		'<file path="D:\\repo\\src\\chat\\requestContext.ts" unsaved="false">',
		"const contextBlock = `<vscode-context>\\n${sections}\\n</vscode-context>`;",
		"</file>",
		"</vscode-context>",
	].join("\n");
	assert.equal(sessionTitleFromMessage(fileContainingTag), "帮我修改 requestContext.ts");

	// 普通消息里提到 <vscode-context> 但并非尾部上下文块时原样保留
	assert.equal(sessionTitleFromMessage("解释一下 <vscode-context> 的作用"), "解释一下 <vscode-context> 的作用");
});

test("T3: 规范化未展开的 /skill: 前缀、去重重复前缀、处理占位符与长度截断", () => {
	assert.equal(sessionTitleFromMessage("/skill:paper-workflow"), "/paper-workflow");
	assert.equal(sessionTitleFromMessage("/skill:paper-workflow 润色摘要"), "/paper-workflow 润色摘要");
	assert.equal(
		sessionTitleFromMessage("/skill:paper-workflow\n\n<vscode-context>\n<file path=\"a.tex\">\nhi\n</file>\n</vscode-context>"),
		"/paper-workflow",
	);

	// 避免 /paper-workflow /paper-workflow 重复
	const redundant = [
		'<skill name="paper-workflow" location="C:\\a\\SKILL.md">',
		"body",
		"</skill>",
		"",
		"/paper-workflow",
		"润色引言",
	].join("\n");
	assert.equal(sessionTitleFromMessage(redundant), "/paper-workflow 润色引言");

	// 空文本和 Pi 的 (no messages) 占位符回退到 fallback
	assert.equal(sessionTitleFromMessage(""), undefined);
	assert.equal(sessionTitleFromMessage("   \n  "), undefined);
	assert.equal(sessionTitleFromMessage("(no messages)"), undefined);
	assert.equal(defaultSessionLabel("(no messages)", "保留的草稿标题"), "保留的草稿标题");
	assert.equal(defaultSessionLabel("", "session-id-1"), "session-id-1");

	// 超长标题截断为 80 字符加省略号
	const longPrompt = "a".repeat(100);
	assert.equal(sessionTitleFromMessage(longPrompt), `${"a".repeat(80)}…`);
	assert.equal(sessionTitleFromMessage(longPrompt, 40), `${"a".repeat(40)}…`);
});

test("T4: parseModelRef 正确解析 provider/modelId 与纯 modelId", () => {
	assert.deepEqual(parseModelRef("deepseek/deepseek-flash"), { provider: "deepseek", modelId: "deepseek-flash" });
	assert.deepEqual(parseModelRef(" openai / gpt-4.1-mini "), { provider: "openai", modelId: "gpt-4.1-mini" });
	assert.deepEqual(parseModelRef("openrouter/anthropic/claude-3.5-haiku"), {
		provider: "openrouter",
		modelId: "anthropic/claude-3.5-haiku",
	});
	assert.deepEqual(parseModelRef("deepseek-flash"), { modelId: "deepseek-flash" });
	assert.equal(parseModelRef(""), undefined);
	assert.equal(parseModelRef("   "), undefined);
	assert.equal(parseModelRef("deepseek/"), undefined);
	assert.equal(parseModelRef("/deepseek-flash"), undefined);
});

test("T5: sanitizeGeneratedTitle 清洗思考标签、前缀、引号、标点并处理边界情况", () => {
	assert.equal(sanitizeGeneratedTitle("<think>\n分析用户需求...\n</think>\n润色论文第三章方法部分"), "润色论文第三章方法部分");
	assert.equal(sanitizeGeneratedTitle("标题：《修复会话状态残留》"), "修复会话状态残留");
	assert.equal(sanitizeGeneratedTitle("### Title: \"Fix Session Status Sync\"."), "Fix Session Status Sync");
	assert.equal(sanitizeGeneratedTitle("```\n「自动生成会话标题」\n```"), "自动生成会话标题");
	assert.equal(sanitizeGeneratedTitle("1. 重构会话列表刷新逻辑。"), "重构会话列表刷新逻辑");
	assert.equal(sanitizeGeneratedTitle("\x1b[32m为什么会话名字很奇怪？\x1b[0m"), "为什么会话名字很奇怪？");
	assert.equal(sanitizeGeneratedTitle("第一行标题\n第二行额外解释"), "第一行标题");
	assert.equal(sanitizeGeneratedTitle("   "), undefined);
	assert.equal(sanitizeGeneratedTitle("..."), undefined);
	assert.equal(sanitizeGeneratedTitle("a"), undefined);
	assert.equal(sanitizeGeneratedTitle("字".repeat(60)), `${"字".repeat(50)}…`);
});

test("T6: extractAutoTitleInput 与 buildAutoTitlePrompt 剥离大块包装并保留技能、文件提示与首轮回复", () => {
	const branch = [
		{
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: "2026-12-15T00:00:00.000Z",
			message: {
				role: "user",
				timestamp: 1,
				content: [
					'<skill name="paper-workflow" location="C:\\Users\\u\\.agents\\skills\\paper-workflow\\SKILL.md">',
					"VERY LONG SKILL BODY ".repeat(200),
					"</skill>",
					"",
					"帮我润色第三章的方法部分",
					"",
					"<vscode-context>",
					'<file path="D:\\paper\\sec3.tex" unsaved="false">',
					"VERY LONG FILE BODY ".repeat(200),
					"</file>",
					"</vscode-context>",
				].join("\n"),
			},
		},
		{
			type: "custom",
			id: "r1",
			parentId: "u1",
			timestamp: "2026-12-15T00:00:01.000Z",
			customType: REQUEST_ENTRY_TYPE,
			data: {
				requestId: "req-1",
				userEntryId: "u1",
				userText: "/paper-workflow 帮我润色第三章的方法部分",
				references: [{ kind: "file", id: "ref-1", name: "sec3.tex", uri: "file:///D:/paper/sec3.tex" }],
			},
		},
		{
			type: "message",
			id: "a1",
			parentId: "r1",
			timestamp: "2026-12-15T00:00:02.000Z",
			message: {
				role: "assistant",
				timestamp: 2,
				stopReason: "toolUse",
				content: [{ type: "text", text: "中间过程：".repeat(300) }],
			},
		},
		{
			type: "message",
			id: "a2",
			parentId: "a1",
			timestamp: "2026-12-15T00:00:03.000Z",
			message: {
				role: "assistant",
				timestamp: 3,
				stopReason: "stop",
				content: [{ type: "text", text: "已完成第三章方法部分的润色，优化了公式衔接与主干表述。" }],
			},
		},
	] as unknown as SessionEntry[];

	const extracted = extractAutoTitleInput(branch);
	assert.ok(extracted);
	assert.equal(extracted.skillName, "paper-workflow");
	assert.deepEqual(extracted.fileHints, ["sec3.tex"]);
	assert.deepEqual(extracted.userMessages, ["帮我润色第三章的方法部分"]);
	assert.equal(extracted.assistantReply, "已完成第三章方法部分的润色，优化了公式衔接与主干表述。");

	const prompt = buildAutoTitlePrompt(extracted);
	assert.ok(prompt);
	assert.match(prompt, /\[使用的技能: \/paper-workflow\]/);
	assert.match(prompt, /\[相关文件: sec3\.tex\]/);
	assert.match(prompt, /帮我润色第三章的方法部分/);
	assert.match(prompt, /已完成第三章方法部分的润色/);
	assert.equal(prompt.includes("VERY LONG SKILL BODY"), false);
	assert.equal(prompt.includes("VERY LONG FILE BODY"), false);

	// 空分支或仅错误消息时返回 undefined
	assert.equal(extractAutoTitleInput([]), undefined);
	assert.equal(
		extractAutoTitleInput([
			{
				type: "message",
				id: "e1",
				parentId: null,
				timestamp: "2026-12-15T00:00:00.000Z",
				message: { role: "assistant", timestamp: 1, stopReason: "error", content: [{ type: "text", text: "boom" }] },
			},
		] as unknown as SessionEntry[]),
		undefined,
	);
});
