# Agent DB · 家有朝朝

只记录可安全公开的工程上下文。使用方法：先读「当前状态」「踩坑」，只从日志找与本次修改相关的记录。

## 当前状态
- 代码基线：`v1.22.0`（待发布）。静态 iPhone PWA，默认本机存储，可选 Cloudflare Worker/D1 密文同步。独立云端普通日程入口已开启，绑定后可选存入云端。部署从 `main` 通过 GitHub Actions 发 `site/` 到 GitHub Pages。架构参见 [README](../README.md)，最新代码和部署记录优先。
- 记录以本地自然日归组，不重写旧事件时间；跨午夜睡眠按各日分摊。
- 今日擦脸是独立的每日四次未定时计数，可撤销；维生素 K1 按日程展示，不是常驻卡。
- 洗澡到期后保留至勾选，实际勾选日加三天再次出现；不是预排固定日历系列。
- 普通日程在首页和照护页提前一天预告，逾期按原约日持续待确认，不自动顺延或按天推送。

## 踩坑与验证手册
- **提醒与实际执行分开**：站内到期卡不会跟着改动以前创建的 iPhone 提醒事项。遇到旧提醒先确认来源，不擅自删除。部署成功不是锁屏提示或手机同步验证。
- **别用批量迁移解决展示口径**：日分组改变可能让旧日汇总数字移动，先用同一历史事件跨午夜前后对比，不删除重导。并发记录和撤销用合成数据覆盖，不能以同一分钟就当重复。
- **测试入口**：推荐 Node 24（含 `node:sqlite`）。根目录无锁文件，用 `npm install --no-package-lock --ignore-scripts --no-audit --no-fund`，缺浏览器时运行 `npx playwright install chromium`。用 `npm test` 串行跑安全基线，或分跑 `npm run test:unit`、`npm run test:service`、`npm run test:ui`。脚本清单、排除原因和失败文件见 [运行器](../tools/run-tests.mjs) 输出。Worker 协议与批量同步用运行器提供的临时服务，勿直接连现有服务。发布后分开确认 Actions、页面版本和真机。

- **静态护栏与发布**：`npm run check:guard` 只读检查 JS/MJS 语法、三处版本、SW 预缓存路径（含大小写）、修订号空占位行及 `site/js/` 零静态循环依赖（亦可单跑 `npm run check:deps`）。`npm run verify` 先跑护栏，再跑 `npm test`。面向 main 的 PR、main 推送和手动 CI 在 verify 后单跑缺陷套件。main 的 `site/**` 推送或手动重发 main 时，发布工作流独立重跑 verify，成功才允许写入 gh-pages。清单中的图标也须随源码提交，缺失会在发布任务的图标生成步骤前被拦截。
- **已知缺陷**：阶段 0 的 15 项已知缺陷已全部迁入默认 `npm test`（all）的必过安全基线脚本，单独运行 `npm run test:defects` 当前报告 0 项剩余（退出 0）。后续若新增缺陷复现项，按 JSON 给出来源、当前缺陷、安全目标、复现命令和证据；修复后反转断言迁入必过回归并同步维护白名单。

## 变更日志（新在前）
### 2027-01-01 · 阶段 4 PR-2：D1 0003 推送表、push_at 投影与设备订阅 API（默认关闭，item 33，四轮跨模型终审 PASS）
- **三轮盲审收尾（1 P1 + 1 P2 → 全修）**：① **P1（英文词边界绕过）**：`push-time.mjs` 另在保留空白的 NFKC 文本（仅去零宽）上检测 `EXTRA_SENSITIVE_PUSH_RE` 与 URL/令牌正则，确保 `MRI scan`/`Book MRI`/`CT scan`/`Ｂｏｏｋ　ＭＲＩ` 均安全回退兜底，同时保留 `contact`、`取快递` 正常显示；② **P2（`revokeDevice` 回读竞态）**：`revokePushForDeviceStatements` 同步更新 `push_subscriptions.last_mutation_id = lastMutationId`，且 `settings`/`unsubscribe` 回读另校验预期 `state` 与 `enabled`（不符严格返回 `409`），补真实并发 `revokeDevice` 回归测试。修后 5 个推送/日程测试文件 **47/47 通过**（0.47s），`npm run check:guard` 与 `git diff --check` 通过。
- **二轮盲审收尾（1 P1 + 3 P2 → 全修）**：① **P1（锁屏文案兜底）**：`push-time.mjs` 补齐裸域名路径链接（含全角归一化）、`mailto:`、含 `+/=` 的长 Base64 密钥串，以及 `验血`/`血糖`/`MRI` 等医疗检查词（`ct`/`mri` 加词边界防误伤 `contact`），正常日常标题（`取快递`/`整理书架`/`买菜`/`买苹果/香蕉`）保持直白醒目；② **P2-1（批次外回读竞态）**：`confirm`/`settings`/`unsubscribe` 均按 `last_mutation_id = ?mutId` 回读，若被并发覆盖找不到行则严格返回 `409`，不伪造默认 `prefRev: 0` 或 `active: true`；③ **P2-2（全链路白名单）**：拒绝 `GET push/me` 查询参数、嵌套 `subscription`/`keys` 未知字段及直接服务调用中的任何未知字段（含 `nowMs`，一律 400）；④ **P2-3（同端点 `active` 完整三元组幂等）**：仅 `endpoint + p256dh + auth` 完全一致才幂等返回 `active`（不覆写、不发挑战），密钥变更返回 `409 endpoint_keys_changed`（`该订阅密钥已变更，请先停用旧提醒后重新开启`）。修后 `node --test --test-timeout=60000` 跑 5 个推送/日程测试文件 **46/46 通过**（0.48s），`npm run check:guard` 与 `git diff --check` 通过。
- **一轮盲审修复（Codex GPT-6.3 high BLOCK → 全修）**：
  - **P1-1（退订 `pref_rev` 回退）**：`unsubscribeDevicePush` 改用 SQL 原子 `pref_rev = pref_rev + 1` 并回读最新 `pref_rev`/`generation`（`updateDevicePushSettings` 同改为 `pref_rev = pref_rev + 1`），防止并发递增后版本回退误关新订阅。
  - **P1-2（锁屏文案清洗）**：`formatPushMessage` 在保留普通日程直白醒目文案（如 `取快递 · 2027-01-15 15:00`）的同时，基于 NFKC/去零宽规范化额外拦截 URL（`http(s)://`、`www.`）、令牌（`cdev1_`/`cag1_`/`brs1_`/`agenda1_` 与长凭证串）及扩充医疗关键词（`抽血`/`化验`/`血常规`/`复诊` 等，英文 `ct` 加词边界防误伤 `contact`）；命中时定时回退为 `北京时间 HH:mm 日程提醒（点开查看）`，全天回退通用兜底。
  - **P1-3（禁体透传 `nowMs`）**：`router.mjs` 所有 `/v1/cloud-agenda/push/*` POST 入口严格白名单校验并拒绝未知字段（含 `nowMs: 42` 返回 400）；`push-subscriptions.mjs` 统一改为仅从可信 `deps.clock()`/`Date.now()` 取时，彻底消除请求体伪造时间戳。
  - **P1-4（D1 BLOB 兼容）**：新增 `toUint8Array()` 兼容 Cloudflare D1 返回普通 `number[]`（逐项校验 `0..255` 整数），修复 `decryptSubscription` 在真实 D1 上抛 `invalid_sub_box` 的隐患。
  - **P2-1（真实 P-256 公钥校验）**：`validateSubscriptionInput` 改为异步并调用 WebCrypto `importKey('raw', ..., { name: 'ECDH', namedCurve: 'P-256' })` 拒绝全零或非曲线点；测试改为真实生成 P-256 公钥。
  - **P2-2（过期 `verifying` 占坑回收）**：`subscribeDevicePush` 在同批 `upsert` 前原子回收其他设备上 `state='verifying' AND challenge_until <= nowMs` 的占坑行（置 `expired` 并清密文/挑战），未过期或 `active` 仍严格返回 409。
  - **P2-3（同端点幂等保护与返回前复查）**：已 `active` 同端点重试走独立只写限流审计路径，发送失败绝不清空既有 `active` 订阅；发送完成后复查最新 `generation`/`state`，若期间被退订/撤权则抛 `409 generation_conflict`，不再误返 `verifying`。
  - **P2-4（命中 `ix_device_open` 稀疏索引）**：4 处设备待发投递清理 SQL 均显式补齐 `AND state IN ('pending', 'sending') AND (state = 'pending' OR dispatch_at IS NULL)`，经 `EXPLAIN QUERY PLAN` 断言命中 `ix_device_open`。
- **范围与红线**：基于 `688452d1`（`origin/main`），工作分支 `feat/stage4-pr2-push-schema-api`（已合入 `origin/main @ 2bc3fe6` 含 PR #43）。仅改动独立日程后端与测试，零 `site/**`、`sync/worker/**`、`server/**` 或预存未跟踪 `package-lock.json` 改动；零生产迁移/Secret/Cron/部署。
- **D1 迁移（`agenda/migrations/0003_cloud_push.sql`）**：为 `events` 增补可空 `push_at` 与稀疏索引 `ix_event_due`；新建 `push_subscriptions`（含 `endpoint_hash UNIQUE`、`sub_box BLOB`、`key_id`、`vapid_id`、`generation`、`pref_rev`、`state`、`enabled`、`enabled_at`、`challenge_hash`、`challenge_until`、`failures`、`next_allowed_at`、`last_success_at`、`last_error`、`last_mutation_id`、`updated_at` 及严格 `CHECK`；按所有者决策去掉 `quiet_start`/`quiet_end`/`mute_until`/`display`）与 `push_deliveries`（含 `ix_retry`、`ix_lease`、`ix_device_open`、`ix_gc` 四条稀疏索引）。不切换外键开关。
- **验证与遗留（修后复跑）**：Windows Node v24.22.1（合成数据 + 内存 `node:sqlite`）。`node --test --test-timeout=60000` 跑 5 个云端日程/推送测试文件 **47/47 通过**（推送 14/14、日程 33/33）；`npm run check:guard` 通过（三处 `1.22.0`、70 项预缓存、0 环）；`git diff --check` 通过。一轮修后曾全量复跑 `npm run verify` **41/41 通过**（139.04s）、`npm run test:defects` 0 项剩余。未运行 `tsc -p jsconfig.json`、workerd、远端 D1、Linux CI 或真机验证；Web Push RFC 8291/8292 发送器、Cron Trigger 留 PR-3，前端界面与 SW 留 PR-4。

### 2027-01-01 · 阶段 4 PR-1（item 32，P0-11 旧临时推送隔离，v1.22.0）
- 客户端隔离完成，以本版为阶段 4 回退基线，回退不得恢复旧上传。`site/config.js` 移除默认地址，`site/js/{push,app,reminders,store}.js` 与 `site/js/views/{alarm,settings,help}.js` 保留旧存储兼容，停用覆盖地址、探活、登记、试发、明文计划组装及自动同步。设置只读检测本应用订阅，不申请权限或自动退订。迁移辅助函数无界面入口，需确认并复核订阅。系统闹钟、稍后提醒、苹果提醒事项快捷指令保留，未改 `site/js/views/actions.js`。
- `site/sw.js` 每次 push 立即显示固定文案，不广播闹钟。点击只聚焦作用域内的应用主页窗口或打开固定首页，`app.js` 忽略旧消息。仅对已接管页面访问原临时隧道的六条推送路径返回 410。`server/server.js` 默认在读数据、定时和监听前拒绝启动，仅显式 `ALLOW_LEGACY_PUSH_SERVER=1` 可启动。未接管的旧页面、旧页面自填的其他地址及已上传的数据不在拦截范围内，旧进程、隧道和历史计划未触碰，处置需另行授权。
- `tools/run-tests.mjs` 新增 `test/legacy-push-isolation-ui.mjs`，覆盖合成订阅、角色切换、日程改动、闹钟与稍后提醒、零旧流量、恶意消息、通知、路径边界、升级旧标签及服务器默认拒启。`test/{role-writes,schedule-safety,storage-safety}-ui.mjs` 核对权限、零明文计划及旧值只保留不编辑。历史 `test/e2e.mjs` 去掉真实试发和读服务端数据，仅检查停用状态，仍因固定外部环境排除，未执行。
- 升级测试注意：临时站静态资源设为 `no-store` 时 Chromium 预缓存停在前三项，改用现有启动测试的重新验证策略。控制器变更时清理可能尚未完成，等到新 SW 激活再断言。另以内存方式复用 `test/startup-cache-ui.mjs`，替换初始静态文件和隔离配置，从 efc90e98（1.21.0）与 688452d1（1.22.0）升级均通过离线启动、单次重载、清旧缓存与新设置页检查。
- Windows 合成验证：专项 5/5，guard 通过（73 个脚本、70 个预缓存资源、零静态循环），verify 40/40（144.46 秒），defects 0 项，diff --check 通过。未提交或发布，独立盲审、Linux CI、线上和 iPhone 实测待验。版本不变，合入 main 将触发 Pages 验证并写入 REVISION，发布须先经主人核准。无 D1 迁移或 Worker 部署。

### 2027-01-01 · 相册月初回归（item 29）
- PR #41 同步 main 的 #42（efc90e98）时仅本日志冲突，保留双方记录，相册测试与 main 一致。合并后相册单测、check:guard 和 diff --check 通过，未改产品或部署，Linux CI 待确认。
- `test/album-optimized-ui.mjs` 按样本日期判断昨天是否跨月，分月核对拼图、记录数和折叠行为，避免月初多一张历史卡片导致计数错误和选择器歧义；真实 1 月 1 日和模拟 1 月 15 日均通过，未改产品、未部署，全量回归待跑。

