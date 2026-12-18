const config = require('../config');
const { requestAPI } = require('./client');
const bitable = require('./bitable');
const { sanitizeCardText } = require('../utils/sanitize'); // 卡片文本消毒（实现在 utils/sanitize，此处复用+转出）

// 语录缓存（避免每次播报都重新拉取）
let quoteCache = null;
let quoteCacheTime = 0;
const QUOTE_CACHE_TTL = 60 * 60 * 1000; // 1小时缓存

async function getRandomQuote() {
  const tableId = config.bitable.quoteTableId;
  if (!tableId) {
    console.warn('[语录] 未配置语录表ID，跳过');
    return null;
  }

  const now = Date.now();
  if (quoteCache && now - quoteCacheTime < QUOTE_CACHE_TTL) {
    return pickRandomQuote(quoteCache);
  }

  try {
    const records = await bitable.getAllRecords(tableId);
    const quotes = [];
    for (const record of records) {
      const fields = record.fields;
      const wordsRaw = fields.words;
      const personRaw = fields.person;
      if (!wordsRaw) continue;

      let words = '';
      if (typeof wordsRaw === 'string') words = wordsRaw;
      else if (Array.isArray(wordsRaw) && wordsRaw.length > 0) words = wordsRaw[0]?.text || '';
      else if (wordsRaw.text) words = wordsRaw.text;

      let person = '';
      if (typeof personRaw === 'string') person = personRaw;
      else if (Array.isArray(personRaw) && personRaw.length > 0) person = personRaw[0]?.text || '';
      else if (personRaw && personRaw.text) person = personRaw.text;

      if (words) quotes.push({ words: words.trim(), person: person.trim() });
    }

    quoteCache = quotes;
    quoteCacheTime = now;
    console.log(`[语录] 已缓存 ${quotes.length} 条语录`);
    return pickRandomQuote(quotes);
  } catch (err) {
    console.error('[语录] 获取失败:', err.message);
    return null;
  }
}

function pickRandomQuote(quotes) {
  if (!quotes || quotes.length === 0) return null;
  const idx = Math.floor(Math.random() * quotes.length);
  return quotes[idx];
}

async function sendMessage(cardContent, webhookUrl) {
  const url = webhookUrl || config.bot.webhookUrl;

  if (!url) {
    console.warn('未配置机器人 Webhook URL，跳过消息发送');
    return null;
  }

  const res = await fetch(url, {
    method: 'POST',
    signal: AbortSignal.timeout(15000), // webhook 挂起会拖死整个 DDL 播报循环，必须带超时（同 requestAPI 口径）
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      msg_type: 'interactive',
      card: cardContent,
    }),
  });

  const data = await res.json();

  if (data.code !== 0 && data.StatusCode !== 0) {
    throw new Error(`发送消息失败: ${JSON.stringify(data)}`);
  }

  return data;
}

// 卡片 markdown 的 @ 语法是 <at id=ou_xxx>（user_id 写法仅适用于 im/v1 文本消息，卡片中不生效）
function buildAtTag(userId, name) {
  if (!userId) return '';
  return `<at id="${userId}">${name || ''}</at>`;
}

// sanitizeCardText：官方卡文本消毒，实现在 utils/sanitize（见该文件头部说明）；
// 本模块复用并在 module.exports 转出，供播报卡各表格字段拼接处调用

