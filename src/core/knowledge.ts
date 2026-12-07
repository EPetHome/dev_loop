import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { isUtf8 } from "node:buffer";
import { APP_ROOT } from "../infra/paths.ts";
import { isObject, safeRelative } from "../infra/config.ts";
import { digest, maybe } from "../infra/files.ts";
import { git, gitBlobs, gitBytes, gitTry, historicalFile, historyEnv } from "../infra/git.ts";
import { localLink, markdownLinks } from "../infra/markdown.ts";
import { profilePath, worktreeProfileFile } from "./card.ts";
import { activeRule, belongsTo, byId, hitsPath, isCardPath, isTopicPath, parseKnowledgeCard, retiredRule, trialRule, type KnowledgeCard } from "./knowledge-format.ts";
import type { Task } from "./store.ts";

export const commonKnowledge = join(APP_ROOT,"knowledge");
export const projectKnowledge = "docs/knowledge";
const safePath = (path: string) => safeRelative(path) && !path.includes("\\") && posix.normalize(path) === path;

function knowledgeBlobs(repo: string, commit: string, env = historyEnv()) {
  const raw = git(repo,["ls-tree","-r","--full-tree","-z",commit,"--",projectKnowledge],env);
  return new Map(raw.split("\0").flatMap(entry => {
    const m = /^100(?:644|755) blob ([0-9a-f]+)\tdocs\/knowledge\/(.+)$/s.exec(entry);
    return m && safePath(m[2]) ? [[m[2],m[1]] as const] : [];
  }));
}
function matchesBlob(repo: string, path: string, blob: string, env: NodeJS.ProcessEnv) {
  const parts = path.split("/"), name = parts.pop()!;
  let file = repo;
  for (const dir of ["",...parts]) {
    file = join(file,dir);
    if (!lstatSync(file).isDirectory()) return false;
  }
  file = join(file,name);
  if (!lstatSync(file).isFile()) return false;
  const fd = openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return false;
    const body = gitBytes(repo,["cat-file","blob",blob],env);
    return stat.size === body.length && readFileSync(fd).equals(body);
  } finally {closeSync(fd);}
}
export function uncommittedKnowledge(repo: string, baseCommit: string) {
  const env = {...historyEnv(),GIT_CEILING_DIRECTORIES:dirname(repo)};
  const check = (args: string[], gitEnv: NodeJS.ProcessEnv = env) =>
    gitTry(repo,["--no-optional-locks","-c","core.fsmonitor=false",...args,"--",projectKnowledge],gitEnv);
  const diff = ["diff","--name-only","--no-renames","--no-ext-diff","--no-textconv","-z"];
  const tracked = check([...diff,baseCommit]);
  // 未跟踪检查尊重用户的标准忽略规则（包括全局 excludesFile）。
  const other = check(["ls-files","--others","--exclude-standard","-z"],{
    ...env,GIT_CONFIG_GLOBAL:process.env.GIT_CONFIG_GLOBAL,GIT_CONFIG_NOSYSTEM:process.env.GIT_CONFIG_NOSYSTEM
  });
  const prefix = projectKnowledge+"/", paths = (r:ReturnType<typeof check>) => (r.code===0 ? r.stdout.split("\0") : []).filter(path=>{
    const asset = path.slice(prefix.length);
    return path.startsWith(prefix) && safePath(asset) && (asset === "index.md" || path === profilePath || isCardPath(asset) || isTopicPath(asset));
  });
  const untracked = paths(other), changed = new Set([...paths(tracked),...untracked]);
  if (untracked.length && !tracked.code) {
    // 另一分支的索引不含副本时，diff 也可能把它当成删除。只在两端普通文件字节一致、且确无暂存改动时消去两路报告。
    const staged = check([...diff,"--cached"]);
    const pinned = !staged.code && maybe(()=>knowledgeBlobs(repo,baseCommit,env)), stagedPaths = new Set(paths(staged));
    if (pinned) for (const path of untracked) {
      const blob = pinned.get(path.slice(prefix.length));
      if (blob && !stagedPaths.has(path) && maybe(()=>matchesBlob(repo,path,blob,env))) changed.delete(path);
    }
  }
  const files = [...changed].sort(), file = join(repo,projectKnowledge), code = "未提交";
  if (files.length) return {file,code,
    message:`工作区存在未提交的 \`docs/knowledge/\` 变更（${files.slice(0,5).join("、")}${files.length>5 ? ` 等共 ${files.length} 个` : ""}）；本次仅按起点提交快照，未加载这些工作区改动。`};
  if (tracked.code || other.code) return {file,code,message:"无法确认工作区 `docs/knowledge/` 相对起点的变更；本次仅按起点提交快照。"};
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
  const env=historyEnv(), entries=knowledgeBlobs(t.repo,commit,env), blobs=gitBlobs(t.repo,[...entries.values()],env);
  return saveSnapshot(join(t.dir,"knowledge/project"),new Map([...entries].map(([path,oid])=>[path,blobs.get(oid)!])));
}

