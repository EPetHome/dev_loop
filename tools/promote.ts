import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { allTasks, hasLedger, taskOf } from "../src/core/store.ts";
import { publicStatus } from "../src/core/view.ts";
import { appendJson, atomicWrite, errorText, iso, ledgerLines, lock, optionalJson } from "../src/infra/files.ts";
import { git } from "../src/infra/git.ts";
import { APP_ROOT, tasksRoot } from "../src/infra/paths.ts";

const label = "local.dev-loop.promote", devRef = "refs/remotes/origin/dev";
const gitEnv = {
  GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined, GIT_COMMON_DIR: undefined,
  GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0",
};
const runGit = (...args: string[]) => git(APP_ROOT, args, gitEnv);
const head = () => runGit("rev-parse", "--verify", "HEAD").trim();
const dirty = () => runGit("--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none") !== "";
const docPath = (p: string) => p.startsWith("docs/") || p.startsWith("issues/") || (!p.includes("/") && p.endsWith(".md"));

type Details = { blocked?: { commit: string; subject: string }; activeExecutions?: string[]; rejected?: string };
type Decision = Details & { action: "升级" | "回退" | "跳过"; from: string; to: string; cards: string[]; reason?: string };
const skip = (from: string, reason: string, details: Details = {}): Decision =>
  ({ action: "跳过", from, to: from, cards: [], reason, ...details });

function candidate(from: string, dev: string) {
  const fields = runGit("log", "--no-show-signature", "--first-parent", "--reverse", "-z",
    "--format=%H%x00%P%x00%s", `${from}..${dev}`, "--").split("\0");
  fields.pop();
  const cards: string[] = [];
  let to = from;
  for (let i = 0; i < fields.length; i += 3) {
    const [commit, parents, subject] = fields.slice(i, i + 3), [first, ...other] = parents.split(" ");
    // 仅为第二父链的祖先也不能作为起点。每一步须从生产所在的第一父链连续前进。
    if (first !== to) return;
    const reviewed = other.length === 1 && /^Merge (.+): reviewed [0-9a-f]{7}$/.exec(subject);
    if (reviewed) cards.push(reviewed[1]);
    else if (other.length || !runGit("diff-tree", "--no-commit-id", "-r", "--name-only", "--no-renames", "--ignore-submodules=none", "-z",
      first, commit, "--").split("\0").filter(Boolean).every(docPath)) return { to, cards, blocked: { commit, subject } };
    to = commit;
  }
  if (to !== from || dev === from) return { to, cards };
}

function activeExecutions(root: string) {
  return allTasks(root).flatMap(dir => {
    if (!hasLedger(dir) || !taskOf(dir).config?.lead) return [];
    const { state, executionId } = publicStatus(dir);
    return ["working", "input_required", "failed"].includes(state) ? [executionId] : [];
  }).sort();
}

function check(from: string, root: string, history: Decision[]): Decision {
  const dev = runGit("rev-parse", "--verify", `${devRef}^{commit}`).trim();
  if (dirty()) return skip(from, "生产工作区有改动");
  const target = candidate(from, dev);
  if (!target) return skip(from, "生产不在 dev 上");
  const { to, blocked } = target;
  // 只拒用被退掉的确切版本，不阻止从它经过后升到更新的合格版本。
  const rejected = history.findLast(row => row.action === "回退" && (row.rejected === dev || to !== from && row.rejected === to))?.rejected;
  if (rejected) return skip(from, `拒用提交：${rejected}`, { rejected, blocked });
  if (to === from) return skip(from, blocked ? `被提交 ${blocked.commit} 挡住` : "生产已在 dev 最新提交", { blocked });
  const active = activeExecutions(root);
  if (active.length) return skip(from, `有活动执行：${active.join("、")}`, { activeExecutions: active, blocked });
  return { action: "升级", from, ...target };
}

function rollback(from: string, history: Decision[]): Decision {
  const last = history.findLast(row => row.action === "升级");
  if (!last) return skip(from, "没有可回退的升级记录");
  if (from === last.from) return skip(from, "已在最近一次升级前的提交");
  return { action: "回退", from, to: last.from, cards: last.cards, rejected: from };
}

type LogRow = Decision & { at: string };
type Intent = { index: number; row: LogRow };

