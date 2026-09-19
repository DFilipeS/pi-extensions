/**
 * Track bash that outlives the tool call (typically `cmd &`) and show it
 * above the editor. /jobs or Ctrl+Shift+J to kill.
 *
 * Pi's bash tool waits or kills on timeout; it does not track leftovers.
 * We wrap bash + `!` commands, read the shell pgid, and keep anything still
 * alive after exec returns. `setsid`/daemonize escape — those start a new
 * session and we cannot see them.
 */
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BashOperations, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createBashToolDefinition, createLocalBashOperations } from "@earendil-works/pi-coding-agent";
import {
	type Job,
	PID_PREFIX,
	createMarkerParser,
	deserializeJobs,
	formatAge,
	killPgid,
	oneLine,
	pgidAlive,
	serializeJobs,
} from "./lib.ts";

const FILE = join(tmpdir(), `pi-bash-jobs-${process.pid}.json`);
const POLL_MS = 2000;

export default function bashJobs(pi: ExtensionAPI) {
	const jobs = new Map<number, Job>();
	let nextId = 1;
	let lastCtx: ExtensionContext | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;

	const ops = wrapOps(createLocalBashOperations());
	pi.registerTool(createBashToolDefinition(process.cwd(), { operations: ops }));

	pi.on("user_bash", (_event, ctx) => {
		lastCtx = ctx;
		return { operations: ops };
	});

	pi.on("session_start", (_event, ctx) => {
		lastCtx = ctx;
		restore();
		persist();
		if (jobs.size) ensurePoll();
		render(ctx);
	});

	pi.on("session_shutdown", (event, ctx) => {
		stopPoll();
		if (event.reason === "quit") {
			for (const j of jobs.values()) {
				if (j.pgid) killPgid(j.pgid, true);
			}
			jobs.clear();
			try {
				unlinkSync(FILE);
			} catch {
				// no file
			}
		} else {
			persist();
		}
		if (ctx.hasUI) ctx.ui.setWidget("bash-jobs", undefined);
	});

	async function pickAndKill(ctx: ExtensionContext) {
		reap();
		const list = [...jobs.values()];
		if (list.length === 0) {
			if (ctx.hasUI) ctx.ui.notify("No bash jobs", "info");
			return;
		}
		const labels = list.map((j) => `${j.status}  ${oneLine(j.command, 70)}  ${formatAge(j.startedAt)}`);
		if (list.length > 1) labels.push("kill all");
		const choice = await ctx.ui.select("Kill bash job", labels);
		if (!choice) return;
		if (choice === "kill all") {
			for (const j of list) killJob(j);
		} else {
			const i = labels.indexOf(choice);
			const job = list[i];
			if (job) killJob(job);
		}
		reap();
		render(ctx);
	}

	pi.registerCommand("jobs", {
		description: "List or kill background bash jobs",
		getArgumentCompletions: (prefix: string) => {
			const items = [{ value: "kill", label: "kill all" }];
			const filtered = items.filter((i) => i.value.startsWith(prefix));
			return filtered.length ? filtered : null;
		},
		handler: async (args, ctx) => {
			lastCtx = ctx;
			if (args.trim() === "kill") {
				for (const j of jobs.values()) killJob(j);
				reap();
				render(ctx);
				if (ctx.hasUI) ctx.ui.notify("Killed all bash jobs", "info");
				return;
			}
			await pickAndKill(ctx);
		},
	});

	pi.registerShortcut("ctrl+shift+j", {
		description: "List or kill background bash jobs",
		handler: async (ctx) => {
			lastCtx = ctx;
			await pickAndKill(ctx);
		},
	});

	function wrapOps(local: BashOperations): BashOperations {
		return {
			exec: async (command, cwd, options) => {
				const job: Job = {
					id: nextId++,
					command,
					startedAt: Date.now(),
					status: "running",
				};
				jobs.set(job.id, job);
				ensurePoll();
				render(lastCtx);
				const parser = createMarkerParser();
				const onData = (data: Buffer) => {
					const rest = parser.push(data);
					if (parser.pgid && !job.pgid) job.pgid = parser.pgid;
					if (rest.length) options.onData(rest);
				};
				try {
					return await local.exec(PID_PREFIX + command, cwd, { ...options, onData });
				} finally {
					const tail = parser.flush();
					if (tail.length) options.onData(tail);
					if (parser.pgid) job.pgid = parser.pgid;
					if (job.pgid && pgidAlive(job.pgid)) job.status = "background";
					else jobs.delete(job.id);
					persist();
					render(lastCtx);
				}
			},
		};
	}

	function killJob(job: Job) {
		if (job.pgid) killPgid(job.pgid);
		else jobs.delete(job.id);
	}

	function reap() {
		for (const j of jobs.values()) {
			if (j.status === "background" && (!j.pgid || !pgidAlive(j.pgid))) jobs.delete(j.id);
		}
	}

	function persist() {
		try {
			writeFileSync(FILE, JSON.stringify(serializeJobs(jobs.values())));
		} catch {
			// tmpfs full or similar
		}
	}

	function restore() {
		try {
			const loaded = deserializeJobs(JSON.parse(readFileSync(FILE, "utf8")), () => nextId++);
			for (const j of loaded) {
				if (j.pgid && pgidAlive(j.pgid)) jobs.set(j.id, j);
			}
		} catch {
			// no file / corrupt
		}
	}

	function ensurePoll() {
		if (timer) return;
		timer = setInterval(() => {
			const before = jobs.size;
			reap();
			if (jobs.size !== before) persist();
			render(lastCtx);
			if (jobs.size === 0) stopPoll();
		}, POLL_MS);
	}

	function stopPoll() {
		if (!timer) return;
		clearInterval(timer);
		timer = undefined;
	}

	function render(ctx: ExtensionContext | undefined) {
		if (!ctx?.hasUI) return;
		reap();
		const list = [...jobs.values()];
		if (list.length === 0) {
			ctx.ui.setWidget("bash-jobs", undefined);
			return;
		}
		const theme = ctx.ui.theme;
		ctx.ui.setWidget(
			"bash-jobs",
			list.map((j, i) => {
				const tag = j.status === "running" ? theme.fg("accent", "run") : theme.fg("warning", "bg");
				const pad = i === 0 ? theme.fg("accent", "● bash ") : "       ";
				const hint = i === list.length - 1 ? theme.fg("dim", "  /jobs") : "";
				return `${pad}${tag} ${oneLine(j.command)} ${theme.fg("dim", formatAge(j.startedAt))}${hint}`;
			}),
		);
	}
}
