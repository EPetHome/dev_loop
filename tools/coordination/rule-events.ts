import { basename, isAbsolute, join } from "node:path";
import type { KnowledgeConfig } from "../../src/infra/config.ts";
import { activeRule, belongsTo, byId, ruleIdPattern, type KnowledgeCard } from "../../src/core/knowledge-format.ts";
import { acceptedObjections, parseRuleReceipt } from "../../src/core/review-parse.ts";
import { array, canonical, firstCommittedLine, object, Reader, ref, str, strings, time, type Doc, type Notice, type Ref } from "./files.ts";
import { mentions } from "./issues.ts";
import { field, sections } from "./markdown.ts";

type Fact = {value:Doc;source:Ref};
type Review = {round:number;row:Fact;source:Ref;result:string;raw:string;hashes:Doc;accepted:Set<number>;receipt:ReturnType<typeof parseRuleReceipt>};
export type Book = {id:string;batch:string;at:string;types:string[];rows:Fact[];reviews:Review[];complete:boolean;knowledgeAware:boolean};
export type RuleEvent = {event:"injected"|"cited"|"overturned"|"penetrated";ruleId:string;ruleHash:string|null;
  project:string;executionId:string|null;source:Ref;at?:string;round?:number;item?:number;channel?:string;triggerPath?:string};
export type Bug = {file:string;at:string;text:string;incident:string};
const resultOf = (row:Doc) => str(object(row.check).result ?? row.result);
const reviewName = /^review-(?!input-|reformat-).+-r(\d+)(?:-a\d+)?\.md$/;
const version = (v:unknown) => typeof v==="string" && /^[a-f0-9]{64}$/.test(v) ? v : null;

export function readBooks(repo: string, tasks: string, warnings: Notice[]) {
  const catalogue = new Reader(tasks,warnings), books: Book[] = [];
  for (const e of catalogue.list(tasks)) {
    if (!e.isDirectory() || e.name.startsWith(".")) continue;
    const dir=join(tasks,e.name), file=join(dir,"ledger.jsonl"), read=new Reader(dir,warnings);
    const decode=(s:string)=>object(JSON.parse(s));
    const header=read.get(file,()=>firstCommittedLine(dir,file));
    if (!header) continue;
    const open=read.get(file,()=>decode(header)), task=object(open?.task), owner=str(task.repo);
    if (open?.type!=="开工" || !isAbsolute(owner) || !read.get(file,()=>canonical(owner)===repo)) continue;
    const lines=read.text(file)?.split("\n");
    if (!lines || lines[0]!==header) continue;
    lines.pop(); // 与核心一样，只接受 LF 已提交的行。
    if (task.executionId!==e.name) { read.warn(file,"执行编号与账本目录不同"); continue; }
    let complete=true, last=0;
    const rows=lines.flatMap((line,i):Fact[]=>{
      if (!line || line.endsWith("\0")) return [];
      const value=read.get(file,()=>decode(line)), n=Number(value?.n);
      if (!value || !Number.isSafeInteger(n) || n<=last) {complete=false;read.warn(file,"账本行不可采用",i+1);return [];}
      if (n!==last+1) complete=false;
      last=n;
      return [{value,source:ref(file,i+1)}];
    });
    const reviews=new Map<number,Review>();
    for (const row of rows) {
      const v=row.value, result=resultOf(v);
      if (v.type!=="评审" || v.kind || !["通过","必修"].includes(result)) continue;
      const evidence=strings(object(v.check).evidence).findLast(p=>reviewName.test(basename(p)));
      const persisted=object(v.value), round=Number(persisted.round ?? (evidence && reviewName.exec(basename(evidence))?.[1]));
      if (!Number.isSafeInteger(round) || round<1) continue;
      const path=evidence && read.get(file,()=>join(dir,basename(evidence))===evidence ? evidence : undefined);
      const original=path ? read.text(path) : undefined, hashes=object(persisted.ruleHashes);
      const stored=object(persisted.ruleReceipt), raw=original ?? "";
      const receipt:Review["receipt"]=Array.isArray(stored.citations) ? {
        raw:str(stored.raw),gap:str(stored.gap) || undefined,
        anomalies:array(stored.anomalies).filter((v): v is Review["receipt"]["anomalies"][number]=>v==="回执缺失" || v==="回执格式异常" || v==="未知规则ID"),
        citations:stored.citations.map(object).flatMap(c=>Number.isSafeInteger(c.item) && typeof c.ruleId==="string" ? [{item:Number(c.item),ruleId:c.ruleId}] : [])
      } : parseRuleReceipt(raw,Object.hasOwn(persisted,"ruleHashes") ? new Set(Object.keys(hashes)) : undefined);
      const accepted = Array.isArray(persisted.acceptedObjections) ? new Set(persisted.acceptedObjections.filter(Number.isSafeInteger) as number[]) : acceptedObjections(raw);
      reviews.set(round,{round,row,source:path && original!==undefined ? ref(path) : row.source,result,raw,hashes,receipt,accepted});
    }
    books.push({id:e.name,batch:strings(open.batch)[0] || e.name,at:str(open.at) || str(task.createdAt),
      types:[str(task.profile),...strings(object(task.profileDefinition).knowledge)].filter(Boolean),rows,reviews:[...reviews.values()].sort((a,b)=>a.round-b.round),
      complete:complete && rows.some(r=>r.value.type==="完成"),knowledgeAware:typeof task.commonKnowledgeHash==="string"});
  }
  return books.sort((a,b)=>(time(a.at) ?? 0)-(time(b.at) ?? 0) || byId(a.id,b.id));
}

