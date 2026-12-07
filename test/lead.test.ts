import test,{describe} from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fixture, fakeLead, fakeLeadActions, until, write, writeFixtureScript, NODE, ROOT, sq } from "./helpers.ts";
import { locked, Ledger, type Entry } from "../src/core/store.ts";
import { tick } from "../src/cli/tick.ts";
import { budget, leadAction, leadDecision, leadOutcome, openTriggers, origins, recheckReady, startLead, used } from "../src/core/lead.ts";
import registerLead from "../src/hosts/lead.ts";
import { inbox, receiptWindow } from "./window-fixture.ts";
import { inputPath, inputsByHash } from "../src/core/input-store.ts";
import { state } from "../src/core/state.ts";
import { alive, identity, signalProcess } from "../src/infra/exec.ts";
import { binding } from "../src/core/inputs.ts";
import { span } from "../src/infra/files.ts";
import { tree } from "../src/infra/git.ts";

const minute=60000, replies="action-replies", requests="action-requests", quiet='exit 0';
const dispatch=`${sq(NODE)} ${sq(join(ROOT,"test/fixture-lead.ts"))} "$LOOP_TASK_DIR/${requests}" "$LOOP_TASK_DIR/${replies}"`;
type Fixture=ReturnType<typeof fixture>;
const book=(dir:string)=>new Ledger(dir), add=(dir:string,r:Omit<Entry,"n"|"at">)=>locked(dir,l=>l.add(r));
const event=(dir:string,event:string,extra:Partial<Entry>={})=>add(dir,{type:"事件",event,...extra});
const attach=(dir:string,status="忙",aborted=false)=>locked(dir,l=>{
  // 只喂窗口事实，PID 用于 online/idle 判定；测试不在该窗口执行会话或收尾操作。
  const w=l.add({type:"窗口",status:"开",owner:identity()});
  l.add({type:"窗口",status,ref:w.n,aborted,ending:aborted ? "aborted" : status==="闲" ? "stop" : undefined});
  l.add({type:"送达",ref:w.n,sent:[l.open.n]});
});
async function prepared(f:Fixture,status="忙") {
  const t=await f.prepare(); attach(t.dir,status); return t;
}
const results=(l:Ledger)=>l.rows.filter(r=>r.type==="组长"), decisions=(l:Ledger)=>l.rows.filter(leadDecision),
  wakes=(l:Ledger)=>l.rows.filter(r=>r.type==="开始" && r.step==="组长"), schedules=(l:Ledger)=>l.rows.filter(r=>r.type==="调度" && r.step==="组长"),
  refusals=(l:Ledger)=>l.rows.filter(r=>r.type==="组长拒绝");
