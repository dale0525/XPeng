/**
 * V3 阶段 1A 隐私与静态边界测试。
 *
 * 覆盖：
 * - 成功闭环与全部失败路径下，捕获到的 `V3LogEvent`（JSON 序列化后）不含注入的
 *   authKey/sessionKey/hmacKey/authData/message/indicator（hex 大小写/base64/UTF-8/原始字节）；
 * - 日志事件字段键属于白名单；
 * - `V3SessionError` 的 message/stack/JSON.stringify/String 不含材料；
 * - token/session/mockCar 的 JSON/String/util.inspect 只暴露长度/状态；
 * - `packages/protocol/src/ble-v3-*.ts` 无禁止 API/时钟/IO/长密钥字面量，也不回填 native .rodata 名/ELF 地址；
 * - 仓库不变量（不绑定历史提交）：V3 文件形态与无二进制扩展名、`index.ts` 不引用 V3、
 *   `apps/mobile` 无 ble-v3/BleV3 引用、三代代号仍 unsupported/other-generation；
 *   PR 变更范围仅在显式环境变量 `V3_DIFF_BASE` 存在时校验（默认跳过）；
 * - fixture 无二进制/逆向敏感字样、无 `@0x`/ELF 地址、无独立 sha256/地址字段。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { inspect } from 'node:util';
import { fileURLToPath } from 'node:url';
import { base64Encode, concat, toHex, utf8Decode } from '../packages/protocol/src/bytes.ts';
import { defaultV3Crypto } from '../packages/protocol/src/ble-v3-crypto.ts';
import { V3AuthToken } from '../packages/protocol/src/ble-v3-token.ts';
import { MockV3Car } from '../packages/protocol/src/ble-v3-mock-car.ts';
import type { MockV3CarScript } from '../packages/protocol/src/ble-v3-mock-car.ts';
import { V3Session, V3SessionError } from '../packages/protocol/src/ble-v3-session.ts';
import {
  createV3SafeLogger,
  V3_LOG_EVENT_FIELDS,
  V3_LOG_EVENT_KINDS,
  V3_LOG_REASONS,
} from '../packages/protocol/src/ble-v3-log.ts';
import {
  RkeAction,
  RkeErrorCode,
  RkeStatus,
} from '../packages/protocol/src/ble-v3-types.ts';
import type { V3Crypto, V3LogEvent } from '../packages/protocol/src/ble-v3-types.ts';
import type { TimeoutScheduler } from '../packages/protocol/src/timers.ts';
import { bleTier, unsupportedReason } from '../packages/protocol/src/vehicle-capability.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

// ── 合成低熵测试材料 ────────────────────────────────────────────────────
const AUTH_KEY = new Uint8Array(32).fill(0x11);
const KEY_ID = new Uint8Array(16).fill(0x22);
const INDICATOR = new Uint8Array(8).fill(0x33);
const SAFE_TOKEN = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
const TOKEN_BYTES = concat(INDICATOR, KEY_ID, AUTH_KEY, SAFE_TOKEN);
const TOKEN = V3AuthToken.fromBytes(TOKEN_BYTES);
const R0 = 0x11223344;
const R1 = 0x55667788;
const AUTH0 = {
  m: 1n,
  m2: 2n,
  flags: 0,
  pollingData: new Uint8Array(0),
  arg2: Uint8Array.of(1),
  arg4: Uint8Array.of(2),
  h: 0,
};

class ManualScheduler implements TimeoutScheduler {
  #now = 0;
  #seq = 0;
  #timers = new Map<number, { due: number; run: () => void }>();
  schedule(delayMs: number, run: () => void): () => void {
    const id = ++this.#seq;
    this.#timers.set(id, { due: this.#now + delayMs, run });
    return () => { this.#timers.delete(id); };
  }
  advance(ms: number): void {
    this.#now += ms;
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const [id, timer] of [...this.#timers]) {
        if (timer.due <= this.#now) {
          this.#timers.delete(id);
          timer.run();
          progressed = true;
        }
      }
    }
  }
}

class FixedRandom {
  nextUint32(): number { return R0; }
}

interface Harness {
  car: MockV3Car;
  session: V3Session;
  scheduler: ManualScheduler;
  logs: V3LogEvent[];
}

function makeHarness(script?: MockV3CarScript, crypto?: V3Crypto): Harness {
  const scheduler = new ManualScheduler();
  const car = new MockV3Car({ token: TOKEN, r1: R1, script });
  const logs: V3LogEvent[] = [];
  const logger = createV3SafeLogger((event) => logs.push(event));
  const session = new V3Session({
    peripheral: car,
    random: new FixedRandom(),
    scheduler,
    crypto,
    logger,
    timeoutMs: 100,
  });
  return { car, session, scheduler, logs };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

// ── 材料表示（hex 大小写 / base64 / UTF-8 / 原始字节） ───────────────────
function representations(bytes: Uint8Array): string[] {
  const hex = toHex(bytes);
  const out = new Set<string>([hex, hex.toUpperCase(), base64Encode(bytes)]);
  let latin1 = '';
  for (const byte of bytes) latin1 += String.fromCharCode(byte);
  out.add(latin1);
  try {
    out.add(utf8Decode(bytes));
  } catch {
    // 非 UTF-8 字节无法解码，忽略该表示。
  }
  return [...out].filter((value) => value.length >= 4);
}

function derivedMaterial(): Uint8Array[] {
  const r01 = (R0 + 1) >>> 0;
  const r12 = (R1 + 2) >>> 0;
  return [
    AUTH_KEY,
    KEY_ID,
    INDICATOR,
    SAFE_TOKEN,
    TOKEN_BYTES,
    defaultV3Crypto.deriveSessionKey(TOKEN.authKey, TOKEN.keyId, R0, R1),
    defaultV3Crypto.deriveHmacKey(TOKEN.authKey, r01, r12),
  ];
}

function assertNoMaterial(text: string, materials: Uint8Array[], context: string): void {
  const lower = text.toLowerCase();
  for (const material of materials) {
    for (const rep of representations(material)) {
      if (rep.length < 4) continue;
      assert.ok(!text.includes(rep) && !lower.includes(rep.toLowerCase()),
        `${context} leaked key material (${rep.length} chars)`);
    }
  }
}

function assertNoMaterialInError(error: unknown, materials: Uint8Array[]): void {
  assert.ok(error instanceof V3SessionError);
  assertNoMaterial(error.message, materials, 'error.message');
  assertNoMaterial(error.stack ?? '', materials, 'error.stack');
  assertNoMaterial(JSON.stringify(error), materials, 'JSON.stringify(error)');
  assertNoMaterial(String(error), materials, 'String(error)');
  assertNoMaterial(error.toString(), materials, 'error.toString()');
}

// ── 1. 日志事件无材料 + 字段白名单 ───────────────────────────────────────

test('成功闭环与所有失败路径的安全日志不含任何密钥材料，且字段键属于白名单', async () => {
  const materials = derivedMaterial();
  const logs: V3LogEvent[] = [];
  const errors: unknown[] = [];

  // 成功闭环（Auth0 → Auth1 → RKE → close）。
  {
    const h = makeHarness();
    h.logs.length = 0;
    await h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 });
    await h.session.sendCarControl(RkeAction.CAR_CTRL_UNLOCK);
    await h.session.sendCarControl(RkeAction.CAR_CTRL_LOCK);
    h.session.close();
    logs.push(...h.logs);
  }
  // r01 不匹配。
  {
    const h = makeHarness({ r01: (R0 + 2) >>> 0 });
    h.logs.length = 0;
    await h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 }).catch((error) => errors.push(error));
    logs.push(...h.logs);
  }
  // Auth0 错误密钥。
  {
    const h = makeHarness({ auth0WrongKey: true });
    h.logs.length = 0;
    await h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 }).catch((error) => errors.push(error));
    logs.push(...h.logs);
  }
  // Auth1 AUTH_FAILED + errorCode。
  {
    const h = makeHarness({ auth1Status: RkeStatus.AUTH_FAILED, auth1ErrorCode: RkeErrorCode.SECPACK_ERROR });
    h.logs.length = 0;
    await h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 }).catch((error) => errors.push(error));
    logs.push(...h.logs);
  }
  // RKE 非 0 status + errorReason。
  {
    const h = makeHarness();
    h.logs.length = 0;
    await h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 });
    h.car.setScript({ rkeStatus: RkeStatus.NO_CTRL_PERMISSION, rkeErrorCode: RkeErrorCode.KEYID_ERROR, rkeErrorReason: new Uint8Array([0xaa, 0xbb]) });
    await h.session.sendCarControl(RkeAction.CAR_CTRL_LOCK);
    logs.push(...h.logs);
  }
  // RKE HMAC 不匹配（假车拒收 → 超时）。
  {
    const badCrypto: V3Crypto = {
      ...defaultV3Crypto,
      deriveHmacKey: (authKey, r01, r12) => {
        const key = defaultV3Crypto.deriveHmacKey(authKey, r01, r12);
        key[0] ^= 0xff;
        return key;
      },
    };
    const h = makeHarness(undefined, badCrypto);
    h.logs.length = 0;
    await h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 });
    const pending = h.session.sendCarControl(RkeAction.CAR_CTRL_UNLOCK);
    await flushMicrotasks();
    h.scheduler.advance(100);
    await pending.catch((error) => errors.push(error));
    logs.push(...h.logs);
  }
  // ctrlId 不匹配 → 超时。
  {
    const h = makeHarness({ rkeControlIdOffset: 1 });
    h.logs.length = 0;
    await h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 });
    const pending = h.session.sendCarControl(RkeAction.CAR_CTRL_UNLOCK);
    await flushMicrotasks();
    h.scheduler.advance(100);
    await pending.catch((error) => errors.push(error));
    logs.push(...h.logs);
  }
  // 超时无回包。
  {
    const h = makeHarness({ auth0NoReply: true });
    h.logs.length = 0;
    const pending = h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 });
    await flushMicrotasks();
    h.scheduler.advance(100);
    await pending.catch((error) => errors.push(error));
    logs.push(...h.logs);
  }
  // close 拒绝 pending。
  {
    const h = makeHarness({ rkeNoReply: true });
    h.logs.length = 0;
    await h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 });
    const pending = h.session.sendCarControl(RkeAction.CAR_CTRL_UNLOCK);
    await flushMicrotasks();
    h.session.close();
    await pending.catch((error) => errors.push(error));
    logs.push(...h.logs);
  }

  assert.ok(logs.length > 0, 'expected captured log events');
  assert.ok(errors.length >= 5, 'expected failure errors');

  // 字段键白名单 + 值类型/枚举校验。
  for (const event of logs) {
    for (const key of Object.keys(event)) {
      assert.ok(V3_LOG_EVENT_FIELDS.includes(key), `event key ${key} not in whitelist`);
    }
    assert.ok(V3_LOG_EVENT_KINDS.includes(event.event), `unknown event ${event.event}`);
    if (event.reason !== undefined) {
      assert.ok(V3_LOG_REASONS.includes(event.reason), `unknown reason ${event.reason}`);
    }
    for (const value of Object.values(event)) {
      assert.ok(
        typeof value === 'string' || (typeof value === 'number' && Number.isInteger(value)),
        'log field must be a fixed string or integer',
      );
    }
  }

  // 全部日志事件序列化后不含材料。
  assertNoMaterial(JSON.stringify(logs), materials, 'captured logs JSON');
  for (const event of logs) {
    assertNoMaterial(JSON.stringify(event), materials, `log ${event.event}`);
  }
  // 错误对象也不含材料。
  for (const error of errors) assertNoMaterialInError(error, materials);
});

test('安全日志器拒绝任意字符串/对象透传，只保留白名单键', () => {
  const captured: V3LogEvent[] = [];
  const logger = createV3SafeLogger((event) => captured.push(event));
  const loose = logger as unknown as { log(event: unknown): void };
  loose.log({ event: 'session.ready', length: 3, authKey: toHex(AUTH_KEY), secret: 'x' });
  loose.log('session.ready');
  loose.log({ event: 'not-an-event', length: 3 });
  assert.equal(captured.length, 1);
  assert.deepEqual(Object.keys(captured[0]).sort(), ['event', 'length']);
  assert.equal(captured[0].event, 'session.ready');
  assertNoMaterial(JSON.stringify(captured), derivedMaterial(), 'sanitized log');
});

// ── 2. token/session/mockCar 序列化不泄露材料 ───────────────────────────

test('token/session/mockCar 的 JSON/String/util.inspect 只暴露长度与状态', async () => {
  const materials = derivedMaterial();
  const h = makeHarness();
  await h.session.authenticate({ token: TOKEN, auth0: AUTH0, r0: R0 });
  await h.session.sendCarControl(RkeAction.CAR_CTRL_UNLOCK);

  for (const value of [TOKEN, h.session, h.car]) {
    assertNoMaterial(JSON.stringify(value), materials, `${value.constructor.name} JSON`);
    assertNoMaterial(String(value), materials, `${value.constructor.name} String`);
    assertNoMaterial(inspect(value), materials, `${value.constructor.name} inspect`);
  }
  // session 的 toJSON 明确带长度字段，但不含字节。
  const sessionJson = JSON.parse(JSON.stringify(h.session)) as {
    state: string;
    keys: Record<string, number>;
  };
  assert.equal(sessionJson.state, 'ready');
  assert.equal(sessionJson.keys.sessionKey, 256);
  assert.equal(sessionJson.keys.hmacKey, 16);

  h.session.close();
  for (const value of [h.session, h.car]) {
    assertNoMaterial(JSON.stringify(value), materials, `${value.constructor.name} JSON after close`);
    assertNoMaterial(inspect(value), materials, `${value.constructor.name} inspect after close`);
  }
});

// ── 3. 静态扫描 ble-v3-*.ts ─────────────────────────────────────────────

test('ble-v3 源码无 console/时钟/随机/IO/网络/存储 API 与长密钥字面量', () => {
  const dir = fileURLToPath(new URL('../packages/protocol/src/', import.meta.url));
  const files = readdirSync(dir).filter((name) => /^ble-v3-.*\.ts$/.test(name));
  assert.ok(files.length >= 10, 'expected ble-v3 source files');
  for (const name of files) {
    const text = readFileSync(`${dir}${name}`, 'utf8');
    assert.doesNotMatch(text, /console\./, `${name} uses console`);
    assert.doesNotMatch(text, /Math\.random|Date\.now|new Date|setTimeout|setInterval/, `${name} uses non-injected time/random`);
    assert.doesNotMatch(text, /fetch|https?|storage|AsyncStorage|fs\./, `${name} uses forbidden IO/network/storage`);
    const longHex = text.match(/[0-9a-fA-F]{64,}/g) ?? [];
    assert.equal(longHex.length, 0, `${name} contains a 32B/64B key-like hex literal`);
    // 脱敏护栏：源码注释/字面量不得回填 native .rodata 名或 ELF 地址标签。
    assert.doesNotMatch(text, /\.rodata|@0x[0-9a-fA-F]+/, `${name} references native .rodata/ELF addresses`);
  }
});

// ── 4. 仓库不变量（不绑定历史提交或 PR diff） ───────────────────────────

/** Issue #21 允许修改的文件形态（ble-v3 新模块 / V3 测试与 fixture / V3 研究文档）。 */
const ALLOWED_FILE = /^(?:packages\/protocol\/src\/ble-v3-[a-z0-9-]+\.ts|scripts\/ble-v3-[a-z0-9.-]+(?:\.test\.mts|\.json)|docs\/research\/xpeng-ble-v3-protocol\.md)$/;

