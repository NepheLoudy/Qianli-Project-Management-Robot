const { requestAPI } = require('./client');
const config = require('../config');

const bitableApi = {
  appToken: config.bitable.appToken,

  async listRecords(tableId, params = {}) {
    const query = {};
    if (params.page_size) query.page_size = params.page_size;
    if (params.page_token) query.page_token = params.page_token;
    if (params.filter) query.filter = params.filter;
    if (params.sort) query.sort = JSON.stringify(params.sort);

    const res = await requestAPI(
      'GET',
      `/bitable/v1/apps/${this.appToken}/tables/${tableId}/records`,
      query
    );

    if (res.code !== 0) {
      throw new Error(`获取记录失败: ${res.msg}`);
    }

    return {
      items: res.data.items || [],
      pageToken: res.data.page_token || '',
      hasMore: res.data.has_more || false,
      total: res.data.total || 0,
    };
  },

  async getAllRecords(tableId, params = {}) {
    const allItems = [];
    let pageToken = '';

    do {
      const result = await this.listRecords(tableId, {
        ...params,
        page_size: 100,
        page_token: pageToken,
      });
      allItems.push(...result.items);
      pageToken = result.hasMore ? result.pageToken : '';
    } while (pageToken);

    return allItems;
  },

  // appToken 可选参数（2026-09-17）：不传用 config.bitable.appToken。
  // 动态广场等跨 base 写入此前传 config.plaza.appToken 无效（死配置，恰与项目表同 base 才没炸），
  // 现显式透传——把广场表指到别的 base 时不再静默写错地方
  async createRecord(tableId, fields, appToken) {
    const res = await requestAPI(
      'POST',
      `/bitable/v1/apps/${appToken || this.appToken}/tables/${tableId}/records`,
      {
        fields,
      }
    );

    if (res.code !== 0) {
      console.error('创建记录失败详细信息:', JSON.stringify(res));
      throw new Error(`创建记录失败: ${res.msg}`);
    }

    return res.data.record;
  },

  async batchCreateRecords(tableId, records) {
    const res = await requestAPI(
      'POST',
      `/bitable/v1/apps/${this.appToken}/tables/${tableId}/records/batch_create`,
      {
        records: records.map(fields => ({ fields })),
      }
    );

    if (res.code !== 0) {
      throw new Error(`批量创建记录失败: ${res.msg}`);
    }

    return res.data.records || [];
  },

  async updateRecord(tableId, recordId, fields) {
    const res = await requestAPI(
      'PUT',
      `/bitable/v1/apps/${this.appToken}/tables/${tableId}/records/${recordId}`,
      {
        fields,
      }
    );

    if (res.code !== 0) {
      throw new Error(`更新记录失败: ${res.msg}`);
    }

    return res.data.record;
  },

  // 批量更新（优先级每日重算用，2026-12-03）：飞书单次上限 500 条，
  // 保守按 100 条分片，避免大表一次请求被拒；
  // 分片中途失败时抛错带 writtenCount（已成功写入条数）——消费方据此做片粒度意图基准
  async batchUpdateRecords(tableId, records) {
    const out = [];
    let writtenCount = 0;
    for (let i = 0; i < records.length; i += 100) {
      const chunk = records.slice(i, i + 100);
      let res;
      try {
        res = await requestAPI(
          'POST',
          `/bitable/v1/apps/${this.appToken}/tables/${tableId}/records/batch_update`,
          { records: chunk }
        );
      } catch (err) {
        // 网络级失败（限频/超时）同样按片粒度带出已写入数
        throw Object.assign(err instanceof Error ? err : new Error(String(err)), { writtenCount });
      }
      if (res.code !== 0) {
        throw Object.assign(
          new Error(`批量更新记录失败: ${res.msg} (code: ${res.code})`),
          { writtenCount }
        );
      }
      writtenCount += chunk.length;
      out.push(...(res.data.records || []));
    }
    return out;
  },

  async deleteRecord(tableId, recordId) {
    const res = await requestAPI(
      'DELETE',
      `/bitable/v1/apps/${this.appToken}/tables/${tableId}/records/${recordId}`
    );

    if (res.code !== 0) {
      throw new Error(`删除记录失败: ${res.msg}`);
    }

    return true;
  },

  async searchRecord(tableId, fieldName, value) {
    const records = await this.getAllRecords(tableId);

    for (const record of records) {
      const fieldValue = record.fields[fieldName];
      if (fieldValue === value) {
        return record;
      }
      if (typeof fieldValue === 'object' && fieldValue !== null) {
        if (fieldValue.text === value) return record;
        if (Array.isArray(fieldValue) && fieldValue.length > 0) {
          if (fieldValue[0]?.text === value) return record;
        }
      }
    }

    return null;
  },
};

module.exports = bitableApi;
