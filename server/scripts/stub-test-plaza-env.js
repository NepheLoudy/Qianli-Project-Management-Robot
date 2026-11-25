/**
 * hub plaza fail-closed 配置桩（2026-11-25 审查批）：config 纯 env 化回归锚
 * 覆盖：未配键=空串（fail-closed 停写）、设键即反映
 * 运行：node scripts/stub-test-plaza-env.js
 */
const assert = require('assert');
const path = require('path');

const configPath = path.join(__dirname, '..', 'src', 'config.js');

delete process.env.PLAZA_BITABLE_APP_TOKEN;
delete process.env.PLAZA_BITABLE_TABLE_ID;
delete require.cache[configPath];
let config = require(configPath);
assert.strictEqual(config.plaza.appToken, '', '未配 PLAZA_BITABLE_APP_TOKEN 应为空串（fail-closed 停写）');
assert.strictEqual(config.plaza.tableId, '', '未配 PLAZA_BITABLE_TABLE_ID 应为空串（fail-closed 停写）');

process.env.PLAZA_BITABLE_APP_TOKEN = 'app_stub_test';
process.env.PLAZA_BITABLE_TABLE_ID = 'tbl_stub_test';
delete require.cache[configPath];
config = require(configPath);
assert.strictEqual(config.plaza.appToken, 'app_stub_test', '设键后 config 反映');
assert.strictEqual(config.plaza.tableId, 'tbl_stub_test', '设键后 config 反映');

console.log('stub-test-plaza-env: 4 断言全过');
