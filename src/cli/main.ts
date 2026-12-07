import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { APP_ROOT, entrypoint, wake } from "../infra/paths.ts";
import { errorText, readText } from "../infra/files.ts";
import { allTasks, locate, locked, taskOf, hasLedger, legacyStatus, LoopError, type Step } from "../core/store.ts";
import { InputError } from "../core/card.ts";

const help=()=>readText(join(APP_ROOT,"README.md")).split(/^## 命令\s*$/m)[1].split(/^## /m)[0].trim();
const tools:Record<string,Step>={准备:"准备",开窗口:"开窗口",复测:"复测",评审:"评审",合入:"合入",部署:"部署",推送:"推送",释放:"释放",陪跑:"陪跑",退回:"退回"};
function options(args:string[]) {
  const command=args.shift() || "帮助", files:string[]=[], images:string[]=[], edges:string[]=[], values:Record<string,string>={}, flags=new Set<string>();
  const specs:Record<string,string[]>={
    "--话":["启动","开工","答复","续跑","加轮","停止","放弃","合入","提问"],"--text-file":["答复","续跑","交付"],"--说明":["交付"],
    "--派单编号":["启动","开工"],"--指令编号":["启动","开工"],"--if-start":["启动"],"--if-stop":["答复","续跑"],
    "--commit":Object.keys(tools),"--task":[command]
  };
  while (args.length) {
    const a=args.shift()!;
    if (["--json","--brief","--all"].includes(a) || command==="合入" && ["--接受未验证","--推送"].includes(a)) {flags.add(a);continue;}
    if (a==="--截图" && command==="交付") {
      while (args[0] && !args[0].startsWith("--")) images.push(resolve(args.shift()!));
      if(!images.length)throw new InputError(a+" 缺值");
      continue;
    }
    if (a==="--依赖" && ["启动","开工"].includes(command)) {
      if(!args[0] || args[0].startsWith("--"))throw new InputError(a+" 缺值");
      edges.push(args.shift()!);
      continue;
    }
    if (specs[a]?.includes(command)) {
      const v=args.shift(); if(v===undefined || v.startsWith("--"))throw new InputError(a+" 缺值");
      if ((a==="--if-start" || a==="--if-stop") && Object.hasOwn(values,a)) throw new InputError(a+" 不能重复");
      values[a]=v;
    } else if (a.startsWith("-")) throw new InputError("未知选项："+a); else files.push(a);
  }
  const text=values["--text-file"]===undefined ? undefined : readText(resolve(values["--text-file"]));
  return {command,files,images,edges,values,flags,words:values["--话"] ?? text,
    note:values["--说明"] ?? text ?? "",target:files[0],all:flags.has("--all")};
}
function matching(target?:string) {
  if (!target) {const dir=locate(process.cwd());return dir ? [dir] : [];}
  const full=existsSync(target) ? realpathSync(target) : resolve(target);
  return allTasks().filter(d=>{const t=taskOf(d);return t.executionId===target || d===full || t.card===full;});
}
async function select(target?:string,task?:string,newOnly=true) {
  const dirs=matching(target).filter(d=>(!task || taskOf(d).name===task) && (!newOnly || hasLedger(d) && taskOf(d).config?.lead))
    .sort((a,b)=>taskOf(b).createdAt.localeCompare(taskOf(a).createdAt));
  if (dirs.length===1) return dirs[0]; // 唯一候选无需再算一次证据来选活动卡。
  const {publicStatus}=await import("../core/view.ts");
  const active=dirs.filter(d=>["working","input_required","failed"].includes(publicStatus(d).state));
  if (active.length>1) throw new InputError("此卡有多个活动执行，请明确指定执行编号");
  const dir=active[0] || dirs[0]; if (!dir) throw new InputError("没有可推进的新版执行；旧执行只读查询"); return dir;
}
export async function main(args=process.argv.slice(2)):Promise<unknown> {
  if ([undefined,"帮助","help","--help","-h"].includes(args[0])) return help();
  const role=process.env.LOOP_ROLE;
  if (args[0]==="组长" && (!role || role==="组长")) return (await import("./lead-command.ts")).leadCommand(args);
  if (role==="组长") throw new InputError("组长只可调用组长动作");
  if (role && !["查询","交付","提问"].includes(args[0])) throw new InputError("开发窗口只可提问、交付、查询");
  if (args[0]==="_worker") return (await import("./worker.ts")).worker(args[1],{step:args[3] as Step},Number(args[2]));
  const o=options([...args]), {command,files,words,target}=o;
  if (command==="启动" || command==="开工") return (await import("./start.ts")).startCards(files,o.edges,words || "",o.values["--派单编号"],o.values["--指令编号"],o.values["--if-start"]);
  if (files.length>(["对比","加轮"].includes(command)?2:1) || o.all && target) throw new InputError("参数过多或 --all 与执行编号同时指定");
  if (command==="查询") {
    const dirs=o.all ? allTasks() : matching(target);
    // 旧投影只读文件，不为协调工具的每次旧账本查询加载调度和检查链。
    const read=dirs.some(hasLedger) ? (await import("../core/view.ts")).publicStatus : legacyStatus;
    return {complete:true,executions:dirs.map(d=>read(d,o.all,o.flags.has("--brief")))};
  }
  if (command==="tick") return (await import("./tick.ts")).tick(target ? await select(target,undefined,false) : o.all ? undefined : locate(process.cwd()));
  if (command==="安装定时" || command==="卸载定时") return (await import("./inspect.ts")).timer(command==="安装定时");
  if (command==="交付") {if(target)throw new InputError("请在登记的工作区交付");return (await import("./worker.ts")).worker(await select(),{step:"收货",note:o.note,images:o.images});}
  const guard=o.values["--if-stop"], guarded=guard!==undefined;
  const refuse=(refused:"scene_changed"|"action_not_allowed"|"invalid_input",message:string):never=>{
    throw new LoopError("停顿条件拒收",message,{executionId:target ?? null,guard,accepted:false,refused});
  };
  const unguardedTarget=command==="提问" ? undefined : target;
  const dir=guarded ? allTasks().find(d=>hasLedger(d) && taskOf(d).executionId===target && taskOf(d).config?.lead) : await select(unguardedTarget,o.values["--task"]);
  if (!dir) return refuse("scene_changed","条件指向的执行不存在或不支持停顿核对");
  if (command==="证明") {
    if (target!==taskOf(dir).executionId)throw new InputError("证明须指定执行编号");
    const result=await (await import("../steps/proof.ts")).prove(taskOf(dir));
    locked(dir,(await import("../core/view.ts")).publish);
    return result;
  }
  if (command==="对比") return (await import("./inspect.ts")).comparison(dir,files[1] && await select(files[1]));
  if (Object.hasOwn(tools,command)) {
    const {worker}=await import("./worker.ts"), result=await worker(dir,{step:tools[command],target:o.values["--commit"]},undefined,o.flags.has("--接受未验证") ? words ?? "合入 --接受未验证" : undefined);
    if (command==="合入" && o.flags.has("--推送")) return {...result,push:await worker(dir,{step:"推送"})}; return result;
  }
  if (!["答复","续跑","加轮","停止","放弃","提问"].includes(command)) throw new InputError("未知命令："+command);
  if (command==="提问" && !(words || target)?.trim() || command==="答复" && !words?.trim() || words!==undefined && !words.trim()) {
    if (guarded) refuse("invalid_input","话不能为空");
    throw new InputError("话不能为空");
  }
  const [{publish},{online,pendingDeploy,pendingStarts,state},{stopControl},{signalProcess}]=await Promise.all([
    import("../core/view.ts"),import("../core/state.ts"),import("../core/control.ts"),import("../infra/exec.ts")
  ]);
  const abandon=command==="放弃", result=locked(dir,l=>{
    const s=state(l), {executionId}=l.task;
    if (guarded) {
      const scene=stopControl(l,s);
      if (executionId!==target || (o.values["--task"]!==undefined && o.values["--task"]!==l.task.name) || scene?.control.token!==guard)
        refuse("scene_changed","执行或当前停顿已变化");
      if (scene?.action!==command) refuse("action_not_allowed","这个停顿不接收该动作");
    }
    if (command==="停止" || command==="放弃") {
      l.add({type:"停",result:abandon ? "已放弃" : "已停止",text:words});
      const halt=pendingStarts(l).filter(j=>!online(j.step));
      for (const p of l.rows.filter(r=>r.type==="子进程" && halt.some(j=>r.ref===j.n))) signalProcess(p.owner,p.status!=="窗口");
      halt.forEach(j=>signalProcess(j.owner)); if(!s.queued?.repair) signalProcess(s.queued?.owner);
      signalProcess(s.leadQueued?.owner);
      signalProcess(s.window?.owner); return publish(l);
    }
    const repair=command==="续跑" && !guarded && target===executionId && s.wait?.wait==="环境修不好" && s.wait.step==="部署" && !s.wait.by && pendingDeploy(l);
    if (s.stop?.result==="已放弃" || s.released && !(guarded && s.wait?.retryOf || repair)) throw new InputError("工作区已释放或放弃");
    if (command==="提问") {l.add({type:"疑问",text:words || target});return {executionId,status:publish(l,undefined,state(l,true,s))};}
    if (command==="答复" && !s.question && !s.wait && !s.suspended && !s.rows.some(r=>r.type==="答复" && r.n>s.last))
      throw new InputError("答复只在有疑问、等本人或本人中止时接收");
    const add=command==="加轮" ? Number(files[1]) : s.wait?.wait==="轮数用完" ? 1 : 0;
    if (command==="加轮" && (!Number.isSafeInteger(add) || add<1 || s.wait?.wait!=="轮数用完")) throw new InputError("仅在轮数用完时指定正整数加轮");
    const resumeWindow=s.wait?.wait==="环境修不好" && s.wait.step==="开窗口" && s.settled?.ending==="error";
    const talk=!!words || resumeWindow || s.wait?.wait==="开发推不动" || s.wait?.wait==="需求疑问" || s.suspended;
    const intent={...(talk && {todo:words ? "本人答复："+words : "继续按当前待办；有疑问先提问。"}),...(resumeWindow && {step:"开窗口" as const})};
    const resumeWait=s.wait?.type==="等本人" && s.wait.by ? s.wait.n : undefined;
    const round=add ? {type:"加轮",level:s.wait?.level,count:add,text:words || `${command} ${add}`,...(!words && {resumeWait})} : undefined;
    const reply=words ? {type:"答复",text:words,...intent,resumeWait} : undefined;
    const resume={type:"续跑",text:words || "续跑",...(!words && {...intent,resumeWait})};
    if (guarded) {
      // 原话、轮数、解除停止及消费条件共用一个 LF 提交帧；保留答复类型供窗口和评审读取。
      l.add({...(reply ?? round ?? resume),level:round?.level,count:round?.count,
        stopGuard:guard,resumeStop:command==="续跑" ? s.stop?.n : undefined});
    } else {
      if (round) l.add(round);
      if (reply) l.add(reply);
      if (!round && !reply || command==="续跑" && s.stop) l.add(resume);
    }
    return {executionId,reused:false,running:s.windowLive,status:publish(l,undefined,state(l,true,s)),...(guarded && {guard,accepted:true})};
  });
  wake(dir); if(abandon) await (await import("./worker.ts")).worker(dir,{step:"放弃"}).catch(()=>{}); return result;
}
if (process.argv[1] && resolve(process.argv[1])===entrypoint) main().then(r=>{
  if (r!==undefined) console.log(typeof r==="string" ? r : JSON.stringify(r,null,process.argv.includes("--json")?0:2));
}).catch(e=>{
  const {category="工具内部错误",result}=e;console.error(JSON.stringify({error:{category,raw:errorText(e),result}}));process.exitCode=1;
});
