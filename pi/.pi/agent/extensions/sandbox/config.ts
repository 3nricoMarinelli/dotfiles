import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { ConfigScope, SandboxConfig } from "./types.ts";

export const DEFAULT_CONFIG: SandboxConfig = {
	sandboxUserShell: true,
	promptTimeoutSeconds: 30,
	network: { allow: false },
	filesystem: {
		denyRead: ["~/.ssh", "~/.aws", "~/.gnupg", "~/.pi/agent/auth.json", ".env", ".env.*", "*.pem", "*.key"],
		allowWrite: [".", "/tmp", "/private/tmp"],
		denyWrite: [
			".env",
			".env.*",
			"*.pem",
			"*.key",
			".git/hooks",
			".pi/sandbox.json",
			"~/.pi/agent/sandbox.json",
			"~/.pi/agent/extensions",
		],
	},
	denyCommands: [":(){ :|:& };:", "rm -rf /", "rm -rf ~", "rm -rf /Users", "rm -rf /Users/"],
	askCommands: [
		"rm -rf *",
		"rm -fr *",
		"rm -r -f *",
		"rm --recursive *",
		"sudo *",
		"doas *",
		"su *",
		"chmod * 777 *",
		"chown * 777 *",
		"chmod * a+rwx *",
		"mkfs*",
		"fdisk *",
		"diskutil erase*",
		"dd if=*",
		"shutdown*",
		"reboot*",
		"halt*",
		"git push * --force*",
		"git push -f*",
		"git reset --hard*",
		"git clean -*f*",
		"curl *",
		"wget *",
		"nc *",
		"ncat *",
		"ssh *",
		"scp *",
		"rsync *",
		"ftp *",
		"sftp *",
	],
};

export function expandHome(p: string): string {
	if (p === "~") return homedir();
	if (p.startsWith("~/")) return join(homedir(), p.slice(2));
	return p;
}

export function getAgentDir(): string {
	const envDir = process.env.PI_CODING_AGENT_DIR;
	if (envDir) return expandHome(envDir);
	return join(homedir(), ".pi", "agent");
}

export function getGlobalConfigPath(): string {
	return join(getAgentDir(), "sandbox.json");
}

export function getLocalConfigPath(cwd: string): string {
	const canonCwd = resolveCanonical(cwd, cwd);
	const canonAgentDir = resolveCanonical(getAgentDir(), canonCwd);
	if (canonCwd === canonAgentDir) return join(canonAgentDir, "sandbox.json");
	if (basename(canonCwd) === ".pi") return join(canonCwd, "sandbox.json");
	return join(canonCwd, ".pi", "sandbox.json");
}

export function resolveCanonical(targetPath: string, cwd: string): string {
	const expanded = expandHome(targetPath);
	const abs = isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
	let current = abs;
	const tail: string[] = [];
	while (!existsSync(current)) {
		const parent = dirname(current);
		if (parent === current) break;
		tail.unshift(basename(current));
		current = parent;
	}
	let base = current;
	try {
		if (existsSync(current)) base = realpathSync(current);
	} catch {
		base = current;
	}
	return tail.length > 0 ? join(base, ...tail) : base;
}

function isGlobPattern(pattern: string): boolean {
	return /[*?]/.test(pattern);
}

export function isRelativeNamePattern(pattern: string): boolean {
	return !pattern.startsWith("~") && !isAbsolute(pattern) && !pattern.includes("/");
}