### 2027-01-01 · 云端普通日程与授权界面（item 28，v1.22.0，二轮独立只读复核 PASS）
- 首轮审查发现相册误列为默认仅存本机。核对照片服务配置和上传代码后，`site/js/views/cloud-agenda.js` 分开说明照护记录默认留在本机、家庭同步前加密，以及相册原图和视频即使未开家庭同步也可作为普通文件上传到照片服务。两者均不进入云端普通日程。`test/cloud-agenda-e2e-ui.mjs` 分项检查文案并防止再误报。修后复跑 UI 13/13、API/鉴权/仓储 33/33、guard 和 diff --check 通过，二轮复核无遗留 P0/P1/P2，未部署。
- `agenda/cloud/agent-api.mjs` 和 `agenda/api.mjs` 用中文说明家庭普通日程、北京时间和跨年换算。仅云端 REST/MCP 的 `list` 追加 `timezone: Asia/Shanghai`、`serverToday`、`serverTomorrow`，按请求取一次北京时间并推算次日。比对基线，除描述外工具名和参数约束一致，未改旧中转行为、OAuth、权限、SQL、冲突和撤销。
- `site/js/views/cloud-agenda.js`、`site/css/app.css` 分隔新授权与已有授权，名称留空并沿用空提交校验，设备名示例不预设角色。绑定前后均说明普通日程云端明文保存及照护记录、相册不会上传到该空间。核对 `store.js` 本地 JSON 保存和可选家庭加密同步，避免把同步前加密误写成本地存储加密。`site/config.js`、`site/sw.js`、`site/js/views/settings.js` 对齐版本并简化入口。
- `test/cloud-agenda-api.test.mjs` 在北京午夜固定时钟，保留原响应完整断言并校验 2026-12-31 → 2027-01-01 和中文工具说明。`test/cloud-agenda-e2e-ui.mjs` 核对标题、空名称不发请求、中性占位、成员界面、隐私与设置版本。
- Windows 合成数据验证：API/鉴权/仓储 33/33，云端 E2E 13/13，guard 通过（73 个脚本、70 个预缓存文件），verify 38/39（失败），defects 无登记用例，diff --check 通过。另以内存方式复用 startup-cache-ui 测试，旧版静态文件从 a743da50 读取，离线启动和升级到 v1.22.0 后缓存清理、单次重载通过。
- 2027-01-01 `test/album-optimized-ui.mjs:22` 预期 1 个历史月份，昨天和两个月前实际分属两个历史月。单跑及以内存替换恢复 a743da50 前端均复现 2 ≠ 1。相册测试超出本单范围，建议另单固定合成时钟。
- `agenda/` 只读审计：3 项 high 均属开发链 wrangler 4.177.0 → miniflare 5.20261217.1 → ws 8.23.1（拒绝服务）。生产审计为 0，Worker 入口无此依赖路径，未构建产物。审计建议降至 wrangler 3.107.3，跨主版本有风险。另单跟进兼容的 4.x 引入 ws ≥8.23.4，复核审计和本地模拟。未改依赖或锁文件。
- 未部署，零 D1 迁移。独立审查及授权后先部署日程 Worker，再合并 PR 由 Pages 发布。未验 Actions、线上 Gemini 会话或真机。

### 2026-12-31 · 方案 C 智能体分项授权与可撤销删除（item 27，第三轮独立盲审 PASS）
- **验收与交付**　第三轮独立只读盲审确认前两轮问题全部关闭，无遗留 P0/P1/P2。交付分支 `feat/agent-granular-permissions`，提交前复跑 `npm run test:defects`（90 秒）剩余 0 项。未合并或部署，Linux CI 和线上验证待确认。
- **二轮复核**　首轮四项通过，另发现两处竞态。`agenda/cloud/repo.mjs` 将空间、活跃主体、操作权限与本主体回执放在同一条 SQL 中，只有允许操作才关联回执。修改、删除重放在单项收权后返回 403，整份撤销后返回 401，不返回已提交或已撤销的回执。独立 `status` 工具仍仅查当前有效授权自己的请求。`site/js/views/cloud-agenda.js` 在面板打开、关闭时更新代次。确认框会同步替换原面板，因此在替换后记下代次，确认、撤销回包和同步完成时均核验，过期回包不触发同步、提示或重开。
- **二轮回归**　`test/cloud-agenda-api.test.mjs` 在慢请求第二次读取回执的 SQL 执行前暂停，覆盖修改和删除各自保权、缩权、撤权后管理员撤销操作的情形。`test/cloud-agenda-e2e-ui.mjs` 延迟第 31 条删除日志的撤销回包，重开面板勾选修改并加载 35 条，再放行旧回包。修复前分别复现收权后仍返回 200、日志退回 30 条。修复后两项通过，草稿和 35 条日志保留，未发起额外同步或列表请求。仅本地合成数据验证，未提交、推送、建 PR 或部署。
- **首轮盲审与调权契约**　首轮 BLOCK 的 3 项 P1 和 1 项 P2 已在本地重现。`agenda/cloud/router.mjs`、`agenda/cloud/auth.mjs` 的 `POST /v1/cloud-agenda/grants/{grantId}/permissions` 另要求 `expectedPermissions`，必须恰含 `read/create/update/delete` 四个布尔值，缺省、缺项、额外字段或类型不符返回 400。授权签发无需此字段。调权在同一条 UPDATE 比对四项原值，仍有效但不匹配时整批回滚，不写审计，返回 409 `permissions_conflict` 和中文重选提示。跨空间与已撤销目标仍返回 404，非管理员设备返回 403。
- **并发与日志**　`site/js/views/cloud-agenda.js` 只应用最新授权列表和日志请求的响应。按授权保留其他行草稿及原权限，避免把旧勾选套到新基准。409 自动刷新并展开冲突行让用户重选，刷新失败保留重试入口。日志按 `nextCursor` 每页追加 30 条，加载时防连点，撤销后从首页重新加载，可继续翻页。`agenda/cloud/repo.mjs` 在日程缺失、已完成或取消、版本冲突早退前重查当前身份、操作权限与幂等回执，避免慢请求在同号同参写入成功后误报失败。同号异参仍冲突，被收权或撤销时拒绝返回回执。
- **复现与专项复测**　`test/cloud-agenda-api.test.mjs` 在批次写入前或初查无回执后暂停慢请求。修复前旧调权重新开启删除，慢删除及修改分别误报 404、409。修复后连同权限撤回、异参、设备完成及限额回归，后端三文件（90 秒）32/32。`test/cloud-agenda-e2e-ui.mjs` 修复前复现冲突保存返回 200、迟到响应覆盖徽标、找不到第 31 条删除日志，修复后移动端 Chromium（120 秒）12/12，含他行草稿、刷新失败重试、分页撤销及再翻页。本机同版本 SW 修订升级探测（60 秒）通过，旧缓存清除，离线重开新面板和授权重试入口可见，合成数据及设备凭据保留。本轮未提交、推送、建 PR 或部署。
- **状态与顺序**　基于 `origin/main @ f050c97`，未接触生产数据。先迁移远端独立 D1 的 `0002`，再部署 `family-agenda` Worker，之后才可合入 `main`。本次包含 `site/**`，合入会触发 Pages 发布工作流，验证通过后自动发布。随后确认前端版本并安排三处同步升版（如 `v1.22.0`）。迁移至 Worker 切换之间避免签发授权，旧 Worker 只写 `can_write`。启用分项授权后切勿直接回退旧 Worker，旧版会将任意写权限解释为可新增和修改，且默认可查询，紧急回退前须先撤销或收回受影响的授权。
- **迁移与接口**　`agenda/migrations/0002_agent_granular_permissions.sql` 按查询、新增、修改、删除的顺序将存量只读回填为 1000、读写回填为 1110，均不开删除。`agenda/cloud/auth.mjs`、`router.mjs` 接受布尔 `permissions`，缺项关闭，空集返回中文 400，未传时兼容旧 `canWrite`。签发、列表和调权均返回四项权限与兼容字段，写入时同步 `can_write = create || update || delete`。仅本空间管理员可 `POST /v1/cloud-agenda/grants/{grantId}/permissions` 调整有效授权，同事务写 `grant_permissions` 审计，保留原码、共享关系和已用额度。
- **操作边界**　`agenda/api.mjs`、`agenda/worker.mjs`、`agenda/cloud/agent-api.mjs` 和 `repo.mjs` 保持 `/mcp`、OAuth scope、设备 REST 与旧 `agenda1_` 通道。原 OAuth 连接每次查库，按权列出及执行工具，`status` 仅查本授权回执。SQL 再核验操作权限，智能体修改不写状态、完成时间或备注。`delete(id, version, requestId)` 仅限同空间、本授权自建或明确共享、未删除的活跃普通日程。版本、额度、软删除、增量、审计与幂等回执在同一事务中核验或写入。管理员可从日志按版本恢复，原请求变为 `undone`。
- **界面**　`site/js/views/cloud-agenda.js`、`site/css/app.css` 复用现有设备客户端。签发默认查询、新增、修改，删除须显式勾选。有效授权可展开独立编辑，空集阻止提交，未选查询及首次开启删除分别提示。保存刷新权限徽标与操作日志，保留撤销入口。
- **二轮修复后全量验证**　Windows Node v24.22.1，合成数据、内存 SQLite 与模拟 OAuth 提供方。`test/support/cloud-agenda-d1.mjs` 按序加载迁移，`node --test test/cloud-agenda-api.test.mjs test/cloud-agenda-auth.test.mjs test/cloud-agenda-repo.test.mjs`（90 秒）33/33，含真实 0001 建库插入存量记录后升级、全部 16 种权限组合、原连接调权、预检后收权回滚、跨授权及跨空间隔离、并发幂等、额度、删除与恢复。`node --test test/cloud-agenda-e2e-ui.mjs`（120 秒）13/13，含实点授权、调权、删除后从日志恢复。`npm run check:guard`（120 秒）73 个脚本、70 项预缓存、0 静态环，三处版本保留 1.21.0。`npm run verify`（600 秒）39/39，137.37 秒。两条二轮竞态测试单独连跑三次均为 2/2（每轮 60 秒）。`npm run test:defects` 首轮（90 秒）剩余 0 项，本轮未重跑。`git diff --check`（30 秒）通过。
- **踩坑与待验**　同一日志未传撤销请求编号时默认生成相同编号，重试应复用成功回执，换新编号才命中版本冲突。临时本机 Chromium 升级探测初次等待安装超时、异步等待提前读取新缓存，改为轮询激活和缓存列表后连续两次通过（每轮 60 秒上限）。模拟 1.21.0 同版本修订更新，旧缓存已清除，离线重开加载新控件及样式，合成本机数据和设备凭据不变。未验证远端 D1、Linux CI、真实 OAuth 客户端工具缓存及 iPhone 真机。预存未跟踪的根 `package-lock.json` 未修改。

### 2026-12-30 · PR-19 开启云端普通日程（v1.21.0，待发布）
- **前端**　基于 `origin/main @ f74ed7b`，`site/config.js` 开启 `cloudAgendaEnabled`，接口指向 `https://agenda.jiayouzhaozhao.cn`。与 `site/sw.js`、`site/js/views/settings.js` 同步升至 `1.21.0`，保留唯一空修订号。手动新建默认仍存本机，原家庭同步不变。
- **灰度交接**　据阶段 2 上线记录，独立 D1 `baby-record-agenda`（`59b2c985-def0-44dc-b852-233ff5d28556`）已完成远端 10 表迁移，`family-agenda` 活跃版 `6adea1f9`，回滚版 `4674eb9d` / `6ab21acf`，两轮各五项冒烟通过。本批未连接生产环境复核、迁移或部署。
- **防止配置被覆盖**　`agenda/wrangler.toml` 对齐 Workers Builds 的发布配置，顶层声明自定义域名，开启 `CLOUD_AGENDA_ENABLED`，保留 Pages 和两个本机 8080 来源。显式绑定既有 `OAUTH_KV` 与独立 `AGENDA_DB`，避免自动构建切换空命名空间或移除绑定。管理员密钥仅由 Cloudflare 保管。
- **回归与踩坑**　`test/cloud-agenda-e2e-ui.mjs`、`test/sync-safety-ui.mjs` 仅同步模拟客户端版本和升级重试预期值，保留关闭态及写入失败断言。检查 TOML 段落时要匹配完整表头，避免误命中注释。首次本机升级探测等待更新超时，改在旧版接管并重新打开后触发更新，按激活状态和实际缓存验收。
- **本地验证**　Windows Node v24.22.1，合成数据。5 个改动脚本 `node --check`、Python `tomllib` 全配置比对、`git diff --check` 通过。`npm run check:guard` 通过（73 个脚本、三处版本一致、70 项预缓存、0 静态环），`npm run verify` 39/39 通过（133.19s）。本机 Chromium 两次验证从 `1.20.0` 升至 `1.21.0`，旧缓存清除，离线重开可见云端入口，本机记录不变，未绑定时无日程接口请求。
- **验收状态**　独立只读盲审 PASS，已提交待 Linux CI。未发布，待线上版本与 Workers Builds 绑定复核，以及爸妈双机和 Gemini 真机验收。预存未跟踪的根 `package-lock.json` 未改动。

