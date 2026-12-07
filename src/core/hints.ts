import { readFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { safeRelative } from "../infra/config.ts";
import { maybe } from "../infra/files.ts";
import { proseLines } from "../infra/markdown.ts";
import { inputsByHash } from "./input-store.ts";
import { rootReview } from "./recheck.ts";
import type { Check, Entry, Ledger } from "./store.ts";

export type Hint = {round:number; number:number; ruleId:string; raw:string};
type HintReply = Omit<Hint,"raw"> & {
  review:number; action?:"采纳"|"跳过"; reasonType?:"不适用"|"不归本卡管"|"已经防住"; verified:boolean;
};
type TrialCards = ReadonlyMap<string,string>;
export function splitHintSection(output:string) {
  const prose=proseLines(output), start=prose.findIndex(line=>/^##[ \t]+经验提醒[ \t]*$/.test(line));
  if (start<0) return {body:output,hintBody:""};
  const lines=output.split("\n"), next=prose.findIndex((line,i)=>i>start && /^##[ \t]/.test(line));
  const end=next<0 ? lines.length : next;
  // 可选区中的坏格式（如代码块里的假标题）不能进入原有结论或回执判定。
  return {body:[...lines.slice(0,start),...lines.slice(end)].join("\n"),hintBody:lines.slice(start+1,end).join("\n")};
}
export function parseHints(body:string,round:number,cards?:TrialCards) {
  const hints:Hint[]=[], minor:string[]=[], seen=new Set<number>();
  const prose=proseLines(body);
  if (body.trim()!=="无") for (const [i,raw] of body.split(/\r?\n/).entries()) {
    if (!raw.trim()) continue;
    const m=/^([1-9]\d*)\. 位置：(\S(?:.*?\S)?):[1-9]\d* —— \S.* ← \[\[([^\[\]]+)\]\]$/.exec(prose[i]===raw ? raw.trim() : "");
    const number=Number(m?.[1]);
    if (!m || !Number.isSafeInteger(number) || seen.has(number) || !safeRelative(m[2]) || /^[\\/]|^[a-z]:/i.test(m[2]) || !cards?.has(m[3])) {
      minor.push(raw);
    } else {
      seen.add(number);
      hints.push({round,number,ruleId:m[3],raw});
    }
  }
  return {hints,minor:minor.join("\n")};
}

const hintsOf=(row?:Entry):Hint[]=>row?.value?.hints ?? [];
function offeredHints(rows:Entry[],ref?:number) {
  const source=rows.find(r=>r.n===ref && r.type==="评审");
  if (!source) return [];
  const original=rootReview(rows,source), replies:HintReply[]=original.value?.hintReplies ?? [];
  // 原文和回复都按评审账本序号关联；轮次只限制可再附一次的年龄。
  return [...hintsOf(original).map(hint=>({hint,review:original.n,carried:false})), ...replies.flatMap(reply=>{
    if (reply.verified || reply.round+1!==original.value.round) return [];
    const hint=hintsOf(rows.find(r=>r.n===reply.review)).find(h=>h.number===reply.number && h.ruleId===reply.ruleId);
    return hint ? [{hint,review:reply.review,carried:true}] : [];
  })];
}
const label=({round,number}:Omit<Hint,"raw"|"ruleId">)=>`第 ${round} 轮提醒第 ${number} 条：`;
const content=({raw}:Hint)=>raw.trim().replace(/^\d+\. /,"");
const returnTitle="经验提醒（不挡交付）";
export function returnHintText(rows:Entry[],ref?:number) {
  const offered=offeredHints(rows,ref);
  if (!offered.length) return "";
  const fresh:string[]=[], carried:string[]=[];
  for (const row of offered) (row.carried ? carried : fresh).push(label(row.hint)+content(row.hint));
  return [returnTitle,...fresh,...(carried.length ? ["上轮仍开着",...carried] : [])].join("\n");
}
export const withoutReturnHints=(todo?:string)=>todo?.split(`\n\n${returnTitle}\n`,1)[0];

function sectionLines(text:string,match:(title:string,level:number)=>boolean) {
  const raw=text.split(/\r?\n/);
  let depth=0;
  return proseLines(text).flatMap((line,i)=>{
    const heading=/^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
    if (!heading) return depth && line.trim() ? [raw[i]] : [];
    const level=heading[1].length;
    if (level<=depth) depth=0;
    if (!depth && match(heading[2],level)) depth=level;
    return [];
  });
}
function passedTests(test:Check,commit?:string) {
  const out=new Set<string>();
  if (test.result!=="通过" || test.commit!==commit) return out;
  const raw=maybe(()=>readFileSync(test.evidence[0],"utf8")) ?? "";
  for (const text of raw.split(/\r\n|\n|\r/)) {
    const line=stripVTControlCharacters(text);
    if (/#\s*(?:SKIP|TODO)\b/i.test(line)) continue;
    const name=/^[ \t]*ok \d+ - (.+)$/.exec(line)?.[1] ??
      /^[ \t]*✔ (.+) \(\d+(?:\.\d+)?[ \t]*(?:ns|[µμu]s|ms|s|m|h)\)[ \t]*$/.exec(line)?.[1];
    if (name) out.add(name);
  }
  return out;
}
function skipVerifier(l:Ledger,cards:TrialCards,test:Check) {
  const frozen=l.task.inputHashes?.promptHash;
  let boundaries:string[]|undefined, passed:Set<string>|undefined;
  return (type:string,reason:string,ruleId:string)=>{
    if (type==="已经防住") return (passed ??= passedTests(test,l.delivery?.commit)).has(reason);
    const quote=/^「(.+)」$/.exec(reason)?.[1];
    if (!quote) return false;
    if (type==="不适用") return quote.includes("豁免") && sectionLines(cards.get(ruleId) ?? "",
      (title,level)=>level===2 && title==="正确做法与豁免边界").some(line=>line.replace(/^- /,"")===quote);
    boundaries ??= sectionLines(frozen ? maybe(()=>inputsByHash(l.dir,frozen)) ?? "" : "",title=>title.includes("边界"))
      .map(line=>line.replace(/^[ \t]*(?:[-*+][ \t]+|\d+(?:[.)][ \t]+|[、．）][ \t]*))/,""));
    return boundaries.includes(quote);
  };
}
const replyStatus=(reply:HintReply)=>{
  if (!reply.verified) return "仍开着";
  return reply.action==="采纳" ? "采纳" : "跳过·核对通过";
};
export function reviewHintReplies(l:Ledger,{round,previous,cards,test}: {round:number;previous?:Entry;cards:TrialCards;test:Check}) {
  const offered=offeredHints(l.rows,previous?.ref).filter(({hint,carried})=>hint.round+(carried ? 2 : 1)===round);
  const note=previous && (l.last("提交")?.n ?? 0)>previous.n ? l.delivery?.note : undefined;
  const lines=note?.split(/\r?\n/) ?? [], verifySkip=skipVerifier(l,cards,test);
  const hintReplies=offered.map(({hint:{raw,...id},review}):HintReply=>{
    const prefix=label(id), answer=lines.find(line=>line.startsWith(prefix))?.slice(prefix.length);
    if (answer==="采纳") return {...id,review,action:"采纳",verified:true};
    const m=/^跳过 —— (不适用|不归本卡管|已经防住)：(.+)$/.exec(answer ?? "");
    if (!m) return {...id,review,verified:false};
    const reasonType=m[1] as HintReply["reasonType"];
    return {...id,review,action:"跳过",reasonType,verified:verifySkip(m[1],m[2],id.ruleId)};
  });
  const summary=hintReplies.map((r,i)=>label(r)+replyStatus(r)+" —— "+content(offered[i].hint));
  const material=round>1 ? ["## 上轮经验提醒处理（程序核对）","已由程序跟踪，不要重提。",summary.join("\n") || "无"] : [];
  return {hintReplies,material};
}

export const developerReplyInstructions=[
  "对必修有异议：在交付说明里写 `第 N 条：异议 —— 依据`，依据写提示词或验收原文、代码位置；其余条目照修，照常交付。下一轮评审会在「上轮必修复查」里判接受异议还是未修。所有必修都有异议、没有可改的：用 `loop 提问` 逐条写出异议和依据，申请复核，由组长按现有规则处理。",
  "经验提醒不挡交付。每条都在交付说明里写一行回复：采纳就改，并写 `第 R 轮提醒第 N 条：采纳`；不采纳，写 `第 R 轮提醒第 N 条：跳过 —— ` 加下面三种理由之一：`不适用：「卡片豁免原文」`、`不归本卡管：「提示词边界原文」`、`已经防住：测试名`。程序会核对；没写或核对没过，这条只记为仍开着，不影响交付。"
];
