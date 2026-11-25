import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tick } from "../src/cli/tick.ts";
import { locked, type Task } from "../src/core/store.ts";
import { identity } from "../src/infra/exec.ts";
import { fixture, getJson } from "./helpers.ts";

const status = (task: Task) => getJson(join(task.dir, "status.json"));
const minute = 60_000;

test("N5 A1 · 忙窗、重试退避和在跑工具每分钟续心跳，不追加账本", async t => {
  const f = fixture(t, {config: {tickIntervalSec: 60, retry: {delaysMin: [20, 20, 20]}}});
  const x = await f.prepare(), at = Date.now();
  const pulse = (now: number) => {
    const result = tick(x.dir, f.root, now, f.env);
    assert.deepEqual(result.errors, []);
    return result.decisions as {action: string}[];
  };
  const window = locked(x.dir, l => l.add({type: "窗口", status: "开", owner: identity()}, at));
  const verify = (start: number, duration: number, reason: RegExp) => {
    assert.match(pulse(start)[0].action, reason);
    const path = join(x.dir, "ledger.jsonl"), before = readFileSync(path), baseline = status(x);
    const otherFiles = ["task.json", "checks.jsonl", "summary.md"].map(name => join(x.dir, name));
    for (const file of otherFiles) utimesSync(file, 1000, 1000);
    for (let i = 1; i <= duration; i++) {
      const now = start + i * minute;
      assert.match(pulse(now)[0].action, reason);
      assert.equal(status(x).state, "working");
      assert.deepEqual(status(x), {...baseline, state: "working", heartbeatSec: 60, updatedAt: new Date(now).toISOString()});
      assert.deepEqual(readFileSync(path), before);
    }
    for (const file of otherFiles) assert.equal(statSync(file).mtimeMs, 1_000_000);
  };
  locked(x.dir, l => l.add({type: "窗口", ref: window.n, status: "忙"}, at));
  verify(at, 15, /窗口忙/);
  locked(x.dir, l => l.add({type: "窗口", ref: window.n, status: "闲", ending: "error", error: "fetch failed"}, at + 16 * minute));
  verify(at + 16 * minute, 15, /按退避等候重试/);
  locked(x.dir, l => l.add({type: "开始", step: "复测", owner: identity()}, at + 32 * minute));
  verify(at + 32 * minute, 15, /已有工具在跑/);
});

test("N5 A2 · 停 tick 心跳冻结，恢复首轮刷新；等本人和停止不续心跳", async t => {
  const f = fixture(t), x = await f.prepare(), at = Date.now();
  locked(x.dir, l => {
    const w = l.add({type: "窗口", status: "开", owner: identity()}, at);
    l.add({type: "窗口", ref: w.n, status: "忙"}, at);
  });
  const pulse = (now: number) => assert.deepEqual(tick(x.dir, f.root, now, f.env).errors, []);
  pulse(at);
  const checkpoint = status(x), stoppedUntil = at + 15 * minute;
  // 不调用调度，直接把测试时钟拨过停机段。
  assert.deepEqual(status(x), checkpoint);
  pulse(stoppedUntil);
  assert.deepEqual(status(x), {...checkpoint, updatedAt: new Date(stoppedUntil).toISOString()});
  locked(x.dir, l => l.add({type: "窗口", status: "闲", ending: "stop"}, stoppedUntil));
  for (const row of [{type: "疑问", text: "需要确认"}, {type: "停", result: "已停止"}]) {
    const now = stoppedUntil + minute;
    locked(x.dir, l => l.add(row, now));
    pulse(now);
    const before = status(x);
    assert.equal(before.state, row.type === "停" ? "cancelled" : "input_required");
    pulse(now); // 确认已登记等待，后续心跳不再改序号。
    const waiting = status(x);
    pulse(now + 15 * minute);
    assert.equal(status(x).updatedAt, waiting.updatedAt);
    assert.equal(status(x).seq, waiting.seq);
  }
});
