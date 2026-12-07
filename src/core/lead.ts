import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { alive, childExec, identity, signalProcess, type ExecResult } from "../infra/exec.ts";
import { atomicWrite, digest, errorText, maybe, readText } from "../infra/files.ts";
import { APP_ROOT } from "../infra/paths.ts";
import { isObject, roundLevels, type LeadConfig, type RoundLevel } from "../infra/config.ts";
import { locked, type Entry, type Ledger, type LeadAction, type LeadQuote, type Outcome } from "./store.ts";
import { batchPresent, batchReady, pendingStarts, state, success, windowReply, type CardState } from "./state.ts";
import { inputPath, inputsByHash, saveInputs } from "./input-store.ts";
import { requireGate } from "./inputs.ts";
import { overflow, piReviewer } from "./review-call.ts";
import { testLogSummary } from "./test-summary.ts";
import { cancelCheck } from "./run.ts";
import { buildRecheckInput, rootReview } from "./recheck.ts";

export const leadTools = {
  lead_say:"发话", lead_rerun:"重跑", lead_cancel:"取消", lead_recheck:"复核", lead_receive:"收货",
  lead_add_round:"加轮", lead_reopen:"重开会话", lead_later:"稍后", lead_close:"结案", lead_escalate:"上报", lead_finish:"收尾"
} as const;
export const reruns = ["准备","复测","评审","收货","释放"] as const, cancels = ["复测","评审"] as const,
  finishes = ["合入","部署","推送"] as const, modes = ["窗口","新会话"] as const,
  waits = ["需求疑问","轮数用完","开发推不动","环境修不好"] as const,
  approaches = ["收敛中","换做法后加轮","复核后加轮","异议复核","上报"] as const;
const boundEvents = new Set(["工具失败","轮数用完","评审阻断","未验证"]);
const minute=60000, rowAt=(l:Ledger,n:number|undefined)=>l.rows.find(r=>r.n===n);
export const leadDecision=(r:Entry)=>!!r.action && (r.by==="组长" || r.type==="组长动作" || r.type==="组长发话");
const actionWake=(r:Entry)=>r.wake ?? r.ref; // 取消行的 ref 指向被作废的步骤，仍须结束该步骤。
const scene=(l:Ledger)=>l.delivery?.commit || l.task.baseCommit;
const stale=(l:Ledger,r:Entry)=>r.sha && l.delivery && (r.retryOf || boundEvents.has(r.event!)) && r.sha!==l.delivery.commit;