function recoverLog(file: string, pending: string) {
  const log = ledgerLines<LogRow>(file);
  const append = (row: LogRow) => {
    appendJson(file, row, log.torn);
    log.torn = false;
    log.rows.push(row);
  };
  const intent = optionalJson<Intent>(pending);
  if (intent) {
    const { index, row } = intent, recorded = log.rows[index];
    if (recorded) {
      if (JSON.stringify(recorded) !== JSON.stringify(row)) throw new Error("未完成的切换意图与日志不符");
    } else {
      const current = head();
      if (current === row.to) append(row);
      else if (current !== row.from) throw new Error(`生产 HEAD ${current} 不在待确认切换 ${row.from} → ${row.to} 的两端`);
      // 尚未切换不算成功，也不重放旧决定；照当前命令和条件重新判断。
    }
    rmSync(pending, { force: true });
  }
  return { history: log.rows, append };
}

function changeProduction(command: "检查" | "回退", root: string) {
  const file = join(dirname(root), "promote.jsonl"), pending = join(dirname(root), "promote.pending.json");
  mkdirSync(dirname(file), { recursive: true });
  // 只串行本工具的检查和回退。Git 继承锁，父进程退出也不抢在 checkout 结束前核对 HEAD。
  const unlock = lock(file, 2000);
  try {
    const { history, append } = recoverLog(file, pending);
    if (command === "检查") runGit("fetch", "--no-tags", "--no-recurse-submodules", "origin", `+refs/heads/dev:${devRef}`);
    const from = head(), result = command === "检查" ? check(from, root, history) : rollback(from, history);
    const row = { at: iso(), ...result };
    if (row.action === "跳过") {
      if (row.reason !== history.at(-1)?.reason) append(row);
    } else {
      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(row.to)) throw new Error("目标不是完整的提交号");
      atomicWrite(pending, JSON.stringify({ index: history.length, row }));
      execFileSync("git", ["checkout", "--detach", "--no-overwrite-ignore", row.to], {
        cwd: APP_ROOT, env: { ...process.env, ...gitEnv }, stdio: ["ignore", "pipe", "pipe", unlock.fd],
      });
      append(row);
      rmSync(pending, { force: true });
    }
    return row;
  } finally { unlock(); }
}

export function timerPlist(root = tasksRoot()) {
  const xml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const args = [process.execPath, import.meta.filename, "检查"].map(p => `<string>${xml(p)}</string>`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Label</key><string>${label}</string>` +
    `<key>ProgramArguments</key><array>${args}</array><key>EnvironmentVariables</key><dict>` +
    `<key>LOOP_TASKS_ROOT</key><string>${xml(root)}</string><key>PATH</key><string>${xml(process.env.PATH || "/usr/bin:/bin")}</string>` +
    `</dict><key>StartInterval</key><integer>300</integer></dict></plist>`;
}

function timer(install: boolean) {
  if (process.platform !== "darwin") throw new Error("launchd 只支持 macOS");
  const domain = `gui/${process.getuid?.()}`, service = `${domain}/${label}`;
  const file = join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
  const call = (...args: string[]) => spawnSync("/bin/launchctl", args, { encoding: "utf8" });
  const apply = (...args: string[]) => {
    const r = call(...args);
    if (r.status !== 0) throw r.error || new Error(r.stderr.trim() || r.stdout.trim() || `launchctl ${args[0]} 失败`);
  };
  const found = call("print", service);
  if (found.error) throw found.error;
  if (found.status === 0) apply("bootout", service);
  if (install) {
    atomicWrite(file, timerPlist());
    apply("bootstrap", domain, file);
  } else rmSync(file, { force: true });
  return { file, installed: install };
}

function main(args: string[]) {
  const [command] = args;
  if (args.length === 1) {
    if (command === "检查" || command === "回退") return changeProduction(command, tasksRoot());
    if (command === "安装定时" || command === "卸载定时") return timer(command === "安装定时");
  }
  throw new Error("用法：node tools/promote.ts 检查|回退|安装定时|卸载定时");
}

if (import.meta.main) {
  try { console.log(JSON.stringify(main(process.argv.slice(2)))); }
  catch (e) { console.error(JSON.stringify({ error: errorText(e) })); process.exitCode = 1; }
}
