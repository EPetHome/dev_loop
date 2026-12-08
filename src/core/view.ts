import { existsSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { atomicWrite, readJson, readText, writeJson, iso, maybe } from "../infra/files.ts";
import { idleSleep } from "../infra/idle-sleep.ts";
import { state, closesWaiting, windowCommands, pendingDeploy, type CardState } from "./state.ts";
import { budget, leadDecision, openTriggers, origins, used } from "./lead.ts";
import { stopControl } from "./control.ts";
import { Ledger, hasLedger, legacyStatus, batchResult, type Entry, type Phase } from "./store.ts";
import { binding, evidence } from "./inputs.ts";
import { noE2eCommand, noTest } from "./card.ts";
export const waitName=(r:Entry)=>r.wait==="轮数用完"
  ? r.level==="评审" ? "评审必修到上限" : r.level==="复测" ? "复测退回到上限" : "收尾没走完"
  : r.wait==="环境修不好" ? ["合入","部署","推送","释放","退回"].includes(r.step || "") ? "收尾没走完" : "复测环境未就绪"
  : r.wait==="需求疑问" ? "需求疑问" : "停下没交付";
const choices={
  "轮数用完":["收窄：按新要求返修","加轮：继续检查新交付","接受未验证：显式合入当前版本","停：保留现场"],
  "需求疑问":["答复：按原话继续","停：保留现场"],"开发推不动":["答复：给开发新的方向","停：保留现场"],
  "环境修不好":["续跑：修好后在同一步重试","停：保留现场"]
};
const stage:Partial<Record<string,Phase>>={准备:"准备中",收货:"开发中",开窗口:"开发中",复测:"复测中",评审:"评审中",合入:"收尾中",部署:"部署中",推送:"推送中",释放:"收尾中"};
export function phaseView(l:Ledger,s:CardState) {
  const {wait,stop,suspended,proofs,delivery}=s, working=s.running || s.queued;
  const released=s.side("释放")?.value?.released===true;
  const lastResult=s.results.at(-1), activeLead=s.leadRunning;
  const workingDetail=working?.step==="复测" || working?.step==="评审" ? `${working.step}中 ${working.sha?.slice(0,7) || ""}`.trim() : working && `正在${working.step}`;
  let phase:Phase | "本人中止" | "开发中·有疑问" | "等你·开发继续中", detail:string | undefined;
  if (stop) phase=stop.result==="已放弃" && stop===l.last("停") ? "已放弃" : "已停止";
  else if (wait) {
    const leadReport=wait.by==="组长";
    phase=leadReport && s.busy ? "等你·开发继续中" : "等你";
    const brief=leadReport ? wait.text?.split("\n").filter(line=>/^(要定|推荐|依据)：/.test(line)).join("；") : wait.text?.split("\n")[0];
    detail=[brief,workingDetail].filter(Boolean).join("；");
  } else if (suspended) phase="本人中止";
  else if (s.question && (s.t.config.lead || s.busy)) {
    phase="开发中·有疑问";
    if (s.t.config.lead) detail="组长处理：开发提问";
  }
  else if (working) {
    const step=working.step;
    phase=(step && stage[step]) || "开发中";
    if ((step==="复测" || step==="评审") && working.sha) {
      const voided=working.sha===s.sha && s.replaced;
      detail=[working.sha?.slice(0,7),`（第 ${l.rows.filter(r=>r.type==="提交").length} 次交付）`,
        voided ? `；${voided.sha?.slice(0,7)} 的${voided.type}已作废` : ""].join("");
    } else if (step && phase!==`${step}中`) detail=workingDetail;
  } else {
    if (!s.ready) phase="准备中";
    else if (lastResult?.intent && lastResult.result==="失败" && !s.side(lastResult.type))
      phase=lastResult.check?.result==="推送结果不确定" ? "推送结果不确定" : `${lastResult.type}失败` as Phase;
    else if (s.done) {
      const rollback=l.last("退回"), latest=windowCommands.flatMap(([step])=>s.side(step) || []).sort((a,b)=>b.n-a.n)[0];
      if (rollback?.result==="成功" && rollback.n>(s.side("部署")?.n || 0)) phase="已退回";
      else phase=latest ? `已${latest.type}` as Phase : "完成";
    } else if (!s.todo.length && (s.merged || proofs?.verified)) phase="收尾中";
    else if (!s.todo.length && delivery && !proofs?.review) phase="已交付";
    else phase="开发中";
    if (released) detail="已释放";
  }
  if (!wait && !stop && !suspended && !working && activeLead && phase!=="开发中·有疑问") {
    const names=(activeLead.events || []).flatMap(n=>origins(l,n).map(e=>e.event));
    detail=[detail,`组长处理：${[...new Set(names)].join("、") || "例外"}`].filter(Boolean).join("；");
  }
  return {phase,working,released,detail,workingDetail};
}
export function report(l:Ledger,verbose=false,s=state(l)) {
  const {t,rows,wait,stop,delivery}=s;
  const {phase:displayPhase,working,released,detail,workingDetail}=phaseView(l,s);
  // 保持 PA 的 loop.phase 取值。
  const phase=displayPhase==="等你·开发继续中" ? "等你"
    : displayPhase==="本人中止" || displayPhase==="开发中·有疑问" ? "开发中" : displayPhase;
  const options=wait?.wait ? choices[wait.wait] : [],
    message=stop ? "任务已停止；保留分支和证据"
      : wait ? `${wait.wait}：${wait.text}${workingDetail ? "\n"+workingDetail : ""}\n不回就保留现场。\n${options.join(" / ")}`
      : displayPhase==="本人中止" ? "本人中止，等本人说话"
      : displayPhase==="开发中·有疑问" ? `${displayPhase}：${s.question?.text}${detail ? "；"+detail : ""}`
      : working ? working.sha && ["复测","评审"].includes(working.step!) ? `${phase} · ${detail}` : `正在${working.step}`
      : [s.done && s.merged?.value?.unverified ? `${phase}（接受未验证）` : detail ? phase : s.todo.at(-1)?.todo || phase,detail].filter(Boolean).join(" · ");
  const tests=rows.filter(r=>r.type==="复测" && delivery && r.sha===delivery.commit);
  const test=(s.merged && tests.findLast(r=>r.check && r.key===s.key)) || tests.at(-1), c=test?.check;
  const deploying=pendingDeploy(l), scene=stopControl(l,s,Boolean(deploying));
  const durations={developmentMs:0,testMs:0,reviewMs:0,inputMs:0,selfMs:0}, stops=rows.filter(r=>r.wait && r.type!=="疑问" || r.type==="停").slice(-50).map(r=>{
    const resolve=rows.find(e=>closesWaiting(r,e) || e.n>r.n && e.type==="停");
    durations.inputMs+=Math.max(0,(resolve ? Date.parse(resolve.at) : Date.now())-Date.parse(r.at));
    return {
      at:r.at, step:stage[r.step!] || "开发中",state:r.wait ? "input_required" : "cancelled",reason:r.wait ? waitName(r) : r.result,
      message:(r.text || "").slice(0,200),resumedAt:resolve?.at || null,
      resolvedBy:resolve ? resolve.type==="停" ? resolve.result==="已放弃" ? "放弃" : "停止"
        : resolve.type==="接受未验证" ? "合入（接受未验证）" : "续跑" : null
    };
  });
  for (const x of l.checks) durations[x.step==="复测" ? "testMs" : x.step==="评审" ? "reviewMs" : x.step==="开发" ? "developmentMs" : "selfMs"]+=x.durationMs;
  const {dir,executionId,dispatchId,createdAt,prompt,card}=t, at=rows.at(-1)?.at || createdAt,
    lastMust=rows.findLast(r=>r.type==="评审" && r.check?.result==="必修");
  const warnings=[...(t.e2e && noTest(s.b?.test || t.test) ? [noE2eCommand] : []),...(t.knowledgeWarnings || [])];
  const status={protocol:"loop-status/1",source:{worker:"loop",instance:hostname()},executionId,dispatchId,batchId:null,
    state:stop ? "cancelled" : wait ? "input_required" : s.done && !working && !s.busy && !(t.config.lead && s.question) && !s.todo.some(r=>r.type==="答复") ? "completed" : "working",
    message,updatedAt:at,seq:rows.length,generation:1,
    heartbeatSec:t.config.tickIntervalSec,
    timeLimitSec:working?.step==="复测" ? t.limits.测试.timeoutMin*60 : working?.step==="评审" ? t.limits.开发评审.timeoutMin*60 : null,
    refs:{prompt,acceptance:t.acceptance || null,card},error:null,evidence:[join(dir,"summary.md"),join(dir,"checks.jsonl")],
    actions:["查询","续跑","答复","停止","放弃"],warnings:warnings.length ? warnings : undefined,
    loop:{phase,wait:wait ? waitName(wait) : null,commit:delivery?.commit || null,
      ...(scene && {control:scene.control}),...(t.startGuard && {start:{instructionId:l.open.instruction,guard:t.startGuard}}),
      delivery:delivery ? {commit:delivery.commit,tree:delivery.tree,note:delivery.note,at:delivery.at} : null,
      prepared:s.ready,ready:s.ready,released,abandoned:phase==="已放弃",reused:false,
      session:s.window?.owner ? {...s.window.owner,host:"pi",id:s.window.value?.id,file:s.window.file,
        ...(!s.windowLive ? {endedAt:s.windowEvent?.at} : {})} : null,
      launcher:null,startingSession:null,activeProcess:null,finisher:null,afterCommit:null,bucket:null,
      clockAt:Date.parse(at),stepStartedAt:Date.parse(working?.at || at),durations,
      testAllowance:s.allowance("复测"),reviewAllowance:s.allowance("评审"),
      testReturns:s.returned("复测").length,reviewReturns:s.returned("评审").length,deployReturns:t.config.lead ? used(s,"部署") : s.returned("部署").length,
      reviewRounds:rows.filter(r=>r.type==="评审" && r.check).length,previousReviewCommit:lastMust?.sha || null,previousMustFix:lastMust?.value?.items || [],
      pendingReturn:s.undelivered.map(r=>r.todo).join("\n\n") || null,answerCount:rows.filter(r=>r.type==="答复").length,
      facts:{name:t.name,startedAt:createdAt,stops,resumes:rows.filter(r=>["续跑","答复","加轮"].includes(r.type)).length},
      ...(test && {retest:{commit:test.sha,result:c?.result ?? null,unit:c?.unit ?? null,kind:test.kind ?? null,
        attempt:c?.attempt,ref:test.ref ?? null,missingScenarios:c?.missingScenarios || [],canAccept:false,
        stale:test.key!==s.key,detail:c?.detail ?? test.text,evidence:c?.evidence || []}})}};
  if (!verbose) return status;
  const audit=rows.filter(r=>r.type==="完成" || r.type==="合入" && (r.result==="成功" || !r.kind)).flatMap(r=>{
    const sha=r.sha || r.check?.commit || delivery?.commit, b=r.key ? {key:r.key,tree:r.boundTree || r.check?.tree || ""} : sha && maybe(()=>binding(l,sha));
    const p=sha && b && evidence(rows.slice(0,rows.indexOf(r)),sha,b.key,b.tree);
    return p && (p.verified || p.accepted) ? [] : [{record:r.n,step:r.type,sha,reason:"缺放行证据 A 或 B"}];
  });
  return {...status,ledger:{
    decisions:rows.filter(r=>r.rule!==undefined).map(r=>({at:r.at,rule:r.rule,step:r.step,text:r.text})),
    retainedFiles:s.side("释放")?.value?.files || [],
    waiting:wait ? {reason:wait.wait,detail:wait.text,options} : null,audit,...(t.config.lead && {lead:leadView(l)}),recovery:{...recovery(rows),
      pendingDeploy:deploying ? {commit:deploying.sha,ref:deploying.ref,evidenceDir:deploying.value?.evidenceDir} : null}
  }};
}
const recovery=(rows:Entry[])=>({retries:rows[0]?.task?.config.lead ? 0 : rows.filter(r=>r.retry && (r.type==="开始" || r.type==="发回")).length,
  receipts:rows.filter(r=>r.type==="提交").length,
  reformats:rows.flatMap(r=>r.check?.evidence || []).filter(f=>f.includes("重排原文")).length,
  unstable:rows.filter(r=>r.flaky).length,triage:rows.filter(r=>r.type==="分诊").map(r=>r.result)});
const minutes=(ms:number)=>Number((ms/60000).toFixed(2));
function leadCost(rows:Entry[]) {
  const results=rows.filter(r=>r.type==="组长"), tokens=results.flatMap(r=>typeof r.value?.tokens==="number" ? [r.value.tokens] : []);
  return {wakes:results.filter(r=>r.result!=="调用失败" && r.result!=="换会话").length,
    failures:results.filter(r=>r.result==="调用失败").length,minutes:minutes(results.reduce((sum,r)=>sum+(r.value?.durationMs || 0),0)),
    ...(tokens.length && {tokens:tokens.reduce((sum,n)=>sum+n,0)})};
}
const costText=({wakes,failures,minutes}:ReturnType<typeof leadCost>)=>`组长 叫醒 ${wakes} 次 / 调用失败 ${failures} 次 / ${minutes} 分钟`;
function leadView(l:Ledger) {
  const b=budget(l)!;
  return {...leadCost(l.rows),budget:{wakes:Math.max(0,b.limit-b.wakes),minutes:Math.max(0,b.minutesLimit-minutes(b.durationMs))},
    open:openTriggers(l).map(r=>({event:r.event || r.action,ref:r.ref && r.type==="事件" ? r.ref : r.n})),
    decisions:l.rows.filter(r=>leadDecision(r) || r.type==="组长拒绝").map(r=>({n:r.n,action:r.action,reason:r.reason || r.params?.reason,
      quotes:r.quotes,signal:r.signal,accepted:r.type!=="组长拒绝",error:r.error}))};
}
function leadSummary(l:Ledger) {
  if (!l.task.config.lead) return [];
  const decisions=l.rows.filter(leadDecision).map(r=>{
    const results=r.action==="复核" ? l.rows.filter(e=>e.type==="评审" && e.recheck===r.n).flatMap(e=>e.value?.recheck?.removed || []) : [];
    return `- #${r.n} ${r.action}：${r.reason}${r.signal ? "；信号："+r.signal : ""}${results.length ? "；撤掉："+results.join("、") : ""}`+
      (r.quotes || []).map(q=>`\n引用（${q.source} #${q.ref}）：\n${q.text}`).join("");
  });
  const reports=l.rows.filter(r=>r.type==="等本人").map(r=>{
    const response=l.rows.find(e=>closesWaiting(r,e));
    return `- 上报 #${r.n}（${r.by || "程序"}）：${r.text}${response?.type==="答复" ? `\n答复 #${response.n}：${response.text}` : ""}`;
  });
  const cost=leadCost(l.rows);
  return ["## 组长替你定了什么",...decisions,...reports,costText(cost)+(cost.tokens===undefined ? "" : ` / ${cost.tokens} tokens`)];
}
export function publish(l:Ledger,checkedAt?:number,prepared?:CardState) {
  const s=report(l,false,prepared),{dir}=l, file=join(dir,"status.json");
  if (checkedAt!==undefined && s.state==="working") s.updatedAt=iso(checkedAt);
  const previous=checkedAt===undefined ? undefined : maybe(()=>readJson<typeof s>(file));
  if (previous?.seq!==s.seq || previous.state!==s.state || previous.loop?.phase!==s.loop.phase
      || !["task.json","checks.jsonl","summary.md"].every(name=>existsSync(join(dir,name)))) {
    const update=(name:string,text:string)=>{
      const path=join(dir,name);
      if (maybe(()=>readText(path))!==text) atomicWrite(path,text);
    };
    const lines=(name:string,rows:unknown[])=>update(name,rows.map(r=>JSON.stringify(r)+"\n").join(""));
    update("task.json",JSON.stringify(l.task,null,2)+"\n");
    lines("checks.jsonl",l.checks);
    for (const [type,name] of [["答复","answers.jsonl"],["窗口原话","窗口原话.jsonl"]]) {
      const records=l.rows.filter(r=>r.type===type || type==="窗口原话" && r.type==="答复" && r.channel==="pi-tui")
        .map(({at,text})=>({at,text,...(type==="窗口原话" && {source:"pi-tui"})}));
      if (records.length) lines(name,records);
    }
    const minor=l.rows.flatMap(r=>r.type==="评审" && r.value?.minor && r.value.minor!=="无" ? [r.value.minor] : []);
    const summary=[`# ${s.executionId}`,`${s.loop.phase}：${s.message}`, ...l.checks.map(c=>`- ${c.step} / ${c.result} · ${(c.durationMs/1000).toFixed(2)}s`),
      ...(s.warnings?.length ? ["## 告警",s.warnings.map(w=>`- ${w}`).join("\n")] : []),
      ...(minor.length ? ["## 小问题",...minor] : []),...leadSummary(l),
      ...(l.task.config.notifyAutoSummary ? ["自动处理："+JSON.stringify(recovery(l.rows))] : [])];
    if (l.task.config.lead && s.state==="completed" && l.task.config.notifyAutoSummary) maybe(()=>batchResult(l.task,
      ["",`## ${l.task.executionId} · ${s.loop.commit}`,s.message,summary.at(-1)!],`<!-- dev-loop:${l.task.executionId}:${s.loop.commit}:${s.loop.phase} -->`));
    update("summary.md",summary.join("\n\n")+"\n");
  }
  writeJson(file,s);
  if (l.task.config.lead) idleSleep(dir,s.state==="working" && s.message!=="本人中止，等本人说话",l.task.config.tickIntervalSec);
  return s;
}
export function publicStatus(dir:string,all=false,brief=false) {
  if (hasLedger(dir)) {
    const s=report(new Ledger(dir),true);
    if ("ledger" in s && s.ledger?.lead) {
      if (all) s.message+=`；${costText(s.ledger.lead)}`;
      if (brief) delete s.ledger.lead;
    }
    return s;
  }
  return legacyStatus(dir);
}
