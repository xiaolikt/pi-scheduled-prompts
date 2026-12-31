import { jobs, startWorker } from "./background.ts";
import { db, globalBoot, replayResults } from "./ledger.ts";

// A boot may reuse the previous worker's PID. Never resume an interrupted
// execution blindly: it may have already performed an external action.
export function restore(start = startWorker) {
	replayResults();
	if (globalBoot) {
		db.prepare(`UPDATE runs SET ended=?,status='系统重启，业务结果未知'
			WHERE ended IS NULL AND token IN (SELECT token FROM checks WHERE boot<>? AND boot<>'')`)
			.run(Date.now(), globalBoot);
	}
	const failed: string[] = [];
	for (const task of jobs()) {
		if (task.removed || (!task.manual && (task.paused || task.nextAt == null))) continue;
		try { start(task.id); }
		catch (err) {
			console.error("后台任务恢复失败", task.id, String(err));
			failed.push(task.id);
		}
	}
	if (failed.length) throw new Error("未恢复的任务 " + failed.join(", "));
}
