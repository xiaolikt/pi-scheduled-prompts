import { DatabaseSync } from "node:sqlite";
import { snapshot, verify, type Verification } from "./verify.ts";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";

export const globalBoot = (() => {
	try { return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(); }
	catch { return ""; }
})();
export const root = process.env.PI_SCHEDULE_DIR || join(homedir(), ".pi", "agent", "scheduled-prompts");
mkdirSync(root, { recursive: true, mode: 0o700 });
export const db = new DatabaseSync(join(root, "tasks.sqlite"));
db.exec(`
 PRAGMA busy_timeout=5000;
 CREATE TABLE IF NOT EXISTS runs(
 token TEXT PRIMARY KEY, scope TEXT, task TEXT, due INTEGER, started INTEGER,
 ended INTEGER, owner INTEGER, status TEXT, seconds INTEGER, UNIQUE(scope,task,due)
 );
 CREATE INDEX IF NOT EXISTS recent ON runs(scope,task,started);
 CREATE UNIQUE INDEX IF NOT EXISTS active ON runs(scope,task) WHERE ended IS NULL;
 CREATE TABLE IF NOT EXISTS checks(token TEXT PRIMARY KEY, rule TEXT NOT NULL, boot TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, data TEXT NOT NULL);
`);

type Result = { status: string; ended: number; expected?: string };
const pending = new Map<string, Result>();
let retryTimer: NodeJS.Timeout | undefined;

function storeResult(token: string, result: Result) {
	db.prepare(`UPDATE runs SET status=CASE WHEN status='执行超时，正在中止' THEN '执行超时' ELSE ? END,
		ended=? WHERE token=? AND ended IS NULL AND (? IS NULL OR status=?)`)
		.run(result.status, result.ended, token, result.expected ?? null, result.expected ?? null);
}

// Retry only the final write. Re-running the prompt or the verifier may
// duplicate external side effects. Keep the original completion timestamp.
export function flushResults() {
	for (const [token, result] of pending) {
		try {
			storeResult(token, result);
			pending.delete(token);
		} catch {
			// Retain the lock and retry on the next timer or scheduler tick.
		}
	}
	if (!pending.size && retryTimer) {
		clearInterval(retryTimer);
		retryTimer = undefined;
	}
	return !pending.size;
}
export function finish(token: string, status: string, expected?: string) {
	const result = { status, ended: Date.now(), expected };
	try {
		storeResult(token, result);
		pending.delete(token);
	} catch (err) {
		if (!pending.has(token) || pending.get(token)?.expected) pending.set(token, result);
		retryTimer ??= setInterval(flushResults, 5000).unref();
		console.warn("定时任务结果暂未写入，将重试", String(err));
	}
}
export function progress(token: string, status: string, owner = process.pid) {
	db.prepare("UPDATE runs SET status=?,owner=? WHERE token=? AND ended IS NULL").run(status, owner, token);
}

