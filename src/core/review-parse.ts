import { proseLines } from "../infra/markdown.ts";
import { ruleIdPattern } from "./knowledge-format.ts";
import { parseHints, splitHintSection } from "./hints.ts";

const sections=(output:string)=>Object.fromEntries(
  [...output.matchAll(/^##[ \t]+([^\r\n]+)\r?$([\s\S]*?)(?=^##[ \t]|$(?![\s\S]))/gm)].map(m=>[m[1].trim(),m[2].trim()]));
const numbered=/^[ \t]*\d+[.、)）][ \t]*(?=\S)/gm;
const categoryLine=/^[ \t]*类别[ \t]*[:：]([^\r\n]*)/m;
const category=(item:string)=>categoryLine.exec(item)?.[1].trim();
const flatten=(item:string)=>item.split(/\r?\n/).map(line=>line.trim()).filter(Boolean).join(" ");

function splitReceipt(output: string) {
  // 回执是附加尾区，任何坏内容（甚至重复「必修」标题）都不交给判定器。
  const lines = output.split("\n"), i = proseLines(output).findIndex(s=>/^ {0,3}#{1,6}[ \t]*规则回执(?:[ \t]*[:：#]+)?[ \t]*$/.test(s));
  return i < 0 ? {body:output,raw:""} : {body:lines.slice(0,i).join("\n"),raw:lines.slice(i).join("\n")};
}
interface RuleReceipt {
  raw:string; citations:{item:number;ruleId:string}[]; gap?:string;
  anomalies:("回执缺失" | "回执格式异常" | "未知规则ID")[];
}
export function parseRuleReceipt(output: string, knownIds?: ReadonlySet<string>): RuleReceipt {
  const {body,raw} = splitReceipt(output), anomalies: RuleReceipt["anomalies"] = [], citations: RuleReceipt["citations"] = [];
  if (!raw) return {raw,citations,anomalies:["回执缺失"]};
  const lines = raw.split(/\r?\n/).slice(1).filter(s=>s.trim());
  const hit = /^-\s+命中规则\s*[:：]\s*(.+?)\s*$/.exec(lines[0] || "")?.[1];
  const gap = /^-\s+规则缺口\s*[:：]\s*(.+?)\s*$/.exec(lines[1] || "")?.[1];
  const malformed = ():RuleReceipt => ({raw,citations:[],anomalies:["回执格式异常"]});
  if (!/^##[ \t]+规则回执[ \t]*\r?\n/.test(raw) || lines.length !== 2 || !hit?.trim() || !gap?.trim()) return malformed();
  const numbers = new Set([...(sections(splitHintSection(body).body).必修 || "").matchAll(numbered)].map(m=>Number.parseInt(m[0].trim(),10)));
  const seen = new Set<string>();
  if (hit !== "无") for (const part of hit.split(/[；;]/)) {
    const match = /^必修第\s*(\d+)\s*条\s*←\s*(?:\[\[([^\[\]]+)\]\]|无)$/.exec(part.trim());
    if (!match || !numbers.has(Number(match[1])) || match[2] && !ruleIdPattern.test(match[2])) return malformed();
    const [,n,id] = match;
    if (!id) continue;
    const key = `${Number(n)}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (knownIds && !knownIds.has(id)) { if (!anomalies.length) anomalies.push("未知规则ID"); }
    else citations.push({item:Number(n),ruleId:id});
  }
  return {raw,citations,gap:gap === "无" ? undefined : gap,anomalies};
}
function priorFixStatus(output: string) {
  const body = sections(proseLines(splitReceipt(output).body).join("\n")).上轮必修复查 || "";
  const unfixed = new Set<number>(), accepted = new Set<number>();
  for (const [,n,status] of body.matchAll(/^[ \t]*(?:[-*][ \t]+)?第\s*(\d+)\s*条\s*[:：]\s*(未修|接受异议)(?=[ \t]*$|[ \t]*[—–：:。])/gm))
    (status==="未修" ? unfixed : accepted).add(Number(n));
  return {unfixed,accepted};
}
export const acceptedObjections = (output:string) => priorFixStatus(output).accepted;

function readReview(output:string) {
  const {body:report,hintBody}=splitHintSection(splitReceipt(output).body);
  const parts=sections(report), titles=Object.keys(parts).filter(k=>/^结论\s*[:：]/.test(k)), body=parts.必修;
  if (titles.length!==1 || body===undefined) return;
  const verdict=titles[0].split(/[:：]/)[1].trim(), starts=[...body.matchAll(numbered)];
  const items=starts.map((m,i)=>body.slice(m.index,starts[i+1]?.index).trimEnd());
  if (!(verdict==="通过" && body==="无" || verdict==="需返修" && items.length)) return;
  const questions=parts.需求疑问 || "", blocker=questions.split(/\r?\n/).filter(line=>/^\s*(?:[-*]|\d+[.、])?\s*(?:\*\*)?阻断\s*[:：]/.test(line)).join("\n");
  return {items,blocker,questions,minor:parts.小问题 || "",hintBody};
}

function classify({items,hintBody,...review}:NonNullable<ReturnType<typeof readReview>>,round:number,reformatted?:string,trialCards?:ReadonlyMap<string,string>) {
  const repaired=reformatted && readReview(reformatted)?.items;
  const text=(raw:string)=>raw.replace(numbered,"").replace(categoryLine,"").replace(/\s/g,"");
  // 重排只可补缺失的类别，不能改原条目、覆盖已有类别或删除必修。
  const same=repaired && repaired.length===items.length && repaired.every((item,i)=>text(item)===text(items[i]));
  const mustFix:string[]=[], itemNumbers:number[]=[], minor=review.minor==="无" ? [] : [review.minor];
  for (const [i,item] of items.entries()) {
    const label=category(item) ?? (same ? category(repaired[i]) : undefined);
    if (round>1 && !/^[①②③]$/.test(label ?? "")) minor.push(item);
    else { mustFix.push(flatten(item.replace(numbered,""))); itemNumbers.push(Number.parseInt(item.trimStart(),10)); }
  }
  const reminders=parseHints(hintBody,round,trialCards);
  return {...review,mustFix,itemNumbers,hints:reminders.hints,minor:[...minor,reminders.minor].filter(Boolean).join("\n\n")};
}

const ruleObservations = (output:string,knownIds?:ReadonlySet<string>) => {
  const {unfixed,accepted}=priorFixStatus(output);
  return {ruleReceipt:parseRuleReceipt(output,knownIds),acceptedObjections:[...accepted],unfixed:[...unfixed]};
};
export function originalReview(output:string,round=1,reformatted?:string,knownIds?:ReadonlySet<string>,trialCards?:ReadonlyMap<string,string>) {
  const parsed=readReview(output);
  return parsed && {...classify(parsed,round,reformatted,trialCards),...ruleObservations(output,knownIds)};
}
export function parseReview(output:string,round=1,knownIds?:ReadonlySet<string>,trialCards?:ReadonlyMap<string,string>): {ok:true; review:NonNullable<ReturnType<typeof originalReview>>} | {ok:false;error:string} {
  const parsed=readReview(output);
  if (!parsed) return {ok:false,error:"结论与「## 必修」缺失、不完整或不一致"};
  if (round>1 && parsed.items.some(s=>category(s)===undefined)) return {ok:false,error:"第 2 轮起每条必修须另起一行写 类别：①、类别：② 或 类别：③"};
  if (parsed.items.some(s=>! /[^\s:：]+:\d+(?:-\d+)?/.test(s) || !/触发\s*[:：]/.test(s))) return {ok:false,error:"每条必修须有 文件:行 和 触发：条件"};
  return {ok:true,review:{...classify(parsed,round,undefined,trialCards),...ruleObservations(output,knownIds)}};
}
