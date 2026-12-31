import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFileSync, utimesSync, mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

registerHooks({
	resolve(name, ctx, next) {
		if (name === "typebox") return { shortCircuit: true, url: "data:text/javascript,export const Type={Integer:()=>({}),String:()=>({}),Optional:x=>x,Object:x=>x}" };
		if (name === "@earendil-works/pi-tui")
			return { shortCircuit: true, url: "data:text/javascript,export class Text{}" };
		return next(name, ctx);
	},
});
process.env.PI_SCHEDULE_DIR = mkdtempSync(join(tmpdir(), "pi-ledger-"));
process.on("exit", () => rmSync(process.env.PI_SCHEDULE_DIR, {recursive:true,force:true}));
let sequence = 0;
const { default: plugin } = await import("./scheduled-prompts.ts");

async function setup(t, overrides = {}) {
	const tools = {}, events = {}, entries = [], sent = [], notices = [];
	const start = +new Date(2026, 0, 1, 10);
	let now = start, tick, delay, handler;
	t.mock.method(Date, "now", () => now);
	t.mock.method(global, "setTimeout", (fn, ms) => { tick = fn; delay = ms; });
	const sessionId = "session" + ++sequence;
	const ctx = {
		cwd: process.cwd(), isIdle: () => true, hasPendingMessages: () => false,
		ui: { notify: msg => notices.push(msg) },
		sessionManager: { getBranch: () => [...entries], getSessionFile: () => "file", getSessionId: () => sessionId },
	};
	plugin({
		registerTool: tool => tools[tool.name] = tool,
		registerCommand: (_, cmd) => handler = cmd.handler,
		registerEntryRenderer() {},
		on: (key, fn) => events[key] = fn,
		appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
		sendUserMessage: text => sent.push(text),
		...overrides,
	});
	await events.session_start({}, ctx);
	return { tool: async (name, params = {}) => (await tools["scheduled_prompts_" + name].execute("test", params, undefined, undefined, ctx)).details, events, ctx, sent, notices, entries, command: args => handler(args, ctx),
		last: () => entries.at(-1)?.data, delay: () => delay, start,
		at: ms => { now = start + ms; tick(); } };
}

test("cron steps, OR, leap year, invalid dates", async t => {
	const h = await setup(t);
	for (const [spec, date] of [["*/2 * *", [2026,0,3]], ["* * */2", [2026,0,3]],
		["1 * 5", [2026,0,2]], ["29 2 *", [2028,1,29]]]) {
		await h.command("add 0 9 " + spec + " -- test");
		assert.equal(h.last().nextAt, +new Date(...date, 9));
	}
	await h.command("add 0 9 31 2 * -- test");
	assert.match(h.notices.at(-1), /没有可执行/);
	assert.equal(h.entries.length, 4);
});

test("interval alignment, pending and active injection, outcome", async t => {
	const h = await setup(t);
	await h.command("add 1s -- test");
	assert.equal(h.delay(), 1000);
	h.at(1300);
	assert.equal(h.delay(), 700);
	h.at(2000);
	assert.equal(h.last().lastFiredAt, null);
	h.events.message_start({message:{role:"user", content:[{type:"text",text:h.sent[0]}]}});
	h.at(3000);
	assert.equal(h.sent.length, 1);
	h.events.agent_end({messages:[{role:"assistant",stopReason:"error"}]});
	assert.match(h.last().result, /失败/);
	h.at(4000);
	assert.equal(h.sent.length, 2);
});

test("sleep skips stale work, recent resume runs once", async t => {
	const h = await setup(t);
	await h.command("add 1m -- test");
	h.at(3 * 3600000);
	assert.equal(h.sent.length, 0);
	h.entries.at(-1).data.nextAt = Date.now() - 1000;
	await h.events.session_start({}, h.ctx);
	assert.equal(h.sent.length, 1);
});

test("rejected submission retries once without recording success", async t => {
	let calls = 0;
	const h = await setup(t, {sendUserMessage(){ calls++; throw Error("failed"); }});
	await h.command("add 2m -- test");
	h.at(120000);
	h.at(150000);
	h.at(180000);
	assert.equal(calls, 2);
	assert.equal(h.last().lastFiredAt, null);
	assert.equal(h.last().retryAt, undefined);
});

test("Herdr skips working tab and starts again when done", async t => {
	let message, name, status = "working", count = 0;
	const h = await setup(t, {async exec(_, args) {
		if (args[0] === "ls") return { code:0, stdout:JSON.stringify({spaces:[{tabs:[{name,terminals:[{status}]}]}]}) };
		message = args.at(-1); name = args[3]; count++; return { code:0 };
	}});
	await h.command("spawn 1s -- test");
	for (const ms of [1000,2000,3000]) {
		h.at(ms);
		await wait(1);
		if (ms === 1000) {
			h.events.message_start({message:{role:"user",content:message}});
			h.events.agent_end({messages:[{role:"assistant",stopReason:"stop"}]});
			assert.match((await h.tool("logs", {id:"s1"})).runs[0].status, /Herdr 会话轮次完成/);
		}
		if (ms === 2000) { assert.equal(count, 1); status = "done"; }
	}
	assert.equal(count, 2);
});

