/**
 * 统一部署脚本：一条命令完成「代码进 Git + 配置进部署目标 + 部署」
 *
 * 用法：
 *   npm run push "提交说明"   提交并部署
 *   npm run push              使用默认提交说明 "update: 代码更新"
 *
 * 流程：
 *   [1/4] 代码提交推送到 GitHub（失败则标记，稍后改走 SFTP 直传）
 *   [2/4] 部署代码到部署目标（git push 成功走 git fetch，失败走 SFTP 打包直传）
 *   [3/4] 上传 server/.env 到部署目标（含飞书密钥，只单独进部署目标，绝不进 git）
 *   [4/4] npm install + 重启服务
 *
 * 部署目标连接配置从 server/.env 读取（DEPLOY_HOST/DEPLOY_PORT/DEPLOY_USER/DEPLOY_PASSWORD），脚本不存任何密钥。
 */
const { spawnSync } = require('child_process');
const { Client } = require('ssh2');
const os = require('os');
const path = require('path');

// 轻量读取 server/.env 中的 DEPLOY_* 配置（根目录无 dotenv 依赖，不额外安装）
const envText = require('fs').readFileSync(path.join(__dirname, 'server', '.env'), 'utf8');
// ---------- [0] 部署前测试闸门（2026-09-13 R4）：测试不过不部署；SKIP_TESTS=1 可跳过 ----------
function runTestGate() {
  if (process.env.SKIP_TESTS === '1') {
    console.log('SKIP_TESTS=1，跳过部署前测试');
    return true;
  }
  const { spawnSync } = require('child_process');
  // 全量桩闸门（2026-09-13 R4 引入；2026-09-22 起全量化）：自动发现 server/scripts/stub-test-*.js，
  // 排序稳定保证命令可复现；新增套件自动入闸，不再逐套手工挂清单
  // （2026-09-25 修复：手工清单漏挂 stub-test-approval-take.js）
  const suites = require('fs').readdirSync(path.join(__dirname, 'server', 'scripts'))
    .filter(f => /^stub-test-.+\.js$/.test(f))
    .sort()
    .map(f => `node server/scripts/${f}`)
    .join(' && ');
  if (!suites) { console.log('[测试闸门] 未发现 stub-test-*.js，跳过'); return true; }
  console.log('[测试闸门] 运行:', suites);
  const r = spawnSync(suites, { shell: true, stdio: 'inherit', cwd: __dirname });
  if (r.status !== 0) {
    console.error('部署前测试未通过（SKIP_TESTS=1 可跳过），中止部署');
    return false;
  }
  console.log('[测试闸门] 通过');
  return true;
}
if (!runTestGate()) process.exit(1);
for (const line of envText.split('\n')) {
  const m = line.match(/^\s*(DEPLOY_[A-Z_]+)\s*=\s*(.*)\s*$/);
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].trim();
}

const commitMessage = process.argv[2] || 'update: 代码更新';
const TAR_NAME = 'knowledge-tracker-deploy.tar.gz';
// 打包时用相对文件名 + cwd 指向临时目录，避免 Windows GNU tar 把 "C:" 当远程主机
const TAR_LOCAL = path.join(os.tmpdir(), TAR_NAME);
const TAR_REMOTE = '/c/qianli/' + TAR_NAME;
const TAR_REMOTE_WIN = 'C:/qianli/' + TAR_NAME;
const REMOTE_DIR = '/c/qianli/opt/knowledge-tracker';
const REMOTE_DIR_WIN = 'C:/qianli/opt/knowledge-tracker';
const GIT_REMOTE = 'https://github.com/NepheLoudy/Qianli-Project-Management-Robot.git';
const PM2_NAME = 'knowledge-tracker';

const deployConfig = {
  host: process.env.DEPLOY_HOST,
  port: Number(process.env.DEPLOY_PORT || 22),
  username: process.env.DEPLOY_USER,
  password: process.env.DEPLOY_PASSWORD,
};
if (!deployConfig.host || !deployConfig.password) {
  console.error('缺少部署配置：请在 server/.env 中配置 DEPLOY_HOST/DEPLOY_PORT/DEPLOY_USER/DEPLOY_PASSWORD');
  process.exit(1);
}

