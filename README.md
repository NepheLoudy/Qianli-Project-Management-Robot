# 飞书项目管理追踪器

飞书云文档小组件 + 后端服务 - 项目管理与 DDL 播报系统

## 功能特性

### 1. 项目管理多维表格
- 项目名称、负责人、截止日期、优先级、状态管理
- 支持分组（category）
- 支持父子层级结构（parentId）
- 优先级：high（高）/ medium（中）/ low（低）——**2026-12-03 起由算法每日自动维护**（详见下方「项目优先级自动评估」），表格里手改后该条 7 天内不被覆盖
- 状态：pending（意外暂停）/ in_progress（进行中）/ waiting（待认领）/ completed（已完成）/ died（已截止）
- DDL 倒计时显示，临近 DDL 高亮提醒

### 2. 群机器人 DDL 播报（4 群分组 + 负责人群整合）
- **每两天一次**（2026-12-29 曼波定；`DDL_BROADCAST_INTERVAL_DAYS` 可配，默认 2，=1 恢复每天）12:05 自动播报 DDL 情况（2026-09-19 起 12:05 与 duty-bot 12:00 值日播报错峰防 bitable 限频）
- **播报群对应人员字段**：owner 群 / dkyj 组（电控）/ **hw 组（硬件，2026-12-17 拆群新增）** / sj 组 / xy 组——dkyj 与 hw 共享 dkyjcontributers 字段，按成员部门过滤（groupMembershipService 双重兜底：PM_USER_GROUPS → 通讯录部门归一化 → 解析不出兜底归电控老群）
- 每个群只播报「对应人员字段有人的项目」，避免重复通知
- **负责人群整合播报（2026-09-22 起；2026-10-13 拆为独立 10:00 定时）**：每天 **10:00**（`LEADER_CRON_SCHEDULE`，先于 12:05 各群常规卡）把**逾期 + 临期（`DDL_ALERT_DAYS` 内）**跨播报群汇总（各人员字段并集，不分群口径）在负责人群播一遍，卡头 **@ 指定负责人**（`LEADER_MENTION_OPEN_ID/MENTION_NAME`，现=贺韵洁，open_id 已过通讯录核验；2026-12-01 人事变动接替章子赫）；只含逾期/临期两栏（周概览/工单分栏/语录不上此卡），两栏全空当日不发送；与主播报**各自独立当日标记**（互不阻塞互不去重），失败重试同主播报口径（限频+瞬时网络退避）
- **父项目负责人归并**（v62）：父项目负责人是总负责人，播报时其各人员字段的成员视为名下**所有子项目**也有他——子项目自身负责人维持原有逻辑（自身成员优先），父项目成员沿父子链归并进子项目后按人去重；归并只作用于播报归属与卡片 @，不改写看板数据
- 仅播报 `in_progress` 和 `waiting` 状态的项目
- 已逾期项目提醒、2 天内到期项目 @负责人提醒、本周到期项目概览
- 支持父子层级结构，按层级依序完整播报，子记录自动缩进
- 同一 webhook / 群聊 ID 自动去重，防止同一群收到多张播报卡
- 支持 `/test-ddl` 手动测试播报（测试卡只发对应播报群，**不含负责人群整合卡**；整轮重跑走 `POST /api/bot/test-broadcast`（运维台按钮，受「今日已播报」标记限制）；负责人群卡独立 10:00 定时发送，手动补发走 `POST /api/bot/test-leader-broadcast`（受负责人任务自己的当日标记限制））
- **播报卡片版式（2026-12-03 迭代）**：不再展示「优先级」行（优先级转由算法自动维护，见「项目优先级自动评估」）；截止日期并入项目行首行；子项目行只留项目名——组名以父行「XX组 - 项目」为准不再逐行重复（组别名本身以「组」结尾时不再叠加成「XX组组」）；各分栏内项目按优先级评分降序排列（最该先处理的浮到栏顶）

### 2.5 项目优先级自动评估（2026-12-03 看板设计迭代）

- **每天 09:40**（`PRIORITY_CRON_SCHEDULE`，先于 10:00 负责人群整合卡）重算项目表 `priority` 单选并写回（`PRIORITY_AUTO_ENABLED=0` 整体关闭；进程重启时当日漏跑自动补跑，当日标记幂等防重）
- **评分**（0~100，纯函数 `priorityService.computePriorityScores`，播报排序与每日写表同一口径）：
  - **时效压力 T（0~65）**：逾期 50+逾期天数×1.5（封顶 65）／当天 38／剩 1~2 天 34~30／3~7 天 24→12／8~14 天 10／更远 4／无 DDL 10
  - **本人挤压度 P（0~30）**：取项目全部有效成员（effMembers 五字段并集，含父负责人归并）中压力最大者——名下「3 天内到期或已逾期」（`PRIORITY_HOT_DAYS`）每件 +5（封顶 5 件），名下进行中件数每件 +1（封顶 8），合计封顶 30。**「一个名字名下同时有多件迫近逾期」时，他名下的每件都会被抬高**——这正是让热点人物的项目浮到栏顶的信号
  - **卡点 K（0~9）**：waiting 待认领 +6；父项目名下未收尾子项目每件 +1（封顶 3）
  - **进度压力 A（0~10，2026-12-17 立项时间入算）**：立项时间=表 createdAt——有 DDL 未逾期按时间消耗比 p=已耗÷(立项→DDL 全窗) 给分（p>0.5→2 / p>0.8→5；已逾期不叠 A，逾期惩罚由 T 独占防双重计压）；无 DDL 按立项年龄分档（≥14 天 3 分 / ≥30 天 7 分 / ≥60 天 10 分）；`PRIORITY_AGING_ENABLED=0` 可整体关闭
- **升降档滞回**（防每日重算抖动）：升档线 high 70 / medium 36，保档线 high 60 / medium 30——分数在带内时当前档保持不变；**逾期 ≥3 天的项目兜底至少 medium**；**无 DDL 且立项 ≥30 天（`PRIORITY_AGED_NO_DDL_FLOOR_DAYS`）同样兜底至少 medium**——不许长期挂低档静默
- **人工优先**：状态文件（`PRIORITY_STATE_FILE`，默认项目根 `.priority-state.json`，生产外迁 hub-data）记录算法上次写入值；一旦发现当前值被人工改过 → 该条锁定 `PRIORITY_MANUAL_HOLD_DAYS`（默认 7 天）算法不碰，期满后以人工值为新基准继续自动维护
- **首轮接管只升不降**：功能上线当天不把人工历史填写的档位整体冲掉，次日起完整生效
- **失败降级**：写表失败（如限频）不落当日标记、下次自动重试；纯 warn 不阻塞任何播报主流程
- 窗口：`GET /api/priority/status`（只读评分全景）、`POST /api/priority/refresh`（手动重算，X-API-Token，body `{force, dryRun}`）

