/**
 * stub-test-ddl-interval.js — DDL 主播报「两天一次」间隔闸门（2026-12-29 曼波定）
 *
 * 实现：cron 仍每日 12:05 触发，触发时按 lastBroadcastDate 算日历日差，不足
 * intervalDays（默认 2，DDL_BROADCAST_INTERVAL_DAYS 可配）则跳过——不用 cron
 * 日字段「隔 2 天」步进（31 天月的 31→1 会连发两天、月边界不稳）。人工 /test-ddl 与
 * /api/bot/test-broadcast 不受此闸门限制（保留各自当日标记语义）。
 *
 * 锁定行为：
 *  1) shouldSkipByBroadcastInterval 纯函数：同日/次日(<2天)跳过，满 2 天放行；
 *     无标记/格式异常不拦；跨月/跨年按日历日差；intervalDays<=1 退化为每日不拦
 *  2) config.cron.intervalDays：默认 2；DDL_BROADCAST_INTERVAL_DAYS 可配（非法/0 回落 2，1=每日）
 *  3) 定时触发接线：距上次 1 天 → 跳过（不登记 gateTask）；满 2 天 → gateTask('ddl_broadcast')；
 *     当天已播报/无记录（首跑）按既有语义
 * 全离线：node-cron / quietHours 注入桩，播报状态文件外移临时目录。
 */
const path = require('path');
const os = require('os');
const fs = require('fs');
const assert = require('assert/strict');
const Module = require('module');

const SERVER_ROOT = path.join(__dirname, '..');
const STATE_FILE = path.join(os.tmpdir(), `stub-ddl-interval-state-${process.pid}.json`);

let pass = 0;
const ok = (cond, label) => { assert.ok(cond, label); pass++; console.log(`  ✅ ${label}`); };

const fmt = (d) => d.toLocaleDateString('zh-CN');
const daysAgo = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return d; };

