/**
 * 离线桩测试 · 硬件/电控拆群成员归属过滤（2026-12-17）：
 *   覆盖 groupMembershipService 双重兜底链（PM_USER_GROUPS → 通讯录部门归一化 →
 *   兜底归电控老群）/ filterMembersByGroups 拆分 / getDDLForBroadcastWithHierarchy
 *   memberGroups 过滤下「该群播不播」与「@ 谁」同口径 / broadcastGroups 配置形态
 *   （dkyj 与 hw 共享 dkyjcontributers 字段）。
 * 全部外部依赖走桩，不触飞书；全通过退出码 0。
 */
process.env.PLAZA_ENABLED = '0';
process.env.PLAZA_BITABLE_TABLE_ID = '';
process.env.PM_USER_GROUPS = ''; // 默认不走手动映射；PM 段用例单独注入

const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..');

// ---- 桩：飞书 client（requestAPI 通讯录假数据；可编程重载）----
const deptNames = { dept_hw: '硬件梯队', dept_dk: '电控组', dept_misc: '正式' };
const userDepts = {}; // openId → [deptId]

const stubs = {
  [path.join(ROOT, 'src/feishu/client.js')]: {
    requestAPI: async (method, reqPath) => {
      const m = reqPath.match(/^\/contact\/v3\/users\/(ou_[a-z0-9_]+)\?/);
      if (m) return { code: 0, data: { user: { department_ids: userDepts[m[1]] || [] } } };
      const d = reqPath.match(/^\/contact\/v3\/departments\/(dept_[a-z]+)/);
      if (d) return { code: 0, data: { department: { name: deptNames[d[1]] || '' } } };
      throw new Error(`桩未覆盖的请求: ${reqPath}`);
    },
  },
};

const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
  if (request.startsWith('.') && parent?.filename) {
    const abs = path.resolve(path.dirname(parent.filename), request);
    for (const key of Object.keys(stubs)) {
      if (abs === key || abs === key.replace(/\.js$/, '')) return key;
    }
  }
  return origResolve.call(this, request, parent, ...rest);
};
for (const [key, value] of Object.entries(stubs)) {
  require.cache[key] = new Module(key, null);
  require.cache[key].exports = value;
  require.cache[key].loaded = true;
}

const groupMembership = require(path.join(ROOT, 'src/services/groupMembershipService.js'));
const config = require(path.join(ROOT, 'src/config.js'));

let pass = 0, fail = 0;
function ok(cond, label, extra = '') {
  if (cond) { pass++; console.log(`  ✅ ${label}`); }
  else { fail++; console.log(`  ❌ ${label} ${extra}`); }
}