### 3. 维护日志
- 版本更新记录管理
- 每次确认版本后将功能更新内容写入日志
- 按时间倒序显示日志列表
- 存储在飞书多维表格的「维护日志」表中

### 4. 论坛帖子记录（原关键词监听，2026-10-08 v125 迭代；2026-10-12 v128 起含全群特例）
- 监听指定群聊（`KEYWORD_CHAT_ID`，千里论坛群）：**仅记录「`#话题` + 空格/换行」开头的帖子**（对齐《论坛机器人使用指南 v1.0.0》；v125 前为全量发言记录）。话题清单在 `server/src/config/keywords.json`（13 话题：重装/步兵/空中/飞镖/征集/实验/分享/讨论/基建/哨兵/运营/答疑/小贴士），改文件即生效无需重启
- **全群特例（v128）**：`#小贴士` 不限千里论坛群——**任意群**（网关全量转发，非 @ 也收）发的 `#小贴士` 帖子都落表；其余 12 话题仍仅限论坛群。落表口径不变：正文与图片须在**同一条消息**里（富文本帖）才一并入库，纯图/后续补发的单独图片消息不算（无 # 开头文本不判定）
- 判定细则：话题词须整段命中开头——「`#步兵 冲鸭`」「`#步兵\n冲鸭`」算，「`#步兵冲鸭`」（无分隔）与消息中间出现的 #话题不算；单独「`#步兵`」无正文也算帖子（正文存「(无正文)」）
- 记录到多维表格：时间、发送人、组别（全部发言）、**话题（单选，v125 新增，脚本 `scripts/add-keyword-topic-field.js` 幂等补建；新话题值写入时单选自动建选项，小贴士无需手工加）**、消息内容（=去话题前缀的正文，拼回话题即原帖）、图片；普通闲聊不再入库，历史数据不动
- 兜底语义：`keywords.json` 的 `enabled=false` 关闭监听（全群特例一并关闭）；话题清单被清空视为误配置，**兜底回全量记录**并 warn（防论坛静默停摆，仅目标群）；「话题」字段写入失败（部署窗口期表未建字段）自动降级为无话题记录，正文/时间/发送人不丢
- 图片真入库：IM `image_key` 不能直接作附件 file_token（飞书限制），自动走「下载消息图片 → 重传多维表格」转存——下载走消息资源接口 `GET /im/v1/messages/{message_id}/resources/{file_key}`（用户发的图不能用机器人图片下载接口，v101 换道），上传需 `drive:file:upload` 权限；单张转存失败只跳过该张，全部失败降级为**无图记录**，文本/时间/发送人不丢
- 前端可按分组折叠/展开查看
- 注意：群里 @机器人的消息走对话链路，不会被本功能记录；动态广场热力图由用户侧仪表盘按「话题」字段自行配置（动态广场写入维持 2026-09-20 拍板的用户自维护，机器人侧停写开关不恢复）

### 5. 机器人对话功能
- @机器人激活对话（群聊），私聊直接响应
- 支持指令系统（2026-09-14 起 `/help` 只向群聊展示成员相关指令，运维/诊断类仍可直接使用但不展示）：
  - `/help` — 显示帮助信息
  - `/lottery` — 查看抽奖奖池与概率；`/<触发词>`（如 `/抽奖`）— 抽一次奖（触发词在 抽奖配置表.xlsx 定义，动态进 /help）
  - `/status` — 查看服务运行状态 + 舰队健康快照（部署目标本机 7 服务 health 探测 + 网关长连接/投递统计，2026-09-21 v105 起——管理员私聊即可远程看状态，不依赖开发内网）（运维，不在 /help 展示；群内任何成员可触发为既定设计 2026-09-14 口径，非漏洞）
  - `/test-ddl` — 手动触发 DDL 播报测试（与正式播报同内容，可作部分失败后的补发）（运维，不在 /help 展示；群内任何成员可触发为既定设计 2026-09-14 口径，非漏洞）
  - `/keywords` — 查看论坛话题清单（v125 起为帖子判定依据）（运维，不在 /help 展示）
  - `/autoreply` — 查看关键词自动回答表（群消息表 / @触发表两张）（运维，不在 /help 展示）
  - `/history` — 查看近期播报历史（运维，不在 /help 展示）
  - `/print-*` — 3D 打印指令转发（bambu；2026-10-29 起转发体透传 `senderId`=飞书 open_id）
  - `/print-bind` — 打印账号飞书自助绑定（转发 bambu；群内 @机器人 或私聊发 6 位绑定码——私聊豁免 2026-10-29 起）
  - `/print-pickup` — 打印取件回执（转发 bambu；打印完成私信内回复 6 位取件码即回执+清闸——私聊豁免 2026-10-29 起；两条豁免仅此，其余指令私聊仍限白名单）
  - `/approval-*` — 财务指令转发（approval-bot；审批群内指令整体切换为财务）
- **发票采集观察转发（2026-09-25 起）**：队员**私聊**机器人发发票图片或 PDF/文件，hub 自动 fire-and-forget 转给 approval-bot `POST /api/invoice/collect` 识别入台账（不阻塞消息管线；识别结果/打回/回执均由 approval-bot 私聊回复，hub 不代答）；与值日照片凭证双线并行互不干扰
- 消息去重机制，防止重复处理
- 事件由 feishu-gateway（本机唯一长连接）转发到 `/api/feishu/event`，本服务 `FEISHU_USE_LONG_CONNECTION=false`

