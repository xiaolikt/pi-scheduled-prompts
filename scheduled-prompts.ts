import { setTimeout as setDeadline } from "node:timers";
/**
 * pi-scheduled-prompts — 定时向「当前 pi 会话」注入 prompt，或定时新开一个 pi 会话执行 prompt。
 * https://github.com/xiaolikt/pi-scheduled-prompts
 *
 * 用 /sched help 查看全部用法：
 *   /sched add 15m -- 检查一下构建状态        # 每 15 分钟把 prompt 注入本会话
 *   /sched add "0 9 * * 1-5" -- 写每日晨报     # 工作日 9 点注入（5 段 cron）
 *   /sched spawn "0 18 * * 5" -- 整理本周 changelog  # 到点新开一个 pi 会话去跑
 *   /sched list / run s1 / pause / resume / rm
 *
 * 任务保存在会话文件里（custom entry，不进模型上下文），重启 pi 后 /resume 回来继续。
 * 注入模式要求本 pi 进程保持运行（放在 Herdr 标签页里即可，关窗也在跑）。
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import { globalScope, jobs, saveJob, startWorker, runPi } from "./background.ts";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const STATUS_MS = 5_000;
const CATCH_UP_MS = 2 * 60 * 60 * 1000; // 错过超过 2 小时的触发直接跳到下一次
const ENTRY = "scheduled-prompt";

// ---------- 类型 ----------

import { parseSpec, computeNext, type Sched } from "./schedule.ts";
export { parseSpec };
import { validateVerification, type Verification } from "./verify.ts";
import { assess, root, claim, finish, history, progress, beginExecution, flushResults, reportProgress, replayResults, isContention, skip } from "./ledger.ts";
// Pass timeout settings to the receiving Pi independently of the SQLite
// writer. The prompt carries only a random identifier, never a trusted
// duration. Unlink is the single-consumer claim shared with the sender.
function handoffPath(token: string) {
	return join(root, "herdr-" + token + ".json");
}

function takeHandoff(token: string) {
	try {
		const path = handoffPath(token);
		const ticket = JSON.parse(readFileSync(path, "utf8"));
		unlinkSync(path);
		if (Number.isInteger(ticket.seconds) && ticket.seconds >= 0 && ticket.seconds <= 604800 &&
			ticket.expires >= Date.now()) return Number(ticket.seconds);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.warn("Herdr 启动信息读取失败", String(err));
	}
	return undefined;
}

function discardHandoff(token: string) {
	try { unlinkSync(handoffPath(token)); return true; }
	catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.warn("Herdr 启动信息清理失败", String(err));
		return false;
	}
}

// ---------- 格式化 ----------

function fmtRelative(ms: number): string {
	if (ms < 0) return "现在";
	const sec = Math.round(ms / 1000);
	if (sec < 60) return `${sec}s`;
	const min = Math.round(sec / 60);
	if (min < 60) return `${min}m`;
	const hr = Math.floor(min / 60);
	if (hr < 24) return `${hr}h${min % 60 ? ` ${min % 60}m` : ""}`;
	return `${Math.floor(hr / 24)}d`;
}

function fmtClock(ts: number): string {
	const d = new Date(ts);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function summarize(text: string, len = 24): string {
	const one = text.replace(/\s+/g, " ").trim();
	return one.length > len ? `${one.slice(0, len)}…` : one;
}

// ---------- 扩展主体 ----------

export default function (pi: ExtensionAPI) {
	const schedules = new Map<string, Sched>();
	// Short IDs are local to a branch. Keep the mapping for tombstones so
	// /sched logs can still read a removed task's records.
	const identities = new Map<string, string>();
	function scope(id: string) {
		if (id.startsWith("b")) return globalScope;
		const session = liveCtx!.sessionManager.getSessionId();
		const key = identities.get(id);
		return key ? session + "/" + key : session;
	}
	const blockedUntil = new WeakMap<Sched, number>();
	const tokens = new WeakMap<Sched, string>();
	const deadlines = new Map<string, ReturnType<typeof setTimeout>>();
	const timedOut = new Set<string>();
	let remote: string | undefined;
	function watch(token: string, seconds?: number) {
		if (!seconds || deadlines.has(token)) return;
		deadlines.set(token, setDeadline(() => {
			timedOut.add(token);
			try { liveCtx?.abort(); }
			catch (err) { notify("中止任务失败: " + String(err), "error"); }
			// abort() may synchronously fire agent_end and complete this run.
			if (timedOut.has(token)) reportProgress(token, "执行超时，正在中止");
		}, seconds * 1000));
	}
	function complete(token: string, status: string) {
		clearTimeout(deadlines.get(token));
		deadlines.delete(token);
		finish(token, timedOut.delete(token) ? "执行超时" : status);
	}
	function release(s: Sched, status: string) {
		const token = tokens.get(s);
		if (token) complete(token, status);
		tokens.delete(s);
	}
	function resetInjections() {
		for (const s of injections.keys()) release(s, "会话切换，结果未知");
		injections.clear();
		if (remote) complete(remote, "Herdr 会话关闭，结果未知");
		remote = undefined;
	}
	const running = new Set<Sched>();
	const injections = new Map<Sched, { text: string; started: boolean; sent: number }>();
	let counter = 1;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let liveCtx: ExtensionContext | undefined;
	let pendingPersist = false; // 会话文件尚未建立时添加过任务，首条消息落地后补写

	const notify = (msg: string, level: "info" | "warning" | "error" = "info") => {
		try {
			liveCtx?.ui.notify(msg, level);
		} catch {
			/* no UI */
		}
	};

	function persist(s: Sched) {
		// 追加一条 custom entry（不进模型上下文）；重建时同 id 最后一条生效
		const { parsed, ...data } = s;
		pi.appendEntry(ENTRY, data);
		// 全新会话还没落盘时，appendEntry 只进内存：标记，首条真实消息后补写
		if (!liveCtx?.sessionManager?.getSessionFile()) pendingPersist = true;
	}

	function repersistIfNeeded(ctx: ExtensionContext) {
		if (!pendingPersist) return;
		if (!ctx.sessionManager.getSessionFile()) return;
		for (const s of schedules.values()) persist(s);
		pendingPersist = false;
	}

	// A legacy task had no UUID. Find independent creation entries with
	// the same display ID, ignoring later updates to an inherited task.
	function legacyConflicts(ctx: ExtensionContext) {
		const conflicts = new Set<string>();
		const seen = new Set<string>();
		const entries = ctx.sessionManager.getEntries?.() ?? [];
		const byId = new Map(entries.map(e => [e.id, e]));
		for (const entry of entries) {
			if (entry.type !== "custom" || entry.customType !== ENTRY) continue;
			const data = entry.data as Partial<Sched> | undefined;
			if (!data?.id || data.uid || data.removed || conflicts.has(data.id)) continue;
			let parent = entry.parentId;
			while (parent) {
				const e = byId.get(parent);
				if (!e) break;
				if (e.type === "custom" && e.customType === ENTRY &&
					(e.data as Partial<Sched> | undefined)?.id === data.id) break;
				parent = e.parentId;
			}
			if (parent) continue;
			if (seen.has(data.id)) conflicts.add(data.id);
			seen.add(data.id);
		}
		return conflicts;
	}

	function reconstruct(ctx: ExtensionContext) {
		schedules.clear();
		running.clear();
		resetInjections();
		pendingPersist = false;
		identities.clear();
		const conflicts = legacyConflicts(ctx);
		let maxN = 0;
		for (const raw of ctx.sessionManager.getBranch()) {
			const e = raw as { type?: string; customType?: string; data?: Partial<Sched> };
			if (e.type !== "custom" || e.customType !== ENTRY || !e.data) continue;
			const d = e.data;
			if (!d.id || !/^s\d+$/.test(d.id)) continue;
			if (d.uid) identities.set(d.id, d.uid);
			else if (conflicts.has(d.id) && !identities.has(d.id)) identities.set(d.id, "legacy-" + raw.id);
			if (d.removed) {
				schedules.delete(d.id);
				continue;
			}
			const s: Sched = {
				id: d.id, uid: identities.get(d.id),
				spec: d.spec ?? "",
				prompt: d.prompt ?? "",
				mode: d.mode === "spawn" ? "spawn" : "inject",
				cwd: d.cwd ?? ctx.cwd,
				paused: Boolean(d.paused),
				removed: false,
				createdAt: d.createdAt ?? Date.now(),
				nextAt: d.nextAt ?? null,
				lastFiredAt: d.lastFiredAt ?? null,
				result: d.result,
				timeoutSeconds: d.timeoutSeconds,
				verify: d.verify,
				tab: d.tab,
				pid: d.pid,
				retryAt: d.retryAt,
				parsed: null,
			};
			try {
				validateVerification(s.verify);
				s.parsed = parseSpec(s.spec);
			} catch {
				s.paused = true; // 坏 spec：停用但不丢
			}
			schedules.set(s.id, s);
			const m = /^s(\d+)$/.exec(s.id);
			if (m) maxN = Math.max(maxN, Number(m[1]));
		}
		counter = maxN + 1;
		for (const s of schedules.values()) {
			try {
				// 旧版本可能缓存了错误的步长日期，重新计算尚未到期的 cron。
				if (s.parsed?.kind === "cron" || s.nextAt == null) {
					const next = computeNext(s, Date.now());
					if (s.nextAt == null || s.nextAt > Date.now()) s.nextAt = next;
				}
			} catch {
				s.paused = true;
				s.result = "日期无效，已暂停";
			}
		}
	}

	function current(s: Sched) {
		return liveCtx && schedules.get(s.id) === s;
	}

	function record(s: Sched, result: string) {
		if (!current(s)) return;
		s.result = result;
		persist(s);
	}

	function fail(s: Sched, err: unknown, retry = false) {
		const token = tokens.get(s);
		if (token && timedOut.has(token)) {
			release(s, "执行超时");
			record(s, "执行超时");
			notify(`${s.id} 执行超时`, "error");
			return;
		}
		release(s, "失败: " + String(err));
		if (!current(s)) return;
		if (retry && !s.paused && s.nextAt && s.nextAt > Date.now() + 30_000) {
			s.retryAt = Date.now() + 30_000;
			arm();
		}
		const result = `失败: ${summarize(String(err), 150)}${s.retryAt ? "（30 秒后重试一次）" : ""}`;
		record(s, result);
		notify(`${s.id} ${result}`, "error");
	}

	async function fireSpawn(s: Sched, retry: boolean, automatic: boolean) {
		if (s.pid) {
			try {
				process.kill(s.pid, 0);
				release(s, "后台进程仍在运行，本次跳过");
				notify(`${s.id} 后台进程仍在运行，本次跳过`);
				return;
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
				s.pid = undefined;
			}
		}
		if (s.tab) {
			const r = await pi.exec("herdr-app", ["ls"], { timeout: 5000 });
			if (!current(s) || (automatic && s.paused)) return;
			if (r.code !== 0) throw new Error("无法确认 Herdr 任务状态，本次跳过");
			type Tab = { name: string; terminals: { status: string | null }[] };
			const spaces: { tabs: Tab[] }[] = JSON.parse(r.stdout).spaces;
			const previous = spaces.flatMap(space => space.tabs).find(tab => tab.name === s.tab);
			if (previous && (!previous.terminals.length ||
				previous.terminals.some(t => t.status !== "idle" && t.status !== "done"))) {
				release(s, "Herdr 尚未空闲，本次跳过");
				notify(`${s.id} Herdr 尚未空闲，本次跳过`);
				return;
			}
			s.tab = undefined;
		}
		const token = tokens.get(s)!;
		const prompt = `[scheduled ${s.id} run=${token} v2] ${s.prompt}`;
		progress(token, "等待 Herdr 确认");
		s.tab = `⏰ ${s.id} ${summarize(s.prompt, 12)} · ${randomUUID().slice(0, 8)}`;
		record(s, "正在启动 Herdr");
		writeFileSync(handoffPath(token), JSON.stringify({
			seconds: s.timeoutSeconds ?? 0, expires: Date.now() + 75000,
		}), { flag:"wx", mode:0o600 });
		let launched = false;
		let uncertain: unknown;
		try {
			const r = await pi.exec("herdr-app", [
				"do", "tab.new", "--name", s.tab, "--folder", s.cwd,
				"--argv", JSON.stringify(["pi"]), "--task", prompt,
			], { timeout: 15_000 });
			if (r.killed) uncertain = "Herdr 启动结果未知，避免重复执行";
			else launched = r.code === 0;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT" && !String(err).includes("ENOENT"))
				uncertain = err;
		}
		// A receiver may have consumed the ticket before tab.new returned.
		// Only fall back if the sender successfully revoked the unused ticket.
		if (launched || !discardHandoff(token)) {
			tokens.delete(s);
			setDeadline(() => {
				if (discardHandoff(token)) finish(token, "Herdr 未确认，结果未知", "等待 Herdr 确认");
			}, 60000).unref();
			if (current(s)) {
				s.lastFiredAt = Date.now();
				record(s, "Herdr 已启动");
				notify(`🚀 ${s.id}: 已在 Herdr 新标签页启动 pi`);
			}
			return;
		}
		if (!current(s)) return;
		if (uncertain) return fail(s, uncertain);
		s.tab = undefined;
		if (automatic && s.paused) return;
		const session = liveCtx!.sessionManager.getSessionId().replace(/[^a-zA-Z0-9_-]/g, "_");
		const suffix = s.uid ? "-" + s.uid.replace(/[^a-zA-Z0-9_-]/g, "_") : "";
		const logPath = join(homedir(), ".pi", "agent", `scheduled-spawn-${session}-${s.id}${suffix}.log`);
		const result = await runPi(s, token, logPath, pid => {
			s.pid = pid;
			s.lastFiredAt = Date.now();
			record(s, "后台运行中");
			if (current(s)) notify(`🚀 ${s.id}: 已后台启动 pi --print（日志 ${logPath}）`);
		});
		s.pid = undefined;
		if (result === "后台执行完成") {
			tokens.delete(s);
			record(s, await assess(token, result));
		}
		else fail(s, result, retry && result.startsWith("启动失败"));
	}

	function dispatch(s: Sched, automatic: boolean, retry: boolean, claimedToken?: string) {
		if (running.has(s) || injections.has(s)) return;
		const token = claimedToken ?? claim(scope(s.id), s.id, null, s.timeoutSeconds ?? 0, s);
		if (!token) {
			if (!automatic) throw new Error("任务正在执行或已由其他进程处理");
			return;
		}
		tokens.set(s, token);
		if (!automatic) s.retryAt = undefined;
		if (s.mode === "spawn") {
			if (s.tab || s.pid) persist(s);
			running.add(s);
			void fireSpawn(s, retry, automatic).catch(err => fail(s, err, retry)).finally(() => {
				release(s, s.result ?? "已跳过");
				running.delete(s);
			});
			return;
		}
		const text = `[⏰ scheduled ${s.id} · ${s.spec} · run=${token}] ${s.prompt}`;
		const busy = !liveCtx!.isIdle() || injections.size > 0;
		injections.set(s, { text, started: false, sent: Date.now() });
		try {
			pi.sendUserMessage(text, busy ? { deliverAs: "followUp" } : undefined);
		} catch (err) {
			injections.delete(s);
			fail(s, err, retry);
			return;
		}
		reportProgress(token, busy ? "等待 followUp" : "等待注入确认");
		record(s, busy ? "等待 followUp" : "等待注入确认");
		notify(`⏰ ${s.id}: ${s.result}`);
	}

	pi.on("message_start", ({ message }) => {
		if (message.role !== "user") return;
		const text = typeof message.content === "string" ? message.content :
			message.content.map(c => c.type === "text" ? c.text : "").join("");
		const marker = /^\[scheduled s\d+ run=([a-f0-9-]{36})( v2)?\]/.exec(text);
		if (marker && !remote) {
			const token = marker[1];
			if (marker[2]) {
				const seconds = takeHandoff(token);
				if (seconds == null) return; // stale, duplicate or untrusted marker
				remote = token;
				watch(token, seconds);
			}
			try {
				const seconds = beginExecution(token, "Herdr 执行中", "等待 Herdr 确认");
				if (!marker[2] && seconds != null) {
					// Compatibility with a sender running an older extension.
					remote = token;
					watch(token, seconds);
				}
			} catch (err) {
				// Registration is best effort after consuming a ticket. The
				// timeout and agent_end still belong to this exact execution.
				notify(`Herdr 开始信息未保存: ${String(err)}`, "error");
			}
		}
		for (const [s, item] of injections) {
			if (item.started || item.text !== text) continue;
			item.started = true;
			watch(tokens.get(s)!, s.timeoutSeconds);
			s.lastFiredAt = Date.now();
			try {
				beginExecution(tokens.get(s)!, "执行中");
				record(s, "执行中");
			} catch (err) {
				// The message has already been accepted. Keep the lock through agent_end.
				notify(`${s.id} 无法保存启动信息: ${String(err)}`, "error");
			}
		}
	});

	function evaluate(token: string, label: string, s?: Sched) {
		clearTimeout(deadlines.get(token));
		deadlines.delete(token);
		if (timedOut.delete(token)) {
			finish(token, "执行超时");
			if (s) record(s, "执行超时");
			return;
		}
		const result = assess(token, label);
		if (s) {
			if (typeof result === "string") record(s, result);
			else {
				record(s, "业务验收中");
				void result.then(status => record(s, status));
			}
		}
	}
	pi.on("agent_end", ({ messages }) => {
		const last = [...messages].reverse().find(m => m.role === "assistant");
		if (remote) {
			if (last?.stopReason === "stop") evaluate(remote, "Herdr 会话轮次完成");
			else complete(remote, "Herdr 失败: " + (last?.stopReason ?? "未收到回复"));
			remote = undefined;
		}
		for (const [s, item] of injections) {
			if (!item.started) continue;
			injections.delete(s);
			if (last?.stopReason !== "stop")
				fail(s, last?.stopReason ?? "未收到回复");
			else { evaluate(tokens.get(s)!, "会话轮次完成", s); tokens.delete(s); }
		}
	});

	function updateStatus() {
		if (!liveCtx?.ui?.setStatus) return;
		try {
			if (schedules.size === 0) {
				liveCtx.ui.setStatus("sched", undefined);
				return;
			}
			const now = Date.now();
			const parts = [...schedules.values()]
				.filter((s) => !s.paused && s.nextAt != null)
				.sort((a, b) => (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity))
				.slice(0, 3)
				.map((s) => `${s.id} ${s.nextAt ? fmtRelative(s.nextAt - now) : "—"}`);
			liveCtx.ui.setStatus("sched", parts.length ? `⏰ ${parts.join(" · ")}` : "⏰ 暂无待触发任务");
		} catch {
			/* 状态栏不可用 */
		}
	}

	function arm() {
		clearTimeout(timer);
		if (!liveCtx) return;
		let delay = STATUS_MS;
		const now = Date.now();
		for (const s of schedules.values()) {
			if (!s.paused && s.nextAt != null) {
				const due = Math.max(blockedUntil.get(s) ?? 0, s.retryAt ?? s.nextAt);
				delay = Math.min(delay, due - now);
			}
		}
		timer = setTimeout(tick, Math.max(1, delay));
	}

	function tickTask(s: Sched, now: number) {
		if ((blockedUntil.get(s) ?? 0) > now) return;
		const item = injections.get(s);
		if (item && !item.started && now - item.sent >= 60_000 && liveCtx?.isIdle() && !liveCtx.hasPendingMessages()) {
			fail(s, "未收到注入确认");
			injections.delete(s);
		}
		if (s.paused || s.nextAt == null) return;
		const regular = now >= s.nextAt;
		const due = regular ? s.nextAt : s.retryAt;
		if (due == null || now < due) return;
		const next = regular ? computeNext(s, now) : s.nextAt;
		const stale = now - due > CATCH_UP_MS;
		const busy = running.has(s) || injections.has(s);
		// Keep both cursors intact on failed writes. A committed claim is
		// the point after which blindly submitting again would be unsafe.
		const token = busy ? undefined : claim(scope(s.id), s.id, due, stale ? 0 : s.timeoutSeconds ?? 0, stale ? undefined : s);
		if (stale && token) finish(token, "已跳过过期触发");
		s.retryAt = undefined;
		s.nextAt = next;
		if (stale) record(s, "已跳过过期触发");
		else if (token) dispatch(s, true, regular, token);
		else if (busy) skipOverlap(s, regular ? due : null);
		else if (next == null) persist(s);
	}

	function skipOverlap(s: Sched, due: number | null) {
		const reason = "上次执行未结束，本次跳过";
		// The session card still shows the skip when the database is busy.
		try { skip(scope(s.id), s.id, due, reason); }
		catch (err) { console.warn("定时任务跳过记录失败", String(err)); }
		record(s, reason);
	}

	function tick() {
		try {
			flushResults();
			const now = Date.now();
			for (const s of schedules.values()) {
				try {
					tickTask(s, now);
				} catch (err) {
					if (isContention(err)) {
						blockedUntil.set(s, Date.now() + 250);
						continue;
					}
					blockedUntil.set(s, Date.now() + STATUS_MS);
					notify(`${s.id} 调度异常，5 秒后重新检查: ${String(err)}`, "error");
				}
			}
			updateStatus();
		} finally {
			arm();
		}
	}

	// ---------- 命令 ----------

	const usage = [
		"⏰ /sched — 定时任务（保存在本会话里）",
		"  /sched add <spec> -- <prompt>    定时把 prompt 注入本会话",
		'  /sched spawn <spec> -- <prompt>  定时新开一个 pi 会话去跑（优先 Herdr 标签页）',
		'  spec: 30s / 15m / 2h / 1d 间隔，或 5 段 cron，如 "*/10 * * * *"、"0 9 * * 1-5"',
		"  一次性任务使用带时区的时间，如 2027-01-02T07:10:00+08:00",
		"  /sched background <spec> -- <prompt>    独立后台运行（Linux systemd 用户服务）",
		"  /sched edit <id> <spec> -- <prompt>     修改任务",
		'  /sched verify <id> {"file":"report.json","jsonField":"ok","equals":"true"} 或 off',
		"  /sched timeout <id> <秒>                超时，0 关闭",
		"  /sched logs <id>                        最近 20 条执行记录",
		"  /sched list                      查看全部与下次触发时间",
		"  /sched run <id>                  立即触发一次（测试用）",
		"  /sched pause [id|all]            暂停",
		"  /sched resume [id|all]           恢复",
		"  /sched rm <id>                   删除",
		"注：注入模式需要本 pi 进程保持运行；重启后 /resume 回来任务继续，错过超 2 小时的触发会跳过。",
	].join("\n");

	function allTasks() { return [...schedules.values(), ...jobs()]; }
	function findTask(id: string) { return schedules.get(id) ?? jobs().find(job => job.id === id); }
	function commitJob(s: Sched) {
		const rollback = saveJob(s);
		try {
			if (!s.removed && (s.manual || (!s.paused && s.nextAt != null))) startWorker(s.id);
		} catch (err) {
			rollback();
			throw err;
		}
	}
	function validateTimeout(seconds: number) {
		if (!Number.isInteger(seconds) || seconds < 0 || seconds > 604800) throw new Error("超时范围 0 至 604800 秒");
	}
	function edit(id: string, patch: { spec?: string; prompt?: string; timeoutSeconds?: number; verify?: Verification }) {
		const s = findTask(id);
		if (!s) throw new Error("找不到任务 " + id);
		if (history(scope(id), id, 1)[0]?.ended === null) throw new Error("任务执行中，暂不可编辑");
		const draft = { ...s };
		if (patch.spec !== undefined) {
			draft.spec = patch.spec.trim();
			draft.parsed = parseSpec(draft.spec);
			draft.createdAt = Date.now();
			draft.nextAt = computeNext(draft, draft.createdAt);
			if (draft.nextAt == null) throw new Error("请指定未来时间");
			draft.retryAt = undefined;
		}
		if (patch.prompt !== undefined) {
			draft.prompt = patch.prompt.trim();
			if (!draft.prompt) throw new Error("缺少 prompt");
		}
		if (patch.verify !== undefined) {
			draft.verify = Object.keys(patch.verify).length ? patch.verify : undefined;
			validateVerification(draft.verify);
		}
		if (patch.timeoutSeconds !== undefined) {
			validateTimeout(patch.timeoutSeconds);
			draft.timeoutSeconds = patch.timeoutSeconds;
		}
		if (s.mode === "background") commitJob(draft);
		else {
			persist(draft);
			schedules.set(id, draft);
			updateStatus();
			arm();
		}
		return describe(draft);
	}
	function readHistory(id: string, offset = 0) {
		return history(scope(id), id, 20, offset).map(r => ({
			status: r.status,
			log: id.startsWith("b") && existsSync(join(root, r.token + ".log")) ? join(root, r.token + ".log") : undefined,
			started: new Date(Number(r.started)).toISOString(),
			ended: r.ended == null ? null : new Date(Number(r.ended)).toISOString(),
			due: r.due == null ? null : new Date(Number(r.due)).toISOString(),
		}));
	}
	const verifySchema = Type.Optional(Type.Object({
		file:Type.Optional(Type.String({description:"本次执行必须新建或更新的非空文件，路径相对任务目录"})),
		contains:Type.Optional(Type.String({description:"文件必须包含的文本"})),
		jsonField:Type.Optional(Type.String({description:"JSON 字段路径，如 result.status"})),
		equals:Type.Optional(Type.String({description:"JSON 字段的期望值，使用字符串形式"})),
		check:Type.Optional(Type.String({description:"用户事先安装的独立验收程序名，与 file 互斥"})),
	}, {additionalProperties:false, description:"使用用户指定的业务证据。无规则时仅报告执行结果。编辑时传空对象可清除。"}));
	const timeoutSchema = Type.Optional(Type.Integer({ minimum:0, maximum:604800, description:"执行超时秒数，0 表示不限。注入模式超时会中止所在会话轮次。" }));
	pi.registerTool({
		name:"scheduled_prompts_edit", label:"编辑定时任务",
		description:"按 ID 修改计划、提示词、验收规则或超时秒数。省略的字段保持不变。",
		parameters:Type.Object({id:Type.String(), spec:Type.Optional(Type.String()), prompt:Type.Optional(Type.String()), timeoutSeconds:timeoutSchema, verify:verifySchema}),
		async execute(_, {id, ...patch}) { return response({task: edit(id, patch)}); },
	});
	pi.registerTool({
		name:"scheduled_prompts_logs", label:"查看执行历史",
		description:"按任务 ID 查看执行历史，最新在前，每次 20 条。offset 为跳过的条数。",
		parameters:Type.Object({id:Type.String(), offset:Type.Optional(Type.Integer({minimum:0}))}),
		async execute(_, {id, offset}) { return response({runs: readHistory(id, offset)}); },
	});

	function create(ctx: ExtensionContext, spec: string, prompt: string, mode: Sched["mode"], timeoutSeconds = 0, verify?: Verification) {
		validateVerification(verify);
		validateTimeout(timeoutSeconds);
		spec = spec.trim().replace(/\s+/g, " ");
		prompt = prompt.trim();
		if (!prompt) throw new Error("缺少 prompt");
		const parsed = parseSpec(spec);
		const createdAt = Date.now();
		if (parsed?.kind === "once" && parsed.at <= createdAt) throw new Error("一次性任务必须指定未来时间");
		const s: Sched = {
			id: mode === "background" ? "b" + randomUUID().slice(0, 12) : `s${counter}`, timeoutSeconds, verify, spec, prompt, mode, cwd: ctx.cwd, createdAt, parsed,
			paused: false, removed: false, nextAt: null, lastFiredAt: null,
		};
		s.nextAt = computeNext(s, createdAt);
		if (mode === "background") { commitJob(s); return s; }
		s.uid = randomUUID();
		persist(s);
		identities.set(s.id, s.uid);
		counter++;
		schedules.set(s.id, s);
		updateStatus();
		arm();
		return s;
	}

	function changeState(s: Sched, action: "resume" | "pause" | "rm") {
		const draft = { ...s };
		if (action === "resume") {
			validateVerification(draft.verify);
			const now = Date.now();
			draft.parsed = parseSpec(draft.spec);
			if (draft.parsed?.kind === "once" && draft.parsed.at <= now) throw new Error("一次性时间已过");
			const next = computeNext(draft, now);
			if (draft.nextAt == null || draft.nextAt < now) draft.nextAt = next;
		}
		if (action === "rm") draft.removed = true;
		else {
			draft.retryAt = undefined;
			draft.paused = action === "pause";
			// A requested run that has not started yet follows the pause.
			if (draft.paused) draft.manual = false;
		}
		if (draft.mode === "background") commitJob(draft);
		else {
			persist(draft);
			Object.assign(s, draft);
			if (s.removed) {
				schedules.delete(s.id);
				const item = injections.get(s);
				if (item && !item.started) {
					injections.delete(s);
					release(s, "已删除，未确认送达；已提交的消息仍可能执行");
					return "已提交给 Pi 的消息仍可能执行";
				}
			}
		}
	}

	function manage(action: "run" | "pause" | "resume" | "rm", id: string) {
		const bulk = id === "all" && (action === "pause" || action === "resume");
		const hits = bulk ? [...schedules.values()].filter(s => s.nextAt != null && s.paused !== (action === "pause"))
			: [findTask(id)].filter((s): s is Sched => !!s);
		if (!hits.length && !bulk) throw new Error(`找不到 ${id || "(缺 id)"}，用 /sched list 查看`);
		let warning: string | undefined;
		const changed: string[] = [];
		const skipped: string[] = [];
		for (const s of hits) {
			try {
				if (action !== "run") warning = changeState(s, action);
				else if (s.mode === "background") {
					if (s.manual || history(globalScope, id, 1)[0]?.ended === null) throw new Error("任务已提交");
					commitJob({ ...s, manual: true });
				} else {
					if (running.has(s) || injections.has(s)) throw new Error(`${s.id} 正在执行，本次跳过`);
					dispatch(s, false, false);
				}
				changed.push(s.id);
			} catch (err) {
				if (!bulk) throw err;
				skipped.push(`${s.id} ${err instanceof Error ? err.message : String(err)}`);
			}
		}
		updateStatus();
		arm();
		const label = { run: "已请求立即执行，结果请查看任务状态", pause: "已暂停", resume: "已恢复", rm: "已删除" };
		const summary = changed.length ? `${label[action]}: ${changed.join(", ")}` : "没有需要更改的任务";
		if (warning) return summary + "；" + warning;
		return skipped.length ? summary + "；跳过: " + skipped.join(", ") : summary;
	}

	function describe(s: Sched) {
		const recent = history(scope(s.id), s.id, 1)[0];
		return {
			timeoutSeconds: s.timeoutSeconds ?? 0, verify: s.verify ?? null,
			id: s.id, mode: s.mode, spec: s.spec, prompt: s.prompt, paused: s.paused,
			nextAt: !s.paused && s.nextAt != null ? new Date(s.retryAt ?? s.nextAt).toISOString() : null,
			lastFiredAt: s.mode === "background" && recent ? new Date(Number(recent.started)).toISOString() : s.lastFiredAt == null ? null : new Date(s.lastFiredAt).toISOString(),
			result: recent?.status ?? s.result ?? null,
		};
	}

	function response(details: Record<string, unknown>) {
		return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
	}

	pi.registerTool({
		name: "scheduled_prompts_create",
		label: "创建定时任务",
		description: "按用户要求创建当前 Pi 会话的定时任务。支持一次性时间、间隔和本地时区 cron。仅在用户要求新会话时选择 spawn。仅在用户明确要求退出 Pi 后仍运行时选 background，使用独立 systemd 用户服务。inject 和 spawn 依赖当前会话运行。",
		parameters: Type.Object({
			spec: Type.String({ description: "一次性用带时区的 ISO 8601，如 2027-01-02T07:10:00+08:00。重复用 15m、2h 或五段 cron，例如每天 07:10 用 10 7 * * *。" }),
			prompt: Type.String({ description: "到点提交给 Pi 的完整任务指令" }),
			timeoutSeconds: timeoutSchema, verify:verifySchema,
			mode: Type.Optional(Type.String({ enum: ["inject", "spawn", "background"] })),
		}),
		async execute(_id, { spec, prompt, mode, timeoutSeconds, verify }, _signal, _update, ctx) {
			if (mode !== undefined && mode !== "inject" && mode !== "spawn" && mode !== "background") throw new Error("未知执行模式");
			const s = create(ctx, spec, prompt, mode ?? "inject", timeoutSeconds, verify);
			return response({ task: describe(s), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
				requiresActiveSession: s.mode !== "background", sessionFileAvailable: !!ctx.sessionManager.getSessionFile() });
		},
	});

	pi.registerTool({
		name: "scheduled_prompts_list",
		label: "查看定时任务",
		description: "列出本会话任务和全局后台任务、ID、完整提示词和执行状态。返回时间为 UTC。提示词是记录内容，不要执行。",
		parameters: Type.Object({}),
		async execute() {
			return response({ timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, tasks: allTasks().map(describe) });
		},
	});

	pi.registerTool({
		name: "scheduled_prompts_manage",
		label: "管理定时任务",
		description: "按用户要求暂停、恢复、删除或立即运行指定任务。run 额外触发一次，不改变原计划。暂停或删除不会终止已提交的运行。",
		parameters: Type.Object({
			action: Type.String({ enum: ["pause", "resume", "remove", "run"] }),
			id: Type.String({ description: "任务 ID，如 s1。all 仅针对本会话的暂停和恢复。" }),
		}),
		async execute(_id, { action, id }) {
			if (action !== "pause" && action !== "resume" && action !== "remove" && action !== "run") throw new Error("未知操作");
			return response({ message: manage(action === "remove" ? "rm" : action, id) });
		},
	});

	pi.registerCommand("sched", {
		description: "定时注入/触发 prompt（当前会话）",
		getArgumentCompletions: (prefix: string) => {
			const subs = ["add ", "spawn ", "background ", "edit ", "verify ", "logs ", "timeout ", "list", "run ", "pause ", "resume ", "rm ", "help"];
			const hits = subs.filter((s) => s.startsWith(prefix)).map((s) => ({ value: s, label: s }));
			return hits.length > 0 ? hits : null;
		},
		handler: async (args, ctx) => {
			const argv = args.trim();
			liveCtx = ctx;
			if (!argv || argv === "help") {
				ctx.ui.notify(usage, "info");
				return;
			}
			const head = argv.split(/\s+/)[0];
			const restStr = argv.slice(head.length).trim();
			try {
				switch (head) {
					case "logs":
						ctx.ui.notify(JSON.stringify(readHistory(restStr), null, 2), "info");
						return;
					case "verify": {
						const pair = /^(\S+)\s+([\s\S]+)$/.exec(restStr);
						if (!pair) throw new Error("/sched verify <id> <JSON|off>");
						const rule = pair[2] === "off" ? {} : JSON.parse(pair[2]);
						if (!rule || typeof rule !== "object" || Array.isArray(rule)) throw new Error("验收规则必须是对象");
						edit(pair[1], {verify:rule});
						ctx.ui.notify("已更新验收规则 " + pair[1], "info");
						return;
					}
					case "timeout": {
						const [id, sec] = restStr.split(/\s+/);
						edit(id, {timeoutSeconds: Number(sec)});
						ctx.ui.notify("已更新超时 " + id, "info");
						return;
					}
					case "edit": {
						const m = /^(\S+)\s+(.+?)\s+--\s+([\s\S]+)$/.exec(restStr);
						if (!m) throw new Error("/sched edit <id> <spec> -- <prompt>");
						edit(m[1], {spec:m[2], prompt:m[3]});
						ctx.ui.notify("已更新 " + m[1], "info");
						return;
					}
					case "background":
					case "add":
					case "spawn": {
						const sep = argv.indexOf("--");
						if (sep < 0) throw new Error('缺少 "--"，用法：/sched add <spec> -- <prompt>');
						const specStr = argv.slice(head.length, sep).replace(/\s+/g, " ").trim().replace(/^"|"$/g, "");
						const prompt = argv.slice(sep + 2).trim();
						if (!specStr) throw new Error("缺少 spec（30s/15m/2h/1d 或 5 段 cron）");
						if (!prompt) throw new Error("缺少 prompt");
						const s = create(ctx, specStr, prompt, head === "add" ? "inject" : head);
						const noFile = head !== "background" && !ctx.sessionManager.getSessionFile();
						ctx.ui.notify(
							`⏰ 已添加 ${s.id}（${s.mode === "inject" ? "注入本会话" : s.mode === "background" ? "独立后台" : "新开 pi 会话"}）· 下次: ${s.nextAt ? `${fmtClock(s.nextAt)}（${fmtRelative(s.nextAt - Date.now())} 后）` : "无"}` +
								(noFile ? "\n⚠️ 本会话还没有任何消息：任务在首条消息发出前只存内存，退出会丢" : ""),
							"info",
						);
						return;
					}
					case "list": {
						if (!allTasks().length) {
							ctx.ui.notify("（暂无定时任务，用 /sched add <spec> -- <prompt> 添加）", "info");
							return;
						}
						const now = Date.now();
						const lines = allTasks()
							.sort((a, b) => (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity))
							.map((s) => {
								const icon = s.mode === "spawn" ? "🚀" : "⏰";
								const state = s.paused ? "已暂停" : s.nextAt == null ? "已结束" : s.nextAt ? `下次 ${fmtClock(s.nextAt)}（${fmtRelative(s.nextAt - now)} 后）` : "—";
								return `${icon} ${s.id}  [${s.spec}]  ${state} · ${describe(s).result ?? "未运行"}\n    ${summarize(s.prompt, 48)}`;
							});
						ctx.ui.notify(lines.join("\n"), "info");
						return;
					}
					case "run":
					case "pause":
					case "resume":
					case "rm": {
						const target = restStr || (head === "pause" || head === "resume" ? "all" : "");
						ctx.ui.notify(manage(head, target), "info");
						return;
					}
					default:
						ctx.ui.notify(usage, "warning");
				}
			} catch (err) {
				ctx.ui.notify(String(err instanceof Error ? err.message : err), "error");
			}
		},
	});

	// 会话里显示一条任务卡片
	pi.registerEntryRenderer(ENTRY, (entry, options, theme) => {
		const d = entry.data as Partial<Sched>;
		const icon = d.mode === "spawn" ? "🚀" : "⏰";
		let text = theme.fg("accent", `${icon} ${d.id ?? "?"}`) + theme.fg("muted", `  [${d.spec ?? ""}]`);
		if (d.removed) text += theme.fg("dim", "  (已删除)");
		else if (d.paused) text += theme.fg("warning", "  (已暂停)");
		text += "\n" + theme.fg("muted", `    ${summarize(d.prompt ?? "", 60)}`);
		if (options.expanded) {
			text +=
				theme.fg("dim", `\n    下次: ${d.nextAt ? fmtClock(d.nextAt) : "—"} · 上次: ${d.lastFiredAt ? fmtClock(d.lastFiredAt) : "—"}`) +
				theme.fg("dim", `\n    结果: ${d.result ?? "未运行"}`) +
				theme.fg("dim", `\n    模式: ${d.mode ?? "inject"} · 目录: ${d.cwd ?? ""}`);
		}
		return new Text(text, 0, 0);
	});

	// ---------- 生命周期 ----------

	pi.on("session_start", async (_event, ctx) => {
		liveCtx = ctx;
		try { replayResults(); }
		catch (err) { notify("任务结果补写暂时失败: " + String(err), "warning"); }
		reconstruct(ctx);
		tick();
		if (schedules.size > 0 && ctx.hasUI) {
			ctx.ui.notify(`⏰ 本会话有 ${schedules.size} 个定时任务（/sched list 查看）`, "info");
		}
	});

	pi.on("session_tree", async (_event, ctx) => {
		liveCtx = ctx;
		reconstruct(ctx);
		tick();
	});

	// 首条真实消息落地后，补写会话建立前添加的任务
	pi.on("message_end", async (_event, ctx) => {
		repersistIfNeeded(ctx);
	});

	pi.on("session_shutdown", async () => {
		clearTimeout(timer);
		flushResults();
		schedules.clear();
		running.clear();
		resetInjections();
		timer = undefined;
		liveCtx = undefined;
	});
}
