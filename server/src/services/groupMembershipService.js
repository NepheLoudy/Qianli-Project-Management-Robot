const fs = require('fs');
const path = require('path');
const config = require('../config');
const { requestAPI } = require('../feishu/client');

// ============================================================
// 群成员部门归属（2026-12-17 硬件/电控拆群，曼波需求）
//
// 背景：硬件组与电控组分群了，但项目看板的 dkyjcontributers 字段仍是
// 电控+硬件混装（ticket-bot 接单/搬运照旧写这一列）。拆分发生在播报
// 分发层：dkyj（老群=电控）与 hw（新群=硬件）两个 broadcastGroup 共享
// mentionField=dkyjcontributers，各带 memberGroups=['电控组']/['硬件组']，
// 播报归属与卡内 @ 都按成员部门过滤。
//
// 人员匹配双重兜底（最终分发以部门为准）：
//   ① PM_USER_GROUPS 手动映射（姓名/open_id:组别名，逗号分隔）——最高优先，
//      通讯录查不到的人（如外部协作/部门名不规范）靠它钉行；
//   ② 飞书通讯录部门（带进程级缓存；部门名归一化：「硬件梯队」等效「硬件组」）；
//   ③ 兜底：解析不出 → 归老群（电控组），保持原 dkyj 群语义，行为不回退。
//
// 失败不写负缓存（与 ticket-bot personFields 同款口径）：瞬时 API 抖动
// 不能让成员整个进程生命周期归属错误。
// ============================================================

// 部门名归一化：按关键字映射到标准组别名（命中优先级=数组顺序）
const GROUP_NAME_KEYWORDS = [
  ['硬件', '硬件组'],
  ['电控', '电控组'],
  ['机械', '机械组'],
  ['视觉', '视觉组'],
  ['宣运', '宣运组'],
  ['管理层', '管理层'],
];

function normalizeGroupName(name) {
  const s = String(name || '').trim();
  if (!s) return s;
  for (const [kw, std] of GROUP_NAME_KEYWORDS) {
    if (s.includes(kw)) return std;
  }
  return s;
}

// 标准组别全集：归一化后不在此列的部门名（如「正式」）视为「识别不出组别」，
// 落兜底归老群——不把无关部门原样透传成归属
const KNOWN_GROUPS = new Set(['硬件组', '电控组', '机械组', '视觉组', '宣运组', '管理层']);

// 解析 "姓名或open_id:组别名,..." → Map（同 ticket-bot USER_GROUPS 格式）
function parseUserGroups(value) {
  const map = new Map();
  for (const item of String(value || '').split(',')) {
    const p = item.trim();
    if (!p) continue;
    const idx = p.indexOf(':');
    if (idx <= 0) continue;
    const k = p.slice(0, idx).trim();
    const v = p.slice(idx + 1).trim();
    if (k && v) map.set(k, v);
  }
  return map;
}

// 手动映射来源（2026-12-18 热改迭代）：优先 PM_USER_MAP_FILE（JSON 文件，定制窗口
// POST 写入即时生效），回落 env PM_USER_GROUPS（启动时定格）；两者并存时文件优先。
// 文件格式：{ "姓名或open_id": "组别名", ... }（JSON 对象；env 是逗号分隔串——窗口写
// 文件时做同款转换）。改动即清 memberGroupsCache，钉行下轮播报生效。
const PM_USER_MAP_FILE = process.env.PM_USER_MAP_FILE
  || path.join(__dirname, '..', '..', 'pm-user-map.local.json');

let manualGroups = parseUserGroups(process.env.PM_USER_GROUPS);
let manualGroupsSource = process.env.PM_USER_GROUPS ? 'env' : 'empty';

