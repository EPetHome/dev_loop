import { basename, isAbsolute, join } from "node:path";
import type { KnowledgeConfig } from "../../src/infra/config.ts";
import { activeRule, belongsTo, byId, ruleIdPattern, type KnowledgeCard } from "../../src/core/knowledge-format.ts";
import { acceptedObjections, parseRuleReceipt } from "../../src/core/review-parse.ts";
import { array, canonical, firstCommittedLine, object, Reader, ref, str, strings, time, type Doc, type Notice, type Ref } from "./files.ts";
import { mentions } from "./issues.ts";
import type { GateCard } from "./knowledge-gate.ts";
import { field, sections } from "./markdown.ts";

type Fact = {value:Doc;source:Ref};
// row/source 始终指向完整评审的证据，result/citations 反映其经复核后仍成立的结论。
type Review = {round:number;row:Fact;source:Ref;result:string;raw:string;hashes:Doc;accepted:Set<number>;receipt:ReturnType<typeof parseRuleReceipt>};
export type Book = {id:string;repo:string;batch:string;at:string;types:string[];rows:Fact[];reviews:Review[];complete:boolean;knowledgeAware:boolean};
export type RuleEvent = {event:"injected"|"cited"|"overturned"|"penetrated";ruleId:string;ruleHash:string|null;
  project:string;repo:string|null;executionId:string|null;source:Ref;at?:string;round?:number;item?:number;channel?:string;triggerPath?:string};
export type Bug = {file:string;at:string;text:string;incident:string};
const resultOf = (row:Doc) => str(object(row.check).result ?? row.result);
const reviewName = /^review-(?!input-|reformat-).+-r(\d+)(?:-a\d+)?\.md$/;
export const bugName = /^【bug】.+\.md$/;
const version = (v:unknown) => typeof v==="string" && /^[a-f0-9]{64}$/.test(v) ? v : null;

export function readBooks(repos: readonly string[], tasks: string, warnings: Notice[]) {
  const catalogue = new Reader(tasks,warnings), books: Book[] = [];
  for (const e of catalogue.list(tasks)) {
    if (!e.isDirectory() || e.name.startsWith(".")) continue;
    const dir=join(tasks,e.name), file=join(dir,"ledger.jsonl"), read=new Reader(dir,warnings);
    const decode=(s:string)=>{
      try { return object(JSON.parse(s)); }
      catch (e) { read.warn(file,String(e)); }
    };
    const header=read.get(file,()=>firstCommittedLine(dir,file));
    if (!header) continue;
    const open=decode(header), task=object(open?.task), owner=str(task.repo);
    if (open?.type!=="开工" || !isAbsolute(owner)) continue;
    const repo=read.get(file,()=>canonical(owner));
    if (!repo || !repos.includes(repo)) continue;
    const lines=read.text(file)?.split("\n");
    if (!lines || lines[0]!==header) continue;
    lines.pop(); // 与核心一样，只接受 LF 已提交的行。
    if (task.executionId!==e.name) { read.warn(file,"执行编号与账本目录不同"); continue; }
    let complete=true, last=0;
    const rows=lines.flatMap((line,i):Fact[]=>{
      if (!line || line.endsWith("\0")) return [];
      const value=decode(line), n=Number(value?.n);
      if (!value || !Number.isSafeInteger(n) || n<=last) {complete=false;read.warn(file,"账本行不可采用",i+1);return [];}
      if (n!==last+1) complete=false;
      last=n;
      return [{value,source:ref(file,i+1)}];
    });
    const reviews=new Map<number,Review>(), bySequence=new Map<number,Review>();
    const remember=(n:number,review:Review)=>{
      bySequence.set(n,review);
      reviews.set(review.round,review);
    };
    for (const row of rows) {
      const v=row.value, result=resultOf(v);
      if (v.type!=="评审" || v.kind || !["通过","必修"].includes(result)) continue;
      const persisted=object(v.value), n=Number(v.n);
      if (Object.hasOwn(persisted,"recheck")) {
        // 轮号只用于选择本轮最后结论；复核按账本序号追溯，不借用同轮其他评审。
        const of=object(persisted.recheck).of, parent=typeof of==="number" ? bySequence.get(of) : undefined;
        const retained=persisted.itemNumbers;
        if (!parent || v.sha!==parent.row.value.sha || v.key!==parent.row.value.key ||
            (persisted.round!==undefined && Number(persisted.round)!==parent.round) || !Array.isArray(retained)) {
          read.warn(file,"复核没有可采用的原评审或剩余编号",row.source.line);
          continue;
        }
        const {receipt}=parent, citations=receipt.citations.filter(c=>retained.includes(c.item));
        // 不把完整原文（含已撤项）当作复核后的必修正文分析。
        remember(n,{...parent,result,raw:"",receipt:{...receipt,citations}});
        continue;
      }
      const evidence=strings(object(v.check).evidence).findLast(p=>reviewName.test(basename(p)));
      const round=Number(persisted.round ?? (evidence && reviewName.exec(basename(evidence))?.[1]));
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
      remember(n,{round,row,source:path && original!==undefined ? ref(path) : row.source,result,raw,hashes,receipt,accepted});
    }
    books.push({id:e.name,repo,batch:strings(open.batch)[0] || e.name,at:str(open.at) || str(task.createdAt),
      types:[str(task.profile),...strings(object(task.profileDefinition).knowledge)].filter(Boolean),rows,reviews:[...reviews.values()].sort((a,b)=>a.round-b.round),
      complete:complete && rows.some(r=>r.value.type==="完成"),knowledgeAware:typeof task.commonKnowledgeHash==="string"});
  }
  return books.sort((a,b)=>(time(a.at) ?? 0)-(time(b.at) ?? 0) || byId(a.id,b.id));
}