### 6. 逾期项目私聊确认
- DDL 播报时自动识别逾期项目，向负责人（owner）私聊发送确认消息
- 子项目自身无 owner 时，确认私聊回退给父项目 owner（总负责人，v62 起）
- 每条确认私聊带**确认编号 N**（同 owner 内按发送序递增，12h 窗口内稳定）
- 引导用户回复「是」或「否」确认项目是否已完成；回复「是」自动将项目状态更新为 completed
- **多项目定向回复（2026-09-21 起）**：同一人多个项目同时逾期时，回复「编号+是/否」定向确认（如 `2 是`、`1 还没`，支持 `2是`/`2：是`/`#2 是` 形态）；私聊裸回「是/否」且有多条待确认时**不再猜最近一条**，改为回编号清单引导定向；单项目裸回复行为不变；编号不存在时提示当前清单
- @提及文本通过富文本（post）渲染，确保正常显示无乱码
- **问询走私聊**：DDL 播报后向 owner 私聊发确认消息，回复也在私聊里识别（v51 起群聊问询已下线）
- 待确认记录 **12 小时**时效（`DDL_CONFIRM_WINDOW_HOURS` 可配）过期清除；超时未回复项目保持原状态，下次 DDL 播报（默认两天一次 12:05）重新询问

### 7. 每日随机语录
- DDL 播报卡片末尾添加语录栏目
- 从多维表格语录表随机选取一条
- 1 小时缓存机制，减少 API 调用
- 语录表为空或读取失败时静默跳过

### 8. 会议卡片提醒
- 监听机器人所在**所有群聊**的会议卡片消息
- 检测类型：`video_chat`（群聊视频会议卡片）、`share_calendar`、`calendar_event`、`interactive`
  （`share_chat` 群聊分享卡片与会议无关，不触发）
- 检测到会议卡片后自动 @所有人 提醒参会
- 5 分钟内同一群不重复触发

### 9. 关键词自动回复（本地回答表）
- **填写入口：项目根目录 `关键词回答表.xlsx`**（两个工作表，填写规则完全相同；详细规则见表内「使用说明」工作表）
  - 「**关键词回答**」工作表 → 群消息（未@机器人）命中即回，同时是 @我 时的**回落表**
  - 「**@触发回答**」工作表 → **只有群里 @机器人 才会命中**，优先级高于「关键词回答」（先查它，未命中再回落）
  - 「关键词」列：触发词，同义词用逗号/顿号/分号分隔放同一格，`#` 开头行=注释
  - 「回答」列：支持 `/` 分隔**多个候选回复**，触发时按概率加权随机抽一条
  - 「概率1/2/3…」列：回答列右侧顺延，按候选顺序填 **0-100 整数**（总和 100）；留空候选自动均分剩余概率，全留空=等概率，填 0=永不触发，总和超 100 自动按比例压缩（同步时警告）
- `npm run push` 开头自动把两个工作表各转成一个 JSON 再部署（`server/src/config/autoReplies.json` 与 `autoRepliesMention.json`；转换脚本 `scripts/syncAutoReplies.js`，也可 `npm run sync:auto-replies` 只转存不部署）；**JSON 是生成物，勿手改**
  - 工作表按名字精确匹配（不再回落到第一个工作表）；某个工作表不存在时只跳过该表（记提示、不阻断部署、不动既有 JSON）
- 运行时每次收到消息都重读 JSON，**部署完成后改动即时生效，无需重启**
- 触发：消息文本**包含**关键词即命中（不分大小写）；一张表内命中多条规则时，每条规则各抽一条回复合并发送；跨表不合并——先命中的表胜出
- 生效范围（与原关键词监听插件**分立**，互不依赖）：
  - 群消息（未@）：只查「关键词回答」表，**机器人所在的全部群**（含财务审批群、值日专用群）命中即回复；`AUTO_REPLY_CHAT_IDS` 可收窄（逗号分隔 chat_id，留空或 `*` = 所有群）
  - 群里 @机器人：先查「@触发回答」表，未命中回落「关键词回答」表；两表都没命中才回默认欢迎语（审批群的 `/approval-*` 指令路由不受影响）。**值日管辖群例外**：@消息先经值日分支——看板触发词（带不带 `/` 均可）出看板、@+纯图片静默吞掉、关键词命中照常回答，其余回策略下发的引导语（基础指令关闭，不会到欢迎语）；**非管辖群**里 @ 值日指令回「请到值日专用群或私信办理」提示；管辖群与规则由 duty-bot `GET /api/duty/policy` 下发（断联时按本仓 `DUTY_CHAT_ID` 兜底；groupChatIds 空=不限制，与 duty-bot 判定口径一致）
  - 私聊：**不返回回答内容**——命中任一表只回「⚠️ 关键词自动回复仅面向群聊开放，请在群里 @我 使用。」；没命中仍是欢迎语（私聊指令白名单不受影响）
- 指令/接口：`/autoreply` 分两段查看两张表（含概率）；`GET /api/autoreplies/config` 读「关键词回答」表、`GET /api/autoreplies/mention-config` 读「@触发回答」表；`/keywords` 仍只管原监听插件
- 定制窗口（顶层 AGENTS「机器人后端定制窗口」）：`GET /api/autoreplies/rules?table=group|mention` 读当前生效规则（`.local.json` 优先）；`POST /api/autoreplies/rules`（`{table, rule:{keywords:[], answersText:"每行一条 回答|权重"}}`）新增/更新——写入不再做值日域保留词校验（2026-09-13 口径：值日助手仅 @ 与私聊触发、未@关键词回答全群统一，无撞车面）；`POST /api/autoreplies/rules/delete`（`{table, keywords:[]}`）删除；`POST /api/autoreplies/enabled`（`{table, enabled}`）启停整表。**改动写部署目标 `.local.json` 即时生效**；`npm run push` 会用本地版本覆盖该文件，持久批量编辑仍以本地 `关键词回答表.xlsx` 为准（运维台「定制中心」已内置这套编辑器）
- 回复方式：引用回复原消息，失败降级为直接发送
- 防干扰：其他应用/机器人发出的消息（如 webhook 播报卡片）不触发；指令优先于自动回复（审批群 `/approval-*` 照常转发）
- 属对话回路（用户消息触发的即时应答），不受晚间静默窗口限制
- `/status` 显示启用状态与两张表的条数

