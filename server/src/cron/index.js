const cron = require('node-cron');
const fs = require('fs');
const path = require('path');
const projectService = require('../services/projectService');
const priorityService = require('../services/priorityService');
const { sendDDLReport, sendLeaderDDLReport, getRandomQuote } = require('../feishu/bot');
const ddlConfirmService = require('../services/ddlConfirmService');
const ticketCloseService = require('../services/ticketCloseService');
const config = require('../config');
const quietHours = require('../utils/quietHours');
const plaza = require('../services/plaza');

const broadcastHistory = [];

// 播报去重状态文件（可经 BROADCAST_STATE_FILE 外迁项目外——SFTP 降级部署 rm -rf server/*
// 会清掉项目内文件，2026-09-17 与 QUIET_BACKLOG_FILE 同款待遇）
const STATE_FILE = process.env.BROADCAST_STATE_FILE
  || path.join(__dirname, '..', '..', '.broadcast-state.json');

// 项目外的数据目录无人预建，加载时确保存在（quietHours 的 QUIET_BACKLOG_FILE 同款处理）
try { fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true }); } catch { /* 写入失败时 saveBroadcastState 自会 warn */ }

function loadBroadcastState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const data = JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
      return {
        lastBroadcastDate: data.lastBroadcastDate || null,
        // 负责人群整合卡独立当日标记（2026-10-13 拆分）：与主播报互不阻塞、互不去重
        lastLeaderBroadcastDate: data.lastLeaderBroadcastDate || null,
      };
    }
  } catch (err) {
    console.warn('[DDL播报] 读取状态文件失败:', err.message);
  }
  return { lastBroadcastDate: null, lastLeaderBroadcastDate: null };
}

function saveBroadcastState(fields) {
  try {
    const current = fs.existsSync(STATE_FILE)
      ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'))
      : {};
    fs.writeFileSync(STATE_FILE, JSON.stringify({ ...current, ...fields }));
  } catch (err) {
    console.warn('[DDL播报] 写入状态文件失败:', err.message);
  }
}

const broadcastState = loadBroadcastState();
let lastBroadcastDate = broadcastState.lastBroadcastDate;
let lastLeaderBroadcastDate = broadcastState.lastLeaderBroadcastDate;

const RETRY_CONFIG = {
  maxAttempts: 3,
  initialDelay: 30 * 1000,
  maxDelay: 5 * 60 * 1000,
};

function isFrequencyLimitError(err) {
  if (!err) return false;
  const message = err.message || '';
  // TooManyRequest：bitable 读接口限频（2026-09-18 12:00 整点多机器人齐发拉表被 429，
  // 播报第一步 getProjects 即炸且此前不识别不重试，当日播报丢失）
  return message.includes('11232') || message.includes('frequency limited') || message.includes('TooManyRequest');
}

