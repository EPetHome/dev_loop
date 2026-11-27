import { isUtf8 } from "node:buffer";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { commitOf, gitText, repoRoot, historicalFile, historyEnv } from "../infra/git.ts";
import { digest, errorText, maybe, readText } from "../infra/files.ts";
import { inside, isObject, pathPatterns, type Limits } from "../infra/config.ts";
export class InputError extends Error { category = "输入问题"; }
export class UnsupportedError extends InputError { category = "不支持"; }
export interface Scope { allow: string[]; deny: string[] }
export type Observation = string | number | boolean | null;
type Checkpoint = string | {id: string; expected: Observation};
export interface Scenario { id: string; paths?: string[]; checks: Checkpoint[]; dependencies?: string[] }
export type Proof = {
  issue: string; before?: string; testFiles: string[]; test: string; expected: Observation; beforeActual: Observation;
} & ({scenario: string; checkpoint: string; testName?: never} | {testName: string; scenario?: never; checkpoint?: never});
export const noTest = (test: string) => /^无\s*[:：]/.test(test);
export const noE2eCommand = "声明了 E2E 场景，却没有执行命令";
export interface Card {
  version: 1; name: string; base: string; baseCommit: string; target: "dev"; host: "pi"; flow: string[]; after: string[];
  tasks: { name: string; prompt: string; scope: Scope; test: string; e2e?: Scenario[]; proofs?: Proof[]; 版式?: {草图:string; 页面:string[]} }[]; acceptance?: string;
  limits: Partial<Limits>; profile?: string; profileDefinition?: Profile; extensions?: ExtensionSnapshot;
}
type Field = {type: "string" | "file" | "string[]"; required?: boolean} |
  {type: "object"; required?: boolean; properties: Schema};
type Schema = Record<string, Field>;
export interface Profile { knowledge: string[]; cardSchema: Schema }
export interface ExtensionSnapshot { fields: Record<string, unknown>; files: {keys: string[]; text: string}[] }
const taskKeys = "name prompt scope test limits e2e proofs 版式";
const object = (v: any, label: string, keys?: string) => {
  if (!isObject(v)) throw new InputError(label + " 须为对象");
  if (keys && Object.keys(v).some(k => !keys.split(" ").includes(k))) throw new InputError(label+" 有未知字段"); return v;
};
const text = (v: any, label: string): string => {
  if (typeof v !== "string" || !v.trim() || /[\0\r\n]/.test(v)) throw new InputError(label+" 须为非空单行字符串"); return v.trim();
};
export const observed = (v: unknown): v is Observation =>
  v === null || typeof v === "boolean" || typeof v === "number" && Number.isFinite(v) || typeof v === "string" && !!v.trim();
