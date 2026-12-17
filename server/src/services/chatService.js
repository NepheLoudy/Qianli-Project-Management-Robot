const bot = require('../feishu/bot');
const keywordService = require('./keywordService');
const autoReplyService = require('./autoReplyService');
const lotteryService = require('./lotteryService');
const dutyPolicy = require('./dutyPolicyService');
const usageReport = require('../services/usageReport');
const { getBroadcastHistory } = require('../cron');
const config = require('../config');
const dayjs = require('dayjs');

const processedMessageIds = new Set();

/**
 * 检测机器人是否被 @ 提到
 * 飞书 mentions 数组中每个元素包含 key(@_user_1/@_bot_1)、id、name 等字段
 */
function isMentionedBot(message) {
  if (!message) return false;

  // 私聊（p2p）不需要 @，直接就是向机器人说话
  const chatType = message.chat_type;
  if (chatType === 'p2p') return true;

  // 群聊：检查 mentions 数组
  if (!message.mentions || message.mentions.length === 0) return false;

  // 通过 name 匹配（支持配置的机器人名）+ mentioned_type=app/bot 兜底
  // （共用应用下机器人实际名称可能与配置名不一致；真实事件里 @机器人 的
  //  mentioned_type 为 "bot"、id 为 {open_id,...} 对象，均需兼容）
  const botName = config.bot.name;
  return message.mentions.some(m => {
    if (m.id === 'self') return true;
    if (m.mentioned_type === 'app' || m.mentioned_type === 'bot') return true;
    if (m.name === botName) return true;
    return false;
  });
}

function extractTextWithoutMention(message) {
  const text = keywordService.extractTextContent(message);
  if (!text) return '';

  const botName = config.bot.name;

  return text
    .replace(new RegExp(`@${botName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*`, 'g'), '')
    .replace(/@_user_\d+\s*/g, '')
    .replace(/@_bot_\d+\s*/g, '')
    .replace(/@_everyone\s*/g, '')
    .trim();
}

function parseCommand(text) {
  if (!text || !text.startsWith('/')) return null;
  
  const parts = text.split(/\s+/);
  const command = parts[0].toLowerCase();
  const args = parts.slice(1);
  
  return { command, args, raw: text };
}

/**
 * 是否审批群：本群指令能力整体切换为财务相关（转发 approval-bot）
 */
function isApprovalGroup(chatId) {
  return !!config.approval.chatId && chatId === config.approval.chatId;
}

/**
 * 私聊指令白名单：指令仅群内触发，私聊指令仅白名单账号/会话可用
 * （sender open_id 与 p2p chat_id 任一命中即可，见 config.p2pCommandAllow）
 */
function isP2pCommandAllowed(senderId, chatId) {
  const allow = config.p2pCommandAllow;
  return (
    (!!senderId && allow.openIds.includes(senderId)) ||
    (!!chatId && allow.chatIds.includes(chatId))
  );
}

// 值日域的管辖范畴（哪些群）与生效范畴（放行什么）以 duty-bot
// GET /api/duty/policy 下发为准（dutyPolicyService 短缓存消费，断联短暂兜底），
// hub 在此只做执行闸门。

/**
 * 转发值日载荷到 duty-bot（approval-bot 同款转发契约，另带身份字段）
 * 返回 { reply, handled }；reply 为空表示 duty-bot 已自行处理（如群看板卡片）
 * 或明确不接管（如无会话的打卡口语变体）——由调用方结合分支语义决定落回
 */
async function handleDutyForward(payload) {
  try {
    const res = await fetch(`${config.duty.serviceUrl}/api/chat/command`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // X-API-Token（duty-bot 2026-12-17 起对 command 端点挂 requireApiToken，本头随批先上；
        // approval 转发同款全局共享值）
        'X-API-Token': process.env.API_TOKEN || '',
      },
      body: JSON.stringify(payload),
      // 15s（2026-09-19，原 8s）：请假/看板等链路含多趟表读写+私信，常规就 >8s——
      // 杨杨文琦 09-18 请假登记成功但回执超时，用户侧误判失败连试 3 次；
      // 仍设上限：duty-bot 半死（建连不回包）时不能拖住 hub 消息管线
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      throw new Error(`值日服务响应失败: ${res.status}`);
    }
    const data = await res.json();
    return { reply: data.reply || '', handled: data.handled !== false };
  } catch (err) {
    console.error('[对话服务] 调用值日服务失败:', err.message);
    // 超时 ≠ 失败：duty 侧通常仍在继续处理（登记/写表已完成），照实告知而不是报错
    const timedOut = err && (err.name === 'TimeoutError' || /timeout|aborted/i.test(err.message || ''));
    return {
      reply: timedOut
        ? '⏳ 值日服务响应较慢：你的指令可能已在后台受理，请以机器人私信回执为准；若长时间无回执可稍后再试'
        : '❌ 值日服务暂不可用，请稍后再试',
      handled: true,
    };
  }
}

/**
 * 快递登记窗口观察转发（2026-09-17）：快递群（=值日管辖群）非@消息 → duty-bot，
 * 窗口未开时 duty-bot 静默忽略，hub 侧不判断窗口状态也不回复（fire-and-forget）。
 * 由 eventSubscription 对未@群消息调用；@消息走 handleDutyBranch 指令转发，两条路不同时走。
 */
