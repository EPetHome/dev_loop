import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fixture, fakeLeadActions, write } from "./helpers.ts";
import { control, inbox } from "./window-fixture.ts";
import { Ledger } from "../src/core/store.ts";
import { state } from "../src/core/state.ts";

// 串联六步的故障注入需要真实退出和接续；与其他独立账本用例不共用调度槽。
test("原 A1 · 六步真实 SIGKILL 后由组长放行恢复；合入副作用不重复",async t=>{
  const f=fixture(t,{card:{flow:["开发评审","测试","合入"]}});
  fakeLeadActions(f,`const step=events.find(r=>r.event==='工具失败')?.step;
    if(has('开发会话异常') || step==='开窗口') act('重开会话',{mode:'窗口'});
    else if(step==='合入') act('收尾',{step,sha:wake.sha});
    else if(step) act('重跑',{step,sha:wake.sha}); else later();`);
  const hook=write(join(f.base,"kill-once.mjs"),`
import fs from 'node:fs'; import cp from 'node:child_process'; import {syncBuiltinESMExports} from 'node:module';
const orig=fs.appendFileSync, spawn=cp.spawnSync;
const mark=(path)=>{try{fs.closeSync(fs.openSync(path,'wx'));return true}catch(e){if(e.code!=='EEXIST')throw e;return false;}};
const steps=['准备','开窗口','收货','复测','评审','合入'];
fs.appendFileSync=function(path,bytes,...rest){
  orig(path,bytes,...rest); if(typeof path!=='string'||!path.endsWith('/ledger.jsonl'))return;
  const r=JSON.parse(bytes); if(!steps.includes(r.step))return;
  const base=path.slice(0,-12);
  if(r.type==='调度'&&r.owner&&mark(base+'/tick-killed-'+r.step)||r.type==='开始'&&r.step!=='合入'&&mark(base+'/tool-killed-'+r.step))process.kill(process.pid,'SIGKILL');
};
cp.spawnSync=function(cmd,args,...rest){
  const result=spawn(cmd,args,...rest);if(cmd==='git'&&args.includes('--ff-only')&&!result.status&&process.env.LOOP_JOB&&mark(process.cwd()+'/../tool-killed-合入'))process.kill(process.pid,'SIGKILL');return result;
}; syncBuiltinESMExports();`);
  f.env.NODE_OPTIONS=[f.env.NODE_OPTIONS,"--import="+pathToFileURL(hook).href].filter(Boolean).join(" ");
  const {taskDir:dir}=await f.call(["启动",f.card]);
  // 这里确实要杀调度 CLI，pulse 保留子进程；等待活 worker 时不重开调度 CLI。
  const bump=(pick:(l:Ledger)=>boolean)=>f.pump(dir,pick,{pulse:async()=>{
    try {const r=await f.call(["tick","--all"]);assert(!r.errors.length,JSON.stringify(r.errors));}
    catch(e:any){if(e.signal!=="SIGKILL")throw e;}
  }});
  const stat=(l:Ledger)=>state(l,false);
  let l=await bump(l=>{const s=stat(l);return s.busy && !s.running && !s.queued;}), x=l.task, original=stat(l).window!;
  write(join(x.worktree,"src/app.txt"),"recovered after kill\n");
  await assert.rejects(f.childCall(["交付"],x.worktree,{LOOP_TASK_DIR:x.dir,LOOP_ROLE:"development"}),{signal:"SIGKILL"});
  process.kill(original.owner!.pid,"SIGKILL");
  l=await bump(l=>{const s=stat(l);return s.busy && s.window?.n!==original.n;});assert.equal(stat(l).window?.file,original.file);assert.match(inbox(x).at(-1)!.content,/按开发卡开发/);
  const opening=inbox(x).at(-1)!.content;
  assert.match(opening,/窗口原话由 dev-loop 处理；开发方不要运行合入、部署、推送命令，也不要让本人去终端执行/);
  for (const words of ["合入","部署","合入、部署","合入并部署","合入部署","合入和部署","推送","合入、推送","合入并推送"])
    assert(opening.includes("`"+words+"`"),words);
  await control(x,{type:"settle"});l=await bump(l=>state(l).done);
  for(const step of ["准备","开窗口","收货","复测","评审","合入"]) assert(l.rows.some(r=>r.type===step && r.kind==="重试"),step);
  for(const type of ["准备好","提交","复测","评审","完成","合入"]) assert.equal(l.rows.filter(r=>r.type===type && !r.kind).length,1,type);
  assert.equal(f.git("rev-list","--count","--merges","dev"),"1");
});
