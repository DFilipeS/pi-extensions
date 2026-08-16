/**
 * Session renamer extension for pi.
 *
 * Gives sessions meaningful names via a small model call, so /resume shows
 * "Fixes the flaky auth test." instead of a wall of skill-invocation text.
 *
 * - Auto-names after the first user <-> assistant exchange (agent_settled).
 * - /renamer-settings  configure: auto-name on/off, naming model,
 *                      regenerate now (config persists to
 *                      ~/.pi/agent/session-renamer.json)
 * Manual naming stays with pi's built-in /name.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import { getAgentDir, getSettingsListTheme } from "@earendil-works/pi-coding-agent";
import { Container, type SelectItem, SelectList, type SettingItem, SettingsList, Text } from "@earendil-works/pi-tui";
import { buildTranscript, fuzzyScore, namingPrompt, parseModelRef, sanitizeName } from "./lib.ts";

type Config = { auto: boolean; model: string };
const DEFAULTS: Config = { auto: true, model: "" };
const CONFIG_PATH = join(getAgentDir(), "session-renamer.json");

function loadConfig(): Config {
	try {
		return { ...DEFAULTS, ...JSON.parse(readFileSync(CONFIG_PATH, "utf8")) };
	} catch {
		return { ...DEFAULTS };
	}
}

function saveConfig(config: Config): void {
	try {
		writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + "\n");
	} catch {
		// read-only home or similar; config just won't persist
	}
}

type NotifyType = "info" | "warning" | "error";
const notify = (ctx: ExtensionContext, m: string, t: NotifyType) => {
	if (ctx.hasUI) ctx.ui.notify(m, t);
};

export default function sessionRenamer(pi: ExtensionAPI) {
	let config = loadConfig();
	let autoDone = false;

	function resolveModel(ctx: ExtensionContext): Model<any> | undefined {
		const ref = parseModelRef(config.model);
		if (ref) {
			const m = ctx.modelRegistry.find(ref.provider, ref.model);
			if (m) return m;
		}
		return ctx.model;
	}

	async function generateName(ctx: ExtensionContext, transcript: string): Promise<string> {
		const model = resolveModel(ctx);
		if (!model) throw new Error("no model available");
		const response = await ctx.modelRegistry.complete(
			model,
			{
				messages: [
					{
						role: "user",
						content: [{ type: "text", text: namingPrompt(transcript) }],
						timestamp: Date.now(),
					},
				],
			},
			// generous ceiling: models that think anyway burn tokens before the name
			{ maxTokens: 1024, cacheRetention: "none", signal: AbortSignal.timeout(30_000) },
		);
		return sanitizeName(
			response.content
				.filter((c): c is { type: "text"; text: string } => c.type === "text")
				.map((c) => c.text)
				.join(" "),
		);
	}

	async function renameFrom(ctx: ExtensionContext, maxChars: number) {
		const FRAMES = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
		const animated = ctx.mode === "tui";
		if (ctx.hasUI) {
			if (animated) {
				ctx.ui.setWidget(
					"renamer",
					(tui, theme) => {
						let frame = 0;
						const timer = setInterval(() => {
							frame = (frame + 1) % FRAMES.length;
							tui.requestRender();
						}, 100);
						return {
							render: () => [theme.fg("accent", `${FRAMES[frame]} Renaming session…`)],
							invalidate: () => {},
							dispose: () => clearInterval(timer),
						};
					},
					{ placement: "aboveEditor" },
				);
			} else {
				ctx.ui.setStatus("renamer", "Renaming session…");
			}
		}
		const transcript = buildTranscript(ctx.sessionManager.getBranch(), maxChars);
		try {
			const name = await generateName(ctx, transcript);
			if (!name) {
				notify(ctx, "Renamer model returned an empty name", "warning");
				return;
			}
			pi.setSessionName(name);
			notify(ctx, `Session renamed: ${name}`, "info");
		} catch (err) {
			notify(ctx, `Renaming failed: ${err instanceof Error ? err.message : String(err)}`, "error");
		} finally {
			if (ctx.hasUI) {
				if (animated) ctx.ui.setWidget("renamer", undefined);
				else ctx.ui.setStatus("renamer", undefined);
			}
		}
	}

	pi.on("agent_settled", async (_event, ctx) => {
		if (!config.auto || autoDone || pi.getSessionName()) return;
		const users = ctx.sessionManager
			.getBranch()
			.filter((e) => e.type === "message" && e.message?.role === "user");
		if (users.length !== 1) return; // only the very first exchange, never resumed sessions
		autoDone = true;
		await renameFrom(ctx, 4000);
	});

	const DEFAULT_MODEL_LABEL = "(session default)";

	pi.registerCommand("renamer-settings", {
		description: "Configure auto-naming, naming model, or regenerate the session name",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") {
				notify(ctx, "/renamer-settings requires TUI mode", "error");
				return;
			}
			const models = ctx.modelRegistry
				.getAvailable()
				.map((m: { provider: string; id: string }) => `${m.provider}/${m.id}`)
				.sort();

			await ctx.ui.custom((_tui, theme, _kb, done) => {
				const items: SettingItem[] = [
					{
						id: "auto",
						label: "Auto-name",
						description: "Rename the session automatically after the first exchange",
						currentValue: config.auto ? "on" : "off",
						values: ["on", "off"],
					},
					{
						id: "model",
						label: "Model",
						description: "Model that generates the names",
						currentValue: config.model || DEFAULT_MODEL_LABEL,
						// Enter opens the picker page; its done(value) returns here.
						submenu: (current, submenuDone) => {
							const pickerItems: SelectItem[] = [
								{ value: "", label: DEFAULT_MODEL_LABEL, description: "use the model the session is already running" },
								...models.map((m) => ({ value: m, label: m })),
							];
							const selectList = new SelectList(pickerItems, 12, {
								selectedPrefix: (t) => theme.fg("accent", t),
								selectedText: (t) => theme.fg("accent", t),
								description: (t) => theme.fg("muted", t),
								scrollInfo: (t) => theme.fg("dim", t),
								noMatch: (t) => theme.fg("warning", t),
							});
							const pre = pickerItems.findIndex((i) => i.label === current);
							if (pre >= 0) selectList.setSelectedIndex(pre);
							selectList.onSelect = (item) => submenuDone(item.value === "" ? DEFAULT_MODEL_LABEL : item.value);
							selectList.onCancel = () => submenuDone(undefined);
							// SelectList#setFilter is prefix-only; swap it for a fuzzy, score-ranked filter.
							// ponytail: reaches into TS-private fields (runtime-visible); drop if pi grows native fuzzy search
							selectList.setFilter = (f: string) => {
								const inner = selectList as unknown as {
									filteredItems: SelectItem[];
									selectedIndex: number;
								};
								const scored = pickerItems
									.map((item) => ({ item, score: fuzzyScore(f, item.label) }))
									.filter((x): x is { item: SelectItem; score: number } => x.score !== null);
								if (f) scored.sort((a, b) => b.score - a.score); // stable: ties keep registry order
								inner.filteredItems = scored.map((x) => x.item);
								inner.selectedIndex = 0;
							};
							let filter = "";
							return {
								render: (width: number) => [
									theme.fg("dim", `filter: ${filter}▏  (type to filter, esc back)`),
									...selectList.render(width),
								],
								invalidate: () => selectList.invalidate(),
								handleInput: (data: string) => {
									// printable chars filter; DEL (0x7f) backspaces; rest goes to the list
									if (data === "\x7f") {
										filter = filter.slice(0, -1);
									} else if (data.length === 1 && data >= " ") {
										filter += data;
									} else {
										selectList.handleInput(data);
										return;
									}
									selectList.setFilter(filter);
								},
							};
						},
					},
				];
				items.push({
					id: "regen",
					label: "Regenerate name",
					description: "Rename the session now, from the full conversation",
					currentValue: "",
					// single-value item: Enter fires onChange below, which closes the modal
					// first (so the spinner renders outside the dialog) and runs the rename
					values: [""],
				});

				const settingsList = new SettingsList(
					items,
					4,
					getSettingsListTheme(),
					(id, newValue) => {
						if (id === "regen") {
							done(undefined); // close the whole settings modal
							void renameFrom(ctx, 8000);
							return;
						}
						if (id === "auto") config.auto = newValue === "on";
						else config.model = newValue === DEFAULT_MODEL_LABEL ? "" : newValue;
						saveConfig(config);
					},
					() => done(undefined),
				);
				const container = new Container();
				container.addChild(new Text(theme.fg("accent", theme.bold("Session renamer")), 1, 1));
				container.addChild(settingsList);
				return {
					render: (w: number) => container.render(w),
					invalidate: () => container.invalidate(),
					handleInput: (data: string) => settingsList.handleInput(data),
				};
			});
		},
	});
}