export function origins(l:Ledger,trigger:Entry|number):Entry[] {
  const seen=new Set<number>(), events:Entry[]=[], todo=[typeof trigger==="number" ? rowAt(l,trigger) : trigger];
  while (todo.length) {
    const r=todo.pop(); if (!r || seen.has(r.n)) continue; seen.add(r.n);
    if (r.type==="事件") events.push(r);
    if (leadDecision(r) && r.action==="稍后") for (const n of r.for || []) todo.push(rowAt(l,n));
  }
  return events.sort((a,b)=>a.n-b.n);
}
function pendingTriggers(l:Ledger) {
  const closed=new Set(l.rows.filter(leadDecision).flatMap(r=>r.for || []));
  return l.rows.filter(r=>!closed.has(r.n) && (r.type==="事件" && !stale(l,r) || leadDecision(r) && r.action==="稍后" &&
    origins(l,r).some(e=>!stale(l,e))));
}
export const openTriggers=(l:Ledger,now=Date.now())=>pendingTriggers(l).filter(r=>r.type==="事件" || r.until!<=now);
const conclusions=(rows:Entry[])=>rows.filter(r=>r.type==="组长");
function budgetFor(rows:Entry[],cfg:LeadConfig) {
  let awaiting=false, since=rows[0].n;
  for (const r of rows) {
    if (r.type==="等本人" && r.by==="看门狗") awaiting=true;
    else if (awaiting && ["答复","续跑"].includes(r.type)) {since=r.n;awaiting=false;}
  }
  const results=conclusions(rows).filter(r=>r.n>since), counted=results.filter(r=>!["调用失败","换会话"].includes(r.result!));
  const failures=results.slice(results.findLastIndex(r=>r.result!=="调用失败")+1);
  const durationMs=results.reduce((n,r)=>n+(r.value?.durationMs || 0),0), wakes=counted.length;
  return {since,wakes,durationMs,failures,limit:cfg.maxWakes,minutesLimit:cfg.maxMinutes,
    exhausted:wakes>=cfg.maxWakes || durationMs>=cfg.maxMinutes*minute,
    idle:counted.slice(-2).filter(r=>r.result==="空转" || r.result==="超时").length===2,
    retryAt:failures.length ? Date.parse(failures.at(-1)!.at)+cfg.retryDelaysMin[Math.min(failures.length-1,cfg.retryDelaysMin.length-1)]*minute : 0,
    giveUpAt:failures.length ? Date.parse(failures[0].at)+cfg.giveUpHours*60*minute : Infinity};
}
export const budget=(l:Ledger)=>l.task.config.lead && budgetFor(l.rows,l.task.config.lead);
const batchBlocked=(l:Ledger,s:CardState)=>!batchPresent(l) || (!s.ready || !s.windowLive && s.todo.length>0) && !batchReady(l);
const paused=(s:CardState)=>s.stop || s.suspended || s.wait;
// 收尾触发（包括稍后和答复）只能指回当前授权下原来失败的那次尝试。
const finishCause=(l:Ledger,s:CardState,triggers:(number|Entry)[])=>{
  const failed=s.finishFailure;
  return failed && (!s.released || failed.intent) && triggers.some(r=>origins(l,r).some(e=>e.retryOf===failed.n)) ? failed.n : undefined;
};
export function leadDue(l:Ledger,now=Date.now(),s=state(l)) {
  const b=budget(l);
  if (!b || paused(s) || s.leadRunning || s.leadQueued || batchBlocked(l,s) || b.exhausted || b.idle || now<b.retryAt || now>b.giveUpAt) return [];
  return openTriggers(l,now).filter(r=>!s.released || finishCause(l,s,[r])).map(r=>r.n);
}
export function stalled(l:Ledger,now=Date.now(),s=state(l)) {
  if (!s.t.config.lead || paused(s) || s.done || s.side("释放")?.value?.released || s.running || s.queued || s.leadRunning || s.leadQueued || s.busy ||
      s.undelivered.length || batchBlocked(l,s) || pendingTriggers(l).some(r=>r.action==="稍后" && r.until!>now)) return;
  const last=l.rows.findLast(r=>r.type==="事件" && r.event==="停滞");
  const progressed=(r:Entry)=>!["调度","事件","组长拒绝","组长"].includes(r.type) && r.step!=="组长" && !leadDecision(r);
  if (!last || l.rows.some(r=>r.n>last.n && progressed(r))) return "停滞";
  // 先处理仍开着的触发（包括到点的稍后），不能由上一个已关闭的停滞吞掉它们。
  if (!openTriggers(l,now).length) return "无进展";
}
export function leadWatchdog(l:Ledger,now:number,s:CardState,stall?:ReturnType<typeof stalled>,elapsed=0) {
  const b=budget(l);
  if (!b || paused(s) || batchBlocked(l,s)) return;
  const environment=now>b.giveUpAt;
  const text=environment ? "组长连续调用失败，已超过重试时限" : b.exhausted || b.durationMs+elapsed>=b.minutesLimit*minute ? "组长预算已用完"
    : b.idle ? "组长连续两次空转或超时" : stall==="无进展" ? "组长已处理停滞，账本仍无进展" : undefined;
  if (text) {
    const retryOf=finishCause(l,s,pendingTriggers(l));
    if (s.released && !retryOf) return;
    const attempt=retryOf ? s.finishFailure : undefined;
    return l.add({type:"等本人",wait:environment ? "环境修不好" : "开发推不动",text,by:"看门狗",retryOf,sha:attempt?.sha,step:attempt?.step},now);
  }
}

const isRound=(v:unknown):v is RoundLevel=>roundLevels.includes(v as RoundLevel);
const text=(v:unknown):v is string=>typeof v==="string" && !!v.trim();
const rowNumber=(v:any)=>Number.isSafeInteger(v) && v>0;
const list=(v:unknown,test:(v:any)=>boolean,min=0,max=Infinity)=>Array.isArray(v) && v.length>=min && v.length<=max && v.every(test);
const oneOf=(xs:readonly string[])=>(v:any)=>xs.includes(v);
const sortedIds=(ids:number[])=>[...new Set(ids)].sort((a,b)=>a-b);
const common={reason:text,for:(v:unknown)=>list(v,rowNumber,1)}, sha={sha:(v:unknown)=>typeof v==="string"};
const fields:Record<LeadAction,Record<string,(v:unknown)=>boolean>>={
  发话:{text,quotes:v=>v===undefined || list(v,q=>isObject(q) && ["任务单","答复"].includes(q.source) && rowNumber(q.ref) && text(q.text))},
  重跑:{...sha,step:oneOf(reruns)},取消:{...sha,step:oneOf(cancels)},收货:sha,
  复核:{...sha,review:rowNumber,items:v=>list(v,n=>n===0 || rowNumber(n),1),acceptance:v=>list(v,text),answers:v=>list(v,rowNumber),
    ranges:v=>list(v,r=>isObject(r) && ["任务单","验收"].includes(r.file) && rowNumber(r.from) && rowNumber(r.to) && r.from<=r.to),objection:v=>typeof v==="boolean"},
  加轮:{...sha,level:isRound,signal:oneOf(approaches)},重开会话:{mode:oneOf(modes)},稍后:{minutes:v=>rowNumber(v) && Number(v)<=120},结案:{},
  上报:{wait:oneOf(waits),question:text,options:v=>list(v,text,2,4),recommend:text,rows:v=>list(v,rowNumber,1),impact:text},收尾:{...sha,step:oneOf(finishes)}
};
const trimSpace=(s:string)=>s.trim().replace(/\s+/g," ");
function normalize(action:LeadAction,raw:unknown) {
  if (!isObject(raw) || !Object.hasOwn(fields,action)) throw new Error("未知组长动作或参数不是对象");
  const schema={...common,...fields[action]};
  if (Object.keys(raw).some(k=>!Object.hasOwn(schema,k))) throw new Error("动作含未登记参数");
  const out:Record<string,any>={};
  for (const [k,test] of Object.entries(schema)) {
    const v=raw[k]; if (!test(v)) throw new Error(`参数 ${k} 不合法`);
    if (k==="quotes") { if (v?.length) out[k]=v.map(({source,ref,text}:LeadQuote)=>({source,ref,text:trimSpace(text)})); }
    else if (k==="ranges") out[k]=v.map(({file,from,to}:any)=>({file,from,to}));
    else if (["for","items","answers","rows"].includes(k)) out[k]=sortedIds(v);
    else if (k==="acceptance") out[k]=[...new Set(v.map((s:string)=>s.trim()))].sort();
    else out[k]=typeof v==="string" ? v.trim() : k==="options" ? v.map((s:string)=>s.trim()) : v;
  }
  return out;
}

