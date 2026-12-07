import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { coordinate } from "../tools/coordinate.ts";
import { days } from "../tools/coordination/files.ts";
import { knowledgeSections } from "../src/core/knowledge-format.ts";
import { at, before, commit, fixture, now, write } from "./coordinate-fixture.ts";

type Fixture = ReturnType<typeof fixture>;
type Batch = ReturnType<Fixture["batch"]>;
const minute = 60_000;

// 不生成 task/status/checks 投影，确保新读数真的来自账本。
function ledger(f: Fixture, batch: Batch, id: string, started: number, options: {profile?: string; repo?: string; batchIds?: string[]; deps?: string[]} = {}) {
  const dir = join(f.tasks,id), file = join(dir,"ledger.jsonl");
  const task = {executionId:id,repo:options.repo ?? f.repo,card:batch.card,createdAt:at(started),profile:options.profile,
    profileDefinition:{knowledge:["也不是 profile"]}};
  write(file,JSON.stringify({type:"开工",n:1,at:at(started),task,batch:options.batchIds ?? [id],deps:options.deps})+"\n");
  let n=1;
  const fact = (row: Record<string,unknown>, offset: number) => {
    const next = {...row,n:++n,at:at(started+offset)};
    appendFileSync(file,JSON.stringify(next)+"\n");
    return next.n;
  };
  const retest = (offset: number, duration: number, sha = commit) => {
    const ref = fact({type:"开始",step:"复测",sha},offset);
    fact({type:"复测",ref,sha,result:"通过",check:{result:"通过",durationMs:1}},offset+duration);
  };
  const review = (round: number, must: number, offset: number, sha = commit) => fact({type:"评审",sha,key:sha,
    check:{result:must ? "必修" : "通过"},value:{round,items:Array.from({length:must},(_,i)=>`必修 ${i+1}`)}},offset);
  return {id,file,fact,retest,review};
}

function threeRounds(f: Fixture, b: Batch, id: string, started: number) {
  const e = ledger(f,b,id,started);
  for (const [i,must] of [12,9,0].entries()) {
    const offset = (1+15*i)*minute, sha = [before,"5".repeat(40),commit][i];
    e.retest(offset,10*minute,sha);
    e.review(i+1,must,offset+11*minute,sha);
  }
  e.fact({type:"完成",sha:commit},50*minute);
  e.fact({type:"合入",sha:commit,result:"成功",check:{result:"已合入"}},51*minute);
  return e;
}

function roundsOf(f: Fixture, id: string, args: string[] = []) {
  const e = f.run("开工",args).previous?.executions.find(r=>r.execution===id);
  assert(e && "rounds" in e,`上一批缺账本读数：${id}`);
  return e.rounds;
}

test("A1：开工从账本显示 3 轮评审、首轮 12 条必修、3 次复测共 30 分钟",t=>{
  const f = fixture(t), b = f.batch("三轮"), incoming = f.batch("待开工"), e = threeRounds(f,b,"three-rounds",now-days(1));
  assert.deepEqual(roundsOf(f,e.id,["--card",incoming.card]),{reviewRounds:3,firstRoundMustFix:12,retestCount:3,
    retestDurationMs:30*minute,outcome:"已合入"});
});

test("A2：三轮而无单，只提醒且不改变开工阻塞项和门禁 ok",t=>{
  const f = fixture(t), b = f.batch("三轮无单");
  const gate = () => {
    const g = coordinate(f.args("门禁"),now);
    assert(typeof g!=="string" && "ok" in g);
    return g.ok;
  };
  const before = f.run("开工"), ok = gate();
  const e = threeRounds(f,b,"missing-issue",now-days(1)), after = f.run("开工");
  assert.deepEqual(after.roundIssueChecks?.map(r=>[r.id,r.issue,r.reminder]),[[e.id,null,"评审 ≥3 轮或停掉、还没建单"]]);
  assert.deepEqual(after.blocked,before.blocked);
  assert.equal(after.readyToLaunch,before.readyToLaunch);
  assert.equal(ok,true);
  assert.equal(gate(),ok);
  assert(!existsSync(join(f.repo,".dev-loop-coord")),"提醒只读，未写线索或汇总文件");
});

