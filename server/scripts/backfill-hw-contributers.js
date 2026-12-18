#!/usr/bin/env node
/**
 * hw 列存量迁移（2026-12-18 迭代批 A，曼波拍板「都做」）
 *
 * 背景：拆群后 ticket-bot 新单硬件人写 hwcontributers 独立列，存量行硬件人仍在
 * dkyjcontributers 混装（pm 侧靠 fallbackFields 部门过滤护着播报）。本脚本一次性把
 * dkyj 列中「通讯录部门∈硬件组」的成员迁入 hw 列——迁移后：
 *   - 硬件人在新列（负载/挤压度直接命中 hwcontributers，不再走 fallback 双轨）
 *   - dkyj 列保留电控人（**不删**——存量行的电控归属不动，只做增量拆写）
 *
 * 安全设计（AGENTS「运行时数据保护」）：
 *   1. 先把所有待改行的「迁移前 dkyj+hw 列快照」备份到项目外 JSON（可整份恢复）
 *   2. dryRun 模式（默认）：只打印将改什么，不写表
 *   3. 幂等：已在 hw 列的人跳过；重复执行无副作用
 *
 * 用法：
 *   node scripts/backfill-hw-contributers.js            # dryRun 预览
 *   node scripts/backfill-hw-contributers.js --apply    # 实际写表（自动先备份）
 *   node scripts/backfill-hw-contributers.js --restore <备份文件>  # 从备份恢复
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const fs = require('fs');
const path = require('path');
const bitableApi = require('../src/feishu/bitable');
const config = require('../src/config');
const groupMembership = require('../src/services/groupMembershipService');

const APPLY = process.argv.includes('--apply');
const RESTORE_IDX = process.argv.indexOf('--restore');

async function main() {
  const appToken = config.bitable.appToken;
  const tableId = config.bitable.projectTableId;
  if (!appToken || !tableId) {
    console.error('缺少 BITABLE_APP_TOKEN / BITABLE_PROJECT_TABLE_ID（.env）');
    process.exit(1);
  }

  // —— 恢复模式 ——
  if (RESTORE_IDX !== -1) {
    const bakPath = process.argv[RESTORE_IDX + 1];
    const bak = JSON.parse(fs.readFileSync(bakPath, 'utf8'));
    console.log(`恢复模式：备份含 ${bak.rows.length} 行快照（${bak.backedUpAt}）`);
    for (const row of bak.rows) {
      await bitableApi.updateRecord(tableId, row.recordId, {
        dkyjcontributers: row.dkyjBefore,
        hwcontributers: row.hwBefore,
      });
      console.log(`  已恢复 ${row.recordId}（${row.name}）`);
    }
    console.log('恢复完成');
    process.exit(0);
  }

  // 1. 拉全量项目行
  const records = await bitableApi.getAllRecords(tableId);
  console.log(`拉取项目行 ${records.length} 条`);

  // 2. dkyj 列成员 → 通讯录部门 → 硬件人清单
  // ticket-bot personFields 同款工具（本仓无此实现，跨仓 require 相对路径在 server/scripts 下不可达——
  // 直接内联通讯录查询更简单：读部门名归一化判硬件
  const HARDWARE = '硬件组';

  // 成员 id → 是否硬件（缓存 + 去重查询）
  const hwSet = new Map();
  // 用 groupMembership.resolveMemberGroups 判定（与播报同口径：钉行优先→通讯录归一化→兜底电控——
  // 兜底电控的人不会误判为硬件，天然安全）
  async function isHardware(openId, name) {
    if (hwSet.has(openId)) return hwSet.get(openId);
    const groups = await groupMembership.resolveMemberGroups({ id: openId, name: String(name || '') });
    const is = groups.includes(HARDWARE);
    hwSet.set(openId, is);
    return is;
  }

  const plans = []; // {recordId, name, hwAdd: [{id,name}], dkyjKeep: [...]}
  for (const r of records) {
    const f = r.fields || {};
    const dkyj = Array.isArray(f.dkyjcontributers) ? f.dkyjcontributers : [];
    const hw = Array.isArray(f.hwcontributers) ? f.hwcontributers : [];
    if (dkyj.length === 0) continue;
    const hwIds = new Set(hw.map(p => p.id).filter(Boolean));
    const hwAdd = [];
    for (const p of dkyj) {
      if (!p.id || hwIds.has(p.id)) continue;
      if (await isHardware(p.id, p.name)) hwAdd.push({ id: p.id, name: p.name || '' });
    }
    if (hwAdd.length > 0) {
      plans.push({
        recordId: r.record_id,
        name: f.name || '',
        dkyjBefore: dkyj,
        hwBefore: hw,
        hwAdd,
      });
    }
  }

  console.log(`\n命中待迁移行：${plans.length}`);
  for (const p of plans) {
    console.log(`  [${p.name}] 迁入 hw 列：${p.hwAdd.map(m => m.name || m.id).join('、')}（dkyj 列保留原 ${p.dkyjBefore.length} 人不动）`);
  }

  if (plans.length === 0) {
    console.log('无可迁移内容，结束');
    process.exit(0);
  }

  if (!APPLY) {
    console.log('\n[dryRun] 未写表。确认无误后加 --apply 执行（自动先备份）。');
    process.exit(0);
  }

  // 3. 备份（项目外 hub-data）
  const bakDir = '/c/qianli/hub-data';
  const bakPath = path.join(bakDir, `hw-backfill-backup-${Date.now()}.json`);
  try {
    fs.mkdirSync(bakDir, { recursive: true });
    fs.writeFileSync(bakPath, JSON.stringify({
      backedUpAt: new Date().toISOString(),
      reason: 'hw 列存量迁移（dkyj 硬件人拆写 hw 列，dkyj 保留不删）',
      rows: plans.map(p => ({ recordId: p.recordId, name: p.name, dkyjBefore: p.dkyjBefore, hwBefore: p.hwBefore })),
    }, null, 2));
    console.log(`\n备份完成 → ${bakPath}（恢复：node scripts/backfill-hw-contributers.js --restore ${bakPath}）`);
  } catch (err) {
    console.error(`备份失败，中止（不允许无备份写表）: ${err.message}`);
    process.exit(1);
  }

  // 4. 写表（幂等：hw 列 = 原值 ∪ 迁入人）
  let done = 0;
  for (const p of plans) {
    const newHw = [...p.hwBefore, ...p.hwAdd.filter(m => !p.hwBefore.some(x => x.id === m.id))];
    await bitableApi.updateRecord(tableId, p.recordId, { hwcontributers: newHw });
    done++;
    console.log(`  [${done}/${plans.length}] ${p.name} hw 列 → ${newHw.length} 人`);
  }
  console.log(`\n迁移完成：${done} 行。pm-robot fallbackFields 与本迁移并存（新行直分+存量兜底），负载/挤压度从此直接命中 hw 列。`);
}

main().catch(err => { console.error('ERR:', err.message); process.exit(1); });
