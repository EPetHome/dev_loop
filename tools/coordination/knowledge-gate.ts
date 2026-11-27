import { isUtf8 } from "node:buffer";
import { lstatSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { commitOf, gitTry, historyEnv } from "../../src/infra/git.ts";
import { maybe } from "../../src/infra/files.ts";
import { localLink, markdownLinks, proseLines } from "../../src/infra/markdown.ts";
import type { KnowledgeConfig } from "../../src/infra/config.ts";
import { commonKnowledge, projectKnowledge, uncommittedKnowledge } from "../../src/core/knowledge.ts";
import { activeRule, belongsTo, coexistence, hitsPath, isCardPath, isTopicPath, parseKnowledgeCard, retiredRule, type KnowledgeCard } from "../../src/core/knowledge-format.ts";
import { bytes, entry, inside, Reader, repoPath } from "./files.ts";

export type Overlay = ReadonlyMap<string,string | undefined>;
export type GateCard = KnowledgeCard & {file:string;repo:string|null};
export type GateTopic = {file:string;repo:string;text:string};
export type KnowledgePin = {repo:string;commit:string};
export function projectEntry(repo:string, file:string, boundary=repo) {
  if (!inside(repo,file)) throw new Error("项目知识路径不在本仓："+file);
  const info = entry(boundary,file);
  for (let dir=info?.isDirectory() ? file : dirname(file); dir!==repo; dir=dirname(dir)) {
    if (lstatSync(join(dir,".git"),{throwIfNoEntry:false})) throw new Error("项目知识不能跨入其他 Git 仓："+dir);
  }
  return info;
}
const repoEnv = (repo: string) => ({...historyEnv(),GIT_CEILING_DIRECTORIES:dirname(repo)});
export function knowledgeBase(repo: string, base = "dev") {
  const r = maybe(()=>gitTry(repo,["show-ref","--verify","--hash","--","refs/heads/"+base],repoEnv(repo)));
  if (r?.code === 0) return r.stdout.trim();
}
function exactRepoSpelling(read:Reader, file:string) {
  let dir=read.root;
  for (const name of relative(dir,file).split(sep)) {
    if (!read.list(dir).some(e=>e.name===name)) return false;
    dir=join(dir,name);
  }
  return true;
}
const lineCount = (s: string) => s ? s.split(/\r?\n/).length - Number(s.endsWith("\n")) : 0;
function hasAnchor(text: string, anchor: string) {
  const lines = proseLines(text), seen = new Set<string>();
  for (const [i,line] of lines.entries()) {
    if ([...line.matchAll(/\b(?:id|name)=["']([^"']+)["']/g)].some(m=>m[1]===anchor)) return true;
    const title = /^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line)?.[1] ?? (/^ {0,3}(?:=+|-+)\s*$/.test(lines[i+1] || "") ? line.trim() : "");
    if (!title) continue;
    const slug = title.toLowerCase().replace(/[^\p{L}\p{M}\p{N}_\-\s]/gu,"").replace(/ /g,"-");
    let id = slug, n = 0;
    while (seen.has(id)) id = `${slug}-${++n}`;
    if (id === anchor) return true;
    seen.add(id);
  }
  return false;
}
export function knowledgeGate(repos: readonly string[], cfg: KnowledgeConfig, overlay: Overlay = new Map(), base?: KnowledgePin) {
  type Diagnostic = {file:string; message:string; code?:string; ruleId?:string; ruleHash?:string};
  const errors:Diagnostic[] = [], warnings:Diagnostic[] = [];
  const error = (file:string, message:string) => errors.push({file,message});
  const topics: GateTopic[] = [];
  function layer(repo: string|null, ids: Map<string,string>, edits: Overlay = new Map()) {
    const boundary = repo ?? dirname(commonKnowledge), root = repo ? join(repo,projectKnowledge) : commonKnowledge;
    const read = new Reader(boundary), paths = new Set<string>(), cards: GateCard[] = [], topicRoot = join(root,"topics");
    const walk = (dir:string) => {
      if (repo && inside(topicRoot,dir) && !read.get(dir,()=>projectEntry(repo,dir)?.isDirectory())) return;
      for (const e of read.list(dir)) {
        const file = join(dir,e.name);
        if (e.isSymbolicLink()) error(file,"知识目录不跟随符号链接");
        else if (e.isDirectory()) walk(file);
        else if (e.isFile()) paths.add(file);
        else error(file,"知识目录只收普通文件");
      }
    };
    walk(root);
    for (const [file,content] of edits) {
      if (!file.startsWith(root+sep)) continue;
      if (content === undefined) paths.delete(file); else paths.add(file);
    }
    const index = join(root,"index.md"), indexed = paths.has(index);
    for (const file of paths) {
      const path = relative(root,file), l1 = isCardPath(path), topic = repo !== null && isTopicPath(path);
      if (!l1 && !topic && file !== index) continue;
      const body = read.get(file,()=>edits.has(file) ? Buffer.from(edits.get(file)!) : bytes(boundary,file));
      if (!body || !isUtf8(body) || body.includes(0)) { error(file,"须为可读的 UTF-8 文本"); continue; }
      const text = body.toString("utf8"), limit = l1 ? cfg.cardMaxLines : file === index ? cfg.indexMaxLines : undefined;
      if (limit !== undefined && lineCount(text) > limit) error(file,`${lineCount(text)} 行，超过 ${limit} 行上限`);
      if (repo && topic) topics.push({file,repo,text});
      if (l1) {
        try {
          const card = parseKnowledgeCard(text,path), previous = ids.get(card.id);
          if (previous) error(file,`规则 ID ${card.id} 重复（${previous}）`);
          else { ids.set(card.id,file); cards.push({...card,file,repo}); }
        } catch(e) { error(file,(e as Error).message); }
        if (!indexed) error(file,"缺少 L0 index.md");
      }
      for (const link of markdownLinks(text,true)) {
        try {
          const target = localLink(link);
          // 本机原件的绝对链接沿用证据指针语义，不读取或发送所指文件。
          if (!target || isAbsolute(target.path)) continue;
          const dest = repoPath(boundary,resolve(dirname(file),target.path || file));
          const topicLink = !!repo && (topic || isTopicPath(relative(root,dest)));
          if (topicLink && (/[\\\0\r\n]/.test(target.path) || target.path.endsWith("/") ||
              target.path.replace(/^(?:\.{1,2}\/)+/,"").split("/").some(p=>[".","..",".git"].includes(p.toLowerCase()))))
            throw new Error("主题链接路径不合法");
          const replacement = edits.get(dest), present = edits.has(dest) ? replacement !== undefined :
            topicLink ? projectEntry(boundary,dest)?.isFile() : entry(boundary,dest);
          // 库内用计划最终路径；库外用原件的真实拼写，避免大小写不敏感的工作树放过失效链接。
          if (present && /\.md$/i.test(dest) && (inside(root,dest) ? !paths.has(dest) :
              !exactRepoSpelling(read,dest))) throw new Error("引用拼写与原件不符");
          if (!present || target.anchor && /\.md$/i.test(dest) && !hasAnchor(replacement ?? (dest === file ? text : bytes(boundary,dest)?.toString("utf8") || ""),target.anchor))
            error(file,"相对链接坏链："+link);
        } catch { error(file,"相对链接坏链或越界："+link); }
      }
    }
    for (const w of read.warnings) error(w.source.file,w.message);
    return {cards,indexed};
  }
  const ids = new Map<string,string>(), common = layer(null,ids).cards, cards = [...common];
  for (const repo of repos) {
    const root = join(repo,projectKnowledge), edits = new Map([...overlay].filter(([file])=>inside(repo,file)));
    const own = layer(repo,new Map(ids),edits), applicable = [...common,...own.cards];
    cards.push(...own.cards);
    const active = applicable.filter(c=>c.status===activeRule), types = new Set(active.flatMap(c=>c.cardTypes));
    // 通用卡也占各类别的阅读预算；Profile 的标签套组会同时生效。
    const profilePath = join(root,"profiles.json"), profileRead = new Reader(repo);
    const profiles = profileRead.doc(profilePath)?.profiles;
    const groups = new Map([...types].map(type=>[type,[type]]));
    const selectableTypes = new Set(["通用"]);
    if (profiles && typeof profiles === "object" && !Array.isArray(profiles)) for (const [name,p] of Object.entries(profiles)) {
      const tags = [name,...(Array.isArray(p?.knowledge) ? p.knowledge.filter((s:unknown)=>typeof s==="string").map((s:string)=>s.trim()) : [])];
      groups.set(name,tags);
      for (const tag of tags) selectableTypes.add(tag);
    }
    for (const card of own.cards) {
      if (!edits.has(card.file) || card.status===retiredRule || card.cardTypes.some(type=>selectableTypes.has(type))) continue;
      warnings.push({file:card.file,ruleId:card.id,code:"卡类未覆盖",message:`提案的 cardTypes 没有可读取的类别；本仓可用：${[...selectableTypes].join("、")}`});
    }
    for (const [name,tags] of groups) {
      const n = active.filter(c=>belongsTo(c,tags)).length;
      if (n > cfg.maxActiveRulesPerType) error(root,`类别「${name}」有 ${n} 张活跃规则，超过 ${cfg.maxActiveRulesPerType} 张上限`);
    }
    const anchored = applicable.filter(c=>c.status!==retiredRule && c.globs.length);
    if (anchored.length) {
      const listed = gitTry(repo,["--no-optional-locks","-c","core.fsmonitor=false","ls-files","--cached","--others","--exclude-standard","-z"],repoEnv(repo));
      if (listed.code) warnings.push({file:repo,message:"当前仓库文件清单不可读，不将缺失视为零匹配",code:"锚点未知"});
      else {
        const paths = new Set(listed.stdout.split("\0").filter(p=>p && !p.startsWith(".dev-loop-coord/")));
        for (const [file,body] of edits) { if (body === undefined) paths.delete(relative(repo,file)); else paths.add(relative(repo,file)); }
        const exists = (p:string) => {
          const file=join(repo,p);
          try { return edits.has(file) ? edits.get(file)!==undefined : !!entry(repo,file)?.isFile(); }
          catch { return false; }
        };
        for (const c of anchored) if (![...paths].some(p=>hitsPath(c,p) && exists(p)))
          warnings.push({file:c.file,message:`${c.id} 的 globs 在当前仓库匹配 0 文件`,ruleId:c.id,ruleHash:c.hash,code:"僵尸/锚点失效"});
      }
    }
    if (own.indexed) {
      const file = join(repo,"REVIEW.md");
      if (new Reader(repo).get(file,()=>entry(repo,file)?.isFile())) warnings.push({file,message:coexistence,code:"并存"});
    }
    const pin = (base?.repo===repo ? base.commit : undefined) ?? knowledgeBase(repo) ?? maybe(()=>commitOf(repo,"HEAD",repoEnv(repo)));
    const dirty = pin && uncommittedKnowledge(repo,pin);
    if (dirty) warnings.push(dirty);
  }
  return {report:{ok:errors.length===0,errors,warnings},cards,topics};
}