// 获取项目在指定人员字段下的成员列表（mentionField 即多维表格字段名，对应各播报群）
// 优先用归并后的 effMembers（父项目负责人视为子项目也有他，见 projectService.buildEffMembers）；
// 无归并数据（非 DDL 播报树节点）时回退项目自身字段。
// mentionField='all'：owner + 组字段并集（按 id 去重，2026-12-17 起含 hwcontributers）——负责人群整合卡用。
// 只认 owner 会把组字段负责人报成「未指派」、负责人本人也收不到 @（2026-09-25 曼波反馈）
function allResponsibleMembers(project) {
  const fieldLists = project.effMembers
    ? ['owner', 'contributers', 'dkyjcontributers', 'hwcontributers', 'sjcontributers', 'xycontributers'].map(f => project.effMembers[f] || [])
    : [
        getFieldMembers(project, 'owner'),
        project.contributers || [],
        project.dkyjContributers || [],
        project.hwContributers || [],
        project.sjContributers || [],
        project.xyContributers || [],
      ];
  const acc = [];
  for (const list of fieldLists) {
    for (const m of list) {
      if (m && m.id && !acc.some(x => x.id === m.id)) acc.push(m);
    }
  }
  return acc;
}

function getFieldMembers(project, mentionField) {
  if (mentionField === 'all') return allResponsibleMembers(project);
  if (project.effMembers) {
    return project.effMembers[mentionField] || [];
  }
  if (mentionField === 'owner') {
    return project.owner ? [{ id: project.owner, name: project.ownerName }] : [];
  }
  const fieldMap = {
    contributers: project.contributers,
    dkyjcontributers: project.dkyjContributers,
    hwcontributers: project.hwContributers,
    sjcontributers: project.sjContributers,
    xycontributers: project.xyContributers,
  };
  return fieldMap[mentionField] || [];
}

function buildMentionTags(project, mentionField) {
  return getFieldMembers(project, mentionField)
    .map(m => buildAtTag(m.id, m.name))
    .filter(tag => tag)
    .join(' ');
}

function getMentionNames(project, mentionField) {
  const members = getFieldMembers(project, mentionField);
  if (members.length === 0) return '未指派';
  return members.map(m => m.name).join(', ');
}

function buildTreePrefix(level, isLast, ancestors) {
  if (level <= 0) return '';
  let prefix = '';
  for (let i = 0; i < level - 1; i++) {
    prefix += ancestors[i] ? '   ' : '│  ';
  }
  prefix += isLast ? '└─ ' : '├─ ';
  return prefix;
}

// 组别显示名：category 已带「组」结尾（如「飞镖组」）不再追加，避免「飞镖组组」叠字
function groupLabel(category) {
  const c = sanitizeCardText(category || '其他');
  return /组$/.test(c) ? c : `${c}组`;
}

function renderTreeNode(node, mentionField, categoryInfo, ancestors = [], isLast = true) {
  const { level, name, category, status, isQualified, daysLeft, ddlCategory, ddlFormatted, ageDays, children, hasChildren, zombieParent } = node;

  const prefix = buildTreePrefix(level, isLast, ancestors);

  // 表格字段（项目名/组别）消毒后再拼接，防卡片 markdown 注入（见 sanitizeCardText）
  const safeName = sanitizeCardText(name);
  const safeCategory = sanitizeCardText(category);

  // 父项目行已展示「XX组 - 项目」，子行只留项目名——组名不再逐行重复（2026-12-03 看板迭代）
  const title = level > 0 ? `**${safeName}**` : `**${groupLabel(category)} - ${safeName}**`;

  let line = '';
  if (hasChildren) {
    line = `${prefix}📁 ${title}`;
  } else if (isQualified) {
    const mentionTags = buildMentionTags(node, mentionField);
    // @ 标签为空（成员无 id 或未指派）时用纯文本指出负责人，保证任何情况都能看到责任人
    //（负责人姓名同为表格数据，同样消毒）
    const personDisplay = mentionTags || `👤 ${sanitizeCardText(getMentionNames(node, mentionField))}`;
    let statusText = '';
    if (ddlCategory === 'overdue') {
      statusText = `已逾期 ${Math.abs(daysLeft)} 天`;
    } else if (ddlCategory === 'urgent') {
      statusText = daysLeft === 0 ? '今天到期' : `还剩 ${daysLeft} 天`;
    } else if (ddlCategory === 'week') {
      statusText = `${daysLeft}天后到期`;
    }
    // waiting: 还没有人做，标注待认领
    if (status === 'waiting') {
      statusText += ' · ⏳待认领';
    }
    // 僵尸父项目：子项目已全部收尾，父项目自己还有 DDL 没结（2026-09-17）
    if (zombieParent) {
      statusText += ' · 🧟 子项目均已收尾，父项目待结';
    }
    // 截止日期贴在同一行；优先级不播报（2026-12-03：改为项目表自动维护，卡片省版面）
    const dueText = ddlFormatted ? ` · 截止 ${ddlFormatted}` : '';
    // 立项年龄角标（2026-12-18 迭代 C）：≥14 天才显示（太新没信息量），aging 入算可视化
    const ageText = (typeof ageDays === 'number' && ageDays >= 14) ? ` · 立项 ${ageDays} 天` : '';
    const checkbox = daysLeft < 0 ? '🔴' : daysLeft <= 2 ? '🟠' : '🟢';
    line = `${prefix}${checkbox} ${personDisplay} ${title} - ${statusText}${dueText}${ageText}`;
  } else {
    line = `${prefix}${title}`;
  }

  const result = [line];

  if (children && children.length > 0) {
    children.forEach((child, index) => {
      const childIsLast = index === children.length - 1;
      const newAncestors = [...ancestors, childIsLast];
      result.push(...renderTreeNode(child, mentionField, categoryInfo, newAncestors, childIsLast));
    });
  }

  return result;
}