async function maybeForwardExpressObserve(event) {
  try {
    const message = event.message;
    if (!message || !message.chat_id) return;
    if (event.sender && event.sender.sender_type === 'app') return; // 播报卡/机器人互答不观察（防回环）
    const policy = await dutyPolicy.getDutyPolicy();
    if (!dutyPolicy.isManagedGroup(policy, message.chat_id)) return;
    if (policy.express && policy.express.enabled === false) return;
    const msgType = message.message_type || message.msg_type;
    const imageKeysAll = keywordService.extractImageKeys(message);
    let text = '';
    if (msgType !== 'image') {
      text = extractTextWithoutMention(message);
    }
    if (!text && imageKeysAll.length === 0) return;
    const senderId = (event.sender && event.sender.sender_id && (event.sender.sender_id.open_id || event.sender.sender_id.user_id)) || '';
    const basePayload = {
      type: 'express_observe', openId: senderId,
      chatType: 'group', chatId: message.chat_id, messageId: message.message_id,
    };
    // 富文本/post 图文混合拆两次转发：先文本（duty 登记取件码记录），后图
    //（duty observeImage 的配对逻辑会把图补挂到本窗口本人最新「无图」记录，即刚登记的那条）。
    // 单载荷同传 text+imageKey 会被 duty 的 image 分支整体接管、文本丢失。v97 的透传只加了一行无操作赋值，此处落实。
    if (text) {
      await handleDutyForward({ ...basePayload, text });
    }
    if (imageKeysAll.length > 0) {
      await handleDutyForward({ ...basePayload, imageKey: imageKeysAll[0], imageKeys: imageKeysAll });
    }
  } catch (err) {
    console.warn('[对话服务] 快递窗口观察转发失败:', err.message);
  }
}

/**
 * 值日域分支（先于其它能力处理）；管辖范畴/生效范畴以 duty-bot 管辖策略为准：
 *  ① p2p 图片 → 最小转发 {type:'image'}（duty-bot 自行下载转存，hub 不做转存）
 *  ② 值日管辖群 → 「看板触发词（带不带 / 均可）」转发看板 + 关键词回答放行（策略开关），
 *     @+纯图片静默吞掉，基础指令按策略关闭，未命中关键词回策略下发的引导语
 *  ③ p2p 值日指令 → 按策略指令清单转发（不受 P2P 指令白名单限制，名册成员人人可用）；
 *     duty-bot 未接管（reply 空）时落回 hub 常规流程
 *  ④ 非管辖群 @ 值日指令 → 回办理路径提示，不落欢迎语/未知指令
 * @returns {{handled: boolean, reply: string}}
 */
async function handleDutyBranch(message, { isGroup, text, senderId }) {
  const policy = await dutyPolicy.getDutyPolicy();

  // ① p2p 图片/文件：值日照片凭证直传 duty + 发票采集观察转 approval（fire-and-forget，
  //    非发票图 approval-bot 按特征词静默忽略，两条线互不干扰）
  if (!isGroup) {
    const msgType = message.message_type || message.msg_type;
    if (msgType === 'image') {
      const imageKeys = keywordService.extractImageKeys(message);
      if (imageKeys.length > 0) {
        forwardInvoiceCollect(message, senderId, {
          msgType: 'image',
          items: imageKeys.map(k => ({ fileKey: k })),
        });
        const { reply } = await handleDutyForward({
          type: 'image', openId: senderId, imageKey: imageKeys[0],
          imageKeys, // 富文本一次多图全量透传（2026-09-17，duty 逐张收录）
          messageId: message.message_id,
        });
        return { handled: true, reply };
      }
      return { handled: false, reply: '' };
    }
    if (msgType === 'file') {
      // p2p 文件（数电票 PDF 等）：无 duty 场景，仅发票采集观察；回执由 approval-bot 私聊发
      const content = extractFileContent(message);
      if (content.file_key) {
        forwardInvoiceCollect(message, senderId, {
          msgType: 'file',
          items: [{ fileKey: content.file_key, fileName: content.file_name || '' }],
        });
        return { handled: true, reply: '' };
      }
    }
  }

  // ② 值日管辖群：看板触发词 + 群内指令子集/取件词形 + 关键词回答放行（基础指令按策略关闭）
  if (isGroup && dutyPolicy.isManagedGroup(policy, message.chat_id)) {
    const enforce = policy.hubEnforcement || {};
    const boardCommand = enforce.groupBoardCommand || '值日助手';
    if (text === boardCommand || text === `/${boardCommand}`) {
      const { reply } = await handleDutyForward({
        command: text, openId: senderId, chatType: 'group', chatId: message.chat_id,
        messageId: message.message_id,
      });
      return { handled: true, reply };
    }
    // 群内指令子集（快递助手/快递/查询当前快递）+ 取件词形（已取n/全部已取）
    // （2026-09-17 快递助手；清单来自策略 groupCommands/p2pCommandPatterns，duty-bot 下发）
    if (text && dutyPolicy.isDutyGroupCommandText(policy, text)) {
      const { reply } = await handleDutyForward({
        command: text, openId: senderId, chatType: 'group', chatId: message.chat_id,
        messageId: message.message_id,
      });
      return { handled: true, reply };
    }
    // @+纯图片（无文字）：快递窗口开着时是登记素材 → 转发（无窗口 duty-bot 静默，不回噪音）
    if (!text) {
      const msgType = message.message_type || message.msg_type;
      const expressOpen = !(policy.express && policy.express.enabled === false);
      if (expressOpen && msgType === 'image') {
        const imageKeys = keywordService.extractImageKeys(message);
        if (imageKeys.length > 0) {
          const { reply } = await handleDutyForward({
            type: 'image', openId: senderId, imageKey: imageKeys[0], imageKeys,
            chatType: 'group', chatId: message.chat_id, messageId: message.message_id,
          });
          return { handled: true, reply };
        }
      }
      return { handled: true, reply: '' };
    }
    // 抽奖动态指令（值日管辖群同样可用，先于基础指令关闭的引导语）
    // 仅 / 前缀触发（README §10 口径「/触发词」）：drawForCommand 会剥掉 / 做裸词精确匹配，
    // 裸词「抽奖」等普通聊天不能被当成指令吃掉（2026-09-25 审查修复）
    const lotteryDraw = text && text.startsWith('/')
      ? lotteryService.drawForCommand(text, message.chat_id)
      : null;
    if (lotteryDraw) {
      console.log('[对话服务] 值日群抽奖指令:', lotteryDraw.keywords.join('/'));
      usageReport.report(senderId, '抽奖', { fun: true, learn: lotteryDraw.keywords });
      return { handled: true, reply: lotteryDraw.text };
    }
    // 关键词回答与其它群完全一致（2026-09-13 口径：未@/@关键词回答全群统一，不再有放行开关）
    const autoHit = autoReplyService.buildMentionReplyForText(text);
    if (autoHit) {
      console.log('[对话服务] 值日群关键词自动回复命中:', autoHit.keywords.join('/'), `(表: ${autoHit.source})`);
      usageReport.report(senderId, '关键词回答', { fun: true });
      return { handled: true, reply: autoHit.text };
    }
    if (enforce.closeBasicCommands !== false) {
      return {
        handled: true,
        reply: enforce.fallbackGuidance || dutyPolicy.buildFallbackPolicy().hubEnforcement.fallbackGuidance,
      };
    }
    // 策略声明不关基础指令 → 交还 hub 常规流程（指令/关键词/欢迎语）
    return { handled: false, reply: '' };
  }

  // ④ 非管辖群 @ 值日指令（只认指令子集 groupCommands——2026-09-17 修复：此前吃整份
  // p2pCommands，把 是/好/完成 等打卡口语词也拦成「请私信办理」，误伤项目群 @ 口语回复；
  // 旧版 duty-bot 无 groupCommands 字段时回落 p2pCommands 保持兼容）：
  // 提示办理路径，避免落进项目管理欢迎语/未知指令
  if (isGroup && dutyPolicy.isDutyGroupCommandText(policy, text)) {
    return {
      handled: true,
      reply: '🧹 值日相关功能（看板/请假/打卡/快递助手）请在值日专用群 @我，或私信机器人办理。',
    };
  }

  // ③ p2p 值日指令（清单来自管辖策略）——先于私聊指令白名单放行，
  // 否则名册成员未进 P2P 白名单时 无法绑定/请假/打卡
  if (!isGroup && dutyPolicy.isDutyCommandText(policy, text)) {
    const fwd = await handleDutyForward({
      command: text, openId: senderId, chatType: 'p2p', chatId: message.chat_id,
      messageId: message.message_id,
    });
    // duty-bot 未接管（无会话打卡口语变体，reply 为空）→ 落回 hub 常规流程
    if (!fwd.reply) {
      return { handled: false, reply: '' };
    }
    return { handled: true, reply: fwd.reply };
  }

  return { handled: false, reply: '' };
}