### 2026-12-30 · PR-18 阶段 3 上线前修补（默认关闭）
- **范围与状态**　基于 `origin/main @ f8c72eb`，独立只读盲审 PASS，已提交待 Linux CI。未建库、未做远端迁移、未部署 D1 或 Worker，未改线上设置。`site/config.js` 仍为 `cloudAgendaEnabled: false`、`cloudAgendaApi: ''`，三处版本保持 `1.20.0`，未改 `site/sw.js`。
- **配置与迁移**　`agenda/wrangler.toml` 在 `[vars]` 保持 `CLOUD_AGENDA_ENABLED = "false"`，补齐 Pages 和两个本机 8080 来源，避免启用后合法来源被拒。顶层域名模板放在所有表之前，提醒部署时保留既有 `OAUTH_KV` ID，避免 Wrangler v4 自动新建替换绑定。独立 `AGENDA_DB` 模板注明迁移目录，未填真实 ID 或密钥。`agenda/migrations/0001_cloud_agenda.sql` 移除切换外键的 PRAGMA，远端沿用 D1 默认约束，本地由测试夹具开启。
- **界面与回归**　`site/js/views/cloud-agenda.js` 识别撤销成功返回的 `applied`，兼容 `undone`，刷新缓存并提示成功。`site/js/views/settings.js` 首次渲染和撤权状态刷新共用入口文案，仅启用时标记「旧·手机中转」，保留待撤权数量。`test/cloud-agenda-auth.test.mjs`、`test/cloud-agenda-client-ui.mjs`、`test/cloud-agenda-e2e-ui.mjs` 显式注入关闭态，验证路由 404、不签发引导码、无云端入口/请求/存储写入，不再锁定配置源码。新增 E2E 在修复前复现撤销后误报「操作失败」，修复后实点确认，核对成功提示、面板新日志、返回首页前缓存 v3 与首页时间从 16:00 恢复至 15:00。
- **本地验证**　Windows Node v24.22.1，合成数据和内存 SQLite。5 个改动脚本 `node --check`、Python `tomllib` 变量及模板层级、`git diff --check` 通过。内存路由预检关闭时 404，模拟开启后三个允许来源均为 204、其他测试来源 403，SQLite 外键已开启。`npm run check:guard` 通过（73 个脚本、70 项预缓存、0 环），`npm run verify` 39/39 通过（146.96s，鉴权 9/9、客户端 5/5、E2E 8/8）。另用本机 Chromium 模拟同版本修订升级，须等 SW 进入 activated 再核对旧缓存清理，两份视图升级前后均可离线读取对应版本。
- **遗留**　未验证 Linux CI、真实 D1 迁移、线上跨域和 iPhone 真机。工作区在本次编辑前已出现未跟踪的根 `package-lock.json`，本批未生成、未修改或纳入该文件。

### 2026-12-30 · PR-17 PWA 双向编辑路由（A1/A2/A3）、云端管理界面与阶段 2 双机 + AI E2E 闭环验收（默认关闭）
- **状态**：二轮独立只读盲审 PASS（B-1/B-2 及 N-1～N-3 全闭），已提交待 Linux CI；未部署。**未创建或部署生产 D1**。
- 基于 `origin/main @ 27edc33`（含 PR-12～PR-16）。本批为阶段 2（方案 C 独立云端普通日程最小闭环）收官单，`site/config.js` **继续保持** `cloudAgendaEnabled: false, cloudAgendaApi: ''` 且三处版本号保持 `1.20.0`；关闭态零 `/v1/cloud-agenda/*` 请求、零 `babyrecord.cloudAgenda.*` 存储写入、零 UI 变化、既有回归零影响。
- **新增文件**：
  - `site/js/views/cloud-agenda.js`（`// @ts-check`）：独立云端普通日程管理面板，含隐私与范围明文告知（与旧「AI 日程管理（手机中转）」清晰区隔）、首台管理员引导码绑定（`/v1/cloud-agenda/bootstrap`）、生成/加入第二台设备邀请码（`admin`/`editor`/`viewer`）、设备列表与独立撤销（不展示 `token_hash`）、智能体授权签发（一次性弹窗显示明文 `cag1_` 并提示复制保存，列表仅显示额度与状态）、独立撤销授权（不删已建日程）、操作日志与按版本撤销（仅 `admin`）、离线 `outbox` 队列展示与显式操作（手动重试 / 放弃单条 / 刷新服务端核对）；全部动态文本经 `esc()` 转义。
  - `test/cloud-agenda-e2e-ui.mjs`（7 组 Playwright 隔离验收）：双浏览器上下文 + Node 24 模块钩子挂载真实 `agenda/worker.mjs` + 内存 `node:sqlite` D1，零外网。覆盖 ① 黄金闭环（C01+C02：A 引导签发并彻底关闭 `contextA` → AI 经 `/mcp` 创建 `2027-01-15 15:00 整理书架` → B 加入同步并经 `editor.js` 改为 `16:00` → AI 立即读到 `version: 2`，`babyrecord.v1` 零污染）；② A1 默认本地、勾选入云与「维生素K1」「洗澡」前后端双重拒绝；③ A2 `viewer` 设备无写入口 + 服务端直调 `403`；④ A3 明日预告/逾期原约日待确认、改期平移 `abs` 提醒及完成退出待确认；⑤ C13 断网入队显示「⏳ 待同步」、恢复联网撞 `409` 转「⚠️ 同步冲突」且保留 AI 新值 `18:00`；⑥ C06 撤销 Gemini 不影响 Dot 且保留已建日程 + C12 默认关闭态零入口/零请求/零写入。
- **修改文件**：
  - `site/js/views/editor.js`：A1 手动新建默认仍进 `store.upsertEvent`；仅在开关开启 + 可写设备（`admin`/`editor`）+ 当前角色可编辑 + 类别为 `other` 时显示默认未勾选的「存入云端普通日程」复选框；编辑 `_source === 'cloud'` 路由至 `enqueueCloudOp`/`flushCloudOutbox`（携带 `expectedVersion`，冲突保留输入，删除走软删除，隐藏「设为闹钟提醒」，保留 `.ics`，绝不写入 `babyrecord.v1`）；使用 `canEditRole`（`../role-policy.js`）及 `.onclick`/`.onchange` 以兼容旧 VM 测试替身。
  - `site/js/views/planned.js`：云端事件改期路由至云端 `update` 并调用 `rebaseRemindersOnUpdate` 按 UTC 天数差平移 `abs` 提醒。
  - `site/js/views/home.js` 与 `site/js/views/care-schedule.js`：云端 `active` 事件在可写设备/角色下支持完成/改期/编辑（服务端已完成项隐藏 `取消完成`，指引管理员在操作日志撤销），隐藏旧「设为闹钟提醒」按钮，保留 `.ics`；`viewer` 与只读角色隐藏全部写入口；首页仅在开启且已绑定时显示「☁️ 同步」按钮。
  - `site/js/views/settings.js`：仅在 `isCloudAgendaEnabled()` 为真时显示「☁️ 云端普通日程（方案 C）」入口及待同步/冲突/失败角标（关闭态完全隐藏）。
  - `site/js/app.js`：`initCloudAgenda()` 仅在开关开启且非 `store.loadError` 时初始化，监听 `cloud-agenda-changed` 刷新 `home`/`alarm`/`care`、`online`/`visibilitychange` 与 120s 前台轮询，与 `initSync()` 故障隔离。
  - `site/sw.js`（`ASSETS` 追加 `'./js/views/cloud-agenda.js'`，保持 `VERSION = 'v1.20.0'` 与唯一 `const REVISION = '';`）；`jsconfig.json`（纳入 `site/js/views/cloud-agenda.js`）；`tools/run-tests.mjs`（`suites.ui` 注册 `test/cloud-agenda-e2e-ui.mjs`）。
  - **协调者批准的测试兼容更新**：① `test/alarm-tag-ui.mjs` 在 `store` 替身补齐 `subscribe() { return () => {}; }`（未弱化任何闹钟断言）；② `test/cloud-agenda-client-ui.mjs` 仅更新第 2、4 组用例中 PR-16 过渡态假设（反映 PR-17 `app.js` 启动自动同步与 `admin` 可写卡片；第 4 组增加 `/v1/cloud-agenda/sync` 空增量路由响应），完整保留 C12 关闭态零请求/零写入、`babyrecord.v1` 零云端事件、B-1～B-4 回归与无旧闹钟按钮断言。
- **未触碰**：`site/config.js`、`sync/**`、`server/**`、`site/js/sync.js`、`site/js/sync-core.js`、`site/js/agent-owner.js`、`site/js/agent-channel.js`、`site/js/paidvax.js`（零依赖）、`site/js/views/agents.js`、`.github/workflows/**`、`package.json` 及预存未跟踪的根 `package-lock.json`。
- **踩坑与处理**：① 核对 `agenda/cloud/repo.mjs` 确认 `updateEvent` 强制 `status === 'active'`（已完成事件不可直接改回 `active`），因此客户端对服务端已完成云端日程隐藏 `取消完成` 并提示管理员在操作日志撤销，避免误触 `409 event_not_active`；② `requestCloudAgenda` 要求 `cdev1_` 令牌，故 `bootstrap` 与 `devices/join` 在 `cloud-agenda.js` 中直调公共 POST 且不附带 `Authorization` 头；③ `test/alarm-tag-ui.mjs` 的 VM 替身仅提供 `requireEditEvents`/`requireAlarm` 及 `.onclick` 属性，故 `editor.js`/`planned.js` 改引纯逻辑 `canEditRole` 且 `editor.js` 用 `.onclick`/`.onchange` 绑定事件，同时给替身补 `subscribe()`。
- **一轮盲审阻断修复（B-1 / B-2 及非阻断 N-1～N-3）**：
  - **B-1（存储型 XSS）**：`site/js/views/editor.js` 自定义提醒行 `data-id="${r.id}"` 改为 `data-id="${esc(r.id ?? '')}"`，并改用 `ev.reminders.find((x) => x.kind === 'abs' && String(x.id ?? '') === row.dataset.id) || customs[idx]` 查找，同步审计确认 `cloud-agenda.js` 其余动态插值均已转义；未改禁区 `cloud-agenda-store.js`/`repo.mjs`。
  - **B-2（5 条确认流误关面板）**：`site/js/views/cloud-agenda.js` 新增 `canReopen()`（校验 `isCloudAgendaEnabled() && !store.loadError && location.hash.includes('settings') && (s.hidden || s.dataset.kind === 'cloud-agenda')`），替换 `await confirmSheet(...)` 之后恒为 `false` 的 `if (isOpen())`，修复断开连接、放弃 `outbox`、撤销设备、撤销授权、撤销审计 5 条流程取消或确认后误关管理面板的问题（统一调 `openCloudAgenda()` 自动刷新最新态或切回未绑定视图）。
  - **N-1（一次性令牌弹窗清理与竞态防护）**：`showOneTimeGrantToken` 与 `showOneTimeInviteCode` 使用局部可变变量 `secret`，在 `openSheet` 的 `onClose` 回调中清零 `secret` 与 `<input>.value`；`POST devices/invite` 与 `POST grants` 异步返回后增加 `if (!isOpen()) return;`。
  - **N-2（放弃队列按钮门禁）**：`cloud-agenda.js` 对 `[data-ca-drop-req]` 的渲染与点击处理均补齐 `canLocalEdit` / `canEditEvents()` + `admin`/`editor` 校验，与 A2 严格对齐。
  - **N-3（冲突态防误报离线 + 在线 409 回归）**：`planned.js`、`home.js`、`care-schedule.js` 与 `editor.js` `#f-del` 均前置检查同 `eventId` 的 `sync_conflict` / `pending_sync` 队列项，提示先刷新核对或处理冲突，不再误报「当前离线」；`test/cloud-agenda-e2e-ui.mjs`（扩至 **7 组**）补齐 `B-1` 恶意 `reminders[].id` XSS 零执行不泄密、`B-2` 取消/确认撤销授权与撤销设备及放弃 `outbox` 回到面板、`N-2` 长辈角色隐藏放弃/重试按钮、`N-3` 冲突态不误报离线及在线 `editor.js` 409 保留 `#f-time` 输入回归断言。
- **验证结果**（Windows Node v24.22.1，一轮阻断修复后复跑，合成数据 + 内存 SQLite D1）：`npm run check:guard` 通过（73 个 JS/MJS 文件 `node --check`、三处 `1.20.0`、70 个预缓存文件、唯一 `REVISION` 占位行、58 模块 / 281 条静态依赖 / 0 环）；`site/js/paidvax.js` 无导入；`npm run verify` **39/39 通过、0 失败**（140.99s，含 `cloud-agenda-client-ui.mjs` **5/5**、`cloud-agenda-e2e-ui.mjs` **7/7**、`alarm-tag-ui.mjs` 全过）；`git diff --check` 通过。
- **未验证/遗留项**：未运行 `tsc -p jsconfig.json`（本地无 `typescript`）、Linux CI、真实 Cloudflare D1、真机 iPhone Safari/PWA 双机弱网、真实 Gemini/Dot OAuth 或线上站点。阶段 2 已完成默认关闭状态下的代码与隔离闭环；后续灰度开启、生产 D1 创建/迁移及线上部署需所有者另行授权。

### 2026-12-30 · PR-16 PWA 客户端云端日程隔离缓存、离线队列与只读合并视图（默认关闭）
- **状态**：二轮独立只读盲审 PASS（B-1～B-4 全闭），已提交待 Linux CI。
- 基于 `origin/main @ e09382f`（含 PR-12～PR-15）。本批为阶段 2 首个触碰 `site/**` 的 PR，严格保持 `site/config.js` 默认 `cloudAgendaEnabled: false, cloudAgendaApi: ''`；关闭态零 `/v1/cloud-agenda/*` 请求、零 `babyrecord.cloudAgenda.*` 存储写入、零 UI 变化、既有 37 项回归零影响，三处版本号保持 `1.20.0`。
- **新增文件**：
  - `site/js/cloud-agenda-rules.js`（`// @ts-check`，零外部依赖）：从 `agenda/cloud/domain.mjs` 提升纯 UTC 日历、标题校验、重复展开、提醒平移与 Web Crypto 工具为四端单一事实源。
  - `site/js/cloud-agenda-store.js`（`// @ts-check`）：独立管理 `babyrecord.cloudAgenda.{auth,cache.<spaceId>,outbox.<spaceId>}`，绝不写入 `babyrecord.v1`。原子写缓存并推进 `cursor`；读损坏或写失败（如 `QuotaExceededError`）抛错并保留既有缓存/队列与旧 `cursor` 原文；`replaceCacheFromSync` 仅更新缓存键、完整保留 `outbox`；监听 `store.subscribe` 的 `isolate`/`detached`/`protected` 立即清空内存态。
  - `site/js/cloud-agenda-client.js`（`// @ts-check`）：`isCloudAgendaEnabled()` 严格检查 `cloudAgendaEnabled === true && Boolean(cloudAgendaApi)`；关闭态直接返回 `{ disabled: true }`，零 `fetch`、零写入。开启态封装 `/v1/cloud-agenda/*` HTTP 客户端、增量同步防重入锁与指数退避（不内嵌轮询，留待 PR-17 `app.js`）、`outbox` FIFO 冲刷状态机（`pending_sync`/`sync_conflict`/`sync_failed`，未获 `applied` 确认前绝不伪装已同步）；遇 `401` 暂停冲刷保留 `outbox`；遇 `409` 标 `sync_conflict` 且不覆盖服务端；遇 `cursorExpired: true` 兼容快照重建与 `since=0` 流式重建（均保留 `outbox`），若 `since=0` 仍返回 `cursorExpired` 则保护旧缓存与 `outbox` 返回 `rebuildRequired: true`。`sessionEpoch` 防止切换家庭后在途旧响应写回。
  - `site/js/agenda-merged.js`（`// @ts-check`）：提供 `mergedDisplayEvents()`、`getMergedEvent(id)`、`findPossibleDuplicates()`、`isCloudEvent()`、`cloudSyncBadge()`；关闭态零开销直通 `store.displayEvents()`；开启态只读合并 `family` + `cloud` + `outbox` 预览并打标 `_source`、`_syncState`（冲突项保留服务端缓存值）、`_dupHint`（仅提醒同日同刻规范化同名重复，不自动删合并）。
  - `test/cloud-agenda-client-ui.mjs`（5 组 Playwright 隔离测试）：覆盖 C12 开关关闭零副作用、双域隔离 + A3 展示 + 重复提示 + 只读防误写 + 原家庭 E2EE `POST /v1/sync` 零泄露、C11/C13 离线 `outbox` + `cursorExpired` 三路径重建/保护 + `409` 冲突 + `401` 暂停 + `resetAll()` 清理、`QuotaExceededError` / 损坏原文保护、`viewer` 拒写及特殊事项拦截，以及一轮盲审 B-1～B-4 全部回归断言。