function countQualifiedNodes(nodes) {
  let count = 0;
  nodes.forEach(node => {
    if (node.isQualified) count++;
    if (node.children) count += countQualifiedNodes(node.children);
  });
  return count;
}

function buildDDLReportCard(overdueProjects, urgentProjects, weekProjects, quote, mentionField = 'owner', pausedProjects = [], ticketBuckets = { urgent: [], week: [], unclaimed: [], unconfirmed: [] }) {
  const elements = [];

  elements.push({
    tag: 'markdown',
    content: `**📢 每日DDL播报**\n${new Date().toLocaleDateString('zh-CN')}`,
  });

  elements.push({ tag: 'hr' });

  const overdueCount = countQualifiedNodes(overdueProjects);
  if (overdueCount > 0) {
    elements.push({
      tag: 'markdown',
      content: `**🔴 已逾期项目（${overdueCount}个）**`,
    });
    overdueProjects.forEach((root, index) => {
      const isLast = index === overdueProjects.length - 1;
      const lines = renderTreeNode(root, mentionField, 'overdue', [], isLast);
      elements.push({
        tag: 'markdown',
        content: lines.join('\n'),
      });
    });
    elements.push({ tag: 'hr' });
  }

  const urgentCount = countQualifiedNodes(urgentProjects);
  if (urgentCount > 0) {
    elements.push({
      tag: 'markdown',
      content: `**🟠 2天内到期（${urgentCount}个）**`,
    });
    urgentProjects.forEach((root, index) => {
      const isLast = index === urgentProjects.length - 1;
      const lines = renderTreeNode(root, mentionField, 'urgent', [], isLast);
      elements.push({
        tag: 'markdown',
        content: lines.join('\n'),
      });
    });
    elements.push({ tag: 'hr' });
  }

  const weekCount = countQualifiedNodes(weekProjects);
  if (weekCount > 0) {
    elements.push({
      tag: 'markdown',
      content: `**📋 本周到期概览（${weekCount}个）**`,
    });
    weekProjects.forEach((root, index) => {
      const isLast = index === weekProjects.length - 1;
      const lines = renderTreeNode(root, mentionField, 'week', [], isLast);
      elements.push({
        tag: 'markdown',
        content: lines.join('\n'),
      });
    });
  }

  // ticket-bot 联动：未结单工单按理想结单时间分栏（只列处理人名字不 @，结单提醒由 ticket-bot 私聊完成）
  // 三桶统一解构默认（2026-09-17）：API 形状漂移时不 TypeError 炸整轮播报
  //（注意：解构必须在无人接单分栏之前——该分栏也读 buckets，此前曾因声明位置靠后触发 TDZ ReferenceError）
  const buckets = { urgent: [], week: [], unclaimed: [], unconfirmed: [], ...(ticketBuckets || {}) };

  // ticket-bot 联动：无人接单工单分栏（触发节点滞留超 6h 无人接单；只列标题不 @，
  // 群内问询与组长私聊升级由 ticket-bot 超时检查承担；分栏头部带接单引导——
  // 2026-10-15 曼波：曝光要变成可执行，组员看到就知道怎么接）
  const unclaimedCount = buckets.unclaimed.length;
  if (unclaimedCount > 0) {
    elements.push({ tag: 'hr' });
    elements.push({
      tag: 'markdown',
      content: `**🆘 无人接单工单（超6小时无人响应，${unclaimedCount}个）**\n🛎️ 接单方式：群内 @工单机器人 按工单卡片提示发送「接单N」（仅一张待接时发「接单」）`,
    });
    const lines = buckets.unclaimed.map(t => {
      const when = t.elapsedHours >= 24
        ? `🔴 已发布 ${Math.floor(t.elapsedHours / 24)} 天无人接单`
        : `🟠 已发布 ${t.elapsedHours} 小时无人接单`;
      // title/组别为工单表数据，消毒后拼接（防卡片 markdown 注入）
      const groups = t.groups && t.groups.length ? `（${sanitizeCardText(t.groups.join('、'))}）` : '';
      const code = t.code ? `「${t.code}」` : '';
      return `🆘 ${groups}${code}**${sanitizeCardText(t.title)}** - ${when}`;
    });
    elements.push({ tag: 'markdown', content: lines.join('\n') });
  }

  // ticket-bot 联动：已指派待确认分栏（2026-10-15）——公示即绑定后滞留「负责人确认
  // 消息后通过」超 24h 未确认的单。此前该状态两头不进（ticket-bot unclaimed 桶按
  // 「已接单」跳过、结单三桶只收回执节点），DDL 播报完全不可见。只列名字不 @，
  // 私聊追问由 ticket-bot 确认追问承担，分栏头部带确认引导
  const unconfirmedCount = (buckets.unconfirmed || []).length;
  if (unconfirmedCount > 0) {
    elements.push({ tag: 'hr' });
    elements.push({
      tag: 'markdown',
      content: `**📨 已指派待确认（超24小时未确认接单，${unconfirmedCount}个）**\n🛎️ 确认方式：群内 @工单机器人 按工单卡片提示发送「接单N」，或私聊工单机器人回复「接单」`,
    });
    const unconfirmedLines = (buckets.unconfirmed || []).map(t => {
      const who = t.assigneeName ? `👤 ${sanitizeCardText(t.assigneeName)}` : '👤（负责人未解析）';
      const code = t.code ? `「${t.code}」` : '';
      const when = t.elapsedHours >= 48
        ? `🔴 已滞留 ${Math.floor(t.elapsedHours / 24)} 天未确认`
        : `🟠 已滞留 ${t.elapsedHours} 小时未确认`;
      return `📨 ${who} ${code}**${sanitizeCardText(t.title)}** - ${when}`;
    });
    elements.push({ tag: 'markdown', content: unconfirmedLines.join('\n') });
  }

  // ticket-bot 联动：未结单工单按理想结单时间分栏（只列处理人名字不 @，结单提醒由 ticket-bot 私聊完成）
  const ticketUrgentCount = buckets.urgent.length;
  if (ticketUrgentCount > 0) {
    elements.push({ tag: 'hr' });
    elements.push({
      tag: 'markdown',
      content: `**🎫 工单结单加急（2日内，${ticketUrgentCount}个）**`,
    });
    const lines = buckets.urgent.map(t => {
      const when = t.daysLeft < 0 ? `🔴 已超理想结单时间 ${Math.abs(t.daysLeft)} 天` : t.daysLeft === 0 ? '🟠 今天到达理想结单时间' : `🟠 ${t.daysLeft}天后到达理想结单时间`;
      const date = t.deadlineFormatted ? `（📅 ${t.deadlineFormatted}）` : '';
      const code = t.code ? `「${t.code}」` : '';
      return `🎫 👤 ${sanitizeCardText(t.handlerName)} ${code}**${sanitizeCardText(t.title)}** - ${when}${date}`;
    });
    elements.push({ tag: 'markdown', content: lines.join('\n') });
  }

  const ticketWeekCount = buckets.week.length;
  if (ticketWeekCount > 0) {
    elements.push({ tag: 'hr' });
    elements.push({
      tag: 'markdown',
      content: `**🎫 工单7日内待结单（${ticketWeekCount}个）**`,
    });
    const lines = buckets.week.map(t => {
      const date = t.deadlineFormatted ? `（📅 ${t.deadlineFormatted}）` : '';
      const code = t.code ? `「${t.code}」` : '';
      return `🎫 👤 ${sanitizeCardText(t.handlerName)} ${code}**${sanitizeCardText(t.title)}** - ${t.daysLeft}天后到达理想结单时间${date}`;
    });
    elements.push({ tag: 'markdown', content: lines.join('\n') });
  }

  // 等回执待结单（2026-09-17）：无负责人/未填结单时间/超 7 日窗口的回执节点工单——
  // 用户口径：等回执=没做完，不允许静默漏播
  const waitingCount = (buckets.waiting || []).length;
  if (waitingCount > 0) {
    elements.push({ tag: 'hr' });
    elements.push({
      tag: 'markdown',
      content: `**⏳ 等回执待结单（${waitingCount}个）**`,
    });
    const waitingLines = (buckets.waiting || []).map(t => {
      const who = t.handlerName ? `👤 ${sanitizeCardText(t.handlerName)}` : '👤（无负责人）';
      const code = t.code ? `「${t.code}」` : '';
      const detail = t.deadlineFormatted
        ? (t.daysLeft !== null && t.daysLeft < 0 ? `🔴 已超理想结单时间（📅 ${t.deadlineFormatted}）` : `📅 ${t.deadlineFormatted}（${t.daysLeft}天后）`)
        : '未填理想结单时间';
      return `⏳ ${who} ${code}**${sanitizeCardText(t.title)}** - ${detail}`;
    });
    elements.push({ tag: 'markdown', content: waitingLines.join('\n') });
  }

  // pending: 意外暂停的项目单独说明（只列名字不 @，避免打扰）
  const pausedCount = pausedProjects.length;
  if (pausedCount > 0) {
    elements.push({ tag: 'hr' });
    elements.push({
      tag: 'markdown',
      content: `**⏸️ 意外暂停项目（${pausedCount}个，需确认恢复或截止）**`,
    });
    const pausedLines = pausedProjects.map(p => {
      // 项目名/组别/负责人姓名同为表格数据，消毒后拼接（防卡片 markdown 注入）
      return `⏸️ 👤 ${sanitizeCardText(getMentionNames(p, mentionField))} **${groupLabel(p.category)} - ${sanitizeCardText(p.name)}**`;
    });
    elements.push({
      tag: 'markdown',
      content: pausedLines.join('\n'),
    });
  }

  if (overdueCount === 0 && urgentCount === 0 && weekCount === 0) {
    elements.push({
      tag: 'markdown',
      content: '✅ 近期没有需要关注的DDL，继续保持！',
    });
  }

  // 每日语录（words/person 为语录表数据，消毒后拼接）
  if (quote) {
    elements.push({ tag: 'hr' });
    elements.push({
      tag: 'markdown',
      content: `> ${sanitizeCardText(quote.words)} by ${sanitizeCardText(quote.person) || '佚名'}`,
    });
  }

  return {
    config: {
      wide_screen_mode: true,
      enable_forward: true,
    },
    elements,
    header: {
      template: overdueCount > 0 ? 'red' : urgentCount > 0 ? 'orange' : 'green',
      title: {
        content: '📅 DDL每日播报',
        tag: 'plain_text',
      },
    },
  };
}

