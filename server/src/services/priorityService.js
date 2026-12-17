const fs = require('fs');
const path = require('path');
const dayjs = require('dayjs');
const config = require('../config');
const bitable = require('../feishu/bitable');

// ============================================================
// 项目优先级自动评估（2026-12-03 看板设计迭代，曼波需求）
//
// 项目表 priority 单选（high/medium/low）从「人工随手填」改为「算法每日重算」，
// 播报卡片不再念优先级（版面交给时效/截止信息），优先级只留在项目表与运维台，
// 用于排序与团队负载权重。
//
// 评分 = 时效压力 T（0~65）+ 本人挤压度 P（0~30）+ 卡点 K（0~9）+ 进度压力 A（0~10），
// 封顶 100。
//   T：逾期天数/剩余天数分档——逾期越久越高，2 天内到期次之，两周外基本为低。
//   P：取项目全部有效成员（effMembers 五字段并集，含父负责人归并）中压力最大者——
//      「一个名字名下同时有多件迫近逾期」时，每件都抬高（用户举例口径），
//      同时进行项目总数再做小幅加权。
//   K：待认领（waiting）+6；父项目名下有未收尾子项目 +1/个（封顶 3）。
//   A（2026-12-17 立项时间入算，曼波需求「创建时间=立项时间」）：进度压力/老化——
//      有 DDL 按时间消耗比 p=已耗÷(立项→DDL 全窗) 给分（p≤0.5→0 / ≤0.8→2 / >0.8→5，
//      与 workloadService.timePressureW 同款口径）；无 DDL 按立项年龄给分
//      （≥agingMid 3 分 / ≥agingLong 7 分 / ≥agingMax 10 分）——抓「立项很久却躺低档」。
//      PRIORITY_AGING_ENABLED=0 可整体关闭（恢复 2026-12-03 口径）。
//
// 升降档带滞回（升档 70/36，保档 60/30）防每日重算抖动；
// 逾期 ≥3 天兜底至少 medium。
//
// 人工覆盖：状态文件记录本算法上次写入值，读到当前值与之一致才继续自动维护；
// 一旦被人手改（不一致）→ 该条锁定 PRIORITY_MANUAL_HOLD_DAYS 天（默认 7），
// 期间算法不碰；锁定期内的再次手改不单独检测（期间状态原样透传），期满以
// 「期满时刻的当前表值」为新基准重新接管。写表分片中途失败时按已写入片数落
// 意图基准（见 applyAutoPriorities），半成品不会被误判为手改。
// 首轮接管只升不降：上线当天不把人工判断整体冲掉，第二天起完整生效。
//
// 失败降级：写表失败不标记当日完成（下次重算/重启补跑），日志 warn 不阻塞播报。
// ============================================================

const DAY_MS = 24 * 60 * 60 * 1000;
const MEMBER_FIELDS = ['owner', 'contributers', 'dkyjcontributers', 'hwcontributers', 'sjcontributers', 'xycontributers'];
const LEVEL_RANK = { low: 0, medium: 1, high: 2 };

// 升档 / 保档阈值（滞回区间）
const SCORE_HIGH_RAISE = 70;
const SCORE_HIGH_HOLD = 60;
const SCORE_MEDIUM_RAISE = 36;
const SCORE_MEDIUM_HOLD = 30;
// 状态文件默认放项目根（部署只清 server/，状态不随发布丢失）；
// 生产可用 PRIORITY_STATE_FILE 外迁到 hub-data
const STATE_FILE = config.priority.stateFile
  || path.join(__dirname, '..', '..', '..', '.priority-state.json');

function isActive(project) {
  return project.status === 'in_progress' || project.status === 'waiting' || project.status === 'pending';
}

