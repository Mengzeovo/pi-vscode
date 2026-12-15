import * as assert from "node:assert/strict";
import { test } from "node:test";
import type { BackendProcessSnapshot, BackendSessionSnapshot } from "../../src/backend/protocol";
import { summarizeStatusBar } from "../../src/chat/statusSummary";
import type { GuardianSnapshot } from "../../src/guardian/protocol";
import {
	buildSessionPresentation,
	formatSessionLabel,
	resolveSessionStatus,
	stripSessionStatusPrefix,
	timingEqual,
} from "../../src/sessions/sessionIndicator";

function makeSession(overrides: Partial<BackendSessionSnapshot> = {}): BackendSessionSnapshot {
	return {
		generationId: "gen-1",
		sessionId: "12345678-aaaa-bbbb-cccc-1234567890ab",
		runtimeGeneration: 1,
		sequence: 1,
		name: "测试会话",
		cwd: "D:/repo",
		sessionFile: "D:/sessions/test.jsonl",
		state: "loaded",
		busy: false,
		subscriptions: 1,
		childTasks: 0,
		pendingInteractions: 0,
		pendingCommits: 0,
		reloadPending: false,
		...overrides,
	};
}

function makeBackend(sessions: BackendSessionSnapshot[]): BackendProcessSnapshot {
	return {
		generationId: "gen-1",
		pid: 4321,
		cpuPercent: 2.5,
		rssBytes: 64 * 1_048_576,
		sessions,
	};
}

test("S1: buildSessionPresentation 正确映射运行中、等待输入、失败与已完成状态及时间字段", () => {
	// 1) 新建 pending 会话默认处于运行中，不设置 lastRequestEnded，且 description 保持 undefined 以规避 VS Code 重入覆盖
	const pending = buildSessionPresentation("第三章怎么写", {
		pending: true,
		created: 1_000,
	});
	assert.equal(pending.kind, "running");
	assert.equal(pending.label, "[运行中] 第三章怎么写");
	assert.equal(pending.detail, "运行中");
	assert.equal(pending.description, undefined);
	assert.equal(pending.tooltip, "第三章怎么写\n状态：运行中");
	assert.deepEqual(pending.timing, { created: 1_000, lastRequestStarted: 1_000 });

	// 2) pending 会话如果在进入运行前即出错，应显示失败而不是停留在运行中
	const pendingFailed = buildSessionPresentation("第三章怎么写", {
		pending: true,
		lastError: "工作区未受信任，Pi 不会启动。",
		created: 1_000,
	});
	assert.equal(pendingFailed.kind, "failed");
	assert.equal(pendingFailed.label, "[失败] 第三章怎么写");
	assert.equal(pendingFailed.detail, "失败");
	assert.equal(pendingFailed.description, undefined);
	assert.match(pendingFailed.tooltip ?? "", /工作区未受信任/);

	// 3) 运行中的已有会话省略旧的 lastRequestEnded，仅保留 created 与 lastRequestStarted
	const running = buildSessionPresentation("第三章怎么写", {
		busy: true,
		backendState: "running",
		created: 1_000,
		modified: 2_000,
		lastRequestStarted: 3_000,
	});
	assert.equal(running.kind, "running");
	assert.equal(running.label, "[运行中] 第三章怎么写");
	assert.equal(running.detail, "运行中");
	assert.equal(running.description, undefined);
	assert.deepEqual(running.timing, { created: 1_000, lastRequestStarted: 3_000 });

	// 4) 加载/重载/压缩细化描述
	assert.equal(resolveSessionStatus({ busy: true, backendState: "loading", created: 1_000 }).detail, "正在加载");
	assert.equal(resolveSessionStatus({ busy: true, operation: "reloading", created: 1_000 }).detail, "正在重载");
	assert.equal(resolveSessionStatus({ operation: "compacting", created: 1_000 }).detail, "正在压缩");

	// 5) 等待输入优先级高于运行中
	const waiting = buildSessionPresentation("第三章怎么写", {
		busy: true,
		waitingForInput: true,
		backendState: "running",
		created: 1_000,
		modified: 2_000,
		lastRequestStarted: 3_000,
	});
	assert.equal(waiting.kind, "waiting");
	assert.equal(waiting.label, "[等待输入] 第三章怎么写");
	assert.equal(waiting.detail, "等待输入");
	assert.equal(waiting.description, undefined);
	assert.equal(waiting.tooltip, "第三章怎么写\n状态：等待输入");
	assert.deepEqual(waiting.timing, { created: 1_000, lastRequestStarted: 3_000 });

	// 6) 结束后恢复干净标题、清空 detail/description/tooltip，并恢复 lastRequestEnded
	const completed = buildSessionPresentation("第三章怎么写", {
		busy: false,
		backendState: "loaded",
		backendError: "MCP docs：disconnected",
		created: 1_000,
		modified: 4_000,
		lastRequestStarted: 3_000,
		lastRequestEnded: 4_500,
	});
	assert.equal(completed.kind, "completed");
	assert.equal(completed.label, "第三章怎么写");
	assert.equal(completed.detail, undefined);
	assert.equal(completed.description, undefined);
	assert.equal(completed.tooltip, undefined);
	assert.deepEqual(completed.timing, { created: 1_000, lastRequestStarted: 3_000, lastRequestEnded: 4_500 });

	// 7) 失败态清理控制字符并截断超长错误
	const longError = `\x1b[31mboom\x1b[0m\n${"x".repeat(300)}`;
	const failed = buildSessionPresentation("第三章怎么写", {
		backendState: "reload-failed",
		backendError: longError,
		created: 1_000,
		modified: 4_000,
	});
	assert.equal(failed.kind, "failed");
	assert.equal(failed.label, "[失败] 第三章怎么写");
	assert.equal(failed.detail, "重载失败");
	assert.equal(failed.description, undefined);
	assert.ok(failed.tooltip && !failed.tooltip.includes("\x1b[31m"));
	assert.ok(failed.tooltip.endsWith("…"));
});

