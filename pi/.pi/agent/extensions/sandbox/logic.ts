import { existsSync, lstatSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createLocalBashOperations } from "@earendil-works/pi-coding-agent";
import { detectOsBackend, wrapCommandWithSandbox } from "./backend.ts";
import { extractCodemodeBashCalls } from "./codemode.ts";
import {
	compileRegexes,
	getGlobalConfigPath,
	getLocalConfigPath,
	loadConfig,
	loadScopeConfig,
	matchesPattern,
	readJsonObject,
	resolveCanonical,
	saveConfigPatch,
	saveDirectoryPatch,
} from "./config.ts";
import type {
	ApprovalChoice,
	ApprovalRequest,
	ConfigScope,
	OsBackend,
	PolicyDecision,
	SandboxConfig,
	SandboxStatus,
	ToolCallLike,
} from "./types.ts";

const NETWORK_CMD_RE =
	/\b(curl|wget|nc|ncat|ssh|scp|rsync|ftp|sftp|git\s+(clone|fetch|pull|push)|npm\s+install|pip\s+install|brew\s+install)\b/i;

interface BashExecOptions {
	onData: (data: Buffer) => void;
	signal?: AbortSignal;
	timeout?: number;
	env?: NodeJS.ProcessEnv;
}

const allow: PolicyDecision = { type: "allow" };
const block = (reason: string, notice?: string): PolicyDecision => ({ type: "block", reason, notice });

export class SandboxEngine {
	readonly backend: OsBackend = detectOsBackend();
	private activeCwd: string;
	private config: SandboxConfig;
	private configSources: string[];
	private initialError?: string;
	private denyRes: RegExp[];
	private askRes: RegExp[];
	private readonly allowedSessionCommands: Set<string>;
	private readonly allowNetworkOnce = new Set<string>();
	private readonly preapprovedCodemodeBash = new Map<string, Map<string, boolean>>();
	private readonly localBashOps = createLocalBashOperations();

	constructor(cwd: string) {
		this.activeCwd = cwd;
		const loaded = loadConfig(cwd);
		this.config = loaded.config;
		this.configSources = loaded.sources;
		this.initialError = loaded.error;
		this.denyRes = compileRegexes(this.config.denyCommands);
		this.askRes = compileRegexes(this.config.askCommands);
		this.allowedSessionCommands = new Set(this.config.allowCommands ?? []);
	}

	get cwd(): string {
		return this.activeCwd;
	}

	get hasOsSandbox(): boolean {
		return this.backend.kind !== "none";
	}

	get promptTimeoutSeconds(): number {
		return this.config.promptTimeoutSeconds;
	}

	get canSandboxUserShell(): boolean {
		return this.config.sandboxUserShell && this.hasOsSandbox;
	}

	get status(): SandboxStatus {
		return {
			networkAllowed: this.config.network.allow,
			backend: this.backend,
			userShellSandboxed: this.canSandboxUserShell,
			sources: [...this.configSources],
		};
	}

	sessionStart(cwd?: string): string | undefined {
		if (cwd && resolveCanonical(cwd, cwd) !== resolveCanonical(this.activeCwd, this.activeCwd)) {
			this.activeCwd = cwd;
			const loaded = loadConfig(cwd);
			this.allowedSessionCommands.clear();
			this.applyConfig(loaded.config);
			this.configSources = loaded.sources;
			this.initialError = loaded.error;
		}
		const error = this.initialError;
		this.initialError = undefined;
		return error;
	}

	private applyConfig(next: SandboxConfig) {
		this.config = next;
		this.denyRes = compileRegexes(next.denyCommands);
		this.askRes = compileRegexes(next.askCommands);
		for (const command of next.allowCommands ?? []) this.allowedSessionCommands.add(command);
	}

	private recordSource(savedPath: string) {
		if (!this.configSources.includes(savedPath)) this.configSources.push(savedPath);
	}

	getScopeConfig(scope: ConfigScope, cwd: string): SandboxConfig {
		return loadScopeConfig(scope, cwd);
	}

	getScopeTargetPath(scope: ConfigScope, cwd: string): string {
		return scope === "global" ? getGlobalConfigPath() : getLocalConfigPath(cwd);
	}