### 10. 抽奖（一个工作表 = 一个抽奖指令 = 一个奖池）
- **玩法**：`抽奖配置表.xlsx` 里**每个工作表对应一个独立的抽奖指令**，**工作表名即指令名**——sheet「抽奖」→ 群里 @机器人 发 `/抽奖` 即从该表奖池按概率抽一条奖品文字原文回复；复制工作表改名（如「转发抽奖」）→ `/转发抽奖`，就是新抽奖
- **奖池表只有「奖品」「概率」两列：一行 = 一个奖品**，行数不限，往下加行即可
  - 「奖品」列填奖品文字，抽中的文字**原文回复**（表情/祝贺语直接写进奖品文字）；以 `#` 开头的行 = 注释行不同步（兼容旧格式：行首任意列以 `#` 开头都视为注释）
  - 「概率」列 = 相对权重份数：0-100 的数（如 5 和 95 → 5%/95%）；留空 = 1（等概率参与）；0 = 永不抽中；总和不必凑满 100（自动归一化）
  - 工作表没有有效奖品行时该指令暂不生效（填上再 push 即生效）；**没有「奖品」表头的表（如「使用说明」）自动忽略**——说明/草稿随便放
- 触发路径：chatService 指令分支的**动态指令**——静态指令表（/help /lottery 等）优先，未命中再查各抽奖指令，仍未命中才落 /print-* 与未知指令；值日管辖群同样可用（先于基础指令关闭的引导语）；**审批群不开放**（指令面固定 /approval-*）；私聊按指令白名单口径
- 全部奖池动态进 `/help`；`/lottery` 查看所有奖池与概率；`LOTTERY_CHAT_IDS` 可收窄生效群范围（留空或 `*` = 所有群）；定制窗口（`.local.json`）可临时另加表格之外的奖池
- `npm run push` 开头自动同步（`scripts/syncLottery.js`，也可 `npm run sync:lottery` 只转存不部署）→ `server/src/config/lottery.json`（生成物，勿手改）；运行时每消息重读，**部署后改动即时生效，无需重启**
- 定制窗口（顶层 AGENTS「机器人后端定制窗口」）：`GET /api/lottery/rules` 读当前生效规则（`.local.json` 优先）；`POST /api/lottery/rules`（`{keywords:[], answersText:"每行一条 奖品|概率"}`）新增/更新、`POST /api/lottery/rules/delete`（`{keywords:[]}`）删除、`POST /api/lottery/enabled`（`{enabled}`）启停（写端点均需 `X-API-Token`）。**改动写 `.local.json` 即时生效**；`npm run push` 会用本地版本覆盖该文件（备份+条数守卫同回答表），持久批量编辑仍以本地 `抽奖配置表.xlsx` 为准
- 其它：命中向网关上报统计（feature=`抽奖`，队员活跃归因）；回复走指令统一回复链路（引用回复，失败降级直接发送）；属对话回路，不受晚间静默窗口限制

## 项目结构

```
project-management-robot/
├── widget/                       # 飞书云文档小组件（前端）
│   ├── src/
│   │   ├── components/
│   │   │   ├── ProjectTable.tsx      # 项目管理表格（父子层级）
│   │   │   ├── DDLBoard.tsx          # DDL 看板
│   │   │   ├── MaintenanceLog.tsx    # 维护日志
│   │   │   └── KeywordTracker.tsx    # 关键词监听记录
│   │   ├── api.ts                    # API 接口
│   │   ├── App.tsx
│   │   └── index.tsx
│   ├── app.json
│   ├── package.json
│   ├── tsconfig.json
│   └── webpack.config.js
├── server/                       # 后端服务
│   ├── src/
│   │   ├── feishu/
│   │   │   ├── client.js            # 飞书 API 客户端
│   │   │   ├── bitable.js           # 多维表格 API
│   │   │   ├── bot.js               # 机器人消息（@标签 / 富文本）
│   │   │   └── eventSubscription.js # 事件订阅（长连接）
│   │   ├── services/
│   │   │   ├── projectService.js    # 项目服务（层级 / 4 群过滤）
│   │   │   ├── logService.js        # 维护日志服务
│   │   │   ├── keywordService.js    # 关键词监听服务
│   │   │   ├── autoReplyService.js  # 关键词自动回复服务（autoReplies.json + autoRepliesMention.json）
│   │   │   ├── lotteryService.js    # 抽奖服务（lottery.json/.local.json，一个工作表=一个指令=一个奖池）
│   │   │   ├── chatService.js       # 对话 / 指令服务
│   │   │   ├── ddlConfirmService.js # 逾期确认服务
│   │   │   ├── ticketCloseService.js # 工单分栏取数（主链路 API + 降级直读）
│   │   │   └── meetingReminderService.js # 会议卡片提醒
│   │   ├── cron/
│   │   │   └── index.js             # 定时任务
│   │   ├── utils/
│   │   │   └── quietHours.js        # 晚间静默闸门（播报积压补跑）
│   │   ├── config.js                # 配置（4 群播报 + 负责人群整合播报）
│   │   └── index.js                 # 入口
│   ├── package.json
│   └── .env.example
├── 关键词回答表.xlsx             # 关键词自动回答填写入口（「关键词回答」+「@触发回答」两个工作表，push 时各转一个 JSON）
├── 抽奖配置表.xlsx               # 抽奖填写入口（一个工作表=一个抽奖指令=一个奖池，push 时转 lottery.json）
├── scripts/
│   ├── syncAutoReplies.js        # 关键词回答表.xlsx → autoReplies(.Mention).json 转换脚本
│   └── syncLottery.js            # 抽奖配置表.xlsx → lottery.json 转换脚本（一个工作表=一个指令=一个奖池）
├── push.js                       # 一键部署脚本（Git + 部署目标小电脑）
├── auto-deploy.js                # GitHub Actions 时代旧部署脚本（已不用，仅存档）
└── README.md
```

## 部署步骤

### 一、准备工作

1. **飞书开发者账号**：访问 https://open.feishu.cn/ 注册
2. **创建企业自建应用**：进入开发者后台 → 创建企业自建应用，记录 `App ID` 和 `App Secret`
3. **开通权限**：
   - 云文档多维表格：`bitable:app`
   - 获取用户信息：`contact:user.base:readonly`
   - 机器人消息：`im:message`、`im:message:send_as_bot`、`im:message.p2p_msg:readonly`
   - 群组信息：`im:chat`

### 二、创建多维表格

1. 在飞书中创建多维表格（Base），记录 `App Token`（URL 中 `bascn` 开头部分）
2. 创建数据表：

**表1：项目管理（表ID: tbl_project）**

