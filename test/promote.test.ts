import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { Ledger } from "../src/core/store.ts";
import { defaults } from "../src/infra/config.ts";
import { ledgerLines } from "../src/infra/files.ts";
import { timerPlist } from "../tools/promote.ts";
import { configureFixtureHost } from "./fixture-host.ts";

configureFixtureHost();
const source = dirname(import.meta.dirname), tool = "tools/promote.ts";
function write(file: string, text: string) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

type Fault = "kill-before-log" | "kill-after-rollback-log" | "short-write" | "kill-before-checkout";
function injectFault(fault: Fault) {
  return "data:text/javascript," + encodeURIComponent(`
import cp from 'node:child_process'; import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
const fault = ${JSON.stringify(fault)}, kill = () => process.kill(process.pid, 'SIGKILL');
if (fault === 'kill-before-checkout') {
  const exec = cp.execFileSync;
  cp.execFileSync = (bin, args, ...rest) => {
    if (bin === 'git' && args[0] === 'checkout') kill();
    return exec(bin, args, ...rest);
  };
} else {
  const append = fs.appendFileSync;
  fs.appendFileSync = (file, data, ...rest) => {
    if (typeof file !== 'string' || !file.endsWith('/promote.jsonl')) return append(file, data, ...rest);
    if (fault === 'short-write') {
      const bytes = Buffer.from(data);
      append(file, bytes.subarray(0, Math.floor(bytes.length / 2)), ...rest);
      throw new Error('ENOSPC: 写入部分日志后磁盘满');
    }
    if (fault === 'kill-before-log') return kill();
    append(file, data, ...rest);
    if (String(data).includes('"action":"回退"')) kill();
  };
}
syncBuiltinESMExports();`);
}

function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "loop-promote-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dev = join(dir, "dev"), prod = join(dir, "production & copy"), tasks = join(dir, "state", "tasks");
  const env: NodeJS.ProcessEnv = {
    ...process.env, ...Object.fromEntries(Object.keys(process.env).filter(k => /^(GIT_|LOOP_)/.test(k)).map(k => [k, undefined])),
    HOME: dir, XDG_CONFIG_HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "file",
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.test", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.test",
    LOOP_TASKS_ROOT: tasks,
  };
  const output = (bin: string, args: string[], cwd: string) => execFileSync(bin, args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const git = (cwd: string, ...args: string[]) => output("git", args, cwd);
  const head = (cwd = prod) => git(cwd, "rev-parse", "HEAD");
  git(dir, "init", "-q", "-b", "dev", "--template=", dev);
  for (const path of ["src", "package.json", tool]) cpSync(join(source, path), join(dev, path), { recursive: true });
  const commit = (subject: string) => {
    git(dev, "add", "-A");
    git(dev, "commit", "-qm", subject);
    return head(dev);
  };
  const before = commit("生产起点");
  git(dir, "clone", "-q", "--template=", dev, prod);
  git(prod, "checkout", "-q", "--detach", before);
  const ordinary = (subject: string, ...paths: string[]) => {
    for (const path of paths) write(join(dev, path), subject + "\n");
    return commit(subject);
  };
  const merge = (name: string, kind = "reviewed") => {
    const first = head(dev), second = ordinary(name, "src/fixture-card.txt");
    const tip = git(dev, "commit-tree", second + "^{tree}", "-p", first, "-p", second, "-m", `Merge ${name}: ${kind} ${second.slice(0, 7)}`);
    git(dev, "update-ref", "refs/heads/dev", tip, second);
    return tip;
  };
  const execution = (id: string, lead = true) => {
    const dir = join(tasks, id), at = new Date().toISOString(), config = defaults();
    if (!lead) delete config.lead;
    const task = { executionId: id, dir, repo: dev, baseCommit: before, name: id, createdAt: at, after: ["合入"], limits: config.limits, config };
    write(join(dir, "ledger.jsonl"), JSON.stringify({ type: "开工", n: 1, at, task }) + "\n");
    return new Ledger(dir);
  };
  const run = (command = "检查", fault?: Fault) => JSON.parse(output(process.execPath,
    [...(fault ? ["--import", injectFault(fault)] : []), join(prod, tool), command], dir));
  const logFile = join(dirname(tasks), "promote.jsonl");
  const logText = () => readFileSync(logFile, "utf8");
  const log = () => ledgerLines<{ action: string; rejected?: string }>(logFile).rows;
  return { before, prod, dev, tasks, git, head, commit, merge, ordinary, execution, run, log, logText };
}

test("A1：从 origin 拉取 reviewed 合入，升级后仍为 detached 并记卡名", t => {
  const f = fixture(t), merged = f.merge("甲");
  const result = f.run();
  assert.equal(f.head(), merged);
  assert.equal(f.git(f.prod, "branch", "--show-current"), "");
  assert.deepEqual(result, { at: result.at, action: "升级", from: f.before, to: merged, cards: ["甲"] });
  assert.ok(Number.isFinite(Date.parse(result.at)));
  assert.deepEqual(f.log(), [result]);
});

