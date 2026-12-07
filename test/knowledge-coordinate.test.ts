import test, {type TestContext} from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { dirname, join, relative } from "node:path";
import { fixture, write, writeFixtureScript, deliverAndSettle, PASS, sq, ROOT, NODE } from "./helpers.ts";
import { knowledgePath, writeIndex, writeProfile, writeRule, ruleText, receiptText } from "./knowledge-fixtures.ts";
import { digest } from "../src/infra/files.ts";
import { reviewKnowledgeMaterial } from "../src/core/review-call.ts";
import { parseReview } from "../src/core/review-parse.ts";
import { coordinate } from "../tools/coordinate.ts";
import { gapsPath, readGaps } from "../tools/coordination/gaps.ts";

const at = "2026-11-26T12:00:00.000Z", now=Date.parse(at), day=24*60*60_000, read=(p:string)=>readFileSync(p,"utf8");
const cli=join(ROOT,"tools/coordinate.ts"), args=(f:ReturnType<typeof fixture>,command:string,more:string[]=[])=>[command,"--project",f.repo,"--tasks-root",f.root,...more];
const run=(f:ReturnType<typeof fixture>,command:string,more:string[]=[],clock=now):any=>coordinate(args(f,command,more),clock);
const subprocess=(f:ReturnType<typeof fixture>,command:string,...more:string[])=>spawnSync(NODE,[cli,...args(f,command,more)],{env:f.env,encoding:"utf8",timeout:15_000});
function cliResult(f:ReturnType<typeof fixture>,command:string,...more:string[]) {
  const r=subprocess(f,command,...more);
  assert.equal(r.status,0,r.stderr); return JSON.parse(r.stdout);
}
function rejectedApply(f:ReturnType<typeof fixture>,id:string,reason:RegExp) {
  const r=subprocess(f,"提炼","--apply",id);
  assert.equal(r.status,1,r.stderr); assert.match(JSON.parse(r.stderr).error.raw,reason);
}
const pathToDecision=(f:ReturnType<typeof fixture>,id:string)=>join(f.repo,".dev-loop-coord","本人决定",id+".json");
const approve=(f:ReturnType<typeof fixture>,p:any)=>write(pathToDecision(f,p.planId),JSON.stringify({...p.decisionTemplate,reason:"替身：批准落盘该预览"},null,2));
function seed(repo:string, count:number, date=at) {
  const file=gapsPath(repo), head="| 时间 | 线索 | 类别 | 状态 | 原件 | ID |\n|---|---|---|---|---|---|\n";
  const rows=Array.from({length:count},(_,i)=>`| ${date} | 重试后需核对记录 ${i} | 评审缺口 | 待处理 | src/app.txt | ${digest("gap-"+i)} |\n`);
  return write(file,head+rows.join(""));
}
function fakeDistill(f:ReturnType<typeof fixture>, result:string) {
  const input=join(f.base,"distill-input.txt"), calls=join(f.base,"distill-calls");
  writeFixtureScript(join(f.repo,"distill.cjs"),"node",`const fs=require('node:fs'); const buf=fs.readFileSync(0,'utf8');
fs.writeFileSync(${JSON.stringify(input)},buf); fs.appendFileSync(${JSON.stringify(calls)},'call\\n');
const ctx=JSON.parse(buf.slice(buf.indexOf('\\n\\n')+2)); ${result}`);
  const file=join(f.repo,".autoreview.json"), cfg=existsSync(file) ? JSON.parse(read(file)) : {};
  write(file,JSON.stringify({...cfg,knowledge:{...cfg.knowledge,distillCmd:"distill.cjs"}}));
  return {input,calls};
}
const proposal=(edits:{path:string;from?:string;content:string;summary?:string}[])=>
  `console.log(JSON.stringify({changes:${JSON.stringify(edits)}.map(c=>({...c,summary:c.summary || '替身提炼',gaps:ctx.pending.map(g=>g.id)}))}));`;
function recorded(f:ReturnType<typeof fixture>, id:string, when=at, knowledgeAware=true, batch?:string) {
  const task={repo:f.repo,executionId:id,...(knowledgeAware && {profile:"后端",commonKnowledgeHash:digest("common")})};
  const dir=join(f.root,id), ledger=write(join(dir,"ledger.jsonl"),JSON.stringify({type:"开工",n:1,at:when,task,...(batch && {batch:[batch]})})+"\n");
  let n=1;
  const fact=<T extends object>(row:T)=>{
    const entry={n:++n,at:when,...row};
    appendFileSync(ledger,JSON.stringify(entry)+"\n"); return entry;
  };
  const review=(round:number,raw:string,result="通过",ruleHashes:Record<string,string>={})=>{
    const orig=write(join(dir,`review-${"a".repeat(40)}-r${round}-a${n}.md`),raw);
    fact({type:"评审",check:{result,evidence:[orig]},value:{round,ruleHashes}});
    return orig;
  };
  return {dir,ledger,fact,review};
}
const must=(n:number)=>"## 结论：需返修\n## 必修\n"+Array.from({length:n},(_,i)=>`${i+1}. 位置：src/app.txt:${i+1}\n   触发：重试\n   类别：①\n`).join("");
const recheck=(body:string)=>PASS.replace("## 上轮必修复查\n无","## 上轮必修复查\n"+body);

