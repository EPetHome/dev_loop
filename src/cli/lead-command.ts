import { locate, hasLedger, LoopError } from "../core/store.ts";
import { leadAction } from "../core/lead.ts";
import { InputError } from "../core/card.ts";

export function leadCommand(args:string[]) {
  const [,action,flag,raw]=args, dir=locate(process.cwd()), role=process.env.LOOP_ROLE;
  if (role && role!=="组长") throw new InputError("开发窗口只可提问、交付、查询");
  if (!dir || !hasLedger(dir)) throw new InputError("叫醒已结束");
  if (args.length!==4 || flag!=="--json") throw new InputError("用法：组长 <动作> --json <参数>");
  let params:unknown; try {params=JSON.parse(raw);} catch {throw new InputError("组长参数不是合法 JSON");}
  const result=leadAction(dir,Number(process.env.LOOP_LEAD_WAKE),action,params);
  if (!result.accepted) throw new LoopError("组长拒绝",result.message,result);
  return result;
}
