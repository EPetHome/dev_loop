import { isAbsolute, resolve } from "node:path";

const protocol = "loop-start-guard/1";
const steps = ["测试","合入","部署","推送"] as const;
export interface StartGuard {
  protocol: typeof protocol; repo: string; card: string; cardHash: string; configHash: string | null;
  maxStep: typeof steps[number];
}
const path = (v: unknown) => typeof v === "string" && isAbsolute(v) && resolve(v) === v && !v.includes("\0");
const hash = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
export function decodeStartGuard(input: string): StartGuard | undefined {
  let g;
  try { g = JSON.parse(input); } catch { return; }
  if (!g || g.protocol !== protocol || Object.keys(g).length !== 6 || !path(g.repo) || !path(g.card)
      || !hash(g.cardHash) || !(g.configHash === null || hash(g.configHash)) || !steps.includes(g.maxStep)) return;
  const {repo,card,cardHash,configHash,maxStep} = g;
  return {protocol,repo,card,cardHash,configHash,maxStep};
}
export const withinStartLimit = (after: string[], maxStep: StartGuard["maxStep"]) =>
  after.every(step => steps.slice(0,steps.indexOf(maxStep)+1).some(allowed => allowed === step));
