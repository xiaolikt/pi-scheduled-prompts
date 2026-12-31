import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { closeSync, existsSync, openSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { assess, root, db, claim, finish, reportProgress, beginExecution, flushResults, isContention } from "./ledger.ts";
import { computeNext, type Sched } from "./schedule.ts";

export const globalScope = "background";
// An enumerable symbol survives object spread without entering JSON or tool responses.
const original = Symbol("original job row");
type Job = Sched & { [original]?: string };
export function jobs(): Job[] {
	return db.prepare("SELECT data FROM jobs").all().map(row => {
		const raw = String(row.data);
		return { ...JSON.parse(raw), [original]: raw };
	});
}

export function saveJob(job: Job) {
	const previous = job[original];
	const { parsed, ...data } = job;
	const next = JSON.stringify({ ...data, revision: randomUUID() });
	const conflict = () => new Error("后台任务已被修改或删除，请刷新任务列表后重试");
	if (previous === undefined) {
		if (job.removed || "revision" in job || !db.prepare("INSERT INTO jobs VALUES(?,?) ON CONFLICT DO NOTHING").run(job.id, next).changes)
			throw conflict();
	} else {
		const result = job.removed
			? db.prepare("DELETE FROM jobs WHERE id=? AND data=?").run(job.id, previous)
			: db.prepare("UPDATE jobs SET data=? WHERE id=? AND data=?").run(next, job.id, previous);
		if (!result.changes) throw conflict();
	}
	job[original] = next;
	// A failed service launch must not undo a concurrent edit or worker claim.
	return () => {
		if (job.removed) return;
		if (previous === undefined) db.prepare("DELETE FROM jobs WHERE id=? AND data=?").run(job.id, next);
		else db.prepare("UPDATE jobs SET data=? WHERE id=? AND data=?").run(previous, job.id, next);
	};
}
export function startWorker(id: string) {
	const unit = "pi-schedule-" + id;
	const compiled = new URL("./dist/worker.js", import.meta.url);
	const entry = existsSync(compiled) ? compiled : new URL("./worker.ts", import.meta.url);
	const active = () => spawnSync("systemctl", ["--user", "is-active", "--quiet", unit]).status === 0;
	if (active()) return;
	const r = spawnSync("systemd-run", ["--user", "--collect", "--quiet", "--service-type=exec", "--property=Restart=on-failure", "--property=RestartSec=10s",
		"--unit=" + unit, "--setenv=PATH=" + process.env.PATH, "--setenv=PI_SCHEDULE_DIR=" + root,
		process.execPath, fileURLToPath(entry), id], {encoding:"utf8"});
	// The unit may have appeared between the check and the launch. A running
	// worker is the goal; a lost race must not roll back the edit that asked for it.
	if (r.status !== 0 && !active()) throw new Error(r.error?.message || r.stderr || "无法启动用户服务");
}
export function runPi(job: Sched, token: string, path = join(root, token + ".log"), onStart?: (pid: number) => void) {
	// Background workers snapshot in the claim transaction. A spawn fallback
	// can spend time waiting for Herdr before launching the actual process.
	if (job.mode !== "background") beginExecution(token, "后台启动中");
	const fd = openSync(path, "a", 0o600);
	let child: ReturnType<typeof spawn>;
	try {
		child = spawn("pi", ["--print", `[scheduled ${job.id}] ${job.prompt}`],
			{ cwd: job.cwd, detached: true, stdio: ["ignore", fd, fd] });
	} finally { closeSync(fd); }
	let timeout: NodeJS.Timeout | undefined;
	let expired = false;
	let grace: Promise<void> | undefined;
	function signalGroup(signal: NodeJS.Signals | 0) {
		if (!child.pid) return false;
		try {
			process.kill(-child.pid, signal);
			return true;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ESRCH") return false;
			if (signal !== 0 && child.exitCode === null && child.signalCode === null) child.kill(signal);
			return false;
		}
	}
	child.once("spawn", () => {
		if (job.timeoutSeconds) timeout = setTimeout(() => {
			expired = true;
			signalGroup("SIGTERM");
			// The group may outlive its leader. Keep the run locked until the
			// group disappears or the grace period expires and we force-stop it.
			grace = (async () => {
				for (let i = 0; i < 50; i++) {
					if (!signalGroup(0)) return;
					await new Promise(resolve => setTimeout(resolve, 100));
				}
				signalGroup("SIGKILL");
			})();
		}, job.timeoutSeconds * 1000);
		reportProgress(token, "后台运行中", child.pid);
		try { onStart?.(child.pid!); }
		catch (err) { console.warn("后台任务启动通知失败", String(err)); }
	});
	return new Promise<string>(resolve => {
		child.once("error", e => resolve("启动失败 " + e.message));
		child.once("exit", async (code, signal) => {
			clearTimeout(timeout);
			await grace;
			resolve(expired ? "执行超时" : code === 0 ? "后台执行完成" : "失败: pi --print 退出 " + (signal ?? code));
		});
	});
}
export async function worker(id: string) {
	for (;;) {
		try {
			await runSchedule(id);
			return;
		} catch (err) {
			if (!isContention(err)) throw err;
			// Reread the persisted cursor after yielding: the claim and advance
			// either committed together or both rolled back.
			await new Promise(resolve => setTimeout(resolve, 250));
		}
	}
}

async function runSchedule(id: string) {
	while (true) {
		if (!flushResults()) {
			await new Promise(resolve => setTimeout(resolve, 5000));
			continue;
		}
		const row = db.prepare("SELECT data FROM jobs WHERE id=?").get(id);
		if (!row) return;
		const job: Sched = JSON.parse(String(row.data));
		const now = Date.now();
		const manual = job.manual;
		if (!manual && (job.paused || job.nextAt == null)) return;
		if (!manual && job.nextAt! > now) {
			await new Promise(resolve => setTimeout(resolve, Math.min(1000, job.nextAt! - now)));
			continue;
		}
		const due = manual ? null : job.nextAt;
		job.manual = false;
		if (!manual) job.nextAt = computeNext(job, now);
		delete job.parsed;
		const token = claim(globalScope, id, due, job.timeoutSeconds ?? 0, job, {
			previous: String(row.data), next: JSON.stringify(job),
		});
		if (!token) {
			await new Promise(resolve => setTimeout(resolve, 250));
			continue;
		}
		if (due != null && now - due > 7200000) { finish(token, "已跳过过期触发"); continue; }
		try {
			const result = await runPi(job, token);
			if (result === "后台执行完成") await assess(token, result);
			else finish(token, result);
		}
		catch (e) { finish(token, String(e)); }
		// Skip periods that elapsed during execution.
		if (job.nextAt != null && job.nextAt <= Date.now()) {
			const before = JSON.stringify(job);
			job.nextAt = computeNext(job, Date.now());
			delete job.parsed;
			db.prepare("UPDATE jobs SET data=? WHERE id=? AND data=?").run(JSON.stringify(job), id, before);
		}
	}
}