/**
 * 审批群裸词「接取」匹配：「接取」或「接取 <批次号>」（容忍尾部空白/标点）。
 * 返回 { args }；非接取消息返回 null。仅审批群启用（调用方保证）。
 */
function matchApprovalTake(text) {
  const t = String(text || '').trim().replace(/[。！!？?～~\s]+$/, '');
  const m = t.match(/^接取(?:\s+(.+))?$/);
  if (!m) return null;
  return { args: m[1] ? m[1].split(/\s+/).filter(Boolean) : [] };
}

/**
 * 私聊催办回复词形（强词形，2026-10-04）：命中即静默让位 approval-bot 回复轮询。
 * 只收「延期/推迟/无法提交」类无歧义词——approval-bot 侧 parseReply 还有「还没/下周」
 * 等模糊词形，但 hub 没有催办语境，模糊词形放行（避免误伤普通私聊闲聊）。
 */
function isInvoiceDeferLikeReply(text) {
  return /延期|推迟|无法提交|不能提交|没法提交|交不了|无法提供|办不了|开不出来|开不了/.test(String(text || ''));
}

/**
 * 转发 /approval-* 指令到 approval-bot（bambu 打印服务同款转发契约）
 * @param {{name?: string, id?: string}} sender [可选] 发送者身份（「接取」登记接取人用）
 */
async function handleApprovalCommand(command, args, sender = null) {
  const serviceUrl = config.approval.serviceUrl;
  try {
    const res = await fetch(`${serviceUrl}/api/chat/command`, {
      method: 'POST',
      signal: AbortSignal.timeout(15000), // 与 duty 转发同款超时：下游挂起不能拖住 hub 事件循环
      headers: {
        'Content-Type': 'application/json',
        // X-API-Token（全局共享值，forwardInvoiceCollect 同源）——approval-bot 2026-09-29
        // 对抗审查 P1-2 起对 command 端点挂 requireApiToken，本头随批上线（先 hub 后 approval）
        'X-API-Token': process.env.API_TOKEN || '',
      },
      body: JSON.stringify({
        command,
        args,
        senderName: (sender && sender.name) || '',
        senderId: (sender && sender.id) || '',
      }),
    });
    if (!res.ok) {
      throw new Error(`财务服务响应失败: ${res.status}`);
    }
    const data = await res.json();
    return data.reply || '❌ 财务机器人响应异常';
  } catch (err) {
    console.error('[对话服务] 调用财务审批服务失败:', err.message);
    return '❌ 财务审批服务暂不可用，请稍后再试';
  }
}

/**
 * p2p 文件消息 content 提取（{"file_key","file_name"}；image 用 keywordService.extractImageKeys）。
 * 事件帧形状是 message.content（JSON 字符串，网关原样转发）；message.body.content 仅
 * IM REST 消息 item 形状才有——2026-09-25 全量审查发现本函数只读后者导致文件分支
 * 永远拿不到 file_key（数电票 PDF 采集静默失效），改为双形状兼容。
 */
function extractFileContent(message) {
  try {
    const raw = message.content ?? message.body?.content;
    if (typeof raw !== 'string') return raw || {};
    return JSON.parse(raw) || {};
  } catch (err) {
    return {};
  }
}