test("headless exit, logs and descriptors", {skip:process.platform !== "linux"}, async t => {
	const dir = mkdtempSync(join(tmpdir(), "sched-"));
	const { HOME, PATH } = process.env;
	t.after(() => { Object.assign(process.env, { HOME, PATH }); rmSync(dir, {recursive:true}); });
	mkdirSync(join(dir, ".pi/agent"), {recursive:true});
	writeFileSync(join(dir, "pi"), "#!/bin/sh\necho test\nexit 7\n", {mode:0o700});
	Object.assign(process.env, { HOME:dir, PATH:dir });
	const h = await setup(t, {async exec(){return {code:1}}});
	await h.command("spawn 1m -- test");
	const fds = () => readdirSync("/proc/self/fd").length;
	const before = fds();
	for (let i=0;i<8;i++) {
		await h.command("run s1");
		for (let j=0;j<100 && !h.last().result.includes("退出");j++) await wait(5);
		assert.match(h.last().result, /退出 7/);
	}
	assert.ok(fds() <= before + 1);
	assert.deepEqual(readdirSync(join(dir, ".pi/agent")), ["scheduled-spawn-" + h.ctx.sessionManager.getSessionId() + "-s1-" + h.last().uid + ".log"]);
});

test("pause cancels retry and invalid saved cron remains paused", async t => {
	let calls = 0;
	const h = await setup(t, { sendUserMessage() { calls++; throw Error("failed"); } });
	await h.command("add 2m -- test");
	h.at(120000);
	await h.command("pause s1");
	h.at(150000);
	assert.equal(calls, 1);
	assert.equal(h.last().retryAt, undefined);
	h.last().spec = "0 9 31 2 *";
	await h.events.session_tree({}, h.ctx);
	await h.command("resume s1");
	assert.match(h.notices.at(-1), /没有可执行/);
	h.at(250000);
	assert.equal(calls, 1);
});

test("unconfirmed injection expires only when pending queue is empty", async t => {
	const h = await setup(t);
	h.ctx.isIdle = () => false;
	await h.command("add 5m -- test");
	h.at(300000);
	h.ctx.isIdle = () => true;
	h.ctx.hasPendingMessages = () => true;
	h.at(365000);
	assert.match(h.last().result, /followUp/);
	h.ctx.hasPendingMessages = () => false;
	h.at(370000);
	assert.match(h.last().result, /未收到注入确认/);
});

test("Herdr timeout does not launch a fallback or retry", async t => {
	const h = await setup(t, { async exec() { return { killed:true, code:143 }; } });
	await h.command("spawn 5m -- test");
	h.at(300000);
	await wait(1);
	assert.match(h.last().result, /结果未知/);
	assert.equal(h.last().retryAt, undefined);
	assert.equal(h.last().lastFiredAt, null);
});

test("tool and slash command share state, prompts and controls", async t => {
	const h = await setup(t);
	const prompt = "check -- details\nnext line";
	const { task } = await h.tool("create", {spec:"10 7 * * *", prompt});
	assert.equal(task.mode, "inject");
	await h.command("pause s1");
	assert.equal((await h.tool("list")).tasks[0].paused, true);
	await h.tool("manage", {action:"resume", id:"s1"});
	await h.tool("manage", {action:"run", id:"s1"});
	assert.ok(h.sent[0].endsWith(prompt));
	await h.tool("manage", {action:"remove", id:"s1"});
	await h.command("list");
	assert.match(h.notices.at(-1), /暂无/);
	await h.command("spawn 1h -- test");
	assert.equal((await h.tool("list")).tasks[0].mode, "spawn");
	await assert.rejects(h.tool("manage", {action:"remove", id:"all"}));
});

test("one-shot fires once across reload and rejects past or invalid times", async t => {
	const h = await setup(t);
	for (const spec of [new Date(h.start).toISOString(), "2027-02-30T07:10:00+08:00", "07:10"])
		await assert.rejects(h.tool("create", {spec, prompt:"test"}));
	const spec = new Date(h.start+10000).toISOString();
	const { task } = await h.tool("create", {spec, prompt:"once"});
	assert.equal(task.nextAt, spec);
	await h.events.session_tree({}, h.ctx);
	h.at(10000);
	assert.equal(h.sent.length, 1);
	assert.equal(h.last().nextAt, null);
	await h.events.session_start({}, h.ctx);
	h.at(86400000);
	assert.equal(h.sent.length, 1);
	await assert.rejects(h.tool("manage", {action:"resume", id:task.id}));
});

test("edit validates atomically, preserves omitted fields, history survives removal", async t => {
	const h = await setup(t);
	await h.command("add 1m -- original");
	await h.command("edit s1 2m -- changed");
	await h.tool("edit", {id:"s1",timeoutSeconds:30});
	await assert.rejects(h.tool("edit", {id:"s1",spec:"bad",prompt:"lost"}));
	const [task] = (await h.tool("list")).tasks;
	assert.deepEqual([task.spec, task.prompt, task.timeoutSeconds],["2m","changed",30]);
	h.at(120000);
	h.events.message_start({message:{role:"user",content:h.sent[0]}});
	h.events.agent_end({messages:[{role:"assistant",stopReason:"stop"}]});
	await h.command("rm s1");
	assert.match((await h.tool("logs",{id:"s1"})).runs[0].status,/完成/);
});

test("two processes cannot claim the same occurrence or overlap", async () => {
	const { spawn } = await import("node:child_process");
	const attempt = () => new Promise((resolve,reject) => {
		const p = spawn(process.execPath, ["--input-type=module","-e",
			'import {claim,finish} from "./ledger.ts";const token=claim("race","s1",1000,0);if(token)finish(token,"ok");process.exitCode=token?0:1;'],
			{stdio:"inherit"});
		p.on("error",reject);
		p.on("exit",resolve);
	});
	assert.deepEqual((await Promise.all([attempt(),attempt()])).sort(),[0,1]);
	const {claim,finish} = await import("./ledger.ts");
	const token = claim("race","s1",2000,0);
	assert.ok(token);
	assert.equal(claim("race","s1",3000,0),undefined);
	finish(token,"ok");
});