function indexedTopics(index: string, files: Map<string,Buffer>) {
  const topics = new Set<string>();
  for (const link of markdownLinks(index)) {
    // 从索引解析相对链接，不查检出区，也不把主题原文展开到开场或评审。
    const name = maybe(()=>localLink(link)?.path);
    if (!name || /[\\\0\r\n]/.test(name)) continue;
    const path = posix.normalize(name), body = safePath(path) && isTopicPath(path) && files.get(path);
    if (body && isUtf8(body) && !body.includes(0)) topics.add(path);
  }
  return [...topics];
}
interface Layer { root: string; hasIndex: boolean; index: string; cards: KnowledgeCard[]; topics: string[] }
function checkedLayer(root: string, hash?: string, project = false): Layer {
  const empty = {root,hasIndex:false,index:"",cards:[],topics:[]};
  if (hash === undefined) return empty; // 旧账本没有快照，保留原入口。
  const files = diskFiles(root);
  if (snapshotHash(files) !== hash) throw new Error("知识快照摘要不符："+root);
  if (!files.has("index.md")) return empty;
  const cards = [...files].flatMap(([path,bytes]) => {
    if (!isCardPath(path) || !isUtf8(bytes) || bytes.includes(0)) return [];
    try { return [parseKnowledgeCard(bytes.toString("utf8"),path)]; }
    catch { return []; } // 门禁报告坏卡；读侧只加载合规结构。
  });
  const index = files.get("index.md")!.toString("utf8");
  return {root,hasIndex:true,index,cards,topics:project ? indexedTopics(index,files) : []};
}
export function knowledgeFor(t: Task) {
  const layers = [checkedLayer(join(t.dir,"knowledge/common"),t.commonKnowledgeHash),
    checkedLayer(join(t.dir,"knowledge/project"),t.projectKnowledgeHash,true)];
  const chosen = new Map<string,{card:KnowledgeCard; layer:Layer}>();
  for (const layer of layers) for (const card of layer.cards.sort((a,b)=>byId(a.path,b.path))) chosen.set(card.id,{card,layer});
  const profiles = t.profile ? [t.profile] : [];
  const types = [...profiles,...(t.profileDefinition?.knowledge || [])];
  // 降档的适用范围按卡类名或「通用」声明，规矩仍沿用 Profile 的知识标签。
  const cards = [...chosen.values()].filter(({card})=>card.status!==retiredRule && belongsTo(card,card.kind==="取舍" ? profiles : types))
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
    if (!entries.length && !layer.topics.length) return [];
    return [`### ${i ? "项目" : "通用"}知识索引（L0）`, `只读快照目录：${layer.root}`,
      ...(layer.topics.length ? [`项目索引原件：${join(layer.root,"index.md")}`,
        ...layer.topics.map(path=>`- 主题（只作背景，不是生效规则）：${join(layer.root,path)}`)] : []),
      ...entries.map(c=>`- ${c.id}${pasted.has(c.id) ? " [已硬贴]" : hits.has(c.id) ? " [本轮命中]" : ""}${c.status===trialRule ? "（🟡仅供参考）" : ""}：${indexLabel(c)} → ${c.file}`)];
  });
}
export function reviewKnowledge(knowledge: Knowledge, diffPaths: string[], max: number) {
  const files = [...new Set(diffPaths)];
  // 待验证取舍和其他试行卡一样，只在 L0 标注路径相关性。
  const matches = knowledge.cards.filter(card=>card.kind==="规矩" || card.status===trialRule)
    .map(card=>({card,count:files.filter(p=>hitsPath(card,p)).length})).filter(m=>m.count);
  const chosen = matches.filter(({card})=>card.status===activeRule && card.path.startsWith("rules/"))
    .sort((a,b)=>b.count-a.count || byId(a.card.id,b.card.id)).slice(0,max).map(m=>m.card);
  const index = knowledgeIndex(knowledge,new Set(matches.map(m=>m.card.id)),new Set(chosen.map(c=>c.id)));
  // 取舍与 L0 并列成节；chosen 仍只表示计入配额的规矩。
  const tradeoffs = knowledge.cards.filter(card=>card.kind==="取舍" && card.status===activeRule);
  if (tradeoffs.length) index.push("", "### 🟢 生效取舍规则", ...tradeoffs.map(({id,text})=>{
    let size = 3;
    for (const run of text.matchAll(/`{3,}/g)) size = Math.max(size,run[0].length+1);
    const fence = "`".repeat(size);
    return `\n#### ${id}\n\n${fence}markdown\n${text}${text.endsWith("\n") ? "" : "\n"}${fence}`;
  }));
  return {chosen,index};
}