export function readBugs(repo: string, issuesDir: string, warnings: Notice[], now: number) {
  const read=new Reader(repo,warnings);
  return read.list(issuesDir).flatMap((e):Bug[]=>{
    if (!e.isFile() || !bugName.test(e.name)) return [];
    const file=join(issuesDir,e.name), text=read.text(file);
    if (!text) return [];
    return [{file,at:new Date(now).toISOString(),text,incident:e.name.slice("【bug】".length,-3)}];
  });
}
export function ruleEvents(project: string, books: Book[], bugs: Bug[], knownRules: KnowledgeCard[]) {
  const events:RuleEvent[] = [];
  const ids = new Set(knownRules.map(c=>c.id));
  for (const book of books) {
    const common={project,repo:book.repo,executionId:book.id};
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
      const originalItems=object(review.row.value.value).itemNumbers;
      for (const {item,ruleId} of review.receipt.citations) {
        if (Array.isArray(originalItems) && !originalItems.includes(item)) continue;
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
      const introduced=field(header,"引入批次"), owners=books.filter(b=>mentions(introduced,b.id)), owner=owners.length===1 ? owners[0] : undefined;
      events.push({project,repo:owner?.repo ?? null,executionId:owner?.id ?? null,ruleId,ruleHash:null,event:"penetrated",source:ref(bug.file),at:bug.at});
    }
  }
  return events;
}