async function sendDDLReport(overdueProjects, urgentProjects, weekProjects, quote, options = {}) {
  const { webhookUrl, mentionField = 'owner', pausedProjects = [], ticketBuckets = { urgent: [], week: [], unclaimed: [], unconfirmed: [] } } = options;
  const card = buildDDLReportCard(overdueProjects, urgentProjects, weekProjects, quote, mentionField, pausedProjects, ticketBuckets);
  return sendMessage(card, webhookUrl);
}

// 通过 chat_id 直接发卡片消息（im API；负责人群无 webhook 时的发送通道）
async function sendCardToChat(chatId, card) {
  if (!chatId) {
    throw new Error('sendCardToChat: 未配置 chat_id');
  }
  const res = await requestAPI(
    'POST',
    '/im/v1/messages?receive_id_type=chat_id',
    {
      receive_id: chatId,
      msg_type: 'interactive',
      content: JSON.stringify(card),
    }
  );

  if (res.code !== 0) {
    throw new Error(`发送群卡片失败: ${res.msg} (code: ${res.code})`);
  }

  return res.data;
}

// 负责人群整合卡（2026-09-22）：每日播报时把「逾期 + 临期」跨播报群汇总再播一遍，
// 卡头 @ 指定负责人。只含逾期/临期两栏（weekly 概览、工单分栏、语录不上此卡，
// 负责人群看的是升级事项而非全量日报）；项目行 @ 全部责任人（owner + 四个组字段
// 并集，mentionField='all'——2026-09-25 曼波反馈：只认 owner 会把组字段负责人报成未指派）。
function buildLeaderDDLReportCard(overdueProjects, urgentProjects, leader = {}) {
  const mentionTag = leader.mentionOpenId ? buildAtTag(leader.mentionOpenId, leader.mentionName) : '';
  const elements = [];

  let head = `**📢 全组 DDL 逾期/临期汇总**（整合自各播报群）\n${new Date().toLocaleDateString('zh-CN')}`;
  if (mentionTag) {
    head += `\n${mentionTag} 请关注以下项目进展：`;
  }
  elements.push({ tag: 'markdown', content: head });
  elements.push({ tag: 'hr' });

  const overdueCount = countQualifiedNodes(overdueProjects);
  if (overdueCount > 0) {
    elements.push({ tag: 'markdown', content: `**🔴 已逾期项目（${overdueCount}个）**` });
    overdueProjects.forEach((root, index) => {
      const lines = renderTreeNode(root, 'all', 'overdue', [], index === overdueProjects.length - 1);
      elements.push({ tag: 'markdown', content: lines.join('\n') });
    });
    elements.push({ tag: 'hr' });
  }

  const urgentCount = countQualifiedNodes(urgentProjects);
  if (urgentCount > 0) {
    elements.push({ tag: 'markdown', content: `**🟠 ${config.ddl.alertDays}天内到期（${urgentCount}个）**` });
    urgentProjects.forEach((root, index) => {
      const lines = renderTreeNode(root, 'all', 'urgent', [], index === urgentProjects.length - 1);
      elements.push({ tag: 'markdown', content: lines.join('\n') });
    });
  }

  return {
    config: { wide_screen_mode: true, enable_forward: true },
    elements,
    header: {
      template: overdueCount > 0 ? 'red' : 'orange',
      title: { content: '🚨 DDL逾期/临期汇总 · 负责人群', tag: 'plain_text' },
    },
  };
}

