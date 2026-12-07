import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, cpSync, existsSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { fixture, deliver, settle, PASS, MUST, sq, ROOT, NODE, write, until, statusOf, getJson } from "./helpers.ts";
import { knowledgePath, receiptText, ruleText, writeIndex, writeProfile, writeRule } from "./knowledge-fixtures.ts";
import { Ledger, type Task } from "../src/core/store.ts";
import { parseDevelopmentCard } from "../src/core/card.ts";
import { binding } from "../src/core/inputs.ts";
import { parseReview } from "../src/core/review-parse.ts";
import { jsonLines, digest } from "../src/infra/files.ts";
import { state } from "../src/core/state.ts";

const exec = promisify(execFile), read = (p: string) => readFileSync(p,"utf8");
const cardWithProfile = (f: ReturnType<typeof fixture>, fields: object) => write(f.card,JSON.stringify({
  ...f.raw,profile:"后端",tasks:[{...f.raw.tasks[0],...fields}]
}));
const commit = (f: ReturnType<typeof fixture>) => {f.git("add",".");f.git("commit","-m","knowledge fixture");};
const start = (f: ReturnType<typeof fixture>, root = ROOT, instruction = "same-dispatch") => exec(join(root,"bin/loop"),["启动",f.card,"--指令编号",instruction,"--json"],{
  cwd:f.repo,env:{...f.env,LOOP_NODE:NODE},timeout:15_000
});
const noStart = async (f: ReturnType<typeof fixture>, message: RegExp, category = "输入问题") => {
  await assert.rejects(start(f),(e: any)=>{
    const error = JSON.parse(e.stderr).error;
    assert.equal(error.category,category);
    assert.match(error.raw,message);
    return true;
  });
  assert(!existsSync(f.root),"拒绝时不应创建执行根目录或账本");
};

const windowState = (dir: string) => state(new Ledger(dir),false);
async function openPi(f: ReturnType<typeof fixture>, {dir,executionId}: Task) {
  await f.call(["开窗口",executionId]);
  const window=windowState(dir).window;
  assert.ok(window?.ref);
  return {window,opening:read(join(dir,`opening-${window.ref}.md`))};
}
async function controlPi(dir: string, fields: {type: string; [key: string]: unknown}) {
  const id=randomUUID(), pid=windowState(dir).window?.owner?.pid;
  assert.ok(pid);
  appendFileSync(join(dir,"window-control.jsonl"),JSON.stringify({id,pid,...fields})+"\n");
  if (fields.type==="close") await until(dir,()=>windowState(dir),s=>!s.windowLive);
  else await until(dir,()=>jsonLines<{id:string}>(join(dir,"window-control-ack.jsonl")),rows=>rows.some(row=>row.id===id));
  return id;
}
async function finishTurn(dir: string) {
  await until(dir,()=>windowState(dir),s=>s.busy);
  await controlPi(dir,{type:"settle"});
}

const startReceipt = async (f: ReturnType<typeof fixture>, instruction?: string) => JSON.parse((await start(f,ROOT,instruction)).stdout) as {
  executionId:string; taskDir:string; warnings?:string[]
};
const queryWarnings = async (f: ReturnType<typeof fixture>, id: string) => (await f.call(["查询",id])).executions[0].warnings;
const uncommitted = /工作区存在未提交的 `docs\/knowledge\/` 变更/;
const snapshotFile = (dir: string, path: string) => join(dir,"knowledge/project",path);
async function warnedOpening(f: ReturnType<typeof fixture>, task: Task, warning: string) {
  const {opening}=await openPi(f,task);
  assert.ok(read(join(task.dir,"summary.md")).includes(`## 告警\n\n- ${warning}\n`));
  const index=opening.indexOf("## 适用知识（按需读取）"), tips=opening.indexOf("## 知识加载提示"), receipt=opening.indexOf("最新收货：");
  assert.ok(index>=0 && index<tips && tips<receipt);
  assert.ok(opening.slice(tips,receipt).includes(`- ${warning}\n`));
  return opening;
}

