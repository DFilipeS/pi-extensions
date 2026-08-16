/**
 * Pure logic for the session-renamer extension, extracted for testability.
 * No pi ExtensionAPI dependency here.
 */

export type SessionEntryLike = {
	type?: string;
	message?: {
		role?: string;
		content?: unknown;
	};
};

export const MAX_NAME_LEN = 60;

/** Sentence form: capital first letter, terminal punctuation. */
export function sentenceCase(name: string): string {
	if (!name) return name;
	name = name[0].toUpperCase() + name.slice(1);
	if (!/[.!?…:]$/.test(name)) name += ".";
	return name;
}

/** Clean up a model-generated session name; empty string if unusable. */
export function sanitizeName(raw: string): string {
	let name = raw
		.trim()
		.replace(/^["'`*#\s]+/, "")
		.replace(/["'`*]+$/, "")
		.replace(/\s+/g, " ")
		.split(/[\n.]/)[0] // first sentence only, models love trailing commentary
		.trim();
	// "Here's a name: X", "Session name: X", "The name is X" -> X
	const prefix = /^(here('s| is)? )?((a |the |session )*name(:| is) )/i;
	while (prefix.test(name)) name = name.replace(prefix, "");
	return sentenceCase(name.slice(0, MAX_NAME_LEN).trim());
}

/** "provider/model-id" -> parts, or undefined if malformed. */
export function parseModelRef(ref: string): { provider: string; model: string } | undefined {
	const i = ref.indexOf("/");
	if (i <= 0 || i === ref.length - 1) return undefined;
	return { provider: ref.slice(0, i), model: ref.slice(i + 1) };
}

function extractTextParts(content: unknown): string[] {
	if (typeof content === "string") return [content];
	if (!Array.isArray(content)) return [];
	return content
		.filter((p) => p && typeof p === "object" && (p as { type?: string }).type === "text")
		.map((p) => (p as { text?: string }).text ?? "");
}

/**
 * Render user/assistant messages as a "role: text" transcript for naming.
 * toolResult/tool noise is skipped; each message and the total are capped.
 */
export function buildTranscript(
	entries: SessionEntryLike[],
	maxChars = 4000,
	perMessage = 600,
): string {
	const lines: string[] = [];
	let total = 0;
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const role = entry.message?.role;
		if (role !== "user" && role !== "assistant") continue;
		let text = extractTextParts(entry.message?.content).join(" ").trim();
		if (!text) continue;
		if (text.length > perMessage) text = text.slice(0, perMessage) + "…";
		const line = `${role}: ${text}`;
		if (total + line.length > maxChars) {
			lines.push(line.slice(0, Math.max(0, maxChars - total)));
			break;
		}
		lines.push(line);
		total += line.length + 1;
	}
	return lines.join("\n");
}

/** Prompt for the naming model. */
export function namingPrompt(transcript: string): string {
	return `Below is the start of a coding assistant session. Give the session a short, descriptive name (3-6 words) written as a proper sentence: it starts with a capital letter and ends with a period, like "Fix the flaky auth test." It should capture the general topic of the session. The name will identify the session in a list. Reply with ONLY the name.

<session>
${transcript}
</session>`;
}

/**
 * Fuzzy (subsequence) match score, higher is better. Case-insensitive;
 * bonuses for boundary starts (after / - _ . : space) and consecutive runs,
 * small penalty for gaps. null when `needle` is not a subsequence of `hay`.
 */
export function fuzzyScore(needle: string, hay: string): number | null {
	if (!needle) return 0;
	const n = needle.toLowerCase();
	const h = hay.toLowerCase();
	let score = 0;
	let hi = 0;
	let prev = -2;
	let run = 0;
	for (const ch of n) {
		const idx = h.indexOf(ch, hi);
		if (idx < 0) return null;
		if (idx === prev + 1) {
			run++;
			score += 2 * run;
		} else {
			run = 1;
			score -= Math.min(idx - hi, 10) * 0.1;
		}
		if (idx === 0 || "/-_.: ".includes(h[idx - 1])) score += 5;
		hi = idx + 1;
		prev = idx;
	}
	return score;
}
