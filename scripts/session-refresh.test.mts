import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { StorageKey } from '../apps/mobile/src/core/storage-keys.ts';
import { ApiError, XpApi, type CallResult } from '../packages/protocol/src/api.ts';
import type { HttpClient, HttpResponse } from '../packages/protocol/src/http.ts';
import type { KeyPool } from '../packages/protocol/src/keypool.ts';
import {
  LoginFlow,
  PATH_TOKEN_REFRESH,
  coldStartAction,
  decideRefreshFailure,
  refreshSession,
  type Session,
} from '../packages/protocol/src/session.ts';
import { aesGcmEncrypt } from '../packages/protocol/src/crypto.ts';
import { base64Encode, beBytes, concat, utf8 } from '../packages/protocol/src/bytes.ts';

// 服务端下发的 token 是 WEEB 信封，只能用签发那次请求的密钥池解开；
// 测试自己造一套池与信封，让 unwrapJwt 走真实解密路径而不是被 stub 掉。
const DEVICE_ID = 'a'.repeat(32);
const KEY = new Uint8Array(16).fill(0x42);
const POOL: KeyPool = { 0: KEY, 5: KEY, 7: KEY };
const IV = new Uint8Array(12).fill(0x11);
const AT_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJ0eXAiOiJhdCJ9.sig-at';
const RT_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJ0eXAiOiJydCJ9.sig-rt';

function envelope(payload: Uint8Array, keyIndex: number): string {
  const ct = aesGcmEncrypt(POOL[keyIndex], IV, concat(new Uint8Array(32), payload));
  const raw = concat(
    utf8('XA'),
    new Uint8Array([1, keyIndex]),
    new Uint8Array([DEVICE_ID.length]),
    utf8(DEVICE_ID),
    new Uint8Array([32]),
    beBytes(1_700_000_000_000, 8),
    new Uint8Array([IV.length]),
    IV,
    ct,
  );
  return base64Encode(raw);
}

const wrapJwt = (jwt: string, keyIndex: number) => envelope(utf8(jwt), keyIndex);

function loginSData(): string {
  return envelope(utf8(JSON.stringify({
    accessToken: wrapJwt(AT_JWT, 7),
    refreshToken: wrapJwt(RT_JWT, 5),
    uid: 123456,
    expiresIn: 7200,
    refreshExpiresIn: 7776000,
  })), 0);
}

const deadHttp: HttpClient = {
  async post(): Promise<HttpResponse> {
    throw new Error('测试不应发起真实 HTTP');
  },
};

function fakeApi(json: any, calls: any[][] = []): XpApi {
  const api = new XpApi(deadHttp);
  api.post = async (...args: any[]): Promise<CallResult> => {
    calls.push(args);
    return { json, pool: POOL, raw: { status: 200, body: '', setCookie: [] } };
  };
  return api;
}

const seed: Session = {
  accessToken: AT_JWT,
  refreshToken: RT_JWT,
  uid: 123456,
  issuedAt: Date.now(),
  expiresAt: Date.now() + 7200_000,
  refreshExpiresAt: Date.now() + 7776000_000,
};