function ownMembers(project, field) {
  if (field === 'owner') {
    if (project.ownerMembers && project.ownerMembers.length > 0) return project.ownerMembers;
    return project.ownerId ? [{ id: project.ownerId, name: project.ownerName || '' }] : [];
  }
  if (field === 'contributers') return project.contributers || [];
  if (field === 'dkyjcontributers') return project.dkyjContributers || [];
  if (field === 'hwcontributers') return project.hwContributers || [];
  if (field === 'sjcontributers') return project.sjContributers || [];
  if (field === 'xycontributers') return project.xyContributers || [];
  return [];
}

// 有效成员 = effMembers（projectService.buildEffMembers 归并过父负责人）优先，否则用自身字段
function effectiveMembers(project) {
  const eff = project.effMembers;
  const seen = new Set();
  const out = [];
  for (const field of MEMBER_FIELDS) {
    const list = (eff && eff[field]) || ownMembers(project, field);
    for (const m of list) {
      if (!m || !m.id || seen.has(m.id)) continue;
      seen.add(m.id);
      out.push(m);
    }
  }
  return out;
}

/**
 * 时效压力 T（0~65）。daysLeft 为自然日差（逾期为负）。
 * 逾期：50 + min(逾期天数,10)×1.5（50→65）
 * 当天 38 / 1 天 34 / 2 天 30 / 3~7 天 24→12 / 8~14 天 10 / 更远 4
 * 无 DDL：10（无明确时限，保留一点底噪）
 */
function timeScore(daysLeft, ddlValid) {
  if (!ddlValid) return 10;
  if (daysLeft < 0) return Math.min(50 + Math.min(-daysLeft, 10) * 1.5, 65);
  if (daysLeft === 0) return 38;
  if (daysLeft === 1) return 34;
  if (daysLeft === 2) return 30;
  if (daysLeft <= 7) return 24 - (daysLeft - 3) * 3;
  if (daysLeft <= 14) return 10;
  return 4;
}

/**
 * 本人挤压度 P（0~30）：hot=名下 3 天内到期/已逾期件数，active=名下进行中件数。
 * 每件迫近逾期 ×5（封顶 5 件=25），进行中总数 ×1（封顶 8=8），合计封顶 30。
 * 本项目自己也计入——单件迫近项目至少有 6 分底。
 */
function pressureScore(hot, active) {
  return Math.min(Math.min(hot, 5) * 5 + Math.min(active, 8) * 1, 30);
}

function blockScore(project, unfinishedChildren) {
  let k = 0;
  if (project.status === 'waiting') k += 6;
  k += Math.min(unfinishedChildren, 3);
  return Math.min(k, 9);
}

/**
 * 进度压力 A（0~10，2026-12-17 立项时间入算）：立项时间=表 createdAt。
 * 有 DDL 且未逾期：p = (now-created)/(ddl-created)，已耗过半 0 分、超八成 2 分、
 *   逼近 5 分（时间窗快烧完但 DDL 还没进 T 的高分区——比如 DDL 还剩 9~14 天的远窗项目）。
 *   已逾期不叠 A——逾期惩罚由 T 独占（T 已 50~65 封顶，再叠 A 属双重计压）。
 * 无 DDL：按立项年龄 3/7/10 分递进（长期挂着没 DDL 的项目不该永远躺低档）。
 * createdAt 缺失（历史脏数据）→ 0 分，不加戏。
 */
function agingScore(createdMs, ddlMs, nowMs) {
  const cfg = config.priority;
  if (!cfg.agingEnabled) return 0;
  const created = Number(createdMs) || 0;
  if (!created) return 0;
  const ageDays = (nowMs - created) / DAY_MS;
  if (ddlMs) {
    if (nowMs >= ddlMs) return 0; // 已逾期：T 独占惩罚
    const total = ddlMs - created;
    if (total <= 0) return 0; // DDL 早于立项（脏数据）不加分
    const p = (nowMs - created) / total;
    if (p > 0.8) return 5;
    if (p > 0.5) return 2;
    return 0;
  }
  if (ageDays >= cfg.agingMaxDays) return 10;
  if (ageDays >= cfg.agingLongDays) return 7;
  if (ageDays >= cfg.agingMidDays) return 3;
  return 0;
}

