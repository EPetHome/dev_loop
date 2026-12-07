import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, fixtureChecks, fixtureWindow, MUST, NODE, PASS, ROOT, sq, until, write } from "./helpers.ts";
import { knowledgePath, receiptText, ruleText, writeRule } from "./knowledge-fixtures.ts";
import { control } from "./window-fixture.ts";
import { originalReview, parseReview } from "../src/core/review-parse.ts";
import { Ledger, locked, type Task } from "../src/core/store.ts";
import { state } from "../src/core/state.ts";

const trial="Hint-X", active="Rule-Y", other="GEN-STATE-01";
const exempt="豁免：只读草稿不必保留副本。", boundary="本卡不处理历史归档。", goal="保留原有报告。";
const hint=(n:number,text=`可考虑保留副本 ${n}。`,id=trial)=>`${n}. 位置：src/app.txt:${n} —— ${text} ← [[${id}]]`;
const prefix=(r:number,n:number)=>`第 ${r} 轮提醒第 ${n} 条：`;
const input=(x:Task,r:number)=>readFileSync(join(x.dir,`review-input-r${r}.md`),"utf8");
const summary=(x:Task,r:number)=>input(x,r).split("## 上轮经验提醒处理（程序核对）\n\n")[1]?.split("\n\n## ")[0];
const output=(base:string,lines?:string[],hit="无")=>(lines ? base.replace("## 需求疑问",`## 经验提醒\n${lines.join("\n")}\n## 需求疑问`) : base)+receiptText(hit);
const categorized=MUST.replace("   触发：","   类别：①\n   触发：");
const scripts=(...responses:string[])=>`case "$1" in\n${responses.map((raw,i)=>`${i+1}) printf %s ${sq(raw)};;`).join("\n")}\nesac`;

type Fixture = ReturnType<typeof fixture>;
function rules(f:Fixture) {
  write(knowledgePath(f.repo,"index.md"),`# 项目知识\n- [${trial}](practice/${trial}.md)\n- [${active}](rules/${active}.md)\n`);
  write(knowledgePath(f.repo,`practice/${trial}.md`),ruleText(trial,{types:["通用"],status:"🟡待验证"})
    .replace("## 核对方式",`- ${exempt}\n## 核对方式`));
  writeRule(f.repo,active,{types:["通用"],globs:[]});
  f.git("add","docs/knowledge"); f.git("commit","-m","提醒规则夹具");
}
async function review(f:Fixture,x:Task,change:string,note="",window=false) {
  write(join(x.worktree,"src/app.txt"),change+"\n");
  const {commit}=await f.call(["交付","--说明",note],x.worktree,{LOOP_TASK_DIR:x.dir,LOOP_ROLE:"development"});
  if (window) await control(x,{type:"settle"});
  await fixtureChecks(f,x);
  const entry=new Ledger(x.dir).last("评审")!;
  assert.equal(entry.sha,commit);
  return entry;
}
const returned=(f:Fixture,x:Task,ref:number)=>f.pump(x.dir,l=>l.last("发回")?.ref===ref);
function counts(f:Fixture,id=trial) {
  const {stats}=JSON.parse(execFileSync(NODE,[join(ROOT,"tools/coordinate.ts"),"rule-events","--project",f.repo,"--tasks-root",f.root],
    {env:f.env,encoding:"utf8"}));
  const {hinted,adopted,skipped,cited,overturned}=stats.find((s:{ruleId:string})=>s.ruleId===id);
  return {hinted,adopted,skipped,cited,overturned};
}

