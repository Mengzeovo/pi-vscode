import { basename } from "node:path";
import * as vscode from "vscode";
import type { PiHub } from "../session/hub";
import type { SessionRecord } from "./sessionCatalog";
import {
	buildSessionPresentation,
	type SessionPresentation,
	type SessionStatusInput,
	type SessionStatusKind,
	stripSessionStatusPrefix,
	timingEqual,
} from "./sessionIndicator";
import { parseSessionResource, sessionResource } from "./sessionUri";

const REFRESH_DELAY_MS = 300;
const LABEL_CONFIRM_DELAYS_MS = [150, 600, 1800] as const;
const NEW_SESSION_LABEL = "新的 Pi 会话";

interface ItemExtras {
	readonly archived: boolean;
	readonly badge: string | undefined;
	readonly metadata: { readonly cwd: string; readonly sessionFile: string };
}

function metadataEqual(
	a: { readonly [key: string]: unknown } | undefined,
	b: { readonly cwd: string; readonly sessionFile: string } | undefined,
): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return a.cwd === b.cwd && a.sessionFile === b.sessionFile;
}

function toChatSessionStatus(kind: SessionStatusKind): vscode.ChatSessionStatus {
	switch (kind) {
		case "running":
			return vscode.ChatSessionStatus.InProgress;
		case "waiting":
			return vscode.ChatSessionStatus.NeedsInput;
		case "failed":
			return vscode.ChatSessionStatus.Failed;
		case "completed":
			return vscode.ChatSessionStatus.Completed;
	}
}

function firstLine(text: string): string {
	const line = text.trim().split(/\r?\n/, 1)[0] ?? "";
	return line.length > 80 ? `${line.slice(0, 80)}…` : line;
}

/** 把每个已打开工作区文件夹的 Pi 会话放入 VS Code 的会话列表，并在会话目录变化时刷新 */
export class SessionList implements vscode.Disposable {
	private timer: NodeJS.Timeout | undefined;
	private readonly labelConfirmTimers = new Map<string, NodeJS.Timeout[]>();
	private watchers: vscode.FileSystemWatcher[] = [];
	private watchedDirs = new Set<string>();
	private readonly subscriptions: vscode.Disposable[];
	private readonly createdTimes = new Map<string, number>();
	private readonly baseLabels = new Map<string, string>();
	private readonly recordTimings = new Map<string, { readonly created: number; readonly modified?: number }>();
	private refreshing: Promise<void> | undefined;
	private refreshAgain = false;
	private forceNextRefresh = false;
	private disposed = false;

	constructor(
		private readonly hub: PiHub,
		private readonly controller: vscode.ChatSessionItemController,
	) {
		this.subscriptions = [
			hub.onDidChange((sessionId) => {
				if (sessionId !== undefined) this.syncLiveItem(sessionId);
				this.scheduleRefresh();
			}),
			hub.onDidChangeState((sessionId) => this.syncLiveItem(sessionId)),
			vscode.workspace.onDidChangeWorkspaceFolders(() => this.scheduleRefresh()),
		];
	}

	baseLabel(sessionId: string): string | undefined {
		return this.hub.title(sessionId) ?? this.baseLabels.get(sessionId) ?? this.hub.pendingSession(sessionId)?.label;
	}

	scheduleRefresh(): void {
		if (this.disposed) return;
		if (this.timer) {
			clearTimeout(this.timer);
		}
		this.timer = setTimeout(() => {
			this.timer = undefined;
			void this.refresh().catch((error: unknown) => {
				this.hub.log(`刷新 Pi 会话列表失败：${error instanceof Error ? error.message : String(error)}`);
			});
		}, REFRESH_DELAY_MS);
	}

	refresh(force = false): Promise<void> {
		if (this.disposed) return Promise.resolve();
		if (force) this.forceNextRefresh = true;
		if (this.refreshing) { this.refreshAgain = true; return this.refreshing; }
		this.refreshing = this.refreshLoop().finally(() => { this.refreshing = undefined; });
		return this.refreshing;
	}

	private async refreshLoop(): Promise<void> {
		do {
			this.refreshAgain = false;
			const force = this.forceNextRefresh;
			this.forceNextRefresh = false;
			await this.refreshItems(force);
		} while (this.refreshAgain && !this.disposed);
	}