/** 二进制/机器码扩展名：V3 阶段 1A 不得引入任何逆向产物。 */
const BINARY_FILE = /\.(?:so|dex|apk|class|jar|o|a|bin|elf)$/i;

test('V3 新增模块均为纯文本 .ts/.json，且无二进制/机器码扩展名', () => {
  const dir = fileURLToPath(new URL('../packages/protocol/src/', import.meta.url));
  const modules = readdirSync(dir).filter((name) => name.startsWith('ble-v3-'));
  assert.ok(modules.length >= 10, 'expected ble-v3 source files');
  const scriptDir = fileURLToPath(new URL('.', import.meta.url));
  const scriptFiles = readdirSync(scriptDir).filter((name) => name.startsWith('ble-v3-'));
  assert.ok(scriptFiles.length >= 4, 'expected ble-v3 test/fixture files');
  for (const path of [
    ...modules.map((name) => `packages/protocol/src/${name}`),
    ...scriptFiles.map((name) => `scripts/${name}`),
    'docs/research/xpeng-ble-v3-protocol.md',
  ]) {
    assert.match(path, ALLOWED_FILE, `unexpected V3 file: ${path}`);
    assert.doesNotMatch(path, BINARY_FILE, `binary artifact in V3 scope: ${path}`);
  }
});

