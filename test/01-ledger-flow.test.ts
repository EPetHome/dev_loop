import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { changedPromptRunner, fixture as makeFixture, checkedFixture, fixtureWindow, fixtureChecks, fakeLeadActions, until, write, sq, MUST, PASS, getJson, ROOT, NODE, writeFixtureScript } from "./helpers.ts";
import { Ledger, locked, PHASES, type Task } from "../src/core/store.ts";
import { binding } from "../src/core/inputs.ts";
import { alive } from "../src/infra/exec.ts";
import { control, inbox } from "./window-fixture.ts";
import { gitText } from "../src/infra/git.ts";
import { state } from "../src/core/state.ts";
import { decide } from "../src/cli/tick.ts";
import { timerPlist } from "../src/cli/inspect.ts";
const fgit=(t:Task,...args:string[])=>gitText(t.worktree,args);
const fixture=(t:Parameters<typeof makeFixture>[0],options:Parameters<typeof makeFixture>[1]={})=>makeFixture(t,{...options,reuseCli:true});
const stat=(l:Ledger)=>state(l,false);
const mergeNotices=(t:Task)=>inbox(t).filter(r=>r.customType==="dev-loop-merge");
const titleOf=(t:Task,pid:number)=>readFileSync(join(t.dir,`title-${pid}`),"utf8");
const wakeToWindow=async(f:ReturnType<typeof fixture>,dir:string)=>(await f.pump(dir,l=>{
  const s=stat(l);return s.busy && !s.running && !s.queued;
})).task;
const change=(t:Task,text="repaired\n")=>write(join(t.worktree,"src/app.txt"),text);
const deliver=(f:ReturnType<typeof fixture>,t:Task,...opts:string[])=>f.call(["交付",...opts],t.worktree,{LOOP_TASK_DIR:t.dir,LOOP_ROLE:"development"});
const wait=(f:ReturnType<typeof fixture>,t:Task)=>f.pump(t.dir,l=>!!stat(l).wait);
const checkedWindow=checkedFixture({},f=>fakeLeadActions(f,`if(has('开发会话异常')) act('重开会话',{mode:'窗口'}); else later();`));

