export interface SandboxConfig {
	sandboxUserShell: boolean;
	promptTimeoutSeconds: number;
	network: { allow: boolean };
	filesystem: {
		denyRead: string[];
		allowWrite: string[];
		denyWrite: string[];
	};
	denyCommands: string[];
	askCommands: string[];
	allowCommands?: string[];
}

export type OsBackend =
	| { kind: "seatbelt"; bin: string }
	| { kind: "bwrap"; bin: string }
	| { kind: "none"; reason: string };

export type ApprovalChoice = "once" | "network" | "session" | "directory" | "deny";

export type ApprovalRequest =
	| {
			kind: "codemode";
			toolCallId: string;
			commands: string[];
			pendingCommands: string[];
			dynamicSnippets: string[];
			flaggedCommands: string[];
			looksNetwork: boolean;
			nested: boolean;
	  }
	| {
			kind: "bash";
			toolCallId: string;
			command: string;
			looksNetwork: boolean;
			nested: boolean;
	  }
	| {
			kind: "write";
			toolCallId: string;
			path: string;
			canonicalPath: string;
			nested: boolean;
	  };

export interface ToolCallLike {
	toolName: string;
	toolCallId: string;
	parentToolCallId?: string;
	input: unknown;
}

export type PolicyDecision =
	| { type: "allow" }
	| { type: "block"; reason: string; notice?: string }
	| { type: "ask"; request: ApprovalRequest; noUiReason: string };

export type ConfigScope = "global" | "directory";

export interface SandboxStatus {
	networkAllowed: boolean;
	backend: OsBackend;
	userShellSandboxed: boolean;
	sources: string[];
}
