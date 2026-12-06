import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite, digest } from "../infra/files.ts";

export function inputPath(dir:string,hash:string) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("输入哈希不合法");
  return join(dir,"inputs",hash+".md");
}
export function saveInputs(dir:string,{prompt,acceptance}:{prompt:string;acceptance:string}) {
  const save=(text:string)=>{
    const hash=digest(text), path=inputPath(dir,hash);
    if (!existsSync(path)) atomicWrite(path,text);
    return hash;
  };
  return {promptHash:save(prompt),acceptanceHash:save(acceptance)};
}
export function inputsByHash(dir:string,hash:string) {
  const bytes=readFileSync(inputPath(dir,hash));
  if (digest(bytes)!==hash) throw new Error("输入原文与哈希不一致："+hash);
  return bytes.toString("utf8");
}
