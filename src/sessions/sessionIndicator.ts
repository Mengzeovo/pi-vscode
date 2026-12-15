import { stripVTControlCharacters } from "node:util";
import type { BackendSessionSnapshot } from "../backend/protocol";

export type SessionStatusKind = "running" | "waiting" | "failed" | "completed";
export type SessionOperationKind = "reloading" | "compacting";

export interface SessionStatusInput {
	readonly pending?: boolean;
	readonly busy?: boolean;
	readonly waitingForInput?: boolean;
	readonly operation?: SessionOperationKind;
	readonly backendState?: BackendSessionSnapshot["state"];
	readonly backendError?: string;
	readonly lastError?: string;
	readonly created: number;
	readonly modified?: number;
	readonly lastRequestStarted?: number;
	readonly lastRequestEnded?: number;
}

export interface SessionTiming {
	readonly created: number;
	readonly lastRequestStarted?: number;
	readonly lastRequestEnded?: number;
}

export interface SessionPresentation {
	readonly kind: SessionStatusKind;
	readonly label: string;
	readonly detail: string | undefined;
	/**
	 * 始终保持 undefined：VS Code 的 ExtHostTypeConverters.ChatSessionItem.from 会把非空字符串
	 * description 包装成 MarkdownString，而 MainThreadChatSessionItem.isEqual 对 description 使用
	 * 引用相等（===），且 addOrUpdateItem 在更新 _items 前先调用 setSessionTitle 触发同步重入的
	 * tryUpdateItemForModel；一旦 item 带非空 description，打开中的会话任何 label 变更都会被旧项覆盖。
	 */
	readonly description: undefined;
	readonly tooltip: string | undefined;
	readonly timing: SessionTiming;
}

const STATUS_PREFIXES: Readonly<Record<Exclude<SessionStatusKind, "completed">, string>> = {
	running: "[运行中] ",
	waiting: "[等待输入] ",
	failed: "[失败] ",
};

const ALL_PREFIXES = Object.values(STATUS_PREFIXES);
const MAX_TOOLTIP_ERROR_LENGTH = 240;

function sanitizeText(value: string): string {
	return stripVTControlCharacters(value).replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

export function resolveSessionStatus(input: SessionStatusInput): {
	readonly kind: SessionStatusKind;
	readonly detail?: string;
	readonly error?: string;
} {
	if (input.waitingForInput || input.backendState === "waiting") {
		return { kind: "waiting", detail: "等待输入" };
	}
	if (input.operation === "reloading" || input.backendState === "reloading") {
		return { kind: "running", detail: "正在重载" };
	}
	if (input.operation === "compacting") {
		return { kind: "running", detail: "正在压缩" };
	}
	if (input.backendState === "loading") {
		return { kind: "running", detail: "正在加载" };
	}
	if (input.busy || input.backendState === "running") {
		return { kind: "running", detail: "运行中" };
	}
	if (input.pending && !input.lastError?.trim()) {
		return { kind: "running", detail: "运行中" };
	}
	if (input.backendState === "reload-failed") {
		return { kind: "failed", detail: "重载失败", error: input.backendError ?? input.lastError };
	}
	if (input.backendState === "protected") {
		return { kind: "failed", detail: "等待恢复", error: input.backendError ?? input.lastError };
	}
	if (input.lastError !== undefined && input.lastError.trim().length > 0) {
		return { kind: "failed", detail: "失败", error: input.lastError };
	}
	return { kind: "completed" };
}

export function formatSessionLabel(baseLabel: string, kind: SessionStatusKind): string {
	if (kind === "completed") {
		return baseLabel;
	}
	return `${STATUS_PREFIXES[kind]}${baseLabel}`;
}

export function stripSessionStatusPrefix(label: string | undefined): string | undefined {
	if (label === undefined) {
		return undefined;
	}
	for (const prefix of ALL_PREFIXES) {
		if (label.startsWith(prefix)) {
			return label.slice(prefix.length);
		}
	}
	return label;
}

export function buildSessionPresentation(baseLabel: string, input: SessionStatusInput): SessionPresentation {
	const resolved = resolveSessionStatus(input);
	const label = formatSessionLabel(baseLabel, resolved.kind);
	if (resolved.kind === "running" || resolved.kind === "waiting") {
		const detail = resolved.detail ?? (resolved.kind === "waiting" ? "等待输入" : "运行中");
		const lastRequestStarted = input.lastRequestStarted ?? input.created;
		return {
			kind: resolved.kind,
			label,
			detail,
			description: undefined,
			tooltip: `${baseLabel}\n状态：${detail}`,
			timing: { created: input.created, lastRequestStarted },
		};
	}

	const lastRequestEnded = input.lastRequestEnded ?? input.modified;
	const timing: SessionTiming = {
		created: input.created,
		...(input.lastRequestStarted !== undefined ? { lastRequestStarted: input.lastRequestStarted } : {}),
		...(lastRequestEnded !== undefined ? { lastRequestEnded } : {}),
	};

	if (resolved.kind === "failed") {
		const detail = resolved.detail ?? "失败";
		const cleanedError = resolved.error ? sanitizeText(resolved.error) : "";
		const trimmedError =
			cleanedError.length > MAX_TOOLTIP_ERROR_LENGTH
				? `${cleanedError.slice(0, MAX_TOOLTIP_ERROR_LENGTH)}…`
				: cleanedError;
		const tooltip = trimmedError.length > 0
			? `${baseLabel}\n状态：${detail}\n${trimmedError}`
			: `${baseLabel}\n状态：${detail}`;
		return { kind: "failed", label, detail, description: undefined, tooltip, timing };
	}

	return { kind: "completed", label, detail: undefined, description: undefined, tooltip: undefined, timing };
}

export function timingEqual(a: SessionTiming | undefined, b: SessionTiming | undefined): boolean {
	return a?.created === b?.created
		&& a?.lastRequestStarted === b?.lastRequestStarted
		&& a?.lastRequestEnded === b?.lastRequestEnded;
}