function escapeRegexChar(ch: string): string {
	return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

export function globToRegexSource(glob: string): string {
	let out = "";
	for (const ch of glob) {
		if (ch === "*") out += "[^/]*";
		else if (ch === "?") out += "[^/]";
		else out += escapeRegexChar(ch);
	}
	return out;
}

export function resolveGlobPatternRegex(pattern: string, cwd: string): string {
	const expanded = expandHome(pattern);
	const abs = isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
	const parts = abs.split("/");
	const firstGlobIdx = parts.findIndex((part) => /[*?]/.test(part));
	if (firstGlobIdx <= 0) return globToRegexSource(abs);

	const staticPrefix = parts.slice(0, firstGlobIdx).join("/") || "/";
	const canonPrefix = resolveCanonical(staticPrefix, cwd);
	const globSuffix = parts.slice(firstGlobIdx).map(globToRegexSource).join("/");
	return `${canonPrefix === "/" ? "" : globToRegexSource(canonPrefix)}/${globSuffix}`;
}

export function matchesPattern(targetCanonical: string, pattern: string, cwd: string): boolean {
	if (pattern === "." || pattern === "./") {
		const resolved = resolveCanonical(".", cwd);
		return resolved === "/" || targetCanonical === resolved || targetCanonical.startsWith(`${resolved}/`);
	}
	if (isGlobPattern(pattern)) {
		const src = isRelativeNamePattern(pattern)
			? `(^|/)${globToRegexSource(pattern)}(/|$)`
			: `^${resolveGlobPatternRegex(pattern, cwd)}(/|$)`;
		return new RegExp(src).test(targetCanonical);
	}
	if (isRelativeNamePattern(pattern)) {
		const name = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		return new RegExp(`(^|/)${name}(/|$)`).test(targetCanonical);
	}
	const resolved = resolveCanonical(pattern, cwd);
	return resolved === "/" || targetCanonical === resolved || targetCanonical.startsWith(`${resolved}/`);
}

export function matchesSubpath(targetCanonical: string, allowEntry: string, cwd: string): boolean {
	const trimmed = allowEntry.trim().replace(/\/+(?:\*\*|\*)?$/, "") || allowEntry.trim();
	if (isGlobPattern(trimmed)) {
		const src = `^${resolveGlobPatternRegex(trimmed, cwd)}(/|$)`;
		return new RegExp(src).test(targetCanonical);
	}
	const resolved = resolveCanonical(trimmed, cwd);
	return resolved === "/" || targetCanonical === resolved || targetCanonical.startsWith(`${resolved}/`);
}

function looksLikeLegacyRegex(pattern: string): boolean {
	return /\\[bBsSwWdD]|\\[()[\]{}]|\(\?|\[\^|[a-zA-Z0-9]\|[a-zA-Z0-9]/.test(pattern);
}

/**
 * Compiles human-readable command patterns (and optional `/regex/` or legacy regex strings):
 * - `"sudo *"` or `"sudo"` -> matches `sudo` or `sudo ...` at start of command or after `; | & && || (`
 * - `"rm -rf /"` -> matches `rm -rf /` (followed by end-of-command or separator, NOT `rm -rf /tmp/foo`)
 * - `"git push * --force*"` -> `*` matches arguments within a single shell subcommand
 * - `"/custom\\s+regex/"` -> explicit regex escape hatch
 */
export function compileCommandPattern(rawPattern: string): RegExp | undefined {
	const pattern = rawPattern.trim();
	if (!pattern) return undefined;

	if (pattern.length > 2 && pattern.startsWith("/") && pattern.endsWith("/")) {
		try {
			return new RegExp(pattern.slice(1, -1), "i");
		} catch {
			return undefined;
		}
	}

	if (looksLikeLegacyRegex(pattern)) {
		try {
			return new RegExp(pattern, "i");
		} catch {
			return undefined;
		}
	}

	// Special substring literal (e.g. fork bomb `:(){ :|:& };:`) when pattern contains `;` or `|`
	if (/[;|]/.test(pattern) && !/[*?]/.test(pattern)) {
		const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s*");
		return new RegExp(escaped, "i");
	}

	let core = pattern;
	let trailingOptionalArgs = false;
	if (/\s+\*$/.test(core)) {
		core = core.replace(/\s+\*$/, "");
		trailingOptionalArgs = true;
	}

	const SEG = "[^;&|\\n]*";
	let src = "";
	for (let i = 0; i < core.length; i++) {
		const ch = core[i];
		if (/\s/.test(ch)) {
			while (i + 1 < core.length && /\s/.test(core[i + 1])) i++;
			if (core[i + 1] === "*" && i + 2 < core.length && /\s/.test(core[i + 2])) {
				src += `(?:\\s+${SEG})?\\s+`;
				i += 2;
				while (i + 1 < core.length && /\s/.test(core[i + 1])) i++;
			} else {
				src += "\\s+";
			}
		} else if (ch === "*") {
			src += SEG;
		} else if (ch === "?") {
			src += "[^\\s;&|]";
		} else {
			src += escapeRegexChar(ch);
		}
	}

	const prefix = "(?:^|[;&|(\\n]\\s*)";
	const suffix = trailingOptionalArgs
		? `(?:$|\\s+${SEG}|\\s*[;&|)\\n])`
		: core.endsWith("*")
			? ""
			: "(?:$|[;&|)\\n])";

	try {
		return new RegExp(`${prefix}${src}${suffix}`, "i");
	} catch {
		return undefined;
	}
}

export function compileRegexes(patterns: string[]): RegExp[] {
	const out: RegExp[] = [];
	for (const p of patterns) {
		const compiled = compileCommandPattern(p);
		if (compiled) out.push(compiled);
	}
	return out;
}

function applyPartialConfig(base: SandboxConfig, raw: Partial<SandboxConfig>): SandboxConfig {
	return {
		sandboxUserShell: typeof raw.sandboxUserShell === "boolean" ? raw.sandboxUserShell : base.sandboxUserShell,
		promptTimeoutSeconds:
			typeof raw.promptTimeoutSeconds === "number" && raw.promptTimeoutSeconds >= 0
				? raw.promptTimeoutSeconds
				: base.promptTimeoutSeconds,
		network: {
			allow: typeof raw.network?.allow === "boolean" ? raw.network.allow : base.network.allow,
		},
		filesystem: {
			denyRead: Array.isArray(raw.filesystem?.denyRead) ? [...raw.filesystem.denyRead] : [...base.filesystem.denyRead],
			allowWrite: Array.isArray(raw.filesystem?.allowWrite)
				? [...raw.filesystem.allowWrite]
				: [...base.filesystem.allowWrite],
			denyWrite: Array.isArray(raw.filesystem?.denyWrite)
				? [...raw.filesystem.denyWrite]
				: [...base.filesystem.denyWrite],
		},
		denyCommands: Array.isArray(raw.denyCommands) ? [...raw.denyCommands] : [...base.denyCommands],
		askCommands: Array.isArray(raw.askCommands) ? [...raw.askCommands] : [...base.askCommands],
		allowCommands: Array.isArray(raw.allowCommands)
			? [...raw.allowCommands]
			: base.allowCommands
				? [...base.allowCommands]
				: undefined,
	};
}

export interface LoadedConfig {
	config: SandboxConfig;
	sources: string[];
	error?: string;
}

export function loadConfig(cwd: string): LoadedConfig {
	let config = structuredClone(DEFAULT_CONFIG);
	const errors: string[] = [];
	const sources: string[] = [];
	const globalPath = getGlobalConfigPath();
	const localPath = getLocalConfigPath(cwd);
	const paths =
		resolveCanonical(localPath, cwd) === resolveCanonical(globalPath, cwd) ? [globalPath] : [globalPath, localPath];

	for (const p of paths) {
		if (!existsSync(p)) continue;
		try {
			const raw = JSON.parse(readFileSync(p, "utf8")) as Partial<SandboxConfig>;
			config = applyPartialConfig(config, raw);
			sources.push(p);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			errors.push(`Invalid ${p} (${msg})`);
		}
	}

	return {
		config,
		sources: sources.length > 0 ? sources : [globalPath],
		error: errors.length > 0 ? `${errors.join("; ")}; using fallback defaults` : undefined,
	};
}

export function readJsonObject(path: string): Partial<SandboxConfig> {
	if (!existsSync(path)) return {};
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Partial<SandboxConfig>) : {};
	} catch {
		return {};
	}
}

export function loadScopeConfig(scope: ConfigScope, cwd: string): SandboxConfig {
	if (scope === "global") {
		const globalRaw = readJsonObject(getGlobalConfigPath());
		return applyPartialConfig(structuredClone(DEFAULT_CONFIG), globalRaw);
	}
	return loadConfig(cwd).config;
}

export function saveConfigPatch(scope: ConfigScope, cwd: string, patch: Partial<SandboxConfig>): string {
	const target = scope === "global" ? getGlobalConfigPath() : getLocalConfigPath(cwd);
	const existing = readJsonObject(target) as Partial<SandboxConfig> & { enabled?: unknown };
	delete existing.enabled;
	const merged: Partial<SandboxConfig> = {
		...existing,
		...patch,
		...(patch.network ? { network: { ...existing.network, ...patch.network } } : {}),
		...(existing.filesystem || patch.filesystem
			? { filesystem: { ...existing.filesystem, ...patch.filesystem } as SandboxConfig["filesystem"] }
			: {}),
	};
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(target, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
	return target;
}

export function saveDirectoryPatch(cwd: string, patch: Partial<SandboxConfig>): string {
	return saveConfigPatch("directory", cwd, patch);
}