test("K3 A1：未提交的通用知识告警贯通各出口，提交后新卡加载 U1", async t=>{
  const f=fixture(t);
  writeIndex(f.repo,"U1"); writeRule(f.repo,"U1",{types:["通用"]});
  const first=await startReceipt(f), warning=first.warnings?.[0] ?? "";
  assert.match(warning,uncommitted); assert.match(warning,/docs\/knowledge\/index\.md/); assert.match(warning,/docs\/knowledge\/rules\/U1\.md/);
  assert.match(warning,/仅按起点提交快照.*未加载这些工作区改动/);
  const prepared=await f.call(["准备",first.executionId]);
  assert.deepEqual(prepared.knowledgeWarnings,[warning]);
  assert.deepEqual(await queryWarnings(f,first.executionId),[warning]);
  assert.doesNotMatch(await warnedOpening(f,new Ledger(first.taskDir).task,warning),/索引-U1/);
  assert(!existsSync(snapshotFile(first.taskDir,"rules/U1.md")));

  commit(f); write(f.card,JSON.stringify({...f.raw,name:"after knowledge commit"}));
  const second=await startReceipt(f,"after-commit");
  assert.notEqual(second.executionId,first.executionId); assert.equal(second.warnings,undefined);
  assert.deepEqual((await f.call(["准备",second.executionId])).knowledgeWarnings,[]);
  assert.equal(await queryWarnings(f,second.executionId),undefined);
  const {opening}=await openPi(f,new Ledger(second.taskDir).task);
  assert.match(opening,/索引-U1/); assert.doesNotMatch(opening,/## 知识加载提示/);
  assert.deepEqual(await queryWarnings(f,first.executionId),[warning],"旧执行保留准备时的告警");
});

test("K3 A2：修改、暂存、删除均告警，快照仍取起点旧内容", async t=>{
  const f=fixture(t), rule=writeRule(f.repo,"U1",{types:["通用"]}), deleted=writeRule(f.repo,"Deleted");
  writeIndex(f.repo,"U1","Deleted"); appendFileSync(join(f.repo,".gitignore"),"docs/knowledge/rules/Ignored.md\n");
  const original=read(rule); commit(f);
  write(rule,original.replace("正文-U1","未提交版本")); rmSync(deleted);
  const staged="practice/nested/含 空格.md";
  f.git("add",write(knowledgePath(f.repo,staged),ruleText("Staged",{status:"🟡待验证"})));
  writeRule(f.repo,"Ignored");
  for (const path of [".DS_Store","rules/.gitkeep","other.md"]) write(knowledgePath(f.repo,path),"noise\n");

  const receipt=await startReceipt(f), warning=receipt.warnings?.[0] ?? "";
  assert.match(warning,uncommitted);
  for (const path of [staged,"rules/Deleted.md","rules/U1.md"]) assert.ok(warning.includes("docs/knowledge/"+path),warning);
  assert.doesNotMatch(warning,/\.DS_Store|\.gitkeep|other\.md|Ignored\.md/);
  await f.call(["准备",receipt.executionId]);
  assert.deepEqual(await queryWarnings(f,receipt.executionId),[warning]);
  assert.equal(read(snapshotFile(receipt.taskDir,"rules/U1.md")),original);
  assert.match(read(snapshotFile(receipt.taskDir,"rules/Deleted.md")),/正文-Deleted/);
  assert(!existsSync(snapshotFile(receipt.taskDir,staged)));
});

test("K3 A3：漏填 Profile 在各出口列出后端、前端，选后端才加载 B1", async t=>{
  const f=fixture(t);
  write(knowledgePath(f.repo,"profiles.json"),JSON.stringify({profiles:{前端:{},后端:{}}}));
  writeIndex(f.repo,"B1"); writeRule(f.repo,"B1"); commit(f);
  const first=await startReceipt(f), warning=first.warnings?.[0] ?? "";
  assert.match(warning,/仓库已定义 Profile（后端、前端），但本卡未填写 `profile`.*项目专属规则未生效/);
  assert.deepEqual((await f.call(["准备",first.executionId])).knowledgeWarnings,[warning]);
  assert.deepEqual(await queryWarnings(f,first.executionId),[warning]);
  assert.doesNotMatch(await warnedOpening(f,new Ledger(first.taskDir).task,warning),/索引-B1/);

  cardWithProfile(f,{});
  const second=await startReceipt(f,"with-profile"); assert.equal(second.warnings,undefined);
  assert.deepEqual((await f.call(["准备",second.executionId])).knowledgeWarnings,[]);
  assert.equal(await queryWarnings(f,second.executionId),undefined);
  const task=new Ledger(second.taskDir).task, {opening}=await openPi(f,task);
  assert.match(opening,/索引-B1/); assert.doesNotMatch(opening,/## 知识加载提示/);
  write(join(task.worktree,"src/app.txt"),"use B1\n");
  await finishTurn(task.dir); deliver(task.dir); await settle(task.dir);
  assert.match(read(join(task.dir,"review-input-r1.md")),/^### 硬贴规则 B1$/m);
});

test("K3 A4：仅工作区 Profile 同步拒绝且不落账，提交后同指令重投加载 B1", async t=>{
  const f=fixture(t), path=knowledgePath(f.repo,"profiles.json"); cardWithProfile(f,{});
  writeIndex(f.repo,"B1"); writeRule(f.repo,"B1"); writeProfile(f.repo,{});
  await noStart(f,/无法读取 Profile「后端」：工作区存在未提交的 docs\/knowledge\/profiles\.json，请先提交到 dev 分支/);
  rmSync(path); symlinkSync(write(join(f.base,"outside-profiles.json"),'{"profiles":{"后端":{}}}'),path);
  await noStart(f,/dev 分支中不存在 docs\/knowledge\/profiles\.json/);

  rmSync(path); writeProfile(f.repo,{}); commit(f);
  const receipt=await startReceipt(f); assert.equal(receipt.warnings,undefined);
  await f.call(["准备",receipt.executionId]);
  assert.match(read(snapshotFile(receipt.taskDir,"rules/B1.md")),/正文-B1/);
});

test("K3 A4：Profile 取卡指定的本地 base，不读 dev 或工作区 Schema", t=>{
  const f=fixture(t);
  f.git("checkout","-b","topic"); writeProfile(f.repo,{knowledge:["起点"],cardSchema:{说明:{type:"string",required:true}}}); commit(f);
  f.git("checkout","dev"); writeProfile(f.repo,{knowledge:["dev"]}); commit(f);
  writeProfile(f.repo,{knowledge:["工作区"]});
  const card=parseDevelopmentCard(JSON.stringify({...f.raw,base:"topic",profile:"后端",tasks:[{...f.raw.tasks[0],说明:"指定分支"}]}),f.card,f.repo);
  assert.deepEqual(card.profileDefinition?.knowledge,["起点"]);
  assert.deepEqual(card.extensions?.fields,{说明:"指定分支"});
});

test("K3 A6：普通卡和缺告警字段的旧账本均不受事后工作区改动污染", async t=>{
  const f=fixture(t), receipt=await startReceipt(f);
  assert.equal(receipt.warnings,undefined);
  assert.deepEqual((await f.call(["准备",receipt.executionId])).knowledgeWarnings,[]);
  assert.equal(await queryWarnings(f,receipt.executionId),undefined);
  writeIndex(f.repo);
  assert.equal(await queryWarnings(f,receipt.executionId),undefined);

  const legacy=new Ledger(receipt.taskDir);
  delete legacy.open.task!.knowledgeWarnings;
  delete legacy.last("准备好")!.value.knowledgeWarnings;
  write(join(receipt.taskDir,"ledger.jsonl"),legacy.rows.map(row=>JSON.stringify(row)).join("\n")+"\n");
  assert.equal(new Ledger(receipt.taskDir).task.knowledgeWarnings,undefined);
  assert.equal(await queryWarnings(f,receipt.executionId),undefined);
});

test("K3 A6：准备按实际起点以空数组覆盖开工告警", async t=>{
  const f=fixture(t); writeIndex(f.repo);
  const receipt=await startReceipt(f);
  assert.match(receipt.warnings?.[0] ?? "",uncommitted);
  commit(f);
  assert.deepEqual((await f.call(["准备",receipt.executionId])).knowledgeWarnings,[]);
  const l=new Ledger(receipt.taskDir);
  assert.deepEqual(l.open.task?.knowledgeWarnings,receipt.warnings);
  assert.deepEqual(l.last("准备好")?.value.knowledgeWarnings,[]);
  assert.equal(l.task.baseCommit,f.git("rev-parse","refs/heads/dev"));
  assert.equal(await queryWarnings(f,receipt.executionId),undefined);
  assert.doesNotMatch(read(join(receipt.taskDir,"summary.md")),/## 告警/);
});

test("K3 不阻断：起点有坏 JSON 时不采信工作区的 Profile 候选", async t=>{
  const f=fixture(t); write(knowledgePath(f.repo,"profiles.json"),"{broken"); commit(f);
  writeProfile(f.repo,{});
  const receipt=await startReceipt(f);
  assert.equal(receipt.warnings?.length,1);
  assert.match(receipt.warnings![0],uncommitted);
});

test("K2 A1/A2：开场与评审原样共用扩展快照；重开不重读，复测不透传", async t=>{
  const args=["--flag","原参数 含空格"], f=fixture(t,{test:`node probe.cjs ${args.map(sq).join(" ")}`});
  const file="k2-note.md", value="  K2-RAW-STRING\n保留空格。  \n", body="## K2-RAW-FILE\n\n空态：没有记录。  \n";
  const note=write(join(f.repo,file),body);
  writeProfile(f.repo,{knowledge:["服务"],cardSchema:{开场说明:{type:"string"},材料:{type:"object",properties:{原稿:{type:"file"}}}}});
  writeRule(f.repo,"K2-index"); writeIndex(f.repo,"K2-index");
  write(join(f.repo,"probe.cjs"),`
const { writeFileSync } = require("node:fs"), { join } = require("node:path");
const markers = ${JSON.stringify(["开场说明","材料","原稿",file,"K2-RAW-STRING","K2-RAW-FILE"])};
const hasExtension = Object.entries(process.env).some(([k, v]) => markers.some(m => k.includes(m) || v.includes(m)));
writeFileSync(join(process.env.LOOP_TASK_DIR,"probe.json"), JSON.stringify({args:process.argv.slice(2),hasExtension}));
`);
  cardWithProfile(f,{开场说明:value,材料:{原稿:file}}); commit(f);
  const x=await f.prepare();
  const block=["## 卡扩展字段",`"开场说明"：\n\`\`\`text\n${value}\`\`\``,
    `"材料"：\n\`\`\`json\n{\n  "原稿": "${file}"\n}\n\`\`\``, `"材料"."原稿"（文件快照）：\n\`\`\`text\n${body}\`\`\``].join("\n\n");
  const checkOpening=(opening:string)=>{
    assert.ok(opening.includes([read(x.prompt),read(x.acceptance!),block,"## 适用知识（按需读取）"].join("\n\n")),
      "开场应在提示词、验收之后和知识索引之前逐字附上扩展快照");
    assert.match(opening,/索引-K2-index/);
    assert.doesNotMatch(opening,/K2-LATE-REPO|K2-LATE-WORKTREE/);
  };
  const first=await openPi(f,x); checkOpening(first.opening);
  write(note,"K2-LATE-REPO\n"); write(join(x.worktree,file),"K2-LATE-WORKTREE\n");
  process.kill(first.window.owner!.pid,"SIGKILL");
  await until(x.dir,()=>windowState(x.dir),s=>!s.windowLive);
  const resumed=await openPi(f,x);
  assert.notEqual(resumed.window.ref,first.window.ref);
  assert.equal(resumed.window.file,first.window.file); checkOpening(resumed.opening);
  await until(x.dir,()=>windowState(x.dir),s=>s.busy);
  await controlPi(x.dir,{type:"settle",reason:"error",error:"context_length_exceeded"});
  await controlPi(x.dir,{type:"close"});
  const fresh=await openPi(f,x);
  assert.notEqual(fresh.window.file,first.window.file); checkOpening(fresh.opening);

  write(join(x.worktree,file),body); write(join(x.worktree,"src/app.txt"),"K2 delivery\n");
  await finishTurn(x.dir); deliver(x.dir); await settle(x.dir);
  const review=read(join(x.dir,"review-input-r1.md"));
  assert.ok(review.includes(block+"\n\n## 本轮改动"));
  assert.doesNotMatch(review,/K2-LATE-REPO|K2-LATE-WORKTREE/);
  assert.deepEqual(getJson(join(x.dir,"probe.json")),{args,hasExtension:false});
  assert.equal(statusOf(x.dir).state,"completed");
});

test("K2 A3：无 Profile 与空 Schema 的开场和评审不显示扩展标题", async t=>{
  for (const withProfile of [false,true]) {
    const f=fixture(t);
    if (withProfile) {writeProfile(f.repo,{cardSchema:{}}); cardWithProfile(f,{}); commit(f);}
    const x=await f.prepare(), heading=/^## 卡扩展字段$/m;
    assert.deepEqual(x.extensions,withProfile ? {fields:{},files:[]} : undefined);
    const {opening}=await openPi(f,x);
    assert.ok(opening.includes([read(x.prompt),read(x.acceptance!)].join("\n\n")));
    assert.doesNotMatch(opening,heading);
    write(join(x.worktree,"src/app.txt"),"compatible delivery\n");
    await finishTurn(x.dir); deliver(x.dir); await settle(x.dir);
    assert.doesNotMatch(read(join(x.dir,"review-input-r1.md")),heading);
    assert.equal(statusOf(x.dir).state,"completed");
  }
});

test("K2 A4：模板两档可用；视觉页缺文案拒绝，补齐后原指令开场送评", async t=>{
  const f=fixture(t), file="每块文案.md", body="标题：给团队的首页\n空态：还没有项目。  \n";
  write(knowledgePath(f.repo,"profiles.json"),readFileSync(join(ROOT,"docs/项目模板/项目根/docs/knowledge/profiles.json.示例")));
  write(join(f.repo,file),body); commit(f);
  const makeCard=(profile:string,fields:object)=>JSON.stringify({...f.raw,profile,tasks:[{...f.raw.tasks[0],...fields}]});
  const regular=parseDevelopmentCard(makeCard("前端",{}),f.card,f.repo);
  assert.deepEqual(regular.profileDefinition?.knowledge,["界面"]);
  assert.deepEqual(regular.extensions,{fields:{},files:[]});
  const optional={文案补充:file,视觉覆盖:{动效:"无动效",主题说明:"沿用蓝色主题"}};
  assert.deepEqual(parseDevelopmentCard(makeCard("前端",optional),f.card,f.repo).extensions,
    {fields:optional,files:[{keys:["文案补充"],text:body}]});

  const draft={配色与字体:"深蓝配色与系统无衬线字体",动效:"淡入 180ms；减少动态效果时禁用"};
  write(f.card,makeCard("视觉页",{视觉规格:draft}));
  await noStart(f,/视觉规格\.每块文案 必填/);
  const spec={...draft,每块文案:file}, layout={草图:"sketch.md",页面:["首页"]}, sketch="草图：首页标题在项目列表上方\n";
  write(join(f.repo,layout.草图),sketch);
  write(f.card,makeCard("视觉页",{视觉规格:spec,版式:layout}));
  const {taskDir,executionId}=JSON.parse((await start(f)).stdout);
  await f.call(["准备",executionId]);
  const x=new Ledger(taskDir).task, {opening}=await openPi(f,x);
  assert.deepEqual(x.profileDefinition?.knowledge,["界面"]);
  const block=["## 卡扩展字段",`"视觉规格"：\n\`\`\`json\n${JSON.stringify(spec,null,2)}\n\`\`\``,
    `"视觉规格"."每块文案"（文件快照）：\n\`\`\`text\n${body}\`\`\``].join("\n\n");
  assert.ok(opening.includes(block)); assert.match(opening,/截图按页面名交付：首页/);
  write(join(x.worktree,"src/app.txt"),"visual delivery\n");
  const shot=write(join(f.base,"首页.png"),"fixture screenshot\n");
  await finishTurn(x.dir);
  await f.call(["交付","--截图",shot],x.worktree,{LOOP_TASK_DIR:x.dir}); await settle(x.dir);
  const review=read(join(x.dir,"review-input-r1.md"));
  assert.ok(review.includes(block)); assert.ok(review.includes(sketch)); assert.match(review,/首页\.png/);
  assert.equal(statusOf(x.dir).state,"completed");
});

test("K1 A2：bin/loop 拒绝未知项；相同指令重投，迁移说明原样送评", async t=>{
  const f=fixture(t), value="  迁移步骤一\n保留 `旧值`，不用默认值。  \n";
  writeProfile(f.repo,{knowledge:["服务"],cardSchema:{迁移说明:{type:"string",required:true}}}); commit(f);
  cardWithProfile(f,{迁移说明:value,未知项:true});
  await noStart(f,/未知字段.*未知项/);
  cardWithProfile(f,{迁移说明:value});
  const {taskDir,executionId} = JSON.parse((await start(f)).stdout);
  await f.call(["准备",executionId]);
  const l=new Ledger(taskDir);
  assert.equal(l.open.task?.extensions?.fields.迁移说明,value);
  write(join(l.task.worktree,"src/app.txt"),"migration delivery\n");
  deliver(taskDir); await settle(taskDir);
  const material=read(join(taskDir,"review-input-r1.md"));
  assert.ok(material.includes(`## 卡扩展字段\n\n"迁移说明"：\n\`\`\`text\n${value}\`\`\``));
  assert.equal(statusOf(taskDir).state,"completed");
});

test("K1 T1/T2：扩展字段不得覆盖内核；三个预留键均同步报暂未实现", async t=>{
  const f=fixture(t); cardWithProfile(f,{});
  for (const key of ["版式","test"]) {
    writeProfile(f.repo,{cardSchema:{[key]:{type:"string"}}}); commit(f);
    await noStart(f,new RegExp(`${key}.*内核字段重名`));
  }
  for (const key of ["deliverChecks","deploy","acceptance"]) {
    writeProfile(f.repo,{[key]:null}); commit(f);
    await noStart(f,new RegExp(`${key} 暂未实现`),"不支持");
  }
});

test("K1 Profile：缺档/缺项、嵌套未知/必填、数组、仓库范围和文件内容边界", async t=>{
  const f=fixture(t); cardWithProfile(f,{});
  await noStart(f,/无法读取 Profile「后端」：dev 分支中不存在 docs\/knowledge\/profiles\.json/);
  write(knowledgePath(f.repo,"profiles.json"),'{"profiles":{}}'); commit(f);
  await noStart(f,/未定义 Profile.*后端/);
  writeProfile(f.repo,{cardSchema:{说明:{type:"object",required:true,properties:{路径:{type:"file",required:true},标签:{type:"string[]"}}}}}); commit(f);
  cardWithProfile(f,{说明:{}}); await noStart(f,/说明.路径 必填/);
  cardWithProfile(f,{说明:{路径:"prompt.md",错项:1}}); await noStart(f,/未知字段.*错项/);
  cardWithProfile(f,{说明:{路径:"prompt.md",标签:[1]}}); await noStart(f,/说明.标签 须为 string\[\]/);
  const file=write(join(f.repo,"note.md"),Buffer.from([0xff]));
  cardWithProfile(f,{说明:{路径:"note.md",标签:["平台"]}}); await noStart(f,/UTF-8 文本/);
  writeFileSync(file,"x".repeat(200 * 1024 + 1)); await noStart(f,/200KB/);
  symlinkSync(write(join(f.base,"outside.md"),"outside"),join(f.repo,"escape.md"));
  cardWithProfile(f,{说明:{路径:"escape.md"}}); await noStart(f,/仓库内/);
  write(join(f.repo,".autoreview.json"),JSON.stringify({knowledge:{overturnedRatio:1.2}}));
  cardWithProfile(f,{说明:{路径:"prompt.md"}}); await noStart(f,/overturnedRatio 须在 0–1/);
});

test("K1 A3/A5：开工通用与扩展快照、准备起点项目快照；并存时不加载旧根规则", async t=>{
  const f=fixture(t,{config:{knowledge:{maxAutoInjectRules:3}},card:{tasks:[{name:"task",prompt:"prompt.md",test:"true",scope:["src/**","docs/knowledge/**"]}]}});
  const app=join(f.base,"isolated-loop");
  for (const dir of ["src","bin","config","knowledge"]) cpSync(join(ROOT,dir),join(app,dir),{recursive:true});
  const common=write(join(app,"knowledge/rules/C1.md"),ruleText("C1",{types:["服务"]}));
  write(join(app,"knowledge/index.md"),"- [C1](rules/C1.md)：通用快照索引\n");
  const p=writeRule(f.repo,"P1"); writeIndex(f.repo,"P1");
  write(join(f.repo,"REVIEW.md"),"OLD-FLAT-REVIEW\n");
  writeProfile(f.repo,{knowledge:["服务"],cardSchema:{信息:{type:"object",required:true,properties:{文件:{type:"file"},标签:{type:"string[]"}}}}});
  const note=write(join(f.repo,"migration.txt"),"CAPTURED-FILE\n第二行  \n");
  cardWithProfile(f,{信息:{文件:"migration.txt",标签:["原标签"]}}); commit(f);
  const {taskDir,executionId}=JSON.parse((await start(f,app)).stdout);
  // 通用快照在「开工」、早于仓库准备时固定。
  write(common,read(common).replace("正文-C1","CHANGED-COMMON"));
  writeProfile(f.repo,{knowledge:["别的标签"]}); write(note,"LATE-FILE\n");
  await f.call(["准备",executionId]);
  const l=new Ledger(taskDir), x=l.task;
  assert.equal(x.config.knowledge.maxAutoInjectRules,3); assert.equal(x.config.knowledge.cardMaxLines,60);
  assert.deepEqual(x.profileDefinition?.knowledge,["服务"]);
  write(join(f.repo,".autoreview.json"),JSON.stringify({knowledge:{maxAutoInjectRules:0}}));
  // 同时修改主仓库的起点分支与开发 worktree，二者均不应替换评审规则源。
  write(p,read(p).replace("正文-P1","DEV-BRANCH-MUTATION")); f.git("commit","-am","advance original dev");
  write(join(x.worktree,"docs/knowledge/rules/P1.md"),read(p).replace("DEV-BRANCH-MUTATION","WORKTREE-MUTATION"));
  write(join(x.worktree,"src/app.txt"),"new implementation\n");
  const {commit:sha}=deliver(x.dir); const before=binding(new Ledger(x.dir),sha).key;
  write(note,"LATER-AGAIN\n"); assert.equal(binding(new Ledger(x.dir),sha).key,before);
  assert.notEqual(before,binding({...l,task:{...x,extensions:{...x.extensions!,files:[]}}, delivery:new Ledger(x.dir).delivery} as Ledger,sha).key);
  await settle(x.dir);
  const output=read(join(x.dir,"review-input-r1.md")), knowledge=output.split("## 本轮改动")[0];
  assert.match(knowledge,/^检测到起点根目录 REVIEW\.md.*旧 REVIEW\.md 未再加载/);
  assert.match(knowledge,/通用快照索引/); assert.match(knowledge,/正文-C1/); assert.match(knowledge,/正文-P1/);
  assert.match(knowledge,/CAPTURED-FILE\n第二行  \n/);
  assert.doesNotMatch(knowledge,/OLD-FLAT-REVIEW|CHANGED-COMMON|LATE-FILE|WORKTREE-MUTATION|DEV-BRANCH-MUTATION/);
  for (const [layer,id] of [["common","C1"],["project","P1"]]) {
    const path=join(x.dir,"knowledge",layer,"rules",id+".md");
    assert.equal(statSync(path).mode & 0o222,0); assert.match(read(path),new RegExp("正文-"+id));
  }
  assert(!existsSync(join(f.repo,".dev-loop-coord")));
});

test("K1 A4：Pi tool_result 按会话文件去重，断线复用不再推，换文件再推", async t=>{
  const f=fixture(t); cardWithProfile(f,{}); writeProfile(f.repo,{});
  writeIndex(f.repo,"R1","Rother","Rretired");
  const rule=writeRule(f.repo,"R1"); writeRule(f.repo,"Rother",{types:["前端"]}); writeRule(f.repo,"Rretired",{status:"⚫已废弃"}); commit(f);
  const x=await f.prepare(), launch=()=>openPi(f,x);
  const touch=async (toolName:string,path="src/app.txt")=>{
    const id=await controlPi(x.dir,{type:"file-tool",toolName,path});
    return jsonLines<any>(join(x.dir,"tool-results.jsonl")).find(row=>row.id===id)?.result;
  };
  const {window:first,opening}=await launch();
  assert.match(opening,/索引-R1/); assert.doesNotMatch(opening,/Rother|Rretired|正文-R1/);
  const response=await touch("read");
  assert.equal(response.content[0].text,"原工具结果"); assert.equal(response.content.length,2);
  assert.match(response.content[1].text,/R1.*正文-R1：保留原值。\n只读卡片：.*knowledge\/project\/rules\/R1.md/);
  assert.equal(await touch("write",join(x.worktree,"src/app.txt")),undefined);
  assert.equal(await touch("edit","./src/app.txt"),undefined);
  process.kill(first.owner!.pid,"SIGKILL");
  await until(x.dir,()=>windowState(x.dir),s=>!s.windowLive);
  const {window:resumed}=await launch(); assert.equal(resumed.file,first.file);
  assert.equal(await touch("read"),undefined);
  await controlPi(x.dir,{type:"settle",reason:"error",error:"context_length_exceeded"});
  await controlPi(x.dir,{type:"close"});
  const {window:fresh}=await launch(); assert.notEqual(fresh.file,first.file);
  assert.equal((await touch("read")).content.length,2);
  const pushed=new Ledger(x.dir).rows.filter(r=>r.type==="规则推送");
  assert.deepEqual(pushed.map(r=>r.file),[first.file,fresh.file]);
  for (const r of pushed) {
    assert.equal(r.channel,"dev-hook");
    assert.deepEqual(r.value,{ruleId:"R1",ruleHash:digest(read(rule)),triggerPath:"src/app.txt"});
  }
});

test("K1 A6：旧规矩按命中文件数、ID 硬贴；未知/缺回执不触发重排或额外返修", async t=>{
  const answer=MUST+receiptText("必修第 1 条 ← [[Z-most]]","缺少迁移幂等规则"), unknown=MUST.replace("   触发：","   类别：①\n   触发：")+receiptText("必修第 1 条 ← [[Unknown]]");
  const f=fixture(t,{reviewer:`case "$1" in 1) printf %s ${sq(answer)};; 2) printf %s ${sq(unknown)};; *) printf %s ${sq(PASS)};; esac`});
  cardWithProfile(f,{}); writeProfile(f.repo,{});
  writeIndex(f.repo,"A-tie","B-tie","Z-most","L0");
  for (const id of ["A-tie","B-tie"]) writeRule(f.repo,id,{globs:["src/app.txt"]});
  writeRule(f.repo,"Z-most"); writeRule(f.repo,"L0",{globs:[]}); writeRule(f.repo,"Trial",{status:"🟡待验证"}); commit(f);
  const x=await f.prepare(), path=join(x.worktree,"src/app.txt");
  write(path,"first change\n"); write(join(x.worktree,"src/路径 带空格.txt"),"first change\n");
  deliver(x.dir); await settle(x.dir);
  const input=read(join(x.dir,"review-input-r1.md"));
  assert.deepEqual([...input.matchAll(/^### 硬贴规则 (.+)$/gm)].map(m=>m[1]),["Z-most","A-tie"]);
  assert.match(input,/B-tie \[本轮命中\]/); assert.match(input,/L0：索引-L0/); assert.match(input,/Trial \[本轮命中\]（🟡仅供参考）/);
  assert.doesNotMatch(input,/正文-(?:B-tie|L0|Trial)|^### 🟢 生效取舍规则$/m);
  let l=new Ledger(x.dir);
  assert.deepEqual(l.rows.filter(r=>r.channel==="review-auto").map(r=>r.value.ruleId),["Z-most","A-tie"]);
  assert.deepEqual(l.last("评审")?.value.ruleReceipt,{raw:receiptText("必修第 1 条 ← [[Z-most]]","缺少迁移幂等规则"),citations:[{item:1,ruleId:"Z-most"}],gap:"缺少迁移幂等规则",anomalies:[]});
  for (const [i,anomaly] of ["未知规则ID","回执缺失"].entries()) {
    await f.pump(x.dir,l=>l.rows.filter(r=>r.type==="发回" && r.step==="评审").length===i+1);
    write(path,`revision ${i}\n`); deliver(x.dir); await settle(x.dir);
    l=new Ledger(x.dir);
    assert.deepEqual(l.last("评审")?.value.ruleReceipt.anomalies,[anomaly]);
    assert.equal(l.last("评审")?.result,i===0 ? "必修" : "通过");
  }
  assert.equal(read(join(x.dir,"order")).match(/^review$/gm)?.length,3);
  assert.equal(state(l).returned("评审").length,2);
  assert.equal(statusOf(x.dir).state,"completed");
  const malformed=parseReview(PASS+"## 规则回执\n坏格式\n## 必修\n1. 不应侵入结论\n");
  assert(malformed.ok); assert.deepEqual(malformed.review.mustFix,[]);
  assert.deepEqual(malformed.review.ruleReceipt.anomalies,["回执格式异常"]);
});
