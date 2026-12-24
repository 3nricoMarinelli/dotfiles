import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type Focusable,
	Input,
	Key,
	matchesKey,
	type SettingItem,
	SettingsList,
	type SettingsListTheme,
	type TUI,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import type { SandboxEngine } from "./logic.ts";
import type { ApprovalChoice, ApprovalRequest, ConfigScope, SandboxConfig } from "./types.ts";

type NoticeLevel = "info" | "warning" | "error";
type Option = readonly [label: string, choice: ApprovalChoice];

const TIMEOUT_CHOICES = ["0s (no timeout)", "10s", "30s", "60s", "120s"];

function formatTimeout(seconds: number): string {
	return seconds <= 0 ? "0s (no timeout)" : `${seconds}s`;
}

function parseTimeout(label: string): number {
	const num = Number.parseInt(label, 10);
	return Number.isFinite(num) && num >= 0 ? num : 30;
}

function summarizeList(list: string[]): string {
	if (list.length === 0) return "0 rules";
	const preview = list.slice(0, 3).join(", ");
	return list.length > 3 ? `${list.length} (${preview}, …)` : `${list.length} (${preview})`;
}

class StringListSubmenu implements Component, Focusable {
	private items: string[];
	private cursor = 0;
	private editMode: { index: number | null; input: Input } | null = null;
	private _focused = false;
	private cachedWidth?: number;
	private cachedLines?: string[];

	constructor(
		private readonly title: string,
		private readonly placeholder: string,
		initialItems: string[],
		private readonly tui: TUI,
		private readonly theme: Theme,
		private readonly onSave: (next: string[]) => void,
		private readonly onClose: (summary: string) => void,
	) {
		this.items = [...initialItems];
	}

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		if (this.editMode) this.editMode.input.focused = value;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
		this.editMode?.input.invalidate();
	}

	private startEdit(index: number | null, prefill = "") {
		const input = new Input({
			prompt: index === null ? "+ " : "✎ ",
			placeholder: this.placeholder,
			placeholderStyle: (s) => this.theme.fg("dim", s),
		});
		if (prefill) input.setValue(prefill);
		input.focused = this._focused;
		input.onSubmit = (raw) => {
			const val = raw.trim();
			if (val) {
				if (index === null) {
					if (!this.items.includes(val)) {
						this.items.push(val);
						this.cursor = this.items.length; // keep on newly added item (+1 for "+ Add new...")
					}
				} else {
					this.items[index] = val;
					this.cursor = index + 1;
				}
				this.onSave([...this.items]);
			}
			this.editMode = null;
			this.invalidate();
			this.tui.requestRender();
		};
		input.onEscape = () => {
			this.editMode = null;
			this.invalidate();
			this.tui.requestRender();
		};
		this.editMode = { index, input };
		this.invalidate();
		this.tui.requestRender();
	}

	handleInput(data: string): void {
		if (this.editMode) {
			this.editMode.input.handleInput(data);
			this.invalidate();
			this.tui.requestRender();
			return;
		}

		const totalRows = this.items.length + 1; // row 0 = "+ Add new..."
		if (matchesKey(data, Key.escape)) {
			this.onClose(summarizeList(this.items));
			return;
		}
		if (matchesKey(data, Key.up) || data === "k") {
			this.cursor = (this.cursor - 1 + totalRows) % totalRows;
		} else if (matchesKey(data, Key.down) || data === "j") {
			this.cursor = (this.cursor + 1) % totalRows;
		} else if (data === "a" || (matchesKey(data, Key.enter) && this.cursor === 0)) {
			this.startEdit(null, "");
			return;
		} else if ((data === "e" || matchesKey(data, Key.enter)) && this.cursor > 0) {
			const idx = this.cursor - 1;
			this.startEdit(idx, this.items[idx] ?? "");
			return;
		} else if ((data === "d" || matchesKey(data, Key.backspace) || matchesKey(data, Key.delete)) && this.cursor > 0) {
			const idx = this.cursor - 1;
			this.items.splice(idx, 1);
			if (this.cursor >= this.items.length + 1) {
				this.cursor = Math.max(0, this.items.length);
			}
			this.onSave([...this.items]);
		} else {
			return;
		}

		this.invalidate();
		this.tui.requestRender();
	}

	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;

		const lines: string[] = [
			truncateToWidth(this.theme.fg("accent", this.theme.bold(this.title)), width),
		];

		if (this.editMode) {
			const label = this.editMode.index === null ? "Add pattern:" : "Edit pattern:";
			lines.push(truncateToWidth(this.theme.fg("muted", label), width));
			for (const l of this.editMode.input.render(width)) {
				lines.push(l);
			}
			lines.push(truncateToWidth(this.theme.fg("dim", "Enter saves • Esc cancels"), width));
			this.cachedWidth = width;
			this.cachedLines = lines;
			return lines;
		}

		const maxRows = 12;
		const totalRows = this.items.length + 1;
		const start = Math.max(0, Math.min(this.cursor - Math.floor(maxRows / 2), Math.max(0, totalRows - maxRows)));
		const end = Math.min(totalRows, start + maxRows);

		for (let row = start; row < end; row++) {
			const selected = row === this.cursor;
			const prefix = selected ? this.theme.fg("accent", "❯ ") : "  ";
			if (row === 0) {
				const addText = selected ? this.theme.fg("accent", "+ Add new pattern…") : this.theme.fg("success", "+ Add new pattern…");
				lines.push(truncateToWidth(`${prefix}${addText}`, width));
			} else {
				const val = this.items[row - 1] ?? "";
				const text = selected ? this.theme.fg("accent", val) : val;
				lines.push(truncateToWidth(`${prefix}${text}`, width));
			}
		}

		if (totalRows > maxRows) {
			lines.push(truncateToWidth(this.theme.fg("dim", `  (${this.cursor + 1}/${totalRows})`), width));
		}
		lines.push(
			truncateToWidth(
				this.theme.fg("dim", "↑/↓ move • Enter/e edit • a add • d/Backspace delete • Esc back"),
				width,
			),
		);

		this.cachedWidth = width;
		this.cachedLines = lines;
		return lines;
	}
}

