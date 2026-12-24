import { lookup } from "node:dns";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import tls from "node:tls";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * Provider-specific companion auth/token hosts needed strictly for maintaining
 * prompt/output exchange with the currently active cloud model (e.g. OAuth token refresh).
 */
const PROVIDER_AUTH_HOSTS: Record<string, readonly string[]> = {
	google: ["generativelanguage.googleapis.com", "oauth2.googleapis.com"],
	"google-ai-ultra": ["generativelanguage.googleapis.com", "oauth2.googleapis.com", "accounts.google.com"],
	"google-vertex": ["oauth2.googleapis.com", "*.googleapis.com"],
	anthropic: ["api.anthropic.com", "platform.claude.com"],
	openai: ["api.openai.com", "auth.openai.com", "chatgpt.com"],
	"openai-codex": ["chatgpt.com", "api.openai.com", "auth.openai.com"],
	"github-copilot": ["api.individual.githubcopilot.com", "api.github.com", "*.githubcopilot.com"],
	openrouter: ["openrouter.ai"],
	xai: ["api.x.ai", "auth.x.ai"],
	"kimi-coding": ["api.kimi.com", "auth.kimi.com"],
	meta: ["api.meta.ai", "auth.meta.com"],
	radius: ["radius.pi.dev"],
};

export interface EndpointSpec {
	hostPattern: string;
	port: number | null;
}

function parseEndpointUrl(rawUrl: string | undefined): EndpointSpec | undefined {
	if (!rawUrl) return undefined;
	try {
		const url = new URL(rawUrl);
		const host = url.hostname.toLowerCase();
		if (!host) return undefined;
		const port = url.port
			? Number.parseInt(url.port, 10)
			: url.protocol === "https:" || url.protocol === "wss:"
				? 443
				: url.protocol === "http:" || url.protocol === "ws:"
					? 80
					: null;
		return { hostPattern: host, port };
	} catch {
		return undefined;
	}
}

function hostMatches(host: string, pattern: string): boolean {
	const h = host.toLowerCase().replace(/^\[|\]$/g, "");
	const p = pattern.toLowerCase().replace(/^\[|\]$/g, "");
	if (p.startsWith("*.")) {
		const suffix = p.slice(1); // ".googleapis.com"
		return h.endsWith(suffix) && h.length > suffix.length;
	}
	return h === p;
}

/**
 * In-process outbound network firewall for the Pi Node.js harness itself.
 *
 * When sandbox `network.allow === false`:
 * - Child `bash` / `codemode` / `!` processes remain 100% network-isolated by OS kernel
 *   (`sandbox-exec` `(deny network*)` on macOS, `bwrap --unshare-net` on Linux).
 * - The Pi Node.js process itself is locked down at `globalThis.fetch`, `WebSocket`,
 *   `http`, `https`, `tls.connect`, and `net.Socket.prototype.connect` so it can ONLY
 *   communicate with the currently active model's endpoint (e.g. `generativelanguage.googleapis.com:443`
 *   or `127.0.0.1:8080`). Every other outbound host/IP/port is rejected immediately.
 */
export class ActiveModelFirewall {
	private installed = false;
	private networkAllowed = false;
	private activeProvider: string | undefined;
	private activeModelId: string | undefined;
	private allowedSpecs: EndpointSpec[] = [];
	private resolvedIpToPort = new Map<string, Set<number | null>>();

	setNetworkAllowed(allowed: boolean) {
		this.networkAllowed = allowed;
	}

	get summary(): string {
		if (this.networkAllowed) return "all outbound allowed";
		if (this.allowedSpecs.length === 0) return "locked (waiting for model selection)";
		const endpoints = this.allowedSpecs
			.map((s) => (s.port ? `${s.hostPattern}:${s.port}` : s.hostPattern))
			.join(", ");
		const modelTag =
			this.activeProvider && this.activeModelId ? `${this.activeProvider}/${this.activeModelId}` : "active model";
		return `isolated to ${modelTag} (${endpoints})`;
	}

	get allowedEndpoints(): readonly EndpointSpec[] {
		return this.allowedSpecs;
	}