// ============ [0/4] 关键词回答表.xlsx → autoReplies(.Mention).json 同步 ============
// 同一 xlsx 的两张工作表（「关键词回答」/「@触发回答」）各转各的 JSON
try {
  const { syncAllTables } = require('./scripts/syncAutoReplies');
  for (const r of syncAllTables()) {
    if (r.reason) {
      console.log(`ⓘ ${r.label}：${r.reason}`);
    } else if (r.changed) {
      console.log(`✓ ${r.label} → ${path.basename(r.jsonPath)} 已同步（${r.count} 条规则）`);
    } else {
      console.log(`✓ ${r.label} 无变化（当前 ${r.count} 条规则）`);
    }
  }
} catch (err) {
  // 同步失败不阻断部署，沿用现有 JSON
  console.warn('⚠ 关键词回答表同步失败，沿用现有 JSON:', err.message);
}

// ============ [0/4] 抽奖配置表.xlsx → lottery.json 同步（同口径：失败不阻断部署） ============
try {
  const { syncLottery } = require('./scripts/syncLottery');
  const r = syncLottery();
  if (r.reason) {
    console.log(`ⓘ ${r.label}：${r.reason}`);
  } else if (r.changed) {
    console.log(`✓ ${r.label} → ${path.basename(r.jsonPath)} 已同步（${r.count} 条触发规则）`);
  } else {
    console.log(`✓ ${r.label} 无变化（当前 ${r.count} 条触发规则）`);
  }
} catch (err) {
  console.warn('⚠ 抽奖配置表同步失败，沿用现有 JSON:', err.message);
}

// ============ [1/4] 代码提交推送到 GitHub ============
console.log('========== [1/4] 代码提交推送到 GitHub ==========');

const add = spawnSync('git', ['add', '-A'], { stdio: 'inherit' });
if (add.status !== 0) {
  console.error('git add 失败');
  process.exit(1);
}

const hasChanges = spawnSync('git', ['diff', '--cached', '--quiet']).status !== 0;
if (hasChanges) {
  const commit = spawnSync('git', ['commit', '-m', commitMessage], { stdio: 'inherit' });
  if (commit.status !== 0) {
    console.error('git commit 失败');
    process.exit(1);
  }
} else {
  console.log('(无待提交改动，跳过 commit)');
}

const push = spawnSync('git', ['push'], { stdio: 'inherit' });
const gitPushed = push.status === 0;
if (gitPushed) {
  console.log('✓ git push 成功，部署目标将通过 git fetch 拉取代码');
} else {
  console.log('⚠ git push 失败（本地无法访问 GitHub 443），改用 SFTP 直传代码到部署目标');
}

// ============ 连接部署目标 ============
console.log('\n========== [2/4] 连接部署目标 部署代码 ==========');

const conn = new Client();

conn.on('ready', () => {
  console.log('SSH 连接成功');
  deployCode().catch((err) => { console.error('部署失败:', err.message); conn.end(); process.exit(1); });
});

// 执行命令并返回退出码（不中断流程，便于降级处理）
function execCode(cmd) {
  return new Promise((resolve) => {
    console.log('>', cmd);
    conn.exec(cmd, (err, stream) => {
      if (err) { console.error('执行失败:', err.message); resolve(-1); return; }
      stream.on('data', (d) => process.stdout.write(d.toString()));
      stream.stderr.on('data', (d) => process.stderr.write(d.toString()));
      stream.on('close', (code) => resolve(code));
    });
  });
}

// 2026-11-05 tearingDown 守卫（全量审查 P2）：conn.end() 主动收尾后服务端 RST 回包会把成功部署
// 误报成失败退出码 1——主动收尾后的连接错误按已知误报忽略，不再自证失败
let tearingDown = false;
const _connEnd = conn.end.bind(conn);
conn.end = (...args) => { tearingDown = true; return _connEnd(...args); };
conn.on('error', (err) => {
  if (tearingDown) {
    console.log('SSH 收尾连接已关闭（' + err.message + '）——部署流程已正常走完，按已知误报忽略');
    process.exit(0);
  }
  console.error('SSH 连接失败:', err.message);
  process.exit(1);
});

// 执行单条命令（成功回调 cb）
function exec(cmd, cb) {
  console.log('>', cmd);
  conn.exec(cmd, (err, stream) => {
    if (err) {
      console.error('执行失败:', err.message);
      conn.end();
      process.exit(1);
    }
    stream.on('data', (d) => process.stdout.write(d.toString()));
    stream.stderr.on('data', (d) => process.stderr.write(d.toString()));
    stream.on('close', (code) => {
      if (code !== 0) {
        console.error(`命令失败 (退出码 ${code})`);
        conn.end();
        process.exit(code);
      }
      cb();
    });
  });
}

