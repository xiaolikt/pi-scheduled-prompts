# pi-scheduled-prompts

[English](https://github.com/xiaolikt/pi-scheduled-prompts/blob/main/README.md) · **简体中文**

让 Pi 按指定时间、固定间隔或 cron 计划执行提示词。可以继续当前对话、打开新会话，也可以通过 Linux 后台服务在 Pi 退出后继续运行。

```text
/sched add 15m -- 检查一下构建状态              # 每 15 分钟注入本会话
/sched add "0 9 * * 1-5" -- 写每日晨报           # 工作日 9:00 注入（5 段 cron）
/sched spawn "0 18 * * 5" -- 整理本周 changelog  # 周五 18:00 新开一个 pi 会话去跑
```

## 安装

需要 Node.js 22.19 或更高版本。安装后在已打开的 Pi 会话中执行 `/reload`。

```bash
pi install npm:pi-scheduled-prompts
```

也可以从 GitHub 安装。

```bash
pi install git:github.com/xiaolikt/pi-scheduled-prompts
```

本地开发时，克隆仓库，在 `~/.pi/agent/settings.json` 的 `extensions` 数组里加入 `scheduled-prompts.ts` 的绝对路径，保留同目录下的其他模块。请只启用一种安装方式。

## 功能

- **inject 模式**：到点把 prompt 作为真实 user 消息注入本会话；模型空闲立即执行，忙碌则排队（followUp）
- **spawn 模式**：到点新开会话执行——优先在 [Herdr](https://herdr.dev) 开一个新标签页跑交互式 pi（`herdr-app do tab.new`），没有 Herdr 则后台 `pi --print` 落日志到 `~/.pi/agent/scheduled-spawn-<sessionId>-<id>-<uid>.log`
- **background 模式**：用 Linux systemd 用户服务独立执行 `pi --print`。关闭原会话后继续运行，不继承原会话上下文。
- **spec**：`30s` / `15m` / `2h` / `1d` 间隔，或 5 段 cron（分 时 日 月 周，支持 `*` `*/n` `a-b` 列表，vixie 日/周语义）
- **持久化**：任务存在会话文件里（custom entry，不进模型上下文），`/resume` 回来继续；错过 ≤2h 的触发自动补跑一次，更久的跳到下一次
- **状态栏**：底部显示最近几个任务的倒计时
- 需要 Node.js 22.19+，使用 Pi 提供的 typebox 和 pi-tui，以及 Node 内置 SQLite。安装时须保留同目录下全部 TypeScript 文件。

## 对话式管理

直接在 Pi 对话中说“明早 07:10 提醒我检查构建，只运行一次”或“工作日早上九点新开会话生成晨报”。也可以说“列出当前任务”“暂停 s1”“恢复 s1”“删除 s1”。

| 模型工具 | 参数 |
|---|---|
| `scheduled_prompts_create` | `spec`、`prompt`、可选 `mode`（默认 inject，可选 spawn、background）、`timeoutSeconds`（默认 0，不限时）和 `verify` |
| `scheduled_prompts_list` | 无，返回当前分支及全局后台任务和 UTC 时间 |
| `scheduled_prompts_manage` | `id` 和 `action`（pause、resume、remove、run），all 只作用于当前会话的暂停和恢复 |
| `scheduled_prompts_edit` | `id`、可选 `spec`、`prompt`、`timeoutSeconds`、`verify` |
| `scheduled_prompts_logs` | `id` 和可选 `offset`，每页最近 20 条，含开始、结束、预定时间和状态 |

工具与 `/sched` 共用状态。一次性任务使用带时区的 ISO 8601 时间，请根据需要替换示例日期，例如 `/sched add 2030-01-02T07:10:00+08:00 -- 检查构建`。到期后保留记录，下一次时间为空。手动 run 不会取消原计划。inject 和 spawn 依赖原 Pi 会话保持运行。

## 用法

`/sched` 或 `/sched help` 查看全部命令：

| 命令 | 作用 |
|---|---|
| `/sched add <spec> -- <prompt>` | 添加：定时注入**本会话** |
| `/sched spawn <spec> -- <prompt>` | 添加：定时**新开** pi 会话执行 |
| `/sched background <spec> -- <prompt>` | 创建独立后台任务，ID 以 b 开头 |
| `/sched edit <id> <spec> -- <prompt>` | 修改执行时间和内容，间隔从修改时重新计算 |
| `/sched timeout <id> <秒>` | 设定执行超时，范围 0 至 604800 秒 |
| `/sched verify <id> <JSON>` | 设置验收规则，传 off 可关闭 |
| `/sched logs <id>` | 查看最近 20 条记录 |
| `/sched list` | 列出全部任务与下次触发时间 |
| `/sched run <id>` | 立即触发一次（测试） |
| `/sched pause [id\|all]` / `resume` | 暂停 / 恢复。暂停会取消尚未开始的立即执行请求 |
| `/sched rm <id>` | 删除 |

注入消息使用 `[⏰ scheduled s1 · 15m · run=<UUID>]` 前缀。每次执行的标识独立，旧消息迟到时不会被算作新任务的回复。

## 设计要点

- **注入原语**：`pi.sendUserMessage()`——idle 时直接开一轮，streaming 时 `deliverAs: "followUp"` 排队；不走终端模拟
- **持久化**：`pi.appendEntry()` 写 custom entry（不进 LLM 上下文），`session_start` / `session_tree` 时从当前分支重建（同 id 最后一条生效，`removed` 为墓碑）
- **补跑窗口**：默认 2 小时（`CATCH_UP_MS`）。pi 进程不在时不会触发；放 Herdr 标签页里进程常驻，关窗也照跑
- **spawn 回退链**：`herdr-app do tab.new --argv '["pi"]' --task …` → 失败则 `detached pi --print` + 日志文件

## 执行与恢复

- 间隔以创建时间为基准。进程休眠和会话恢复时，若保存的触发点已过期超过两小时，则跳到下一个未来时间，否则最多补一次。
- 同一任务已有排队消息或正在运行时跳过本次触发，不积压。从 0.4.7 起，跳过会写入执行历史（上次执行未结束，本次跳过），并保存推进后的下次触发时间，重载后不会补跑。同一台机器上，共享数据库的多个进程按会话、任务 ID 和计划时间去重。不同任务之间不互斥。
- 从 0.4.2 起，新建会话任务使用独立的内部 ID。不同分支各自创建的 `s1` 分开计时和记录历史。从共同祖先继承的任务保持同一身份。旧任务未发生编号冲突时保留原历史和原日志文件名。旧版已混合的历史留在数据库中，不自动归给任何分支。
- 调度期间 SQLite 争锁立即返回，保留待触发时间，约 250 毫秒后重试。其他会话调度异常在 5 秒后重新检查。初始化数据库结构时最多等待锁 250 毫秒。
- 执行结束时若数据库暂时不可写，插件每 5 秒重试，并将确定的结果和原始结束时间暂存到 `~/.pi/agent/scheduled-prompts/pending-results/`。其他进程读取历史、Pi 启动或开机恢复时也可补写。补写不会重新执行任务或检查程序。如果数据库和暂存目录都无法写入，则只能保存在内存中。
- 删除未确认送达的注入任务，会结束插件的等待记录。Pi 已接收的 followUp 消息仍可能执行。已经开始的任务会继续记录最终结果。
- `/sched resume all` 跳过过期或无效的暂停任务，报告跳过原因，继续恢复其他任务。
- `/sched list` 显示最近状态。注入以收到对应用户消息为准，用会话轮次的最后一条助手回复判断结果。发送后超过一分钟仍未确认，且会话空闲、队列为空时标记失败。
- 后台模式记录启动及进程退出结果。Herdr 子会话通过运行 ID 回报助手轮次是否完成、报错或中止。子会话必须加载同一版本插件并共享数据目录。启动时通过仅当前用户可读写的一次性文件传递超时秒数，接收方在登记数据库前开始计时。接收后不会因启动命令迟报失败再次派发。60 秒内未确认启动则记录结果未知，后续触发仍会检查标签页状态。助手正常结束不代表业务目标已达成。
- 会话任务自动触发明确提交失败且距下一次超过 30 秒时，30 秒后重试一次。模型报错、进程非零退出、启动超时等可能已经产生副作用的情况不自动重试。手动运行不重试。
- 交互式 Pi 从对应的用户消息开始计时。超时调用 Pi 的 abort，可能会影响同一轮中的其他消息。独立进程从启动计时。Linux 下超时对进程组发送 SIGTERM，主进程先退出时继续等待同组子进程，五秒后仍存活则发送 SIGKILL。已自行脱离进程组的进程不在此范围内。
- 从 0.3.0 开始，执行历史保存在 `~/.pi/agent/scheduled-prompts/tasks.sqlite`。后台任务指令也保存在此，独立后台输出保存在同目录的运行日志。历史不会在删除任务时自动清除。重叠而跳过的周期记录为一条已结束的历史。跨进程防重不保证崩溃后必定完成，也不实时同步两个已打开会话中的编辑。

## 独立后台任务

例如 `/sched background 10 7 * * * -- 生成晨报`。后台任务使用创建时的目录和 PATH，依赖用户服务环境中的 Pi 登录配置。所有会话都能按 ID 管理它。暂停或删除不打断已经提交的执行。

后台任务的编辑、删除和启动失败回滚均检查原始记录，防止旧版本覆盖其他会话的新修改。出现冲突时重新列出任务后再操作。

后台任务在同一 SQLite 事务中更新计划、写入执行记录和验收快照。写入失败会回滚，下一次恢复时仍按原计划和两小时补跑窗口处理。事务提交后若进程意外退出，无法保证外部操作已经完成，仍按结果未知处理。

### 开机恢复

在安装目录（npm 默认安装位置通常为 `~/.pi/agent/npm/node_modules/pi-scheduled-prompts`）运行 `bash install-restore.sh`，安装并启用 `pi-scheduled-prompts-restore.service`。移动安装路径后重新执行安装脚本。用 `systemctl --user is-enabled pi-scheduled-prompts-restore.service` 检查是否启用。该服务为 oneshot，正常结束后显示 inactive。用 `journalctl --user -u pi-scheduled-prompts-restore.service` 查看恢复日志。

systemd 用户管理器启动时会从 SQLite 恢复待执行的后台任务。开启 linger 的机器可在登录前启动：以当前用户运行 `loginctl enable-linger "$USER"`，可用 `loginctl show-user "$USER" -p Linger` 检查。未开启时安装脚本会给出提示，此时只有登录桌面后才会恢复。已暂停、已删除或已结束的任务不会按计划再次执行。中断的执行标记为结果未知，不自动重做。错过的触发仍遵循两小时补跑窗口。需要桌面、浏览器或交互登录的任务仍依赖相应环境。重启后使用用户服务的环境及启动脚本补充的 Node 和 Pi 路径。

### 业务验收

创建或编辑时可传 `verify` 对象。注入和 Herdr 任务在对应用户消息开始时采集验收快照，排队期间的变化不计入本次成果。独立后台任务在领取计划时采集，Herdr 回退的后台进程在启动前采集。任务正常结束后核验。失败、超时或中止的执行不会被判为通过。没有规则时显示“业务结果未验证”。日志只证明规则满足与否，应选择能反映真实业务状态的独立证据。

```text
/sched verify s1 {"file":"reports/daily.pdf"}
/sched verify s1 {"file":"result.json","jsonField":"result.status","equals":"done"}
/sched verify s1 {"file":"run.log","contains":"export complete"}
/sched verify s1 {"check":"check-export"}
/sched verify s1 off
```

- 文件路径相对任务目录，要求新建或内容变化且非空。插件比较文件内容摘要，修改时间戳或重写完全相同的内容均无法通过。如需证明同一结果是重新生成的，请在文件中加入本次运行时间或使用独立检查程序。文本和 JSON 匹配限 4 MiB。JSON 路径按点分割，比较标量的字符串形式。原内容完整保留在文件开头时，文本仅匹配新增部分。覆盖写入且前缀改变时，匹配整个新文件。
- 独立检查程序由用户事先安装在 `~/.pi/agent/scheduled-prompts/verifiers/`，需有可执行权限。只接受由字母、数字、下划线、短横线组成的名字。程序不带参数，工作目录为 verifiers，环境变量 `PI_RUN_ID` 和 `PI_RUN_STARTED_AT` 标识本次执行。应直接读取目标系统的最终状态。只有退出码 0 为通过，30 秒超时或输出超过 64 KiB 为失败。
- `scheduled_prompts_edit` 传 `verify: {}` 可移除规则。业务验收失败不会自动重做可能已经产生副作用的操作。

## 开发计划

- [x] LLM 工具：让模型自己创建/管理定时任务（`scheduled_prompts_create` 等）
- [ ] 每任务可选 `deliverAs`（steer / followUp）
- [ ] 6 段 cron + 秒级 / RRULE 子集
- [x] 执行历史、超时、编辑、独立后台调度
- [ ] spawn 模式可选 worktree 隔离
- [x] 调度回归测试（Node.js 24+ 运行 `npm test`）

## 许可证

MIT