test("S2: stripSessionStatusPrefix 与 timingEqual 边界行为正确", () => {
	assert.equal(stripSessionStatusPrefix(formatSessionLabel("原始标题", "running")), "原始标题");
	assert.equal(stripSessionStatusPrefix(formatSessionLabel("原始标题", "waiting")), "原始标题");
	assert.equal(stripSessionStatusPrefix(formatSessionLabel("原始标题", "failed")), "原始标题");
	assert.equal(stripSessionStatusPrefix("原始标题"), "原始标题");
	assert.equal(stripSessionStatusPrefix(undefined), undefined);

	assert.equal(timingEqual({ created: 1, lastRequestStarted: 2 }, { created: 1, lastRequestStarted: 2 }), true);
	assert.equal(timingEqual({ created: 1, lastRequestStarted: 2 }, { created: 1, lastRequestStarted: 2, lastRequestEnded: 3 }), false);
	assert.equal(timingEqual(undefined, { created: 1 }), false);
});

test("S3: summarizeStatusBar 根据活动/等待/异常/清理状态动态更新状态栏文字与色调", () => {
	// 1) 未启动与全部空闲均显示静默 Pi
	const idleEmpty = summarizeStatusBar(undefined, undefined);
	assert.equal(idleEmpty.text, "Pi");
	assert.equal(idleEmpty.tone, "normal");
	assert.equal(idleEmpty.tooltipLines[0], "活动会话 0 · 运行中 0 · 等待输入 0 · 已加载 0");

	const idleLoaded = summarizeStatusBar(makeBackend([makeSession({ state: "loaded", busy: false })]), undefined);
	assert.equal(idleLoaded.text, "Pi");
	assert.equal(idleLoaded.tone, "normal");

	// 2) 运行中（包含 running 与 loading）
	const running = summarizeStatusBar(
		makeBackend([
			makeSession({ sessionId: "aaaaaaaa-1", name: "会话 A", state: "running", busy: true }),
			makeSession({ sessionId: "bbbbbbbb-2", name: "会话 B", state: "loading", busy: false }),
		]),
		undefined,
	);
	assert.equal(running.text, "$(sync~spin) Pi · 2 运行中");
	assert.equal(running.tone, "normal");
	assert.equal(running.tooltipLines[0], "活动会话 2 · 运行中 2 · 等待输入 0 · 已加载 2");

	// 3) 仅等待输入
	const waitingOnly = summarizeStatusBar(
		makeBackend([makeSession({ state: "waiting", busy: true, pendingInteractions: 1 })]),
		undefined,
	);
	assert.equal(waitingOnly.text, "$(warning) Pi · 1 等待输入");
	assert.equal(waitingOnly.tone, "warning");

	// 4) 同时有运行中与等待输入
	const mixed = summarizeStatusBar(
		makeBackend([
			makeSession({ sessionId: "aaaaaaaa-1", name: "同名", state: "running", busy: true }),
			makeSession({ sessionId: "bbbbbbbb-2", name: "同名", state: "waiting", busy: true, pendingInteractions: 1 }),
		]),
		undefined,
	);
	assert.equal(mixed.text, "$(sync~spin) Pi · 1 运行中 · 1 等待输入");
	assert.equal(mixed.tone, "warning");
	assert.ok(mixed.tooltipLines.some((line) => line.includes("同名 (aaaaaaaa)：运行中")));
	assert.ok(mixed.tooltipLines.some((line) => line.includes("同名 (bbbbbbbb)：等待输入")));

	// 5) 空闲但有异常会话
	const failed = summarizeStatusBar(
		makeBackend([makeSession({ state: "reload-failed", busy: false, error: "扩展加载失败" })]),
		undefined,
	);
	assert.equal(failed.text, "$(error) Pi · 1 异常");
	assert.equal(failed.tone, "error");
	assert.ok(failed.tooltipLines.some((line) => line.includes("通过会话菜单重新加载会话")));

	// 6) 守护进程清理中
	const guardian: GuardianSnapshot = {
		state: "cleaning",
		sessionIds: ["12345678-aaaa-bbbb-cccc-1234567890ab"],
		usage: { pid: 9001, cpuPercent: 1.0, rssBytes: 16 * 1_048_576, sampledAt: Date.now() },
	};
	const cleaning = summarizeStatusBar(makeBackend([makeSession({ state: "loaded", busy: false })]), guardian);
	assert.equal(cleaning.text, "$(sync~spin) Pi · 正在清理");
	assert.equal(cleaning.tone, "normal");
});
