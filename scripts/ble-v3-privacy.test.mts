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
import { readFileSync, readdirSync, statSync } from 'node:fs';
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
import { createRedactor } from '../packages/protocol/src/diagnostic-log.ts';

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

/**
 * Issue #22 门禁口径演进：由「apps/mobile 零引用 ble-v3」改为「仅允许受三代实验开关
 * 门禁隔离的指定模块引用」：
 * - `apps/mobile/src/core/ble-v3-*.ts`：WP-B 新建的 V3 模块白名单（类型/传输/内存/
 *   只读材料/编排/RN 运行时）；
 * - `apps/mobile/src/ui/command-runner.ts`：唯一运行期接入点，必须动态 import 且在
 *   `expV3` 开关 + `v3ControlSupported` 门禁之后（默认关闭路径零 V3 调用）；
 * - `App.tsx` / `Settings.tsx`（WP-C 接线）：只允许 `resetV3Materials`（4 处擦除）与
 *   `runV3ReadOnlyCollection`（开关 ON 后的后台只读采集），不得直接触碰传输/材料服务；
 * - Kotlin：`BleV3Bridge.kt` / `BleV3BridgeTest.kt` / `XpengBleModule.kt`。
 */
const V3_CORE_FILE = /^src\/core\/ble-v3-[a-z0-9-]+\.ts$/;
const V3_KOTLIN_ALLOWED = new Set([
  'android/app/src/main/java/com/logiconsole/xpcarinfo/bridge/BleV3Bridge.kt',
  'android/app/src/main/java/com/logiconsole/xpcarinfo/bridge/XpengBleModule.kt',
  'android/app/src/test/java/com/logiconsole/xpcarinfo/bridge/BleV3BridgeTest.kt',
]);
const V3_UI_WIRING_ALLOWED = new Set(['App.tsx', 'src/ui/screens/Settings.tsx']);
const V3_UI_WIRING_TOKENS = ['resetV3Materials', 'ble-v3-memory', 'ble-v3-runtime', 'runV3ReadOnlyCollection'];
const V3_UI_FORBIDDEN = [
  'ble-v3-transport',
  'ble-v3-control',
  'ble-v3-material-service',
  'connectV3',
  'attemptV3Control',
  'probeV3CloudKey',
];

function walkMobileFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'build' || name === '.gradle' || name === '.cxx') continue;
    const full = `${dir}/${name}`;
    const st = statSync(full);
    if (st.isDirectory()) walkMobileFiles(full, out);
    else if (/\.(?:ts|tsx|kt|java|js|mjs)$/.test(name)) out.push(full);
  }
  return out;
}