// 负责人群整合播报：webhook 优先（与各播报群同款），未配 webhook 时用 chat_id 走 im API
async function sendLeaderDDLReport(overdueProjects, urgentProjects, leader = {}) {
  const card = buildLeaderDDLReportCard(overdueProjects, urgentProjects, leader);
  if (leader.webhookUrl) {
    return sendMessage(card, leader.webhookUrl);
  }
  return sendCardToChat(leader.chatId, card);
}

// 解析文本中的 @ 标签，转换为富文本元素数组
function parseTextWithAtTags(text) {
  const elements = [];
  const atRegex = /<at\s+user_id="([^"]+)"[^>]*>([^<]*)<\/at>/g;
  let lastIndex = 0;
  let match;

  while ((match = atRegex.exec(text)) !== null) {
    // 添加 @ 标签前的文本
    if (match.index > lastIndex) {
      elements.push({ tag: 'text', text: text.slice(lastIndex, match.index) });
    }
    // 添加 @ 元素
    elements.push({ tag: 'at', user_id: match[1] });
    lastIndex = match.index + match[0].length;
  }

  // 添加剩余文本
  if (lastIndex < text.length) {
    elements.push({ tag: 'text', text: text.slice(lastIndex) });
  }

  return elements;
}

// 发送群聊文本消息（支持 @ 提及）
async function sendTextToChat(chatId, text) {
  // 检查是否包含 @ 标签，如果有则使用富文本消息
  const hasAtTag = /<at\s+[^>]*>/.test(text);

  if (hasAtTag) {
    const elements = parseTextWithAtTags(text);
    // 使用富文本消息以支持 @ 解析
    const res = await requestAPI(
      'POST',
      '/im/v1/messages?receive_id_type=chat_id',
      {
        receive_id: chatId,
        msg_type: 'post',
        content: JSON.stringify({
          zh_cn: {
            title: '',
            content: [elements],
          },
        }),
      }
    );

    if (res.code !== 0) {
      throw new Error(`发送群消息失败: ${res.msg} (code: ${res.code})`);
    }

    return res.data;
  }

  // 无 @ 标签，使用普通文本消息
  const res = await requestAPI(
    'POST',
    '/im/v1/messages?receive_id_type=chat_id',
    {
      receive_id: chatId,
      msg_type: 'text',
      content: JSON.stringify({ text }),
    }
  );

  if (res.code !== 0) {
    throw new Error(`发送群消息失败: ${res.msg} (code: ${res.code})`);
  }

  return res.data;
}

