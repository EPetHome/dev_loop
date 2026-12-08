import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { decide } from "../src/cli/tick.ts";
import { binding } from "../src/core/inputs.ts";
import { receive } from "../src/core/receive.ts";
import { state } from "../src/core/state.ts";
import { Ledger, locked, type Entry } from "../src/core/store.ts";
import { digest, span } from "../src/infra/files.ts";
import { fixture, until, write } from "./helpers.ts";
import { receiptWindow } from "./window-fixture.ts";

async function scene(t:TestContext) {
  const f=fixture(t), x=await f.prepare();
  const deliver=()=>f.call(["交付"],x.worktree,{LOOP_TASK_DIR:x.dir,LOOP_ROLE:"development"});
  const change=(text:string)=>write(join(x.worktree,"src/app.txt"),text+"\n");
  change("首交");
  const {commit}=await deliver(), window=receiptWindow(x);
  const book=()=>new Ledger(x.dir);
  const append=<T>(fn:(l:Ledger)=>T)=>locked(x.dir,fn);
  const tickActions=()=>(f.pulse(x.dir).decisions as {action:string}[]).map(r=>r.action);
  const tickOnce=(action:string)=>{
    append(()=>{}); // 前一个 worker 可能已写结论但尚未释放锁。
    assert.deepEqual(tickActions(),[action]);
  };
  return {x,book,append,window,deliver,change,commit,tickOnce,tickActions};
}

// 只构造检查历史；发回、作废和未交付事件由真实调度规则生成。
function recordCheck(l:Ledger,step:"复测"|"评审",result:"失败"|"通过"|"必修",rerun=false) {
  const {sha,tree,key,hashes,test}=binding(l,l.delivery!.commit);
  const start=l.add({type:"开始",step,sha,key,fresh:rerun});
  const log=write(join(l.dir,`fixture-check-${start.n}.log`),result+"\n");
  return l.add({type:step,step,ref:start.n,sha,key,result,kind:result==="失败" ? "产品" : undefined,
    ...(rerun && {flaky:digest(test),value:{rerun:"失败"}}),
    check:{...hashes,...span(Date.parse(start.at)),commit:sha,tree,step,result,evidence:[log]}});
}
function recordDecision(l:Ledger,type:string) {
  const next=decide(l);
  assert.equal(next?.type,type);
  const {job,...row}=next!;
  assert.equal(job,undefined);
  return l.add(row);
}
async function leadTurn(t:TestContext) {
  const s=await scene(t);
  const returned=s.append(l=>{
    recordCheck(l,"复测","失败");
    return recordDecision(l,"发回");
  });
  s.window.flush();
  assert.deepEqual(await s.deliver(),{commit:s.commit,tree:s.book().delivery!.tree,reused:true});
  s.window.settle();
  const speech=s.append(l=>{
    const q=l.add({type:"疑问",text:"是否保留当前交付？"});
    const trigger=recordDecision(l,"事件");
    assert.equal(trigger.event,"开发提问");
    return l.add({type:"组长发话",by:"组长",action:"发话",for:[trigger.n],closes:q.n,todo:"请保留当前交付，等正式复测。"});
  });
  s.window.flush();
  const l=s.book();
  assert(l.last("送达")?.sent?.includes(speech.n));
  assert.equal(state(l,false).busy,true);
  return {...s,returned,speech};
}
function afterStop(s:Awaited<ReturnType<typeof leadTurn>>) {
  s.window.settle();
  return s.append(l=>{
    recordCheck(l,"复测","通过",true);
    assert.equal(recordDecision(l,"发回作废").ref,s.returned.n);
    const event=recordDecision(l,"事件");
    assert.equal(event.event,"停下没交付");
    assert.equal(event.ref,l.last("窗口")!.n);
    return event;
  });
}
function leadReuse(l:Ledger,trigger:number) {
  const {commit:sha,tree}=l.delivery!;
  l.add({type:"组长动作",by:"组长",action:"收货",sha,for:[trigger],params:{sha}});
  const start=l.add({type:"开始",step:"收货",sha,auto:true});
  const row=l.add(receive(l,start));
  assert.deepEqual([row.type,row.result,row.value],["收货","成功",{commit:sha,tree,reused:true}]);
}

test("A1 · 组长发话停下后复用收货，启动原提交评审",async t=>{
  const s=await leadTurn(t), event=afterStop(s);
  s.append(l=>leadReuse(l,event.n));
  s.tickOnce("启动评审");
  const l=s.book();
  assert.equal(l.rows.filter(r=>r.type==="提交").length,1);
  assert.equal(l.last("调度")?.sha,s.commit);
  assert(!l.rows.some(r=>r.text==="等组长：停下没交付"));
});

test("A2 · 组长发话后交付新提交，按新提交复测和评审",async t=>{
  const s=await leadTurn(t);
  afterStop(s);
  s.change("第二版交付");
  const {commit,reused}=await s.deliver();
  assert.notEqual(commit,s.commit);
  assert.equal(reused,false);
  s.tickOnce("启动复测");
  await until(s.x.dir,()=>s.book().last("复测"),r=>r?.sha===commit && r.check?.result==="通过", "新提交复测",12000);
  // 复测落账后，收尾或组长仍可能持有卡锁；非阻塞 tick 拿不到锁时不返回动作。
  const actions=await until(s.x.dir,s.tickActions,r=>r.length>0,"新提交启动评审",12000);
  assert.deepEqual(actions,["启动评审"]);
  await until(s.x.dir,()=>s.book().last("评审"),r=>r?.sha===commit && r.check?.result==="通过", "新提交评审",12000);
});

test("A3 · 评审必修发回后复用收货，仍待返修",async t=>{
  const s=await scene(t);
  const returned=s.append(l=>{
    recordCheck(l,"复测","通过");
    recordCheck(l,"评审","必修");
    return recordDecision(l,"发回");
  });
  s.window.flush();
  assert.equal((await s.deliver()).reused,true);
  s.window.settle();
  s.tickOnce("停下没交付");
  assert.deepEqual(state(s.book(),false).todo.map(r=>r.n),[returned.n]);
});

test("A4 · 忙窗复用收货不清组长发话，停下后再收货才启动评审",async t=>{
  const s=await leadTurn(t);
  s.append(l=>leadReuse(l,s.speech.for![0]));
  s.tickOnce("窗口忙");
  assert(state(s.book(),false).todo.some(r=>r.n===s.speech.n));
  const event=afterStop(s); // 若拿忙时回执当停下后的确认，这里不会发出「停下没交付」。
  assert.deepEqual(state(s.book(),false).todo.map(r=>r.n),[s.speech.n]);
  s.append(l=>leadReuse(l,event.n));
  s.tickOnce("启动评审");
});