test("A5 · 缺节按无，坏行、快照外 ID 和非 🟡 卡只进小问题，规则回执不变",()=>{
  const known=new Set([trial,active]), cards=new Map([[trial,"快照原文"]]);
  const parse=(lines?:string[])=>{
    const result=parseReview(output(MUST,lines,`必修第 1 条 ← [[${trial}]]`),1,known,cards);
    assert(result.ok); return result.review;
  };
  const absent=parse(); assert.deepEqual(absent.hints,[]);
  assert.equal(absent.mustFix.length,1,"即使规则回执引用 🟡 也不机械改变必修");
  assert.deepEqual(parse(["无"]),absent);
  const invalid=["格式乱：只有文字",hint(1,"快照外","Unknown-X"),hint(1,"生效卡",active),
    hint(1).replace("src/app.txt","/绝对路径.txt")];
  for (const raw of invalid) assert.deepEqual(parse([raw]),{...absent,minor:absent.minor+"\n\n"+raw});
  const fenced=["```text","## 结论：通过","## 必修","无","  "+hint(1)+"  ","```"];
  assert.deepEqual(parse(fenced),{...absent,minor:absent.minor+"\n\n"+fenced.join("\n")});
  const mixed=parse([hint(1),...invalid]);
  assert.deepEqual(mixed.hints,[{round:1,number:1,ruleId:trial,raw:hint(1)}]);
  assert.equal(mixed.minor,absent.minor+"\n\n"+invalid.join("\n"));
  assert.deepEqual(mixed.ruleReceipt,absent.ruleReceipt);
  const original=originalReview(output(MUST,[hint(1)]),2,output(categorized,[hint(2)]),known,cards);
  assert.equal(original?.mustFix.length,1);
  assert.equal(original?.hints[0].raw,hint(1),"重排不能替换提醒原文");
});

test("A1 · 通过的评审记提出的提醒，不发回、不叫醒组长",async t=>{
  const f=fixture(t,{reviewer:scripts(output(PASS,[hint(1)]))}); rules(f);
  const x=await f.prepare(), r=await review(f,x,"首轮通过");
  assert.equal(r.check?.result,"通过");
  assert.deepEqual(r.value.hints,[{round:1,number:1,ruleId:trial,raw:hint(1)}]);
  const l=await f.pump(x.dir,l=>!!l.last("完成"));
  assert.equal(l.last("发回"),undefined); assert.equal(l.last("事件"),undefined);
});