test('refreshSession 把续期返回的 AT/RT 信封都解成 eyJ JWT', async () => {
  const nextAt = 'eyJhbGciOiJIUzI1NiJ9.eyJ0eXAiOiJuZXctYXQifQ.sig-new-at';
  const nextRt = 'eyJhbGciOiJIUzI1NiJ9.eyJ0eXAiOiJuZXctcnQifQ.sig-new-rt';
  const calls: any[][] = [];
  const api = fakeApi({
    code: 200,
    data: {
      accessToken: wrapJwt(nextAt, 7),
      refreshToken: wrapJwt(nextRt, 5),
      expiresIn: 7200,
      refreshExpiresIn: 7776000,
    },
  }, calls);

  const before = Date.now();
  const next = await refreshSession(api, DEVICE_ID, seed);
  const after = Date.now();

  assert.equal(next.accessToken, nextAt);
  assert.equal(next.refreshToken, nextRt, 'refreshToken 必须是解开的 eyJ JWT，不能把 WEEB 信封回灌进 Session');
  assert.ok(next.refreshToken.startsWith('eyJ'));
  assert.ok(next.expiresAt >= before + 7200_000 && next.expiresAt <= after + 7200_000,
    '续期响应里的 expiresIn 必须换算成 expiresAt 落盘');
  assert.ok(next.refreshExpiresAt >= before + 7776000_000 && next.refreshExpiresAt <= after + 7776000_000,
    '续期响应里的 refreshExpiresIn 必须换算成 refreshExpiresAt 落盘');
  const opts = calls[0][4];
  assert.equal(opts.innerExtra, '&refreshToken=' + RT_JWT, 'refresh 的输入必须是 eyJ JWT');
});

test('登录成功后 Session.refreshToken 是 eyJ JWT，且带有效期元数据', async () => {
  const api = fakeApi({ code: 200, data: { sData: loginSData() } });
  const flow = new LoginFlow(api, DEVICE_ID);
  (flow as any).xid = 'test-xid';
  (flow as any).mobile = '13000000000';

  const before = Date.now();
  const session = await flow.finishWithSlider('validate');
  const after = Date.now();

  assert.equal(session.accessToken, AT_JWT);
  assert.equal(session.refreshToken, RT_JWT, '登录侧同样必须解 RT 信封，否则首次续期即 12010204');
  assert.ok(session.refreshToken.startsWith('eyJ'));
  assert.ok(session.expiresAt >= before + 7200_000 && session.expiresAt <= after + 7200_000,
    'sData 的 expiresIn 必须落进 Session');
  assert.ok(session.refreshExpiresAt >= before + 7776000_000 && session.refreshExpiresAt <= after + 7776000_000,
    'sData 的 refreshExpiresIn 必须落进 Session');
});

test('冷启动按有效期分档：active / refresh / relogin', () => {
  const t = 1_800_000_000_000;
  const base: Session = {
    ...seed,
    issuedAt: t,
    expiresAt: t + 7200_000,
    refreshExpiresAt: t + 7776000_000,
  };
  assert.equal(coldStartAction(base, t), 'active');
  assert.equal(coldStartAction(base, t + 7200_001), 'refresh',
    'AT 过了建议有效期但 RT 还在：先续期，不等业务请求报 12010101');
  assert.equal(coldStartAction(base, t + 7776000_001), 'relogin',
    'RT 明确过期：直接落登录页，不盲发必失败的 refresh');
  assert.equal(coldStartAction({ ...base, refreshToken: 'WEEB…' }, t), 'relogin',
    '旧版本落盘的 WEEB RT 刷不动，必须重新登录');
  assert.equal(coldStartAction({ ...base, expiresAt: NaN, refreshExpiresAt: NaN }, t), 'relogin',
    '旧版本没有有效期字段，不能当作可续期会话');
});

test('2026-12-04 23:06 现场复现：切网导致的瞬时异常与非认证错误不得踢回登录页', () => {
  assert.equal(
    decideRefreshFailure(new Error('java.net.SocketException: Software caused connection abort')),
    'keep-active',
    '切网断连是传输层瞬时异常，RT 仍有效，必须保留登录态',
  );
  assert.equal(
    decideRefreshFailure(new Error('请求超时（25s）：/sso/app/v3/token/refresh')),
    'keep-active',
    '请求超时不得当成 RT 失效',
  );
  assert.equal(
    decideRefreshFailure(new ApiError(12110009, '服务器开小差', '/biz/v5/secure/teeIndiv4App')),
    'keep-active',
    '取密钥池失败与登录态无关，不得踢回登录页',
  );
  assert.equal(
    decideRefreshFailure(new ApiError(12110009, '服务器开小差', PATH_TOKEN_REFRESH)),
    'keep-active',
    '服务端临时开小差（1211xxxx）不是令牌失效',
  );
  assert.equal(
    decideRefreshFailure(new ApiError(502, 'Bad Gateway', PATH_TOKEN_REFRESH)),
    'keep-active',
    '网关 5xx 不是令牌失效',
  );
});

