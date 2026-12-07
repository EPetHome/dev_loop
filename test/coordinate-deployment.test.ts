import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { days, hash } from "../tools/coordination/files.ts";
import { at, commit, doc, fixture, jsonl, merged, mustFind, now, read, write } from "./coordinate-fixture.ts";

test("七天或下次开工结束人工提醒；历史、迟来反馈及未知部署时间不误写",t=>{
  const f=fixture(t), old=f.batch("旧批"), fresh=f.batch("最近批"), incoming=f.batch("准备启动"), pending=f.batch("未启动");
  const r = f.execution(old,"deployed",now-days(9)); r.pass(); r.check("部署","已部署",{endedAt:at(now-days(7))});
  const crlf = "状态：待验收\r\n\r\nA1. [人工] 操作：试入口\r\nA2. [授权] 操作：用真实账号，不许代发\r\nA3. [授权] 操作：另一账号\r\n本人已做：A3\r\n";
  write(old.acceptance,crlf);
  write(fresh.acceptance,"状态：待验\n\n1. 业务人工试用\n"); write(pending.acceptance,"状态：待验\n\nA1. [人工] 尚未上线\n");
  const passed=f.batch("通过"), nope=f.batch("不通过"), waived=f.batch("不验"), newer=f.batch("有反馈");
  for (const b of [passed,nope,waived,newer]) { f.execution(b,b.name,now-days(11)).pass(); write(b.acceptance,`状态：${b===newer?"待验":b.name}\n`); }
  appendFileSync(newer.acceptance,"\n## 本人反馈\n试过，有衍生问题\n");
  const preview=f.run("查询");
  assert(!preview.changes.some(c=>c.kind==="结束提醒")); assert(preview.blocked.some(b=>b.source.file===old.acceptance));
  const args=["--acceptance-ready"], readable=f.run("查询",args);
  assert.equal(mustFind(readable.acceptances,v=>v.file===old.acceptance).reason,"部署满七天");
  assert.equal(mustFind(readable.acceptances,v=>v.file===newer.acceptance).state,"有反馈");
  f.apply("查询",readable,args);
  assert(read(old.acceptance).startsWith(crlf.replace("待验收","未确认（无反馈）")));
  assert.match(read(old.acceptance),/A2 \[授权\]：授权未做/); assert.match(read(old.acceptance),/A3 \[授权\]：本人已做/);
  appendFileSync(old.acceptance,"\n本人反馈：次日发现新问题\n");
  const r2 = f.execution(fresh,"deployed-no-date",now-days(2)); r2.pass(); r2.check("部署","已部署",{endedAt:""});
  const unknown=mustFind(f.run("查询",args).acceptances,v=>v.file===fresh.acceptance);
  assert.equal(unknown.sevenDaysAt,null); assert(!unknown.due);
  const openingArgs=[...args,"--card",incoming.card], opening=f.run("开工",openingArgs);
  assert.equal(mustFind(opening.acceptances,v=>v.file===old.acceptance).state,"有反馈");
  assert.deepEqual(opening.changes.filter(c=>c.kind==="结束提醒").map(c=>c.to),[fresh.acceptance]);
  f.apply("开工",opening,openingArgs);
  assert.match(read(old.acceptance),/次日发现新问题/); assert.match(read(pending.acceptance),/^状态：待验/);
  assert.match(read(fresh.acceptance),/^状态：未确认（无反馈）/);
});

