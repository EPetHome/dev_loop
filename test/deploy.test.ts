import { describe, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, symlinkSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fixture, checkedFixture, fakeLeadActions, write, writeFixtureScript, deliverAndSettle, until, sq, getJson, MUST, ROOT } from "./helpers.ts";
import { Ledger, locked, type Task } from "../src/core/store.ts";
import { pathToFileURL } from "node:url";
import { state } from "../src/core/state.ts";
import { alive, signalProcess, type Identity } from "../src/infra/exec.ts";
const settings=(flow:string[])=>({card:{flow},config:{snapshot:"snapshot.sh",deploy:{cmd:"deploy.sh",check:"check.sh",rollback:"rollback.sh",env:{APP_DIR:"isolated"}}}});
const auto=settings(["开发评审","测试","合入","部署"]);
const observeProof=(step:string)=>`printf '%s' "\${LOOP_TEST_PROOF-unset}" > "$LOOP_EVIDENCE_DIR/proof-${step}.path"
if [ "\${LOOP_TEST_PROOF+x}" ]; then cp "$LOOP_TEST_PROOF" "$LOOP_EVIDENCE_DIR/proof-${step}.json" || exit 1; fi
`;
const observedProof=(dir:string,step:string)=>readFileSync(join(dir,`proof-${step}.path`),"utf8");
function assertProof(dir:string,expected:{commit:string;tree:string;result:string;command:string;log:string[]}) {
  const path=join(dir,"test-proof.json");
  assert(isAbsolute(path));assert.deepEqual(getJson(path),expected);
  assert(expected.log.length && expected.log.every(existsSync));
  for (const step of ["cmd","check"]) {
    assert.equal(observedProof(dir,step),path);assert.deepEqual(getJson(join(dir,`proof-${step}.json`)),expected);
  }
}
function assertNoProof(dir:string) {
  for (const step of ["cmd","check"]) assert.equal(observedProof(dir,step),"unset");
  assert(!existsSync(join(dir,"test-proof.json")));
}
function project(t:any,check="exit 0",rollback="exit 0",flow=["开发评审","测试"],options:Parameters<typeof fixture>[1]={}) {
  const f=fixture(t,{...settings(flow),...options});
  f.env.LOOP_TEST_PROOF=join(f.base,"stale-proof.json"); // 替身不得继承外部残留值。
  writeFixtureScript(join(f.repo,"deploy.sh"),"sh",observeProof("cmd")+'echo "$LOOP_DEPLOY_COMMIT;$APP_DIR" > "$LOOP_EVIDENCE_DIR/observed"\n');
  writeFixtureScript(join(f.repo,"check.sh"),"sh",observeProof("check")+check+"\n");
  writeFixtureScript(join(f.repo,"rollback.sh"),"sh",observeProof("rollback")+'echo "$LOOP_DEPLOY_FAILED" >> "$LOOP_EVIDENCE_DIR/rollback-cause"\n'+rollback+"\n");
  writeFixtureScript(join(f.repo,"snapshot.sh"),"sh",'echo \'{"good":true}\' > "$LOOP_SNAPSHOT_OUT"\n');
  f.git("add",".");f.git("commit","-m","deployment doubles"); return f;
}
// 检查前缀可复制；实际等待、杀进程和部署补偿每例重新运行，标记和证据属于自己的目录。
const deploymentSeed=(cmd:string,check:string,rollback:string,lead=false)=>checkedFixture(auto,f=>{
  for (const [name,body] of [["deploy",cmd],["check",check],["rollback",rollback],["snapshot",'echo \'{"good":true}\' > "$LOOP_SNAPSHOT_OUT"']])
    writeFixtureScript(join(f.repo,name+".sh"),"sh",body+"\n");
  if (lead) fakeLeadActions(f,`if(has('工具失败')) act('收尾',{step:'部署',sha:wake.sha}); else later();`);
  f.git("add","deploy.sh","check.sh","rollback.sh","snapshot.sh");f.git("commit","-m","deployment fixture");
});
const interruptedFixture=deploymentSeed(`echo cmd >> "$LOOP_TASK_DIR/sequence"
if [ ! -e "$LOOP_TASK_DIR/deploy-started" ]; then
  echo original > "$LOOP_EVIDENCE_DIR/origin"; touch "$LOOP_TASK_DIR/deploy-started"
  while :; do sleep .03; done
fi`,"exit 0",`${observeProof("rollback")}grep -qx original "$LOOP_EVIDENCE_DIR/origin" || exit 2
echo "$LOOP_DEPLOY_FAILED" >> "$LOOP_TASK_DIR/sequence"`,true);
const pauseRelease=`touch "$LOOP_TASK_DIR/deploy-started"
while [ ! -e "$LOOP_TASK_DIR/allow-finish" ]; do sleep .03; done`;
const stoppableFixture=deploymentSeed(`if [ ! -f "$LOOP_TASK_DIR/hold-rollback" ]; then
  ${pauseRelease}
  echo "$LOOP_DEPLOY_FAILED" > "$LOOP_EVIDENCE_DIR/cmd-done"
fi`,`[ ! -f "$LOOP_TASK_DIR/fail-check" ]`,`if [ -f "$LOOP_TASK_DIR/hold-rollback" ]; then
  ${pauseRelease}
fi
echo "$LOOP_DEPLOY_FAILED" >> "$LOOP_EVIDENCE_DIR/rollback-cause"`);
function onlineProject(t:TestContext) {
  const f=fixture(t,{config:{deploy:{cmd:"deploy.sh",check:"check.sh",rollback:"rollback.sh"}}});
  for (const [script,step] of [["deploy","cmd"],["check","check"],["rollback","rollback"]])
    writeFixtureScript(join(f.repo,script+".sh"),"sh",`echo ${step} >> "$LOOP_TASK_DIR/deploy-steps"\n`);
  f.git("add","deploy.sh","check.sh","rollback.sh"); f.git("commit","-m","record deployment script calls");
  return f;
}
async function preparePeer(f:ReturnType<typeof fixture>,name:string) {
  const card=write(join(f.repo,name+".json"),JSON.stringify({...f.raw,name}));
  const {executionId,taskDir}=await f.call(["启动",card]); await f.call(["准备",executionId]);
  return new Ledger(taskDir).task;
}
async function mergeDelivery(f:ReturnType<typeof fixture>,task:Task,file:string) {
  write(join(task.worktree,"src",file+".txt"),file+"\n");
  const {commit}:{commit:string}=await deliverAndSettle(task.dir);
  assert.equal((await f.call(["合入",task.executionId])).commit,commit);
  return commit;
}
// 不与同组另一份真实部署争用；用例内的部署、退出、补偿进程仍独立运行。
describe("隔离部署与恢复",{concurrency:1},registerCases);
function registerCases() {
test("线上版本 A1/A2/A4 · 首次与后继部署成功，分叉提交被拒，退回后恢复上一版核对",async t=>{
  const f=onlineProject(t), a=await f.prepare(), b=await preparePeer(f,"B");
  const aSha=await mergeDelivery(f,a,"a");
  assert.equal((await f.call(["部署",a.executionId])).commit,aSha);
  assert.equal(readFileSync(join(a.dir,"deploy-steps"),"utf8"),"cmd\ncheck\n");
  const c=await preparePeer(f,"C"), bSha=await mergeDelivery(f,b,"b");
  assert.equal(a.baseCommit,b.baseCommit);
  assert.equal(f.git("merge-base",aSha,bSha),a.baseCommit);
  assert.equal(f.git("merge-base",bSha,"dev"),bSha);
  const reason=`线上是 ${aSha.slice(0,7)}（${a.executionId} 部署），本次提交 ${bSha.slice(0,7)} 不包含它；把 dev 合进本卡、重新交付后再部署`;
  const expectBlocked=async (count:number)=>{
    await assert.rejects(f.call(["部署",b.executionId]),{message:reason});
    const book=new Ledger(b.dir), attempts=book.rows.filter(r=>r.type==="部署");
    assert.equal(attempts.length,count);
    for (const {sha,result,text} of attempts) assert.deepEqual([sha,result,text],[bSha,"失败",reason]);
    assert.equal(book.last("部署开始"),undefined);
    assert(!existsSync(join(b.dir,"deploy-steps")));
  };
  await expectBlocked(1);
  assert.equal(new Ledger(a.dir).last("部署")?.result,"成功");

  const cSha=await mergeDelivery(f,c,"c");
  assert.equal(f.git("merge-base",aSha,cSha),aSha);
  assert.equal((await f.call(["部署",c.executionId])).commit,cSha);
  assert.equal((await f.call(["退回",c.executionId])).result,"已退回");
  await expectBlocked(2); // C 退回后，仍需包含 A，而不是跳过线上核对。
});

test("线上版本 A3 · 唯一一次部署成功退回后，分叉提交可以部署",async t=>{
  const f=onlineProject(t), a=await f.prepare(), b=await preparePeer(f,"B");
  const aSha=await mergeDelivery(f,a,"a");
  assert.equal((await f.call(["部署",a.executionId])).commit,aSha);
  assert.equal((await f.call(["退回",a.executionId])).result,"已退回");
  const bSha=await mergeDelivery(f,b,"b");
  assert.equal(f.git("merge-base",aSha,bSha),a.baseCommit);
  const result=await f.call(["部署",b.executionId]);
  assert.equal(result.result,"已部署"); assert.equal(result.commit,bSha);
});

test("A1/A3 · 部署 cmd 和 check 收到复测证明，重复不部署，手工退回不传证明",async t=>{
  const f=project(t), x=await f.prepare();write(join(x.worktree,"src/app.txt"),"deployed version\n");const {commit}=await deliverAndSettle(x.dir);
  const r=await f.call(["部署",x.executionId]);assert.equal(r.commit,commit);assert.deepEqual(r.steps.map(x=>x.name),["cmd","check"]);
  const retest=new Ledger(x.dir).last("复测")!.check!;
  assertProof(r.evidenceDir,{commit,tree:f.git("rev-parse",commit+"^{tree}"),result:"通过",command:f.raw.tasks[0].test,log:retest.evidence});
  assert.equal(readFileSync(join(r.evidenceDir,"observed"),"utf8").trim(),commit+";isolated");
  assert.equal(readFileSync(join(r.evidenceDir,"snapshot-after.json"),"utf8").trim(),'{"good":true}');assert(!f.git("worktree","list").includes("dev-loop-check-"));
  assert.deepEqual(await f.call(["部署",x.executionId]),r);assert.equal((await f.call(["退回",x.executionId])).result,"已退回");
  assert.equal(observedProof(r.evidenceDir,"rollback"),"unset");assert.equal(f.git("rev-parse","dev"),x.baseCommit);
});

test("A2 · 复测通过但接受未验证合入，部署不传证明",async t=>{
  const flow=["开发评审","测试"], f=project(t,"exit 0","exit 0",flow,{reviewer:`printf %s ${sq(MUST)}`,card:{flow,limits:{开发评审:{maxRepairs:0}}}}), x=await f.prepare();
  write(join(x.worktree,"src/app.txt"),"unverified deployment\n");const {commit}=await deliverAndSettle(x.dir);
  assert.equal(new Ledger(x.dir).last("复测")?.check?.result,"通过");
  assert.equal((await f.call(["合入",x.executionId,"--接受未验证"])).unverified,true);
  const r=await f.call(["部署",x.executionId]);assert.equal(r.commit,commit);assert.equal(r.result,"已部署");assertNoProof(r.evidenceDir);
});

test("A4 · 合入后单独部署沿用原绑定的 E2E 复测命令和证据",async t=>{
  const f=project(t), card={...f.raw,tasks:[{...f.raw.tasks[0],e2e:[{id:"S1",checks:["复测证据"]}]}]};
  write(f.card,JSON.stringify(card));write(join(f.repo,"e2e.cjs"),readFileSync(join(ROOT,"test/e2e-fixture.cjs")));
  f.git("add","card.json","e2e.cjs");f.git("commit","-m","E2E deployment fixture");
  const x=await f.prepare(), command="  printf '%s\\n' 'E2E start'\nnode e2e.cjs\n";
  const changeCommand=(test:string)=>write(f.card,JSON.stringify({...card,tasks:[{...card.tasks[0],test}]}));
  changeCommand(command); // 旧入口可刷新命令，开工快照并非这次实际运行的命令。
  write(join(x.worktree,"src/app.txt"),"bound deployment\n");const {commit}=await deliverAndSettle(x.dir);
  await f.call(["合入",x.executionId]);changeCommand("exit 1");
  const {merge,retest}=locked(x.dir,l=>{
    const merge=l.last("合入")!, retest=l.last("复测")!, check=retest.check!;
    const later=write(join(x.dir,"later-test.log"),"later evidence\n");
    l.add({type:"复测",sha:commit,key:retest.key,result:"通过",check:{...check,detail:check.detail!.replace(command,"exit 0"),evidence:[later]}});
    return {merge,retest};
  });
  assert(retest.check!.attempt);
  const r=await f.call(["部署",x.executionId]);assert.equal(r.commit,commit);
  assertProof(r.evidenceDir,{commit,tree:merge.check!.tree,result:"通过",command,log:retest.check!.evidence});
});

test("部署 · 复测缺少命令原文仍能部署，不传证明",async t=>{
  const f=project(t), x=await f.prepare();write(join(x.worktree,"src/app.txt"),"legacy proof\n");await deliverAndSettle(x.dir);
  locked(x.dir,l=>{
    const {type,sha,key,result,check}=l.last("复测")!;
    l.add({type,sha,key,result,check:{...check!,detail:undefined}});
  });
  const r=await f.call(["部署",x.executionId]);assert.equal(r.result,"已部署");assertNoProof(r.evidenceDir);
});

for (const good of [true,false]) test(`部署 · 探活失败，${good?"回退成功交组长":"回退也失败直接上报"}，不发回开发`,async t=>{
  const f=project(t,"exit 1",good?"exit 0":"exit 1",["开发评审","测试","合入","部署"]),x=await f.prepare();write(join(x.worktree,"src/app.txt"),"deployed version\n");await deliverAndSettle(x.dir);
  const l=await f.pump(x.dir,l=>good ? l.rows.some(r=>r.event==="工具失败" && r.step==="部署") : !!state(l).wait);
  const deployed=l.last("部署")!;
  assert.equal(deployed.check!.result,good?"部署失败，已回退":"部署失败，回退也失败");
  assert.equal(observedProof(deployed.value.evidenceDir,"rollback"),"unset");
  assert.equal(l.last("合入")?.result,"成功");assert.equal(l.last("发回"),undefined);
  assert.equal(state(l).wait?.wait,good ? undefined : "环境修不好");
});

for (const stopped of [false,true]) test(`R2-4 · 部分发布后杀 worker${stopped ? "并停止" : ""}，接管先用原证据回退`,async t=>{
  const f=await interruptedFixture(t), x=await f.prepare();
  const l=await f.pump(x.dir,()=>existsSync(join(x.dir,"deploy-started"))), owner=state(l).running!.owner!;
  assert.equal(state(l).running!.step,"部署");process.kill(owner.pid,"SIGKILL");await until(x.dir,()=>alive(owner),v=>!v);
  if (stopped) await f.call(["停止",x.executionId]);
  const finished=await f.pump(x.dir,l=>stopped ? !!l.last("部署已回退") : state(l).done);
  assert.equal(readFileSync(join(x.dir,"sequence"),"utf8"),stopped ? "cmd\ninterrupted\n" : "cmd\ninterrupted\ncmd\n");
  assert(finished.rows.some(r=>r.type==="部署" && r.kind==="重试" && !r.check));
  assert.equal(finished.rows.filter(r=>r.type==="部署已回退").length,1);
  const dir=finished.last("部署已回退")!.value.evidenceDir;
  assert(existsSync(join(dir,"test-proof.json")));assert.equal(observedProof(dir,"rollback"),"unset");
  if (stopped) assert.equal(state(finished).stop?.result,"已停止");
});

test("R3-1 · spawn 已返回但未登记时杀 worker，旧部署脚本不能越过许可",async t=>{
  const f=project(t,"exit 0","exit 0",["开发评审","测试","合入","部署"]), fault=join(f.base,"injected.json"), go=join(f.base,"let-old-write"), sequence=join(f.base,"sequence");
  writeFixtureScript(join(f.repo,"deploy.sh"),"sh",`if [ "$TEST_UNRECORDED" = yes ]; then\nwhile [ ! -e ${sq(go)} ]; do sleep .03; done\necho escaped >> ${sq(sequence)}\nelse echo cmd >> ${sq(sequence)}; fi\n`);
  writeFixtureScript(join(f.repo,"rollback.sh"),"sh",`echo "$LOOP_DEPLOY_FAILED" >> ${sq(sequence)}\n`);
  f.git("add",".");f.git("commit","-m","deploy handshake doubles");
  fakeLeadActions(f,`if(has('工具失败')) act('收尾',{step:'部署',sha:wake.sha}); else later();`);const x=await f.prepare();write(join(x.worktree,"src/app.txt"),"version\n");await deliverAndSettle(x.dir);
  const shim=write(join(f.base,"kill-before-register.mjs"),`
import cp from 'node:child_process'; import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
const fault=${JSON.stringify(fault)}, spawn=cp.spawn;
cp.spawn=(cmd,args,opts)=>{
  const script=args?.[2]==='dev-loop-start' ? args[3] : cmd;
  if(!script.endsWith('/deploy.sh') || fs.existsSync(fault))return spawn(cmd,args,opts);
  const child=spawn(cmd,args,{...opts,env:{...opts.env,TEST_UNRECORDED:'yes'}});
  const startedAt=cp.execFileSync('ps',['-p',String(child.pid),'-o','lstart='],{encoding:'utf8'}).trim();
  fs.writeFileSync(fault,JSON.stringify({child:{pid:child.pid,startedAt},ref:Number(process.env.LOOP_JOB)})); process.kill(process.pid,'SIGKILL'); return child;
}; syncBuiltinESMExports();`);
  f.env.NODE_OPTIONS=[f.env.NODE_OPTIONS,`--import=${pathToFileURL(shim).href}`].filter(Boolean).join(" ");
  const injected=()=>JSON.parse(readFileSync(fault,"utf8")) as {child:Identity;ref:number};
  try {
    const done=await f.pump(x.dir,l=>state(l).done),{child,ref}=injected();
    assert(done.rows.some(r=>r.type==="部署开始" && r.ref===ref));assert(!done.rows.some(r=>r.type==="子进程" && r.owner?.pid===child.pid));
    assert(done.rows.some(r=>r.type==="部署" && r.kind==="重试" && r.ref===ref));
    write(go,"");await until(f.base,()=>alive(child),v=>!v);
    assert.equal(readFileSync(sequence,"utf8"),"interrupted\ncmd\n");
    assert.equal(done.rows.filter(r=>r.type==="部署已回退").length,1);
  } finally {if(existsSync(fault))signalProcess(injected().child,true);}
});

for (const mode of ["cmd成功","cmd后回退","回退中"]) test(`R2-5 · ${mode}时请求停止，登记真实线上结果，不走后续步骤`,async t=>{
  const failed=mode!=="cmd成功", rollback=mode==="回退中", f=await stoppableFixture(t), x=await f.prepare();
  const gate=join(x.dir,"allow-finish"),ready=join(x.dir,"deploy-started");
  if (failed) write(join(x.dir,"fail-check"),"");
  if (rollback) write(join(x.dir,"hold-rollback"),"");
  const l=await f.pump(x.dir,l=>existsSync(ready)), owner=state(l).running!.owner!;
  assert.equal((await f.call(["停止",x.executionId])).state,"cancelled");assert(alive(owner));
  write(gate,"");const finished=await f.pump(x.dir,l=>!!l.last("部署")?.check), actual=finished.last("部署")!.check!;
  assert.equal(actual.result,failed ? "部署失败，已回退" : "已部署");
  if(failed) assert.equal(readFileSync(join(actual.evidence[1],"rollback-cause"),"utf8"),"check\n");
  f.pulse();assert(existsSync(x.worktree));assert.equal(state(finished).stop?.result,"已停止");assert(!new Ledger(x.dir).last("释放"));
});

test("部署 · 脚本不是检出中的可执行普通文件则不运行",async t=>{
  const f=project(t), path=join(f.repo,"deploy.sh");const {unlinkSync}=await import("node:fs");unlinkSync(path);symlinkSync("/usr/bin/true",path);f.git("add","deploy.sh");f.git("commit","-m","test link");
  const x=await f.prepare();write(join(x.worktree,"src/app.txt"),"deployed version\n");await deliverAndSettle(x.dir);
  await assert.rejects(f.call(["部署",x.executionId]),/不是|不可执行/);assert(!new Ledger(x.dir).last("部署")?.check);
});
}