test("isolated worker times out and preserves result", {skip:process.platform !== "linux"}, async () => {
	const {saveJob, jobs, worker} = await import("./background.ts");
	const {history,root} = await import("./ledger.ts");
	const old = process.env.PATH;
	writeFileSync(join(root,"pi"),"#!/bin/sh\nexec /bin/sleep 30\n",{mode:0o700});
	process.env.PATH = root;
	try {
		saveJob({id:"btest", mode:"background", cwd:root, spec:new Date(Date.now()-100).toISOString(),
			prompt:"dummy",nextAt:Date.now()-100,timeoutSeconds:1});
		await worker("btest");
		assert.equal(history("background","btest")[0].status,"执行超时");
	} finally {
		process.env.PATH=old;
		saveJob({...jobs().find(j=>j.id==="btest"),removed:true});
	}
});

test("injection timeout starts only on matching user message", async t => {
	const h = await setup(t);
	let aborted = 0;
	h.ctx.abort = () => { aborted++; h.events.agent_end({messages:[{role:"assistant",stopReason:"aborted"}]}); };
	await h.tool("create",{spec:"2m", prompt:"test",timeoutSeconds:1});
	h.at(120000);
	h.events.message_start({message:{role:"user",content:"unrelated"}});
	assert.equal(aborted,0);
	h.events.message_start({message:{role:"user",content:h.sent[0]}});
	await wait(1100);
	assert.equal(aborted,1);
	assert.equal((await h.tool("logs",{id:"s1"})).runs[0].status,"执行超时");
});

test("JSON acceptance requires a fresh matching artifact and is persisted across reload", async t => {
	const h = await setup(t);
	const path = join(process.env.PI_SCHEDULE_DIR, "report.json");
	writeFileSync(path, '{"result":{"ok":true}}');
	await h.tool("create",{spec:"1m",prompt:"report",verify:{file:path,jsonField:"result.ok",equals:"true"}});
	await h.events.session_start({},h.ctx);
	const run = async (ms,data) => {
		h.at(ms);
		h.events.message_start({message:{role:"user",content:h.sent.at(-1)}});
		if (data) writeFileSync(path,data);
		h.events.agent_end({messages:[{role:"assistant",stopReason:"stop"}]});
		return (await h.tool("logs",{id:"s1"})).runs[0].status;
	};
	assert.match(await run(60000),/无法确认本次更新/);
	assert.match(await run(120000,'{"result":{"ok":false}}'),/字段不匹配/);
	assert.match(await run(180000,'{"result":{"ok":true}}'),/验收通过/);
	await h.command("verify s1 off");
	assert.match(await run(240000),/未验证/);
	await assert.rejects(h.tool("edit",{id:"s1",verify:{check:"../other"}}));
});

test("Herdr receiver verifies original rule without trusting model output", async t => {
	let text;
	const h = await setup(t,{async exec(_,args){text=args.at(-1);return {code:0}}});
	await h.tool("create",{mode:"spawn",spec:"1m",prompt:"write report",verify:{file:join(process.env.PI_SCHEDULE_DIR,"absent")}});
	h.at(60000);
	await wait(5);
	h.events.message_start({message:{role:"user",content:text}});
	h.events.agent_end({messages:[{role:"assistant",stopReason:"stop",content:"成功"}]});
	assert.match((await h.tool("logs",{id:"s1"})).runs[0].status,/验收失败/);
});

test("independent checker exit status and append-only evidence", async () => {
	const { verify,snapshot } = await import("./verify.ts");
	const { root } = await import("./ledger.ts");
	const dir=join(root,"verifiers");
	mkdirSync(dir,{recursive:true});
	writeFileSync(join(dir,"check"),'#!/bin/sh\ntest "$PI_RUN_ID" = good\n',{mode:0o700});
	const rule=snapshot({check:"check"},root);
	assert.match(await verify(rule,root,"good",Date.now()),/通过/);
	assert.match(await verify(rule,root,"bad",Date.now()),/失败/);
	const path=join(root,"output.log");
	writeFileSync(path,"SUCCESS\n");
	const log=snapshot({file:path,contains:"SUCCESS"},root);
	writeFileSync(path,"FAILED\n",{flag:"a"});
	assert.match(verify(log,root,"x",Date.now()),/失败/);
	writeFileSync(path,"SUCCESS\n",{flag:"a"});
	assert.match(verify(log,root,"x",Date.now()),/通过/);
});

test("boot restore selects only runnable jobs and closes prior boot runs",async () => {
	const {restore}=await import("./restore.ts");
	const {saveJob,jobs}=await import("./background.ts");
	const {db,claim,history,globalBoot}=await import("./ledger.ts");
	for (const [id,paused,nextAt] of [["b1",false,123],["b2",true,123],["b3",false,null]]) saveJob({id,paused,nextAt});
	const token=claim("background","b1",1,0);
	db.prepare("UPDATE checks SET boot='previous' WHERE token=?").run(token);
	const restored=[];
	restore(id=>restored.push(id));
	assert.deepEqual(restored,["b1"]);
	if(globalBoot) assert.match(history("background","b1")[0].status,/系统重启/);
	for(const id of ["b1","b2","b3"]) saveJob({...jobs().find(j=>j.id===id),removed:true});
});

test("run and evidence write errors roll back the cursor; restart executes once", async () => {
	const {db, root, history} = await import("./ledger.ts");
	const {saveJob, jobs, worker} = await import("./background.ts");
	const previousPath = process.env.PATH;
	const id = "brollback";
	const at = Date.now() - 100;
	const dir = mkdtempSync(join(root,"rollback-"));
	writeFileSync(join(dir,"pi"),'#!/bin/sh\necho run >> count\n',{mode:0o700});
	process.env.PATH = dir;
	try {
		saveJob({id, mode:"background", cwd:dir, spec:new Date(at).toISOString(), nextAt:at, prompt:"test"});
		for (const table of ["runs","checks"]) {
			db.exec(`CREATE TEMP TRIGGER write_error BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT,'write failed'); END`);
			try { await assert.rejects(worker(id), /write failed/); }
			finally { db.exec("DROP TRIGGER write_error"); }
			assert.equal(jobs().find(j=>j.id===id).nextAt, at);
			assert.equal(history("background",id).length,0);
		}
		await worker(id);
		await worker(id);
		assert.equal(readFileSync(join(dir,"count"),"utf8"),"run\n");
		assert.equal(jobs().find(j=>j.id===id).nextAt,null);
		assert.equal(history("background",id).length,1);
	} finally {
		process.env.PATH=previousPath;
		saveJob({...jobs().find(j=>j.id===id),removed:true});
	}
});

