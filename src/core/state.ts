import { join } from "node:path";
import { alive } from "../infra/exec.ts";
import { acceptanceOf, binding, evidence, mergedOf } from "./inputs.ts";
import { maybe } from "../infra/files.ts";
import { Ledger, hasLedger, type Entry, type Step } from "./store.ts";
export const resets = ["答复","续跑","加轮","接受未验证"];
export const closesWaiting=(r:Entry,e:Entry)=>{
  if (e.n<=r.n || e.type==="加轮" && e.by==="组长") return false;
  if (resets.includes(e.type)) return true;
  if (r.type==="等本人" && r.by) return e.type==="停";
  return (r.wait==="需求疑问" || r.type==="疑问") && e.type==="窗口原话"
    || r.type==="疑问" && e.type==="组长发话" && e.closes===r.n;
};
export const waiting=(rows:Entry[],eligible:(r:Entry)=>unknown=r=>r.wait)=>rows.findLast(r=>eligible(r) && !rows.some(e=>closesWaiting(r,e)));
const lastSettled=(rows:Entry[])=>rows.findLast(r=>r.type==="窗口" && r.status==="闲");
export const windowSuspended=(rows:Entry[],settled=lastSettled(rows))=>settled?.aborted && !rows.some(r=>
  r.n>settled.n && ["答复","窗口原话","续跑"].includes(r.type));
export const success = (r:Entry) =>
  (r.type==="准备好" || r.type==="提交" || r.result==="成功" || ["通过","必修","没验证"].includes(r.check?.result || "")) && !r.kind && !r.blocker;
export const pendingStarts=(l:Ledger)=>l.rows.filter(r=>r.type==="开始" && !l.rows.some(e=>e.ref===r.n && [r.step,"准备好","提交","部署已回退"].includes(e.type)));
function queuedIn({rows}:Ledger,lead:boolean,live:typeof alive) {
  const schedule=rows.findLast(r=>r.type==="调度" && r.owner && (r.step==="组长")===lead);
  return schedule && !rows.some(r=>r.type==="开始" && r.source===schedule.n
    || r.type===schedule.step && r.intent && r.ref===schedule.n) && live(schedule.owner) ? schedule : undefined;
}
// 只看程序道时不探测开发窗口或组长，也不计算检查绑定。
export function programWork(l:Ledger,pending=pendingStarts(l),live=alive) {
  const starts=pending.filter(r=>r.step!=="组长");
  return {starts,running:starts.find(r=>r.step!=="收货" && (r.step==="合入" && r.intent || live(r.owner))),queued:queuedIn(l,false,live)};
}
export function leadWork(l:Ledger,pending=pendingStarts(l),live=alive) {
  return {leadRunning:pending.find(r=>r.step==="组长" && live(r.owner)),leadQueued:queuedIn(l,true,live)};
}
export const online=(step?:Step)=>step==="部署" || step==="退回";
export const pendingDeploy=({rows}:Ledger)=>rows.findLast(r=>r.type==="部署开始" && !rows.some(e=>
  e.type==="部署已回退" && e.repair===r.ref || e.type==="部署" && e.ref===r.ref && /^(已部署|部署失败，已回退)/.test(e.check?.result || "")));
export const projectedStop = (l:Ledger):Entry|undefined => {
  const stop=l.last("停");
  if (stop && (stop.result==="已放弃" || !l.rows.some(r=>r.n>stop.n && (r.type==="续跑" || r.resumeStop===stop.n)))) return stop;
  return l.open.deps?.flatMap(id=>{ const dir=join(l.dir,"..",id); return hasLedger(dir) ? [projectedStop(new Ledger(dir))] : []; }).find(Boolean);
};
export const windowCommands=[
  ["合入",["合入"],"合入本地 dev"],
  ["部署",["部署","合入、部署","合入并部署","合入部署","合入和部署"],"未合入先合入，再部署最后收货版本"],
  ["推送",["推送","合入、推送","合入并推送"],"未合入先合入，再推送到 origin/dev"]
] as const;
export const windowStep=(text?:string)=>windowCommands.find(([,words])=>words.some(word=>word===text?.trim()))?.[0];
export const windowReply=(r:Entry)=>r.type==="窗口原话" && !r.aborted && !windowStep(r.text);
export const questionOf=(rows:Entry[],since=0)=>rows.findLast(r=>r.type==="疑问" && r.n>since && !rows.some(e=>e.n>r.n &&
  (e.type==="答复" || windowReply(e) || e.type==="组长发话" && e.closes===r.n)));
