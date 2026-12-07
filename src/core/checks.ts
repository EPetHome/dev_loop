import { existsSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { baseOf, binding, copyLocal, evidence } from "./inputs.ts";
import { git, gitText, checkPin } from "../infra/git.ts";
import { digest, optionalJson, span, writeJson } from "../infra/files.ts";
import { projectCommand, checkWorktree, checkAttempt, clearCheck } from "./run.ts";
import { planE2e, e2eResult } from "./e2e.ts";
import { legacyResult, reviewTestSummary } from "./test-summary.ts";
import { snapshot, differences } from "./snapshot.ts";
import { executeRecheck, executeStaticReview, extensionMaterial, reviewKnowledgeMaterial, windowNoteMaterial } from "./review-call.ts";
import { leadDecision, recheckInput } from "./lead.ts";
import { recheckResult, rootReview } from "./recheck.ts";
import { reviewHintReplies, withoutReturnHints } from "./hints.ts";
import { state } from "./state.ts";
import { knowledgeWarnings, snapshotProject } from "./knowledge.ts";
import { Ledger, locked, type Check, type Entry, type Outcome } from "./store.ts";
import { InputError } from "./card.ts";
import { onBranch } from "./receive.ts";
export async function prepare(l:Ledger,j:Entry):Promise<Outcome> {
  const t=l.task,{repo,branch,worktree:cwd}=t; if (!existsSync(join(cwd,".git"))) {
    const exists=gitText(repo,["branch","--list",branch]); gitText(repo,["worktree","add",...(exists ? [cwd,branch] : ["-b",branch,cwd,j.sha!])]);
  }
  onBranch(t); const baseFiles=copyLocal(t); checkPin(cwd,j.sha!,Object.keys(baseFiles)); await projectCommand(t,"setup",join(l.dir,"setup.log"));
  if (!t.e2e) await snapshot(t,cwd,j.sha!,join(l.dir,"snapshot-base.json"),"scenario",{deadline:Date.now()+t.limits.测试.timeoutMin*60000});
  return {result:"成功",baseFiles,value:{projectKnowledgeHash:snapshotProject(t,j.sha!),knowledgeWarnings:knowledgeWarnings(repo,j.sha!,t.profile)}};
}
export function supersededCheck(j:Entry, latest?:string): Outcome | undefined {
  if (latest && j.sha!==latest && (j.step==="复测" || j.step==="评审")) return {result:"作废",text:`新交付 ${latest} 到达`};
}
export async function check(l:Ledger,j:Entry,b:ReturnType<typeof binding>):Promise<Outcome> {
  const {step}=j, {sha,base,key,hashes,test,e2e,tree,files}=b, cwd=checkWorktree(l.dir), t={...l.task,worktree:cwd,baseCommit:base,test};
  const start=Date.now(), deadline=start+t.limits.测试.timeoutMin*60000, marker=checkAttempt(l.dir), verify=()=>checkPin(cwd,sha,Object.keys(files));
  const setup=async (label:string)=>{
    clearCheck(t); gitText(t.repo,["worktree","add","--detach",cwd,sha]); copyLocal(t,cwd); verify();
    if (t.config.setup) {
      await projectCommand(t,"setup",join(l.dir,`setup-${j.n}-${label}.log`),{deadline});
      verify();
    }
  };
  const rec=(data:Pick<Check,"result"|"evidence"|"detail"|"attempt">)=>({...hashes,...span(start),commit:sha,tree,step:step!,...data});
  if (step==="复测") {
    await setup("test");
    const plan=e2e && planE2e(t,sha,randomUUID(),hashes,e2e);
    const log=plan ? join(plan.dir,"test.log") : join(l.dir,`test-${sha}-${j.n}-test.log`);
    const run=await projectCommand(t,"test",log,{deadline,planEnv:{LOOP_E2E_DIR:plan?.dir}});
    verify();
    const data=plan ? e2eResult(plan,test,run) : legacyResult(test,log,run), timedOut=!!run?.killed;
    // 超时后只可重跑一次；第二次已知不稳是产品问题。
    const previous=l.rows.findLast(r=>r.type==="复测" && r.sha===sha && r.key===key && (r.kind==="超时" || r.kind==="产品" || r.check?.result==="通过")),
      testId=digest(test);
    const unstable=previous && data.result==="通过" && (previous.kind==="超时" ? "超时" :
      previous.kind==="产品" && !previous.flaky && l.rows.some(r=>r.n>previous.n && r.n<j.n && r.sha===sha && leadDecision(r) &&
        r.action==="重跑" && r.params?.step==="复测" && r.value?.rerun==="失败") ? "失败" : undefined);
    const product=(text:string,flaky?:string):Outcome=>({result:"失败",kind:"产品",text,flaky,check:rec({...data,result:"失败",detail:text})});
    if (timedOut) return previous?.kind==="超时" ? product("同一提交复测重跑仍超时。\n"+data.detail) : {result:"失败",kind:"超时",text:data.detail,check:rec(data)};
    if (unstable && l.rows.some(r=>r.flaky===testId)) return product("同一测试第二次不稳。\n"+data.detail,testId);
    if (data.result==="环境未验证") return {result:"失败",kind:"重试",text:data.detail,check:rec(data)};
    if (data.result==="失败") return product(data.detail);
    if (data.result==="通过" && !e2e && t.config.snapshot) {
      await snapshot(t,cwd,sha,join(l.dir,`snapshot-${sha}.json`),"scenario",{deadline});
      verify();
    }
    writeJson(marker,key); return {result:data.result,check:rec(data),flaky:unstable ? testId : undefined,
      ...(unstable && {value:{rerun:unstable}})};
  }
  const checked=evidence(l.rows,sha,key,tree).test, returns=state(l,false).returned("评审"), previous=returns.at(-1), delivery=l.delivery;
  if (!checked?.check || !["通过","没验证"].includes(checked.check.result)) throw new InputError("没有同输入的复测结论");
  if (!existsSync(join(cwd,".git")) || optionalJson(marker)!==key) await setup("review"); else verify();
  if (j.recheck) {
    const action=l.rows.find(r=>r.n===j.recheck)!, original=l.rows.find(r=>r.n===action.params.review)!;
    const input=recheckInput(l,original,action.params), round=original.value?.round ?? returns.length+1;
    const out=await executeRecheck(t,round,action.n,input,t.limits.开发评审.timeoutMin*60000);
    verify();
    const parsed=out.error ? {ok:false as const,error:out.error} : recheckResult(original,action.params.items,out.reply);
    if (parsed.ok===false) return {result:"失败",kind:"重试",text:parsed.error,value:{log:out.evidence[1]}};
    const result=parsed.outcome;
    return result.check ? {...result,check:{...result.check,...span(start),evidence:out.evidence},value:{...result.value,round}} : {...result,value:{...result.value,log:out.evidence[1]}};
  }
  const former=l.rows.find(r=>r.n===previous?.ref), root=former && rootReview(l.rows,former),
    prior=root && l.rows.findLast(r=>r.type==="评审" && r.check?.result==="必修" && rootReview(l.rows,r)===root),
    same=prior?.sha && prior.check?.promptHash===hashes.promptHash && prior.check.acceptanceHash===hashes.acceptanceHash && baseOf(l,prior.sha)===base;
  const diff=(...args:string[])=>git(cwd,["diff","--no-ext-diff","--no-textconv","--no-renames",...args,same ? prior.sha! : base,sha,"--"]);
  const names=diff("--name-status","-z").split("\0"); names.pop();
  const changed:string[]=[], added:string[]=[];
  let hasDeletion=false;
  for (let i=0;i<names.length;i+=2) {changed.push(names[i+1]); if (names[i]==="A") added.push(names[i+1]); if (names[i]==="D") hasDeletion=true;}
  const deleted=hasDeletion ? diff("--numstat","--diff-filter=D","-z").split("\0").filter(Boolean).map(x=>{
    const [,lines,...p]=x.split("\t");
    return `${p.join("\t")}（${lines==="-" ? "二进制，行数不适用" : `原 ${lines} 行`}）`;
  }) : [];
  const priorItems = prior?.value?.items as string[] | undefined, priorNumbers = prior?.value?.itemNumbers as number[] | undefined;
  const priorMust = priorNumbers?.length && priorItems?.length===priorNumbers.length ?
    priorItems.map((item,i)=>`第 ${priorNumbers[i]} 条：${item}`).join("\n") : withoutReturnHints(previous?.todo) || "无";
  const display=(paths:string[])=>paths.map(p=>/[\r\n\t]/.test(p) ? JSON.stringify(p) : p).join("\n");
  const knowledge = reviewKnowledgeMaterial(l.task,base,changed), round=returns.length+1;
  const {hintReplies,material:hintMaterial}=reviewHintReplies(l,{round,previous,cards:knowledge.trialCards,test:checked.check});
  const input=[...knowledge.migration,"## 提示词原文",b.prompt,"## 验收标准",b.acceptance || "无",...knowledge.material,...extensionMaterial(t),
    "## 本轮改动",...(previous && !same ? ["起点或需求已变化，以下为起点至交付的完整 diff。"] : []),diff("--diff-filter=d") || "（无改动）",
    "## 删除的文件",deleted.join("\n") || "无","## 新增文件",display(added) || "无",
    "## 运行差异",display(changed),e2e ? "场景证据见复测摘要" : differences(join(l.dir,"snapshot-base.json"),join(l.dir,`snapshot-${sha}.json`)),
    "## 开发方交付说明",delivery?.note || "无",
    "## 本人答复",l.rows.filter(r=>r.type==="答复").map(r=>`${r.at}\n${r.text}`).join("\n\n") || "无",...windowNoteMaterial(l.rows),
    "## 复测结果",reviewTestSummary(test,checked.check,l.checks),...(checked.flaky ? [`不稳：同一提交复测${checked.value?.rerun || "超时"}后重跑通过。`] : []),
    "## 上一轮必修",priorMust,"## 开发方回复",delivery?.note || "无",...hintMaterial,
    ...(t.版式 ? ["## 版式草图",b.sketch,"## 交付截图",...b.images] : [])].join("\n\n");
  if (knowledge.chosen.length) locked(l.dir,current=>{
    for (const card of knowledge.chosen) current.add({type:"规则推送",channel:"review-auto",ref:j.n,sha,value:{ruleId:card.id,ruleHash:card.hash,round}});
  });
  const out=await executeStaticReview(t,sha,round,j.n,input,b.images,t.limits.开发评审.timeoutMin*60000,
    new Set(Object.keys(knowledge.hashes)),knowledge.trialCards);
  verify(); const r=out.review,{attempt}=checked.check;
  if (!r) return {result:"失败",kind:"重试",text:out.error,check:rec({result:"失败",detail:out.error,evidence:out.evidence,attempt})};
  const result=r.mustFix.length ? "必修" : "通过";
  return {result,blocker:r.blocker,value:{items:r.mustFix,itemNumbers:r.itemNumbers,minor:r.minor,questions:r.questions,ruleReceipt:r.ruleReceipt,acceptedObjections:r.acceptedObjections,unfixed:r.unfixed,round,ruleHashes:knowledge.hashes,hints:r.hints,hintReplies},
    check:rec({result,detail:r.mustFix.join("\n"),evidence:out.evidence,attempt})};
}
