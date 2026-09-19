// node --test — unit tests for bash-jobs/lib.ts. No pi runtime needed.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
	createMarkerParser,
	deserializeJobs,
	formatAge,
	killPgid,
	oneLine,
	pgidAlive,
	serializeJobs,
} from "../lib.ts";

test("formatAge: seconds, minutes, hours", () => {
	const t = 1_000_000;
	assert.equal(formatAge(t, t + 4000), "4s");
	assert.equal(formatAge(t, t), "0s");
	assert.equal(formatAge(t, t + 60_000), "1m");
	assert.equal(formatAge(t, t + 3_600_000), "1h");
});

test("oneLine: collapses whitespace and truncates", () => {
	assert.equal(oneLine("npm   run\n  dev"), "npm run dev");
	assert.equal(oneLine("a".repeat(70), 10), "aaaaaaaaa…");
});

test("createMarkerParser: strips PI_BG line and captures pgid", () => {
	const p = createMarkerParser();
	const rest = p.push(Buffer.from("PI_BG:4321\nhello"));
	assert.equal(p.pgid, 4321);
	assert.equal(rest.toString(), "hello");
});

test("createMarkerParser: handles split chunks", () => {
	const p = createMarkerParser();
	assert.equal(p.push(Buffer.from("PI_BG:12")).length, 0);
	const rest = p.push(Buffer.from("99\nmore"));
	assert.equal(p.pgid, 1299);
	assert.equal(rest.toString(), "more");
});

test("createMarkerParser: forwards output when marker is absent", () => {
	const p = createMarkerParser();
	const rest = p.push(Buffer.from("not a marker\noutput"));
	assert.equal(p.pgid, undefined);
	assert.equal(rest.toString(), "not a marker\noutput");
});

test("createMarkerParser: later chunks pass through after first line", () => {
	const p = createMarkerParser();
	p.push(Buffer.from("PI_BG:9\n"));
	const rest = p.push(Buffer.from("chunk2"));
	assert.equal(rest.toString(), "chunk2");
});

test("serialize/deserialize roundtrip keeps background jobs with pgid", () => {
	const jobs = [
		{ id: 1, command: "sleep 1", pgid: 42, startedAt: 10, status: "background" },
		{ id: 2, command: "ls", startedAt: 11, status: "running" },
	];
	let n = 100;
	const loaded = deserializeJobs(serializeJobs(jobs), () => n++);
	assert.deepEqual(loaded, [
		{ id: 100, command: "sleep 1", pgid: 42, startedAt: 10, status: "background" },
	]);
});

test("deserializeJobs: junk input is empty", () => {
	assert.deepEqual(deserializeJobs(null, () => 1), []);
	assert.deepEqual(deserializeJobs("nope", () => 1), []);
	assert.deepEqual(deserializeJobs([{ pgid: "x" }], () => 1), []);
});

test("pgidAlive / killPgid roundtrip", async () => {
	if (process.platform === "win32") return;
	const child = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
	const pid = child.pid;
	assert.ok(pid);
	child.unref();
	try {
		assert.equal(pgidAlive(pid), true);
		killPgid(pid, true);
		for (let i = 0; i < 40; i++) {
			if (!pgidAlive(pid)) break;
			await new Promise((r) => setTimeout(r, 50));
		}
		assert.equal(pgidAlive(pid), false);
	} finally {
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			// already dead
		}
	}
});