test("a busy task or stale worker cannot consume a pending one-shot",async () => {
	const {claim, finish, db} = await import("./ledger.ts");
	const {saveJob, jobs} = await import("./background.ts");
	const id = "bbusy";
	const get = () => db.prepare("SELECT data FROM jobs WHERE id=?").get(id).data;
	saveJob({id,nextAt:123});
	const previous = get();
	const next = JSON.stringify({id,nextAt:null});
	const active = claim("background",id,null,0);
	assert.ok(active);
	assert.equal(claim("background",id,123,0,undefined,{previous,next}), undefined);
	assert.equal(get(),previous);
	finish(active,"done");
	saveJob({...jobs().find(j=>j.id===id),nextAt:456});
	assert.equal(claim("background",id,123,0,undefined,{previous,next}), undefined);
	assert.equal(JSON.parse(get()).nextAt,456);
	saveJob({...jobs().find(j=>j.id===id),removed:true});
});

test("metadata-only changes and identical rewrites never validate stale evidence", async () => {
	const {snapshot, verify} = await import("./verify.ts");
	const {root} = await import("./ledger.ts");
	const file = join(root,"stale.json");
	const data = '{"ok":true}';
	writeFileSync(file,data);
	for (const rule of [{file},{file,contains:"true"},{file,jsonField:"ok",equals:"true"}]) {
		const old = snapshot(rule,root);
		utimesSync(file,1,1);
		assert.match(verify(old,root,"x",0),/失败/);
		writeFileSync(file,data);
		assert.match(verify(old,root,"x",0),/失败/);
	}
});

test("a longer replacement is searched from byte zero, append checks only new bytes",async () => {
	const {snapshot, verify} = await import("./verify.ts");
	const {root} = await import("./ledger.ts");
	const file = join(root,"replace.log");
	writeFileSync(file,"failed\n");
	const rule = {file,contains:"SUCCESS"};
	const original = snapshot(rule,root);
	writeFileSync(file,"SUCCESS new report\n");
	assert.match(verify(original,root,"x",0),/通过/);
	const replaced = snapshot(rule,root);
	writeFileSync(file,"failed again\n",{flag:"a"});
	assert.match(verify(replaced,root,"x",0),/失败/);
});

test("timeout kills a TERM-resistant descendant after its leader exits", {skip:process.platform!=="linux",timeout:12000},async () => {
	const {runPi} = await import("./background.ts");
	const {claim,finish,root} = await import("./ledger.ts");
	const dir = mkdtempSync(join(root,"process-"));
	const old = process.env.PATH;
	const token = claim("background","bgroup",1,1);
	writeFileSync(join(dir,"pi"),`#!/bin/sh
trap 'echo exited > leader; exit 0' TERM
( trap '' TERM; exec /bin/sleep 25 ) &
echo $! > descendant
wait
`,{mode:0o700});
	process.env.PATH=dir;
	const alive = () => {
		try {
			const pid=Number(readFileSync(join(dir,"descendant"),"utf8"));
			return !/^State:\s+[ZX]/m.test(readFileSync("/proc/"+pid+"/status","utf8")) && pid;
		} catch {return false;}
	};
	try {
		const result = await runPi({id:"bgroup",mode:"background",cwd:dir,timeoutSeconds:1,prompt:"test"},token);
		assert.equal(result,"执行超时");
		assert.equal(readFileSync(join(dir,"leader"),"utf8").trim(),"exited");
		assert.ok(Number(readFileSync(join(dir,"descendant"),"utf8"))>1);
		for (let i=0;i<20 && alive();i++) await wait(25);
		assert.equal(alive(),false);
	} finally {
		process.env.PATH=old;
		const pid=alive();
		if (pid) process.kill(pid,"SIGKILL");
		finish(token,"test complete");
	}
});

test("sibling branches with the same short ID have independent runs and history", async t => {
	const h = await setup(t);
	await h.command("add 10 7 * * * -- A");
	const a = h.entries.pop();
	await h.events.session_tree({},h.ctx);
	await h.command("add 10 7 * * * -- B");
	const b = h.entries.pop();
	assert.equal(a.data.id,b.data.id);
	assert.notEqual(a.data.uid,b.data.uid);
	const due = a.data.nextAt - h.start;
	h.entries.push(a);
	await h.events.session_tree({},h.ctx);
	h.at(due);
	h.events.message_start({message:{role:"user",content:h.sent[0]}});
	h.events.agent_end({messages:[{role:"assistant",stopReason:"stop"}]});
	h.at(due+5000);
	h.entries.splice(0,h.entries.length,b);
	await h.events.session_tree({},h.ctx);
	assert.deepEqual(h.sent.map(v=>v.slice(-1)),["A","B"]);
	assert.equal((await h.tool("logs",{id:"s1"})).runs.length,1);
	h.events.message_start({message:{role:"user",content:h.sent[1]}});
	h.events.agent_end({messages:[{role:"assistant",stopReason:"error"}]});
	await h.events.session_start({},h.ctx);
	assert.match((await h.tool("logs",{id:"s1"})).runs[0].status,/失败/);
	h.entries.splice(0,h.entries.length,a);
	await h.events.session_tree({},h.ctx);
	assert.equal(h.sent.length,2);
	assert.match((await h.tool("logs",{id:"s1"})).runs[0].status,/完成/);
});