- **修改文件**：`agenda/cloud/domain.mjs`（改为 re-export `../../site/js/cloud-agenda-rules.js`）；`site/config.js`（仅新增默认关闭开关）；`site/js/store.js`（仅在 `familyKeys()` 正则补充 `babyrecord\.cloudAgenda\.`）；`site/js/views/{home,care-schedule,care}.js`（只读列表切 `mergedDisplayEvents()`、详情查找兼容 `getMergedEvent(id)`、云端事件展示「☁️ 云端日程」与「⏳ 待同步 / ⚠️ 同步冲突 / ⚠️ 同步失败」微标及重复提示，隐藏编辑/完成/改期/闹钟入口并对误调 `completeEvent`/`bindCareSchedule` 拦截保护，复用 A3 明日预告与逾期原约日）；`site/sw.js`（`ASSETS` 追加 4 个新模块，保持 `VERSION = 'v1.20.0'` 与唯一 `const REVISION = '';`）；`jsconfig.json`（纳入 4 个新 `site/js/` 模块）；`tools/run-tests.mjs`（`suites.ui` 注册 `test/cloud-agenda-client-ui.mjs`）。未触碰 `sync.js`、`sync-core.js`、`paidvax.js`（零依赖）、`agent-owner.js`、`agent-channel.js`、`editor.js`、`settings.js`、`sync/**`、`server/**`、`.github/workflows/**`、`package.json`。
- **一轮盲审阻断修复（B-1～B-4）**：
  - **B-1（XSS + 日期时间校验）**：`site/js/views/home.js` 的 `dayPanel` 与 `itemCard` 对 `eventTime(e)` 补齐 `esc()` 转义；`site/js/cloud-agenda-store.js` 复用 `isValidDateStr`/`isValidTimeStr` 严格校验缓存事件与 `outbox` `create`/`update` 载荷的 `date`/`time`（非法值按损坏拒绝并保留原文）。
  - **B-2（终态 `400/403/404` 不重复冲刷）**：`site/js/cloud-agenda-client.js` 将 `429` 归入可重试指数退避（写 `nextRetryAt`、`terminal: false`、`recordFailure()` 并中断本轮）；将 `400/403/404` 标为终态 `sync_failed`（`terminal: true`，清除 `nextRetryAt`），自动冲刷时跳过并保持 `blockedEventIds` 阻断同 `eventId` 后续项，仅显式 `force: true` 允许手动重试；保留 `401` 暂停整队与 `409` `sync_conflict`。
  - **B-3（后续 `pending_sync` 不掩盖冲突/失败）**：`site/js/agenda-merged.js` 维护 `lockedEventIds`；同一 `eventId` 命中 `sync_conflict` 或 `sync_failed` 时始终回读服务端缓存 `cache.events[eventId]` 作为真值基线，并跳过后续排队 `update`/`delete` 的字段与状态覆盖。
  - **B-4（`cursorExpired` 重建断网退避）**：`site/js/cloud-agenda-client.js` 的 `handleCursorExpired()` 为 `since=0` 分页 `requestCloudAgenda` 补齐 `try/catch`，异常时调用 `recordFailure()` 并返回 `{ ok: false, networkError: true, cursorExpired: true, preservedOutbox }`，不抛未捕获拒绝且保留旧缓存与 `outbox`。
- **踩坑与处理**：① 核对 PR-15 真实 `router.mjs`/`repo.mjs` 发现当前无独立快照端点，`min_seq` 提升后 `since=0` 也会返回 `cursorExpired: true`，因此客户端兼容未来快照字段与 `since=0` 全量流重建，并在 `since=0` 仍过期时保护旧缓存与 `outbox` 返回 `rebuildRequired: true`；② `test/cloud-agenda-client-ui.mjs` 初稿 `routeHandler` 返回 `route.fulfill()` Promise（非 `true`）导致二次处理报错，已改为显式 `return true;`；③ `home.js` 近期提醒卡初始在标题微标与副标题同时写了「☁️ 云端日程」，已去掉副标题重复文案。
- **验证结果**（Windows Node v24.22.1，一轮阻断修复后复跑，合成数据 + 真实 `router.mjs` / `sync/worker` 内存 D1）：改动/新增 JS/MJS 文件 `node --check` 通过；`npm run check:guard` 通过（72 个 JS/MJS、三处 `1.20.0`、69 个预缓存文件、唯一 `REVISION` 占位行、57 模块 / 259 条静态依赖 / 0 环）；`paidvax.js` 核对 0 静态/动态导入；`npm run verify` **38/38 通过、0 失败**（131.30s，含 `cloud-agenda-client-ui.mjs` **5/5**）；`git diff --check` 通过。
- **未验证/遗留项**：未运行 `tsc -p jsconfig.json`（本地无 `typescript`）、Linux CI、真实 Cloudflare D1、真机 Safari 与线上站点。编辑路由、管理界面、`app.js` 监听/轮询与双机 E2E 闭环留待 PR-17。根目录预存未跟踪 `package-lock.json` 保持未动未纳入改动。

### 2026-12-30 · PR-15 云端普通日程 HTTP/MCP 与设备增量同步（默认关闭）
- **验收状态**：独立只读盲审 PASS（含 10/10 对抗探测），已提交待 Linux CI。
- 基于 `origin/main @ d838243`。新增 `agenda/cloud/router.mjs`，接入引导、邀请、设备与授权管理、事件、增量同步和审计撤销共 16 个设备端接口。仅对白名单 `ALLOWED_ORIGINS` 中的精确来源放行，设备端 JSON 流最多 64 KiB。身份、时间、有效期和路径目标由服务端确定。引导、邀请分别使用 `bootstrapCode`、`inviteCode`，设备与授权仅签发时返回 `token`，列表用 `devices`、`grants` 包装。
- 新增 `agenda/cloud/agent-api.mjs`，更新 `agenda/api.mjs`、`agenda/worker.mjs`。开关要求字符串 `"true"` 且绑定独立 `AGENDA_DB`，否则设备路径返回 404，云端智能体 API 返回 503，拒绝云端同意表单。每次云端 REST/MCP 请求均复核活跃授权和空间，包括握手与工具发现。OAuth 仅传递原凭据，不采信缓存权限。撤权后下次请求直接返回 HTTP 401，其他工具业务错误通过 MCP `isError` 或 REST 对应状态码返回。旧通路沿用 `callAgenda`、可注入的 `SYNC_API_BASE` 与独立队列。
- **踩坑与测试**：根 CI 不安装 Worker 的 OAuth 依赖，`test/cloud-agenda-api.test.mjs` 用 Node 24 模块钩子仅替代提供方，保留同意时的旧凭据并运行真实 Worker 路由与内存 SQLite 事务。旧队列查询 `pending` 也返回 202，首轮误按 200 断言，已修正测试。覆盖 A 离线后智能体直写 → B 同步改期 → 智能体读到版本 2、即时撤权、跨空间与角色隔离、旧队列隔离、竞争写与幂等、提醒与配额、游标过期及错误脱敏。已在 `tools/run-tests.mjs` 的 service 组登记。
- **验证**：Windows Node v24.22.1 合成数据，6 个 JS/MJS 文件 `node --check`、`npm run check:guard`（68 文件、版本 1.20.0、65 预缓存、0 环）、旧 `node test/agenda.test.mjs` 1/1、`npm run test:service` 4/4（新增 API 测试 8/8）、`npm run verify` 37/37（119.56s）和 `git diff --check` 通过。另连续重跑 API 套件 10 次均通过。根目录预存未跟踪的 `package-lock.json` 哈希未变。
- **边界**：沿用 PR-13 仓储，事件修改要求当前状态为 active，已完成或取消的事件可由管理员在版本未变时撤销对应操作。游标过期返回 `cursorExpired`，客户端重建留待后续。TypeScript 6.0.3 按 jsconfig 检查新增模块无诊断，`site/js/sync-core.js` 仍有原 4 处 BufferSource 类型报错。未改 `site/**`、原家庭同步、配置或迁移，默认开关关闭，未创建或部署生产 D1，未部署 Worker。未跑 Linux CI、真实 OAuth、远端 D1 或真机。

### 2026-12-30 · PR-14 独立云端日程身份与权限（默认关闭）
- 基于 `origin/main @ c00a4c4`。新增 `agenda/cloud/auth.mjs`，管理员密钥经 Web Crypto HMAC 校验后才可签发引导码。引导和邀请默认 10 分钟有效，码及独立设备、智能体令牌均用 32 字节随机数，库内只存 SHA-256 摘要。绑定空间仅可引导尚无设备的活跃空间，后续设备走邀请，兑换时复核邀请人仍有管理权。
- **接入约定**：设备和授权分别用 `authenticateDevice`、`authenticateGrant` 实时查活跃空间与主体。管理函数只接受同一 DB 返回的原始设备身份对象，并在 SQL 内复核管理员。业务拒绝抛 `DomainError`（`httpStatus`、`code`），未知数据库异常上抛。后续路由从服务端提供身份、时间和有效期，禁止请求体覆盖。仅管理员可管理设备与授权，撤销智能体保留已建日程，列表只投影公开字段及额度用量。
- **并发与回滚**：条件更新命中 0 行不会自动报错。兑换、撤销及共享在同一批次校验本次变更和共享数量，失败由末条 `audit.space_id NOT NULL` 约束回滚，防止孤立空间、部分授权和虚假审计。撤销管理员的 UPDATE 同时要求仍有另一台活跃管理员。新增 `test/cloud-agenda-auth.test.mjs`，在 `tools/run-tests.mjs` 的 service 组登记，覆盖双请求同时到达事务、审计故障回滚、伪造角色、跨空间隔离与即时撤权。
- **配置与兼容**：`agenda/api.mjs` 仅为旧通路增加可选第三参数 `env.SYNC_API_BASE`，默认保留原 `base`。`agenda/wrangler.toml` 仅增加 `CLOUD_AGENDA_ENABLED = "false"` 和注释模板，保留原 KV 和 workers_dev，未添加 routes。开关要求字符串 `"true"` 且绑定独立 D1。未改 `agenda/worker.mjs`、`site/**`、原家庭同步和版本号，未接入云端 HTTP/MCP 路由、未创建生产库、未部署。
- **验证**：Windows Node v24.22.1 合成数据，4 个新增或变更的 JS/MJS 文件 `node --check`、`npm run check:guard`（66 文件、三处 1.20.0、65 预缓存、0 环）、TOML 配置对照及 `npm run test:service` 3/3（新增身份测试 9/9）通过。旧通路测试归在 unit，另跑 `node test/agenda.test.mjs` 1/1 通过。
- **全量复查**：PowerShell 合并输出时将 Node 模块警告当作错误，直接重跑 `npm run verify` 通过 36/36（113.57s，退出 0）。另用内存 SQLite 各发 32 个并发引导、邀请兑换请求，均仅 1 个成功。共享 64 条后再新增返回 429，写入计数仍为 0，外键检查通过。`git diff --check` 通过。
- **遗留**：本机 TypeScript 6.0.3 编译器 API 按 `jsconfig.json` 检查，新增模块无诊断，排除新增模块仍有相同的 4 处 `site/js/sync-core.js` 类型报错（39、57、102、116 行的 BufferSource 兼容性），本批未改。根目录预存未跟踪的 `package-lock.json` 保持原样。未跑 Linux CI、远端 D1、真实 OAuth 或真机。独立只读盲审 PASS，已提交待 Linux CI。

