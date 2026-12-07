import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, appendFileSync, chmodSync, cpSync, rmSync, realpathSync, existsSync, watch, constants } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { execFileSync, execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { after } from "node:test";
import { fixtureMarker } from "./fixture-process.mjs";
import { cliDriver } from "./fixture-driver.ts";
import { configureFixtureHost } from "./fixture-host.ts";
import { assertNoFixtureProcesses, fixtureOwner, stopFixtureProcesses } from "./fixture-cleanup.ts";
import { Ledger, ledgerFile, type Task } from "../src/core/store.ts";
import { report, publish } from "../src/core/view.ts";
import { binding, evidence, requireGate } from "../src/core/inputs.ts";
import { leadWork, pendingStarts, programWork, state } from "../src/core/state.ts";
import assert from "node:assert/strict";
import { tick } from "../src/cli/tick.ts";
import { alive } from "../src/infra/exec.ts";
process.env.LOOP_CAFFEINATE_CMD=""; // 装定时与宿主防睡眠不是这些隔离用例的职责。
configureFixtureHost();
export const ROOT=resolve(import.meta.dirname,".."), NODE=process.execPath;
if (process.platform==="darwin") {
  const preload="--import="+new URL("./fixture-process.mjs",import.meta.url).href;
  if (!process.env.NODE_OPTIONS?.includes(preload)) process.env.NODE_OPTIONS=[process.env.NODE_OPTIONS,preload].filter(Boolean).join(" ");
}
export const PASS="## 结论：通过\n## 必修\n无\n## 小问题\n- 建议示例\n## 需求疑问\n- 疑问示例\n## 上轮必修复查\n无\n";
export const MUST="## 结论：需返修\n## 必修\n1. 位置：src/app.txt:1\n   触发：输入 bad 时\n   问题：返回错误结果\n   依据：需求 A1\n   建议：修正结果\n## 小问题\n- 不要退回此建议\n## 需求疑问\n- 不要退回此疑问\n## 上轮必修复查\n无\n";
export const getJson=<T=any>(p:string):T=>JSON.parse(readFileSync(p,"utf8"));
export const write=(p:string,s:string|Buffer)=>{mkdirSync(dirname(p),{recursive:true});writeFileSync(p,s);return p;};
export const sq=(s:string)=>"'"+s.replaceAll("'","'\\''")+"'";
export function writeFixtureScript(file:string,interpreter:"sh"|"node",body:string,{direct=false}={}) {
  const sh=interpreter==="sh"; write(file,"#!"+(sh?"/bin/sh":NODE)+"\n"+(direct?"":(sh?"# ":"// ")+fixtureMarker+"\n")+body);chmodSync(file,0o755); return file;
}
const fixtureBases = new Set<string>();
let compileCache: string|undefined, seedRoot:string|undefined, seedKey:string|undefined;

const copy=(src:string,dst:string)=>cpSync(src,dst,{recursive:true,mode:constants.COPYFILE_FICLONE});
const fixtureTmp = (tasks: string) => join(dirname(tasks), "tmp");
const execAsync = promisify(execFile);
const stallMs = 12000, pumpLimitMs = 60000;
after(() => {
  try { assertNoFixtureProcesses(...fixtureBases); }
  finally {
    for (const dir of [compileCache,seedRoot]) if (dir) rmSync(dir,{recursive:true,force:true});
  }
});
type Lifetime={after(f:()=>any):any};
type FixtureOptions={test?:string;reviewer?:string;config?:any;card?:any;cliTimeoutMs?:number;tasksName?:string;pollMs?:number;publicBin?:boolean;reuseCli?:boolean};
type CheckedSeed={snapshot:string;task:Task};
function restoreSeed(seed:CheckedSeed,repo:string,root:string) {
  const {task:old,snapshot}=seed, id=old.executionId+"-"+randomUUID().slice(0,8), dir=join(root,id);
  const relocate=(text:string)=>text.replaceAll(old.dir,dir).replaceAll(old.repo,repo);
  copy(join(snapshot,"repo"),repo);copy(join(snapshot,"task"),dir);
  // 每份副本有自己的对象库、索引及工作区；绝不让 Git 跟回种子目录。
  const admin=join(repo,".git","worktrees");
  for (const name of readdirSync(admin)) {
    const pointer=join(admin,name,"gitdir"), marker=relocate(readFileSync(pointer,"utf8").trimEnd());
    assert(marker.startsWith(dir+"/") && marker.endsWith("/.git"));
    write(pointer,marker+"\n");write(marker,relocate(readFileSync(marker,"utf8")));
  }
  const rows=new Ledger(dir).rows.map(({owner,...r})=>r);
  write(ledgerFile(dir),rows.map(r=>JSON.stringify(r,(_key,value)=>typeof value!=="string" ? value : value===old.executionId ? id : relocate(value))).join("\n")+"\n");
  const book=new Ledger(dir);
  publish(book);
  return book.task;
}
export function fixture(t:Lifetime,options:FixtureOptions={},seed?:CheckedSeed) {
  // 同一测试文件反复开 CLI；只给这些子进程复用 Node 的临时编译缓存。
  if (!process.env.NODE_COMPILE_CACHE && process.env.NODE_DISABLE_COMPILE_CACHE !== "1") {
    compileCache ??= mkdtempSync(join(tmpdir(), "dev-loop-compile-"));
    process.env.NODE_COMPILE_CACHE = compileCache;
  }
  const base=realpathSync(mkdtempSync(join(tmpdir(),"dev-loop-test-"))), repo=join(base,"repo with 空格"), root=join(base,options.tasksName || "tasks");
  fixtureBases.add(base);
  let driver:ReturnType<typeof cliDriver>|undefined;
  const extraDrivers:ReturnType<typeof cliDriver>[]=[];
  t.after(async () => {
    try {await Promise.all([driver,...extraDrivers].map(d=>d?.close()));}
    finally {
      try {await stopFixtureProcesses(base);}
      finally {rmSync(base,{recursive:true,force:true,maxRetries:2});}
    }
  });
  mkdirSync(repo);
  // 被测 worker 遭 SIGKILL 时，隔离检出仍归本用例清理；不在共享 TMPDIR 留下孤儿目录。
  mkdirSync(fixtureTmp(root));
  const git=(...args:string[])=>execFileSync("git",args,{cwd:repo,encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
  const key=JSON.stringify([options.config,options.card,options.reviewer,options.test]);
  const card=join(repo,"card.json");
  const command=options.test ?? 'printf "test\\n" >> "$LOOP_TASK_DIR/order"; if [ -r src/app.txt ]; then while IFS= read -r line || [ -n "$line" ]; do case "$line" in *bad*) echo "Error: failed app"; exit 1;; esac; done < src/app.txt; fi';
  const raw={version:1,name:"one",nature:"开发",base:"dev",target:"dev",host:"pi",flow:["开发评审","测试"],tasks:[{name:"task",prompt:"prompt.md",scope:["src/**"],test:command}],acceptance:"criteria.md",...options.card};
  const initial=seed && restoreSeed(seed,repo,root);
  if (!seed && seedRoot) copy(seedRoot,repo); else if (!seed) {
    git("init","--template=","-b","dev");
    appendFileSync(join(repo,".git","config"),"\n[user]\n\tname = Loop Test\n\temail = loop-test@example.invalid\n");
    write(join(repo,"src/app.txt"),"good\n");write(join(repo,"outside.txt"),"protected\n");write(join(repo,"prompt.md"),"实现 good；不要改 scope 外文件。\n");write(join(repo,"criteria.md"),"A1. 操作：读取 app\n预期：good\n");
    write(join(repo,".gitignore"),"dist/\nlocal.txt\n");write(join(repo,"local.txt"),"local secret fixture\n");
    writeFixtureScript(join(repo,"idle-lead.cjs"),"node",`const {Ledger}=require(${JSON.stringify(join(ROOT,"src/core/store.ts"))});
const {leadCommand}=require(${JSON.stringify(join(ROOT,"src/cli/lead-command.ts"))});
const l=new Ledger(process.env.LOOP_TASK_DIR), wake=l.rows.find(r=>r.n===Number(process.env.LOOP_LEAD_WAKE));
console.log(JSON.stringify(leadCommand(['组长','稍后','--json',JSON.stringify({minutes:120,reason:'夹具不处理无关事件',for:wake.events})])));
`);
  }
  if (!seed && key!==seedKey) {
    writeFixtureScript(join(repo,"reviewer.sh"),"sh",'printf "review\\n" >> "$LOOP_TASK_DIR/order"\n'+(options.reviewer || "printf '%s' "+sq(PASS))+"\n");
    write(join(repo,".autoreview.json"),JSON.stringify({reviewerCmd:"reviewer.sh",localFiles:["local.txt"],lead:{cmd:"idle-lead.cjs"},inboxIntervalMs:100,windowStartupSec:12,...options.config}));
    write(card,JSON.stringify(raw));
    if (seedRoot) git("commit","--amend","-am","fixture"); else {
      git("add",".");git("commit","-m","fixture");
      // 只复制提交后的仓库；不同输入在独立副本上重做根提交，不共享索引、对象和引用。
      seedRoot=mkdtempSync(join(tmpdir(),"dev-loop-seed-"));copy(repo,seedRoot);seedKey=key;
    }
  }
  const launch=writeFixtureScript(join(base,"fake-launch.cjs"),"node",`import(${JSON.stringify(new URL("./fake-window.ts",import.meta.url).href)}).then(m=>m.fakeWindow()).catch(e=>{console.error(e);process.exitCode=1;});\n`);
  const model=writeFixtureScript(join(base,"fake-pi.cjs"),"node",`const fs=require('node:fs'),f=process.env.LOOP_TASK_DIR+'/model'; process.stdout.write(fs.existsSync(f)?fs.readFileSync(f,'utf8'):'等本人');\n`);
  const env:NodeJS.ProcessEnv={...process.env,...fixtureOwner(base),LOOP_TASK_DIR:undefined,LOOP_ROLE:undefined,LOOP_JOB:undefined,LOOP_WAKE:"manual",LOOP_TASKS_ROOT:root,LOOP_LAUNCH_CMD:launch,PI_BIN:model,PATH:dirname(NODE)+":"+process.env.PATH,TMPDIR:fixtureTmp(root)};
  const execOptions=(cwd:string,extraEnv:NodeJS.ProcessEnv)=>({cwd,env:{...env,...extraEnv},timeout:options.cliTimeoutMs || 15000,maxBuffer:16*1024*1024});
  const invoke=(entry:string,args:string[],cwd=repo,extraEnv:NodeJS.ProcessEnv={})=>execAsync(NODE,[join(ROOT,entry),...args],execOptions(cwd,extraEnv));
  const cli=(args:string[],cwd=repo,extraEnv:NodeJS.ProcessEnv={})=>options.publicBin
    ? execAsync(join(ROOT,"bin/loop"),args,execOptions(cwd,{...extraEnv,LOOP_NODE:NODE})) : invoke("src/cli/main.ts",args,cwd,extraEnv);
  const initialPreload=env.NODE_OPTIONS;
  if (options.reuseCli!==false && !options.publicBin) driver=cliDriver(repo,env);
  const childCall=async(args:string[],cwd=repo,extraEnv:NodeJS.ProcessEnv={})=>{const r=await cli([...args,"--json"],cwd,extraEnv);return JSON.parse(r.stdout || "null");};
  const call=(args:string[],cwd=repo,extraEnv:NodeJS.ProcessEnv={})=>driver && !driver.busy && !extraEnv.NODE_OPTIONS
    ? driver.run([...args,"--json"],cwd,extraEnv) : childCall(args,cwd,extraEnv);
  const proc=(args:string[],extraEnv:NodeJS.ProcessEnv={})=>spawn(NODE,[join(ROOT,"src/cli/main.ts"),...args],{cwd:repo,env:{...env,...extraEnv},stdio:"ignore"});
  const serve=(entry:string)=>{
    const app=cliDriver(repo,env,entry);extraDrivers.push(app);
    return (args:string[])=>app.run([...args,"--json"],repo,{});
  };
  const pulse=(dir?:string,now=Date.now())=>{
    const r=tick(dir,root,now,env);
    if(r.errors.length)throw new Error(JSON.stringify(r.errors));
    return r;
  };
  const advanceFixture=async()=>{
    // 热 CLI 宿主内跑同一个 tick；避免同文件的别的用例等本轮同步 Git/ps。有故障预加载的调度照原路径。
    if (!driver || env.NODE_OPTIONS!==initialPreload) {pulse();return;}
    const r=await call(["tick","--all"]);
    if(r.errors.length)throw new Error(JSON.stringify(r.errors));
  };
  return {base,repo,root,card,raw,git,env,cli,call,childCall,proc,pulse,serve,
    async prepare() {
      if (initial) return initial;
      if (driver) {
        const {taskDir,executionId}=await call(["启动",card]);await call(["准备",executionId]);
        return new Ledger(taskDir).task;
      }
      const {stdout}=await invoke("test/fixture-cli.ts",["prepare",card]);
      return new Ledger(JSON.parse(stdout).taskDir).task;
    },
    async pump(dir:string,pick:(l:Ledger)=>boolean,{pulse:advance=advanceFixture, idleMs=stallMs}:
      {pulse?:()=>void|Promise<void>; idleMs?:number}={}) {
      // 多步恢复按“多久没进展”失败，而不是把排队、回退、重跑及释放压进一次短超时。
      const deadline=performance.now()+pumpLimitMs, path=ledgerFile(dir);
      let progress=0, lastChange=performance.now(), lastProbe=0, lastSeq=-1, generation=0, wake: (()=>void)|undefined;
      const watcher=watch(path,()=>{generation++;wake?.();});
      try {
        for (;;) {
          const observed=generation, l=new Ledger(dir); if(pick(l))return l;
          const now=performance.now(), step=l.rows.findLast(r=>r.type!=="调度" || r.owner)?.n || 0;
          if (step!==progress) {progress=step;lastChange=now;}
          if (now>=deadline || now-lastChange>=idleMs) break;
          // 有新事实就即时调度；仅为进程未落账便退出保留低频真实探测。
          const changed=lastSeq!==l.rows.length;
          if (changed || now-lastProbe>=300) {
            lastSeq=l.rows.length;lastProbe=now;
            const pending=pendingStarts(l), {running,queued}=programWork(l,pending);
            if (!queued && (!running || running.intent && !alive(running.owner))) {
              // 仅有一个仍活着的组长且账本没变化时，不反复做 Git/投影；真实退出仍由下一次探测接管。
              const {leadRunning,leadQueued}=changed ? {} : leadWork(l,pending);
              if (!leadRunning && !leadQueued) await advance();
            }
          }
          if (generation!==observed) continue;
          // 账本写入立即推进；没写账本就退出的进程及外部就绪文件由低频探测接住。
          await new Promise<void>(resolve=>{
            const timer=setTimeout(done,options.pollMs ?? 200);
            function done() {clearTimeout(timer);wake=undefined;resolve();}
            wake=done;
          });
        }
      } finally {watcher.close();}
      throw new Error("tick 未到预期："+readFileSync(path,"utf8").slice(-4300)+(existsSync(join(dir,"worker.log")) ? readFileSync(join(dir,"worker.log"),"utf8").slice(-2000) : ""));
    }
  };
}
// 只复用通过真实入口生成的检查前置状态，不复制任何正在运行的窗口、worker 或收尾结果。
export function checkedFixture(options:FixtureOptions={},configure?:(f:ReturnType<typeof fixture>)=>void,stage:"复测"|"评审"|"阻断评审"="评审") {
  let saved:Promise<CheckedSeed>|undefined, snapshot:string|undefined;
  after(()=>{if(snapshot)rmSync(snapshot,{recursive:true,force:true});});
  const build=async()=>{
    const cleanup:(()=>any)[]=[], f=fixture({after:fn=>cleanup.push(fn)},options);
    try {
      configure?.(f);
      const task=await f.prepare();write(join(task.worktree,"src/app.txt"),"checked fixture change\n");
      const {commit}=await f.call(["交付"],task.worktree,{LOOP_TASK_DIR:task.dir,LOOP_ROLE:"development"});
      if (stage==="复测") await f.call(["复测",task.executionId]);
      else await fixtureChecks(f,task);
      const book=new Ledger(task.dir);
      if (stage==="评审") assert.equal(requireGate(book,commit).unverified,false);
      else {
        const test=book.last("复测"), review=book.last("评审");
        assert.deepEqual([test?.check?.result,test?.sha],["通过",commit]);
        if (stage==="阻断评审") {assert(review?.blocker && review.sha===commit);assert.throws(()=>requireGate(book,commit),/放行资格不足/);}
        else assert.equal(review,undefined);
      }
      assert.deepEqual(pendingStarts(book),[]);
      assert(!book.last("窗口") && !book.last("合入") && !book.last("释放"));
      snapshot=mkdtempSync(join(tmpdir(),"dev-loop-checked-"));
      copy(f.repo,join(snapshot,"repo"));copy(task.dir,join(snapshot,"task"));
      return {snapshot,task};
    } finally {for (const close of cleanup) await close();}
  };
  return async(t:Lifetime,cli:Pick<FixtureOptions,"publicBin">={})=>fixture(t,{...options,...cli},await (saved ??= build()));
}
// 非被测的寻常检查走公开命令和同一真实 CLI 宿主；故障、调度及重跑仍由用例驱动 child worker。
export async function fixtureChecks(f:ReturnType<typeof fixture>,x:Task) {
  await f.call(["复测",x.executionId]);
  await f.call(["评审",x.executionId]);
}
export async function fixtureWindow(f:ReturnType<typeof fixture>,x?:Task) {
  x ??= await f.prepare();
  await f.call(["开窗口",x.executionId]);
  await until(x.dir,()=>state(new Ledger(x!.dir),false).busy,Boolean);
  return x;
}
function installLead(f:ReturnType<typeof fixture>,interpreter:"sh"|"node",script:string,config:object) {
  const name=interpreter==="node" ? "fake-lead.cjs" : "fake-lead.sh", file=join(f.repo,name), path=join(f.repo,".autoreview.json");
  writeFixtureScript(file,interpreter,script);
  write(path,JSON.stringify({...getJson(path),lead:{...config,cmd:name}}));
  // 组长与 reviewerCmd 一样从准备后的仓库检出运行。
  f.git("add",name,".autoreview.json"); f.git("commit","-m","fake lead fixture");
  return file;
}
export function fakeLead(f:ReturnType<typeof fixture>,script:string,config={}) {
  return installLead(f,"sh",`loop() { ${sq(NODE)} ${sq(join(ROOT,"src/cli/main.ts"))} "$@"; }\n${script}\n`,config);
}
export function fakeLeadActions(f:ReturnType<typeof fixture>,body:string,config={}) {
  return installLead(f,"node",`
const fs=require('node:fs'),{leadCommand}=require(${JSON.stringify(join(ROOT,"src/cli/lead-command.ts"))}), dir=process.env.LOOP_TASK_DIR;
const rows=()=>fs.readFileSync(dir+'/ledger.jsonl','utf8').trimEnd().split('\\n').flatMap(x=>{try{return [JSON.parse(x)]}catch{return []}});
const wake=rows().find(r=>r.n===Number(process.env.LOOP_LEAD_WAKE)), ids=wake.events;
const events=rows().filter(r=>ids.includes(r.n)), has=name=>events.some(r=>r.event===name);
const latest=type=>rows().findLast(r=>r.type===type);
function act(action,params={}) {
  // 同一个真实替身进程走 CLI 解析和锁内受理；每次动作不用再启动 Node。
  try {console.log(JSON.stringify(leadCommand(['组长',action,'--json',JSON.stringify({reason:'替身按账本处置',for:ids,...params})])));return true;}
  catch(e) {console.error(JSON.stringify({error:{category:e.category,raw:e.message,result:e.result}}));return false;}
}
function later() { return act('稍后',{minutes:120}); }
function report(wait='需求疑问',question='是否保留旧入口？') {
  return act('上报',{wait,question,options:['保留','移除'],recommend:'保留',rows:ids,impact:'当前交付'});
}
(async()=>{${body}})().catch(e=>{console.error(e);process.exitCode=1});
`,config);
}
export function changedPromptRunner(f: ReturnType<typeof fixture>) {
  const root = join(f.base, "changed-review-runner");
  copy(join(ROOT,"src"),join(root,"src"));
  copy(join(ROOT,"config"),join(root,"config"));
  appendFileSync(join(root, "src/core/review-prompt.md"), "\n新的一行评审规则。\n");
  return f.serve(join(root,"src/cli/main.ts"));
}
export async function until<T>(dir:string,get:()=>T,ready:(v:T)=>boolean,file?:string,timeoutMs=5000):Promise<T> {
  const deadline=Date.now()+timeoutMs, path=ledgerFile(dir);
  let interval=15, notify:(()=>void)|undefined;
  const watcher=existsSync(path) ? watch(path,()=>notify?.()) : undefined;
  try {
    while(Date.now()<deadline) {
      try {const v=get();if(ready(v))return v;}catch(e){if((e as NodeJS.ErrnoException).code!=="ENOENT")throw e;}
      if (!watcher) await delay(interval);
      else await new Promise<void>(resolve=>{
        const timer=setTimeout(done,Math.min(interval,Math.max(0,deadline-Date.now())));
        function done(){clearTimeout(timer);notify=undefined;resolve();}
        notify=done;
      });
      // 有账本就按新事实立即唤醒；没有落账的进程退出等事实仍定期真实核对。
      interval=Math.min(watcher ? 225 : 80,interval*2);
    }
  } finally {watcher?.close();}
  throw new Error("等不到："+(file || dir));
}
const directEnv=(dir:string)=>({
  ...process.env,...fixtureOwner(dirname(dirname(dir))),LOOP_ROLE:undefined,LOOP_TASK_DIR:dir,LOOP_TASKS_ROOT:dirname(dir),LOOP_WAKE:"manual",TMPDIR:fixtureTmp(dirname(dir))
});
export const deliver=(dir:string)=>JSON.parse(execFileSync(NODE,[join(ROOT,"src/cli/main.ts"),"交付","--json"],{
  env:directEnv(dir),encoding:"utf8",stdio:["ignore","pipe","pipe"]
})), statusOf=(dir:string)=>report(new Ledger(dir));
const checkedCommands=(dir:string,mode:string)=>execAsync(NODE,[join(ROOT,"test/fixture-cli.ts"),mode,dir],{env:directEnv(dir)});
export async function settle(dir:string) {await checkedCommands(dir,"settle");}
export async function deliverAndSettle(dir:string) {return JSON.parse((await checkedCommands(dir,"deliver-and-settle")).stdout);}
export function checked(dir:string,sha:string) {const l=new Ledger(dir),b=binding(l,sha);return evidence(l.rows,sha,b.key,b.tree).verified;}
