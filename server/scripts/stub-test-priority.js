// 桩测试：项目优先级自动评估（2026-12-03 看板设计迭代）
// 覆盖：
//  A. 时效压力 T 边界（逾期递增封顶/当天/1-2 天/3-7 递减/两周外/无 DDL）
//  B. 挤压度 P（迫近件数×5 封顶 5 件、进行中×1 封顶 8、合计封顶 30）
//  C. 滞回定档（升档 70/36、保档 60/30——分数在带内不逐日翻面）
//  D. 逾期 ≥3 天兜底至少 medium
//  E. 卡点 K（waiting +6、未收尾子项目 +1/个封顶 3）
//  F. planPriorityUpdates：首轮接管只升不降 / 人工手改锁 7 天 / 锁定期不碰 /
//     次日完整升降 / 摇摆项目在滞回带内保持
//  G. applyAutoPriorities：写表失败不落当日标记（可重试）、当日幂等跳过、禁用开关
//  H. 播报链路联动：卡片不再含「优先级:」行、子行不重复组名前缀、栏内按分数排序
// 全离线：不触飞书（bitable 批量更新注入桩）、状态文件外移临时目录。
const path = require('path');
const os = require('os');
const fs = require('fs');
const assert = require('assert/strict');
const dayjs = require('dayjs');

const ROOT = path.join(__dirname, '..');
const STATE_FILE = path.join(os.tmpdir(), `stub-priority-state-${process.pid}.json`);
process.env.PRIORITY_STATE_FILE = STATE_FILE;
// 隔离：测试目录内不落真实状态；plaza 停写（bot 卡片链路会 import plaza）
process.env.PLAZA_ENABLED = '0';

let pass = 0;
const ok = (cond, label) => { assert.ok(cond, label); pass++; console.log(`  ✅ ${label}`); };

// ---- 打桩：bitable 写口（必须在 require priorityService 之前）----
const bitable = require(path.join(ROOT, 'src', 'feishu', 'bitable'));
const REAL_BATCH_UPDATE = bitable.batchUpdateRecords; // 真实现留档（G8 分片用例需走 requestAPI 级失败）
let batchUpdateCalls = [];
let batchUpdateError = null;
bitable.batchUpdateRecords = async (tableId, records) => {
  if (batchUpdateError) throw batchUpdateError;
  batchUpdateCalls.push({ tableId, records });
  return records;
};

const { timeScore, pressureScore, decideLevel, computePriorityScores, planPriorityUpdates, applyAutoPriorities } =
  require(path.join(ROOT, 'src', 'services', 'priorityService'));
const config = require(path.join(ROOT, 'src', 'config'));

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_700_000_000_000;

function mk(over = {}) {
  return {
    id: over.id, name: over.name || over.id,
    owner: over.owner || '', ownerName: over.ownerName || '',
    ownerMembers: over.owner ? [{ id: over.owner, name: over.ownerName || over.owner }] : [],
    contributers: [], dkyjContributers: [], sjContributers: [], xyContributers: [],
    ddl: over.ddl !== undefined ? over.ddl : '', priority: over.priority || 'medium',
    status: over.status || 'in_progress', category: over.category || '硬件',
    parentId: over.parentId || '', createdAt: NOW - 30 * DAY, updatedAt: NOW - 30 * DAY,
    ...(over.raw || {}),
  };
}