test("同一卡未部署的重试不抹掉旧部署；退回和无时间的新部署不借用旧时间",t=>{
  const f=fixture(t), b=f.batch("曾部署"), d=f.execution(b,"earlier",now-days(10)); d.pass();
  const deployedAt=at(now-days(8)), newer=f.execution(b,"retry",now-days(2),{state:"working"});
  d.check("合入","已合入",{detail:JSON.stringify({devAfter:merged})});
  d.check("部署","已部署",{commit:merged,endedAt:deployedAt});
  write(b.acceptance,"状态：待验\nA1. [人工] 确认入口\n");
  const view=()=>f.run("查询",["--acceptance-ready"]).acceptances[0];
  const initial=view(); assert.equal(initial.reason,"部署满七天"); assert.equal(initial.deploymentAt,deployedAt);
  assert.equal(initial.deploymentExecution,d.id); assert.equal(initial.deploymentCommit,merged);
  assert(initial.sources.some(s=>s.file===d.index));
  newer.check("部署","部署失败，已回退");
  assert.equal(view().deploymentAt,deployedAt,"失败的另一次尝试不能抹掉原部署");
  d.check("退回","已退回",{commit:merged,endedAt:at(now-days(1))});
  assert.equal(view().deployment,"已退回"); assert.equal(view().sevenDaysAt,null); assert(!view().due);
  newer.check("部署","已部署",{startedAt:at(now-days(0.75)),endedAt:""});
  assert.equal(view().deploymentExecution,newer.id); assert.equal(view().deploymentAt,null); assert(!view().due);
  doc(join(newer.dir,"status.json"),{executionId:newer.id,state:"completed",loop:{commit}});
  write(b.results,`## ${at(now-days(1))}\n执行：${newer.id}\n版本：${commit}\n部署时间：${at(now-days(1))}\n`);
  assert.equal(view().deploymentAt,null,"同一执行有多次部署，不能用未定位到单次的旧结果补时");
});

for (const failure of ["部署失败，回退也失败","部署失败，未回退"]) test(`较新${failure}不能沿用旧部署的七天时间；下次开工独立`,t=>{
  const f=fixture(t), b=f.batch("旧版仍待验"), first=f.execution(b,"published",now-days(10),{state:"working"}); first.pass();
  first.check("部署","已部署",{endedAt:at(now-days(8))});
  write(b.acceptance,"状态：待验\nA1. [人工] 确认页面\n");
  const newer=f.execution(b,"retry-failed",now-days(2),{state:"working"}); newer.pass();
  // 试合并版本尚未写入合入流水，仍要保留已实际执行的失败尝试。
  newer.check("部署",failure,{commit:merged,endedAt:at(now-days(1))});
  const args=["--acceptance-ready"], p=f.run("查询",args), v=p.acceptances[0];
  assert.equal(v.deployment,failure); assert.equal(v.deploymentExecution,newer.id); assert.equal(v.deploymentCommit,merged);
  assert.equal(v.sevenDaysAt,null); assert(!v.due); assert(!p.changes.some(c=>c.to===b.acceptance));
  assert(v.sources.some(s=>s.file===newer.index && s.line===3));
  const next=f.batch("下一张卡"), opening=f.run("开工",[...args,"--card",next.card]);
  assert.equal(opening.acceptances[0].reason,"同项目下次开工");
  assert(opening.changes.some(c=>c.to===b.acceptance));
});

test("旧部署无时间但退回有时间；更晚已部署版照常计算七天",t=>{
  const f=fixture(t), b=f.batch("两次部署"), older=f.execution(b,"old-without-time",now-days(12)); older.pass();
  older.check("部署","已部署",{endedAt:""});
  const later=f.execution(b,"later-release",now-days(10),{loop:{commit:merged,delivery:{commit:merged}}});
  // 执行乙可以早已开工；它实际开始部署的时刻晚于甲的退回。
  later.check("部署","已部署",{commit:merged,startedAt:at(now-days(8.5)),endedAt:at(now-days(8))});
  write(b.acceptance,"状态：待验\nA1. [人工] 核对最新版本\n");
  const args=["--acceptance-ready"], unknown=f.run("查询",args).acceptances[0];
  assert.equal(unknown.deployment,"部署先后不明"); assert(!unknown.due);
  older.check("退回","已退回",{endedAt:at(now-days(9))});
  const p=f.run("查询",args), v=p.acceptances[0];
  assert.equal(v.deployment,"已部署"); assert.equal(v.deploymentExecution,later.id); assert.equal(v.deploymentCommit,merged);
  assert.equal(v.deploymentAt,at(now-days(8))); assert.equal(v.reason,"部署满七天");
  assert(v.sources.some(s=>s.file===older.index && s.line===4));
  f.apply("查询",p,args);
  assert.match(read(b.acceptance),/^状态：未确认（无反馈）/);
});

