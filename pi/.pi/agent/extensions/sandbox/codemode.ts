export interface ExtractedCodemodeBash {
	literalCommands: string[];
	dynamicSnippets: string[];
}

function stripJsComments(code: string): string {
	let out = "";
	let i = 0;
	let inQuote: string | null = null;
	while (i < code.length) {
		const ch = code[i];
		const next = code[i + 1];
		if (inQuote) {
			if (ch === "\\") {
				out += code.slice(i, i + 2);
				i += 2;
				continue;
			}
			if (ch === inQuote) inQuote = null;
			out += ch;
			i++;
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") {
			inQuote = ch;
			out += ch;
			i++;
			continue;
		}
		if (ch === "/" && next === "/") {
			i += 2;
			while (i < code.length && code[i] !== "\n") i++;
			continue;
		}
		if (ch === "/" && next === "*") {
			i += 2;
			while (i < code.length && !(code[i] === "*" && code[i + 1] === "/")) i++;
			i += 2;
			continue;
		}
		out += ch;
		i++;
	}
	return out;
}

function unescapeJsString(raw: string): string {
	return raw.replace(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|n|r|t|\\|'|`|"\$?|\$)/g, (_m, seq: string) => {
		if (seq === "n") return "\n";
		if (seq === "r") return "\r";
		if (seq === "t") return "\t";
		if (seq === "\\" || seq === "'" || seq === '"' || seq === "`" || seq === "$") return seq;
		if (seq.startsWith("u") || seq.startsWith("x")) return String.fromCharCode(Number.parseInt(seq.slice(1), 16));
		return seq;
	});
}

/** Best-effort preflight only; runtime tool_call checks remain authoritative. */
export function extractCodemodeBashCalls(rawCode: string): ExtractedCodemodeBash {
	const code = stripJsComments(rawCode);
	const literalCommands: string[] = [];
	const dynamicSnippets: string[] = [];
	const seenLiterals = new Set<string>();
	const seenDynamic = new Set<string>();
	const bashCallRe = /\btools\s*(?:\.\s*bash|\[\s*["'`]bash["'`]\s*\])\s*\(/gi;
	let match: RegExpExecArray | null;

	const addDynamic = (snippet: string) => {
		if (!seenDynamic.has(snippet)) {
			seenDynamic.add(snippet);
			dynamicSnippets.push(snippet);
		}
	};

	while ((match = bashCallRe.exec(code)) !== null) {
		const openParenIdx = match.index + match[0].length - 1;
		let depth = 0;
		let endIdx = -1;
		let inQuote: string | null = null;

		for (let i = openParenIdx; i < code.length; i++) {
			const ch = code[i];
			if (inQuote) {
				if (ch === "\\") {
					i++;
					continue;
				}
				if (ch === inQuote) inQuote = null;
				continue;
			}
			if (ch === '"' || ch === "'" || ch === "`") {
				inQuote = ch;
				continue;
			}
			if (ch === "(") depth++;
			else if (ch === ")") {
				depth--;
				if (depth === 0) {
					endIdx = i;
					break;
				}
			}
		}

		const argSlice =
			endIdx > openParenIdx
				? code.slice(openParenIdx + 1, endIdx).trim()
				: code.slice(openParenIdx + 1, openParenIdx + 240).trim();
		const propMatch = /\bcommand\s*:\s*/.exec(argSlice);
		if (!propMatch) {
			addDynamic(`tools.bash(${argSlice.replace(/\s+/g, " ").slice(0, 120)})`);
			continue;
		}

		const valStart = propMatch.index + propMatch[0].length;
		const quote = argSlice[valStart];
		if (quote === '"' || quote === "'" || quote === "`") {
			let j = valStart + 1;
			let raw = "";
			let closed = false;
			while (j < argSlice.length) {
				const ch = argSlice[j];
				if (ch === "\\") {
					raw += argSlice.slice(j, j + 2);
					j += 2;
					continue;
				}
				if (ch === quote) {
					closed = true;
					break;
				}
				raw += ch;
				j++;
			}

			const afterQuote = closed ? argSlice.slice(j + 1).trimStart() : "";
			const hasConcat = afterQuote.startsWith("+");
			const hasTemplateExpr = quote === "`" && /(^|[^\\])\$\{/.test(raw);
			if (closed && !hasConcat && !hasTemplateExpr) {
				const cmd = unescapeJsString(raw);
				if (!seenLiterals.has(cmd)) {
					seenLiterals.add(cmd);
					literalCommands.push(cmd);
				}
			} else {
				const expr = argSlice.slice(valStart).split(/,\s*\w+\s*:|\}\s*$/)[0]?.trim() || raw;
				addDynamic(expr.replace(/\s+/g, " ").slice(0, 140));
			}
		} else {
			const expr = argSlice.slice(valStart).split(/,\s*\w+\s*:|\}\s*$/)[0]?.trim() || argSlice;
			addDynamic(expr.replace(/\s+/g, " ").slice(0, 140));
		}
	}

	// Catch non-literal bracket access (`tools[fn]`, `tools["ba" + "sh"]`, `tools[`${x}`]`).
	const bracketToolsRe = /\btools\s*\[\s*([^\]]+)\]/g;
	while ((match = bracketToolsRe.exec(code)) !== null) {
		const inner = match[1].trim();
		const isPureBashLiteral = /^["'`]bash["'`]$/i.test(inner);
		const isPureOtherLiteral = /^(?:"[^"\\]*"|'[^'\\]*'|`[^`\\$]*`)$/.test(inner);
		if (!isPureBashLiteral && !isPureOtherLiteral) {
			addDynamic(`tools[${inner.slice(0, 60)}](...)`);
		}
	}

	// Catch destructuring or aliasing of `tools` (`const { bash } = tools`, `const t = tools`).
	const destructureBashRe = /\b(?:const|let|var)\s*\{[^}]*\bbash\b[^}]*\}\s*=\s*tools\b/i;
	if (destructureBashRe.test(code)) {
		addDynamic("{ bash } = tools");
	}
	const aliasToolsRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*tools\b/g;
	while ((match = aliasToolsRe.exec(code)) !== null) {
		addDynamic(`${match[1]} = tools`);
	}

	return { literalCommands, dynamicSnippets };
}
