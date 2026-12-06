import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { buildRecheckInput, parseRecheckReply, recheckResult } from "../src/core/recheck.ts";
import { success } from "../src/core/state.ts";
import { type Entry } from "../src/core/store.ts";
import { digest } from "../src/infra/files.ts";
import { deliver, fixture, MUST, sq, write } from "./helpers.ts";

const at="2026-12-06T10:00:00.000Z", acceptanceLine="A1. 操作：读取结果  \r\n";
const acceptance="A10. 不选的验收\r\n"+acceptanceLine+"预期：不选的续行\r\n";
const prompt="第一行不选\r\n  任务单第二行  \r\n任务单第三行\r\n第四行不选\r\n";
const originals=new Map([[digest(prompt),prompt],[digest(acceptance),acceptance]]);
const items=Object.freeze(["原第 2 条：必须保持原文","  原第 3 条\n保留换行  ","原第 4 条：保留标点。"]);
const numbers=Object.freeze([2,3,4]);
const review=(blocker?:string):Entry=>({n:10,at,type:"评审",step:"评审",blocker,value:{items,itemNumbers:numbers},
  check:{step:"评审",commit:"reviewed",tree:"reviewed-tree",attempt:"retest-attempt",result:"必修",evidence:["original-review.md"],detail:items.join("\n"),
    startedAt:at,endedAt:at,durationMs:0,promptHash:digest(prompt),acceptanceHash:digest(acceptance)}});

test("A4 · 复核输入按原编号，只贴选中的必修、验收和答复原文",()=>{
  const answer="  答复原文  \n", rows:Entry[]=[{n:11,at,type:"答复",text:answer},{n:12,at,type:"答复",text:"未选答复"}];
  const source={review:review(),rows,originals}, selection={items:[2],acceptance:["A1"],answers:[11],reason:"组长文字不进材料"};
  assert.equal(buildRecheckInput(source,selection),[
    `### 必修第 2 条\n\n\`\`\`\n${items[0]}\n\`\`\``,
    `### 验收 A1\n\n\`\`\`\n${acceptanceLine}\`\`\``,
    `### 答复 #11\n\n\`\`\`\n${answer}\`\`\``
  ].join("\n\n"));
  assert.throws(()=>buildRecheckInput(source,{items:[1]}),/没有原编号 1/);
  assert.throws(()=>buildRecheckInput(source,{items:[2],acceptance:["A"]}),/没有选中的编号/);
});