test("legacy history is retained only for unambiguous IDs", async t => {
	const h = await setup(t);
	const {claim,finish}=await import("./ledger.ts");
	await h.command("add 1m -- old");
	const a=h.entries[0];
	delete a.data.uid;
	a.id="a"; a.parentId=null;
	const update={...a,id:"update",parentId:"a"};
	h.entries.push(update);
	const all=[a,update];
	h.ctx.sessionManager.getEntries=()=>all;
	const token=claim(h.ctx.sessionManager.getSessionId(),"s1",null,0);
	finish(token,"legacy result");
	await h.events.session_tree({},h.ctx);
	assert.equal((await h.tool("logs",{id:"s1"})).runs[0].status,"legacy result");
	all.push({...a,id:"b",data:{...a.data,prompt:"sibling"}});
	await h.events.session_tree({},h.ctx);
	assert.equal((await h.tool("logs",{id:"s1"})).runs.length,0);
	await h.command("run s1");
	h.events.message_start({message:{role:"user",content:h.sent[0]}});
	h.events.agent_end({messages:[{role:"assistant",stopReason:"stop"}]});
	h.entries.splice(0,h.entries.length,all[2]);
	await h.events.session_tree({},h.ctx);
	assert.equal((await h.tool("logs",{id:"s1"})).runs.length,0);
});

test("a failed session claim leaves the cursor intact and other tasks keep running",async t=>{
	const h=await setup(t);
	const {db}=await import("./ledger.ts");
	await h.tool("create",{spec:new Date(h.start+60000).toISOString(),prompt:"first"});
	await h.command("add 1m -- second");
	db.exec("CREATE TEMP TRIGGER fault BEFORE INSERT ON runs WHEN NEW.task='s1' BEGIN SELECT RAISE(ABORT,'write failure'); END");
	try {
		h.at(60000);
		assert.equal(h.sent.length,1);
		assert.match(h.sent[0],/second/);
		assert.equal(h.delay(),5000);
		assert.equal((await h.tool("list")).tasks[0].nextAt,new Date(h.start+60000).toISOString());
		assert.ok(h.notices.some(n=>n.includes("write failure")));
	} finally {db.exec("DROP TRIGGER fault");}
	h.at(65000);
	assert.equal(h.sent.length,2);
	assert.match(h.sent[1],/first/);
	assert.equal((await h.tool("logs",{id:"s1"})).runs[0].due,new Date(h.start+60000).toISOString());
});

test("resume all skips expired tasks and restores valid ones", async t=>{
	const h=await setup(t);
	await h.tool("create",{spec:new Date(h.start+10000).toISOString(),prompt:"expired"});
	await h.command("add 1m -- regular");
	await h.command("pause all");
	h.at(20000);
	const {message}=await h.tool("manage",{action:"resume",id:"all"});
	assert.match(message,/已恢复: s2/);
	assert.match(message,/s1 一次性时间已过/);
	assert.deepEqual((await h.tool("list")).tasks.map(s=>s.paused),[true,false]);
	h.at(60000);
	assert.equal(h.sent.length,1);
	assert.match(h.sent[0],/regular/);
});

test("temporary final-write failure retries only the result and preserves the next run", async t=>{
	const h=await setup(t);
	const {db}=await import("./ledger.ts");
	await h.command("add 1m -- periodic");
	h.at(60000);
	h.events.message_start({message:{role:"user",content:h.sent[0]}});
	db.exec("CREATE TEMP TRIGGER finish_fault BEFORE UPDATE OF ended ON runs BEGIN SELECT RAISE(ABORT,'temporary failure'); END");
	try {
		h.events.agent_end({messages:[{role:"assistant",stopReason:"stop"}]});
		h.at(65000);
		assert.equal(h.sent.length,1);
		assert.equal((await h.tool("logs",{id:"s1"})).runs[0].ended,null);
	} finally { db.exec("DROP TRIGGER finish_fault"); }
	h.at(70000);
	const [first]=(await h.tool("logs",{id:"s1"})).runs;
	assert.equal(first.ended,new Date(h.start+60000).toISOString());
	assert.match(first.status,/完成/);
	assert.equal(h.sent.length,1);
	h.at(120000);
	assert.equal(h.sent.length,2);
});

test("queued work cannot accept evidence created before the user message starts",async t=>{
	const h=await setup(t);
	h.ctx.isIdle=()=>false;
	const file=join(process.env.PI_SCHEDULE_DIR,"queued.log");
	await h.tool("create",{spec:"1m",prompt:"queued",verify:{file,contains:"PASS"}});
	h.at(60000);
	writeFileSync(file,"PASS before execution");
	h.at(65000);
	h.events.message_start({message:{role:"user",content:h.sent[0]}});
	h.events.agent_end({messages:[{role:"assistant",stopReason:"stop"}]});
	const [first]=(await h.tool("logs",{id:"s1"})).runs;
	assert.equal(first.started,new Date(h.start+65000).toISOString());
	assert.match(first.status,/验收失败/);
	h.at(120000);
	h.events.message_start({message:{role:"user",content:h.sent[1]}});
	writeFileSync(file,"PASS during execution");
	h.events.agent_end({messages:[{role:"assistant",stopReason:"stop"}]});
	assert.match((await h.tool("logs",{id:"s1"})).runs[0].status,/验收通过/);
});