/**
 * 滞回定档：当前档位决定升/保档阈值，避免分数在阈值附近每日翻面。
 */
function decideLevel(score, currentLevel) {
  if (currentLevel === 'high') {
    if (score >= SCORE_HIGH_HOLD) return 'high';
    if (score >= SCORE_MEDIUM_RAISE) return 'medium';
    return 'low';
  }
  if (currentLevel === 'medium') {
    if (score >= SCORE_HIGH_RAISE) return 'high';
    if (score >= SCORE_MEDIUM_HOLD) return 'medium';
    return 'low';
  }
  if (score >= SCORE_HIGH_RAISE) return 'high';
  if (score >= SCORE_MEDIUM_RAISE) return 'medium';
  return 'low';
}

/**
 * 纯计算核心（不 IO，桩测试直测）：全量项目 → 每条项目的优先级评分与目标档位。
 *
 * @param {Array} projects getProjects() 全量（建议先过 buildEffMembers，含父负责人归并）
 * @param {number} nowMs 计算基准时刻
 * @returns {Map<string, {score, level, timeScore, pressureScore, blockScore, daysLeft, overdueDays}>}
 */
function computePriorityScores(projects, nowMs = Date.now()) {
  const now = dayjs(nowMs);
  const hotDays = config.priority.hotDays;
  const active = (projects || []).filter(isActive);

  const daysLeftById = new Map();
  const unfinishedChildren = new Map(); // parentId → 未收尾子项目数（递归，封顶统计到 3 即可）
  for (const p of active) {
    const valid = p.ddl && dayjs(p.ddl).isValid();
    daysLeftById.set(p.id, valid ? dayjs(p.ddl).diff(now, 'day') : null);
  }
  for (const p of active) {
    if (!p.parentId) continue;
    unfinishedChildren.set(p.parentId, (unfinishedChildren.get(p.parentId) || 0) + 1);
  }

  // 一人名下：active 件数 / hot 件数（3 天内到期或已逾期），供 P 取值
  const personStats = new Map(); // openId → { active, hot }
  const membersById = new Map();
  for (const p of active) {
    const members = effectiveMembers(p);
    membersById.set(p.id, members);
    const daysLeft = daysLeftById.get(p.id);
    const isHot = daysLeft !== null && daysLeft <= hotDays;
    for (const m of members) {
      const stat = personStats.get(m.id) || { active: 0, hot: 0 };
      stat.active += 1;
      if (isHot) stat.hot += 1;
      personStats.set(m.id, stat);
    }
  }

  const out = new Map();
  for (const p of active) {
    const daysLeft = daysLeftById.get(p.id);
    const t = timeScore(daysLeft, daysLeft !== null);
    const members = membersById.get(p.id) || [];
    let pScore = 0;
    for (const m of members) {
      const stat = personStats.get(m.id);
      if (!stat) continue;
      pScore = Math.max(pScore, pressureScore(stat.hot, stat.active));
    }
    const k = blockScore(p, unfinishedChildren.get(p.id) || 0);
    const ddlMs = p.ddl && dayjs(p.ddl).isValid() ? dayjs(p.ddl).valueOf() : null;
    const a = agingScore(p.createdAt, ddlMs, nowMs);
    const score = Math.min(100, Math.round(t + pScore + k + a));

    let level = decideLevel(score, p.priority);
    // 逾期 ≥3 天兜底至少 medium（长期挂着的项目不该以低优先静默）
    if (daysLeft !== null && daysLeft <= -3 && LEVEL_RANK[level] < LEVEL_RANK.medium) {
      level = 'medium';
    }
    // 无 DDL 且立项已久兜底至少 medium（2026-12-17 立项时间入算：远期无时限项目
    // T 恒为 10 分躺低档，A 分量给分 + 状态兜底双保险）
    const createdMs = Number(p.createdAt) || 0;
    if (ddlMs === null && createdMs
      && (nowMs - createdMs) / DAY_MS >= config.priority.agedNoDdlFloorDays
      && LEVEL_RANK[level] < LEVEL_RANK.medium) {
      level = 'medium';
    }

    out.set(p.id, {
      score,
      level,
      timeScore: t,
      pressureScore: pScore,
      blockScore: k,
      agingScore: a,
      daysLeft,
      overdueDays: daysLeft !== null && daysLeft < 0 ? -daysLeft : 0,
    });
  }
  return out;
}

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const data = JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
      return {
        lastRunDate: data.lastRunDate || null,
        projects: data.projects && typeof data.projects === 'object' ? data.projects : {},
      };
    }
  } catch (err) {
    console.warn('[优先级] 读取状态文件失败（按首次接管处理）:', err.message);
  }
  return { lastRunDate: null, projects: {} };
}