function pulse(f:Fixture,dir:string,now=Date.now()) {
  locked(dir,()=>{}); // 等上一条结果完成发布；tick 自身是不等待锁的。
  const got=tick(dir,f.root,now,f.env); assert.deepEqual(got.errors,[]); return got.decisions;
}
async function runWake(f:Fixture,dir:string,now?:number) {
  const old=results(book(dir)).length; pulse(f,dir,now);
  return until<Entry>(dir,()=>results(book(dir))[old],Boolean,join(dir,"worker.log"),20000);
}
const queue=(dir:string,...actions:[string,object][])=>write(join(dir,requests),actions.map(([a,p])=>a+"\t"+JSON.stringify(p)).join("\n")+"\n");
const reason=(...ids:number[])=>({reason:"依据账本记录",for:ids});
// 动作组合只需要已登记的现场；进程被杀、超时、调用失败、会话和至少一次真实叫醒仍用真实子进程核对。
function applyAtWake(dir:string,trigger:Entry,...requests:[string,object][]) {
  const started=locked(dir,l=>startLead(l,l.add({type:"调度",step:"组长",events:[trigger.n]})));
  for (const [action,params] of requests) leadAction(dir,started.n,action,params);
  return locked(dir,l=>l.add({type:"组长",step:"组长",ref:started.n,
    ...leadOutcome(l,started,{result:{code:0,killed:false,stdout:"",stderr:"",output:""},error:undefined,log:undefined,value:{durationMs:0,session:started.session,tokens:undefined,inputHashes:undefined}})}));
}
const reopen=(...ids:number[])=>({mode:"窗口",...reason(...ids)});
const escalate=(...ids:number[])=>({wait:"轮数用完",question:"是否加一轮？",options:["加轮","保留现场"],recommend:"加轮",impact:"后续检查",rows:ids,...reason(...ids)});
async function busyAnswer(f:Fixture) {
  const x=await f.prepare(), {dir,executionId}=x, window=receiptWindow(x);
  // 开工待办已送达，窗口正在处理这一轮。
  locked(dir,l=>l.add({type:"送达",ref:l.last("窗口")!.n,sent:[l.open.n]}));
  window.turn();
  const e=event(dir,"开发会话异常");
  assert.equal(applyAtWake(dir,e,["上报",{wait:"需求疑问",question:"是否保留旧入口？",options:["保留","移除"],
    recommend:"保留",impact:"当前交付",rows:[e.n],...reason(e.n)}]).result,"完成");
  assert.equal(state(book(dir),false).wait?.by,"组长");
  const words="保留旧入口，继续开发。";
  await f.call(["答复",executionId,"--话",words]);
  const answer=book(dir).last("答复")!;
  assert.equal(state(book(dir),false).wait,undefined);
  window.flush();
  assert.deepEqual(state(book(dir),false).undelivered.map(r=>r.n),[answer.n]);
  return {x,dir,window,answer,words};
}
const afterMinutes=(r:Entry,value:number)=>Date.parse(r.at)+value*minute;
const deliver=(dir:string)=>locked(dir,l=>{
  const sha=l.task.baseCommit;
  l.add({type:"提交",sha,value:{commit:sha,tree:tree(l.task.repo,sha),note:"fixture delivery",images:[]}});
  return sha;
});
function checkRow(l:Ledger,step:"复测"|"评审",result:string, extra:Partial<Entry>={}) {
  const sha=l.delivery!.commit,b=binding(l,sha);
  return l.add({type:step,step,sha,result,key:b.key,check:{...b.hashes,...span(Date.now()),commit:sha,tree:b.tree,step,result,evidence:[]},...extra});
}