export class SandboxUI {
	private promptQueue: Promise<unknown> = Promise.resolve();

	private withPromptLock<T>(fn: () => Promise<T>): Promise<T> {
		const next = this.promptQueue.then(fn, fn);
		this.promptQueue = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	notify(ctx: ExtensionContext, message: string, level: NoticeLevel = "info") {
		if (ctx.hasUI) ctx.ui.notify(message, level);
	}

	updateStatus(ctx: ExtensionContext, engine: SandboxEngine) {
		if (!ctx.hasUI) return;
		const lockIcon = engine.hasOsSandbox ? "🔒" : "🔓";
		const netIcon = engine.status.networkAllowed ? " 🛜" : "";
		ctx.ui.setStatus("sandbox", `${lockIcon}${netIcon}`);
	}

	async approve(
		ctx: ExtensionContext,
		request: ApprovalRequest,
		timeoutSeconds: number,
	): Promise<ApprovalChoice> {
		if (!ctx.hasUI) return "deny";
		return this.withPromptLock(() => this.prompt(ctx, request, timeoutSeconds));
	}

	private async prompt(
		ctx: ExtensionContext,
		request: ApprovalRequest,
		timeoutSeconds: number,
	): Promise<ApprovalChoice> {
		const timeout =
			timeoutSeconds > 0
				? { timeout: timeoutSeconds * 1000, blockedKind: "permission" as const }
				: { blockedKind: "permission" as const };
		const source = request.nested ? " [codemode]" : "";
		let title: string;
		let options: Option[];

		if (request.kind === "codemode") {
			const flagged = new Set(request.flaggedCommands);
			const lines = request.pendingCommands.map(
				(command) => `  $ ${command}${flagged.has(command) ? " [unsafe/ask]" : ""}`,
			);
			for (const snippet of request.dynamicSnippets) lines.push(`  $ <dynamic>: ${snippet}`);
			title = `🔒 Codemode script intends to run bash:\n\n${lines.join("\n")}\n\nExecute codemode?`;
			const persistent: Option[] =
				request.dynamicSnippets.length === 0
					? [
							["🔒 Allow for session (sandboxed)", "session"],
							["🔒 Allow for directory (save)", "directory"],
						]
					: [];
			options = [["🔒 Allow once (sandboxed)", "once"], ...persistent, ["Deny", "deny"]];
		} else if (request.kind === "bash") {
			const tag = request.flagged ? " [unsafe/ask]" : "";
			title = `🔒 Sandbox command${source}${tag}:\n\n  $ ${request.command}\n\nAllow?`;
			options = [
				["🔒 Allow once (sandboxed)", "once"],
				["🔒 Allow for session (sandboxed)", "session"],
				["🔒 Allow for directory (save)", "directory"],
				["Deny", "deny"],
			];
		} else {
			title = `🔒 Sandbox write outside workspace${source}:\n\n  ${request.path}\n\nAllow?`;
			options = [
				["Allow once", "once"],
				["Allow for directory (save)", "directory"],
				["Deny", "deny"],
			];
		}

		const selected = await ctx.ui.select(
			title,
			options.map(([label]) => label),
			timeout,
		);
		return options.find(([label]) => label === selected)?.[1] ?? "deny";
	}

	private async openConfigUI(
		ctx: ExtensionContext,
		engine: SandboxEngine,
		initialScope: ConfigScope,
	): Promise<void> {
		const cwd = ctx.cwd || engine.cwd;
		const globalPath = engine.getScopeTargetPath("global", cwd);
		const dirPath = engine.getScopeTargetPath("directory", cwd);
		const sameTarget = globalPath === dirPath;
		let scope: ConfigScope = sameTarget ? "global" : initialScope;

		await ctx.ui.custom<void>((tui, theme, _kb, done) => {
			let scopeCfg: SandboxConfig = engine.getScopeConfig(scope, cwd);
			let settingsList!: SettingsList;
			let focused = false;

			const scopeLabel = (s: ConfigScope) =>
				s === "global" ? `global (${globalPath})` : `directory (${dirPath})`;

			const savePatch = (patch: Partial<SandboxConfig>) => {
				engine.updateScopePatch(scope, cwd, patch);
				scopeCfg = engine.getScopeConfig(scope, cwd);
				this.updateStatus(ctx, engine);
			};

			const syncValues = () => {
				scopeCfg = engine.getScopeConfig(scope, cwd);
				settingsList.updateValue("network", scopeCfg.network.allow ? "🛜 allowed" : "blocked");
				settingsList.updateValue("userShell", scopeCfg.sandboxUserShell ? "🔒 sandboxed" : "🔓 unsandboxed");
				settingsList.updateValue("timeout", formatTimeout(scopeCfg.promptTimeoutSeconds));
				settingsList.updateValue("denyRead", summarizeList(scopeCfg.filesystem.denyRead));
				settingsList.updateValue("allowWrite", summarizeList(scopeCfg.filesystem.allowWrite));
				settingsList.updateValue("denyWrite", summarizeList(scopeCfg.filesystem.denyWrite));
				settingsList.updateValue("askCommands", summarizeList(scopeCfg.askCommands));
				settingsList.updateValue("denyCommands", summarizeList(scopeCfg.denyCommands));
				settingsList.updateValue("allowCommands", summarizeList(scopeCfg.allowCommands ?? []));
			};

			const makeListItem = (
				id: string,
				label: string,
				description: string,
				placeholder: string,
				getList: () => string[],
				onListChange: (next: string[]) => Partial<SandboxConfig>,
			): SettingItem => ({
				id,
				label,
				description,
				currentValue: summarizeList(getList()),
				submenu: (_current, closeSubmenu) => {
					const sub = new StringListSubmenu(
						`${label} — saving to ${scope === "global" ? "Global sandbox.json" : "Directory .pi/sandbox.json"}`,
						placeholder,
						getList(),
						tui,
						theme,
						(next) => savePatch(onListChange(next)),
						(summary) => closeSubmenu(summary),
					);
					sub.focused = focused;
					return sub;
				},
			});

			const items: SettingItem[] = [
				...(sameTarget
					? []
					: [
							{
								id: "scope",
								label: "Save target",
								description: "Switch between permanent global agent config (~/.pi/agent/sandbox.json) and current directory (.pi/sandbox.json)",
								currentValue: scopeLabel(scope),
								values: [scopeLabel("global"), scopeLabel("directory")],
							} satisfies SettingItem,
						]),
				{
					id: "network",
					label: "Network access",
					description:
						"blocked = commands 100% offline & Pi isolated strictly to active model endpoint; allowed = outbound enabled",
					currentValue: scopeCfg.network.allow ? "🛜 allowed" : "blocked",
					values: ["blocked", "🛜 allowed"],
				},
				{
					id: "userShell",
					label: "User ! commands",
					description: "Run interactive `!` shell commands inside OS sandbox (default) or unsandboxed",
					currentValue: scopeCfg.sandboxUserShell ? "🔒 sandboxed" : "🔓 unsandboxed",
					values: ["🔒 sandboxed", "🔓 unsandboxed"],
				},
				{
					id: "timeout",
					label: "Prompt timeout",
					description: "Auto-deny permission prompts after timeout",
					currentValue: formatTimeout(scopeCfg.promptTimeoutSeconds),
					values: TIMEOUT_CHOICES,
				},
				makeListItem(
					"allowWrite",
					"Allow write paths",
					"Writable directories/paths (e.g. ., /tmp, ~/Downloads)",
					"e.g. ./build or ~/Downloads",
					() => scopeCfg.filesystem.allowWrite,
					(allowWrite) => ({ filesystem: { ...scopeCfg.filesystem, allowWrite } }),
				),
				makeListItem(
					"denyRead",
					"Deny read paths",
					"Protected secrets/files hidden from tools and shell (e.g. ~/.ssh, .env*, *.pem)",
					"e.g. ~/.ssh or *.secret",
					() => scopeCfg.filesystem.denyRead,
					(denyRead) => ({ filesystem: { ...scopeCfg.filesystem, denyRead } }),
				),
				makeListItem(
					"denyWrite",
					"Deny write paths",
					"Read-only paths even inside writable folders (e.g. .env*, .git/hooks)",
					"e.g. .git/hooks or *.lock",
					() => scopeCfg.filesystem.denyWrite,
					(denyWrite) => ({ filesystem: { ...scopeCfg.filesystem, denyWrite } }),
				),
				makeListItem(
					"askCommands",
					"Ask commands",
					"Human-readable command patterns that ask permission (use * wildcard, e.g. sudo *, curl *, git push * --force*)",
					"e.g. docker * or git push * --force*",
					() => scopeCfg.askCommands,
					(askCommands) => ({ askCommands }),
				),
				makeListItem(
					"denyCommands",
					"Deny commands",
					"Human-readable command patterns that are always blocked (e.g. rm -rf /, rm -rf ~)",
					"e.g. rm -rf / or mkfs*",
					() => scopeCfg.denyCommands,
					(denyCommands) => ({ denyCommands }),
				),
				makeListItem(
					"allowCommands",
					"Saved allowed commands",
					"Exact commands previously approved and saved",
					"e.g. curl -s http://127.0.0.1:8080/health",
					() => scopeCfg.allowCommands ?? [],
					(allowCommands) => ({ allowCommands }),
				),
			];

			const listTheme: SettingsListTheme = {
				label: (text, selected) => (selected ? theme.fg("accent", theme.bold(text)) : text),
				value: (text, selected) => (selected ? theme.fg("accent", text) : theme.fg("muted", text)),
				description: (text) => theme.fg("dim", text),
				cursor: theme.fg("accent", "❯ "),
				hint: (text) => theme.fg("dim", text),
			};

			settingsList = new SettingsList(
				items,
				Math.min(items.length + 2, 14),
				listTheme,
				(id, newValue) => {
					if (id === "scope") {
						scope = newValue.startsWith("global") ? "global" : "directory";
						syncValues();
						tui.requestRender();
						return;
					}
					if (id === "network") savePatch({ network: { allow: newValue.includes("allowed") } });
					else if (id === "userShell") savePatch({ sandboxUserShell: !newValue.includes("unsandboxed") });
					else if (id === "timeout") savePatch({ promptTimeoutSeconds: parseTimeout(newValue) });
				},
				() => done(undefined),
			);

			const component: Component & Focusable = {
				get focused() {
					return focused;
				},
				set focused(value: boolean) {
					focused = value;
				},
				get capturesViewportInput() {
					return settingsList.capturesViewportInput;
				},
				render(width: number): string[] {
					const status = engine.status;
					const osInfo =
						status.backend.kind === "none"
							? `policy-only (${status.backend.reason})`
							: `${status.backend.kind} (${status.backend.bin})`;
					const targetPath = engine.getScopeTargetPath(scope, cwd);
					const lockIcon = engine.hasOsSandbox ? "🔒" : "🔓";
					const netBadge = status.networkAllowed ? " 🛜" : "";
					const header = [
						truncateToWidth(
							`${lockIcon}${netBadge} ${theme.fg("accent", theme.bold("Sandbox Configuration"))} ${theme.fg("muted", `[${osInfo}]`)}`,
							width,
						),
						truncateToWidth(
							theme.fg(
								"dim",
								`Network: ${status.networkSummary}`,
							),
							width,
						),
						truncateToWidth(
							theme.fg(
								"dim",
								`Editing ${scope === "global" ? "GLOBAL permanent" : "DIRECTORY"} config: ${targetPath}`,
							),
							width,
						),
						"",
					];
					return [...header, ...settingsList.render(width)];
				},
				invalidate() {
					settingsList.invalidate();
				},
				handleInput(data: string) {
					settingsList.handleInput(data);
					tui.requestRender();
				},
			};

			return component;
		});
	}

	async command(args: string, ctx: ExtensionContext, engine: SandboxEngine): Promise<void> {
		const command = args.trim().toLowerCase();
		const cwd = ctx.cwd || engine.cwd;

		if (!command || command === "global" || command === "dir" || command === "directory") {
			if (ctx.mode === "tui") {
				const initialScope: ConfigScope = command === "dir" || command === "directory" ? "directory" : "global";
				await this.openConfigUI(ctx, engine, initialScope);
				return;
			}
			// Non-TUI fallback: print status
		}

		if (!command || command === "status") {
			const status = engine.status;
			const backend =
				status.backend.kind === "none"
					? `unavailable (${status.backend.reason})`
					: `${status.backend.kind} (${status.backend.bin})`;
			const lockIcon = engine.hasOsSandbox ? "🔒" : "🔓";
			const netIcon = status.networkAllowed ? " 🛜" : "";
			this.notify(
				ctx,
				[
					`${lockIcon}${netIcon} sandbox (${process.platform}): ${backend}`,
					`network: ${status.networkAllowed ? "🛜 allowed" : "blocked"} (${status.networkSummary})`,
					`user ! shell: ${status.userShellSandboxed ? "🔒 sandboxed" : "🔓 unsandboxed"}`,
					`config: ${status.sources.join(" -> ")}`,
				].join("\n"),
			);
			return;
		}

		const isGlobalFlag = command.endsWith(" --global") || command.startsWith("global ");
		const scope: ConfigScope = isGlobalFlag ? "global" : "directory";
		const norm = command.replace(/\s+--global$/, "").replace(/^global\s+/, "").trim();

		if (norm === "net on" || norm === "net off") {
			const allowed = norm === "net on";
			const saved = engine.setNetwork(allowed, cwd, scope);
			this.updateStatus(ctx, engine);
			this.notify(
				ctx,
				`Sandbox network ${allowed ? "allowed" : "blocked"} (saved to ${saved})`,
				allowed ? "warning" : "info",
			);
			return;
		}
		this.notify(ctx, "Usage: /sandbox [global|dir|status|net on|net off]");
	}
}
