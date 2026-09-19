/**
 * Helpers for the bash-jobs extension. No pi ExtensionAPI here.
 */

export type JobStatus = "running" | "background";

export type Job = {
	id: number;
	command: string;
	pgid?: number;
	startedAt: number;
	status: JobStatus;
};

/** Prepended so we can read the detached shell pid (= pgid) from stderr. */
export const PID_PREFIX = `printf 'PI_BG:%s\\n' "$$" >&2\n`;

export function formatAge(startedAt: number, now = Date.now()): string {
	const s = Math.max(0, Math.floor((now - startedAt) / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m`;
	return `${Math.floor(m / 60)}h`;
}

export function oneLine(cmd: string, max = 60): string {
	const s = cmd.replace(/\s+/g, " ").trim();
	return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

/** Hold bytes until the first line so we can strip `PI_BG:<pid>`. */
export function createMarkerParser() {
	let hold = Buffer.alloc(0);
	let done = false;
	let pgid: number | undefined;
	return {
		get pgid() {
			return pgid;
		},
		push(data: Buffer): Buffer {
			if (done) return data;
			hold = Buffer.concat([hold, data]);
			const nl = hold.indexOf(0x0a);
			if (nl === -1) {
				if (hold.length > 64) return flush();
				return Buffer.alloc(0);
			}
			return takeLine(nl);
		},
		flush,
	};

	function takeLine(nl: number): Buffer {
		done = true;
		const line = hold.subarray(0, nl + 1).toString("utf8");
		const rest = hold.subarray(nl + 1);
		hold = Buffer.alloc(0);
		const m = /^PI_BG:(\d+)\n/.exec(line);
		if (m) {
			const n = Number(m[1]);
			if (n > 1) pgid = n;
			return Buffer.from(rest);
		}
		return Buffer.concat([Buffer.from(line), rest]);
	}

	function flush(): Buffer {
		if (done) return Buffer.alloc(0);
		done = true;
		const out = hold;
		hold = Buffer.alloc(0);
		return out;
	}
}

export function pgidAlive(pgid: number): boolean {
	if (process.platform === "win32" || pgid <= 1) return false;
	try {
		process.kill(-pgid, 0);
		return true;
	} catch {
		return false;
	}
}

export function killPgid(pgid: number, hard = false): void {
	if (process.platform === "win32" || pgid <= 1) return;
	try {
		process.kill(-pgid, hard ? "SIGKILL" : "SIGTERM");
	} catch {
		// already gone
	}
	if (!hard) {
		setTimeout(() => {
			try {
				process.kill(-pgid, "SIGKILL");
			} catch {
				// already gone
			}
		}, 1000);
	}
}

export type PersistedJob = { command: string; pgid: number; startedAt: number };

export function serializeJobs(jobs: Iterable<Job>): PersistedJob[] {
	const out: PersistedJob[] = [];
	for (const j of jobs) {
		if (j.status === "background" && j.pgid) {
			out.push({ command: j.command, pgid: j.pgid, startedAt: j.startedAt });
		}
	}
	return out;
}

export function deserializeJobs(raw: unknown, nextId: () => number): Job[] {
	if (!Array.isArray(raw)) return [];
	const jobs: Job[] = [];
	for (const x of raw) {
		if (!x || typeof x !== "object") continue;
		const rec = x as Record<string, unknown>;
		if (typeof rec.pgid !== "number" || typeof rec.command !== "string") continue;
		jobs.push({
			id: nextId(),
			command: rec.command,
			pgid: rec.pgid,
			startedAt: typeof rec.startedAt === "number" ? rec.startedAt : Date.now(),
			status: "background",
		});
	}
	return jobs;
}
