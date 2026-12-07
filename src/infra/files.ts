import { constants, readFileSync, writeFileSync, renameSync, mkdirSync, appendFileSync, openSync, closeSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname } from "node:path";
import { randomUUID, createHash } from "node:crypto";
export const digest = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
export const iso = (ms = Date.now()) => new Date(ms).toISOString();
export const span = (start: number, end = Date.now()) => ({startedAt:iso(start), endedAt:iso(end), durationMs:Math.max(0,end-start)});
export const readText = (path: string) => readFileSync(path,"utf8");
export const readJson = <T>(path: string): T => JSON.parse(readText(path));
export function ifPresent<T>(read: () => T): T | undefined { try { return read(); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; } }
export const optionalJson = <T>(path: string) => ifPresent(() => readJson<T>(path));
export const maybe = <T>(read: () => T) => { try { return read(); } catch { return undefined; } };
export const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
export function atomicWrite(path: string, text: string | Buffer): void {
  const temp=path+"."+randomUUID()+".tmp";
  try {
    try {writeFileSync(temp,text);} catch(e) {
      if ((e as NodeJS.ErrnoException).code!=="ENOENT") throw e;
      mkdirSync(dirname(path),{recursive:true});writeFileSync(temp,text);
    }
    renameSync(temp,path);
  } catch (e) {rmSync(temp,{force:true});throw e;}
}
export const writeJson = (path: string, value: unknown) => atomicWrite(path, JSON.stringify(value, null, 2) + "\n");
// 账本的 LF 才提交一帧；用 JSON 不可能产生的 NUL 废弃未提交尾帧，不改写历史字节。
export const appendJson=(path:string,value:unknown,torn=false)=>appendFileSync(path,(torn ? "\0\n" : "")+JSON.stringify(value)+"\n");
export function ledgerLines<T>(path:string) {
  const lines=readText(path).split("\n"),torn=Boolean(lines.pop()); return {torn,rows:lines.filter(s=>s && !s.endsWith("\0")).map(s=>JSON.parse(s) as T)};
}
export const jsonLines = <T>(path: string): T[] => (ifPresent(() => readText(path)) || "").split("\n").filter(Boolean).map(s => JSON.parse(s));
export class BusyError extends Error {}
const busy=()=>new BusyError("任务正在处理，请稍后重试");
const releaseFd=(fd:number)=>Object.assign(()=>closeSync(fd),{fd});
// 锁跟随打开的 fd；最后一个持有者退出才释放，不能 unlink 锁文件。
export function lock(path: string, waitMs = 0) {
  const mac=process.platform==="darwin";
  if (mac) {
    // Darwin 的 O_EXLOCK (sys/fcntl.h) 与 lockf 使用同一 BSD 文件锁；无竞争时不启动进程。
    const {O_WRONLY,O_APPEND,O_CREAT,O_NONBLOCK}=constants;
    try {return releaseFd(openSync(path,O_WRONLY|O_APPEND|O_CREAT|O_NONBLOCK|0x0020,0o600));}
    catch(e) {
      const code=(e as NodeJS.ErrnoException).code;
      if (code==="EAGAIN" || code==="EWOULDBLOCK") {if (waitMs<=0) throw busy();}
      else if (code!=="ENOTSUP" && code!=="EOPNOTSUPP" && code!=="EINVAL") throw e;
    }
  }
  const fd=openSync(path,"a",0o600), secs=String(Math.ceil(waitMs/1000));
  const {status,error,stderr}=spawnSync(mac ? "/usr/bin/lockf" : "flock",mac ? ["-s","-t",secs,"3"] : ["-E","75","-w",secs,"3"],
    {stdio:["ignore","ignore","pipe",fd]});
  if (status===0) return releaseFd(fd);
  closeSync(fd); if (status===75) throw busy(); throw error || new Error("不能取得文件锁："+stderr);
}
export function withLock<T>(path: string, action: () => T, waitMs = 2000): T {
  const release = lock(path,waitMs);
  try { return action(); } finally { release(); }
}
export async function underLock<T>(path:string,action:()=>Promise<T>,waitMs=0) {const release=lock(path,waitMs);try{return await action();}finally{release();}}
