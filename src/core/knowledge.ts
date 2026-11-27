import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { isUtf8 } from "node:buffer";
import { APP_ROOT } from "../infra/paths.ts";
import { isObject, safeRelative } from "../infra/config.ts";
import { digest, maybe } from "../infra/files.ts";
import { git, gitBytes, gitTry, historicalFile, historyEnv } from "../infra/git.ts";
import { localLink, markdownLinks } from "../infra/markdown.ts";
import { profilePath, worktreeProfileFile } from "./card.ts";
import { activeRule, belongsTo, byId, hitsPath, isCardPath, parseKnowledgeCard, retiredRule, trialRule, type KnowledgeCard } from "./knowledge-format.ts";
import type { Task } from "./store.ts";

export const commonKnowledge = join(APP_ROOT,"knowledge");
export const projectKnowledge = "docs/knowledge";
const safePath = (path: string) => safeRelative(path) && !path.includes("\\") && posix.normalize(path) === path;

export function uncommittedKnowledge(repo: string, baseCommit: string) {
  const env = {...historyEnv(),GIT_CEILING_DIRECTORIES:dirname(repo)};
  const check = (args: string[], gitEnv: NodeJS.ProcessEnv = env) =>
    gitTry(repo,["--no-optional-locks","-c","core.fsmonitor=false",...args,"--",projectKnowledge],gitEnv);
  const tracked = check(["diff","--name-only","--no-renames","--no-ext-diff","--no-textconv","-z",baseCommit]);
  // 未跟踪检查尊重用户的标准忽略规则（包括全局 excludesFile）。
  const other = check(["ls-files","--others","--exclude-standard","-z"],{
    ...env,GIT_CONFIG_GLOBAL:process.env.GIT_CONFIG_GLOBAL,GIT_CONFIG_NOSYSTEM:process.env.GIT_CONFIG_NOSYSTEM
  });
  const prefix = projectKnowledge+"/", paths = [tracked,other].flatMap(r=>r.code===0 ? r.stdout.split("\0") : []).filter(path=>{
    const asset = path.slice(prefix.length);
    return path.startsWith(prefix) && safePath(asset) && (asset === "index.md" || path === profilePath || isCardPath(asset));
  });
  const files = [...new Set(paths)].sort();
  if (files.length) return {file:join(repo,projectKnowledge),code:"未提交",
    message:`工作区存在未提交的 \`docs/knowledge/\` 变更（${files.slice(0,5).join("、")}${files.length>5 ? ` 等共 ${files.length} 个` : ""}）；本次仅按起点提交快照，未加载这些工作区改动。`};
}
export function missingProfileWarning(repo: string, baseCommit?: string) {
  const names = maybe(()=>{
    let body = baseCommit ? historicalFile(repo,baseCommit,profilePath) : undefined;
    if (body === undefined) {
      const file = worktreeProfileFile(repo);
      if (!file) return;
      const fd = openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      try {
        if (!fstatSync(fd).isFile()) return;
        body = readFileSync(fd,"utf8");
      } finally {closeSync(fd);}
    }
    const raw = JSON.parse(body);
    if (isObject(raw) && isObject(raw.profiles)) return Object.keys(raw.profiles)
      .filter(name=>name && name.trim()===name && !/[\0\r\n]/.test(name)).sort((a,b)=>a.localeCompare(b,"zh-CN"));
  });
  if (names?.length) return {file:join(repo,profilePath),code:"未填profile",
    message:`仓库已定义 Profile（${names.join("、")}），但本卡未填写 \`profile\`，仅加载通用知识，项目专属规则未生效。`};
}
export function knowledgeWarnings(repo: string, baseCommit: string, profile?: string) {
  return [uncommittedKnowledge(repo,baseCommit),profile ? undefined : missingProfileWarning(repo,baseCommit)].flatMap(w=>w ? [w.message] : []);
}

function diskFiles(root: string) {
  const files = new Map<string,Buffer>();
  const visit = (prefix: string) => {
    for (const entry of readdirSync(join(root,prefix),{withFileTypes:true})) {
      const path = posix.join(prefix,entry.name);
      if (!safePath(path)) throw new Error("知识快照路径不合法："+path);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) files.set(path,readFileSync(join(root,path)));
      else throw new Error("知识快照只取普通文件："+path);
    }
  };
  const info = lstatSync(root,{throwIfNoEntry:false});
  if (info) {
    if (!info.isDirectory()) throw new Error("知识快照须为目录："+root);
    visit("");
  }
  return files;
}
const snapshotHash = (files: Map<string,Buffer>) => digest(JSON.stringify([...files].sort(([a],[b])=>byId(a,b)).map(([p,b])=>[p,digest(b)])));