test('共享入口 packages/protocol/src/index.ts 不引用 ble-v3（阶段 1A 不接线）', () => {
  const indexText = readFileSync(`${ROOT}packages/protocol/src/index.ts`, 'utf8');
  assert.doesNotMatch(indexText, /ble-v3|BleV3/i, 'index.ts must not export/reference V3 modules');
});

test('PR 变更范围仅在显式指定 V3_DIFF_BASE 时校验（默认跳过）', (t) => {
  const base = process.env.V3_DIFF_BASE;
  if (base === undefined || base.trim() === '') {
    t.skip('V3_DIFF_BASE not set: PR 变更范围检查不在默认全量测试中断言');
    return;
  }
  let output = '';
  try {
    output = execFileSync('git', ['diff', '--name-only', base.trim()], { cwd: ROOT, encoding: 'utf8' });
  } catch {
    assert.fail(`V3_DIFF_BASE=${base} 不可达（git diff 失败）`);
  }
  const files = new Set(output.split('\n').map((line) => line.trim()).filter((line) => line !== ''));
  // 同时纳入当前工作树变更，确保本地显式校验能覆盖未提交的新文件。
  const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  for (const line of status.split('\n')) {
    if (line.trim() === '') continue;
    let path = line.slice(3).trim();
    const arrow = path.indexOf(' -> ');
    if (arrow >= 0) path = path.slice(arrow + 4);
    files.add(path.replace(/^"|"$/g, ''));
  }
  for (const path of files) {
    if (path.startsWith('packages/protocol/src/generated/') || path.startsWith('apps/mobile/node_modules/')) continue;
    assert.match(path, ALLOWED_FILE, `unexpected changed file: ${path}`);
    assert.doesNotMatch(path, BINARY_FILE, `binary artifact changed: ${path}`);
  }
});