test("A 首版后开的 B 不能结束 A 新版的待验提醒",t=>{
  const f=fixture(t), a=f.batch("A 双版本"), first=f.execution(a,"first-A",now-days(10)); first.pass();
  first.check("部署","已部署",{endedAt:at(now-days(9))});
  const b=f.batch("B"); f.execution(b,"next-after-first",now-days(8)).pass();
  const content="状态：待验\n\nA1. [人工] 看新版\n";
  write(a.acceptance,content);
  const args=["--acceptance-ready"], get=()=>f.run("查询",args);
  assert.equal(get().acceptances[0].reason,"同项目下次开工");
  const newer=f.execution(a,"second-A",now-days(2),{loop:{commit:merged,delivery:{commit:merged}}});
  newer.check("部署","已部署",{commit:merged,endedAt:at(now-days(1))});
  const p=get(), v=p.acceptances[0];
  assert.equal(v.deploymentExecution,newer.id); assert.equal(v.deploymentAt,at(now-days(1)));
  assert.equal(v.nextStartAt,null); assert.equal(v.sevenDaysAt,at(now+days(6))); assert(!v.due);
  assert(!p.changes.some(c=>c.to===a.acceptance)); f.apply("查询",p,args); assert.equal(read(a.acceptance),content);
  const c=f.batch("C"); f.execution(c,"next-after-second",now-days(0.5));
  assert.equal(get().acceptances[0].reason,"同项目下次开工");
});

test("试部署合入失败后凭恢复登记沿用上一版；无登记、不同尝试或手工退回不推断",t=>{
  const f=fixture(t), b=f.batch("补偿后的待验"), old=f.execution(b,"old-deployed",now-days(10)); old.pass();
  const oldAt=at(now-days(8)), oldEvidence=join(old.dir,"deploy-old"), marker=join(f.tasks,`.deployed-${hash(f.repo).slice(0,20)}.json`);
  old.check("部署","已部署",{endedAt:oldAt,evidence:[oldEvidence+".log",oldEvidence]});
  const retry=f.execution(b,"merge-failed",now-days(2),{state:"input_required",loop:{wait:"收尾没走完"}});
  const trial=join(retry.dir,"deploy-trial"), trialAt=at(now-days(1)), restoredAt=at(now-days(0.95));
  retry.check("部署","已部署",{commit:merged,endedAt:trialAt,evidence:[trial+".log",trial]});
  retry.check("合入","合入失败");
  retry.check("退回","已退回",{commit:merged,endedAt:restoredAt,evidence:[trial,join(trial,"merge-rollback.log")]});
  retry.check("收尾","失败",{detail:"合入失败，线上已回退",evidence:[trial]});
  const original="状态：待验\n\nA1. [人工] 核对旧版\n";
  write(b.acceptance,original);
  const args=["--acceptance-ready"], get=()=>f.run("查询",args);
  assert.equal(get().acceptances[0].deployment,"已退回"); assert(!get().acceptances[0].due);
  doc(marker,{executionId:old.id,commit,evidenceDir:join(old.dir,"deploy-another"),rollback:"scripts/rollback"});
  assert(!get().acceptances[0].due,"同执行同提交但不是原部署尝试");
  doc(marker,{executionId:old.id,commit,evidenceDir:oldEvidence,rollback:"scripts/rollback"});
  const preview=get(), view=preview.acceptances[0];
  assert.equal(view.deploymentExecution,old.id); assert.equal(view.deploymentAt,oldAt);
  assert.equal(view.reason,"部署满七天"); assert.equal(view.sevenDaysAt,at(now-days(1)));
  assert.deepEqual(view.deploymentFacts.map(d=>d.result).sort(),["已部署","已部署","已退回"].sort());
  assert.deepEqual(view.deploymentRestored?.marker,{file:marker});
  assert.equal(view.deploymentRestored?.trial.line,1); assert.equal(view.deploymentRestored?.rollback.line,3);
  const ledger=read(retry.index); write(retry.index,ledger.replace("merge-rollback.log","manual-rollback.log"));
  assert.equal(get().acceptances[0].deployment,"已退回"); assert(!get().acceptances[0].due);
  assert.equal(read(b.acceptance),original);
  write(retry.index,ledger);
  f.apply("查询",preview,args);
  assert.match(read(b.acceptance),/^状态：未确认（无反馈）/);
});

