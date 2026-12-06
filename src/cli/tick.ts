import { execFileSync, spawn } from "node:child_process";
import { openSync, closeSync } from "node:fs";
import { join } from "node:path";
import { alive, identity, signalProcess, type Identity } from "../infra/exec.ts";
import { BusyError, errorText, maybe } from "../infra/files.ts";
import { entrypoint, tasksRoot, wake } from "../infra/paths.ts";
import { Ledger, allTasks, hasLedger, locked, type Entry, type Job, type Step } from "../core/store.ts";
import { state, success, returnedMessage, resets, batchReady, batchPresent, pendingDeploy, waiting, windowSuspended, windowStep } from "../core/state.ts";
import { candidate } from "../core/receive.ts";
import { supersededCheck } from "../core/checks.ts";
import { publish } from "../core/view.ts";
import { newContext } from "../hosts/launch.ts";
import { recoverWindowMerge } from "../steps/merge.ts";
import { leadDue, leadWatchdog, recoverLead, stalled } from "../core/lead.ts";
const circle="⓪①②③④⑤⑥⑦⑧";
export function decide(l:Ledger,now=Date.now()) {
  const s=state(l), {rows,t,ready,wait,stop,settled,sha,key,proofs,complete,finishFrom,merged}=s;
  type Decision=Omit<Entry,"n"|"at"> & {job?:Partial<Job> & {step:Step}};
  const say=(rule:number,text:string,data:Partial<Decision>={}):Decision=>({type:"调度",rule,text,...data});
  const tool=(rule:number,step:Step,options:Partial<Job>={})=>say(rule,"启动"+step,{step,job:{step,sha,key,auto:true,...options}});
  const hold=(rule:number,why:Entry["wait"],text:string,fields:Partial<Decision>={})=>say(rule,text,{type:"等本人",wait:why,...fields});
  const effect=pendingDeploy(l);
  if (effect && !s.running && !s.queued) {
    const failed=rows.findLast(r=>r.type==="部署" && r.kind==="环境" && (r.ref===effect.ref || r.repair===effect.ref));
    if (!failed || rows.some(r=>r.n>failed.n && (r.type==="续跑" || r.type==="答复"))) return tool(8,"部署",{sha:effect.sha,key:"",repair:effect.ref});
    if (!wait) return hold(8,"环境修不好",failed.text || "部署结果不明确，自动回退失败",{step:"部署"});
  }
  if (!batchPresent(l)) return;
  if (stop) return stop===l.last("停") && stop.result==="已放弃" && !rows.some(r=>r.type==="放弃" && success(r)) && !s.running && !s.queued
    ? tool(2,"放弃") : undefined;
  if (wait) return wait.type==="疑问" ? hold(1,"需求疑问",wait.text!,{ref:wait.n}) : say(1,"等待："+wait.wait);
  const closed=s.windowEvent?.status==="断", reopenNotice=s.notices.some(r=>r.intent) && !closed && !s.side("释放")?.value?.released;
  if (finishFrom && (merged || !finishFrom.key || finishFrom.key===key) && ready && s.delivery && !s.todo.length && !s.running && !s.queued && !s.suspended) {
    const {intents}=s;
    for (const intent of intents) {
      const goal=intent.step!; if (s.side(goal)) continue;
      const step=merged ? goal : "合入";
      if (t.after.includes(step) || s.results.some(r=>r.intent===intent.n && (r.type===step || r.type==="没部署"))) continue;
      const cfg=t.config.deploy;
      if (step==="部署" && (!cfg?.cmd || !cfg.check || !cfg.rollback)) return say(8,"没部署：这个项目没有登记部署脚本",{
        type:"没部署",sha,key,intent:intent.n
      });
      return tool(8,step,{intent:intent.n,key:merged ? key : intent.key || ""});
    }
    // 这句话可能解开疑问或 Esc 中止，但不能追认为放行意图。
    for (const [i,quote] of rows.entries()) if (quote.n>finishFrom.n && quote.type==="窗口原话") {
      const step=windowStep(quote.text);
      if (!step || t.after.includes(step) || s.side(step) || intents.some(r=>r.text?.trim()===quote.text?.trim())) continue;
      const before=rows.slice(0,i);
      if (!waiting(before) && !windowSuspended(before)) return say(8,quote.text!,{type:step+"意图",step,ref:quote.n,sha,key:merged ? key : finishFrom.key || ""});
    }
    if (!t.after.length && merged && intents.length && intents.every(r=>s.side(r.step!)) && !s.side("释放")
        && !alive(s.window?.owner)) return tool(8,"释放");
  }
  if (s.running || s.queued || s.busy || s.suspended) return say(2,s.suspended ? "本人中止，等本人说话" : s.busy ? "窗口忙" : "已有工具在跑");
  if ((!ready || !s.windowLive && s.todo.length) && !batchReady(l)) return say(0,"等待同批前置卡或窗口名额");
  const cutoff=rows.findLast(r=>resets.includes(r.type))?.n || 0;
  const retries=rows.filter(r=>r.retry && (r.type==="开始" || r.type==="发回")).length, cfg=t.config;
  const lastEnd=(step:Step,hash=key,target?:string)=>rows.findLast(r=>
    r.type===step && !r.repair && r.n>cutoff && (!hash || r.key===hash) && (target===undefined || r.target===target));
  const tri=(cause:Entry)=>rows.findLast(r=>r.type==="分诊" && Number(r.target)===cause.n && !r.kind);
  const retry=(rule:number,step:Step,fail:Entry,attempts:number,again:()=>Decision):Decision=>{
    if (attempts>=cfg.retry.times || retries>=cfg.cardRetryBudget) return hold(rule,"环境修不好",
      `${fail.text || step+"失败"}\n已自动重试 ${attempts} 次，本卡累计 ${retries} 次。`,{step});
    if (now<Date.parse(fail.at)+cfg.retry.delaysMin[attempts]*60000) return say(rule,"按退避等候重试："+step,{step});
    return again();
  };
  const attempt=(rule:number,step:Step,extra:Partial<Job>={},failure=lastEnd(step,extra.key ?? key,extra.target)):Decision=>{
    if (!failure?.kind) return tool(rule,step,extra);
    if (failure.kind==="环境" || merged && !["重试","超时"].includes(failure.kind))
      return hold(rule,"环境修不好",failure.text || step+"失败",{step});
    const how=merged ? undefined : tri(failure)?.result;
    if (failure.kind==="未知" && !how) return attempt(rule,"分诊",{target:String(failure.n),key:""});
    if (how==="等本人") return hold(rule,"需求疑问",failure.text || "分诊不能确认原因",{step});
    if (how==="发回") return say(rule,failure.text || "请修复",{type:"发回",step,todo:failure.text || "请修复后交付",ref:failure.n});
    if (failure.kind==="超时" && retries<cfg.cardRetryBudget) return tool(rule,step,{...extra,retry:true});
    const n=rows.filter(r=>r.type==="开始" && r.retry && r.step===step && r.n>cutoff && r.key===(extra.key ?? key)
      && (!extra.target || r.target===extra.target)).length;
    return retry(rule,step,failure,n,()=>tool(rule,step,{...extra,retry:true}));
  };
  const returned=(r:Entry)=>rows.some(e=>e.type==="发回" && e.ref===r.n);
  const finish=()=>{
    for (const step of [...t.after,...(t.after.length ? ["释放"] : [])] as Step[]) {
      if (s.side(step)) continue;
      const failure=lastEnd(step);
      if (!merged && failure?.kind==="冲突") {
        if (returned(failure)) return;
        if (rows.filter(r=>r.type==="发回" && r.step==="合入" && r.n>cutoff).length>=cfg.retry.times) return hold(8,"开发推不动",failure.text || "反复合入冲突",{step});
        return say(8,"合入冲突发回，不扣轮数",{type:"发回",step,ref:failure.n,todo:failure.text+"\n将 dev 合入任务分支，解决冲突后重新交付。"});
      }
      return attempt(8,step);
    }
  };
  // 合入成功终止此收货的开发检查链；只补收尾，不因旧待办或断线重开。
  if (merged) return finish();
  if (!ready) return attempt(0,"准备",{key:""});
  const devFault=settled && settled.ending!=="stop" && !settled.aborted && settled.n>cutoff && settled.n>=(s.window?.n || 0);
  const pending=s.todo.length>0, workPending=s.todo.some(r=>r.step!=="开窗口");
  const rotate=(settled?.n || 0)>(s.window?.n || 0) && (newContext(settled) || (settled?.context || 0)>=cfg.newSessionAtContext);
  if ((pending || devFault && !(complete && closed) || !s.windowLive && (s.windowEvent?.status==="忙" || reopenNotice))
      && !s.side("释放")?.value?.released && (!s.windowLive || rotate))
    return attempt(3,"开窗口",{key:"",file:rotate && s.windowLive ? "新会话" : undefined});
  if (devFault && !returned(settled)) {
    if (settled.ending!=="error") return say(3,"非 stop："+settled.ending+"，不收货、不评审、不扣轮数",{type:"发回",ref:settled.n,todo:undefined});
    const base=rows.findLast(r=>r.status==="闲" && r.ending==="stop")?.n || 0;
    const n=rows.filter(r=>r.retry && r.step==="开窗口" && r.type==="发回" && r.n>Math.max(cutoff,base)).length;
    const raw=settled.error || settled.text || "无详情";
    return retry(3,"开窗口",{...settled,text:raw},n,()=>say(3,"开发出错，退避后继续",{
      type:"发回",ref:settled.n,step:"开窗口",retry:true,todo:"继续。上次出错："+raw
    }));
  }
  if (s.undelivered.length && s.windowLive) return say(2,"等窗口送达待办");
  const attemptRow=rows.findLast(r=>r.type==="收货" && r.n>s.last);
  if (attemptRow?.kind==="重试" && (!settled || settled.ending==="stop")) return attempt(5,"收货",{key:"",...receiptArgs(rows,attemptRow)},attemptRow);
  if (settled?.ending==="stop" && s.windowLive && (pending || settled.n>s.last) && (!s.done || pending)) {
    const c=maybe(()=>candidate(l));
    const noted=c && rows.findLast(r=>r.type==="提醒" && r.key===c.key), sent=s.sent.at(-1);
    const hadTurn=sent && sent.n<settled.n && (settled.ref===s.window?.n), actionable=!!c?.changed && (settled.n>s.last || hadTurn);
    if (actionable && !noted) return say(4,"提醒一次",{type:"提醒",key:c.key,todo:"做完了就调交付；没做完就接着做；要本人拍板就调 loop 提问。"});
    if (actionable && noted || workPending && hadTurn) {
      const d=tri(settled); if (!d) return attempt(5,"分诊",{target:String(settled.n),key:""});
      if (d.result==="收货" && c && (c.changed || proofs?.review?.blocker && s.todo.every(r=>r.type==="答复"))) return attempt(5,"收货",{key:"",note:settled.text});
      if (d.result==="重跑") return rows.some(r=>r.type==="发回" && r.step==="分诊" && r.n>s.last && r.key===c?.key)
        ? hold(5,"开发推不动",settled.text || "继续后仍无进展") : say(5,"分诊建议继续",{type:"发回",key:c?.key,step:"分诊",ref:settled.n,todo:"继续完成现有待办；做完交付，有疑问先提问。"});
      return hold(5,"需求疑问",d.text || "尚不能确认已经做完，需本人说明");
    }
  }
  if (!proofs?.accepted && (devFault || settled && !["stop","aborted"].includes(settled.ending || "") && settled.n>=(s.window?.n || 0))) return;
  if (!s.delivery || workPending) return;
  if (!s.b) return hold(6,"环境修不好","无法读取本次复测与评审的输入",{step:"复测"});
  const {test,review,verified,accepted}=proofs!, product=(r:Entry,step:"复测"|"评审")=>{
    if (returned(r)) return;
    const items=r.value?.items || [], raw=r.text || (items.length ? "评审必修：\n"+items.join("\n") : "按检查原文修复后交付");
    return say(8,raw,{type:"发回",ref:r.n,step,count:1,value:{items},todo:raw,
      ...(s.returned(step).length+1>=s.allowance(step) && {wait:"轮数用完",level:step,text:returnedMessage(s,step,raw)})});
  };
  if (!accepted) {
    if (test?.kind==="产品") return product(test,"复测");
    if (!test?.check || !["通过","没验证"].includes(test.check.result)) return attempt(6,"复测");
    if (review?.blocker) return rows.some(r=>r.n>review.n && (r.type==="答复" || r.type==="窗口原话"))
      ? attempt(7,"评审") : hold(8,"需求疑问",review.blocker,{ref:review.n,step:"评审"});
    if (review?.check?.result==="必修") return product(review,"评审");
    if (!review?.check || review.check.result!=="通过") return attempt(7,"评审");
    if (!verified) return t.after.length ? hold(8,"需求疑问","复测未验证，不能自动收尾；须有真实复测通过或本人接受未验证") : undefined;
  }
  if (verified && !rows.some(r=>r.type==="完成" && r.sha===sha && r.key===key)) return say(8,"复测与评审通过",{type:"完成",sha,key,boundTree:s.b.tree});
  return finish();
}
function receiptArgs(rows:Entry[],result:Entry) {const s=rows.find(r=>r.n===result.ref);return {note:s?.note,images:s?.images};}
function pauseCheck(owner:Identity|undefined,signal:"SIGSTOP"|"SIGCONT") {
  if (!owner || owner.pid<2 || owner.pid===process.pid || !alive(owner)) return false;
  try {return process.kill(owner.pid,signal);} catch(e) {
    if ((e as NodeJS.ErrnoException).code!=="ESRCH") throw e;
    return false;
  }
}
function frozenChildren(owner:Identity) {
  const deadline=performance.now()+1000;
  for (;;) {
    const table=execFileSync("ps",["-Ao","pid=,ppid=,pgid=,stat=,lstart="],{encoding:"utf8",timeout:1000}).split("\n").flatMap(line=>{
      const m=/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
      return m ? [{pid:Number(m[1]),parent:Number(m[2]),group:Number(m[3]),status:m[4],startedAt:m[5].trim()}] : [];
    });
    const worker=table.find(p=>p.pid===owner.pid && p.startedAt===owner.startedAt);
    if (worker?.status.startsWith("T")) return table.filter(p=>p.parent===worker.pid);
    if (worker?.status.startsWith("Z") || !worker && !alive(owner)) return [];
    if (performance.now()>=deadline) throw new Error(`无法确认旧检查进程已暂停：${owner.pid}`);
  }
}
function cancelCheck(owner:Identity|undefined,children:Entry[]) {
  const targets=new Map(children.flatMap(r=>r.owner ? [[r.owner.pid,{owner:r.owner,group:r.status!=="窗口"}] as const] : []));
  // 持有登记锁时，先停住 worker，避免枚举之后还启动子进程，或先杀 worker 失去父子关系。
  const paused=pauseCheck(owner,"SIGSTOP");
  try {
    if (paused) for (const child of frozenChildren(owner!))
      targets.set(child.pid,{owner:child,group:child.group===child.pid}); // 只向有明确归属的独立组发组信号。
    for (const target of targets.values()) signalProcess(target.owner,target.group);
    signalProcess(owner);
  } catch(e) {
    if (paused) pauseCheck(owner,"SIGCONT"); // 回收未完成，不写作废，下一次 tick 可继续。
    throw e;
  }
}
export function tick(target?:string,root=tasksRoot(),now=Date.now(),env=process.env) {
  const decisions:unknown[]=[], errors:unknown[]=[];
  for (const dir of (target ? [target] : allTasks(root)).filter(hasLedger)) try {
    const followUp=locked(dir,l=>{
      let advance=false;
      const latest=l.delivery?.commit;
      for (const j of state(l,false).starts) {
        const obsolete=supersededCheck(j,latest);
        if (!obsolete && alive(j.owner)) continue;
        const opened=j.step==="开窗口" && l.rows.some(r=>r.type==="窗口" && r.status==="开" && r.ref===j.n);
        const windowMerge=j.step==="合入" && j.intent;
        if (!opened && !windowMerge) {
          const children=l.rows.filter(r=>r.type==="子进程" && r.ref===j.n);
          if (obsolete) cancelCheck(j.owner,children);
          else for (const e of children) signalProcess(e.owner,e.status!=="窗口");
        }
        const fallback=opened ? {result:"成功"} : {result:"失败",kind:"重试" as const,text:"工具进程已退出，未留下结论"};
        const outcome=obsolete ?? (windowMerge ? recoverWindowMerge(l,j) : fallback);
        l.add({type:j.step!,step:j.step,sha:j.sha,key:j.key,target:j.target,repair:j.repair,ref:j.n,intent:j.intent,...outcome},now);
      }
      const decision=decide(l,now); if (decision) {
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
          l.add(row,now); advance=row.type==="完成" || row.type.endsWith("意图") || row.type==="没部署";
        }
      }
      if (l.task.config.lead) {
        // ④⑤ 独立于程序道；丙卡只需让 decide 写事件并读取已受理的动作。
        recoverLead(l,now);
        const s=state(l), stall=stalled(l,now,s);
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
      if (l.task.after.length && (l.open.batch?.length || 0)>1) {
        const s=state(l); if (s.done && !s.complete) signalProcess(s.window?.owner);
      }
      publish(l,now);
      return advance;
    },0);
    if (followUp) wake(dir,env);
  } catch(e) {if(!(e instanceof BusyError)) errors.push({dir,error:errorText(e)});}
  return {decisions,errors};
}