test("Herdr refreshes the baseline in the receiving session", async t=>{
	let text;
	const h=await setup(t,{async exec(_,args){text=args.at(-1);return {code:0}}});
	const file=join(process.env.PI_SCHEDULE_DIR,"before-herdr");
	await h.tool("create",{mode:"spawn",spec:"1m",prompt:"check",verify:{file}});
	h.at(60000);
	await wait(5);
	writeFileSync(file,"started by someone else");
	h.events.message_start({message:{role:"user",content:text}});
	h.events.agent_end({messages:[{role:"assistant",stopReason:"stop"}]});
	assert.match((await h.tool("logs",{id:"s1"})).runs[0].status,/验收失败/);
});

test("stale background edits, deletes and launch rollbacks cannot overwrite newer data",async ()=>{
	const {saveJob,jobs}=await import("./background.ts");
	const id="bconflict";
	const read=()=>jobs().find(j=>j.id===id);
	const rollbackCreate=saveJob({id,mode:"background",prompt:"initial",paused:true});
	const old=read();
	const rollbackUpdate=saveJob({...read(),prompt:"changed"});
	assert.throws(()=>saveJob({...old,removed:true}),/已被修改或删除/);
	assert.throws(()=>saveJob({...old,prompt:"stale"}),/已被修改或删除/);
	saveJob({...read(),prompt:"latest"});
	rollbackCreate();
	rollbackUpdate();
	assert.equal(read().prompt,"latest");
	const stale=read();
	saveJob({...read(),removed:true});
	assert.throws(()=>saveJob({...stale,paused:false}),/已被修改或删除/);
	assert.equal(read(),undefined);
});

test("timeout aborts even if the status update fails and agent_end arrives later",async t=>{
	const h=await setup(t);
	const {db}=await import("./ledger.ts");
	let aborted=0;
	h.ctx.abort=()=>aborted++;
	await h.tool("create",{spec:"1m",prompt:"timeout",timeoutSeconds:1});
	h.at(60000);
	h.events.message_start({message:{role:"user",content:h.sent[0]}});
	db.exec("CREATE TEMP TRIGGER reject_timeout BEFORE UPDATE OF status ON runs WHEN NEW.status='执行超时，正在中止' BEGIN SELECT RAISE(ABORT,'timeout write failure'); END");
	try { await wait(1150); }
	finally {db.exec("DROP TRIGGER reject_timeout");}
	assert.equal(aborted,1);
	h.events.agent_end({messages:[{role:"assistant",stopReason:"stop"}]});
	assert.equal((await h.tool("logs",{id:"s1"})).runs[0].status,"执行超时");
	assert.equal(h.last().result,"执行超时");
});

test("a failed spawn progress write cannot crash the worker or disable its timeout", {skip:process.platform!=="linux"},async()=>{
	const {runPi}=await import("./background.ts");
	const {root,db,claim,finish}=await import("./ledger.ts");
	const dir=mkdtempSync(join(root,"spawn-fault-"));
	writeFileSync(join(dir,"pi"),"#!/bin/sh\nexec /bin/sleep 12\n",{mode:0o700});
	const token=claim("background","bfault",1,1);
	const old=process.env.PATH;
	process.env.PATH=dir;
	db.exec("CREATE TEMP TRIGGER reject_spawn BEFORE UPDATE OF status ON runs WHEN NEW.status='后台运行中' BEGIN SELECT RAISE(ABORT,'spawn write failure'); END");
	try {
		const result=await runPi({id:"bfault",mode:"background",cwd:dir,prompt:"test",timeoutSeconds:1},token);
		assert.equal(result,"执行超时");
	} finally {
		process.env.PATH=old;
		db.exec("DROP TRIGGER reject_spawn");
		finish(token,"test done");
	}
});

test("a second process replays the exact pending result even after child exit",async()=>{
	const {db,claim,finish,progress,flushResults,history}=await import("./ledger.ts");
	const {spawnSync}=await import("node:child_process");
	const token=claim("cross","s1",1,0);
	const child=spawnSync(process.execPath,["-e",""]);
	progress(token,"后台运行中",child.pid);
	db.exec("CREATE TEMP TRIGGER reject_finish BEFORE UPDATE OF ended ON runs BEGIN SELECT RAISE(ABORT,'temporary finish failure'); END");
	try { finish(token,"结果已确认"); }
	finally {db.exec("DROP TRIGGER reject_finish");}
	const observer=spawnSync(process.execPath,["--input-type=module","-e",
		'import {history} from "./ledger.ts"; console.log(history("cross","s1")[0].status)'],{encoding:"utf8"});
	assert.equal(observer.status,0,observer.stderr);
	assert.equal(observer.stdout.trim(),"结果已确认");
	assert.equal(flushResults(),true);
	assert.equal(history("cross","s1")[0].status,"结果已确认");
});

test("late authoritative completion can repair an orphan result but cannot replace a completed run", async()=>{
	const {claim,finish,history}=await import("./ledger.ts");
	const token=claim("late","s1",1,0);
	finish(token,"执行进程已退出，结果未知","已提交");
	finish(token,"已完成");
	finish(token,"不应覆盖");
	assert.equal(history("late","s1")[0].status,"已完成");
});

test("restoring after process exit replays the result without running the job",async()=>{
	const {spawnSync}=await import("node:child_process");
	const {restore}=await import("./restore.ts");
	const {history}=await import("./ledger.ts");
	const child=spawnSync(process.execPath,["--input-type=module","-e",`
		import {db,claim,finish} from "./ledger.ts";
		const token=claim("lost","s1",2,0);
		db.exec("CREATE TEMP TRIGGER fail BEFORE UPDATE OF ended ON runs BEGIN SELECT RAISE(ABORT,'fault'); END");
		finish(token,"进程退出前的真实结果");
	`],{encoding:"utf8"});
	assert.equal(child.status,0,child.stderr);
	restore(()=>assert.fail("unexpected task"));
	assert.equal(history("lost","s1")[0].status,"进程退出前的真实结果");
});

