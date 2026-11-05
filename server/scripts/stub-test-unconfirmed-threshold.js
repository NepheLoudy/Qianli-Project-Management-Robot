// unconfirmed 阈值单一真相源桩测（2026-11-05 全量审查批）：
// 优先级 = API 回传值（ticket-bot unclosed-by-group 增量回传）> ASSIGN_NUDGE_HOURS >
// TICKET_ASSIGN_NUDGE_HOURS（历史键，兼容保留）> 24h 默认。
const assert = require('assert');

// 1. 默认（无 env 无 API 值）= 24h
delete process.env.ASSIGN_NUDGE_HOURS;
delete process.env.TICKET_ASSIGN_NUDGE_HOURS;
let svc = require('../src/services/ticketCloseService');
svc._setApiUnconfirmedHours(null);
assert.strictEqual(svc.unconfirmedMinAgeMs(), 24 * 3600000, '无配置时应回落 24h 默认');

// 2. 历史键 TICKET_ASSIGN_NUDGE_HOURS 兼容
process.env.TICKET_ASSIGN_NUDGE_HOURS = '36';
svc = require('../src/services/ticketCloseService');
svc._setApiUnconfirmedHours(null);
assert.strictEqual(svc.unconfirmedMinAgeMs(), 36 * 3600000, '应回落历史键 TICKET_ASSIGN_NUDGE_HOURS');

// 3. 与 ticket-bot 同名键 ASSIGN_NUDGE_HOURS 优先于历史键
process.env.ASSIGN_NUDGE_HOURS = '30';
svc = require('../src/services/ticketCloseService');
svc._setApiUnconfirmedHours(null);
assert.strictEqual(svc.unconfirmedMinAgeMs(), 30 * 3600000, 'ASSIGN_NUDGE_HOURS 应优先于历史键');

// 4. API 回传值（真相源）压过一切 env
svc._setApiUnconfirmedHours(48);
assert.strictEqual(svc.unconfirmedMinAgeMs(), 48 * 3600000, 'API 回传值应为最高优先');

// 5. 非法/清空 API 值回落 env 口径
svc._setApiUnconfirmedHours(null);
assert.strictEqual(svc.unconfirmedMinAgeMs(), 30 * 3600000, 'API 值清空后应回落 env');

console.log('unconfirmed 阈值真相源桩测: 5 通过 / 0 失败');
