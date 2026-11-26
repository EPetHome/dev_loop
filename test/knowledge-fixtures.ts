import { join } from "node:path";
import { write } from "./helpers.ts";

export const receiptText = (hit = "无", gap = "无") => `## 规则回执\n- 命中规则：${hit}\n- 规则缺口：${gap}\n`;
export function ruleText(id: string, {globs = ["src/**"], types = ["后端"], status = "🟢生效", extra = ""} = {}) {
  return `---\nid: ${id}\ncardTypes: ${JSON.stringify(types)}\nglobs: ${JSON.stringify(globs)}\nstatus: ${status}\nupdatedAt: 2026-11-26\n---
## 触发场景
触发 ${id}。
## 反模式
错例-${id}：丢弃原值。
## 正确做法与豁免边界
正文-${id}：保留原值。不得直接覆盖。
## 核对方式
读取交付结果，核对数据仍存在。
## 出处与验证记录
本地替身复现。
${extra}`;
}
export const knowledgePath = (repo: string, p: string) => join(repo,"docs/knowledge",p);
export const writeProfile = (repo: string, value: unknown) => write(knowledgePath(repo,"profiles.json"),JSON.stringify({profiles:{后端:value}}));
export function writeRule(repo: string, id: string, cfg?: Parameters<typeof ruleText>[1]) {
  const path = `${cfg?.status === "🟡待验证" ? "practice" : "rules"}/${id}.md`;
  return write(knowledgePath(repo,path),ruleText(id,cfg));
}
export const writeIndex = (repo: string, ...ids: string[]) => write(knowledgePath(repo,"index.md"),
  "# 项目知识\n" + ids.map(id=>`- [${id}](rules/${id}.md)：索引-${id}\n`).join(""));
