import * as assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { createBranchedSessionReadOnly, readSessionSnapshot, safeBusyLeafId } from "../../src/fork/branchedSnapshot";
import { loadPiRuntime } from "../../src/pi/piRuntime";

const tempDirs: string[] = [];

after(async () => {
	await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function createTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-fork-snapshot-test-"));
	tempDirs.push(dir);
	return dir;
}

test("readSessionSnapshot 与 createBranchedSessionReadOnly 不修改原会话文件且容忍未完整尾部行", async () => {
	const runtime = await loadPiRuntime("");
	const root = await createTempDir();
	const cwd = join(root, "workspace");
	const sessionDir = join(root, "sessions");
	await mkdir(cwd, { recursive: true });
	await mkdir(sessionDir, { recursive: true });

	const now = Date.now();
	const iso = new Date(now).toISOString();
	const sourceId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
	const sourceFile = join(sessionDir, `2026-12-07T10-00-00-000Z_${sourceId}.jsonl`);
	const lines = [
		JSON.stringify({ type: "session", version: 3, id: sourceId, timestamp: iso, cwd }),
		JSON.stringify({ type: "model_change", id: "m1", parentId: null, timestamp: iso, provider: "deepseek", modelId: "deepseek-flash" }),
		JSON.stringify({ type: "message", id: "u1", parentId: "m1", timestamp: iso, message: { role: "user", content: [{ type: "text", text: "TURN-1" }], timestamp: now } }),
		JSON.stringify({ type: "message", id: "a1", parentId: "u1", timestamp: iso, message: { role: "assistant", content: [{ type: "text", text: "REPLY-1" }], timestamp: now + 10 } }),
		JSON.stringify({ type: "message", id: "u2", parentId: "a1", timestamp: iso, message: { role: "user", content: [{ type: "text", text: "TURN-2-RUNNING" }], timestamp: now + 20 } }),
		// 模拟并发追加中的半截行（且无末尾换行符）
		'{"type":"message","id":"a2","parentId":"u2","message":{"role":"assistant"',
	];
	const raw = lines.join("\n");
	await writeFile(sourceFile, raw, "utf8");
	const statBefore = await stat(sourceFile);

	const snapshot = await readSessionSnapshot(runtime, cwd, sourceFile);
	assert.equal(snapshot.branch.length, 4);
	assert.equal(snapshot.branch.at(-1)?.id, "u2");

	const branched = await createBranchedSessionReadOnly(runtime, sourceFile, cwd, sessionDir, snapshot.entries, "a1");
	assert.ok(branched.sessionFile && existsSync(branched.sessionFile));
	assert.notEqual(branched.sessionId, sourceId);
	assert.notEqual(branched.sessionFile, sourceFile);

	// 原会话文件完全未被触碰（不会像 SessionManager.open 那样补写换行符）
	assert.equal(await readFile(sourceFile, "utf8"), raw);
	const statAfter = await stat(sourceFile);
	assert.equal(statAfter.size, statBefore.size);
	assert.equal(statAfter.mtimeMs, statBefore.mtimeMs);

	// 新分叉文件可被 Pi SessionManager 正常打开，且保留 parentSession 与正确分支
	const reopened = runtime.modules.SessionManager.open(branched.sessionFile, sessionDir);
	assert.equal(reopened.getSessionId(), branched.sessionId);
	assert.equal(reopened.getHeader()?.parentSession, sourceFile);
	const branchUsers = reopened
		.getBranch()
		.filter((entry) => entry.type === "message" && entry.message.role === "user");
	assert.equal(branchUsers.length, 1);
	assert.equal(branchUsers[0].id, "u1");

	// 分叉到没有对话消息的前缀（仅 m1）时不落盘空文件
	const emptyBranch = await createBranchedSessionReadOnly(runtime, sourceFile, cwd, sessionDir, snapshot.entries, "m1");
	assert.equal(emptyBranch.sessionFile, undefined);
	assert.notEqual(emptyBranch.sessionId, sourceId);
});

test("safeBusyLeafId 在运行中截断未完成轮次与悬空 toolCall，保留已完成轮次", () => {
	const ts = new Date().toISOString();
	const now = Date.now();
	const base = [
		{ type: "model_change", id: "m1", parentId: null, timestamp: ts, provider: "p", modelId: "m" },
		{ type: "message", id: "u1", parentId: "m1", timestamp: ts, message: { role: "user", content: [{ type: "text", text: "T1" }], timestamp: now } },
		{ type: "message", id: "a1", parentId: "u1", timestamp: ts, message: { role: "assistant", content: [{ type: "text", text: "R1" }], timestamp: now + 1 } },
		{ type: "custom", id: "c1", parentId: "a1", timestamp: ts, customType: "pi-harness.request", data: { requestId: "r1", userEntryId: "u1", userText: "T1", references: [] } },
	] as unknown as SessionEntry[];

	// 场景 1：新轮次尚未写入用户消息，当前尾部是已完成轮次 -> 保留完整分支
	assert.equal(safeBusyLeafId(base, undefined), "c1");

	// 场景 2：显式追踪到当前运行轮次起始 u2（即使中间有引导消息 u3）-> 截断在 u2 之前（c1）
	const steered = [
		...base,
		{ type: "message", id: "u2", parentId: "c1", timestamp: ts, message: { role: "user", content: [{ type: "text", text: "T2" }], timestamp: now + 2 } },
		{ type: "message", id: "a2", parentId: "u2", timestamp: ts, message: { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: {} }], timestamp: now + 3 } },
		{ type: "message", id: "tr1", parentId: "a2", timestamp: ts, message: { role: "toolResult", toolCallId: "tc1", toolName: "bash", content: [{ type: "text", text: "ok" }], isError: false, timestamp: now + 4 } },
		{ type: "message", id: "u3", parentId: "tr1", timestamp: ts, message: { role: "user", content: [{ type: "text", text: "STEER" }], timestamp: now + 5 } },
	] as unknown as SessionEntry[];
	assert.equal(safeBusyLeafId(steered, "u2"), "c1");

	// 场景 3：无 activeTurnUserEntryId 回退，尾部存在未完成 toolCall -> 截断在 u2 之前（c1）
	const danglingTool = [
		...base,
		{ type: "message", id: "u2", parentId: "c1", timestamp: ts, message: { role: "user", content: [{ type: "text", text: "T2" }], timestamp: now + 2 } },
		{ type: "message", id: "a2", parentId: "u2", timestamp: ts, message: { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: {} }], timestamp: now + 3 } },
	] as unknown as SessionEntry[];
	assert.equal(safeBusyLeafId(danglingTool, undefined), "c1");
});
