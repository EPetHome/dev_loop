import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { tick } from "../src/cli/tick.ts";
import { Ledger } from "../src/core/store.ts";
import { alive } from "../src/infra/exec.ts";
import { fixtureProcesses } from "./fixture-cleanup.ts";
import { deliver, fixture, getJson, until, write } from "./helpers.ts";

for (const tickFirst of [true,false]) test(tickFirst
  ? "A1 · A 作废且晚到失败不落账，查询复测中显示 B 和 A 已作废"
  : "A2 · B 入账后 A 先返回，只写作废，不发回不扣轮",async t=>{
  const f=fixture(t,{test:[
    "if grep -q '^A$' src/app.txt; then",
    'touch "$LOOP_TASK_DIR/a-running";',
    'while [ ! -e "$LOOP_TASK_DIR/a-go" ]; do sleep .03; done;',
    "echo 'A 的失败原文'; exit 1; fi;",
    'while [ ! -e "$LOOP_TASK_DIR/b-go" ]; do sleep .03; done'
  ].join(" ")});
  const {dir,executionId,worktree}=await f.prepare(), app=join(worktree,"src/app.txt");
  write(app,"A\n"); const {commit:a}=deliver(dir);
  const retest=f.call(["复测",executionId]).then(value=>({value}),error=>({error}));
  const pending=await until(dir,()=>new Ledger(dir),l=>existsSync(join(dir,"a-running")) && l.rows.some(r=>r.type==="子进程" && r.ref===l.last("开始")?.n));
  const start=pending.last("开始")!, child=pending.last("子进程")!;
  assert.equal(start.sha,a);
  write(app,"B\n"); const {commit:b}=deliver(dir);
  assert.notEqual(a,b);

  if (tickFirst) {
    // 只拦这两个本用例的信号，让本应结束的旧 worker 仍能走到 record()。
    const targets=[start.owner!.pid,-child.owner!.pid], sent:number[]=[], kill=process.kill;
    const mock=t.mock.method(process,"kill",(pid:number,signal?:NodeJS.Signals | number)=>{
      if (signal==="SIGKILL" && targets.includes(pid)) {sent.push(pid);return true;}
      return kill(pid,signal);
    });
    try {
      const result=tick(dir,f.root,Date.now(),f.env);
      assert.deepEqual(result.errors,[]);
      assert.equal(result.decisions.length,1);
      assert.match(JSON.stringify(result.decisions),/启动复测/);
    } finally {
      mock.mock.restore();
      if (alive(start.owner)) kill(start.owner!.pid,"SIGCONT"); // 让被暂停但故意没杀的 worker 发晚到结果。
    }
    assert.deepEqual(sent.sort(),targets.sort());
    const started=await until(dir,()=>new Ledger(dir),l=>l.last("开始")?.sha===b && l.last("开始")?.step==="复测");
    const queued=started.rows.find(r=>r.n===started.last("开始")?.source);
    assert.equal(queued?.sha,b);
    assert.equal(started.last("复测")?.result,"作废","放开 A 之前，tick 已经登记作废");
  }

  write(join(dir,"a-go"),"1");
  assert.deepEqual(await retest,{value:{executionId,result:"作废"}});
  assert.match(readFileSync(join(dir,`test-${a}-${start.n}-test.log`),"utf8"),/A 的失败原文/);
  const book=new Ledger(dir), results=book.rows.filter(r=>r.type==="复测");
  assert.deepEqual(results.map(({n,at,...row})=>row),[
    {type:"复测",step:"复测",ref:start.n,sha:a,key:start.key,result:"作废",text:`新交付 ${b} 到达`}
  ]);
  assert.equal(book.last("发回"),undefined);
  const {loop,message}= (await f.call(["查询",executionId])).executions[0];
  if (tickFirst) {
    t.diagnostic(JSON.stringify({a,b,decisions:book.rows.filter(r=>r.rule!==undefined && r.step==="复测").map(r=>[r.step,r.sha,r.text]),rows:results.map(r=>[r.sha,r.result]),phase:loop.phase,message}));
    assert.equal(loop.phase,"复测中");assert(message.includes(b.slice(0,7)));assert(message.includes(`${a.slice(0,7)} 的复测已作废`));
  }
  assert.equal(loop.commit,b);
  assert.equal(loop.testReturns,0);
  assert.equal(loop.retest,undefined);

  write(join(dir,"b-go"),"1");
  const done=await f.pump(dir,l=>l.last("完成")?.sha===b);
  assert.deepEqual(done.rows.filter(r=>r.type==="复测").map(r=>[r.sha,r.result]),[[a,"作废"],[b,"通过"]]);
});

