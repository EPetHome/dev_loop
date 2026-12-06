import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { locked, Ledger, LoopError, type Step, type Job, type Entry, type Outcome } from "../core/store.ts";
import { state, success, batchReady, batchPresent, online, pendingDeploy } from "../core/state.ts";
import { publish } from "../core/view.ts";
import { binding, devRef, mergedBinding, requireGate } from "../core/inputs.ts";
import { candidate, onBranch, receive } from "../core/receive.ts";
import { check, prepare, triage, supersededCheck } from "../core/checks.ts";
import { snapshot } from "../core/snapshot.ts";
import { InputError } from "../core/card.ts";
import { openWindow } from "../hosts/launch.ts";
import { merge } from "../steps/merge.ts";
import { deploy } from "../steps/deploy.ts";
import { push } from "../steps/push.ts";
import { gitText, commitOf, tree, worktreeOf, isAncestor, releaseChanges } from "../infra/git.ts";
import { alive, identity, signalProcess } from "../infra/exec.ts";
import { errorText, lock, maybe, span } from "../infra/files.ts";
import { wake } from "../infra/paths.ts";
import { projectFile } from "../infra/project.ts";
import { clearCheck } from "../core/run.ts";
import { callLead, leadOutcome, startLead } from "../core/lead.ts";
import { saveInputs } from "../core/input-store.ts";
const finishes=["合入","部署","推送","释放","退回"], checkedSteps=["复测","评审",...finishes];
export async function worker(dir:string,job:Partial<Job> & {step:Step},request?:number,accept?:string) {
  let start:Entry|undefined, input:ReturnType<typeof binding>|undefined;
  let b:Pick<NonNullable<typeof input>,"key"|"hashes"|"tree">|undefined;
  const finish=(l:Ledger,j:Entry,o:Outcome) => {
    const ended=l.rows.findLast(r=>r.ref===j.n && [j.step,"准备好","提交","部署已回退"].includes(r.type));
    if (ended) return ended;
    const check=o.check && {...b?.hashes,promptHash:b?.hashes.promptHash || "",acceptanceHash:b?.hashes.acceptanceHash || "",
      ...o.check,tree:o.check.tree || tree(l.task.repo,o.check.commit)};
    const type=j.repair && !o.kind ? "部署已回退" : j.step==="准备" && !o.kind ? "准备好" : j.step!;
    const row=l.add({type,step:j.step,ref:j.n,sha:j.sha,key:j.key,target:j.target,repair:j.repair,intent:j.intent,...o,check});publish(new Ledger(dir));return row;
  };
  try {
    const claim=locked(dir,l=>{
      if (job.step==="组长") {
        const s=state(l,false), scheduled=s.leadQueued;
        if (!l.task.config.lead || !request || scheduled?.n!==request || scheduled.owner?.pid!==process.pid || s.stop || s.suspended)
          return {skipped:true};
        start=startLead(l,scheduled); publish(l); return {ledger:l};
      }
      const s=state(l), {t}=s, scheduled=request && s.queued?.n===request && s.queued.owner?.pid===process.pid ? s.queued : undefined;
      if (request && !scheduled) return {skipped:true};
      const j=scheduled || job, step=job.step, repair=j.repair, intent=scheduled?.intent;
      if (repair && (!scheduled || step!=="部署" || pendingDeploy(l)?.ref!==repair)) return {skipped:true};
      let sha:string;
      try {
        if (!repair && step!=="放弃" && (s.stop || s.suspended || s.wait && !accept && step!=="退回")) throw new InputError("任务当前暂停，请查询等待原因");
        if (accept && !accept.trim()) throw new InputError("接受未验证须有本人原话");
        if (s.running && (step!=="收货" || !["复测","评审"].includes(s.running.step!)) || s.queued && !scheduled && step!=="收货") throw new InputError("已有工具在运行");
        if (["开窗口","准备"].includes(step) && (!batchPresent(l) || !batchReady(l))) throw new InputError("等待同批前置卡或窗口名额");
        if (step!=="准备" && step!=="放弃" && !s.ready) throw new InputError("工作区尚未准备好");
        if (s.side("释放")?.value?.released && ["收货","开窗口"].includes(step)) throw new InputError("工作区已释放");
        if (s.merged && ["复测","评审","开窗口","分诊"].includes(step)) throw new InputError("本次收货已合入，不再安排开发检查");
        const old=step==="退回" ? l.rows.findLast(r=>r.type==="部署" && r.result==="成功")?.sha : undefined;
        sha=step==="准备" ? l.last("准备好")?.sha || t.baseCommit || commitOf(t.repo,"refs/heads/"+t.base)
          : step==="收货" ? candidate(l).sha : j.sha || old || s.sha;
        if (step==="收货" && (request && s.busy || !s.busy && s.settled && s.settled.ending!=="stop")) throw new InputError("本轮未正常结束，不收货");
        if (!repair && checkedSteps.includes(step)) {
          if (step!=="退回" && sha!==s.sha || job.target && commitOf(t.repo,job.target)!==sha) throw new InputError("目标已变化：当前收货为 "+s.sha);
          // 窗口意图只针对已收货的 SHA，不等待新的 Pi 对话结束。
          if (!s.merged && !intent && (s.busy || s.settled?.ending && s.settled.ending!=="stop" && s.settled.n>s.last && !accept && !s.proofs?.accepted))
            throw new InputError("等待开发窗口正常停下");
          if (!s.delivery) throw new InputError("没有交付记录");
          b=(sha===s.sha && mergedBinding(l,sha)) || (input=binding(l,sha));
          if (j.key && j.key!==b.key) throw new InputError("检查输入已变化，重新调度");
          if (accept && !s.merged && !s.proofs?.verified && !s.proofs?.accepted) l.add({type:"接受未验证",sha,key:b.key,text:accept});
          if (finishes.includes(step) && step!=="退回") requireGate(l,sha);
        }
      } catch(e) {
        if (intent) finish(l,scheduled!,{result:"失败",kind:"未知",text:errorText(e)});
        throw e;
      }
      const key=b?.key || j.key || "";
      const cached=s.merged && sha===s.sha && finishes.includes(step) ? s.side(step)
        : l.rows.findLast(r=>r.type===step && r.sha===sha && r.key===key && success(r));
      if (!repair && (step==="准备" && s.ready || step==="开窗口" && s.windowLive && !j.file || cached && !["开窗口","退回","分诊","收货"].includes(step)))
        return {cached:cached?.value || cached?.check || {executionId:t.executionId,result:"已就绪"}};
      if (step==="评审" && s.returned("评审").length>=s.allowance("评审") || step==="复测" && s.returned("复测").length>=s.allowance("复测"))
        throw new InputError("轮数用完，须本人加轮");
      if (step==="释放" && t.after.some(k=>!s.side(k))) throw new InputError("尚未完成卡上约定的收尾");
      if (t.config.lead && input && (step==="复测" || step==="评审")) saveInputs(l.dir,input);
      const {note,images,retry,file,auto,target}=j, devBefore=step==="合入" && !isAncestor(t.repo,sha,devRef) ? commitOf(t.repo,devRef) : undefined;
      start=l.add({type:"开始",step,sha,key,source:request,retry,note,images,file,auto,target,owner:identity(),devBefore,repair,intent});
      if (step==="收货") {
        let row:Entry;
        try {row=l.add(receive(l,start));}
        catch (e) {
          const text=errorText(e), expected=e instanceof InputError;
          row=l.add({type:"收货",ref:start.n,sha,key,result:"失败",text,kind:expected ? "产品" : "重试",...(expected && {todo:text})});
          publish(l); throw new LoopError(expected ? "输入问题" : "工具内部错误",text,row.value);
        }
        publish(l); return {cached:{commit:row.sha,tree:row.value.tree,reused:row.type!=="提交"}};
      }
      if (step==="开窗口" && j.file) signalProcess(s.window?.owner);
      publish(l); return {ledger:l};
    }); if (!claim.ledger) return claim.cached;
    const l=claim.ledger,j=start!,t=l.task; process.env.LOOP_JOB=String(j.n);
    if (j.step==="组长") {
      const called=await callLead(l,j);
      return locked(dir,current=>{
        const row=current.rows.find(r=>r.type==="组长" && r.ref===j.n) || finish(current,j,leadOutcome(current,j,called));
        return {...row.value,result:row.result};
      });
    }
    const run=async (lockFd?:number):Promise<Outcome>=>{
      switch (j.step) {
        case "准备":return prepare(l,j); case "开窗口":return openWindow(l,j); case "复测":case "评审":return check(l,j,input!);
        case "分诊":return triage(l,j); case "合入":return merge(l,j,lockFd!); case "部署":case "退回":return deploy(l,j); case "推送":return push(l,j);
        case "陪跑":
          await snapshot(t,t.worktree,j.sha!,join(dir,"snapshot-base.json"),"scenario",{deadline:Date.now()+t.config.snapshotTimeoutMin*60000});
          return {result:"成功"};
        case "释放":case "放弃":return locked(dir,current=>{
          const s=state(current,false), abandon=j.step==="放弃", present=existsSync(t.worktree);
          if (s.busy || j.auto && !abandon && !t.after.length && (alive(s.window?.owner) || s.todo.length))
            throw new Error("窗口尚未关闭或仍有待办");
          if (present) onBranch(t); else if (worktreeOf(t.repo,t.branch)) throw new Error("登记的工作区已移动，保留现场");
          const dirty=present && !abandon ? releaseChanges(t.worktree) : [];
          const value={executionId:t.executionId,released:!dirty.length,...(dirty.length && {files:dirty})};
          if (value.released) {
            // 已验证的自动收尾仍释放工作区，留下窗口供本人追加卡上没有的步骤。
            if (!j.auto || abandon || !s.complete) signalProcess(s.window?.owner);
            clearCheck(t);
            if(present)gitText(t.repo,["worktree","remove",...(abandon?["--force"]:[]),t.worktree]);
          }
          return {result:"成功",value,check:b && {
            ...b.hashes,...span(Date.parse(j.at)),step:j.step!,commit:j.sha!,tree:b.tree,
            result:value.released ? "已释放" : "保留",evidence:[],detail:present && !abandon ? dirty.join("\n") : undefined
          }};
        });
        default:throw new Error("未知工具");
      }
    };
    const record=(out:Outcome)=>locked(dir,current=>{
      const obsolete=supersededCheck(j,current.delivery?.commit);
      if (obsolete) return finish(current,j,obsolete);
      if (!online(j.step) && j.step!=="放弃" && state(current,false).stop) out={result:"已停止"};
      if (b && ["复测","评审"].includes(j.step!) && maybe(()=>binding(current,j.sha!).key)!==b.key)
        out={...out,result:"失败",kind:"重试",text:"检查期间输入变化",check:out.check && {...out.check,result:"失败"}};
      return finish(current,j,out);
    });
    let release:ReturnType<typeof lock>|undefined, out:Outcome;
    try {if(finishes.includes(j.step!))release=lock(projectFile(dirname(dir),t.repo,"operations"),2000);out=await run(release?.fd);}
    catch(e) {
      const text=errorText(e);
      out={result:"失败",kind:j.repair ? "环境"
        : ["准备","开窗口"].includes(j.step!) || /fetch failed|超时|setup 失败|timed out|正在处理|connection/i.test(text) ? "重试" : "未知",text};
    }
    let row:Entry;try{row=record(out);}finally{release?.();}
    if (row.kind) throw new LoopError(row.kind==="重试" ? "临时故障" : "输入问题",row.text || row.kind,row.value);
    return row.value || row.check || {executionId:t.executionId,result:row.result};
  } finally {if (start) {delete process.env.LOOP_JOB; wake(dir);}}
}
