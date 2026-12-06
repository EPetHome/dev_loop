import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tick } from "../src/cli/tick.ts";
import { Ledger } from "../src/core/store.ts";
import { deliver, fixture, until, write } from "./helpers.ts";

for (const tickFirst of [true,false]) test(tickFirst
  ? "A1 · tick 作废 A 并启动 B，A 的晚到失败不落账"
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
    } finally { mock.mock.restore(); }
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
  const {loop}= (await f.call(["查询",executionId])).executions[0];
  assert.equal(loop.commit,b);
  assert.equal(loop.testReturns,0);
  assert.equal(loop.retest,undefined);

  write(join(dir,"b-go"),"1");
  const done=await f.pump(dir,l=>l.last("完成")?.sha===b);
  assert.deepEqual(done.rows.filter(r=>r.type==="复测").map(r=>[r.sha,r.result]),[[a,"作废"],[b,"通过"]]);
});
