import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { Ledger, locked } from "../src/core/store.ts";
import { changedPromptRunner, deliver, fixture, write } from "./helpers.ts";

// 11-25 截止合入成功的事实形状：N4 是显式合入、N5 是窗口意图且回执未送达。
// 原 SHA 和路径在独立仓库中换成临时收货；保留原绑定键，测试不读取用户账本。
const history = [
  {name: "N4", key: "3214448a358b8b5e8befa2c823ce2d4d2dc88ac627fa02107489dfaa01e591de"},
  {name: "N5", key: "7d327895151deaf29d5e074ae802cda32281fa72ca6441059640b897dcba8291", intent: 70}
];

test("N6 A4 · N4/N5 合入成功截点的旧绑定不触发复测或开窗", async t => {
  const f = fixture(t), run = changedPromptRunner(f);
  for (const {name, key, intent} of history) await t.test(name, async () => {
    const card = write(join(f.repo, `${name}.json`), JSON.stringify({...f.raw, name}));
    const {taskDir: dir, executionId} = await f.call(["启动", card]);
    await f.call(["准备", executionId]);
    const {worktree} = new Ledger(dir).task;
    write(join(worktree, "src/app.txt"), "historical delivery\n");
    const {commit: sha, tree} = deliver(dir);
    locked(dir, l => {
      l.add({type: "完成", sha, key, boundTree: tree});
      if (intent) l.add({type: "窗口", status: "忙"}); // 原进程在回放时不登记。
      const start = l.add({type: "开始", step: "合入", sha, key, intent});
      l.add({type: "合入", step: "合入", sha, key, intent, ref: start.n, result: "成功"});
    });
    const result = await run(["tick", executionId]);
    assert.deepEqual(result.errors, []);
    assert(!result.decisions.some((r: {action: string}) => /启动(复测|评审|开窗口)/.test(r.action)));
    const query = (await run(["查询", executionId])).executions[0];
    assert.equal(query.loop.phase, "已合入");
  });
});
