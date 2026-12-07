import { appendFileSync, existsSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { registerPi } from "../src/hosts/pi.ts";
import { jsonLines } from "../src/infra/files.ts";
const arg=(key:string)=>{const i=process.argv.indexOf(key);return i<0 ? undefined : process.argv[i+1];};
export function fakeWindow() {
  const dir=process.env.LOOP_TASK_DIR!, id=process.env.LOOP_EXPECT_SESSION!, file=arg("--session") || join(arg("--session-dir")!,id+".jsonl"), handlers=new Map<string,Function>();
  if (!existsSync(file)) writeFileSync(file,JSON.stringify({type:"session",id})+"\n");
  let idle=true,assistant:any,percent:number|null=null;
  const hasUI=process.env.TEST_WINDOW_UI==="yes", transcript=jsonLines<any>(file).slice(1);
  const ctx={cwd:process.cwd(),hasUI,mode:"tui",getContextUsage:()=>({percent}),isIdle:()=>idle,shutdown:()=>setImmediate(()=>process.exit(0)),
    ui:{setStatus:()=>{},setTitle:(title:string)=>writeFileSync(join(dir,`title-${process.pid}`),title),
      notify:(content:string)=>appendFileSync(join(dir,"inbox.jsonl"),JSON.stringify({pid:process.pid,content})+"\n")},
    sessionManager:{getBranch:()=>assistant ? [...transcript,{message:assistant}] : transcript,getSessionId:()=>id,getSessionFile:()=>file}};
  const emit=(name:string,event?:any)=>handlers.get(name)?.(event,ctx);
  let refresh:(()=>void)|undefined;
  registerPi({on:(name,fn)=>{handlers.set(name,fn);},sendMessage:(message,{triggerTurn})=>{
    appendFileSync(join(dir,"inbox.jsonl"),JSON.stringify({pid:process.pid,...message,triggerTurn})+"\n");
    if (triggerTurn) {idle=false;setImmediate(()=>emit("agent_start"));}
    else {
      const entry={type:"custom_message",...message};
      appendFileSync(file,JSON.stringify(entry)+"\n");transcript.push(entry);
    }
  }},{every:((cb:()=>void)=>{refresh=cb; return setInterval(cb,400);}) as typeof setInterval});
  emit("session_start"); let read=0;
  const control=()=>{
    const rows=jsonLines<any>(join(dir,"window-control.jsonl"));
    for (const x of rows.slice(read)) if (x.pid===process.pid) {
      if (x.type==="turn") {idle=false;emit("agent_start");}
      if (x.type==="input" && emit("input",{source:x.source || "interactive",text:x.text})?.action!=="handled") {
        idle=false;emit("agent_start");
      }
      if (x.type==="file-tool") {
        const result=emit("tool_result",{toolName:x.toolName,input:{path:x.path},content:[{type:"text",text:"原工具结果"}],isError:false});
        appendFileSync(join(dir,"tool-results.jsonl"),JSON.stringify({id:x.id,file,result})+"\n");
      }
      if (x.type==="pre-retry") emit("agent_end");
      if (x.type==="settle") {assistant={role:"assistant",content:[{type:"text",text:x.text || "已完成"}],stopReason:x.reason || "stop",errorMessage:x.error};percent=x.percent ?? null;idle=true;emit("agent_settled",{aborted:!!x.aborted});}
      if (x.type==="close") {emit("session_shutdown");process.exit(0);}
      appendFileSync(join(dir,"window-control-ack.jsonl"),JSON.stringify({id:x.id})+"\n");
    }
    read=rows.length;
  };
  // 真窗口进程、扩展和通知不变；夹具响应文件变动，不空转频繁查 Git / PID。
  const controls=join(dir,"window-control.jsonl");appendFileSync(controls,"");
  watch(controls,()=>control());
  let refreshPending=false;
  watch(join(dir,"ledger.jsonl"),()=>{
    if (refreshPending) return;
    refreshPending=true;
    setImmediate(()=>{refreshPending=false;refresh?.();});
  });
  control();refresh?.();
  setInterval(control,250).unref();
}