test("A1 返修 · 真实 SIGKILL 回收 A 的未登记子进程，B 照常通过",async t=>{
  const f=fixture(t,{test:[
    'if [ "$VOID_UNREGISTERED" = yes ]; then',
    'while [ ! -e "$LOOP_TASK_DIR/old-go" ]; do sleep .03; done;',
    'touch "$LOOP_TASK_DIR/old-escaped";',
    'else while [ ! -e "$LOOP_TASK_DIR/b-go" ]; do sleep .03; done; fi;',
    'test ! -e "$LOOP_TASK_DIR/old-escaped"'
  ].join(" ")});
  const {dir,executionId,worktree}=await f.prepare(), fault=join(dir,"before-register.json"), app=join(worktree,"src/app.txt");
  const shim=write(join(f.base,"pause-before-register.mjs"),`
import cp from 'node:child_process'; import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
const fault=${JSON.stringify(fault)}, cwd=${JSON.stringify(join(dir,"check-worktree"))}, spawn=cp.spawn;
cp.spawn=(cmd,args,opts)=>{
  if (opts?.cwd!==cwd || !opts.detached || opts.env?.LOOP_ROLE!=='worker') return spawn(cmd,args,opts);
  const child=spawn(cmd,args,{...opts,env:{...opts.env,VOID_UNREGISTERED:'yes'}});
  fs.writeFileSync(fault+'.tmp',JSON.stringify({pid:child.pid,ref:Number(process.env.LOOP_JOB)}));
  fs.renameSync(fault+'.tmp',fault);
  // 只暂停父进程，脚本和实际的许可管道照常运行，等真实 tick 发信号。
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0);
  return child;
}; syncBuiltinESMExports();`);
  write(app,"A\n"); const {commit:a}=deliver(dir);
  const old=f.call(["复测",executionId],f.repo,{NODE_OPTIONS:[f.env.NODE_OPTIONS,`--import=${pathToFileURL(shim).href}`].filter(Boolean).join(" ")})
    .then(result=>({result}),error=>({signal:error.signal}));
  const {pid,ref}=await until(dir,()=>getJson<{pid:number;ref:number}>(fault),r=>r.pid>1 && r.ref>0);
  const paused=new Ledger(dir);
  assert.equal(paused.rows.find(r=>r.n===ref)?.sha,a);
  assert(!paused.rows.some(r=>r.type==="子进程" && r.ref===ref));

  write(app,"B\n"); const {commit:b}=deliver(dir), result=tick(dir,f.root,Date.now(),f.env);
  assert.deepEqual(result.errors,[]);
  assert.deepEqual(result.decisions.map((r:any)=>r.action),["启动复测"]);
  assert.deepEqual(await old,{signal:"SIGKILL"});
  write(join(dir,"old-go"),"1");
  await until(dir,()=>fixtureProcesses(f.base).some(r=>r.pgid===pid),live=>!live);
  assert(!existsSync(join(dir,"old-escaped")),"A 未登记的子进程不得在作废后继续执行脚本");
  write(join(dir,"b-go"),"1");
  const done=await f.pump(dir,l=>l.last("完成")?.sha===b || !!l.last("发回"));
  assert.deepEqual(done.rows.filter(r=>r.type==="复测").map(r=>[r.sha,r.result,r.kind]),[[a,"作废",undefined],[b,"通过",undefined]]);
  assert.equal(done.last("发回"),undefined);
});