function loadManualGroupsFromFile() {
  try {
    if (!fs.existsSync(PM_USER_MAP_FILE)) return null;
    const data = JSON.parse(fs.readFileSync(PM_USER_MAP_FILE, 'utf-8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      console.warn('[成员归属] PM_USER_MAP_FILE 内容不是对象，忽略');
      return null;
    }
    const map = new Map();
    for (const [k, v] of Object.entries(data)) {
      const key = String(k || '').trim();
      const val = String(v || '').trim();
      if (key && val) map.set(key, val);
    }
    return map;
  } catch (err) {
    console.warn('[成员归属] 读取手动映射文件失败（沿用现有映射）:', err.message);
    return null;
  }
}

function reloadManualGroups(reason) {
  const fromFile = loadManualGroupsFromFile();
  if (fromFile) {
    manualGroups = fromFile;
    manualGroupsSource = 'file';
  } else if (!fs.existsSync(PM_USER_MAP_FILE) && manualGroupsSource === 'file') {
    // 文件被删：回落 env（避免钉行残留）
    manualGroups = parseUserGroups(process.env.PM_USER_GROUPS);
    manualGroupsSource = process.env.PM_USER_GROUPS ? 'env' : 'empty';
  }
  // 钉行变更后清成员缓存（部门缓存不动——部门名没变）
  memberGroupsCache.clear();
  console.log(`[成员归属] 手动映射已重载（${reason}，来源=${manualGroupsSource}，条数=${manualGroups.size}）`);
}

// 启动时尝试从文件接管（文件存在即优先）

// 文件监听（编辑器原子替换场景 fs.watch 可能丢事件，走轮询兜底 30s）
try {
  const watcher = fs.watch(path.dirname(PM_USER_MAP_FILE), (eventType, filename) => {
    if (filename && filename === path.basename(PM_USER_MAP_FILE)) {
      reloadManualGroups('文件变更');
    }
  });
  watcher.unref(); // 不阻止进程退出（桩测试 require 后要能自然结束）
} catch (err) {
  console.warn('[成员归属] 文件监听不可用（仅支持重启更新）:', err.message);
}
setInterval(() => {
  if (fs.existsSync(PM_USER_MAP_FILE)) reloadManualGroups('轮询兜底');
}, 30 * 1000).unref();

const userDeptCache = new Map();
const deptNameCache = new Map();

/**
 * 通讯录查询是否健康（最近一次成功在 CONTACT_OK_WINDOW_MS 内）。
 * 失败时 getUserGroupsFromContact 返回 [] 且置 false——resolveMemberGroups 的兜底
 * 结果此时不能写缓存（P1-1 修复：瞬时 API 抖动会把硬件人钉错组直到重启）。
 */
let contactHealthy = true;
let lastContactOkAt = 0;
const CONTACT_OK_WINDOW_MS = 10 * 60 * 1000;

async function getUserGroupsFromContact(openId) {
  if (!openId) return [];
  if (userDeptCache.has(openId)) return userDeptCache.get(openId);

  try {
    const u = await requestAPI(
      'GET',
      `/contact/v3/users/${openId}?user_id_type=open_id&department_id_type=department_id`
    );
    if (u.code !== 0) throw new Error(`${u.msg} (code: ${u.code})`);

    const deptIds = u.data?.user?.department_ids || [];
    const groupNames = [];
    for (const deptId of deptIds) {
      let deptName = deptNameCache.get(deptId);
      if (deptName === undefined) {
        const d = await requestAPI('GET', `/contact/v3/departments/${deptId}?department_id_type=department_id`);
        if (d.code !== 0) throw new Error(`${d.msg} (code: ${d.code})`);
        deptName = d.data?.department?.name || '';
        deptNameCache.set(deptId, deptName);
      }
      if (deptName) groupNames.push(normalizeGroupName(deptName));
    }

    userDeptCache.set(openId, groupNames);
    contactHealthy = true;
    lastContactOkAt = Date.now();
    return groupNames;
  } catch (err) {
    // 失败不写缓存：瞬时抖动的负缓存会让成员归属错群直到重启
    contactHealthy = Date.now() - lastContactOkAt < CONTACT_OK_WINDOW_MS ? false : contactHealthy;
    console.warn(`[成员归属] 通讯录查询部门失败（不缓存，下次重试）: ${err.message}`);
    return [];
  }
}

/**
 * 解析单个成员的组别（双重兜底）：
 * ① PM_USER_GROUPS 手动映射 → ② 通讯录部门（归一化）→ ③ 兜底 '电控组'（老群语义）
 * @param {{id: string, name: string}|null} person
 * @returns {Promise<string[]>}
 */
async function resolveMemberGroups(person) {
  // ① 手动映射
  if (person) {
    for (const key of [person.id, person.name]) {
      if (key && manualGroups.has(key)) return [manualGroups.get(key)];
    }
  }
  // ② 通讯录部门（归一化后仅保留标准组别；「正式」等无关部门不算命中）
  if (person?.id) {
    const contact = await getUserGroupsFromContact(person.id);
    const known = contact.filter((g) => KNOWN_GROUPS.has(g));
    if (known.length > 0) return known;
  }
  // ③ 兜底：归老群（电控）——保持原 dkyj 群语义
  return ['电控组'];
}

/**
 * 成员 → 组别集合（进程级缓存 + 24h TTL，避免每次播报逐人查通讯录；
 * 换组成员次日播报自动生效，无需重启——P1-2 修复）。
 * 「查询失败落到兜底」的结果不写缓存（P1-1 修复）：下一次调用重试通讯录，
 * 与 getUserGroupsFromContact 的失败不缓存口径闭环。
 * PM_USER_GROUPS 命中不经过通讯录，缓存无时效问题（.env 改动本就需重启）。
 */
const memberGroupsCache = new Map(); // id → { groups, at }

// 启动时尝试从文件接管（文件存在即优先；须在 memberGroupsCache 定义后——reload 会清缓存）
if (fs.existsSync(PM_USER_MAP_FILE)) reloadManualGroups('启动');
const MEMBER_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

async function memberGroupsOf(person) {
  if (!person || !person.id) return resolveMemberGroups(person);
  const hit = memberGroupsCache.get(person.id);
  if (hit && Date.now() - hit.at < MEMBER_CACHE_TTL_MS) return hit.groups;
  const startedHealthy = contactHealthy;
  const groups = await resolveMemberGroups(person);
  // 通讯录失败期间解析出的兜底结果不缓存（P1-1）：下次重试
  if (!startedHealthy) return groups;
  memberGroupsCache.set(person.id, { groups, at: Date.now() });
  return groups;
}

// —— 定制窗口读写（2026-12-18 热改迭代）——
const KNOWN_GROUP_VALUES = [...KNOWN_GROUPS];

function getManualMap() {
  return {
    source: manualGroupsSource,
    file: PM_USER_MAP_FILE,
    fileExists: fs.existsSync(PM_USER_MAP_FILE),
    entries: Object.fromEntries(manualGroups),
    count: manualGroups.size,
    knownGroups: KNOWN_GROUP_VALUES,
  };
}

function writeManualMap(map) {
  // 校验值必须是标准组别（归一化容错：「硬件梯队」这类输入自动归一）
  const out = {};
  for (const [k, v] of Object.entries(map || {})) {
    const key = String(k || '').trim();
    const val = normalizeGroupName(String(v || '').trim());
    if (!key || !val) continue;
    if (!KNOWN_GROUPS.has(val)) {
      throw new Error(`非法组别名「${v}」（合法值：${KNOWN_GROUP_VALUES.join('/')}；系统会先做归一化容错）`);
    }
    out[key] = val;
  }
  fs.mkdirSync(path.dirname(PM_USER_MAP_FILE), { recursive: true });
  fs.writeFileSync(PM_USER_MAP_FILE, JSON.stringify(out, null, 2));
  reloadManualGroups('窗口写入');
  return getManualMap();
}

// 缓存清除（桩测试/运维用）
function clearCaches() {
  userDeptCache.clear();
  deptNameCache.clear();
  memberGroupsCache.clear();
}

/**
 * 过滤字段成员列表：只留组别命中 memberGroups 的成员。
 * 兜底语义（resolveMemberGroups ③）保证解析不出的人归 '电控组'——
 * 因此 dkyj 群（memberGroups=['电控组']）永远能看到解析不出的人（行为不回退）。
 * @param {Array<{id, name}>} members 字段成员（effMembers 已归并父负责人）
 * @param {string[]|null} memberGroups 目标群组别清单（null/空 = 不过滤）
 * @returns {Promise<Array>} 命中成员
 */
async function filterMembersByGroups(members, memberGroups) {
  if (!memberGroups || memberGroups.length === 0) return members || [];
  const wanted = new Set(memberGroups);
  const list = (members || []).filter((m) => m && m.id);
  // 并发解析（P2-4：重启后首轮冷缓存时避免逐人串行 RTT；成员数有限无频控风险）
  const groupList = await Promise.all(list.map((m) => memberGroupsOf(m)));
  const out = [];
  list.forEach((m, i) => {
    if (groupList[i].some((g) => wanted.has(g))) out.push(m);
  });
  return out;
}

module.exports = {
  normalizeGroupName,
  GROUP_NAME_KEYWORDS,
  parseUserGroups,
  resolveMemberGroups,
  memberGroupsOf,
  filterMembersByGroups,
  getManualMap,
  writeManualMap,
  PM_USER_MAP_FILE,
  clearCaches,
};