test("A3：问题单正文引用执行编号，移入历史后仍不提醒",t=>{
  const f = fixture(t), e = threeRounds(f,f.batch("三轮归档"),"referenced-exec",now-days(1));
  const here = join(f.repo,"issues");
  write(join(here,`【bug】${e.id}.md`),`# ${e.id}\n\n## 环境与证据\n这是另一个执行：${e.id}-extra。\n`);
  const current = () => f.run("开工").roundIssueChecks?.find(r=>r.id===e.id);
  assert(current()?.reminder,"文件名、一级标题及另一编号都不算正文引用");
  const path = write(join(here,"【req】评审未收敛.md"),`# 【req】评审未收敛\n\n## 环境与证据\n执行「${e.id}」三轮通过，原因待排查。\n`);
  assert.equal(current()?.issue?.file,path);
  assert.equal(current()?.reminder,undefined);
  const archived = join(here,"【history】","【req】评审未收敛.md");
  mkdirSync(dirname(archived)); renameSync(path,archived);
  assert.equal(current()?.issue?.file,archived);
  assert.equal(current()?.reminder,undefined);
});

test("A4：首轮通过显示 1 轮和 0 条必修，不提醒",t=>{
  const f = fixture(t), e = ledger(f,f.batch("顺利"),"one-round",now-days(1));
  e.retest(minute,minute);
  e.review(1,0,3*minute);
  assert.deepEqual(roundsOf(f,e.id),{reviewRounds:1,firstRoundMustFix:0,retestCount:1,retestDurationMs:minute,outcome:"进行中"});
  assert.deepEqual(f.run("开工").roundIssueChecks,[]);
});

test("A5：一轮后停止或放弃也提醒，续跑和 30 天外的旧停止不提醒",t=>{
  const f = fixture(t), b = f.batch("停止"), stop = ledger(f,b,"stopped",now-days(1));
  stop.review(1,1,minute); stop.fact({type:"停",result:"已停止"},2*minute);
  const abandoned = ledger(f,b,"abandoned",now-days(35));
  abandoned.review(1,1,minute); abandoned.fact({type:"停",result:"已放弃"},days(6));
  const old = ledger(f,b,"old-stop",now-days(32)); old.fact({type:"停",result:"已停止"},minute);
  const resumed = ledger(f,b,"resumed",now-days(2)), resumeStop = resumed.fact({type:"停",result:"已停止"},minute);
  resumed.fact({type:"答复",resumeStop},2*minute);
  assert.equal(roundsOf(f,stop.id).outcome,"已停止");
  assert.equal(roundsOf(f,resumed.id).outcome,"进行中");
  assert.deepEqual(f.run("开工").roundIssueChecks?.map(r=>[r.id,r.reviewRounds,r.outcome,r.issue]),[
    [abandoned.id,1,"已放弃",null],[stop.id,1,"已停止",null]
  ]);
});

test("A5 回归：前置停止或放弃沿依赖传播，续跑解除；开工、月报和缺单提醒一致",t=>{
  const f = fixture(t), started = now-days(1), batchIds = ["exec-a","exec-b","exec-c"];
  const a = ledger(f,f.batch("前置"),batchIds[0],started,{batchIds});
  const b = ledger(f,f.batch("后置"),batchIds[1],started,{batchIds,deps:[a.id]});
  ledger(f,f.batch("间接依赖"),batchIds[2],started,{batchIds,deps:[b.id]});
  const checkOutcomes = (want: string[])=>{
    const opening = f.run("开工"), m = f.run("月报").month?.snapshot;
    assert.deepEqual(opening.previous?.executions.map(e=>[e.execution,"rounds" in e && e.rounds.outcome]),batchIds.map((id,i)=>[id,want[i]]));
    assert.deepEqual(m?.executions.map(e=>[e.id,e.rounds.outcome]),batchIds.map((id,i)=>[id,want[i]]));
    assert.deepEqual(opening.roundIssueChecks?.map(e=>[e.id,e.outcome,e.reviewRounds,e.issue,!!e.reminder]),
      batchIds.flatMap((id,i)=>want[i]==="进行中" ? [] : [[id,want[i],"无记录",null,true]]));
  };
  const stop = a.fact({type:"停",result:"已停止"},minute);
  b.fact({type:"续跑"},2*minute); // 后置自己续跑不能解除前置的停止。
  checkOutcomes(["已停止","已停止","已停止"]);
  a.fact({type:"答复",resumeStop:stop},3*minute);
  checkOutcomes(["进行中","进行中","进行中"]);
  a.fact({type:"停",result:"已停止"},4*minute);
  a.fact({type:"续跑"},5*minute);
  checkOutcomes(["进行中","进行中","进行中"]);
  a.fact({type:"停",result:"已放弃"},6*minute);
  checkOutcomes(["已放弃","已停止","已停止"]);
});