	async syncFromContext(ctx: Pick<ExtensionContext, "model" | "modelRegistry">): Promise<void> {
		const model = ctx.model as { provider?: string; id?: string; baseUrl?: string } | undefined;
		if (!model) {
			this.activeProvider = undefined;
			this.activeModelId = undefined;
			this.allowedSpecs = [];
			this.resolvedIpToPort.clear();
			return;
		}

		const specs = new Map<string, EndpointSpec>();
		const addSpec = (spec: EndpointSpec | undefined) => {
			if (!spec) return;
			const key = `${spec.hostPattern}:${spec.port ?? "*"}`;
			specs.set(key, spec);
		};

		addSpec(parseEndpointUrl(model.baseUrl));

		if (model.provider) {
			const providerObj = ctx.modelRegistry?.getProvider(model.provider) as { baseUrl?: string } | undefined;
			addSpec(parseEndpointUrl(providerObj?.baseUrl));

			for (const host of PROVIDER_AUTH_HOSTS[model.provider] ?? []) {
				addSpec({ hostPattern: host, port: 443 });
			}

			try {
				const auth = await ctx.modelRegistry?.getApiKeyAndHeaders(ctx.model!);
				if (auth && auth.ok && auth.baseUrl) {
					addSpec(parseEndpointUrl(auth.baseUrl));
				}
			} catch {
				// Ignore auth resolution failures during startup.
			}
		}

		// Respect explicit HTTP_PROXY / HTTPS_PROXY if configured for model traffic.
		addSpec(parseEndpointUrl(process.env.HTTPS_PROXY || process.env.HTTP_PROXY));

		this.activeProvider = model.provider;
		this.activeModelId = model.id;
		this.allowedSpecs = [...specs.values()];
		this.resolvedIpToPort.clear();

		for (const spec of this.allowedSpecs) {
			if (spec.hostPattern.startsWith("*.")) continue;
			if (net.isIP(spec.hostPattern)) {
				this.recordAllowedIp(spec.hostPattern, spec.port);
			} else {
				this.refreshDns(spec.hostPattern, spec.port);
			}
		}
	}

	private recordAllowedIp(ip: string, port: number | null) {
		const norm = ip.toLowerCase().replace(/^::ffff:/, "");
		for (const candidate of [ip.toLowerCase(), norm]) {
			let ports = this.resolvedIpToPort.get(candidate);
			if (!ports) {
				ports = new Set();
				this.resolvedIpToPort.set(candidate, ports);
			}
			ports.add(port);
		}
	}

	private refreshDns(hostname: string, port: number | null) {
		lookup(hostname, { all: true }, (err, addresses) => {
			if (err || !Array.isArray(addresses)) return;
			for (const entry of addresses) {
				if (entry && typeof entry.address === "string") {
					this.recordAllowedIp(entry.address, port);
				}
			}
		});
	}

	isDestinationAllowed(host: string | undefined, port: number | undefined): boolean {
		if (this.networkAllowed) return true;
		const cleanHost = (host || "127.0.0.1").toLowerCase().replace(/^\[|\]$/g, "");
		const numPort = port && Number.isFinite(port) ? port : undefined;

		for (const spec of this.allowedSpecs) {
			if (hostMatches(cleanHost, spec.hostPattern)) {
				if (spec.port === null || numPort === undefined || spec.port === numPort) {
					return true;
				}
			}
		}

		const normIp = cleanHost.replace(/^::ffff:/, "");
		const allowedPorts = this.resolvedIpToPort.get(cleanHost) ?? this.resolvedIpToPort.get(normIp);
		if (allowedPorts) {
			if (allowedPorts.has(null) || numPort === undefined || allowedPorts.has(numPort)) {
				return true;
			}
		}

		return false;
	}

	isUrlAllowed(rawUrl: string | URL): boolean {
		if (this.networkAllowed) return true;
		try {
			const u = typeof rawUrl === "string" ? new URL(rawUrl) : rawUrl;
			if (u.protocol === "data:" || u.protocol === "blob:" || u.protocol === "file:") return true;
			const port = u.port
				? Number.parseInt(u.port, 10)
				: u.protocol === "https:" || u.protocol === "wss:"
					? 443
					: u.protocol === "http:" || u.protocol === "ws:"
						? 80
						: undefined;
			const ok = this.isDestinationAllowed(u.hostname, port);
			if (ok && !net.isIP(u.hostname)) {
				this.refreshDns(u.hostname, port ?? null);
			}
			return ok;
		} catch {
			return false;
		}
	}

	private blockedError(target: string): Error {
		const err = new Error(
			`Sandbox network isolation: blocked outbound connection to "${target}" (${this.summary})`,
		) as Error & { code?: string };
		err.code = "ENETUNREACH";
		return err;
	}

	install(): void {
		if (this.installed) return;
		this.installed = true;
		const self = this;

		if (typeof globalThis.fetch === "function") {
			const origFetch = globalThis.fetch.bind(globalThis);
			globalThis.fetch = async function sandboxedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
				if (!self.networkAllowed) {
					const urlStr =
						typeof input === "string"
							? input
							: input instanceof URL
								? input.href
								: typeof (input as Request)?.url === "string"
									? (input as Request).url
									: String(input);
					if (!self.isUrlAllowed(urlStr)) {
						throw self.blockedError(urlStr);
					}
				}
				return origFetch(input, init);
			};
		}