// 各用例持有独立仓库、任务目录和窗口；串行的只保留每个场景内部的状态转换。
describe("隔离账本流程",{concurrency:3},registerCases);
function registerCases() {
test("T12 · 自行 Git commit 崩窗不算交付，经组长重开及收货才复测",async t=>{
  const f=fixture(t);
  fakeLeadActions(f,`if(has('开发会话异常')) act('重开会话',{mode:'窗口'}); else if(has('停下没交付')) act('收货',{sha:wake.sha}); else later();`);
  const x=await open(f), original=stat(new Ledger(x.dir)).window!;
  change(x,"未收货\n");fgit(x,"commit","-am","开发自己提交");process.kill(original.owner!.pid,"SIGKILL");
  await f.pump(x.dir,l=>stat(l).busy && stat(l).window?.n!==original.n);
  assert.equal(stat(new Ledger(x.dir)).window?.file,original.file);assert(!new Ledger(x.dir).delivery);
  await control(x,{type:"settle",text:"这是已做好的版本。"});
  const l=await f.pump(x.dir,l=>!!l.last("完成"));assert.equal(l.delivery?.commit,fgit(x,"rev-parse","HEAD"));
  assert(!l.last("提醒") && !l.last("分诊"));
});
const status=async(f:ReturnType<typeof fixture>,t:Task)=>(await f.call(["查询",t.executionId])).executions[0];
const open=fixtureWindow;
const received=async(f:ReturnType<typeof fixture>,text="repaired\n")=>{const t=await f.prepare();change(t,text);return {t,...await deliver(f,t)};};

 test("A2 · 伪造完成、删改 status/checks 都不能让合入和部署放行",async t=>{
  const f=fixture(t), {t:x,commit}=await received(f); const dev=f.git("rev-parse","dev");
  locked(x.dir,l=>l.add({type:"完成",sha:commit}));
  write(join(x.dir,"checks.jsonl"),'{"step":"复测","result":"通过"}\n{"step":"评审","result":"通过"}\n');
  write(join(x.dir,"status.json"),'{"state":"completed"}');
  for (const op of ["合入","部署"]) await assert.rejects(f.call([op,x.executionId]),(e:any)=>/放行资格不足/.test(e.stderr));
  assert.equal(f.git("rev-parse","dev"),dev); assert.equal((await status(f,x)).ledger.audit[0].step,"完成");
  await f.pump(x.dir,l=>!!l.last("评审"));
});

test("A3/T5/T8 · 窗口原话和正式答复分别留痕，原文进评审输入",async t=>{
  const f=fixture(t), x=await open(f);
  const ask=(text:string)=>f.call(["提问",text],x.worktree,{LOOP_TASK_DIR:x.dir,LOOP_ROLE:"development"});
  await ask("先做哪一种？");await f.call(["答复",x.executionId,"--话","只做第一种"]);
  await control(x,{type:"settle"});await until(x.dir,()=>inbox(x),items=>items.some(r=>r.content.includes("只做第一种")));
  await ask("第一种是否包含旧配置？");await control(x,{type:"input",text:"  兼容旧配置  "});
  change(x);await deliver(f,x);await control(x,{type:"settle"});
  const l=await f.pump(x.dir,l=>!!l.last("完成"));assert.equal(l.last("分诊"),undefined);assert.equal(state(l).question,undefined);
  const input=readFileSync(l.last("评审")!.check!.evidence[0],"utf8");assert.match(input,/只做第一种/);assert.match(input,/  兼容旧配置  /);
});

test("A4/T11/T13 · agent_end 不补步骤；error 交组长；Esc 停住且答复后续用会话",async t=>{
  const f=fixture(t), x=await open(f);change(x,"半成品\n");
  await control(x,{type:"pre-retry"});assert.equal(decide(new Ledger(x.dir))?.text,"窗口忙");assert.equal(inbox(x).length,1);
  await control(x,{type:"settle",reason:"error",error:"fetch failed"});
  const failed=await f.pump(x.dir,l=>l.rows.some(r=>r.event==="开发会话异常"));
  assert(!failed.delivery && !failed.last("评审") && !failed.last("复测") && !failed.last("等本人"));
  await control(x,{type:"turn"});await control(x,{type:"settle",reason:"aborted",aborted:true});
  const previous=stat(new Ledger(x.dir)).window!;await control(x,{type:"close"});f.pulse();
  assert.equal((await status(f,x)).message,"本人中止，等本人说话");assert.equal(stat(new Ledger(x.dir)).window?.n,previous.n);
  await f.call(["答复",x.executionId,"--话","继续"]);const l=await f.pump(x.dir,l=>stat(l).busy && stat(l).window?.n!==previous.n);
  assert.equal(stat(l).window?.file,previous.file);assert.match(inbox(x).at(-1)!.content,/本人答复：继续/);
});

const blocker=PASS.replace("- 疑问示例","- 阻断：是否保留旧配置？"), words="保留旧配置即可，不改代码";
const blockedFixture=checkedFixture({reviewer:`if grep -Fq ${sq(words)} "$2"; then printf %s ${sq(PASS)}; else printf %s ${sq(blocker)}; fi`},
  f=>fakeLeadActions(f,`if(has('评审阻断')) report('需求疑问','阻断：是否保留旧配置？');
    else if(has('停下没交付')) act('收货',{sha:wake.sha}); else later();`),"阻断评审");
for (const manual of [true,false]) test(`R2-2 · 阻断疑问答复后${manual ? "原样交付" : "组长收货"}在同 SHA 重评`,async t=>{
  const f=await blockedFixture(t), x=await open(f), first=new Ledger(x.dir).delivery!;
  await control(x,{type:"settle"});
  let l=await wait(f,x);assert.match(stat(l).wait?.text || "",/阻断/);assert.equal(stat(l).returned("评审").length,0);
  const retest=l.last("复测")!.n;
  await f.call(["答复",x.executionId,"--话",words]);await until(x.dir,()=>stat(new Ledger(x.dir)).busy,Boolean);
  if (manual) assert.equal((await deliver(f,x)).commit,first.commit);
  await control(x,{type:"settle",text:"已按澄清检查，无需代码改动。"});
  l=await f.pump(x.dir,l=>!!l.last("完成"));
  assert.equal(l.rows.filter(r=>r.type==="提交").length,1);assert.equal(l.last("复测")!.n,retest);
  assert.deepEqual(l.rows.filter(r=>r.type==="评审").map(r=>[r.sha,!!r.blocker]),[[first.commit,true],[first.commit,false]]);
  assert.equal(stat(l).todo.length,0);assert.equal(stat(l).wait,undefined);
});

test("R2-3 · 接受未验证关闭旧待办并续完授权收尾，不吞之后的指令",async t=>{
  const flow=["开发评审","测试","合入","部署","推送"], f=fixture(t,{reviewer:`printf %s ${sq(MUST)}`,card:{flow,limits:{开发评审:{maxRepairs:1}}},config:{deploy:{cmd:"deploy.sh",check:"check.sh",rollback:"rollback.sh"}}});
  fakeLeadActions(f,`if(has('轮数用完')) report('轮数用完'); else later();`);
  for (const script of ["deploy","check","rollback"]) writeFixtureScript(join(f.repo,script+".sh"),"sh","exit 0\n");
  f.git("add",".");f.git("commit","-m","fixtures");const origin=join(f.base,"origin.git");f.git("init","--bare",origin);f.git("remote","add","origin",origin);f.git("push","origin","dev");
  const x=await open(f);change(x);const {commit}=await deliver(f,x);await control(x,{type:"settle"});
  const waiting=await wait(f,x);assert.equal(stat(waiting).wait?.wait,"轮数用完");assert(stat(waiting).todo.length);
  await until(x.dir,()=>stat(new Ledger(x.dir)).busy,Boolean);await control(x,{type:"settle"});
  const before=inbox(x).length, merge=["合入",x.executionId,"--接受未验证","--话","确认结束此版返修，接受未验证"];
  const merged=await f.call(merge);assert(merged.unverified);
  const l=await f.pump(x.dir,l=>state(l).done);assert.equal(inbox(x).length,before);
  assert.deepEqual(await f.call(merge),merged,"重送只返回原合入回执");
  assert.equal(new Ledger(x.dir).rows.filter(r=>r.type==="接受未验证").length,1);
  assert.equal(stat(l).side("部署")?.sha,commit);assert.equal(stat(l).side("推送")?.sha,commit);assert.equal(stat(l).returned("评审").length,1);
  const intent=l.last("接受未验证")!;l.rows.push({type:"答复",n:l.rows.at(-1)!.n+1,at:intent.at,todo:"后来的一项请求"});
  assert.deepEqual(stat(l).undelivered.map(r=>[r.todo,r.notice]),[["后来的一项请求",true]],"已合入后仍送达原话，不恢复开发");
});

test("A5/T10 · 三次组长放行后同一评审成功；一次结论，决定可查",async t=>{
  const f=fixture(t,{reviewer:`[ "$(grep -c review "$LOOP_TASK_DIR/order")" -gt 3 ] || { echo 'fetch failed' >&2; exit 1; }\nprintf '%s' ${sq(PASS)}`});
  fakeLeadActions(f,`if(has('工具失败')) act('重跑',{step:'评审',sha:wake.sha}); else later();`);const {t:x}=await received(f);
  const l=await f.pump(x.dir,l=>!!l.last("完成")), s=await status(f,x);
  assert.equal(l.rows.filter(r=>r.type==="评审" && r.result==="通过").length,1);assert.equal(l.rows.filter(r=>r.type==="评审" && r.kind==="重试").length,3);
  assert.equal(s.ledger.waiting,null);assert.equal(s.ledger.lead.decisions.filter((r:any)=>r.action==="重跑" && r.accepted).length,3);
  for(const rule of [6,7,8]) assert(s.ledger.decisions.some((r:any)=>r.rule===rule));
});

test("A6 · W3-C 首轮原文缺触发标签；重排企图改通过也保留七条必修",async t=>{
  const original=readFileSync(join(ROOT,"test/fixtures/w3c-first-review.md"),"utf8"), f=fixture(t,{reviewer:`case "$2" in *reformat*) printf %s ${sq(PASS)};; *) printf %s ${sq(original)};; esac`});
  const {t:x}=await received(f), l=await f.pump(x.dir,l=>!!l.last("发回")), r=l.last("评审");
  assert.equal(r?.result,"必修");assert.equal(r?.value.items.length,7);assert.equal(r?.check?.evidence.filter(p=>p.includes("-重排原文")).length,1);assert(!r?.kind);
});

test("A7/T15/T16 · 未授权无写入；重复开工返回同号；依赖推迟取 dev 起点并随上游停止",async t=>{
  const f=fixture(t), bpath=write(join(f.repo,"B.json"),JSON.stringify({...f.raw,name:"B",tasks:[{...f.raw.tasks[0],name:"B"}]}));
  const args=["开工",f.card,bpath,"--依赖","2=1","--话","本人同意开工"];
  await assert.rejects(f.call(args),(e:any)=>/没有授权合入/.test(e.stderr));assert(!existsSync(f.root));
  write(f.card,JSON.stringify({...f.raw,flow:[...f.raw.flow,"合入"]}));
  const a=await f.call(args), repeated=await f.call(args);assert.equal(a.executionId,repeated.executionId);
  const dependent=join(f.root,a.executions[1]),x=await wakeToWindow(f,a.taskDir);
  await f.call(["提问","核对边界"],x.worktree,{LOOP_TASK_DIR:x.dir});f.pulse();assert(!new Ledger(dependent).last("准备好"));
  await f.call(["停止",x.executionId]);assert.equal((await status(f,new Ledger(dependent).task)).state,"cancelled");
  const changed=await f.call(["开工",f.card,bpath]);assert.notEqual(changed.executionId,a.executionId);
  const a2=await wakeToWindow(f,changed.taskDir);change(a2);await deliver(f,a2);await control(a2,{type:"settle"});
  await f.pump(a2.dir,l=>!!stat(l).side("合入"));
  const next=join(f.root,changed.executions[1]);const prepared=await f.pump(next,l=>!!l.last("准备好"));assert.equal(prepared.task.baseCommit,f.git("rev-parse","dev"));
  assert.equal(new Ledger(a2.dir).rows.filter(r=>r.type==="窗口" && r.status==="开").length,1);
});

test("N4 返修 1 · 同批下一卡开窗后，已完成卡仍可在原 Pi 窗口合入",async t=>{
  const f=fixture(t), bpath=write(join(f.repo,"B.json"),JSON.stringify({...f.raw,name:"B",tasks:[{...f.raw.tasks[0],name:"B"}]}));
  f.env.TEST_WINDOW_UI="yes";
  const batch=await f.call(["开工",f.card,bpath]), x=await wakeToWindow(f,batch.taskDir), bdir=join(f.root,batch.executions[1]);
  assert(!new Ledger(bdir).last("准备好"));
  const owner=stat(new Ledger(x.dir)).window!.owner!;
  change(x);const {commit}=await deliver(f,x);await control(x,{type:"settle"});await fixtureChecks(f,x);
  await f.pump(x.dir,l=>!!l.last("完成"));
  const next=await f.pump(bdir,l=>stat(l).busy);
  assert.equal(stat(new Ledger(x.dir)).windowLive,true,"下一卡开窗不能关闭前一张完成卡");
  await until(x.dir,()=>titleOf(x,owner.pid),s=>s.startsWith("【完成】"));
  await control(x,{type:"input",text:"合入"});
  const l=await f.pump(x.dir,l=>!!l.last("合入"));
  const tip=l.last("合入")!.value.devAfter;
  assert.equal(f.git("rev-parse","dev"),tip);
  assert.equal(f.git("rev-parse","dev^2"),commit);
  await control(x,{type:"settle"}); // Pi 空闲时将不触发模型的说明写进会话。
  const notices=await until(x.dir,()=>mergeNotices(x),rows=>rows.length>0);
  assert.deepEqual(notices.map(n=>[n.pid,n.triggerTurn]),[[owner.pid,false]]);
  assert.match(notices[0].content,new RegExp(tip));
  await until(x.dir,()=>titleOf(x,owner.pid),s=>s.startsWith("【已合入】"));
  assert.equal(stat(new Ledger(bdir)).window?.n,stat(next).window?.n);
});

test("N4 返修 3 · 未成功合入时 Pi 崩窗，由组长重开补发一条失败说明",async t=>{
  const f=await checkedWindow(t);f.env.TEST_WINDOW_UI="yes";
  // 新窗保存说明后、登记已送达前再杀一次 Pi，检查会话去重而不靠进程内游标。
  const interrupted=join(f.base,"notice-before-ack"), shim=write(join(f.base,"kill-before-notice-ack.mjs"),`
import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
const append=fs.appendFileSync, marker=${JSON.stringify(interrupted)};
fs.appendFileSync=(path,data,...opts)=>{
  if (typeof path==='string' && path.endsWith('/ledger.jsonl') && String(data).includes('"type":"合入送达"') && !fs.existsSync(marker)) {
    fs.writeFileSync(marker,String(process.pid)); process.kill(process.pid,'SIGKILL');
  }
  return append(path,data,...opts);
}; syncBuiltinESMExports();`);
  f.env.NODE_OPTIONS=[f.env.NODE_OPTIONS,`--import=${pathToFileURL(shim).href}`].filter(Boolean).join(" ");
  const x=await open(f), old=stat(new Ledger(x.dir)).window!;
  await control(x,{type:"settle"});await f.pump(x.dir,l=>!!l.last("完成"));
  write(join(f.repo,"src/app.txt"),"未提交的 dev 修改\n"); // 用 Git 拒绝快进保留未合入的回执恢复路径。
  await control(x,{type:"input",text:"合入"});
  process.kill(old.owner!.pid,"SIGKILL");
  const merged=await f.pump(x.dir,l=>!!l.last("合入"));
  assert.equal(stat(merged).windowLive,false);
  assert.deepEqual(mergeNotices(x),[]);
  const result=merged.last("合入")!;
  assert.equal(result.result,"失败");
  const reopenedAfterResult=(l:Ledger)=>l.rows.find(r=>r.type==="窗口" && r.status==="开" && r.n>result.n);
  const reopened=reopenedAfterResult(await f.pump(x.dir,l=>!!reopenedAfterResult(l)))!;
  assert.equal(reopened.file,old.file);
  const notices=await until(x.dir,()=>mergeNotices(x),rows=>rows.length>0);
  assert.deepEqual(notices.map(n=>[n.pid,n.triggerTurn]),[[reopened.owner!.pid,false]]);
  assert(notices[0].content.includes(result.text!));
  await until(x.dir,()=>readFileSync(interrupted,"utf8"),pid=>Number(pid)===reopened.owner!.pid);
  const acknowledged=await f.pump(x.dir,l=>l.last("合入送达")?.ref===result.n);
  const last=stat(acknowledged).window!;
  assert(last.n>reopened.n);
  assert.equal(last.file,old.file);
  assert.equal(acknowledged.last("合入送达")?.source,last.n);
  await until(x.dir,()=>titleOf(x,last.owner!.pid),s=>s.startsWith("【合入失败】"));
  assert.equal(mergeNotices(x).length,1);
});

test("N6 · 同窗合入后的原版本收尾", async t => {
  const f = fixture(t, {config: {deploy: {cmd: "deploy.sh", check: "check.sh", rollback: "rollback.sh"}}});
  for (const file of ["deploy", "check", "rollback"])
    writeFixtureScript(join(f.repo, file + ".sh"), "sh", 'printf "%s" "$LOOP_DEPLOY_COMMIT" > "$LOOP_EVIDENCE_DIR/' + file + '"\n');
  f.git("add", "."); f.git("commit", "-m", "temporary deployment doubles");
  f.env.TEST_WINDOW_UI = "yes";
  const x = await open(f), window = stat(new Ledger(x.dir)).window!;
  change(x); const {commit} = await deliver(f, x); await control(x, {type: "settle"}); await fixtureChecks(f,x);
  await f.pump(x.dir, l => !!l.last("完成"));
  await control(x, {type: "input", text: "合入"});
  const first = (await f.pump(x.dir, l => !!l.last("合入"))).last("合入")!;
  assert.equal(first.result, "成功");
  assert.equal(f.git("rev-parse", "dev^2"), commit);
  await until(x.dir, () => mergeNotices(x), rows => rows.some(n => n.content.includes(first.value.devAfter)));

  const run = changedPromptRunner(f);
  const pulse = async (x: Task) => assert.deepEqual((await run(["tick", x.executionId])).errors, []);
  const card = write(join(f.repo, "peer.json"), JSON.stringify({...f.raw, name: "peer", flow: [...f.raw.flow, "合入"]}));
  const peer = await f.call(["启动", card]);
  await f.call(["准备", peer.executionId]);
  const y = new Ledger(peer.taskDir).task;
  write(join(y.worktree, "src/peer.txt"), "other card\n"); const other = await deliver(f, y);
  const l = await f.pump(y.dir, l => !!l.last("合入"), {pulse: () => pulse(y)});
  assert.equal(l.last("合入")?.result, "成功");
  assert.equal(f.git("rev-parse", "dev^2"), other.commit);
  assert.equal(f.git("rev-parse", "dev^1"), first.value.devAfter);

  const unwanted = () => new Ledger(x.dir).rows.filter(r => r.n > first.n && (r.type === "发回" ||
    (r.type === "开始" || r.type === "调度") && ["复测", "评审", "开窗口"].includes(r.step || "")));
  await t.test("N6 A1 · 改评审提示词、另一卡合入后，三次 tick 仍是已合入", async () => {
    for (let i = 0; i < 3; i++) await pulse(x);
    assert.deepEqual(unwanted().map(r => r.text || r.step), []);
    const query = (await run(["查询", x.executionId])).executions[0];
    assert.equal(query.loop.phase, "已合入"); assert.equal(query.loop.retest.stale, false);
  });
  await t.test("N6 A2 · 原窗口追加部署，直接部署原收货并回显", async () => {
    await control(x, {type: "input", text: "部署"});
    const book = await f.pump(x.dir, l => !!l.last("部署") || unwanted().length > 0, {pulse: () => pulse(x)});
    const result = book.last("部署");
    assert.equal(result?.result, "成功", `未直接部署；之后的记录：${unwanted().map(r => r.text || r.step).join("、")}`);
    assert.equal(readFileSync(join(result!.value.evidenceDir, "deploy"), "utf8"), commit);
    const notices = await until(x.dir, () => mergeNotices(x), rows => rows.some(n => n.content === `已部署：${commit}`));
    assert.deepEqual(notices.map(n => n.pid), [window.owner!.pid, window.owner!.pid]);
    assert.deepEqual(unwanted(), []);
  });
});

test("N6 · 开发提问与窗口忙闲投影", async t => {
  const f = fixture(t); f.env.TEST_WINDOW_UI = "yes";
  const x = await open(f), owner = stat(new Ledger(x.dir)).window!.owner!;
  const ask = (text: string) => f.call(["提问", text], x.worktree, {LOOP_TASK_DIR: x.dir, LOOP_ROLE: "development"});
  const answer = () => f.call(["答复", x.executionId, "--话", "保留旧入口"]);
  const pulse = () => assert.deepEqual(f.pulse(x.dir).errors, []);
  const projection = () => getJson(join(x.dir, "status.json"));
  const question = "默认值取哪个？\n我先继续实现不受影响的功能。";
  await t.test("N6 A5 · 忙窗提问只记疑问，PA 投影仍是 working", async () => {
    const receipt = await ask(question);
    await pulse();
    assert.equal(receipt.status.state, "working");
    assert.equal(projection().state, "working");
    assert.equal(projection().loop.wait, null);
    assert.deepEqual(projection().loop.facts.stops, []);
    const query = await status(f, x);
    assert.equal(query.loop.phase, "开发中");
    assert.equal(query.message, "开发中·有疑问：" + question + "；组长处理：开发提问");
    assert.equal(query.ledger.waiting, null);
    await until(x.dir, () => titleOf(x, owner.pid), title => title.startsWith("【开发中·有疑问】"));
    assert(!new Ledger(x.dir).last("等本人"));
  });
  await t.test("N6 A6 · 未交付闲下仍由组长处理提问，不等本人", async () => {
    await control(x, {type: "settle"}); await pulse(); await pulse();
    const query = await status(f, x), book = new Ledger(x.dir);
    assert.equal(projection().state, "working"); assert.equal(query.loop.phase, "开发中");
    assert.equal(query.loop.wait, null); assert.equal(query.ledger.waiting, null);
    assert.match(query.message, /组长处理：开发提问/);assert.equal(query.loop.facts.stops.length, 0);
    assert.equal(book.last("等本人"), undefined);assert.equal(book.last("提醒"), undefined);
  });
  await answer(); await until(x.dir, () => stat(new Ledger(x.dir)).busy, Boolean);
  await t.test("N6 A7 · 忙窗直接答复，疑问关闭且不产生等待记录", async () => {
    const last = new Ledger(x.dir).rows.at(-1)!.n;
    const question = "旧入口也要兼容吗？";
    await ask(question); await pulse();
    const reply = await answer();
    assert.equal(reply.status.state, "working");
    const query = await status(f, x);
    assert.equal(query.loop.phase, "开发中"); assert.equal(query.ledger.waiting, null);
    assert(!query.message.includes("有疑问"));
    assert(!query.loop.facts.stops.some((r: {message: string}) => r.message === question));
    assert(!new Ledger(x.dir).rows.some(r => r.n > last && (r.wait || r.text?.startsWith("等待："))));
  });
});

for (const reused of [false, true]) test(`N6 A7 返修 · 忙窗答复后${reused ? "原样交付" : "交付新提交"}，空闲后答复送达一次再复测`, async t => {
  const f = fixture(t), x = await open(f), followup = "保留旧入口，默认值不变。";
  change(x); const first = await deliver(f, x);
  await f.call(["提问", "旧入口和默认值怎么处理？"], x.worktree, {LOOP_TASK_DIR: x.dir, LOOP_ROLE: "development"});
  const reply = await f.call(["答复", x.executionId, "--话", followup]);
  assert.equal(reply.status.state, "working");
  const book = new Ledger(x.dir), answer = book.last("答复")!, owner = stat(book).window!.owner!;
  const messages = () => inbox(x).filter(r => r.content === "本人答复：" + followup);
  if (!reused) change(x, "second delivery before the reply turn\n");
  const next = await deliver(f, x);
  assert.equal(next.reused, reused); assert.equal(next.commit === first.commit, reused);
  assert(stat(new Ledger(x.dir)).busy);
  assert.deepEqual(messages(), [], "忙时不应插入一轮答复");

  await control(x, {type: "settle"});
  const sent = (l: Ledger) => l.rows.filter(r => r.type === "送达" && r.sent?.includes(answer.n));
  const delivered = await f.pump(x.dir, l => sent(l).length > 0 && stat(l).busy || !!l.last("复测"));
  assert.deepEqual(messages().map(r => [r.pid, r.triggerTurn]), [[owner.pid, true]], "交付不能吞掉尚未进窗的答复");
  assert.equal(delivered.last("复测"), undefined, "答复轮不能被复测抢先");
  assert(stat(delivered).todo.some(r => r.n === answer.n), "忙窗收到答复不等于该轮已经处理完");

  await control(x, {type: "settle", text: "已读答复，无需再改或再交付。"});
  const done = await f.pump(x.dir, l => l.last("完成")?.sha === next.commit || !!stat(l).wait);
  assert.equal(done.last("完成")?.sha, next.commit);
  assert.deepEqual(stat(done).todo, []);
  assert.equal(messages().length, 1);
  assert.equal(sent(done).length, 1);
  assert(!done.rows.some(r => r.wait || r.type === "等本人"));
  assert.deepEqual((await status(f, x)).loop.facts.stops, []);
});

test("N5 A5 · flow 自动合入和释放后同窗补部署，重复原话和 tick 无副作用", async t => {
  const flow = ["开发评审", "测试", "合入"], f = fixture(t, {card: {flow}, config: {deploy: {cmd: "deploy.sh", check: "check.sh", rollback: "rollback.sh"}}});
  const attempts = join(f.base, "deploy-attempts");
  writeFixtureScript(join(f.repo, "deploy.sh"), "sh", `printf '%s\\n' "$LOOP_DEPLOY_COMMIT" >> ${sq(attempts)}\n`);
  for (const file of ["check", "rollback"]) writeFixtureScript(join(f.repo, file + ".sh"), "sh", "exit 0\n");
  f.git("add", "."); f.git("commit", "-m", "deployment doubles");
  f.env.TEST_WINDOW_UI = "yes";
  const x = await open(f), owner = stat(new Ledger(x.dir)).window!.owner!;
  change(x); const {commit} = await deliver(f, x); await control(x, {type: "settle"}); await fixtureChecks(f,x);
  const done = await f.pump(x.dir, l => !!l.last("释放"));
  assert.equal(done.last("合入")?.result, "成功");
  assert.equal(done.last("释放")?.value.released, true);
  assert(!existsSync(x.worktree), "卡上授权的释放不等关窗");
  await until(x.dir, () => mergeNotices(x), rows => rows.some(r => r.content.includes(done.last("合入")!.value.devAfter)));
  assert(alive(owner), "同一个窗口仍能追加部署");
  await control(x, {type: "input", text: "合入、部署"});
  const deployed = await f.pump(x.dir, l => !!l.last("部署"));
  assert.equal(deployed.last("部署")!.result, "成功");
  await until(x.dir, () => mergeNotices(x), rows => rows.some(r => r.content === `已部署：${commit}`));
  await until(x.dir, () => titleOf(x, owner.pid), title => title.startsWith("【已部署】"));
  await control(x, {type: "input", text: "合入、部署"});
  for (let n = 0; n < 2; n++) assert.deepEqual(f.pulse().errors, []);
  const after = new Ledger(x.dir);
  for (const type of ["合入", "释放", "部署", "部署意图"]) assert.equal(after.rows.filter(r => r.type === type).length, 1, type);
  assert.equal(stat(after).window?.owner?.pid, owner.pid);
  assert.deepEqual(mergeNotices(x).map(n => [n.pid, n.triggerTurn]), [[owner.pid, false], [owner.pid, false]]);
  assert.equal(readFileSync(attempts, "utf8"), commit + "\n");
});

for (const dirty of [false, true]) test(`N5 ${dirty ? "A8 · 关窗后保留脏工作区，查询列出文件" : "A7 · 关窗才释放干净工作区，保留分支与账本"}`, async t => {
  const f = await checkedWindow(t); f.env.TEST_WINDOW_UI = "yes";
  const x = await open(f), owner = stat(new Ledger(x.dir)).window!.owner!;
  const {commit}=new Ledger(x.dir).delivery!;await control(x, {type: "settle"});
  const done = await f.pump(x.dir, l => !!l.last("完成"));
  const completed = getJson(join(x.dir, "status.json"));
  assert.equal(completed.state, "completed");
  const path = "src/未提交文件.txt";
  if (dirty) write(join(x.worktree, path), "must not delete\n");
  await control(x, {type: "input", text: "合入"});
  const merged = await f.pump(x.dir, l => l.last("合入")?.result === "成功");
  if (stat(merged).busy) await control(x, {type: "settle"});
  await until(x.dir, () => mergeNotices(x), rows => rows.some(r => r.content.includes(merged.last("合入")!.value.devAfter)));
  for (let n = 0; n < 2; n++) assert.deepEqual(f.pulse().errors, []);
  assert(existsSync(x.worktree)); assert.equal(new Ledger(x.dir).last("释放"), undefined);
  await control(x, {type: "close"}); await until(x.dir, () => alive(owner), live => !live);
  const tick = await f.call(["tick", "--all"]);
  assert.deepEqual(tick.errors, []);
  assert(tick.decisions.some((r: {action: string}) => r.action === "启动释放"), "关窗后的首次检查应启动释放工具");
  const released = await until(x.dir, () => new Ledger(x.dir).last("释放"), row => !!row);
  assert.equal(released?.check?.result, dirty ? "保留" : "已释放");
  assert.equal(existsSync(x.worktree), dirty);
  assert.equal(f.git("worktree", "list", "--porcelain").includes(`worktree ${x.worktree}\n`), dirty);
  assert.equal(f.git("rev-parse", x.branch), commit);
  const l = new Ledger(x.dir);
  assert.deepEqual(l.last("完成"), done.last("完成"));
  assert.deepEqual(l.last("合入"), merged.last("合入"));
  assert(l.last("评审")!.check!.evidence.every(existsSync));
  const query = await status(f, x);
  assert.equal(query.loop.released, !dirty);
  assert.deepEqual(query.ledger.retainedFiles, dirty ? [path] : []);
  if (dirty) assert.equal(readFileSync(join(x.worktree, path), "utf8"), "must not delete\n");
});

test("N5 A4/A7 · 只登记 cmd 时不部署，关窗后也不释放未完成收尾的卡", async t => {
  const f = fixture(t, {config: {deploy: {cmd: "deploy.sh"}}});
  f.env.TEST_WINDOW_UI = "yes";
  const x = await open(f), owner = stat(new Ledger(x.dir)).window!.owner!;
  change(x); await deliver(f, x); await control(x, {type: "settle"}); await fixtureChecks(f,x);
  await f.pump(x.dir, l => !!l.last("完成"));
  await control(x, {type: "input", text: "部署"});
  const merged = await f.pump(x.dir, l => !!l.last("没部署"));
  assert.equal(merged.last("合入")?.result, "成功");
  assert.equal(merged.last("部署"), undefined);
  await control(x, {type: "close"}); await until(x.dir, () => alive(owner), live => !live);
  for (let n = 0; n < 2; n++) assert.deepEqual(f.pulse().errors, []);
  assert.equal(new Ledger(x.dir).last("释放"), undefined);
  assert(existsSync(x.worktree));
});

test("N5 A9 · 首轮无类别仍必修；次轮混合分类仅退回两条；全降级即通过", async t => {
  const items = [
    "1. 位置：src/app.txt:1\n   触发：触发原必修\n   类别：①\n   问题：原必修仍没修好",
    "2. 位置：src/app.txt:2\n   触发：走验收主路径\n   类别：③\n   问题：首轮漏看此主路径",
    "3. 位置：src/app.txt:3\n   触发：模拟外部故障\n   类别：其他\n   问题：错误类别原文",
    "4. 位置：src/app.txt:4\n   触发：模拟另一外部故障\n   问题：缺类别原文"
  ];
  const review = (entries: string[]) => `## 结论：需返修\n## 必修\n${entries.join("\n\n")}\n## 小问题\n- 本就不是必修`;
  const f = fixture(t, {reviewer: `case "$1" in
1) printf %s ${sq(MUST)};;
2) printf %s ${sq(review(items))};;
*) printf %s ${sq(review(items.slice(2)))};;
esac`});
  const x = await open(f);
  const deliverRound = async (i: number) => {
    change(x, `review round ${i}\n`); await deliver(f, x); await control(x, {type: "settle"});
    return f.pump(x.dir, l => i === 3 ? !!l.last("完成") : stat(l).returned("评审").length === i && stat(l).busy);
  };
  const first = await deliverRound(1);
  assert.equal(first.last("评审")?.result, "必修");
  assert.equal(first.last("评审")?.check?.evidence.filter(file => file.includes("-重排原文")).length, 0);
  const second = await deliverRound(2), check = second.last("评审")!, returned = second.last("发回")!;
  assert.equal(check.check!.evidence.filter(file => file.includes("-重排原文")).length, 1);
  assert.equal(stat(second).returned("评审").length - stat(first).returned("评审").length, 1);
  const retained = items.slice(0, 2).map(item => item.slice(3).split("\n").map(line => line.trim()).join(" "));
  assert.deepEqual(returned.value.items, retained);
  assert.equal(returned.todo, "评审必修：\n" + retained.join("\n"));
  const minor = readFileSync(join(x.dir, "summary.md"), "utf8").split("## 小问题\n")[1];
  for (const original of items.slice(2)) assert(minor.includes(original), original);
  assert(!minor.includes(items[0]) && !minor.includes(items[1]));
  const passed = await deliverRound(3);
  assert.equal(passed.last("评审")?.check?.result, "通过");
  assert.equal(stat(passed).returned("评审").length, 2);
  assert.deepEqual(passed.last("评审")?.value.items, []);
});

test("A8 · 冲突交组长，解决后基点前移、他人文件不进 diff，重新检查再合入",async t=>{
  const f=fixture(t,{card:{flow:["开发评审","测试","合入"]}});
  fakeLeadActions(f,`if(has('合入冲突')) act('发话',{text:'解决 src/app.txt 冲突并交付'}); else later();`);
  const x=await open(f);
  change(x,"开发方版本\n");await deliver(f,x);await control(x,{type:"settle"});
  write(join(f.repo,"src/app.txt"),"dev 版本\n");write(join(f.repo,"outside.txt"),"他人独立改动\n");f.git("add",".");f.git("commit","-m","dev advancing");
  let l=await f.pump(x.dir,l=>!!l.last("组长发话") && stat(l).busy);
  assert(l.rows.some(r=>r.event==="合入冲突"));assert(!l.rows.some(r=>r.type==="发回" && r.step==="合入"));
  assert.match(inbox(x).at(-1)!.content,/src\/app\.txt/);assert.equal(stat(l).returned("评审").length,0);
  assert.throws(()=>fgit(x,"merge","--no-edit","dev"));
  assert.match(fgit(x,"ls-files","-u"),/src\/app\.txt/);
  assert.equal(fgit(x,"rev-parse","MERGE_HEAD"),f.git("rev-parse","dev"));
  change(x,"解决冲突\n");fgit(x,"add","src/app.txt");fgit(x,"commit","-m","resolve fixture merge");
  const {commit}=await deliver(f,x);await control(x,{type:"settle"});l=await f.pump(x.dir,l=>!!stat(l).side("合入") && state(l).done);
  assert.equal(l.last("评审")?.sha,commit);assert.doesNotMatch(readFileSync(l.last("评审")!.check!.evidence.find(p=>p.includes("review-input"))!,"utf8"),/他人独立改动|outside\.txt/);
  assert.equal(f.git("rev-parse","dev^2"),commit);
});

test("A9 · 四轮后由组长上报，保留本人加两轮及新交付评审",async t=>{
  const f=fixture(t,{reviewer:`if [ "$1" = 1 ]; then printf %s ${sq(MUST)}; else printf %s ${sq(MUST.replace("   触发：", "   类别：①\n   触发："))}; fi`});
  fakeLeadActions(f,`if(has('轮数用完')) report('轮数用完'); else later();`);const x=await open(f);
  for(let i=1;i<=4;i++) {
    change(x,`fix ${i}\n`);const {commit}=await deliver(f,x);await control(x,{type:"settle"});
    if (i===1 || i===4) await fixtureChecks(f,x);
    else locked(x.dir,l=>{
      // 中间两轮只提供已返修的历史组合；结论来源使用首轮真实输出，发回仍由程序实际判断。
      const b=binding(l,commit);
      for (const type of ["复测","评审"] as const) {
        const first=l.rows.find(r=>r.type===type && r.check)!;
        l.add({type,step:type,sha:commit,key:b.key,result:first.result,value:first.value,
          check:{...first.check!,...b.hashes,commit,tree:b.tree}});
      }
    });
    await f.pump(x.dir,l=>stat(l).returned("评审").length===i && (i===4 || stat(l).busy));
  }
  await wait(f,x);
  const s=await status(f,x);assert.equal(s.ledger.waiting.options.length,4);assert.match(s.message,/要定：.*\n选项：/);
  f.pulse();assert.equal(new Ledger(x.dir).rows.filter(r=>r.wait).length,1);
  await f.call(["加轮",x.executionId,"2"]);
  await until(x.dir,()=>stat(new Ledger(x.dir)).busy,Boolean);change(x,"fifth\n");await deliver(f,x);await control(x,{type:"settle"});
  const l=await f.pump(x.dir,l=>stat(l).returned("评审").length===5);assert.equal(stat(l).allowance("评审"),6);assert.equal(stat(l).wait,undefined);
});
}