test("removing a queued task closes history and no longer makes a new task look busy",async t=>{
	const options=[];
	const h=await setup(t,{sendUserMessage(_,opt){options.push(opt)}});
	h.ctx.isIdle=()=>false;
	await h.command("add 1m -- pending");
	h.at(60000);
	await h.command("rm s1");
	assert.match(h.notices.at(-1),/仍可能执行/);
	const [run]=(await h.tool("logs",{id:"s1"})).runs;
	assert.match(run.status,/已删除.*未确认送达/);
	assert.ok(run.ended);
	h.ctx.isIdle=()=>true;
	await h.command("add 1m -- new");
	h.at(120000);
	assert.deepEqual(options,[{deliverAs:"followUp"},undefined]);
});

test("removal does not discard the actual outcome of a started injection",async t=>{
	const h=await setup(t);
	await h.command("add 1m -- active");
	h.at(60000);
	h.events.message_start({message:{role:"user",content:h.sent[0]}});
	await h.command("rm s1");
	h.events.agent_end({messages:[{role:"assistant",stopReason:"stop"}]});
	assert.match((await h.tool("logs",{id:"s1"})).runs[0].status,/完成/);
});

test("SQLite contention yields to an active deadline, then retries the original occurrence",async t=>{
	const h=await setup(t);
	const {DatabaseSync}=await import("node:sqlite");
	const {root,db}=await import("./ledger.ts");
	const writer=new DatabaseSync(join(root,"tasks.sqlite"));
	let elapsed=0;
	h.ctx.abort=()=>{elapsed=performance.now()-start;};
	await h.tool("create",{spec:"1m",prompt:"timed",timeoutSeconds:2});
	await h.command("add 61s -- other");
	h.at(60000);
	const start=performance.now();
	h.events.message_start({message:{role:"user",content:h.sent[0]}});
	assert.equal(db.prepare("PRAGMA busy_timeout").get().timeout,0);
	writer.exec("BEGIN IMMEDIATE");
	try {
		await wait(1000);
		const before=performance.now();
		h.at(61000);
		assert.ok(performance.now()-before<300);
		assert.equal(h.sent.length,1);
		assert.equal(h.delay(),250);
		await wait(1250);
		assert.ok(elapsed>=1850 && elapsed<2250,"abort fired after "+elapsed+"ms");
	} finally {writer.exec("ROLLBACK");writer.close();}
	h.events.agent_end({messages:[{role:"assistant",stopReason:"aborted"}]});
	h.at(62500);
	assert.equal(h.sent.length,2);
	assert.match(h.sent[1],/other$/);
	assert.equal((await h.tool("logs",{id:"s2"})).runs[0].due,new Date(h.start+61000).toISOString());
});

test("late delivery after branch switch cannot start an identical new injection",async t=>{
	const h=await setup(t);
	h.ctx.isIdle=()=>false;
	await h.command("add 1m -- repeat");
	h.at(60000);
	await h.command("rm s1");
	h.entries.length=0;
	await h.events.session_tree({},h.ctx);
	await h.command("add 1m -- repeat");
	h.at(120000);
	assert.equal(h.sent.length,2);
	assert.notEqual(h.sent[0],h.sent[1]);
	h.events.message_start({message:{role:"user",content:h.sent[0]}});
	h.events.agent_end({messages:[{role:"assistant",stopReason:"stop"}]});
	const [pending]=(await h.tool("logs",{id:"s1"})).runs;
	assert.equal(pending.ended,null);
	assert.match(pending.status,/followUp/);
	h.events.message_start({message:{role:"user",content:h.sent[1]}});
	h.events.agent_end({messages:[{role:"assistant",stopReason:"stop"}]});
	assert.match((await h.tool("logs",{id:"s1"})).runs[0].status,/完成/);
});

test("Herdr timeout survives failed start registration, and handoff cannot be replayed",async t=>{
	let message,aborted=0;
	const h=await setup(t,{async exec(_,args){message=args.at(-1);return {code:0}}});
	const {db}=await import("./ledger.ts");
	h.ctx.abort=()=>aborted++;
	await h.tool("create",{mode:"spawn",spec:"1m",prompt:"timed",timeoutSeconds:1});
	h.at(60000);
	await wait(5);
	db.exec("CREATE TEMP TRIGGER fail_herdr BEFORE UPDATE OF started ON runs BEGIN SELECT RAISE(ABORT,'start write failure'); END");
	try {h.events.message_start({message:{role:"user",content:message}});}
	finally {db.exec("DROP TRIGGER fail_herdr");}
	assert.ok(h.notices.some(n=>n.includes("start write failure")));
	await wait(1150);
	assert.equal(aborted,1);
	h.events.agent_end({messages:[{role:"assistant",stopReason:"aborted"}]});
	assert.equal((await h.tool("logs",{id:"s1"})).runs[0].status,"执行超时");
	h.events.message_start({message:{role:"user",content:message}});
	await wait(1100);
	assert.equal(aborted,1);
});

test("background worker waits asynchronously for a write lock without dropping a one-shot", {skip:process.platform!=="linux"},async()=>{
	const {DatabaseSync}=await import("node:sqlite");
	const {root,history}=await import("./ledger.ts");
	const {saveJob,worker,jobs}=await import("./background.ts");
	const writer=new DatabaseSync(join(root,"tasks.sqlite"));
	const id="blockretry";
	const at=Date.now()-100;
	const dir=mkdtempSync(join(root,"worker-lock-"));
	writeFileSync(join(dir,"pi"),'#!/bin/sh\necho run >> count\n',{mode:0o700});
	const old=process.env.PATH;
	process.env.PATH=dir;
	saveJob({id,mode:"background",spec:new Date(at).toISOString(),cwd:dir,nextAt:at,prompt:"test"});
	try {
		writer.exec("BEGIN IMMEDIATE");
		const running=worker(id);
		await wait(150);
		assert.equal(history("background",id).length,0);
		writer.exec("ROLLBACK");
		await running;
		assert.equal(history("background",id).length,1);
		assert.equal(readFileSync(join(dir,"count"),"utf8"),"run\n");
	} finally {
		writer.close();
		process.env.PATH=old;
		saveJob({...jobs().find(j=>j.id===id),removed:true});
	}
});

