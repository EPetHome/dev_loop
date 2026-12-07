import { basename, join, resolve } from "node:path";
import { atomicWrite, iso } from "../../src/infra/files.ts";
import type { KnowledgeConfig } from "../../src/infra/config.ts";
import { activeRule } from "../../src/core/knowledge-format.ts";
import { hash, days, Reader, ref, str, time, entry, mkdir, object, publish, type Notice, type Ref } from "./files.ts";
import { knowledgeGate, type KnowledgePin } from "./knowledge-gate.ts";
import { field, plain, sections } from "./markdown.ts";
import { bugName, readBooks, readBugs, ruleEvents, ruleStats } from "./rule-events.ts";
import { gapsLock, lastDistillation, pendingPlans, statePath } from "./write-plan.ts";

export type Gap = {id:string; at:string; text:string; kind:string; status:string; source:Ref};
export const gapsPath = (repo: string) => join(statePath(repo),"gaps.md");
const pending = "待处理", done = "已处理", missedBug = "漏网问题";
const header = "# 待沉淀线索\n\n| 时间 | 线索 | 类别 | 状态 | 原件 | ID |\n|---|---|---|---|---|---|\n";
const esc = (s:string) => s.replaceAll("&","&amp;").replaceAll("|","&#124;").replaceAll("<","&lt;").replaceAll(">","&gt;");
const unesc = (s:string) => s.replace(/&(?:amp|#124|lt|gt);/g,m=>({"&amp;":"&","&#124;":"|","&lt;":"<","&gt;":">"})[m]!);
const sentence = (s:string) => s.trim().split(/\r?\n/,1)[0].replace(/[\p{Cc}]/gu," ").trim().slice(0,180);
const when = (s: string) => time(s) ?? time(s+"T00:00:00Z");
const sourceText = (source:Ref) => source.file+(source.line ? `#L${source.line}` : "");
const key = (kind:string, ident:unknown) => hash(JSON.stringify([kind,ident]));
function gap(kind:string, ident:unknown, at:string, text:string, source:Ref): Gap {
  return {id:key(kind,ident),at,kind,status:pending,text:sentence(text),source};
}
function tableLine(g:Gap) { return `| ${[g.at,g.text,g.kind,g.status,sourceText(g.source),g.id].map(esc).join(" | ")} |`; }
export function readGapText(raw:string, file:string) {
  const lines = raw.split("\n"), data = new Map<string,{line:number;gap:Gap}>();
  let adoptedAt:number|undefined;
  for (const [line,s] of lines.entries()) {
    const trimmed=s.trim();
    adoptedAt ??= time(/^<!-- dev-loop-coord:adopted-at (\S+) -->$/.exec(trimmed)?.[1]);
    if (!trimmed.startsWith("|")) continue;
    const cells=trimmed.replace(/^\||\|$/g,"").split(/(?<!\\)\|/).map(v=>unesc(v.trim().replace(/\\\|/g,"|")));
    const [at,text,kind,status,path,id]=cells;
    if (at==="时间" || /^:?-+:?$/.test(at)) continue;
    if (cells.length<5 || cells.length>6 || when(at)===undefined || !text || !kind || !path || ![pending,done,"忽略"].includes(status) || id && !/^[a-f0-9]{64}$/.test(id))
      throw new Error(`线索表格式不合法：${file}:${line+1}`);
    const m = /^(.*?)(?:#L(\d+))?$/.exec(path)!, source=ref(m[1],m[2] ? Number(m[2]) : undefined);
    const g={id:id || key(kind,[path,text]),at,text,kind,status,source};
    if (data.has(g.id)) throw new Error(`线索 ID 重复：${file}:${line+1}`);
    data.set(g.id,{line,gap:g});
  }
  return {raw,lines,data,adoptedAt};
}
export function readGaps(repo:string) {
  const file=gapsPath(repo), read=new Reader(repo), raw=read.text(file);
  if (read.warnings.length) throw new Error(read.warnings[0].message);
  return readGapText(raw || "",file);
}
export function renderGaps(store:ReturnType<typeof readGaps>, additions:Gap[], adoptedAt:number, handled = new Set<string>()) {
  let text=store.raw;
  if (handled.size) {
    const lines=[...store.lines];
    for (const [id,{line,gap:g}] of store.data) if (handled.has(id)) lines[line]=tableLine({...g,status:done});
    text=lines.join("\n");
  }
  if (additions.length) {
    text = text || header;
    text += (text.endsWith("\n") ? "" : "\n") + additions.map(g=>tableLine(handled.has(g.id) ? {...g,status:done} : g)).join("\n") + "\n";
  }
  return store.adoptedAt===undefined && text ? `<!-- dev-loop-coord:adopted-at ${iso(adoptedAt)} -->\n\n${text}` : text;
}
export function observeRules(root:string,repos:readonly string[],tasks:string,issuesDir:string,cfg:KnowledgeConfig,now:number,base?:KnowledgePin) {
  const warnings:Notice[] = [];
  const gate=knowledgeGate(repos,cfg,undefined,base), books=readBooks(repos,tasks,warnings), bugs=readBugs(root,issuesDir,warnings,now);
  const events=ruleEvents(root,books,bugs,gate.cards), stats=ruleStats(gate.cards,books,events,cfg,repos[0]!==root);
  return {gate,books,bugs,events,stats,warnings};
}
export function knowledgeSignals(repo:string,repos:readonly string[],tasks:string,issuesDir:string,cfg:KnowledgeConfig,now:number,base?:KnowledgePin) {
  const {gate,books,bugs,events,stats,warnings}=observeRules(repo,repos,tasks,issuesDir,cfg,now,base), findings=new Map<string,Gap>();
  const add=(kind:string,id:unknown,at:string,text:string,source:Ref)=>{
    const value=gap(kind,id,(time(at) ?? Infinity)<=now ? at : iso(now),text,source);
    if (value.text && !findings.has(value.id)) findings.set(value.id,value);
  };
  const store=readGaps(repo);
  for (const book of books) {
    const seenMust=new Map<string,number>(), mustRounds=new Set<number>();
    for (const r of book.reviews) {
      const at=str(r.row.value.at);
      if (r.receipt.gap) add("评审缺口",[book.id,r.round],at,r.receipt.gap,r.source);
      if (r.result!=="必修") continue;
      const must=sections(r.raw).find(s=>s.level===2 && s.title==="必修")?.body || "";
      const locations=must.split(/^[ \t]*\d+[.、)）]/m).flatMap(item=>{
        const path=/(?:^|\s)位置\s*[:：]\s*`?([^\n`]+?):\d+/.exec(item)?.[1].trim();
        const trigger=/^[ \t]*触发\s*[:：]\s*([^\r\n]+)/m.exec(item)?.[1].trim();
        return path && trigger ? [JSON.stringify([path,trigger])] : [];
      });
      const types=new Set([...r.receipt.citations.map(c=>c.ruleId),...locations]);
      if (mustRounds.has(r.round-1) && /^[ \t]*类别\s*[:：]\s*①\s*$/m.test(must) || [...types].some(k=>(seenMust.get(k) ?? r.round)<r.round))
        add("反复返修",[book.id,"评审"],at,`多轮评审仍有同类必修（第 ${r.round} 轮）`,r.source);
      mustRounds.add(r.round);
      for (const type of types) seenMust.set(type,r.round);
    }
    const failed=book.rows.filter(r=>r.value.type==="复测" && !["重试","环境"].includes(str(r.value.kind)) && object(r.value.check).result==="失败");
    if (failed.length>=2) add("反复返修",[book.id,"复测"],str(failed[1].value.at),"同批复测至少两次失败",failed[1].source);
  }
  // 关闭状态只收窄漏网线索，规则统计仍使用原样的问题单。
  const bugClosures=new Map<string,boolean>();
  for (const bug of bugs) {
    const header=bug.text.split(/^##\s/m,1)[0];
    const closed=/^(?:已解决|重复|不做)/.test(plain(field(header,"状态")));
    bugClosures.set(bug.file,closed);
    if (!closed) add(missedBug,bug.incident,bug.at,bug.incident,ref(bug.file));
  }
  const probeKey=(file:string,ruleHash:string|undefined,type:string)=>repos[0]===repo ? [ruleHash,type] : [file,ruleHash,type];
  for (const w of gate.report.warnings) if (w.code==="僵尸/锚点失效") add("规则探针",probeKey(w.file,w.ruleHash,w.code),iso(now),`${w.code}：${w.message}`,ref(w.file));
  for (const card of gate.cards.filter(c=>c.status===activeRule)) {
    const stat=stats.find(s=>s.ruleId===card.id && s.source?.file===card.file)!;
    const sources=events.filter(e=>e.ruleId===card.id && (!card.repo || e.repo===card.repo));
    const note=(type:string,text:string,source:Ref=ref(card.file))=>add("规则探针",probeKey(card.file,card.hash,type),iso(now),`${type}：${card.id}，${text}`,source);
    if (stat.suspectedFalsePositive) note("疑似误报",`接受异议 ${stat.overturned}/${stat.cited}`,sources.find(e=>e.event==="overturned")?.source);
    if (stat.suspectedIneffective) note("失效/表述不清",`${stat.ineffectiveBatches} 批开发已推送但评审仍引用`);
    if (stat.zeroHit) note("僵尸/连续零命中",`连续 ${stat.consecutiveZeroHitBatches} 批同类卡零命中`);
    if (stat.penetrated) note("穿透",`明确归因的漏网问题 ${stat.penetrated} 张`,(sources.find(e=>e.event==="penetrated") ??
      events.find(e=>e.ruleId===card.id && e.event==="penetrated" && e.repo===null))?.source);
  }
  const newGaps=[...findings.values()].filter(g=>!store.data.has(g.id));
  const queued=[...store.data.values()].map(x=>x.gap).concat(newGaps).filter(g=>g.status===pending);
  // 线索的发生时间不代表接入过 K1。只有接入标记或有知识快照的开工可作证。
  const adoptedAt=Math.min(now,store.adoptedAt ?? books.reduce((first,b)=>b.knowledgeAware ? Math.min(first,time(b.at) ?? now) : first,now));
  const observeOnly = now-adoptedAt<days(cfg.observeOnlyDays);
  return {store,newGaps,queued,events,stats,gate,books,warnings,adoptedAt,observeOnly,bugClosures};
}
export type KnowledgeSignals = ReturnType<typeof knowledgeSignals>;
export function distillStatus(repo:string, s:KnowledgeSignals, cfg:KnowledgeConfig, now:number, command:string) {
  const last=lastDistillation(repo,now), since = last ?? Math.min(now,...s.queued.map(g=>when(g.at) ?? now));
  const daysSinceLastDistill=Math.max(0,Math.floor((now-since)/days(1))), pendingGaps=s.queued.length;
  const reason=pendingGaps>=cfg.distillMinGaps ? `待处理 ${pendingGaps} 条，达到 ${cfg.distillMinGaps} 条` :
    pendingGaps && daysSinceLastDistill>=cfg.distillMaxDays ? `有 ${pendingGaps} 条待处理，已间隔 ${daysSinceLastDistill} 天` : "";
  return {pendingGaps,daysSinceLastDistill,lastDistilledAt:last === undefined ? null : iso(last),distillReady:!!reason,
    ...(reason && {distillReason:reason,distillCommand:command}),observeOnly:s.observeOnly};
}
function bugSettlements(repo:string,issues:string,s:KnowledgeSignals) {
  const handled=new Set<string>(), history=join(issues,"【history】"), read=new Reader(repo,s.warnings);
  let archived: Set<string> | undefined;
  const moved=(file:string,name:string)=>{
    archived ??= new Set(read.list(history).filter(e=>e.isFile()).map(e=>e.name));
    // 缺失不等于关闭；活动单仍存在时不认同名存档。
    return archived.has(name) && read.get(file,()=>!entry(repo,file));
  };
  for (const [id,{gap:g}] of s.store.data) {
    if (g.kind!==missedBug || g.status===done) continue;
    const source=resolve(repo,g.source.file), name=basename(source), file=join(issues,name);
    if (!bugName.test(name) || source!==file && source!==join(history,name)) continue;
    if (s.bugClosures.get(file) ?? moved(file,name)) handled.add(id);
  }
  return handled;
}
export function collectGaps(repo:string,repos:readonly string[],tasks:string,issues:string,cfg:KnowledgeConfig,now:number) {
  return gapsLock(repo,()=>{
    const s=knowledgeSignals(repo,repos,tasks,issues,cfg,now), file=gapsPath(repo), handled=bugSettlements(repo,issues,s);
    // 结算已有线索时即使没有新线索也要写入。老表首次仍补记接入时间；没有线索的普通卡不建表。
    if (handled.size || s.newGaps.length || s.store.adoptedAt===undefined && s.store.data.size) {
      const ids=new Reader(repo).list(join(statePath(repo),"plans")).filter(e=>e.isDirectory() && /^[a-f0-9]{64}$/.test(e.name)).map(e=>e.name);
      if (pendingPlans(repo,ids).length) throw new Error("有中断的协调计划，请先恢复，再收集线索");
      const existed=entry(repo,file), text=renderGaps(s.store,s.newGaps,s.adoptedAt,handled);
      mkdir(repo,statePath(repo));
      if (!existed) publish(repo,file,text);
      else {
        if (readGaps(repo).raw!==s.store.raw) throw new Error("线索表在收集期间已变化，请重试");
        atomicWrite(file,text);
      }
    }
    return {file,appended:s.newGaps.length,newGaps:s.newGaps,observeOnly:s.observeOnly,warnings:s.warnings,ruleStats:s.stats};
  });
}