(async () => {
  // ---------- A. 时效压力 ----------
  console.log('== A. 时效压力 T ==');
  ok(timeScore(0, true) === 38, 'A1 当天到期 → 38');
  ok(timeScore(1, true) === 34, 'A2 剩 1 天 → 34');
  ok(timeScore(2, true) === 30, 'A3 剩 2 天 → 30');
  ok(timeScore(7, true) === 12, 'A4 剩 7 天 → 12');
  ok(timeScore(8, true) === 10, 'A5 剩 8 天 → 10（两周档）');
  ok(timeScore(20, true) === 4, 'A6 剩 20 天 → 4');
  ok(timeScore(null, false) === 10, 'A7 无 DDL → 10');
  ok(timeScore(-3, true) === Math.min(50 + 4.5, 65), 'A8 逾期 3 天 → 54.5');
  ok(timeScore(-2, true) === 53, 'A9 逾期 2 天 → 53（播报里同为「已逾期 2 天」实拍的场景）');
  ok(timeScore(-10, true) === 65 && timeScore(-30, true) === 65, 'A10 逾期 10/30 天 → 封顶 65');

  // ---------- B. 挤压度 ----------
  console.log('== B. 挤压度 P ==');
  ok(pressureScore(0, 1) === 1, 'B1 单件进行中无迫近 → 1');
  ok(pressureScore(1, 1) === 6, 'B2 名下 1 件迫近 → 6');
  ok(pressureScore(5, 5) === 30, 'B3 5 迫近 + 5 进行中 → 30');
  ok(pressureScore(9, 9) === 30, 'B4 9 迫近 + 9 进行中 → 封顶 30');
  ok(pressureScore(6, 0) === 25, 'B5 6 件迫近（超封顶 5 件计）→ 25');

  // ---------- C. 滞回定档 ----------
  console.log('== C. 滞回定档 ==');
  ok(decideLevel(72, 'low') === 'high', 'C1 72 分 low → 升 high');
  ok(decideLevel(70, 'low') === 'high', 'C2 70 分（升档线）→ high');
  ok(decideLevel(68, 'low') === 'medium', 'C3 68 分 low → medium（低于升 high 线）');
  ok(decideLevel(62, 'high') === 'high', 'C4 62 分 high 保持（保档线 60）');
  ok(decideLevel(58, 'high') === 'medium', 'C5 58 分 high → 降 medium');
  ok(decideLevel(33, 'medium') === 'medium', 'C6 33 分 medium 保持（保档线 30）');
  ok(decideLevel(28, 'medium') === 'low', 'C7 28 分 medium → 降 low');
  ok(decideLevel(36, 'low') === 'medium', 'C8 36 分 low → 升 medium（升档线）');
  ok(decideLevel(32, 'low') === 'low', 'C9 32 分 low 保持（滞回带）');

  // ---------- D. 逾期兜底 + E. 卡点（经 computePriorityScores 综合路径）----------
  console.log('== D/E. 逾期兜底与卡点 ==');
  {
    const long = [mk({ id: 'p_long', ddl: NOW - 5 * DAY, priority: 'low', owner: 'ou_a', ownerName: '陈夏菲' })];
    const s = computePriorityScores(long, NOW).get('p_long');
    ok(s.level === 'medium', 'D1 逾期 5 天低档 → 兜底 medium（不静默挂低档）');
    ok(s.overdueDays === 5, 'D2 overdueDays=5');
  }
  {
    const projects = [
      mk({ id: 'w1', status: 'waiting', ddl: NOW + 5 * DAY, priority: 'low', owner: 'ou_b', ownerName: '李四' }),
    ];
    const s = computePriorityScores(projects, NOW).get('w1');
    // T(5天)=20 + P(1 迫近件? 5>3 否 → hot=0, active=1 → 1) + K(waiting 6) = 27 → low 保持（32 滞回带下）
    ok(s.blockScore === 6, 'E1 waiting 状态 → 卡点 +6');
  }
  {
    const parent = mk({ id: 'par', ddl: NOW + 4 * DAY, priority: 'medium', owner: 'ou_c', ownerName: '王五' });
    const kids = [
      mk({ id: 'k1', parentId: 'par', ddl: NOW + 4 * DAY, owner: 'ou_c', ownerName: '王五' }),
      mk({ id: 'k2', parentId: 'par', ddl: NOW + 4 * DAY, owner: 'ou_c', ownerName: '王五' }),
    ];
    const s = computePriorityScores([parent, ...kids], NOW).get('par');
    ok(s.blockScore === 2, 'E2 父项目名下 2 个未收尾子项目 → +2');
  }

  // ---------- F. planPriorityUpdates：接管/人工锁定/完整生效/滞回防抖 ----------
  console.log('== F. 变更规划 ==');
  {
    // 首轮：算法目标 ≤ 人工现值 → 沿用（只升不降）
    const projects = [
      mk({ id: 'p1', ddl: NOW - 2 * DAY, priority: 'high', owner: 'ou_a', ownerName: '陈夏菲' }), // 目标 medium
      mk({ id: 'p2', ddl: NOW - 1 * DAY, priority: 'low', owner: 'ou_a', ownerName: '陈夏菲' }), // 目标 medium → 升
    ];
    const plan = planPriorityUpdates(projects, { lastRunDate: null, projects: {} }, NOW);
    const upd1 = plan.updates.find(u => u.id === 'p1');
    const upd2 = plan.updates.find(u => u.id === 'p2');
    ok(!upd1, 'F1 首轮接管：目标档不高于人工值 → 不写表（沿用 high）');
    ok(upd2 && upd2.to === 'medium' && upd2.from === 'low', 'F2 首轮接管：目标高于人工值 → 正常升档');
  }
  {
    // 次日：完整生效（可降档）
    const projects = [mk({ id: 'p1', ddl: NOW - 2 * DAY, priority: 'high', owner: 'ou_a', ownerName: '陈夏菲' })];
    const state = { lastRunDate: '2026-12-02', projects: { p1: { autoLevel: 'high', autoScore: 71, autoAt: NOW - DAY } } };
    const plan = planPriorityUpdates(projects, state, NOW);
    const upd = plan.updates.find(u => u.id === 'p1');
    ok(upd && upd.to === 'medium', 'F3 次日完整生效：high（已由算法写入）→ 按当前分降 medium');
  }
  {
    // 人工手改 → 锁 7 天
    const projects = [mk({ id: 'p1', ddl: NOW - 2 * DAY, priority: 'high', owner: 'ou_a', ownerName: '陈夏菲' })];
    const state = { lastRunDate: '2026-12-02', projects: { p1: { autoLevel: 'medium', autoScore: 60, autoAt: NOW - DAY } } };
    const plan = planPriorityUpdates(projects, state, NOW);
    ok(plan.updates.length === 0, 'F4 人工把算法写的 medium 改成 high → 当轮不写表');
    ok(plan.summary.manualHeld === 1, 'F5 进入人工锁定（manualHeld=1）');
    const held = plan.state.projects.p1;
    ok(held.manualLevel === 'high' && held.manualHoldUntil === NOW + 7 * DAY, 'F6 锁定 7 天（manualHoldUntil=+7d）');
    // 锁定期内完全不碰
    const plan2 = planPriorityUpdates(projects, plan.state, NOW + DAY);
    ok(plan2.updates.length === 0 && plan2.summary.manualHeld === 1, 'F7 锁定期内次日重算不评估不写');
    // 锁定期满 → 重新接管（当前值=人工值视为新的基准，首轨口径）
    const plan3 = planPriorityUpdates(projects, plan2.state, NOW + 8 * DAY);
    ok(plan3.state.projects.p1 && !plan3.state.projects.p1.manualHoldUntil, 'F8 锁定期满 → 解除，恢复自动');
  }
  {
    // 摇摆防抖：score=30（升档线 36 之下、medium 保档线 30 之上）→ 同分不同档：
    // current=medium 保持 medium；current=low 也保持 low（无滞回则会统一翻面）
    const mkSolo = (priority) => mk({ id: 'p1', ddl: NOW + 3 * DAY, priority, owner: 'ou_a', ownerName: '陈夏菲' });
    const stateM = { lastRunDate: '2026-12-02', projects: { p1: { autoLevel: 'medium', autoScore: 30, autoAt: NOW - DAY } } };
    const planM = planPriorityUpdates([mkSolo('medium')], stateM, NOW);
    ok(planM.updates.length === 0, 'F9 score=30 · current=medium → 保持 medium（保档线 30）');
    const stateL = { lastRunDate: '2026-12-02', projects: { p1: { autoLevel: 'low', autoScore: 30, autoAt: NOW - DAY } } };
    const planL = planPriorityUpdates([mkSolo('low')], stateL, NOW);
    ok(planL.updates.length === 0, 'F9b score=30 · current=low → 保持 low（升档线 36 之下不升）——同分异果即滞回');
  }

  // ---------- G. applyAutoPriorities：幂等/失败降级/开关 ----------
  console.log('== G. 执行与降级 ==');
  if (fs.existsSync(STATE_FILE)) fs.rmSync(STATE_FILE);
  {
    batchUpdateCalls = [];
    const projects = [mk({ id: 'p1', ddl: NOW - 1 * DAY, priority: 'low', owner: 'ou_a', ownerName: '陈夏菲' })];
    const r1 = await applyAutoPriorities({ projects, nowMs: NOW });
    ok(r1.success === true && batchUpdateCalls.length === 1, 'G1 首次执行：写表一次');
    ok(r1.updates.length === 1 && r1.updates[0].to === 'medium', 'G2 升档写入 medium');
    const r2 = await applyAutoPriorities({ projects, nowMs: NOW });
    ok(r2.skipped === true && r2.reason === '今日已重算', 'G3 同日幂等跳过');
    const r3 = await applyAutoPriorities({ projects, nowMs: NOW + DAY, force: true, dryRun: true });
    ok(r3.dryRun === true && batchUpdateCalls.length === 1, 'G4 dryRun 不写表（写表次数不变）');
  }
  {
    // 写表失败（单条计划，0 片写入）→ success:false、只落旧基准不改写、当日标记不落
    fs.rmSync(STATE_FILE);
    batchUpdateError = new Error('bitable 429');
    const projects = [mk({ id: 'p1', ddl: NOW - 1 * DAY, priority: 'low', owner: 'ou_a', ownerName: '陈夏菲' })];
    const r = await applyAutoPriorities({ projects, nowMs: NOW });
    batchUpdateError = null;
    ok(r.success === false && r.error === 'bitable 429', 'G5 写表失败如实回传');
    const stG5 = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : null;
    ok(!stG5 || stG5.lastRunDate === null, 'G6 写表失败当日标记不落（下次重算可补跑）');
  }
  {
    // P1-1 回归（2026-12-03 审查实锤）：分片中途失败 → 已写入片落意图基准（按目标值），
    // 未写入条目保持旧基准——次日重算不得把半成品误判为人工手改锁 7 天
    fs.rmSync(STATE_FILE);
    // 预置昨日 state：250 条 autoLevel=low
    const state = { version: 1, lastRunDate: '2026-12-02', projects: {} };
    for (let i = 0; i < 250; i++) state.projects['p' + i] = { autoLevel: 'low', autoScore: 10, autoAt: NOW - DAY };
    fs.writeFileSync(STATE_FILE, JSON.stringify(state));
    // 分片失败用 requestAPI 级桩在此架构不可行（bitable 顶部解构捕获 requestAPI 引用，
    // 运行时覆写 client 属性无效）——直接在 batchUpdateRecords 层模拟「写 2 片后第 3 片失败」：
    // 真实现按片循环，用 100 条/片边界构造 writtenCount=200 的失败错（携带与真实现同款字段）
    const origBatch = bitable.batchUpdateRecords;
    bitable.batchUpdateRecords = async (tableId, records) => {
      let written = 0;
      for (let i = 0; i < records.length; i += 100) {
        if (i >= 200) {
          throw Object.assign(new Error('bitable 429'), { writtenCount: written });
        }
        written += Math.min(100, records.length - i);
      }
      return records;
    };
    const projects = [];
    for (let i = 0; i < 250; i++) {
      projects.push(mk({ id: 'p' + i, ddl: NOW - 1 * DAY, priority: 'low', owner: 'ou_' + i, ownerName: 'x' + i }));
    }
    const r = await applyAutoPriorities({ projects, nowMs: NOW });
    bitable.batchUpdateRecords = origBatch; // 还原顶部 mock（后续 G7/H 段继续用整函数桩）
    ok(r.success === false && r.writtenCount === 200, 'G8 分片中途失败：writtenCount=200（前两片已写）');
    const st = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    ok(st.projects.p0.autoLevel !== 'low' && st.projects.p249.autoLevel === 'low' && st.lastRunDate === null,
      'G9 意图基准只认已写入片（p0 更新/p249 保持 low/当日标记不落）');
    // 次日：表值前 200=目标档（飞书已写）、后 50=low → 零误锁
    const target = st.projects.p0.autoLevel;
    const day2 = projects.map((p, i) => i < 200 ? { ...p, priority: target } : p);
    const r2 = await applyAutoPriorities({ projects: day2, nowMs: NOW + DAY, force: true });
    ok(r2.summary.manualHeld === 0, `G10 失败批次次日零误锁（manualHeld=0，半成品不当手改——P1-1 关闭）`);
  }
  {
    // 禁用开关
    const origEnabled = config.priority.enabled;
    config.priority.enabled = false;
    const r = await applyAutoPriorities({ projects: [], nowMs: NOW });
    config.priority.enabled = origEnabled;
    ok(r.enabled === false && r.skipped === true, 'G7 PRIORITY_AUTO_ENABLED=0 → 整体关闭');
  }

  // ---------- H. 播报卡片联动（真模块，mock 发送）----------
  console.log('== H. 卡片与排序 ==');
  const realBot = require(path.join(ROOT, 'src', 'feishu', 'bot.js'));
  const realProjectService = require(path.join(ROOT, 'src', 'services', 'projectService.js'));
  const d = (n) => dayjs(NOW + n * DAY).toISOString();
  {
    // 父「飞镖组-镖架」+ 子「飞镖供弹」：子行不得再带「飞镖组 -」前缀；无「优先级:」
    const projects = [
      mk({ id: 'par', name: '镖架', category: '飞镖组', ddl: d(-2), priority: 'medium', owner: 'ou_a', ownerName: '陈夏菲', raw: { contributers: [{ id: 'ou_a', name: '陈夏菲' }] } }),
      mk({ id: 'child', name: '飞镖供弹', category: '飞镖组', parentId: 'par', ddl: d(-2), priority: 'medium', owner: 'ou_a', ownerName: '陈夏菲' }),
    ];
    const data = await realProjectService.getDDLForBroadcastWithHierarchy('contributers', projects.map(p => ({ ...p })));
    const lines = [];
    data.overdue.forEach(root => {
      const rendered = renderNodeCollect(root);
      lines.push(...rendered);
    });
    const joined = lines.join('\n');
    ok(!joined.includes('优先级'), 'H1 卡片不再播报优先级');
    ok(joined.includes('📁 **飞镖组 - 镖架**'), 'H2 父行保留「组 - 名」全称');
    ok(joined.includes('**飞镖供弹**') && !joined.includes('**飞镖组 - 飞镖供弹**'), 'H3 子行只留项目名（组名不重复、无组前缀）');
    ok(joined.includes('已逾期') && joined.includes('截止 2023-11-13'), 'H5 截止日期并入首行');
    // ageDays 用真实时钟（getDDLForBroadcastWithHierarchy 内部 dayjs()），桩 NOW=2023 固定时刻差值大——断言只验形态
    ok(/立项 [0-9]+ 天/.test(joined), 'H8 立项年龄角标出现（≥14 天显示，值随真实时钟）');
    // 新立项项目（5 天）不显示角标
    const young = [
      mk({ id: 'young', name: '新生项目', category: '飞镖组', ddl: d(-2), priority: 'medium', owner: 'ou_a', ownerName: '陈夏菲', raw: { contributers: [{ id: 'ou_a', name: '陈夏菲' }] } }),
    ];
    // ageDays 用真实时钟——桩 NOW 固定 2023 无法造 <14 天，改用「现在往前 5 天」
    young[0].createdAt = Date.now() - 5 * 86400000;
    const d2 = await realProjectService.getDDLForBroadcastWithHierarchy('contributers', young.map(p => ({ ...p })));
    const lines2 = [];
    d2.overdue.forEach(root => { lines2.push(...renderNodeCollect(root)); });
    ok(!lines2.join('\n').includes('立项 '), 'H9 新立项 <14 天不显示角标');
  }
  {
    // 栏内排序：两件逾期——分数高的（名下 2 件迫近）排前
    const projects = [
      mk({ id: 'hot1', name: '高挤压件', ddl: d(-2), priority: 'medium', owner: 'ou_b', ownerName: '赵乙遥' }),
      mk({ id: 'hot2', name: '高挤压件二', ddl: d(-2), priority: 'medium', owner: 'ou_b', ownerName: '赵乙遥' }),
      mk({ id: 'solo', name: '单件者', ddl: d(-2), priority: 'medium', owner: 'ou_a', ownerName: '陈夏菲' }),
    ];
    const data = await realProjectService.getDDLForBroadcastWithHierarchy('owner', projects.map(p => ({ ...p })));
    const names = data.overdue.map(n => n.name);
    ok(names.indexOf('高挤压件') < names.indexOf('单件者'), 'H6 名下多件迫近的人排前（挤压度抬分）');
  }

  console.log('== I. 立项时间入算（2026-12-17 aging A 分量）==');
  {
    // mk 的 createdAt 固定 NOW-30d：
    // I1 无 DDL + 立项 30 天 → A=7（agingLong 档）
    const noDdl = mk({ id: 'age1', priority: 'low', owner: 'ou_a', ownerName: '陈夏菲' });
    noDdl.ddl = '';
    const s1 = computePriorityScores([noDdl], NOW).get('age1');
    ok(s1.agingScore === 7, `I1 无 DDL 立项 30 天 → A=7（实测 ${s1.agingScore}）`);

    // I2 无 DDL + 立项 30 天 → 档位兜底至少 medium
    ok(s1.level !== 'low', `I2 无 DDL 立项 ≥30 天 → 至少 medium（实测 ${s1.level}）`);

    // I3 无 DDL + 立项 60 天+ → A=10
    const aged = mk({ id: 'age2', priority: 'low', owner: 'ou_a', ownerName: '陈夏菲' });
    aged.ddl = ''; aged.createdAt = NOW - 61 * DAY;
    const s2 = computePriorityScores([aged], NOW).get('age2');
    ok(s2.agingScore === 10, `I3 无 DDL 立项 61 天 → A=10（实测 ${s2.agingScore}）`);

    // I4 有 DDL 未逾期 + 窗口烧过八成 → A=5（立项 48 天、DDL 还剩 11 天：p=48/59>0.8）
    const p80 = mk({ id: 'age3', priority: 'low', owner: 'ou_a', ownerName: '陈夏菲' });
    p80.ddl = NOW + 11 * DAY; p80.createdAt = NOW - 48 * DAY; // p = 48/59 ≈ 0.813
    const s3 = computePriorityScores([p80], NOW).get('age3');
    ok(s3.agingScore === 5, `I4 DDL 窗口烧过八成 → A=5（实测 ${s3.agingScore}）`);

    // I5 已逾期项目 A 不叠加（逾期由 T 独占）
    const od = mk({ id: 'age4', priority: 'medium', owner: 'ou_a', ownerName: '陈夏菲' });
    od.ddl = NOW - 2 * DAY;
    const s4 = computePriorityScores([od], NOW).get('age4');
    ok(s4.agingScore === 0, `I5 已逾期 → A=0（T 独占，实测 ${s4.agingScore}）`);

    // I6 createdAt 缺失 → A=0（历史脏数据不加戏）
    const dirty = mk({ id: 'age5', priority: 'low', owner: 'ou_a', ownerName: '陈夏菲' });
    dirty.ddl = ''; dirty.createdAt = 0;
    const s5 = computePriorityScores([dirty], NOW).get('age5');
    ok(s5.agingScore === 0, `I6 createdAt 缺失 → A=0（实测 ${s5.agingScore}）`);

    // I7 PRIORITY_AGING_ENABLED=0 → 整体关闭
    const prevAging = config.priority.agingEnabled;
    config.priority.agingEnabled = false;
    const off = mk({ id: 'age6', priority: 'low', owner: 'ou_a', ownerName: '陈夏菲' });
    off.ddl = '';
    const s6 = computePriorityScores([off], NOW).get('age6');
    ok(s6.agingScore === 0, 'I7 AGING_ENABLED=0 → A 关闭');
    config.priority.agingEnabled = prevAging;
  }

  console.log('== J. 同分同 DDL 立项早者排前（tie-breaker）==');
  {
    const projects = [
      mk({ id: 'old', name: '老项目', ddl: d(-2), priority: 'medium', owner: 'ou_a', ownerName: '陈夏菲' }),
      mk({ id: 'new', name: '新项目', ddl: d(-2), priority: 'medium', owner: 'ou_a', ownerName: '陈夏菲' }),
    ];
    projects[1].createdAt = NOW - 5 * DAY; // 新立项
    const data = await realProjectService.getDDLForBroadcastWithHierarchy('owner', projects.map(p => ({ ...p })));
    const names = data.overdue.map(n => n.name);
    ok(names.indexOf('老项目') < names.indexOf('新项目'), 'J1 同分同 DDL → 立项早者排前');
  }

  console.log(`\n${pass} 项断言全过 ✅`);
  if (fs.existsSync(STATE_FILE)) fs.rmSync(STATE_FILE);
})().catch(err => {
  console.error('❌ stub-test-priority 失败:', err.message);
  if (fs.existsSync(STATE_FILE)) fs.rmSync(STATE_FILE);
  process.exit(1);
});

// 渲染收集器：把 renderTreeNode 的行拍平（不 import bot 内部，直接用 buildDDLReportCard 输出更真）
function renderNodeCollect(root) {
  // 借真实卡片构建器输出行文本
  const card = require(path.join(ROOT, 'src', 'feishu', 'bot.js')).buildDDLReportCard([root], [], [], null, 'contributers');
  return card.elements.filter(e => e.tag === 'markdown').map(e => e.content);
}