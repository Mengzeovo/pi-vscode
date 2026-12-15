import type { RpcExtensionUIRequest, RpcExtensionUIResponse } from "@earendil-works/pi-coding-agent";
import * as vscode from "vscode";
import { stripVTControlCharacters } from "node:util";

type DialogRequest = Extract<RpcExtensionUIRequest, { method: "select" | "confirm" | "input" | "editor" }>;

export interface ExtensionUiHost {
	/** 正在处理的 participant 请求的响应流和取消信号；没有时为 undefined */
	readonly participantStream: () => { readonly stream: vscode.ChatResponseStream; readonly token: vscode.CancellationToken } | undefined;
	readonly respond: (response: RpcExtensionUIResponse) => Promise<void>;
	readonly setTitle: (title: string) => void;
	readonly sessionLabel: () => string;
	readonly logDiagnostic?: (message: string) => void;
	readonly onPendingChanged?: () => void;
}

const YES = "是";
const NO = "否";

function titledMessage(title: string, message: string): vscode.MarkdownString {
	return new vscode.MarkdownString().appendText(title).appendMarkdown("\n\n").appendText(message);
}

function cancelled(id: string): RpcExtensionUIResponse {
	return { type: "extension_ui_response", id, cancelled: true };
}

/** 关闭 editor 对话框使用的无标题文档，不询问是否保存；用户已经关闭时不处理 */
async function closeWithoutSaving(document: vscode.TextDocument): Promise<void> {
	if (document.isClosed) {
		return;
	}
	await vscode.window.showTextDocument(document);
	await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
}

/** 把 Pi 扩展的界面请求转换为 VS Code 的聊天内提问、QuickPick、InputBox、通知和状态栏 */
export class ExtensionUiBridge implements vscode.Disposable {
	private readonly pending = new Map<string, vscode.CancellationTokenSource>();

	constructor(private readonly host: ExtensionUiHost) {}

	get hasPending(): boolean {
		return this.pending.size > 0;
	}

	handle(request: RpcExtensionUIRequest): void {
		switch (request.method) {
			case "select":
			case "confirm":
			case "input":
			case "editor":
				void this.handleDialog(request);
				return;
			case "notify": {
				const show =
					request.notifyType === "error"
						? vscode.window.showErrorMessage
						: request.notifyType === "warning"
							? vscode.window.showWarningMessage
							: vscode.window.showInformationMessage;
				void show(`Pi：${request.message}`);
				return;
			}
			case "setStatus":
				this.host.logDiagnostic?.(`${request.statusKey}：${stripVTControlCharacters(request.statusText ?? "")}`);
				return;
			case "setWidget":
				this.host.logDiagnostic?.(`${request.widgetKey}：${stripVTControlCharacters(request.widgetLines?.join("\n") ?? "")}`);
				return;
			case "setTitle":
				this.host.setTitle(request.title);
				return;
			case "set_editor_text":
				void this.offerEditorText(request.text);
				return;
		}
	}

	/** 请求被取消时，尚未回答的对话框回复 cancelled */
	cancelPending(notify = true): void {
		const hadPending = this.pending.size > 0;
		for (const [id, source] of this.pending) {
			source.cancel();
			if (notify) void this.host.respond(cancelled(id));
		}
		this.pending.clear();
		if (hadPending) {
			this.host.onPendingChanged?.();
		}
	}

	dispose(): void {
		this.cancelPending(false);
	}

	private async offerEditorText(text: string): Promise<void> {
		const action = await vscode.window.showInformationMessage(`Pi 请求把文字填入输入框：${text.slice(0, 120)}`, "填入输入框");
		if (action === "填入输入框") {
			await vscode.commands.executeCommand("workbench.action.chat.open", { query: text, isPartialQuery: true });
		}
	}