test("复核输入 · 编号 0、绑定版行段与开发异议原文",()=>{
  const blocker="- 阻断：是否保留旧入口？", stopped="停下时的话", question="质疑原文\n```\n仍是数据\n```";
  const rows:Entry[]=[{n:9,at,type:"疑问",text:"评审前的提问"},{n:11,at,type:"窗口",status:"闲",text:stopped},
    {n:12,at,type:"疑问",text:"较早的评审后提问"},{n:13,at,type:"疑问",text:question},{n:14,at,type:"窗口",status:"忙",text:"忙时原文"}];
  const source={review:review(blocker),rows,originals}, input=buildRecheckInput(source,{items:[0],objection:true,
    ranges:[{file:"任务单",from:2,to:3},{file:"验收",from:2,to:2}]});
  assert(input.includes(blocker));
  assert(input.includes("  任务单第二行  \r\n任务单第三行\r\n"));
  assert(input.includes(acceptanceLine));
  assert(input.includes("````\n"+question+"\n````"));
  assert.doesNotMatch(input,/不选|停下时的话|较早|忙时原文|评审前的提问/);
  assert.match(buildRecheckInput({...source,rows:rows.slice(0,2)},{items:[0],objection:true}),/开发异议 #11[\s\S]*停下时的话/);
  assert.throws(()=>buildRecheckInput(source,{items:[2],answers:[13]}),/没有选中的答复行/);
  assert.throws(()=>buildRecheckInput(source,{items:[2],ranges:[{file:"任务单",from:2,to:5}]}),/行段越界/);
  const wrongVersion=new Map([[digest(prompt),"后改版本"]]);
  assert.throws(()=>buildRecheckInput({...source,originals:wrongVersion},{items:[2],ranges:[{file:"任务单",from:1,to:1}]}),/评审绑定的任务单原文/);
});

const dismiss=(n:number)=>`第 ${n} 条：不成立 —— 原文已明确。`;
function outcome(row:Entry,selected:readonly number[],reply:string) {
  const result=recheckResult(row,selected,reply);
  if (result.ok===false) assert.fail(result.error);
  return result.outcome;
}

test("A5 · 部分撤掉保留原文与编号，全部撤掉才通过，阻断撤掉待重评",()=>{
  const original=review(), partial=outcome(original,[2],dismiss(2));
  assert.equal(partial.result,"必修");
  assert.deepEqual(partial.value,{items:items.slice(1),itemNumbers:[3,4],recheck:{of:10,removed:[2]}});
  assert.deepEqual(partial.check,{...original.check,result:"必修",detail:items.slice(1).join("\n")});
  const next={...original,...partial,n:11}, chained=outcome(next,[4],dismiss(4));
  assert.deepEqual(chained.value,{items:[items[1]],itemNumbers:[3],recheck:{of:11,removed:[4]}});

  const all=outcome(original,numbers,[4,2,3].map(dismiss).join("\r\n"));
  assert.equal(all.check?.result,"通过");
  assert.deepEqual(all.value,{items:[],itemNumbers:[],recheck:{of:10,removed:[2,3,4]}});
  const blocker="- 阻断：是否保留旧入口？", blocked=review(blocker);
  assert.deepEqual(outcome(blocked,[0],dismiss(0)),{result:"待重评",value:{recheck:{of:10,removed:[0]},rereview:true}});
  const stillBlocked=outcome(blocked,[0,...numbers],["第 0 条：成立 —— 仍缺本人答复。",...numbers.map(dismiss)].join("\n"));
  assert.equal(stillBlocked.blocker,blocker);
  assert.equal(success({...blocked,...stillBlocked}),false,"必修为空也不能越过仍成立的阻断疑问");
});

test("A6 · 缺条、错格式、重复或多报的复核回复没有结论",()=>{
  const valid=dismiss(2)+"\n第 3 条：成立 —— 原问题仍在。";
  const parsed=parseRecheckReply(valid,[2,3]);
  assert.deepEqual(parsed,{ok:true,verdicts:new Map([[2,"不成立"],[3,"成立"]])});
  for (const reply of [dismiss(2),"通过",`${dismiss(2)}\n第 3 条：成立`,`${valid}\n${dismiss(2)}`,`${valid}\n${dismiss(4)}`]) {
    const result=recheckResult(review(),[2,3],reply);
    assert.equal(result.ok,false,reply);
    assert(!Object.hasOwn(result,"outcome"));
  }
});

test("A7 · 评审落账首轮 unfixed 为空，次轮只记未修原编号",async t=>{
  const first=MUST.replace("## 小问题","2. 位置：src/app.txt:2\n   触发：第二个路径\n   问题：原问题仍在\n## 小问题");
  const second=MUST.replace("1. 位置：","2. 位置：").replace("   触发：","   类别：①\n   触发：")
    .replace("## 上轮必修复查\n无","## 上轮必修复查\n第 1 条：接受异议 —— 确认不成立。\n第 2 条：未修\n```\n第 9 条：未修\n```\n");
  const f=fixture(t,{reviewer:`if [ "$1" = 1 ]; then printf %s ${sq(first)}; else printf %s ${sq(second)}; fi`}), x=await f.prepare();
  const app=join(x.worktree,"src/app.txt");
  write(app,"first review\n"); deliver(x.dir);
  const initial=await f.pump(x.dir,l=>l.last("发回")?.step==="评审");
  assert.equal(initial.last("评审")?.value.round,1);
  assert.deepEqual(initial.last("评审")?.value.unfixed,[]);
  write(app,"second review\n"); const {commit}=deliver(x.dir);
  const l=await f.pump(x.dir,l=>l.last("评审")?.sha===commit), next=l.last("评审");
  assert.equal(next?.value.round,2);
  assert.deepEqual(next?.value.unfixed,[2]);
  assert.deepEqual(next?.value.acceptedObjections,[1]);
});
