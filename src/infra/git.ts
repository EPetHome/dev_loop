import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const optionsFor = (cwd: string, env?: NodeJS.ProcessEnv) => ({
  cwd, encoding:"utf8" as const, maxBuffer:32*1024*1024, env:{...process.env,GIT_LITERAL_PATHSPECS:"1",...env}
});
export const git = (cwd: string, args: string[], env?: NodeJS.ProcessEnv) => execFileSync("git",args,{...optionsFor(cwd,env),stdio:["ignore","pipe","pipe"]});
export const gitBytes = (cwd: string, args: string[], env?: NodeJS.ProcessEnv) =>
  execFileSync("git",args,{...optionsFor(cwd,env),encoding:"buffer",stdio:["ignore","pipe","pipe"]});
export function gitBlobs(repo:string,oids:string[],env:NodeJS.ProcessEnv) {
  const distinct=[...new Set(oids)], single=(oid:string)=>gitBytes(repo,["cat-file","blob",oid],env);
  if (distinct.length<=1) return new Map(distinct.map(oid=>[oid,single(oid)]));
  if (!distinct.every(oid=>/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid))) throw new Error("Git blob 须为完整对象号");
  let bytes:Buffer;
  try {
    bytes=execFileSync("git",["cat-file","--batch"],{...optionsFor(repo,env),encoding:"buffer",input:Buffer.from(distinct.join("\n")+"\n","ascii"),stdio:["pipe","pipe","pipe"]});
  } catch(e) {
    // 大批次不降低原有的单对象尺寸上限。
    if ((e as NodeJS.ErrnoException).code==="ENOBUFS") return new Map(distinct.map(oid=>[oid,single(oid)]));
    throw e;
  }
  let at=0;
  const blobs=new Map<string,Buffer>();
  for (const oid of distinct) {
    const end=bytes.indexOf(10,at), header=end<0 ? [] : bytes.toString("ascii",at,end).split(" ");
    const size=Number(header[2]), start=end+1;
    if (header[0]!==oid || header[1]!=="blob" || !/^[0-9]+$/.test(header[2] || "") ||
        !Number.isSafeInteger(size) || bytes[start+size]!==10) throw new Error("无法读取 Git blob："+oid);
    blobs.set(oid,bytes.subarray(start,start+size));at=start+size+1;
  }
  if (at!==bytes.length) throw new Error("Git blob 批量结果有多余数据");
  return blobs;
}
// 固定读取本仓库对象，不让调用者的 index、替换引用或其他仓库环境改变历史。
export const historyEnv = (): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.keys(process.env).filter(k => k.startsWith("GIT_")).map(k => [k,undefined])),
  GIT_LITERAL_PATHSPECS:"1", GIT_NO_REPLACE_OBJECTS:"1", GIT_NO_LAZY_FETCH:"1", GIT_TERMINAL_PROMPT:"0",
  GIT_CONFIG_NOSYSTEM:"1", GIT_CONFIG_GLOBAL:"/dev/null", GIT_ALLOW_PROTOCOL:"", // 旧 Git 也不从 promisor remote 拉取缺失对象。
});
export function gitTry(cwd: string, args: string[], env?: NodeJS.ProcessEnv) {
  const {status,stdout,stderr,error} = spawnSync("git",args,optionsFor(cwd,env));
  return {code:status ?? 127,stdout:stdout || "",stderr:(stderr || "")+(error ? String(error) : "")};
}
export const worktreeOf = (repo: string, branch: string) => git(repo,["worktree","list","--porcelain","-z"]).split("\0\0")
  .find(entry=>entry.split("\0").includes("branch refs/heads/"+branch))?.split("\0")[0].slice(9);
