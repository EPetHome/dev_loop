import { after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { coordinate } from "../tools/coordinate.ts";
import { hash, json } from "../tools/coordination/files.ts";
import { configureFixtureHost } from "./fixture-host.ts";

configureFixtureHost();
if (!process.env.NODE_COMPILE_CACHE && process.env.NODE_DISABLE_COMPILE_CACHE!=="1") {
  const cache=mkdtempSync(join(tmpdir(),"dev-loop-compile-"));
  process.env.NODE_COMPILE_CACHE=cache;
  after(()=>rmSync(cache,{recursive:true,force:true}));
}
export const now = Date.parse("2026-11-26T12:00:00Z"), at = (t: number) => new Date(t).toISOString();
export const before = "1".repeat(40), commit = "2".repeat(40), merged = "3".repeat(40);
export const prompt = "## 验收标准\nA1. 操作：重新投递。预期：任务启动。\n";
export const write = (path:string,text:string) => { mkdirSync(dirname(path),{recursive:true}); writeFileSync(path,text); return path; };
export const read = (path:string) => readFileSync(path,"utf8");
export const doc = (path:string,o:unknown) => write(path,json(o));
export const jsonl = (path:string,o:unknown[]) => write(path,o.map(v=>JSON.stringify(v)).join("\n")+"\n");
export function fixture(t:TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(),"coordinate-test-"))), repo = join(dir,"PA 项目"), other = join(dir,"别的项目"), tasks = join(dir,"tasks");
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  for (const p of [repo,other,tasks]) mkdirSync(p);
  const args = (cmd:string,more:string[]=[])=>[cmd,"--project",repo,"--tasks-root",tasks,...more];
  const run = (cmd:string,more:string[]=[],clock=now) => {
    const report = coordinate(args(cmd,more),clock);
    assert(typeof report !== "string" && "health" in report); return report;
  };
  const apply = (cmd:string, p:ReturnType<typeof run>, options:string[]=[], clock=now) => run(cmd,[...options,"--apply",p.planId],clock);
  const batch = (name:string, root=repo, settings:Record<string,unknown>={})=>{
    const d = join(root,"docs/batches",name), card = join(d,"开发卡.json"), req = write(join(d,"提示词.md"),prompt);
    doc(card,{version:1,name,nature:"开发",base:"dev",target:"dev",flow:["开发评审","测试"],tasks:[{name,prompt:"提示词.md",test:"node --test",...settings}]});
    return {name, d, card, req, acceptance:join(d,"验收.md"), results:join(d,"结果.md")};
  };
  const execution = (b:ReturnType<typeof batch>,id:string,started:number,options:{root?:string; loop?:Record<string,unknown>; state?:string; task?:Record<string,unknown>}={})=>{
    const dir = join(tasks,id), status = join(dir,"status.json"), index = join(dir,"checks.jsonl");
    doc(join(dir,"task.json"),{executionId:id,repo:options.root || repo,card:b.card,prompt:b.req,name:b.name,createdAt:at(started),baseCommit:before,...options.task});
    doc(status,{protocol:"loop-status/1",executionId:id,state:options.state || "completed",updatedAt:at(started+8000),seq:3,refs:{card:b.card},
      loop:{phase:"完成",commit,delivery:{commit,note:"",at:at(started+1000)}, durations:{developmentMs:1000,testMs:200,reviewMs:500,inputMs:0,selfMs:300},
        facts:{name:b.name,startedAt:at(started),stops:[],resumes:0},...options.loop}});
    write(index, "");
    const check = (step:string,result:string,extra:Record<string,unknown>={})=>{
      appendFileSync(index,JSON.stringify({step,result,commit,tree:"4".repeat(40),promptHash:hash(prompt),acceptanceHash:hash(""),startedAt:at(started+2000),
        endedAt:at(started+3000),durationMs:1000,evidence:[],...extra})+"\n");
    };
    const reviewed = (round:number,must=false,minor="无",question="无")=>{
      const path = write(join(dir,`review-${commit}-r${round}-a1.md`),`## 结论：${must ? "需返修" : "通过"}\n## 必修\n${must ? "1. 位置：`src/main.ts:12`\n   触发：再次投递\n   问题：队列没有启动" : "无"}\n## 小问题\n${minor}\n## 需求疑问\n${question}\n## 上轮必修复查\n无\n`);
      check("评审",must ? "必修" : "通过",{evidence:[path],detail:must ? "位置：src/main.ts:12 触发：再次投递" : ""});
    };
    const pass = () => { check("复测","通过"); reviewed(1); };
    return {id, dir, index, status, check, reviewed, pass};
  };
  const issue = (name:string,batch:string,extra="",level="拦不住，依赖方临时撤销已约定能力",folder="issues") => write(join(repo,folder,`【bug】${name}.md`),
    `# 【bug】${name}\n\n状态：待修复\n关联批次：${batch}\n引入批次：定位不到\n本该拦住：${level}\n${extra}\n## 环境与证据\n[提示](../docs/batches/${batch}/提示词.md)\n`);
  const git = (...args:string[])=>execFileSync("git",args,{cwd:repo,encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
  return {dir,repo,other,tasks,args,run,apply,batch,execution,issue,git};
}
export function mustFind<T>(values:T[], hit:(item:T)=>boolean) { const found = values.find(hit); assert(found); return found; }