		if (typeof globalThis.WebSocket === "function") {
			const OrigWS = globalThis.WebSocket;
			const GuardedWS = function (this: unknown, url: string | URL, protocols?: string | string[]) {
				if (!self.isUrlAllowed(url)) {
					throw self.blockedError(String(url));
				}
				return new OrigWS(url, protocols);
			} as unknown as typeof WebSocket;
			Object.setPrototypeOf(GuardedWS, OrigWS);
			GuardedWS.prototype = OrigWS.prototype;
			globalThis.WebSocket = GuardedWS;
		}

		const origTlsConnect = tls.connect;
		(tls as { connect: typeof tls.connect }).connect = function sandboxedTlsConnect(...args: unknown[]) {
			if (!self.networkAllowed) {
				const first = args[0];
				let host: string | undefined;
				let port: number | undefined;
				if (typeof first === "number") {
					port = first;
					if (typeof args[1] === "string") host = args[1];
					else if (typeof args[1] === "object" && args[1] !== null) {
						const opts = args[1] as tls.ConnectionOptions;
						host = opts.servername || opts.host;
					}
				} else if (typeof first === "object" && first !== null) {
					const opts = first as tls.ConnectionOptions;
					host = opts.servername || opts.host;
					port = opts.port;
				}
				if (host && !self.isDestinationAllowed(host, port)) {
					const sock = new tls.TLSSocket(new net.Socket());
					queueMicrotask(() => sock.destroy(self.blockedError(`${host}${port ? `:${port}` : ""}`)));
					return sock;
				}
				if (host && !net.isIP(host)) {
					self.refreshDns(host, port ?? 443);
				}
			}
			return (origTlsConnect as (...a: unknown[]) => tls.TLSSocket)(...args);
		} as typeof tls.connect;

		const origSocketConnect = net.Socket.prototype.connect;
		net.Socket.prototype.connect = function sandboxedSocketConnect(this: net.Socket, ...args: unknown[]) {
			if (!self.networkAllowed) {
				const first = args[0];
				let host: string | undefined;
				let port: number | undefined;
				let isUnixPath = false;

				if (typeof first === "string") {
					isUnixPath = true;
				} else if (typeof first === "number") {
					port = first;
					host = typeof args[1] === "string" ? args[1] : "127.0.0.1";
				} else if (Array.isArray(first) && typeof first[0] === "object" && first[0] !== null) {
					const opts = first[0] as { path?: string; port?: number; host?: string };
					if (opts.path) isUnixPath = true;
					else {
						port = opts.port;
						host = opts.host || "127.0.0.1";
					}
				} else if (typeof first === "object" && first !== null) {
					const opts = first as { path?: string; port?: number; host?: string };
					if (opts.path) isUnixPath = true;
					else {
						port = opts.port;
						host = opts.host || "127.0.0.1";
					}
				}

				if (!isUnixPath && port !== undefined && !self.isDestinationAllowed(host, port)) {
					const target = `${host || "127.0.0.1"}:${port}`;
					queueMicrotask(() => this.destroy(self.blockedError(target)));
					return this;
				}
				if (!isUnixPath && host && !net.isIP(host)) {
					self.refreshDns(host, port ?? null);
				}
			}
			return (origSocketConnect as (...a: unknown[]) => net.Socket).apply(this, args);
		} as typeof net.Socket.prototype.connect;

		const wrapHttpModule = <T extends typeof http | typeof https>(mod: T, defaultPort: number) => {
			const origRequest = mod.request.bind(mod);
			const origGet = mod.get.bind(mod);
			const checkArgs = (a: unknown[]): string | undefined => {
				if (self.networkAllowed) return undefined;
				const first = a[0];
				if (typeof first === "string" || first instanceof URL) {
					return self.isUrlAllowed(first) ? undefined : String(first);
				}
				if (typeof first === "object" && first !== null) {
					const opts = first as http.RequestOptions;
					const host = opts.hostname || opts.host?.split(":")[0] || "127.0.0.1";
					const port = opts.port ? Number(opts.port) : defaultPort;
					if (!self.isDestinationAllowed(host, port)) return `${host}:${port}`;
					if (!net.isIP(host)) self.refreshDns(host, port);
				}
				return undefined;
			};
			(mod as { request: typeof mod.request }).request = ((...args: unknown[]) => {
				const deniedTarget = checkArgs(args);
				if (deniedTarget) {
					throw self.blockedError(deniedTarget);
				}
				return (origRequest as (...a: unknown[]) => http.ClientRequest)(...args);
			}) as typeof mod.request;
			(mod as { get: typeof mod.get }).get = ((...args: unknown[]) => {
				const deniedTarget = checkArgs(args);
				if (deniedTarget) {
					throw self.blockedError(deniedTarget);
				}
				return (origGet as (...a: unknown[]) => http.ClientRequest)(...args);
			}) as typeof mod.get;
		};
		wrapHttpModule(http, 80);
		wrapHttpModule(https, 443);
		try {
			syncBuiltinESMExports();
		} catch {
			// Best-effort sync for ESM named imports.
		}
	}
}