	private async refreshItems(force: boolean): Promise<void> {
		const records = await this.hub.listSessions();
		if (this.disposed) return;
		const listed = new Set(records.map((record) => record.sessionId));
		const retained = new Set<string>();
		for (const record of records) {
			const item = this.recordItem(record, force);
			retained.add(item.resource.toString());
		}
		for (const pending of this.hub.pendingSessions()) {
			if (listed.has(pending.sessionId)) continue;
			this.baseLabels.set(pending.sessionId, pending.label);
			this.createdTimes.set(pending.sessionId, pending.created);
			this.recordTimings.set(pending.sessionId, { created: pending.created });
			const presentation = buildSessionPresentation(
				pending.label,
				this.buildStatusInput(pending.sessionId, pending.created, undefined, true),
			);
			const item = this.upsertItem(pending.sessionId, presentation, undefined, force);
			retained.add(item.resource.toString());
		}
		for (const location of this.hub.unsavedLocations()) {
			if (listed.has(location.sessionId) || retained.has(sessionResource(location.sessionId).toString())) {
				continue;
			}
			const baseLabel = this.hub.title(location.sessionId) ?? this.baseLabels.get(location.sessionId) ?? NEW_SESSION_LABEL;
			const created = this.createdTimes.get(location.sessionId) ?? this.recordTimings.get(location.sessionId)?.created ?? Date.now();
			this.baseLabels.set(location.sessionId, baseLabel);
			this.createdTimes.set(location.sessionId, created);
			this.recordTimings.set(location.sessionId, { created });
			const presentation = buildSessionPresentation(
				baseLabel,
				this.buildStatusInput(location.sessionId, created, undefined, false),
			);
			const item = this.upsertItem(location.sessionId, presentation, undefined, force);
			retained.add(item.resource.toString());
		}
		for (const [resource] of this.controller.items) {
			if (!retained.has(resource.toString())) {
				this.controller.items.delete(resource);
				const sessionId = parseSessionResource(resource);
				this.clearLabelConfirm(sessionId);
				this.baseLabels.delete(sessionId);
				this.recordTimings.delete(sessionId);
				this.createdTimes.delete(sessionId);
			}
		}
		await this.watchSessionDirs();
	}

	private buildStatusInput(sessionId: string, created: number, modified: number | undefined, pending: boolean): SessionStatusInput {
		const session = this.hub.existingSession(sessionId);
		return {
			pending,
			busy: (session?.isBusy ?? false) || this.hub.isRequestActive(sessionId),
			waitingForInput: session?.isWaitingForInput ?? false,
			operation: session?.activeOperation,
			backendState: session?.backendState,
			backendError: session?.backendError,
			lastError: session?.errorMessage ?? this.hub.sessionError(sessionId),
			created,
			modified,
			lastRequestStarted: session?.lastRequestStarted ?? this.hub.requestStartedAt(sessionId) ?? (pending ? created : undefined),
			lastRequestEnded: session?.lastRequestEnded,
		};
	}

	private clearLabelConfirm(sessionId: string): void {
		const timers = this.labelConfirmTimers.get(sessionId);
		if (!timers) return;
		for (const timer of timers) clearTimeout(timer);
		this.labelConfirmTimers.delete(sessionId);
	}

	/**
	 * VS Code 的 MainThreadChatSessionItemController.addOrUpdateItem 在写入 _items 前先调用
	 * setSessionTitle，同步触发 tryUpdateItemForModel 读取旧项并在 await 后回写。若恰好与模型
	 * status / description / changes 变化并发，首次 label 变更可能被旧项覆盖；延时重发最新快照可确保主线程收敛。
	 */
	private scheduleLabelConfirm(sessionId: string): void {
		this.clearLabelConfirm(sessionId);
		if (this.disposed) return;
		const timers: NodeJS.Timeout[] = [];
		for (const delayMs of LABEL_CONFIRM_DELAYS_MS) {
			const timer = setTimeout(() => {
				const active = this.labelConfirmTimers.get(sessionId);
				if (active) {
					const index = active.indexOf(timer);
					if (index >= 0) active.splice(index, 1);
					if (active.length === 0) this.labelConfirmTimers.delete(sessionId);
				}
				this.syncLiveItem(sessionId, true);
			}, delayMs);
			timers.push(timer);
		}
		this.labelConfirmTimers.set(sessionId, timers);
	}

