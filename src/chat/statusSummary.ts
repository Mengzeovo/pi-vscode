import { stripVTControlCharacters } from "node:util";
import type { BackendProcessSnapshot, BackendSessionSnapshot } from "../backend/protocol";
import type { GuardianSnapshot, ProcessUsage } from "../guardian/protocol";

export type StatusBarTone = "normal" | "warning" | "error";

export interface StatusBarSummary {
	readonly text: string;
	readonly tone: StatusBarTone;
	readonly tooltipLines: readonly string[];
}

const stateLabels: Record<BackendSessionSnapshot["state"], string> = {
	loading: "正在加载",
	loaded: "已加载",
	running: "运行中",
	waiting: "等待输入",
	"reload-pending": "等待重载",
	reloading: "正在重载",
	"reload-failed": "重载失败",
	releasing: "正在释放",
	released: "已经释放",
	protected: "等待恢复",
};

function plain(value: string): string {
	return stripVTControlCharacters(value).replace(/[\u0000-\u001f\u007f]/g, " ");
}

function usageText(label: string, usage: Pick<ProcessUsage, "pid" | "cpuPercent" | "rssBytes">): string {
	return `${label} PID ${usage.pid} · CPU ${usage.cpuPercent.toFixed(1)}% · 内存 ${(usage.rssBytes / 1_048_576).toFixed(1)} MiB`;
}

function isWaitingSession(session: BackendSessionSnapshot): boolean {
	return session.pendingInteractions > 0 || session.state === "waiting";
}

function isRunningSession(session: BackendSessionSnapshot): boolean {
	return !isWaitingSession(session) && (session.busy || session.state === "loading" || session.state === "reloading");
}

function isFailedSession(session: BackendSessionSnapshot): boolean {
	return session.state === "reload-failed" || session.state === "protected";
}

export function summarizeStatusBar(
	backend: BackendProcessSnapshot | undefined,
	guardian: GuardianSnapshot | undefined,
): StatusBarSummary {
	const sessions = backend?.sessions.filter((session) => session.state !== "released") ?? [];
	const waiting = sessions.filter(isWaitingSession).length;
	const running = sessions.filter(isRunningSession).length;
	const failed = sessions.filter(isFailedSession).length;
	const cleaning = guardian?.state === "cleaning";

	let text = "Pi";
	let tone: StatusBarTone = "normal";
	if (waiting > 0 && running > 0) {
		text = `$(sync~spin) Pi · ${running} 运行中 · ${waiting} 等待输入`;
		tone = "warning";
	} else if (waiting > 0) {
		text = `$(warning) Pi · ${waiting} 等待输入`;
		tone = "warning";
	} else if (running > 0) {
		text = `$(sync~spin) Pi · ${running} 运行中`;
		tone = "normal";
	} else if (failed > 0) {
		text = `$(error) Pi · ${failed} 异常`;
		tone = "error";
	} else if (cleaning) {
		text = "$(sync~spin) Pi · 正在清理";
		tone = "normal";
	}

	const lines = [`活动会话 ${running + waiting} · 运行中 ${running} · 等待输入 ${waiting} · 已加载 ${sessions.length}`];
	const names = new Map<string, number>();
	for (const session of sessions) names.set(plain(session.name), (names.get(plain(session.name)) ?? 0) + 1);
	for (const session of sessions) {
		const name = plain(session.name) || "新的 Pi 会话";
		const suffix = (names.get(name) ?? 0) > 1 ? ` (${session.sessionId.slice(0, 8)})` : "";
		const reload = session.reloadPending && session.state !== "reload-pending" ? " · 等待重载" : "";
		lines.push(`${name}${suffix}：${stateLabels[session.state]}${reload}`);
		if (session.error) {
			lines.push(`  ${plain(session.error)}${session.state === "reload-failed" ? "；通过会话菜单重新加载会话" : ""}`);
		}
	}
	lines.push(backend ? usageText("Pi 后台", backend) : "后台未启动");
	if (guardian) {
		lines.push(`${usageText("进程管理辅助程序", guardian.usage)} · ${cleaning ? "正在清理" : "运行中"}`);
		if (cleaning && guardian.sessionIds.length > 0) {
			lines.push(
				`正在清理的会话：${guardian.sessionIds
					.map((id) => plain(sessions.find((session) => session.sessionId === id)?.name ?? id.slice(0, 8)))
					.join("、")}`,
			);
		}
	}

	return { text, tone, tooltipLines: lines };
}
