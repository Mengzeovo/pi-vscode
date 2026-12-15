import * as vscode from "vscode";
import type { BackendProcessSnapshot } from "../backend/protocol";
import type { GuardianSnapshot } from "../guardian/protocol";
import { type StatusBarTone, summarizeStatusBar } from "./statusSummary";

/** 每个扩展窗口创建一个实例。 */
export class StatusController implements vscode.Disposable {
	private readonly item: vscode.StatusBarItem;
	private backend: BackendProcessSnapshot | undefined;
	private guardian: GuardianSnapshot | undefined;
	private previousText = "";
	private previousBarText = "";
	private previousTone: StatusBarTone | undefined;
	constructor() {
		this.item = vscode.window.createStatusBarItem("piHarness.status", vscode.StatusBarAlignment.Left, 100);
		this.item.name = "Pi";
		this.item.text = "Pi";
		this.item.command = "piHarness.refreshSessions";
		this.render();
		this.item.show();
	}
	updateBackend(snapshot: BackendProcessSnapshot | undefined): void { this.backend = snapshot; this.render(); }
	updateGuardian(snapshot: GuardianSnapshot | undefined): void { this.guardian = snapshot; this.render(); }
	private render(): void {
		const summary = summarizeStatusBar(this.backend, this.guardian);
		if (summary.text !== this.previousBarText) {
			this.previousBarText = summary.text;
			this.item.text = summary.text;
		}
		if (summary.tone !== this.previousTone) {
			this.previousTone = summary.tone;
			this.item.backgroundColor =
				summary.tone === "warning"
					? new vscode.ThemeColor("statusBarItem.warningBackground")
					: summary.tone === "error"
						? new vscode.ThemeColor("statusBarItem.errorBackground")
						: undefined;
		}
		const text = summary.tooltipLines.join("\n");
		if (text === this.previousText) return;
		this.previousText = text;
		const tooltip = new vscode.MarkdownString();
		for (const [index, line] of summary.tooltipLines.entries()) { if (index > 0) tooltip.appendMarkdown("\n\n"); tooltip.appendText(line); }
		this.item.tooltip = tooltip;
	}
	dispose(): void { this.item.dispose(); }
}