// 部署代码（git 或 SFTP 两种方式）
async function deployCode() {
  if (gitPushed) {
    const cmd = 'cd ' + REMOTE_DIR + ' && '
      + 'if [ ! -d .git ]; then git init; fi; '
      + 'git remote set-url origin ' + GIT_REMOTE + ' 2>/dev/null || git remote add origin ' + GIT_REMOTE + '; '
      + 'git fetch origin main && git reset --hard origin/main';
    const code = await execCode(cmd);
    if (code === 0) return npmInstall();
    console.log('⚠ 部署目标拉取 GitHub 失败（部署目标网络不通），改用 SFTP 直传代码');
  }
  {
    // SFTP 直传：只打包 server/ 子目录（部署目标上仅运行 server）
    console.log('本地打包 server 代码...');
    const pack = spawnSync('tar', [
      '-czf', TAR_NAME,
      '--exclude=node_modules',
      '--exclude=.git',
      '--exclude=.env',
      // 本地私有环境覆盖（.env 上传单独走 SFTP，2026-09-27 补洞；打包根=server/）
      '--exclude=.env.local',
      '--exclude=.env.*.local',
      '--exclude=server/src/config/autoReplies.local.json',
      '--exclude=server/src/config/autoRepliesMention.local.json',
      '--exclude=server/src/config/lottery.local.json',
      '--exclude=logs',
      '--exclude=*.log',
      '--exclude=' + TAR_NAME,
      '-C', path.join(__dirname, 'server'),
      '.',
    ], { stdio: 'inherit', cwd: os.tmpdir() });
    if (pack.status !== 0) {
      console.error('打包失败');
      conn.end();
      process.exit(1);
    }

    conn.sftp((err, sftp) => {
      if (err) {
        console.error('SFTP 失败:', err.message);
        conn.end();
        process.exit(1);
      }
      console.log('上传代码包到部署目标...');
      sftp.fastPut(TAR_LOCAL, TAR_REMOTE_WIN, (err2) => {
        if (err2) {
          console.error('代码上传失败:', err2.message);
          conn.end();
          process.exit(1);
        }
        console.log('✓ 代码包已上传');
        // 只清空 server/ 子目录，保留仓库根（便于后续 git fetch 恢复）
        const cmd = 'rm -rf ' + REMOTE_DIR + '/server/.git ' + REMOTE_DIR + '/server/* ' + REMOTE_DIR + '/server/.[!.]* 2>/dev/null || true; '
          + 'tar -xzf ' + TAR_REMOTE + ' -C ' + REMOTE_DIR + '/server';
        exec(cmd, () => npmInstall());
      });
    });
  }
}

// npm install
function npmInstall() {
  console.log('\n安装依赖...');
  exec('cd ' + REMOTE_DIR + '/server && npm install --production', () => uploadEnv());
}

// ============ [3/4] 上传 .env ============
function uploadEnv() {
  console.log('\n========== [3/4] 上传 .env 到部署目标 ==========');
  conn.sftp((err, sftp) => {
    if (err) {
      console.error('SFTP 失败:', err.message);
      conn.end();
      process.exit(1);
    }
    sftp.fastPut(path.join(__dirname, 'server', '.env'), REMOTE_DIR_WIN + '/server/.env', (err2) => {
      if (err2) {
        console.error('.env 上传失败:', err2.message);
        conn.end();
        process.exit(1);
      }
      console.log('✓ server/.env 已上传到部署目标（含飞书密钥，仅存于部署目标）');
      uploadPrivateConfigs(sftp);
    });
  });
}

// 关键词回答私有覆盖（含真实成员姓名，不进 git；git 路径部署仓库里没有，必须显式 SFTP）。
// 【运行时数据保护】权威编辑路径在部署目标侧（运维台定制窗口直写 .local.json），本地是种子：
// 上传前先备份部署目标现网版本；本地条目数少于现网时跳过上传（PUSH_FORCE_PRIVATE=1 强制覆盖）。
const PRIVATE_DATA_DIR = '/c/home/qianli/knowledge-tracker-data';
const PRIVATE_DATA_DIR_WIN = 'C:/home/qianli/knowledge-tracker-data';

function countEntries(content) {
  if (!content || !content.trim()) return 0;
  try {
    const obj = JSON.parse(content);
    const arrays = Object.values(obj).filter((v) => Array.isArray(v));
    if (arrays.length) return arrays.reduce((sum, a) => sum + a.length, 0);
    return Object.keys(obj).length;
  } catch {
    return Math.floor(content.length / 100);
  }
}

function uploadPrivateConfigs(sftp) {
  // 私有覆盖清单：关键词回答表 + @触发回答表 + 抽奖配置（窗口热改写出的 .local.json，权威在部署目标侧）
  const files = [
    'server/src/config/autoReplies.local.json',
    'server/src/config/autoRepliesMention.local.json',
    'server/src/config/lottery.local.json',
  ];
  const next = (i) => {
    if (i >= files.length) return restart();
    uploadPrivateFile(sftp, files[i], () => next(i + 1));
  };
  next(0);
}