/**
 * 发票采集观察转发（2026-09-25）：p2p 图片/文件 → approval-bot /api/invoice/collect。
 * fire-and-forget：识别+回执由 approval-bot 私聊完成，hub 不等结果也不回复；
 * 非发票图（表情包/值日照片等）approval-bot 按特征词静默忽略，不会误打回。
 * 写端点带 X-API-Token（全局共享值，usageReport 同源）。
 */
function forwardInvoiceCollect(message, senderId, { msgType, items }) {
  const serviceUrl = config.approval.serviceUrl;
  // 队员交互归因（铁律⑧）：交票是新成员交互能力，网关路由层看不见，hub 侧上报
  usageReport.report(senderId, '发票采集');
  for (const item of items) {
    fetch(`${serviceUrl}/api/invoice/collect`, {
      method: 'POST',
      // 采集链路（下载+OCR+落表）可超 30s：fire-and-forget 不阻塞 hub 管线，
      // 60s 只影响本次 fetch 等待上限（15s 会把正常慢识别误报「转发失败」，复查 P2-1）
      signal: AbortSignal.timeout(60000),
      headers: {
        'Content-Type': 'application/json',
        'X-API-Token': process.env.API_TOKEN || '',
      },
      body: JSON.stringify({
        type: 'invoice_image',
        openId: senderId,
        messageId: message.message_id,
        fileKey: item.fileKey,
        fileName: item.fileName || '',
        msgType,
      }),
    }).catch((err) => console.warn('[对话服务] 发票采集转发失败:', err.message));
  }
}

async function handleHelpCommand() {
  const botName = config.bot.name;
  // 抽奖动态指令段（触发词在 抽奖配置表.xlsx 定义；奖池为空/停用时整段省略）
  const lotteryHelp = lotteryService.listCommandHelp();
  return `🍿 ${botName} - 指令帮助

群聊指令（@我 使用）：
  /help      显示此帮助信息
  /lottery   查看抽奖奖池与概率
${lotteryHelp ? lotteryHelp + '\n' : ''}
财务审批指令（审批群内自动切换为 /approval-*，转发 approval-bot）：
  /approval-help /approval-list /approval-pending /approval-status /approval-urge /approval-batch

3D打印指令（转发 bambu）：
  /print-help     显示打印相关帮助
  /print-status   查看打印机状态
  /print-list     查看预约列表
  /print-pending  查看待审批预约

值日指令（转发 duty-bot；群内 @我「值日助手」= 今日看板；带不带 / 均可）：
  /值日助手            私信发=用法说明
  /查询我的下一次值日  下次值日日期与岗位
  /我要请假            登记请假（下周自动补插一次）
  /绑定 姓名           首次使用绑定账号
  /生成排班表          管理员私信可用

使用方式：
  • 群聊中请先 @${botName} 再发送指令
  • 示例：@${botName} /lottery
  • 群内消息命中「关键词回答」表会自动回复（无需@）`;
}

// 舰队健康探测（2026-09-21 v105）：/status 附带部署目标本机全服务健康快照。
// 走飞书长连接的私聊即可查看——管理员不在开发内网时也能远程看状态
const FLEET_SERVICES = [
  { name: 'feishu-gateway 网关', port: 3010 },
  { name: 'hub 对话枢纽', port: 3000 },
  { name: 'bambu 打印预约', port: 3001 },
  { name: 'approval 财务审批', port: 3002 },
  { name: 'ticket 工单', port: 3003 },
  { name: 'duty 值日', port: 3006 },
];

async function probeFleetHealth() {
  const results = await Promise.all(FLEET_SERVICES.map(async (s) => {
    try {
      const res = await fetch(`http://127.0.0.1:${s.port}/api/health`, { signal: AbortSignal.timeout(3000) });
      return { ...s, ok: res.ok, code: res.status };
    } catch (err) {
      return { ...s, ok: false, code: 0 };
    }
  }));
  return results;
}

async function fleetHealthLines() {
  const results = await probeFleetHealth();
  const lines = results.map((r) => `   ${r.ok ? '✅' : '❌'} ${r.name}(:${r.port})${r.ok ? '' : ' 无响应'}`);
  // 网关深度信息：长连接状态 + 投递统计（事件链路是否健康的决定性指标）
  const gateway = results.find((r) => r.port === 3010);
  if (gateway && gateway.ok) {
    try {
      const j = await (await fetch('http://127.0.0.1:3010/api/health', { signal: AbortSignal.timeout(3000) })).json();
      lines.push(`   网关长连接：${j.ws === 'running' ? '✅ running' : `❌ ${j.ws || '未知'}`}，投递计数 ok=${j.delivery?.ok ?? '?'} failed=${j.delivery?.failed ?? '?'}`);
    } catch (err) {
      lines.push('   网关长连接：⚠️ 详情读取失败');
    }
  }
  return [`🩺 舰队健康（部署目标本机探测）：`, ...lines];
}