function saveSnapshot(root: string, files: Map<string,Buffer>) {
  const hash = snapshotHash(files);
  // 准备进程中断重跑时，复用已经完整发布的同一份副本。
  if (lstatSync(root,{throwIfNoEntry:false})) {
    if (snapshotHash(diskFiles(root)) !== hash) throw new Error("知识快照内容已变化："+root);
    return hash;
  }
  mkdirSync(dirname(root),{recursive:true,mode:0o700});
  const temp = mkdtempSync(join(dirname(root),".knowledge-"));
  try {
    for (const [path,body] of files) {
      const file = join(temp,path);
      mkdirSync(dirname(file),{recursive:true,mode:0o700});
      writeFileSync(file,body,{mode:0o400});
      chmodSync(file,0o444);
    }
    renameSync(temp,root);
  } finally {rmSync(temp,{recursive:true,force:true});}
  return hash;
}
export const readCommonKnowledge = () => diskFiles(commonKnowledge);
export const snapshotCommon = (dir: string, files: Map<string,Buffer>) => saveSnapshot(join(dir,"knowledge/common"),files);
export function snapshotProject(t: Task, commit: string) {
  const env = historyEnv(), files = new Map<string,Buffer>();
  const raw = git(t.repo,["ls-tree","-r","--full-tree","-z",commit,"--",projectKnowledge],env);
  for (const entry of raw.split("\0")) {
    const m = /^100(?:644|755) blob ([0-9a-f]+)\tdocs\/knowledge\/(.+)$/s.exec(entry);
    if (m && safePath(m[2])) files.set(m[2],gitBytes(t.repo,["cat-file","blob",m[1]],env));
  }
  return saveSnapshot(join(t.dir,"knowledge/project"),files);
}

interface Layer { root: string; hasIndex: boolean; index: string; cards: KnowledgeCard[] }
function checkedLayer(root: string, hash?: string): Layer {
  const empty = {root,hasIndex:false,index:"",cards:[]};
  if (hash === undefined) return empty; // 旧账本没有快照，保留原入口。
  const files = diskFiles(root);
  if (snapshotHash(files) !== hash) throw new Error("知识快照摘要不符："+root);
  if (!files.has("index.md")) return empty;
  const cards = [...files].flatMap(([path,bytes]) => {
    if (!isCardPath(path) || !isUtf8(bytes) || bytes.includes(0)) return [];
    try { return [parseKnowledgeCard(bytes.toString("utf8"),path)]; }
    catch { return []; } // 门禁报告坏卡；读侧只加载合规结构。
  });
  return {root,hasIndex:true,index:files.get("index.md")!.toString("utf8"),cards};
}
export function knowledgeFor(t: Task) {
  const layers = [checkedLayer(join(t.dir,"knowledge/common"),t.commonKnowledgeHash),
    checkedLayer(join(t.dir,"knowledge/project"),t.projectKnowledgeHash)];
  const chosen = new Map<string,{card:KnowledgeCard; layer:Layer}>();
  for (const layer of layers) for (const card of layer.cards.sort((a,b)=>byId(a.path,b.path))) chosen.set(card.id,{card,layer});
  const types = [...(t.profile ? [t.profile] : []),...(t.profileDefinition?.knowledge || [])];
  const cards = [...chosen.values()].filter(({card})=>card.status!==retiredRule && belongsTo(card,types))
    .map(({card,layer}) => ({...card,file:join(layer.root,card.path),layer})).sort((a,b)=>byId(a.id,b.id));
  return {layers,cards,projectIndex:layers[1].hasIndex};
}
type Knowledge = ReturnType<typeof knowledgeFor>;
function indexLabel(card: Knowledge["cards"][number]) {
  // 只取索引中链接到适用卡的单条提示，不透传该行关联的其他卡或整段正文。
  for (const line of card.layer.index.split(/\r?\n/)) {
    if (!/^\s*[-*+]\s+/.test(line)) continue;
    const links = markdownLinks(line);
    if (links.length !== 1) continue;
    try {
      const path = localLink(links[0])?.path;
      if (path && posix.normalize(path) === card.path) {
        const tail = line.slice(line.lastIndexOf(")")+1).trim().replace(/^[:：—–-]+\s*/,"");
        if (tail && tail.length <= 160 && !tail.includes("[")) return tail;
      }
    } catch { /* 坏链由门禁报告，读侧退到卡片的一句触发条件。 */ }
  }
  return card.trigger;
}
export function knowledgeIndex(knowledge: Knowledge, hits = new Set<string>(), pasted = new Set<string>()) {
  return knowledge.layers.flatMap((layer,i) => {
    const entries = knowledge.cards.filter(c => c.layer === layer);
    if (!entries.length) return [];
    return [`### ${i ? "项目" : "通用"}知识索引（L0）`, `只读快照目录：${layer.root}`,
      ...entries.map(c=>`- ${c.id}${pasted.has(c.id) ? " [已硬贴]" : hits.has(c.id) ? " [本轮命中]" : ""}${c.status===trialRule ? "（🟡仅供参考）" : ""}：${indexLabel(c)} → ${c.file}`)];
  });
}
export function reviewKnowledge(knowledge: Knowledge, diffPaths: string[], max: number) {
  const files = [...new Set(diffPaths)];
  const matches = knowledge.cards.map(card=>({card,count:files.filter(p=>hitsPath(card,p)).length})).filter(m=>m.count);
  const chosen = matches.filter(({card})=>card.status===activeRule && card.path.startsWith("rules/"))
    .sort((a,b)=>b.count-a.count || byId(a.card.id,b.card.id)).slice(0,max).map(m=>m.card);
  return {chosen,index:knowledgeIndex(knowledge,new Set(matches.map(m=>m.card.id)),new Set(chosen.map(c=>c.id)))};
}