const repoNames=["repos/server","repos/web"];
function umbrella(t:TestContext) {
  const f=fixture(t), repo=join(f.base,"伞项目"), config=write(join(repo,".dev-loop-coord.json"),JSON.stringify({repos:[...repoNames].reverse()}));
  const repos=repoNames.map(name=>join(repo,name)), [server,web]=repos;
  const git=(cwd:string,...args:string[])=>execFileSync("git",["-c","user.name=Coord Test","-c","user.email=coord@example.invalid",...args],
    {cwd,encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
  for (const child of repos) {
    mkdirSync(child,{recursive:true}); git(child,"init","--template=","-b","dev");
    write(join(child,"src/app.txt"),"初始内容\n");
    git(child,"add","."); git(child,"commit","-m","base");
  }
  return {...f,repo,config,server,web,repos,childGit:git};
}
function multiClues(t:TestContext) {
  const f=umbrella(t), hashOf:Record<string,string>={};
  for (const child of f.repos) {
    writeIndex(child,"R1"); hashOf.R1=digest(read(writeRule(child,"R1")));
  }
  const serverRun=recorded({...f,repo:f.server},"server-exec",new Date(now-day).toISOString());
  serverRun.fact({type:"规则推送",channel:"dev-hook",value:{ruleId:"R1",ruleHash:hashOf.R1}});
  serverRun.review(1,must(1)+receiptText("必修第 1 条 ← [[R1]]","后端评审缺口"),"必修",hashOf);
  serverRun.review(2,recheck("第 1 条：接受异议")+receiptText(),"通过",hashOf); serverRun.fact({type:"完成"});
  const webRun=recorded({...f,repo:f.web},"web-exec");
  webRun.review(1,PASS+receiptText("无","前端评审缺口"),"通过",hashOf); webRun.fact({type:"完成"});
  const foreign=recorded({...f,repo:join(f.repo,"repos","unlisted")},"unlisted-exec");
  foreign.review(1,PASS+receiptText("无","非登记仓原文"),"通过",hashOf);
  const bug=write(join(f.repo,"issues/【bug】联调漏网.md"),"# 联调漏网\n引入批次：server-exec\n本该拦住：知识库：[[R1]] 未覆盖重试场景\n");
  return {...f,bug};
}

test("K4 A1：伞根收集两仓与问题单，同 ID 规则按仓统计",t=>{
  const f=multiClues(t), gate=run(f,"门禁");
  assert(gate.ok,JSON.stringify(gate.errors));
  const view=run(f,"rule-events"), stats=view.stats.filter((s:any)=>s.ruleId==="R1");
  assert.deepEqual(stats.map((s:any)=>[s.repo,s.injected,s.cited,s.overturned,s.penetrated,s.consecutiveZeroHitBatches,s.ineffectiveBatches]),[
    [f.server,1,1,1,1,0,1],[f.web,0,0,0,0,1,0]
  ]);
  assert(view.events.every((e:any)=>e.project===f.repo && e.repo===f.server && e.executionId==="server-exec"));
  const c=run(f,"收集");
  assert.equal(c.file,gapsPath(f.repo));
  assert.deepEqual(c.newGaps.filter((g:any)=>g.kind==="评审缺口").map((g:any)=>g.text),["后端评审缺口","前端评审缺口"]);
  assert(c.newGaps.some((g:any)=>g.kind==="漏网问题" && g.source.file===f.bug));
  const gaps=read(c.file); assert.doesNotMatch(gaps,/非登记仓原文/);
  assert.equal(run(f,"收集").appended,0); assert.equal(read(c.file),gaps);
  assert(f.repos.every(repo=>!existsSync(gapsPath(repo))));
});

test("K4 A1：门禁分仓核对 Profile 和锚点，开工保留 K3 的基线及漏填告警",t=>{
  const f=umbrella(t);
  f.childGit(f.server,"switch","-c","topic");
  for (const child of f.repos) {
    writeIndex(child,"R1"); writeRule(child,"R1",{globs:["src/server-only.txt"]});
  }
  write(join(f.server,"src/server-only.txt"),"仅后端匹配\n");
  writeRule(f.server,"R2",{types:["队列"]}); writeProfile(f.server,{knowledge:["队列"]});
  const old=write(join(f.server,"REVIEW.md"),"旧规则\n"), card=write(join(f.server,"card.json"),JSON.stringify({...f.raw,base:"topic"}));
  f.childGit(f.server,"add","."); f.childGit(f.server,"commit","-m","topic with server knowledge");
  write(join(f.repo,".autoreview.json"),JSON.stringify({knowledge:{maxActiveRulesPerType:1}}));
  const gate=run(f,"门禁");
  assert.equal(gate.ok,false); assert.deepEqual(gate.errors.map((e:any)=>e.file),[join(f.server,"docs/knowledge")]);
  assert.match(gate.errors[0].message,/后端.*2 张活跃规则/);
  const files=(warnings:any[],code:string)=>warnings.filter(w=>w.code===code).map(w=>w.file);
  assert.deepEqual(files(gate.warnings,"僵尸/锚点失效"),[knowledgePath(f.web,"rules/R1.md")]);
  assert.deepEqual(files(gate.warnings,"并存"),[old]);
  assert.deepEqual(files(gate.warnings,"未提交"),f.repos.map(repo=>join(repo,"docs/knowledge")));
  const {knowledgeWarnings}=run(f,"开工",["--card",card]);
  assert.deepEqual(files(knowledgeWarnings,"未提交"),[join(f.web,"docs/knowledge")]);
  assert.deepEqual(files(knowledgeWarnings,"未填profile"),[knowledgePath(f.server,"profiles.json")]);
});

test("K4 A2：跨仓拒绝与门禁失败无知识落盘，改正后分仓应用并结算",t=>{
  const f=multiClues(t), gaps=run(f,"收集").file, original=read(gaps), [server,web]=repoNames;
  const practice=(repo:string,id:string)=>`${repo}/docs/knowledge/practice/${id}.md`;
  const index=(repo:string)=>`${repo}/docs/knowledge/index.md`;
  const newCard=(path:string,id:string)=>({path,content:ruleText(id,{status:"🟡待验证"})});
  const move={from:practice(server,"Old"),path:`${server}/docs/knowledge/rules/Old.md`,content:ruleText("Old")};
  write(join(f.repo,move.from),ruleText("Old",{status:"🟡待验证"}));
  const paths=[newCard(practice(server,"S1"),"S1"),newCard(practice(web,"W1"),"W1")];
  const [serverIndex,webIndex]=[server,web].map(repo=>read(join(f.repo,index(repo))));
  const unchanged=()=>{
    assert.equal(read(gaps),original); assert.equal(read(join(f.repo,index(server))),serverIndex); assert.equal(read(join(f.repo,index(web))),webIndex);
    assert(paths.every(({path})=>!existsSync(join(f.repo,path)))); assert(existsSync(join(f.repo,move.from)));
    assert(!existsSync(join(f.repo,move.path))); assert(!existsSync(join(f.repo,"docs/knowledge")));
  };
  for (const [bad,reason] of [
    [newCard(practice("repos/unlisted","X"),"X"),/只允许修改已登记仓库/],
    [newCard("docs/knowledge/practice/X.md","X"),/只允许修改已登记仓库/],
    [{...move,path:`${web}/docs/knowledge/rules/Old.md`},/不允许跨仓提升/],
  ] as const) {
    fakeDistill(f,proposal([...paths,bad]));
    assert.throws(()=>run(f,"提炼"),reason); unchanged(); assert(!existsSync(join(f.repo,".dev-loop-coord/plans")));
  }
  const edits=[...paths,move,{path:index(server),content:serverIndex+"- [S1](practice/S1.md)\n- [Old](rules/Old.md)\n"},
    {path:index(web),content:webIndex+"- [W1](practice/W1.md)\n"}];
  fakeDistill(f,proposal([...edits.slice(0,-1),{path:index(web),content:"[坏链](practice/missing.md)\n"}]));
  const blocked=run(f,"提炼"); assert(!blocked.gate.ok);
  assert(blocked.gate.errors.some((e:any)=>e.file===join(f.repo,index(web))));
  approve(f,blocked); assert.throws(()=>run(f,"提炼",["--apply",blocked.planId]),/知识门禁未通过/); unchanged();

  const fake=fakeDistill(f,proposal(edits)), p=run(f,"提炼"); assert(p.gate.ok,JSON.stringify(p.gate.errors)); unchanged();
  const input=read(fake.input), ctx=JSON.parse(input.slice(input.indexOf("\n\n")+2));
  assert.match(input,/path 必须以 repos\[\]\.repo/);
  assert.deepEqual(ctx.repos.map((r:any)=>[r.repo,r.index,r.profiles,r.cards.length]),[[server,serverIndex,null,2],[web,webIndex,null,1]]);
  for (const text of ["后端评审缺口","前端评审缺口","未覆盖重试场景"])
    assert(ctx.pending.some((g:any)=>g.evidence?.includes(text)),text);
  assert.doesNotMatch(input,/非登记仓原文/);
  const decision=approve(f,p), flags=["--apply",p.planId];
  write(f.config,JSON.stringify({repos:[server]}));
  assert.throws(()=>run(f,"提炼",flags),/预览依据已变化/); unchanged();
  write(f.config,JSON.stringify({repos:repoNames}));
  const result=run(f,"提炼",flags); assert(result.applied.complete);
  for (const {path,content} of edits) assert.equal(read(join(f.repo,path)),content);
  assert(!existsSync(join(f.repo,move.from)));
  assert([...readGaps(f.repo).data.values()].every(({gap})=>gap.status==="已处理"));
  assert.equal(read(result.applied.results.find((r:any)=>r.path===gaps).original),original);
  rmSync(decision);
  assert(run(f,"提炼",flags).alreadyProcessed); assert.equal(read(fake.calls).split("\n").filter(Boolean).length,5);
});

test("项目主题：伞根 CLI 分仓提炼，两仓联动落盘；主题不得链接到另一仓",t=>{
  const f=multiClues(t), [server,web]=repoNames, gaps=cliResult(f,"收集").file, original=read(gaps);
  const existing="# 服务端重试背景\n只有服务端保存重试记录。\n";
  write(knowledgePath(f.server,"topics/retry.md"),existing);
  const edits=repoNames.flatMap((repo,i)=>{
    const id=i ? "WebRetry" : "ServerRetry", path=(p:string)=>`${repo}/docs/knowledge/${p}`;
    return [{path:path("index.md"),content:read(join(f.repo,path("index.md")))+"- [查阅重试背景](topics/retry.md)\n"},
      {path:path("topics/retry.md"),content:(i ? "# 前端重试背景\n" : existing)+`- [核对重试记录](../practice/${id}.md)\n`},
      {path:path(`practice/${id}.md`),content:ruleText(id,{status:"🟡待验证",extra:"[重试背景](../topics/retry.md)\n"})}];
  });
  const before=edits.map(e=>{const file=join(f.repo,e.path); return existsSync(file) ? read(file) : undefined;});
  const unchanged=()=>{
    for (const [i,e] of edits.entries()) {
      const file=join(f.repo,e.path);
      assert.equal(existsSync(file) ? read(file) : undefined,before[i],e.path);
    }
    assert.equal(read(gaps),original);
  };
  const otherRepo=relative(dirname(join(f.repo,edits[1].path)),knowledgePath(f.web,"rules/R1.md"));
  fakeDistill(f,proposal(edits.map((e,i)=>i===1 ? {...e,content:`[错连前端规则](${otherRepo})\n`} : e)));
  const blocked=cliResult(f,"提炼"); assert.equal(blocked.gate.ok,false);
  assert(blocked.gate.errors.some((e:any)=>e.file===join(f.repo,edits[1].path) && /越界/.test(e.message)));
  approve(f,blocked); rejectedApply(f,blocked.planId,/知识门禁未通过/); unchanged();

  const fake=fakeDistill(f,proposal(edits)), p=cliResult(f,"提炼");
  assert(p.gate.ok,JSON.stringify(p.gate.errors)); unchanged();
  const ctx=JSON.parse(read(fake.input).split("\n\n").at(-1)!);
  assert.deepEqual(ctx.repos.map((r:any)=>r.repo),[server,web]);
  assert.deepEqual(ctx.repos[0].topics,[{file:join(f.repo,edits[1].path),text:existing}]);
  assert(!Object.hasOwn(ctx.repos[1],"topics") && !Object.hasOwn(ctx.knowledge,"topics"));
  assert(ctx.repos[1].cards.every((c:any)=>c.file.startsWith(f.web+"/")));
  for (const [text,repo] of [["后端评审缺口",server],["前端评审缺口",web]])
    assert(ctx.pending.some((g:any)=>g.text===text && g.repo===repo && g.evidence?.includes(text)),text);
  const flags=["--apply",p.planId];
  rejectedApply(f,p.planId,/唯一的本人决定/); unchanged();
  approve(f,p); assert(cliResult(f,"提炼",...flags).applied.complete);
  for (const {path,content} of edits) assert.equal(read(join(f.repo,path)),content);
  assert([...readGaps(f.repo).data.values()].every(({gap})=>gap.status==="已处理"));
  assert(cliResult(f,"门禁").ok); assert(cliResult(f,"提炼",...flags).alreadyProcessed);
  assert.equal(read(fake.calls),"call\ncall\n");
});

test("K4 A3：开工与门禁同步拒绝非法 repos",t=>{
  const f=umbrella(t);
  mkdirSync(join(f.base,"outside")); symlinkSync(f.server,join(f.repo,"repos/link"));
  for (const repos of [["../outside"],["repos/missing"],["repos/link"],["repos","repos/server"]]) {
    write(f.config,JSON.stringify({repos}));
    for (const cmd of ["开工","门禁"]) {
      const r=subprocess(f,cmd); assert.equal(r.status,1,r.stderr); assert.match(JSON.parse(r.stderr).error.raw,/repos.*(?:不合法|互含嵌套)/);
    }
  }
  for (const repos of [null,[],[2],["."],[f.server],["repos/server/.git/objects"],["repos/server/.","repos/server"]]) {
    write(f.config,JSON.stringify({repos}));
    assert.throws(()=>run(f,"开工"),/repos/); assert.throws(()=>run(f,"门禁"),/repos/);
  }
  assert(!existsSync(join(f.repo,".dev-loop-coord")));
});

test("K4 A4：dev-hook 先于同执行引用，按批去重且首月只记失效线索",t=>{
  const f=fixture(t); writeIndex(f.repo,"R1"); const file=writeRule(f.repo,"R1"), original=read(file), ruleHashes={R1:digest(original)};
  const dev=(b:ReturnType<typeof recorded>,channel="dev-hook")=>b.fact({type:"规则推送",channel,value:{ruleId:"R1",ruleHash:ruleHashes.R1}});
  const cite=(b:ReturnType<typeof recorded>,round=1)=>b.review(round,must(1)+receiptText("必修第 1 条 ← [[R1]]"),"必修",ruleHashes);
  const book=(id:string,batch=id)=>recorded(f,id,at,true,batch);
  const first=book("first","shared-batch"); dev(first); dev(first); cite(first); cite(first,2);
  const repeated=book("repeated","shared-batch"); dev(repeated); cite(repeated);
  const late=book("late"); cite(late); dev(late);
  const auto=book("automatic"); dev(auto,"review-auto"); cite(auto);
  dev(book("push-only","split-batch")); cite(book("cite-only","split-batch"));
  const stats=()=>run(f,"rule-events").stats.find((s:any)=>s.ruleId==="R1");
  assert.deepEqual([stats().ineffectiveBatches,stats().suspectedIneffective],[1,false]);
  const second=book("second"); dev(second); cite(second);
  assert.deepEqual([stats().ineffectiveBatches,stats().suspectedIneffective],[2,true]);
  const c=run(f,"收集"); assert(c.observeOnly); assert.match(read(c.file),/失效\/表述不清：R1/);
  assert.equal(run(f,"收集").appended,0);
  fakeDistill(f,proposal([{path:"docs/knowledge/rules/R1.md",content:original.replace("🟢生效","⚫已废弃")} ]));
  assert.throws(()=>run(f,"提炼"),/首月仅观测/); assert.equal(read(file),original);
});

test("K3 A5：开工给出未提交与漏填 profile，门禁只告警仍为 ok",t=>{
  const f=fixture(t); writeIndex(f.repo,"B1"); writeRule(f.repo,"B1");
  write(knowledgePath(f.repo,"profiles.json"),JSON.stringify({profiles:{前端:{},后端:{}}}));
  const before=f.git("status","--porcelain"), opening=subprocess(f,"开工","--card",f.card), gate=subprocess(f,"门禁");
  assert.equal(opening.status,0,opening.stderr); assert.equal(gate.status,0,gate.stderr);
  const {knowledgeWarnings}=JSON.parse(opening.stdout), report=JSON.parse(gate.stdout);
  const edits=knowledgeWarnings.filter((w:any)=>w.code==="未提交");
  assert.equal(edits.length,1,"开工只报告一条起点差异告警");
  assert.match(edits[0].message,/工作区存在未提交的 `docs\/knowledge\/`.*docs\/knowledge\/profiles\.json/);
  assert.match(knowledgeWarnings.find((w:any)=>w.code==="未填profile")?.message ?? "",/仓库已定义 Profile（后端、前端）.*本卡未填写 `profile`/);
  assert.equal(report.ok,true); assert.deepEqual(report.errors,[]);
  assert.deepEqual(report.warnings.filter((w:any)=>w.code==="未提交"),edits);
  assert.equal(f.git("status","--porcelain"),before); assert(!existsSync(join(f.repo,".dev-loop-coord")));
});

test("K3 A5：指定卡后比较卡的 base，门禁用 dev 或回退 HEAD",t=>{
  const f=fixture(t); f.git("checkout","-b","topic");
  writeIndex(f.repo,"B1"); const rule=writeRule(f.repo,"B1"); writeProfile(f.repo,{});
  f.git("add","docs/knowledge"); f.git("commit","-m","topic knowledge");
  write(f.card,JSON.stringify({...f.raw,base:"topic"}));
  const opening=run(f,"开工",["--card",f.card]).knowledgeWarnings;
  assert.deepEqual(opening.map((w:any)=>w.code),["未填profile"]);
  assert.match(opening[0].message,/Profile（后端）/);
  const changes=()=>run(f,"门禁").warnings.filter((w:any)=>w.code==="未提交");
  assert.equal(changes().length,1,"门禁不受卡上的 topic 覆盖");
  f.git("branch","-m","dev","old-dev"); assert.deepEqual(changes(),[]);
  appendFileSync(rule,"尚未提交的内容\n");
  assert.match(changes()[0]?.message ?? "",/docs\/knowledge\/rules\/B1\.md/);
});

test("项目主题：另一分支字节相同的未跟踪副本不告警，真实差异和不可读状态仍提示",t=>{
  const f=fixture(t), body="# 重试背景\n保留旧值。\n", topic="topics/重试.md", file=knowledgePath(f.repo,topic);
  f.git("branch","coord");
  const copy=[writeIndex(f.repo,"R1"),writeRule(f.repo,"R1"),write(knowledgePath(f.repo,"profiles.json"),'{"profiles":{}}'),write(file,body)];
  const contents=copy.map(read);
  f.git("add","docs/knowledge"); f.git("commit","-m","dev knowledge only"); f.git("switch","coord");
  copy.forEach((path,i)=>write(path,contents[i]));
  const path="docs/knowledge/"+topic;
  assert(f.git("diff","--name-only","-z","dev","--",path).startsWith(path));
  assert(f.git("ls-files","--others","--exclude-standard","-z","--",path).startsWith(path));
  write(join(f.repo,".git/info/exclude"),"docs/knowledge/topics/ignored.md\n");
  write(knowledgePath(f.repo,"topics/ignored.md"),"# 被忽略的新文件\n");
  const scan=()=>[run(f,"开工",["--card",f.card]).knowledgeWarnings,run(f,"门禁").warnings]
    .map(ws=>ws.filter((w:any)=>w.code==="未提交").map((w:any)=>w.message));
  assert.deepEqual(scan(),[[],[]]);
  const fresh=write(knowledgePath(f.repo,"topics/new.md"),"# 真正新增\n");
  write(file,body.replaceAll("\n","\r\n")); rmSync(copy[2]);
  for (const messages of scan()) {
    assert.equal(messages.length,1);
    for (const p of [topic,"topics/new.md","profiles.json"]) assert(messages[0].includes(p));
    assert.doesNotMatch(messages[0],/ignored\.md|index\.md|R1\.md/);
  }
  rmSync(fresh); write(copy[2],contents[2]);
  rmSync(file); symlinkSync(write(join(f.base,"identical.md"),body),file);
  for (const [warning] of scan()) assert(warning?.includes(topic),"符号链接不能用内容比对消告警");
  assert(!run(f,"门禁").ok);
  rmSync(file); write(file,body);
  const oid=f.git("rev-parse","dev:"+path);
  rmSync(join(f.repo,".git/objects",oid.slice(0,2),oid.slice(2)));
  for (const [warning] of scan()) assert(warning?.includes(topic),"起点 blob 缺失不能按相同处理");
});

test("项目主题：与起点同内容的工作区副本不掩盖真正的暂存删除",t=>{
  const f=fixture(t), path="docs/knowledge/topics/retry.md", file=write(join(f.repo,path),"# 重试背景\n");
  f.git("add",path); f.git("commit","-m","committed topic");
  f.git("rm","--cached","--",path); assert(existsSync(file));
  const gate=run(f,"门禁"); assert(gate.ok);
  assert(gate.warnings.some((w:any)=>w.code==="未提交" && w.message.includes(path)));
});

test("K1 A7：门禁逐项拦截体量、缺段、坏链，合规与并存告警可区分",t=>{
  const f=fixture(t), index=writeIndex(f.repo,"Valid"), card=writeRule(f.repo,"Valid");
  const baseline=read(card), short=read(index), check=()=>{
    const r=subprocess(f,"门禁"); return {status:r.status,...JSON.parse(r.stdout)};
  };
  write(join(f.repo,"REVIEW.md"),"Old review text");
  const pass=check(); assert.equal(pass.status,0); assert(pass.ok); assert.match(pass.warnings.find((w:any)=>w.code==="并存").message,/旧 REVIEW\.md 未再加载/);
  for (const [file,content,reason] of [
    [index,short+"空行\n".repeat(79),/81 行，超过 80/],
    [card,baseline+"追加\n".repeat(50),/超过 60 行/],
    [card,baseline.replace("## 反模式","## 草稿"),/缺少非空.*反模式/],
    [card,baseline.replace(/正文-Valid[^\n]+\n/,"\n"),/正确做法/],
    [card,baseline+"[欠缺](./missing.md#还没有)\n",/相对链接坏链/],
    [card,baseline.replace('cardTypes: ["后端"]','cardTypes: 后端'),/frontmatter 数组/]
  ] as const) {
    const original=read(file); write(file,content);
    const invalid=check(); assert.equal(invalid.status,1); assert.equal(invalid.ok,false);
    assert(invalid.errors.some((e:any)=>e.file===file && reason.test(e.message)),JSON.stringify(invalid.errors));
    write(file,original);
  }
  for (let i=1;i<=15;i++) writeRule(f.repo,"Extra-"+i);
  assert.match(JSON.stringify(check().errors),/后端.*16 张活跃规则，超过 15/);
});

test("K1 A8：真实替身执行顺利通过写 0 行；缺口与漏网只追加 gaps.md",async t=>{
  const reviewWithGap=PASS+receiptText("无","并发时需保留原始状态"), f=fixture(t,{reviewer:`if grep -q abnormal src/app.txt; then printf %s ${sq(reviewWithGap)}; else printf %s ${sq(PASS+receiptText())}; fi`});
  appendFileSync(join(f.repo,".gitignore"),".dev-loop-coord/\n"); f.git("add",".");f.git("commit","-m","ignore private data");
  const task=await f.prepare(); write(join(task.worktree,"src/app.txt"),"ordinary delivery\n");
  await deliverAndSettle(task.dir);
  const stateDir=join(f.repo,".dev-loop-coord");
  assert.equal(run(f,"收集").appended,0); assert(!existsSync(stateDir));
  write(f.card,JSON.stringify({...f.raw,name:"有缺口"}));
  const exceptional=await f.prepare(); write(join(exceptional.worktree,"src/app.txt"),"abnormal delivery\n"); await deliverAndSettle(exceptional.dir);
  assert(!existsSync(stateDir),"核心没有创建协调目录");
  const issue=write(join(f.repo,"issues","【bug】并发丢状态.md"),"# 【bug】并发丢状态\n本该拦住：新问题\n");
  f.git("add",f.card,issue); f.git("commit","-m","add issue evidence");
  const before=f.git("status","--porcelain"), l=read(join(exceptional.dir,"ledger.jsonl"));
  const collection=subprocess(f,"收集"); assert.equal(collection.status,0,collection.stderr);
  const result=JSON.parse(collection.stdout); assert.equal(result.appended,2);
  assert.deepEqual(readdirSync(stateDir),["gaps.md"]);
  const bytes=read(gapsPath(f.repo)); assert.match(bytes,/评审缺口/); assert.match(bytes,/漏网问题/);
  assert.equal(run(f,"收集").appended,0); assert.equal(read(gapsPath(f.repo)),bytes);
  assert.equal(f.git("status","--porcelain"),before); assert.equal(read(join(exceptional.dir,"ledger.jsonl")),l);
  assert(!existsSync(knowledgePath(f.repo,"rules"))); assert(!existsSync(knowledgePath(f.repo,"practice")));
});

test("项目主题：单仓 CLI 同计划预览落盘、结算，下一卡按需读取提交快照",async t=>{
  const f=fixture(t), index="index.md", topic="topics/后端/重试 记录.md", card="practice/Retry.md";
  const newTopicLink="<topics/后端/重试 记录.md>", originalIndex=`# 项目知识\n- [重试专题](${newTopicLink})\n`;
  const originalTopic="# 重试记录\n主题正文只整理既有记录。\n"+"背景说明。\n".repeat(80);
  write(knowledgePath(f.repo,index),originalIndex); write(knowledgePath(f.repo,topic),originalTopic);
  write(knowledgePath(f.repo,"topics/not-indexed.md"),"# 未登记主题\n");
  writeRule(f.repo,"Existing",{types:["通用"]});
  f.git("add","docs/knowledge"); f.git("commit","-m","existing project knowledge");
  const base=f.git("rev-parse","HEAD"), gaps=seed(f.repo,1), raw=read(gaps);
  const docs=[{path:index,content:originalIndex.replace("重试专题","重试后从哪里开始核对")},
    {path:topic,content:originalTopic+"- [如何核对重试记录](../../practice/Retry.md#触发场景)\n"},
    {path:card,content:ruleText("Retry",{types:["通用"],status:"🟡待验证",extra:"[重试背景](<../topics/后端/重试 记录.md>)\n"})}];
  const fake=fakeDistill(f,proposal(docs.map(e=>({...e,path:"docs/knowledge/"+e.path}))));
  const unchanged=()=>{
    assert.equal(read(knowledgePath(f.repo,index)),originalIndex); assert.equal(read(knowledgePath(f.repo,topic)),originalTopic);
    assert.equal(read(gaps),raw); assert(!existsSync(knowledgePath(f.repo,card)));
  };
  const p=cliResult(f,"提炼"); assert(p.gate.ok,JSON.stringify(p.gate.errors)); unchanged();
  const material=read(fake.input), ctx=JSON.parse(material.split("\n\n").at(-1)!);
  assert.deepEqual(ctx.knowledge.topics,[{file:knowledgePath(f.repo,"topics/not-indexed.md"),text:"# 未登记主题\n"},
    {file:knowledgePath(f.repo,topic),text:originalTopic}]);
  assert(ctx.knowledge.cards.some((c:any)=>c.file===knowledgePath(f.repo,"rules/Existing.md")));
  assert(ctx.pending.some((g:any)=>g.evidence==="good\n"));
  assert.match(material,/已有主题不能作为批准新业务规则的依据/);
  assert.deepEqual(p.proposal.changes.map(({path,content}:any)=>({path,content})),docs.map(e=>({...e,path:"docs/knowledge/"+e.path})));
  assert(p.proposal.changes.every((e:any)=>e.gaps.length===1 && e.gaps[0]===ctx.pending[0].id));
  rejectedApply(f,p.planId,/唯一的本人决定/); unchanged();
  approve(f,p);
  appendFileSync(knowledgePath(f.repo,topic),"预览后新增的原文\n");
  rejectedApply(f,p.planId,/预览依据已变化/);
  write(knowledgePath(f.repo,topic),originalTopic); unchanged();
  const result=cliResult(f,"提炼","--apply",p.planId);
  assert(result.applied.complete); assert.equal(result.applied.results.at(-1).kind,"线索结算");
  for (const {path,content} of docs) assert.equal(read(knowledgePath(f.repo,path)),content);
  assert.deepEqual([...readGaps(f.repo).data.values()].map(({gap})=>gap.status),["已处理"]);
  assert(cliResult(f,"提炼","--apply",p.planId).alreadyProcessed); assert.equal(read(fake.calls),"call\n");
  assert.equal(f.git("rev-parse","HEAD"),base,"提炼只写文件，不替本人提交");
  f.git("add","docs/knowledge"); f.git("commit","-m","approved knowledge in fixture");
  appendFileSync(knowledgePath(f.repo,topic),"WORKTREE-TOPIC-ONLY\n");
  const x=await f.prepare(), saved=(path:string)=>join(x.dir,"knowledge/project",path);
  assert(x.knowledgeWarnings?.some(w=>w.includes(topic)),"开卡识别真正的主题改动");
  for (const {path,content} of docs) assert.equal(read(saved(path)),content);
  await f.call(["开窗口",x.executionId]);
  const opening=read(join(x.dir,readdirSync(x.dir).find(name=>/^opening-\d+\.md$/.test(name))!));
  for (const {path} of docs) assert(opening.includes(saved(path)),path);
  assert.doesNotMatch(opening,/主题正文只整理|WORKTREE-TOPIC-ONLY|not-indexed/);
  const review=reviewKnowledgeMaterial(x,x.baseCommit,["src/app.txt"]);
  assert.deepEqual(review.chosen.map(c=>c.id),["Existing"]);
  assert(review.material.join("\n").includes(saved(topic))); assert.doesNotMatch(review.material.join("\n"),/主题正文只整理/);
});

test("K1 A9：开工只读提示，预览与模型提案绑定，授权后落盘、归档、双 Agent 幂等",async t=>{
  const f=fixture(t); seed(f.repo,5);
  const path="docs/knowledge/practice/P1.md", fake=fakeDistill(f,proposal([
    {path,content:ruleText("P1",{status:"🟡待验证"})},
    {path:"docs/knowledge/index.md",content:"# 经验\n- [P1](practice/P1.md)\n"}
  ]));
  const original=read(gapsPath(f.repo));
  const start=run(f,"开工"); assert.equal(start.distillReady,true);assert.equal(start.pendingGaps,5);
  assert.match(start.distillCommand,/^node tools\/coordinate\.ts 提炼 --project /); assert(start.distillCommand.includes(f.repo));
  assert(!existsSync(fake.calls)); assert.deepEqual(readdirSync(join(f.repo,".dev-loop-coord")),["gaps.md"]);
  const p=run(f,"提炼"); assert(p.gate.ok); assert.equal(p.planId,p.proposalId); assert.match(p.planId,/^[a-f0-9]{64}$/);
  assert(!existsSync(join(f.repo,path))); assert.equal(read(gapsPath(f.repo)),original);
  const ctx=JSON.parse(read(fake.input).split("\n\n").at(-1)!);
  assert.deepEqual(Object.keys(ctx.knowledge),["cards"],"无主题材料保持旧协议，不加空字段");
  assert.equal(p.proposal.basis,digest(JSON.stringify([ctx,original],null,2)+"\n"));
  mkdirSync(knowledgePath(f.repo,"topics/empty"),{recursive:true});
  assert.throws(()=>run(f,"提炼",["--apply",p.planId]),/唯一的本人决定/);
  const decision=approve(f,p), flags=["--decision",decision,"--apply",p.planId];
  const A=run(f,"提炼",flags,now+2*day); assert(A.applied.complete); assert.equal(A.alreadyProcessed,false);
  assert.equal(read(join(f.repo,path)),ruleText("P1",{status:"🟡待验证"}));
  const settled=readGaps(f.repo);
  assert.equal([...settled.data.values()].filter(({gap})=>gap.status==="已处理").length,5);
  assert.equal(settled.adoptedAt,now,"未先收集时也要为首次落盘固定观察起点");
  const planDir=join(f.repo,".dev-loop-coord","plans",p.planId);
  assert.equal(read(join(planDir,"decision.original.json")),read(decision));
  assert.equal(read(join(planDir,"2.original")),original);
  const stamp=read(join(planDir,"distilled.json"));
  rmSync(decision);
  const B=run(f,"提炼",["--apply",p.planId],now+3*day); assert(B.alreadyProcessed); assert.deepEqual(B.applied,A.applied);
  assert.equal(read(join(planDir,"distilled.json")),stamp); assert.equal(read(fake.calls),"call\n");
  const after=run(f,"开工",[],now+3*day); assert.equal(after.daysSinceLastDistill,1); assert.equal(after.pendingGaps,0); assert(!after.distillReady);
});

test("项目主题：不允许题页冒充提升源，链接、拟写入路径都遵守普通文件边界",t=>{
  const f=fixture(t), path=(p:string)=>"docs/knowledge/"+p, absolute=(p:string)=>join(f.repo,path(p));
  const gaps=seed(f.repo,1), queued=read(gaps), topic=path("topics/forged.md"), forged=ruleText("Forged",{status:"🟡待验证"});
  writeIndex(f.repo); write(join(f.repo,topic),forged);
  const nested=absolute("topics/nested"), folder=absolute("topics/folder.md");
  mkdirSync(nested,{recursive:true}); f.git("-C",nested,"init","--template=","-b","dev"); mkdirSync(folder);
  const wiki=write(join(f.repo,"docs/wiki.md"),"# 原有 Wiki\n");
  symlinkSync(wiki,absolute("topics/link.md"));
  for (const [edit,reason] of [
    [{from:topic,path:path("rules/Forged.md"),content:ruleText("Forged")},/主题不能使用 from/],
    [{path:path("topics/folder.md"),content:"# 目录不是文件\n"},/须为普通文件/],
    [{path:path("topics/link.md"),content:"# 不跟随链接\n"},/不是登记范围内的普通路径/],
    [{path:path("topics/nested/foreign.md"),content:"# 不写其他仓\n"},/不能跨入其他 Git 仓/],
  ] as const) {
    fakeDistill(f,proposal([edit])); assert.throws(()=>run(f,"提炼"),reason);
  }
  rmSync(nested,{recursive:true}); rmSync(absolute("topics/link.md"));
  const page=absolute("topics/background.md");
  write(page,`# 主题\n[原有 Wiki](../../wiki.md#原有-wiki)\n[外部参考](https://example.invalid/)\n[本机证据指针](<${wiki}#由外部原件负责的定位>)\n`);
  symlinkSync(wiki,join(f.repo,"docs/wiki-link.md"));
  assert(run(f,"门禁").ok);
  for (const link of ["folder.md","missing.md","Background.md","../../Knowledge/topics/background.md","../../wiki-link.md"]) {
    const original=read(page); appendFileSync(page,`[坏链](<${link}>)\n`);
    const gate=run(f,"门禁");
    assert(!gate.ok && gate.errors.some((e:any)=>e.file===page && /坏链/.test(e.message)),`${link}: ${JSON.stringify(gate.errors)}`);
    write(page,original);
  }
  fakeDistill(f,proposal([path("topics/conflict.md"),path("topics/conflict.md/child.md")].map(path=>({path,content:"# 新主题\n"}))));
  assert.throws(()=>run(f,"提炼"),/计划内知识文件与目录冲突/);
  fakeDistill(f,proposal([{path:topic,content:"# 没有线索\n"}]).replace("ctx.pending.map(g=>g.id)",'["外来的线索"]'));
  assert.throws(()=>run(f,"提炼"),/非本项目或非待处理线索/);
  assert.equal(read(join(f.repo,topic)),forged); assert.equal(read(gaps),queued);
  assert(!existsSync(absolute("rules/Forged.md")) && !existsSync(join(f.repo,".dev-loop-coord/plans")));
});

test("提炼按本仓实际可选 Profile 诊断无法读取的新卡，普通开工照常",t=>{
  const f=fixture(t), path="docs/knowledge/practice/P1.md"; writeIndex(f.repo); seed(f.repo,1);
  writeRule(f.repo,"Older",{types:["历史自定义"],status:"🟡待验证"});
  fakeDistill(f,proposal([{path,content:ruleText("P1",{types:["未配置的类别"],status:"🟡待验证"})}]));
  const preview=run(f,"提炼");
  assert(preview.gate.warnings.some((w:any)=>w.code==="卡类未覆盖" && w.ruleId==="P1"));
  assert(run(f,"门禁").ok);
  writeProfile(f.repo,{knowledge:["未配置的类别"]});
  const covered=run(f,"提炼");
  assert(covered.gate.ok && !covered.gate.warnings.some((w:any)=>w.code==="卡类未覆盖"));
});

test("K1 A9 guard：门禁不合格、变更后的预览和被篡改的决定均拒绝落盘",t=>{
  const f=fixture(t), original=seed(f.repo,5), index="docs/knowledge/index.md", practice="docs/knowledge/practice/P1.md";
  fakeDistill(f,proposal([{path:practice,content:ruleText("P1",{status:"🟡待验证"})},{path:index,content:"# 空\n"+"占位\n".repeat(80)}]));
  const bad=run(f,"提炼"); assert.equal(bad.gate.ok,false); approve(f,bad);
  assert.throws(()=>run(f,"提炼",["--apply",bad.planId]),/知识门禁未通过.*超过 80 行/);
  assert(!existsSync(join(f.repo,practice)));
  fakeDistill(f,proposal([{path:practice,content:ruleText("P1",{status:"🟡待验证"})},{path:index,content:"# 新索引\n"}]));
  const good=run(f,"提炼"); const decision=approve(f,good);
  appendFileSync(original,"\n新线索表注释\n");
  assert.throws(()=>run(f,"提炼",["--apply",good.planId]),/预览依据已变化/);
  const fresh=run(f,"提炼"); assert.notEqual(fresh.planId,good.planId);
  const edited=JSON.parse(read(approve(f,fresh))); edited.proposal.changes[0].summary="未预览的正文";
  write(pathToDecision(f,fresh.planId),JSON.stringify(edited));
  assert.throws(()=>run(f,"提炼",["--apply",fresh.planId]),/与预览 planId 不符/);
  assert(!existsSync(join(f.repo,index))); assert(!existsSync(join(f.repo,practice))); assert(existsSync(decision));
});

test("K1 A10：按账本现算误报率、失效锚点及穿透；观察期不淘汰规则",t=>{
  const f=fixture(t); writeIndex(f.repo,"R1","Dead"); const live=writeRule(f.repo,"R1"), dead=writeRule(f.repo,"Dead",{globs:["gone/**"]});
  const former=write(join(f.repo,"gone","only.txt"),"示例\n"); f.git("add",".");f.git("commit","-m","tracked anchor");
  const hashes={R1:digest(read(live)),Dead:digest(read(dead))};
  for (const [i,channel] of ["dev-hook","review-auto"].entries()) {
    const b=recorded(f,"false-positive-"+i);
    b.fact({type:"规则推送",channel,value:{ruleId:"R1",ruleHash:hashes.R1,triggerPath:"src/app.txt",round:1}});
    b.review(1,must(1)+receiptText("必修第 1 条 ← [[R1]]"),"必修",hashes);
    b.review(2,recheck("第 1 条：接受异议 —— 现有边界允许。")+receiptText(),"通过",hashes);
    b.fact({type:"完成"});
  }
  write(join(f.repo,"issues","【bug】规则漏网.md"),"# 【bug】规则漏网\n本该拦住：[[R1]] 漏检。\n引入批次：false-positive-1\n");
  assert(!run(f,"门禁").warnings.some((w:any)=>w.ruleId==="Dead"));
  rmSync(former);
  const stat=run(f,"rule-events"), r=stat.stats.find((v:any)=>v.ruleId==="R1");
  assert.deepEqual([r.injected,r.cited,r.overturned,r.penetrated,r.overturnedRatio],[2,2,2,1,1]);
  assert.deepEqual(stat.events.filter((e:any)=>e.event==="injected").map((e:any)=>e.channel),["dev-hook","review-auto"]);
  assert(stat.events.filter((e:any)=>e.event==="overturned").every((e:any)=>e.ruleHash===hashes.R1 && e.item===1));
  const result=run(f,"收集"); assert(result.observeOnly);
  const text=read(gapsPath(f.repo)); assert.match(text,/疑似误报.*2\/2/); assert.match(text,/僵尸\/锚点失效：Dead 的 globs 在当前仓库匹配 0 文件/); assert.match(text,/穿透：R1/);
  fakeDistill(f,proposal([{path:"docs/knowledge/rules/R1.md",content:read(live).replace("🟢生效","⚫已废弃")} ]));
  assert.throws(()=>run(f,"提炼"),/首月仅观测/);
  assert.equal(digest(read(live)),hashes.R1); assert.equal(digest(read(dead)),hashes.Dead);
});

test("K1 A10 复审：首次收集历史线索后立即提炼，仍保护完整 30 天",t=>{
  const f=fixture(t), oldAt=new Date(now-60*day).toISOString(), legacy=recorded(f,"before-k1",oldAt,false);
  legacy.review(1,PASS+receiptText("无","重试时保留旧值"));
  for (const _ of [0,1]) legacy.fact({type:"复测",kind:"产品",check:{result:"失败"}});
  writeIndex(f.repo,"R-legacy");
  const rule=writeRule(f.repo,"R-legacy"), original=read(rule);
  const fake=fakeDistill(f,proposal([{path:"docs/knowledge/rules/R-legacy.md",content:original.replace("🟢生效","⚫已废弃")} ]));

  const opening=run(f,"开工");
  assert.equal(opening.observeOnly,true);
  assert.equal(opening.daysSinceLastDistill,60,"沉淀提示可看历史事件时间，不代表已过观察期");
  assert.equal(opening.distillReady,true);
  assert(!existsSync(gapsPath(f.repo))); assert(!existsSync(fake.calls));
  const first=run(f,"收集");
  assert.equal(first.observeOnly,true); assert.equal(first.appended,2);
  const stored=readGaps(f.repo);
  assert.deepEqual([...stored.data.values()].map(({gap})=>[gap.kind,gap.at]),[["评审缺口",oldAt],["反复返修",oldAt]]);
  assert.throws(()=>run(f,"提炼",[],now+1),/首月仅观测/);
  assert.equal(stored.adoptedAt,now);
  assert.deepEqual(readdirSync(join(f.repo,".dev-loop-coord")),["gaps.md"]);
  assert.equal(run(f,"收集",[],now+15*day).appended,0);
  assert.equal(read(gapsPath(f.repo)),stored.raw,"重复收集不刷新接入时间或重复写线索");
  assert.equal(run(f,"开工",[],now+30*day-1).observeOnly,true);
  const after=run(f,"提炼",[],now+30*day);
  assert.equal(after.observeOnly,false); assert.match(after.proposal.changes[0].content,/⚫已废弃/);
  assert.equal(read(rule),original,"过了观察期仍只预览，不改规则");
});

test("K1 A10 复审：无接入标记的旧线索表按首次收集补记，不重复追加旧行",t=>{
  const f=fixture(t), file=seed(f.repo,2,new Date(now-60*day).toISOString()), raw=read(file);
  assert.equal(run(f,"开工").observeOnly,true);
  assert.equal(read(file),raw,"只读开工不补写旧线索表");
  const c=run(f,"收集"), store=readGaps(f.repo);
  assert.equal(c.observeOnly,true); assert.equal(c.appended,0);
  assert.equal(store.adoptedAt,now); assert.equal(store.data.size,2);
  assert(store.raw.endsWith(raw),"只补一条元数据，旧表字节不变");
  assert.equal(run(f,"开工",[],now+29*day).observeOnly,true);
  assert.equal(run(f,"开工",[],now+30*day).observeOnly,false);
});

test("K1 T3 / 同轮复核 A3：无组长复核的旧账本保留原引用、出处和统计",t=>{
  const f=fixture(t); const b=recorded(f,"receipt-three"), ruleHashes={R1:digest("R1"),R2:digest("R2"),R3:digest("R3")};
  const first=b.review(1,must(3)+receiptText("必修第 2 条 ← [[R2]]"),"必修",ruleHashes);
  const second=b.review(2,recheck("第 1 条：已修\n第 2 条：接受异议\n第 3 条：已修")+receiptText(),"通过",ruleHashes);
  const view=run(f,"rule-events");
  assert.deepEqual(view.events.map((e:any)=>[e.event,e.ruleId,e.item,e.round,e.ruleHash,e.source]),[
    ["cited","R2",2,1,ruleHashes.R2,{file:first}],["overturned","R2",2,1,ruleHashes.R2,{file:second}]
  ]);
  const {cited,overturned,overturnedRatio,source}=view.stats.find((s:any)=>s.ruleId==="R2");
  assert.deepEqual([cited,overturned,overturnedRatio,source],[1,1,1,{file:first}]);
  assert(!existsSync(gapsPath(f.repo)));
  write(gapsPath(f.repo),"| 有误 |\n"); assert.deepEqual(run(f,"rule-events").events,view.events,"观测不得依赖线索表");
});

function groupReviewed(f:ReturnType<typeof fixture>,id:string) {
  const b=recorded(f,id);
  let attempt=0;
  const full=(raw:string,ruleHashes:Record<string,string>,{round=1,sha="a".repeat(40),key="inputs"}={})=>{
    const parsed=parseReview(raw,round,new Set(Object.keys(ruleHashes)));
    assert(parsed.ok);
    const {mustFix:items,itemNumbers,ruleReceipt,acceptedObjections}=parsed.review;
    const orig=write(join(b.dir,`review-${sha}-r${round}-a${++attempt}.md`),raw);
    return b.fact({type:"评审",sha,key,check:{result:items.length ? "必修" : "通过",evidence:[orig]},
      value:{round,items,itemNumbers,ruleReceipt,ruleHashes,acceptedObjections}});
  };
  // 复核只保存被复核行、撤项和剩余原编号，原规则回执不重复落账。
  const partial=(parent:Pick<ReturnType<typeof full>,"n"|"sha"|"key"> & {value:{round:number;items:string[];itemNumbers:number[]}},
    removed:number[],binding:Partial<{sha:string;key:string}>={})=>{
    const {round,items,itemNumbers}=parent.value, kept=itemNumbers.filter(n=>!removed.includes(n));
    const prefix=join(b.dir,`review-recheck-${++attempt}`);
    const evidence=[write(prefix+".md","复核输入\n"),write(prefix+"-result.md",removed.map(n=>`第 ${n} 条：不成立 —— 原文已明确。\n`).join(""))];
    return b.fact({type:"评审",sha:parent.sha,key:parent.key,...binding,at:new Date(now+day).toISOString(),
      check:{result:kept.length ? "必修" : "通过",evidence},
      value:{round,items:items.filter((_,i)=>kept.includes(itemNumbers[i])),itemNumbers:kept,recheck:{of:parent.n,removed}}});
  };
  return {...b,full,partial};
}

const citedItems=(view:any)=>view.events.filter((e:any)=>e.event==="cited");

test("同轮复核 A1：只撤第 2 项，第 1 项保留首评的规则版本与出处",t=>{
  const f=fixture(t), b=groupReviewed(f,"one-citation"), ruleHash=digest("R1 首评时的版本");
  writeIndex(f.repo,"R1"); writeRule(f.repo,"R1");
  const first=b.full(must(2)+receiptText("必修第 1 条 ← [[R1]]"),{R1:ruleHash});
  b.fact({type:"规则推送",channel:"dev-hook",value:{ruleId:"R1",ruleHash:digest("R1 后来推送的版本"),round:1}});
  b.partial(first,[2]);
  const view=cliResult(f,"rule-events");
  assert.deepEqual(citedItems(view),[{project:f.repo,repo:f.repo,executionId:"one-citation",ruleId:"R1",ruleHash,
    round:1,item:1,event:"cited",source:{file:first.check.evidence[0]},at:first.at}]);
  const {cited,ineffectiveBatches}=view.stats.find((s:any)=>s.ruleId==="R1");
  assert.deepEqual([cited,ineffectiveBatches],[1,0],"复核前但首评后的推送不能反推为评审仍引用");
});

test("同轮复核 A2：同一规则只计仍成立的原编号，重复读取不改原件",t=>{
  const f=fixture(t), b=groupReviewed(f,"shared-citation"), ruleHash=digest("R1");
  const raw=must(2)+receiptText("必修第 1 条 ← [[R1]]；必修第 2 条 ← [[R1]]");
  const first=b.full(raw,{R1:ruleHash}), file=first.check.evidence[0], partial=b.partial(first,[1]);
  const originals=[b.ledger,file,...partial.check.evidence].map(path=>[path,read(path)] as const);
  const view=run(f,"rule-events");
  assert.deepEqual(citedItems(view).map((e:any)=>[e.ruleId,e.item,e.ruleHash,e.source]),[["R1",2,ruleHash,{file}]]);
  const {cited,overturned}=view.stats.find((s:any)=>s.ruleId==="R1");
  assert.deepEqual([cited,overturned],[1,0],"组长撤项不等于下一轮接受异议");
  assert.deepEqual(run(f,"rule-events"),view);
  for (const [path,bytes] of originals) assert.equal(read(path),bytes);
});

test("同轮连续复核追到首评，下一轮接受异议仍按原编号归因",t=>{
  const f=fixture(t), b=groupReviewed(f,"chain"), hashes={R1:digest("R1")};
  const first=b.full(must(3)+receiptText("必修第 1 条 ← [[R1]]；必修第 2 条 ← [[R1]]；必修第 3 条 ← [[R1]]"),hashes);
  b.partial(b.partial(first,[1]),[3]);
  const second=b.full(must(1)+"## 上轮必修复查\n第 2 条：接受异议\n"+receiptText(),hashes,{round:2,sha:"b".repeat(40)});
  b.partial(second,[1]);
  const view=run(f,"rule-events");
  assert.deepEqual(view.events.map((e:any)=>[e.event,e.round,e.item,e.ruleHash,e.source]),[
    ["cited",1,2,hashes.R1,{file:first.check.evidence[0]}],["overturned",1,2,hashes.R1,{file:second.check.evidence[0]}]
  ]);
});

test("同轮完整重评和新交付以自己的回执为准，不借用旧评审",t=>{
  const f=fixture(t), b=groupReviewed(f,"new-review");
  const first=b.full(must(2)+receiptText("必修第 1 条 ← [[R1]]"),{R1:digest("R1 旧版")});
  b.partial(first,[2]);
  const fresh=b.full(must(2)+receiptText(),{R1:digest("R1 重评版")});
  b.partial(fresh,[2]);
  assert.deepEqual(citedItems(run(f,"rule-events")),[],"同 SHA 同轮重评没有引用，不继承首评");
  const ruleHash=digest("R1 新交付版"), commit="b".repeat(40);
  const other=b.full(must(2)+receiptText("必修第 2 条 ← [[R1]]"),{R1:ruleHash},{sha:commit,key:"new inputs"});
  b.partial(other,[1]);
  b.partial(fresh,[1],{sha:other.sha,key:other.key}); // 错指旧交付行，不覆盖新交付的有效复核。
  assert.deepEqual(citedItems(run(f,"rule-events")).map((e:any)=>[e.item,e.ruleHash,e.source]),[[2,ruleHash,{file:other.check.evidence[0]}]]);
});

test("K1 T4：两条近期线索不开启提炼、不调模型、不改文件",t=>{
  const f=fixture(t); const file=seed(f.repo,2,new Date(now-day).toISOString()), content=read(file);
  const fake=fakeDistill(f,'throw new Error("开工绝不能调模型");');
  const p=run(f,"开工"); assert.equal(p.pendingGaps,2); assert.equal(p.daysSinceLastDistill,1);
  assert.equal(p.distillReady,false); assert.equal(p.distillCommand,undefined); assert.equal(p.distillReason,undefined);
  assert.equal(read(file),content); assert(!existsSync(fake.calls));
  const later=run(f,"开工",[],now+6*day); assert.equal(later.distillReady,true); assert.match(later.distillReason,/7 天/); assert(!existsSync(fake.calls));
});

test("K1 T5：不默认跨项目读盘；显式共享只有脱敏摘要和出处路径",t=>{
  const f=fixture(t); seed(f.repo,2);
  const other=join(f.base,"另一项目"); mkdirSync(other);
  const evidence=write(join(other,"issues","【bug】重试.md"),"PRIVATE-RAW-TEXT 内部个人资料\n");
  const source=seed(other,1), secret="PRIVATE-LINE x-private@example.invalid sk-pretend-credential 张三";
  write(source,read(source).replace("重试后需核对记录 0",`重试 ${secret}`).replace("src/app.txt",evidence));
  const fake=fakeDistill(f,'console.log(JSON.stringify({changes:[]}));');
  const input=()=>JSON.parse(read(fake.input).split("\n\n").at(-1)!);
  run(f,"提炼"); assert.deepEqual(input().crossProject,[]); assert.doesNotMatch(read(fake.input),/另一项目|PRIVATE/);
  run(f,"提炼",["--cross-project",other]); assert.deepEqual(input().crossProject,[{summary:"评审发现规则缺口，涉及重试。",source:"issues/【bug】重试.md"}]);
  assert.doesNotMatch(read(fake.input),/PRIVATE|sk-pretend|example\.invalid|张三/);
  // 默认调用甚至不需要另一项目有可读的协调文件。
  rmSync(source); symlinkSync(evidence,source);
  assert.doesNotThrow(()=>run(f,"提炼"));
  assert.throws(()=>run(f,"提炼",["--cross-project",other]),/普通路径/);
});

test("K1 gaps / K11 A1：评审缺口、反复返修、复测失败和连续同类零命中照收，不收本人纠正",t=>{
  const f=fixture(t); writeIndex(f.repo,"R4"); const r=writeRule(f.repo,"R4",{globs:[]}), pinned={R4:digest(read(r))};
  write(join(f.repo,".autoreview.json"),JSON.stringify({knowledge:{zombieZeroHitBatches:2}}));
  const b=recorded(f,"a-repair"), clue="并发时需保留原值";
  b.review(1,must(1)+receiptText(),"必修",pinned); b.review(2,must(1)+receiptText(),"必修",pinned);
  const review=b.review(3,PASS+receiptText("无",clue),"通过",pinned); b.fact({type:"完成"});
  for (const _ of [0,1]) b.fact({type:"复测",kind:"产品",check:{result:"失败"}});
  // 本人答复和协调方代答都以同样的「答复」类型入账。
  for (const text of ["重试必须幂等","保持 120 秒","继续"]) b.fact({type:"答复",text,todo:"本人答复："+text});
  for (const text of ["更正：重试时先保留原状态","合入并部署","请看看"]) b.fact({type:"窗口原话",text});
  const second=recorded(f,"b-pass"); second.review(1,PASS+receiptText(),"通过",pinned); second.fact({type:"完成"});
  const c=run(f,"收集"); assert.equal(c.appended,4);
  assert.deepEqual(c.newGaps.map((g:any)=>g.kind).sort(),["反复返修","反复返修","评审缺口","规则探针"].sort());
  const {text,source}=c.newGaps.find((g:any)=>g.kind==="评审缺口");
  assert.deepEqual([text,source],[clue,{file:review}]);
  const raw=read(c.file);
  assert.match(raw,/僵尸\/连续零命中/);
  assert.doesNotMatch(raw,/本人纠正|重试必须幂等|保持 120 秒|更正：|请看看|合入并部署|继续/);
});

const bugIssue=(issues:string,name:string,status="待修复",rest="")=>
  write(join(issues,`【bug】${name}.md`),`# 【bug】${name}\n\n状态：${status}\n${rest}`);

test("K11 A2/A4：只结清已关闭问题的线索；待修复不重复追加，穿透统计不变",t=>{
  const f=fixture(t), issues=join(f.repo,"issues"), file=seed(f.repo,1);
  const open=bugIssue(issues,"仍待修复","待修复","\n## 旧记录\n状态：已解决（仅为正文示例）\n");
  const closing=new Map([
    [bugIssue(issues,"已完成的误判","待修复","本该拦住：[[R1]] 漏检\n"),"已解决（关闭原因：完成）已补回归"],
    [bugIssue(issues,"同类误判"),"重复，已并入主单"],
    [bugIssue(issues,"撤下的功能"),"不做：功能已撤下"]
  ]);
  assert.equal(run(f,"收集").appended,4);
  const before=readGaps(f.repo), rows=[...before.data.values()];
  assert.equal(run(f,"收集").appended,0);
  assert.equal(read(file),before.raw);
  assert.equal(rows.find(({gap})=>gap.source.file===open)?.gap.status,"待处理");
  const stats=run(f,"rule-events");
  assert.deepEqual(stats.events.map((e:any)=>[e.event,e.ruleId]),[["penetrated","R1"]]);

  for (const [bug,status] of closing) write(bug,read(bug).replace("状态：待修复","状态："+status));
  const result=run(f,"收集");
  assert.equal(result.appended,0);
  assert.deepEqual(result.ruleStats,stats.stats);
  assert.deepEqual(run(f,"rule-events"),stats);
  const changed=new Set(rows.filter(({gap})=>closing.has(gap.source.file)).map(({line})=>line));
  assert.equal(changed.size,3);
  const expected=before.lines.map((line,i)=>changed.has(i) ? line.replace("| 待处理 |","| 已处理 |") : line).join("\n");
  assert.equal(read(file),expected);
  assert.equal(run(f,"开工").pendingGaps,2,"已结清问题不再计入待处理");
  assert.equal(run(f,"收集").appended,0);
  assert.equal(read(file),expected);
});

test("K11 A3：只把同名移进历史的问题结清，不把删除或同名旧档当成关闭",t=>{
  const f=fixture(t), issues=join(f.repo,"issues"), history=join(issues,"【history】");
  const moved=bugIssue(issues,"已归档","待修复","本该拦住：[[R1]] 漏检\n"), missing=bugIssue(issues,"未归档就删除");
  bugIssue(issues,"重开后仍待修复");
  assert.equal(run(f,"收集").appended,3);
  assert.equal(run(f,"rule-events").events.length,1);
  const before=readGaps(f.repo);
  bugIssue(history,"重开后仍待修复","已解决");
  renameSync(moved,join(history,"【bug】已归档.md"));
  rmSync(missing);
  const result=run(f,"收集"); assert.equal(result.appended,0);
  assert.deepEqual(run(f,"rule-events").events,[],"规则统计仍不扫描历史");
  const line=[...before.data.values()].find(({gap})=>gap.source.file===moved)!.line;
  before.lines[line]=before.lines[line].replace("| 待处理 |","| 已处理 |");
  assert.equal(read(result.file),before.lines.join("\n"));
});

test("K11 A5：收集和开工兼容待处理及忽略的旧本人纠正行",t=>{
  const f=fixture(t), file=seed(f.repo,0);
  appendFileSync(file,`| ${at} | 旧答复 | 本人纠正 | 待处理 | ledger.jsonl#L2 | ${digest("old-reply")} |\n`+
    `| ${at} | 旧原话 | 本人纠正 | 忽略 | ledger.jsonl#L3 |\n`);
  const legacy=read(file), result=run(f,"收集");
  assert.equal(result.appended,0); assert.deepEqual(result.warnings,[]);
  const collected=read(file); assert(collected.endsWith(legacy),"首次收集仅补接入标记，旧行字节不变");
  const opening=run(f,"开工");
  assert.deepEqual(opening.knowledgeWarnings,[]); assert.equal(opening.pendingGaps,1);
  assert.equal(read(file),collected);
});

test("K11 A6：从未收集过的已关闭或已归档问题不产生线索",t=>{
  const f=fixture(t), issues=join(f.repo,"缺陷单");
  write(join(f.repo,".dev-loop-coord.json"),JSON.stringify({issues:"缺陷单"}));
  for (const status of ["已解决（关闭原因：完成）","重复","不做"]) bugIssue(issues,status,status);
  bugIssue(join(issues,"【history】"),"早已归档");
  const result=run(f,"收集");
  assert.equal(result.appended,0); assert(!existsSync(result.file));
});

const exec=promisify(execFile);
test("K1 提炼：默认 Pi 入口禁用工具和上下文，模型与档位取项目配置",t=>{
  const f=fixture(t); seed(f.repo,1);
  const observed=join(f.base,"pi-args.json"), script=writeFixtureScript(join(f.base,"pi-readonly.cjs"),"node",`
const fs=require('node:fs'); const input=fs.readFileSync(0,'utf8');
fs.writeFileSync(${JSON.stringify(observed)}, JSON.stringify({args:process.argv.slice(2),input}));
console.log(JSON.stringify({changes:[]}));
`);
  write(join(f.repo,".autoreview.json"),JSON.stringify({knowledge:{distillModel:"fixture/semantic",distillThinking:"high"}}));
  f.env.PI_BIN=script;
  const r=subprocess(f,"提炼"); assert.equal(r.status,0,r.stderr);
  const call=JSON.parse(read(observed));
  for (const flag of ["-p","--no-session","--no-tools","--no-extensions","--no-mcp","--no-skills","--no-context-files"]) assert(call.args.includes(flag),flag);
  assert.deepEqual(call.args.slice(-4),["--model","fixture/semantic","--thinking","high"]);
  assert.match(call.input,/重试后需核对记录 0/);
});
test("K1 apply：主题替换在接住原件后被杀，可模拟补回索引链接并恢复",async t=>{
  const f=fixture(t); seed(f.repo,5);
  const path="topics/retry.md", file=knowledgePath(f.repo,path), original="# 老主题\n", changed="# 新主题\n";
  write(knowledgePath(f.repo,"index.md"),`- [重试背景](${path})\n`);
  write(file,original); fakeDistill(f,proposal([{path:"docs/knowledge/"+path,content:changed}]));
  const p=run(f,"提炼"), flags=["--apply",p.planId]; assert(p.gate.ok); approve(f,p);
  const patch=write(join(f.base,"interrupt.mjs"),`import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
const rename=fs.renameSync; fs.renameSync=(src,dst)=>{rename(src,dst); if (src===${JSON.stringify(file)} && String(dst).endsWith('.original')) process.kill(process.pid,'SIGKILL');}; syncBuiltinESMExports();`);
  const invocation=`import {coordinate} from ${JSON.stringify(cli)}; coordinate(${JSON.stringify(args(f,"提炼",flags))},${now});`;
  await assert.rejects(exec(NODE,["--import",patch,"--input-type=module","-e",invocation],{env:f.env,timeout:15_000}),{signal:"SIGKILL"});
  assert(!existsSync(file));
  assert([...readGaps(f.repo).data.values()].every(({gap})=>gap.status==="待处理"));
  const applied=run(f,"提炼",flags); assert(applied.applied.complete);
  assert.equal(read(file),changed); assert.equal(read(applied.applied.results[0].original),original);
  assert([...readGaps(f.repo).data.values()].every(({gap})=>gap.status==="已处理"));
});

test("K1 apply：中断后已落盘前缀被手工移除，不写坏链索引或结算线索",async t=>{
  const f=fixture(t); seed(f.repo,5);
  const path="docs/knowledge/practice/Pnew.md";
  fakeDistill(f,proposal([{path,content:ruleText("Pnew",{status:"🟡待验证"})},
    {path:"docs/knowledge/index.md",content:"- [Pnew](practice/Pnew.md)\n"}]));
  const p=run(f,"提炼"), flags=["--apply",p.planId]; approve(f,p);
  const resultPath=join(f.repo,".dev-loop-coord","plans",p.planId,"0.result.json");
  const patch=write(join(f.base,"interrupt.mjs"),`import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
const link=fs.linkSync; fs.linkSync=(src,dst)=>{link(src,dst); if (dst===${JSON.stringify(resultPath)}) process.kill(process.pid,'SIGKILL');}; syncBuiltinESMExports();`);
  const entrypoint=`import {coordinate} from ${JSON.stringify(cli)}; coordinate(${JSON.stringify(args(f,"提炼",flags))},${now});`;
  await assert.rejects(exec(NODE,["--import",patch,"--input-type=module","-e",entrypoint],{env:f.env,timeout:15_000}),{signal:"SIGKILL"});
  rmSync(join(f.repo,path));
  assert.throws(()=>run(f,"提炼",flags),/已落盘的文件被改动/); assert(!existsSync(knowledgePath(f.repo,"index.md")));
  assert([...readGaps(f.repo).data.values()].every(({gap})=>gap.status==="待处理"));
});