### 2026-12-30 · PR-13 云端普通日程 D1 数据模型、UTC 纯领域规则与原子仓储
- 基于 `005059e`（`v1.20.0`，阶段 1 已收官）。本批为阶段 2（方案 C 独立云端普通日程最小闭环）第 1 单，**未接入 HTTP/MCP 路由、未触碰 `site/**`、未部署**；三处版本号维持 `1.20.0`，零新增 npm 依赖，原家庭 E2EE 同步与旧 `agenda1_` 通路零改动。
- **新增文件**：
  - `agenda/migrations/0001_cloud_agenda.sql`：建立 10 张独立表（`spaces`, `bootstrap_codes`, `devices`, `device_invites`, `grants`, `events`, `grant_events`, `requests`, `changes`, `audit`）、主键/外键/索引与关键 `CHECK` 约束（`events.category='other'`、`events.last_mutation_id NOT NULL`、`requests` `status='applied'` 必须 `expected_count>0 AND committed_count=expected_count`、`grants` `write_count BETWEEN 0 AND max_writes`、`bootstrap_codes`/`device_invites` `used_at IS NULL OR used_by_device_id IS NOT NULL`），启用 `PRAGMA foreign_keys = ON`，零 `TRIGGER`。
  - `agenda/cloud/domain.mjs`（`// @ts-check` + JSDoc）：纯 UTC 日历运算与 Web Crypto（兼容 Workers 与 Node 24，零本地时区 `dates.js` 依赖），实现 `isValidDateStr`、`isValidTimeStr`（空串表示全天）、`shanghaiTodayStr`（固定 UTC+8）、`daysBetweenUtc`、`addDaysUtc`、`expandRepeatDates`（月末顺切、闰年、跨年，`count` 限 `1..52`）、`normalizeTitle`（NFKC + 去空白与零宽字符 + 小写）、`validateTitle`（对齐并加严 `agent-channel.js` 的 `danger` 正则，拦截医疗/疫苗/体检/洗澡/擦脸/K1/AD 等特殊事项、控制字符/`<>`、超 60 字）、`defaultReminders`、`rebaseRemindersOnUpdate`（定时提醒禁清 `time`、`abs` 按天数差平移）、`sha256Hex`、`canonicalJson`、`canonicalPayloadHash` 与 `DomainError`。
  - `agenda/cloud/repo.mjs`（`// @ts-check` + JSDoc）：纯 `db.batch()` + `last_mutation_id` + 尾语句 `requests` `CHECK` 闸门实现 `createEvents`（单条/重复整批原子查重与额度扣减）、`updateEvent`（`expectedVersion` 乐观锁、`status='active' AND deleted_at IS NULL`、仅设备可改 `note`/`reminders`/`status`）、`deleteEvent`（仅设备 `admin`/`editor` 软删除）、`undoAudit`（仅 `admin` 设备且核验目标版本未变，同步将原 `requests` 置为 `undone`）、`listGrantEvents`（仅本授权活跃事件、游标分页上限 64、不含 `note`）、`syncChanges(spaceId, since, limit)`（按 `(space_id, seq)` 范围扫描并返回 `cursorExpired`）、`getRequestStatus` 与 `listAudit`。约束回滚后执行只读确定性诊断（活跃主体鉴权 → `requests` 幂等重放或 `request_id_reused` → 额度 `429` → 无泄漏 `duplicate_event`/`not_found`/`version_conflict`）；非约束暂态 DB 错误直接抛出，绝不写入 `rejected`。
  - `test/support/cloud-agenda-d1.mjs`：基于 `node:sqlite` 加载 `0001_cloud_agenda.sql`，启用 `PRAGMA foreign_keys = ON`，`batch()` 使用 `BEGIN IMMEDIATE` + `COMMIT`/`ROLLBACK` 真实事务语义，`first()` 缺失返回 `null` 对齐 D1。
  - `test/cloud-agenda-repo.test.mjs`（6 组测试）：覆盖上海 UTC+8 午夜边界、C07 特殊/绕过标题与 DB `CHECK`、C08 月末/闰年/跨年/`52`/`53`/默认与平移提醒、C09 与 0 行回滚（旧版本更新、3 次重复第 2 条冲突整批零孤立、异步门栓交错并发双改单胜、回包丢失幂等重放、改载荷 `request_id_reused`、暂态 `SQLITE_BUSY` 不写 `rejected`）、64 事件与 250 写入上限临界、权限隔离/跨授权无泄漏/已撤销授权拒读拒写/`undoAudit`（create/delete/update 及版本变化 409）/`listGrantEvents` 分页/`syncChanges` 分页与 `cursorExpired`。
- **修改文件**：`tools/check-guard.mjs`（`checkSyntax` 扩扫 `agenda/cloud/**/*.mjs`，不扫 `agenda/node_modules`）；`tools/run-tests.mjs`（`suites.unit` 注册 `test/cloud-agenda-repo.test.mjs`）；`jsconfig.json`（`include` 增加 `agenda/cloud/**/*.mjs`）。
- **设计取舍与踩坑**：① `device_invites` 引用 `devices`、`grant_events` 引用 `grants` 与 `events`，建表顺序按外键依赖排列；② `updateEvent`/`deleteEvent`/`undoAudit` 先校验活跃权限与 `requests` 幂等重放，确保回包丢失后的重试在版本递增或额度已满时仍返回 `applied`；③ `syncChanges` 以 `since < min_seq - 1` 判定 `cursorExpired`，同时兼容初始 `min_seq=1, since=0` 与压缩边界。
- **Windows 合成验证**（Node v24.22.1、Playwright 1.66.1、Chromium 161.0.8219.4）：新增/改动 6 个 JS/MJS `node --check` 通过；`npm run check:guard` 通过（65 个 JS/MJS 文件、三处 `1.20.0`、65 个预缓存文件、唯一 `REVISION` 占位行、53 模块 / 247 静态依赖 / 0 环）；`npm run test:unit` **15/15 通过**（2.31s，含 `cloud-agenda-repo.test.mjs` 6/6，0.11s）；`npm run verify` **35/35 通过、0 失败**（109.65s）。
- **状态与未验证项**：独立只读盲审 PASS（零阻断项，含 `EXPLAIN QUERY PLAN` 验证 `syncChanges` 走索引范围扫描），已提交待 Linux CI；未部署。工作树原有未跟踪根 `package-lock.json` 已移至仓库外备份且未提交。因无本地 `typescript`/`tsc`，未跑 `tsc -p jsconfig.json`；未测真实 Cloudflare D1 远端迁移、`wrangler dev`、Linux CI 与真机。后续 PR-14 将在此仓储之上实现身份/设备/授权体系与开关。

### 2026-12-30 · PR-12 修复 `wrangler.toml` `routes` 顺序并补记线上 Worker 部署版本
- 基于 `main @ 005059e`（PR #31）。本批补记 `baby-record-sync` 线上部署版本，并修复 `sync/worker/wrangler.toml` 的 **P1-13** 段落顺序警告。
- **线上 Worker 部署记录**（`baby-record-sync`，`main @ 005059e` → `sync.jiayouzhaozhao.cn`，仅记录账户前缀 `4678aa04…`，不含邮箱/令牌/密钥）：
  - 旧 Version ID：`9f24b2be-318c-45eb-89db-21f43c4d5b0a`
  - 新 Version ID：`6879463b-289d-4fa1-92bd-96190eb5b1a2`（100% 流量，包体积 `8.91 KiB / gzip 3.13 KiB`）
  - 部署方式：`versions upload --keep-vars` + `versions deploy`（当时因 `routes` 段落位置触发 `Unexpected fields found in d1_databases[0] field: "routes"` 警告）
  - 回滚命令：`npx wrangler rollback 9f24b2be-318c-45eb-89db-21f43c4d5b0a`
  - 线上验证：`GET https://sync.jiayouzhaozhao.cn/v1/health` 返回 HTTP `200`、`{"ok":true,"service":"baby-record-sync","version":1}`
- **变更文件与行为（PR-12）**：仅修改 `sync/worker/wrangler.toml` 与本文件 `docs/AGENT_DB.md`。将 `routes = [ { pattern = "sync.jiayouzhaozhao.cn", custom_domain = true } ]` 及其紧邻注释行移至顶层键区域（`workers_dev = true` 之后、`[vars]` 与 `[[d1_databases]]` 之前），保持 `name`、`main`、`compatibility_date`、`workers_dev`、`routes`、`[vars]`、`[[d1_databases]]` 所有键与值一字不变，不添加 `account_id`。未改业务代码、测试、版本号 `1.20.0`、`site/sw.js` 或数据库迁移；本次 PR-12 未重新部署 Worker、无行为变化、无数据库迁移。
- **踩坑与核对**：① TOML 中 `[vars]` 同样开启表段落，`routes` 须移到 `[vars]` 之前（而非仅在 `[[d1_databases]]` 之前），否则会变成 `vars.routes`；② 直接执行 `node sync/worker/test/worker.test.mjs` 因无运行中 Worker 服务而在 14/15 处报 `fetch failed`，改用 `npm run test:service`（由 `tools/run-tests.mjs` 启动临时内存 D1 服务）通过 15/15；③ 工作树初始化即存在未跟踪的根 `package-lock.json`（并非本批生成），保持未动未纳入提交。
- **验证结果**（Windows，Node v24.22.1，Wrangler 4.177.0 只读 dry-run，Python 3.12.8 `tomllib`）：改前 `wrangler deploy --dry-run` 复现 `Unexpected fields found in d1_databases[0] field: "routes"` 警告；改后该警告消失（退出 0，`Total Upload: 8.91 KiB / gzip: 3.13 KiB`，三项绑定 `env.DB` / `env.ALLOWED_ORIGINS` / `env.SPACE_ALLOWLIST` 不变，仅余 Wrangler 推荐 `cf` CLI 的通用横幅提示）；`tomllib` 校验 `routes` 为顶层数组且不在 `d1_databases[0]` 或 `vars` 下（退出 0）；`npm run test:service` 通过（`sync/worker/test/worker.test.mjs` **15/15**、`sync/photo-server/test.mjs` **9/9**，0.42s）；`npm run check:guard` 通过（63 个 JS/MJS 文件 `node --check`、三处 `1.20.0`、65 个预缓存文件、唯一 `REVISION` 占位行、53 个模块 / 247 条静态依赖 / 0 个循环依赖）；`git diff --check` 通过。
- **状态与遗留**：独立只读盲审 PASS，已提交待 Linux CI；未重新部署 Worker。未跑全量 `npm test` / UI 测试 / Linux CI（本批仅调 TOML 段落顺序与文档）；未访问生产写入接口。回退仅需撤回本批 TOML 顺序与文档改动（线上 Worker 回滚见上方命令）。

### 2026-12-30 · PR-11 消除关键循环依赖与渐进类型检查（阶段 1 收官）
- 基于 `ea67894`（PR #30，阶段 0 全部 15/15 已知缺陷已清零）。本批完成两项零运行时打包器、零新增 npm 依赖的结构性收官改进，未改动业务逻辑、对外 API 签名、数据结构、`localStorage` 键名、三处版本号 `1.20.0` 或 `site/sw.js` 预缓存清单（无新增 `site/js/` 文件）。未触碰 `server/`、`sync/worker/`、`sync/add-item.js` 或 `.github/workflows/`。
- **循环依赖清零（2 → 0）**：新增零依赖静态扫描护栏 `tools/check-deps.mjs`（支持 `npm run check:deps` 并接入 `tools/check-guard.mjs`），以 Tarjan SCC 检查 `site/js/**/*.js` 的静态 `import`/`export ... from` 环与缺失相对路径（动态 `import()` 仅作提示不计入静态环）。扫描基线共 53 个模块、存在 2 个静态环：① `site/js/photos.js` ↔ `site/js/sync.js`：移除 `photos.js` 对 `sync.js` 的导入，改为内部 `readSyncCreds()`（检查 `!store.loadError` 并安全读取 `localStorage.getItem('babyrecord.sync')`），保持 `sync.js -> photos.js` 单向依赖；② `site/js/views/care.js` ↔ `site/js/views/home.js`：移除 `views/home.js` 对 `views/care.js` 的静态导入，改为在 `views/home.js` 导出 `registerScheduledDoseHandler(fn)`，由 `views/care.js` 模块顶层同步注册 `openScheduledDose`，保留独立装载 `views/home.js` 时的动态 `import('./care.js')` 兜底（`.catch` 防未捕获异常）。整改后 `site/js/` 为 **53 个模块、247 条静态依赖、0 个静态循环依赖**（另含 2 条动态 `import`：`views/freevax.js => views/home.js` 与兜底路径 `views/home.js => views/care.js`）。`store.js` 与 `roles.js`、`agent-owner.js` 等核心模块间无静态环（PR-06 已抽离 `role-policy.js`）。
- **渐进类型检查（零新增依赖）**：确认根 `package.json` 及本机/缓存均无 `typescript`/`tsc`，按规则未强加网络依赖或未验 CI `tsc` 命令。新增根 `jsconfig.json`（`allowJs: true`、`checkJs: true`、`strictNullChecks: true`、`noEmit: true`、`target: "ES2022"`），首批覆盖 5 个纯逻辑基础模块并补齐 `// @ts-check` 与 JSDoc 注释：`site/js/dates.js`（顺手将 `Date - Date` 改为 `.getTime()` 相减修复 TS 静态报错）、`site/js/role-policy.js`（为 `includes` 补 `typeof role === 'string'` 窄化）、`site/js/categories.js`、`site/js/bath.js`（`bathDue` 正则测试前补 `typeof ... === 'string'` 窄化与 `BathEvent` typedef）及 `site/js/sync-core.js`。编辑器打开即刻生效；后续有 `typescript` 环境时可运行 `npx --no-install tsc -p jsconfig.json` 验证。
- **踩坑与核对**：① PowerShell 5.1 下内联 `node -e` 易因引号解析失败，扫描与自测改为独立 `.mjs` 脚本执行；② `tools/check-deps.mjs` 初始 `stripComments` 仅过滤注释，补过滤模板字符串及收紧 `export ... from` 正则，避免注释/模板字面量误报，并用独立 5 项临时目录自测验证（正常图+假导入+动态导入、双节点环、三节点 re-export 环、自引用、缺失路径）；③ 用独立脚本核对逐行 `from '...'` 唯一边数与 `tools/check-deps.mjs` 一致（均为 247 条静态边、2 条动态边）。工作树初始未跟踪的根 `package-lock.json` 已移至会话临时目录备份。
- **Windows 合成验证**（Node v24.22.1、Playwright 1.66.1、Chromium 161.0.8219.4）：`check-deps` 临时目录负向自测 **5/5 通过**；`npm run check:guard` 通过（63 个 JS/MJS 文件 `node --check`、三处 `1.20.0`、65 个预缓存文件、唯一 `REVISION` 占位行、53 个模块 / 247 条静态依赖 / 0 个循环依赖）；`npm run verify` **34/34 通过、0 失败**（110.53s）；`npm run test:defects` **0 项剩余（`total: 0`、退出 0）**。
- **状态与遗留**：独立盲审 PASS，已提交 PR 待 Linux CI 验收（未部署）。**未运行项**：因无本地 `typescript`/`tsc`，未执行 `tsc -p jsconfig.json` 实际类型诊断；未测 Linux CI、线上站点与真机。后续可按需将 `vaccines.js`、`checkups.js`、`windows.js`、`care.js` 纳入 `jsconfig.json` 白名单并在确认需要时再评估引入本地 `typescript` CI 步骤。回退仅需撤回本批源码、配置、护栏与文档改动，无需清库或迁移。

