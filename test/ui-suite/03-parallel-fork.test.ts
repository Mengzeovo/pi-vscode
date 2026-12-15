import * as assert from "node:assert/strict";
import * as vscode from "vscode";
import { parseSessionResource } from "../../src/sessions/sessionUri";
import {
	harness,
	lastAssistantText,
	openInSidebar,
	readBranch,
	sendInSidebar,
	sessionUri,
	startSession,
	userMessages,
	waitFor,
	waitForBusy,
	waitForIdle,
} from "../suite/helpers";
import { dumpDom, notification, requestRow, workbench } from "./ui";

describe("运行中并行分叉", () => {
	it("原会话运行中点击从此处派生后，原会话继续运行且分叉会话立即并行执行", async () => {
		const api = await harness();
		const page = await workbench();

		const originId = await startSession(api, "Reply with exactly: BASE-ONE. Do not use any tools.");
		await waitForIdle(api, originId);

		const originSession = api.hub.existingSession(originId);
		assert.ok(originSession);
		const entriesBeforeTurn2 = originSession.requestEntries.size;

		// 启动一轮较长的 bash 任务，使原会话持续处于运行状态
		await sendInSidebar(
			"Use the bash tool to run exactly: node -e \"setTimeout(() => console.log('origin-turn-2'), 12000)\" and after it finishes reply with exactly: ORIGIN-TWO",
			false,
		);
		await waitForBusy(api, originId);
		await waitFor("第二轮请求已记录条目映射", () => originSession.requestEntries.size > entriesBeforeTurn2, 60_000);

		const itemsBefore = new Set<string>();
		api.controller.items.forEach((item) => itemsBefore.add(item.resource.toString()));

		try {
			const row = requestRow(page, "origin-turn-2");
			await row.waitFor({ state: "visible", timeout: 30_000 });
			await row.scrollIntoViewIfNeeded();
			await row.hover();
			await row.locator(".chat-fork-action-label").click();
			await notification(page, "原会话继续并行运行").waitFor({ state: "visible", timeout: 15_000 });
		} catch (error) {
			await dumpDom(page, ".interactive-session", "ui-failure-parallel-fork-chat");
			await dumpDom(page, ".monaco-dialog-box, .notifications-toasts", "ui-failure-parallel-fork-overlays");
			throw error;
		}

		const forkedId = await waitFor("运行中分叉出的新会话", () => {
			let found: string | undefined;
			api.controller.items.forEach((item) => {
				if (!itemsBefore.has(item.resource.toString())) {
					found = parseSessionResource(item.resource);
				}
			});
			return found;
		});
		assert.notEqual(forkedId, originId);
		assert.equal(originSession.isBusy, true, "分叉后原会话应保持运行状态，不被中止");

		const forkedLocation = await api.hub.locate(forkedId);
		assert.ok(forkedLocation?.sessionFile);
		const forkedInitialUsers = userMessages(await readBranch(api, forkedLocation.sessionFile));
		assert.equal(forkedInitialUsers.length, 1);
		assert.match(forkedInitialUsers[0].text, /BASE-ONE/);

		// 等待侧边栏切换到新分叉会话（只剩 BASE-ONE，不含 origin-turn-2）后再发消息
		await waitFor("侧边栏已切换到分叉会话", async () => (await requestRow(page, "origin-turn-2").count()) === 0 && (await requestRow(page, "BASE-ONE").count()) === 1, 30_000);

		// 立即在分叉会话中发送消息，与仍在运行的原会话并行执行
		await sendInSidebar("Reply with exactly: FORK-PARALLEL. Do not use any tools.", false);
		await waitForBusy(api, forkedId);
		const forkedSession = api.hub.existingSession(forkedId);
		assert.ok(forkedSession);
		assert.equal(originSession.processId, forkedSession.processId, "原会话与分叉会话共享同一后台并发运行");

		const [originFile, forkedFile] = await Promise.all([waitForIdle(api, originId), waitForIdle(api, forkedId)]);
		const originBranch = await readBranch(api, originFile);
		const forkedBranch = await readBranch(api, forkedFile);

		assert.match(lastAssistantText(originBranch), /ORIGIN-TWO/);
		assert.match(lastAssistantText(forkedBranch), /FORK-PARALLEL/);
		assert.equal(userMessages(originBranch).length, 2);
		assert.equal(userMessages(forkedBranch).length, 2);
		assert.doesNotMatch(JSON.stringify(forkedBranch), /ORIGIN-TWO/);
		assert.doesNotMatch(JSON.stringify(originBranch), /FORK-PARALLEL/);

		// 验证无参 /fork 在原会话运行中也能截断在当前轮次之前并保持并行
		await openInSidebar(originId);
		const entriesBeforeTurn3 = originSession.requestEntries.size;
		await sendInSidebar(
			"Use the bash tool to run exactly: node -e \"setTimeout(() => console.log('origin-turn-3'), 10000)\" and after it finishes reply with exactly: ORIGIN-THREE",
			false,
		);
		await waitForBusy(api, originId);
		await waitFor("第三轮请求已记录条目映射", () => originSession.requestEntries.size > entriesBeforeTurn3, 60_000);

		const itemsBeforeWhole = new Set<string>();
		api.controller.items.forEach((item) => itemsBeforeWhole.add(item.resource.toString()));
		await vscode.commands.executeCommand("workbench.action.chat.forkConversation", sessionUri(originId));
		const wholeForkId = await waitFor("无参 /fork 分叉出的新会话", () => {
			let found: string | undefined;
			api.controller.items.forEach((item) => {
				if (!itemsBeforeWhole.has(item.resource.toString())) {
					found = parseSessionResource(item.resource);
				}
			});
			return found;
		});
		assert.equal(originSession.isBusy, true, "无参 /fork 后原会话应继续运行");
		const wholeLocation = await api.hub.locate(wholeForkId);
		assert.ok(wholeLocation?.sessionFile);
		const wholeBranch = await readBranch(api, wholeLocation.sessionFile);
		assert.equal(userMessages(wholeBranch).length, 2, "无参 /fork 应截断在正在运行的第三轮之前");
		assert.match(lastAssistantText(wholeBranch), /ORIGIN-TWO/);

		const originFileAfter = await waitForIdle(api, originId);
		assert.match(lastAssistantText(await readBranch(api, originFileAfter)), /ORIGIN-THREE/);
	});
});
