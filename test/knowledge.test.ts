import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, cpSync, existsSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { fixture, deliver, settle, PASS, MUST, sq, ROOT, NODE, write, until, statusOf } from "./helpers.ts";
import { knowledgePath, receiptText, ruleText, writeIndex, writeProfile, writeRule } from "./knowledge-fixtures.ts";
import { Ledger } from "../src/core/store.ts";
import { binding } from "../src/core/inputs.ts";
import { parseReview } from "../src/core/review-parse.ts";
import { jsonLines, digest } from "../src/infra/files.ts";
import { state } from "../src/core/state.ts";

const exec = promisify(execFile), read = (p: string) => readFileSync(p,"utf8");
const cardWithProfile = (f: ReturnType<typeof fixture>, fields: object) => write(f.card,JSON.stringify({
  ...f.raw,profile:"后端",tasks:[{...f.raw.tasks[0],...fields}]
}));
const commit = (f: ReturnType<typeof fixture>) => {f.git("add",".");f.git("commit","-m","knowledge fixture");};
const start = (f: ReturnType<typeof fixture>, root = ROOT) => exec(join(root,"bin/loop"),["启动",f.card,"--指令编号","same-dispatch","--json"],{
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

test("K1 A2：bin/loop 拒绝未知项；相同指令重投，迁移说明原样送评", async t=>{
  const f=fixture(t), value="  迁移步骤一\n保留 `旧值`，不用默认值。  \n";
  writeProfile(f.repo,{knowledge:["服务"],cardSchema:{迁移说明:{type:"string",required:true}}});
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
    writeProfile(f.repo,{cardSchema:{[key]:{type:"string"}}});
    await noStart(f,new RegExp(`${key}.*内核字段重名`));
  }
  for (const key of ["deliverChecks","deploy","acceptance"]) {
    writeProfile(f.repo,{[key]:null});
    await noStart(f,new RegExp(`${key} 暂未实现`),"不支持");
  }
});

test("K1 Profile：缺档/缺项、嵌套未知/必填、数组、仓库范围和文件内容边界", async t=>{
  const f=fixture(t); cardWithProfile(f,{});
  await noStart(f,/无法读取 Profile.*后端/);
  write(knowledgePath(f.repo,"profiles.json"),'{"profiles":{}}');
  await noStart(f,/未定义 Profile.*后端/);
  writeProfile(f.repo,{cardSchema:{说明:{type:"object",required:true,properties:{路径:{type:"file",required:true},标签:{type:"string[]"}}}}});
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
  const x=await f.prepare(), locate=()=>state(new Ledger(x.dir),false), launch=async()=>{
    await f.call(["开窗口",x.executionId]);
    return locate().window!;
  };
  const control=async (fields: object)=>{
    const id=randomUUID(), pid=locate().window?.owner?.pid;
    appendFileSync(join(x.dir,"window-control.jsonl"),JSON.stringify({id,pid,...fields})+"\n");
    await until(x.dir,()=>jsonLines<any>(join(x.dir,"window-control-ack.jsonl")),rows=>rows.some(row=>row.id===id));
    return jsonLines<any>(join(x.dir,"tool-results.jsonl")).find(row=>row.id===id)?.result;
  };
  const touch=(toolName:string,path="src/app.txt")=>control({type:"file-tool",toolName,path});
  const first=await launch(), opening=read(join(x.dir,`opening-${first.ref}.md`));
  assert.match(opening,/索引-R1/); assert.doesNotMatch(opening,/Rother|Rretired|正文-R1/);
  const response=await touch("read");
  assert.equal(response.content[0].text,"原工具结果"); assert.equal(response.content.length,2);
  assert.match(response.content[1].text,/R1.*正文-R1：保留原值。\n只读卡片：.*knowledge\/project\/rules\/R1.md/);
  assert.equal(await touch("write",join(x.worktree,"src/app.txt")),undefined);
  assert.equal(await touch("edit","./src/app.txt"),undefined);
  process.kill(first.owner!.pid,"SIGKILL");
  await until(x.dir,locate,s=>!s.windowLive);
  const resumed=await launch(); assert.equal(resumed.file,first.file);
  assert.equal(await touch("read"),undefined);
  await control({type:"settle",reason:"error",error:"context_length_exceeded"});
  appendFileSync(join(x.dir,"window-control.jsonl"),JSON.stringify({id:randomUUID(),pid:resumed.owner!.pid,type:"close"})+"\n");
  await until(x.dir,locate,s=>!s.windowLive);
  const fresh=await launch(); assert.notEqual(fresh.file,first.file);
  assert.equal((await touch("read")).content.length,2);
  const pushed=new Ledger(x.dir).rows.filter(r=>r.type==="规则推送");
  assert.deepEqual(pushed.map(r=>r.file),[first.file,fresh.file]);
  for (const r of pushed) {
    assert.equal(r.channel,"dev-hook");
    assert.deepEqual(r.value,{ruleId:"R1",ruleHash:digest(read(rule)),triggerPath:"src/app.txt"});
  }
});

test("K1 A6：按命中文件数、ID 硬贴；未知/缺回执不触发重排或额外返修", async t=>{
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
  assert.doesNotMatch(input,/正文-(?:B-tie|L0|Trial)/);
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