### 2026-12-30 · PR-10 智能体旧通路可靠性与远端撤权状态
- 基于 `cac1351`。P0-08 在 `site/js/store.js` 扩展 `commit` 支持可选 `extraWrites` 关联键原子写入与逆序回滚（沿用 `meta`/`remove` 顺序，先写关联日志再写主库，任一步失败整体回滚），并暴露窄入口 `store.applyAgentEvents`（始终串联 `assertEditable` 校验）。`site/js/agent-owner.js` 的 `applyRequest` 与 `undo` 将日程变更、`ids` 与 `history` 纳入同一次原子提交（先校验最新磁盘授权、版本/冲突与上限，提交成功后再更新内存并派发 `agent-grants-changed`）。`receive` 区分业务拒绝（`agentReject: true`）与存储/环境/权限暂态错误：暂态失败绝不写入 `rejected`，保持远端 `pending` 以便恢复后安全重试；`alreadyApplied` 与已落盘历史幂等补发 `applied`/`undone` 回执，不重复新增或误报冲突。保留 P0-13 特殊事项保护、PR-04 回滚、PR-05 隔离、PR-06 角色校验与原有键名/版本 `1.20.0`/SW 预缓存清单不变。
- P0-09 在 `site/js/agent-owner.js` 新增 `isRevokePending`、`pendingRevokes`、`revokeState`（`pending`/`done`）、`revokeRequestedAt`、`remoteRevokedAt`、`revokeError`、`revokeLastAttemptAt`，兼容旧版无 `revokeState` 但仍留有 `secret` 的已撤销记录。`revoke` 先在当前家庭的 `babyrecord.agenda.<fp>` 持久化 `revoked: true` 与 `revokeState: 'pending'`，阻止本机继续执行/排队/重放旧请求；远端 `view: { revoked: true }` 写入采用 `Number.MAX_SAFE_INTEGER`，遇随机 IV 冲突时重读确认 `view.revoked === true` 即收敛为 `done` 并删除 `secret`。`refreshAgents` 先独立重试待完成远端撤权（不被家庭同步错误阻塞、绝不重放旧请求），再处理有效授权；切换家庭时沿用 `familyKeys()` 清理旧 `babyrecord.agenda.*`，并在每次 `await` 前后校验 `key`/`scope`/`isAdmin` 防串传。`site/js/views/agents.js` 与 `site/js/views/settings.js` 明确区分「本机已撤销 · 远端撤权待完成」与「已撤销 · 远端撤权已完成」，隐藏已撤销授权的「查看授权码」，提供大白话提示（含远端未清理前旧客户端仍可能读到旧快照的说明）、手动「重试远端撤权」入口，以及启动/联网/前台/打开设置与管理页时自动重试（监听 `agent-grants-changed` 即时刷新，避免循环重试）。
- **测试与白名单**：删除已迁空的 `test/known-defects/agents.mjs`，清空 `tools/run-tests.mjs` 的 `defects` 白名单并注册 `test/agent-safety-ui.mjs`（9 项：历史写失败回滚保持 `pending` 与幂等重试、主库写失败逆序回滚历史、回执上传中断补发、`undo` 失败不分裂及业务拒绝/P0-13 兼容、陈旧授权与双标签页并发 `create`/`update` 含 `authorize` 竞态窗口幂等不误写 `rejected`、断网撤权重载不丢+UI 提示+禁重放旧请求+手动重试完成并拒查拒入队、响应丢失随机 IV 冲突收敛+旧版撤权记录+打开设置自动重试、切换家庭隔离旧 pending、家庭同步 500 时独立通道仍可完成撤权且不影响其他有效授权+长辈直调 `store.applyAgentEvents` 报 `roleDenied`）。工作树初始未跟踪的根 `package-lock.json` 已移至会话临时目录备份，未触碰 `server/`、`sync/add-item.js` 或 `.github/workflows/`。
- 踩坑：① `test/agenda.test.mjs` 的极简 `Map` 模拟 `localStorage.getItem` 缺失键时返回 `undefined` 而非 `null`，`readRaw` 改为原样保留 `raw` 以避免 `undefined !== null` 误报并发冲突；② `defect-lab.mjs` 固定时钟在同一毫秒内重复写入 `view` 或 `r:<id>` 会被 Worker `updatedAt >` 守卫忽略，新测试按真实时间推进时钟；③ `test/agent-safety-ui.mjs` 中 `reloaded` 新页面需独立挂载断网拦截（否则打开设置会立即自动重试成功），响应丢失模拟改用内存 Worker `send` + `route.fallback()`；④ `views/agents.js` 内部动作失败后以 `autoRetry: false` 重绘，并在取消确认或撤权结束后检查 `isAdmin() && syncStatus().enabled`；⑤ 首轮盲审（`[B-1]`）指出 `applyRequest` 前置冲突/版本检查及 `authorize` 先于 `extraWrites` 执行，并发或陈旧 `grant` 会提前抛 `agentReject` 误覆盖 `applied` 回执；现已将磁盘 `history` 的 `alreadyApplied` 判定提前到前置检查和 `authorize` 回调最前（短路返回），并在 `receive()` 的 `catch` 中先重读磁盘 `history` 再决定是否发 `rejected`。
- Windows 合成验证（Node v24.22.1、Playwright 1.66.1、Chromium 161.0.8219.4）：`node --check`（改动/新增文件及护栏全量 62 个 JS/MJS）通过、`npm run check:guard` 通过（三处 `1.20.0`、65 个预缓存文件、唯一 `REVISION` 占位行）、`npm run verify` **34/34 通过、0 失败**（110.67s，含 `test/agent-safety-ui.mjs` 9/9 与 `test/schedule-safety-ui.mjs` 11/11）、`npm run test:defects` **0 项剩余（`total: 0`、退出 0）**。
- 状态与遗留：二轮盲审 PASS，已提交 PR 待 Linux CI 验收（未部署），未测 Linux CI、线上站点与真机多设备弱网。回退仅需撤回本批源码、测试与文档改动，无需清库或迁移（旧版会忽略 `revokeState` 但仍兼容 `revoked`/`secret`）。

### 2026-12-30 · PR-09 空间上限维护能力与上传性能优化
- 基于 `a7d83a1`。P1-06 在 `sync/worker/src/index.js` 按 50 条分片先查询当前空间已存在的 `id`（含已软删除墓碑），仅对真正新增且不存在的 `id` 计入 `MAX_RECORDS = 20000`；无新增时不执行全空间 `COUNT(*)`。临近上限（`count + newAllowed > MAX_RECORDS - MAX_CHANGES`）时对新增写入附加 `WHERE EXISTS (...) OR (SELECT COUNT(*) ...) < MAX_RECORDS` 原子守卫，防止并发请求突破上限。纯超额请求（无已存在更新/删除且无可执行新增）仍返回 HTTP 507 `quota_exceeded`；混合批次（如 19999 条时同时提交更新、删除、首个新增和第二个新增）允许更新、删除和首个新增成功，并把超额新增放入响应可选字段 `rejected`（绝不影响 P0-06 同时间戳幂等/冲突裁决与 `seq`）。`site/js/sync.js` 将 `res.rejected` 计入本轮 `excluded` / `quotaRejected`，保留未确认状态并提示「同步空间已满，有 N 条新增记录未上传（已有记录仍可修改或删除）」，其余记录与后续批次继续同步，不空转重试。
- P1-11 在 `site/js/sync.js` 用增量构建的 `collectBatch` 取代先全量加密再 `takeBatch` 切片的做法（保留 `takeBatch` 导出兼容），按 `BATCH_COUNT = 300` / `BATCH_BYTES = 700KB` 逐条检查，达上限即停并保留至多 1 条因字节超界未入批的加密缓存 `carry`（按 `id`/`updatedAt`/`deleted`/对象引用或资料字段匹配），且 `skipped`、`failed`、`quotaRejected` 跨轮次跳过，不再重复调用 `ensureRemoteThumb` 和 `seal`。实测未上传记录序列化/加密次数（合成事件，`crypto.subtle.encrypt` 与事件载荷 `JSON.stringify`）：`n=600` 由 `900` 降至 `600`（2 轮，1.00x/条，减少 33.3%）；`n=1200` 由 `3000` 降至 `1200`（4 轮，1.00x/条，减少 60.0%）；含 80 张照片（2 张超 32KB）+ 20 生长 + 5 用药 + 10 照护 + 1 资料的按字节多批上传为 `116/116`（3 轮，1.00x/条）。
- 顺带去抖动：`test/alarm-tag-ui.mjs:201` 原先对包含随机 base64url `token`/`nonce` 的 `callbackUrl.href` 匹配 `/k1batch|K1/`，偶发假失败；现剥离 `token` 和 `nonce` 参数后以 `decodeURIComponent` 校验非凭据部分不含 `k1batch|K1`，保持原安全断言不弱化。
- 测试与白名单：移除已迁空的 `test/known-defects/sync.mjs`，从 `tools/run-tests.mjs` 缺陷白名单移出 `P1-06` 并注册 `test/capacity-perf-ui.mjs`（8 项：满额更新/软删除/复活/507/空间隔离、19999 混合批次乱序、P0-06 共存、并发抢占守卫、客户端混合批次提示、600/1200 O(N) 计数及双设备拉取一致、按字节照片/超限/多类型 116/116）。工作树原有未跟踪 `package-lock.json` 已移至临时目录备份，未触碰 `agent-owner.js`、`server/`、`sync/add-item.js` 或 `.github/workflows/`。
- 踩坑：① 混合照片测试若在存有超限照片时直接 `enableSync()`，会因既有行为在 `lastError` 非空时抛错，测试改为先开启空空间再 `syncNow('manual')`；② `carry` 仅复用本轮未变对象，`ensureRemoteThumb` 成功更新照片对象时会按新引用安全重封。
- Windows 合成验证（Node v24.22.1、Playwright 1.66.1、Chromium 161.0.8219.4）：`node --check` 5/5、`npm run check:guard` 通过（62 个脚本、三处 1.20.0、65 个预缓存文件、唯一 REVISION 占位行）、`npm run verify` **33/33 通过**（108.11s，含 `test/capacity-perf-ui.mjs` 8/8 与 `test/alarm-tag-ui.mjs`）、`npm run test:defects` **1/1 脚本、2/2 精确复现**（`P0-08`、`P0-09`，1.11s）。
- 部署状态与回退：独立盲审 PASS，已提交 PR 待 Linux CI 验收（Worker 未部署）。未动生产数据库，未跑 Linux CI、线上站点与真机验证；仅静态站改动不影响旧 Worker，但 `P1-06` 需在后续授权发布 Worker 后才在线上生效。回退仅需撤回本批 Worker、客户端、测试与文档改动，无需迁移或清库。

### 2026-12-30 · PR-08 家庭同步冲突与失败恢复
- 基于 `a93cf8d`。P0-06 在 `sync/worker/src/index.js` 保留原 API、D1 表与配额逻辑。同时间原密文或相同删除重传直接确认，不增加 seq。随机 IV 使相同内容也可能有不同密文，沿用 `conflicts` 返回当前记录。`site/js/sync.js` 解密后比较规范化内容，确有冲突时采用云端先保存的版本，`views/settings.js` 提示核对。兼容旧 Worker，旧客户端仍需更新才能裁决。旧同步元数据首次重拉一次，修复已误确认或跳过的历史记录。
- P1-02 在 `site/js/store.js` 将四类硬删除时间写入主库内部 `_local.dels`，随主库回滚，隔离时丢弃，导出不携带，照护沿用软删除。新记录覆盖后清旧意图，确认的墓碑由同步元数据接管。踩坑是远端删除落盘后同步信息可能写失败，主库也须保留远端原时间。升级前没有意图的缺项仍按旧策略处理，无法还原实际删除时刻。
- P1-04 逐条隔离损坏或结构异常记录，健康记录继续落盘，持久游标停在异常页之前，设置页可点「立即同步」重拉。换家庭仍整批中止。P1-05 将升级重拉放进可重试的同步流程，保存失败报告错误，结束或取消时释放运行状态。Node 洗澡测试替身缺派发接口，通知改为按环境检查。
- `test/sync-safety-ui.mjs` 新增 15 项，`test/known-defects/sync.mjs` 和 `tools/run-tests.mjs` 移出 P0-06、P1-02。原未跟踪根锁文件已移至仓库外保留，按规定离线无锁安装。Windows 合成数据与内存 SQLite 验证，改动脚本 `node --check` 7/7，`check:guard` 通过（62 个脚本、三处 1.20.0、65 个预缓存文件、唯一修订占位行）。`npm run test:defects` 2/2 脚本，仅 P1-06、P0-08、P0-09 共 3/3 复现。
- Node 24.22.1、Playwright 1.66.1、Chromium 161.0.8219.4 复验 `npm run verify` 32/32（117.88 秒），含 Worker 15/15、同步 15/15、存储 12/12、导入与跨页 14/14、身份 35/35、权限 13/13、日程 11/11、离线启动及同版本升级。`git diff --check` 通过。
- 独立盲审 PASS，已提交 PR 待 Linux CI 验收（Worker 未部署）。未动生产库，未测 Linux Actions、线上站点和真机多设备弱网。回退撤回本批客户端、Worker、测试和文档即可，无需清库或迁移。旧版会忽略新增本机字段并恢复原风险，尤其应先核对未同步删除。