/** 返回命中的原文字节（首尾空白除外），不是组长填写的近似文字。 */
function wholeQuote(source:string,quote:string) {
  const spans:{start:number;end:number}[]=[];
  const lines=[...source.matchAll(/[^\r\n]+/g)], divider=/^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/;
  let table=false;
  for (const [i,line] of lines.entries()) {
    table=line[0].includes("|") && (table && /^\r?\n$/.test(source.slice(lines[i-1]!.index+lines[i-1]![0].length,line.index)) || divider.test(lines[i+1]?.[0] || ""));
    const pattern=table || /^\s*\||\|\s*$/.test(line[0]) ? /[^。！？!?；;|]+[。！？!?；;]*/g : /[^。！？!?；;]+[。！？!?；;]*/g;
    for (const part of line[0].matchAll(pattern)) if (part[0].trim()) {
      const start=line.index+part.index;
      spans.push({start,end:start+part[0].length});
    }
  }
  for (const [i,{start}] of spans.entries()) for (let j=i;j<spans.length;j++) {
    const raw=source.slice(start,spans[j].end).trim(), normalized=trimSpace(raw);
    if (normalized===quote) return raw;
    if (!quote.startsWith(normalized)) break;
  }
}
function checkedQuote(l:Ledger,q:LeadQuote):LeadQuote {
  if (q.source==="任务单" && q.ref===l.open.n && l.task.inputHashes) {
    const {promptHash,acceptanceHash}=l.task.inputHashes;
    for (const hash of [promptHash,acceptanceHash]) {
      const original=maybe(()=>inputsByHash(l.dir,hash)), match=original && wholeQuote(original,q.text);
      if (match) return {...q,text:match,hash};
    }
  }
  if (q.source==="答复") {
    const r=rowAt(l,q.ref), match=r?.type==="答复" && r.text && wholeQuote(r.text,q.text);
    if (match) return {...q,text:match,hash:digest(r.text!)};
  }
  throw new Error("引用必须是开工冻结任务单或已登记答复里的整句原文");
}
export const blockerOf=(s:CardState)=>{
  const r=s.proofs?.review;
  return r?.blocker && !s.rows.some(e=>e.n>r.n && (e.type==="答复" || windowReply(e) ||
    e.type==="评审" && e.sha===r.sha && e.key===r.key && e.value?.recheck?.of===r.n && e.value.recheck.removed?.includes(0))) ? r : undefined;
};
export function recheckReady(l:Ledger,action:Pick<Entry,"sha"|"params">,s=state(l)) {
  const r=s.proofs?.review, c=r?.check, p=action.params;
  if (!c || r.n!==p?.review || action.sha!==scene(l) || s.b?.key!==r.key) return false;
  return maybe(()=>recheckInput(l,r,p))!==undefined;
}
export function recheckInput(l:Ledger,review:Entry,p:Entry["params"]) {
  const c=review.check!, files=new Set<string>();
  if (p.acceptance.length || p.ranges.some((g:any)=>g.file==="验收")) files.add(c.acceptanceHash);
  if (p.ranges.some((g:any)=>g.file==="任务单")) files.add(c.promptHash);
  return buildRecheckInput({review,rows:l.rows,originals:new Map([...files].map(hash=>[hash,inputsByHash(l.dir,hash)]))},p);
}

const deployResult=(r:Entry)=>r.type==="部署" && !r.repair;
const deployAction=(r:Entry)=>leadDecision(r) && r.action==="收尾" && r.params?.step==="部署";
export function used(s:CardState,level:RoundLevel) {
  if (level!=="部署") return s.returned(level).length;
  let n=0; const failed=new Set<string|undefined>();
  for (const r of s.rows) {
    if (deployResult(r)) {if (r.kind || r.result==="失败") failed.add(r.sha); else failed.delete(r.sha);}
    if (deployAction(r) && failed.has(r.sha)) n++;
  }
  return n;
}
const extraUsed=(s:CardState,level:RoundLevel)=>s.rows.filter(r=>r.type==="加轮" && r.by==="组长" && r.level===level).length;
const failedDeployment=(s:CardState)=>{
  const r=s.rows.findLast(r=>deployResult(r) && r.sha===s.sha);
  return r && (r.kind || r.result==="失败") ? r : undefined;
};
export const exhausted=(s:CardState,level:RoundLevel)=>{
  if (used(s,level)<s.allowance(level)) return false;
  if (level!=="部署") return true;
  const failure=failedDeployment(s);
  return !!failure && !s.rows.some(r=>r.n>failure.n && r.sha===s.sha && (deployAction(r) || r.type==="开始" && r.step==="部署"));
};
const roundError=(s:CardState,level:RoundLevel)=>!exhausted(s,level) ? "当前已无需加轮" :
  extraUsed(s,level)>=s.t.config.lead!.extraRounds[level] ? "组长加轮额度已用完" : undefined;
