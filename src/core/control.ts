import { digest } from "../infra/files.ts";
import { pendingDeploy, type CardState } from "./state.ts";
import type { Entry, Ledger } from "./store.ts";

// 只给当前能处置的事件发条件；账本行号不是投影 seq，不随心跳变化。
export function stopControl(l: Ledger, s: CardState, recovering = Boolean(pendingDeploy(l))) {
  if (recovering || s.released && (s.stop || !s.wait?.retryOf)) return;
  let anchor: Entry | undefined, action: "答复" | "续跑" = "答复";
  if (s.stop) {
    if (s.stop !== l.last("停") || s.stop.result !== "已停止") return;
    anchor = s.stop; action = "续跑";
  } else if (s.wait) {
    // 「等本人」可能只是给同一个开发疑问补一行，并非新的停顿。
    anchor = s.wait.wait === "需求疑问" && !s.wait.step && s.wait.ref === s.question?.n && s.question ? s.question : s.wait;
    if (s.wait.wait === "环境修不好" || s.wait.wait === "轮数用完") action = "续跑";
  } else if (s.suspended) anchor = s.settled;
  else if (s.busy && s.question && s.question.n > s.lastReceipt) anchor = s.question;
  if (anchor) {
    const protocol = "loop-stop-guard/1";
    return {action, control:{protocol,token:digest(JSON.stringify([protocol,l.task.executionId,l.open.at,anchor.n,action]))}};
  }
}
