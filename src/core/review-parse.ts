const sections=(output:string)=>Object.fromEntries(
  [...output.matchAll(/^##[ \t]+([^\r\n]+)\r?$([\s\S]*?)(?=^##[ \t]|$(?![\s\S]))/gm)].map(m=>[m[1].trim(),m[2].trim()]));
const numbered=/^[ \t]*\d+[.、)）][ \t]*(?=\S)/gm;
const categoryLine=/^[ \t]*类别[ \t]*[:：]([^\r\n]*)/m;
const category=(item:string)=>categoryLine.exec(item)?.[1].trim();
const flatten=(item:string)=>item.split(/\r?\n/).map(line=>line.trim()).filter(Boolean).join(" ");

function readReview(output:string) {
  const parts=sections(output), titles=Object.keys(parts).filter(k=>/^结论\s*[:：]/.test(k)), body=parts.必修;
  if (titles.length!==1 || body===undefined) return;
  const verdict=titles[0].split(/[:：]/)[1].trim(), starts=[...body.matchAll(numbered)];
  const items=starts.map((m,i)=>body.slice(m.index,starts[i+1]?.index).trimEnd());
  if (!(verdict==="通过" && body==="无" || verdict==="需返修" && items.length)) return;
  const questions=parts.需求疑问 || "", blocker=questions.split(/\r?\n/).filter(line=>/^\s*(?:[-*]|\d+[.、])?\s*(?:\*\*)?阻断\s*[:：]/.test(line)).join("\n");
  return {items,blocker,questions,minor:parts.小问题 || ""};
}

function classify({items,...review}:NonNullable<ReturnType<typeof readReview>>,round:number,reformatted?:string) {
  const repaired=reformatted && readReview(reformatted)?.items;
  const text=(raw:string)=>raw.replace(numbered,"").replace(categoryLine,"").replace(/\s/g,"");
  // 重排只可补缺失的类别，不能改原条目、覆盖已有类别或删除必修。
  const same=repaired && repaired.length===items.length && repaired.every((item,i)=>text(item)===text(items[i]));
  const mustFix:string[]=[], minor=review.minor==="无" ? [] : [review.minor];
  for (const [i,item] of items.entries()) {
    const label=category(item) ?? (same ? category(repaired[i]) : undefined);
    if (round>1 && !/^[①②③]$/.test(label ?? "")) minor.push(item);
    else mustFix.push(flatten(item.replace(numbered,"")));
  }
  return {...review,mustFix,minor:minor.filter(Boolean).join("\n\n")};
}

export function originalReview(output:string,round=1,reformatted?:string) {
  const parsed=readReview(output);
  return parsed && classify(parsed,round,reformatted);
}
export function parseReview(output:string,round=1): {ok:true; review:NonNullable<ReturnType<typeof originalReview>>} | {ok:false;error:string} {
  const parsed=readReview(output);
  if (!parsed) return {ok:false,error:"结论与「## 必修」缺失、不完整或不一致"};
  if (round>1 && parsed.items.some(s=>category(s)===undefined)) return {ok:false,error:"第 2 轮起每条必修须另起一行写 类别：①、类别：② 或 类别：③"};
  if (parsed.items.some(s=>! /[^\s:：]+:\d+(?:-\d+)?/.test(s) || !/触发\s*[:：]/.test(s))) return {ok:false,error:"每条必修须有 文件:行 和 触发：条件"};
  return {ok:true,review:classify(parsed,round)};
}
