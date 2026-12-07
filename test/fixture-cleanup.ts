import { execFile, spawnSync } from "node:child_process";
import { basename, isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const ownerKey = "DEV_LOOP_FIXTURE_OWNER";
const ownerId = (base: string) => Buffer.from(base).toString("base64url");
export const fixtureOwner = (base: string) => ({[ownerKey]: ownerId(base)});

const psOptions={encoding:"utf8" as const,maxBuffer:32*1024*1024};
const tableArgs=["-axww","-o","pid=,ppid=,pgid=,stat=,command="];
const envArgs=[process.platform==="darwin" ? "-axwwE" : "axwwe","-o","pid=,command="];
const psAsync=promisify(execFile);
async function scan(args:string[]) {
  try {return (await psAsync("ps",args,psOptions)).stdout.split("\n");}
  catch(e) {throw new Error(`自检无法读取进程表：${(e as NodeJS.ErrnoException).code || "ps 失败"}`);}
}
function ps(args: string[]) {
  const result = spawnSync("ps", args, psOptions);
  // 带环境的扫描只提取归属标记，不把宿主环境带进诊断。
  if (result.status !== 0) throw new Error(`自检无法读取进程表：${result.error?.message || result.status}`);
  return result.stdout.split("\n");
}

function processTable(plain=ps(tableArgs),environment=ps(envArgs)) {
  const rows = plain.flatMap(line => {
    const row = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    if (!row || row[4].startsWith("Z")) return []; // 僵尸已退出，没有可结束的命令。
    const [, pid, ppid, pgid, stat, command] = row;
    return [{pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), stat, command}];
  });
  const marker = new RegExp(`(?:^|\\s)${ownerKey}=([\\w-]+)(?=$|\\s)`);
  const marked = new Map(environment.flatMap(line => {
      const row = line.match(/^\s*(\d+)\s+(.*)$/);
      return row && marker.test(row[2]) ? [[Number(row[1]), row[2]] as const] : [];
    }));
  return rows.map(row => {
    const full = marked.get(row.pid);
    const owner = full?.startsWith(row.command + " ") ? marker.exec(full.slice(row.command.length))?.[1] : undefined;
    return {...row, owner};
  });
}

type ProcessRow = ReturnType<typeof processTable>[number];
function scope(base: string, table: ProcessRow[]) {
  if (!isAbsolute(base) || !/^dev-loop-test-[a-zA-Z0-9]{6}$/.test(basename(base))) throw new Error(`非测试临时目录：${base}`);
  const id = ownerId(base), children = table.filter(p => p.pid !== process.pid && (!p.owner || p.owner === id));
  const owned = new Set(children.filter(p => p.owner === id).map(p => p.pid));
  // 有些系统进程不显示环境；已有归属的独立组和子进程仍可核对。
  const groups = new Set(children.filter(p => owned.has(p.pid) && p.pid === p.pgid).map(p => p.pgid));
  for (let size = -1; size !== owned.size;) {
    size = owned.size;
    for (const p of children) if (owned.has(p.ppid) || groups.has(p.pgid)) owned.add(p.pid);
  }
  return table.filter(p => owned.has(p.pid));
}

export const fixtureProcesses = (base: string) => scope(base, processTable());

function kill(pid: number) {
  try { process.kill(pid, "SIGKILL"); }
  catch (e) {
    const {code}=e as NodeJS.ErrnoException;
    // macOS 进程组在扫描与发信号间全退出时可能返回 EPERM；下一轮重新核对归属，仍存活则最终报残留。
    if (code!=="ESRCH" && !(pid<0 && process.platform==="darwin" && code==="EPERM")) throw e;
  }
}

export async function stopFixtureProcesses(base: string) {
  let deadline:number|undefined;
  for (;;) {
    // 归属扫描不阻塞同文件其他真实 worker 的收报；没有本用例归属标记时不重复读取纯进程表。
    const environment=await scan(envArgs), ownedMarker=new RegExp(`(?:^|\\s)${ownerKey}=${ownerId(base)}(?=$|\\s)`);
    const table=environment.some(line=>ownedMarker.test(line)) ? processTable(await scan(tableArgs),environment) : [];
    const targets=scope(base,table);
    if (!targets.length) return;
    // 进程表在高负载下可能读得慢，不能在给已核对归属的首批进程发信号前就耗尽退出时限。
    if (deadline!==undefined && Date.now()>=deadline) throw residualError(targets);
    const owned = new Set(targets.map(p => p.pid));
    for (const pgid of new Set(targets.map(p => p.pgid))) {
      const group = table.filter(p => p.pgid === pgid);
      // 不结束同时有非本用例成员的组（如 Node 测试运行器所在的组）。
      if (pgid > 1 && group.every(p => owned.has(p.pid))) kill(-pgid);
      else for (const p of group.filter(p => owned.has(p.pid))) kill(p.pid);
    }
    deadline ??= Date.now()+2000;
    await delay(15);
  }
}

const residualError = (rows: ProcessRow[]) => new Error(`自检遗留进程：\n${rows.map(p => `${p.pid} (组 ${p.pgid}) ${p.command}`).join("\n")}`);
export function assertNoFixtureProcesses(...bases: string[]) {
  if (!bases.length) return;
  const table = processTable(), residual = new Set<ProcessRow>();
  for (const base of bases) {
    scope(base, table).forEach(p => residual.add(p));
    // 命令行的完整目录仅作最后查漏，不据此给未确认归属的进程发信号。
    const path = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const token = new RegExp(`(?:^|[\\s'"=])(?:file://)?${path}(?=$|[/\\s'"])`);
    table.filter(p => p.pid !== process.pid && token.test(p.command)).forEach(p => residual.add(p));
  }
  if (residual.size) throw residualError([...residual]);
}