const latest=(s:CardState,step:string)=>s.rows.findLast(r=>!r.repair && (r.type===step || step==="准备" && r.type==="准备好") &&
  (r.sha===s.sha || step==="准备" && !s.delivery && !r.sha));
const retestRetry=(r?:Entry)=>r?.kind==="超时" ? "超时" : r?.check?.result==="失败" && (!r.kind || r.kind==="产品") ? "失败" : undefined;
const rerunError=(s:CardState,step:string)=>{
  const last=latest(s,step);
  if (step==="评审" && [s.proofs?.review,last].some(r=>["通过","必修"].includes(r?.check?.result || r?.result || "") && (!r?.blocker || blockerOf(s)))) return "评审已有结论";
  if (s.running?.step===step || s.queued?.step===step) return step+"正在跑或排队";
  if (!last || success(last)) return step+"没有未完成的尝试";
  if (step==="复测" && last.kind==="产品" && last.text?.startsWith("同一提交复测重跑仍超时")) return "同一交付的超时复测只可重跑一次";
  const retry=step==="复测" && retestRetry(last);
  if (retry && s.rows.some(r=>leadDecision(r) && r.action==="重跑" && r.params?.step===step && r.sha===s.sha && r.value?.rerun===retry))
    return `同一交付的${retry}复测只可重跑一次`;
};
const finishError=(l:Ledger,s:CardState,step:string)=>{
  if (!s.t.after.includes(step) && !s.intents.some(r=>r.step===step || step==="合入" && finishes.includes(r.step as typeof finishes[number]))) return "卡上没有授权："+step;
  if (s.released && (!s.finishFailure?.intent || s.finishFailure.type!==step)) return "释放后仅接办原来未完成的窗口收尾";
  if (s.wait || s.question) return "有未关闭的上报或开发提问，暂不收尾";
  if (step==="部署" && failedDeployment(s) && used(s,"部署")>=s.allowance("部署")) return "部署轮数用完";
  try {requireGate(l,s.sha);} catch (e) {return errorText(e);}
};
const liveCheck=(s:CardState,step:string)=>s.running?.step===step && s.running.sha===s.sha ? s.running : undefined;