test('续期接口返回 1201xxxx 认证拒收码时必须切 relogin', () => {
  for (const code of [12010101, 12010103, 12010104, 12010201, 12010202, 12010203, 12010204]) {
    assert.equal(
      decideRefreshFailure(new ApiError(code, '登录状态已过期，请重新登录', PATH_TOKEN_REFRESH)),
      'relogin',
      `refresh 返回 ${code} 说明会话/RT 已被服务端拒绝，应提示重新登录`,
    );
  }
  assert.equal(
    decideRefreshFailure(new ApiError(12010101, '登录状态已过期', '/biz/v5/secure/teeIndiv4App')),
    'keep-active',
    '非 refresh 路径的错误不应直接判定 RT 失效',
  );
});

// ── session.ts 生命周期代次守卫（行为测试）──────────────────────────────────
// session.ts 依赖 react-native 原生桥，Node 下用模块解析钩子替换为最小 fake，
// 被测逻辑仍是生产模块本身。
const hasRegisterHooks = typeof registerHooks === 'function';

function dataUrl(code: string): string {
  return `data:text/javascript,${encodeURIComponent(code)}`;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason?: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const rnFake = {
  storage: new Map<string, string>(),
  log: [] as string[],
};
(globalThis as any).__xpengSessionRnFake = rnFake;
const reactNativeStubUrl = dataUrl(`
export const NativeModules = {
  XpengNet: {
    async storageGet(k) { return globalThis.__xpengSessionRnFake.storage.get(k) ?? null; },
    async storageSet(k, v) { globalThis.__xpengSessionRnFake.storage.set(k, v); },
    async storageRemove(k) { globalThis.__xpengSessionRnFake.storage.delete(k); },
    async post() { throw new Error('unexpected network in test'); },
    log(_level, _tag, message) { globalThis.__xpengSessionRnFake.log.push(String(message)); },
    async refreshWidgets() { return 0; },
    scheduleTimer() { return null; },
    cancelTimer() { return null; },
  },
};
export class NativeEventEmitter {
  constructor() {}
  addListener() { return { remove() {} }; }
  removeAllListeners() {}
}
`);

if (hasRegisterHooks) {
  registerHooks({
    resolve(
      specifier: string,
      context: any,
      nextResolve: (specifier: string, context: any) => any,
    ) {
      if (specifier === 'react-native') {
        return { url: reactNativeStubUrl, shortCircuit: true };
      }
      try {
        return nextResolve(specifier, context);
      } catch (error) {
        if (!specifier.endsWith('.ts')) {
          try {
            return nextResolve(`${specifier}.ts`, context);
          } catch {
            // 保留原始解析错误。
          }
        }
        throw error;
      }
    },
  });
}

const sessionModule: any = hasRegisterHooks
  ? await import('../apps/mobile/src/core/session.ts')
  : null;

function makeSession(uid: number, label: string): Session {
  const now = Date.now();
  return {
    accessToken: `eyJat-${label}`,
    refreshToken: `eyJrt-${label}`,
    uid,
    issuedAt: now,
    expiresAt: now + 7_200_000,
    refreshExpiresAt: now + 7_776_000_000,
  };
}

function refreshSuccessResult(at: string, rt: string): CallResult {
  return {
    json: {
      code: 200,
      data: {
        accessToken: wrapJwt(at, 7),
        refreshToken: wrapJwt(rt, 5),
        expiresIn: 7200,
        refreshExpiresIn: 7776000,
      },
    },
    pool: POOL,
    raw: { status: 200, body: '', setCookie: [] },
  } as CallResult;
}

function storedSessionUid(): number | null {
  const raw = rnFake.storage.get(StorageKey.session);
  if (!raw) return null;
  return (JSON.parse(raw) as { session: Session }).session.uid;
}

function storedSessionToken(): string | null {
  const raw = rnFake.storage.get(StorageKey.session);
  if (!raw) return null;
  return (JSON.parse(raw) as { session: Session }).session.accessToken;
}

async function resetSessionTests(): Promise<void> {
  const { sessionStore } = sessionModule;
  if (sessionStore.current.kind === 'active') await sessionStore.logout().catch(() => {});
  else rnFake.storage.clear();
  rnFake.storage.clear();
  rnFake.log.length = 0;
}

test('会话代次守卫：A 在途续期迟到拒收，不得踢掉已 adopt 的 B', { skip: !hasRegisterHooks }, async () => {
  await resetSessionTests();
  const { sessionStore } = sessionModule;
  const A = makeSession(9001, 'a1');
  const B = makeSession(9002, 'b1');
  const seen: Array<number | string | null> = [];
  const unsub = sessionStore.onSessionInvalidated((uid: number | string | null) => seen.push(uid));

  await sessionStore.adopt(A);
  seen.length = 0;

  const entered = deferred<void>();
  const gate = deferred<CallResult>();
  (sessionStore.api as any).post = () => {
    entered.resolve();
    return gate.promise;
  };

  const pending = sessionStore.refreshNow();
  await entered.promise;
  await sessionStore.logout();
  await sessionStore.adopt(B);
  const timerAfterAdopt = (sessionStore as any).timer;

  gate.reject(new ApiError(12010101, '登录状态已过期', PATH_TOKEN_REFRESH));
  await assert.rejects(pending);

  assert.equal(sessionStore.current.kind, 'active');
  assert.equal(sessionStore.current.session.uid, B.uid, 'B 必须保持 active');
  assert.equal(sessionStore.current.session.accessToken, B.accessToken);
  assert.notEqual((sessionStore as any).timer, null, 'B 的定时器不得被旧续期停掉');
  assert.equal((sessionStore as any).timer, timerAfterAdopt, 'B 的定时器应保持原实例');
  assert.deepEqual(seen, [A.uid], '旧续期拒收不得再次触发 onSessionInvalidated');
  assert.equal(storedSessionUid(), B.uid, '持久化不得被旧拒绝清掉或回退');
  unsub();
  await sessionStore.logout();
});

test('会话代次守卫：A 在途续期迟到成功，不得覆盖已 adopt 的 B', { skip: !hasRegisterHooks }, async () => {
  await resetSessionTests();
  const { sessionStore } = sessionModule;
  const A = makeSession(9003, 'a2');
  const B = makeSession(9004, 'b2');

  await sessionStore.adopt(A);

  const entered = deferred<void>();
  const gate = deferred<CallResult>();
  (sessionStore.api as any).post = () => {
    entered.resolve();
    return gate.promise;
  };

  const pending = sessionStore.refreshNow();
  await entered.promise;
  await sessionStore.logout();
  await sessionStore.adopt(B);

  gate.resolve(refreshSuccessResult('eyJat-stale', 'eyJrt-stale'));
  await assert.rejects(pending);

  assert.equal(sessionStore.current.kind, 'active');
  assert.equal(sessionStore.current.session.uid, B.uid, 'B 必须保持 active');
  assert.equal(sessionStore.current.session.accessToken, B.accessToken, '内存状态不得被 A 的续期结果覆盖');
  assert.equal(storedSessionUid(), B.uid, '持久化不得被 A 的续期结果覆盖');
  assert.equal(storedSessionToken(), B.accessToken, '持久化 token 必须是 B 的');
  await sessionStore.logout();
});

test('会话代次守卫：同 uid 登出后快速重登 A2，A1 旧续期迟到拒收/成功均不影响 A2', { skip: !hasRegisterHooks }, async () => {
  await resetSessionTests();
  const { sessionStore } = sessionModule;
  const A1 = makeSession(9010, 'old');
  const A2 = makeSession(9010, 'new');
  const seen: Array<number | string | null> = [];
  const unsub = sessionStore.onSessionInvalidated((uid: number | string | null) => seen.push(uid));

  // 场景一：迟到拒收
  await sessionStore.adopt(A1);
  seen.length = 0;
  const entered1 = deferred<void>();
  const gate1 = deferred<CallResult>();
  (sessionStore.api as any).post = () => {
    entered1.resolve();
    return gate1.promise;
  };
  const pending1 = sessionStore.refreshNow();
  await entered1.promise;
  await sessionStore.logout();
  await sessionStore.adopt(A2);
  const timerAfterAdopt = (sessionStore as any).timer;
  gate1.reject(new ApiError(12010101, '登录状态已过期', PATH_TOKEN_REFRESH));
  await assert.rejects(pending1);

  assert.equal(sessionStore.current.kind, 'active');
  assert.equal(sessionStore.current.session.accessToken, A2.accessToken, 'A2 不得被 A1 的迟到拒收踢掉');
  assert.notEqual((sessionStore as any).timer, null);
  assert.equal((sessionStore as any).timer, timerAfterAdopt);
  assert.deepEqual(seen, [A1.uid], 'A1 迟到拒收不得再次通知失效');
  assert.equal(storedSessionToken(), A2.accessToken);

  // 场景二：迟到成功
  await sessionStore.logout();
  seen.length = 0;
  const A1b = makeSession(9010, 'old2');
  await sessionStore.adopt(A1b);
  const entered2 = deferred<void>();
  const gate2 = deferred<CallResult>();
  (sessionStore.api as any).post = () => {
    entered2.resolve();
    return gate2.promise;
  };
  const pending2 = sessionStore.refreshNow();
  await entered2.promise;
  await sessionStore.logout();
  await sessionStore.adopt(A2);
  gate2.resolve(refreshSuccessResult('eyJat-old2', 'eyJrt-old2'));
  await assert.rejects(pending2);

  assert.equal(sessionStore.current.kind, 'active');
  assert.equal(sessionStore.current.session.accessToken, A2.accessToken, 'A2 不得被 A1 的迟到成功覆盖');
  assert.equal(storedSessionToken(), A2.accessToken, '持久化 token 必须仍是 A2 的');
  unsub();
  await sessionStore.logout();
});

async function waitForSession(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  assert.fail(`等待超时：${label}`);
}

async function assertStaleBusinessCallDoesNotRefresh(A: Session, next: Session, label: string): Promise<void> {
  await resetSessionTests();
  const { sessionStore } = sessionModule;
  const seen: Array<number | string | null> = [];
  const unsub = sessionStore.onSessionInvalidated((uid: number | string | null) => seen.push(uid));
  try {
    await sessionStore.adopt(A);
    seen.length = 0;

    const entered = deferred<void>();
    const gate = deferred<CallResult>();
    const paths: string[] = [];
    (sessionStore.api as any).post = (_host: string, path: string) => {
      paths.push(path);
      entered.resolve();
      return gate.promise;
    };

    const pending = sessionStore.call('/biz/v5/test/demo');
    await entered.promise;
    // A 的业务请求在途期间登出并 adopt 新会话。
    await sessionStore.logout();
    await sessionStore.adopt(next);
    const timerAfterAdopt = (sessionStore as any).timer;
    seen.length = 0;
    paths.length = 0;

    gate.resolve({
      json: { code: 12010101, desc: '登录状态已过期' },
      pool: POOL,
      raw: { status: 200, body: '', setCookie: [] },
    } as CallResult);
    await assert.rejects(pending);

    assert.deepEqual(paths, [], `${label}: A 的业务请求过期后不得再触发续期请求`);
    assert.equal(sessionStore.current.kind, 'active', `${label}: 新会话必须保持 active`);
    assert.equal(sessionStore.current.session.uid, next.uid, `${label}: 会话不得被旧请求改变`);
    assert.equal(sessionStore.current.session.accessToken, next.accessToken, `${label}: 不得覆盖新会话 token`);
    assert.notEqual((sessionStore as any).timer, null, `${label}: 新会话定时器不得被旧请求停掉`);
    assert.equal((sessionStore as any).timer, timerAfterAdopt, `${label}: 新会话定时器应保持原实例`);
    assert.deepEqual(seen, [], `${label}: 旧业务请求不得触发 onSessionInvalidated`);
    assert.equal(storedSessionToken(), next.accessToken, `${label}: 持久化必须仍是新会话 token`);
  } finally {
    unsub();
    if (sessionStore.current.kind === 'active') await sessionStore.logout();
  }
}

test('会话代次守卫：A 在途业务 call 过期返回时已 adopt B，不触发续期且不踢 B', { skip: !hasRegisterHooks }, async () => {
  await assertStaleBusinessCallDoesNotRefresh(
    makeSession(9101, 'biz-a'),
    makeSession(9102, 'biz-b'),
    '换号 adopt(B)',
  );
});

test('会话代次守卫：A 在途业务 call 过期返回时已同 uid adopt A2，不触发续期且不影响 A2', { skip: !hasRegisterHooks }, async () => {
  await assertStaleBusinessCallDoesNotRefresh(
    makeSession(9103, 'biz-a1'),
    makeSession(9103, 'biz-a2'),
    '同 uid adopt(A2)',
  );
});

test('会话代次守卫：冷启排队续期执行前已 adopt B，排队续期被跳过且不影响 B', { skip: !hasRegisterHooks }, async () => {
  await resetSessionTests();
  const { sessionStore } = sessionModule;
  const saved = makeSession(9201, 'cold');
  saved.issuedAt = Date.now() - 7_200_000;
  saved.expiresAt = Date.now() - 1_000;
  rnFake.storage.set(StorageKey.deviceId, 'a'.repeat(32));
  rnFake.storage.set(StorageKey.session, JSON.stringify({ session: saved, lastRefreshAt: saved.issuedAt }));

  const paths: string[] = [];
  (sessionStore.api as any).post = (_host: string, path: string) => {
    paths.push(path);
    return Promise.reject(new Error('排队冷启续期不应发起请求'));
  };

  // 占住串行队列，让 init 的冷启续期只入队、尚未执行。
  const blocker = deferred<void>();
  const blockerDone = (sessionStore as any).requestQueue.run(() => blocker.promise);

  const initPromise = sessionStore.init();
  await waitForSession(
    () => rnFake.log.some((message: string) => message.includes('coldStart=refresh')),
    'init 进入冷启续期',
  );
  const B = makeSession(9202, 'cold-b');
  await sessionStore.adopt(B);
  const timerAfterAdopt = (sessionStore as any).timer;

  blocker.resolve();
  await blockerDone;
  await initPromise;

  assert.deepEqual(paths, [], '排队冷启续期在 adopt(B) 后必须被跳过，不得发起续期请求');
  assert.equal(sessionStore.current.kind, 'active');
  assert.equal(sessionStore.current.session.uid, B.uid, 'B 必须保持 active');
  assert.equal(sessionStore.current.session.accessToken, B.accessToken, 'B 的 token 不得被旧冷启续期影响');
  assert.notEqual((sessionStore as any).timer, null, 'B 的定时器不得被旧冷启续期停掉');
  assert.equal((sessionStore as any).timer, timerAfterAdopt, 'B 的定时器应保持原实例');
  assert.equal(storedSessionToken(), B.accessToken, '持久化必须仍是 B 的 token');
  await sessionStore.logout();
});