	updateScopePatch(scope: ConfigScope, cwd: string, patch: Partial<SandboxConfig>): string {
		const saved = saveConfigPatch(scope, cwd, patch);
		const reloaded = loadConfig(cwd);
		this.allowedSessionCommands.clear();
		this.applyConfig(reloaded.config);
		this.configSources = reloaded.sources;
		this.recordSource(saved);
		return saved;
	}

	setNetwork(allowed: boolean, cwd: string, scope: ConfigScope = "directory"): string {
		return this.updateScopePatch(scope, cwd, { network: { allow: allowed } });
	}

	private persistAllowedCommands(cwd: string, commands: string[]) {
		const next = new Set(this.config.allowCommands ?? []);
		for (const command of commands) {
			next.add(command);
			this.allowedSessionCommands.add(command);
		}
		this.config.allowCommands = [...next];
		this.recordSource(saveDirectoryPatch(cwd, { allowCommands: this.config.allowCommands }));
	}

	createBashOperations(getToolCallId: () => string | undefined = () => undefined) {
		return {
			exec: (command: string, cwd: string, options: BashExecOptions) => {
				const toolCallId = getToolCallId();
				const netOnce = toolCallId !== undefined && this.allowNetworkOnce.has(toolCallId);
				if (!this.hasOsSandbox) {
					return this.localBashOps.exec(command, cwd, options);
				}
				const wrapped = wrapCommandWithSandbox(
					this.backend,
					command,
					cwd,
					this.config,
					this.config.network.allow || netOnce,
				);
				return this.localBashOps.exec(wrapped, cwd, options);
			},
		};
	}

	authorizeTool(event: ToolCallLike, cwd: string): PolicyDecision {
		const nested = Boolean(event.parentToolCallId);
		const input = event.input as Record<string, unknown>;

		if (event.toolName === "codemode") {
			const code = typeof input.code === "string" ? input.code : "";
			if (!code) return allow;
			const { literalCommands, dynamicSnippets } = extractCodemodeBashCalls(code);
			if (literalCommands.length === 0 && dynamicSnippets.length === 0) return allow;

			for (const command of literalCommands) {
				if (this.denyRes.some((re) => re.test(command))) {
					return block(
						`Blocked codemode: forbidden bash command "${command}"`,
						`Blocked codemode script (forbidden command): ${command}`,
					);
				}
			}

			const pendingCommands = literalCommands.filter((command) => !this.allowedSessionCommands.has(command));
			if (pendingCommands.length === 0 && dynamicSnippets.length === 0) {
				this.preapprovedCodemodeBash.set(
					event.toolCallId,
					new Map(literalCommands.map((command) => [command, false])),
				);
				return allow;
			}

			const looksNetwork =
				!this.config.network.allow &&
				(pendingCommands.some((command) => NETWORK_CMD_RE.test(command)) ||
					dynamicSnippets.some((snippet) => NETWORK_CMD_RE.test(snippet)));
			return {
				type: "ask",
				noUiReason: "Blocked codemode script containing bash commands (no UI for pre-execution approval)",
				request: {
					kind: "codemode",
					toolCallId: event.toolCallId,
					commands: literalCommands,
					pendingCommands,
					dynamicSnippets,
					flaggedCommands: pendingCommands.filter((command) => this.askRes.some((re) => re.test(command))),
					looksNetwork,
					nested,
				},
			};
		}

		if (event.toolName === "bash") {
			const command = typeof input.command === "string" ? input.command : "";
			if (this.denyRes.some((re) => re.test(command))) {
				return block(
					`Blocked by sandbox denyCommands rule: ${command}`,
					`Blocked forbidden command${nested ? " [codemode]" : ""}: ${command}`,
				);
			}
			if (event.parentToolCallId) {
				const preapproved = this.preapprovedCodemodeBash.get(event.parentToolCallId);
				if (preapproved?.has(command)) {
					if (preapproved.get(command)) this.allowNetworkOnce.add(event.toolCallId);
					return allow;
				}
			}
			const needsAsk = nested || this.askRes.some((re) => re.test(command));
			if (!needsAsk || this.allowedSessionCommands.has(command)) return allow;
			return {
				type: "ask",
				noUiReason: "Blocked by sandbox (command requires approval, no UI)",
				request: {
					kind: "bash",
					toolCallId: event.toolCallId,
					command,
					looksNetwork: !this.config.network.allow && NETWORK_CMD_RE.test(command),
					nested,
				},
			};
		}

		if (["read", "ls", "grep", "find"].includes(event.toolName)) {
			const rawPath = typeof input.path === "string" && input.path ? input.path : ".";
			const canonical = resolveCanonical(rawPath, cwd);
			if (this.config.filesystem.denyRead.some((pattern) => matchesPattern(canonical, pattern, cwd))) {
				return block(
					`Path "${rawPath}" is blocked by sandbox denyRead`,
					`Blocked read${nested ? " [codemode]" : ""} of protected path: ${rawPath}`,
				);
			}
			return allow;
		}

		if (event.toolName === "write" || event.toolName === "edit") {
			const rawPath = typeof input.path === "string" ? input.path : "";
			if (!rawPath) return allow;
			const canonical = resolveCanonical(rawPath, cwd);
			if (this.config.filesystem.denyWrite.some((pattern) => matchesPattern(canonical, pattern, cwd))) {
				return block(
					`Path "${rawPath}" is protected by sandbox denyWrite`,
					`Blocked write${nested ? " [codemode]" : ""} to protected path: ${rawPath}`,
				);
			}
			const inAllowedWrite = this.config.filesystem.allowWrite.some((pattern) =>
				matchesPattern(canonical, pattern, cwd),
			);
			if (inAllowedWrite) return allow;
			return {
				type: "ask",
				noUiReason: `Path "${rawPath}" is outside sandbox allowWrite (no UI)`,
				request: {
					kind: "write",
					toolCallId: event.toolCallId,
					path: rawPath,
					canonicalPath: canonical,
					nested,
				},
			};
		}
		return allow;
	}

