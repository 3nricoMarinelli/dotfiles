/**
 * Cross-platform OS-level sandbox extension entry point for Pi.
 *
 * - Zero extra tools and zero system-prompt additions (0 token context bloat).
 * - Wraps `bash` (direct + nested inside `codemode`) and user `!` commands in
 *   macOS Seatbelt (`sandbox-exec`) or Linux Bubblewrap (`bwrap`).
 * - Preflights `codemode` scripts to prompt for intended bash commands upfront.
 */

import { createBashToolDefinition, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SandboxEngine } from "./logic.ts";
import { SandboxUI } from "./ui.ts";

export default function sandboxExtension(pi: ExtensionAPI) {
	const engine = new SandboxEngine(process.cwd());
	const ui = new SandboxUI();
	let warnedNoOsSandbox = false;
	let currentToolCallId: string | undefined;

	const defaultBashOps = engine.createBashOperations(() => currentToolCallId);
	const bashDef = createBashToolDefinition(process.cwd(), { operations: defaultBashOps });

	pi.registerTool({
		...bashDef,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const perCallOps = engine.createBashOperations(() => toolCallId);
			const perCallBash = createBashToolDefinition(ctx?.cwd || engine.cwd, { operations: perCallOps });
			currentToolCallId = toolCallId;
			try {
				return await perCallBash.execute(toolCallId, params, signal, onUpdate, ctx);
			} finally {
				currentToolCallId = undefined;
				engine.finishBash(toolCallId);
			}
		},
	});

	pi.on("session_start", (_event, ctx) => {
		const configError = engine.sessionStart(ctx.cwd);
		ui.updateStatus(ctx, engine);
		if (configError) {
			ui.notify(ctx, configError, "warning");
		}
		if (engine.backend.kind === "none" && !warnedNoOsSandbox) {
			warnedNoOsSandbox = true;
			ui.notify(ctx, `OS sandbox unavailable (${engine.backend.reason}); enforcing tool_call checks only`, "warning");
		}
	});

	pi.on("tool_execution_end", (event) => {
		engine.finishTool(event.toolCallId);
	});

	pi.on("user_bash", () => {
		if (!engine.canSandboxUserShell) return undefined;
		return { operations: engine.createBashOperations() };
	});

	pi.on("tool_call", async (event, ctx) => {
		const cwd = ctx.cwd || engine.cwd;
		const decision = engine.authorizeTool(event, cwd);

		if (decision.type === "allow") return undefined;
		if (decision.type === "block") {
			if (decision.notice) ui.notify(ctx, decision.notice, "warning");
			return { block: true, reason: decision.reason };
		}

		if (!ctx.hasUI) {
			return { block: true, reason: decision.noUiReason };
		}

		const choice = await ui.approve(ctx, decision.request, engine.promptTimeoutSeconds);
		const resolved = engine.resolveApproval(decision.request, choice, cwd);
		if (resolved.type === "block") {
			if (resolved.notice) ui.notify(ctx, resolved.notice, "warning");
			return { block: true, reason: resolved.reason };
		}
		return undefined;
	});

	pi.registerCommand("sandbox", {
		description: "Open interactive sandbox config UI (or: global | dir | status | net on | net off)",
		handler: async (args, ctx) => {
			await ui.command(args, ctx, engine);
		},
	});
}