// ── 5. 只读边界断言 ─────────────────────────────────────────────────────

test('apps/mobile 源码无 ble-v3/BleV3 引用', () => {
  let output = '';
  try {
    output = execFileSync('git', ['grep', '-n', '-e', 'ble-v3', '-e', 'BleV3', '--', 'apps/mobile'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status === 1) return; // git grep: no matches
    throw error;
  }
  assert.equal(output.trim(), '', `apps/mobile references V3: ${output}`);
});

test('三代代号仍判为 unsupported/other-generation，二代在册车型不受影响', () => {
  for (const code of ['DJ', 'FE', 'GA', 'HE']) {
    assert.equal(bleTier(code), 'unsupported', `${code} tier`);
    assert.equal(unsupportedReason(code), 'other-generation', `${code} reason`);
  }
  assert.equal(bleTier('DF'), 'verified');
  assert.equal(unsupportedReason('DF'), null);
});

const FIXTURE_FORBIDDEN_KEYS = [
  'sha256',
  'sha_256',
  'source_binary',
  'key_addresses',
  'jni_wrappers',
  'addresses',
  'vaddr',
  'rodata',
];

function collectJsonKeys(value: unknown, keys: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectJsonKeys(item, keys);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    keys.add(key);
    collectJsonKeys(child, keys);
  }
}