| 字段名 | 字段类型 | 说明 |
|--------|----------|------|
| name | 文本 | 项目名称 |
| owner | 人员 | 负责人（对应 owner 群播报） |
| dkyjcontributers | 人员 | dkyj 组人员（对应 dkyj 组播报） |
| sjcontributers | 人员 | sj 组人员（对应 sj 组播报） |
| xycontributers | 人员 | xy 组人员（对应 xy 组播报） |
| contributers | 人员 | 通用贡献者（保留字段） |
| ddl | 日期 | 截止日期 |
| priority | 单选 | 优先级（high/medium/low；2026-12-03 起由算法每日自动维护，人工手改后该条 7 天内不被覆盖） |
| status | 单选 | 状态（pending/in_progress/waiting/completed/died） |
| category | 文本 | 分组（如：产品组、研发组） |
| fileToken | 文本 | 关联文档 Token（可选） |
| parentId | 关联/文本 | 父项目 ID（父子层级，可选） |
| createdAt | 创建时间 | 创建时间 |
| updatedAt | 最后更新时间 | 更新时间 |

> **注意**：`owner`、`dkyjcontributers`、`sjcontributers`、`xycontributers` 使用飞书多维表格「人员」字段类型。播报时每个群只播报对应字段有人的项目。

**status 状态语义与播报规则**：

| 状态 | 含义 | 播报规则 |
|------|------|----------|
| in_progress | 进行中 | 正常参与 DDL 播报（逾期/紧急/本周） |
| waiting | 还没有人做 | 参与 DDL 播报并标注「⏳待认领」 |
| pending | 出现意外暂停 | 不进 DDL 分类，在卡片「⏸️ 意外暂停项目」区块单独说明（只列名字不 @） |
| died | 项目已截止 | 不播报，不再管理 |
| completed | 已完成 | 不播报 |
| ddl 未填写 | —— | 不参与 DDL 播报（暂停 pending 项目除外，其单独说明区块不看 DDL） |

**ticket-bot 工单联动（未结单播报）**：每日 DDL 播报卡片还包含工单分栏。取数主链路调 ticket-bot `GET /api/tickets/unclosed-by-group`（10s 超时），按群取各负责人分桶（各组只看到自己负责人的工单）；API 失败自动降级直读工单源表（同一多维表格 base，口径与主链路对齐：指定负责人→补充负责人、节点值拆段匹配），再失败才降级为不带工单分栏，均不影响 DDL 播报本身。分栏口径与 ticket-bot unclosedService 对齐：

- 🎫 **工单结单加急（2日内）**：理想结单时间在 2 日内，已超期的标注超期天数（节点处于未审批的最后一层「回执单：是否结单」= 工作已交付但未结单）
- 🎫 **工单7日内待结单**：理想结单时间在 2 日外、7 日内
- ⏳ **等回执待结单**：回执结单节点上无负责人 / 未填理想结单时间 / 超 7 日窗口的其余工单（2026-09-17 新增；等回执=没做完，不允许漏播——无负责人按面向组别兜底分组）
- 🆘 **无人接单工单（超6小时）**：节点处于任一触发节点 + 补充负责人为空 + 距发起 ≥6 小时，按已发布时长降序（v56 新增）；分栏头部带接单引导「@工单机器人 发接单N」（2026-10-15 新增）
- 📨 **已指派待确认（超24小时）**：指定负责人工单公示即绑定后滞留「负责人确认消息后通过」节点、距发起 ≥24 小时仍未确认接单，列负责人姓名与滞留时长，分栏头部带确认引导「@工单机器人 发接单N / 私聊回接单」（2026-10-15 新增；此前该状态两头不进、DDL 完全不可见；多人单续接中与未绑定单不进本桶；私聊追问由 ticket-bot 确认追问承担）

工单分栏只列处理人名字不 @（临近结单的私聊提醒与无人接单的问询/组长升级、已指派未确认的私聊追问由 ticket-bot 负责）。相关配置见 `server/.env.example` 的 `TICKET_*` 项（unconfirmed 桶另含 `TICKET_ASSIGN_FIELD/TICKET_ASSIGN_YES_VALUE/TICKET_ASSIGN_ACCEPT_VALUE/TICKET_ASSIGN_NUDGE_HOURS`，默认对齐 ticket-bot 现网；追问阈值真源优先级=API 回传 `unconfirmedHours` > 本仓 `ASSIGN_NUDGE_HOURS` > `TICKET_ASSIGN_NUDGE_HOURS`（历史兼容键）> 24h 默认），字段/节点值改动需与 ticket-bot 侧同步。

**晚间静默（播报时段限制）**：每日 DDL 播报（含负责人群整合播报与逾期确认私聊）触发落在 02:00–09:00（Asia/Shanghai，`QUIET_HOURS_START/END` 可配、`QUIET_HOURS_DISABLED=1` 关闭）内时不直接执行，积压到 09:00 整点以补发时刻数据重跑；`/test-ddl`、`/test-broadcast` 等人工触发与对话/指令回复不受限。实现见 `server/src/utils/quietHours.js`。

**表2：维护日志（表ID: tbl_log）**

| 字段名 | 字段类型 | 说明 |
|--------|----------|------|
| version | 文本 | 版本号（如 v1.6.0） |
| content | 文本 | 更新内容描述 |
| createdAt | 创建时间 | 创建时间 |

**表3：关键词监听（表ID: tbl_keyword）**

| 字段名 | 字段类型 | 说明 |
|--------|----------|------|
| 组别 | 文本 | 恒为「全部发言」（v125 起仅记录 #话题 帖子） |
| 时间 | 日期时间 | 消息发送时间（子记录） |
| 发送人 | 人员 | 发送人（子记录） |
| 话题 | 单选 | 帖子话题（v125 新增；`scripts/add-keyword-topic-field.js` 幂等补建，热力图/透视按此分组） |
| 消息内容 | 长文本 | 帖子正文（去话题前缀；拼回话题即原帖） |
| 图片 | 附件 | 消息图片（子记录） |
| 消息链接 | 超链接 | 原消息链接（表内可建列，服务端暂不写入） |
| 消息ID | 文本 | 表内可建列，服务端暂不写入 |
| 群聊ID | 文本 | 表内可建列，服务端暂不写入 |
| parentId | 关联 | 父记录 ID（关联本表自身） |

**表4：每日语录（表ID: tbl_quote）**

| 字段名 | 字段类型 | 说明 |
|--------|----------|------|
| words | 文本/长文本 | 语录内容 |
| person | 文本 | 作者/出处 |

### 三、配置后端服务

1. 安装依赖并配置环境变量：
```bash
cd server
npm install
copy .env.example .env
```

2. 编辑 `.env` 文件：