test("失败且未确认回退的部署使旧登记失效；补偿不能凭登记恢复旧期限",t=>{
  const f=fixture(t), b=f.batch("多次试部署"), old=f.execution(b,"deployed-A",now-days(10));
  const marker=join(f.tasks,`.deployed-${hash(f.repo).slice(0,20)}.json`), oldEvidence=join(old.dir,"deploy-A");
  old.check("部署","已部署",{endedAt:at(now-days(8)),evidence:[oldEvidence+".log",oldEvidence]});
  const bad=f.execution(b,"failed-B",now-days(6),{state:"working"});
  bad.check("部署","部署失败，回退也失败",{commit:"4".repeat(40),endedAt:at(now-days(5))});
  const trial=f.execution(b,"compensated-C",now-days(2),{state:"input_required",loop:{wait:"收尾没走完"}}), trialEvidence=join(trial.dir,"deploy-C");
  trial.check("部署","已部署",{commit:merged,endedAt:at(now-days(1)),evidence:[trialEvidence+".log",trialEvidence]});
  trial.check("合入","合入失败");
  trial.check("退回","已退回",{commit:merged,endedAt:at(now-days(0.9)),evidence:[trialEvidence,join(trialEvidence,"merge-rollback.log")]});
  trial.check("收尾","失败",{detail:"合入失败，线上已回退",evidence:[trialEvidence]});
  doc(marker,{executionId:old.id,commit,evidenceDir:oldEvidence});
  const pending="状态：待验\nA1. [人工] 看页面\n"; write(b.acceptance,pending);
  const args=["--acceptance-ready"], unsafe=f.run("查询",args), view=unsafe.acceptances[0];
  assert.equal(view.deployment,"已退回"); assert.equal(view.deploymentAt,null); assert.equal(view.sevenDaysAt,null); assert(!view.due);
  assert.equal(view.deploymentRestored,undefined);
  assert(view.sources.some(s=>s.file===bad.index && s.line===1));
  assert(view.sources.some(s=>s.file===trial.index && s.line===1));
  assert(view.sources.some(s=>s.file===trial.index && s.line===3));
  f.apply("查询",unsafe,args); assert.equal(read(b.acceptance),pending);
  // 后一次确立的成功部署有自己的时间和登记；失败 B 不再遮蔽它，也不能退回到 A 的时间。
  const reestablished=f.execution(b,"reestablished",now-days(4)), newEvidence=join(reestablished.dir,"deploy-after-B"), fixedAt=at(now-days(3));
  reestablished.check("部署","已部署",{endedAt:fixedAt,evidence:[newEvidence+".log",newEvidence]});
  doc(marker,{executionId:reestablished.id,commit,evidenceDir:newEvidence});
  const restored=f.run("查询",args).acceptances[0];
  assert.equal(restored.deploymentExecution,reestablished.id); assert.equal(restored.deploymentAt,fixedAt);
  assert.equal(restored.sevenDaysAt,at(now+days(4))); assert(!restored.due);
  assert.equal(f.run("查询",args,now+days(4)).acceptances[0].reason,"部署满七天");
});

