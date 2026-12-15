import * as assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import * as vscode from "vscode";
import { env, harness, readBranch, sendInSidebar, sessionUri, sleep, startSession, userMessages, waitFor, waitForBusy, waitForIdle } from "../suite/helpers";
import { workbench } from "./ui";

async function readPickerRows(page: Page): Promise<string[]> {
	await vscode.commands.executeCommand("workbench.action.chat.pickAgentSession");
	const widget = page.locator(".quick-input-widget").first();
	await widget.waitFor({ state: "visible", timeout: 5_000 });
	try {
		const rows = page.locator(".quick-input-widget .quick-input-list .monaco-list-row");
		await rows.first().waitFor({ state: "visible", timeout: 500 }).catch(() => undefined);
		return await rows.allInnerTexts();
	} finally {
		await page.keyboard.press("Escape");
		await widget.waitFor({ state: "hidden", timeout: 10_000 }).catch(() => undefined);
	}
}

async function chatHeaderTitle(page: Page): Promise<string> {
	const header = page.locator(".chat-view-title-container").first();
	if ((await header.count()) === 0) return "";
	return (await header.innerText()).trim();
}

describe("会话运行状态下拉同步", () => {
	it("新会话完成与后续多轮带文件修改结束后，代理会话下拉框均清除运行中前缀", async () => {
		const api = await harness();
		const page = await workbench();

		const turn1Prompt = "Reply with exactly: STATUS-ONE. Do not use any tools.";
		const sessionId = await startSession(api, turn1Prompt);
		const sessionFile = await waitForIdle(api, sessionId);
		const resource = sessionUri(sessionId);
		const matchCurrentRow = (rows: readonly string[]): string | undefined => {
			const base = api.list.baseLabel(sessionId);
			return rows.find((row) => (base !== undefined && row.includes(base)) || row.includes("STATUS-ONE"));
		};

		// 等待 VS Code AgentSessionsModel 的 500ms 节流刷新与我们的确认重发收敛
		const afterTurn1 = await waitFor("第一轮结束后代理会话下拉框清除运行中前缀", async () => {
			const rows = await readPickerRows(page);
			const match = matchCurrentRow(rows);
			return match !== undefined && !match.includes("[运行中]") ? match : undefined;
		}, 15_000, 500);
		assert.equal(afterTurn1.includes("[运行中]"), false);

		const itemAfterTurn1 = api.controller.items.get(resource);
		assert.ok(itemAfterTurn1);
		assert.equal(itemAfterTurn1.label.includes("[运行中]"), false);
		assert.equal(itemAfterTurn1.status, vscode.ChatSessionStatus.Completed);
		assert.equal(itemAfterTurn1.description, undefined);
		assert.equal(itemAfterTurn1.tooltip, undefined);
		assert.equal((await chatHeaderTitle(page)).includes("[运行中]"), false);

		// 第二轮：触发真实文件写入 + 短暂耗时命令，验证运行中出现 [运行中] 且结束后再次清除
		const usersBeforeTurn2 = userMessages(await readBranch(api, sessionFile)).length;
		const editedFile = join(env("PI_HARNESS_TEST_WORKSPACE_A"), "status-edit.txt");
		await sendInSidebar(
			"First use the write tool to create status-edit.txt with content: status-ok. Then use the bash tool to run exactly: node -e \"setTimeout(() => console.log('status-turn-2'), 5000)\". After it finishes reply with exactly: STATUS-TWO.",
			false,
		);
		await waitForBusy(api, sessionId);

		const duringTurn2 = await waitFor("第二轮运行期间代理会话下拉框显示运行中前缀", async () => {
			const rows = await readPickerRows(page);
			const match = matchCurrentRow(rows);
			return match !== undefined && match.includes("[运行中]") ? match : undefined;
		}, 15_000, 500);
		assert.ok(duringTurn2.includes("[运行中]"));

		await waitFor("第二轮写入文件并完成", async () => {
			const session = api.hub.existingSession(sessionId);
			if (!session || session.isBusy || !existsSync(editedFile)) return undefined;
			return userMessages(await readBranch(api, sessionFile)).length > usersBeforeTurn2 ? true : undefined;
		}, 120_000, 500);

		const afterTurn2 = await waitFor("第二轮结束后代理会话下拉框再次清除运行中前缀", async () => {
			const rows = await readPickerRows(page);
			const match = matchCurrentRow(rows);
			return match !== undefined && !match.includes("[运行中]") ? match : undefined;
		}, 15_000, 500);
		assert.equal(afterTurn2.includes("[运行中]"), false);

		// 再等待 1.5s 确认不会被任何后续心跳或 tryUpdateItemForModel 回写为运行中
		await sleep(1_500);
		const finalRows = await readPickerRows(page);
		const finalMatch = matchCurrentRow(finalRows);
		assert.ok(finalMatch, `下拉列表中找不到已完成会话：${JSON.stringify(finalRows)}`);
		assert.equal(finalMatch.includes("[运行中]"), false, `下拉列表仍显示运行中：${finalMatch}`);
		assert.equal((await chatHeaderTitle(page)).includes("[运行中]"), false, "顶部标题栏不应残留 [运行中]");

		const itemAfterTurn2 = api.controller.items.get(resource);
		assert.ok(itemAfterTurn2);
		assert.equal(itemAfterTurn2.label.includes("[运行中]"), false);
		assert.equal(itemAfterTurn2.status, vscode.ChatSessionStatus.Completed);
		assert.equal(itemAfterTurn2.description, undefined);
		assert.equal(itemAfterTurn2.tooltip, undefined);
	});
});