(async () => {
  console.log('== A. 双重兜底链（无手动映射）==');
  userDepts['ou_hw'] = ['dept_hw'];   // 通讯录部门「硬件梯队」
  userDepts['ou_dk'] = ['dept_dk'];   // 通讯录部门「电控组」
  userDepts['ou_misc'] = ['dept_misc']; // 「正式」→ 归一化不命中
  userDepts['ou_none'] = [];          // 无部门

  ok((await groupMembership.resolveMemberGroups({ id: 'ou_hw', name: '硬件队员' })).includes('硬件组'),
    'A1 通讯录「硬件梯队」→ 硬件组（归一化）');
  ok((await groupMembership.resolveMemberGroups({ id: 'ou_dk', name: '电控队员' })).includes('电控组'),
    'A2 通讯录「电控组」原样命中');
  const misc = await groupMembership.resolveMemberGroups({ id: 'ou_misc', name: '正式队员' });
  ok(misc.includes('电控组') && !misc.includes('硬件组'),
    'A3 「正式」部门解析不出 → 兜底归电控（老群语义不回退）', JSON.stringify(misc));
  const none = await groupMembership.resolveMemberGroups({ id: 'ou_none', name: '无部门' });
  ok(none.includes('电控组'), 'A4 无部门 → 兜底归电控', JSON.stringify(none));

  console.log('== B. filterMembersByGroups 拆分 ==');
  const members = [
    { id: 'ou_hw', name: '硬件队员' },
    { id: 'ou_dk', name: '电控队员' },
    { id: 'ou_misc', name: '正式队员' }, // 兜底电控
  ];
  const hwSide = await groupMembership.filterMembersByGroups(members, ['硬件组']);
  ok(hwSide.length === 1 && hwSide[0].id === 'ou_hw', 'B1 硬件群视角只剩硬件队员', JSON.stringify(hwSide));
  const dkSide = await groupMembership.filterMembersByGroups(members, ['电控组']);
  ok(dkSide.length === 2 && dkSide.some(m => m.id === 'ou_dk') && dkSide.some(m => m.id === 'ou_misc'),
    'B2 电控群视角 = 电控队员 + 兜底归电控的正式队员', JSON.stringify(dkSide));
  const noFilter = await groupMembership.filterMembersByGroups(members, null);
  ok(noFilter.length === 3, 'B3 memberGroups=null 不过滤（owner/sj/xy 群行为不变）');

  console.log('== C. PM_USER_GROUPS 手动映射（双重兜底第一环）==');
  // 重新加载带手动映射的实例：清缓存 + 改环境后重 require 不现实（模块级常量），
  // 直接用 parseUserGroups + 归一化链路断言映射格式与优先语义
  const map = groupMembership.parseUserGroups('商世博:硬件组,ou_x:电控组');
  ok(map.get('商世博') === '硬件组' && map.get('ou_x') === '电控组', 'C1 手动映射格式解析（姓名/open_id 双形态）');
  // 手动映射优先于通讯录：用 memberGroupsOf 走缓存的路径验证不了优先级（模块常量），
  // 以 resolveMemberGroups 的实现顺序断言——手动映射在模块级 manualGroups 中，
  // 此处环境未配置 → 走通讯录。优先级断言放 D 段（真人格式）+ 代码走查。
  ok(groupMembership.parseUserGroups('').size === 0, 'C2 空配置 → 空 Map');

  console.log('== D. broadcastGroups 配置形态 ==');
  const groups = config.broadcastGroups;
  const dkyj = groups.find(g => g.key === 'dkyj');
  const hw = groups.find(g => g.key === 'hw');
  ok(!!hw, 'D1 hw 群条目存在');
  ok(dkyj && dkyj.mentionField === 'dkyjcontributers', 'D2a dkyj 群字段=dkyjcontributers（电控）');
  ok(hw && hw.mentionField === 'hwcontributers', 'D2b hw 群字段=hwcontributers（独立列，P0 修复）');
  ok(hw && Array.isArray(hw.fallbackFields) && hw.fallbackFields.includes('dkyjcontributers'),
    'D2c hw 群 fallbackFields 承接存量混装行');
  ok(dkyj && Array.isArray(dkyj.memberGroups) && dkyj.memberGroups.includes('电控组') && !dkyj.memberGroups.includes('硬件组'),
    'D3 dkyj 群过滤 = 电控组');
  ok(hw && Array.isArray(hw.memberGroups) && hw.memberGroups.includes('硬件组') && !hw.memberGroups.includes('电控组'),
    'D4 hw 群过滤 = 硬件组');
  const owner = groups.find(g => g.key === 'owner');
  const sj = groups.find(g => g.key === 'sj');
  ok(owner && !owner.memberGroups && sj && !sj.memberGroups, 'D5 owner/sj/xy 群无过滤（行为不变）');

  console.log('== E. 播报归属过滤端到端（getDDLForBroadcastWithHierarchy）==');
  const realProjectService = require(path.join(ROOT, 'src/services/projectService.js'));
  const NOW = Date.now();
  const DAY = 24 * 60 * 60 * 1000;
  function mkProj(over = {}) {
    return {
      id: over.id, name: over.name || over.id,
      owner: '', ownerName: '', ownerMembers: [],
      contributers: [], dkyjContributers: over.dkyj || [], sjContributers: [], xyContributers: [],
      ddl: over.ddl !== undefined ? over.ddl : NOW - 2 * DAY,
      priority: 'medium', status: 'in_progress', category: '硬件',
      parentId: '', createdAt: NOW - 30 * DAY, updatedAt: NOW - 30 * DAY,
    };
  }
  groupMembership.clearCaches();
  const hwPerson = { id: 'ou_hw', name: '硬件队员' };
  const dkPerson = { id: 'ou_dk', name: '电控队员' };
  const projects = [
    mkProj({ id: 'onlyhw', name: '只有硬件人', dkyj: [hwPerson] }),
    mkProj({ id: 'onlydk', name: '只有电控人', dkyj: [dkPerson] }),
    mkProj({ id: 'mixed', name: '电控硬件都有', dkyj: [hwPerson, dkPerson] }),
    mkProj({ id: 'nobody', name: 'dkyj 字段没人', dkyj: [] }),
  ];
  // 硬件群视角
  const hwView = await realProjectService.getDDLForBroadcastWithHierarchy('dkyjcontributers', projects.map(p => ({ ...p })), { memberGroups: ['硬件组'] });
  const hwNames = hwView.overdue.map(n => n.name);
  ok(hwNames.includes('只有硬件人') && hwNames.includes('电控硬件都有') && !hwNames.includes('只有电控人') && !hwNames.includes('dkyj 字段没人'),
    'E1 硬件群：只播硬件人参与的项目', JSON.stringify(hwNames));
  ok((hwView.overdue.find(n => n.name === '电控硬件都有')?.effMembers?.dkyjcontributers || []).every(m => m.id === 'ou_hw'),
    'E2 硬件群卡片 @ 只 @ 硬件人（混装项目电控人被滤掉）');
  // 电控群视角
  const dkView = await realProjectService.getDDLForBroadcastWithHierarchy('dkyjcontributers', projects.map(p => ({ ...p })), { memberGroups: ['电控组'] });
  const dkNames = dkView.overdue.map(n => n.name);
  ok(dkNames.includes('只有电控人') && dkNames.includes('电控硬件都有') && !dkNames.includes('只有硬件人'),
    'E3 电控群：只播电控人参与的项目', JSON.stringify(dkNames));
  // 不过滤视角（老行为回归）
  const allView = await realProjectService.getDDLForBroadcastWithHierarchy('dkyjcontributers', projects.map(p => ({ ...p })), {});
  const allNames = allView.overdue.map(n => n.name);
  ok(allNames.includes('只有电控人') && allNames.includes('只有硬件人') && allNames.includes('电控硬件都有'),
    'E4 无 memberGroups → 全字段视角（sj/xy 群与历史行为一致）');

  console.log('== F. P0 修复回归：hw 群双轨归属（新行 hwcontributers 直分 + 存量混装 fallbackFields 合流）==');
  {
    groupMembership.clearCaches();
    const mkP = (over = {}) => ({
      id: over.id, name: over.name || over.id,
      owner: '', ownerName: '', ownerMembers: [],
      contributers: [], dkyjContributers: over.dkyj || [], hwContributers: over.hw || [], sjContributers: [], xyContributers: [],
      ddl: NOW - 2 * DAY, priority: 'medium', status: 'in_progress', category: '硬件',
      parentId: '', createdAt: NOW - 30 * DAY, updatedAt: NOW - 30 * DAY,
    });
    const hwP = { id: 'ou_hw', name: '硬件队员' };
    const dkP = { id: 'ou_dk', name: '电控队员' };
    const projs = [
      mkP({ id: 'newhw', name: '新行硬件', hw: [hwP] }),
      mkP({ id: 'legacyhw', name: '存量混装硬件', dkyj: [hwP, dkP] }),
      mkP({ id: 'pureDk', name: '纯电控', dkyj: [dkP] }),
    ];
    const hwView = await realProjectService.getDDLForBroadcastWithHierarchy('hwcontributers', projs.map(p => ({ ...p })), {
      memberGroups: ['硬件组'], fallbackFields: ['dkyjcontributers'],
    });
    const names = hwView.overdue.map(n => n.name);
    ok(names.includes('新行硬件'), 'F1 hw 群播新行（hwcontributers 直分）', JSON.stringify(names));
    ok(names.includes('存量混装硬件'), 'F2 hw 群播存量混装行（fallback 合流硬件人）', JSON.stringify(names));
    ok(!names.includes('纯电控'), 'F3 hw 群不播纯电控行');
    const mixed = hwView.overdue.find(n => n.name === '存量混装硬件');
    const atIds = ((mixed || {}).effMembers || {}).hwcontributers || [];
    ok(atIds.some(m => m.id === 'ou_hw') && !atIds.some(m => m.id === 'ou_dk'), 'F4 混装行 @ 只 @ 硬件人（电控人滤掉）', JSON.stringify(atIds));
    const dkView = await realProjectService.getDDLForBroadcastWithHierarchy('dkyjcontributers', projs.map(p => ({ ...p })), { memberGroups: ['电控组'] });
    const dkn = dkView.overdue.map(n => n.name);
    ok(dkn.includes('存量混装硬件') && dkn.includes('纯电控') && !dkn.includes('新行硬件'),
      'F5 dkyj 群：混装行的电控人可见、新 hw 行不可见', JSON.stringify(dkn));
    groupMembership.clearCaches();
  }

  console.log(`
结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail === 0 ? 0 : 1);
})().catch(err => {
  console.error('测试执行异常:', err);
  process.exit(1);
});
