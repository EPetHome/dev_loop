import { basename, dirname, join, relative } from "node:path";
import { activeRule } from "../../src/core/knowledge-format.ts";
import { originalReview } from "../../src/core/review-parse.ts";
import { day, days, object, ref, str, strings, time, type Doc, type Ref } from "./files.ts";
import { taskRef, type Project } from "./history.ts";
import type { Issue } from "./issues.ts";
import type { GateCard } from "./knowledge-gate.ts";
import type { Book } from "./rule-events.ts";
import type { Collected } from "./signals.ts";

const noRecord = "无记录";
type Measured = number | typeof noRecord;
type Rounds = { reviewRounds: Measured; firstRoundMustFix: Measured; retestCount: Measured; retestDurationMs: Measured;
  outcome: "已合入" | "已停止" | "已放弃" | "进行中" | typeof noRecord };
export type RoundExecution = { id: string; repo: string; card: string; batch?: string; started?: number; profile?: string;
  source: Ref; rounds: Rounds; followUpAt?: number };
const unknownRounds: Rounds = {reviewRounds:noRecord,firstRoundMustFix:noRecord,retestCount:noRecord,retestDurationMs:noRecord,outcome:noRecord};
const result = (r: Doc) => str(object(r.check).result ?? r.result);

function firstMustFix(book: Book): Measured {
  const first = book.reviews.find(r=>r.round===1);
  if (!first) return noRecord;
  // 同轮复核或重评不增加轮数；首轮条数保留最初正式结论，而不是复核后剩下的条数。
  const original = book.rows.find(({value:r})=>{
    if (r.type!=="评审" || r.kind || !["通过","必修"].includes(result(r))) return false;
    const v = object(r.value);
    if (Object.hasOwn(v,"recheck")) return false;
    const evidenceRound = strings(object(r.check).evidence).map(p=>/^review-(?!input-|reformat-).+-r(\d+)(?:-a\d+)?\.md$/.exec(basename(p))?.[1]).find(Boolean);
    return Number(v.round ?? evidenceRound)===1;
  }) ?? first.row;
  if (result(original.value)==="通过") return 0;
  const {items,itemNumbers} = object(original.value.value);
  if (Array.isArray(items) && items.length && items.every(i=>typeof i==="string")) return items.length;
  if (Array.isArray(itemNumbers) && itemNumbers.length && itemNumbers.every(n=>Number.isSafeInteger(n) && n>0)) return new Set(itemNumbers).size;
  const fromText = original===first.row && originalReview(first.raw)?.mustFix.length;
  return fromText || noRecord;
}

function retests(rows: Doc[]): Pick<Rounds,"retestCount"|"retestDurationMs"> {
  const starts = new Map<number,number|undefined>(), ended = new Set<number>();
  let retestCount = 0, total = 0, timed = 0;
  for (const r of rows) {
    if (r.type==="开始" && r.step==="复测") starts.set(Number(r.n),time(r.at));
    if (r.type!=="复测" || !result(r)) continue;
    const start = typeof r.ref==="number" ? r.ref : undefined;
    if (start!==undefined) {
      if (ended.has(start)) continue;
      ended.add(start);
    }
    retestCount++;
    const begin = start===undefined ? undefined : starts.get(start), end = time(r.at);
    if (begin===undefined || end===undefined || end<begin) continue;
    total += end-begin;
    timed++;
  }
  // 有一次结论无法配对时，不把其余几次的耗时小计当成总耗时。
  return {retestCount:retestCount || noRecord,retestDurationMs:retestCount && timed===retestCount ? total : noRecord};
}

function ownStop({rows}: Book) {
  const i = rows.findLastIndex(({value:r})=>r.type==="停");
  const stop = rows[i]?.value;
  if (stop?.result==="已放弃" || stop?.result==="已停止" && !rows.slice(i+1).some(({value:r})=>r.type==="续跑" || r.resumeStop===stop.n)) return stop;
}

type Stop = {outcome: "已停止" | "已放弃"; at?: number};
function stopLookup(books: Book[]) {
  const index = new Map(books.map(book=>[book.id,{stop:ownStop(book),deps:strings(book.rows[0]?.value.deps)}]));
  // 同核心：先取本执行未解除的停止，再按开工依赖顺序查上游。只查本项目已读账本，不按 deps 拼路径。
  return (id: string): Stop | undefined => {
    const pending = [id], visited = new Set<string>();
    while (pending.length) {
      const current = pending.pop()!;
      if (visited.has(current)) continue;
      visited.add(current);
      const book = index.get(current);
      if (!book) continue;
      if (book.stop) return {outcome:current===id && book.stop.result==="已放弃" ? "已放弃" : "已停止",at:time(book.stop.at)};
      for (let i=book.deps.length-1;i>=0;i--) pending.push(book.deps[i]);
    }
  };
}

function fromBook(book: Book, stop?: Stop): Pick<RoundExecution,"rounds"|"followUpAt"> {
  const rows = book.rows.map(r=>r.value);
  if (!rows.length) return {rounds:unknownRounds};
  const merged = rows.some(r=>r.type==="合入" && !r.kind && (r.result==="成功" || /^(已合入(?:（未验证）)?|已在 dev)$/.test(result(r))));
  const outcome = stop?.outcome ?? (merged ? "已合入" : "进行中");
  const reviewRounds = book.reviews.length || noRecord;
  const reviewAt = book.reviews.length>=3 ? time(book.reviews.at(-1)?.row.value.at) : undefined;
  const followUpAt = Math.max(reviewAt ?? -Infinity,stop?.at ?? -Infinity);
  return {rounds:{reviewRounds,firstRoundMustFix:firstMustFix(book),...retests(rows),outcome},followUpAt};
}