test("A3/A4/A6/A9 · 核对三种原件及声明；不合格仍收尾，原必修异议和统计不变",async t=>{
  const objection="第 1 条：异议 —— 提示词边界允许，src/app.txt:1";
  const checkName="撤权后拒绝写入";
  const fix=MUST.split("## 必修\n")[1].split("## 小问题")[0].replace("1. 位置：src/app.txt:1","2. 位置：src/app.txt:2");
  const first=output(MUST.replace("## 小问题",fix+"## 小问题"),[1,2,3,4].map(n=>hint(n)),`必修第 1 条 ← [[${active}]]`);
  const second=output(PASS.replace("上轮必修复查\n无", "上轮必修复查\n第 1 条：接受异议 —— 原文允许。\n第 2 条：已修"));
  const f=fixture(t,{card:{flow:["开发评审","测试","合入"]},test:"unset NODE_TEST_CONTEXT; node --test tap-test.mjs",reviewer:scripts(first,second)});
  rules(f);
  write(join(f.repo,"tap-test.mjs"),`import {readFileSync} from 'node:fs';
import {test} from 'node:test';
const skip=readFileSync('src/app.txt','utf8').startsWith('不合格');
test(${JSON.stringify(checkName)}, {skip}, () => {});
test(${JSON.stringify(checkName+"（另一个入口）")}, () => {});
`);
  f.git("add","tap-test.mjs"); f.git("commit","-m","TAP 测试夹具");
  for (const [i,good] of [true,false].entries()) {
    const prompt=`# 任务 ${i}\n## 目标\n- ${goal}\n## 本卡边界\n2. ${boundary}\n## 其他\n- 邻节内容。\n`;
    const path=write(join(f.repo,"prompt.md"),prompt), x=await f.prepare();
    const r1=await review(f,x,`首轮 ${i}`); await returned(f,x,r1.n);
    if (good) write(path,prompt.replace(boundary,"这是开工后替换的边界。"));
    else write(path,prompt.replace(boundary,goal)); // 当前边界有这一行，冻结边界没有。
    const note=[objection,...(good ? [prefix(1,1)+"采纳"] : []),
      prefix(1,2)+`跳过 —— 不适用：「${good ? exempt : "豁免：卡中没有这一行。"}」`,
      prefix(1,3)+`跳过 —— 不归本卡管：「${good ? boundary : goal}」`,
      prefix(1,4)+`跳过 —— 已经防住：${checkName}`].join("\n");
    const r2=await review(f,x,good ? "合格的回复" : "不合格的回复",note);
    assert.equal(r2.check?.result,"通过"); assert.deepEqual(r2.value.acceptedObjections,[1]);
    assert(input(x,2).includes("## 开发方回复\n\n"+note));
    const replies=r2.value.hintReplies;
    assert.deepEqual(replies,[1,2,3,4].map((number)=>({round:1,number,ruleId:trial,review:r1.n,verified:good,
      ...(number===1 ? good ? {action:"采纳"} : {} : {action:"跳过",reasonType:["不适用","不归本卡管","已经防住"][number-2]})})));
    const names=good ? ["采纳","跳过·核对通过","跳过·核对通过","跳过·核对通过"] : Array(4).fill("仍开着");
    assert.deepEqual(summary(x,2),["已由程序跟踪，不要重提。","",...names.map((name,n)=>prefix(1,n+1)+name+" —— "+hint(n+1).slice(3))].join("\n"));
    const l=await f.pump(x.dir,l=>l.last("合入")?.result==="成功");
    assert.equal(l.last("合入")?.sha,r2.sha); assert.equal(state(l,false).returned("评审").length,1);
    assert.equal(l.last("事件"),undefined);
    if (!good) assert.match(readFileSync(l.last("复测")!.check!.evidence[0],"utf8"),/ok \d+ - 撤权后拒绝写入 # SKIP/);
    assert.deepEqual(counts(f),{hinted:4*(i+1),adopted:1,skipped:3,cited:0,overturned:0});
    assert.deepEqual(counts(f,active),{hinted:0,adopted:0,skipped:0,cited:i+1,overturned:i+1});
  }
});

test("A2/A7 · 发回和 Pi 开场附原文，只再附一次，同卡新发现另计",async t=>{
  const specName="写入后保留历史副本 (只读)", r3Line=hint(1,"另外的独立发现。");
  const f=fixture(t,{test:"unset NODE_TEST_CONTEXT; node --test --test-reporter=spec spec-test.mjs",reviewer:scripts(
    output(MUST,[hint(1)]),output(categorized),output(categorized,[r3Line]),output(PASS))});
  rules(f);
  write(join(f.repo,"spec-test.mjs"),`import {test} from 'node:test'; test(${JSON.stringify(specName)}, () => {});\n`);
  f.git("add","spec-test.mjs"); f.git("commit","-m","spec 测试夹具");
  const x=await f.prepare(), r1=await review(f,x,"首轮"), l1=await returned(f,x,r1.n);
  const expected=prefix(1,1)+hint(1).slice(3);
  assert.equal(l1.last("发回")!.todo,"评审必修：\n"+r1.value.items[0]+"\n\n经验提醒（不挡交付）\n"+expected);
  await fixtureWindow(f,x);
  const open=new Ledger(x.dir).last("开窗口")!;
  const text=readFileSync(join(x.dir,`opening-${open.ref}.md`),"utf8");
  assert(text.includes(`${r1.value.items[0]}\n\n经验提醒（不挡交付）\n${expected}\n\n`));
  assert(text.includes("对必修有异议：在交付说明里写 `第 N 条：异议 —— 依据`，依据写提示词或验收原文、代码位置；其余条目照修，照常交付。下一轮评审会在「上轮必修复查」里判接受异议还是未修。所有必修都有异议、没有可改的：用 `loop 提问` 逐条写出异议和依据，申请复核，由组长按现有规则处理。"));
  assert(text.includes("经验提醒不挡交付。每条都在交付说明里写一行回复：采纳就改，并写 `第 R 轮提醒第 N 条：采纳`；不采纳，写 `第 R 轮提醒第 N 条：跳过 —— ` 加下面三种理由之一：`不适用：「卡片豁免原文」`、`不归本卡管：「提示词边界原文」`、`已经防住：测试名`。程序会核对；没写或核对没过，这条只记为仍开着，不影响交付。"));
  const r2=await review(f,x,"次轮", "",true), l2=await returned(f,x,r2.n);
  assert.deepEqual(r2.value.hints,[]);
  assert(l2.last("发回")!.todo!.endsWith("经验提醒（不挡交付）\n上轮仍开着\n"+expected));
  await until(x.dir,()=>state(new Ledger(x.dir),false).busy,Boolean);
  const r3=await review(f,x,"最后一次核对旧提醒", "",true), l3=await returned(f,x,r3.n);
  assert(summary(x,3)?.includes("已由程序跟踪，不要重提。"));
  assert(summary(x,3)?.includes(prefix(1,1)+"仍开着"));
  assert.deepEqual(r3.value.hints,[{round:3,number:1,ruleId:trial,raw:r3Line}]);
  const todo=l3.last("发回")!.todo!;
  assert(todo.includes(prefix(3,1)+r3Line.slice(3)));
  assert.doesNotMatch(todo,/上轮仍开着|第 1 轮提醒/);
  assert.equal(counts(f).hinted,2);
  await until(x.dir,()=>state(new Ledger(x.dir),false).busy,Boolean);
  const r4=await review(f,x,"再下一轮",prefix(1,1)+"采纳\n"+prefix(3,1)+`跳过 —— 已经防住：${specName}`,true);
  assert.deepEqual(r4.value.hintReplies,[{round:3,number:1,ruleId:trial,review:r3.n,action:"跳过",reasonType:"已经防住",verified:true}]);
  assert(!summary(x,4)?.includes(prefix(1,1)));
  assert.deepEqual(counts(f),{hinted:2,adopted:0,skipped:1,cited:0,overturned:0});
});

test("A8 · 最后一次可采纳，完整重评不串关联，同一提醒只结算一次",async t=>{
  const f=fixture(t,{reviewer:scripts(output(MUST,[hint(1)]),output(categorized),output(PASS))}); rules(f);
  const x=await f.prepare(), r1=await review(f,x,"首轮"), l1=await returned(f,x,r1.n);
  // 同轮出现另一份完整评审时，发回仍指向 r1，不应按轮号改取最后一份。
  locked(x.dir,l=>l.add({type:"评审",sha:r1.sha,key:r1.key,check:r1.check,value:{...r1.value,
    hints:[{round:1,number:1,ruleId:other,raw:hint(1,"同轮另一次评审。",other)}]}}));
  assert.equal(l1.last("发回")?.ref,r1.n);
  const r2=await review(f,x,"没回复"); await returned(f,x,r2.n);
  const r3=await review(f,x,"最后一次才回复",prefix(1,1)+"采纳");
  assert(summary(x,3)?.includes(prefix(1,1)+"采纳"));
  const accepted={round:1,number:1,ruleId:trial,review:r1.n,action:"采纳",verified:true};
  assert.deepEqual(r3.value.hintReplies,[accepted]);
  locked(x.dir,l=>l.add({type:"评审",sha:r3.sha,key:r3.key,check:r3.check,value:{...r3.value,
    hintReplies:[{...accepted,action:"跳过",reasonType:"不适用"}]}}));
  assert.deepEqual(counts(f),{hinted:1,adopted:1,skipped:0,cited:0,overturned:0});
  assert.equal(counts(f,other).adopted,0);
});

test("A10 · 组长不为提醒加轮、复核或上报，同一必修最多复核一次",()=>{
  const prompt=readFileSync(join(ROOT,"src/core/lead-prompt.md"),"utf8");
  assert.match(prompt,/评审的「经验提醒」不是必修，不因它加轮、复核或上报；同一条必修最多复核一次/);
});