### 2026-12-28 · PR-07 日程改名保护、编辑冲突、稍后提醒与逾期展示
- 初始基线 `a6a1b13`，已变基至含 PR #26 的 `b7f2088`，仅 Agent DB 日志位置冲突，两份记录均保留。P0-13 由 `site/js/{bath,care,store,categories}.js` 兼容旧标题、原约日、剂次和类别，规范化时以可选 `specialType` 保留洗澡、K1、AD 和其他敏感事项的保护。无法识别的类别显示「类别待核对」。`agent-owner.js` 仅收紧 `eligible`，改名、旧客户端回传和合并备份不能解除同编号已有保护。未单独迁移历史记录或改写旧时间戳。
- P1-01 `views/editor.js` 保留打开时的记录快照，`store.js` 在提交及重试时核对权限、内存和磁盘。保存遇修改或删除保留输入，可放弃并刷新或退出。P1-07 在跨页合并后比较日期、时间、提醒列表、完成及取消状态，旧稍后提醒与日程一次落盘。踩坑是另一页可能在编辑期间新增稍后提醒，且旧全屏弹窗仍能续响，`views/alarm.js` 补查最新实例。
- P1-09 / A3 `views/{home,care-schedule}.js` 共用普通日程展示窗口，提前一天预告，当天进入今日事项，逾期持续显示原约日，完成、取消、删除或改期后退出原待确认项。沿用原提醒时刻，不生成每日推送。同步协议、本机键名、旧调用方式和三处 1.20.0 不变。
- `tools/run-tests.mjs` 注册 `test/schedule-safety-ui.mjs`，更新 `test/care-schedule-ui.mjs` 的明日普通预告断言，`test/known-defects/agents.mjs` 移出一项，移除已迁空的 `storage.mjs`、`ui.mjs`。工作树原有未跟踪根锁文件已移出仓库保留，离线无锁安装。
- Windows 合成验证（Node 24.22.1、Playwright 1.66.1、Chromium 161.0.8219.4）：改动脚本 `node --check` 13/13，`npm run check:guard` 通过（62 个脚本、三处版本、65 个预缓存文件和唯一修订号占位行）。`npm run verify` 31/31，整合后复验 96.66 秒，含日程 11/11、存储 12/12、导入多页 14/14、角色 35/35 和权限 13/13、离线启动与同版本升级。`npm run test:defects` 从 9 项降至 5 项，2/2 脚本精确复现 P0-06、P1-02、P1-06、P0-08、P0-09。`git diff --check` 通过。
- 独立盲审 PASS，已整合 main 并提交 PR 待 Linux CI 验收。未部署，未测 Linux Actions、线上及真机推送或快捷指令。未处理同步冲突、离线删除、容量、助手回执和撤权。回退撤回本批源码、测试和文档即可，无需清库，旧版会忽略新标识并重新暴露上述四项风险。

### 2026-12-28 · 身份选择只显示爸爸和妈妈
- 基于 `a6a1b13`。为精简身份选择，`site/js/roles.js` 首装弹窗、`site/js/views/settings.js` 切换下拉框和邀请按钮仅列爸爸、妈妈。历史长辈和未知非空身份仍受 PR-06 限制，设置及弹窗提示「请重新选择爸爸或妈妈」，父母按钮禁用，需管理员邀请切换。保留旧邀请、相册权限及本机铃声，不迁移数据，不改权限策略、存储或同步。
- `test/roles-ui.mjs` 用合成旧库重载，核对按钮、身份原值、权限和旧邀请。`test/role-writes-ui.mjs` 对四位长辈检查禁用按钮和直接切换拒绝。踩坑：`test/storage-safety-ui.mjs` 原先模拟选爷爷，移除选项后会跳过保存，改选爸爸并验证写失败仍回填最新值妈妈。工作树原有未跟踪根锁文件已移到仓库外备份，按规定无锁安装。
- Windows 合成验证通过。改动脚本 `node --check` 5/5，`npm run check:guard` 通过（62 个脚本、三处 1.20.0、65 个预缓存文件及修订占位行）。`npm run verify` 30/30（95.06 秒，含离线与同版本升级、身份 35/35、存储 12/12、导入与跨页 14/14、权限 13/13）。`npm run test:defects` 4/4，原 9/9 项精确复现。`git diff --check` 通过。独立盲审 PASS，已提交 PR 待 Linux CI 验收。未部署，未验证线上或真机。

### 2026-12-28 · PR-06 本机六角色写入校验与全屏止铃
- 基于 `5c45ff4`，修复 P0-07，落实 A2。`site/js/role-policy.js` 提供无界面依赖的判定，`roles.js` 保留六种名称和原调用方式。爸爸、妈妈可编辑，爷爷、奶奶、姥姥、姥爷可浏览、上传/补传、保存缩略图和开关本机铃声，不能编辑记录、照片说明、删除照片或改关键设置。长辈重新选择身份只显示长辈。首装与无身份旧库仍可初始化，原 `setRole`、邀请及无密钥软接受机制保留，仅防本机误操作，不提供可信身份认证。
- `store.js` 的私有提交函数默认检查页面及最新磁盘角色，重试仍检查，照护异步保存前后都检查。相册允许新增及上传状态回填，禁止倒退已上传状态。远端合并、跨页修复和缩略图维护走内部路径。`sync.js` 限制手动改同步设置，计划去重走 `applyRemote`，避免长辈设备被手动删除权限阻断。`photos.js`、`push.js` 保护删除、迁移、清缓存与手动推送设置。
- `views/alarm.js` 长辈仅「知道了」止铃，本页忽略该提醒，不写 fired 或日程，重载仍可能在 15 分钟内再响。爸妈保留完成/稍后与已响一次提交及失败止铃。`alarm-callback.js` 与 `views/actions.js` 复核发起、回执及手动确认。`ui.js`、`views/{home,editor,care,care-voice,growth,paidcat,vaxplan,album,album-viewer,settings}.js` 补齐入口、旧弹窗检查与权限提示。`site/sw.js` 预缓存新模块，版本、存储结构和同步协议不变。
- `test/known-defects/ui.mjs` 与 `tools/run-tests.mjs` 移出 P0-07，注册 `test/role-writes-ui.mjs`。踩坑：相册测试页须设 `#/album` 才会在上传后刷新。四位长辈各测 46 种直调拒写，另测旧弹窗、异步降权、模拟上传、两设备同步和跨页刷新。工作树原有未跟踪根锁文件已移到仓库外保留，按规定无锁离线安装。
- 首轮盲审三项阻断已在 `test/role-writes-ui.mjs` 先复现再验证修复。双页并发时磁盘会省略已存入 IDB 的缩略图，`store.js` 仅允许同一照片经 IDB 确认的缩略图与空值互换，三种上传状态可回填，替换图片仍拒绝。`role-policy.js` 仅兼容空字符串、null 和 undefined 作为未选角色，拒绝 false 和 0。`alarm-callback.js` 遇主库或 settings 结构损坏拒绝发起且不写回执键，保留跨浏览器代转。
- Windows 合成数据验证：Node 24.22.1、Playwright 1.66.1、Chromium 161.0.8219.4。改动脚本 `node --check` 24/24，`npm run check:guard` 通过（62 个脚本、三处 1.20.0、65 个预缓存文件和唯一修订号占位行）。`npm run verify` 30/30（95.25 秒，含离线与同版本升级，原角色 26/26、存储 12/12、导入与多页 14/14、新权限 13/13）。`npm run test:defects` 4/4 脚本，9/9 精确复现（P1-07、P0-06、P1-02、P1-06、P0-08、P0-09、P0-13、P1-01、P1-09）。`git diff --check` 通过。
- 二轮盲审 PASS，已提交 PR 待 Linux CI 验收。未验证 Linux Actions、线上或真机。改期与特殊事项、同步冲突、容量、助手回执及方案 C 身份体系留待后续。回退撤回本批代码、预缓存项、测试与文档，无需清库或迁移，会恢复原越权风险。

### 2026-12-28 · PR-05 备份导入、家庭切换隔离与多标签页防覆盖
- 基于 `90c1a2f`。完成 P0-02、P0-03、P0-04 三项安全保护，保留全部既有 `localStorage` 键名、数据结构、对外 API 签名、三处版本号 `1.20.0` 及旧版/云端协议兼容。未触碰 `server/`、`sync/worker/`、`sync/add-item.js`、`.github/workflows/`。
- P0-02（备份导入与清空本机）：`site/js/store.js` 新增 `parseBackup` / `planImport` / `previewImport`，校验备份结构、唯一/合法编号、日期、提醒、照护记录及 `updatedAt`，损坏备份与保护态均拒绝导入且不改原文。导出自动剥离内部 `_local`。`site/js/views/settings.js` 导入前通过 `pauseSync()` 暂停同步并展示新增、更新、本机独有、已确认待重拉与跳过摘要，默认「安全合并」保留缺项；「仅恢复本机」写入新随机 `localScope`、暂停同步并清空 `acked`/`dels`/`cursor`；「清空本机并断开同步」只清本机与旧家庭辅助键并断开同步，绝不向云端发送删除标记。整库替换及 `meta`/辅助键清理均支持写失败完整回滚。
- P0-03（家庭密钥隔离）：`site/js/sync.js` 在 `enableSync` 中区分首次空库加入、同家庭重连与切换至不同家庭。切换家庭（含粘贴密钥、配对链接 `openPairSheet` / `takePendingPairKey` 及程序直调）必须确认隔离；取消、网络拉取失败或写盘失败均保留原家庭。确认后先拉取新家庭记录再经 `store.resetAll` 原子替换并生成随机 `localScope`（不泄露明文密钥，兼容旧版无 `localScope` 的 `babyrecord.sync`），`site/js/thumbs.js` 与 `photos.js` 按 `localScope` 隔离缩略图/原图缓存并清空待传队列，`app.js`、`agent-owner.js`、`views/{album,album-viewer,care}.js` 同步响应 `isolate` / `detached` 事件中止跨家庭写入与旧视图。
- P0-04（多标签页防覆盖）：`site/js/store.js` 在 `babyrecord.v1` 中维护内部 `_local: { rev, parent, scope }`，写入前重读最新磁盘并通过 `rebase` 合并并发增量（含无 `navigator.locks` 降级与同父版本分支 `repair` 补写），明确删除优先防过期编辑复活；`storage` 事件忽略保护态、无死循环，跨页清空或切换家庭立即转入 `detached` 保护态。`site/js/sync.js` 为 `saveMeta` 增加 `expected` 校验与 `refreshMeta` 重读保护，避免旧 `meta` 覆盖新确认状态或游标。
- 测试与踩坑：`tools/run-tests.mjs` 将 `P0-02`、`P0-03`、`P0-04` 移出缺陷白名单并注册 `test/import-family-tabs-ui.mjs`（14 条用例，覆盖合并/仅恢复本机/损坏回滚/清空不删云端/删后重导再删、空库加入/同家庭重连/切换拦截与缓存隔离/分页拉取去重/解密错类型即刻中止/确认期间暂停本页同步、降级无锁/同父版本修复/删除防复活/照护墓碑防复活/保护态忽略 `storage`/`meta` 并发不互覆、遮罩关闭解锁与重置并发提示）。`test/known-defects/storage.mjs` 与 `sync.mjs` 移出对应 3 项，剩余 10 项（含 `P0-06` 在同家庭重连前提下继续精确复现）。踩坑：① `test/care-ui.mjs` 原全量深比较未排除新增 `_local` 元数据，已改为排除 `_local` 并加验 `scope` 一致与 `parent === prev.rev`。② 新测试首稿在拦截 `/v1/sync` 时误用 `route.fetch()` 且无超时释放门栓导致挂起，已改用本地 `memoryD1` `send`、单测 `{ timeout: 15000 }` 与 `finally` 释放清理。③ 首稿使用非 data URL 缩略图及未复位 `photoApi` 触发 `defect-lab` 未配置路径告警，已改用合成 PNG data URL 并在加入队列后复位 `photoApi`。④ 首轮盲审拦截：`store.js` `rebase` 曾只判定 `!current` 未涵盖照护软删除墓碑（现已阻断过期 `upsertCare`/`finishSleep` 复活墓碑并按较新 `updatedAt` 合并双墓碑）；`sync.js` `enableSync` 分页拉取未按 `id` 去重（现用 `Map` 按 `updatedAt`/`seq` 保留最终状态并保证 `pending` 一致）；另补齐 `ui.js` `confirmSheet` 的 `onClose` 回调（避免点遮罩关闭后 `#btnSyncJoin` 锁死）及 `settings.js` `#btnReset` 并发业务错误文案透传。⑤ 二轮盲审拦截：`sync.js` `applyRemote(..., joining=true)` 6 处解密/类型/结构失败曾吞错继续清空原家庭（现立即抛错保留原家庭与队列，常规增量同步容错不变）；`store.js` `planImport` 与 `sync.js` 双层清除过期 `meta.dels[rid]`（`importJSON` 仅在 `syncedOnly || metaChanged` 写盘，`collectChanges` 在 `!meta.dels[rid] || meta.dels[rid] < meta.acked[rid]` 重算删除时间，活记录确认后清除旧 `dels`）；`sync.js` 通过独立 `switchPauses` 在切换家庭确认前等待在途同步并暂停本页后台同步（且 `#pair=` 启动跳过 `syncNow('open')`），避免自身同步触发误报「同步状态已变化」而保留跨标签页变更拦截。
- Windows 验证：Node v24.22.1、Playwright 1.66.1、Chromium 161.0.8219.4。改动/新增脚本 `node --check` 16/16；`npm run check:guard` 通过（61 个脚本、三处 `1.20.0`、64 个预缓存文件、唯一 REVISION 占位行）；`npm run verify` **29/29 通过、0 失败**（87.74s，含 `test/care-ui.mjs` 36.44s、`test/storage-safety-ui.mjs` 8.94s、`test/import-family-tabs-ui.mjs` 7.12s / 14 passed）；`npm run test:defects` **4/4 脚本、剩余 10/10 精确复现**（4.53s：`P1-07, P0-06, P1-02, P1-06, P0-08, P0-09, P0-13, P0-07, P1-01, P1-09`）。`git diff --check` 通过。
- 状态：三轮终审通过，已提交 PR 待 Linux CI 验收。仅隔离合成数据验证，未验证 Linux Actions、线上站点与真机多页行为。回退仅需撤回本批改动，旧版会重新暴露三项风险且忽略 `_local`/`localScope`。
### 2026-12-28 · PR-04 本机读取保护与写入失败回滚
- 基于 `d0ec7bf`。P0-01 由 `site/js/store.js` 的只读 `loadStatus` / `loadError` 区分首次空库、正常和保护态。读取异常、JSON 或结构损坏时保留原文，拒绝保存与空备份导出。`app.js` 提示恢复，暂停初始化写入和提醒推送刷新。`sync.js` 通过 `lastError` 报告，自动、手动和开启同步均在生成删除前中止。恢复原值后重载解锁。
- P0-05 统一先持久化副本再发布状态和通知，覆盖日程单条与批量增改删、完成与撤销、闹钟标记、稍后提醒、已响记录、照护、生长、用药、相册、设置及远端合并。导入与清空沿用原语义。`photos.js` 主库失败时清理新增临时缩略图，删除成功才清队列和缓存。`ui.js` 和 `views/{editor,growth,home,paidcat,vaxplan,settings,album-viewer}.js` 处理失败提示和控件复原，计划与关联生日一次提交。
- 首轮盲审发现三组调用方遗漏。① `views/alarm.js` 通过 `store.markFired`、`setDone` 的可选参数把稍后或完成与已响标记一次保存，失败留窗重试。「知道了」失败也止铃，仅本页轮询忽略该次提醒，重载后仍以落盘结果为准。② `views/actions.js` 通过一次 `upsertEvents` 确认整批闹钟，单条保存成功才清待核对标记。`app.js` 提示回执保存异常，保护态拦截重绘、选日期。③ `views/settings.js`、`roles.js` 捕获清空、关闭同步、导出及选身份异常，控件按最新设置回填。
- 踩坑：旧库可缺后来新增的集合，但若仍有对应的未删除同步确认，整类缺失（含主键丢失）会触发保护。下载未落盘就确认也会引发下轮误删，现同批保存照护与其他记录，成功后才提交确认、删除标记和游标。同步元数据写失败仍可重试。工作树原有未跟踪根锁文件已移至仓库外保留，按指定无锁命令安装。
- `test/known-defects/storage.mjs` 移出两项，`test/support/defect-lab.mjs` 复用隔离设备与读故障注入，`tools/run-tests.mjs` 纳入 `test/storage-safety-ui.mjs`。`test/alarm-tag-ui.mjs` 补齐批量接口模拟，`test/known-defects/ui.mjs` 在原长辈越权复现中加验提醒编号和已响时间，角色规则未变。
- Windows Node 24.22.1、npm 11.19.1、Playwright 1.66.1、Chromium 161.0.8219.4。改动脚本 `node --check` 21/21，`check:guard` 61 个脚本、三处 1.20.0、64 个预缓存文件和唯一 REVISION 占位行通过。无版本或资源清单变更，发布仍按 site 树哈希更新缓存。
- `npm run verify` 28/28（单测 14、服务 2、UI 12，含离线和同版本升级）。存储专项 12/12，含 29 种操作各两种写入故障、两设备重试、旧库与主键缺失、已确认删除、保护态导入与清空拒写、全屏止铃、单次写盘和通知、模拟快捷指令回执、设置及身份失败回填。`npm run test:defects` 4/4 脚本、剩余 13/13 逐项复现。仅隔离合成数据，未验证 Linux Actions、线上、真机响铃或系统快捷指令。
- 保留键名、结构、旧调用方式与云协议。未处理多页覆盖、导入/清空与家庭隔离、权限、业务规则、同步冲突与离线删除、助手回执等后续风险。二轮盲审通过，已提交 PR 待 Linux CI 验收。回退只撤本批代码、测试及文档，无需迁移或清库。旧版会重新暴露两项风险，遇读取异常应保持暂停同步。

