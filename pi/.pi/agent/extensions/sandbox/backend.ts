import { spawnSync } from "node:child_process";
import {
	constants as fsConstants,
	accessSync,
	existsSync,
	lstatSync,
	readdirSync,
	realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import {
	expandHome,
	globToRegexSource,
	isRelativeNamePattern,
	matchesPattern,
	resolveCanonical,
	resolveGlobPatternRegex,
} from "./config.ts";
import type { OsBackend, SandboxConfig } from "./types.ts";

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

function findExecutable(name: string, fallbackPaths: string[] = []): string | undefined {
	const dirs = (process.env.PATH || "").split(delimiter).filter(Boolean);
	for (const candidate of [...dirs.map((d) => join(d, name)), ...fallbackPaths]) {
		try {
			accessSync(candidate, fsConstants.X_OK);
			return candidate;
		} catch {
			// Keep looking.
		}
	}
	return undefined;
}

export function detectOsBackend(): OsBackend {
	if (process.platform === "darwin") {
		if (existsSync(SANDBOX_EXEC)) return { kind: "seatbelt", bin: SANDBOX_EXEC };
		return { kind: "none", reason: "macOS sandbox-exec not found" };
	}
	if (process.platform === "linux") {
		const bwrap = findExecutable("bwrap", ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"]);
		if (!bwrap) return { kind: "none", reason: "Linux bubblewrap (bwrap) not installed" };
		const probe = spawnSync(bwrap, ["--ro-bind", "/", "/", "/bin/true"], { stdio: "ignore", timeout: 3000 });
		if (probe.status === 0) return { kind: "bwrap", bin: bwrap };
		return { kind: "none", reason: "bwrap found but user namespaces are restricted on this kernel" };
	}
	return { kind: "none", reason: `no OS sandbox backend for platform "${process.platform}"` };
}

function sbplString(s: string): string {
	return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

// Seatbelt regex literals take raw regex backslashes; only quotes need escaping.
function sbplRegex(re: string): string {
	return `#"${re.replace(/"/g, '\\"')}"`;
}

function shellQuote(s: string): string {
	return `'${s.replace(/'/g, "'\\''")}'`;
}

function pathFilterExpr(pattern: string, cwd: string): string[] {
	if (/[*?]/.test(pattern)) {
		if (isRelativeNamePattern(pattern)) {
			const g = globToRegexSource(pattern);
			return [`(regex ${sbplRegex(`/${g}$`)} ${sbplRegex(`/${g}/`)})`];
		}
		const g = resolveGlobPatternRegex(pattern, cwd);
		return [`(regex ${sbplRegex(`^${g}$`)} ${sbplRegex(`^${g}/`)})`];
	}
	if (isRelativeNamePattern(pattern)) {
		const esc = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
		return [`(regex ${sbplRegex(`/${esc}$`)} ${sbplRegex(`/${esc}/`)})`];
	}
	const resolved = resolveCanonical(pattern, cwd);
	return [`(subpath ${sbplString(resolved)})`, `(literal ${sbplString(resolved)})`];
}

function buildSeatbeltProfile(config: SandboxConfig, cwd: string, allowNetwork: boolean): string {
	const rules: string[] = ["(version 1)", "(allow default)"];
	if (!allowNetwork) rules.push("(deny network*)");
	rules.push("(deny file-write*)");

	const writeAllows = new Set<string>([
		"/dev/null",
		"/dev/zero",
		"/dev/tty",
		"/dev/dtracehelper",
		resolveCanonical(tmpdir(), cwd),
	]);
	const allowExprs: string[] = Array.from(writeAllows).map((p) =>
		p.startsWith("/dev/") ? `(literal ${sbplString(p)})` : `(subpath ${sbplString(p)})`,
	);
	for (const rawEntry of config.filesystem.allowWrite) {
		const entry = rawEntry.trim().replace(/\/+(?:\*\*|\*)?$/, "") || rawEntry.trim();
		if (!/[*?]/.test(entry)) {
			allowExprs.push(`(subpath ${sbplString(resolveCanonical(entry, cwd))})`);
		} else {
			const g = resolveGlobPatternRegex(entry, cwd);
			allowExprs.push(`(regex ${sbplRegex(`^${g}$`)} ${sbplRegex(`^${g}/`)})`);
		}
	}
	rules.push(`(allow file-write* ${allowExprs.join(" ")})`);

	const denyWriteExprs = config.filesystem.denyWrite.flatMap((p) => pathFilterExpr(p, cwd));
	if (denyWriteExprs.length > 0) rules.push(`(deny file-write* ${denyWriteExprs.join(" ")})`);
	const denyReadExprs = config.filesystem.denyRead.flatMap((p) => pathFilterExpr(p, cwd));
	if (denyReadExprs.length > 0) rules.push(`(deny file-read* ${denyReadExprs.join(" ")})`);
	return rules.join("");
}

const SKIP_WALK_DIRS = new Set(["node_modules", ".git", "target", "dist", "build", ".next", ".venv", "venv"]);

function walkWorkspacePaths(rootDir: string, maxDepth = 4, maxEntries = 2000): string[] {
	const results: string[] = [];
	const queue: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
	while (queue.length > 0 && results.length < maxEntries) {
		const item = queue.shift()!;
		let entries: string[];
		try {
			entries = readdirSync(item.dir);
		} catch {
			continue;
		}
		for (const entry of entries) {
			const full = resolveCanonical(join(item.dir, entry), rootDir);
			results.push(full);
			if (results.length >= maxEntries) break;
			if (item.depth < maxDepth && !SKIP_WALK_DIRS.has(entry)) {
				try {
					if (lstatSync(full).isDirectory()) {
						queue.push({ dir: full, depth: item.depth + 1 });
					}
				} catch {
					// Ignore unreadable entries.
				}
			}
		}
	}
	return results;
}

function expandExistingMatches(patterns: string[], cwd: string): { files: string[]; dirs: string[] } {
	const files = new Set<string>();
	const dirs = new Set<string>();
	let walkedPaths: string[] | undefined;

	const addIfExists = (p: string) => {
		try {
			if (!existsSync(p)) return;
			const real = realpathSync(p);
			const st = lstatSync(real);
			if (st.isDirectory()) dirs.add(real);
			else if (st.isFile()) files.add(real);
		} catch {
			// Ignore unreadable paths.
		}
	};

	for (const pattern of patterns) {
		if (isRelativeNamePattern(pattern)) {
			walkedPaths ??= walkWorkspacePaths(cwd);
			for (const candidate of walkedPaths) {
				if (matchesPattern(candidate, pattern, cwd)) addIfExists(candidate);
			}
		} else if (/[*?]/.test(pattern)) {
			const expanded = expandHome(pattern);
			const rawParent = dirname(isAbsolute(expanded) ? expanded : resolve(cwd, expanded));
			const parentDir = resolveCanonical(rawParent, cwd);
			try {
				for (const entry of readdirSync(parentDir)) {
					const full = resolveCanonical(join(parentDir, entry), cwd);
					if (matchesPattern(full, pattern, cwd)) addIfExists(full);
				}
			} catch {
				// Parent does not exist.
			}
		} else {
			addIfExists(resolveCanonical(pattern, cwd));
		}
	}
	return { files: [...files], dirs: [...dirs] };
}

function buildBwrapCommand(
	bin: string,
	command: string,
	cwd: string,
	config: SandboxConfig,
	allowNetwork: boolean,
): string {
	const realCwd = resolveCanonical(cwd, cwd);
	const args: string[] = [
		bin,
		"--die-with-parent",
		"--new-session",
		"--ro-bind",
		"/",
		"/",
		"--dev",
		"/dev",
		"--proc",
		"/proc",
	];
	if (!allowNetwork) args.push("--unshare-net");

	const writableDirs = new Set<string>([resolveCanonical(tmpdir(), cwd)]);
	for (const rawEntry of config.filesystem.allowWrite) {
		const entry = rawEntry.trim().replace(/\/+(?:\*\*|\*)?$/, "") || rawEntry.trim();
		if (!/[*?]/.test(entry)) {
			const resolved = resolveCanonical(entry, cwd);
			if (existsSync(resolved)) writableDirs.add(resolved);
		}
	}
	for (const dir of writableDirs) args.push("--bind", dir, dir);

	const denyWrites = expandExistingMatches(config.filesystem.denyWrite, realCwd);
	for (const p of [...denyWrites.dirs, ...denyWrites.files]) args.push("--ro-bind", p, p);
	const denyReads = expandExistingMatches(config.filesystem.denyRead, realCwd);
	for (const d of denyReads.dirs) args.push("--tmpfs", d);
	for (const f of denyReads.files) args.push("--ro-bind", "/dev/null", f);
	if (existsSync(realCwd)) args.push("--chdir", realCwd);

	const bashBin = existsSync("/bin/bash") ? "/bin/bash" : "sh";
	args.push("--", bashBin, "-c", command);
	return args.map(shellQuote).join(" ");
}

export function wrapCommandWithSandbox(
	backend: OsBackend,
	command: string,
	cwd: string,
	config: SandboxConfig,
	allowNetwork: boolean,
): string {
	if (backend.kind === "seatbelt") {
		const profile = buildSeatbeltProfile(config, cwd, allowNetwork);
		return `${shellQuote(backend.bin)} -p ${shellQuote(profile)} /bin/bash -c ${shellQuote(command)}`;
	}
	if (backend.kind === "bwrap") return buildBwrapCommand(backend.bin, command, cwd, config, allowNetwork);
	return command;
}
