# 通用知识索引

- `rules/` 存放 `🟢生效` 规则，`practice/` 存放 `🟡待验证` 经验；正文放在各自的 L1 卡片里。
- 仅收跨项目、程序或测试尚未拦死的代码与产品避坑卡；写法见 `docs/写法-需求提示词与验收标准.md`，评审门槛见 `src/core/review-prompt.md`。

## 待验证经验（🟡，开发可参考，评审不凭此列必修）

- [GEN-STATE-01](practice/GEN-STATE-01.md)：涉及并发写入、状态版本、撤权/解绑、一次性票据或账号切换时
- [GEN-RECOVERY-01](practice/GEN-RECOVERY-01.md)：涉及多步落盘、升级/安装、卸载/清理或失败回退时
- [GEN-ISOLATION-01](practice/GEN-ISOLATION-01.md)：涉及批处理循环、多来源扫描、可选副作用或删除/杀进程清理时