export function leadAction(dir:string,wake:number,action:string,params:unknown,now=Date.now()) {
  return locked(dir,l=>{
    const b=budget(l); if (!b) return {accepted:false,row:undefined,message:"拒绝：叫醒已结束"};
    const reject=(error:string)=>{
      const row=l.add({type:"组长拒绝",ref:wake || undefined,action,params,error} as Omit<Entry,"at"|"n">,now);
      return {accepted:false,row:row.n,message:"拒绝："+error};
    };
    const s=state(l), start=s.leadRunning;
    if (!start || start.n!==wake || s.stop || s.suspended) return reject("叫醒已结束");
    const elapsed=Math.max(0,now-Date.parse(start.at));
    if (elapsed>=s.t.config.lead!.timeoutMin*minute) return reject("叫醒已结束");
    if (b.exhausted || b.durationMs+elapsed>=b.minutesLimit*minute) {leadWatchdog(l,now,s,undefined,elapsed);return reject("组长预算已用完");}
    try {
      const name=action as LeadAction, p=normalize(name,params);
      if (name==="结案") {
        // 结案不能用旧动作回执跳过对已关闭触发的核对。
        const pending=new Set(pendingTriggers(l).map(r=>r.n));
        for (const n of p.for as number[]) {
          if (!rowAt(l,n)) return reject(`触发 #${n} 不存在`);
          if (!pending.has(n)) return reject(`触发 #${n} 已关闭或不再有效`);
        }
      } else {
        const key=JSON.stringify(p), prior=l.rows.find(r=>leadDecision(r) && r.action===name && JSON.stringify(r.params)===key);
        if (prior) return {accepted:true,row:prior.n,message:`已执行过 #${prior.n}`};
      }
      if (Object.hasOwn(p,"sha") && p.sha!==scene(l)) return reject("现场已变化");
      if (!p.for.every((n:number)=>start.events?.includes(n))) return reject("for 须指向本次叫醒的触发");
      const retryOf=(s.released || name==="上报") ? finishCause(l,s,p.for) : undefined;
      if (s.released && !retryOf) return reject("现场已变化");
      let data:Omit<Entry,"at"|"n">={type:"组长动作"};
      let cancel:Entry|undefined;
      switch (name) {
        case "发话": {
          const quotes=(p.quotes || []).map((q:LeadQuote)=>checkedQuote(l,q));
          if ((s.question || blockerOf(s)) && !quotes.length) return reject("有未关闭的疑问，发话须带整句引用");
          data={type:"组长发话",todo:p.text,quotes,closes:quotes.length ? s.question?.n : undefined}; break;
        }
        case "重跑": {
          const error=rerunError(s,p.step); if (error) return reject(error);
          const rerun=p.step==="复测" && retestRetry(latest(s,p.step));
          if (rerun) data.value={rerun}; break;
        }
        case "取消": {
          cancel=liveCheck(s,p.step); if (!cancel) return reject("当前提交的该步骤未在运行");
          data={type:p.step,step:p.step,ref:cancel.n,wake,key:cancel.key,result:"作废",kind:"重试",text:"组长取消："+p.reason}; break;
        }
        case "复核": {
          if (s.b && s.proofs?.review?.n===p.review) saveInputs(l.dir,s.b);
          if (!recheckReady(l,{sha:p.sha,params:p},s)) return reject("复核对象已变化或选取的原文不存在");
          break;
        }
        case "加轮": {
          const error=roundError(s,p.level); if (error) return reject(error);
          data={type:"加轮",level:p.level,count:1,signal:p.signal,text:p.reason,value:{signals:signals(s,p.level)}}; break;
        }
        case "稍后":
          if (b.wakes+1>=b.limit) return reject("本卡叫醒次数已到上限");
          data.until=now+p.minutes*minute; break;
        case "上报": {
          if (p.rows.some((n:number)=>!rowAt(l,n))) return reject("上报所引账本行不存在");
          const levels=[...new Set<RoundLevel>(p.wait==="轮数用完" ? p.for.flatMap((n:number)=>origins(l,n)).sort((a:Entry,b:Entry)=>b.n-a.n)
            .filter((r:Entry)=>r.event==="轮数用完" && !stale(l,r) && isRound(r.level) && exhausted(s,r.level)).map((r:Entry)=>r.level) : [])];
          if (p.wait==="轮数用完" && !levels.length) return reject("当前已无需加轮");
          const {options,recommend,impact}=p;
          const detail=[`要定：${p.question}`,`选项：${options.map((v:string,i:number)=>`${i+1}. ${v}`).join(" ")}`,`推荐：${recommend}`,
            `依据：${p.rows.map((n:number)=>"#"+n).join(" ")}`,`影响：${impact}`,...(levels.length>1 ? ["其余用完的步骤："+levels.slice(1).join("、")] : [])].join("\n");
          const attempt=retryOf ? s.finishFailure : undefined;
          data={type:"等本人",wait:p.wait,level:levels[0],text:detail,value:{options,recommend,impact},rows:p.rows,retryOf,sha:attempt?.sha,step:attempt?.step}; break;
        }
        case "收尾": {
          const error=finishError(l,s,p.step); if (error) return reject(error);
          if (s.finishFailure && s.finishFailure.type===p.step) data.retryOf=s.finishFailure.n;
          break;
        }
      }
      if (cancel) cancelCheck(l,cancel);
      const row=l.add({ref:wake,sha:p.sha,reason:p.reason,events:p.for,for:p.for,by:"组长",action:name,params:p,...data},now);
      return {accepted:true,row:row.n,message:`已受理 #${row.n}`};
    } catch(e) {return reject(errorText(e));}
  });
}

