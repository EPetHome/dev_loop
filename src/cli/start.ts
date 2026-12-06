import { mkdirSync, realpathSync, renameSync, mkdtempSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { InputError, parseDevelopmentCard, readCardSource } from "../core/card.ts";
import { inputTexts, devRef } from "../core/inputs.ts";
import { saveInputs } from "../core/input-store.ts";
import { knowledgeWarnings, readCommonKnowledge, snapshotCommon } from "../core/knowledge.ts";
import { decodeStartGuard, withinStartLimit } from "../core/start-guard.ts";
import { allTasks, hasLedger, Ledger, LoopError, locked, ledgerFile, type Task } from "../core/store.ts";
import { publish } from "../core/view.ts";
import { loadConfig, readProjectConfig } from "../infra/config.ts";
import { digest, iso, jsonLines, withLock, atomicWrite, errorText } from "../infra/files.ts";
import { commitOf, gitText } from "../infra/git.ts";
import { tasksRoot, wake } from "../infra/paths.ts";
const ascii=(s:string)=>s.replace(/[^a-zA-Z0-9_-]+/g,"-").slice(0,25) || "card";
type Refusal = "invalid_guard" | "target_mismatch" | "card_changed" | "config_changed" | "step_exceeded" | "instruction_conflict" | "invalid_input";
export function startCards(files:string[],edges:string[],words:string,dispatch?:string,instruction?:string,condition?:string) {
  const guard=condition===undefined ? undefined : decodeStartGuard(condition);
  const refuse=(refused:Refusal,message:string):never=>{
    throw new LoopError("开工条件拒收",message,{dispatchId:dispatch,instructionId:instruction,guard,accepted:false,refused});
  };
  if (condition!==undefined && (!guard || files.length!==1 || edges.length || !dispatch?.trim() || !instruction?.trim()))
    refuse("invalid_guard","--if-start 须为有效条件，且只接收单卡、无依赖，须带派单编号和指令编号");
  if (!files.length) throw new InputError("开工需要开发卡路径");
  if (guard && resolve(files[0])!==guard.card) refuse("target_mismatch","卡参数须指向条件中登记的规范路径");
  const plan=()=>{
    let drafts:(Task & {title:string})[];
    try { drafts=files.map(path=>{
      const {file,repo,content}=readCardSource(resolve(path)), cardHash=digest(content);
      if (guard && (guard.card!==file || guard.repo!==repo)) refuse("target_mismatch","项目或开发卡路径不符");
      if (guard && guard.cardHash!==cardHash) refuse("card_changed","开发卡版本不符");
      const card=parseDevelopmentCard(content.toString("utf8"),file,repo), {acceptance,base,baseCommit,after,profile,profileDefinition,extensions}=card,
        task=card.tasks[0], source=readProjectConfig(repo);
      if (guard && guard.configHash!==(source.content ? digest(source.content) : null)) refuse("config_changed","项目配置版本不符");
      if (guard && !withinStartLimit(after,guard.maxStep)) refuse("step_exceeded","开发卡的自动收尾越出核准终点");
      const config=loadConfig(repo,!!task.proofs?.length,card.limits,after.includes("部署"),source);
      commitOf(repo,devRef); if (after.includes("推送")) gitText(repo,["remote","get-url","origin"]);
      if (after.includes("部署") && (!config.deploy?.check || !config.deploy.rollback)) throw new InputError("自动部署须登记 deploy.cmd/check/rollback");
      return {
        ...task,title:card.name,host:"pi",repo,card:file,cardHash,acceptance,base,after,config,limits:config.limits,
        ...(guard && {startGuard:guard}),profile,profileDefinition,extensions,knowledgeWarnings:knowledgeWarnings(repo,baseCommit,profile),
        createdAt:iso(),dispatchId:dispatch || null,baseCommit:"",executionId:"",worktree:"",dir:"",branch:"",
        proofs:task.proofs?.map(p=>({...p,before:p.before || ""}))
      };
    }); } catch(e) {if (e instanceof LoopError) throw e; if (guard) refuse("invalid_input",errorText(e)); if (e instanceof InputError) throw e; throw new InputError(errorText(e));}
    if (new Set(drafts.map(t=>t.card)).size!==drafts.length) throw new InputError("同批卡不得重复");
    const index=(s:string)=>{
      if (/^[1-9]\d*$/.test(s) && Number(s)<=drafts.length) return Number(s)-1;
      const matches=drafts.flatMap((t,i)=>[t.name,t.title,basename(t.card,".json")].includes(s) || t.card===resolve(s) ? [i] : []);
      if (matches.length!==1) throw new InputError("依赖不能唯一定位："+s); return matches[0];
    };
    const deps=drafts.map(()=>new Set<number>()); for (const edge of edges) {
      const [b,a,...rest]=edge.split("="); if (!b || !a || rest.length) throw new InputError("依赖用 后项=前项");
      const from=index(a),to=index(b); if (!drafts[from].after.includes("合入")) throw new InputError(`${a} 被依赖，但开发卡没有授权合入`); deps[to].add(from);
    }
    const order:number[]=[]; while (order.length<drafts.length) {
      const next=deps.findIndex((d,i)=>!order.includes(i) && [...d].every(k=>order.includes(k))); if(next<0)throw new InputError("批次依赖成环"); order.push(next);
    }
    const texts=drafts.map(t=>{
      try { return inputTexts(t); } catch(e) { if (guard) refuse("invalid_input",errorText(e)); throw e; }
    });
    const hash=digest(JSON.stringify(drafts.map((t,i)=>[
      t.card,t.cardHash,texts[i].promptHash,texts[i].acceptanceHash,[...deps[i]].sort(),...(guard ? [guard,dispatch,instruction] : [])
    ])));
    const ids=drafts.map((t,i)=>[ascii(basename(t.repo)),ascii(t.name),hash.slice(0,12),String(i+1)].join("-"));
    return {drafts,deps,order,ids,texts,common:readCommonKnowledge()};
  };
  const legacyPlan=guard ? undefined : plan();
  let root=tasksRoot(); mkdirSync(root,{recursive:true,mode:0o700}); root=realpathSync(root);
  const receipt=(l:Ledger)=>{
    const s=publish(l), t=l.task, ids=l.open.batch || [];
    return {executionId:t.executionId,taskDir:t.dir,status:join(t.dir,"status.json"),state:"working",warnings:s.warnings,
      ...(ids.length>1 && {executions:ids}),
      ...(t.startGuard && {dispatchId:t.dispatchId,instructionId:l.open.instruction,guard:t.startGuard,accepted:true})};
  };
  const {result,dir}=withLock(join(root,"start.lock"),()=>{
    // 回执丢失时先找已受理指令：即便原文件已移动，也不把历史受理判为失败或另开执行。
    if (instruction) for (const dir of allTasks(root)) {
      if (hasLedger(dir)) {
        const l=new Ledger(dir); if (l.open.instruction!==instruction) continue;
        if (guard && (l.task.dispatchId!==dispatch || l.open.text!==words || JSON.stringify(l.task.startGuard)!==JSON.stringify(guard)))
          refuse("instruction_conflict","指令编号已用于不同的开工请求");
        return {result:locked(dir,receipt),dir};
      }
      const i=jsonLines<{id:string;type:string;result:unknown}>(join(dir,"instructions.jsonl")).find(x=>x.id===instruction && x.type==="启动");
      if (i) {
        if (guard) refuse("instruction_conflict","旧回执没有此开工条件");
        return {result:i.result,dir};
      }
    }
    const {drafts,deps,order,ids,texts,common}=legacyPlan ?? plan(), leader=order[0];
    for (const i of [...order.slice(1),leader]) {
      const t=drafts[i], executionId=ids[i], dir=join(root,executionId); if(hasLedger(dir))continue;
      Object.assign(t,{executionId,dir,branch:"dev-loop/"+executionId,worktree:join(dir,"worktree")});
      const temp=mkdtempSync(join(root,".open-"));
      try {
        t.commonKnowledgeHash = snapshotCommon(temp,common);
        if (t.config.lead) t.inputHashes = saveInputs(temp,texts[i]);
        atomicWrite(ledgerFile(temp),JSON.stringify({
          n:1,at:t.createdAt,type:"开工",task:t,text:words,todo:"按开发卡开发、验证并交付。",batch:order.map(i=>ids[i]),
          deps:[...deps[i]].map(i=>ids[i]),limit:drafts[leader].config.maxParallelCards,...(i===leader && {instruction})
        })+"\n");
        renameSync(temp,dir);
      } finally {rmSync(temp,{recursive:true,force:true});}
    }
    ids.filter(id=>id!==ids[leader]).forEach(id=>locked(join(root,id),publish));
    const dir=join(root,ids[leader]); return {result:locked(dir,receipt),dir};
  });
  wake(dir); return result;
}