test('黄金 fixture 不含二进制/逆向敏感字样与独立 sha256/地址字段', () => {
  const fixture = readFileSync(`${ROOT}scripts/ble-v3-golden-vectors.json`, 'utf8');
  for (const token of ['source_binary', 'key_addresses', 'jni_wrappers', '/Volumes/', '.so', '.dex', 'jadx', '.rodata']) {
    assert.ok(!fixture.includes(token), `fixture must not contain ${token}`);
  }
  // 脱敏护栏：不得回填 native ELF 函数/常量虚拟地址（注释、description、steps、source 全量扫描）。
  assert.doesNotMatch(fixture, /@0x[0-9a-fA-F]+/, 'fixture must not contain native function addresses (@0x...)');
  // \u88f8\u5730\u5740\u56de\u5f52\u62a4\u680f\uff1anative .rodata/.text \u533a\u95f4\u7684 5 \u4f4d\u5341\u516d\u8fdb\u5236\u5730\u5740\uff08\u5982 0x50020 / 0x9f9c4 / 0xa3b2c\uff09\u4e0d\u5f97\u51fa\u73b0\u3002
  assert.doesNotMatch(fixture, /\b0x(?:5|9|a)[0-9a-fA-F]{4}\b/i, 'fixture must not contain raw ELF address literals');
  // 结构层：解析 JSON 遍历所有对象 key，精确断言不存在独立哈希/地址字段名。
  const keys = new Set<string>();
  collectJsonKeys(JSON.parse(fixture) as unknown, keys);
  for (const forbidden of FIXTURE_FORBIDDEN_KEYS) {
    assert.ok(!keys.has(forbidden), `fixture must not define a standalone "${forbidden}" field`);
  }
});