function isTransientNetworkError(err) {
  if (!err) return false;
  const message = err.message || '';
  // 校园网会话被踢/链路抖动窗口：网关侧表现为新连接被认证页自签证书劫持、
  // API 请求整体超时（2026-09-21 12:05 DDL播报因 TimeoutError 不属限频、
  // 旧逻辑只重试限频错误，当日播报丢失）。这类瞬时网络错误与限频同待遇，
  // 走同一退避重试；已送达群跨重试去重（deliveredGroups），不会重复播报
  return /timeout|aborted|self-signed|certificate|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|disconnected|network/i.test(message);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * DDL 主播报「两天一次」间隔闸门（2026-12-29 曼波定）：距上次成功播报的日历日差
 * < intervalDays 时跳过本次定时触发。lastBroadcastDate 是 toLocaleDateString('zh-CN')
 * 的 'YYYY/M/D' 形态（与写标记同源）；无记录/格式异常不拦（首跑正常播）。按本地日历
 * 日差计算，跨月/跨年安全——这也是不用 cron 日字段「隔 2 天」步进（月末 31→1 不稳）的原因。
 * 只作用于定时触发；人工 /test-ddl 与 /api/bot/test-broadcast 不受此闸门限制。
 */
function shouldSkipByBroadcastInterval(lastDateStr, intervalDays, now = new Date()) {
  if (!lastDateStr) return false;
  const interval = Number(intervalDays);
  if (!Number.isFinite(interval) || interval <= 1) return false;
  const m = String(lastDateStr).match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
  if (!m) return false;
  const last = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((today.getTime() - last.getTime()) / 86400000) < interval;
}

function countQualified(nodes) {
  let count = 0;
  nodes.forEach(node => {
    if (node.isQualified) count++;
    if (node.children) count += countQualified(node.children);
  });
  return count;
}

async function runDDLBroadcast() {
  const today = new Date().toLocaleDateString('zh-CN');
  if (lastBroadcastDate === today) {
    console.log('[DDL播报] 今日已播报过，跳过重复触发');
    return null;
  }

  console.log('[DDL播报] 开始执行每日DDL播报...');

      let attempt = 0;
      let lastError = null;
      // 已成功发送的群（跨重试持久）：重试只补发失败的群，避免已发过的群收到重复卡片
      const deliveredGroups = new Set();

  while (attempt < RETRY_CONFIG.maxAttempts) {
    attempt++;
    try {
      // 一次性拉取所有项目，避免重复请求
      const allProjects = await projectService.getProjects();

      const quote = await getRandomQuote();
      if (quote) {
        console.log(`[DDL播报] 今日语录: "${quote.words}" by ${quote.person || '佚名'}`);
      }

      // 未结单工单：优先按「负责人所属组别」分组（ticket-bot 计算，各组只看到自己的工单，
      // 播报对象为指定负责人/补充负责人）；分组数据失败时降级为全群共用同一份（不分组），
      // 仍失败则本次不含工单分栏，均不影响 DDL 播报本身
      let ticketBuckets = { urgent: [], week: [], unclaimed: [], unconfirmed: [], waiting: [] };
      let groupedTickets = null;
      try {
        groupedTickets = await ticketCloseService.getGroupedBuckets();
        const total = Object.values(groupedTickets).reduce((n, b) => n + b.urgent.length + b.week.length + (b.unclaimed || []).length + (b.unconfirmed || []).length, 0);
        console.log(`[DDL播报] 未结单工单(按组分桶): 群数=${Object.keys(groupedTickets).length} 工单数=${total}`);
      } catch (err) {
        console.warn(`[DDL播报] 按组工单读取失败，降级为全群同一份: ${err.message}`);
        try {
          ticketBuckets = await ticketCloseService.getUnclosedBuckets();
          console.log(`[DDL播报] 未结单工单: 2日内加急:${ticketBuckets.urgent.length} 7日内:${ticketBuckets.week.length} 无人接单:${(ticketBuckets.unclaimed || []).length} 已指派待确认:${(ticketBuckets.unconfirmed || []).length}`);
        } catch (err2) {
          console.warn(`[DDL播报] 未结单工单读取失败（本次播报不含工单分栏）: ${err2.message}`);
        }
      }

      // 逐群播报：每个群只播报对应人员字段有人的项目
      // 同一 webhook / 同一群聊ID 只发送一次，避免同一群被重复播报；
      // 重试时跳过已成功发送的群
      const broadcastTargets = config.broadcastGroups.filter(g => g.webhookUrl);
      const seenWebhooks = new Set();
      const seenChatIds = new Set();
      const groupStats = [];
      let result1 = null;
      let ownerData = null;

      for (const group of broadcastTargets) {
        if (deliveredGroups.has(group.webhookUrl)) {
          console.log(`[DDL播报] ${group.label} 此前尝试已发送成功，重试时跳过`);
          continue;
        }
        if (seenWebhooks.has(group.webhookUrl)) {
          console.warn(`[DDL播报] ${group.label} 的 webhook 与其他群重复，跳过以避免重复播报`);
          continue;
        }
        if (group.chatId && seenChatIds.has(group.chatId)) {
          console.warn(`[DDL播报] ${group.label} 的群聊ID与其他群重复，跳过以避免同一群收到多张播报卡`);
          continue;
        }
        seenWebhooks.add(group.webhookUrl);
        if (group.chatId) seenChatIds.add(group.chatId);

        const groupData = await projectService.getDDLForBroadcastWithHierarchy(group.mentionField, allProjects, {
          // 硬件/电控拆群（2026-12-17）：dkyj/hw 共享字段，按成员部门过滤归属与 @
          memberGroups: group.memberGroups || null,
          fallbackFields: group.fallbackFields || null,
        });
        const sendResult = await sendDDLReport(groupData.overdue, groupData.urgent, groupData.week, quote, {
          webhookUrl: group.webhookUrl,
          mentionField: group.mentionField,
          pausedProjects: groupData.paused,
          // 按组分桶的未结单工单：各组只看负责人属于本群的工单；分组数据不可用时降级为共用
          ticketBuckets: (groupedTickets && groupedTickets[group.chatId]) || ticketBuckets,
        });
        deliveredGroups.add(group.webhookUrl);

        if (group.mentionField === 'owner') {
          result1 = sendResult;
          ownerData = groupData;
        }

        const overdueCount = countQualified(groupData.overdue);
        const urgentCount = countQualified(groupData.urgent);
        const weekCount = countQualified(groupData.week);
        groupStats.push({ label: group.label, overdue: overdueCount, urgent: urgentCount, week: weekCount });
        console.log(`[DDL播报] ${group.label} - 逾期:${overdueCount} 紧急:${urgentCount} 本周:${weekCount}`);
      }

      if (broadcastTargets.length === 0) {
        console.warn('[DDL播报] 未配置任何播报群 webhook，跳过群播报');
      }

      // 负责人群整合卡已拆为独立 10:00 定时任务（2026-10-13 曼波需求：逾期汇总提前到 10 点），
      // 不再随主播报发送——见下方 runLeaderBroadcast

      // 今日标记：至少一群送达后才落盘。不能提前标记——提前落盘后当天发送全败
      // 也不会再重试，播报会静默丢失。全部失败时当天可手动 /test-broadcast 重跑；
      // 部分成功的补发用各群 /test-ddl（它不受本标记限制）
      if (deliveredGroups.size > 0) {
        lastBroadcastDate = today;
        saveBroadcastState({ lastBroadcastDate: today });
        plaza.append({
          event: 'DDL 播报',
          title: `DDL 播报送达 ${deliveredGroups.size} 群：逾期 ${groupStats[0]?.overdue ?? 0} · 紧急 ${groupStats[0]?.urgent ?? 0} · 本周 ${groupStats[0]?.week ?? 0}`,
          count: groupStats[0]?.overdue ?? 0,
        });
      }

      broadcastHistory.unshift({
        time: new Date().toISOString(),
        type: 'ddl_broadcast',
        groups: groupStats,
        success: true,
        attempts: attempt,
      });

      if (broadcastHistory.length > 50) {
        broadcastHistory.length = 50;
      }

      console.log(`[DDL播报] 播报完成，共 ${groupStats.length} 个群 (尝试: ${attempt})`);

      // 逾期确认：基于 owner 字段过滤的数据，递归收集所有逾期项目
      if (!ownerData) {
        ownerData = await projectService.getDDLForBroadcastWithHierarchy('owner', allProjects);
      }
      const overdueConfirmTargets = [];
      function collectOverdue(nodes) {
        nodes.forEach(node => {
          if (node.isQualified && node.ddlCategory === 'overdue') {
            overdueConfirmTargets.push(node);
          }
          if (node.children) collectOverdue(node.children);
        });
      }
      collectOverdue(ownerData.overdue);
      if (overdueConfirmTargets.length > 0) {
        console.log(`[DDL播报] 发现 ${overdueConfirmTargets.length} 个逾期项目，向 owner 发送确认请求`);
        const confirmResults = [];
        for (const project of overdueConfirmTargets) {
          try {
            const r = await ddlConfirmService.sendOverdueConfirmation(project);
            confirmResults.push({ name: project.name, ...r });
          } catch (err) {
            console.error(`[DDL播报] 向 owner 发送确认失败 (${project.name}):`, err.message);
            confirmResults.push({ name: project.name, sent: false, reason: err.message });
          }
        }
        console.log('[DDL播报] 逾期确认发送结果:', JSON.stringify(confirmResults));
      }

      return result1 || { groups: groupStats };
    } catch (err) {
      lastError = err;
      if (isFrequencyLimitError(err)) {
        const delay = Math.min(RETRY_CONFIG.initialDelay * Math.pow(2, attempt - 1), RETRY_CONFIG.maxDelay);
        console.warn(`[DDL播报] 第 ${attempt} 次尝试失败，频率限制，将在 ${delay / 1000} 秒后重试...`);
        await sleep(delay);
      } else if (isTransientNetworkError(err) && attempt < RETRY_CONFIG.maxAttempts) {
        const delay = Math.min(RETRY_CONFIG.initialDelay * Math.pow(2, attempt - 1), RETRY_CONFIG.maxDelay);
        console.warn(`[DDL播报] 第 ${attempt} 次尝试失败，网络瞬时错误，将在 ${delay / 1000} 秒后重试...`);
        await sleep(delay);
      } else {
        console.error('[DDL播报] 播报失败:', err);
        break;
      }
    }
  }

  broadcastHistory.unshift({
    time: new Date().toISOString(),
    type: 'ddl_broadcast',
    error: lastError?.message || 'Unknown error',
    success: false,
    attempts: attempt,
  });
  throw lastError;
}

// 负责人群整合播报（2026-09-22 上线；2026-10-13 拆为独立 10:00 定时）：把「逾期 + 临期
// （alertDays 内）」跨播报群汇总（filter='all' 全量口径，即各群播报内容并集）播给负责人群，
// 卡头 @ 指定负责人。两栏全空时跳过——负责人群只收升级事项，不重复每日空报告。
// 独立当日标记 lastLeaderBroadcastDate：与 12:05 主播报互不阻塞、互不去重；
// 重试同主播报口径（限频 + 瞬时网络错误指数退避，最多 3 次）
async function runLeaderBroadcast() {
  const today = new Date().toLocaleDateString('zh-CN');
  if (lastLeaderBroadcastDate === today) {
    console.log('[负责人整合] 今日已发送过，跳过重复触发');
    return null;
  }

  const leader = config.ddl.leaderGroup;
  if (!leader || !(leader.webhookUrl || leader.chatId)) {
    console.log('[负责人整合] 未配置负责人群 webhook/chat_id，功能关闭');
    return null;
  }

  console.log('[负责人整合] 开始执行负责人群整合播报...');

  let attempt = 0;
  let lastError = null;
  let leaderDelivered = false;
  let stats = { overdue: 0, urgent: 0 };

  while (attempt < RETRY_CONFIG.maxAttempts) {
    attempt++;
    try {
      if (!leaderDelivered) {
        const allProjects = await projectService.getProjects();
        const leaderData = await projectService.getDDLForBroadcastWithHierarchy('all', allProjects);
        stats = {
          overdue: countQualified(leaderData.overdue),
          urgent: countQualified(leaderData.urgent),
        };

        if (stats.overdue === 0 && stats.urgent === 0) {
          console.log(`[负责人整合] ${leader.label}：无逾期/临期项目，跳过发送`);
        } else {
          await sendLeaderDDLReport(leaderData.overdue, leaderData.urgent, leader);
          leaderDelivered = true;
          console.log(`[负责人整合] ${leader.label} 整合播报完成 - 逾期:${stats.overdue} 临期:${stats.urgent}`);
        }
      }

      // 当日标记：发送成功或确认全空都算完成（防 cron 重复触发双发）；
      // 全部重试失败不落盘，次日 10:00 重跑或手动 POST /api/bot/test-leader-broadcast
      lastLeaderBroadcastDate = today;
      saveBroadcastState({ lastLeaderBroadcastDate: today });

      broadcastHistory.unshift({
        time: new Date().toISOString(),
        type: 'ddl_leader_broadcast',
        groups: [{ label: leader.label, overdue: stats.overdue, urgent: stats.urgent, week: 0, sent: leaderDelivered }],
        success: true,
        attempts: attempt,
      });
      if (broadcastHistory.length > 50) broadcastHistory.length = 50;

      return { sent: leaderDelivered, ...stats };
    } catch (err) {
      lastError = err;
      if (isFrequencyLimitError(err)) {
        const delay = Math.min(RETRY_CONFIG.initialDelay * Math.pow(2, attempt - 1), RETRY_CONFIG.maxDelay);
        console.warn(`[负责人整合] 第 ${attempt} 次尝试失败，频率限制，将在 ${delay / 1000} 秒后重试...`);
        await sleep(delay);
      } else if (isTransientNetworkError(err) && attempt < RETRY_CONFIG.maxAttempts) {
        const delay = Math.min(RETRY_CONFIG.initialDelay * Math.pow(2, attempt - 1), RETRY_CONFIG.maxDelay);
        console.warn(`[负责人整合] 第 ${attempt} 次尝试失败，网络瞬时错误，将在 ${delay / 1000} 秒后重试...`);
        await sleep(delay);
      } else {
        console.error('[负责人整合] 播报失败:', err);
        break;
      }
    }
  }

  broadcastHistory.unshift({
    time: new Date().toISOString(),
    type: 'ddl_leader_broadcast',
    error: lastError?.message || 'Unknown error',
    success: false,
    attempts: attempt,
  });
  throw lastError;
}

let ddlTask = null;
let leaderTask = null;
let priorityTask = null;

// 优先级每日重算（2026-12-03 看板设计迭代）：项目表 priority 单选由算法自动维护，
// 播报卡不再展示优先级。重算是纯写表动作（无消息），不过晚间静默闸门；
// 09:40 跑在 10:00 负责人卡之前，保证当天播报排序/负载权重用的是新档位。
async function runPriorityRefresh({ force = false } = {}) {
  const projects = await projectService.getProjectsWithEffMembers();
  return priorityService.applyAutoPriorities({ projects, force });
}

function startCronJobs() {
  if (ddlTask) {
    console.log('[定时任务] 定时任务已存在，先停止旧任务');
    ddlTask.stop();
  }
  if (leaderTask) {
    leaderTask.stop();
  }
  if (priorityTask) {
    priorityTask.stop();
  }

  if (config.priority.enabled) {
    priorityTask = cron.schedule(config.priority.schedule, () => {
      console.log('[定时任务] 触发优先级自动重算');
      runPriorityRefresh().catch(err => {
        console.error('[定时任务] 优先级重算失败:', err.message);
      });
    }, {
      timezone: 'Asia/Shanghai',
    });
    // 启动补跑：进程在 09:40 之后重启时，当天也别漏（状态文件当日标记兜底防重）
    runPriorityRefresh().catch(err => {
      console.error('[优先级] 启动补跑失败:', err.message);
    });
  }

  ddlTask = cron.schedule(config.cron.schedule, () => {
    console.log('[定时任务] 触发DDL播报');
    // 两天一次间隔闸门（2026-12-29 曼波定）：距上次成功播报不足 N 天则跳过本次定时触发
    if (shouldSkipByBroadcastInterval(lastBroadcastDate, config.cron.intervalDays)) {
      console.log(`[DDL播报] 距上次播报（${lastBroadcastDate}）不足 ${config.cron.intervalDays} 天，本次跳过（两天一次间隔）`);
      return;
    }
    // 晚间静默：触发落在播报静默窗口（默认 02:00–09:00）内时登记积压，
    // 窗口结束整点重跑整个播报任务（含逾期确认私聊，以补发时刻数据重查）
    quietHours.gateTask('ddl_broadcast', quietHours.shanghaiStamp(), runDDLBroadcast, 'DDL播报').catch(err => {
      console.error('[定时任务] DDL播报失败:', err.message);
    });
  }, {
    timezone: 'Asia/Shanghai',
  });

  // 负责人群整合卡独立调度（2026-10-13）：默认 10:00，先于 12:05 各群常规卡送达；
  // 同样过晚间静默闸门（窗口内积压、09:00 冲刷时以最新数据重查——夜里收尾的项目不再上报）
  leaderTask = cron.schedule(config.cron.leaderSchedule, () => {
    console.log('[定时任务] 触发负责人群整合播报');
    quietHours.gateTask('ddl_leader_broadcast', quietHours.shanghaiStamp(), runLeaderBroadcast, '负责人整合播报').catch(err => {
      console.error('[定时任务] 负责人整合播报失败:', err.message);
    });
  }, {
    timezone: 'Asia/Shanghai',
  });

  console.log(`[定时任务] DDL播报已启动，调度规则: ${config.cron.schedule} (Asia/Shanghai)，间隔 ${config.cron.intervalDays} 天一次`);
  console.log(`[定时任务] 负责人整合播报已启动，调度规则: ${config.cron.leaderSchedule} (Asia/Shanghai)`);
  if (config.priority.enabled) {
    console.log(`[定时任务] 优先级自动重算已启动，调度规则: ${config.priority.schedule} (Asia/Shanghai)`);
  }
  console.log(`[定时任务] 当前时间: ${new Date().toLocaleString('zh-CN')}`);
  console.log(`[定时任务] 下次播报时间（已计入间隔闸门）: 主播报 ${nextBroadcastMoment(lastBroadcastDate, config.cron.intervalDays, config.cron.schedule).toLocaleString('zh-CN')} / 负责人整合 ${getNextExecutionTime(config.cron.leaderSchedule)}`);

  // 晚间静默：注册积压任务的冲刷执行器，并按启动时点调度积压补跑（有积压才调度）
  quietHours.registerTask('ddl_broadcast', runDDLBroadcast);
  quietHours.registerTask('ddl_leader_broadcast', runLeaderBroadcast);
  quietHours.initQuietHoursFlush();

  return { ddlTask, leaderTask, priorityTask };
}

function getNextExecutionTime(schedule) {
  try {
    const [second, minute, hour, day, month, weekday] = schedule.split(' ');
    const now = new Date();
    const next = new Date(now);
    
    next.setSeconds(parseInt(second) || 0);
    next.setMinutes(parseInt(minute) || 0);
    next.setHours(parseInt(hour) || 0);
    
    if (next <= now) {
      next.setDate(next.getDate() + 1);
    }
    
    return next.toLocaleString('zh-CN');
  } catch (e) {
    return '未知';
  }
}

/**
 * 下一次真正会播报的 DDL 时刻（2026-12-29 v150）：在「每日 schedule 时点」基础上叠加
 * 「两天一次」间隔闸门——候选触发时点若会被 shouldSkipByBroadcastInterval 跳过，则逐日
 * 顺延到第一个会放行的时点（上限 31 天防御）。cron-status 的 nextExecution 与启动日志共用，
 * 避免「下次执行 12/30」这种会被跳过、误导排障的显示。
 */
function nextBroadcastMoment(lastDateStr, intervalDays, schedule, now = new Date()) {
  const [second, minute, hour] = String(schedule).split(' ');
  const next = new Date(now);
  next.setHours(parseInt(hour, 10) || 0, parseInt(minute, 10) || 0, parseInt(second, 10) || 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  let guard = 0;
  while (shouldSkipByBroadcastInterval(lastDateStr, intervalDays, next) && guard < 31) {
    next.setDate(next.getDate() + 1);
    guard++;
  }
  return next;
}

function getCronStatus() {
  return {
    running: !!ddlTask,
    schedule: config.cron.schedule,
    intervalDays: config.cron.intervalDays,
    lastBroadcastDate,
    nextExecution: nextBroadcastMoment(lastBroadcastDate, config.cron.intervalDays, config.cron.schedule).toLocaleString('zh-CN'),
    leader: {
      running: !!leaderTask,
      schedule: config.cron.leaderSchedule,
      nextExecution: getNextExecutionTime(config.cron.leaderSchedule),
    },
    priority: {
      enabled: config.priority.enabled,
      running: !!priorityTask,
      schedule: config.priority.schedule,
      nextExecution: getNextExecutionTime(config.priority.schedule),
    },
    quietHours: quietHours.getStatus(),
  };
}

function getBroadcastHistory() {
  return broadcastHistory;
}

module.exports = {
  startCronJobs,
  runDDLBroadcast,
  runLeaderBroadcast,
  runPriorityRefresh,
  getBroadcastHistory,
  getCronStatus,
  isFrequencyLimitError,
  isTransientNetworkError,
  shouldSkipByBroadcastInterval,
  nextBroadcastMoment,
};
