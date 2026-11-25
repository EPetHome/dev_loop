import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Ledger } from "../src/core/store.ts";
import { assertNoFixtureProcesses, fixtureProcesses, stopFixtureProcesses } from "./fixture-cleanup.ts";
import { identity, signalProcess } from "../src/infra/exec.ts";
import { fixture, getJson, NODE, until, write, writeFixtureScript } from "./helpers.ts";
const exec = promisify(execFile);

test("N3 A4 · 未登记的开窗进程组在自检收尾全部退出", async t => {
  let base = "";
  await t.test("子进程已启动，但账本还没有登记", async t => {
    const f = fixture(t, {config: {windowStartupSec: 20}}), x = await f.prepare();
    const started = join(f.base, "launcher-started.json");
    base = f.base;
    writeFixtureScript(f.env.LOOP_LAUNCH_CMD!, "node", "setInterval(() => {}, 1000);\n");
    // 固定 A7 中 B 卡开窗与 teardown 竞争的时序。这里不让窗口登记，也不靠定长等待猜时机。
    const shim = write(join(base, "pause-launch.mjs"), `
import cp from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const spawn = cp.spawn, started = ${JSON.stringify(started)};
cp.spawn = function (command, args, options) {
  const child = spawn(command, args, options);
  if (command === process.env.LOOP_LAUNCH_CMD && child.pid) {
    fs.writeFileSync(started + ".tmp", JSON.stringify({launcher: process.pid, child: child.pid}));
    fs.renameSync(started + ".tmp", started);
    process.kill(process.pid, "SIGSTOP");
  }
  return child;
};
syncBuiltinESMExports();
`);
    const env = {NODE_OPTIONS: [f.env.NODE_OPTIONS, `--import=${pathToFileURL(shim).href}`].filter(Boolean).join(" ")};
    const tick = await f.call(["tick", "--all"], f.repo, env);
    assert.deepEqual(tick.errors, []);
    const pids = await until(base, () => getJson<{launcher: number; child: number}>(started),
      value => value.launcher > 1 && value.child > 1, started, 15000);
    await until(base, () => fixtureProcesses(base), rows => {
      const launcher = rows.find(p => p.pid === pids.launcher && p.stat.startsWith("T"));
      return !!launcher && launcher.pgid === launcher.pid && rows.some(p =>
        p.pid === pids.child && p.ppid === launcher.pid && p.pgid === launcher.pgid);
    }, "等待本次握手登记的 launcher 与 fake-launch");
    assert.equal(new Ledger(x.dir).last("子进程"), undefined);
  });
  assert.ok(base && !existsSync(base), "临时目录已删除");
  assertNoFixtureProcesses(base);
});

const running = (pid: number) => {
  try { return !execFileSync("ps", ["-p", String(pid), "-o", "stat="], {encoding: "utf8"}).trim().startsWith("Z"); }
  catch (e) { if ((e as {status?: number}).status !== 1) throw e; return false; }
};

test("N6 A8 · 两个检查目录的孤儿 worker 各归本次自检，清理一方不影响另一方", async t => {
  const left = fixture(t), right = fixture(t);
  const worker = "check-worktree/src/cli/main.ts";
  const start = async (f: ReturnType<typeof fixture>) => {
    write(join(f.base, worker), 'import {writeFileSync} from "node:fs";\nwriteFileSync("worker.pid",String(process.pid));\nsetInterval(()=>{},1000);\n');
    // 父进程退出后，工作目录不再能从命令行推断；只看相对参数的两个 worker 一模一样。
    const {stdout} = await exec(NODE, ["-e", `
const p = require("node:child_process").spawn(process.execPath, ${JSON.stringify([worker, "_worker", "tasks/task"])}, {detached:true,stdio:"ignore"});
p.unref(); process.stdout.write(String(p.pid));
`], {cwd: f.base, env: f.env, timeout: 15000});
    const pid = Number(stdout);
    assert(pid > 1);
    const owner = identity(pid);
    t.after(() => signalProcess(owner)); // 旧版红灯时也不留替身。
    const ready = join(f.base, "worker.pid");
    await until(f.base, () => Number(getJson(ready)), value => value === pid, ready);
    return pid;
  };
  const [a, b] = await Promise.all([start(left), start(right)]);
  await stopFixtureProcesses(left.base);
  assert(!running(a), "第一个检查目录的孤儿 worker 应退出");
  assert(running(b), "不能结束另一份自检的 worker");
  assert.deepEqual(fixtureProcesses(right.base).map(p => p.pid), [b]);
  await stopFixtureProcesses(right.base);
  assert(!running(b), "第二个检查目录的孤儿 worker 应退出");
  assertNoFixtureProcesses(left.base, right.base);
});