(async () => {
  console.log('== stub-test-ddl-interval · shouldSkipByBroadcastInterval 纯函数 ==');
  const cronMod = require(path.join(SERVER_ROOT, 'src', 'cron'));
  const skip = cronMod.shouldSkipByBroadcastInterval;
  const noon = (y, m, d) => new Date(y, m - 1, d, 12, 5);
  ok(skip('2026/12/29', 2, noon(2026, 12, 29)) === true, '同日 → 跳过');
  ok(skip('2026/12/28', 2, noon(2026, 12, 29)) === true, '距上次 1 天 → 跳过');
  ok(skip('2026/12/27', 2, noon(2026, 12, 29)) === false, '距上次 2 天 → 放行（两天一次）');
  ok(skip('2026/12/20', 2, noon(2026, 12, 29)) === false, '距上次 >2 天（断档恢复）→ 放行');
  ok(skip(null, 2, noon(2026, 12, 29)) === false, '无播报记录 → 放行（首跑）');
  ok(skip('', 2, noon(2026, 12, 29)) === false, '空串 → 放行');
  ok(skip('坏格式', 2, noon(2026, 12, 29)) === false, '格式异常 → 不拦');
  ok(skip('2026/12/31', 2, noon(2027, 1, 1)) === true, '跨年：12/31→1/1 差 1 天 → 跳过');
  ok(skip('2026/12/30', 2, noon(2027, 1, 1)) === false, '跨年：12/30→1/1 差 2 天 → 放行');
  ok(skip('2026/11/30', 2, noon(2026, 12, 2)) === false, '跨月：11/30→12/2 差 2 天 → 放行');
  ok(skip('2026/12/29', 1, noon(2026, 12, 30)) === false, 'intervalDays=1 → 退化为每日（不拦）');
  ok(skip('2026/12/29', 3, noon(2026, 12, 31)) === true, 'intervalDays=3：差 2 天 → 跳过');
  ok(skip('2026/12/29', 3, noon(2027, 1, 1)) === false, 'intervalDays=3：差 3 天 → 放行');
  ok(skip('2026/12/29', undefined, noon(2026, 12, 30)) === false, 'intervalDays 缺失 → 不拦');

  console.log('== stub-test-ddl-interval · nextBroadcastMoment（下次真实播报时点，v150） ==');
  const nbm = cronMod.nextBroadcastMoment;
  const sameMoment = (d, y, m, day, hh, mm) => d.getTime() === new Date(y, m - 1, day, hh, mm, 0, 0).getTime();
  ok(sameMoment(nbm('2026/12/29', 2, '0 5 12 * * *', new Date(2026, 11, 29, 12, 10)), 2026, 12, 31, 12, 5), '当天已播过 → 顺延跳过 12/30，下次 12/31 12:05');
  ok(sameMoment(nbm('2026/12/27', 2, '0 5 12 * * *', new Date(2026, 11, 29, 12, 0)), 2026, 12, 29, 12, 5), '间隔已满且未到今日时点 → 今天 12:05');
  ok(sameMoment(nbm('2026/12/28', 2, '0 5 12 * * *', new Date(2026, 11, 28, 13, 0)), 2026, 12, 30, 12, 5), '当天已播 → 次日候选被闸门跳过 → 顺延到 12/30');
  ok(sameMoment(nbm(null, 2, '0 5 12 * * *', new Date(2026, 11, 29, 12, 10)), 2026, 12, 30, 12, 5), '无记录 → 下一个 12:05（不拦）');
  ok(sameMoment(nbm('2026/12/29', 1, '0 5 12 * * *', new Date(2026, 11, 29, 12, 10)), 2026, 12, 30, 12, 5), 'intervalDays=1 → 次日正常');

  console.log('== stub-test-ddl-interval · config.cron.intervalDays（默认 2 + env 可配） ==');
  const configPath = require.resolve(path.join(SERVER_ROOT, 'src', 'config.js'));
  const loadCronConfig = () => { delete require.cache[configPath]; return require(configPath).cron; };
  delete process.env.DDL_BROADCAST_INTERVAL_DAYS;
  ok(loadCronConfig().intervalDays === 2, '默认 intervalDays=2（两天一次）');
  process.env.DDL_BROADCAST_INTERVAL_DAYS = '3';
  ok(loadCronConfig().intervalDays === 3, 'DDL_BROADCAST_INTERVAL_DAYS=3 生效');
  process.env.DDL_BROADCAST_INTERVAL_DAYS = 'abc';
  ok(loadCronConfig().intervalDays === 2, '非法值回落默认 2');
  process.env.DDL_BROADCAST_INTERVAL_DAYS = '0';
  ok(loadCronConfig().intervalDays === 2, '0 不合法回落默认 2');
  process.env.DDL_BROADCAST_INTERVAL_DAYS = '1';
  ok(loadCronConfig().intervalDays === 1, '显式 1 = 每天播报（可回退）');
  delete process.env.DDL_BROADCAST_INTERVAL_DAYS;

  console.log('== stub-test-ddl-interval · 定时触发接线（不足间隔跳过 / 满间隔进 gateTask） ==');
  process.env.BROADCAST_STATE_FILE = STATE_FILE;
  process.env.PRIORITY_AUTO_ENABLED = '0';

  function inject(requestPath, exports) {
    const resolved = require.resolve(requestPath);
    const m = new Module(resolved, null);
    m.filename = resolved;
    m.exports = exports;
    m.loaded = true;
    require.cache[resolved] = m;
  }
  const scheduled = [];
  inject(require.resolve('node-cron', { paths: [SERVER_ROOT] }), {
    schedule: (expr, cb, opts) => { scheduled.push({ expr, cb, opts }); return { stop() {} }; },
  });
  const gateCalls = [];
  inject(path.join(SERVER_ROOT, 'src', 'utils', 'quietHours.js'), {
    inQuietHours: () => false,
    nextQuietEnd: () => null,
    quietWindowDesc: () => '02:00–09:00',
    shanghaiStamp: () => '2026/12/29',
    gateTask: (name, stamp, fn, label) => { gateCalls.push({ name, label }); return Promise.resolve(); },
    gatePayload: () => Promise.resolve(),
    registerTask: () => {},
    registerPayloadHandler: () => {},
    initQuietHoursFlush: () => {},
    getStatus: () => ({}),
    runFlush: () => {},
  });

  // 重新加载 config：拿到 PRIORITY_AUTO_ENABLED=0（startCronJobs 不触发重算网络调用）
  // 与默认 intervalDays=2
  delete require.cache[configPath];
  require(configPath);

  const cronIndexPath = require.resolve(path.join(SERVER_ROOT, 'src', 'cron', 'index.js'));
  const freshCron = (state) => {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state), 'utf-8');
    delete require.cache[cronIndexPath];
    return require(cronIndexPath);
  };
  const runDdlTrigger = (cronObj) => {
    scheduled.length = 0;
    cronObj.startCronJobs();
    const ddlEntry = scheduled.find((s) => s.expr === cronObj.getCronStatus().schedule);
    assert.ok(ddlEntry, 'DDL 播报定时任务已注册（schedule 命中 config.cron.schedule）');
    scheduled.length = 0;
    ddlEntry.cb();
  };

  {
    const cron = freshCron({ lastBroadcastDate: fmt(daysAgo(1)) });
    gateCalls.length = 0;
    runDdlTrigger(cron);
    ok(gateCalls.length === 0, '距上次 1 天 → 定时触发被跳过（不登记 gateTask）');
    ok(cron.getCronStatus().lastBroadcastDate === fmt(daysAgo(1)), 'cron-status 暴露 lastBroadcastDate');
    ok(cron.getCronStatus().intervalDays === 2, 'cron-status 暴露 intervalDays=2');
  }
  {
    const cron = freshCron({ lastBroadcastDate: fmt(daysAgo(2)) });
    gateCalls.length = 0;
    runDdlTrigger(cron);
    ok(gateCalls.length === 1 && gateCalls[0].name === 'ddl_broadcast', '距上次 2 天 → 进 gateTask(ddl_broadcast) 正常播报');
  }
  {
    const cron = freshCron({ lastBroadcastDate: fmt(daysAgo(0)) });
    gateCalls.length = 0;
    runDdlTrigger(cron);
    ok(gateCalls.length === 0, '当天已播报（同日触发）→ 跳过');
  }
  {
    const cron = freshCron({});
    gateCalls.length = 0;
    runDdlTrigger(cron);
    ok(gateCalls.length === 1 && gateCalls[0].name === 'ddl_broadcast', '无播报记录（首跑）→ 正常进 gateTask 播报');
  }

  try { fs.existsSync(STATE_FILE) && fs.unlinkSync(STATE_FILE); } catch { /* 清理失败不影响结论 */ }
  console.log(`\n结果：${pass} 通过 / 0 失败`);
  process.exit(0);
})().catch((err) => {
  console.error('❌ 测试失败:', err);
  try { fs.existsSync(STATE_FILE) && fs.unlinkSync(STATE_FILE); } catch { /* 清理失败不影响报错 */ }
  process.exit(1);
});
