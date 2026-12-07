import { appendFileSync, readFileSync } from "node:fs";
import { leadCommand } from "../src/cli/lead-command.ts";

// 仍由真实替身子进程逐个调用同一个 CLI 动作入口，只复用一次 Node 初始化。
const [requests,replies]=process.argv.slice(2);
for (const line of readFileSync(requests,"utf8").trimEnd().split("\n")) {
  const [action,raw]=line.split("\t",2);
  let result:unknown;
  try {result=leadCommand(["组长",action,"--json",raw]);}
  catch(e:any) {result={error:{category:e.category,raw:e.message,result:e.result}};}
  appendFileSync(replies,JSON.stringify(result)+"\n");
}
