import { digest, errorText } from "../infra/files.ts";
import { InputError } from "./card.ts";
import type { Entry, Outcome } from "./store.ts";

type SourceFile = "任务单" | "验收";
export interface RecheckSelection {
  items: readonly number[];
  acceptance?: readonly string[];
  answers?: readonly number[];
  ranges?: readonly {file:SourceFile;from:number;to:number}[];
  objection?: boolean;
}
export interface RecheckSources {
  review: Entry;
  rows: readonly Entry[];
  // 由调用方按被复核评审的输入哈希读取，不从动作参数取文本。
  originals: ReadonlyMap<string,string>;
}
type Failure = {ok:false;error:string};
type Verdict = "成立" | "不成立";
export function rootReview(rows:readonly Entry[],r:Entry):Entry {
  for (;;) {
    const parent=rows.find(e=>e.n===r.value?.recheck?.of && e.n<r.n && e.type==="评审");
    if (!parent) return r;
    r=parent;
  }
}
const validNumbers = (numbers:readonly number[]) => numbers.length>0 && new Set(numbers).size===numbers.length
  && numbers.every(n=>Number.isSafeInteger(n) && n>=0);

function mustFix(review:Entry,numbers:readonly number[]) {
  const {check}=review;
  if (review.type!=="评审" || review.kind || !check || !["必修","通过"].includes(check.result)) throw new InputError("没有可复核的评审结论");
  if (!validNumbers(numbers)) throw new InputError("复核须选择不重复的必修原编号或编号 0");
  const {items=[],itemNumbers=[]}=review.value ?? {}, byNumber=new Map<number,string>();
  if (!Array.isArray(items) || !Array.isArray(itemNumbers) || items.length!==itemNumbers.length)
    throw new InputError("评审必修与原编号不对应");
  for (const [i,n] of itemNumbers.entries()) {
    if (!Number.isSafeInteger(n) || n<1 || byNumber.has(n) || typeof items[i]!=="string") throw new InputError("评审必修与原编号不对应");
    byNumber.set(n,items[i]);
  }
  for (const n of numbers) if (n===0 ? !review.blocker : !byNumber.has(n)) throw new InputError(`评审没有原编号 ${n} 的条目`);
  return {check,byNumber};
}

const block=(title:string,text:string)=>{
  let length=3;
  for (const m of text.matchAll(/`{3,}/g)) length=Math.max(length,m[0].length+1);
  const fence="`".repeat(length);
  return `### ${title}\n\n${fence}\n${text}${/[\r\n]$/.test(text) ? "" : "\n"}${fence}`;
};
export function buildRecheckInput({review,rows,originals}:RecheckSources,selection:RecheckSelection):string {
  const {check,byNumber}=mustFix(review,selection.items);
  const files=new Map<SourceFile,string[]>();
  const lines=(file:SourceFile)=>{
    const cached=files.get(file); if (cached) return cached;
    const hash=file==="任务单" ? check.promptHash : check.acceptanceHash, text=originals.get(hash);
    if (text===undefined || digest(text)!==hash) throw new InputError(`无法读取评审绑定的${file}原文`);
    const found=text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
    files.set(file,found); return found;
  };
  const parts=selection.items.map(n=>n===0 ? block("第 0 条（阻断疑问）",review.blocker!) : block(`必修第 ${n} 条`,byNumber.get(n)!));
  for (const id of selection.acceptance ?? []) {
    const line=lines("验收").find(s=>/^[ \t]*([\w-]+)(?=[ \t.．、:：)）\r\n]|$)/.exec(s)?.[1]===id);
    if (line===undefined) throw new InputError("验收原文没有选中的编号");
    parts.push(block(`验收 ${id}`,line));
  }
  for (const n of selection.answers ?? []) {
    const answer=rows.find(r=>r.n===n && r.type==="答复");
    if (!answer?.text) throw new InputError("没有选中的答复行");
    parts.push(block(`答复 #${n}`,answer.text));
  }
  for (const {file,from,to} of selection.ranges ?? []) {
    if (file!=="任务单" && file!=="验收" || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from<1 || to<from)
      throw new InputError("复核行段不合法");
    const source=lines(file);
    if (to>source.length) throw new InputError("复核行段越界");
    parts.push(block(`${file} 第 ${from}–${to} 行`,source.slice(from-1,to).join("")));
  }
  if (selection.objection) {
    const objection=rows.findLast(r=>r.n>review.n && r.type==="疑问") ?? rows.findLast(r=>r.type==="窗口" && r.status==="闲");
    if (!objection?.text) throw new InputError("没有可引用的开发异议原文");
    parts.push(block(`开发异议 #${objection.n}`,objection.text));
  }
  return parts.join("\n\n");
}

export function parseRecheckReply(reply:string,numbers:readonly number[]): Failure | {ok:true;verdicts:ReadonlyMap<number,Verdict>} {
  if (!validNumbers(numbers)) return {ok:false,error:"复核条目编号不合法"};
  const expected=new Set(numbers), verdicts=new Map<number,Verdict>();
  for (const line of reply.split(/\r\n|\r|\n/).map(s=>s.trim()).filter(Boolean)) {
    const m=/^第[ \t]*(0|[1-9]\d*)[ \t]*条[ \t]*[:：][ \t]*(成立|不成立)[ \t]*——[ \t]*\S.*$/.exec(line);
    if (!m) return {ok:false,error:"复核回复格式不符"};
    const n=Number(m[1]);
    if (!expected.has(n) || verdicts.has(n)) return {ok:false,error:"复核回复有未选中或重复的编号"};
    verdicts.set(n,m[2] as Verdict);
  }
  if (verdicts.size!==expected.size) return {ok:false,error:"复核回复缺少条目"};
  return {ok:true,verdicts};
}

export function recheckResult(review:Entry,numbers:readonly number[],reply:string): Failure | {ok:true;outcome:Outcome} {
  const parsed=parseRecheckReply(reply,numbers);
  if (parsed.ok===false) return parsed;
  try {
    const {check,byNumber}=mustFix(review,numbers);
    const removed=numbers.filter(n=>parsed.verdicts.get(n)==="不成立"), recheck={of:review.n,removed};
    if (removed.includes(0)) return {ok:true,outcome:{result:"待重评",value:{recheck,rereview:true}}};
    for (const n of removed) byNumber.delete(n);
    const items=[...byNumber.values()], itemNumbers=[...byNumber.keys()], result=items.length ? "必修" : "通过";
    return {ok:true,outcome:{result,check:{...check,result,detail:items.join("\n")},value:{items,itemNumbers,recheck},blocker:review.blocker}};
  } catch(e) { return {ok:false,error:errorText(e)}; }
}