function repeated(perRound:string[][]) {
  const seen=new Set<string>(), common=new Set<string>();
  for (const group of perRound) for (const v of new Set(group)) {if (seen.has(v)) common.add(v);seen.add(v);}
  return [...common];
}
export function signals(s:CardState,level:RoundLevel) {
  const reviewRows=s.returned("评审").map(r=>s.rows.find(e=>e.n===r.ref) || r), current=s.proofs?.review;
  if (current) {
    const root=rootReview(s.rows,current).n, i=reviewRows.findIndex(r=>rootReview(s.rows,r).n===root);
    if (i===-1) reviewRows.push(current); else reviewRows[i]=current;
  }
  const review=reviewRows.map((r,i)=>{
    const items:string[]=r.value?.items || [], next=reviewRows[i+1];
    const objection=s.rows.findLast(e=>e.n>r.n && (!next || e.n<next.n) && (e.type==="疑问" || e.type==="窗口" && e.status==="闲") && e.text);
    return {ref:r.n,count:items.length,categories:Object.fromEntries(["①","②","③"].map(k=>[k,items.filter(t=>/类别\s*[:：]\s*([①②③])/.exec(t)?.[1]===k).length])),
      files:items.flatMap(t=>t.match(/([^\s:：`]+):\d+/)?.[1] || []),unfixed:(r.value?.unfixed || []) as number[],
      objection:objection && {ref:objection.n,text:objection.text!.slice(0,300)},acceptedObjections:r.value?.acceptedObjections || []};
  });
  const voided=new Set(s.rows.filter(r=>r.type==="发回作废").map(r=>s.rows.find(e=>e.n===r.ref)?.ref));
  const tests=s.rows.filter(r=>r.type==="复测" && r.check?.result==="失败" && !voided.has(r.n)).map(r=>{
    const {check:c}=r, log=c!.evidence[0], detail=(c!.detail || r.text || "").slice(0,1500);
    const header=log ? testLogSummary(s.b?.test || s.t.test,c!.result,log).match(/^失败测试名：(.*)$/m)?.[1] : undefined;
    const names=header && !["无","未识别"].includes(header) ? header.split("；") :
      [...detail.matchAll(/^\s*(?:not ok \d+ - |✖ )(.+?)\s*$/gm)].map(m=>m[1]);
    return {ref:r.n,names,detail,evidence:c!.evidence};
  });
  const b=budgetFor(s.rows,s.t.config.lead!);
  return {level,used:used(s,level),allowance:s.allowance(level),extraUsed:extraUsed(s,level),extraLimit:s.t.config.lead!.extraRounds[level],
    budget:{wakes:Math.max(0,b.limit-b.wakes),minutes:Math.max(0,b.minutesLimit-b.durationMs/minute)},review,
    repeatedUnfixed:[...new Set(review.flatMap((r,i)=>r.unfixed.filter(n=>review[i-1]?.unfixed.includes(n))))],
    repeatedFiles:repeated(review.map(r=>r.files)),tests,repeatedTests:repeated(tests.map(r=>r.names))};
}

const promptPath=join(APP_ROOT,"src/core/lead-prompt.md");
export const piLeadArgs=(c:LeadConfig,id:string,dir:string,input:string,resume?:string)=>[
  "--offline","-p",...(resume ? ["--session",resume] : ["--session-id",id]),"--session-dir",dir,"--model",c.model,"--thinking",c.thinking,
  "--no-extensions","-e",join(APP_ROOT,"src/hosts/lead.ts"),"--tools",["read","grep","find","ls",...Object.keys(leadTools)].join(","),
  "--no-mcp","--no-skills","--no-prompt-templates","--no-themes","--no-context-files","--append-system-prompt",promptPath,"@"+input
];
export function startLead(l:Ledger,schedule:Entry) {
  const session=1+conclusions(l.rows).filter(r=>r.result==="换会话").length;
  return l.add({type:"开始",step:"组长",source:schedule.n,events:schedule.events,sha:scene(l),owner:identity(),session,promptHash:digest(readText(promptPath))});
}

export function wakeSummary(l:Ledger,j:Entry,s:CardState) {
  const b=budget(l)!, cfg=s.t.config.lead!, triggers=(j.events || []).flatMap(n=>rowAt(l,n) || []), blocker=blockerOf(s);
  const desc=(r:Entry)=>{
    const cause=rowAt(l,r.ref), c=cause?.check, log=c?.evidence?.join("、") || cause?.value?.log || cause?.file;
    const attempt=rowAt(l,r.retryOf);
    const finish=attempt ? `；原收尾：${attempt.type} #${attempt.n} ${attempt.sha}${attempt.intent ? `（窗口意图 #${attempt.intent}）` : ""}` : "";
    return `#${r.n} ${r.event}${r.level ? "（"+r.level+"）" : ""}${cause ? `（原因 #${cause.n}）` : ""}：${(cause?.text || cause?.blocker || c?.detail || r.text || "").slice(0,1500)}${finish}${log ? "；日志："+log : ""}`;
  };
  const levels=[...new Set(triggers.flatMap(r=>origins(l,r)).filter(r=>r.event==="轮数用完" && isRound(r.level)).map(r=>r.level!))];
  const frozen=s.t.inputHashes, hashes=s.b?.hashes || frozen, prior=conclusions(s.rows).findLast(r=>r.value?.session===j.session && r.value?.inputHashes)?.value.inputHashes;
  const versions=(h:typeof hashes)=>h ? [h.promptHash,h.acceptanceHash].map(hash=>`\`${inputPath(l.dir,hash)}\``).join("、") : "未留存";
  const change=!prior || prior.promptHash!==hashes?.promptHash || prior.acceptanceHash!==hashes?.acceptanceHash;
  const roundInfo=roundLevels.map(k=>`${k} ${used(s,k)}/${s.allowance(k)}（组长已加 ${extraUsed(s,k)}/${cfg.extraRounds[k]}）`).join("；");
  const disposition=(error?:string)=>error ? "不可用："+error : "可用";
  const lines=[`# 叫醒 #${j.n}　本卡第 ${s.rows.filter(r=>r.type==="开始" && r.step==="组长").length} 次　预算：叫醒 ${b.wakes}/${b.limit}，时长 ${(b.durationMs/minute).toFixed(2)}/${b.minutesLimit} 分钟`,
    "## 触发（动作的 for 填这里的行号）",...triggers.map(r=>r.type==="事件" ? "- "+desc(r) : `- #${r.n} 稍后到点；origins：${origins(l,r).map(desc).join("；")}`),
    "## 现场",`- 当前现场提交号：${s.delivery ? `${s.sha}（第 ${s.rows.filter(r=>r.type==="提交").length} 次交付）；说明：${s.delivery.note}` : "起点 "+s.sha}`,
    "- 轮数："+roundInfo,`- 正在运行：${s.running ? `${s.running.step} ${s.running.sha} ${s.running.at}` : "无"}；窗口：${s.busy ? "忙" : s.windowLive ? "闲" : s.window ? "断" : "未开"}，结束方式 ${s.settled?.ending || "无"}`,
    `- 未送达待办：${s.undelivered.length} 条；${s.undelivered.map(r=>leadDecision(r) ? `#${r.n} ${r.type}` : r.todo).join("；").slice(0,300)}`,
    "- 未关闭："+[
      s.question && `开发提问 #${s.question.n} ${s.question.text?.slice(0,1500)}`,
      blocker && `阻断疑问 #${blocker.n} ${blocker.blocker?.slice(0,1500)}`,
      s.wait && `上报 #${s.wait.n} ${s.wait.wait}`
    ].filter(Boolean).join("；"),
    "## 最近结论",...s.rows.filter(r=>cancels.includes(r.type as typeof cancels[number])).slice(-3).map(r=>
      `- #${r.n} ${r.type} ${r.check?.result || r.result}/${r.kind || "—"} ${(r.check?.detail || r.text || "").slice(0,1500)}；证据：${r.check?.evidence.join("、") || "无"}`+
      (r.type==="评审" ? (r.value?.items || []).map((v:string,i:number)=>`\n  - 第 ${r.value?.itemNumbers?.[i] ?? "?"} 条：${v}`).join("") : "")),
    ...(levels.length ? ["## 收敛信号",...levels.map(level=>JSON.stringify(signals(s,level),null,2))] : []),
    "## 你以前的决定",...s.rows.filter(r=>leadDecision(r) || r.type==="组长拒绝").slice(-20).map(r=>`- #${r.n} ${r.action} ${r.error ? "拒绝："+r.error : "受理"}；理由：${r.reason || r.params?.reason || "无"}`),
    "## 本人答复",...s.rows.filter(r=>r.type==="答复").map(r=>`- #${r.n} ${r.text}`),
    "## 任务单","- 开工冻结版本："+versions(frozen)+"（发话只引用这一版和登记的答复）",
    ...(hashes?.promptHash!==frozen?.promptHash || hashes?.acceptanceHash!==frozen?.acceptanceHash ? ["- 当前绑定版本："+versions(hashes)+"（复核行号从 1 开始）"] : []),
    ...(change && frozen ? ["### 开工原文",...Object.values(frozen).map(hash=>maybe(()=>inputsByHash(l.dir,hash)) ?? "（原文不可读）")] : []),
    ...(change && s.b && (hashes?.promptHash!==frozen?.promptHash || hashes?.acceptanceHash!==frozen?.acceptanceHash) ? ["### 当前绑定原文",s.b.prompt,s.b.acceptance] : []),
    "## 现在能做的动作",
    `- 发话：${s.question || blocker ? "须附整句引用" : "可用"}`,
    ...reruns.map(step=>`- 重跑 ${step}：${disposition(rerunError(s,step))}`),
    ...cancels.map(step=>`- 取消 ${step}：${disposition(liveCheck(s,step) ? undefined : "当前提交的该步骤未在运行")}`),
    `- 复核：${s.proofs?.review ? `选当前评审 #${s.proofs.review.n} 的原编号` : "不可用：没有当前评审"}`,
    "- 收货：可请求；由收货 worker 做范围检查",
    ...roundLevels.map(level=>`- 加轮 ${level}：${disposition(roundError(s,level))}；还剩 ${Math.max(0,cfg.extraRounds[level]-extraUsed(s,level))}`),
    "- 重开会话：可用",`- 稍后：${disposition(b.wakes+1>=b.limit ? "叫醒次数已到上限" : undefined)}`,
    "- 结案：确认无需组长处理时使用，只关闭引用的触发",
    "- 上报：可用；轮数用完须有仍用完的对应触发",...finishes.map(step=>`- 收尾 ${step}：${disposition(finishError(l,s,step))}`)
  ];
  return lines.join("\n")+"\n";
}

function sessionCursor(dir:string,id:string) {
  const name=readdirSync(dir).find(f=>f.endsWith(`_${id}.jsonl`)); if (!name) return null;
  const path=join(dir,name), {size,dev,ino}=statSync(path); return {path,size,dev,ino};
}
// Pi 按 cwd 查找 --session-id；准备完成后换 cwd 时按同一份文件续接，不能开出同名新会话。
function sessionFromOtherCwd(file:string,id:string,cwd:string) {
  const fd=openSync(file,"r");
  try {
    const head=Buffer.alloc(4096), n=readSync(fd,head,0,head.length,0), end=head.subarray(0,n).indexOf(10);
    const header=end>0 ? JSON.parse(head.toString("utf8",0,end)) : undefined;
    return header?.type==="session" && header.id===id && header.cwd!==cwd ? file : undefined;
  } finally {closeSync(fd);}
}
function newMessages(dir:string,id:string,before:ReturnType<typeof sessionCursor>|undefined) {
  if (before===undefined) return; // 查找失败时不能把完整历史当新消息计费。
  const next=sessionCursor(dir,id); if (!next) return;
  const offset=before?.size || 0, fd=openSync(next.path,"r");
  try {
    const {size,dev,ino}=fstatSync(fd);
    if (size<=offset || before && (dev!==before.dev || ino!==before.ino)) return;
    const bytes=Buffer.alloc(size-offset);
    for (let n=0;n<bytes.length;) { const count=readSync(fd,bytes,n,bytes.length-n,offset+n); if (!count) return; n+=count; }
    const frames=bytes.toString("utf8").split("\n"); frames.pop(); // 不读尚未落完的帧。
    if (!before) {const header=JSON.parse(frames.shift() || "null"); if (header?.type!=="session" || header.id!==id) return;}
    let tokens:number|undefined, error:string|undefined;
    for (const frame of frames) {
      const e=maybe(()=>JSON.parse(frame)); if (e?.type!=="message") continue;
      const n=e.message?.usage?.totalTokens;
      if (Number.isSafeInteger(n) && n>=0) tokens=(tokens ?? 0)+n;
      if (e.message?.role==="assistant") error=e.message.stopReason==="error" ? e.message.errorMessage : undefined;
    }
    return {tokens,error};
  } finally {closeSync(fd);}
}
const apiError=/fetch failed|failed to fetch|\b(?:econnreset|econnrefused|enotfound|etimedout|eai_again)\b|network (?:error|unreachable)|connection (?:failed|refused|reset|timed out)|rate[ _-]?limit|too many requests|unauthori[sz]ed|authentication (?:failed|error)|(?:invalid|missing|no) api key|model.{0,60}(?:not found|unavailable|not available|does not exist|not supported)|service unavailable|(?:^|(?:http(?: error)?|status(?: code)?)[ :]+)(?:401|403|404|429|5\d\d)\b/im;
export async function callLead(l:Ledger,j:Entry) {
  const began=Date.parse(j.at), cfg=l.task.config.lead!, dir=join(l.dir,"lead"), file=join(dir,`wake-${j.n}.md`), id=`${l.task.executionId}-lead-${j.session}`;
  const s=state(l), hashes=s.b?.hashes || s.t.inputHashes;
  let result:ExecResult, info:ReturnType<typeof newMessages>;
  try {
    mkdirSync(dir,{recursive:true});
    if (s.b) saveInputs(l.dir,s.b);
    atomicWrite(file,wakeSummary(l,j,s));
    const cwd=existsSync(s.t.worktree) ? s.t.worktree : l.dir, before=maybe(()=>sessionCursor(dir,id));
    const resume=before && maybe(()=>sessionFromOtherCwd(before.path,id,cwd)), remaining=began+cfg.timeoutMin*minute-Date.now();
    result=remaining<=0 ? {code:137,killed:true,stdout:"",stderr:"",output:""} :
      await childExec(cfg.cmd ? resolve(cwd===l.dir ? s.t.repo : cwd,cfg.cmd) : piReviewer(),
        cfg.cmd ? [file,String(j.n)] : piLeadArgs(cfg,id,dir,file,resume || undefined),{
          cwd,timeoutMs:remaining,gate:true,env:{LOOP_ROLE:"组长",LOOP_TASK_DIR:l.dir,LOOP_LEAD_WAKE:String(j.n),LOOP_LEAD_SESSION:id},
          register:owner=>locked(l.dir,current=>{
            const cs=state(current,false);
            if (cs.stop || cs.suspended || cs.leadRunning?.n!==j.n) throw new Error("叫醒已结束");
            current.add({type:"子进程",step:"组长",ref:j.n,owner});
          })
        });
    info=maybe(()=>newMessages(dir,id,before));
  } catch(e) {const output=errorText(e); result={code:1,killed:false,stdout:"",stderr:output,output};}
  const log=maybe(()=>{const path=file+".log";atomicWrite(path,result.output);return path;});
  return {result,error:info?.error,log,value:{durationMs:Math.max(0,Date.now()-began),session:j.session,tokens:info?.tokens,inputHashes:hashes}};
}
export function leadOutcome(l:Ledger,j:Entry,{result,error,log,value}:Awaited<ReturnType<typeof callLead>>):Outcome {
  const raw=[result.output,error].filter(Boolean).join("\n"), accepted=l.rows.some(r=>leadDecision(r) && actionWake(r)===j.n);
  return {result:result.killed ? "超时" : overflow.test(raw) ? "换会话" : accepted ? "完成" : result.code || apiError.test(raw) ? "调用失败" : "空转",
    text:raw.slice(-1500) || undefined,value:{...value,log}};
}
export function recoverLead(l:Ledger,now:number,live=alive) {
  for (const j of pendingStarts(l).filter(r=>r.step==="组长" && !live(r.owner))) {
    for (const child of l.rows.filter(r=>r.type==="子进程" && r.ref===j.n)) signalProcess(child.owner,true);
    l.add({type:"组长",step:"组长",ref:j.n,sha:j.sha,result:"超时",text:"组长进程已退出，未留下结论",value:{session:j.session,
      durationMs:Math.max(0,Math.min(now-Date.parse(j.at),l.task.config.lead!.timeoutMin*minute))}},now);
  }
}
