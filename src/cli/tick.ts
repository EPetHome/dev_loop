import { spawn } from "node:child_process";
import { openSync, closeSync } from "node:fs";
import { join } from "node:path";
import { identity, ownerProbe, signalProcess } from "../infra/exec.ts";
import { BusyError, errorText, maybe } from "../infra/files.ts";
import { entrypoint, tasksRoot, wake } from "../infra/paths.ts";
import { Ledger, allTasks, hasLedger, locked, type Entry, type Job, type Step } from "../core/store.ts";
import { state, success, batchReady, batchPresent, pendingStarts, pendingDeploy, waiting, questionOf, windowReply, windowSuspended, windowStep, type CardState } from "../core/state.ts";
import { candidate } from "../core/receive.ts";
import { supersededCheck } from "../core/checks.ts";
import { publish } from "../core/view.ts";
import { newContext } from "../hosts/launch.ts";
import { recoverWindowMerge } from "../steps/merge.ts";
import { blockerOf, exhausted, leadDecision, leadDue, leadWatchdog, recheckReady, recoverLead, stalled, used } from "../core/lead.ts";
import { cancelCheck } from "../core/run.ts";
import { rootReview } from "../core/recheck.ts";
import { returnHintText } from "../core/hints.ts";
const circle="⓪①②③④⑤⑥⑦⑧";
type Decision=Omit<Entry,"n"|"at"> & {job?:Partial<Job> & {step:Step}};
export function decide(l:Ledger,prepared?:CardState) {
  if (!l.task.config.lead) return;
  const s=prepared ?? state(l), {rows,t,ready,wait,stop,settled,sha,key,proofs,finishFrom,merged}=s;
  const say=(rule:number,text:string,data:Partial<Decision>={}):Decision=>({type:"调度",rule,text,...data});
  const tool=(rule:number,step:Step,options:Partial<Job>={})=>say(rule,"启动"+step,{step,job:{step,sha,key,auto:true,...options}});
  const already=(event:string,ref:number)=>rows.some(r=>r.type==="事件" && r.event===event && r.ref===ref);
  const event=(rule:number,name:string,cause:Entry,fields:Partial<Decision>={}):Decision=>already(name,cause.n) ? say(rule,"等组长："+name)
    : say(rule,fields.text || name,{type:"事件",event:name,ref:cause.n,sha,...fields});
  const effect=pendingDeploy(l);
  if (effect && !s.running && !s.queued) {
    const failed=rows.findLast(r=>r.type==="部署" && r.kind==="环境" && (r.ref===effect.ref || r.repair===effect.ref));
    if (!failed || rows.some(r=>r.n>failed.n && (r.type==="续跑" || r.type==="答复"))) return tool(8,"部署",{sha:effect.sha,key:"",repair:effect.ref});
    if (!wait) return say(8,failed.text || "部署结果不明确，自动回退失败",{type:"等本人",wait:"环境修不好",step:"部署"});
  }
  if (!batchPresent(l)) return;
  if (stop) return stop===l.last("停") && stop.result==="已放弃" && !rows.some(r=>r.type==="放弃" && success(r)) && !s.running && !s.queued
    ? tool(2,"放弃") : undefined;
  if (s.suspended) return say(2,"本人中止，等本人说话");
  for (const r of rows) {
    const name=r.type==="疑问" ? "开发提问" : r.type==="答复" || r.resumeWait || windowReply(r) ? "答复" : undefined;
    if (name && !already(name,r.n)) {
      const report=r.resumeWait===undefined ? undefined : rows.find(e=>e.n===r.resumeWait);
      return event(1,name,r,report?.retryOf ? {retryOf:report.retryOf,step:report.step,sha:report.sha} : {});
    }
  }
  if (s.running || s.queued) return say(2,"已有工具在跑");

  const action=(name:string,after:number,step?:Step)=>rows.findLast(r=>r.n>after && leadDecision(r) && r.action===name &&
    (!step || r.params?.step===step) && (!r.sha || r.sha===sha));
  const lastEnd=(step:Step,hash?:string)=>rows.findLast(r=>r.type===step && !r.repair && (hash===undefined || r.key===hash) &&
    (["准备","开窗口"].includes(step) || r.sha===sha));
  const attempt=(rule:number,step:Step,extra:Partial<Job>={},failure=lastEnd(step,extra.key ?? key)):Decision=>{
    if (!failure?.kind) return tool(rule,step,extra);
    const allow=step==="开窗口" ? action("重开会话",failure.n) : (step==="收货" && action("收货",failure.n)) || action("重跑",failure.n,step);
    if (allow) return tool(rule,step,{...extra,retry:true,...(step==="开窗口" && allow.params.mode==="新会话" && {file:"新会话"})});
    return failure.result==="作废" && failure.by==="组长" ? say(rule,"等组长：已取消") : event(rule,"工具失败",failure,{step});
  };
  const roundEnd=(step:"复测"|"评审"|"部署",cause:Entry)=>event(8,"轮数用完",cause,{
    level:step,step,text:`${step}已用 ${used(s,step)}/${s.allowance(step)} 轮。`,...(step==="部署" && {retryOf:cause.n})
  });
  const finishRetry=(step:Step,extra:Partial<Job>={})=>{
    if (step==="释放") return attempt(8,step);
    const failed=s.failedFinish(step,extra.intent);
    if (!failed) return tool(8,step,extra);
    if (rows.some(r=>r.n>failed.n && r.retryOf===failed.n && r.sha===sha && r.action==="收尾" && r.params?.step===step && leadDecision(r)))
      return tool(8,step,{...extra,retry:true});
    if (step==="部署" && exhausted(s,"部署")) return roundEnd(step,failed);
    return event(8,failed.kind==="冲突" ? "合入冲突" : "工具失败",failed,{step,retryOf:failed.n});
  };
  const windowEnd=lastEnd("开窗口"), reopen=action("重开会话",Math.max(windowEnd?.n || 0,s.window?.n || 0));
  const released=s.side("释放")?.value?.released;
  if (!effect && ready && reopen && !s.busy && !released && !merged && batchReady(l))
    return tool(3,"开窗口",{key:"",retry:true,file:reopen.params.mode==="新会话" ? "新会话" : undefined});
  if (!effect && !s.windowLive && s.window && !released && s.windowEvent?.status!=="断" && s.notices.some(r=>r.intent)) {
    const lost=s.windowEvent || s.window;
    if (!already("开发会话异常",lost.n)) return event(3,"开发会话异常",lost);
  }
  const canFinish=!effect && !wait && !s.question;
  if (canFinish && finishFrom && (merged || !finishFrom.key || finishFrom.key===key) && ready && !s.todo.length) {
    const intent=s.finishIntent;
    if (intent) {
      const step=merged ? intent.step! : "合入";
      const cfg=t.config.deploy;
      if (step==="部署" && (!cfg?.cmd || !cfg.check || !cfg.rollback)) return say(8,"没部署：这个项目没有登记部署脚本",{type:"没部署",sha,key,intent:intent.n});
      return finishRetry(step,{intent:intent.n,key:merged ? key : intent.key || ""});
    }
    // 原话若是在提问、上报或 Esc 时说的，后来解除了也不能追认成授权。
    for (const [i,quote] of rows.entries()) if (quote.n>finishFrom.n && quote.type==="窗口原话") {
      const step=windowStep(quote.text);
      if (!step || t.after.includes(step) || s.side(step) || s.intents.some(r=>r.text?.trim()===quote.text?.trim())) continue;
      const before=rows.slice(0,i);
      if (!waiting(before) && !questionOf(before,merged && merged.n<quote.n ? merged.n : undefined) && !windowSuspended(before))
        return say(8,quote.text!,{type:step+"意图",step,ref:quote.n,sha,key});
    }
    if (!t.after.length && merged && s.intents.length && s.intents.every(r=>s.side(r.step!)) && !s.side("释放") && !s.windowLive) return finishRetry("释放");
  }
  const finish=()=>{
    if (!canFinish) return;
    const step=t.after.length && ([...t.after,"释放"] as Step[]).find(k=>!s.side(k));
    if (step) return finishRetry(step);
  };
  if (merged || s.released) return !s.busy ? finish() : say(2,"窗口忙");
  const {test,review,accepted,verified}=proofs || {};
  const testEnd=lastEnd("复测",key), reviewEnd=lastEnd("评审",key);
  const byRef=(ref?:number)=>rows.find(r=>r.n===ref);
  const returnOf=(step:"复测"|"评审",r:Entry)=>s.returned(step).find(e=>{
    const origin=byRef(e.ref);
    return origin && (step==="复测" ? origin.n===r.n : rootReview(rows,origin).n===rootReview(rows,r).n);
  });
  const product=(r:Entry,step:"复测"|"评审")=>{
    if (returnOf(step,r)) return;
    const items=r.value?.items || [], raw=r.text || (items.length ? "评审必修：\n"+items.join("\n") : "按检查原文修复后交付");
    const reminders=step==="评审" ? returnHintText(rows,r.n) : "", todo=reminders ? raw+"\n\n"+reminders : raw;
    return say(8,todo,{type:"发回",ref:r.n,step,count:1,value:{items},todo});
  };
  // 同提交检查和它们的结果都在窗口忙与待办拦截之前。
  if (s.b && !accepted) {
    if (test?.flaky && test.check?.result==="通过") {
      const original=s.returned("复测").findLast(r=>byRef(r.ref)?.sha===sha && byRef(r.ref)?.key===key);
      if (original) return say(6,"复测重跑通过，记不稳，原发回作废",{type:"发回作废",ref:original.n,notice:true,todo:"复测重跑通过，记不稳，原发回作废"});
    }
    if (review?.value?.recheck?.removed?.length) {
      const original=returnOf("评审",review);
      if (original && review.check?.result==="通过")
        return say(7,"复核撤掉全部必修，原发回作废",{type:"发回作废",ref:original.n,notice:true,todo:"复核撤掉全部必修，原发回作废"});
      if (original && !rows.some(r=>r.type==="复核通知" && r.ref===review.n)) {
        const text=review.value.recheck.removed.map((n:number)=>`第 ${n} 条经复核撤掉`).join("、")+"，其余照旧";
        return say(7,text,{type:"复核通知",ref:review.n,notice:true,todo:text});
      }
    }
    if (testEnd?.kind && action("重跑",testEnd.n,"复测")) return tool(6,"复测",{fresh:true,retry:true});
    const recheck=action("复核",0);
    if (recheck && !rows.some(r=>r.type==="开始" && r.recheck===recheck.n) && recheckReady(l,recheck,s))
      return tool(7,"评审",{fresh:true,recheck:recheck.n});
    const rereview=rows.findLast(r=>r.type==="评审" && r.sha===sha && r.key===key && r.value?.rereview && r.value.recheck.of===review?.n);
    if (rereview) return attempt(7,"评审",{fresh:true});
    if (reviewEnd?.kind && reviewEnd.recheck) return attempt(7,"评审",{fresh:true},reviewEnd);
    for (const [step,current] of [["复测",test],["评审",review]] as const) {
      if (exhausted(s,step)) {
        if (step==="复测" ? test?.kind==="产品" : review?.check?.result==="必修" && !review.blocker) return roundEnd(step,current!);
        // 到达上限后又交付，但这一步还没留下新结论：按累计的发回数拦在认领之前。
        const previous=s.returned(step).at(-1);
        if (!current && previous && previous.n<s.last && (step==="复测" || ["通过","没验证"].includes(test?.check?.result || "")))
          return roundEnd(step,l.last("提交")!);
      }
    }
    if (test?.flaky && test.kind==="产品" && !returnOf("复测",test)) return product(test,"复测");
    if (s.replaced && !testEnd && !s.todo.length) return tool(6,"复测");
  }
  if (s.busy) return say(2,"窗口忙");
  if ((!ready || !s.windowLive && s.todo.length) && !batchReady(l)) return say(0,"等待同批前置卡或窗口名额");
  if (!ready) return attempt(0,"准备",{key:""});
  const activity=s.windowEvent?.status==="断" ? rows.findLast(r=>r.type==="窗口" && r.n<s.windowEvent!.n) : s.windowEvent;
  const devFault=!s.windowLive && (activity?.status==="忙" || activity?.status==="开") ? activity :
    settled && settled.n>=(s.window?.n || 0) && settled.ending!=="stop" && !settled.aborted ? settled : undefined;
  if (devFault) {
    if (devFault.ending && devFault.ending!=="error" && !rows.some(r=>r.type==="发回" && r.ref===devFault.n))
      return say(3,"非 stop："+devFault.ending+"，不收货、不评审、不扣轮数",{type:"发回",ref:devFault.n});
    if (!accepted) return event(3,"开发会话异常",devFault,{text:devFault.error || devFault.text});
  }
  const pending=s.todo.length>0, rotate=settled && settled.n>(s.window?.n || 0) && (newContext(settled) || (settled.context || 0)>=t.config.newSessionAtContext);
  if (pending && (!s.windowLive || rotate) && !s.side("释放")?.value?.released) return attempt(3,"开窗口",{key:"",file:rotate && s.windowLive ? "新会话" : undefined});
  if (s.undelivered.some(r=>!r.notice) && s.windowLive) return say(2,"等窗口送达待办");
  const receipt=rows.findLast(r=>r.type==="收货" && r.n>s.lastReceipt && r.kind);
  const receive=action("收货",Math.max(receipt?.n || 0,s.lastReceipt)), args=byRef(receipt?.ref);
  if (receive || receipt) return attempt(5,"收货",{key:"",note:args?.note || settled?.text,images:args?.images},receipt);
  if (settled?.ending==="stop" && s.windowLive && (!s.done || pending)) {
    const hadTurn=settled.ref===s.window?.n && s.sent.some(d=>d.n<settled.n && d.sent?.some(n=>s.todo.some(r=>r.n===n)));
    if (hadTurn || settled.n>s.lastReceipt && maybe(()=>candidate(l).changed)) return event(5,"停下没交付",settled);
  }
  if (!s.delivery || pending) return;
  if (!s.b) return event(6,"输入读不到",l.last("提交")!,{step:"复测",text:"无法读取本次复测与评审的输入"});
  if (!accepted) {
    if (test?.kind==="产品") return product(test,"复测");
    if (!test?.check || !["通过","没验证"].includes(test.check.result)) return attempt(6,"复测",{},testEnd);
    if (review?.blocker) return blockerOf(s) ? event(7,"评审阻断",review,{step:"评审",text:review.blocker}) : attempt(7,"评审",{},reviewEnd);
    if (review?.check?.result==="必修") return product(review,"评审");
    if (!review?.check || review.check.result!=="通过") return attempt(7,"评审",{},reviewEnd);
    if (!verified) return t.after.length ? event(8,"未验证",test,{step:"复测"}) : undefined;
  }
  if (verified && !rows.some(r=>r.type==="完成" && r.sha===sha && r.key===key)) return say(8,"复测与评审通过",{type:"完成",sha,key,boundTree:s.b.tree});
  return finish();
}
export function tick(target?:string,root=tasksRoot(),now=Date.now(),env=process.env) {
  const decisions:unknown[]=[], errors:unknown[]=[];
  for (const dir of (target ? [target] : allTasks(root)).filter(hasLedger)) try {
    const followUp=locked(dir,l=>{
      if (!l.task.config.lead) {publish(l,now);return false;}
      let advance=false;
      const latest=l.delivery?.commit, live=ownerProbe();
      for (const j of pendingStarts(l).filter(r=>r.step!=="组长")) {
        const obsolete=supersededCheck(j,latest);
        if (!obsolete && live(j.owner)) continue;
        const opened=j.step==="开窗口" && l.rows.some(r=>r.type==="窗口" && r.status==="开" && r.ref===j.n);
        const windowMerge=j.step==="合入" && j.intent;
        if (!opened && !windowMerge) {
          if (obsolete) cancelCheck(l,j);
          else for (const e of l.rows.filter(r=>r.type==="子进程" && r.ref===j.n)) signalProcess(e.owner,e.status!=="窗口");
        }
        const fallback=opened ? {result:"成功"} : {result:"失败",kind:"重试" as const,text:"工具进程已退出，未留下结论"};
        const outcome=obsolete ?? (windowMerge ? recoverWindowMerge(l,j) : fallback);
        l.add({type:j.step!,step:j.step,sha:j.sha,key:j.key,target:j.target,repair:j.repair,ref:j.n,intent:j.intent,recheck:j.recheck,...outcome},now);
      }
      recoverLead(l,now,live);
      const prepared=state(l,true,undefined,live), decision=decide(l,prepared); if (decision) {
        const {job,...row}=decision;
        const reply={executionId:l.task.executionId,rule:circle[row.rule!],action:row.text}; decisions.push(reply);
        if (job) {
          const log=openSync(join(dir,"worker.log"),"a");
          try {
            const id=(l.rows.at(-1)?.n || 0)+1, p=spawn(process.execPath,[entrypoint,"_worker",dir,String(id),job.step],{
              env:{...env,LOOP_ROLE:undefined,LOOP_TASK_DIR:undefined},detached:true,stdio:["ignore",log,log]
            });
            p.on("error",console.error); p.unref(); l.add({...row,...job,owner:p.pid ? identity(p.pid) : undefined},now);
          } finally {closeSync(log);}
        } else if (row.type!=="调度" || l.last("调度")?.text!==row.text || l.last("调度")?.owner) {
          l.add(row,now); advance=["完成","没部署","事件","发回","发回作废","复核通知"].includes(row.type) || row.type.endsWith("意图");
        }
      }
      {
        // 组长道与程序道分别排队。
        const s=state(l,true,prepared), stall=advance ? undefined : stalled(l,now,s);
        if (!leadWatchdog(l,now,s,stall)) {
          if (stall==="停滞") l.add({type:"事件",event:"停滞",sha:s.sha,text:"没有工具、窗口活动或待送达事项"},now);
          const events=leadDue(l,now,s);
          if (events.length) {
            const log=openSync(join(dir,"worker.log"),"a");
            try {
              const id=(l.rows.at(-1)?.n || 0)+1, p=spawn(process.execPath,[entrypoint,"_worker",dir,String(id),"组长"],{
                env:{...env,LOOP_ROLE:undefined,LOOP_TASK_DIR:undefined},detached:true,stdio:["ignore",log,log]
              });
              p.on("error",console.error);p.unref();
              l.add({type:"调度",step:"组长",events,owner:p.pid ? identity(p.pid) : undefined},now);
            } finally {closeSync(log);}
          }
        }
      }
      const s=state(l,true,prepared);
      if (l.task.after.length && (l.open.batch?.length || 0)>1 && s.done && !s.complete) signalProcess(s.window?.owner);
      publish(l,now,s);
      return advance;
    },0);
    if (followUp) wake(dir,env);
  } catch(e) {if(!(e instanceof BusyError)) errors.push({dir,error:errorText(e)});}
  return {decisions,errors};
}
