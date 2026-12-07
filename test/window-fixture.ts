import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Ledger, locked, type Task } from "../src/core/store.ts";
import { registerPi } from "../src/hosts/pi.ts";
import { state } from "../src/core/state.ts";
import { jsonLines } from "../src/infra/files.ts";
import { until } from "./helpers.ts";

export async function control(t:Task,fields:any) {
  const pid=state(new Ledger(t.dir),false).window?.owner?.pid, id=randomUUID();assert(pid);
  appendFileSync(join(t.dir,"window-control.jsonl"),JSON.stringify({id,pid,...fields})+"\n");
  if (fields.type==="close") await until(t.dir,()=>state(new Ledger(t.dir),false).windowLive,v=>!v);
  else await until(t.dir,()=>jsonLines<{id:string}>(join(t.dir,"window-control-ack.jsonl")),rows=>rows.some(r=>r.id===id));
}
export const inbox=(t:Task)=>jsonLines<{pid:number;content:string;customType?:string;triggerTurn?:boolean}>(join(t.dir,"inbox.jsonl"));

// 用于只关注命令/状态组合的用例：驱动真实 Pi 钩子，但不启动额外的模型或窗口进程。
export function receiptWindow(t:Task) {
  const {dir,worktree}=t, handlers=new Map<string,Function>(), start=locked(dir,l=>l.add({type:"开始",step:"开窗口"}));
  const id="receipt-window";
  let refresh:(()=>void)|undefined, nextTurn=false;
  const ctx={cwd:worktree,mode:"tui",hasUI:false,isIdle:()=>true,
    sessionManager:{getSessionId:()=>id,getSessionFile:()=>undefined,getBranch:()=>[{message:{role:"assistant",stopReason:"stop"}}]}};
  const emit=(key:string,value?:unknown)=>handlers.get(key)!(value,ctx);
  registerPi({on:(key,fn)=>{handlers.set(key,fn);},sendMessage:(m,{triggerTurn})=>{
    appendFileSync(join(dir,"inbox.jsonl"),JSON.stringify({pid:process.pid,...m,triggerTurn})+"\n");nextTurn ||= triggerTurn;
  }},{env:{LOOP_TASK_DIR:dir,LOOP_WINDOW_JOB:String(start.n),LOOP_PI_WINDOW_OWNER:String(process.ppid),LOOP_EXPECT_SESSION:id,LOOP_WAKE:"manual"},
    every:((cb:()=>void)=>{refresh=cb;}) as unknown as typeof setInterval});
  emit("session_start");assert(refresh);
  locked(dir,l=>l.add({type:"开窗口",ref:start.n,result:"成功"}));
  return {input:(text:string)=>emit("input",{source:"interactive",text}),turn:()=>emit("agent_start"),settle:()=>emit("agent_settled",{aborted:false}),
    flush:()=>{refresh!();if(nextTurn){nextTurn=false;emit("agent_start");}}};
}