test("A6：月报按 profile 汇总两张后端卡平均 2 轮，并列出当月新生效规则",t=>{
  const f = fixture(t), b = f.batch("当月"), solo = ledger(f,b,"backend-one",now-days(2),{profile:"后端"});
  solo.review(1,0,minute);
  const multi = ledger(f,b,"backend-three",now-days(1),{profile:"后端"});
  multi.review(1,12,minute); multi.review(2,9,2*minute); multi.review(3,0,3*minute);
  ledger(f,b,"untyped",now-days(3)).review(1,0,minute);
  ledger(f,b,"last-month",now-days(31),{profile:"后端"}).review(1,0,minute);
  const knowledge = join(f.repo,"docs/knowledge");
  write(join(knowledge,"index.md"),"# 项目知识\n");
  const rule = (folder: string,id: string,status: string,updatedAt: string) => write(join(knowledge,folder,`${id}.md`),
    `---\nid: ${id}\ncardTypes: [后端]\nstatus: ${status}\nupdatedAt: ${updatedAt}\n---\n\n`+knowledgeSections.map(s=>`## ${s}\n\n正文。\n\n`).join(""));
  const active = rule("rules","BACKEND-NEW","🟢生效","2026-11-10");
  rule("rules","BACKEND-OLD","🟢生效","2026-10-31");
  rule("practice","BACKEND-TRIAL","🟡待验证","2026-11-12");
  const p = f.run("月报",["--month","2026-11"]), report = p.month?.snapshot;
  assert(report);
  assert.deepEqual(report.executions.map(r=>[r.id,r.profile,r.rounds.reviewRounds]),[
    ["untyped",undefined,1],[solo.id,"后端",1],[multi.id,"后端",3]
  ]);
  assert.deepEqual(report.profiles,[{profile:"后端",count:2,averageReviewRounds:2,averageFirstRoundMustFix:6}]);
  assert.deepEqual(report.newActiveRules.filter(c=>c.repo===f.repo),[{id:"BACKEND-NEW",repo:f.repo,updatedAt:"2026-11-10",source:{file:active}}]);
  assert(!existsSync(join(f.repo,".dev-loop-coord")));
});

test("A7：旧账本无评审或复测缺开始，缺项显示无记录而不是零或小计",t=>{
  const f = fixture(t), e = ledger(f,f.batch("旧账本"),"old-book",now-days(1),{profile:"后端"});
  e.retest(minute,minute);
  e.fact({type:"复测",ref:80,check:{result:"通过",durationMs:minute}},3*minute);
  e.fact({type:"开始",step:"复测"},4*minute); // 尚未登记结论。
  const want = {reviewRounds:"无记录",firstRoundMustFix:"无记录",retestCount:2,retestDurationMs:"无记录",outcome:"进行中"};
  assert.deepEqual(roundsOf(f,e.id),want);
  const report = f.run("月报").month?.snapshot;
  assert.deepEqual(report?.executions[0].rounds,want);
  assert.deepEqual(report?.profiles,[{profile:"后端",count:1,averageReviewRounds:"无记录",averageFirstRoundMustFix:"无记录"}]);
});

test("同次投递多张卡都进上一批；评审重试和同轮复核不重复计数",t=>{
  const f = fixture(t), ids = ["first-card","second-card"];
  const a = ledger(f,f.batch("卡甲"),ids[0],now-days(1),{batchIds:ids});
  const b = ledger(f,f.batch("卡乙"),ids[1],now-days(1),{batchIds:ids});
  a.fact({type:"评审",kind:"重试",check:{result:"失败"}},minute);
  const of = a.review(1,2,2*minute);
  a.fact({type:"评审",check:{result:"通过"},sha:commit,key:commit,value:{round:1,recheck:{of},items:[],itemNumbers:[]}},3*minute);
  a.review(1,0,4*minute);
  b.review(1,0,5*minute);
  assert.deepEqual(f.run("开工").previous?.executions.map(r=>r.execution),ids);
  assert.equal(roundsOf(f,a.id).reviewRounds,1);
  assert.equal(roundsOf(f,a.id).firstRoundMustFix,2);
});