// 通过 open_id 向用户发送私聊文本消息
async function sendTextToUser(openId, text) {
  const res = await requestAPI(
    'POST',
    '/im/v1/messages?receive_id_type=open_id',
    {
      receive_id: openId,
      msg_type: 'text',
      content: JSON.stringify({ text }),
    }
  );

  if (res.code !== 0) {
    throw new Error(`发送私聊消息失败: ${res.msg} (code: ${res.code})`);
  }

  return res.data;
}

async function replyTextMessage(messageId, text) {
  const res = await requestAPI(
    'POST',
    `/im/v1/messages/${messageId}/reply`,
    {
      msg_type: 'text',
      content: JSON.stringify({ text }),
    }
  );

  if (res.code !== 0) {
    throw new Error(`回复消息失败: ${res.msg} (code: ${res.code})`);
  }

  return res.data;
}

module.exports = {
  sendMessage,
  buildDDLReportCard,
  sendDDLReport,
  buildLeaderDDLReportCard,
  sendLeaderDDLReport,
  sendCardToChat,
  getRandomQuote,
  sendTextToChat,
  sendTextToUser,
  replyTextMessage,
  // 卡片文本消毒（ddlConfirmService 群回执项目名复用；stub 测试直接断言注入剥除）
  sanitizeCardText,
  // 播报树行渲染（stub 测试渲染冒烟用）
  renderTreeNode,
};
