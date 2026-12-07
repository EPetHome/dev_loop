import { approaches, cancels, finishes, leadAction, leadTools, modes, reruns, waits } from "../core/lead.ts";
import { roundLevels } from "../infra/config.ts";
import { errorText } from "../infra/files.ts";

// Pi 用 TypeBox 编译标准 JSON Schema；这里直接给 schema，不引入包依赖。
const oneOf=(values:readonly string[])=>({type:"string",enum:values});
const integer=(minimum:number,maximum?:number)=>({type:"integer",minimum,...(maximum!==undefined && {maximum})});
const list=(items:object,minItems=0,maxItems?:number)=>({type:"array",items,minItems,...(maxItems!==undefined && {maxItems})});
const object=(properties:Record<string,object>,optional:string[]=[])=>(
  {type:"object",properties,required:Object.keys(properties).filter(k=>!optional.includes(k)),additionalProperties:false});
const line=integer(1), text={type:"string",minLength:1};
const common={reason:text,for:{...list(line,1),description:"本次现场摘要中的触发行号"}};
const sha={type:"string",description:"现场摘要中的当前现场提交号"};
const schemas={
  lead_say:{text,quotes:list(object({source:oneOf(["任务单","答复"]),ref:line,text}))},
  lead_rerun:{step:oneOf(reruns),sha}, lead_cancel:{step:oneOf(cancels),sha},
  lead_recheck:{sha,review:line,items:list(integer(0),1),acceptance:list(text),answers:list(line),
    ranges:list(object({file:oneOf(["任务单","验收"]),from:line,to:line})),objection:{type:"boolean"}},
  lead_receive:{sha}, lead_add_round:{level:oneOf(roundLevels),sha,signal:oneOf(approaches)}, lead_reopen:{mode:oneOf(modes)},
  lead_later:{minutes:integer(1,120)}, lead_close:{},
  lead_escalate:{wait:oneOf(waits),question:text,options:list(text,2,4),recommend:text,rows:list(line,1),impact:text},
  lead_finish:{step:oneOf(finishes),sha}
};
const descriptions={
  lead_say:"给开发发话。有未关闭的疑问时，quotes 须引用冻结任务单（ref 为开工行号）或答复行的整句原文。",
  lead_rerun:"请求重跑未留下结论的步骤；跑完失败的复测每个交付仅一次，不能重跑已有结论的评审。",
  lead_cancel:"取消当前提交上在跑的复测或评审，不写检查结论。",
  lead_recheck:"按当前评审的原编号请求复核。0 表示阻断疑问；只选编号、答复行号、原文行段和是否贴开发异议。",
  lead_receive:"请求收货工具检查范围并登记开发成果。", lead_add_round:"额度用完时给指定步骤加一轮，记录做法和依据。",
  lead_reopen:"重开开发窗口，或换一个开发会话。", lead_later:"延期处理 for 列出的触发，到点后按原原因重新叫醒。",
  lead_close:"确认没有要组长做的事时，关闭 for 列出的触发，不再为这些触发叫醒。",
  lead_escalate:"把组长不能决定的事交给本人或 PA。列出选项、推荐、依据行号和影响。",
  lead_finish:"只在授权和证据齐全时请求程序收尾，不能接受未验证或放过必修。"
};
interface Pi {
  registerTool(tool:{name:string;label:string;description:string;parameters:object;
    execute(id:string,params:unknown):Promise<{content:{type:"text";text:string}[];details:unknown;isError:boolean}>}):void;
}
export default function registerLead(pi:Pi) {
  for (const name of Object.keys(leadTools) as (keyof typeof leadTools)[]) {
    const action=leadTools[name];
    pi.registerTool({name,label:action,description:descriptions[name],parameters:object({...common,...schemas[name]},["quotes"]),
      async execute(_id,params) {
        const {LOOP_TASK_DIR:dir,LOOP_LEAD_WAKE:wake}=process.env;
        try {
          const result=dir ? leadAction(dir,Number(wake),action,params) : {accepted:false,message:"拒绝：叫醒已结束"};
          return {content:[{type:"text",text:result.message}],details:result,isError:!result.accepted};
        } catch(e) {
          return {content:[{type:"text",text:"拒绝："+errorText(e)}],details:undefined,isError:true};
        }
      }
    });
  }
}
