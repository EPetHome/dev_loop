import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fixture, ROOT, write } from "./helpers.ts";
import { knowledgePath, ruleText, writeIndex, writeProfile, writeRule } from "./knowledge-fixtures.ts";
import { reviewKnowledgeMaterial } from "../src/core/review-call.ts";
import { defaults } from "../src/infra/config.ts";
import { knowledgeGate } from "../tools/coordination/knowledge-gate.ts";

const kind = (text: string, value: string) => text.replace(/^---\n/, `---\nkind: ${value}\n`);
const tradeoffHeading = "### 🟢 生效取舍规则";
const tradeoffSection = (input: string) => input.split(tradeoffHeading+"\n\n")[1]?.split("\n\n### 硬贴规则 ")[0];
const changed = ["src/app.txt"];

async function prepare(t: TestContext, cards: Record<string,string>, knowledge: string[] = []) {
  const f = fixture(t,{card:{profile:"后端"},config:{knowledge:{maxAutoInjectRules:1}}});
  writeProfile(f.repo,{knowledge});
  const index = Object.entries(cards).map(([path,text])=>{
    write(knowledgePath(f.repo,path),text);
    const id = basename(path,".md");
    return `- [${id}](${path})：索引-${id}\n`;
  });
  write(knowledgePath(f.repo,"index.md"),"# 项目知识\n"+index.join(""));
  f.git("add","docs/knowledge"); f.git("commit","-m","tradeoff fixture");
  return f.prepare();
}

test("A1：生效取舍单独附原文，不看 globs，不占规矩硬贴名额", async t=>{
  const noGlobs = kind(ruleText("Unanchored-Tradeoff",{types:["通用"],extra:"\n```text\n保留示例原文  \n```\n"})
    .replace(/^globs: .*\n/m,""),"取舍");
  // 此卡的 globs 命中，且 ID 靠前；误计名额就会挤掉规矩。
  const matched = kind(ruleText("A-Matched-Tradeoff",{types:["通用"],globs:changed}),"取舍");
  const rule = kind(ruleText("Regular",{globs:changed}),"规矩");
  const task = await prepare(t,{"rules/Unanchored-Tradeoff.md":noGlobs,"rules/A-Matched-Tradeoff.md":matched,"rules/Regular.md":rule});
  const review = reviewKnowledgeMaterial(task,task.baseCommit,changed), input = review.material.join("\n\n");
  const section = tradeoffSection(input);
  assert.ok(section?.includes("#### Unanchored-Tradeoff\n\n````markdown\n"+noGlobs+"````"));
  assert.ok(section.includes(matched));
  assert.ok(!section.includes(rule));
  assert.deepEqual(review.chosen.map(c=>c.id),["Regular"]);
  assert.match(input,/^### 硬贴规则 Regular$/m);
  assert.ok(input.includes(rule));

  const withoutHits = reviewKnowledgeMaterial(task,task.baseCommit,["README.md"]);
  assert.deepEqual(withoutHits.chosen,[]);
  assert.equal(tradeoffSection(withoutHits.material.join("\n\n")),section);
});

test("A2：待验证取舍即使命中 globs 也只在 L0 标为仅供参考", async t=>{
  const trial = kind(ruleText("Trial-Tradeoff",{types:["通用"],status:"🟡待验证",globs:changed}),"取舍");
  const task = await prepare(t,{"practice/Trial-Tradeoff.md":trial});
  const input = reviewKnowledgeMaterial(task,task.baseCommit,changed).material.join("\n\n");
  assert.ok(!input.includes(tradeoffHeading));
  const mentions = input.split("\n").filter(line=>line.includes("Trial-Tradeoff"));
  assert.equal(mentions.length,1);
  assert.match(input,/^### 项目知识索引（L0）\n[^\n]+\n- Trial-Tradeoff \[本轮命中\]（🟡仅供参考）：/m);
});

test("A3：后端 profile 的评审材料不含前端取舍", async t=>{
  const frontend = kind(ruleText("Frontend-Tradeoff",{types:["前端"],globs:changed}),"取舍");
  const backend = kind(ruleText("Backend-Tradeoff",{types:["后端"]}),"取舍");
  const rule = ruleText("Frontend-Rule",{types:["前端"],globs:changed});
  const task = await prepare(t,{"rules/Frontend-Tradeoff.md":frontend,"rules/Backend-Tradeoff.md":backend,"rules/Frontend-Rule.md":rule},["前端"]);
  const input = reviewKnowledgeMaterial(task,task.baseCommit,changed).material.join("\n\n");
  assert.ok(tradeoffSection(input)?.includes(backend));
  assert.doesNotMatch(input,/Frontend-Tradeoff/);
  assert.ok(input.includes(rule),"通过知识标签加载规矩的行为不变");
});

test("A4：门禁兼容现有通用库与无 kind 项目卡，拒绝非法 kind", t=>{
  const f = fixture(t), gate = () => knowledgeGate([f.repo],defaults().knowledge);
  writeIndex(f.repo,"Legacy"); writeRule(f.repo,"Legacy");
  const valid = gate();
  assert.ok(valid.report.ok,JSON.stringify(valid.report.errors));
  assert.ok(valid.cards.some(card=>card.repo===null),"门禁须实际读取 dev-loop 的 knowledge/");
  assert.equal(valid.cards.find(card=>card.id==="Legacy" && card.repo===f.repo)?.kind,"规矩");

  const invalid = write(knowledgePath(f.repo,"rules/Invalid-Kind.md"),kind(ruleText("Invalid-Kind"),"其他"));
  writeIndex(f.repo,"Legacy","Invalid-Kind");
  const {report} = gate();
  assert.equal(report.ok,false);
  assert.deepEqual(report.errors.map(e=>e.file),[invalid]);
  assert.match(report.errors[0].message,/frontmatter\.kind.*取值不合法/);
});

test("A5：提示词只准生效取舍降档，小问题引用 ID，规则回执仍为两行", ()=>{
  const prompt = readFileSync(join(ROOT,"src/core/review-prompt.md"),"utf8");
  assert.match(prompt,/必修门槛只有一套.*`🟢生效`.*明确命中取舍写明的情形.*降为小问题/);
  assert.match(prompt,/取舍不能用于升档或扩大审查范围/);
  assert.match(prompt,/`🟡待验证` 取舍仅供参考，不改变分档/);
  assert.match(prompt,/^- `## 小问题`：.*降档.*`← \[\[ID\]\]`/m);
  assert.doesNotMatch(prompt,/项目评审规则.*不改变(?:上述)?必修门槛/);
  const receipt = prompt.split("- 末尾加 `## 规则回执`，恰好两行：\n")[1]?.trimEnd().split("\n");
  assert.ok(receipt);
  assert.equal(receipt.length,2);
  assert.match(receipt[0],/`- 命中规则：必修第 N 条 ← \[\[规则ID\]\]`/);
  assert.match(receipt[1],/`- 规则缺口：无`/);
});
