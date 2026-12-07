import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { after } from "node:test";
import { dirname, join } from "node:path";
import { prepareTypes } from "./fixture-types.mjs";

export function configureFixtureHost() {
  // 只影响本测试进程及其隔离子进程，不改宿主 shell 或 Git 配置。
  if (process.platform==="darwin" && execFileSync("/bin/sh",["-c","command -v git"],{encoding:"utf8"}).trim()==="/usr/bin/git")
    process.env.PATH=dirname(execFileSync("/usr/bin/xcrun",["--find","git"],{encoding:"utf8"}).trim())+":"+process.env.PATH;
  if (!process.env.NODE_OPTIONS?.includes("--v8-pool-size"))
    process.env.NODE_OPTIONS=[process.env.NODE_OPTIONS,"--v8-pool-size=1"].filter(Boolean).join(" ");
  if (process.features.typescript === "strip" && !process.sourceMapsEnabled && !process.env.DEV_LOOP_TEST_TYPE_CACHE && process.env.NODE_DISABLE_COMPILE_CACHE !== "1") {
    const cache = mkdtempSync(join(tmpdir(),"dev-loop-types-"));
    after(()=>rmSync(cache,{recursive:true,force:true}));
    prepareTypes(cache);
    process.env.DEV_LOOP_TEST_TYPE_CACHE=cache;
    const preload="--import="+new URL("./fixture-types.mjs",import.meta.url).href;
    process.env.NODE_OPTIONS=[process.env.NODE_OPTIONS,preload].filter(Boolean).join(" ");
  }
}