test("A2：带组长的活动执行挡住升级；合入和释放后能重试", t => {
  const f = fixture(t), merged = f.merge("甲"), l = f.execution("exec-甲");
  const wait = f.execution("exec-乙");
  wait.add({ type: "等本人", wait: "需求疑问", text: "待答复" });
  const projection = join(l.dir, "status.json");
  write(projection, '{"state":"completed"}'); // 投影落后时也按账本现算。
  const blocked = f.run();
  assert.deepEqual(blocked.activeExecutions, ["exec-乙", "exec-甲"]);
  assert.equal(blocked.action, "跳过");
  assert.equal(f.head(), f.before);
  l.add({ type: "准备好", sha: f.before });
  l.add({ type: "提交", value: { commit: merged, note: "", images: [] } });
  l.add({ type: "合入", sha: merged, result: "成功", key: "fixture" });
  l.add({ type: "释放", sha: merged, result: "成功", value: { released: true } });
  wait.add({ type: "停", result: "已停止" });
  write(projection, '{"state":"working"}');
  assert.equal(f.run().action, "升级");
  assert.equal(f.head(), merged);
});

test("A3：没有组长的旧账本和没有账本的投影不阻塞", t => {
  const f = fixture(t), merged = f.merge("甲"), old = f.execution("old-exec", false);
  old.add({ type: "等本人", wait: "需求疑问", text: "旧执行等本人" });
  write(join(old.dir, "status.json"), '{"state":"input_required"}');
  write(join(f.tasks, "no-ledger", "task.json"), '{"config":{"lead":{}}}');
  write(join(f.tasks, "no-ledger", "status.json"), '{"state":"working"}');
  assert.equal(f.run().to, merged);
  assert.equal(f.head(), merged);
});

test("A4：不能跨越 unverified 合入；回退后也不重装被挡住的同一目标", t => {
  const f = fixture(t), m1 = f.merge("甲"), m2 = f.merge("乙", "unverified"), m3 = f.merge("丙");
  const result = f.run();
  assert.equal(result.action, "升级");
  assert.equal(f.head(), m1);
  assert.equal(result.blocked.commit, m2);
  assert.match(result.blocked.subject, /^Merge 乙: unverified /);
  assert.deepEqual(result.cards, ["甲"]);
  assert.equal(f.git(f.prod, "rev-parse", "origin/dev"), m3);
  assert.equal(f.run("回退").to, f.before);
  const refused = f.run();
  assert.equal(refused.rejected, m1);
  assert.equal(refused.blocked.commit, m2);
  assert.equal(f.head(), f.before);
});

test("A5：文档、问题单和根目录 Markdown 可以和 reviewed 合入一起升级", t => {
  const f = fixture(t);
  f.ordinary("文档更新", "docs/有空格.txt", "issues/甲.md", "说明.md");
  const merged = f.merge("甲");
  const result = f.run();
  assert.equal(f.head(), merged);
  assert.deepEqual(result.cards, ["甲"]);
  assert.equal(result.blocked, undefined);
});

test("A5：普通源码提交不因标题伪装成 reviewed 合入而放行", t => {
  const f = fixture(t), blocker = f.ordinary("Merge 手工: reviewed abc1234", "src/ordinary.md");
  f.merge("甲");
  const result = f.run();
  assert.equal(result.action, "跳过");
  assert.equal(result.blocked.commit, blocker);
  assert.equal(f.head(), f.before);
});

test("源码改名到 docs 也会触碰允许目录之外的旧路径", t => {
  const f = fixture(t);
  mkdirSync(join(f.dev, "docs"));
  f.git(f.dev, "mv", "src/core/view.ts", "docs/view.ts");
  const renamed = f.commit("移动源码");
  assert.equal(f.run().blocked.commit, renamed);
  assert.equal(f.head(), f.before);
});

test("A6：生产工作区的已跟踪改动和未跟踪文件都挡住升级", t => {
  const f = fixture(t), merged = f.merge("甲"), tracked = join(f.prod, "package.json"), untracked = join(f.prod, "local.txt");
  const original = readFileSync(tracked, "utf8");
  write(tracked, original + "\n");
  assert.match(f.run().reason, /工作区有改动/);
  write(tracked, original);
  write(untracked, "本地文件\n");
  assert.match(f.run().reason, /工作区有改动/);
  assert.equal(f.head(), f.before);
  rmSync(untracked);
  assert.equal(f.run().to, merged);
});