	private upsertItem(
		sessionId: string,
		presentation: SessionPresentation,
		extras: ItemExtras | undefined,
		forceReplace: boolean,
	): vscode.ChatSessionItem {
		const resource = sessionResource(sessionId);
		const existing = this.controller.items.get(resource);
		const status = toChatSessionStatus(presentation.kind);
		const archived = extras !== undefined ? extras.archived : existing?.archived;
		const badge = extras !== undefined ? extras.badge : existing?.badge;
		const metadata = extras !== undefined ? extras.metadata : existing?.metadata;

		const unchanged = existing !== undefined
			&& existing.label === presentation.label
			&& existing.status === status
			&& existing.description === presentation.description
			&& existing.tooltip === presentation.tooltip
			&& timingEqual(existing.timing, presentation.timing)
			&& (extras === undefined || (
				existing.archived === extras.archived
				&& existing.badge === extras.badge
				&& metadataEqual(existing.metadata, extras.metadata)
			));
		if (unchanged && !forceReplace) {
			return existing;
		}

		// 先在未加入集合的新对象上填齐所有字段，再通过 items.add 原子提交一次，避免逐属性 setter 触发多次并发半状态 RPC
		const next = this.controller.createChatSessionItem(resource, presentation.label);
		next.status = status;
		next.description = presentation.description;
		next.tooltip = presentation.tooltip;
		next.timing = presentation.timing;
		if (archived !== undefined) next.archived = archived;
		if (badge !== undefined) next.badge = badge;
		if (metadata !== undefined) next.metadata = metadata;
		if (existing?.iconPath !== undefined) next.iconPath = existing.iconPath;
		if (existing?.changes !== undefined) next.changes = existing.changes;
		this.controller.items.add(next);

		if (existing !== undefined && existing.label !== presentation.label) {
			this.scheduleLabelConfirm(sessionId);
		}
		return next;
	}

	private syncLiveItem(sessionId: string, forceReplace = false): void {
		if (this.disposed) return;
		const item = this.controller.items.get(sessionResource(sessionId));
		if (!item) {
			if (!forceReplace) this.scheduleRefresh();
			return;
		}
		const pending = this.hub.pendingSession(sessionId);
		const timing = this.recordTimings.get(sessionId);
		const created = timing?.created ?? pending?.created ?? this.createdTimes.get(sessionId) ?? item.timing?.created ?? Date.now();
		const modified = timing?.modified;
		const baseLabel = this.hub.title(sessionId) ?? this.baseLabels.get(sessionId) ?? pending?.label ?? stripSessionStatusPrefix(item.label) ?? NEW_SESSION_LABEL;
		this.baseLabels.set(sessionId, baseLabel);
		const presentation = buildSessionPresentation(
			baseLabel,
			this.buildStatusInput(sessionId, created, modified, pending !== undefined),
		);
		this.upsertItem(sessionId, presentation, undefined, forceReplace);
	}

	private recordItem(record: SessionRecord, forceReplace: boolean): vscode.ChatSessionItem {
		const baseLabel = this.hub.title(record.sessionId) ?? record.name ?? (record.firstMessage.trim().length > 0 ? firstLine(record.firstMessage) : NEW_SESSION_LABEL);
		const created = record.created.getTime();
		const modified = record.modified.getTime();
		this.baseLabels.set(record.sessionId, baseLabel);
		this.recordTimings.set(record.sessionId, { created, modified });
		const presentation = buildSessionPresentation(
			baseLabel,
			this.buildStatusInput(record.sessionId, created, modified, false),
		);
		const archived = this.hub.isArchived(record.sessionId);
		const badge = this.hub.folders().length > 1 ? `$(folder) ${basename(record.cwd)}` : undefined;
		return this.upsertItem(
			record.sessionId,
			presentation,
			{ archived, badge, metadata: { cwd: record.cwd, sessionFile: record.sessionFile } },
			forceReplace,
		);
	}

	/** 监视各会话目录中的会话文件；目录不存在时不监视，也不创建 */
	private async watchSessionDirs(): Promise<void> {
		const catalog = await this.hub.sessionCatalog();
		const dirs = new Set<string>();
		for (const folder of this.hub.folders()) {
			dirs.add(await catalog.sessionDirFor(folder));
		}
		if (this.disposed) return;
		if (dirs.size === this.watchedDirs.size && [...dirs].every((dir) => this.watchedDirs.has(dir))) {
			return;
		}
		for (const watcher of this.watchers) {
			watcher.dispose();
		}
		this.watchers = [...dirs].map((dir) => {
			const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(dir), "*.jsonl"));
			watcher.onDidCreate(() => this.scheduleRefresh());
			watcher.onDidChange(() => this.scheduleRefresh());
			watcher.onDidDelete(() => this.scheduleRefresh());
			return watcher;
		});
		this.watchedDirs = dirs;
	}

	dispose(): void {
		this.disposed = true;
		if (this.timer) {
			clearTimeout(this.timer);
		}
		for (const timers of this.labelConfirmTimers.values()) {
			for (const timer of timers) clearTimeout(timer);
		}
		this.labelConfirmTimers.clear();
		for (const watcher of this.watchers) {
			watcher.dispose();
		}
		for (const subscription of this.subscriptions) {
			subscription.dispose();
		}
	}
}