function ineffectiveCount(events: RuleEvent[], books: ReadonlyMap<string,Book>) {
  const firstPush = new Map<string,number>(), matched = new Set<string>();
  for (const {event,channel,executionId,source} of events) if (event==="injected" && channel==="dev-hook" && executionId && source.line!==undefined)
    firstPush.set(executionId,Math.min(firstPush.get(executionId) ?? Infinity,source.line));
  // 评审引用的 source 可能在 Markdown 中；前后顺序以同一账本的行号为准。
  for (const e of events) if (e.event==="cited" && e.executionId) {
    const book=books.get(e.executionId), line=book?.reviews.find(r=>r.round===e.round)?.row.source.line;
    if (book && line!==undefined && (firstPush.get(book.id) ?? Infinity)<line) matched.add(book.batch);
  }
  return matched.size;
}
const emptyHintCounts=()=>({hinted:0,adopted:0,skipped:0});
function countHints(books:Book[]) {
  type Counts=ReturnType<typeof emptyHintCounts>;
  const byRule=new Map<string,Map<string,Counts>>();
  for (const book of books) {
    // 不按轮次合并：同轮完整重评有自己的提醒，回复只认发回所引用的原评审。
    const open=new Map<string,{ruleId:string;round:unknown;counts:Counts}>();
    for (const {value:r} of book.rows) {
      const v=object(r.value);
      if (r.type!=="评审" || r.kind || !["通过","必修"].includes(resultOf(r)) || Object.hasOwn(v,"recheck")) continue;
      for (const raw of array(v.hints)) {
        const h=object(raw), ruleId=str(h.ruleId), key=`${r.n}:${h.number}`;
        if (!ruleId || !Number.isSafeInteger(h.number) || open.has(key)) continue;
        const repos=byRule.get(ruleId) ?? new Map<string,Counts>(), counts=repos.get(book.repo) ?? emptyHintCounts();
        byRule.set(ruleId,repos);
        repos.set(book.repo,counts);
        counts.hinted++;
        open.set(key,{ruleId,round:h.round,counts});
      }
      for (const raw of array(v.hintReplies)) {
        const h=object(raw), key=`${h.review}:${h.number}`, target=open.get(key);
        if (!target || h.ruleId!==target.ruleId || h.round!==target.round || h.verified!==true) continue;
        if (h.action==="采纳") target.counts.adopted++;
        else if (h.action==="跳过") target.counts.skipped++;
        else continue;
        open.delete(key);
      }
    }
  }
  return byRule;
}
export function ruleStats(cards: GateCard[], books: Book[], events: RuleEvent[], cfg: KnowledgeConfig, multiRepo: boolean) {
  const hints=countHints(books);
  const byExecution = new Map(books.map(book=>[book.id,book])), batchesByRepo = new Map<string|null,Map<string,Book[]>>();
  for (const book of books) for (const repo of [null,book.repo]) {
    const batches = batchesByRepo.get(repo) || new Map<string,Book[]>();
    batches.set(book.batch,[...(batches.get(book.batch) || []),book]);
    batchesByRepo.set(repo,batches);
  }
  const groups = new Map<string,RuleEvent[]>(), rules = new Map<string,GateCard[]>();
  for (const event of events) groups.set(event.ruleId,[...(groups.get(event.ruleId) || []),event]);
  for (const card of cards) rules.set(card.id,[...(rules.get(card.id) || []),card]);
  const stat = (ruleId: string, card: GateCard | undefined, unique: boolean) => {
    const repo = card?.repo ?? null, hintCounts=emptyHintCounts();
    for (const [from,counts] of hints.get(ruleId) ?? []) if (!repo || repo===from) {
      hintCounts.hinted+=counts.hinted;
      hintCounts.adopted+=counts.adopted;
      hintCounts.skipped+=counts.skipped;
    }
    // 归属不明的漏网单只有 ID 唯一时才计入项目卡；执行事件绝不跨仓。
    const seen=(groups.get(ruleId) || []).filter(e=>!repo || e.repo===repo || e.repo===null && unique);
    const count=(event:RuleEvent["event"])=>seen.filter(v=>v.event===event).length;
    const injected=count("injected"), cited=count("cited"), overturned=count("overturned"), penetrated=count("penetrated");
    const overturnedRatio=cited ? overturned/cited : null;
    let consecutiveZeroHitBatches = 0;
    const hit = new Set(seen.filter(e=>e.event==="injected" || e.event==="cited").map(e=>e.executionId));
    if (card?.status===activeRule) for (const batch of [...(batchesByRepo.get(repo)?.values() ?? [])].reverse()) {
      const comparable=batch.filter(b=>belongsTo(card,b.types));
      if (!comparable.length) continue;
      // 没有适用快照或未完成的批不算零，也不跨过去拼「连续」。
      if (comparable.some(b=>!b.complete || b.reviews.at(-1)?.hashes[ruleId]!==card.hash || b.reviews.some(r=>r.receipt.anomalies.length) || hit.has(b.id))) break;
      consecutiveZeroHitBatches++;
    }
    const ineffectiveBatches = card?.status===activeRule ? ineffectiveCount(seen,byExecution) : 0;
    return {ruleId,ruleHash:card?.hash ?? null,source:card ? ref(card.file) : seen[0]?.source,...(multiRepo && {repo}),
      injected,cited,overturned,penetrated,...hintCounts,overturnedRatio,consecutiveZeroHitBatches,ineffectiveBatches,
      suspectedIneffective:ineffectiveBatches>=cfg.overturnedThreshold,
      suspectedFalsePositive:overturned>=cfg.overturnedThreshold || overturnedRatio!==null && overturnedRatio>cfg.overturnedRatio,
      zeroHit:consecutiveZeroHitBatches>=cfg.zombieZeroHitBatches};
  };
  return [...new Set([...rules.keys(),...groups.keys(),...hints.keys()])].sort(byId).flatMap(ruleId=>{
    const known=rules.get(ruleId);
    return known ? known.map(card=>stat(ruleId,card,known.length===1)) : [stat(ruleId,undefined,false)];
  });
}