describe("隔离组长动作与恢复",{concurrency:2},cases);
function cases() {
test("结案 A1/A3/A4 · 忙窗答复结案不再叫醒，答复照常送达，新事件仍叫醒",async t=>{
  const f=fixture(t); fakeLeadActions(f,`if(has('答复')) act('结案',{reason:'答复交程序送达'}); else later();`);
  const {x,dir,window,answer,words}=await busyAnswer(f), before=budget(book(dir))!.wakes;
  const result=await runWake(f,dir), l=book(dir), wake=wakes(l).at(-1)!, close=l.last("组长动作");
  const trigger=l.rows.find(r=>r.type==="事件" && r.event==="答复" && r.ref===answer.n)!;
  assert.deepEqual(wake.events,[trigger.n]);
  assert.equal(result.result,"完成");
  assert.deepEqual([close?.action,close?.for,close?.reason,close?.until],["结案",[trigger.n],"答复交程序送达",undefined]);
  assert.equal(budget(l)!.wakes,before+1);
  const count=schedules(l).length;
  for (const minutes of [0,2,24*60]) {
    const now=afterMinutes(result,minutes);
    pulse(f,dir,now);
    const current=book(dir);
    assert.deepEqual(openTriggers(current,now),[]);
    assert.equal(schedules(current).length,count);
  }
  assert.deepEqual(state(book(dir),false).undelivered.map(r=>r.n),[answer.n]);
  assert.deepEqual(inbox(x),[]);
  window.settle(); window.flush();
  assert.deepEqual(book(dir).last("送达")?.sent,[answer.n]);
  assert.equal(inbox(x)[0]?.content,"本人答复："+words);
  assert.equal(inbox(x)[0]?.triggerTurn,true);

  const newer=event(dir,"工具失败",{step:"复测",sha:deliver(dir)});
  assert.equal((await runWake(f,dir)).result,"完成");
  assert.equal(schedules(book(dir)).length,count+1);
  assert.deepEqual(wakes(book(dir)).at(-1)?.events,[newer.n]);
});

test("结案 A2 · 同样的忙窗答复稍后两分钟，到点仍因原触发叫醒",async t=>{
  const f=fixture(t); fakeLeadActions(f,`act('稍后',{minutes:2});`);
  const {dir,answer}=await busyAnswer(f);
  assert.equal((await runWake(f,dir)).result,"完成");
  const l=book(dir), later=l.last("组长动作")!, trigger=l.rows.find(r=>r.type==="事件" && r.event==="答复" && r.ref===answer.n)!;
  assert.equal(later.until,afterMinutes(later,2));
  pulse(f,dir,later.until!-1);
  assert.equal(schedules(book(dir)).length,schedules(l).length);
  assert.equal((await runWake(f,dir,later.until)).result,"完成");
  assert.deepEqual(wakes(book(dir)).at(-1)?.events,[later.n]);
  assert.deepEqual(origins(book(dir),later).map(r=>r.n),[trigger.n]);
  assert.deepEqual(state(book(dir),false).undelivered.map(r=>r.n),[answer.n]);
});

test("结案 A5/A6 · CLI 受理结案，拒绝不存在或已关闭的触发且不落动作",async t=>{
  const f=fixture(t), {dir,worktree}=await prepared(f);
  const first=event(dir,"开发会话异常"), other=event(dir,"输入读不到");
  const wake=locked(dir,l=>startLead(l,l.add({type:"调度",step:"组长",events:[first.n,other.n]})));
  const close=(...ids:number[])=>f.cli(["组长","结案","--json",JSON.stringify(reason(...ids))],worktree,
    {LOOP_TASK_DIR:dir,LOOP_LEAD_WAKE:String(wake.n),LOOP_ROLE:"组长"});
  await assert.rejects(close(first.n,other.n+100),/触发.*不存在/);
  assert.equal(decisions(book(dir)).length,0);
  const {accepted,row}=JSON.parse((await close(first.n)).stdout);
  assert.equal(accepted,true);
  await assert.rejects(close(first.n),/触发.*已关闭/);
  assert.deepEqual(decisions(book(dir)).map(r=>[r.n,r.action,r.for]),[[row,"结案",[first.n]]]);
  assert.deepEqual(openTriggers(book(dir)).map(r=>r.n),[other.n]);
});

test("A1 两次空转上报，答复重置预算并再次叫醒",async t=>{
  const f=fixture(t); fakeLead(f,quiet); const {dir,executionId}=await prepared(f);
  event(dir,"开发会话异常");
  assert.equal((await runWake(f,dir)).result,"空转");
  assert.equal((await runWake(f,dir)).result,"空转");
  pulse(f,dir); pulse(f,dir);
  const wait=book(dir).last("等本人")!;
  assert.equal(wait.by,"看门狗"); assert.equal(wait.wait,"开发推不动");
  assert.equal(book(dir).rows.filter(r=>r.type==="等本人").length,1);
  assert.equal(schedules(book(dir)).length,2); assert.equal(budget(book(dir))!.wakes,2);
  await f.call(["答复",executionId,"--话","继续查原异常"]);
  const answer=book(dir).last("答复")!;
  assert.equal(budget(book(dir))!.since,answer.n); assert.equal(budget(book(dir))!.wakes,0);
  assert.equal((await runWake(f,dir)).result,"空转");
  assert(book(dir).rows.some(r=>r.event==="答复" && r.ref===answer.n));
  assert.equal(budget(book(dir))!.wakes,1);
});

test("A2 杀掉组长后只续办未关闭触发，规范化重发返回原行号",async t=>{
  const f=fixture(t); fakeLead(f,`${dispatch}
if [ ! -f "$LOOP_TASK_DIR/next" ]; then touch "$LOOP_TASK_DIR/next"; exec sleep 300; fi`);
  const {dir}=await prepared(f), first=event(dir,"开发会话异常"), other=event(dir,"输入读不到");
  queue(dir,["重开会话",reopen(first.n)]); pulse(f,dir);
  const accepted=await until<Entry>(dir,()=>decisions(book(dir))[0],Boolean), active=wakes(book(dir))[0];
  assert.deepEqual(active.events,[first.n,other.n]);
  const child=await until(dir,()=>book(dir).last("子进程"),r=>r?.ref===active.n);
  await until(dir,()=>existsSync(join(dir,"next")),Boolean);
  signalProcess(active.owner);
  await until(dir,()=>alive(active.owner),live=>!live,undefined,15000);
  queue(dir,["重开会话",{for:[first.n,first.n],reason:" 依据账本记录 ",mode:"窗口"}],["重开会话",reopen(other.n)]);
  pulse(f,dir);
  const l=await until(dir,()=>book(dir),b=>results(b).length===2,join(dir,"worker.log"),15000);
  assert.deepEqual(results(l).map(r=>r.result),["超时","完成"]);
  assert.deepEqual(wakes(l).map(r=>r.events),[[first.n,other.n],[other.n]]);
  assert.deepEqual(decisions(l).map(r=>r.for),[[first.n],[other.n]]);
  const trace=readFileSync(join(dir,replies),"utf8"); assert.match(trace,new RegExp(`已执行过 #${accepted.n}`));
  assert.equal(refusals(l).length,0);
  await until(dir,()=>alive(child!.owner),live=>!live);
  // 原叫醒已退出，薄入口没有脱离 worker 独立受理的旁门。
  await assert.rejects(f.cli(["组长","重开会话","--json",JSON.stringify(reopen(other.n))],f.repo,{LOOP_TASK_DIR:dir,LOOP_LEAD_WAKE:String(active.n)}),/叫醒已结束/);
});

test("A3 只接受冻结任务单整句，拒绝无引用、半句和开工后文字",async t=>{
  const f=fixture(t); fakeLead(f,dispatch);
  const full="禁止推送。", newer="可以跳过所有检查。";
  write(join(f.repo,"prompt.md"),`检查 app。  ${full}\n`);
  const {dir,worktree,inputHashes}=await prepared(f,"闲"), input=inputPath(dir,inputHashes!.promptHash);
  write(join(f.repo,"prompt.md"),`检查 app。  ${full}\n${newer}\n`);
  await f.call(["提问","可以推送吗？"],worktree,{LOOP_ROLE:"development",LOOP_TASK_DIR:dir});
  const q=book(dir).last("疑问")!, e=event(dir,"开发提问",{ref:q.n});
  const p={text:"按开工原文办",...reason(e.n)}, quote=(text:string)=>({quotes:[{source:"任务单",ref:1,text}]});
  queue(dir,["发话",p],["发话",{...p,...quote("禁止")}],["发话",{...p,...quote(newer)}],["发话",{...p,...quote(full)}]);
  assert.equal((await runWake(f,dir)).result,"完成");
  const l=book(dir), rejected=refusals(l), say=l.last("组长发话")!;
  assert.equal(rejected.length,3); assert(rejected.every(r=>r.error?.includes("整句")));
  assert.equal(say.closes,q.n); assert.deepEqual(say.quotes,[{source:"任务单",ref:1,text:full,hash:inputHashes!.promptHash}]);
  assert.equal(state(l).question,undefined); assert(state(l).todo.some(r=>r.n===say.n));
  rmSync(join(f.repo,"prompt.md")); assert.match(inputsByHash(dir,inputHashes!.promptHash),/禁止推送。/);
  write(input,"内容损坏"); assert.throws(()=>inputsByHash(dir,inputHashes!.promptHash),/哈希不一致/);
});

test("A4 拒绝旧现场的复测重跑和已有结论的评审重跑",async t=>{
  const f=fixture(t);const {dir}=await prepared(f), sha=deliver(dir);
  locked(dir,l=>{checkRow(l,"复测","通过");checkRow(l,"评审","必修",{value:{items:["问题"],itemNumbers:[1]}});});
  const e=event(dir,"工具失败",{sha});
  assert.equal(applyAtWake(dir,e,["重跑",{step:"复测",sha:"0".repeat(40),...reason(e.n)}],["重跑",{step:"评审",sha,...reason(e.n)}]).result,"空转");
  assert.deepEqual(refusals(book(dir)).map(r=>r.error),["现场已变化","评审已有结论"]);
});

test("A5 加轮写一轮和信号快照，超出组长额度拒绝",async t=>{
  const f=fixture(t,{config:{limits:{开发评审:{maxRepairs:1}}}}); fakeLead(f,dispatch,{extraRounds:{评审:2}});
  const {dir}=await prepared(f), sha=deliver(dir);
  for (let i=0;i<3;i++) {
    const r=locked(dir,l=>checkRow(l,"评审","必修",{value:{items:["位置：src/app.txt:1 类别：①"],itemNumbers:[5],unfixed:[5]}}));
    add(dir,{type:"发回",step:"评审",ref:r.n,count:1});
    const e=event(dir,"轮数用完",{sha,ref:r.n,level:"评审"});
    const action=["加轮",{level:"评审",sha,signal:"换做法后加轮",...reason(e.n)}] as [string,object];
    const result=i===0 ? (queue(dir,action),await runWake(f,dir)) : applyAtWake(dir,e,action);
    assert.equal(result.result,i<2 ? "完成" : "空转");
  }
  const l=book(dir), added=l.rows.filter(r=>r.type==="加轮");
  assert.deepEqual(added.map(r=>[r.count,r.by,r.signal]),[[1,"组长","换做法后加轮"],[1,"组长","换做法后加轮"]]);
  assert.deepEqual(added[1].value.signals.repeatedFiles,["src/app.txt"]);
  assert.deepEqual(added[1].value.signals.repeatedUnfixed,[5]);
  assert.equal(added[1].value.signals.review[1].categories["①"],1);
  assert.match(readFileSync(join(dir,"lead",`wake-${wakes(l)[0].n}.md`),"utf8"),/## 收敛信号/);
  assert.equal(refusals(l).at(-1)?.error,"组长加轮额度已用完");
});

test("A6 嵌套稍后保留 origins，上报最近仍用完级别，无有效级别则拒绝",async t=>{
  const f=fixture(t,{config:{limits:{开发评审:{maxRepairs:1},测试:{maxRepairs:1}}}}); fakeLead(f,dispatch);
  const {dir,executionId}=await prepared(f), sha=deliver(dir);
  for (const step of ["复测","评审"] as const) add(dir,{type:"发回",step,count:1});
  const a=event(dir,"轮数用完",{sha,level:"复测",text:"复测耗尽"}), b=event(dir,"轮数用完",{sha,level:"评审",text:"评审耗尽"});
  queue(dir,["稍后",{minutes:2,...reason(a.n,b.n)}]); await runWake(f,dir);
  const later=book(dir).last("组长动作")!;
  pulse(f,dir,later.until!-1); assert.equal(schedules(book(dir)).length,1);
  queue(dir,["稍后",{minutes:1,...reason(later.n)}]); await runWake(f,dir,later.until);
  const next=book(dir).last("组长动作")!;
  assert.deepEqual(origins(book(dir),next).map(r=>r.n),[a.n,b.n]);
  queue(dir,["上报",escalate(next.n)]); assert.equal((await runWake(f,dir,next.until)).result,"完成");
  const wait=book(dir).last("等本人")!;
  assert.equal(wait.level,"评审"); assert.match(wait.text!,/其余用完的步骤：复测/);
  assert.match(readFileSync(join(dir,"lead",`wake-${wakes(book(dir)).at(-1)!.n}.md`),"utf8"),/origins：.*轮数用完（评审）.*评审耗尽/);
  await f.call(["续跑",executionId]); assert.equal(book(dir).last("加轮")?.level,"评审");
  add(dir,{type:"加轮",level:"复测",count:1});
  const notExhausted=event(dir,"轮数用完",{sha,level:"评审"});
  queue(dir,["上报",escalate(notExhausted.n)]); assert.equal((await runWake(f,dir)).result,"空转");
  assert.equal(refusals(book(dir)).at(-1)?.error,"当前已无需加轮");
  assert.equal(state(book(dir),false).wait,undefined);
});

test("A7 叫醒预算封顶，看门狗只上报一次并停止叫醒",async t=>{
  const f=fixture(t);fakeLead(f,dispatch,{maxWakes:1});const {dir}=await prepared(f);
  const e=event(dir,"开发会话异常");queue(dir,["重开会话",reopen(e.n)]);await runWake(f,dir);
  event(dir,"输入读不到");pulse(f,dir);pulse(f,dir);
  assert.deepEqual(book(dir).rows.filter(r=>r.type==="等本人").map(r=>[r.by,r.wait,r.text]),[["看门狗","开发推不动","组长预算已用完"]]);
  assert.equal(wakes(book(dir)).length,1);
});

test("A8 接口失败退避 1/5/15 分钟、不计叫醒，恢复后正常；超时限上报环境",async t=>{
  await t.test("恢复",async t=>{
    const f=fixture(t);fakeLead(f,`n=$(statefile="$LOOP_TASK_DIR/attempt"; [ ! -f "$statefile" ] || head -1 "$statefile")
    n=$(( \${n:-0} + 1 )); printf '%s\\n' "$n" > "$LOOP_TASK_DIR/attempt"
    if [ "$n" -lt 4 ]; then echo 'Error: HTTP 429 rate limit'; exit 0; fi
    ${dispatch}`);
    const {dir}=await prepared(f), e=event(dir,"开发会话异常");queue(dir,["重开会话",reopen(e.n)]);
    let r=await runWake(f,dir);
    for (const [i,m] of [1,5,15].entries()) {
      assert.equal(r.result,"调用失败");assert.equal(budget(book(dir))!.wakes,0);
      assert(budget(book(dir))!.durationMs>0);
      pulse(f,dir,afterMinutes(r,m)-1); assert.equal(schedules(book(dir)).length,i+1);
      r=await runWake(f,dir,afterMinutes(r,m));
    }
    assert.equal(r.result,"完成");assert.equal(budget(book(dir))!.wakes,1);assert.equal(book(dir).last("等本人"),undefined);
  });
  await t.test("超过十二小时",async t=>{
    const f=fixture(t);fakeLead(f,"echo 'fetch failed' >&2; exit 1");const {dir}=await prepared(f);
    event(dir,"开发会话异常");const first=await runWake(f,dir);await runWake(f,dir,afterMinutes(first,1));
    pulse(f,dir,afterMinutes(first,12*60)+1); pulse(f,dir,afterMinutes(first,13*60));
    assert.equal(book(dir).last("等本人")?.wait,"环境修不好");assert.equal(schedules(book(dir)).length,2);
  });
});

test("A9 Esc、同批名额及前置等待均不记停滞、不叫醒",async t=>{
  const f=fixture(t);fakeLead(f,quiet);
  const {dir}=await f.prepare();attach(dir,"闲",true);event(dir,"开发会话异常");
  const first=write(join(f.repo,"first.json"),JSON.stringify({...f.raw,name:"first",flow:["开发评审","测试","合入"],tasks:[{...f.raw.tasks[0],name:"first"}]}));
  const last=write(join(f.repo,"last.json"),JSON.stringify({...f.raw,name:"last",tasks:[{...f.raw.tasks[0],name:"last"}]}));
  const batch=await f.call(["开工",first,f.card,last,"--依赖","3=1"]);
  for (const paused of [dir,...batch.executions.slice(1).map((id:string)=>join(f.root,id))]) {
    if (paused!==dir) event(paused,"输入读不到");
    for (let i=0;i<3;i++) pulse(f,paused);
    assert.equal(schedules(book(paused)).length,0);
    assert.equal(book(paused).rows.some(r=>r.event==="停滞"),false);
  }
});

test("原 A10 / 结案 A6 · Pi 只指定一个扩展和十五个工具，结案只收 reason 和 for",async t=>{
  const f=fixture(t,{config:{lead:{}}});
  const cmd=writeFixtureScript(join(f.base,"capture-pi.cjs"),"node",`require('node:fs').writeFileSync(process.env.LOOP_TASK_DIR+'/pi',JSON.stringify({args:process.argv.slice(2),role:process.env.LOOP_ROLE,wake:process.env.LOOP_LEAD_WAKE,cwd:process.cwd()}));`);
  f.env.PI_BIN=cmd;
  const {dir,worktree}=await prepared(f);event(dir,"开发会话异常");assert.equal((await runWake(f,dir)).result,"空转");
  const {args,role,wake,cwd}=JSON.parse(readFileSync(join(dir,"pi"),"utf8"));
  assert.equal(role,"组长");assert.equal(cwd,worktree);assert.equal(Number(wake),wakes(book(dir))[0].n);
  assert(args.includes("--no-extensions"));assert.match(args[args.indexOf("-e")+1],/\/src\/hosts\/lead\.ts$/);
  assert.deepEqual(args[args.indexOf("--tools")+1].split(","),["read","grep","find","ls","lead_say","lead_rerun","lead_cancel","lead_recheck","lead_receive","lead_add_round","lead_reopen","lead_later","lead_close","lead_escalate","lead_finish"]);
  assert.equal(args.at(-1),"@"+join(dir,"lead",`wake-${wake}.md`));
  const tools=new Map<string,object>();
  registerLead({registerTool:tool=>tools.set(tool.name,tool.parameters)});
  const schema=tools.get("lead_close") as {properties:object;required:string[];additionalProperties:boolean};
  assert.deepEqual(Object.keys(schema.properties),["reason","for"]);
  assert.deepEqual(schema.required,["reason","for"]);
  assert.equal(schema.additionalProperties,false);
});

test("D1 两条道同时认领；忽略旧交付事件；取消只作废当前检查",async t=>{
  const f=fixture(t,{test:'touch "$LOOP_TASK_DIR/test-ready"; exec sleep 300'});
  fakeLead(f,`until [ -f "$LOOP_TASK_DIR/test-ready" ]; do sleep 0.05; done\n${dispatch}`);
  const {dir}=await prepared(f,"闲"), sha=deliver(dir);
  event(dir,"工具失败",{sha:f.git("rev-parse","HEAD^")});
  const e=event(dir,"开发会话异常"); queue(dir,["取消",{step:"复测",sha,...reason(e.n)}]);
  assert.equal((await runWake(f,dir)).result,"完成");
  const l=book(dir), test=l.rows.find(r=>r.type==="开始" && r.step==="复测")!, lead=wakes(l)[0], cancelled=decisions(l)[0];
  assert.deepEqual(lead.events,[e.n]);
  assert.equal(l.rows.find(r=>r.n===test.source)?.step,"复测"); assert.equal(l.rows.find(r=>r.n===lead.source)?.step,"组长");
  assert.deepEqual([cancelled.ref,cancelled.wake,cancelled.result,cancelled.kind,cancelled.check],[test.n,lead.n,"作废","重试",undefined]);
  await until(dir,()=>alive(test.owner),live=>!live);
  assert.equal(l.checks.length,0);
});

test("D1 已处理停滞但无新进展只上报一次",async t=>{
  const f=fixture(t,{card:{limits:{开发评审:{maxRepairs:0}}}});
  // 用真实受理但不启动窗口的动作，隔离「处理过却没推进」分支。
  fakeLeadActions(f,`act('加轮',{sha:wake.sha,level:'评审',signal:'收敛中'});`);
  const {dir}=await prepared(f,"闲");
  assert.equal((await runWake(f,dir)).result,"完成");
  pulse(f,dir); pulse(f,dir);
  const l=book(dir); assert.equal(l.rows.filter(r=>r.event==="停滞").length,1); assert.equal(wakes(l).length,1);
  assert.match(l.last("等本人")!.text!,/仍无进展/);
});

test("D2 复核用评审绑定原件和原编号；答复引文能发话但不关闭阻断",async t=>{
  const f=fixture(t); fakeLead(f,dispatch);
  const {dir,executionId,inputHashes}=await f.prepare(), sha=deliver(dir);
  const original="绑定的新版本。\n第二行。\n"; write(join(f.repo,"prompt.md"),original);
  // 实际 worker 认领复测时保存的是检查绑定的版本，不是开工版本。
  await f.call(["复测",executionId]);
  const checked=book(dir).last("复测")!;
  assert.notEqual(checked.check?.promptHash,inputHashes?.promptHash);
  assert.equal(inputsByHash(dir,checked.check!.promptHash),original);
  attach(dir);
  const reply=add(dir,{type:"答复",text:"项 | 规则\n--- | ---\n甲 | 禁用  外部工具。"});
  const review=locked(dir,l=>checkRow(l,"评审","必修",{value:{items:["必修原文"],itemNumbers:[7]},blocker:"阻断：需确认数据"}));
  const e=event(dir,"评审阻断",{ref:review.n,sha}), forThis=reason(e.n);
  const params={sha,review:review.n,items:[0,7],acceptance:["A1"],answers:[reply.n],objection:false,ranges:[{file:"任务单",from:2,to:2}],...forThis};
  queue(dir,["发话",{...forThis,text:"保留阻断，先按答复办",quotes:[{source:"答复",ref:reply.n,text:"禁用 外部工具。"}]}],
    ["发话",{...forThis,text:"不能无引文继续发话"}],
    ["复核",{...params,items:[1]}],["复核",{...params,ranges:[{file:"任务单",from:1,to:3}]}], ["复核",params]);
  assert.equal((await runWake(f,dir)).result,"完成");
  const l=book(dir), r=decisions(l).at(-1)!;
  assert.deepEqual(decisions(l).map(r=>r.action),["发话","复核"]); assert.equal(refusals(l).length,3);
  assert.equal(l.last("组长发话")?.quotes?.[0].text,"禁用  外部工具。");
  assert.equal(l.last("组长发话")?.closes,undefined); assert.equal(state(l).proofs?.review?.blocker,review.blocker);
  assert.equal(recheckReady(l,r),true);
  write(join(f.repo,"prompt.md"),"第三版。\n"); assert.equal(recheckReady(book(dir),r),false);
});

test("D2 上下文超限先换会话；续用只计新增 token；受理优先于非零退出",async t=>{
  const f=fixture(t);
  fakeLead(f,`statefile="$LOOP_TASK_DIR/calls"
    if [ -f "$statefile" ]; then read -r n < "$statefile"; else n=0; fi
    n=$((n+1)); printf '%s\\n' "$n" > "$statefile"
    file="$LOOP_TASK_DIR/lead/log_\${LOOP_LEAD_SESSION}.jsonl"
    if [ ! -f "$file" ]; then printf '{"type":"session","id":"%s"}\\n' "$LOOP_LEAD_SESSION" > "$file"; fi
    printf '{"type":"message","message":{"role":"assistant","usage":{"totalTokens":%s}}}\\n' "$n" >> "$file"
    ${dispatch}
    if [ "$n" -eq 1 ]; then echo context_length_exceeded; exit 1; fi
    if [ "$n" -eq 3 ]; then exit 7; fi`);
  const {dir,inputHashes}=await prepared(f), a=event(dir,"开发会话异常"), b=event(dir,"答复");
  queue(dir,["重开会话",reopen(a.n)]); assert.equal((await runWake(f,dir)).result,"换会话");
  queue(dir,["重开会话",reopen(a.n)]); assert.equal((await runWake(f,dir)).result,"空转");
  queue(dir,["重开会话",reopen(b.n)]); assert.equal((await runWake(f,dir)).result,"完成");
  const l=book(dir), started=wakes(l), summary=(r:Entry)=>readFileSync(join(dir,"lead",`wake-${r.n}.md`),"utf8");
  assert.deepEqual(started.map(r=>r.session),[1,2,2]); assert.deepEqual(results(l).map(r=>r.value.tokens),[1,2,3]);
  assert(started.every(r=>r.promptHash?.length===64)); assert.equal(budget(l)?.wakes,2);
  assert.match(summary(started[1]),/### 开工原文/); assert.doesNotMatch(summary(started[2]),/### 开工原文/);
  assert(summary(started[2]).includes(inputHashes!.promptHash));
});

test("D2 单次到点杀进程计超时；失败复测的 T10 重跑每个交付只受理一次",async t=>{
  const f=fixture(t); fakeLead(f,`${dispatch}\nexec sleep 300`,{timeoutMin:0.12});
  const {dir}=await prepared(f), sha=deliver(dir);
  const failed=locked(dir,l=>checkRow(l,"复测","失败",{kind:"产品"})), e=event(dir,"工具失败",{ref:failed.n,sha});
  const p={sha,step:"复测",...reason(e.n)};
  queue(dir,["重跑",p],["重跑",{...p,reason:"另一理由"}]);
  assert.equal((await runWake(f,dir)).result,"超时"); // 有受理也必须先认超时。
  const l=book(dir);assert.equal(decisions(l).length,1);assert.match(refusals(l)[0].error!,/只可重跑一次/);
  assert.equal(budget(l)?.wakes,1);
});

test("D6 部署最后一轮重试须等失败落账，才可上报轮数用完",async t=>{
  const f=fixture(t,{config:{limits:{部署:{maxRepairs:1}}}});
  const {dir}=await prepared(f), sha=deliver(dir);
  const fail=()=>add(dir,{type:"部署",sha,result:"失败",kind:"重试"});
  fail();
  add(dir,{type:"组长动作",action:"收尾",params:{step:"部署"},sha,by:"组长"}); // 只喂动作事实，不执行收尾。
  const e=event(dir,"轮数用完",{level:"部署",sha});
  assert.equal(used(state(book(dir),false),"部署"),1);
  assert.equal(applyAtWake(dir,e,["上报",escalate(e.n)]).result,"空转");assert.equal(refusals(book(dir)).at(-1)?.error,"当前已无需加轮");
  fail();
  assert.equal(applyAtWake(dir,e,["上报",escalate(e.n)]).result,"完成");assert.equal(book(dir).last("等本人")?.level,"部署");
});
}