function saveState(state) {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify({ version: 1, ...state }, null, 2));
  } catch (err) {
    console.warn('[优先级] 写入状态文件失败:', err.message);
  }
}

/**
 * 纯规划（不 IO）：给定项目全量与状态 → 需要写表的变更 + 新状态。
 * 桩测试直接覆盖这里，手工覆盖/首轮接管/滞回都能离线断言。
 */
function planPriorityUpdates(projects, state, nowMs = Date.now(), options = {}) {
  const manualHoldDays = options.manualHoldDays !== undefined
    ? options.manualHoldDays
    : config.priority.manualHoldDays;
  const today = dayjs(nowMs).format('YYYY-MM-DD');
  const scores = computePriorityScores(projects, nowMs);
  const prevProjects = (state && state.projects) || {};
  const nextProjects = {};
  const updates = [];
  let manualHeld = 0;
  let adopted = 0;

  for (const p of (projects || []).filter(isActive)) {
    let prev = prevProjects[p.id];
    const computed = scores.get(p.id);
    if (!computed) continue;

    // 人工锁定期内：原样保留状态，不评估不写表
    if (prev && prev.manualHoldUntil && nowMs < prev.manualHoldUntil) {
      nextProjects[p.id] = prev;
      manualHeld += 1;
      continue;
    }

    // 锁定期满：人工改后的当前值重定为新基准（否则旧的 autoLevel 会立刻再判「被手改」无限续锁）
    if (prev && prev.manualHoldUntil) {
      prev = { ...prev, autoLevel: p.priority, manualLevel: undefined, manualHoldUntil: undefined };
    }

    // 当前值 ≠ 上次自动写入值 → 有人手改，锁定一段时间让位
    if (prev && prev.autoLevel && p.priority !== prev.autoLevel) {
      nextProjects[p.id] = {
        ...prev,
        manualLevel: p.priority,
        manualHoldUntil: nowMs + manualHoldDays * DAY_MS,
      };
      manualHeld += 1;
      continue;
    }

    let target = computed.level;
    if (!prev) {
      // 首轮接管：只升不降，避免上线当天把人工填写的档位整体冲掉
      if (LEVEL_RANK[target] <= LEVEL_RANK[p.priority]) {
        nextProjects[p.id] = {
          autoLevel: p.priority,
          autoScore: computed.score,
          autoAt: nowMs,
          adopted: true,
        };
        adopted += 1;
        continue;
      }
    }

    if (target !== p.priority) {
      updates.push({ id: p.id, name: p.name, from: p.priority, to: target, score: computed.score });
    }
    nextProjects[p.id] = { autoLevel: target, autoScore: computed.score, autoAt: nowMs };
  }

  return {
    updates,
    state: { lastRunDate: today, projects: nextProjects },
    summary: {
      scanned: Object.keys(nextProjects).length,
      updated: updates.length,
      manualHeld,
      adopted,
    },
  };
}