test("多次试部署按尝试逐对重放；同一提交的两次补偿不混证据目录",t=>{
  const f=fixture(t), b=f.batch("连续试部署"), old=f.execution(b,"known-live",now-days(10)), deployedAt=at(now-days(8));
  const live=join(old.dir,"live-A"), marker=join(f.tasks,`.deployed-${hash(f.repo).slice(0,20)}.json`);
  old.check("部署","已部署",{endedAt:deployedAt,evidence:[live+".log",live]});
  doc(marker,{executionId:old.id,commit,evidenceDir:live});
  write(b.acceptance,"状态：待验\nA1. [人工] 查看部署版本\n");
  const retry=f.execution(b,"same-execution",now-days(4),{state:"input_required"});
  const add = (r:typeof retry, stamp:number, name:string, outcome="已退回", log="merge-rollback.log", wrongDirectory=false) => {
    const dir=join(r.dir,name);
    r.check("部署","已部署",{commit:merged,startedAt:at(stamp),endedAt:at(stamp+3000),evidence:[dir+".log",dir]});
    if (!outcome) return;
    r.check("合入","合入失败");
    const rollback=wrongDirectory ? join(r.dir,"wrong-attempt") : dir;
    r.check("退回",outcome,{commit:merged,startedAt:at(stamp+4000),endedAt:at(stamp+6000),evidence:[rollback,join(rollback,log)]});
    r.check("收尾","失败",{evidence:[dir]});
  };
  add(retry,now-days(3),"trial-1");
  add(retry,now-days(2),"trial-2");
  const last=f.execution(b,"separate-execution",now-days(1.5),{state:"input_required"});
  add(last,now-days(1),"trial-3");
  const args=["--acceptance-ready"], get=()=>f.run("查询",args), ok=get(), view=ok.acceptances[0];
  assert.equal(view.deploymentExecution,old.id); assert.equal(view.deploymentAt,deployedAt);
  assert.equal(view.sevenDaysAt,at(now-days(1))); assert.equal(view.reason,"部署满七天");
  assert.deepEqual(view.deploymentRestored?.pairs.map(p=>[p.trial.file,p.trial.line,p.rollback.file,p.rollback.line]),[
    [retry.index,1,retry.index,3], [retry.index,5,retry.index,7], [last.index,1,last.index,3],
  ]);
  assert.equal(view.deploymentFacts.filter(d=>d.result==="已退回").length,3);
  const valid=read(retry.index);
  for (const problem of ["回退失败","未退回","部署失败未回退","错误目录","普通退回","错误提交","同目录重复尝试","退回时间倒序"] as const) {
    write(retry.index,"");
    add(retry,now-days(3),"trial-1",problem==="回退失败" ? problem : problem==="未退回" ? "" : "已退回",
      problem==="普通退回" ? "manual-rollback.log" : "merge-rollback.log",problem==="错误目录");
    if (["错误提交","部署失败未回退","退回时间倒序"].includes(problem)) {
      const rows=read(retry.index).trim().split("\n").map(line=>JSON.parse(line));
      if (problem==="错误提交") rows[2].commit="4".repeat(40);
      if (problem==="部署失败未回退") { rows[0].result="部署失败，未回退"; rows.splice(1); }
      if (problem==="退回时间倒序") rows[2].endedAt=at(now-days(3));
      jsonl(retry.index,rows);
    }
    add(retry,now-days(2),problem==="同目录重复尝试" ? "trial-1" : "trial-2");
    const rejected=get(), pending=rejected.acceptances[0];
    assert.equal(pending.sevenDaysAt,null,problem); assert(!pending.due,problem); assert.equal(pending.deploymentRestored,undefined,problem);
    assert.equal(pending.deploymentUncertainty,"补偿退回的前序版本无法确认",problem);
    assert(pending.sources.some(s=>s.file===retry.index),problem); assert(pending.sources.some(s=>s.file===last.index),problem);
    assert(!rejected.changes.some(c=>c.to===b.acceptance),problem);
  }
  write(retry.index,valid); f.apply("查询",ok,args);
  assert.match(read(b.acceptance),/结束人工提醒：部署满七天/);
});

