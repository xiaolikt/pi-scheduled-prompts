import type { Verification } from "./verify.ts";
interface CronSets {
	min: Set<number>;
	hour: Set<number>;
	dom: Set<number>;
	mon: Set<number>;
	dow: Set<number>;
	domStar: boolean;
	dowStar: boolean;
}

export type Parsed = { kind: "once"; at: number } | { kind: "interval"; ms: number } | { kind: "cron"; sets: CronSets } | null;

export interface Sched {
	uid?: string;
	verify?: Verification;
	timeoutSeconds?: number;
	id: string;
	spec: string;
	prompt: string;
	mode: "inject" | "spawn" | "background";
	manual?: boolean;
	cwd: string;
	paused: boolean;
	removed: boolean;
	createdAt: number;
	nextAt: number | null;
	lastFiredAt: number | null;
	result?: string;
	tab?: string;
	pid?: number;
	retryAt?: number;
	parsed?: Parsed; // 仅内存
}

// ---------- spec 解析：间隔（30s/15m/2h/1d）或 5 段 cron ----------

function parseField(field: string, min: number, max: number, map7To0 = false): Set<number> {
	const out = new Set<number>();
	for (const part of field.split(",")) {
		const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part.trim());
		if (!m) throw new Error(`cron 字段无法解析: "${part}"`);
		const step = m[2] ? Number(m[2]) : 1;
		if (step < 1) throw new Error(`cron 步长必须 ≥ 1: "${part}"`);
		let lo = min;
		let hi = max;
		if (m[1] !== "*") {
			const range = m[1].split("-");
			if (range.length === 2) {
				lo = Number(range[0]);
				hi = Number(range[1]);
			} else {
				lo = hi = Number(range[0]);
			}
		}
		if (lo < min || hi > max || lo > hi) throw new Error(`cron 字段超出范围 ${min}-${max}: "${part}"`);
		for (let v = lo; v <= hi; v += step) out.add(map7To0 && v === 7 ? 0 : v);
	}
	if (out.size === 0) throw new Error(`cron 字段为空: "${field}"`);
	return out;
}

export function parseSpec(raw: string): Parsed {
	const s = raw.trim();
	const once = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.exec(s);
	if (once) {
		const at = Date.parse(s);
		if (!Number.isFinite(at) || new Date(once[1]).toISOString().slice(0, 10) !== once[1])
			throw new Error("一次性时间无效");
		return { kind: "once", at };
	}
	const iv = /^(\d+)([smhd])$/.exec(s);
	if (iv) {
		const n = Number(iv[1]);
		const ms = n * (iv[2] === "s" ? 1000 : iv[2] === "m" ? 60_000 : iv[2] === "h" ? 3_600_000 : 86_400_000);
		if (!Number.isSafeInteger(ms) || ms > 8e15) throw new Error("间隔过大");
		if (ms < 1000) throw new Error("间隔至少 1 秒");
		return { kind: "interval", ms };
	}
	const fields = s.split(/\s+/);
	if (fields.length !== 5) {
		throw new Error(`无法解析 "${s}"：应为 30s / 15m / 2h / 1d 间隔，或 5 段 cron（分 时 日 月 周），如 "*/10 * * * *"、"0 9 * * 1-5"`);
	}
	return {
		kind: "cron",
		sets: {
			min: parseField(fields[0], 0, 59),
			hour: parseField(fields[1], 0, 23),
			dom: parseField(fields[2], 1, 31),
			mon: parseField(fields[3], 1, 12),
			dow: parseField(fields[4], 0, 7, true), // 7 = 周日
			domStar: fields[2].trim() === "*" || fields[2].trim().startsWith("*/"),
			dowStar: fields[4].trim() === "*" || fields[4].trim().startsWith("*/"),
		},
	};
}

function nextCron(sets: CronSets, from: number): number {
	const day = new Date(from);
	const endYear = day.getFullYear() + 8; // 跨过 2100 等非闰世纪年
	const hours = [...sets.hour].sort((a, b) => a - b);
	const minutes = [...sets.min].sort((a, b) => a - b);
	for (; day.getFullYear() <= endYear; day.setDate(day.getDate() + 1)) {
		if (!sets.mon.has(day.getMonth() + 1)) continue;
		const dom = sets.dom.has(day.getDate());
		const dow = sets.dow.has(day.getDay());
		if (!(sets.domStar || sets.dowStar ? dom && dow : dom || dow)) continue;
		for (const h of hours) {
			for (const m of minutes) {
				const t = new Date(day);
				t.setHours(h, m, 0, 0);
				if (t.getTime() > from && t.getHours() === h && t.getMinutes() === m) return t.getTime();
			}
		}
	}
	throw new Error("cron 没有可执行的日期");
}

export function computeNext(s: Sched, now: number): number | null {
	if (!s.parsed) s.parsed = parseSpec(s.spec);
	const p = s.parsed;
	if (!p) return null;
	if (p.kind === "once") return p.at > now ? p.at : null;
	if (p.kind === "interval") {
		const base = s.createdAt;
		const next = base + Math.max(1, Math.floor((now - base) / p.ms) + 1) * p.ms;
		return next;
	}
	return nextCron(p.sets, now);
}