export function readBugs(repo: string, issuesDir: string, warnings: Notice[], now: number) {
  const read=new Reader(repo,warnings);
  return read.list(issuesDir).flatMap((e):Bug[]=>{
    if (!e.isFile() || !/^【bug】.+\.md$/.test(e.name)) return [];
    const file=join(issuesDir,e.name), text=read.text(file);
    if (!text) return [];
    return [{file,at:new Date(now).toISOString(),text,incident:e.name.slice("【bug】".length,-3)}];
  });
}
export function ruleEvents(project: string, books: Book[], bugs: Bug[], knownRules: KnowledgeCard[]) {
  const events:RuleEvent[] = [];
  const ids = new Set(knownRules.map(c=>c.id));
  for (const book of books) {
    const common={project,executionId:book.id};
    const pushes=book.rows.flatMap(({value:r,source}):RuleEvent[]=>{
      const v=object(r.value), ruleId=str(v.ruleId), channel=str(r.channel);
      if (r.type!=="规则推送" || !ruleId || !["dev-hook","review-auto"].includes(channel)) return [];
      ids.add(ruleId);
      return [{...common,event:"injected",channel,ruleId,ruleHash:version(v.ruleHash),source,at:str(r.at),
        ...(Number.isSafeInteger(v.round) && {round:Number(v.round)}),...(typeof v.triggerPath==="string" && {triggerPath:v.triggerPath})}];
    });
    events.push(...pushes);
    for (const review of book.reviews.filter(r=>r.result==="必修")) {
      const {round}=review, next=book.reviews.find(r=>r.round===round+1 && Number(r.row.value.n)>Number(review.row.value.n));
      const retained=object(review.row.value.value).itemNumbers;
      for (const {item,ruleId} of review.receipt.citations) {
        if (Array.isArray(retained) && !retained.includes(item)) continue;
        ids.add(ruleId);
        const ruleHash=version(review.hashes[ruleId]) ?? pushes.findLast(p=>p.ruleId===ruleId && p.round===round && (p.source.line ?? 0) < (review.row.source.line ?? 0))?.ruleHash ?? null;
        const data={...common,ruleId,ruleHash,round,item};
        events.push({...data,event:"cited",source:review.source,at:str(review.row.value.at)});
        if (next?.accepted.has(item)) events.push({...data,event:"overturned",source:next.source,at:str(next.row.value.at)});
      }
    }
  }
  for (const bug of bugs) {
    const header=bug.text.split(/^##\s/m,1)[0], attribution=[...new Set([
      ...["本该拦住","规则归因","归因"].map(label=>field(header,label)),
      ...sections(bug.text).filter(s=>s.level===2 && ["规则归因","归因"].includes(s.title)).map(s=>s.body)
    ].filter(Boolean))].join("\n");
    const explicit=[...attribution.matchAll(/\[\[([^\[\]]+)\]\]/g)].map(m=>m[1]).filter(id=>ruleIdPattern.test(id));
    for (const ruleId of new Set([...explicit,...[...ids].filter(id=>mentions(attribution,id))])) {
      const introduced=field(header,"引入批次"), owners=books.filter(b=>mentions(introduced,b.id));
      events.push({project,executionId:owners.length===1 ? owners[0].id : null,ruleId,ruleHash:null,event:"penetrated",source:ref(bug.file),at:bug.at});
    }
  }
  return events;
}

export function ruleStats(cards: (KnowledgeCard & {file:string})[], books: Book[], events: RuleEvent[], cfg: KnowledgeConfig) {
  const batches = new Map<string,Book[]>();
  for (const book of books) batches.set(book.batch,[...(batches.get(book.batch) || []),book]);
  const groups = new Map<string,RuleEvent[]>();
  for (const event of events) groups.set(event.ruleId,[...(groups.get(event.ruleId) || []),event]);
  const rules = new Map(cards.map(card=>[card.id,card]));
  return [...new Set([...rules.keys(),...groups.keys()])].sort(byId).map(ruleId=>{
    const card=rules.get(ruleId), seen=groups.get(ruleId) || [], count=(event:RuleEvent["event"])=>seen.filter(v=>v.event===event).length;
    const injected=count("injected"), cited=count("cited"), overturned=count("overturned"), penetrated=count("penetrated");
    const overturnedRatio=cited ? overturned/cited : null;
    let consecutiveZeroHitBatches = 0;
    const hit = new Set(seen.filter(e=>e.event==="injected" || e.event==="cited").map(e=>e.executionId));
    if (card?.status===activeRule) for (const batch of [...batches.values()].reverse()) {
      const comparable=batch.filter(b=>belongsTo(card,b.types));
      if (!comparable.length) continue;
      // 没有适用快照或未完成的批不算零，也不跨过去拼「连续」。
      if (comparable.some(b=>!b.complete || b.reviews.at(-1)?.hashes[ruleId]!==card.hash || b.reviews.some(r=>r.receipt.anomalies.length) || hit.has(b.id))) break;
      consecutiveZeroHitBatches++;
    }
    return {ruleId,ruleHash:card?.hash ?? null,source:card?.file ? ref(card.file) : seen[0]?.source,
      injected,cited,overturned,penetrated,overturnedRatio,consecutiveZeroHitBatches,
      suspectedFalsePositive:overturned>=cfg.overturnedThreshold || overturnedRatio!==null && overturnedRatio>cfg.overturnedRatio,
      zeroHit:consecutiveZeroHitBatches>=cfg.zombieZeroHitBatches};
  });
}