test('apps/mobile 仅在受门禁隔离的白名单模块引用 ble-v3/BleV3，默认路径零调用', () => {
  const mobileRoot = `${ROOT}apps/mobile`;
  const files = walkMobileFiles(mobileRoot);
  assert.ok(files.length > 30, 'apps/mobile 文件扫描结果异常');
  const hits: Array<{ rel: string; text: string }> = [];
  for (const full of files) {
    const text = readFileSync(full, 'utf8');
    if (/ble-v3|BleV3/.test(text)) hits.push({ rel: full.slice(mobileRoot.length + 1), text });
  }
  assert.ok(hits.length > 0, '应至少命中 WP-B 新建的 ble-v3-*.ts 白名单模块');

  for (const hit of hits) {
    if (V3_CORE_FILE.test(hit.rel)) continue;
    if (V3_KOTLIN_ALLOWED.has(hit.rel)) continue;
    if (hit.rel === 'src/ui/command-runner.ts') {
      // 只允许动态 import（不得静态顶层 import），且 runtime 必须在开关/能力门禁之后。
      assert.doesNotMatch(hit.text, /^\s*import[^;]*ble-v3/m, 'command-runner 不得静态 import ble-v3');
      assert.ok(!/connectV3\(|attemptV3Control\(|probeV3CloudKey\(/.test(hit.text), 'command-runner 不得直接调用 V3 传输/材料/控车');
      const fnAt = hit.text.indexOf('async function tryV3Experiment');
      assert.ok(fnAt > 0, 'command-runner 缺少 tryV3Experiment 门禁函数');
      const gateAt = hit.text.indexOf('if (!parseExpEnabled(flag))', fnAt);
      const supportAt = hit.text.indexOf('if (!v3ControlSupported(vehicle.vehicleTypeCode))', fnAt);
      const runtimeAt = hit.text.indexOf("import('../core/ble-v3-runtime')", fnAt);
      assert.ok(gateAt > fnAt, 'tryV3Experiment 缺少 expV3 开关门禁');
      assert.ok(supportAt > gateAt, 'tryV3Experiment 缺少 v3ControlSupported（R2）门禁');
      assert.ok(runtimeAt > supportAt, 'ble-v3-runtime 动态 import 必须在门禁之后');
      // R2：不支持车控的三代代号只触发只读采集，绝不调用 best-effort 控车。
      const dsBranch = hit.text.slice(supportAt, hit.text.indexOf('return false;', supportAt) + 11);
      assert.ok(dsBranch.includes('runV3ReadOnlyCollection'), 'DS/GB 分支应仅触发只读采集');
      assert.ok(!dsBranch.includes('tryV3BestEffortControl'), 'DS/GB 分支不得触发控车');
      continue;
    }
    if (V3_UI_WIRING_ALLOWED.has(hit.rel)) {
      for (const token of V3_UI_FORBIDDEN) {
        assert.ok(!hit.text.includes(token), `${hit.rel} 出现越界 V3 引用「${token}」`);
      }
      for (const line of hit.text.split('\n')) {
        if (!/ble-v3|BleV3/.test(line)) continue;
        assert.ok(
          V3_UI_WIRING_TOKENS.some((token) => line.includes(token)),
          `${hit.rel} 出现白名单外的 V3 引用：${line.trim()}`,
        );
      }
      continue;
    }
    assert.fail(`apps/mobile 出现白名单外的 ble-v3/BleV3 引用：${hit.rel}`);
  }

  // 默认路径（二代/体检快照/组件等）必须零 V3 引用。
  for (const rel of [
    'src/core/ble.ts',
    'src/core/proximity-prefs.ts',
    'src/core/health-snapshot-store.ts',
    'src/core/health-snapshot.ts',
    'src/core/widget-bridge.ts',
    'src/core/remote-start-service.ts',
    'src/core/session.ts',
  ]) {
    const text = readFileSync(`${mobileRoot}/${rel}`, 'utf8');
    assert.doesNotMatch(text, /ble-v3|BleV3/, `${rel} 不得引用 V3（默认路径零调用）`);
  }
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

// ── 6. 双层脱敏负向：V3 真实 token 布局裸 hex + V3 密钥键名 ───────────────

test('JS 侧 redactor：V3 真实 token 布局裸 hex 与 V3 密钥键名一律擦除（0 命中）', () => {
  // 真实 V3 token 布局：indicator(8) | keyId(16) | authKey(32) | message(>=0)，最小 56B。
  const indicator = new Uint8Array(8).fill(0x33);
  const keyId = new Uint8Array(16).fill(0x22);
  const authKey = new Uint8Array(32).fill(0x11);
  const message = new Uint8Array(10).fill(0x44);
  const tokenBytes = concat(indicator, keyId, authKey, message);
  const tokenHex = toHex(tokenBytes);
  assert.ok(tokenHex.length >= 112, '合成 token 必须 ≥56B（112 hex）');
  const segments = [indicator, keyId, authKey, message].map((part) => toHex(part));
  const redactor = createRedactor('salt-for-v3-negative');
  const scrub = (line: string): string => redactor.text(line);

  const bare = scrub(`ble v3 frame raw=${tokenHex} done`);
  assert.ok(!bare.toLowerCase().includes(tokenHex), '裸 V3 token hex 未被擦除');
  assert.ok(!bare.includes(tokenHex.toUpperCase()), '大写 V3 token hex 未被擦除');
  for (const segment of segments) {
    assert.ok(!bare.toLowerCase().includes(segment), `V3 token 子段泄漏（${segment.length} hex）`);
  }
  assert.ok(bare.includes('v3token:***'), '裸 hex token 应替换为 v3token:***');

  const sessionKeyHex = 'ab'.repeat(256);
  const hmacKeyHex = 'cd'.repeat(16);
  const authDataHex = 'ef'.repeat(56);
  const keyed = scrub(
    `v3 authKey=${'11'.repeat(32)} sessionKey=${sessionKeyHex} hmacKey=${hmacKeyHex} ` +
      `keyId=${'22'.repeat(16)} authData=${authDataHex}`,
  );
  for (const raw of ['11'.repeat(32), sessionKeyHex, hmacKeyHex, '22'.repeat(16), authDataHex]) {
    assert.ok(!keyed.includes(raw), 'V3 密钥键值未被擦除');
  }
  for (const key of ['authKey', 'sessionKey', 'hmacKey', 'keyId', 'authData']) {
    assert.ok(keyed.includes(`${key}=***`), `${key}= 未擦成 ***`);
  }

  // 体检报告 [cloud key] 字段（keyIdLen/keyIdHash）不得被误擦。
  const reportLine = scrub('cloudkey getAuthData status=ok keyIdLen=16 keyIdHash=abcdef12 count=3');
  assert.ok(reportLine.includes('keyIdLen=16'), 'keyIdLen 报告字段被误擦');
  assert.ok(reportLine.includes('keyIdHash=abcdef12'), 'keyIdHash 报告字段被误擦');
});