// 写表（100 条/片）。分片中途失败时 err.writtenCount = 已成功写入的条数（供意图基准按
// 片粒度截断——没写到的条目不能记成「算法已写」，否则下次会被误判手改锁 7 天）
async function writePriorityUpdates(updates) {
  const records = updates.map((u) => ({ record_id: u.id, fields: { priority: u.to } }));
  try {
    return await bitable.batchUpdateRecords(config.bitable.projectTableId, records);
  } catch (err) {
    const written = err && typeof err.writtenCount === 'number' ? err.writtenCount : 0;
    throw Object.assign(new Error(err.message || '写表失败'), { writtenCount: written, cause: err });
  }
}

/**
 * 执行一次优先级重算（IO 包装）。
 * @param {Object} opts
 * @param {Array}  opts.projects 全量项目（调用方已 getProjects + buildEffMembers；为空则跳过）
 * @param {boolean} opts.force  忽略当日已重算标记
 * @param {boolean} opts.dryRun 只算不写
 */
async function applyAutoPriorities({ projects, force = false, dryRun = false, nowMs = Date.now() } = {}) {
  if (!config.priority.enabled) {
    return { enabled: false, skipped: true, reason: 'PRIORITY_AUTO_ENABLED=0' };
  }
  if (!Array.isArray(projects) || projects.length === 0) {
    return { enabled: true, skipped: true, reason: '无项目数据' };
  }

  const state = loadState();
  const today = dayjs(nowMs).format('YYYY-MM-DD');
  if (!force && state.lastRunDate === today) {
    return { enabled: true, skipped: true, reason: '今日已重算', lastRunDate: state.lastRunDate };
  }

  const plan = planPriorityUpdates(projects, state, nowMs);
  if (dryRun) {
    return { enabled: true, dryRun: true, updates: plan.updates, summary: plan.summary };
  }

  if (plan.updates.length > 0) {
    try {
      await writePriorityUpdates(plan.updates);
    } catch (err) {
      // 写表失败（含分片中途失败）：按 writtenCount 做「片粒度意图基准」——只有确认写进
      // 飞书的条目按目标值记入状态（视为算法已写）；没写到的条目保持上次基准不动，
      // 下次重算照常评估。不做这步的话，失败批次会被下次误判为人工手改锁 7 天
      //（P1-1，2026-12-03 审查实锤：150 条更新片 2 失败 → 前 100 条半成品被锁）。
      // 当日标记不落（今天没写完整，明天接着调）。
      const written = typeof err.writtenCount === 'number' ? err.writtenCount : 0;
      const writtenIds = new Set(plan.updates.slice(0, written).map((u) => u.id));
      const partialProjects = {};
      for (const [id, entry] of Object.entries(plan.state.projects)) {
        partialProjects[id] = writtenIds.has(id)
          ? entry
          : (state.projects && state.projects[id]) || entry;
      }
      saveState({ ...plan.state, lastRunDate: null, projects: partialProjects });
      console.warn(`[优先级] 写表失败（${plan.updates.length} 条计划，${written} 条已写入并记基准，其余下次重试）:`, err.message);
      return { enabled: true, success: false, error: err.message, writtenCount: written, updates: plan.updates, summary: plan.summary };
    }
  }

  saveState(plan.state);
  console.log(`[优先级] 重算完成：扫描 ${plan.summary.scanned} · 更新 ${plan.summary.updated} 条`
    + ` · 人工锁定 ${plan.summary.manualHeld} · 首轮沿用 ${plan.summary.adopted}`);
  return { enabled: true, success: true, updates: plan.updates, summary: plan.summary, lastRunDate: today };
}

module.exports = {
  STATE_FILE,
  timeScore,
  pressureScore,
  agingScore,
  decideLevel,
  computePriorityScores,
  planPriorityUpdates,
  applyAutoPriorities,
};