export function roundExecutions(project: Project, books: Book[]) {
  // 旧执行的登记只补项目、开工时间和卡类。不能用旧状态或检查投影冒充账本事实。
  const indexed = new Map<string,RoundExecution>(project.runs.map(r=>[r.id,{id:r.id,repo:r.repo,card:r.card,started:r.started,
    profile:str(r.task.profile).trim() || undefined,source:taskRef(r),rounds:unknownRounds}]));
  const stopOf = stopLookup(books);
  for (const book of books) {
    const task = object(book.rows[0]?.value.task), name = str(task.card), file = join(project.tasks,book.id,"ledger.jsonl");
    const registration = indexed.get(book.id), legacy = registration?.repo===book.repo ? registration : undefined;
    const card = name && project.read.get(file,()=>project.path(name));
    indexed.set(book.id,{id:book.id,repo:book.repo,card:card || legacy?.card || "",batch:book.batch,started:time(book.at) ?? time(task.createdAt) ?? legacy?.started,
      profile:str(task.profile).trim() || undefined,source:ref(file),...fromBook(book,stopOf(book.id))});
  }
  return [...indexed.values()].sort((a,b)=>(a.started ?? -Infinity)-(b.started ?? -Infinity) || a.id.localeCompare(b.id));
}

export function previousRounds(project: Project, executions: RoundExecution[], history: Collected[], card: string, now: number) {
  const eligible = executions.filter(e=>(e.card || e.batch) && (!card || e.card!==card) && e.started!==undefined && e.started<=now);
  const latest = eligible.at(-1);
  if (!latest) return null;
  const byId = new Map(history.map(h=>[h.run.id,h]));
  const batchPath = basename(latest.card)==="开发卡.json" ? dirname(latest.card) : latest.card;
  // 账本上的同次投递可有不同卡文件；原有同卡重投与旧批次仍按卡路径复盘。
  return {batch:batchPath ? relative(project.root,batchPath) : latest.batch!,card:latest.card ? relative(project.root,latest.card) : null,
    executions:eligible.filter(e=>latest.card && e.card===latest.card || latest.batch && e.batch===latest.batch).map(e=>{
      const h = byId.get(e.id);
      return {execution:e.id,state:h?.run.status.state ?? null,signals:h?.signals ?? [],gaps:h?.gaps ?? [],
        ...(project.multiRepo && {repo:e.repo}),source:e.source,profile:e.profile,rounds:e.rounds};
    })};
}

export function issueFollowUps(executions: RoundExecution[], list: Issue[], now: number) {
  const documents = list.map(i=>({file:i.file,body:i.text.replace(/^\s*#[ \t]+[^\r\n]*/,"")})); // 单名/一级标题不是正文证据。
  const recent = (at: number | undefined) => at!==undefined && at>=now-days(30) && at<=now;
  return executions.flatMap(({id,repo,rounds,started,followUpAt,source})=>{
    const {reviewRounds,outcome} = rounds;
    if (!(typeof reviewRounds==="number" && reviewRounds>=3 || outcome==="已停止" || outcome==="已放弃") ||
        !(recent(started) || recent(followUpAt)) || (started ?? -Infinity)>now) return [];
    // 执行编号用 ASCII 字母、数字、下划线与连字符；允许贴着中文或 Markdown 标点，但不认另一编号的前缀。
    const token = new RegExp(`(?<![\\w-])${id.replace(/[.*+?^${}()|[\]\\]/g,"\\$&")}(?![\\w-])`);
    const issue = documents.find(d=>token.test(d.body));
    return [{id,repo,reviewRounds,outcome,source,issue:issue ? ref(issue.file) : null,
      ...(!issue && {reminder:"评审 ≥3 轮或停掉、还没建单"})}];
  });
}

export function profileRounds(executions: RoundExecution[], multiRepo: boolean) {
  const groups = new Map<string,RoundExecution[]>();
  for (const e of executions) if (e.profile) {
    const key = JSON.stringify([e.repo,e.profile]), group = groups.get(key);
    if (group) group.push(e); else groups.set(key,[e]);
  }
  const mean = (group: RoundExecution[], key: "reviewRounds" | "firstRoundMustFix")=>{
    const known = group.map(e=>e.rounds[key]).filter((n): n is number=>typeof n==="number");
    return known.length ? known.reduce((a,b)=>a+b,0)/known.length : noRecord;
  };
  return [...groups.values()].map(group=>({profile:group[0].profile!,...(multiRepo && {repo:group[0].repo}),count:group.length,
    averageReviewRounds:mean(group,"reviewRounds"),averageFirstRoundMustFix:mean(group,"firstRoundMustFix")}));
}

export function newActiveRules(cards: GateCard[], month: string) {
  return cards.filter(c=>{
    const at = time(c.updatedAt), date = at===undefined ? c.updatedAt : day(at);
    return c.status===activeRule && date.slice(0,7)===month;
  }).map(c=>({id:c.id,repo:c.repo,updatedAt:c.updatedAt,source:ref(c.file)}));
}
