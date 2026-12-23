# Swarm V4.1 · 任务浮标与 S1 监督

范围：T01–T20，基线 `228c8ec`。本版不自动唤醒会话、调用模型、修订规则、重新派单、重启或回写业务。Pi Web 负责展示与监督，不接管执行权。

## 入口与安全边界

- T01–05：保留原 Swarm 分派、并发及试跑；`NEXT_PUBLIC_SWARM_V41=0` **构建并重启**回到原入口，不挂全局浮标、汇总轮询和后台巡检。`PI_WEB_SWARM_S1=0` 重启可单独停用监督服务，前端仍可用原会话控制。现有账号监督记录保留。未设置主机私有 `PI_WEB_SESSIONS_ROOT` 时不开放 S1。
- T06–12：在管理员作业台 Assistant 的可拖动浮标切换当前会话、全部任务、异常。原工具栏 Swarm 按钮仍只控制当前会话。收起浮标不暂停；暂停派发不终止已启动会话。切换登录名清空全局视图。汇总 `GET /api/swarm/overview` 只读当前账号任务库摘要，绝不从汇总调用原调度 GET、initialize、claim、recover 或读取消息。子会话已回复不代表业务验收。
- T13–15：默认 S0。在全部任务注册固定精细标注批次进入 S1，关联当前已保存的主会话或无会话注册。仅支持本人代码区 `agentSMark-astra/media/prod413/{progress,health}.json`，不接受自定义路径、命令或收件人。注册不会启动 batch 或 watch。解除监督会清除该注册与提醒，不改业务数据。切换前请确认取消的是监督而非业务本身。
- T16–17：账号私有 `swarm-v41.sqlite` 位于会话目录的上级，存订阅、最近一次摘要、未解除事件、最近 60 条已解除事件、至多 256 条分工已读标记，不保存图片或模型凭证。异常恢复后再发生是新事件；确认只改已读状态。邮件默认关闭，只通知开启后的新增阻断、退出、停滞、监控失联或结束待复核事件，不追发历史。固定系统 `feedmail-send`，只用白名单登录名；阻断使用 `job_failed`，其他状态使用 `digest_daily` 的批次状态摘要。投递前先登记，同一轮合并一次；进程在投递中退出则显示结果不明，不自动再发。白名单和额度由管理员维护。
- T18–20：Pi Web 启动时只恢复已注册的监督，运行期间每 15 秒读一次小快照。未注册的业务任务不轮询；关浏览器不影响巡检。服务停机期间无法发信，重启只核对当前状态，不能补获停机期间已经解除的短时事件。监控未更新超过 60 秒显示失联，不判定执行器已退出。`FINISHED_WITH_REVIEW` 保留待审语义。异常、损坏或忙碌的分工库显示部分结果，下一轮重新读取。批次不能从这里审批、补交或自动恢复。

## 验收与回退

- `node --experimental-strip-types --test 'lib/swarm*.test.mjs' 'lib/workspace*.test.mjs' 'components/ChatInput.swarm.test.mjs'`：基线 53 项；本版包含只读隔离、变更/损坏/超限、重复注册、重启、模拟邮件等测试。不会发送真实邮件。
- `node_modules/.bin/tsc --noEmit --incremental false`；`NEXT_PUBLIC_SWARM_V41=1 npm run build`。生产构建必须在隔离工作树执行，不覆盖正在提供服务的 `.next`。
- `node e2e/swarm-control.mjs`、`node e2e/swarm-position.mjs` 需要本机 esbuild、Playwright 和 Chromium。`node e2e/swarm-production.mjs` 直接验证完成构建，使用临时根和本地回环端口；可通过 `SWARM_CHROMIUM_LIBS` 指定 Chromium 动态库目录。模拟账号和数据不接触线上业务，截图在 `../media/swarm-v41/`。
- 定向扩展回归 180 项：基线和 V4.1 同为 172 通过、8 失败标记（AppShell 删除/URL/工作区测试与 web-admin-scope 的 cookie 测试）。不把已知失败记为通过。
- 上线先确认共享服务没有在途任务，保存旧 `.next` 及提交号，再启用新构建。检查工作台、版本化静态资源、登录后浮标及 `/api/swarm/overview` 的 `version: 4.1`。异常则停新版本并换回旧构建，不恢复或重写 `.tasks.sqlite`、会话或标注库。线上首次登录不会自动注册任何批次。
