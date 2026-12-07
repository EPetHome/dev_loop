import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

test("子进程复用同一源码的类型剥离结果，原址改写后按新代码运行", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(),"dev-loop-type-check-")));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  for (const dir of ["src","tools","test","cache"]) mkdirSync(join(root,dir));
  writeFileSync(join(root,"package.json"),'{"type":"module"}');
  const loader = join(root,"test/fixture-types.mjs"), file = join(root,"src/value.ts");
  copyFileSync(new URL("./fixture-types.mjs",import.meta.url),loader);
  const source = (n:number)=>`export const value: number = ${n};`;
  writeFileSync(file,source(1));
  writeFileSync(join(root,"src/invalid.ts"),"export const =;");
  const cache = join(root,"cache"), url = pathToFileURL(file).href;
  const {prepareTypes} = await import(pathToFileURL(loader).href);
  prepareTypes(cache);
  const probe = `import {registerHooks} from "node:module";
    let format; registerHooks({load(url,context,next) {
      const result=next(url,context); if(url===process.argv[1]) format=result.format; return result;
    }});
    const {value}=await import(process.argv[1]); console.log(JSON.stringify([value,format]));`;
  const run = ()=>JSON.parse(execFileSync(process.execPath,["--import",pathToFileURL(loader).href,"--input-type=module","-e",probe,url],{
    encoding:"utf8",env:{...process.env,NODE_OPTIONS:"",DEV_LOOP_TEST_TYPE_CACHE:cache}
  }));
  assert.deepEqual(run(),[1,"module"]);
  writeFileSync(file,source(2));
  assert.deepEqual(run(),[2,"module-typescript"]);
});