```env
# 飞书应用
APP_ID=cli_你的AppID
APP_SECRET=你的AppSecret

# 多维表格
BITABLE_APP_TOKEN=bascn_多维表格AppToken
BITABLE_PROJECT_TABLE_ID=tbl_项目表ID
BITABLE_LOG_TABLE_ID=tbl_日志表ID
BITABLE_KEYWORD_TABLE_ID=tbl_关键词表ID
BITABLE_QUOTE_TABLE_ID=tbl_语录表ID

# 事件订阅（统一由 feishu-gateway 持有长连接，本服务走 HTTP 回调）
FEISHU_USE_LONG_CONNECTION=false

# 机器人名称
BOT_NAME=爆米花机-对话型

# === 播报群（对应人员字段；hw=硬件群 2026-12-17 拆群新增，与 dkyj 共享 dkyjcontributers）===
OWNER_WEBHOOK_URL=owner群机器人webhook
OWNER_CHAT_ID=owner群聊ID

DKYJ_WEBHOOK_URL=dkyj组机器人webhook
DKYJ_CHAT_ID=dkyj组群聊ID

SJ_WEBHOOK_URL=sj组机器人webhook
SJ_CHAT_ID=sj组群聊ID

XY_WEBHOOK_URL=xy组机器人webhook
XY_CHAT_ID=xy组群聊ID

# === 负责人群整合播报（2026-09-22 起；两者都空 = 功能关闭）===
LEADER_WEBHOOK_URL=负责人群机器人webhook（优先）
LEADER_CHAT_ID=负责人群群聊ID（webhook 为空时走 im API 发卡）
LEADER_MENTION_OPEN_ID=卡头@对象open_id（如贺韵洁）
LEADER_MENTION_NAME=卡头@对象名字

# 关键词监听群聊 ID（该群仅 #话题 开头的帖子会被记录，v125 起千里论坛口径；#小贴士 全群特例不受本项限制，v128 起）
KEYWORD_CHAT_ID=

# 关键词回答表的监听群范围（只作用于未@机器人的群消息；逗号分隔，'*' 或留空 = 所有群，与 KEYWORD_CHAT_ID 无关）
# @触发回答表不读本项：它靠「群里@机器人」这个门禁，全群可用
# AUTO_REPLY_CHAT_IDS=

# 会议提醒监控群（已不生效：当前实现监听所有群）
MEETING_CHAT_IDS=

# 服务器
PORT=3000

# 定时任务（默认每天 12:05——与 duty-bot 12:00 看板播报错峰防 bitable 限频）
CRON_SCHEDULE=0 5 12 * * *
# DDL 主播报间隔天数（2026-12-29 起两天一次；cron 每日触发，不足间隔跳过；=1 回到每天）
DDL_BROADCAST_INTERVAL_DAYS=2
# 负责人群「逾期+临期」整合卡（独立定时，默认每天 10:00，先于各群常规卡）
LEADER_CRON_SCHEDULE=0 0 10 * * *

# DDL 预警天数
DDL_ALERT_DAYS=2

# 3D 打印服务（/print-* 转发目标）
PRINT_SERVER_URL=http://localhost:3001

# 审批群（群内指令整体切换为 /approval-*，转发 approval-bot）
APPROVAL_CHAT_ID=
APPROVAL_SERVICE_URL=http://localhost:3002

# ticket-bot（DDL 卡「未结单工单」按组分栏取数）
TICKET_BOT_URL=http://localhost:3003

# 私聊指令白名单（留空 = 私聊指令对所有人关闭，fail-closed）
P2P_COMMAND_OPEN_IDS=
P2P_COMMAND_CHAT_IDS=
```

3. 启动服务：
```bash
npm start
```

### 四、配置事件订阅

**统一网关模式（2026-09 起，推荐）**：

1. 飞书开发者后台 → 事件订阅：订阅方式选择「通过长连接接收事件」，添加事件 `im.message.receive_v1`
2. 长连接由 **feishu-gateway**（本机 :3010）统一持有，事件转发到本服务 `POST /api/feishu/event`
3. 本服务 `.env` 设置 `FEISHU_USE_LONG_CONNECTION=false`（长连接与 HTTP 回调同一套消息处理管道，见 `eventSubscription.js` 的 `handleMessageEvent`）

> 不要再让本服务自己开长连接：共用应用的多条长连接会被飞书**随机分发**事件，导致指令时灵时不灵。HTTP 回调模式（公网 HTTPS 直连）仍可用：设置 `FEISHU_USE_LONG_CONNECTION=false` 并配置 `FEISHU_VERIFICATION_TOKEN` / `FEISHU_ENCRYPT_KEY`。

### 五、配置论坛帖子记录

编辑 `server/src/config/keywords.json`：`enabled` 控制记录开关；`keywords` 数组为论坛话题清单（v125 起为帖子判定依据，仅记录「#话题 + 空格/换行」开头的帖子），改文件即生效无需重启。`#小贴士` 为全群特例（v128）：该话题任意群都落表，其范围在 `keywordService.js` 的 `GLOBAL_TOPICS` 常量维护。首次部署后跑一次 `node scripts/add-keyword-topic-field.js` 给线上表补「话题」单选字段（幂等，已建跳过；新增话题值写入时单选自动建选项，无需重跑）。

**历史补录**：`node scripts/backfill-topic-from-history.js <chat_id> [--dry]` 按历史消息 API 补录某群的全群特例话题帖子（落表链路与实时一致，图片照转存）。⚠️ 飞书硬限制：机器人**只能拉到入群之后**的历史消息，入群前已发的帖子拿不到——拉机器人进群之前发的 #小贴士 无法补录，只能请原发人重发（实时链路自动收录）；本工具用于修复入群后因停机/漏收产生的缺口（2026-10-12 培训群实验实测成文，v129）。

### 六、配置群机器人

1. 在各播报群中分别添加「自定义机器人」（owner/dkyj=电控群/hw=硬件群/sj/xy）
2. 记录各群的 Webhook 地址和群聊 ID
3. 分别填入 `.env` 的 `OWNER_/DKYJ_/SJ_/XY_` 对应变量
4. 将应用（机器人本体）添加到需要对话/监听回复的群

### 七、部署前端小组件

```bash
cd widget
npm install
# 配置 app.json 中的 appID 和 blockTypeID
npm start        # 本地调试
npm run upload   # 上传发布
```

