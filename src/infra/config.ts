import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { errorText, ifPresent, readJson } from "./files.ts";
import { APP_ROOT } from "./paths.ts";
export type Limits = Record<"测试" | "开发评审" | "部署", {maxRepairs:number; timeoutMin:number}>;
export const defaults = () => readJson<Config>(resolve(APP_ROOT,"config/defaults.json"));
// 缺文件也作为一次读取的结果传下去，不重新查找 .autoreview.json。
export const readProjectConfig = (repo: string) => ({content:ifPresent(() => readFileSync(resolve(repo,".autoreview.json")))});
function projectConfig({content}: ReturnType<typeof readProjectConfig>) {
  if (content === undefined) return;
  try { return JSON.parse(content.toString("utf8")); }
  catch { throw new Error(".autoreview.json 不是合法 JSON"); }
}
export const isObject = (v: any) => v !== null && typeof v === "object" && !Array.isArray(v);
export interface DeployConfig { cmd: string; check?: string; rollback?: string; timeoutMin: number; env: Record<string,string> }
function parseDeploy(cfg: any, defaultTimeoutMin: number): DeployConfig | undefined {
  try {
    if (cfg === undefined) return;
    if (!isObject(cfg)) throw new Error("须为对象");
    for (const key of ["cmd","check","rollback"]) if ((key === "cmd" || cfg[key] !== undefined) && !safeRelative(cfg[key]))
      throw new Error(key + " 须为仓库内可执行文件的相对路径");
    const timeoutMin = cfg.timeoutMin ?? defaultTimeoutMin;
    if (!Number.isInteger(timeoutMin) || timeoutMin < 1 || timeoutMin > 240) throw new Error("timeoutMin 须为 1–240 的整数");
    const env = cfg.env === undefined ? {} : cfg.env;
    if (!isObject(env) || Object.entries(env).some(([k,v])=> !/^[A-Z][A-Z0-9_]*$/.test(k) || k.startsWith("LOOP_") || typeof v !== "string"))
      throw new Error("env 键须为大写环境变量且不能以 LOOP_ 开头，值须为字符串");
    return {env,cmd:cfg.cmd,check:cfg.check,rollback:cfg.rollback,timeoutMin};
  } catch (e) { throw new Error(".autoreview.json 的 deploy 不合法：" + errorText(e)); }
}
export interface KnowledgeConfig {
  maxAutoInjectRules: number; indexMaxLines: number; cardMaxLines: number; maxActiveRulesPerType: number;
  distillMinGaps: number; distillMaxDays: number; overturnedThreshold: number; overturnedRatio: number;
  zombieZeroHitBatches: number; observeOnlyDays: number;
  distillModel: string; distillThinking: string; distillCmd: string;
}
export const roundLevels = ["复测","评审","部署"] as const;
export type RoundLevel = typeof roundLevels[number];
export interface LeadConfig {
  model:string; thinking:string; cmd:string; timeoutMin:number; maxWakes:number; maxMinutes:number;
  extraRounds:Record<RoundLevel,number>; retryDelaysMin:number[]; giveUpHours:number;
}
const leadDefaults:LeadConfig = {
  model:"openai-codex/gpt-6.2-sol", thinking:"xhigh", cmd:"", timeoutMin:15, maxWakes:30, maxMinutes:120,
  extraRounds:{复测:3,评审:4,部署:2}, retryDelaysMin:[1,5,15,60], giveUpHours:12
};
export interface Config {
  developerModel:string; developerThinking:string; reviewerModel:string; reviewerThinking:string; triageModel:string; triageThinking:string;
  retry:{times:number; delaysMin:number[]}; cardRetryBudget:number; maxParallelCards:number; newSessionAtContext:number; tickIntervalSec:number;
  notifyAutoSummary:boolean; limits:Limits; reviewerCmd:string; localFiles:string[]; setup:string; proofTestDirs?:string[];
  windowStartupSec:number; inboxIntervalMs:number; snapshotTimeoutMin:number; pushTimeoutSec:number; pushVerifyTimeoutSec:number;
  deploy?:DeployConfig; snapshot?:string; knowledge:KnowledgeConfig; lead?:LeadConfig;
}
export const safeRelative = (path: unknown): path is string => typeof path === "string" && !!path && !isAbsolute(path) &&
  !path.split(/[\\/]/).some(p => p === ".." || p === ".git") && !/[\0\r\n]/.test(path);
