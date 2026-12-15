import * as assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as vscode from "vscode";
import { REQUEST_ENTRY_TYPE } from "../../shared/protocol";
import { env, harness, openInSidebar, sleep } from "../suite/helpers";
import { dialogButton, notification, requestRow, workbench } from "./ui";

function seedTwoTurnSession(sessionId: string, cwd: string, sessionsDir: string, secondPrompt: string): string {
	const now = Date.now();
	const iso = new Date(now).toISOString();
	const entries = [
		{ type: "session", version: 3, id: sessionId, timestamp: iso, cwd },
		{ type: "model_change", id: "m0000001", parentId: null, timestamp: iso, provider: "deepseek", modelId: "deepseek-flash" },
		{ type: "thinking_level_change", id: "t0000001", parentId: "m0000001", timestamp: iso, thinkingLevel: "medium" },
		{ type: "message", id: "u0000001", parentId: "t0000001", timestamp: iso, message: { role: "user", content: [{ type: "text", text: "SEED-TURN-ONE" }], timestamp: now } },
		{ type: "message", id: "a0000001", parentId: "u0000001", timestamp: iso, message: { role: "assistant", content: [{ type: "text", text: "SEED-REPLY-ONE" }], timestamp: now + 100 } },
		{ type: "custom", id: "r0000001", parentId: "a0000001", timestamp: iso, customType: REQUEST_ENTRY_TYPE, data: { requestId: `req-${sessionId}-1`, userEntryId: "u0000001", userText: "SEED-TURN-ONE", references: [] } },
		{ type: "message", id: "u0000002", parentId: "r0000001", timestamp: iso, message: { role: "user", content: [{ type: "text", text: secondPrompt }], timestamp: now + 200 } },
		{ type: "message", id: "a0000002", parentId: "u0000002", timestamp: iso, message: { role: "assistant", content: [{ type: "text", text: "SEED-REPLY-TWO" }], timestamp: now + 300 } },
		{ type: "custom", id: "r0000002", parentId: "a0000002", timestamp: iso, customType: REQUEST_ENTRY_TYPE, data: { requestId: `req-${sessionId}-2`, userEntryId: "u0000002", userText: secondPrompt, references: [] } },
	];
	const file = join(sessionsDir, `${iso.replace(/[:.]/g, "-")}_${sessionId}.jsonl`);
	writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
	return file;
}

describe("分叉失败提示", () => {
	it("点击从此处派生失败时显示错误通知而不是静默无反应", async () => {
		const api = await harness();
		const page = await workbench();
		const sessionId = randomUUID();
		const secondPrompt = "FORK-ERROR-TURN-TWO";
		const file = seedTwoTurnSession(sessionId, env("PI_HARNESS_TEST_WORKSPACE_A"), env("PI_HARNESS_TEST_SESSIONS"), secondPrompt);
		api.hub.markCreatedHere(sessionId);
		await vscode.commands.executeCommand("piHarness.refreshSessions");
		await vscode.commands.executeCommand("workbench.action.chat.openNewSessionSidebar.pi-harness");
		await openInSidebar(sessionId);

		const row = requestRow(page, secondPrompt);
		await row.waitFor({ state: "visible", timeout: 30_000 });
		// 触发真实失败路径：会话文件已不存在，ForkService.fork 抛出错误
		rmSync(file, { force: true });

		await row.scrollIntoViewIfNeeded();
		await row.hover();
		await row.locator(".chat-fork-action-label").click();
		await notification(page, "分叉 Pi 会话失败：这个 Pi 会话还没有保存的消息，不能分叉").waitFor({ state: "visible", timeout: 10_000 });
	});

	it("用户在外部写入方确认对话框中取消分叉时不显示错误通知", async () => {
		const api = await harness();
		const page = await workbench();
		await vscode.commands.executeCommand("notifications.clearAll");
		const sessionId = randomUUID();
		const secondPrompt = "FORK-CANCEL-TURN-TWO";
		seedTwoTurnSession(sessionId, env("PI_HARNESS_TEST_WORKSPACE_A"), env("PI_HARNESS_TEST_SESSIONS"), secondPrompt);
		await vscode.commands.executeCommand("piHarness.refreshSessions");
		await vscode.commands.executeCommand("workbench.action.chat.openNewSessionSidebar.pi-harness");
		await openInSidebar(sessionId);

		const itemsBefore = new Set<string>();
		api.controller.items.forEach((item) => itemsBefore.add(item.resource.toString()));

		const row = requestRow(page, secondPrompt);
		await row.waitFor({ state: "visible", timeout: 30_000 });
		await row.scrollIntoViewIfNeeded();
		await row.hover();
		await row.locator(".chat-fork-action-label").click();
		await dialogButton(page, "Cancel").click({ timeout: 15_000 });
		await sleep(1500);

		assert.equal(await notification(page, "分叉 Pi 会话失败").count(), 0);
		let added = 0;
		api.controller.items.forEach((item) => {
			if (!itemsBefore.has(item.resource.toString())) added++;
		});
		assert.equal(added, 0);
	});
});