	private async handleDialog(request: DialogRequest): Promise<void> {
		const source = new vscode.CancellationTokenSource();
		this.pending.set(request.id, source);
		this.host.onPendingChanged?.();
		const timeout = "timeout" in request && request.timeout !== undefined ? setTimeout(() => source.cancel(), request.timeout) : undefined;
		try {
			const participant = this.host.participantStream();
			const timed = "timeout" in request && request.timeout !== undefined;
			// editor 需要多行编辑，聊天内的文本题只有单行输入框，始终在编辑器中处理
			const response =
				participant !== undefined && !timed && request.method !== "editor"
					? await this.askInChat(request, participant.stream)
					: await this.askWithQuickInput(request, source.token);
			if (this.pending.delete(request.id)) {
				this.host.onPendingChanged?.();
				await this.host.respond(response);
			}
		} finally {
			if (this.pending.delete(request.id)) {
				this.host.onPendingChanged?.();
			}
			if (timeout !== undefined) {
				clearTimeout(timeout);
			}
			source.dispose();
		}
	}

	private async askInChat(request: Exclude<DialogRequest, { method: "editor" }>, stream: vscode.ChatResponseStream): Promise<RpcExtensionUIResponse> {
		const id = "answer";
		let question: vscode.ChatQuestion;
		switch (request.method) {
			case "select":
				question = new vscode.ChatQuestion(id, vscode.ChatQuestionType.SingleSelect, request.title, {
					options: request.options.map((option, index) => ({ id: String(index), label: option, value: option })),
					allowFreeformInput: false,
				});
				break;
			case "confirm":
				// 聊天内提问在有 message 时只显示 message，标题和说明一起放入 message
				question = new vscode.ChatQuestion(id, vscode.ChatQuestionType.SingleSelect, request.title, {
					message: titledMessage(request.title, request.message),
					options: [
						{ id: "yes", label: YES, value: YES },
						{ id: "no", label: NO, value: NO },
					],
					allowFreeformInput: false,
				});
				break;
			case "input":
				question = new vscode.ChatQuestion(id, vscode.ChatQuestionType.Text, request.title, {
					message: request.placeholder !== undefined ? titledMessage(request.title, request.placeholder) : undefined,
				});
				break;
		}
		const answers = await stream.questionCarousel([question], true);
		const answer = answers?.[id];
		if (answer === undefined || answer === null) {
			return cancelled(request.id);
		}
		if (request.method === "confirm") {
			const selected = (answer as { selectedValue?: unknown }).selectedValue;
			return { type: "extension_ui_response", id: request.id, confirmed: selected === YES };
		}
		if (typeof answer === "string") {
			return { type: "extension_ui_response", id: request.id, value: answer };
		}
		const single = answer as { selectedValue?: unknown; freeformValue?: unknown };
		const value = typeof single.freeformValue === "string" && single.freeformValue.length > 0 ? single.freeformValue : single.selectedValue;
		return typeof value === "string" ? { type: "extension_ui_response", id: request.id, value } : cancelled(request.id);
	}

	private async askWithQuickInput(request: DialogRequest, token: vscode.CancellationToken): Promise<RpcExtensionUIResponse> {
		switch (request.method) {
			case "select": {
				const value = await vscode.window.showQuickPick(request.options, { title: `Pi：${request.title}`, ignoreFocusOut: true }, token);
				return value === undefined ? cancelled(request.id) : { type: "extension_ui_response", id: request.id, value };
			}
			case "confirm": {
				const value = await vscode.window.showQuickPick([YES, NO], { title: `Pi：${request.title}`, placeHolder: request.message, ignoreFocusOut: true }, token);
				return value === undefined ? cancelled(request.id) : { type: "extension_ui_response", id: request.id, confirmed: value === YES };
			}
			case "input": {
				const value = await vscode.window.showInputBox({ title: `Pi：${request.title}`, placeHolder: request.placeholder, ignoreFocusOut: true }, token);
				return value === undefined ? cancelled(request.id) : { type: "extension_ui_response", id: request.id, value };
			}
			case "editor": {
				const document = await vscode.workspace.openTextDocument({ content: request.prefill ?? "" });
				await vscode.window.showTextDocument(document);
				const action = await vscode.window.showInformationMessage(`Pi：${request.title}。在打开的编辑器中修改后点击“完成”。`, "完成", "取消");
				const text = document.getText();
				await closeWithoutSaving(document);
				return action === "完成" ? { type: "extension_ui_response", id: request.id, value: text } : cancelled(request.id);
			}
		}
	}
}