	finishTool(toolCallId: string) {
		this.allowNetworkOnce.delete(toolCallId);
		this.preapprovedCodemodeBash.delete(toolCallId);
	}

	finishBash(toolCallId: string) {
		this.allowNetworkOnce.delete(toolCallId);
	}

	resolveApproval(request: ApprovalRequest, choice: ApprovalChoice, cwd: string): PolicyDecision {
		if (choice === "deny") {
			const reason =
				request.kind === "codemode"
					? "Codemode execution denied by user"
					: request.kind === "bash"
						? "Blocked by sandbox (denied or timed out)"
						: `Write to "${request.path}" denied by sandbox`;
			return block(reason);
		}

		if (request.kind === "codemode") {
			const grantNetwork = choice === "network";
			const approved = new Map<string, boolean>();
			for (const command of request.commands) {
				approved.set(command, grantNetwork && NETWORK_CMD_RE.test(command));
				if (choice === "session") this.allowedSessionCommands.add(command);
			}
			if (choice === "directory") this.persistAllowedCommands(cwd, request.commands);
			this.preapprovedCodemodeBash.set(request.toolCallId, approved);
			return allow;
		}

		if (request.kind === "bash") {
			if (choice === "network") this.allowNetworkOnce.add(request.toolCallId);
			else if (choice === "session") this.allowedSessionCommands.add(request.command);
			else if (choice === "directory") this.persistAllowedCommands(cwd, [request.command]);
			return allow;
		}

		if (choice === "directory") {
			const dir =
				existsSync(request.canonicalPath) && lstatSync(request.canonicalPath).isDirectory()
					? request.canonicalPath
					: dirname(request.canonicalPath);
			if (!this.config.filesystem.allowWrite.includes(dir)) this.config.filesystem.allowWrite.push(dir);
			const local = readJsonObject(getLocalConfigPath(cwd));
			const saved = saveDirectoryPatch(cwd, {
				filesystem: {
					...local.filesystem,
					allowWrite: this.config.filesystem.allowWrite,
				} as SandboxConfig["filesystem"],
			});
			this.recordSource(saved);
		}
		return allow;
	}
}
