import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Ledger, type Task } from "../src/core/store.ts";
import { state } from "../src/core/state.ts";
import { jsonLines } from "../src/infra/files.ts";
import { until } from "./helpers.ts";

export async function control(t:Task,fields:any) {
  const pid=state(new Ledger(t.dir),false).window?.owner?.pid, id=randomUUID();assert(pid);
  appendFileSync(join(t.dir,"window-control.jsonl"),JSON.stringify({id,pid,...fields})+"\n");
  if (fields.type==="close") await until(t.dir,()=>state(new Ledger(t.dir),false).windowLive,v=>!v);
  else await until(t.dir,()=>jsonLines<{id:string}>(join(t.dir,"window-control-ack.jsonl")),rows=>rows.some(r=>r.id===id));
}
export const inbox=(t:Task)=>jsonLines<{pid:number;content:string;customType?:string;triggerTurn?:boolean}>(join(t.dir,"inbox.jsonl"));