### 2026-12-28 · PR-03 自动测试与发布门禁
- 基于 `ac48596`。新增 `tools/check-guard.mjs`，在 `package.json` 注册两个命令，沿用原测试白名单。新增 `.github/workflows/ci.yml`，修改 `.github/workflows/deploy.yml`，移除外部压缩包导入及直推 main 入口（P0-15）。验证任务只读，只有通过 `needs: verify` 的 deploy 任务可写，保留图标、.nojekyll、SW 树哈希注入校验与 `./site` 发布配置。
- 踩坑：另一个已启动的普通 npm 安装同时写入本工作树，首次无锁安装报 Playwright 目录非空。将并发安装留下的根锁文件移至仓库外保留，重试指定无锁安装成功。Windows 检出为 CRLF，护栏按行核对占位符，不放宽行内格式。
- Windows 验证：Node v24.22.1、npm 11.19.1、Playwright 1.66.1、Chromium 161.0.8219.4。`node --check tools/check-guard.mjs` 与 `npm run check:guard` 通过（61 个脚本、三处 1.20.0、64 个预缓存文件、唯一 REVISION 占位行）。临时副本中版本错、缺文件、大小写错、越界、动态路径、占位错误、嵌套脚本语法错均退出 1，verify 遇护栏失败未启动基线。
- `npm run verify` 基线 27/27，`npm run test:defects` 复现 15/15，无缺项，均退出 0。Node 解析两份 YAML，核对触发、权限、依赖与保留的发布步骤通过。用 Windows Git 的 sed/grep 对 HEAD 中的 SW 做内存演练，仅 REVISION 行变为 site 树哈希。
- 状态：已提交并创建 PR 待 Linux Actions 实测。未修改任何 `site/` 或业务源码，未部署，未改线上设置。发布流程需另行授权验证，真机未验证。

### 2026-12-25 · PR-02 关键风险合成数据特征测试
- 基于 `751617c`，`package.json`、`tools/run-tests.mjs` 新增独立 defects 白名单、逐文件执行与编号汇总。提取 `test/support/memory-d1.mjs` 复用内存 SQLite，`test/support/defect-lab.mjs` 用真实 Worker、隔离 Chromium 上下文、固定时钟与受控写入故障。只装载被测模块，拦截全部页面请求，不启动应用定时器。
- `test/known-defects/` 复现清单：`storage.mjs` 覆盖 P0-01、P0-02、P0-04、P0-05、P1-07；`sync.mjs` 覆盖 P0-03、P0-06、P1-02、P1-06；`agents.mjs` 覆盖 P0-08、P0-09、P0-13；`ui.mjs` 覆盖 P0-07、P1-01、P1-09。按 A2 验证长辈全屏提醒越权，按 A3 核对普通日程在首页缺逾期、照护缺逾期与明日预告。
- 踩坑：工作树初始已有未跟踪根锁文件，已移至仓库外保留，用 npm 离线缓存无锁安装。P1-09 首测因照护页请求图标被拦截而报未确认，补充仅从仓库读取该图标后通过。模拟浏览器不可用时 14 项逐条报原因，P1-06 仍复现，套件退出 1。无效套件参数退出 2。
- Windows 验证：Node v24.22.1、npm 11.19.1、Playwright 1.66.1、Chromium Headless 161.0.8219.4。`npm test` 27/27，`npm run test:defects` 连续两轮各 15/15、逐条 JSON 一致，均退出 0。7 个脚本 `node --check` 通过。
- 状态：已提交并创建 PR 待审阅。未修改任何业务源码、未部署、Linux/Actions/真机未验证。未连接生产服务。15 条风险均待 PR-04～PR-10 分项修复并转入回归。

### 2026-12-25 · PR-01 统一安全回归入口，修复三项 UI 误报
- 目的与范围：基于 `origin/main` 的 `b93544e`，用 `package.json` 和 `tools/run-tests.mjs` 替换退出 1 的占位命令。按白名单逐脚本执行，单独清理临时目录。Worker 使用回环随机端口、实际处理器和内存 SQLite，照片服务用合成数据。
- 复现与修复：`test/roles-ui.mjs` 原有 24 项通过，仅写死的 1.15.0 失败。改查 APP_BUILD、appVersion、SW VERSION 与设置页显示，使用随机端口，截图仅在 `SAVE_TEST_SHOTS=1` 时保存。`test/album-optimized-ui.mjs` 曾读到 30 个格子，现等 details 收起且异步 toggle 清空节点。`test/download-ui.mjs` 曾读到“保存中…”，现等缩略图就绪提示、保存和分享完成，保留字节及权限断言。
- Windows 路径阻断：`test/care-schedule-ui.mjs` 与 `test/support/album-harness.mjs` 改用 fileURLToPath 解码盘符和中文路径，相册按请求路径提供隔离配置。`test/sync-batch-ui.mjs` 去掉 Linux 专用浏览器路径，沿用 Playwright 默认 Chromium。
- 排除：`test/e2e.mjs`、`sw-upgrade.mjs` 依赖固定路径、旧版快照并写文件，`daypanel-ui.mjs`、`meds-ui.mjs`、`freevax-ui.mjs` 等读取外部样本，`*.local.mjs` 依赖个人环境。其余依赖已有服务、样本或写截图的历史脚本也未运行，完整列表见运行器。
- Windows 验证：Node v24.22.1、npm 11.19.1、Playwright 1.66.1、Chromium Headless Shell 161.0.8219.4。`npm run test:unit` 14/14、`npm run test:service` 2/2、`npm run test:ui` 11/11、`npm test` 27/27，均退出 0。三个修复脚本再用 node 顺序执行三轮，9/9 跑到末尾，角色每轮 26 项通过。另在内存模拟子进程退出 7，确认继续执行下一项、列出失败脚本并退出 1。
- 状态：已提交并提交 PR 待审阅。未修改 `site/` 产品代码、未部署、未真机验证。未运行 Linux、GitHub Actions 或线上验证。

### 2026-12-25 · 云端架构审查交接（文档分支）
- 新增 [Codex 交接](CODEX_HANDOFF.md)，明确先审查再重构。方案 C 仅确定普通日程归属，迁移子步骤和开发阶段分别编号，避免提前实施。
- 核对 main 029e515、发布规则、测试入口和文档范围。仅文档，未运行应用测试、未部署，待交付阶段 0 审查报告。
### 2026-12-24 · 日程连接表单
- family-agenda 首次部署成功，发现文档 200，未授权 MCP、列表均 401。浏览器提交可能被 no-referrer 隐去 Origin。agenda/worker.mjs 表单改 strict-origin，成功跳转禁发来源，保留同源、PKCE 和同意凭据检查，区分来源、授权码、会话错误。
- 本地模拟 OAuth 与日程服务，空来源、跨源、无效授权码均 403，同源有效提交 303。a42577c 已自动上线，线上无来源 POST /authorize 返回新版 403 提示。Google 实际连接待真机复核，未写入生产数据。
### 2026-12-23 · v1.20.0 单独授权普通日程
- site/js/agent-*、views/agents 和设置入口、agent.html、app、缓存版本与 store 回滚，agenda/ 独立 Worker，test/agenda.test.mjs。授权手机单独核验权限、记录版本和操作日志，不改原同步协议。见[接入说明](../agenda/README.md)。
- 家庭密钥不能用于助手登录，改用独立空间与临时公钥配对。授权手机不在线只排队。周期按指定次数展开，暂不开放医疗与特殊事项规则。已导出的授权内容无法追回。
- 37 项 Node 测试通过，合成数据双浏览器窄屏跑通配对、双周新增、改单次和查询。Wrangler dry-run 通过，本地 Worker 模拟授权码验证后完成注册、PKCE 和工具发现。[静态站发布](https://github.com/lj-lioo/baby-record/actions/runs/51336149732)成功，已核对 462618c 发布分支文件、原网址配置 1.20.0、SW 修订号与 agent.html 和入口模块。独立 Worker 需 Cloudflare 授权。未验证真机、生产写入或第三方账号连接。
### 2026-12-22 · 建立接手与维护机制
- 文件：根目录 `AGENTS.md`、本页；建立同提交/PR 的更新要求。不改应用代码、部署配置和数据。文档改动，不涉及应用测试。
### v1.19.2 · 洗澡按实际完成滚动
- [069a8d2](https://github.com/lj-lioo/baby-record/commit/069a8d2b0276dd144098c727cf37e5732bf80f71)：`site/js/bath.js`、存储和日程界面接入到期卡与撤销；`site/config.js`/`sw.js` 更新版本；新增/调整 bath、care 逻辑及界面测试。回归覆盖跨年、撤销和双设备离线同周期完成。[部署记录](https://github.com/lj-lioo/baby-record/actions/runs/50697312984)，无真机验证结论。
### v1.19.1 · 擦脸计数与 K1
- [3aa024b](https://github.com/lj-lioo/baby-record/commit/3aa024b5ad612a79e40ad6e6ca9ef541dc588686)：`site/js/care.js`、`store.js`、照护/日程视图及相关测试。擦脸可撤销、按日重置、两台设备同分钟的独立记录仍可同步；K1 提前一天出现，逾期确认保留剂次关联。
### v1.19.0 · 自然日与夜间模式
- [6d83703](https://github.com/lj-lioo/baby-record/commit/6d83703ceb8dfbc705aabaf048809342a684eb1a)：`care.js`、语音、存储、视图及 `theme.js`；保留原始事件，调整日分组、睡眠分摊、夜间模式和照护快捷入口，提交包含自然日与 UI 回归。行为细节从对应测试核对。

## 新记录模板
`日期/版本 | 目的 | 文件/模块及行为 | 复现/原因/解法或无 | 已跑测试及结果 | 部署/待验证 | 提交或 PR`

失败尝试若会影响接手也要写入，别记录凭据、真实数据或长篇终端日志。