async function handleStatusCommand() {
  const keywordsConfig = keywordService.loadKeywordsConfig();
  const autoRepliesConfig = autoReplyService.loadAutoRepliesConfig();
  const mentionRepliesConfig = autoReplyService.loadMentionRepliesConfig();
  const botName = config.bot.name;

  const lines = [
    `🍿 ${botName} - 运行状态`,
    '',
    `服务状态：✅ 运行中`,
    `当前时间：${dayjs().format('YYYY-MM-DD HH:mm:ss')}`,
    // 网关模式下 useLongConnection=false 是正确配置，不该显示 ❌
    `事件接入：${config.feishuEvent.useLongConnection ? '长连接模式（仅调试用，会与网关抢事件）' : '✅ 网关转发模式（feishu-gateway）'}`,
    ...(await fleetHealthLines()),
    ``,
    `📋 关键词监听：${keywordsConfig.enabled ? '✅ 已启用' : '❌ 未启用'}`,
    `   监听关键词数量：${keywordsConfig.keywords.length} 个`,
    `💬 关键词自动回复：${autoRepliesConfig.enabled ? `✅ 已启用（群消息表 ${autoRepliesConfig.replies.length} 条 / @触发表 ${mentionRepliesConfig.replies.length} 条）` : '❌ 未启用'}`,
    `   （@触发表仅在群里 @机器人 时生效；私聊命中只提示到群里使用）`,
    ``,
    `⏰ 定时任务：`,
    `   DDL播报：${config.cron.schedule} (Asia/Shanghai)`,
    `   DDL预警天数：${config.ddl.alertDays} 天`,
    ``,
    `📢 播报群（${config.broadcastGroups.length} 个）：`,
    ...config.broadcastGroups.map(g => {
      const webhookStatus = g.webhookUrl ? '✅ webhook已配置' : '❌ webhook未配置';
      const chatStatus = g.chatId ? '✅ 群ID已配置' : '⚠️ 群ID未配置';
      return `   ${g.label}：${webhookStatus}，${chatStatus}`;
    }),
    buildLeaderGroupStatusLine(),
  ];

  return lines.join('\n');
}

// /status 的负责人群整合播报行：未配置显示关闭状态，便于远程确认功能是否生效
function buildLeaderGroupStatusLine() {
  const l = config.ddl.leaderGroup;
  if (!l.webhookUrl && !l.chatId) {
    return `   ${l.label}：⚪ 整合播报未配置（LEADER_WEBHOOK_URL / LEADER_CHAT_ID 均为空）`;
  }
  const target = l.webhookUrl ? '✅ webhook已配置' : '✅ chat_id通道（im API）';
  const mention = l.mentionOpenId ? `✅ @${l.mentionName}` : '⚠️ 未配置@对象';
  return `   ${l.label}（整合播报）：${target}，${mention}`;
}

// /test-ddl 每群节流（2026-09-27 对抗审查 #8）：同一播报群 5 分钟内只放行一次——
// 该指令会全量拉项目表+工单表并真发卡片，群内无节流时连打会刷屏并打爆 bitable 配额。
// 触发即计时（内存 map，重启清零无副作用）；私聊测试（无 chatCtx）不受限
const testDdlThrottleMap = new Map(); // chatId -> 上次触发时间戳
const TEST_DDL_THROTTLE_MS = 5 * 60 * 1000;

async function handleTestDDLCommand(args, chatCtx, chatType) {
  // 非播报群的群聊里不借用 owner webhook 兜底，避免测试卡跨群打到 owner 群；
  // 私聊（管理员白名单）保留 owner webhook 兜底用于测试
  if (!chatCtx && chatType === 'group') {
    return '❌ 当前群未配置 DDL 播报，请在播报群内使用 /test-ddl（或私聊机器人测试，卡会发到 owner 群）';
  }
  // 群节流：触发即记时（失败重试同样要等冷却，防连打刷表/刷配额）
  const throttleKey = chatCtx?.chatId || '';
  if (throttleKey) {
    const lastAt = testDdlThrottleMap.get(throttleKey) || 0;
    if (Date.now() - lastAt < TEST_DDL_THROTTLE_MS) {
      console.log(`[测试DDL] 群节流拦截（上次触发 ${Math.round((Date.now() - lastAt) / 1000)}s 前）: ${chatCtx.label}`);
      return '⏳ 该群测试播报冷却中（每群 5 分钟一次），请稍后再试';
    }
    testDdlThrottleMap.set(throttleKey, Date.now());
  }
  try {
    const projectService = require('./projectService');
    const ticketCloseService = require('./ticketCloseService');
    const { sendDDLReport, getRandomQuote } = require('../feishu/bot');

    const allProjects = await projectService.getProjects();
    const quote = await getRandomQuote();
    const mentionField = chatCtx?.mentionField || 'owner';
    const webhookUrl = chatCtx?.webhookUrl;

    const { overdue, urgent, week, paused } = await projectService.getDDLForBroadcastWithHierarchy(mentionField, allProjects, {
      // 硬件/电控拆群（2026-12-17）：/test-ddl 补发卡与正式卡同口径（dkyj/hw 按部门过滤）
      memberGroups: chatCtx?.memberGroups || null,
      fallbackFields: chatCtx?.fallbackFields || null,
    });

    // 与正式播报取同一份「未结单工单」分栏数据（分组失败降级共用，再失败不含分栏），
    // 保证 /test-ddl 补发卡与正式卡等价（否则补出来的卡缺工单分栏与意外暂停区块）
    let ticketBuckets = { urgent: [], week: [], unclaimed: [] };
    let groupedTickets = null;
    try {
      groupedTickets = await ticketCloseService.getGroupedBuckets();
    } catch (err) {
      try {
        ticketBuckets = await ticketCloseService.getUnclosedBuckets();
      } catch (err2) {
        console.warn('[测试DDL] 未结单工单读取失败（本次不含工单分栏）:', err2.message);
      }
    }

    await sendDDLReport(overdue, urgent, week, quote, {
      webhookUrl,
      mentionField,
      pausedProjects: paused,
      ticketBuckets: (groupedTickets && groupedTickets[chatCtx?.chatId]) || ticketBuckets,
    });

    const label = chatCtx?.label || '默认';
    return `✅ DDL测试播报已发送（${label}）\n逾期:${overdue.length} 紧急:${urgent.length} 本周:${week.length}`;
  } catch (err) {
    console.error('测试DDL播报失败:', err);
    return `❌ 测试播报失败：${err.message}`;
  }
}

