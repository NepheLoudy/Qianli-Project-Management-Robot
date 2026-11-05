const bitable = require('../feishu/bitable');
const config = require('../config');
const dayjs = require('dayjs');

// 与 ticket-bot 对齐的字段解析（2026-09-17 口径）：标题=需求文本优先（需求1/需求），
// 申请编号只作 code 标注字段——两者都空回退 工单-后6位。需求截断 40 字防卡片爆行。
function extractText(value) {
  if (value === null || value === undefined || value === '') return '';
  if (Array.isArray(value)) return extractText(value[0]);
  if (typeof value === 'string') return value;
  if (typeof value === 'object') {
    if (value.text !== null && value.text !== undefined && value.text !== '') return String(value.text);
    if (value.name) return String(value.name);
  }
  return String(value);
}

function getTicketDisplay(fields, recordId) {
  const code = extractText(fields['申请编号']);
  const request = extractText(fields['需求1']) || extractText(fields['需求']);
  const raw = request || code || `工单-${recordId.slice(-6)}`;
  return { title: raw.length > 40 ? `${raw.slice(0, 40)}…` : raw, code };
}

// 发起时间（毫秒）：优先「发起时间」，缺失回退「创建时间」（与 ticket-bot getCreatedTime 口径一致）
function getCreatedMs(fields) {
  const ms = Number(fields?.['发起时间'] || fields?.['创建时间'] || 0);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

// 审批节点拆段匹配：并行分支会把多个节点名以「;；,，、|」等分隔符拼接写入同一字段
// （与 ticket-bot config.splitNodeValues 同字符类同口径）
function matchNodeAny(nodeValue, values) {
  const parts = String(nodeValue || '').split(/[;；,，、|]/).map((s) => s.trim()).filter(Boolean);
  return values.some((v) => parts.includes(v));
}

// 无人接单分桶阈值：与 ticket-bot 超时检查/unclosedService 主链路对齐（6h）
const UNCLAIMED_MIN_AGE_MS = 6 * 60 * 60 * 1000;

// 已指派待确认分桶阈值（2026-11-05 全量审查 P2 收口单一真相源）：真相源=ticket-bot
// （ASSIGN_NUDGE_HOURS）——主路径经 unclosed-by-group API 增量回传的 unconfirmedHours
// 优先；降级直读链路取不到 API 值时回落 env（先读与 ticket-bot 同名键，再回落历史
// 键 TICKET_ASSIGN_NUDGE_HOURS 保持兼容），不再两仓各自独立读键静默漂移
let apiUnconfirmedHours = null;
function unconfirmedMinAgeMs() {
  const h = apiUnconfirmedHours != null
    ? apiUnconfirmedHours
    : Number(process.env.ASSIGN_NUDGE_HOURS || process.env.TICKET_ASSIGN_NUDGE_HOURS || 24);
  return h * 60 * 60 * 1000;
}

/**
 * 获取未结单/无人接单工单分桶（ticket-bot 不可用时的降级直读链路）
 *
 * 结单分桶（urgent/week）判定对齐 ticket-bot 的结单提醒分支逻辑（checkClosingTickets）：
 * 审批节点处于未审批的最后一层「回执单：是否结单」。
 * 播报对象对齐 ticket-bot unclosedService 主链路口径：指定负责人 → 补充负责人
 * （两者都为空的工单不播，不回退到发起人/当前处理人——当前处理人是结单提醒的口径）。
 *
 * 无人接单分桶（unclaimed）口径与主链路一致：节点 ∈ 触发节点（拆段匹配）+
 * 补充负责人为空 + 距发起时间 ≥ 6h。降级链路无组别→群路由能力（GROUP_ROUTES 在
 * ticket-bot 侧），该桶不做分组、由 cron 层全群共用（随结单分桶降级行为）。
 *
 * 已指派待确认分桶（unconfirmed，2026-10-15）口径与主链路一致：是否指定负责人=是 +
 * 节点 =「负责人确认消息后通过」（拆段匹配）+ 补充负责人已绑定 + 距发起时间 ≥ 24h；
 * 多人单续接中（触发节点+已绑定但非指定负责人流）不进本桶。
 *
 * 全量拉取后本地拆段匹配（不再走服务端等值过滤）：并行分支的「；」拼接节点值
 * 等值过滤匹配不上，会静默漏桶。
 *
 * 分桶（对齐 DDL 播报节奏）：
 *   - urgent：理想结单时间在 2 日内（含已超期，超期单独标注）
 *   - week：2 日外、7 日内
 *   - waiting：等回执待结单（无负责人/未填结单时间/超 7 日，2026-09-17 起不允许漏播）
 *
 * @returns {Promise<{ urgent: Array, week: Array, unclaimed: Array, unconfirmed: Array }>}
 */
async function getUnclosedBuckets() {
  const { tableId, approvalField, closeValue, acceptValues, deadlineField, assigneeField, supplementField, routeField,
    assignField, assignYesValue, assignAcceptValue } = config.ticketClose;
  const records = await bitable.getAllRecords(tableId);

  const now = dayjs();
  const nowMs = Date.now();
  const urgent = [];
  const week = [];
  const unclaimed = [];
  const unconfirmed = []; // 已指派待确认：公示绑定后超 24h 未确认（2026-10-15，不允许静默漏播）
  const waiting = []; // 等回执待结单：无负责人/未填结单时间/超 7 日（2026-09-17 口径，不允许静默漏播）

  for (const record of records) {
    const fields = record.fields;
    const nodeValue = approvalField ? fields[approvalField] : '';

    // —— 无人接单分桶：触发节点 + 补充负责人为空 + 发起超过 6h ——
    if (matchNodeAny(nodeValue, acceptValues)) {
      const sup = supplementField ? fields[supplementField] : null;
      if (sup && sup.length > 0) {
        // —— 已指派待确认：公示即绑定后滞留指定负责人确认节点（与 ticket-bot 同口径；
        //     多人单续接中不满足节点/是否指定负责人条件，天然排除）——
        const assignee = assigneeField ? fields[assigneeField]?.[0] : null;
        if (
          assignField && fields[assignField] === assignYesValue && assignee?.id &&
          sup.some((p) => p?.id === assignee.id) &&
          matchNodeAny(nodeValue, [assignAcceptValue])
        ) {
          const createdMs = getCreatedMs(fields);
          if (createdMs && nowMs - createdMs >= unconfirmedMinAgeMs()) {
            const display = getTicketDisplay(fields, record.record_id);
            const groups = routeField ? fields[routeField] : null;
            unconfirmed.push({
              recordId: record.record_id,
              title: display.title,
              code: display.code,
              assigneeName: assignee.name || '',
              elapsedHours: Math.floor((nowMs - createdMs) / (60 * 60 * 1000)),
              groups: Array.isArray(groups) ? groups.map(String) : groups ? [String(groups)] : [],
            });
          }
        }
        continue; // 已有接单痕迹：不进无人接单桶，也不进结单桶
      }
      const createdMs = getCreatedMs(fields);
      if (!createdMs || nowMs - createdMs < UNCLAIMED_MIN_AGE_MS) continue;

      const groups = routeField ? fields[routeField] : null;
      const groupList = Array.isArray(groups) ? groups.map(String) : groups ? [String(groups)] : [];
      const display = getTicketDisplay(fields, record.record_id);
      unclaimed.push({
        recordId: record.record_id,
        title: display.title,
        code: display.code,
        elapsedHours: Math.floor((nowMs - createdMs) / (60 * 60 * 1000)),
        groups: groupList,
      });
      continue; // 触发节点工单不进结单分桶
    }

    if (!matchNodeAny(nodeValue, [closeValue])) continue;

    // 播报对象：指定负责人 → 补充负责人（去重并集），与 ticket-bot 分组分栏口径一致
    const people = [];
    const seen = new Set();
    for (const field of [assigneeField, supplementField]) {
      for (const p of fields[field] || []) {
        if (p && p.id && !seen.has(p.id)) {
          seen.add(p.id);
          people.push(p);
        }
      }
    }

    const deadline = fields[deadlineField];
    const deadlineTs = deadline ? dayjs(deadline) : null;
    const hasDeadline = Boolean(deadlineTs && deadlineTs.isValid());
    const daysLeft = hasDeadline ? deadlineTs.diff(now, 'day') : null;
    const display = getTicketDisplay(fields, record.record_id);
    const baseTicket = { recordId: record.record_id, title: display.title, code: display.code };

    // 分桶对齐注释口径：urgent=2 日内（含超期负数），week=2 日外 7 日内，waiting=其余。
    // 此前 daysLeft<=7 全进 urgent，week 桶恒空，3-7 日工单被错标「2日内加急」（2026-09-20 修复）
    if (people.length > 0 && daysLeft !== null && daysLeft <= 2) {
      urgent.push({
        ...baseTicket,
        handlerId: people[0].id,
        handlerName: people.map((p) => p.name || '未知').join('、'),
        daysLeft,
        deadlineFormatted: deadlineTs.format('YYYY-MM-DD'),
      });
    } else if (people.length > 0 && daysLeft !== null && daysLeft <= 7) {
      week.push({
        ...baseTicket,
        handlerId: people[0].id,
        handlerName: people.map((p) => p.name || '未知').join('、'),
        daysLeft,
        deadlineFormatted: deadlineTs.format('YYYY-MM-DD'),
      });
    } else {
      // 等回执待结单：无负责人 / 未填理想结单时间 / 超出 7 日窗口——也要曝光
      waiting.push({
        ...baseTicket,
        handlerName: people.length ? people.map((p) => p.name || '未知').join('、') : '',
        daysLeft,
        deadlineFormatted: hasDeadline ? deadlineTs.format('YYYY-MM-DD') : '',
      });
    }
  }

  urgent.sort((a, b) => a.daysLeft - b.daysLeft);
  week.sort((a, b) => a.daysLeft - b.daysLeft);
  unclaimed.sort((a, b) => b.elapsedHours - a.elapsedHours); // 等最久的排前
  unconfirmed.sort((a, b) => b.elapsedHours - a.elapsedHours); // 滞留最久的排前
  waiting.sort((a, b) => {
    if (a.daysLeft === null && b.daysLeft === null) return 0;
    if (a.daysLeft === null) return 1;
    if (b.daysLeft === null) return -1;
    return a.daysLeft - b.daysLeft;
  });

  return { urgent, week, unclaimed, unconfirmed, waiting };
}

/**
 * 从 ticket-bot 获取按「负责人所属组别」分组的未结单工单
 *
 * ticket-bot 侧负责：负责人取指定负责人→补充负责人（不取发起人）、
 * 人员组别解析（USER_GROUPS → 通讯录部门 → 面向组别兜底）、组别到群 chatId 的映射、
 * 无人接单分桶（unclaimed）的口径与按「面向组别」分组。
 *
 * @returns {Promise<Object<{urgent: Array, week: Array, unclaimed: Array, unconfirmed: Array, waiting: Array}>>} 以群 chatId 为键
 */
// ticket-bot 假死（端口存活但不响应）时快速超时走降级，不拖住正午播报；
// 10s 为冷缓存余量（分组接口会对无 USER_GROUPS 映射的负责人逐人查通讯录部门）
const GROUPED_FETCH_TIMEOUT_MS = 10 * 1000;

async function getGroupedBuckets() {
  const res = await fetch(`${config.ticketBot.url}/api/tickets/unclosed-by-group`, {
    signal: AbortSignal.timeout(GROUPED_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`ticket-bot API HTTP ${res.status}`);
  const data = await res.json();
  // 单一真相源接线（2026-11-05）：API 增量回传的 unconfirmedHours 供降级直读链路复用
  if (data && typeof data.unconfirmedHours === 'number' && data.unconfirmedHours > 0) {
    apiUnconfirmedHours = data.unconfirmedHours;
  }
  return data.result || {};
}

module.exports = {
  getUnclosedBuckets,
  getGroupedBuckets,
  // 测试钩子：unconfirmed 阈值真相源优先级（API 回传值 > ASSIGN_NUDGE_HOURS >
  // TICKET_ASSIGN_NUDGE_HOURS > 24h 默认），见上方注释
  unconfirmedMinAgeMs,
  _setApiUnconfirmedHours: (h) => { apiUnconfirmedHours = typeof h === 'number' && h > 0 ? h : null; },
};