function uploadPrivateFile(sftp, relPath, done) {
  const label = path.basename(relPath);
  const localPath = path.join(__dirname, relPath);
  if (!require('fs').existsSync(localPath)) return done();
  const remotePath = REMOTE_DIR_WIN + '/' + relPath;
  sftp.readFile(remotePath, 'utf8', (err, remoteContent) => {
    const fs = require('fs');
    const localContent = fs.readFileSync(localPath, 'utf8');
    const remoteCount = err ? 0 : countEntries(remoteContent);
    const localCount = countEntries(localContent);

    const backupThen = (next) => {
      if (err || !remoteContent.trim() || remoteContent === localContent) return next();
      const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const backupPath = PRIVATE_DATA_DIR_WIN + '/backup/' + relPath.replace(/\//g, '_') + '.' + ts + '.bak';
      return exec('mkdir -p ' + PRIVATE_DATA_DIR + '/backup', () => {
        sftp.writeFile(backupPath, remoteContent, (err3) => {
          if (err3) console.warn(`⚠ ${label} 现网备份失败（继续上传）:`, err3.message);
          else console.log(`✓ 现网版本已备份: ${backupPath}`);
          next();
        });
      });
    };

    if (remoteCount > localCount && process.env.PUSH_FORCE_PRIVATE !== '1') {
      console.warn(`⚠ [私有配置保护] 跳过 ${label} 上传：本地 ${localCount} 条 < 部署目标现网 ${remoteCount} 条（本地种子过期，权威在部署目标侧）。`);
      console.warn('  确认要用本地覆盖请设 PUSH_FORCE_PRIVATE=1 重跑；部署目标现网内容已回填本地以防丢失。');
      fs.writeFileSync(localPath, remoteContent);
      return done();
    }
    backupThen(() => {
      sftp.fastPut(localPath, remotePath, (err2) => {
        if (err2) {
          console.error(`${label} 上传失败:`, err2.message);
          conn.end();
          process.exit(1);
        }
        console.log(`✓ ${label} 已上传到部署目标（私有配置，仅存于部署目标）`);
        done();
      });
    });
  });
}

// ============ [4/4] 重启服务 ============
const HEALTH_PORT = process.env.PORT || '3000';

function restart() {
  console.log('\n========== [4/4] 重启服务 ==========');
  const cmd = 'pm2 restart ' + PM2_NAME + ' --update-env 2>/dev/null || pm2 start ' + REMOTE_DIR + '/server/src/index.js --name ' + PM2_NAME + '; pm2 save';
  exec(cmd, () => healthCheck(0));
}

// 部署后健康检查（2026-10-04，approval-bot 同款）：重启后轮询 /api/health，防止
// 「部署成功但进程起不来」的静默故障（qrcode crash 循环同类）。6 次不就绪判失败。
function healthCheck(attempt) {
  const MAX_ATTEMPTS = 6;
  console.log(`健康检查 (${attempt + 1}/${MAX_ATTEMPTS}): localhost:${HEALTH_PORT}/api/health`);
  conn.exec(`sleep 3; curl -s -m 3 localhost:${HEALTH_PORT}/api/health`, (err, stream) => {
    if (err) { console.error('健康检查执行失败:', err.message); conn.end(); process.exit(1); }
    let out = '';
    stream.on('data', (d) => { out += d.toString(); });
    stream.on('close', () => {
      if (out.includes('"status":"ok"')) {
        console.log('✅ 健康检查通过:', out.trim().slice(0, 160));
        showStatus();
        return;
      }
      if (attempt + 1 >= MAX_ATTEMPTS) {
        console.error(`❌ 部署后健康检查失败（${MAX_ATTEMPTS} 次未就绪）——进程可能 crash 循环。`);
        console.error('   排查：ssh 上机后 pm2 logs ' + PM2_NAME + ' --err --lines 50；不要让机器人带病运行。');
        conn.end();
        process.exit(1);
      }
      healthCheck(attempt + 1);
    });
  });
}

function showStatus() {
  console.log('\n✅ 部署完成，服务状态：');
  conn.exec('pm2 list', (err, stream) => {
    if (err) { conn.end(); return; }
    stream.on('data', (d) => process.stdout.write(d.toString()));
    stream.on('close', () => conn.end());
  });
}

console.log('正在连接部署目标...');
conn.connect(deployConfig);