async function handleKeywordsCommand() {
  const keywordsConfig = keywordService.loadKeywordsConfig();

  if (!keywordsConfig.enabled) {
    return '📋 关键词监听：未启用';
  }

  const lines = [
    `📋 关键词监听（发言记录插件）：已启用 (${keywordsConfig.keywords.length}个)`,
    '',
    '当前监听关键词：',
  ];

  keywordsConfig.keywords.forEach((kw, i) => {
    lines.push(`  ${i + 1}. ${kw}`);
  });

  lines.push('');
  lines.push('提示：修改 server/src/config/keywords.json 后即时生效（无需重启）；v23 起发言全量记录，列表仅作展示兼容');
  lines.push('关键词自动回复是独立功能，发送 /autoreply 查看');

  return lines.join('\n');
}

async function handleAutoReplyCommand() {
  const autoRepliesConfig = autoReplyService.loadAutoRepliesConfig();
  const mentionRepliesConfig = autoReplyService.loadMentionRepliesConfig();

  if (!autoRepliesConfig.enabled && !mentionRepliesConfig.enabled) {
    return '💬 关键词自动回复：未启用';
  }

  const lines = [];

  // 与 /status、autoReplyService 的口径一致：一张工作表一段
  const appendTable = (title, cfg) => {
    if (!cfg.enabled) {
      lines.push(`${title}：未启用`);
      return;
    }
    if (cfg.replies.length === 0) {
      lines.push(`${title}：已启用（表为空）`);
      return;
    }
    lines.push(`${title}：已启用 (${cfg.replies.length}条)`);
    cfg.replies.forEach((r, i) => {
      const answers = Array.isArray(r.answers) && r.answers.length
        ? r.answers
        : [{ text: r.answer, weight: 1 }];
      const weights = autoReplyService.displayWeights(answers);
      const pool = answers.map((a, j) => {
        const pct = weights[j];
        const pctStr = pct !== undefined ? ` ${pct}%` : '';
        return `${a.text.trim().replace(/\s+/g, ' ').slice(0, 16)}${a.text.length > 16 ? '…' : ''}${pctStr}`;
      }).join(' / ');
      lines.push(`  ${i + 1}. [${r.keywords.join('/')}] → ${pool.slice(0, 50)}${pool.length > 50 ? '…' : ''}`);
    });
  };

  appendTable('💬 ① 群消息命中即回（无需@，「关键词回答」表）', autoRepliesConfig);
  lines.push('');
  appendTable('🎯 ② 仅群里 @机器人 触发（「@触发回答」表）', mentionRepliesConfig);
  lines.push('');
  lines.push('@我时的命中顺序：先查②，未命中再查①；两表都没命中才回默认欢迎语');
  lines.push('私聊不返回回答内容，命中也只提示到群里使用');
  lines.push('抽奖已独立为指令（/触发词，/lottery 查看奖池）');
  lines.push('提示：修改 关键词回答表.xlsx 的对应工作表后 npm run push 同步部署（无需重启服务）');

  return lines.join('\n');
}

async function handleLotteryCommand() {
  const lotteryConfig = lotteryService.loadLotteryConfig();

  if (!lotteryConfig.enabled) {
    return '🎲 抽奖：未启用（运维台定制中心可启停）';
  }
  if (lotteryConfig.replies.length === 0) {
    return '🎲 抽奖：已启用，但奖池为空（请在 抽奖配置表.xlsx 填写触发词/奖品/概率后 npm run push）';
  }

  const lines = [`🎲 抽奖奖池（${lotteryConfig.replies.length} 个触发规则，@我 发 /触发词 即抽一次）`, ''];
  lotteryConfig.replies.forEach((r, i) => {
    const weights = autoReplyService.displayWeights(r.answers);
    const pool = r.answers.map((a, j) => {
      const pctStr = weights[j] !== undefined ? ` ${weights[j]}%` : '';
      return `${a.text.trim().replace(/\s+/g, ' ').slice(0, 16)}${a.text.length > 16 ? '…' : ''}${pctStr}`;
    }).join(' / ');
    lines.push(`  ${i + 1}. [${r.keywords.join('/')}] → ${pool.slice(0, 80)}${pool.length > 80 ? '…' : ''}`);
  });
  lines.push('');
  lines.push('群里 @我 发 /触发词 即抽一次；改奖池编辑 抽奖配置表.xlsx 后 npm run push 同步');
  return lines.join('\n');
}

async function handleHistoryCommand() {
  const history = getBroadcastHistory();
  
  if (history.length === 0) {
    return '📜 暂无播报历史记录';
  }
  
  const lines = ['📜 最近播报历史 (最新5条)', ''];
  
  history.slice(0, 5).forEach((item, i) => {
    const time = dayjs(item.time).format('MM-DD HH:mm');
    if (item.success) {
      const parts = (item.groups || []).map(g => `${g.label} 逾期:${g.overdue} 紧急:${g.urgent} 本周:${g.week}`);
      lines.push(`${i + 1}. ${time} ✅ ${parts.join(' | ')}`);
    } else {
      lines.push(`${i + 1}. ${time} ❌ 失败: ${item.error}`);
    }
  });
  
  return lines.join('\n');
}

const commandHandlers = {
  '/help': handleHelpCommand,
  '/status': handleStatusCommand,
  '/test-ddl': handleTestDDLCommand,
  '/keywords': handleKeywordsCommand,
  '/autoreply': handleAutoReplyCommand,
  '/lottery': handleLotteryCommand,
  '/history': handleHistoryCommand,
};

async function handlePrintCommand(command, args, senderId) {
  const printServerUrl = config.printServer.url;
  
  try {
    const res = await fetch(`${printServerUrl}/api/chat/command`, {
      method: 'POST',
      signal: AbortSignal.timeout(15000), // 与 duty/approval 转发同款超时
      headers: {
        'Content-Type': 'application/json',
      },
      // 透传发送者身份（飞书 open_id）：打印服务 /print-bind 自助绑定用（2026-10-29）
      body: JSON.stringify({ command, args, senderId: senderId || '' }),
    });
    
    if (!res.ok) {
      throw new Error(`打印服务响应失败: ${res.status}`);
    }
    
    const data = await res.json();
    return data.reply || '❌ 打印服务响应异常';
  } catch (err) {
    console.error('[对话服务] 调用打印服务失败:', err.message);
    return '❌ 打印服务暂不可用，请稍后再试';
  }
}

