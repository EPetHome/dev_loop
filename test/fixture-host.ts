import { execFileSync } from "node:child_process";
import { dirname } from "node:path";

export function configureFixtureHost() {
  // 只影响本测试进程及其隔离子进程，不改宿主 shell 或 Git 配置。
  if (process.platform==="darwin" && execFileSync("/bin/sh",["-c","command -v git"],{encoding:"utf8"}).trim()==="/usr/bin/git")
    process.env.PATH=dirname(execFileSync("/usr/bin/xcrun",["--find","git"],{encoding:"utf8"}).trim())+":"+process.env.PATH;
  if (!process.env.NODE_OPTIONS?.includes("--v8-pool-size"))
    process.env.NODE_OPTIONS=[process.env.NODE_OPTIONS,"--v8-pool-size=1"].filter(Boolean).join(" ");
}
