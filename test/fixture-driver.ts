import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

// 顺序编排复用同一个真实 CLI 宿主进程；并行核对和需要独立 exit 的用例仍使用 fixture.cli。
export function cliDriver(cwd:string,env:NodeJS.ProcessEnv,entry?:string) {
  let child:ChildProcess|undefined, preload:string|undefined, busy=false;
  const close=async()=>{
    if (!child) return;
    const current=child;child=undefined;
    if (current.connected) current.disconnect();
    if (current.exitCode===null && current.signalCode===null) await once(current,"exit");
  };
  const run=async(args:string[],dir:string,overrides:NodeJS.ProcessEnv)=>{
    if (busy) throw new Error("夹具 CLI 正在处理另一条命令");
    busy=true;
    try {
      if (preload!==env.NODE_OPTIONS) await close();
      if (!child?.connected) {
        preload=env.NODE_OPTIONS;
        child=spawn(process.execPath,[fileURLToPath(new URL("./fixture-cli.ts",import.meta.url)),"serve",...(entry ? [entry] : [])],
          {cwd,env,stdio:["ignore","ignore","inherit","ipc"]});
      }
      const current=child;
      return await new Promise<any>((resolve,reject)=>{
        const clean=()=>{clearTimeout(timer);current.off("message",reply);current.off("exit",exited);current.off("error",failed);};
        const failed=(e:Error)=>{clean();reject(e);};
        const exited=(code:number|null,signal:NodeJS.Signals|null)=>{child=undefined;failed(Object.assign(new Error("夹具 CLI 退出"),{code,signal}));};
        const reply=(r:any)=>{clean(); if (r.error) reject(Object.assign(new Error(r.error.raw),{code:1,stderr:JSON.stringify({error:r.error})}));else resolve(r.value);};
        const timer=setTimeout(()=>{current.kill();failed(new Error("夹具 CLI 响应超时"));},15000);
        current.once("message",reply).once("exit",exited).once("error",failed);
        current.send({args,dir,env:Object.entries({...env,...overrides})},e=>{if(e) failed(e);});
      });
    } finally {busy=false;}
  };
  return {run,close,get busy(){return busy;}};
}
