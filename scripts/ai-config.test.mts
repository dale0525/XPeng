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
