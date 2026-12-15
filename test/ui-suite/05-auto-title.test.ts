import * as assert from "node:assert/strict";
import type { Page } from "playwright-core";
import * as vscode from "vscode";
import { harness, readEntries, sendInSidebar, sessionUri, sleep, startSession, waitFor, waitForIdle } from "../suite/helpers";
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

async function sessionInfoNames(api: Awaited<ReturnType<typeof harness>>, sessionFile: string): Promise<string[]> {
	return (await readEntries(api, sessionFile))
		.filter((entry): entry is Extract<typeof entry, { type: "session_info" }> => entry.type === "session_info")
		.map((entry) => entry.name?.trim() ?? "")
		.filter((name) => name.length > 0);
}

describe("自动生成会话标题", () => {
	it("首轮对话完成后后台自动生成简短标题、写入 session_info 并同步下拉框与标题栏，且支持手动重新生成与开关关闭", async () => {
		const api = await harness();
		const page = await workbench();
		const config = vscode.workspace.getConfiguration("piHarness");

		const prompt = "请用一句话简要说明 TypeScript 中 readonly 数组与普通数组的主要区别，不要调用任何工具。";
		const sessionId = await startSession(api, prompt);
		const sessionFile = await waitForIdle(api, sessionId);
		const resource = sessionUri(sessionId);

		const autoTitle = await waitFor(
			"首轮结束后自动生成标题写入 session_info",
			async () => (await sessionInfoNames(api, sessionFile)).at(-1),
			45_000,
			400,
		);
		assert.ok(autoTitle.length >= 2 && autoTitle.length <= 51, `生成的标题长度异常：${autoTitle}`);
		assert.notEqual(autoTitle, prompt);
		assert.equal(autoTitle.includes("[运行中]"), false);
		assert.equal(autoTitle.includes("<think>"), false);

		const itemAfterAuto = await waitFor("会话条目同步自动生成的标题", () => {
			const item = api.controller.items.get(resource);
			return item?.label === autoTitle && item.status === vscode.ChatSessionStatus.Completed ? item : undefined;
		}, 15_000, 300);
		assert.equal(itemAfterAuto.label, autoTitle);
		assert.equal(itemAfterAuto.description, undefined);

		const pickerRow = await waitFor("代理会话下拉框显示自动生成的标题", async () => {
			const rows = await readPickerRows(page);
			const match = rows.find((row) => row.includes(autoTitle));
			return match !== undefined && !match.includes("[运行中]") ? match : undefined;
		}, 15_000, 500);
		assert.ok(pickerRow.includes(autoTitle));
		assert.ok((await chatHeaderTitle(page)).includes(autoTitle), `顶部标题栏未更新为自动标题：${await chatHeaderTitle(page)}`);

		// 第二轮对话完成后不应覆盖已生成的标题
		await sendInSidebar("再补充说明一下只读元组，用一句话即可，不要调用任何工具。");
		await waitForIdle(api, sessionId);
		await sleep(1_500);
		assert.deepEqual(await sessionInfoNames(api, sessionFile), [autoTitle]);
		assert.equal(api.controller.items.get(resource)?.label, autoTitle);

		// 手动改名后，通过“生成会话标题”命令可以强制重新生成
		const currentItem = api.controller.items.get(resource);
		assert.ok(currentItem);
		await vscode.commands.executeCommand("piHarness.renameSession", currentItem, "手动保留测试名");
		await waitFor("手动改名生效", () => api.controller.items.get(resource)?.label === "手动保留测试名", 10_000, 200);

		const countBeforeRegen = (await sessionInfoNames(api, sessionFile)).length;
		await vscode.commands.executeCommand("piHarness.generateTitle", api.controller.items.get(resource));
		const regenerated = await waitFor(
			"手动生成标题写入新 session_info",
			async () => {
				const names = await sessionInfoNames(api, sessionFile);
				return names.length > countBeforeRegen ? names.at(-1) : undefined;
			},
			45_000,
			400,
		);
		assert.ok(regenerated.length >= 2 && regenerated.length <= 51);
		assert.notEqual(regenerated, "手动保留测试名");
		await waitFor("列表同步手动生成的标题", () => api.controller.items.get(resource)?.label === regenerated, 10_000, 200);

		// 关闭 piHarness.autoGenerateTitle 后，新会话首轮结束不自动写入 session_info
		await config.update("autoGenerateTitle", false, vscode.ConfigurationTarget.Global);
		try {
			const disabledPrompt = "Reply with exactly: NO-AUTO-TITLE. Do not use any tools.";
			const disabledId = await startSession(api, disabledPrompt);
			const disabledFile = await waitForIdle(api, disabledId);
			await sleep(2_500);
			assert.deepEqual(await sessionInfoNames(api, disabledFile), []);
			assert.equal(api.controller.items.get(sessionUri(disabledId))?.label, disabledPrompt);
		} finally {
			await config.update("autoGenerateTitle", undefined, vscode.ConfigurationTarget.Global);
		}
	});
});
