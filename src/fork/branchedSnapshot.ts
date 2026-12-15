import { mkdir, open, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { FileEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { PiRuntime } from "../pi/piRuntime";

export interface SessionSnapshot {
	readonly entries: readonly FileEntry[];
	readonly branch: readonly SessionEntry[];
	readonly leafId: string | null;
}

export interface BranchedSessionFile {
	readonly sessionId: string;
	readonly sessionFile: string | undefined;
}

/**
 * 纯只读读取会话文件快照并在内存中解析当前分支；绝不向原会话文件写入任何字节，
 * 以便原会话在共享后台继续并行运行和追加日志。
 */
export async function readSessionSnapshot(runtime: PiRuntime, cwd: string, sourceFile: string): Promise<SessionSnapshot> {
	const content = await readFile(sourceFile, "utf8");
	const entries = runtime.modules.parseSessionEntries(content);
	const header = entries[0];
	if (header === undefined || header.type !== "session" || typeof header.id !== "string") {
		throw new Error(`${sourceFile} 不是有效的 Pi 会话文件：缺少会话头`);
	}
	const manager = runtime.modules.SessionManager.inMemory(cwd, undefined, entries);
	return { entries, branch: manager.getBranch(), leafId: manager.getLeafId() };
}

/**
 * 为运行中的会话计算无参 /fork 的安全分叉叶节点：
 * 截断在当前正在运行的轮次之前，避免把未完成的用户消息或悬空 toolCall 复制到分叉会话中。
 */
export function safeBusyLeafId(branch: readonly SessionEntry[], activeTurnUserEntryId: string | undefined): string | null {
	if (activeTurnUserEntryId !== undefined) {
		const activeEntry = branch.find((entry) => entry.id === activeTurnUserEntryId);
		if (activeEntry !== undefined) {
			return activeEntry.parentId;
		}
	}
	let lastUserIndex = -1;
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry.type === "message" && entry.message.role === "user") {
			lastUserIndex = index;
			break;
		}
	}
	if (lastUserIndex < 0) {
		return branch.at(-1)?.id ?? null;
	}
	const unresolvedToolCalls = new Set<string>();
	let hasFinalAssistant = false;
	for (let index = lastUserIndex + 1; index < branch.length; index++) {
		const entry = branch[index];
		if (entry.type !== "message") {
			continue;
		}
		if (entry.message.role === "assistant") {
			let hasToolCall = false;
			if (Array.isArray(entry.message.content)) {
				for (const block of entry.message.content) {
					if (block.type === "toolCall") {
						unresolvedToolCalls.add(block.id);
						hasToolCall = true;
					}
				}
			}
			hasFinalAssistant = !hasToolCall;
		} else if (entry.message.role === "toolResult") {
			unresolvedToolCalls.delete(entry.message.toolCallId);
			hasFinalAssistant = false;
		}
	}
	if (!hasFinalAssistant || unresolvedToolCalls.size > 0) {
		return branch[lastUserIndex].parentId;
	}
	return branch.at(-1)?.id ?? null;
}

/**
 * 基于只读快照在内存中生成分叉路径，并以独占方式写入全新的会话文件；
 * 全程不修改 sourceFile。若分叉路径不包含任何对话消息，则不写文件（与 Pi 的延迟创建规则一致）。
 */
export async function createBranchedSessionReadOnly(
	runtime: PiRuntime,
	sourceFile: string,
	cwd: string,
	sessionDir: string,
	entries: readonly FileEntry[],
	targetLeafId: string,
): Promise<BranchedSessionFile> {
	const snapshot = runtime.modules.SessionManager.inMemory(cwd, undefined, [...entries]);
	snapshot.createBranchedSession(targetLeafId);
	const header = snapshot.getHeader();
	if (!header) {
		throw new Error("Pi 没有生成分叉会话头");
	}
	const branchedEntries = snapshot.getEntries();
	const hasConversation = branchedEntries.some(
		(entry) => entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant"),
	);
	if (!hasConversation) {
		return { sessionId: header.id, sessionFile: undefined };
	}
	await mkdir(sessionDir, { recursive: true });
	const fileTimestamp = header.timestamp.replace(/[:.]/g, "-");
	const forkedFile = join(sessionDir, `${fileTimestamp}_${header.id}.jsonl`);
	const fileHeader = { ...header, parentSession: sourceFile };
	const content = [fileHeader, ...branchedEntries].map((entry) => runtime.modules.serializeJsonLine(entry)).join("");
	const handle = await open(forkedFile, "wx");
	try {
		await handle.writeFile(content, "utf8");
		await handle.sync();
	} finally {
		await handle.close();
	}
	return { sessionId: header.id, sessionFile: forkedFile };
}