export function isAncestor(repo: string, a: string, b: string): boolean {
  const {code,stderr,stdout} = gitTry(repo,["merge-base","--is-ancestor",a,b]);
  if (code > 1) throw new Error(stderr || stdout); return code === 0;
}
export const gitText = (cwd: string, args: string[], env?: NodeJS.ProcessEnv) => git(cwd,args,env).trim();
export const repoRoot = (cwd: string) => gitText(cwd, ["rev-parse", "--show-toplevel"]);
export const head = (cwd: string, env?: NodeJS.ProcessEnv) => gitText(cwd,["rev-parse","HEAD"],env);
export const commitOf = (repo: string, ref: string, env?: NodeJS.ProcessEnv) => gitText(repo,["rev-parse","--verify","--end-of-options",ref+"^{commit}"],env);
export const tree = (cwd: string, ref = "HEAD") => gitText(cwd, ["rev-parse", ref + "^{tree}"]);
/** 只读历史树中的普通文件，不从工作区、符号链接或子模块取内容。 */
export function historicalFile(repo: string, commit: string, path: string, env = historyEnv()): string | undefined {
  const entry = git(repo,["ls-tree","--full-tree","-z",commit,"--",path],env);
  const blob = /^100(?:644|755) blob ([0-9a-f]+)\t/.exec(entry);
  if (blob && entry.slice(blob[0].length) === path+"\0") return git(repo,["cat-file","blob",blob[1]],env);
}
const paths = (s: string) => s.split("\0").filter(Boolean);
const status = (cwd: string, options: string[] = [], env?: NodeJS.ProcessEnv, trackedOnly = Boolean(env)) => paths(git(cwd,
  ["--no-optional-locks",...options,"status","--porcelain=v1","-z","--no-renames",trackedOnly ? "--untracked-files=no" : "--untracked-files=all"],env));
export function checkPin(cwd: string, commit: string, allowed: string[] = [], env?: NodeJS.ProcessEnv) {
  const wrong=()=>new Error("隔离检出偏离登记提交："+commit);
  if (realpathSync.native(cwd)!==cwd) throw wrong();
  // porcelain v2 同一次 Git 读取给出真实 HEAD 和受跟踪条目；保留 NUL 分隔和不跟随 fsmonitor。
  const rows=paths(git(cwd,["--no-optional-locks","-c","core.fsmonitor=false","status","--porcelain=v2","--branch","-z","--no-renames","--untracked-files=no"],env));
  if (!rows.includes("# branch.oid "+commit)) throw wrong();
  const dirty=rows.filter(r=>!r.startsWith("# ")).map(r=>{
    const m=/^(?:1(?: \S+){7}|u(?: \S+){9}) ([\s\S]+)$/.exec(r);
    if (!m) throw new Error("无法确认隔离检出的跟踪文件状态");
    return m[1];
  }).filter(p=>!allowed.includes(p));
  if (dirty.length) throw new Error("隔离检出修改了未获准的跟踪文件："+dirty.join("、"));
}
export const changes = (cwd: string, unstagedOnly = false) => [...new Set(status(cwd).filter(s => !unstagedOnly || s[1] !== " ").map(line => line.slice(3)))];
export const changedSince = (cwd: string, base: string, ref = "HEAD") => paths(git(cwd, ["diff", "--no-renames", "--name-only", "-z", base, ref, "--"]));
export function checkoutChanges(cwd: string) {
  const options=["-c","core.fsmonitor=false"], entries=status(cwd,options), dirty=new Set(entries.map(line=>line.slice(3)));
  // 以真实索引的 XY 状态做暂存核对；临时索引只补隐藏路径，不改变暂存判定。
  const staged=entries.filter(line=>line[0]!==" " && line[0]!=="?").map(line=>line.slice(3));
  const unstaged=entries.filter(line=>line[1]!==" ").map(line=>line.slice(3));
  const result=()=>({dirty:[...dirty],staged,unstaged});
  const marked = paths(git(cwd,[...options,"ls-files","-v","-z"])).filter(line=>/^[a-zS] /.test(line)); if (!marked.length) return result();
  options.push("-c","core.splitIndex=false","-c","core.ignoreStat=false");
  const full = [...options,"-c","core.sparseCheckout=false"], scratch = mkdtempSync(join(tmpdir(),"loop-release-index-")),
    env = {GIT_INDEX_FILE:join(scratch,"index")};
  try {
    git(cwd, [...full, "read-tree", "HEAD"], env);
    const lines = status(cwd, full, env), skipped = new Set(marked.filter(line=>/^[Ss] /.test(line)).map(line=>line.slice(2)));
    // 只操作临时索引：Git rm --cached 留下规则之外的条目，包括非 cone 规则。
    if (lines.some(line=>line.startsWith(" D ") && skipped.has(line.slice(3))))
      git(cwd,[...options,"rm","--cached","-frq","--ignore-unmatch","--","."],env);
    else skipped.clear();
    const omitted = skipped.size ? new Set(paths(git(cwd,[...options,"ls-files","-z"],env))) : undefined;
    for (const line of lines) if (!(line.startsWith(" D ") && skipped.has(line.slice(3)) && omitted?.has(line.slice(3)))) dirty.add(line.slice(3));
  } finally { rmSync(scratch, {recursive:true,force:true}); } return result();
}
export const releaseChanges=(cwd:string)=>checkoutChanges(cwd).dirty;