> **注意**：小组件的 API 地址是构建期内联常量（`src/api.ts` 的 `API_BASE`，webpack 注入），
> 默认 `http://localhost:3000/api`。小组件在用户浏览器的飞书文档内嵌页里运行，
> 发布前必须把 `API_BASE` 改成用户可达的地址（并注意 HTTPS 页面调 HTTP 接口的 mixed-content 限制）。

## 一键部署（Git + 部署目标小电脑）

修改代码后，在项目根目录运行：

```bash
node push.js "提交说明"
```

脚本会自动完成：`git add` → `commit` → `push` → 部署目标 `git fetch origin main && git reset --hard origin/main` → `npm install` → `.env`/`.local.json` 私有覆盖文件 SFTP 上传（带条数守卫，本地条目少于现网自动跳过并回填，`PUSH_FORCE_PRIVATE=1` 才强制覆盖）→ `pm2 restart`（git 侧失败自动降级 SFTP 打包直传）。

## API 接口

### 项目管理
| 接口 | 方法 | 说明 |
|------|------|------|
| `/api/projects` | GET | 获取项目列表 |
| `/api/projects/hierarchy` | GET | 获取项目层级列表（父子树） |
| `/api/projects` | POST | 创建项目（需 `X-API-Token`） |
| `/api/projects/:id` | PUT | 更新项目（需 `X-API-Token`） |
| `/api/projects/:id` | DELETE | 删除项目（需 `X-API-Token`） |
| `/api/projects/ddl-alerts?days=7` | GET | DDL 看板数据（widget DDLBoard 消费）。2026-12-03 口径对齐播报：died 剔除、pending 单列（行带 `status` 供前端分桶）、随行透出 `priorityScore`（与播报卡同源评分）并按评分降序返回 |

### 机器人
| 接口 | 方法 | 说明 |
|------|------|------|
| `/api/health` | GET | 健康检查 |
| `/api/ddl/pending` | GET | 当前待确认的 DDL 逾期确认清单（duty-bot 18:30 值日询问的 DDL 冲突提示数据源；失联静默降级） |
| `/api/hub/policy` | GET | hub 定制窗口：对话/指令/关键词/抽奖/值日分支等生效策略全景（只读） |
| `/api/bot/test-broadcast` | POST | 测试 DDL 播报（需 `X-API-Token`；今日已播报过时返回 `skipped:true` 不重复发送） |
| `/api/bot/test-leader-broadcast` | POST | 手动补发负责人群整合卡（需 `X-API-Token`；独立当日标记，今日已发送过/未配置时返回 `skipped:true`） |
| `/api/bot/history` | GET | 获取播报历史 |
| `/api/bot/cron-status` | GET | 定时任务状态 |
| `/api/hub/workload` | GET | 团队负载全景（工单+项目+被@三源评分聚合，2026-09-24 上线/同日算法升级；本地运维台「团队负载」看板数据源）。聚合本项目项目表全量（effMembers 父负责人归并）+ ticket-bot `/api/tickets/workload-by-person`（10s 超时，失败降级仅项目侧并标 `ticketsSource:'unavailable'`）+ 网关 `/api/usage/mentions`（近 7 天被@，5s 超时，失败缺该维度并标 `mentionsSource:'unavailable'`）。评分=状态折减(in_progress 1.0/waiting 0.6/pending 0.3)×DDL 时效(消耗比分档,逾期递增封顶 2.7)×重要性(项目 priority/工单分桶代理)×组别系数(宣运×0.25、重装/步兵/哨兵×1.2,按任务归属组别)×角色(owner 1.3)+被@接量(每被@一次+0.01 分,近 7 天自然日滑窗,零任务纯被@的协调角色也入榜)，多人单按 shareCount 摊薄；unclaimed 不计个人分、归组别待接。权重随 `weights` 字段透出可核对 |
| `/api/priority/status` | GET | 项目优先级自动评估只读全景（每条项目当前评分/建议档位/逾期天数；评分口径见「项目优先级自动评估」节，2026-12-03） |
| `/api/priority/refresh` | POST | 手动触发优先级重算（X-API-Token；body `{force?:true, dryRun?:true}`；默认每天 09:40 自动跑） |

### 关键词/发言记录
| 接口 | 方法 | 说明 |
|------|------|------|
| `/api/keywords/config` | GET | 查看记录配置 |
| `/api/keywords/records` | GET | 获取记录列表（支持层级） |
| `/api/autoreplies/config` | GET | 查看关键词自动回答表（「关键词回答」表，独立功能） |
| `/api/autoreplies/mention-config` | GET | 查看 @触发回答表（仅群里 @机器人 命中，优先级高于上表） |
| `/api/autoreplies/rules` | GET/POST | 关键词回答表 CRUD 窗口（POST 需 `X-API-Token`，`/rules/delete` 同） |
| `/api/autoreplies/enabled` | POST | 启停关键词回答表（需 `X-API-Token`） |
| `/api/lottery/rules` | GET | 查看抽奖配置（触发词/奖品/概率，`.local.json` 优先） |
| `/api/lottery/rules` | POST | 新增/更新奖池（需 `X-API-Token`；`{keywords:[], answersText:"奖品\|概率 每行一条"}`） |
| `/api/lottery/rules/delete` | POST | 删除奖池（需 `X-API-Token`；`{keywords:[]}`） |
| `/api/lottery/enabled` | POST | 启停抽奖（需 `X-API-Token`；`{enabled}`） |

### 维护日志
| 接口 | 方法 | 说明 |
|------|------|------|
| `/api/logs` | POST | 写入维护日志（需 `X-API-Token`） |
| `/api/logs` | GET | 获取维护日志列表 |

## 定时任务