export const pathPatterns = (v: unknown): v is string[] => Array.isArray(v) && v.every(p => safeRelative(p) && p !== ".");
export const inside = (root: string, file: string) => { const r = relative(root, file); return r !== ".." && !r.startsWith("../") && !isAbsolute(r); };
function mergeLead(base:LeadConfig|undefined, override:unknown):LeadConfig|undefined {
  if (base===undefined && override===undefined) return;
  if (override!==undefined && (!isObject(override) || Object.keys(override as object).some(k=>!Object.hasOwn(leadDefaults,k))))
    throw new Error("lead 须为对象且只含已知配置键");
  const raw=override as Partial<LeadConfig>|undefined, extra=raw?.extraRounds;
  if (extra!==undefined && (!isObject(extra) || Object.keys(extra).some(k=>!Object.hasOwn(leadDefaults.extraRounds,k))))
    throw new Error("lead.extraRounds 仅接收复测、评审和部署额度");
  const cfg={...leadDefaults,...base,...raw,extraRounds:{...leadDefaults.extraRounds,...base?.extraRounds,...extra}};
  for (const k of ["model","thinking"] as const)
    if (typeof cfg[k]!=="string" || !cfg[k].trim() || /[\0\r\n]/.test(cfg[k])) throw new Error(`lead.${k} 须为非空单行字符串`);
  if (cfg.cmd!=="" && !safeRelative(cfg.cmd)) throw new Error("lead.cmd 须为仓库相对可执行文件路径");
  const positive=(n:number)=>Number.isFinite(n) && n>0;
  if (![cfg.timeoutMin,cfg.maxMinutes,cfg.giveUpHours].every(positive) || cfg.timeoutMin*60000>=2**31 || !Number.isSafeInteger(cfg.maxWakes) || cfg.maxWakes<1 ||
      Object.values(cfg.extraRounds).some(n=>!Number.isSafeInteger(n) || n<0) || !Array.isArray(cfg.retryDelaysMin) || !cfg.retryDelaysMin.length || !cfg.retryDelaysMin.every(positive))
    throw new Error("lead 的时限、叫醒次数、加轮额度或退避配置不合法");
  return cfg;
}
function mergeKnowledge(base: KnowledgeConfig, override: unknown): KnowledgeConfig {
  if (override !== undefined && (!isObject(override) || Object.keys(override as object).some(k => !Object.hasOwn(base,k))))
    throw new Error("knowledge 须为对象且只含已知配置键");
  const cfg = {...base,...override as Partial<KnowledgeConfig>};
  for (const k of ["maxAutoInjectRules","maxActiveRulesPerType","observeOnlyDays","indexMaxLines","cardMaxLines",
    "distillMinGaps","distillMaxDays","overturnedThreshold","zombieZeroHitBatches"] as const) {
    const min = ["maxAutoInjectRules","maxActiveRulesPerType","observeOnlyDays"].includes(k) ? 0 : 1;
    if (!Number.isSafeInteger(cfg[k]) || cfg[k] < min) throw new Error(`knowledge.${k} 须为 ≥${min} 的整数`);
  }
  if (typeof cfg.overturnedRatio !== "number" || !(cfg.overturnedRatio >= 0 && cfg.overturnedRatio <= 1))
    throw new Error("knowledge.overturnedRatio 须在 0–1 内");
  for (const k of ["distillModel","distillThinking"] as const)
    if (typeof cfg[k] !== "string" || !cfg[k].trim() || /[\0\r\n]/.test(cfg[k])) throw new Error(`knowledge.${k} 须为非空单行字符串`);
  if (cfg.distillCmd !== "" && !safeRelative(cfg.distillCmd)) throw new Error("knowledge.distillCmd 须为仓库相对可执行文件路径");
  return cfg;
}
export const loadKnowledgeConfig = (repo: string) => mergeKnowledge(defaults().knowledge,projectConfig(readProjectConfig(repo))?.knowledge);

export function loadConfig(repo: string, proofs = false, limits?: Partial<Limits>, autoDeploy = false, source = readProjectConfig(repo)): Config {
  const raw = projectConfig(source) ?? {}, base = defaults(); if (!isObject(raw)) throw new Error(".autoreview.json 须为对象");
  const cfg = {...base,...Object.fromEntries(Object.entries(raw).filter(([k])=>Object.hasOwn(base,k))),proofTestDirs:proofs ? raw.proofTestDirs : undefined};
  cfg.knowledge = mergeKnowledge(base.knowledge,raw.knowledge);
  const lead = mergeLead(base.lead,raw.lead); if (lead) cfg.lead=lead;
  cfg.retry = {...base.retry,...raw.retry}; const integer = (n: number, min: number) => Number.isSafeInteger(n) && n >= min;
  for (const key of ["developerModel","developerThinking","reviewerModel","reviewerThinking","triageModel","triageThinking","reviewerCmd","setup"] as const)
    if (typeof cfg[key] !== "string" || cfg[key].includes("\0")) throw new Error(key+" 须为字符串");
  for (const key of ["maxParallelCards","tickIntervalSec","windowStartupSec","inboxIntervalMs",
    "snapshotTimeoutMin","pushTimeoutSec","pushVerifyTimeoutSec"] as const)
    if (!integer(cfg[key],1)) throw new Error(key+" 须为正整数");
  if (!integer(cfg.retry.times,0) || !integer(cfg.cardRetryBudget,0) || !Array.isArray(cfg.retry.delaysMin) || cfg.retry.delaysMin.length < cfg.retry.times ||
      !cfg.retry.delaysMin.every(n=>Number.isFinite(n) && n>=0) || !(cfg.newSessionAtContext>0 && cfg.newSessionAtContext<=1) ||
      typeof cfg.notifyAutoSummary!=="boolean") throw new Error("重试、上下文或通知配置不合法");
  if (!pathPatterns(cfg.localFiles) || cfg.proofTestDirs !== undefined && !pathPatterns(cfg.proofTestDirs) || cfg.reviewerCmd && !safeRelative(cfg.reviewerCmd))
    throw new Error("localFiles/proofTestDirs/reviewerCmd 须为仓库相对路径");
  cfg.limits = {...base.limits};
  for (const k of Object.keys(base.limits) as (keyof Limits)[]) {
    const level = {...base.limits[k],...raw.limits?.[k],...limits?.[k]};
    if (!integer(level.maxRepairs,0) || !integer(level.timeoutMin,1)) throw new Error("限额 maxRepairs 须为非负整数、timeoutMin 须为正整数");
    cfg.limits[k] = level;
  }
  try { cfg.deploy = parseDeploy(raw.deploy,base.limits.部署.timeoutMin); } catch (e) { if (autoDeploy) throw e; }
  if (raw.snapshot!==undefined && !safeRelative(raw.snapshot)) throw new Error("snapshot 须为仓库内可执行文件的相对路径");
  return {...cfg,snapshot:raw.snapshot};
}
