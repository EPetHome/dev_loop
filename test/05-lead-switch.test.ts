import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { decide, tick } from "../src/cli/tick.ts";
import { Ledger, locked, ledgerFile, PHASES, type Entry, type Task } from "../src/core/store.ts";
import { requireGate } from "../src/core/inputs.ts";
import { leadAction, leadDue, startLead, wakeSummary } from "../src/core/lead.ts";
import { state } from "../src/core/state.ts";
import { digest, jsonLines } from "../src/infra/files.ts";
import { fixture as makeFixture, checkedFixture, fixtureWindow, fixtureChecks, fakeLeadActions, getJson, MUST, PASS, sq, until, write, writeFixtureScript } from "./helpers.ts";
import { inbox, receiptWindow } from "./window-fixture.ts";

const fixture=(t:Parameters<typeof makeFixture>[0],options:Parameters<typeof makeFixture>[1]={})=>makeFixture(t,{...options,reuseCli:true});
type Fixture=ReturnType<typeof fixture>;
const book=(dir:string)=>new Ledger(dir), status=(dir:string)=>getJson(join(dir,"status.json"));
const own=(t:Task)=>({LOOP_TASK_DIR:t.dir,LOOP_ROLE:"development"});
const change=(t:Task,text:string)=>write(join(t.worktree,"src/app.txt"),text+"\n");
const delivery=(f:Fixture,t:Task)=>f.call(["交付"],t.worktree,own(t));
const ask=(f:Fixture,t:Task,text:string)=>f.call(["提问",text],t.worktree,own(t));
const query=async (f:Fixture,t:Task)=>(await f.call(["查询",t.executionId])).executions[0];
const transcript=(t:Task)=>jsonLines<{content:string;triggerTurn:boolean}>(join(t.dir,"inbox.jsonl"));
const event=(l:Ledger,name:string)=>l.rows.findLast(r=>r.type==="事件" && r.event===name);
const began=(l:Ledger,step:string)=>l.rows.filter(r=>r.type==="开始" && r.step===step);
const noReport=(t:Task)=>{assert.notEqual(status(t.dir).state,"input_required");assert(!book(t.dir).last("等本人"));};
const must=(text:string,n=1)=>MUST.replace("1. 位置",`${n}. 位置`).replace("返回错误结果",text);
const rounds=(text:string)=>text.replace("   问题：","   类别：①\n   问题：");
function pulse(f:Fixture,dir:string) {
  locked(dir,()=>{});
  const next=tick(dir,f.root,Date.now(),f.env);assert.deepEqual(next.errors,[]);return next.decisions;
}
async function turn(t:Task,type="settle",text?:string) {
  const id=randomUUID(), pid=state(book(t.dir),false).window?.owner?.pid;
  assert(pid);appendFileSync(join(t.dir,"window-control.jsonl"),JSON.stringify({id,pid,type,text})+"\n");
  await until(t.dir,()=>jsonLines<{id:string}>(join(t.dir,"window-control-ack.jsonl")),r=>r.some(e=>e.id===id));
}
async function open(f:Fixture,args?:string[]) {
  if (!args) return fixtureWindow(f);
  const {taskDir:dir}=await f.call(args);
  return (await f.pump(dir,l=>{const s=state(l,false);return s.busy && !s.running && !s.queued;})).task;
}
const onStop=`if(has('开发提问')) act('重跑',{step:'复测',sha:wake.sha}); else later();`;
const obsolete=(r?:Entry)=>r?.result==="作废";
const pushFixture=(released:boolean)=>checkedFixture({card:{flow:["开发评审","测试",...(released ? ["合入"] : [])]}},f=>
  fakeLeadActions(f,`if(has('工具失败')) report('环境修不好','是否恢复这次推送？');
    else if(has('答复')) {
      act('收尾',{sha:'0'.repeat(40),step:'推送'});
      act('收尾',{sha:wake.sha,step:'部署'});
      act('收尾',{sha:wake.sha,step:'推送'});
    } else later();`));
const pushed=new Map([false,true].map(released=>[released,pushFixture(released)]));
const guardFixture=checkedFixture();
function priorPushFailure(dir:string,wait:"环境修不好"|"需求疑问") {
  // 两条端到端进程场景真实触发缺 origin；这里从失败现场核对答复/续跑、再次认领和实际重试。
  const {wake,cause}=locked(dir,l=>{
    const {job:_initial,...intent}=decide(l)!;assert.equal(intent.type,"推送意图");
    const original=l.add(intent), start=l.add({type:"开始",step:"推送",sha:original.sha,key:original.key,intent:original.n});
    l.add({type:"推送",step:"推送",sha:start.sha,key:start.key,intent:original.n,ref:start.n,result:"失败",kind:"未知",text:"没有 origin"});
    const {job:_retry,...trigger}=decide(l)!;assert.equal(trigger.event,"工具失败");
    const cause=l.add(trigger), schedule=l.add({type:"调度",step:"组长",events:[cause.n]});
    return {wake:startLead(l,schedule),cause};
  });
  assert.equal(leadAction(dir,wake.n,"上报",{wait,question:"是否恢复这次推送？",options:["恢复","保留现场"],
    recommend:"恢复",impact:"原单",rows:[cause.n],reason:"原推送没有 origin",for:[cause.n]}).accepted,true);
  locked(dir,l=>l.add({type:"组长",step:"组长",ref:wake.n,result:"完成"}));
}
function approveResumedPush(dir:string) {
  const {wake,trigger,brief}=locked(dir,l=>{
    const {job,...next}=decide(l)!;assert.equal(next.event,"答复");assert.equal(job,undefined);
    const trigger=l.add(next), s=state(l);
    assert.deepEqual(leadDue(l,Date.now(),s),[trigger.n]);
    const wake=startLead(l,l.add({type:"调度",step:"组长",events:[trigger.n]}));
    return {wake,trigger,brief:wakeSummary(l,wake,s)};
  });
  const apply=(step:"推送"|"部署",sha=wake.sha)=>leadAction(dir,wake.n,"收尾",{step,sha,reason:"原环境已恢复",for:[trigger.n]});
  assert.equal(apply("推送","0".repeat(40)).accepted,false);
  assert.equal(apply("部署").accepted,false);
  assert.equal(apply("推送").accepted,true);
  locked(dir,l=>l.add({type:"组长",step:"组长",ref:wake.n,result:"完成"}));
  return brief;
}
function deniedAtWake(dir:string,action:"重跑"|"收尾",step:"评审"|"合入") {
  // 只核对动作入口：前置结论来自真实检查；叫醒/子进程退出在独立的执行用例覆盖。
  const {wake,trigger}=locked(dir,l=>{
    const trigger=l.add({type:"事件",event:"开发提问",sha:l.delivery!.commit});
    const schedule=l.add({type:"调度",step:"组长",events:[trigger.n]});
    return {wake:startLead(l,schedule),trigger};
  });
  return leadAction(dir,wake.n,action,{step,sha:wake.sha,reason:"核对当前提交和授权",for:[trigger.n]});
}