type Evidence = { verify?: Verification; cwd: string };
export function beginExecution(token: string, status: string, expected?: string) {
	const row = db.prepare(`SELECT rule,seconds,status FROM runs JOIN checks USING(token)
		WHERE token=? AND ended IS NULL`).get(token);
	if (!row || (expected && row.status !== expected)) return;
	const queued = row.rule ? JSON.parse(String(row.rule)) : undefined;
	const rule = queued?.pending ? snapshot(queued.verify, queued.cwd)
		: queued?.rule ? snapshot(queued.rule, process.cwd()) : "";
	db.exec("BEGIN IMMEDIATE");
	try {
		const result = db.prepare(`UPDATE runs SET started=?,owner=?,status=?
			WHERE token=? AND ended IS NULL AND status=?`).run(Date.now(), process.pid, status, token, row.status);
		if (!result.changes) {
			db.exec("ROLLBACK");
			return;
		}
		if (!db.prepare("UPDATE checks SET rule=? WHERE token=?").run(rule, token).changes)
			throw new Error("验收记录已丢失");
		db.exec("COMMIT");
		return Number(row.seconds);
	} catch (err) {
		if (db.isTransaction) db.exec("ROLLBACK");
		throw err;
	}
}
export function history(scope: string, id: string, limit = 20, offset = 0) {
	recover(scope, id);
	return db.prepare("SELECT token,due,started,ended,status FROM runs WHERE scope=? AND task=? ORDER BY rowid DESC LIMIT ? OFFSET ?")
		.all(scope, id, limit, offset);
}
function recover(scope: string, id: string) {
	if (pending.size) flushResults();
	const prev = db.prepare("SELECT token,owner FROM runs WHERE scope=? AND task=? AND ended IS NULL").get(scope, id);
	if (prev && !pending.has(String(prev.token))) {
		try { process.kill(Number(prev.owner), 0); }
		catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ESRCH") finish(String(prev.token), "执行进程已退出，结果未知");
		}
	}
}
export function claim(
	scope: string, id: string, due: number | null, seconds: number,
	job?: Evidence,
	transition?: { previous: string; next: string },
) {
	recover(scope, id);
	const token = randomUUID();
	const rule = transition ? snapshot(job?.verify, job?.cwd ?? process.cwd())
		: job?.verify ? JSON.stringify({pending:true, verify:job.verify, cwd:job.cwd}) : "";
	db.exec("BEGIN IMMEDIATE");
	try {
		// Commit the job cursor, its run and its evidence snapshot together.
		// A concurrent edit invalidates this worker's copy of the schedule.
		if (transition) {
			const updated = db.prepare("UPDATE jobs SET data=? WHERE id=? AND data=?")
				.run(transition.next, id, transition.previous);
			if (!updated.changes) {
				db.exec("ROLLBACK");
				return;
			}
		}
		const change = db.prepare("INSERT INTO runs VALUES(?,?,?,?,?,NULL,?,?,?) ON CONFLICT DO NOTHING")
			.run(token, scope, id, due, Date.now(), process.pid, "已提交", seconds);
		if (change.changes) {
			db.prepare("INSERT INTO checks VALUES(?,?,?)").run(token,rule,globalBoot);
		} else if (transition) {
			// A previously committed occurrence may advance a stale cursor. A
			// different active run must not consume this occurrence.
			const duplicate = due != null && db.prepare("SELECT 1 FROM runs WHERE scope=? AND task=? AND due=?")
				.get(scope, id, due);
			if (!duplicate) {
				db.exec("ROLLBACK");
				return;
			}
		}
		db.exec("COMMIT");
		return change.changes ? token : undefined;
	} catch (err) {
		if (db.isTransaction) db.exec("ROLLBACK");
		throw err;
	}
}

// Only the receiving Pi process knows when an interactive turn ends. The
// original acceptance rule is stored at dispatch, before any output exists.
export function assess(token: string, execution: string): string | Promise<string> {
	let row;
	try {
		row = db.prepare("SELECT rule,started,status FROM runs JOIN checks USING(token) WHERE token=? AND ended IS NULL").get(token);
	} catch {
		const status = execution + " · 验收信息不可读，结果未知";
		finish(token, status);
		return status;
	}
	const done = (result: string) => {
		const status = execution + " · " + result;
		finish(token, status);
		return status;
	};
	if (row?.status === "执行超时，正在中止") { finish(token, "执行超时"); return "执行超时"; }
	if (!row?.rule) return done("业务结果未验证");
	try {
		if (JSON.parse(String(row.rule)).pending) return done("业务验收失败：缺少执行开始时的快照");
		progress(token, "业务验收中");
		const result = verify(String(row.rule), root, token, Number(row.started));
		if (typeof result === "string") return done(result);
		return result.then(done, () => done("业务验收失败：检查程序异常"));
	} catch {
		return done("业务验收失败：无法读取或解析验收文件");
	}
}