test("R1 A9：跨执行试部署区间重叠，不可凭补偿恢复七天期限",t=>{
  const f=fixture(t), b=f.batch("补偿前后重叠"), old=f.execution(b,"live-A",now-days(10));
  const oldEnd=now-days(8), live=join(old.dir,"deployment-A");
  old.check("部署","已部署",{startedAt:at(oldEnd-120_000),endedAt:at(oldEnd),evidence:[live+".log",live]});
  const retry=f.execution(b,"trial-B",now-days(9),{state:"input_required"}), trial=join(retry.dir,"deployment-B");
  const marker=join(f.tasks,`.deployed-${hash(f.repo).slice(0,20)}.json`);
  doc(marker,{executionId:old.id,commit,evidenceDir:live});
  const original="状态：待验\n\nA1. [人工] 核对旧版\n"; write(b.acceptance,original);
  const get = (start?: number) => {
    write(retry.index,"");
    retry.check("部署","已部署",{commit:merged,startedAt:start === undefined ? "" : at(start),endedAt:at(oldEnd+60_000),evidence:[trial+".log",trial]});
    retry.check("合入","合入失败");
    retry.check("退回","已退回",{commit:merged,startedAt:at(oldEnd+70_000),endedAt:at(oldEnd+80_000),evidence:[trial,join(trial,"merge-rollback.log")]});
    return f.run("查询",["--acceptance-ready"]);
  };
  for (const start of [oldEnd-60_000, undefined]) {
    const preview=get(start), view=preview.acceptances[0];
    assert.equal(view.sevenDaysAt,null); assert(!view.due); assert(!view.deploymentRestored);
    assert(!preview.changes.some(c=>c.kind==="结束提醒"));
    assert([old.index,retry.index].every(file=>view.sources.some(s=>s.file===file && s.line===1)));
    assert.equal(read(b.acceptance),original);
  }
  const touching=get(oldEnd).acceptances[0];
  assert.equal(touching.deploymentExecution,old.id); assert.equal(touching.sevenDaysAt,at(oldEnd+days(7)));
  assert.equal(touching.reason,"部署满七天");
});

test("部署缺完成时间时，仅用后续收尾证明下次开工，不推算七天",t=>{
  const f=fixture(t), b=f.batch("缺部署时间"), r=f.execution(b,"unknown-time",now-days(12)); r.pass();
  // 较早的一次收尾在本次部署之前，不能拿它证明随后开的卡更晚。
  r.check("收尾","通过",{endedAt:at(now-days(11))});
  r.check("部署","已部署",{startedAt:at(now-days(9)),endedAt:""});
  r.check("收尾","通过",{endedAt:at(now-days(8))});
  const beforeFinish=f.batch("先开的卡"); f.execution(beforeFinish,"while-deploying",now-days(8.5));
  const pending="状态：待验\nA1. [人工] 核对版本\n"; write(b.acceptance,pending);
  const args=["--acceptance-ready"], early=f.run("查询",args).acceptances[0];
  assert(!early.due); assert.equal(early.nextStartAt,null);
  const later=f.batch("收尾后开工"), next=f.execution(later,"after-finish",now-days(6));
  const plan=f.run("查询",args), view=plan.acceptances[0];
  assert.equal(view.deploymentAt,null); assert.equal(view.sevenDaysAt,null);
  assert.equal(view.nextStartAt,at(now-days(6))); assert.equal(view.reason,"同项目下次开工");
  assert(view.sources.some(s=>s.file===r.index && s.line===5));
  assert(view.sources.some(s=>s.file===join(next.dir,"task.json")));
  assert(plan.changes.some(c=>c.to===b.acceptance && c.kind==="结束提醒"));
  f.apply("查询",plan,args);
  assert.match(read(b.acceptance),/结束人工提醒：同项目下次开工/);
});
