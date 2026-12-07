import { describe, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { fixture, fakeLeadActions, getJson, until, write, writeFixtureScript, ROOT } from "./helpers.ts";
import { Ledger, locked, type Task } from "../src/core/store.ts";
import { state } from "../src/core/state.ts";
import { jsonLines } from "../src/infra/files.ts";
import { receiptWindow } from "./window-fixture.ts";

type Fixture = ReturnType<typeof fixture>;
const project = (t: TestContext, options: Parameters<typeof fixture>[1] = {}) => fixture(t,{...options,publicBin:true});
const configFile = (f: Fixture) => join(f.repo,".autoreview.json");
const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const binding = (f: Fixture) => ({protocol:"loop-start-guard/1",repo:f.repo,card:f.card,cardHash:sha256(f.card),
  configHash:existsSync(configFile(f)) ? sha256(configFile(f)) : null,maxStep:"测试"});
const start = (f: Fixture, guard=binding(f), id="01") => ["启动",f.card,"--派单编号",`pa-dispatch-${id}`,"--指令编号",`pa-start-${id}`,"--if-start",JSON.stringify(guard)];
const readers=new WeakMap<Fixture,Fixture["call"]>();
const query = async (f: Fixture, id: string) => {
  const args=["查询",id,"--brief"];
  let read=readers.get(f);
  if (!read) {
    // 每个项目先核对真实 bin 回执；后续只读比较仍走同一 CLI 分派，不重复冷启。
    const result=await f.call(args);
    readers.set(f,f.serve(join(ROOT,"src/cli/main.ts")));
    return result.executions[0];
  }
  return (await read(args)).executions[0];
};
const tick = (f:Fixture,id:string)=>assert.deepEqual(f.pulse(join(f.root,id)).errors,[]);
const token = (s: any) => {
  assert.equal(s.loop.control?.protocol,"loop-stop-guard/1");
  assert.equal(typeof s.loop.control.token,"string");
  return s.loop.control.token as string;
};
const action = (op: "答复" | "续跑", id: string, guard: string, ...opts: string[]) => [op,id,"--if-stop",guard,...opts];
const development = (task: Task) => ({LOOP_TASK_DIR:task.dir,LOOP_ROLE:"development"});
const ask = (f: Fixture, task: Task, words: string) => f.call(["提问",words],task.worktree,development(task));
const submit = (f: Fixture, task: Task, content: string) => {
  write(join(task.worktree,"src/app.txt"),content);
  return f.call(["交付","--说明","隔离任务"],task.worktree,development(task));
};
const getTask = (dir: string) => new Ledger(dir).task;
const controls = (dir: string) => new Ledger(dir).rows.filter(r=>["答复","续跑","加轮"].includes(r.type));
const openRows = (dir: string) => new Ledger(dir).rows.filter(r=>r.type==="开工");
async function settleWindow(dir: string,type="settle") {
  const pid=state(new Ledger(dir),false).window?.owner?.pid, event=randomUUID();
  assert(pid);
  appendFileSync(join(dir,"window-control.jsonl"),JSON.stringify({id:event,pid,type})+"\n");
  await until(dir,()=>jsonLines<{id:string}>(join(dir,"window-control-ack.jsonl")),rows=>rows.some(r=>r.id===event));
}
async function observe(call: Fixture["call"], args: string[]) {
  try {return {code:0,receipt:await call(args)};}
  catch (e: any) {
    if (e.code!==1 || !e.stderr) throw e;
    return {code:e.code,error:JSON.parse(e.stderr).error};
  }
}
async function refused(f: Fixture, args: string[], reason: string) {
  const r=await observe(f.call,args);
  assert.equal(r.code,1,JSON.stringify(r));
  assert.equal(r.error.result.accepted,false);
  assert.equal(r.error.result.refused,reason);
  return r.error.result;
}

// 每个用例只用自己的临时仓库、账本、测试/评审脚本和替身窗口。
describe("PA 公开受理接口",{concurrency:2},()=>{
  test("A1 · 核准卡和配置；区分拒收；原指令重送找回原回执",async t=>{
    const f=project(t,{card:{flow:["开发评审","测试","合入"]}}), g={...binding(f),maxStep:"合入"};
    const target=await refused(f,start(f,{...g,repo:f.base}),"target_mismatch");
    assert.deepEqual(target.guard,{...g,repo:f.base});
    const cardDrift=await refused(f,start(f,{...g,cardHash:"a".repeat(64)}),"card_changed");
    const configDrift=await refused(f,start(f,{...g,configHash:"b".repeat(64)}),"config_changed");
    const ceiling=await refused(f,start(f,{...g,maxStep:"测试"}),"step_exceeded");
    assert.equal(ceiling.instructionId,"pa-start-01");
    assert.equal((await f.call(["查询","--all"])).executions.length,0);

    const args=start(f,g), [receipt,repeated]=await Promise.all([f.call(args),f.call(args)]);
    assert.equal(receipt.accepted,true);
    assert.equal(receipt.dispatchId,"pa-dispatch-01"); assert.equal(receipt.instructionId,"pa-start-01");
    assert.deepEqual(receipt.guard,g);
    assert.deepEqual(repeated,receipt);
    assert.deepEqual(openRows(receipt.taskDir)[0].task?.after,["合入"]);
    assert.equal(openRows(receipt.taskDir).length,1);
    const s=await query(f,receipt.executionId);
    assert.deepEqual(s.loop.start,{instructionId:receipt.instructionId,guard:g});
    assert.deepEqual(getJson(receipt.status).loop.start,s.loop.start);
    assert.equal(s.dispatchId,receipt.dispatchId);

    // 指令已受理，即使源路径消失，历史回执仍可恢复；但换一个核准对象不是重送。
    renameSync(f.card,f.card+".archived");
    assert.deepEqual(await f.call(args),receipt);
    await refused(f,start(f,{...g,maxStep:"部署"}),"instruction_conflict");
    await refused(f,[...args,"--话","不是原请求"],"instruction_conflict");
    assert.equal((await f.call(["查询","--all"])).executions.length,1);
    t.diagnostic(JSON.stringify({executionId:receipt.executionId,guard:receipt.guard,openRows:openRows(receipt.taskDir).length,
      refused:[target,cardDrift,configDrift,ceiling].map(r=>r.refused),replayAfterMove:true}));
  });

  test("A1 · 取卡、取配置各读一次；读后换文件不改变已受理的计划",async t=>{
    const f=project(t,{config:{deploy:{cmd:"approved.sh"}}}), g=binding(f), file=configFile(f), reads=join(f.base,"captured-inputs"),
      changedCard=JSON.stringify({...f.raw,flow:[...f.raw.flow,"合入","部署"],tasks:[{...f.raw.tasks[0],test:"exit 78"}]}),
      changedConfig=JSON.stringify({...getJson(file),setup:"exit 79",deploy:{cmd:"substituted.sh"}});
    const preload=write(join(f.base,"swap-after-read.mjs"),`
      import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
      const swaps=new Map(${JSON.stringify([[f.card,changedCard],[file,changedConfig]])});
      const read=fs.readFileSync;
      fs.readFileSync=(name,...args)=>{
        const bytes=read(name,...args);
        if (swaps.has(name)) {
          fs.appendFileSync(${JSON.stringify(reads)}, JSON.stringify(name)+"\\n");
          fs.writeFileSync(name,swaps.get(name));
        }
        return bytes;
      }; syncBuiltinESMExports();`);
    const receipt=await f.call(start(f,g),f.repo,{NODE_OPTIONS:[f.env.NODE_OPTIONS,"--import="+pathToFileURL(preload).href].filter(Boolean).join(" ")});
    assert.equal(receipt.accepted,true);
    assert.deepEqual(jsonLines(reads),[f.card,file]);
    assert.notEqual(sha256(f.card),g.cardHash); assert.notEqual(sha256(file),g.configHash);
    const task=getTask(receipt.taskDir);
    assert.deepEqual(task.startGuard,g); assert.deepEqual(task.after,[]);
    assert.equal(task.config.setup,""); assert.equal(task.config.deploy?.cmd,"approved.sh");
    await refused(f,start(f,g,"after-card-swap"),"card_changed");
    // 当前卡字节恢复后，独立验证取到的项目配置已变化。
    write(f.card,JSON.stringify(f.raw));
    await refused(f,start(f,g,"after-config-swap"),"config_changed");
    // 再换成合法卡（但测试必失败），受约束执行的复测仍须使用开工卡记录的命令。
    write(f.card,JSON.stringify({...f.raw,tasks:[{...f.raw.tasks[0],test:"exit 78"}]}));
    await f.call(["准备",task.executionId]); await submit(f,task,"approved snapshot\n");
    assert.equal((await f.call(["复测",task.executionId])).result,"通过");
    assert.equal((await f.call(["查询","--all"])).executions.length,1);
    t.diagnostic(JSON.stringify({executionId:task.executionId,reads:jsonLines(reads).length,deployCommandInPlan:task.config.deploy?.cmd,
      originalTest:(await query(f,task.executionId)).loop.retest.result}));
  });

  test("A1 · 未配置与空文件不同；配置解析失败不回显正文",async t=>{
    const f=project(t), file=configFile(f);
    renameSync(file,file+".old");
    const absent=binding(f); assert.equal(absent.configHash,null);
    write(file,""); await refused(f,start(f,absent),"config_changed");
    write(file,"synth_secret_fixture");
    const r=await observe(f.call,start(f));
    assert.equal(r.error.result.refused,"invalid_input"); assert(!JSON.stringify(r.error).includes("synth_secret_fixture"));
    assert.equal((await f.call(["查询","--all"])).executions.length,0);
    renameSync(file,file+".bad");
    const accepted=await f.call(start(f,absent));
    assert.equal(accepted.guard.configHash,null);
    assert.equal(accepted.accepted,true);
  });

  test("A2 · 忙窗答复只归原疑问，闲窗不报等本人，同题新问换条件",async t=>{
    const f=project(t), receipt=await f.call(["启动",f.card]), {executionId:id,taskDir:dir}=receipt;
    await f.call(["准备",id]);
    const task=getTask(dir), live=()=>state(new Ledger(dir)), view=receiptWindow(task);
    view.flush();assert(live().busy);
    const question="保留旧入口吗？\n请决定。", first=token((await ask(f,task,question)).status);
    assert.equal(token(await query(f,id)),first);
    await f.pump(dir,l=>!!l.last("组长"),{pulse:()=>tick(f,id)});
    locked(dir,()=>{}); await tick(f,id); const before=getJson(receipt.status);
    locked(dir,()=>{}); f.pulse(dir,Date.parse(before.updatedAt)+1); const heartbeat=getJson(receipt.status);
    assert.equal(heartbeat.state,"working"); assert(heartbeat.updatedAt>before.updatedAt);
    assert.equal(heartbeat.seq,before.seq); assert.equal(token(heartbeat),first);

    view.settle();await tick(f,id);
    const asleep=await query(f,id);
    assert.equal(asleep.state,"working"); assert.equal(asleep.ledger.waiting,null);
    assert.equal(asleep.loop.control,undefined);assert.equal(new Ledger(dir).last("等本人"),undefined);
    view.turn();assert.equal(token(await query(f,id)),first);
    await refused(f,action("续跑",id,first),"action_not_allowed");
    assert.deepEqual(controls(dir),[]);

    const words="  保留旧入口；照原来做。\r\n\t第二行。  \n", textFile=write(join(f.base,"answer.txt"),words),
      answer=action("答复",id,first,"--text-file",textFile);
    const attempts=await Promise.all([observe(f.call,answer),observe(f.call,answer)]);
    const accepted=attempts.find(r=>r.code===0)?.receipt, rejected=attempts.find(r=>r.code===1)?.error.result;
    assert.equal(accepted.executionId,id); assert.equal(accepted.guard,first); assert.equal(accepted.accepted,true);
    assert.deepEqual(rejected,{executionId:id,guard:first,accepted:false,refused:"scene_changed"});
    assert.equal(controls(dir).length,1);
    assert.deepEqual(controls(dir).map(r=>[r.type,r.text,r.stopGuard]),[["答复",words,first]]);
    assert.deepEqual(jsonLines<{text:string}>(join(dir,"answers.jsonl")).map(r=>r.text),[words]);
    assert.equal((await query(f,id)).loop.control,undefined);
    await until(dir,()=>live().busy,Boolean);

    const second=token((await ask(f,task,question)).status);
    assert.notEqual(second,first);
    assert.equal(token(await query(f,id)),second);
    await refused(f,answer,"scene_changed");
    const otherCard=write(join(f.repo,"other.json"),JSON.stringify({...f.raw,name:"other"}));
    const other=await f.call(["启动",otherCard]);await f.call(["准备",other.executionId]);
    const otherTask=getTask(other.taskDir);receiptWindow(otherTask).flush();assert(state(new Ledger(other.taskDir),false).busy);
    const otherToken=token((await ask(f,otherTask,question)).status);
    assert.notEqual(otherToken,second);
    await refused(f,action("答复",other.executionId,second,"--话",words),"scene_changed");
    await refused(f,action("续跑",id,second),"action_not_allowed");
    assert.equal(token(await query(f,id)),second); assert.equal(token(await query(f,other.executionId)),otherToken);
    assert.equal(controls(dir).length,1); assert.deepEqual(controls(other.taskDir),[]);
    await f.call(action("答复",id,second,"--话","再次确认"));
    assert.deepEqual(controls(dir).map(r=>r.stopGuard),[first,second]);
    t.diagnostic(JSON.stringify({executionId:id,heartbeatSeq:heartbeat.seq,first,second,otherToken,concurrentReceipts:attempts.map(r=>r.code),
      answers:controls(dir).map(r=>r.text)}));
  });

  test("A3/A2 · 复测调用失败缺结论，普通断言失败有结论；旧条件不耗新轮",async t=>{
    const f=project(t,{config:{setup:'if [ -f "$LOOP_TASK_DIR/fail-check" ]; then echo "temporary test setup failure" >&2; exit 1; fi'},
      card:{limits:{测试:{maxRepairs:1}}}});
    fakeLeadActions(f,`if(has('轮数用完')) report('轮数用完'); else if(has('工具失败')) report('环境修不好'); else later();`);
    const task=await f.prepare(), id=task.executionId, fail=join(task.dir,"fail-check");
    const {commit}=await submit(f,task,"will pass after setup\n");
    write(fail,""); const attempt=await observe(f.call,["复测",id]);
    assert.equal(attempt.error.category,"临时故障");
    await f.pump(task.dir,l=>!!state(l).wait);
    const temporary=await query(f,id), first=token(temporary), unverified=temporary.loop.retest;
    assert.equal(temporary.ledger.waiting.reason,"环境修不好"); assert.equal(temporary.ledger.recovery.pendingDeploy,null);
    assert.equal(unverified.commit,commit); assert.equal(unverified.kind,"重试");
    assert.equal(unverified.ref,new Ledger(task.dir).last("复测")?.ref); assert.equal(unverified.stale,false);
    assert.equal(unverified.result,null); assert.equal(unverified.unit,null); assert.deepEqual(unverified.evidence,[]);
    assert.equal(temporary.loop.testReturns,0);
    renameSync(fail,fail+".cleared");
    const resumed=await f.call(action("续跑",id,first));
    assert.equal(resumed.accepted,true); assert.equal(resumed.guard,first); assert.equal(resumed.executionId,id);
    assert.equal(resumed.status.loop.control,undefined);
    await refused(f,action("续跑",id,first),"scene_changed");
    assert.equal(controls(task.dir).length,1);
    assert.equal((await f.call(["复测",id])).result,"通过");
    const retried=(await query(f,id)).loop.retest;
    assert.equal(retried.commit,commit); assert(retried.ref>unverified.ref); assert.equal(retried.unit,"通过");

    const bad=await submit(f,task,"bad\n");
    assert.equal((await observe(f.call,["复测",id])).code,1);
    await f.pump(task.dir,l=>!!state(l).wait);
    const product=await query(f,id), second=token(product), ordinary=product.loop.retest;
    assert.equal(ordinary.commit,bad.commit); assert.equal(ordinary.kind,"产品"); assert.equal(ordinary.result,"失败");
    assert.equal(ordinary.unit,"失败"); assert.equal(ordinary.ref,new Ledger(task.dir).last("复测")?.ref);
    assert(ordinary.evidence.every(existsSync)); assert(ordinary.evidence.length>0);
    assert.equal(product.ledger.waiting.reason,"轮数用完"); assert.equal(product.ledger.recovery.pendingDeploy,null);
    // 锁内拒收仍要逐字节核对；先等这次上报自己的组长退出行写完。
    await until(task.dir,()=>new Ledger(task.dir),l=>l.last("组长")?.ref===l.last("等本人")!.ref);
    const ledger=readFileSync(join(task.dir,"ledger.jsonl"),"utf8");
    await refused(f,action("续跑",id,first),"scene_changed");
    await refused(f,action("答复",id,second,"--话","旧答复"),"action_not_allowed");
    assert.equal(readFileSync(join(task.dir,"ledger.jsonl"),"utf8"),ledger);
    assert.equal((await query(f,id)).loop.testAllowance,1);
    const added=await f.call(action("续跑",id,second));
    assert.equal(added.status.loop.testAllowance,2);
    await refused(f,action("续跑",id,second),"scene_changed");
    assert.deepEqual(controls(task.dir).map(r=>[r.type,r.stopGuard]),[["续跑",first],["加轮",second]]);
    t.diagnostic(JSON.stringify({executionId:id,temporary:unverified,retried,ordinary,recovery:product.ledger.recovery.pendingDeploy,
      allowanceBefore:product.loop.testAllowance,allowanceAfter:added.status.loop.testAllowance}));
  });

  for (const scene of ["轮数用完","已停止"]) test(`A2 返修 · 原子续跑：${scene}带话，在提交帧前后中断`,async t=>{
    const f=project(t,{card:{limits:{测试:{maxRepairs:1}}}}), round=scene==="轮数用完";
    if (round) fakeLeadActions(f,`if(has('轮数用完')) report('轮数用完'); else later();`);
    const task=await f.prepare(), {executionId:id,dir}=task;
    if (round) {
      await submit(f,task,"bad\n");
      assert.equal((await observe(f.call,["复测",id])).code,1);
      await f.pump(dir,l=>!!state(l).wait);
      await until(dir,()=>new Ledger(dir).last("组长"),Boolean); // 在注入续跑撕帧前，组长已完成本次记账。
    } else await f.call(["停止",id]);
    const before=await query(f,id), guard=token(before), words="  保留原话，继续办理。\r\n\t第二行。  \n";
    assert.equal(before.state,round ? "input_required" : "cancelled");
    if (round) assert.equal(before.ledger.waiting.reason,scene);
    const args=action("续跑",id,guard,"--text-file",write(join(f.base,"continuation.txt"),words));
    const ledger=join(dir,"ledger.jsonl"), original=readFileSync(ledger,"utf8"), answers=join(dir,"answers.jsonl");
    const plug=write(join(f.base,"interrupt-resume.mjs"),`
      import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
      const append=fs.appendFileSync;
      fs.appendFileSync=(file,data,...options)=>{
        if (file!==${JSON.stringify(ledger)} || !String(data).includes(${JSON.stringify(guard)})) return append(file,data,...options);
        if (process.env.TEST_RESUME_FAULT==='short-write') {
          append(file,String(data).slice(0,-1),...options);
          throw Object.assign(new Error('ENOSPC: fixture omitted commit LF'),{code:'ENOSPC'});
        }
        append(file,data,...options);
        process.kill(process.pid,'SIGKILL');
      }; syncBuiltinESMExports();`);
    const interrupt=(mode: string)=>f.call(args,f.repo,{
      NODE_OPTIONS:[f.env.NODE_OPTIONS,"--import="+pathToFileURL(plug).href].filter(Boolean).join(" "),TEST_RESUME_FAULT:mode
    });

    await assert.rejects(interrupt("short-write"),{code:1,stderr:/ENOSPC: fixture omitted commit LF/});
    const torn=readFileSync(ledger,"utf8");
    assert(torn.startsWith(original) && torn.endsWith("}") && torn.includes(guard));
    const notCommitted=await query(f,id);
    assert.equal(token(notCommitted),guard); assert.equal(notCommitted.state,before.state);
    assert.equal(notCommitted.seq,before.seq); assert.equal(notCommitted.loop.testAllowance,before.loop.testAllowance);
    assert.deepEqual(controls(dir),[]); assert(!existsSync(answers));

    // 重送原条件并在第一条落盘后杀进程：旧实现只落了加轮或答复，尚未写完同一动作。
    await assert.rejects(interrupt("after-first-append"),{signal:"SIGKILL"});
    const committed=readFileSync(ledger,"utf8"); assert(committed.startsWith(torn+"\0\n"));
    const after=await query(f,id), rows=controls(dir);
    assert.equal(after.state,"working"); assert.equal(after.loop.control,undefined);
    assert.equal(after.loop.testAllowance,before.loop.testAllowance+(round ? 1 : 0));
    assert.equal(after.loop.answerCount,1);
    assert(after.loop.pendingReturn.includes("本人答复："+words));
    assert.deepEqual(rows.map(r=>[r.type,r.text,r.stopGuard]),[["答复",words,guard]]);
    const replay=await refused(f,args,"scene_changed");
    assert.equal(readFileSync(ledger,"utf8"),committed);

    // 账本后续仍能重建答复投影，送进替身开发窗口，并进入真实评审输入。
    await f.pump(dir,l=>state(l,false).busy,{pulse:()=>tick(f,id)});
    await submit(f,task,"fixed in isolated task\n"); await settleWindow(dir);
    const done=await f.pump(dir,l=>Boolean(l.last("完成")),{pulse:()=>tick(f,id)});
    const reviewInput=done.last("评审")?.check?.evidence.find(p=>p.includes("review-input")); assert(reviewInput);
    assert.equal(readFileSync(reviewInput,"utf8").split(words).length-1,1);
    const deliveries=jsonLines<{content:string}>(join(dir,"inbox.jsonl")).filter(r=>r.content.includes("本人答复："+words));
    assert.equal(deliveries.length,1);
    assert.deepEqual(jsonLines<{text:string}>(answers).map(r=>r.text),[words]);
    t.diagnostic(JSON.stringify({executionId:id,scene,beforeLF:{state:notCommitted.state,seq:notCommitted.seq},
      afterLF:{state:after.state,seq:after.seq,allowance:after.loop.testAllowance,answerCount:after.loop.answerCount},
      replay:replay.refused,windowDeliveries:deliveries.length,review:done.last("评审")?.check?.result}));
  });

  test("A3 · 部署替身回退运行中，与复测结论分开；完成回退清除待恢复",async t=>{
    const f=project(t,{config:{deploy:{cmd:"deploy.sh",check:"check.sh",rollback:"rollback.sh"}}});
    writeFixtureScript(join(f.repo,"deploy.sh"),"sh","exit 1\n");
    writeFixtureScript(join(f.repo,"check.sh"),"sh","exit 0\n");
    writeFixtureScript(join(f.repo,"rollback.sh"),"sh",'touch "$LOOP_TASK_DIR/rollback-running"\nwhile [ ! -f "$LOOP_TASK_DIR/finish-rollback" ]; do sleep .05; done\n');
    f.git("add","."); f.git("commit","-m","isolated deployment doubles");
    const task=await f.prepare(), id=task.executionId, {commit}=await submit(f,task,"ready for recovery test\n");
    await f.call(["复测",id]); await f.call(["评审",id]);
    const deploying=observe(f.call,["部署",id]);
    let during: any;
    try {
      await until(task.dir,()=>existsSync(join(task.dir,"rollback-running")),Boolean);
      during=await query(f,id);
      const row=new Ledger(task.dir).last("部署开始");
      assert.deepEqual(during.ledger.recovery.pendingDeploy,{commit,ref:row?.ref,evidenceDir:row?.value?.evidenceDir});
      assert.equal(during.loop.retest.result,"通过"); assert.equal(during.loop.retest.unit,"通过");
      assert.equal(during.loop.control,undefined); assert.equal(during.loop.phase,"部署中");
    } finally {
      write(join(task.dir,"finish-rollback"),"");
      await deploying;
    }
    const after=await query(f,id);
    assert.equal(after.ledger.recovery.pendingDeploy,null);
    assert.equal(new Ledger(task.dir).last("部署")?.check?.result,"部署失败，已回退");
    t.diagnostic(JSON.stringify({executionId:id,retest:during.loop.retest.result,phase:during.loop.phase,
      pendingDeploy:during.ledger.recovery.pendingDeploy,afterRollback:after.ledger.recovery.pendingDeploy}));
  });
});

// 对照的关闭条件只在测试客户端：同一逻辑请求仅剥离两个可选参数，走未受约束的原入口。
function comparisonClient(f: Fixture, guarded: boolean): Fixture["call"] {
  return (args,...rest) => {
    const argv=[...args];
    if (!guarded) for (const name of ["--if-start","--if-stop"]) {
      const index=argv.indexOf(name); if (index>=0) argv.splice(index,2);
    }
    return f.call(argv,...rest);
  };
}

test("A4 · 两套临时目录同输入，分别走旧入口和受约束入口",async t=>{
  const runs=await Promise.all([false,true].map(async guarded=>{
    const f=project(t), call=comparisonClient(f,guarded), startGuard=binding(f), args=start(f,startGuard),
      opened=await call(args), repeated=await call(args), id=opened.executionId, dir=opened.taskDir;
    const startRows=openRows(dir).length;
    assert.equal(repeated.executionId,id); assert.equal(startRows,1);
    await call(["准备",id]); const task=getTask(dir);
    const stop=()=>call(["停止",id,"--话","隔离停顿"]);
    const original=token(await stop()), first=action("续跑",id,original);
    const current=await observe(call,first), duplicate=await observe(call,first);
    const replacement=token(await stop()); assert.notEqual(replacement,original);
    const stale=await observe(call,first), observed=await query(f,id);
    const followup=await observe(call,action("续跑",id,replacement));
    const acceptedForNormal=await submit(f,task,"same normal delivery\n");
    const complete=await f.pump(dir,l=>!!l.last("完成"),{pulse:()=>tick(f,id)}), normal=await query(f,id);
    assert.equal(complete.last("完成")?.sha,acceptedForNormal.commit);
    assert.equal(normal.state,"completed"); assert.equal(normal.loop.phase,"完成");
    assert.equal(readFileSync(join(dir,"order"),"utf8"),"test\nreview\n");
    assert.equal((await f.call(["查询","--all"])).executions.length,1);

    // 新指令使用同一批核准的卡；在取卡前追加一字节（有效 JSON，语义不变）。
    const expired=start(f,startGuard,"expired"); appendFileSync(f.card,"\n");
    const staleStart=await observe(call,expired);
    const payload=(r: Awaited<ReturnType<typeof observe>>) => r.code
      ? {exit:r.code,result:r.error.result} : {exit:0,executionId:r.receipt.executionId,accepted:r.receipt.accepted ?? "旧回执，无 accepted 字段"};
    return {mode:guarded?"开启":"关闭",initial:{cardHash:startGuard.cardHash,configHash:startGuard.configHash}, start:payload({code:0,receipt:opened}),
      startRows,repeatedId:repeated.executionId,current:payload(current),duplicate:payload(duplicate),stale:payload(stale),stateAfterStale:observed.state,
      followup:payload(followup),resumeRows:controls(dir).length,
      normal:{state:normal.state,phase:normal.loop.phase,retest:normal.loop.retest.result,review:complete.last("评审")?.check?.result},
      staleStart:payload(staleStart),executions:(await f.call(["查询","--all"])).executions.length};
  }));
  t.diagnostic("对照条件：两个独立临时仓库；同一卡/配置原字节、同命令和顺序；关闭组只由客户端夹具剥离可选条件。未连接账号、开发窗口或外部部署目标。");
  for (const run of runs) t.diagnostic(JSON.stringify(run));
  const [off,on]=runs;
  assert.deepEqual(on.initial,off.initial); assert.deepEqual(on.normal,off.normal);
  for (const run of runs) {
    assert.equal(run.start.exit,0); assert.equal(run.current.exit,0); assert.equal(run.followup.exit,0);
    assert.equal(run.repeatedId,run.start.executionId);
  }
  assert.equal(off.duplicate.exit,0); assert.equal(on.duplicate.result?.refused,"scene_changed");
  assert.equal(off.stale.exit,0); assert.equal(off.stateAfterStale,"working");
  assert.equal(on.stale.result?.refused,"scene_changed"); assert.equal(on.stateAfterStale,"cancelled");
  assert.deepEqual([off.resumeRows,on.resumeRows],[4,2]);
  assert.equal(off.staleStart.exit,0); assert.equal(on.staleStart.result?.refused,"card_changed");
  assert.deepEqual([off.executions,on.executions],[2,1]);
});
