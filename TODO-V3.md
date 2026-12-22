# pi-web 工作台 · 活动台账

基线 main 2c652af，独立克隆 code/home/pi-web-v3，分支 feature/pi-web-workspace-v3。未经用户验收与明确授权，不暂存、不提交、不部署。原仓未跟踪的 shot_tmp.mjs 不动。

- [x] T00–03 已确认 Git 状态、标签与基线。SessionSidebar / ChatInput / ChatWindow / session-folders / plan-send / ui-state 共 112 通过、5 失败：tooltip、MCP、弹窗、历史分组、引用分支。对照失败名而非总数。
- [x] T04 兼容策略：旧标题保守视为手动；按需新增来源字段，不批量改写。正式上线前由授权管理员停调度、按账户备份 *.plan.json、UI 归属、Session 与个人配置到受控目录，校验数量和恢复演练；严禁进仓。回滚先停队列，核对已发送 ID，禁止恢复旧 waiting 导致重复发送；按需恢复元数据后再起旧版本。开发不复制真实会话。
- [ ] T05 凭据轮换、临时凭据与副本清理由管理员完成。
- [x] 01 sidebar-msg：T10–13 已实现 msg、相对时间和运行状态；新会话使用草稿键与真实 ID 对应，不再按同目录猜测。T14–15 保留父子树；26 项侧栏测试及实际行组件预览。大规模列表压测尚未执行。
- [x] 02 plan-redesign：T20–21、24–26 单输入区、北京时间、暂停与恢复、历史重排。收起面板保留调度，暂停后恢复时过期项标记 missed，不补发；新建时默认下一个整点。清空只删除等待项。
- [x] 03 plan-ai-title：T22–23 保存后异步生成，生成请求不带历史或工具，失活/失败时保留首行。正文变化、已手改或已结束会拒绝过时回写。单进程内同步校验，不提供跨进程锁。
- [x] T27–28 隔离验收：tsc --noEmit --incremental false、git diff --check 均通过。扩展原测试加 plan-route、session-title、session-title-plan 得 132 通过、原 5 项失败；独立 hook 测试 43/45，2 项基线同样失败。改动 TS 定向 ESLint 无 error，仍有 warnings。
- [x] Playwright 组件预览：code/home/media/pi-web-v3/preview.html，复现脚本 code/home/verify-v3.cjs。桌面 1080px、手机 375px，实际 ChatInput、PlanBar 和 SessionItem，模拟回调；验证新增、改名、时间快捷项、暂停恢复、历史重排、聊天草稿和北京跨日。首版时间展开裁切，已修复并断言可见。图片 desktop.png、editor.png、mobile.png。离线文件无真实模型、持久化及定时执行。
- [ ] 上线前：正常授权登录后，实测活跃会话模型标题、重启后调度和端到端只发送一次；大列表、移动端完整侧栏和两个标签同目录乱序创建。没有执行生产部署、next build 或全量 npm test。
- [x] T16/T29 用户已验收并授权提交部署。01 9681cc8；02 7d3e943（单独导出复测 tsc、18/18）；03 随本台账提交。合计专项 58/58。发布状态以实际运行版本为准。

## 后续（未开始）
04 session-orchestrator: T30–39 主会话、持久化作业、重启恢复；05 worker-scheduler: 跨父会话按端点限流、队列租约、预算、幂等；06 annotation-dashboard: T40–49 标注任务、复核、人工作品保护、吞吐质量对照。复用已有 Ultra 与标注工具，不提高现有限额。