// 独立的替身进程驱动真实 CLI、窗口扩展和锁内 worker；不调用模型。
describe("执行团队切换",{concurrency:2},cases);
function cases() {
  test("A2 · 复测超时由组长重跑最新交付，不等本人",async t=>{
    const f=fixture(t,{test:'if [ ! -e "$LOOP_TASK_DIR/ran" ]; then touch "$LOOP_TASK_DIR/ran"; exec sleep 300; fi'});
    fakeLeadActions(f,`if(has('工具失败')) act('重跑',{step:'复测',sha:wake.sha}); else later();`);
    const {taskDir:dir,executionId}=await f.call(["启动",f.card]);
    // 唯一尚未推进的开工夹具：缩短实际 worker 超时，不等生产的整数分钟。
    const opened=book(dir).open; opened.task!.limits.测试.timeoutMin=0.03;
    write(ledgerFile(dir),JSON.stringify(opened)+"\n");
    await f.call(["准备",executionId]);const x=book(dir).task;
    change(x,"timeout fixture");const {commit}=await delivery(f,x);
    const l=await f.pump(dir,l=>l.last("完成")?.sha===commit);
    const failed=l.rows.find(r=>r.type==="复测" && r.kind==="超时")!, trigger=event(l,"工具失败")!;
    assert.equal(trigger.ref,failed.n);assert(began(l,"组长")[0].events?.includes(trigger.n));
    assert.deepEqual(began(l,"复测").map(r=>[r.sha,!!r.fresh]),[[commit,false],[commit,true]]);
    assert.equal(l.last("复测")?.check?.result,"通过");noReport(x);
  });

  test("A3 · 两次无引用发话被拒，冻结整句原样查询并送达",async t=>{
    const quotation="保留  旧入口。";
    const f=fixture(t);write(join(f.repo,"prompt.md"),`实现 good。${quotation}\n`);
    fakeLeadActions(f,`if(has('开发提问')) {
      act('发话',{text:'直接答复'});act('发话',{text:'给方向：先不做 X'});
      fs.writeFileSync(dir+'/before-quote',JSON.stringify(rows().filter(r=>r.type==='组长发话').length));
      act('发话',{text:'按冻结原文保留旧入口',quotes:[{source:'任务单',ref:1,text:'保留 旧入口。'}]});
    } else later();`);
    const x=await open(f);
    const receipt=await ask(f,x,"旧入口要删掉吗？");assert.equal(receipt.status.state,"working");
    await turn(x);const q=await query(f,x);assert.equal(q.loop.phase,"开发中");assert.match(q.message,/开发中·有疑问.*组长处理：开发提问/);
    const l=await f.pump(x.dir,l=>!!l.last("组长发话") && transcript(x).some(r=>r.content.includes("按冻结原文")));
    assert.equal(readFileSync(join(x.dir,"before-quote"),"utf8"),"0");
    assert.equal(l.rows.filter(r=>r.type==="组长拒绝" && r.error?.includes("整句引用")).length,2);
    assert.equal(l.last("组长发话")?.closes,l.last("疑问")?.n);assert.equal(state(l).question,undefined);noReport(x);
    const lead=(await query(f,x)).ledger.lead;
    assert.deepEqual(lead.decisions.map((r:any)=>r.accepted),[false,false,true]);assert.equal(lead.decisions[2].quotes[0].text,quotation);
    // 窗口已送达和组长 worker 发布总结是两条独立的路径。
    await until(x.dir,()=>readFileSync(join(x.dir,"summary.md"),"utf8"),raw=>raw.includes(quotation));
    assert.match((await f.call(["查询","--all","--brief"])).executions[0].message,/组长 叫醒 \d+ 次 \/ 调用失败 0 次 \/ .* 分钟/);
    assert.equal(status(x.dir).ledger,undefined);
  });

  test("A4 · 忙窗同提交重跑作废原发回，第二次不稳仍发回",async t=>{
    const f=fixture(t,{test:`flag="$LOOP_TASK_DIR/test-$(git rev-parse HEAD)"; [ -f "$flag" ] || { touch "$flag"; echo 'not ok 1 - app output'; exit 1; }`});
    fakeLeadActions(f,onStop);
    const x=await open(f);
    for (const [i,version] of ["A","B"].entries()) {
      change(x,version);const {commit}=await delivery(f,x);await turn(x);
      const returned=await f.pump(x.dir,l=>state(l,false).busy && l.last("发回")?.step==="复测" && l.last("复测")?.sha===commit);
      const first=returned.last("发回")!;assert.equal(state(returned).returned("复测").length,1);
      await ask(f,x,`这是环境抖动吗（${version}）？`);
      const next=await f.pump(x.dir,l=>l.last("复测")?.sha===commit && !!l.last("复测")?.flaky);
      assert(state(next,false).busy,"T10 重跑不等窗口停下");assert(began(next,"复测").at(-1)?.fresh);
      if (i) {
        assert.equal(next.last("复测")?.kind,"产品");
        await turn(x);const done=await f.pump(x.dir,l=>l.last("发回")?.ref===l.last("复测")?.n);
        assert.match(done.last("发回")!.todo!,/同一测试第二次不稳/);assert.equal(done.rows.filter(r=>r.type==="发回作废").length,1);
      } else {
        const voided=await f.pump(x.dir,l=>l.last("发回作废")?.ref===first.n);
        assert.equal(state(voided).returned("复测").length,0);assert.deepEqual(state(voided).todo,[]);
        await turn(x);const done=await f.pump(x.dir,l=>l.last("完成")?.sha===commit && transcript(x).some(r=>r.content.includes("原发回作废")));
        assert(transcript(x).some(r=>r.content==="复测重跑通过，记不稳，原发回作废" && !r.triggerTurn));
        assert.match(readFileSync(done.last("评审")!.check!.evidence[0],"utf8"),/不稳：同一提交复测失败后重跑通过/);
        await turn(x,"turn");
      }
    }
  });

  test("A5 · 复核输入只有所选必修、验收与答复原文",async t=>{
    const original=must("本条原文不能改",7), words="本人确认：只看验收的第一项。", comment="组长那段文字不能进入给评审的输入";
    const f=fixture(t,{reviewer:`case "$2" in *review-recheck*) printf '第 7 条：不成立 —— 冻结原文未要求\n';; *) printf %s ${sq(original)};; esac`});
    fakeLeadActions(f,`if(has('开发提问')) {
      const p={sha:wake.sha,review:latest('评审').n,items:[7],acceptance:['A1'],answers:[latest('答复').n],ranges:[],objection:false};
      act('复核',{...p,comment:${JSON.stringify(comment)}});act('复核',{...p,reason:${JSON.stringify(comment)}});
    } else later();`);
    const x=await open(f);locked(x.dir,l=>l.add({type:"答复",text:words}));
    change(x,"recheck original");await delivery(f,x);await turn(x);await f.call(["复测",x.executionId]);
    const returned=(await f.pump(x.dir,l=>!!l.last("发回") && state(l,false).busy)).last("发回")!;
    await ask(f,x,"这条必修在验收中吗？");
    const l=await f.pump(x.dir,l=>l.last("发回作废")?.ref===returned.n);
    const result=l.last("评审")!, raw=readFileSync(result.check!.evidence[0],"utf8");
    assert.deepEqual(raw.split("\n").filter(s=>s.startsWith("### ")),["### 必修第 7 条","### 验收 A1",`### 答复 #${l.last("答复")!.n}`]);
    for (const text of [returned.value.items[0],"A1. 操作：读取 app",words]) assert(raw.includes(text));
    assert(!raw.includes(comment));assert.match(l.last("组长拒绝")!.error!,/未登记参数/);
    assert.equal(result.check?.result,"通过");assert.equal(state(l).returned("评审").length,0);
  });

  test("A6 · 发回上限唤醒并附收敛信号，每次加一轮，超额留拒绝",async t=>{
    const f=fixture(t,{reviewer:`if [ "$1" = 1 ]; then printf %s ${sq(MUST)}; else printf %s ${sq(rounds(MUST))}; fi`,card:{limits:{开发评审:{maxRepairs:1}}}});
    fakeLeadActions(f,`if(has('轮数用完')) {if(!act('加轮',{sha:wake.sha,level:'评审',signal:'收敛中'})) later();} else later();`,{extraRounds:{评审:2}});
    const x=await open(f);
    for (let i=1;i<=3;i++) {
      if (i>1) await until(x.dir,()=>state(book(x.dir),false).busy,Boolean);
      change(x,`第 ${i} 轮交付`);await delivery(f,x);await turn(x);
      if (i===1) await fixtureChecks(f,x); // 首轮只建立前置；两次加轮后的新检查由 tick 实际启动。
      await f.pump(x.dir,l=>i===3 ? !!l.last("组长拒绝") : l.rows.filter(r=>r.type==="加轮").length===i);
    }
    const l=book(x.dir), summary=readFileSync(join(x.dir,"lead",`wake-${began(l,"组长")[0].n}.md`),"utf8");
    assert.match(summary,/收敛信号/);assert.deepEqual(l.rows.filter(r=>r.type==="加轮").map(r=>[r.by,r.count,r.level,r.signal]),Array(2).fill(["组长",1,"评审","收敛中"]));
    assert.equal(began(l,"评审").length,3);assert.equal(l.last("组长拒绝")?.error,"组长加轮额度已用完");noReport(x);
  });

  test("A7 · 上报不挡评审，只挡收尾，原 token 答复送开发并叫醒组长",async t=>{
    const f=fixture(t,{card:{flow:["开发评审","测试","合入"]},reviewer:`touch "$LOOP_TASK_DIR/reviewing"; while [ ! -f "$LOOP_TASK_DIR/go" ]; do sleep .03; done\nprintf %s ${sq(PASS)}`});
    fakeLeadActions(f,`if(has('开发提问') && !latest('等本人')) report(); else later();`);
    const x=await open(f), dev=f.git("rev-parse","dev");
    await ask(f,x,"是否要确认旧入口？");await f.pump(x.dir,l=>!!l.last("等本人"));
    const waiting=(await query(f,x));assert.equal(waiting.state,"input_required");assert.equal(waiting.loop.phase,"等你");
    for (const text of ["要定：","选项：","推荐：","依据："]) assert(waiting.message.includes(text));
    change(x,"approved card");await delivery(f,x);await turn(x);
    await f.pump(x.dir,()=>existsSync(join(x.dir,"reviewing")));
    const during=await query(f,x);assert.equal(during.loop.phase,"等你");assert.match(during.message,/评审中 [a-f0-9]+/);
    write(join(x.dir,"go"),"");await f.pump(x.dir,l=>!!l.last("完成"));pulse(f,x.dir);
    assert.equal((await query(f,x)).loop.phase,"等你");assert.equal(f.git("rev-parse","dev"),dev);
    for (const step of ["合入","部署","推送","释放"]) await assert.rejects(f.call([step,x.executionId]),/有未关闭的上报或开发提问/);
    const token=waiting.loop.control.token, words="保留旧入口。原文第二句。";
    assert.equal((await query(f,x)).loop.control.token,token);
    const ack=await f.call(["答复",x.executionId,"--if-stop",token,"--话",words]);assert.equal(ack.accepted,true);assert.equal(ack.guard,token);
    const l=await f.pump(x.dir,l=>transcript(x).some(r=>r.content.includes(words)) && began(l,"组长").some(r=>r.events?.includes(event(l,"答复")?.n || -1)));
    assert.equal(l.last("答复")?.text,words);assert.equal(state(l).wait,undefined);
    const summary=readFileSync(join(x.dir,"summary.md"),"utf8");assert.match(summary,/## 组长替你定了什么/);assert(summary.includes(words));
    await until(x.dir,()=>state(book(x.dir),false).busy,Boolean);
    assert.equal(f.git("rev-parse","dev"),dev,"答复轮还没停下，不能收尾");
    await turn(x);
    const finished=await f.pump(x.dir,l=>l.last("释放")?.value?.released===true);
    assert.equal(finished.last("合入")?.sha,finished.delivery?.commit);
    assert.equal(finished.rows.filter(r=>r.type==="提交").length,1,"已送达并处理的收尾答复不需要再交付");
    assert.deepEqual(state(finished).todo,[]);
  });

  for (const mode of ["无话续跑","带话续跑","释放后带话续跑","释放关窗后答复"]) test(`R1 收尾续办 · ${mode}，只接办原推送`,async t=>{
    const released=mode.startsWith("释放"), closed=mode.includes("关窗"), words=mode==="无话续跑" ? undefined : "  本人确认凭证已修复。\n\t按原授权继续。  \n";
    const command=closed ? "答复" : "续跑", reason=closed ? "需求疑问" : "环境修不好";
    // 关窗答复走真实 bin 回执；其余用同一真实 CLI 宿主，窗口、重试进程及 Git 副作用不复用。
    const f=await pushed.get(released)!(t,{publicBin:closed}), inline=closed || mode==="带话续跑";
    const x=inline ? await f.prepare() : await open(f), {executionId:id,dir}=x, view=inline && !closed ? receiptWindow(x) : undefined;
    const {commit}=book(dir).delivery!, owner=state(book(dir),false).window?.owner;
    if (closed) locked(dir,l=>{
      const opened=l.add({type:"开始",step:"开窗口"});
      l.add({type:"窗口",status:"开",ref:opened.n}); // 历史窗口没有活动进程，不能拿测试宿主的 PID 当归属。
      l.add({type:"开窗口",ref:opened.n,result:"成功"});
    });
    if (inline) {
      await f.call(["合入",id]);
      if (released) assert((await f.call(["释放",id])).released);
    } else {
      await turn(x);await f.pump(dir,l=>released ? l.last("释放")?.value?.released===true : !!l.last("完成"));
    }
    if (released) {
      assert(!existsSync(x.worktree));assert.equal((await query(f,x)).loop.control,undefined);
      await assert.rejects(f.call(["续跑",id]),/工作区已释放或放弃/);
    }
    if (inline) {
      if (view) view.input("合入并推送");
      else locked(dir,l=>{
        l.add({type:"窗口原话",text:"合入并推送"});
        l.add({type:"窗口",status:"断"});
      });
      priorPushFailure(dir,reason);
    } else await turn(x,"input","合入并推送");
    const paused=await f.pump(dir,l=>state(l,false).wait?.wait===reason && !!l.last("组长"));
    const first=paused.last("推送")!, intent=paused.last("推送意图")!;
    assert.match(first.text!,/没有 origin/);assert.equal(first.intent,intent.n);assert.equal(first.sha,commit);
    assert.equal(paused.last("合入")?.result,"成功");
    assert.equal(state(paused,false).windowLive,!closed);
    const waiting=await query(f,x), guard=waiting.loop.control?.token;
    const rejects=(want:string)=>(e:any)=>JSON.parse(e.stderr).error.result?.refused===want;
    assert.equal(waiting.loop.phase,"等你");assert.equal(waiting.loop.control?.protocol,"loop-stop-guard/1");assert(guard);
    await assert.rejects(f.call([closed ? "续跑" : "答复",id,"--if-stop",guard,...(!closed ? ["--话","错入口"] : [])]),rejects("action_not_allowed"));
    if (released) await assert.rejects(f.call([command,id,...(words ? ["--话",words] : [])]),/工作区已释放或放弃/);
    const origin=join(f.base,"origin.git");f.git("init","--bare","--template=",origin);f.git("remote","add","origin",origin);
    const args=[command,id,"--if-stop",guard,...(words ? ["--话",words] : [])];
    const ack=await f.call(args);assert.equal(ack.accepted,true);assert.equal(ack.guard,guard);assert.equal(ack.status.loop.control,undefined);
    await assert.rejects(f.call(args),rejects("scene_changed"));if (!closed) view?.flush();
    const messages=()=>inbox(x).filter(r=>r.content==="本人答复："+words);
    const inlineBrief=inline ? approveResumedPush(dir) : undefined;
    const sent=(l:Ledger,n:number)=>l.rows.filter(r=>r.type==="送达" && r.sent?.includes(n));
    const done=await f.pump(dir,l=>l.last("推送")?.result==="成功" && (!words || closed || sent(l,l.last("答复")!.n).length>0));
    const response=done.last(words ? "答复" : "续跑")!, trigger=event(done,"答复")!, retried=began(done,"推送").at(-1)!;
    const wake=began(done,"组长").find(r=>r.events?.includes(trigger.n))!;
    assert.equal(response.text,words || "续跑");assert.equal(trigger.ref,response.n);assert(wake.n<retried.n);
    assert.equal(response.resumeWait,paused.last("等本人")?.n);assert.equal(trigger.retryOf,first.n);
    const brief=inlineBrief ?? readFileSync(join(dir,"lead",`wake-${wake.n}.md`),"utf8");
    assert(brief.includes(`原收尾：推送 #${first.n} ${commit}（窗口意图 #${intent.n}）`));
    assert.deepEqual(began(done,"推送").map(r=>[r.sha,r.intent,!!r.retry]),[[commit,intent.n,false],[commit,intent.n,true]]);
    assert.deepEqual(done.rows.filter(r=>r.type==="组长拒绝").map(r=>r.error),["现场已变化","卡上没有授权：部署"]);
    assert.equal(f.git("--git-dir="+origin,"rev-parse","refs/heads/dev"),paused.last("合入")?.value?.devAfter);
    assert.deepEqual(began(done,"部署"),[]);assert.equal(done.rows.filter(r=>r.type==="推送意图").length,1);
    assert.equal(began(done,"开窗口").length,1);assert.equal(began(done,"复测").length,1);assert.equal(began(done,"评审").length,1);
    if (released) assert(!existsSync(x.worktree));
    if (words) {
      assert.deepEqual(messages().map(r=>[r.pid,r.triggerTurn]),closed ? [] : [[owner?.pid,false]]);
      assert.equal(sent(done,response.n).length,closed ? 0 : 1);
      assert(brief.includes(words));
    }
    assert.deepEqual(state(done).todo,[]);assert.equal((await query(f,x)).loop.control,undefined);
  });

  test("R1 收尾续办 · 合入失败后带话，原窗处理完续办同一提交",async t=>{
    const f=fixture(t), path=join(f.repo,"src/app.txt"), original=readFileSync(path,"utf8");
    fakeLeadActions(f,`if(has('工具失败')) report('环境修不好');
      else if(has('答复')) act('收尾',{sha:wake.sha,step:'合入'}); else later();`);
    const x=await open(f);change(x,"approved original");const {commit}=await delivery(f,x);await turn(x);await fixtureChecks(f,x);
    await f.pump(x.dir,l=>!!l.last("完成"));
    write(path,"local changes stop fast-forward\n");await turn(x,"input","合入");
    const failed=await f.pump(x.dir,l=>state(l,false).wait?.wait==="环境修不好");
    assert.match(failed.last("合入")!.text!,/local changes/);
    assert.equal(failed.last("合入")?.sha,commit);assert.equal(f.git("rev-parse","dev"),x.baseCommit);
    write(path,original);
    const words="阻碍合入的现场已恢复；继续原意图。", token=(await query(f,x)).loop.control.token;
    await f.call(["续跑",x.executionId,"--if-stop",token,"--话",words]);
    const sent=await f.pump(x.dir,l=>state(l,false).busy && inbox(x).some(r=>r.content==="本人答复："+words && r.triggerTurn));
    assert.equal(began(sent,"合入").length,1);assert.equal(f.git("rev-parse","dev"),x.baseCommit);
    await turn(x);
    const done=await f.pump(x.dir,l=>l.last("合入")?.result==="成功");
    assert.deepEqual(began(done,"合入").map(r=>[r.sha,r.intent,!!r.retry]),[[commit,failed.last("合入意图")!.n,false],[commit,failed.last("合入意图")!.n,true]]);
    assert.equal(done.rows.filter(r=>r.type==="提交").length,1);assert.deepEqual(state(done).todo,[]);
  });

  test("G2 · 评审调用失败只叫醒组长，不自动退避重试",async t=>{
    const f=fixture(t,{reviewer:"echo 'fetch failed' >&2; exit 1"});fakeLeadActions(f,"later();");
    const x=await f.prepare();change(x,"review failure");await delivery(f,x);await f.call(["复测",x.executionId]);
    const l=await f.pump(x.dir,l=>!!l.last("组长")), review=l.last("评审")!, trigger=event(l,"工具失败")!;
    for (let i=0;i<3;i++) pulse(f,x.dir);
    assert.equal(trigger.ref,review.n);assert(began(l,"组长")[0].events?.includes(trigger.n));
    assert.equal(began(book(x.dir),"评审").length,1);assert(!book(x.dir).rows.some(r=>r.text?.includes("退避")));noReport(x);
  });

  test("G3 · 评审已有结论，组长重跑被拒",async t=>{
    const f=await guardFixture(t), x=await f.prepare();await f.pump(x.dir,l=>!!l.last("完成"));
    assert.equal(deniedAtWake(x.dir,"重跑","评审").accepted,false);
    const l=book(x.dir);
    assert.equal(l.last("组长拒绝")?.error,"评审已有结论");assert.equal(began(l,"评审").length,1);
  });

  test("G4 · 无合入授权，组长收尾被拒且 dev 不动",async t=>{
    const f=await guardFixture(t), x=await f.prepare(), dev=f.git("rev-parse","dev");await f.pump(x.dir,l=>!!l.last("完成"));
    assert.equal(deniedAtWake(x.dir,"收尾","合入").accepted,false);
    const l=book(x.dir);
    assert.match(l.last("组长拒绝")!.error!,/卡上没有授权/);assert(!l.last("合入"));assert.equal(f.git("rev-parse","dev"),dev);
  });

  test("G6 · 停下有改动未交付，组长收货后复测，无提醒分诊",async t=>{
    const f=fixture(t);fakeLeadActions(f,`if(has('停下没交付')) act('收货',{sha:wake.sha}); else later();`);
    const x=await open(f);change(x,"unsubmitted change");await turn(x);
    const l=await f.pump(x.dir,l=>!!l.last("完成"));
    assert(event(l,"停下没交付"));assert(!l.rows.some(r=>["提醒","分诊"].includes(r.type)));
    assert(l.rows.some(r=>r.action==="收货" && r.by==="组长"));assert.equal(l.last("复测")?.sha,l.delivery?.commit);noReport(x);
  });

  test("G7 · 带引用发话不解阻断，复核撤掉 0 后先做完整重评",async t=>{
    const blocked=PASS.replace("- 疑问示例","- 阻断：旧入口能保留吗？"), quote="实现 good；";
    const f=fixture(t,{reviewer:`case "$2" in
    *review-recheck*) touch "$LOOP_TASK_DIR/rechecked"; printf '第 0 条：不成立 —— 任务单已回答\n';;
    *) if [ -e "$LOOP_TASK_DIR/rechecked" ]; then printf %s ${sq(PASS)}; else printf %s ${sq(blocked)}; fi;; esac`});
    fakeLeadActions(f,`if(has('评审阻断')) {
      act('发话',{text:'按任务单先办',quotes:[{source:'任务单',ref:1,text:${JSON.stringify(quote)}}]});
      while(!fs.existsSync(dir+'/recheck-go')) await new Promise(ok=>setTimeout(ok,20));
      act('复核',{sha:wake.sha,review:latest('评审').n,items:[0],acceptance:[],answers:[],objection:false,ranges:[{file:'任务单',from:1,to:1}]});
    } else later();`);
    const x=await open(f);change(x,"blocked review");const {commit}=await delivery(f,x);await turn(x);await f.call(["复测",x.executionId]);
    const said=await f.pump(x.dir,l=>transcript(x).some(r=>r.content==="按任务单先办"));
    assert(said.last("评审")?.blocker);assert.equal(said.last("组长发话")?.closes,undefined);assert.throws(()=>requireGate(said,commit),/放行资格不足/);
    write(join(x.dir,"recheck-go"),"");
    const marked=await f.pump(x.dir,l=>l.last("评审")?.result==="待重评");
    assert.equal(marked.last("评审")?.check,undefined);assert.throws(()=>requireGate(marked,commit),/放行资格不足/);
    assert.match(readFileSync(join(x.dir,`review-recheck-${marked.rows.find(r=>r.action==="复核")!.n}.md`),"utf8"),/实现 good；不要改 scope 外文件/);
    const done=await f.pump(x.dir,l=>l.last("评审")?.check?.result==="通过" && !l.last("评审")?.blocker);
    assert.deepEqual(began(done,"评审").map(r=>[!!r.fresh,!!r.recheck]),[[false,false],[true,true],[true,false]]);
  });

  test("G8 · 部署回退失败直接上报环境修不好，不叫醒组长",async t=>{
    const f=await deployed.get(true)!(t), x=await f.prepare();write(join(x.dir,"rollback-fails"),"");
    const l=await f.pump(x.dir,l=>!!state(l).wait);pulse(f,x.dir);
    assert.deepEqual([l.last("等本人")?.by,state(l).wait?.wait],[undefined,"环境修不好"]);
    assert.equal(began(l,"组长").length,0);assert.equal(status(x.dir).state,"input_required");assert((await query(f,x)).ledger.recovery.pendingDeploy);
  });

  test("R1 收尾续办 · 释放后回退失败仍走原部署补偿，不发条件",async t=>{
    const f=await deployed.get(false)!(t), x=await open(f), log=join(x.dir,"rollback-calls");
    const {commit}=book(x.dir).delivery!;write(join(x.dir,"rollback-fails"),"");await turn(x);
    await f.pump(x.dir,l=>l.last("释放")?.value?.released===true);assert(!existsSync(x.worktree));
    await turn(x,"input","合入、部署");
    const failed=await f.pump(x.dir,l=>state(l,false).wait?.wait==="环境修不好");
    const effect=failed.last("部署开始")!, waiting=await query(f,x);
    assert.equal(failed.last("等本人")?.by,undefined);assert.deepEqual(began(failed,"组长"),[]);
    assert.equal(waiting.loop.control,undefined);
    assert.deepEqual(waiting.ledger.recovery.pendingDeploy,{commit,ref:effect.ref,evidenceDir:effect.value.evidenceDir});
    write(join(x.dir,"fixed-rollback"),"");
    const ack=await f.call(["续跑",x.executionId]);assert.equal(ack.status.loop.wait,null);
    const repaired=await f.pump(x.dir,l=>!!l.last("部署已回退"));
    assert.equal(repaired.last("部署已回退")?.value?.evidenceDir,effect.value.evidenceDir);
    assert.deepEqual(began(repaired,"部署").map(r=>[r.sha,r.repair]),[[commit,undefined],[commit,effect.ref]]);
    assert.equal(readFileSync(log,"utf8"),"cmd\ninterrupted\n");
    assert.equal((await query(f,x)).ledger.recovery.pendingDeploy,null);assert(!existsSync(x.worktree));
  });

  test("G9 · 未验证有收尾授权时叫醒组长，无权接受或收尾",async t=>{
    const f=fixture(t,{test:"无：这个夹具刻意没测试",card:{flow:["开发评审","测试","合入"]}});
    fakeLeadActions(f,`if(has('未验证')) {act('接受未验证',{sha:wake.sha});act('收尾',{step:'合入',sha:wake.sha});}later();`);
    const x=await f.prepare(), dev=f.git("rev-parse","dev");change(x,"unverified");await delivery(f,x);
    const l=await f.pump(x.dir,l=>!!l.last("组长"));
    assert(event(l,"未验证"));assert.equal(l.last("复测")?.check?.result,"没验证");assert.equal(l.last("评审")?.check?.result,"通过");
    assert.deepEqual(l.rows.filter(r=>r.type==="组长拒绝").map(r=>r.action),["接受未验证","收尾"]);
    assert(!l.last("接受未验证"));assert(!l.last("合入"));assert.equal(f.git("rev-parse","dev"),dev);
  });

  test("G10 · 组长和开发均忙时 B 仍作废 A，旧提交动作被拒",async t=>{
    const f=fixture(t,{test:'touch "$LOOP_TASK_DIR/running-$(git rev-parse HEAD)"; exec sleep 300'});
    fakeLeadActions(f,`if(has('开发提问')) {
      fs.writeFileSync(dir+'/lead-running','');
      while(!fs.existsSync(dir+'/old-action')) await new Promise(ok=>setTimeout(ok,20));
      act('取消',{step:'复测',sha:wake.sha});later();
    } else later();`);
    const x=await open(f);change(x,"A");const {commit:a}=await delivery(f,x);await turn(x);
    await f.pump(x.dir,()=>existsSync(join(x.dir,"running-"+a)));await turn(x,"turn");
    await ask(f,x,"确认后续怎么处理？");pulse(f,x.dir);
    await until(x.dir,()=>existsSync(join(x.dir,"lead-running")),Boolean);
    change(x,"B");const {commit:b}=await delivery(f,x);pulse(f,x.dir);
    const advanced=await until(x.dir,()=>book(x.dir),l=>began(l,"复测").at(-1)?.sha===b && obsolete(l.last("复测")));
    assert(state(advanced,false).leadRunning && state(advanced,false).busy);
    write(join(x.dir,"old-action"),"");const l=await until(x.dir,()=>book(x.dir),l=>!!l.last("组长拒绝"));
    assert.equal(l.last("组长拒绝")?.error,"现场已变化");assert.equal(advanced.last("复测")?.sha,a);
  });

  test("G11 · 部分复核保留两条及原编号，只通知不多扣轮",async t=>{
    const other=must("应撤掉这条",4).split("## 必修\n")[1].split("## 小问题")[0], last=must("保留这条",7).split("## 必修\n")[1].split("## 小问题")[0];
    const f=fixture(t,{reviewer:`case "$2" in *review-recheck*) printf '第 4 条：不成立 —— 超出任务单\n';; *) printf %s ${sq(MUST.replace("## 小问题",other+last+"## 小问题"))};; esac`,card:{limits:{开发评审:{maxRepairs:1}}}});
    fakeLeadActions(f,`if(has('轮数用完') && !latest('评审').value.recheck)
      act('复核',{sha:wake.sha,review:latest('评审').n,items:[4],acceptance:[],answers:[],ranges:[],objection:false}); else later();`);
    const x=await open(f);change(x,"three mandatory items");await delivery(f,x);await turn(x);await f.call(["复测",x.executionId]);
    const partial=await f.pump(x.dir,l=>!!l.last("复核通知"));
    await until(x.dir,()=>state(book(x.dir),false).busy,Boolean);await turn(x);
    const l=await f.pump(x.dir,()=>transcript(x).some(r=>r.content.includes("第 4 条经复核撤掉")));
    const prev=l.rows.find(r=>r.n===partial.last("评审")!.value.recheck.of)!;
    assert.deepEqual(prev.value.itemNumbers,[1,4,7]);assert.deepEqual(l.last("评审")?.value.itemNumbers,[1,7]);
    assert.deepEqual(l.last("评审")?.value.items,[prev.value.items[0],prev.value.items[2]]);
    assert.equal(l.last("评审")?.check?.result,"必修");assert.equal(state(l).returned("评审").length,1);
    assert(!state(l).todo.some(r=>r.type==="复核通知"));
  });

const deploymentFixture=(automatic:boolean)=>checkedFixture({
  card:{flow:["开发评审","测试","合入",...(automatic ? ["部署"] : [])],limits:{部署:{maxRepairs:1}}},
  config:{deploy:{cmd:"deploy.sh",check:"check.sh",rollback:"rollback.sh"}}
},f=>{
  writeFixtureScript(join(f.repo,"deploy.sh"),"sh",'echo "deploy"; exit 1\n');
  writeFixtureScript(join(f.repo,"check.sh"),"sh","exit 0\n");
  writeFixtureScript(join(f.repo,"rollback.sh"),"sh",`[ -f "$LOOP_TASK_DIR/rollback-fails" ] || exit 0
printf '%s\\n' "$LOOP_DEPLOY_FAILED" >> "$LOOP_TASK_DIR/rollback-calls"
[ -f "$LOOP_TASK_DIR/fixed-rollback" ]
`);
  fakeLeadActions(f,`if(has('工具失败')) act('收尾',{sha:wake.sha,step:'部署'});
    else if(has('轮数用完')) report('轮数用完'); else later();`);
  f.git("add","deploy.sh","check.sh","rollback.sh");f.git("commit","-m","deployment fixture");
});
const deployed=new Map([true,false].map(auto=>[auto,deploymentFixture(auto)]));
async function windowDeployRounds(f:Fixture,x:Task) {
  // 实际最后一轮执行、失败和回退由卡上授权例及 G8/R1 覆盖；这里核对窗口来源的重试和轮数状态组合。
  await f.call(["合入",x.executionId]);
  locked(x.dir,l=>{
    l.add({type:"窗口原话",text:"部署"});
    const {job,...intent}=decide(l)!;assert.equal(intent.type,"部署意图");assert.equal(job,undefined);l.add(intent);
  });
  for (const retry of [false,true]) {
    const {wake,trigger}=locked(x.dir,l=>{
      const job=decide(l)?.job;assert.equal(job?.step,"部署");assert.equal(!!job.retry,retry);assert.equal(job.intent,l.last("部署意图")!.n);
      const start=l.add({type:"开始",...job});
      l.add({type:"部署",...job,ref:start.n,result:"失败",kind:"产品"});
      const {job:block,...next}=decide(l)!;assert.equal(block,undefined);assert.equal(next.event,retry ? "轮数用完" : "工具失败");
      const trigger=l.add(next);return {trigger,wake:startLead(l,l.add({type:"调度",step:"组长",events:[trigger.n]}))};
    });
    const context={for:[trigger.n],reason:"核对这次部署的原始额度"};
    const result=retry ? leadAction(x.dir,wake.n,"上报",{...context,wait:"轮数用完",question:"是否加轮？",options:["加轮","保留现场"],recommend:"加轮",impact:"部署",rows:[trigger.n]})
      : leadAction(x.dir,wake.n,"收尾",{...context,step:"部署",sha:wake.sha});
    assert(result.accepted,result.message);
    locked(x.dir,l=>l.add({type:"组长",step:"组长",ref:wake.n,result:"完成"}));
  }
  return book(x.dir);
}

for (const auto of [true,false]) test(`部署轮数 · ${auto ? "卡上授权" : "窗口意图"}失败后执行最后获准重试，再用尽、上报和续跑`,async t=>{
  const f=await deployed.get(auto)!(t), x=auto ? await open(f) : await f.prepare();
  if (auto) await turn(x);
  const l=auto ? await f.pump(x.dir,l=>state(l).wait?.level==="部署") : await windowDeployRounds(f,x);
  const j=began(l,"部署"), result=l.last("部署")!;
  assert.equal(j.length,2);assert.equal(result.ref,j[1].n);assert.equal(event(l,"轮数用完")?.ref,result.n);
  if (!auto) assert.equal(j[1].intent,j[0].intent);else assert.equal(j[1].intent,undefined);
  assert.equal((await query(f,x)).loop.deployReturns,1);
  const continued=await f.call(["续跑",x.executionId]);assert.equal(continued.status.loop.wait,null);assert.equal(book(x.dir).last("加轮")?.level,"部署");
  assert.equal(state(book(x.dir)).allowance("部署"),2);
});

async function oldOpening(f:Fixture) {
  const {taskDir:dir}=await f.call(["启动",f.card]), row=book(dir).open;
  // 复现切换前的开工快照格式（不调用旧 loop、不接触运行中任务）。
  const {lead,...old}=row.task!.config;
  row.task!.config={...old,...JSON.parse('{"retry":{"times":3,"delaysMin":[1,4,16]},"cardRetryBudget":10,"triageModel":"old","triageThinking":"xhigh"}')};
  delete row.task!.inputHashes;write(ledgerFile(dir),JSON.stringify(row)+"\n");
  rmSync(join(dir,"status.json"));return book(dir).task;
}

test("G12 · 无 lead 的开工快照，tick 仅重建投影，直接命令也不推进",async t=>{
  const f=fixture(t), x=await oldOpening(f);
  locked(x.dir,l=>l.add({type:"开始",step:"准备",sha:x.baseCommit})); // 未有结论的旧开始也不得回收并落账。
  const before=readFileSync(ledgerFile(x.dir));
  assert.deepEqual(pulse(f,x.dir),[]);assert.deepEqual(pulse(f,x.dir),[]);assert.deepEqual(readFileSync(ledgerFile(x.dir)),before);
  assert(existsSync(join(x.dir,"status.json")));assert(!existsSync(x.worktree));
  await assert.rejects(f.call(["准备",x.executionId]),/旧执行只读查询/);
  await assert.rejects(f.call(["续跑",x.executionId]),/旧执行只读查询/);
  assert.equal((await query(f,x)).loop.phase,"准备中");
});

test("A10 · 旧账本可查，开工与停顿核对回执及公开字段保持",async t=>{
  const old=fixture(t), previous=await oldOpening(old);
  locked(previous.dir,l=>{l.add({type:"开始",step:"评审",retry:true});l.add({type:"分诊",result:"重跑"});});
  const historic=await query(old,previous);assert.equal(historic.protocol,"loop-status/1");assert.equal(historic.ledger.lead,undefined);
  assert.deepEqual(historic.ledger.recovery.triage,["重跑"]);assert.equal(historic.ledger.recovery.retries,1);
  const f=fixture(t,{publicBin:true}), guard={protocol:"loop-start-guard/1",repo:f.repo,card:f.card,cardHash:digest(readFileSync(f.card)),
    configHash:digest(readFileSync(join(f.repo,".autoreview.json"))),maxStep:"测试"};
  const args=["启动",f.card,"--派单编号","pa-dispatch","--指令编号","pa-instruction","--if-start",JSON.stringify(guard)];
  const opened=await f.call(args);assert.deepEqual(await f.call(args),opened);
  assert.deepEqual(opened,{executionId:opened.executionId,taskDir:opened.taskDir,status:join(opened.taskDir,"status.json"),state:"working",
    dispatchId:"pa-dispatch",instructionId:"pa-instruction",guard,accepted:true});
  const x=await open(f,args), asked=await ask(f,x,"要保持兼容吗？"), token=asked.status.loop.control.token;
  assert.equal(asked.status.loop.control.protocol,"loop-stop-guard/1");
  const answered=await f.call(["答复",x.executionId,"--if-stop",token,"--话","保持兼容。"]);
  assert.deepEqual(Object.keys(answered).sort(),["accepted","executionId","guard","reused","running","status"]);assert.equal(answered.guard,token);
  const stopped=await f.call(["停止",x.executionId]);assert.equal(stopped.state,"cancelled");
  const resumed=await f.call(["续跑",x.executionId,"--if-stop",stopped.loop.control.token]);assert.equal(resumed.accepted,true);
  const projected=status(x.dir);
  assert.equal(projected.protocol,"loop-status/1");assert(PHASES.includes(projected.loop.phase));assert.equal(projected.state,"working");
  assert.equal(projected.ledger,undefined);assert.equal(projected.loop.control,undefined);assert.equal(projected.loop.wait,null);
  assert.equal((await query(f,x)).ledger.recovery.pendingDeploy,null);
});
}
