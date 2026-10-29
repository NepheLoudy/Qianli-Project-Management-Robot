const fs = require('fs');
const path = require('path');
const bitableApi = require('../feishu/bitable');
const config = require('../config');
const client = require('../feishu/client');

const KEYWORDS_CONFIG_PATH = path.join(__dirname, '../config/keywords.json');
const TABLE_ID = () => config.bitable.keywordTableId;

const processedMessageIds = new Set();

// 「全部发言」父记录 ID 内存缓存：避免每条群消息都全量分页扫描整表找父记录
//（发言表随时间无限增长，逐条扫表会越来越慢直至触发限流）。父记录被删时由写入失败路径清缓存重扫。
let cachedAllSpeechParentId = '';

function loadKeywordsConfig() {
  try {
    const data = fs.readFileSync(KEYWORDS_CONFIG_PATH, 'utf-8');
    return JSON.parse(data);
  } catch (err) {
    console.error('加载关键词配置失败:', err.message);
    return { enabled: false, keywords: [] };
  }
}

// 话题清单归一化：去 #、去空白；「#步兵」与「步兵」等价
function normalizeTopics(keywords) {
  if (!Array.isArray(keywords)) return [];
  return keywords
    .map(k => String(k || '').trim().replace(/^#/, ''))
    .filter(Boolean);
}

// 论坛帖子判定（指南 v1.0.0：#话题 开头，话题后跟空格/换行才算）：
// 返回 { topic, content } 或 null。话题词必须整段命中——「#步兵 冲鸭」算、「#步兵冲鸭」不算。
function matchTopic(text, topics) {
  if (!text || topics.length === 0) return null;
  const m = text.match(/^#(\S+)([\s\S]*)$/);
  if (!m) return null;
  const token = m[1];
  if (!topics.includes(token)) return null;
  return { topic: token, content: m[2].trim() };
}

// 全群特例话题（2026-10-12）：这些话题不限于 KEYWORD_CHAT_ID 目标群，任意群命中都放行落表。
// 仍要求「#话题 + 空格/换行」开头；正文与图片须在同一条消息里（富文本帖）才一并入库。
const GLOBAL_TOPICS = ['小贴士'];

// 判定一条消息是否命中全群特例话题：命中返回 { topic, content }，否则 null
function matchGlobalScopeTopic(message) {
  try {
    const kwConfig = loadKeywordsConfig();
    if (!kwConfig.enabled) return null;
    const topics = normalizeTopics(kwConfig.keywords);
    if (topics.length === 0) return null;
    const post = matchTopic(extractTextContent(message), topics);
    return post && GLOBAL_TOPICS.includes(post.topic) ? post : null;
  } catch (err) {
    return null;
  }
}

// 关键词监听作用域闸门：未配 KEYWORD_CHAT_ID=全群；配置后仅目标群，
// 全群特例话题（#小贴士）在任意群放行（供事件订阅层在进服务前分流）
function inKeywordScope(chatId, message) {
  if (!config.keyword.chatId || chatId === config.keyword.chatId) return true;
  return !!matchGlobalScopeTopic(message);
}

function extractKeywords(text, keywordList) {
  if (!text || !keywordList || keywordList.length === 0) {
    return [];
  }

  const found = [];
  for (const keyword of keywordList) {
    if (text.includes(keyword)) {
      found.push(keyword);
    }
  }
  return found;
}

function extractContentAfterKeyword(text, keyword) {
  if (!text || !keyword) return text || '';
  const idx = text.indexOf(keyword);
  if (idx === -1) return text;
  let after = text.substring(idx + keyword.length);
  after = after.replace(/^[\s\n\r]+/, '');
  return after || text;
}

function extractTextContent(message) {
  if (!message || !message.content) return '';

  try {
    const content = typeof message.content === 'string'
      ? JSON.parse(message.content)
      : message.content;

    const msgType = message.msg_type || message.message_type;

    if (msgType === 'text') {
      return content.text || '';
    }

    if (msgType === 'post') {
      let text = '';
      const zhCn = content.zh_cn || content.post?.zh_cn;
      const postContent = (zhCn && zhCn.content) ? zhCn.content : content.content;
      if (postContent && Array.isArray(postContent)) {
        for (const line of postContent) {
          for (const item of line) {
            if (item.tag === 'text') {
              text += item.text;
            }
          }
          text += '\n';
        }
      }
      return text;
    }

    if (msgType === 'share_chat') {
      const title = content.title || content.chat_name || '';
      const description = content.description || '';
      return `${title} ${description}`;
    }

    if (msgType === 'share_calendar') {
      const title = content.title || '';
      const description = content.description || '';
      const agenda = content.agenda || '';
      return `${title} ${description} ${agenda}`;
    }

    if (msgType === 'calendar_event') {
      const title = content.title || '';
      const description = content.description || '';
      return `${title} ${description}`;
    }

    if (msgType === 'interactive') {
      let text = '';
      const card = content.card || {};
      const header = card.header || {};
      const headerTitle = header.title || {};
      text += headerTitle.content || '';
      const elements = card.elements || [];
      for (const element of elements) {
        if (element.tag === 'div') {
          const fields = element.fields || [];
          for (const field of fields) {
            const fieldText = field.text || {};
            text += fieldText.content || '';
          }
        }
      }
      return text;
    }

    return '';
  } catch (err) {
    console.error('解析消息内容失败:', err.message);
    return '';
  }
}

function extractImageKeys(message) {
  const imageKeys = [];

  try {
    if (!message || !message.content) return imageKeys;

    const content = typeof message.content === 'string'
      ? JSON.parse(message.content)
      : message.content;

    const msgType = message.msg_type || message.message_type;

    if (msgType === 'image') {
      if (content.image_key) {
        imageKeys.push(content.image_key);
      }
    }

    if (msgType === 'post') {
      const zhCn = content.zh_cn || content.post?.zh_cn;
      const postContent = (zhCn && zhCn.content) ? zhCn.content : content.content;
      if (postContent && Array.isArray(postContent)) {
        for (const line of postContent) {
          for (const item of line) {
            if (item.tag === 'img' && item.image_key) {
              imageKeys.push(item.image_key);
            }
          }
        }
      }
    }
  } catch (err) {
    console.error('提取图片失败:', err.message);
  }

  return imageKeys;
}

async function getUserName(userId) {
  try {
    const res = await client.requestAPI(
      'GET',
      `/contact/v3/users/${userId}`
    );

    if (res.code === 0 && res.data && res.data.user) {
      return res.data.user.name || userId;
    }
    return userId;
  } catch (err) {
    console.error('获取用户名失败:', err.message);
    return userId;
  }
}

async function findOrCreateKeywordParent(groupName) {
  if (groupName === '全部发言' && cachedAllSpeechParentId) {
    return cachedAllSpeechParentId;
  }

  const tableId = TABLE_ID();

  const allRecords = await bitableApi.getAllRecords(tableId);
  for (const record of allRecords) {
    const f = record.fields;
    const groupValue = f['组别'];
    let groupText = '';
    if (typeof groupValue === 'string') {
      groupText = groupValue;
    } else if (groupValue && typeof groupValue === 'object') {
      if (groupValue.text) groupText = groupValue.text;
      else if (Array.isArray(groupValue) && groupValue.length > 0 && groupValue[0]?.text) {
        groupText = groupValue[0].text;
      }
    }

    if (groupText === groupName) {
      const rawParentId = f.parentId || f.parent_id;
      let hasParent = false;
      if (rawParentId && Array.isArray(rawParentId) && rawParentId.length > 0) {
        const first = rawParentId[0];
        if (first && (first.record_ids || first.record_id || first.id || first.text)) {
          hasParent = true;
        }
      }
      if (!hasParent) {
        console.log(`[关键词监听] 找到已有父记录: ${groupName} (${record.record_id})`);
        if (groupName === '全部发言') cachedAllSpeechParentId = record.record_id;
        return record.record_id;
      }
    }
  }

  const parentFields = {
    组别: groupName,
  };

  const record = await bitableApi.createRecord(tableId, parentFields);
  console.log(`[关键词监听] 已创建关键词父记录: ${groupName} (${record.record_id})`);
  if (groupName === '全部发言') cachedAllSpeechParentId = record.record_id;
  return record.record_id;
}

// 写入子记录：失败时若非请求体问题（如父记录被手动删除），清父缓存重扫一次再试
async function createChildRecord(childFields) {
  const parentRecordId = await findOrCreateKeywordParent('全部发言');
  childFields['parentId'] = [parentRecordId];

  try {
    return await bitableApi.createRecord(TABLE_ID(), childFields);
  } catch (err) {
    if (/WrongRequestBody/.test(err.message)) {
      // 字段值本身非法（带图消息的 image_key 不是附件 file_token），重试无用，交由上层降级
      throw err;
    }
    console.warn('[关键词监听] 写入失败，清父记录缓存重扫后重试:', err.message);
    cachedAllSpeechParentId = '';
    const freshParentId = await findOrCreateKeywordParent('全部发言');
    childFields['parentId'] = [freshParentId];
    return bitableApi.createRecord(TABLE_ID(), childFields);
  }
}

// 把 IM 消息图片转存为可入库的附件 file_token：下载消息图片 → 重新上传多维表格。
// IM 的 image_key 不能直接作附件 file_token（飞书限制）。单张失败只跳过该张
//（权限未开通/网络抖动不阻塞发言入库），全部失败 = 无图记录。
async function resolveImageFileTokens(imageKeys, messageId) {
  const fileTokens = [];
  for (let i = 0; i < imageKeys.length && i < 9; i++) {
    try {
      const buf = await client.downloadImage(messageId, imageKeys[i]);
      const token = await client.uploadMediaToBitable(buf, `kw_${messageId || Date.now()}_${i}.jpg`);
      fileTokens.push(token);
    } catch (err) {
      console.warn(`[关键词监听] 图片转存失败，跳过该张 (image_key: ${imageKeys[i]}):`, err.message);
    }
  }
  if (imageKeys.length > 9) {
    console.warn(`[关键词监听] 单条消息图片 ${imageKeys.length} 张，仅转存前 9 张`);
  }
  return fileTokens;
}

async function processMessageEvent(event) {
  const kwConfig = loadKeywordsConfig();
  if (!kwConfig.enabled) {
    return { skipped: true, reason: '关键词监听已关闭 (keywords.enabled=false)' };
  }
  const topics = normalizeTopics(kwConfig.keywords);
  // 话题清单被清空视为误配置：兜底回全量记录并大声告警，防论坛静默停摆（停记录请用 enabled=false）
  if (topics.length === 0) {
    console.warn('[关键词监听] 话题清单为空，兜底回全量记录模式——请检查 keywords.json');
  }

  // 其他应用/机器人发出的消息不触发（防机器人播报卡被记入论坛/全部发言表、应用间互答；同 autoReplyService 口径）
  if (event.sender?.sender_type === 'app') {
    return { skipped: true, reason: '应用消息跳过' };
  }

  const message = event.message;
  if (!message) {
    return { skipped: true, reason: '无消息内容' };
  }

  if (processedMessageIds.has(message.message_id)) {
    console.log('[关键词监听] 跳过重复消息:', message.message_id);
    return { skipped: true, reason: '重复消息' };
  }
  processedMessageIds.add(message.message_id);
  if (processedMessageIds.size > 1000) {
    const firstKey = processedMessageIds.values().next().value;
    processedMessageIds.delete(firstKey);
  }

  const text = extractTextContent(message);

  // 论坛迭代（v125）：仅记录「#话题 + 空格/换行」开头的帖子（对齐论坛机器人使用指南 v1.0.0）
  const post = topics.length > 0 ? matchTopic(text, topics) : null;
  if (topics.length > 0 && !post) {
    console.log('[关键词监听] 非#话题帖子，跳过记录:', text.slice(0, 50));
    return { skipped: true, reason: '非#话题帖子（仅记录 #话题 开头帖子）' };
  }

  console.log('[关键词监听] 消息文本:', text);

  const chatId = message.chat_id;
  const messageId = message.message_id;
  const senderId = event.sender?.sender_id?.open_id || event.sender?.sender_id?.user_id || '';
  const sendTime = message.create_time
    ? Number(message.create_time)
    : Date.now();

  const imageKeys = extractImageKeys(message);

  const childFields = {
    组别: '全部发言',
    // 帖子模式：消息内容存去掉话题前缀的正文（话题单列「话题」字段，拼回即原帖）
    消息内容: post ? (post.content || '(无正文)') : (text || '(无文本内容)'),
  };

  if (post) {
    childFields['话题'] = post.topic;
  }

  try {
    if (sendTime) {
      childFields['时间'] = sendTime;
    }

    if (senderId) {
      childFields['发送人'] = [{ id: senderId }];
    }

    if (imageKeys.length > 0) {
      const fileTokens = await resolveImageFileTokens(imageKeys, messageId);
      if (fileTokens.length > 0) {
        childFields['图片'] = fileTokens.map(token => ({ file_token: token }));
      }
    }

    let childRecord;
    // 可降级字段（按序剥离）：图片（image_key 非附件 file_token）、话题（线上表未建「话题」字段的部署窗口期）。
    // 任一字段写失败只剥该字段重写，保住正文/时间/发送人；基础字段（组别/消息内容/时间/发送人）失败不剥，直接抛
    for (;;) {
      try {
        childRecord = await createChildRecord(childFields);
        break;
      } catch (err) {
        const fallbackField = ['图片', '话题'].find(f => childFields[f] !== undefined);
        if (!fallbackField) {
          throw err;
        }
        console.warn(`[关键词监听] 字段「${fallbackField}」写入失败，降级去除重写:`, err.message);
        delete childFields[fallbackField];
      }
    }

    console.log(`[关键词监听] 已记录${post ? `帖子(#${post.topic})` : '发言'} - 用户:${senderId} (父记录: ${childFields['parentId'][0]})`);

    return {
      matched: true,
      keywords: post ? [post.topic] : ['全部发言'],
      topic: post ? post.topic : '',
      sender: senderId,
      results: [{
        keyword: post ? post.topic : '全部发言',
        success: true,
        parentRecordId: childFields['parentId'][0],
        childRecordId: childRecord.record_id,
      }],
    };
  } catch (err) {
    console.error('[关键词监听] 写入多维表格失败:', err.message);
    console.error('[关键词监听] 写入的字段:', Object.keys(childFields));
    return {
      matched: true,
      keywords: post ? [post.topic] : ['全部发言'],
      topic: post ? post.topic : '',
      sender: senderId,
      results: [{
        keyword: post ? post.topic : '全部发言',
        success: false,
        error: err.message,
      }],
    };
  }
}

async function getKeywordRecords(params = {}) {
  if (!config.bitable.keywordTableId) {
    throw new Error('未配置关键词监听表格 ID');
  }
  return bitableApi.listRecords(config.bitable.keywordTableId, params);
}

function parseParentId(rawParentId) {
  let parentId = '';
  if (rawParentId) {
    if (typeof rawParentId === 'string') {
      parentId = rawParentId;
    } else if (Array.isArray(rawParentId)) {
      const first = rawParentId[0];
      if (first) {
        if (Array.isArray(first.record_ids) && first.record_ids.length > 0) {
          parentId = first.record_ids[0];
        } else if (typeof first.text === 'string') {
          parentId = first.text;
        } else if (typeof first === 'string') {
          parentId = first;
        }
      }
    } else if (typeof rawParentId === 'object') {
      if (Array.isArray(rawParentId.record_ids) && rawParentId.record_ids.length > 0) {
        parentId = rawParentId.record_ids[0];
      } else if (typeof rawParentId.text === 'string') {
        parentId = rawParentId.text;
      }
    }
  }
  return parentId;
}

function buildKeywordHierarchy(records) {
  const recordMap = new Map();
  const rootRecords = [];

  records.forEach(r => {
    const parentId = parseParentId(r.fields?.parentId || r.fields?.parent_id);
    recordMap.set(r.record_id, { ...r, children: [], parentId });
  });

  records.forEach(r => {
    const record = recordMap.get(r.record_id);
    if (record.parentId && recordMap.has(record.parentId)) {
      recordMap.get(record.parentId).children.push(record);
    } else {
      rootRecords.push(record);
    }
  });

  return rootRecords;
}

async function getKeywordRecordsWithHierarchy(params = {}) {
  const result = await getKeywordRecords(params);
  const hierarchy = buildKeywordHierarchy(result.items);
  return {
    ...result,
    items: hierarchy,
  };
}

module.exports = {
  loadKeywordsConfig,
  normalizeTopics,
  matchTopic,
  GLOBAL_TOPICS,
  matchGlobalScopeTopic,
  inKeywordScope,
  extractKeywords,
  extractTextContent,
  extractImageKeys,
  processMessageEvent,
  getKeywordRecords,
  getKeywordRecordsWithHierarchy,
  buildKeywordHierarchy,
};
