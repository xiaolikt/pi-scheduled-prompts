import { spawn } from "node:child_process";
import { join } from "node:path";
import { closeSync, openSync } from "node:fs";
import { root, reportProgress, beginExecution } from "./ledger.ts";
import type { Sched } from "./schedule.ts";

export function runPi(job: Sched, token: string, path = join(root, token + ".log"), onStart?: (pid: number) => void) {
	beginExecution(token, "后台启动中");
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
