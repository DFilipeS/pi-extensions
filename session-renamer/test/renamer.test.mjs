// node --test — unit tests for session-renamer/lib.ts. No pi runtime needed.
import test from "node:test";
import assert from "node:assert/strict";
import { buildTranscript, fuzzyScore, namingPrompt, parseModelRef, sanitizeName, sentenceCase, MAX_NAME_LEN } from "../lib.ts";

// --- sanitizeName ---

test("sanitizeName: plain name becomes a sentence", () => {
	assert.equal(sanitizeName("fix flaky auth test"), "Fix flaky auth test.");
});

test("sanitizeName: strips quotes, backticks, leading punctuation", () => {
	assert.equal(sanitizeName('"fix auth test"'), "Fix auth test.");
	assert.equal(sanitizeName("`rename session`"), "Rename session.");
	assert.equal(sanitizeName("**fix auth test**"), "Fix auth test.");
});

test("sanitizeName: first sentence only, drops trailing commentary", () => {
	assert.equal(sanitizeName("Fix auth middleware. I hope this helps!"), "Fix auth middleware.");
});

test("sanitizeName: collapses whitespace and newlines", () => {
	assert.equal(sanitizeName("  fix\n\n  the   auth   test  "), "Fix the auth test.");
});

test("sanitizeName: strips conversational prefixes", () => {
	assert.equal(sanitizeName("Here's a name: fix auth test"), "Fix auth test.");
	assert.equal(sanitizeName("Session name: fix auth test"), "Fix auth test.");
	assert.equal(sanitizeName("Name: fix auth test"), "Fix auth test.");
});

test("sanitizeName: does not mangle names starting with name-like words", () => {
	assert.equal(sanitizeName("namespaces refactor"), "Namespaces refactor.");
});

test("sanitizeName: keeps existing terminal punctuation, capitalizes", () => {
	assert.equal(sanitizeName("fixes the bug!"), "Fixes the bug!");
	assert.equal(sanitizeName("already capitalized."), "Already capitalized.");
});

test("sanitizeName: caps length", () => {
	const long = "a".repeat(200);
	assert.ok(sanitizeName(long).length <= MAX_NAME_LEN + 1); // +1 for appended period
});

test("sanitizeName: empty input -> empty string", () => {
	assert.equal(sanitizeName(""), "");
	assert.equal(sanitizeName('""'), "");
});

// --- sentenceCase ---

test("sentenceCase: capitalizes and adds period", () => {
	assert.equal(sentenceCase("fix the bug"), "Fix the bug.");
	assert.equal(sentenceCase("a"), "A.");
});

test("sentenceCase: keeps existing terminal punctuation", () => {
	assert.equal(sentenceCase("Fixes it!"), "Fixes it!");
	assert.equal(sentenceCase("done."), "Done.");
});

test("sentenceCase: empty stays empty", () => {
	assert.equal(sentenceCase(""), "");
});

// --- parseModelRef ---

test("parseModelRef: valid ref", () => {
	assert.deepEqual(parseModelRef("zai/glm-4.5-flash"), { provider: "zai", model: "glm-4.5-flash" });
});

test("parseModelRef: rejects malformed refs", () => {
	assert.equal(parseModelRef(""), undefined);
	assert.equal(parseModelRef("noprovider"), undefined);
	assert.equal(parseModelRef("/model"), undefined);
	assert.equal(parseModelRef("provider/"), undefined);
});

// --- buildTranscript ---

const user = (text) => ({
	type: "message",
	message: { role: "user", content: text },
});

test("buildTranscript: renders user and assistant messages", () => {
	const out = buildTranscript([
		user("fix the login bug"),
		{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Reading auth.ts" }] } },
	]);
	assert.equal(out, "user: fix the login bug\nassistant: Reading auth.ts");
});

test("buildTranscript: skips tool results and non-messages", () => {
	const out = buildTranscript([
		{ type: "message", message: { role: "toolResult", content: [{ type: "text", text: "junk" }] } },
		{ type: "compaction" },
		user("hello"),
	]);
	assert.equal(out, "user: hello");
});

test("buildTranscript: caps each message", () => {
	const long = "x".repeat(1000);
	const out = buildTranscript([user(long)], 4000, 100);
	assert.ok(out.length <= "user: ".length + 101);
	assert.ok(out.endsWith("…"));
});

test("buildTranscript: caps the total", () => {
	const entries = Array.from({ length: 50 }, (_, i) => user(`message number ${i}`));
	const out = buildTranscript(entries, 200);
	assert.ok(out.length <= 200);
});

test("buildTranscript: ignores text blocks from other content types", () => {
	const out = buildTranscript([
		{ type: "message", message: { role: "assistant", content: [{ type: "thinking", text: "hidden" }, { type: "text", text: "visible" }] } },
	]);
	assert.equal(out, "assistant: visible");
});

// --- fuzzyScore ---

test("fuzzyScore: empty needle matches everything", () => {
	assert.equal(fuzzyScore("", "anything"), 0);
});

test("fuzzyScore: subsequence match", () => {
	assert.ok(fuzzyScore("zglm4", "zai/glm-4.7") !== null);
});

test("fuzzyScore: rejects non-subsequence", () => {
	assert.equal(fuzzyScore("xglm", "zai/glm-4.7"), null);
	assert.equal(fuzzyScore("glm47x", "zai/glm-4.7"), null);
});

test("fuzzyScore: case-insensitive", () => {
	assert.ok(fuzzyScore("GLM", "zai/glm-4.7") !== null);
});

test("fuzzyScore: boundary and consecutive beats scattered", () => {
	// "glm" as a clean run at a boundary should beat the same letters scattered
	const clean = fuzzyScore("glm", "zai/glm-4.7");
	const scattered = fuzzyScore("glm", "great-lamp-mode"); // g r e a t - l a m p: g,l,m scattered? g(0) l(6) m(9)
	assert.ok(clean !== null && scattered !== null && clean > scattered);
});

test("fuzzyScore: ranks best match first", () => {
	const items = ["fireworks/models/deepseek-v4", "zai/glm-4.7", "zai/glm-4.6-flash"];
	const ranked = items
		.map((i) => ({ i, s: fuzzyScore("zglm47", i) }))
		.filter((x) => x.s !== null)
		.sort((a, b) => (b.s ?? 0) - (a.s ?? 0));
	assert.equal(ranked[0]?.i, "zai/glm-4.7");
});


test("namingPrompt: embeds transcript", () => {
	const p = namingPrompt("user: hi");
	assert.ok(p.includes("user: hi"));
	assert.ok(p.includes("ONLY"));
});