export const checkId = (c: Checkpoint) => typeof c === "string" ? c : c.id;
function list<T>(v: any, label: string, parse: (entry: any) => T, key: (entry: T) => string): T[] {
  if (!Array.isArray(v)) throw new InputError(label + " 须为数组");
  const entries=v.map(parse); if (new Set(entries.map(key)).size!==entries.length) throw new InputError(label+" 有重复项"); return entries;
}
export const parseE2e = (value: unknown): Scenario[] => list(value,"e2e",v => {
  const {id,paths,checks,dependencies} = object(v,"e2e 场景","id paths checks dependencies");
  if (paths !== undefined && (!pathPatterns(paths) || !paths.length)) throw new InputError("e2e.paths 须为非空仓库相对路径/通配符数组");
  const steps = list<Checkpoint>(checks,"e2e.checks",entry => {
    if (typeof entry === "string") return text(entry,"检查点");
    const {id,expected} = object(entry,"检查点","id expected");
    if (!observed(expected)) throw new InputError("检查点须声明单个 JSON 标量 expected");
    return {id:text(id,"检查点 id"),expected};
  },checkId);
  if (!steps.length) throw new InputError("e2e.checks 不能为空");
  return {id:text(id,"场景 id"),paths,checks:steps,
    dependencies:dependencies === undefined ? undefined : list(dependencies,"e2e.dependencies",d => text(d,"外部依赖"),d => d)};
},s => s.id);
const parseProofs = (value: unknown, repo: string) => list<Proof>(value,"proofs", entry => {
  const {issue,before,testFiles,test,expected,beforeActual,scenario,checkpoint,testName} = object(entry,"proofs 项",
    "issue before testFiles test expected beforeActual scenario checkpoint testName");
  if (!observed(expected) || !observed(beforeActual) || expected === beforeActual) throw new InputError("proofs 须声明不同的 JSON 标量 expected 和 beforeActual");
  const files = list(testFiles,"proofs.testFiles",path => text(path,"测试材料路径"),path => path);
  if (!files.length) throw new InputError("proofs.testFiles 不能为空");
  const command = text(test,"proofs.test"); if (noTest(command)) throw new InputError("proofs.test 须为实际执行命令");
  const old = before === undefined ? undefined : commitOf(repo,text(before,"旧版提交"),historyEnv());
  const common={issue:text(issue,"问题单标识"),before:old,testFiles:files.sort(),test:command,expected,beforeActual};
  if (testName === undefined) return {...common,scenario:text(scenario,"proofs.scenario"),checkpoint:text(checkpoint,"proofs.checkpoint")};
  if (scenario !== undefined || checkpoint !== undefined) throw new InputError("proofs 每项只选场景及检查点，或定向测试名");
  return {...common,testName:text(testName,"proofs.testName")};
}, p => JSON.stringify(p));
function reference(value: any, file: string, repo: string, label: string): string {
  const raw = text(value,label); if (isAbsolute(raw)) throw new InputError(label+" 须相对卡所在目录");
  const path = realpathSync(resolve(dirname(file),raw)), info = statSync(path);
  if (!inside(repo,path) || !info.isFile() || info.size > 200 * 1024 || readFileSync(path).includes(0)) throw new InputError(label + " 须为仓库内 <=200KB 文本");
  return path;
}
function schema(value: unknown, label: string, top = false): Schema {
  return Object.fromEntries(Object.entries(object(value,label)).map(([key,entry]) => {
    const name = `${label}.${key}`;
    if (top && taskKeys.split(" ").includes(key)) throw new InputError(name + " 与任务内核字段重名");
    text(key,name);
    const field = object(entry,name,"type required properties");
    if (field.required !== undefined && typeof field.required !== "boolean") throw new InputError(name + ".required 须为布尔值");
    if (field.type === "object") return [key,{...field,properties:schema(field.properties,name+".properties")}];
    if (!["string","file","string[]"].includes(field.type) || field.properties !== undefined) throw new InputError(name + " 的扩展字段类型不合法");
    return [key,field];
  }));
}
export const profilePath = "docs/knowledge/profiles.json";
export function worktreeProfileFile(repo: string) {
  const file = resolve(repo,profilePath), dir = dirname(file);
  return maybe(()=>{
    if ([repo,dirname(dir),dir].every(p=>lstatSync(p).isDirectory()) && lstatSync(file).isFile()) return file;
  });
}
function readProfile(repo: string, baseCommit: string, base: string, profile: string): Profile {
  let raw: unknown;
  try {
    const body = historicalFile(repo,baseCommit,profilePath,historyEnv());
    if (body === undefined) throw new Error(worktreeProfileFile(repo)
      ? `工作区存在未提交的 ${profilePath}，请先提交到 ${base} 分支`
      : `${base} 分支中不存在 ${profilePath}`);
    raw = JSON.parse(body);
  } catch (e) { throw new InputError(`无法读取 Profile「${profile}」：${errorText(e)}`); }
  const profiles = object(object(raw,"profiles.json").profiles,"profiles.json.profiles");
  if (!Object.hasOwn(profiles,profile)) throw new InputError(`profiles.json 未定义 Profile「${profile}」`);
  const selected = object(profiles[profile],"Profile「"+profile+"」","knowledge cardSchema deliverChecks deploy acceptance");
  for (const k of ["deliverChecks","deploy","acceptance"]) if (Object.hasOwn(selected,k))
    throw new UnsupportedError(`Profile「${profile}」的 ${k} 暂未实现`);
  return {
    knowledge:selected.knowledge === undefined ? [] : list(selected.knowledge,"profile.knowledge",v => text(v,"知识类别"),s => s),
    cardSchema:selected.cardSchema === undefined ? {} : schema(selected.cardSchema,"cardSchema",true)
  };
}
function readExtensions(task: Record<string, unknown>, fields: Schema, file: string, repo: string): ExtensionSnapshot {
  const files: ExtensionSnapshot["files"] = [];
  const check = (values: Record<string, unknown>, specs: Schema, keys: string[]) => {
    for (const [key,spec] of Object.entries(specs)) {
      const trail = [...keys,key], name = "任务扩展字段 " + trail.join(".");
      if (!Object.hasOwn(values,key)) {
        if (spec.required) throw new InputError(name + " 必填");
        continue;
      }
      const v = values[key];
      if (spec.type === "object") check(object(v,name),spec.properties,trail);
      else if (spec.type === "file") {
        try {
          const body = readFileSync(reference(v,file,repo,name));
          if (body.length > 200 * 1024 || body.includes(0) || !isUtf8(body)) throw new Error("须为 <=200KB UTF-8 文本");
          files.push({keys:trail,text:body.toString("utf8")});
        } catch (e) { throw new InputError(name + "：" + errorText(e)); }
      } else if (spec.type === "string[]" ? !Array.isArray(v) || v.some(x => typeof x !== "string") : typeof v !== "string")
        throw new InputError(name + " 须为 " + spec.type);
    }
    for (const key of Object.keys(values)) if (!Object.hasOwn(specs,key)) throw new InputError("任务有未知字段："+[...keys,key].join("."));
  };
  const extensions = Object.fromEntries(Object.entries(task).filter(([key]) => !taskKeys.split(" ").includes(key)));
  check(extensions,fields,[]);
  return {fields:extensions,files};
}
export function parseScope(value: any): Scope {
  const raw = object(Array.isArray(value) ? {allow:value} : value,"scope","allow deny"), {allow} = raw, deny = raw.deny ?? [];
  if (!pathPatterns(allow) || !pathPatterns(deny)) throw new InputError("scope 须为仓库内相对路径/通配符数组");
  if (!allow.length) throw new InputError("scope.allow 不能为空"); return {allow,deny};
}
export function matches(file: string, pattern: string): boolean {
  pattern = pattern.replace(/^\.\//, "").replace(/\/$/, "");
  if (!/[*?]/.test(pattern)) return file === pattern || file.startsWith(pattern + "/");
  const re = pattern.split(/(\*\*\/|\*\*|\*|\?)/).map((s) =>
    s === "**/" ? "(?:.*/)?" : s === "**" ? ".*" : s === "*" ? "[^/]*" : s === "?" ? "[^/]" : s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("");
  return new RegExp("^" + re + "$").test(file);
}
export const inScope = (file: string, scope: Scope) => scope.allow.some((p) => matches(file, p)) && !scope.deny.some((p) => matches(file, p));
export function parseDevelopmentCard(content: string, file: string, repo: string): Card {
  const raw = object(JSON.parse(content),"开发卡","version name nature base target host flow tasks limits acceptance profile");
  if (raw.version !== 1) throw new InputError("开发卡 version 必须是 1");
  for (const field of ["tasks","flow"]) if (!Array.isArray(raw[field]) || !raw[field].length) throw new InputError(field+" 须为非空数组");
  if (raw.tasks.length > 1) throw new UnsupportedError("本步不支持多任务卡；第 3 步支持（须选验收并标明任务归属）");
  const order = ["开发评审", "测试", "合入", "部署", "推送"];
  for (const step of raw.flow) {
    if (step === "提交") throw new UnsupportedError("开发卡的 flow 不写提交：请改写合入，提交已由 bin/loop 交付完成");
    if (!order.includes(step)) throw new UnsupportedError("不支持 flow " + step);
  }
  if (raw.nature !== "开发" || raw.flow[0] !== "开发评审" || raw.flow.some((s: string, i: number) => i && order.indexOf(s) <= order.indexOf(raw.flow[i - 1])))
    throw new InputError("flow 须按 开发评审, 测试, 合入, 部署, 推送 的顺序且不重复");
  if (raw.flow.some((s: string) => ["部署", "推送"].includes(s)) && !raw.flow.includes("合入")) throw new InputError("flow 写部署或推送须包含合入");
  if (raw.target !== "dev") throw new InputError("target 必须为 dev，不碰 main");
  const base = text(raw.base ?? raw.target,"base"); if (base === "main" || base.startsWith("-")) throw new InputError("base 不合法或是 main");
  gitText(repo,["check-ref-format","--branch",base]);
  const baseCommit = commitOf(repo,"refs/heads/"+base,historyEnv());
  const host = raw.host ?? "pi"; if (host !== "pi") throw new InputError("host 只支持 pi");
  const profile = raw.profile === undefined ? undefined : text(raw.profile,"profile");
  const profileDefinition = profile ? readProfile(repo,baseCommit,base,profile) : undefined;
  const task = object(raw.tasks[0],"任务",profile ? undefined : taskKeys), name = text(task.name,"任务名");
  const extensions = profileDefinition ? readExtensions(task,profileDefinition.cardSchema,file,repo) : undefined;
  const test = task.test === undefined ? "无：卡未选择测试" : text(task.test, "test"), e2e = task.e2e === undefined ? undefined : parseE2e(task.e2e);
  if (raw.flow.includes("测试") && task.test === undefined && !e2e) throw new InputError("测试 flow 要求填写 test 或「无：原因」");
  if (noTest(test) && !/^无\s*[:：]\s*\S/.test(test)) throw new InputError("无测试须写原因");
  const limits = raw.limits === undefined ? {} : object(raw.limits,"limits","开发评审 测试 验收 部署");
  for (const [k,v] of Object.entries(limits)) object(v,k,"timeoutMin maxRepairs maxRecoveries");
  const ui = task.版式 === undefined ? undefined : object(task.版式,"版式","草图 页面");
  const 版式 = ui && {草图:reference(ui.草图,file,repo,"版式草图"),页面:list(ui.页面,"页面",p=>text(p,"页面"),p=>p)};
  if (版式 && (!版式.页面.length || 版式.页面.some((p:string)=>basename(p)!==p || /[\\/]/.test(p)))) throw new InputError("页面须为非空截图名清单（不含路径）");
  return { version: 1, name: text(raw.name, "name"), base, baseCommit, target: "dev", host, flow: raw.flow, after: raw.flow.filter((s: string) => order.indexOf(s) >= 2),
    tasks:[{name,prompt:reference(task.prompt,file,repo,"prompt"),scope:parseScope(task.scope),test,e2e,版式,
      proofs:task.proofs === undefined ? undefined : parseProofs(task.proofs,repo)}], limits,
    acceptance:raw.acceptance ? reference(raw.acceptance,file,repo,"acceptance") : undefined,
    ...(profile && {profile,profileDefinition,extensions})};
}
export function readCard(file: string) {
  try {
    file = realpathSync(file); const repo = realpathSync(repoRoot(dirname(file))), content = readText(file);
    return { file, repo, card: parseDevelopmentCard(content, file, repo), cardHash: digest(content) };
  } catch (e) { if (e instanceof InputError) throw e; throw new InputError(errorText(e)); }
}
