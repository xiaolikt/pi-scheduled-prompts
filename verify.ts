import { constants, closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { join, resolve } from "node:path";

export interface Verification {
	file?: string;
	contains?: string;
	jsonField?: string;
	equals?: string;
	check?: string;
}

export function validateVerification(v?: Verification) {
	if (!v) return;
	for (const [key,value] of Object.entries(v)) {
		if (!["check","file","jsonField","equals","contains"].includes(key) || typeof value !== "string")
			throw new Error("验收规则字段无效 " + key);
	}
	if (v.check !== undefined) {
		if (!/^[a-zA-Z0-9_-]{1,80}$/.test(v.check) || v.file != null || v.jsonField != null || v.contains != null || v.equals != null)
			throw new Error("check 必须是独立的本地检查程序名称");
		return;
	}
	if (!v.file?.trim() || v.file.includes("\0")) throw new Error("请提供验收文件路径或预设的 check 名称");
	if (v.contains !== undefined && !v.contains.length) throw new Error("验收文本不能为空");
	if ((v.jsonField !== undefined) !== (v.equals !== undefined) ||
		(v.jsonField !== undefined && !v.jsonField.split(".").every(k => k.length > 0)))
		throw new Error("JSON 验收需要提供 jsonField 和 equals");
}

const readFlags = constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0);
const textLimit = 4 * 1024 * 1024;
type Baseline = "missing" | "unreadable" | { size: number; digest: string };

function metadata(st: import("node:fs").BigIntStats) {
	return [st.dev, st.ino, st.mtimeNs, st.ctimeNs, st.size].join(":");
}
function digest(bytes: Buffer) {
	return createHash("sha256").update(bytes).digest("hex");
}
// Read large artifacts in fixed-size blocks. Store only a digest in SQLite.
function fileDigest(fd: number, size: number) {
	const hash = createHash("sha256");
	const block = Buffer.allocUnsafe(Math.min(size, 256 * 1024));
	for (let pos = 0; pos < size;) {
		const count = readSync(fd, block, 0, Math.min(size - pos, block.length), pos);
		if (!count) throw new Error("文件读取不完整");
		hash.update(block.subarray(0, count));
		pos += count;
	}
	return hash.digest("hex");
}
function baseline(path: string): Baseline {
	let fd: number | undefined;
	try {
		fd = openSync(path, readFlags);
		const st = fstatSync(fd, {bigint:true});
		if (!st.isFile()) return "unreadable";
		const size = Number(st.size);
		const hash = fileDigest(fd, size);
		if (metadata(st) !== metadata(statSync(path, {bigint:true}))) return "unreadable";
		return { size, digest: hash };
	} catch (err) {
		return fd === undefined && (err as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable";
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}
export function snapshot(v: Verification | undefined, cwd: string) {
	if (!v) return "";
	validateVerification(v);
	const file = v.file && resolve(cwd, v.file);
	return JSON.stringify({rule:{...v, file}, before:file && baseline(file)});
}

export function verify(rule: string, root: string, token: string, started: number): string | Promise<string> {
	const {rule:v, before}: {rule:Verification; before?:Baseline} = JSON.parse(rule);
	validateVerification(v);
	if (v.check) {
		const dir = join(root, "verifiers");
		const program = join(dir, v.check);
		return new Promise(resolveResult => {
			execFile(program, [], {
				cwd:dir, timeout:30000, killSignal:"SIGKILL", maxBuffer:65536,
				env:{...process.env, PI_RUN_ID:token, PI_RUN_STARTED_AT:new Date(started).toISOString()},
			}, err => resolveResult(err ? "业务验收失败：检查程序 " + v.check + " " + (err.killed ? "超时或被中止" : "退出 " + err.code) : "业务验收通过：" + v.check));
		});
	}
	const path = v.file!;
	if (!before || (typeof before === "string" && before !== "missing"))
		return "业务验收失败：无法确认本次更新";
	let fd: number;
	try { fd = openSync(path, readFlags); }
	catch { return "业务验收失败：文件不存在或不可读"; }
	try {
		const st = fstatSync(fd, {bigint:true});
		if (!st.isFile() || !st.size) return "业务验收失败：文件为空或类型错误";
		const size = Number(st.size);
		const previous = before === "missing" ? undefined : before;
		if (v.contains || v.jsonField) {
			if (size > textLimit) return "业务验收失败：文本超过 4 MiB，请使用检查程序";
			const buf = Buffer.alloc(size);
			if (readSync(fd, buf, 0, size, 0) !== size) return "业务验收失败：文件读取不完整";
			if (previous?.size === size && digest(buf) === previous.digest) return "业务验收失败：无法确认本次更新";
			const text = buf.toString("utf8");
			// Only skip the old prefix if the bytes actually match.
			const appended = previous && previous.size < size && digest(buf.subarray(0, previous.size)) === previous.digest;
			const fresh = appended ? buf.subarray(previous.size).toString("utf8") : text;
			if (v.contains && !fresh.includes(v.contains)) return "业务验收失败：未找到指定文本";
			if (v.jsonField) {
				let value = JSON.parse(text);
				for (const k of v.jsonField.split(".")) {
					if (!value || typeof value !== "object" || !Object.hasOwn(value, k)) return "业务验收失败：缺少 JSON 字段";
					value = value[k];
				}
				if (typeof value === "object" || String(value) !== v.equals) return "业务验收失败：JSON 字段不匹配";
			}
		} else if (previous?.size === size && fileDigest(fd, size) === previous.digest) {
			return "业务验收失败：无法确认本次更新";
		}
		if (metadata(st) !== metadata(statSync(path, {bigint:true}))) return "业务验收失败：读取期间文件发生变化";
		return "业务验收通过：本次文件符合条件";
	} finally { closeSync(fd); }
}