export const noticeType=(r:Entry)=>r.type==="合入" ? "合入送达" : "收尾送达";
const siblings=(l:Ledger,ids:string[])=>ids.map(id=>maybe(()=>new Ledger(join(l.dir,"..",id))));
export const batchPresent=(l:Ledger)=>siblings(l,l.open.batch || []).every(Boolean);
export function batchReady(l:Ledger) {
  const before=(l.open.batch || []).slice(0,l.open.batch?.indexOf(l.task.executionId) ?? 0);
  const peers=siblings(l,before).flatMap(p=>p ? [state(p)] : []);
  // 已完成的手动收尾窗口仍可接收原话，但不占开发名额。
  return peers.filter(p=>p.done ? !p.complete && p.t.after.length>0 && p.windowLive : p.windowLive || !p.stop).length<(l.open.limit || 1)
    && siblings(l,l.open.deps || []).every(p=>p && mergedOf(p));
}
// 仅同一次锁内、未登记新交付时可复用已读取的绑定；worker 认领始终重读。
export function state(l:Ledger, evaluate=true, snapshot?:{b:ReturnType<typeof binding>|undefined;live?:typeof alive}, live=snapshot?.live ?? alive) {
  const {rows,task:t,delivery}=l, commit=delivery?.commit, merged=mergedOf(l);
  const b=!merged && evaluate && commit ? snapshot ? snapshot.b : maybe(()=>binding(l,commit)) : undefined;
  const proofs=b ? evidence(rows,b.sha,b.key,b.tree) : undefined, key=merged?.key || b?.key || "", sha=commit || t.baseCommit;
  const last=l.last("提交")?.n || 0;
  const replaced=commit && rows.findLast(r=>["复测","评审"].includes(r.type) && r.result==="作废" && r.text===`新交付 ${commit} 到达`);
  const complete=rows.findLast(r=>r.type==="完成" && r.n>last && (!r.sha || r.sha===sha));
  const stop=projectedStop(l), ready=!!l.last("准备好"), window=rows.findLast(r=>r.type==="窗口" && r.status==="开"), windowEvent=l.last("窗口");
  const windowLive=windowEvent?.status!=="断" && live(window?.owner), busy=windowLive && windowEvent?.status==="忙";
  const settled=lastSettled(rows), suspended=windowSuspended(rows,settled);
  const accepted=acceptanceOf(rows,commit), receipt=rows.findLast(r=>r.type==="收货" && r.sha===commit && r.result==="成功" && r.value?.reused);
  const lastReceipt=Math.max(last,receipt?.n || 0);
  const question=t.config.lead ? questionOf(rows,merged?.n) : waiting(rows,r=>r.type==="疑问" && r.n>(merged?.n || 0));
  const questionReady=question && !busy && !suspended && question.n>lastReceipt;
  const side=(step:string)=>step==="合入" ? merged : rows.findLast(r=>r.type===step && r.sha===sha && success(r)
    && (merged || r.key===key || step==="释放"));
  const finishFrom=complete || merged, released=side("释放")?.value?.released===true;
  const intents=rows.filter(r=>finishFrom && r.n>finishFrom.n && r.sha===sha && ["合入意图","部署意图","推送意图"].includes(r.type));
  const results=rows.filter(r=>r.sha===sha && (r.type==="没部署" || windowCommands.some(([step])=>r.type===step)
    && (r.intent || complete && r.n>complete.n && t.after.includes(r.type))));
  const finishIntent=intents.find(r=>!side(r.step!) && !t.after.includes(merged ? r.step! : "合入") && !results.some(e=>e.intent===r.n && e.type==="没部署"));
  const finishStep=finishIntent ? merged ? finishIntent.step : "合入" : t.after.find(step=>!side(step));
  const failedFinish=(step:string,intent?:number)=>{
    const r=rows.findLast(r=>r.type===step && !r.repair && r.sha===sha && r.intent===intent);
    return r && (r.kind || r.result==="失败") ? r : undefined;
  };
  const finishFailure=finishStep ? failedFinish(finishStep,finishIntent?.n) : undefined;
  const waitRow=waiting(rows,r=>{
    // 释放不结束已授权的窗口收尾；只有这次未完成尝试的上报仍可续办。
    if (t.config.lead && released && r.type==="等本人" && r.by) return finishFailure?.intent && r.retryOf===finishFailure.n;
    if (r.type==="疑问") return !t.config.lead && questionReady && r===question;
    if (r.type==="等本人" && !r.by && r.wait==="需求疑问" && !r.step && r.ref!==undefined) return !t.config.lead && questionReady && r.ref===question.n;
    return r.wait && (r.type==="等本人" && r.by || !merged || r.n>merged.n && r.type!=="发回" && (!r.step || ["部署","推送","释放","退回"].includes(r.step)));
  });
  const wait=waitRow?.type==="疑问" ? {...waitRow,wait:"需求疑问" as const} : waitRow;
  const deliveries=rows.filter(r=>r.type==="送达"), sent=deliveries.filter(r=>r.ref===window?.n), sentIds=new Set(sent.flatMap(r=>r.sent || []));
  const voided=new Set(rows.filter(r=>r.type==="发回作废").map(r=>r.ref));
  // 已完成检查后的答复，原窗口正常处理完就不要求再交付；合入或释放后仅送原话，不开开发轮。
  const asNotice=(r:Entry)=>r.notice || t.config.lead && (merged || released) && r.type==="答复";
  const receiptDue=(r:Entry)=>r.n>lastReceipt && !(r.type==="答复" && t.config.lead && (complete && r.n>complete.n ||
    r.resumeWait && rows.some(e=>e.n===r.resumeWait && e.sha===sha && e.retryOf)));
  const speechHandled=(r:Entry)=>{
    if (receiptDue(r)) return false;
    // 组长发话后若保留原提交，只认窗口正常停下后的复用收货；新交付仍可在开发轮中登记。
    const before=r.type==="组长发话" && r.n>last ? lastReceipt : Infinity;
    return deliveries.some(d=>d.sent?.includes(r.n) && rows.some(e=>
      e.n>d.n && e.n<before && e.type==="窗口" && e.ref===d.ref && e.status==="闲" && e.ending==="stop"));
  };
  const todo=rows.filter(r=>r.todo && !asNotice(r) && !voided.has(r.n) && (!merged || r.type==="答复" && r.n>merged.n) && r.n>(accepted?.n || 0)
    && (r.type==="答复" || r.type==="组长发话" ? !speechHandled(r) : r.n>last));
  const deliveredIds=new Set(deliveries.flatMap(r=>r.sent || []));
  const undelivered=[...todo.filter(r=>!sentIds.has(r.n)),...rows.filter(r=>asNotice(r) && r.todo && !deliveredIds.has(r.n))
    .map(r=>r.notice ? r : {...r,notice:true})].sort((a,b)=>a.n-b.n);
  const pending=pendingStarts(l), {starts,running,queued}=programWork(l,pending,live);
  const {leadRunning,leadQueued}=leadWork(l,pending,live);
  const notified=new Set(rows.filter(r=>r.type==="合入送达" || r.type==="收尾送达").map(r=>r.ref));
  const notices=results.filter(r=>!notified.has(r.n));
  const returned=(step:Step)=>rows.filter(r=>r.type==="发回" && r.step===step && r.count===1 && !voided.has(r.n));
  const levels={复测:t.limits.测试,评审:t.limits.开发评审,部署:t.limits.部署},
    allowance=(step:keyof typeof levels)=>levels[step].maxRepairs+rows.filter(r=>
      r.level===step && (r.type==="加轮" || r.type==="答复" && r.stopGuard)).reduce((n,r)=>n+(r.count || 0),0);
  const done=Boolean(merged || proofs?.verified
    || !t.after.length && proofs?.test?.check?.result==="没验证" && proofs.review?.check?.result==="通过" && !proofs.review.blocker)
    && t.after.every(step=>side(step)) && (!t.after.length || !!side("释放"));
  return {t,rows,delivery,sha,key,b,live,proofs,merged,ready,wait,question,stop,window,windowEvent,windowLive,busy,settled,suspended,lastReceipt,replaced,
    todo,undelivered,sent,starts,running,queued,leadRunning,leadQueued,side,returned,allowance,done,last,complete,released,finishFrom,intents,results,notices,
    finishIntent,failedFinish,finishFailure};
}
export type CardState = ReturnType<typeof state>;
