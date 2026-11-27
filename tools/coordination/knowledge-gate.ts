import { isUtf8 } from "node:buffer";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { commitOf, gitTry, historyEnv } from "../../src/infra/git.ts";
import { maybe } from "../../src/infra/files.ts";
import { localLink, markdownLinks, proseLines } from "../../src/infra/markdown.ts";
import type { KnowledgeConfig } from "../../src/infra/config.ts";
import { commonKnowledge, projectKnowledge, uncommittedKnowledge } from "../../src/core/knowledge.ts";
import { activeRule, belongsTo, coexistence, hitsPath, isCardPath, parseKnowledgeCard, retiredRule } from "../../src/core/knowledge-format.ts";
import { bytes, entry, Reader, repoPath } from "./files.ts";

export type Overlay = ReadonlyMap<string,string | undefined>;
const repoEnv = (repo: string) => ({...historyEnv(),GIT_CEILING_DIRECTORIES:dirname(repo)});
export function knowledgeBase(repo: string, base = "dev") {
  const r = maybe(()=>gitTry(repo,["show-ref","--verify","--hash","--","refs/heads/"+base],repoEnv(repo)));
  if (r?.code === 0) return r.stdout.trim();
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
export function knowledgeGate(repo: string, cfg: KnowledgeConfig, overlay: Overlay = new Map(), baseCommit?: string) {
  type Diagnostic = {file:string; message:string; code?:string; ruleId?:string; ruleHash?:string};
  const errors:Diagnostic[] = [], warnings:Diagnostic[] = [];
  const error = (file:string, message:string) => errors.push({file,message});
  const roots = [commonKnowledge,join(repo,projectKnowledge)];
  const cards: (ReturnType<typeof parseKnowledgeCard> & {file:string})[] = [];
  const ids = new Map<string,string>();
  let hasProjectIndex = false;
  for (const [i,root] of roots.entries()) {
    const boundary = i ? repo : dirname(commonKnowledge), edits = i ? overlay : new Map<string,string|undefined>(), read = new Reader(boundary);
    const paths = new Set<string>();
    const walk = (dir:string) => {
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
    if (i) hasProjectIndex = indexed;
    for (const file of paths) {
      const path = relative(root,file), l1 = isCardPath(path);
      if (!l1 && file !== index) continue;
      const body = read.get(file,()=>edits.has(file) ? Buffer.from(edits.get(file)!) : bytes(boundary,file));
      if (!body || !isUtf8(body) || body.includes(0)) { error(file,"须为可读的 UTF-8 文本"); continue; }
      const text = body.toString("utf8"), count = lineCount(text), limit = l1 ? cfg.cardMaxLines : cfg.indexMaxLines;
      if (count > limit) error(file,`${count} 行，超过 ${limit} 行上限`);
      if (l1) {
        try {
          const card = parseKnowledgeCard(text,path), previous = ids.get(card.id);
          if (previous) error(file,`规则 ID ${card.id} 重复（${previous}）`);
          else { ids.set(card.id,file); cards.push({...card,file}); }
        } catch(e) { error(file,(e as Error).message); }
        if (!indexed) error(file,"缺少 L0 index.md");
      }
      for (const link of markdownLinks(text,true)) {
        try {
          const target = localLink(link);
          if (!target || isAbsolute(target.path)) continue;
          const dest = repoPath(boundary,resolve(dirname(file),target.path || file));
          const replacement = edits.get(dest), present = edits.has(dest) ? replacement !== undefined : entry(boundary,dest);
          if (!present || target.anchor && /\.md$/i.test(dest) && !hasAnchor(replacement ?? (dest === file ? text : bytes(boundary,dest)?.toString("utf8") || ""),target.anchor))
            error(file,"相对链接坏链："+link);
        } catch { error(file,"相对链接坏链或越界："+link); }
      }
    }
    for (const w of read.warnings) error(w.source.file,w.message);
  }
  const active = cards.filter(c=>c.status===activeRule), types = new Set(active.flatMap(c=>c.cardTypes));
  // 通用卡也占各类别的阅读预算；Profile 的标签套组会同时生效。
  const profilePath = join(repo,projectKnowledge,"profiles.json"), profileRead = new Reader(repo);
  const profiles = profileRead.doc(profilePath)?.profiles;
  const groups = new Map([...types].map(type=>[type,[type]]));
  if (profiles && typeof profiles === "object" && !Array.isArray(profiles)) for (const [name,p] of Object.entries(profiles))
    groups.set(name,[name,...(Array.isArray(p?.knowledge) ? p.knowledge.filter((s:unknown)=>typeof s==="string") : [])]);
  for (const [name,tags] of groups) {
    const n = active.filter(c=>belongsTo(c,tags)).length;
    if (n > cfg.maxActiveRulesPerType) error(roots[1],`类别「${name}」有 ${n} 张活跃规则，超过 ${cfg.maxActiveRulesPerType} 张上限`);
  }
  const anchored = cards.filter(c=>c.status!==retiredRule && c.globs.length);
  if (anchored.length) {
    const listed = gitTry(repo,["--no-optional-locks","ls-files","--cached","--others","--exclude-standard","-z"],repoEnv(repo));
    if (listed.code) warnings.push({file:repo,message:"当前仓库文件清单不可读，不将缺失视为零匹配",code:"锚点未知"});
    else {
      const paths = new Set(listed.stdout.split("\0").filter(p=>p && !p.startsWith(".dev-loop-coord/")));
      for (const [file,body] of overlay) { if (body === undefined) paths.delete(relative(repo,file)); else paths.add(relative(repo,file)); }
      const exists = (p:string) => {
        const file=join(repo,p);
        try { return overlay.has(file) ? overlay.get(file)!==undefined : !!entry(repo,file)?.isFile(); }
        catch { return false; }
      };
      for (const c of anchored) if (![...paths].some(p=>hitsPath(c,p) && exists(p)))
        warnings.push({file:c.file,message:`${c.id} 的 globs 在当前仓库匹配 0 文件`,ruleId:c.id,ruleHash:c.hash,code:"僵尸/锚点失效"});
    }
  }
  if (hasProjectIndex) {
    const file = join(repo,"REVIEW.md");
    if (new Reader(repo).get(file,()=>entry(repo,file)?.isFile())) warnings.push({file,message:coexistence,code:"并存"});
  }
  const pin = baseCommit ?? knowledgeBase(repo) ?? maybe(()=>commitOf(repo,"HEAD",repoEnv(repo)));
  const dirty = pin && uncommittedKnowledge(repo,pin);
  if (dirty) warnings.push(dirty);
  return {report:{ok:errors.length===0,errors,warnings},cards};
}
