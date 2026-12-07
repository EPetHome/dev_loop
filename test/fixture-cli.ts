// 只供自检的顺序准备/检查：用原 CLI 分派，省去这些步骤之间的 Node 启动。
import { pathToFileURL } from "node:url";

const [mode, target] = process.argv.slice(2);
const {main}=mode==="serve" && target ? await import(pathToFileURL(target).href) : await import("../src/cli/main.ts");
if (mode === "serve") {
  process.on("message",async ({args,dir,env}:any)=>{
    try {
      process.chdir(dir);
      const requested=new Map<string,string|null>(env);
      for (const k of Object.keys(process.env)) if (requested.get(k)==null) delete process.env[k];
      for (const [k,v] of requested) if (v!=null) process.env[k]=v;
      process.send!({value:await main(args)});
    } catch(e:any) {
      process.send!({error:{category:e.category || "工具内部错误",raw:e.message,result:e.result}});
    }
  });
} else if (mode === "prepare") {
  const opened = await main(["启动", target]) as {executionId:string;taskDir:string};
  await main(["准备", opened.executionId]);
  console.log(JSON.stringify(opened));
} else if (mode === "settle" || mode === "deliver-and-settle") {
  const delivery = mode === "deliver-and-settle" ? await main(["交付"]) : undefined;
  await main(["复测", target]);
  await main(["评审", target]);
  if (delivery) console.log(JSON.stringify(delivery));
} else {
  throw new Error("未知自检入口：" + mode);
}