- **DDL 播报**：默认**每两天一次**（`DDL_BROADCAST_INTERVAL_DAYS`，默认 2，=1 恢复每天；2026-12-29 曼波定）12:05 执行（2026-09-19 起，与 duty-bot 12:00 值日播报错峰；可通过 `CRON_SCHEDULE` 配置，时区 Asia/Shanghai）——cron 每日触发，触发时若距上次成功播报的日历日差不足间隔天数（按 `lastBroadcastDate`）则跳过；人工 `/test-ddl`、`/api/bot/test-broadcast` 不受此闸门限制；`cron-status` 的 `nextExecution` 与启动日志「下次播报时间」按间隔闸门顺延到真实播报时点（2026-12-29 v150）
- **负责人群整合播报**：每天 10:00 独立执行（2026-10-13 拆分；`LEADER_CRON_SCHEDULE` 可配）——逾期+临期跨群汇总卡先于各群常规卡送达；同样过晚间静默闸门，独立当日标记（`lastLeaderBroadcastDate`），与主播报互不阻塞
- **失败重试**：限频错误（11232/TooManyRequest）与瞬时网络错误（超时/断连/自签证书劫持/DNS 失败，2026-09-21 v103 起）同走退避重试，最多 3 次（30s/60s），全程留在白天窗口不触晚间静默；已送达群跨重试去重（`deliveredGroups`），不会重复播报；全部失败当日可用 `/api/bot/test-broadcast` 或各群 `/test-ddl` 补发（负责人群卡对应 `/api/bot/test-leader-broadcast`）

## 开发说明

### 技术栈
- 前端：React 18 + TypeScript + Webpack
- 后端：Node.js + Express
- 数据存储：飞书多维表格（Bitable）
- 定时任务：node-cron
- 飞书 SDK：@larksuiteoapi/node-sdk

### 测试
```bash
node server/scripts/stub-test-duty-branch.js   # 值日分支 + 关键词回答 + 抽奖链路 stub 测试（不触飞书；含统计归因上报断言：抽奖/关键词回答带 fun 标记、抽奖带 learn 触发词——2026-09-22 活跃口径修正，娱乐功能不计入队员活跃）
node server/scripts/stub-test-keyword-post.js  # 论坛帖子判定（#话题 边界/字段落表/降级/去重——2026-10-08 v125；含 #小贴士 全群特例作用域矩阵——2026-10-12 v128）
node server/scripts/stub-test-approval-take.js # 审批群裸词「接取」匹配 + 转发契约（senderName/senderId 透传，v115）+ 私聊催办回复词形静默断言（v123）
node server/scripts/stub-test-workload.js      # 团队负载聚合 stub 测试（时效系数边界/状态折减/owner 加权/多人摊薄/父负责人归并/ticket-bot 拉取降级——2026-09-24）
node server/scripts/stub-test-ddl-confirm-targeted.js  # DDL 逾期确认定向追问
node server/scripts/stub-test-ddl-leader.js    # DDL 负责人跨群汇总
node server/scripts/stub-test-ddl-retry.js     # DDL 逾期确认重试
node server/scripts/stub-test-ddl-zombie.js    # DDL 僵尸确认清理
node server/scripts/stub-test-meeting-reminder.js     # 会议提醒
node server/scripts/stub-test-status-fleet.js  # /status 舰队健康快照
node server/scripts/stub-test-ticket-buckets.js  # 工单分桶·已指派待确认（unconfirmed 降级链路判定/阈值/多人单排除）+ DDL 卡片分栏渲染（📨 已指派待确认/无人接单引导行）——2026-10-15
node server/scripts/stub-test-quiet-flush.js    # 晚间静默冲刷（积压冲刷竞态回归——2026-10-10 自 ticket-bot 同批移植）
node server/scripts/stub-test-print-forward.js  # hub 打印指令转发契约（/print-* 转发，mock bot + 捕获 fetch 载荷，不触打印服务）
node server/scripts/stub-test-unconfirmed-threshold.js  # unconfirmed 阈值单一真相源（API 回传值 > ASSIGN_NUDGE_HOURS > 默认——2026-11-05 全量审查批）
node server/scripts/stub-test-plaza-env.js   # plaza 配置纯 env fail-closed（2026-11-25 审查批）
node server/scripts/stub-test-priority.js   # 项目优先级自动评估（时效/挤压度/卡点边界·滞回升降档·人工锁定 7 天·首轮接管只升不降·写表失败降级·卡片不再播优先级+子行去组名前缀+栏内按分排序·立项时间 aging A 分量+无 DDL 30 天兜底+同分立项早者排前——2026-12-03/2026-12-17）
node server/scripts/stub-test-group-split.js # 硬件/电控拆群成员归属过滤（双重兜底链/拆分过滤/播报归属端到端——2026-12-17）
node server/scripts/stub-test-ddl-interval.js # DDL 播报两天一次间隔闸门（纯函数/配置 env/定时触发接线三组断言——2026-12-29）
```
十八套（push 闸门 `readdirSync` 自动发现全部桩）。`npm run push` 部署前自动跑（测试不过不部署，`SKIP_TESTS=1` 可跳过）；新增行为须带新断言。

### 注意事项
1. 确保飞书应用已开通相应权限
2. 多维表格字段名需与代码严格一致（尤其 `dkyjcontributers` / `sjcontributers` / `xycontributers`）
3. 机器人 Webhook 地址请妥善保管
4. 生产环境使用 PM2 管理进程

### 生产部署（PM2）
```bash
npm install -g pm2
pm2 start src/index.js --name knowledge-tracker
pm2 save
pm2 startup
```

## 版本历史

### v1.6.0
- 播报群扩展为 4 个（owner / dkyj / sj / xy），对应 4 个人员字段，逐群只播报相关项目
- 2026-12-17：新增 hw 硬件群（v144）——dkyj/hw 共享 dkyjcontributers 按部门拆分；优先级评分新增立项时间 A 分量（0~10）与无 DDL 立项≥30 天 medium 兜底；排序同分立项早者排前
- DDL 播报仅针对 `in_progress` 和 `waiting` 状态
- 同一 webhook / 群聊 ID 自动去重，修复机械组重复播报问题
- 新增会议卡片提醒：监听机器人所在所有群，检测到会议卡片自动 @所有人
- 修复 @提及文本乱码，改用富文本（post）渲染
- 逾期确认群聊问询隔离，仅在原群监听回复，避免串群
- 新增 `push.js` 一键部署脚本（Git + NAS）

### v1.5.0
- 新增逾期项目私聊确认功能
- 新增每日随机语录功能
- 修复 DDL 播报卡片日期显示、私聊消息未被处理等问题

### v1.4.0
- 新增机器人对话功能，支持 /help、/status、/test-ddl、/keywords、/history 指令
- 支持飞书长连接事件订阅模式

### v1.3.0
- 新增群聊关键词监听功能
- 前端新增「关键词监听」Tab

### v1.2.0
- 移除知识库同步模块，精简项目结构

### v1.1.0
- 新增维护日志功能
- 新增项目父子层级结构支持

### v1.0.0
- 初始版本