test("A7：回退追加一行，同一版本拒用，新合入后恢复升级", t => {
  const f = fixture(t), m = f.merge("甲");
  f.run();
  const original = f.logText(), rollback = f.run("回退");
  assert.equal(f.head(), f.before);
  assert.deepEqual(rollback, { at: rollback.at, action: "回退", from: m, to: f.before, rejected: m, cards: ["甲"] });
  assert.equal(f.logText(), original + JSON.stringify(rollback) + "\n");
  const refused = f.run();
  assert.equal(refused.action, "跳过");
  assert.equal(refused.rejected, m);
  assert.equal(f.head(), f.before);
  const next = f.merge("乙"), upgrade = f.run();
  assert.equal(f.head(), next);
  assert.equal(upgrade.to, next);
  assert.deepEqual(upgrade.cards, ["甲", "乙"]);
});

test("首次升级未记账被杀仍可回退；完整回退记录不会重复补记", t => {
  const f = fixture(t), merged = f.merge("甲");
  assert.throws(() => f.run("检查", "kill-before-log"), { signal: "SIGKILL" });
  assert.equal(f.head(), merged);
  assert.equal(f.logText(), "");
  assert.throws(() => f.run("回退", "kill-after-rollback-log"), { signal: "SIGKILL" });
  assert.equal(f.head(), f.before);
  const complete = f.log();
  assert.deepEqual(complete.map(r => r.action), ["升级", "回退"]);
  assert.equal(f.run().rejected, merged);
  assert.deepEqual(f.log().slice(0, -1), complete);
  assert.equal(f.head(), f.before);
});

test("回退日志写到一半失败，检查补记拒用而不是重新安装", t => {
  const f = fixture(t), merged = f.merge("甲"), upgraded = f.run();
  assert.throws(() => f.run("回退", "short-write"), /ENOSPC/);
  assert.equal(f.head(), f.before);
  const torn = f.logText();
  assert.ok(!torn.endsWith("\n"));
  assert.deepEqual(f.log(), [upgraded]);
  const refused = f.run();
  assert.equal(refused.rejected, merged);
  assert.equal(f.head(), f.before);
  assert.ok(f.logText().startsWith(torn));
  assert.deepEqual(f.log().map(r => r.action), ["升级", "回退", "跳过"]);
  assert.equal(f.log()[1].rejected, merged);
});

test("普通跳过写坏尾行也不妨碍用旧记录回退", t => {
  const f = fixture(t);
  f.merge("甲");
  const upgrade = f.run();
  assert.throws(() => f.run("检查", "short-write"), /ENOSPC/);
  const torn = f.logText();
  assert.ok(!torn.endsWith("\n"));
  const back = f.run("回退");
  assert.equal(f.head(), f.before);
  assert.ok(f.logText().startsWith(torn));
  assert.deepEqual(f.log(), [upgrade, back]);
});

test("切换前中断，后续检查不重放旧决定", t => {
  const f = fixture(t);
  f.merge("甲");
  assert.throws(() => f.run("检查", "kill-before-checkout"), { signal: "SIGKILL" });
  assert.equal(f.head(), f.before);
  f.execution("exec-新开工");
  const blocked = f.run();
  assert.deepEqual(blocked.activeExecutions, ["exec-新开工"]);
  assert.equal(f.head(), f.before);
  assert.deepEqual(f.log(), [blocked]);
});

test("A8：连续三次检查同一原因，只记一行", t => {
  const f = fixture(t);
  const first = f.run();
  assert.equal(first.action, "跳过");
  assert.equal(f.run().reason, first.reason);
  assert.equal(f.run().reason, first.reason);
  assert.deepEqual(f.log(), [first]);
});

test("A9：生成当前用户的定时项内容，不调用 launchctl", () => {
  const plist = timerPlist("/tmp/任务&<根>/tasks");
  assert.match(plist, /<key>Label<\/key><string>local\.dev-loop\.promote<\/string>/);
  const args = [process.execPath, join(source, tool), "检查"].map(p =>
    `<string>${p.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</string>`).join("");
  assert.ok(plist.includes(`<key>ProgramArguments</key><array>${args}</array>`));
  assert.match(plist, /<key>StartInterval<\/key><integer>300<\/integer>/);
  assert.match(plist, /<key>LOOP_TASKS_ROOT<\/key><string>\/tmp\/任务&amp;&lt;根&gt;\/tasks<\/string>/);
});

test("生产提交只在第二父链上，或已经领先 dev，都不能升级", t => {
  const f = fixture(t), merged = f.merge("甲");
  f.git(f.prod, "fetch", "-q", "origin", "dev");
  const side = f.git(f.prod, "rev-parse", `${merged}^2`);
  f.git(f.prod, "checkout", "-q", "--detach", side);
  assert.equal(f.run().reason, "生产不在 dev 上");
  assert.equal(f.head(), side);
  f.git(f.prod, "checkout", "-q", "--detach", merged);
  f.git(f.dev, "update-ref", "refs/heads/dev", f.before, merged);
  assert.equal(f.run().reason, "生产不在 dev 上");
  assert.equal(f.head(), merged);
});