test("a consumed Herdr handoff prevents a second launch after a late CLI failure",async t=>{
	const h=await setup(t,{async exec(_,args){
		h.events.message_start({message:{role:"user",content:args.at(-1)}});
		return {code:1,killed:true};
	}});
	await h.command("spawn 1m -- already received");
	h.at(60000);
	await wait(10);
	const [active]=(await h.tool("logs",{id:"s1"})).runs;
	assert.equal(active.status,"Herdr 执行中");
	assert.equal(active.ended,null);
	h.events.agent_end({messages:[{role:"assistant",stopReason:"stop"}]});
	assert.match((await h.tool("logs",{id:"s1"})).runs[0].status,/Herdr 会话轮次完成/);
});

test("an overlap is recorded as skipped, persisted and not repeated after reload",async t=>{
	const h=await setup(t);
	await h.command("add 1m -- periodic");
	h.at(60000);
	h.events.message_start({message:{role:"user",content:h.sent[0]}});
	h.at(120000);
	assert.equal(h.sent.length,1);
	const [skipped,active]=(await h.tool("logs",{id:"s1"})).runs;
	assert.match(skipped.status,/上次执行未结束，本次跳过/);
	assert.ok(skipped.ended);
	assert.equal(skipped.due,new Date(h.start+120000).toISOString());
	assert.equal(active.ended,null);
	assert.equal(h.last().nextAt,h.start+180000);
	assert.match(h.last().result,/本次跳过/);
	assert.equal((await h.tool("list")).tasks[0].result,skipped.status);
	await h.events.session_start({},h.ctx);
	h.at(150000);
	assert.equal(h.sent.length,1);
	h.at(180000);
	assert.equal(h.sent.length,2);
});

test("a busy database still shows the overlap in the session entry",async t=>{
	const h=await setup(t);
	const {db}=await import("./ledger.ts");
	await h.command("add 1m -- periodic");
	h.at(60000);
	h.events.message_start({message:{role:"user",content:h.sent[0]}});
	db.exec("CREATE TEMP TRIGGER reject_skip BEFORE INSERT ON runs BEGIN SELECT RAISE(ABORT,'skip write failure'); END");
	try { h.at(120000); }
	finally {db.exec("DROP TRIGGER reject_skip");}
	assert.equal(h.sent.length,1);
	assert.match(h.last().result,/本次跳过/);
	assert.equal(h.last().nextAt,h.start+180000);
	assert.equal((await h.tool("logs",{id:"s1"})).runs.length,1);
});

test("pausing a background job cancels a manual run that has not started",async t=>{
	const {saveJob,jobs}=await import("./background.ts");
	const id="bmanual";
	const nextAt=Date.now()+3600000;
	saveJob({id,mode:"background",spec:"1h",prompt:"manual",cwd:process.cwd(),paused:true,manual:true,nextAt});
	try {
		const h=await setup(t);
		assert.equal(jobs().find(j=>j.id===id).manual,true);
		const {message}=await h.tool("manage",{action:"pause",id});
		assert.match(message,/已暂停: bmanual/);
		const job=jobs().find(j=>j.id===id);
		assert.equal(job.paused,true);
		assert.equal(job.manual,false);
		assert.equal(job.nextAt,nextAt);
	} finally {saveJob({...jobs().find(j=>j.id===id),removed:true});}
});

test("a lost systemd-run race does not roll back the edit that asked for a worker",async()=>{
	const {startWorker}=await import("./background.ts");
	const {root}=await import("./ledger.ts");
	const dir=mkdtempSync(join(root,"systemd-"));
	const old=process.env.PATH;
	writeFileSync(join(dir,"systemctl"),`#!/bin/sh
if [ "$2" = is-active ]; then [ -e "${dir}/launched" ] && exit 0; exit 3; fi
exit 0
`,{mode:0o700});
	writeFileSync(join(dir,"systemd-run"),`#!/bin/sh
touch "${dir}/launched"
echo "Failed to start unit: Unit pi-schedule-brace.service already exists." >&2
exit 1
`,{mode:0o700});
	process.env.PATH=dir+":"+old;
	try { startWorker("brace"); }
	finally {process.env.PATH=old;rmSync(dir,{recursive:true,force:true});}
});

test("the restore installer warns when lingering is off",async()=>{
	const {spawnSync}=await import("node:child_process");
	const dir=mkdtempSync(join(tmpdir(),"install-"));
	const {PATH,XDG_CONFIG_HOME}=process.env;
	writeFileSync(join(dir,"loginctl"),'#!/bin/sh\necho "Linger=$LINGER"',{mode:0o700});
	writeFileSync(join(dir,"systemctl"),"#!/bin/sh\nexit 0\n",{mode:0o700});
	const install=(linger)=>spawnSync("bash",["install-restore.sh"],{encoding:"utf8",env:{...process.env,PATH:dir+":"+PATH,XDG_CONFIG_HOME:dir,LINGER:linger}});
	const warn=install("no");
	try {
		assert.equal(warn.status,0,warn.stderr);
		assert.match(warn.stderr,/lingering is off/);
		assert.match(warn.stderr,/loginctl enable-linger/);
		const quiet=install("yes");
		assert.equal(quiet.status,0,quiet.stderr);
		assert.doesNotMatch(quiet.stderr,/lingering/);
	} finally {Object.assign(process.env,{PATH,XDG_CONFIG_HOME});rmSync(dir,{recursive:true,force:true});}
});