async function handleNormalChat(senderName, chatId) {
  const botName = config.bot.name;

  // 审批群：引导财务相关能力
  if (isApprovalGroup(chatId)) {
    return `你好${senderName ? '，' + senderName : ''}！我是🧾${botName}（财务审批）。

本群为财务审批群，支持以下指令（发送 /help 查看完整帮助）：
• /approval-pending 查看审批中列表
• /approval-status  查看审批统计
• /approval-list    查看所有申请`;
  }

  return `你好${senderName ? '，' + senderName : ''}！我是🍿${botName}。

我是项目管理追踪助手，你可以通过以下方式与我互动：

• 发送 /help 查看所有可用指令
• 直接发送关键词消息我会自动记录
• @我 可以触发对话和指令

有什么需要帮忙的吗？`;
}

async function processChatMessage(event) {
  const message = event.message;
  if (!message) return { handled: false, reason: '无消息内容' };

  const chatType = message.chat_type || message.chatMode;
  const isGroup = chatType === 'group';

  console.log('[对话服务] 收到消息 - chat_type:', chatType, 'mentions:', JSON.stringify(message.mentions || []), 'message_id:', message.message_id);

  if (isGroup && !isMentionedBot(message)) {
    console.log('[对话服务] 跳过 - 群聊未@机器人');
    return { handled: false, reason: '群聊未@机器人' };
  }

  // 消息去重：防止长连接和 HTTP 回调同时处理同一条消息
  if (message.message_id) {
    if (processedMessageIds.has(message.message_id)) {
      console.log('[对话服务] 跳过重复消息:', message.message_id);
      return { handled: true, skipped: true, reason: '重复消息' };
    }
    processedMessageIds.add(message.message_id);
    if (processedMessageIds.size > 500) {
      const firstKey = processedMessageIds.values().next().value;
      processedMessageIds.delete(firstKey);
    }
  }

  const text = extractTextWithoutMention(message);
  console.log('[对话服务] 收到消息:', text, '(chat_id:', message.chat_id, ')');

  const senderId = event.sender?.sender_id?.open_id || event.sender?.sender_id?.user_id || '';
  const senderName = event.sender?.sender_id?.name || '';

  const chatCtx = config.getChatContext(message.chat_id);
  const isApproval = isApprovalGroup(message.chat_id);

  let replyText = '';

  // 值日域分支：p2p 图片/值日指令（不受私聊指令白名单限制）、值日专用群看板
  const dutyResult = await handleDutyBranch(message, { isGroup, text, senderId });
  if (dutyResult.handled) {
    console.log('[对话服务] 值日分支已处理:', isGroup ? '群看板/限制' : 'p2p 指令/图片');
    if (dutyResult.reply) {
      try {
        await bot.replyTextMessage(message.message_id, dutyResult.reply);
      } catch (err) {
        console.error('[对话服务] 值日分支回复失败:', err.message);
      }
    }
    return {
      handled: true,
      isCommand: true,
      command: 'duty',
      senderId,
      chatId: message.chat_id,
    };
  }

  // 审批群裸词「接取」：交付卡领取回路（不走 / 指令解析，先于指令分支；
  // 转发时透传发送者身份，approval-bot 用它登记接取人）
  if (isApproval) {
    const take = matchApprovalTake(text);
    if (take) {
      if (!senderId) {
        // fail-closed（2026-09-27 对抗审查 #7）：识别不到发送者 open_id 时不转发——
        // 否则 approval-bot 会把接取登记在空身份上，接取留痕失效
        console.warn('[对话服务] 审批群接取：无法识别发送者身份，拒绝转发（fail-closed）');
        replyText = '⚠️ 无法识别发送者身份，请通过群聊 @机器人 正常触发';
      } else {
        console.log('[对话服务] 审批群接取:', take.args, 'sender:', senderName || senderId || '未知');
        replyText = await handleApprovalCommand('接取', take.args, { name: senderName, id: senderId });
      }
      try {
        await bot.replyTextMessage(message.message_id, replyText);
      } catch (err) {
        console.error('[对话服务] 接取回执发送失败:', err.message);
      }
      return {
        handled: true,
        isCommand: true,
        command: '接取',
        senderId,
        chatId: message.chat_id,
      };
    }
  }

  // 「已取件」中文别名（v158 免码快捷取件，2026-12-17 审查 P1-1 补 hub 断链）：
  // parseCommand 只认 / 前缀，中文词在进指令分支前归一化为 /picked
  const normalizedText = /^已取件(s+S*)?$/.test(text.trim()) ? text.trim().replace(/^已取件/, '/picked') : text;
  const cmd = parseCommand(normalizedText);
  if (cmd) {
    // 私聊白名单豁免（2026-10-29，按曼波令）：打印域两条自助指令必须在私聊可用——
    //   · /print-bind   绑定打印进程私信（鸡生蛋：白名单要求先有 open_id，而拿 open_id 只能私聊发码）
    //   · /print-pickup 取件回执（打印完成私信里带取件码，回一条即回执 + 清机端状态）
    // 仅这两条，其余指令私聊规则不变。
    const p2pExempt = cmd.command === '/print-bind' || cmd.command === '/print-pickup' || cmd.command === '/picked';
    if (!isGroup && !p2pExempt && !isP2pCommandAllowed(senderId, message.chat_id)) {
      // 铁律：指令只在群里触发并回复到对应群；私聊指令仅白名单账号（管理员）可用
      console.log('[对话服务] 拒绝私聊指令:', cmd.command, 'sender:', senderId || '未知', 'chat_id:', message.chat_id);
      replyText = '⚠️ 指令仅支持在群聊中 @机器人 使用，私聊指令暂未开放';
    } else if (isApproval) {
      // 审批群：指令能力整体切换为财务相关，仅放行 /help 与 /approval-*
      // （v116：全部转发透传发送者身份，approval-bot 侧 open_id 反查实名做操作留痕——安全审查 #2）
      console.log('[对话服务] 审批群指令:', cmd.command, '参数:', cmd.args);
      if (cmd.command === '/help') {
        replyText = await handleApprovalCommand('/approval-help', [], { name: senderName, id: senderId });
      } else if (cmd.command.startsWith('/approval-')) {
        replyText = await handleApprovalCommand(cmd.command, cmd.args, { name: senderName, id: senderId });
      } else {
        replyText = `🧾 本群为财务审批群，仅支持财务指令（/approval-*）\n发送 /help 查看可用财务指令`;
      }
    } else {
      console.log('[对话服务] 解析到指令:', cmd.command, '参数:', cmd.args, '群:', chatCtx?.label || '未知');
      const handler = commandHandlers[cmd.command];
      if (handler) {
        try {
          replyText = await handler(cmd.args, chatCtx, chatType);
        } catch (err) {
          console.error('[对话服务] 指令执行失败:', err);
          replyText = `❌ 指令执行失败：${err.message}`;
        }
      } else {
        // 抽奖动态指令：/触发词 即抽一次（触发词/奖池在 抽奖配置表.xlsx 定义，见 /lottery）
        const lotteryDraw = lotteryService.drawForCommand(cmd.command, message.chat_id);
        if (lotteryDraw) {
          console.log('[对话服务] 抽奖指令命中:', lotteryDraw.keywords.join('/'));
          usageReport.report(senderId, '抽奖', { fun: true, learn: lotteryDraw.keywords });
          replyText = lotteryDraw.text;
        } else if (cmd.command.startsWith('/print-')) {
          replyText = await handlePrintCommand(cmd.command, cmd.args, senderId);
        } else if (cmd.command === '/picked') {
          // v158「已取件」快捷取件（免码，senderId 反查名下待取件单）——bambu chatService.js
          // 注册表内置 /picked 与 /已取件；审查 P1-1（2026-12-17）补 hub 断链
          replyText = await handlePrintCommand('/picked', cmd.args, senderId);
        } else {
          replyText = `❌ 未知指令：${cmd.command}\n发送 /help 查看可用指令`;
        }
      }
    }
  } else {
    // 关键词自动回复（优先于默认欢迎语）：
    //   群内 @机器人 → 先查「@触发回答」表，未命中回落「关键词回答」表
    //   私聊 → 不返回回答内容，命中任一表只提示该功能面向群聊（指令白名单不受影响）
    //   抽奖是指令（/触发词，见指令分支），不在本分支参与匹配
    const autoHit = isGroup ? autoReplyService.buildMentionReplyForText(text) : null;

    if (autoHit) {
      console.log('[对话服务] 关键词自动回复命中:', autoHit.keywords.join('/'), `(表: ${autoHit.source})`);
      usageReport.report(senderId, '关键词回答', { fun: true }); // 普通群 @ 命中此前漏报（2026-09-24 复查批补齐）
      replyText = autoHit.text;
    } else if (!isGroup && isInvoiceDeferLikeReply(text)) {
      // 私聊「延期/无法提交」类回复（2026-10-04 陈方硕反馈）：这是对 approval-bot 催办
      // 私聊的答复，approval-bot 小时级回复轮询会处理并回执——hub 若按普通闲聊回欢迎语，
      // 用户视角=机器人没听懂、功能坏了。强词形才静默（不带催办语境的模糊词如「还没/下周」
      // 不拦，避免误伤普通私聊）；approval-bot 侧词表见其 invoiceUrgeService.parseReply
      console.log('[对话服务] 私聊命中催办回复词形（延期/无法提交），静默让位 approval-bot 回复轮询');
      replyText = '';
    } else if (!isGroup && autoReplyService.hasKeywordHitForText(text)) {
      console.log('[对话服务] 私聊命中关键词，提示仅面向群聊');
      replyText = '⚠️ 关键词自动回复仅面向群聊开放，请在群里 @我 使用。';
    } else {
      replyText = await handleNormalChat(senderName, message.chat_id);
    }
  }

  if (replyText) {
    try {
      await bot.replyTextMessage(message.message_id, replyText);
      console.log('[对话服务] 已回复消息');
    } catch (err) {
      console.error('[对话服务] 回复消息失败:', err.message);
      try {
        await bot.sendTextToChat(message.chat_id, replyText);
        console.log('[对话服务] 已通过群聊发送消息（降级方式）');
      } catch (err2) {
        console.error('[对话服务] 群聊发送也失败:', err2.message);
      }
    }
  }

  return {
    handled: true,
    isCommand: !!cmd,
    command: cmd?.command || null,
    senderId,
    chatId: message.chat_id,
  };
}

module.exports = {
  processChatMessage,
  isMentionedBot,
  parseCommand,
  isP2pCommandAllowed,
  matchApprovalTake, // 审批群裸词接取匹配（桩测试断言用）
  isInvoiceDeferLikeReply, // 私聊催办回复词形（桩测试断言用，2026-10-04）
  handleApprovalCommand, // 转发契约断言（桩测试：身份字段透传）
  handleDutyForward, // ddlConfirmService R9 值日词表让位转发用（2026-09-15）
  maybeForwardExpressObserve, // 快递登记窗口观察（eventSubscription 非@群消息调用）
  fleetHealthLines, // stub 测试断言 /status 舰队健康段用
};
