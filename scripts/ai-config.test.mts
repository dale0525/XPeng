/**
 * BYOK 配置契约单测（Issue #35）。
 *
 * 覆盖：6 预设；HTTPS 校验与非 HTTPS 中文拦截；6 档 reasoningEffort 合法校验与缺省/非法
 * 值回退 `none`；掩码规则。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AI_PROVIDER_PRESETS,
  AI_PROVIDER_PRESET_IDS,
  AI_REASONING_EFFORTS,
  DEFAULT_AI_REASONING_EFFORT,
  ALL_REASONING_EFFORTS,
  getAiProviderPreset,
  maskApiKey,
  normalizeAiReasoningEffort,
  validateAiBaseUrl,
  validateAiProviderConfig,
} from '../packages/protocol/src/ai-config.ts';
import {
  DEFAULT_AI_PRIVACY_SETTINGS,
  normalizeAiPrivacySettings,
} from '../packages/protocol/src/ai-contracts.ts';
import { createAiConfigStore } from '../apps/mobile/src/core/ai-config-store.ts';

test('六组服务商预设：id 齐全且默认 Base URL 均为 https（自定义为空）', () => {
  assert.equal(AI_PROVIDER_PRESETS.length, 6);
  assert.deepEqual([...AI_PROVIDER_PRESET_IDS], ['deepseek', 'qwen', 'doubao', 'zhipu', 'openai', 'custom']);
  for (const preset of AI_PROVIDER_PRESETS) {
    if (preset.id === 'custom') {
      assert.equal(preset.baseUrl, '');
    } else {
      assert.ok(preset.baseUrl.startsWith('https://'), `${preset.id} Base URL 必须 https`);
      const result = validateAiBaseUrl(preset.baseUrl);
      assert.equal(result.ok, true, `${preset.id} 预设 URL 应合法：${result.error}`);
    }
  }
  assert.equal(getAiProviderPreset('deepseek')?.label, 'DeepSeek');
  assert.equal(getAiProviderPreset('unknown'), undefined);
});

test('validateAiBaseUrl：合法 https 通过，http / 空 / 非 URL / 含空白 全拒且提示中文', () => {
  assert.equal(validateAiBaseUrl('https://api.deepseek.com').ok, true);
  assert.equal(validateAiBaseUrl('https://api.openai.com/v1').ok, true);
  assert.equal(validateAiBaseUrl('https://a.b.c:8443/api/v3').ok, true);

  const http = validateAiBaseUrl('http://api.deepseek.com');
  assert.equal(http.ok, false);
  assert.ok(http.error && http.error.includes('https'));

  for (const bad of ['', '   ', 'not a url', 'www.example.com', 'ftp://x.example.com', 'https://', 'https:// ex.com']) {
    const result = validateAiBaseUrl(bad);
    assert.equal(result.ok, false, `${bad} 应被拒`);
    assert.ok(result.error && result.error.length > 0, `${bad} 应有中文错误`);
  }
  // 非字符串。
  assert.equal(validateAiBaseUrl(undefined).ok, false);
  assert.equal(validateAiBaseUrl(123).ok, false);
});

// 与 Kotlin `AiConfigLogic.validateBaseUrl` 共用同一有效/无效样例矩阵（R1 F5）。
// 两端必须逐条给出一致结果，防止 TS 与原生解析器漂移。
const VALID_BASE_URLS = [
  'https://api.deepseek.com',
  'https://api.openai.com/v1',
  'https://a.b.c:8443/api/v3',
  'https://sub-domain.example.co/v1',
];
const INVALID_BASE_URLS = [
  'http://api.deepseek.com', // 明文 http
  '', // 空
  '   ', // 纯空白
  'not a url', // 内部空白
  'https://ex\tample.com', // 控制字符
  'www.example.com', // 无 https 前缀
  'ftp://x.example.com', // 非 https
  'https://', // 缺主机名
  'https:// ex.com', // 内部空白
  'https://user@example.com', // userinfo
  'https://user:pass123@example.com', // userinfo
  'https://api.deepseek.com:abc', // 非数字端口
  'https://api.deepseek.com:0', // 端口越界
  'https://api.deepseek.com:70000', // 端口越界
  'https://a..b.com', // 连续点
  'https://-x.com', // 主机名首字符非法
  'https://bad_host.com', // 主机名非法字符
  'https://a.-b.com', // 中间标签首字符连字符
  'https://a.b-.com', // 中间标签末尾连字符
  'https://.a.com', // 空标签（前导点）
  'https://example.com:٤٤٣', // 阿拉伯数字端口（非 ASCII）
];

test('validateAiBaseUrl 共用矩阵：合法/非法清单两端一致（含 userinfo/端口/主机名）', () => {
  for (const url of VALID_BASE_URLS) {
    assert.equal(validateAiBaseUrl(url).ok, true, `${url} 应合法`);
  }
  for (const url of INVALID_BASE_URLS) {
    const result = validateAiBaseUrl(url);
    assert.equal(result.ok, false, `${url} 应非法`);
    assert.ok(result.error && result.error.length > 0, `${url} 应有中文错误`);
  }
  // 错误分类抽查。
  assert.match(validateAiBaseUrl('https://user@example.com').error!, /userinfo/);
  assert.match(validateAiBaseUrl('https://api.deepseek.com:70000').error!, /端口/);
  assert.match(validateAiBaseUrl('https://a..b.com').error!, /主机名/);
  assert.match(validateAiBaseUrl('https://a.-b.com').error!, /主机名/);
  assert.match(validateAiBaseUrl('https://a.b-.com').error!, /主机名/);
  assert.match(validateAiBaseUrl('https://example.com:٤٤٣').error!, /端口/);
});

test('validateAiProviderConfig：Base URL 非 https、空模型名报错；reasoningEffort 归一回退', () => {
  const bad = validateAiProviderConfig({
    providerId: 'deepseek',
    baseUrl: 'http://x.com',
    model: '',
    reasoningEffort: 'bogus' as never,
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.length >= 2);

  const good = validateAiProviderConfig({
    providerId: 'deepseek',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
    reasoningEffort: 'high',
  });
  assert.equal(good.ok, true);
  assert.equal(good.config?.reasoningEffort, 'high');
});

test('6 档 reasoningEffort 合法原样返回，非法/空/缺省回退 none', () => {
  assert.deepEqual([...AI_REASONING_EFFORTS], ['none', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(DEFAULT_AI_REASONING_EFFORT, 'none');
  assert.deepEqual(ALL_REASONING_EFFORTS, ['none', 'low', 'medium', 'high', 'xhigh', 'max']);
  for (const effort of AI_REASONING_EFFORTS) {
    assert.equal(normalizeAiReasoningEffort(effort), effort);
    assert.equal(normalizeAiReasoningEffort(` ${effort.toUpperCase()} `), effort);
  }
  for (const bad of ['', '  ', 'ultra', 'HIGHER', undefined, null, 42, {}]) {
    assert.equal(normalizeAiReasoningEffort(bad), 'none', `${String(bad)} 应回退 none`);
  }
});

test('maskApiKey：绝不暴露完整明文，短 Key 全掩码', () => {
  assert.equal(maskApiKey(''), '');
  assert.equal(maskApiKey('   '), '');
  assert.equal(maskApiKey(undefined), '');
  // 短 Key 全掩码。
  assert.equal(maskApiKey('short'), '****');
  assert.equal(maskApiKey('short-key-123'), '****');
  // 长 Key 保留首尾少量字符。
  const key = 'sk-ABCDEFGHIJKLMNOPQRSTUVWX';
  const masked = maskApiKey(key);
  assert.notEqual(masked, key);
  assert.ok(!masked.includes(key), '掩码结果不得包含完整明文');
  assert.ok(masked.includes('****'));
  assert.ok(masked.startsWith('sk-'));
  assert.ok(masked.endsWith(key.slice(-4)));
  assert.ok(masked.length < key.length);
  // 非 sk- 前缀长 Key。
  const raw = 'abcdefghijklmnopqrstuvwxyz';
  const maskedRaw = maskApiKey(raw);
  assert.ok(!maskedRaw.includes(raw));
  assert.ok(maskedRaw.includes('****'));
});

test('隐私开关契约：默认全关，旧配置缺省/坏值规范化后无损默认为 false', () => {
  assert.deepEqual(DEFAULT_AI_PRIVACY_SETTINGS, { allowLocation: false, allowWifi: false });
  for (const raw of [undefined, null, {}, { allowLocation: undefined }, [], 'bad', 42]) {
    assert.deepEqual(normalizeAiPrivacySettings(raw), { allowLocation: false, allowWifi: false });
  }
  // 只接受严格 true，非布尔真值不视为授权。
  assert.deepEqual(normalizeAiPrivacySettings({ allowLocation: true, allowWifi: 1 }), {
    allowLocation: true,
    allowWifi: false,
  });
  assert.deepEqual(normalizeAiPrivacySettings({ allowLocation: 'true', allowWifi: true }), {
    allowLocation: false,
    allowWifi: true,
  });
});

test('aiConfigStore 隐私存储：旧配置升级默认全 false，未配置 BYOK 也可独立落盘且不破坏 apiKey', async () => {
  // 模拟原生 SharedPreferences：已有旧配置（无隐私键）与加密 apiKey。
  const prefs: Record<string, string> = {
    providerId: 'deepseek',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
    reasoningEffort: 'high',
    apiKeyEnc: 'enc:keep-this-ciphertext',
  };
  const calls: string[] = [];
  const fakeNative = {
    async getConfigSummary() {
      return {
        configured: true,
        providerId: 'deepseek',
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-chat',
        reasoningEffort: 'high' as const,
        hasApiKey: true,
        maskedKey: 'sk-****cdef',
      };
    },
    async saveConfig() {
      throw new Error('隐私开关切换不应触发 saveConfig 表单校验');
    },
    async clearConfig() {
      calls.push('clearConfig');
    },
    async getApiKey() {
      return 'plain-key-should-not-leak';
    },
    async isNetworkAvailable() {
      return true;
    },
    async getPrivacySettings() {
      // 旧配置没有 privacyAllow* 键 → 返回 null/缺省，TS 侧必须规范化为 false。
      return {
        allowLocation: prefs.privacyAllowLocation === '1',
        allowWifi: prefs.privacyAllowWifi === '1',
      };
    },
    async setPrivacySettings(settings: Partial<{ allowLocation: boolean; allowWifi: boolean }>) {
      calls.push('setPrivacySettings');
      if (typeof settings.allowLocation === 'boolean') {
        prefs.privacyAllowLocation = settings.allowLocation ? '1' : '0';
      }
      if (typeof settings.allowWifi === 'boolean') {
        prefs.privacyAllowWifi = settings.allowWifi ? '1' : '0';
      }
      // 模拟原生：只更新实际传入的键，并返回最新完整双键对象。
      return {
        allowLocation: prefs.privacyAllowLocation === '1',
        allowWifi: prefs.privacyAllowWifi === '1',
      };
    },
  };
  const store = createAiConfigStore(fakeNative);
  assert.equal(store.isAvailable(), true);

  // 旧配置升级：默认全关。
  assert.deepEqual(await store.getPrivacySettings(), { allowLocation: false, allowWifi: false });

  const seen: Array<{ allowLocation: boolean; allowWifi: boolean }> = [];
  const unsubscribe = store.subscribePrivacySettings((next) => seen.push({ ...next }));
  assert.equal(seen.length, 0, '订阅本身不应立即回调');

  // 未配置任何 API Key/Base URL 也能独立切换并立即通知。
  const saved = await store.setPrivacySettings({ allowLocation: true, allowWifi: false });
  assert.deepEqual(saved, { allowLocation: true, allowWifi: false });
  assert.deepEqual(prefs.privacyAllowLocation, '1');
  assert.deepEqual(prefs.privacyAllowWifi, '0');
  assert.equal(prefs.apiKeyEnc, 'enc:keep-this-ciphertext', '切换隐私开关不得破坏既有密文');
  assert.equal(prefs.providerId, 'deepseek');
  assert.equal(calls.includes('setPrivacySettings'), true);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], { allowLocation: true, allowWifi: false });

  // 相同值重复切换不重复通知。
  await store.setPrivacySettings({ allowLocation: true, allowWifi: false });
  assert.equal(seen.length, 1);

  // 只切一个字段时保留另一个字段当前值。
  const both = await store.setPrivacySettings({ allowWifi: true });
  assert.deepEqual(both, { allowLocation: true, allowWifi: true });
  assert.equal(seen.length, 2);
  assert.equal(prefs.apiKeyEnc, 'enc:keep-this-ciphertext');

  // 取消订阅后不再收到通知。
  unsubscribe();
  await store.setPrivacySettings({ allowLocation: false, allowWifi: false });
  assert.equal(seen.length, 2);
  assert.equal(prefs.privacyAllowLocation, '0');
  assert.equal(prefs.privacyAllowWifi, '0');
  assert.equal(prefs.apiKeyEnc, 'enc:keep-this-ciphertext');

  // getPrivacySettings 从原生同步内存快照。
  prefs.privacyAllowLocation = '1';
  assert.deepEqual(await store.getPrivacySettings(), { allowLocation: true, allowWifi: false });
  // clearConfig 由原生负责保留隐私开关；TS 不重置内存快照。
  await store.clearConfig();
  assert.equal(calls.includes('clearConfig'), true);
  assert.deepEqual(await store.getPrivacySettings(), { allowLocation: true, allowWifi: false });
});

test('aiConfigStore 隐私降级：原生缺失时默认全 false，内存切换仍可通知订阅者', async () => {
  const store = createAiConfigStore(null);
  assert.equal(store.isAvailable(), false);
  assert.deepEqual(await store.getPrivacySettings(), { allowLocation: false, allowWifi: false });
  const seen: unknown[] = [];
  const unsubscribe = store.subscribePrivacySettings((next) => seen.push(next));
  assert.deepEqual(await store.setPrivacySettings({ allowLocation: true, allowWifi: true }), {
    allowLocation: true,
    allowWifi: true,
  });
  assert.equal(seen.length, 1);
  unsubscribe();
});

test('aiConfigStore 隐私并发：串行队列 + 原生 Partial 更新避免并发覆盖', async () => {
  const prefs: Record<string, string> = { privacyAllowLocation: '1', privacyAllowWifi: '0' };
  const setCalls: Array<Partial<{ allowLocation: boolean; allowWifi: boolean }>> = [];
  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const fakeNative = {
    async getConfigSummary() {
      throw new Error('unused');
    },
    async saveConfig() {
      throw new Error('unused');
    },
    async clearConfig() {},
    async getApiKey() {
      return null;
    },
    async isNetworkAvailable() {
      return true;
    },
    async getPrivacySettings() {
      return {
        allowLocation: prefs.privacyAllowLocation === '1',
        allowWifi: prefs.privacyAllowWifi === '1',
      };
    },
    async setPrivacySettings(settings: Partial<{ allowLocation: boolean; allowWifi: boolean }>) {
      // 保序记录调用参数并人为延迟：若 TS 侧未串行化，两个 Partial 会并发互相覆盖。
      setCalls.push({ ...settings });
      await delay(settings.allowLocation === false ? 20 : 5);
      if (typeof settings.allowLocation === 'boolean') {
        prefs.privacyAllowLocation = settings.allowLocation ? '1' : '0';
      }
      if (typeof settings.allowWifi === 'boolean') {
        prefs.privacyAllowWifi = settings.allowWifi ? '1' : '0';
      }
      return {
        allowLocation: prefs.privacyAllowLocation === '1',
        allowWifi: prefs.privacyAllowWifi === '1',
      };
    },
  };
  const store = createAiConfigStore(fakeNative);
  assert.deepEqual(await store.getPrivacySettings(), { allowLocation: true, allowWifi: false });

  const [first, second] = await Promise.all([
    store.setPrivacySettings({ allowLocation: false }),
    store.setPrivacySettings({ allowWifi: true }),
  ]);
  assert.deepEqual(first, { allowLocation: false, allowWifi: false });
  assert.deepEqual(second, { allowLocation: false, allowWifi: true });
  assert.deepEqual(prefs, { privacyAllowLocation: '0', privacyAllowWifi: '1' });
  assert.deepEqual(await store.getPrivacySettings(), { allowLocation: false, allowWifi: true });
  // 每个请求只传调用方显式指定的键，不补齐未传字段。
  assert.deepEqual(setCalls, [{ allowLocation: false }, { allowWifi: true }]);
});

test('aiConfigStore 隐私未 read 直接局部写：不覆盖持久化中的另一项 true', async () => {
  const prefs: Record<string, string> = { privacyAllowLocation: '1', privacyAllowWifi: '0' };
  const fakeNative = {
    async getConfigSummary() {
      throw new Error('unused');
    },
    async saveConfig() {
      throw new Error('unused');
    },
    async clearConfig() {},
    async getApiKey() {
      return null;
    },
    async isNetworkAvailable() {
      return true;
    },
    async getPrivacySettings() {
      return {
        allowLocation: prefs.privacyAllowLocation === '1',
        allowWifi: prefs.privacyAllowWifi === '1',
      };
    },
    async setPrivacySettings(settings: Partial<{ allowLocation: boolean; allowWifi: boolean }>) {
      if (typeof settings.allowLocation === 'boolean') {
        prefs.privacyAllowLocation = settings.allowLocation ? '1' : '0';
      }
      if (typeof settings.allowWifi === 'boolean') {
        prefs.privacyAllowWifi = settings.allowWifi ? '1' : '0';
      }
      return {
        allowLocation: prefs.privacyAllowLocation === '1',
        allowWifi: prefs.privacyAllowWifi === '1',
      };
    },
  };
  const store = createAiConfigStore(fakeNative);
  // 不先 getPrivacySettings；TS 内存快照仍为 false,false，但只显式写 allowWifi，不得覆盖 allowLocation=true。
  const result = await store.setPrivacySettings({ allowWifi: true });
  assert.deepEqual(result, { allowLocation: true, allowWifi: true });
  assert.deepEqual(prefs, { privacyAllowLocation: '1', privacyAllowWifi: '1' });
});

test('aiConfigStore 隐私写失败：不更新快照、不通知订阅者且向上 reject', async () => {
  const prefs: Record<string, string> = { privacyAllowLocation: '0', privacyAllowWifi: '0' };
  const fakeNative = {
    async getConfigSummary() {
      throw new Error('unused');
    },
    async saveConfig() {
      throw new Error('unused');
    },
    async clearConfig() {},
    async getApiKey() {
      return null;
    },
    async isNetworkAvailable() {
      return true;
    },
    async getPrivacySettings() {
      return {
        allowLocation: prefs.privacyAllowLocation === '1',
        allowWifi: prefs.privacyAllowWifi === '1',
      };
    },
    async setPrivacySettings() {
      throw new Error('commit failed');
    },
  };
  const store = createAiConfigStore(fakeNative);
  assert.deepEqual(await store.getPrivacySettings(), { allowLocation: false, allowWifi: false });
  const seen: unknown[] = [];
  const unsubscribe = store.subscribePrivacySettings((next) => seen.push(next));
  await assert.rejects(
    () => store.setPrivacySettings({ allowLocation: true }),
    /commit failed/,
  );
  assert.equal(seen.length, 0, '写失败不得通知订阅者');
  // 再读仍为持久化旧值（没有被假成功的内存快照污染）。
  assert.deepEqual(await store.getPrivacySettings(), { allowLocation: false, allowWifi: false });
  unsubscribe();
});

test('aiConfigStore 隐私读失败：fail-closed 返回全 false，且不覆盖持久化 true 记录', async () => {
  const prefs: Record<string, string> = { privacyAllowLocation: '1', privacyAllowWifi: '1' };
  let failRead = true;
  const fakeNative = {
    async getConfigSummary() {
      throw new Error('unused');
    },
    async saveConfig() {
      throw new Error('unused');
    },
    async clearConfig() {},
    async getApiKey() {
      return null;
    },
    async isNetworkAvailable() {
      return true;
    },
    async getPrivacySettings() {
      if (failRead) throw new Error('read failed');
      return {
        allowLocation: prefs.privacyAllowLocation === '1',
        allowWifi: prefs.privacyAllowWifi === '1',
      };
    },
    async setPrivacySettings(settings: Partial<{ allowLocation: boolean; allowWifi: boolean }>) {
      if (typeof settings.allowLocation === 'boolean') {
        prefs.privacyAllowLocation = settings.allowLocation ? '1' : '0';
      }
      if (typeof settings.allowWifi === 'boolean') {
        prefs.privacyAllowWifi = settings.allowWifi ? '1' : '0';
      }
      return {
        allowLocation: prefs.privacyAllowLocation === '1',
        allowWifi: prefs.privacyAllowWifi === '1',
      };
    },
  };
  const store = createAiConfigStore(fakeNative);
  const seen: unknown[] = [];
  const unsubscribe = store.subscribePrivacySettings((next) => seen.push(next));
  assert.deepEqual(await store.getPrivacySettings(), { allowLocation: false, allowWifi: false });
  assert.equal(seen.length, 0, '读失败不得发布或通知');
  // 底层持久化 true 记录未被写 false 覆盖；恢复后可读到真实值。
  assert.deepEqual(prefs, { privacyAllowLocation: '1', privacyAllowWifi: '1' });
  failRead = false;
  assert.deepEqual(await store.getPrivacySettings(), { allowLocation: true, allowWifi: true });
  unsubscribe();
});
