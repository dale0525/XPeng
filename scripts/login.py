#!/usr/bin/env python3
"""手机号登录：发码 → 校验验证码 → 换 token → 落盘。

链路（全部在同一个 ``Xp-Xid`` 会话里）：

1. ``POST /verification/app/v5/sms/code``        发短信，响应下发 ``XP-Xid``
2. ``POST /verification/app/v3/sms/validate``    校验验证码，把通过状态写进会话
3. ``POST /sso/app/v5/smsLogin``                 只带 mobile，从会话取状态换 token

**为什么验证码不能直接交给 smsLogin**：实测只传 ``mobile`` 时 smsLogin 也返回
``12001402 短信验证码错误``，而不是「code 不能为空」；换 ``code``/``smsCode``/
``verifyCode`` 三种字段名结果一致。而 ``sms/validate`` 缺字段时会明确报
``code不能为空``/``smsType不能为空``。即验证码由 sms/validate 消化，smsLogin
只认会话状态。

**滑块**：发码那一步需要易盾票据，本脚本不做——票据绑定服务端会话与轨迹风控，
脚本生成的轨迹过不了。拿到票据的方式是让官方 App 发码，再把 ``XP-Xid`` 与
验证码喂进来（见 ``--xid``）。

用法：
    # 官方 App 已发码，从抓包或 App 拿到 xid 与验证码
    pixi run -e rev python scripts/login.py --xid <uuid> --code 1234

    # 自研侧直接发码（需要预先拿到易盾票据 validate）
    pixi run -e rev python scripts/login.py --validate <票据>
"""

import argparse
import base64
import glob
import hashlib
import hmac
import json
import os
import shutil
import sys
import tempfile
import time
import uuid

_HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, _HERE)

# probe/selfclient 一律**延迟导入**：它们顶层会读 work/local.env 的
# XP_SECRET/XP_DI，模块级 import 会让 --self-test 在干净 worktree（没有
# work/local.env、也没有签名 secret 的独立复测环境）连自检都进不去。
# 只有真正发网络请求的函数内部才 import 它们。

ROOT = os.path.dirname(_HERE)
LIVE = os.path.join(ROOT, 'work/live')
UC = 'apps-uc.xiaopeng.com'

SMS_TYPE = '11'  # 登录场景；服务端对 1/2/11/21/31 不校验取值，只要求非空

# 易盾验证码 ID，来自 App 运行时内存里的 NetEaseCaptchaId（2026-10-31 取证）。
# drag/validate 必须带上它，否则服务端无法定位是哪个验证码实例。
CAPTCHA_ID = 'f6c14777879d4a75b683b29be6709db6'

# smsLogin 请求体里的设备信息，取自 4.2.0 真机抓包。服务端据此回填
# sData.lastDeviceModel / lastDeviceBrand（缺这两项时这两个字段为空）。
# 注意：它**不是**业务接口 12010101 的成因——那个是请求头缺 Xp-Uid 导致的。
DEVICE_MODEL = 'sdk_gphone64_arm64'
DEVICE_BRAND = 'google'

# drag/validate 的 sceneType 白名单。未知场景返回 12051100，已知场景返回 200。
# 2026-11-01 从 4.2.0 真实登录流量里看到第二道滑块用的是 **LGN**，不是 SMS：
#   smsLogin → 12040101 → drag/validate{sceneType:"LGN"} → 200{valid:true} → smsLogin 200。
# 此前枚举漏了 LGN，导致第二道滑块票据一直被以错误场景提交。
SECOND_DRAG_SCENES = ('LGN', 'SMS', 'RESET', 'REG', 'RESET_PASSWORD', 'CANCEL_ACCOUNT')

# 第二道滑块（smsLogin 返回 12040101 之后那道）的真实场景。
SECOND_DRAG_SCENE = 'LGN'

# 第二道滑块票据在内层明文里的候选字段名。依据：accessToken/refreshToken 就是
# 以 `&accessToken=…` 形式追加在内层明文末尾的（研究文档 §4.4、§4.6）。
INNER_TICKET_FIELDS = ('validate', 'ptoken', 'captchaValidate')

# 旧版 smsLogin 端点。实测 v3/v4 仍可用（返 12001402 而非 12001100），
# 但 dex 字符串池里只有 v5/smsLogin —— 说明 v3/v4 是服务端保留的旧路由，
# App 从不调用。旧版可能没有第二道滑块，故列为待验候选。
OLD_SMSLOGIN_VERSIONS = (3, 4)


TRACE_DIR = os.path.join(LIVE, 'trace')
_TRACE_SEQ = [0]


def _trace(path, body, pool, raw, parsed):
    """把一次请求的完整上下文落盘，供事后离线诊断。

    为什么必须存 **密钥池**：``sData`` 是用服务端当次下发的密钥池加密的，
    而 ``selfclient.keys()`` 每次调用都可能返回不同的一套。若不在请求时刻
    存下来，事后拿到 ``sData`` 也无从解密——只能再发一条短信重来。
    """
    try:
        os.makedirs(TRACE_DIR, exist_ok=True)
        _TRACE_SEQ[0] += 1
        name = os.path.basename(path).replace('/', '_') or 'root'
        fn = os.path.join(TRACE_DIR, f'{int(time.time()*1000)}_{_TRACE_SEQ[0]:03d}_{name}.json')
        with open(fn, 'w') as f:
            json.dump({
                'path': path,
                'body': body,
                'keypool': {str(k): v.hex() for k, v in (pool or {}).items()},
                'response': parsed,
                'raw': raw[:200000],
            }, f, ensure_ascii=False)
        return fn
    except Exception:
        return None


def _call(path, body, xid=None, inner_extra=''):
    """带双层签名的 POST，返回 (json, set_cookie 列表)。

    ``inner_extra`` 追加到 ``Xp-Authorization`` 内层明文末尾（形如
    ``&validate=…``）。内层是唯一客户端可控、且实测仍能正常解封的载体——
    已知 accessToken/refreshToken 就走这条路。
    """
    import probe
    import selfclient

    di = selfclient.device_id()
    pool = selfclient.keys(di)
    ts = int(time.time() * 1000)
    xp = probe.base_headers(ts)
    xp['Xp-Client'] = xp['Xp-Client'].replace(probe.DI, di)
    if xid:
        xp['Xp-Xid'] = xid
    inner = hmac.new(probe.SECRET.encode(), probe.canon('POST', body, xp).encode(),
                     hashlib.sha256).hexdigest()
    plain = (str(uuid.uuid4())
             + base64.b64encode(json.dumps({'xpSign': inner},
                                           separators=(',', ':')).encode()).decode()
             + inner_extra)
    xp['Xp-Authorization'] = probe.build_auth(
        None, di, 3, pool[3], plain.encode(), version=2, nonce_length=36, ts_ms=ts)
    hh = dict(xp)
    hh['Xp-Signature'] = hmac.new(probe.SECRET.encode(),
                                  probe.canon('POST', body, hh).encode(),
                                  hashlib.sha256).hexdigest()
    raw = probe.http(UC, path, hh, body, mtls=True)
    cookies = [line.split(':', 1)[1].strip()
               for line in raw.split('\r\n')
               if line.lower().startswith('set-cookie:')]
    s = probe.dechunk(raw)
    parsed = json.loads(s[:s.rindex('}') + 1])
    _trace(path, body, pool, raw, parsed)
    return parsed, cookies


def _call_pooled(path, body, xid=None, inner_extra=''):
    """同 ``_call``，但额外返回**本次请求用的密钥池**。

    ``sData`` 是用「服务端当次下发的密钥池」加密的，而该池每次调用
    ``/biz/v5/secure/teeIndiv4App`` 都会变（2026-11-01 实测两次取池不同）。
    所以必须把「发 smsLogin 那次用的池」与响应绑定返回，不能事后再取一份。
    """
    import selfclient

    captured = {}

    orig = selfclient.keys

    def _spy(di=None):
        p = orig(di)
        captured['pool'] = p
        return p

    selfclient.keys = _spy
    try:
        r, cookies = _call(path, body, xid=xid, inner_extra=inner_extra)
    finally:
        selfclient.keys = orig
    return r, cookies, captured.get('pool')


def _xid_of(cookies):
    for c in cookies:
        name, _, rest = c.partition('=')
        if name.strip().lower().endswith('xid'):
            return rest.split(';')[0].strip()
    return None


def send_code(mobile, validate=None):
    """发短信，返回会话 xid。validate 为易盾票据时先过滑块校验。

    三步走（2026-10-31 从 App 堆快照取证）：

    1. 建会话：不带票据调 ``sms/code``，预期 ``12040101``，但响应会下发
       ``XP-Xid`` cookie。
    2. 校验滑块：``drag/validate``，body 是
       ``{sceneType:"SMS", mobile, captchaId, validate}``。票据放这里，**不是**
       放 ``sms/code``——后者根本不读 ``validate``，这正是长期卡在
       ``12040106`` 的原因。返回 ``data.valid`` 为 true 才继续。
    3. 发码：同一会话再调 ``sms/code``（body 只有 mobile + smsType）。

    票据是一次性的：``drag/validate`` 成功即消费，重复提交必返回 false。
    """
    base = {'mobile': mobile, 'smsType': SMS_TYPE}
    base_json = json.dumps(base)

    if not validate:
        r, cookies = _call('/verification/app/v5/sms/code', base_json)
        if r.get('code') != 200:
            raise RuntimeError(f"发码失败: {r.get('code')} {r.get('desc') or r.get('msg')}")
        xid = _xid_of(cookies)
        if not xid:
            raise RuntimeError('发码成功但响应里没有 XP-Xid，无法继续')
        return xid

    # 1. 建会话。预期 12040101（还没过滑块），但 cookie 会下发。
    _, cookies = _call('/verification/app/v5/sms/code', base_json)
    xid = _xid_of(cookies)
    if not xid:
        raise RuntimeError('发码接口没有下发 XP-Xid，无法建立会话')

    # 2. 校验滑块票据。票据只能成功一次，失败即无法重试。
    drag_body = json.dumps({
        'sceneType': 'SMS',
        'mobile': mobile,
        'captchaId': CAPTCHA_ID,
        'validate': validate,
    }, separators=(',', ':'))
    r, _ = _call('/verification/app/v3/drag/validate', drag_body, xid=xid)
    if r.get('code') != 200:
        raise RuntimeError(
            f"滑块校验请求失败: {r.get('code')} {r.get('desc') or r.get('msg')}")
    if not (r.get('data') or {}).get('valid'):
        raise RuntimeError(
            '滑块票据未通过（validate 只能用一次：可能已被消费或已过期），'
            '请重新拖一次滑块')

    # 3. 同一会话发码。
    r, cookies2 = _call('/verification/app/v5/sms/code', base_json, xid=xid)
    if r.get('code') != 200:
        raise RuntimeError(f"发码失败: {r.get('code')} {r.get('desc') or r.get('msg')}")
    return _xid_of(cookies2) or xid


def verify_code(mobile, code, xid):
    """校验验证码；通过后状态记在服务端会话里。"""
    r, _ = _call('/verification/app/v3/sms/validate',
                 json.dumps({'mobile': mobile, 'smsType': SMS_TYPE, 'code': code}),
                 xid=xid)
    if r.get('code') != 200:
        raise RuntimeError(f"验证码校验失败: {r.get('code')} {r.get('desc') or r.get('msg')}")
    return r.get('data')


def try_second_drag(mobile, xid, validate, captcha_id=None):
    """第二道滑块：把票据提交给 ``drag/validate``，场景必须是 ``LGN``。

    **2026-11-01 从 4.2.0 真实登录流量取证确定**（此前结论被推翻）：
    ``drag/validate`` 在 ``sceneType:"LGN"`` 下**确实会写会话**——真实时序为

        smsLogin → 12040101
        drag/validate{sceneType:"LGN", mobile, captchaId, validate} → 200 {valid:true}
        smsLogin → 200 {sData: "WEEB…"}

    2026-10-31 之所以判定它「只判定、不写会话」，是因为当时用 ``sceneType:"SMS"``
    提交：SMS 是**发码前那道**滑块的场景，用它提交第二道滑块的票据不会解锁
    ``smsLogin``。LGN 当时不在枚举出的白名单里，被漏掉了。

    返回 ``(out, data)``；``data`` 非 ``None`` 表示已换到 token。
    """
    out = []
    drag_body = json.dumps({
        'sceneType': SECOND_DRAG_SCENE,
        'mobile': mobile,
        'captchaId': captcha_id or CAPTCHA_ID,
        'validate': validate,
    }, separators=(',', ':'))
    r, _ = _call('/verification/app/v3/drag/validate', drag_body, xid=xid)
    out.append(f'drag/validate({SECOND_DRAG_SCENE}): {r.get("code")} '
               f'valid={(r.get("data") or {}).get("valid")}')
    if r.get('code') != 200 or not (r.get('data') or {}).get('valid'):
        return out, None
    # smsLogin 按版本依次试：4.2.0 真机走 v3（2026-11-01 抓包确认），v5 是
    # 5.19.0 的路径。两版服务端都可能只认自己那条，故 v3 优先、v5 兜底。
    body = smslogin_body(mobile)
    for v in (3, 5):
        r2, _, pool2 = _call_pooled(f'/sso/app/v{v}/smsLogin', body, xid=xid)
        d = r2.get('data')
        keys = sorted(d.keys()) if isinstance(d, dict) else type(d).__name__
        out.append(f'v{v}/smsLogin: {r2.get("code")} data_keys={keys}')
        if r2.get('code') == 200:
            # 把这次的密钥池挂到 data 上，解密 sData 时必须用同一套
            if isinstance(d, dict):
                d['_keypool'] = pool2
                try:
                    d['_uid'] = unwrap_sdata(d['sData'], pool=pool2).get('uid')
                except Exception:
                    pass
            return out, d
    return out, None


def _b64(text):
    """base64 解码；损坏的信封给清晰错误，而不是裸 ``binascii`` 异常。"""
    try:
        return base64.b64decode(text, validate=True)
    except (TypeError, ValueError) as e:
        raise ValueError(f'信封不是合法 base64（长度 {len(text or "")}）') from e


def _keys_now(allow_net):
    """现取一套服务端密钥池。**会联网**：只能由生产路径走，自检一律禁止。"""
    if not allow_net:
        raise ValueError('离线/自检路径禁止联网取密钥池')
    import selfclient
    return selfclient.keys()


def _gcm_open(raw, keys, what):
    """按 WEEB/sData 公共头（keyIndex@3、iv@47..59）解 AES-GCM，返回明文。"""
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    idx = raw[3]
    if not keys:
        raise ValueError(f'没有密钥池，无法解 {what}')
    if idx not in keys:
        raise ValueError(f'keyIndex={idx} 不在密钥池里（有 {sorted(keys)}）')
    return AESGCM(keys[idx]).decrypt(raw[47:59], raw[59:], None)


def unwrap_sdata(sdata, pool=None, allow_net=True):
    """解开 ``smsLogin`` 返回的 ``sData`` 信封，返回内层 dict。

    ``sData`` 是「外层 WEEB 套内层 JSON」：外层解开后是 ``32B 随机 + JSON``，
    JSON 里的 ``accessToken``/``refreshToken`` 本身又是 WEEB 信封（各 1436 字符），
    需再用同一套 keypool 解一次才是 JWT。

    外层布局与 ``renew.unwrap_weeb`` 相同（``XA`` + ver + keyIndex@3 +
    iv@47..59 + ct@59..），区别是明文不固定 1000 B、且前 32 B 是随机数。

    **密钥只认服务端当次下发的密钥池**（2026-11-01 实测）：``selfclient.keys()``
    每次调 ``/biz/v5/secure/teeIndiv4App`` 取一套，请求信封用的就是这套，服务端
    也用同一套加 ``sData``。本地 tee 里是设备自己存的另一份，与服务端按
    deviceId 下发的不一定同步，用它解必 ``InvalidTag``——所以原先那条 tee 兜底
    已移除（也避免把 probe/unseal 拖进自检路径）。

    ``allow_net=False`` 时禁止任何联网取池（``--self-test`` 用这个）。
    """
    raw = _b64(sdata)
    if len(raw) < 60:
        raise ValueError(f'sData 太短: {len(raw)} B')
    if raw[:2] != b'XA':
        raise ValueError(f'sData 标记不是 XA: {raw[:2]!r}')
    keys = pool or (_keys_now(allow_net) if allow_net else None)
    pt = _gcm_open(raw, keys, 'sData')
    return json.loads(pt[32:].decode())


def unwrap_token_weeb(weeb, pool=None, allow_net=True):
    """把 ``sData`` 内层的 ``accessToken``/``refreshToken`` 信封解成 JWT。

    布局与 ``renew.unwrap_weeb`` 一致（``XA`` + ver + keyIndex@3 + iv@47..59 +
    ct@59..，明文 = 32 B 随机 + 968 B JWT）。

    为什么不直接 ``import renew``：``renew.py`` 顶层 ``import probe`` 会触发
    ``local_env.get('XP_SECRET')``，在没有 ``work/local.env`` 的干净环境（例如
    独立复测）直接抛错，而 ``--self-test`` 必须能在那种环境跑。AES-GCM 的
    解开逻辑就这几行，重复在这里比让自检依赖签名配置划算。
    """
    raw = _b64(weeb)
    if len(raw) < 60:
        raise ValueError(f'WEEB 太短: {len(raw)} B')
    if raw[:2] != b'XA':
        raise ValueError(f'WEEB 标记不是 XA: {raw[:2]!r}')
    keys = pool or (_keys_now(allow_net) if allow_net else None)
    pt = _gcm_open(raw, keys, 'WEEB 信封')
    if len(pt) != 1000:
        raise ValueError(f'明文长度异常: {len(pt)} B（预期 1000）')
    jwt = pt[32:].decode()
    if not jwt.startswith('eyJ'):
        raise ValueError('明文 [32:] 不是 JWT')
    return jwt


def tokens_of(data):
    """从 ``smsLogin`` 的 data 取 (accessToken, refreshToken)。

    兼容两种返回结构：

    - 5.19.0：``{"accessToken": "WEEB…", "refreshToken": "WEEB…"}``
    - 4.2.0：``{"sData": "XA…"}`` —— 需解外层信封才能拿到内层同名字段

    返回的是**信封字符串**（不是 JWT）；``save()`` 负责用同次请求的密钥池解成
    JWT 再落盘，并把信封留档到 ``at_weeb.txt``。
    """
    if not isinstance(data, dict):
        return None, None
    if data.get('accessToken'):
        return data['accessToken'], data.get('refreshToken')
    if data.get('sData'):
        inner = unwrap_sdata(data['sData'], pool=data.get('_keypool'))
        return inner.get('accessToken'), inner.get('refreshToken')
    return None, None


def smslogin_body(mobile):
    """``smsLogin`` 的请求体，字段与顺序对齐 4.2.0 真机抓包。

    带上 ``deviceModel``/``deviceBrand`` 才能让服务端回填 ``sData`` 里的设备
    字段（见 ``DEVICE_MODEL`` 处注释）。
    """
    return json.dumps({
        'ext': '',
        'deviceUserName': None,
        'mobile': mobile,
        'deviceModel': DEVICE_MODEL,
        'deviceBrand': DEVICE_BRAND,
    }, separators=(',', ':'))


def login(mobile, xid):
    """换 token。返回 (accessToken, refreshToken, 本次请求的密钥池)。

    池一并返回是给 ``save()`` 用的：信封只能用「发这次请求时的池」解开，而该池
    只能在这里拿到（每次请求都换）。
    """
    r, _, pool = _call_pooled('/sso/app/v5/smsLogin', smslogin_body(mobile), xid=xid)
    if r.get('code') != 200:
        raise RuntimeError(f"登录失败: {r.get('code')} {r.get('desc') or r.get('msg')}")
    at, rt = tokens_of({**(r.get('data') or {}), '_keypool': pool})
    if not at:
        raise RuntimeError(f"登录返回 200 但取不到 token：keys={sorted(r['data'])}")
    return at, rt, pool


def _write_atomic(path, text, mode=0o600):
    """原子写：同目录临时文件 + ``os.replace``，失败不留半写文件。"""
    d = os.path.dirname(path) or '.'
    os.makedirs(d, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=d, prefix='.', suffix='.tmp')
    try:
        with os.fdopen(fd, 'w') as f:
            f.write(text)
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _to_jwt(token, pool, allow_net=True):
    """token 已是 JWT 就原样返回；是 WEEB 信封就用 ``pool`` 解成 JWT。

    错误信息只说类型和长度，**不打印 token 片段**——异常信息会进日志、issue、截图。
    """
    if not token:
        raise ValueError('空 token')
    if token.startswith('eyJ'):
        return token            # 已经是 JWT（renew.py 的落盘口径），不需要再解
    if not token.startswith('WEEB'):
        raise ValueError(f'token 既不是 JWT（eyJ…）也不是 WEEB 信封（长度 {len(token)}）')
    return unwrap_token_weeb(token, pool=pool, allow_net=allow_net)


def save(at, rt, uid=None, pool=None, live=None):
    """落盘 token：**JWT** 写 access_token.txt / refresh_token.txt。

    为什么必须解封再落盘（463963a 起的回归）：``smsLogin`` 返回的
    ``accessToken``/``refreshToken`` 是 1436 字符的 WEEB 信封，而
    ``renew.call()``/``token_mgr.py``/``mqtt-send.py`` 把 ``access_token.txt``
    的内容原样当 token 用——写信封进去，所有业务接口恒
    ``12010104 登录状态已过期``。信封只能用「当次 smsLogin 请求所用的密钥池」
    解开（每次请求都换），所以 ``pool`` 必须由调用方显式传入（login-ui.py 传
    ``data['_keypool']``，login.py 自己的 ``login()`` 一并返回）。不给 ``pool``
    时会打印警告并回退到现取密钥池（联网，多半 ``InvalidTag``）。

    ``uid`` 一并存：业务请求的 ``Xp-Uid`` 必须是 token 所属账号，
    否则带 token 也恒 ``12010101``（2026-11-01 实测）。

    顺序：**先解封成功、再落盘**。解不开就抛 ``RuntimeError``（调用方以非 0 退出），
    ``access_token.txt``/``refresh_token.txt``/``at_weeb.txt`` 全都保持原样，
    不会留下写坏的 token 或半写的信封。所有文件都是原子写 + 0600。

    ``live`` 仅供 ``--self-test`` 指到临时目录，生产路径用默认的 ``work/live``。
    返回 ``(jwt_at, jwt_rt)``。
    """
    live = live or LIVE
    atp = os.path.join(live, 'access_token.txt')
    rtp = os.path.join(live, 'refresh_token.txt')
    weebp = os.path.join(live, 'at_weeb.txt')

    if not rt:
        raise RuntimeError('登录响应里没有 refreshToken，不落半截 token')
    if pool is None and any(str(t).startswith('WEEB') for t in (at, rt)):
        print('警告: save() 没有收到 pool，回退到现取密钥池（会联网，且多半 InvalidTag）；'
              '调用方应传当次 smsLogin 的 data["_keypool"]', file=sys.stderr)
    try:
        jwt_at = _to_jwt(at, pool)
        jwt_rt = _to_jwt(rt, pool)
    except Exception as e:
        raise RuntimeError(
            f'WEEB 信封解封失败（{type(e).__name__}: {e}）——密钥池必须是签发这批 '
            f'token 的那次 smsLogin 请求所用的池；'
            f'access_token.txt / refresh_token.txt / at_weeb.txt 均未改动') from e

    # 解封成功之后才落盘：失败时连 at_weeb.txt 里的旧信封都保持原样。
    if at and not str(at).startswith('eyJ'):
        _write_atomic(weebp, at)
    _write_atomic(atp, jwt_at)
    _write_atomic(rtp, jwt_rt)
    _write_atomic(atp + '.ts', str(int(time.time())))
    if uid:
        _write_atomic(os.path.join(live, 'uid.txt'), str(uid))
    return jwt_at, jwt_rt


def _pool_of(trace):
    """trace 里落盘的密钥池：hex → bytes，keyIndex 直接用 int 索引。"""
    return {int(k): bytes.fromhex(v) for k, v in (trace.get('keypool') or {}).items()}


# 自检要证明「没动」的会话文件。
_WATCHED = ('access_token.txt', 'access_token.txt.ts', 'refresh_token.txt',
            'at_weeb.txt', 'uid.txt')


def _snapshot(live_dir):
    """会话文件的 (大小, mtime)，用来证明自检没碰它们。"""
    snap = {}
    for n in _WATCHED:
        p = os.path.join(live_dir, n)
        if os.path.exists(p):
            st = os.stat(p)
            snap[n] = (st.st_size, st.st_mtime_ns)
    return snap


# 内置合成信封用的 keyIndex；只在没有 trace 时给自检用。
SYNTH_KEY_INDEX = 7


def _synth_weeb(key, idx=SYNTH_KEY_INDEX):
    """造一个符合 WEEB 布局的信封（只用于自检，不含任何真实 token）。

    布局取自 ``renew.unwrap_weeb`` 的文档：``XA`` + ver@2 + keyIndex@3 +
    43 B（devlen/deviceId/nonceLen/ts_ms/ivLen）+ iv@47..59 + AES-GCM ct，
    明文 = 32 B 随机 + 968 字符伪 JWT。
    """
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    jwt = ('eyJ' + 'A' * 965).encode()      # 968 字符，形态与真实 JWT 一致
    iv = os.urandom(12)
    header = b'XA' + bytes([1, idx]) + b'\x00' * 43
    ct = AESGCM(key).encrypt(iv, os.urandom(32) + jwt, None)
    return base64.b64encode(header + iv + ct).decode()


def self_test(live_dir=None):
    """离线自检：不联网、不需要 work/local.env。

    ``trace/*smsLogin*.json`` 里存了「发那次请求时的密钥池」与响应原文，所以事后
    能离线把真实 WEEB 信封解回 JWT（解封逻辑就是 ``save()`` 用的那条）。检查项：

    1. 用请求当时的池解开 trace 里的 sData 与内层 accessToken/refreshToken
       信封，断言得到 968 字符 ``eyJ…`` JWT；没有 trace（干净 worktree）就把
       真实信封断言标 ``SKIP``，改用内置合成信封验证同一条解码/落盘链路；
    2. 在临时目录真跑一次 ``save()``：JWT 落盘、``at_weeb.txt`` 是原样信封、
       ``.ts`` 与 ``uid.txt`` 照旧、所有文件 0600、没有 ``.tmp`` 半写残留；
    3. 反例：错池、池里缺该信封的 keyIndex、损坏的 base64 信封——都必须给
       清晰错误、不动旧 ``at_weeb.txt``、不写坏 token，且全程 ``allow_net=False``
       绝不联网；
    4. 前后对比 live 目录会话文件的大小与 mtime，断言自检没碰它们。

    用法：pixi run -e rev python scripts/login.py --self-test
          （指到另一份 work/live：--live-dir /path/to/work/live）
    """
    live_dir = live_dir or LIVE
    trace_dir = os.path.join(live_dir, 'trace')
    fails = []
    before = _snapshot(live_dir)

    cases = []
    for fn in sorted(glob.glob(os.path.join(trace_dir, '*smsLogin*.json'))):
        try:
            d = json.load(open(fn))
        except (ValueError, OSError):
            continue
        r = d.get('response') or {}
        data = r.get('data')
        if r.get('code') != 200 or not isinstance(data, dict) or not data.get('sData'):
            continue
        try:
            cases.append((os.path.basename(fn), _pool_of(d), data['sData']))
        except ValueError:
            continue

    print(f'smsLogin trace 可用: {len(cases)} 份（{trace_dir}）')
    fixture = None      # (来源说明, 密钥池, 内层 dict)
    for name, pool, sdata in cases:
        try:
            inner = unwrap_sdata(sdata, pool=pool, allow_net=False)
            j_at = _to_jwt(inner['accessToken'], pool, allow_net=False)
            j_rt = _to_jwt(inner['refreshToken'], pool, allow_net=False)
        except Exception as e:  # noqa: BLE001
            print(f'  [FAIL] {name}: {type(e).__name__}: {e}')
            fails.append(f'{name}: 解封失败 {type(e).__name__}: {e}')
            continue
        good = (j_at.startswith('eyJ') and len(j_at) == 968
                and j_rt.startswith('eyJ') and len(j_rt) == 968)
        print(f'  [{"OK" if good else "FAIL"}] {name}: sData 解出 AT 信封 '
              f'{len(inner["accessToken"])} 字符 → JWT {len(j_at)} 字符 '
              f'({j_at[:3]}…)，RT JWT {len(j_rt)} 字符')
        if not good:
            fails.append(f'{name}: 解出的不是 968 字符 eyJ JWT')
        elif fixture is None:
            fixture = (name, pool, inner)

    if fixture is None:
        key = os.urandom(16)
        pool = {SYNTH_KEY_INDEX: key}
        fixture = ('内置合成信封', pool, {
            'accessToken': _synth_weeb(key),
            'refreshToken': _synth_weeb(key),
            'uid': 'selftest-uid',
        })
        print('  [SKIP] 没有带密钥池的成功 smsLogin trace：跳过真实信封断言，'
              '改用内置合成信封验证同一条解码/落盘链路（不联网，不覆盖服务端真实格式）')

    name, pool, inner = fixture
    uid = inner.get('uid')
    tmp = tempfile.mkdtemp(prefix='login-selftest-')
    try:
        j_at, j_rt = save(inner['accessToken'], inner['refreshToken'],
                          uid=uid, pool=pool, live=tmp)
        at_p = os.path.join(tmp, 'access_token.txt')
        rt_p = os.path.join(tmp, 'refresh_token.txt')
        weeb_p = os.path.join(tmp, 'at_weeb.txt')
        files = [f for f in os.listdir(tmp) if os.path.isfile(os.path.join(tmp, f))]
        checks = {
            'access_token.txt 是 968 字符 eyJ JWT':
                open(at_p).read() == j_at and j_at.startswith('eyJ')
                and len(j_at) == 968,
            'refresh_token.txt 是 968 字符 eyJ JWT':
                open(rt_p).read() == j_rt and j_rt.startswith('eyJ')
                and len(j_rt) == 968,
            'at_weeb.txt 是原样 WEEB 信封':
                open(weeb_p).read() == inner['accessToken']
                and inner['accessToken'].startswith('WEEB'),
            'access_token.txt.ts 已更新':
                open(at_p + '.ts').read().strip().isdigit(),
            '落盘文件全部 0600':
                all((os.stat(os.path.join(tmp, f)).st_mode & 0o777) == 0o600
                    for f in files),
            '没有 .tmp 半写文件':
                not [f for f in files if f.endswith('.tmp')],
        }
        if uid:
            checks['uid.txt 与 uid 一致'] = (
                open(os.path.join(tmp, 'uid.txt')).read().strip() == str(uid))
        for label, ok in checks.items():
            print(f'  [{"OK" if ok else "FAIL"}] {name} 落盘: {label}')
            if not ok:
                fails.append(f'save() 落盘断言失败: {label}')

        # 反例 1：错池。必须 RuntimeError，且旧 at_weeb.txt 原样、不写任何 token。
        bad = os.path.join(tmp, 'bad')
        os.makedirs(bad, exist_ok=True)
        old_env = 'OLD-ENVELOPE-DO-NOT-TOUCH'
        _write_atomic(os.path.join(bad, 'at_weeb.txt'), old_env)
        wrong = {k: b'\x00' * 16 for k in pool}
        try:
            save(inner['accessToken'], inner['refreshToken'], uid=uid,
                 pool=wrong, live=bad)
            print('  [FAIL] 错池没有报错')
            fails.append('save() 用错池没有报错（会静默写坏 token）')
        except RuntimeError as e:
            kept = open(os.path.join(bad, 'at_weeb.txt')).read() == old_env
            untouched = not any(os.path.exists(os.path.join(bad, n)) for n in (
                'access_token.txt', 'refresh_token.txt', 'access_token.txt.ts',
                'uid.txt'))
            print(f'  [{"OK" if kept and untouched else "FAIL"}] 错池: RuntimeError'
                  f'（{len(str(e))} 字符说明）、旧信封原样={kept}、'
                  f'未写任何 token 文件={untouched}')
            if not (kept and untouched):
                fails.append('save() 错池时改了旧信封或写了坏 token')

        # 反例 2：池里缺该信封的 keyIndex。离线必须直接报错，不许联网补池。
        env_idx = _b64(inner['accessToken'])[3]
        miss = {k: v for k, v in pool.items() if k != env_idx}
        if not miss:
            miss = {env_idx + 1: b'\x01' * 16}
        try:
            _to_jwt(inner['accessToken'], miss, allow_net=False)
            print('  [FAIL] 池缺 keyIndex 却解开了')
            fails.append('池缺 keyIndex 时没报错')
        except ValueError as e:
            ok = '不在密钥池' in str(e) or 'InvalidTag' in str(e)
            print(f'  [{"OK" if ok else "FAIL"}] 池缺 keyIndex: 报错且不联网（{e}）')
            if not ok:
                fails.append(f'池缺 keyIndex 的错误信息不对: {e}')

        # 反例 3：损坏的信封。不能崩，也不能把信封片段写进错误信息。
        try:
            _to_jwt('WEEB!!not-base64!!', pool, allow_net=False)
            print('  [FAIL] 损坏信封没报错')
            fails.append('损坏的 base64 信封没有报错')
        except ValueError as e:
            ok = 'base64' in str(e) and 'WEEB!!' not in str(e)
            print(f'  [{"OK" if ok else "FAIL"}] 损坏信封: 清晰 ValueError 且'
                  f'不含信封片段（{e}）')
            if not ok:
                fails.append(f'损坏信封的错误信息不合适: {e}')
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    # work/live 里那份 at_weeb.txt 是历史信封：它的池属于更早的一次请求，通常
    # 已不在 trace 里——所以只做「能解就断言、不能解就核验形态」的处理。
    weeb_path = os.path.join(live_dir, 'at_weeb.txt')
    if os.path.exists(weeb_path):
        env = open(weeb_path).read().strip()
        pools = []
        for fn in sorted(glob.glob(os.path.join(trace_dir, '*.json'))):
            try:
                pools.append((os.path.basename(fn), _pool_of(json.load(open(fn)))))
            except (ValueError, OSError):
                continue
        hits = []
        for trace_name, trace_pool in pools:
            try:
                _to_jwt(env, trace_pool, allow_net=False)
                hits.append(trace_name)
            except Exception:  # noqa: BLE001
                pass
        try:
            raw = _b64(env)
            shape = len(raw) >= 60 and raw[:2] == b'XA'
        except ValueError as e:
            shape = False
            print(f'  [FAIL] {weeb_path} 信封损坏: {e}')
            fails.append('at_weeb.txt 不是合法 base64 信封')
        if shape and hits:
            print(f'  [OK] {weeb_path} 用 {hits[0]} 的池解出 JWT')
        elif shape:
            print(f'  [NOTE] {weeb_path} 无法离线解：它是另一次请求签发的信封，'
                  f'那次请求的池不在 {len(pools)} 份 trace 里（池每次请求都换）；'
                  f'形态核验 {len(env)} 字符 前缀={env[:4]} XA 布局=True')
        elif not shape and not fails:
            print(f'  [FAIL] {weeb_path} 形态异常（不是 WEEB 信封）')
            fails.append('at_weeb.txt 形态异常（不是 WEEB 信封）')

    after = _snapshot(live_dir)
    if after == before:
        print(f'  [OK] live 目录会话文件未改动（{len(before)} 个文件的大小与 mtime 一致）')
    else:
        changed = [n for n in sorted(set(before) | set(after))
                   if before.get(n) != after.get(n)]
        print(f'  [FAIL] live 目录被改动: {changed}')
        fails.append(f'自检改动了 live 目录: {changed}')

    if fails:
        print('自检失败:')
        for f in fails:
            print(f'  - {f}')
        return 1
    print('自检通过：WEEB 信封 → JWT（968 字符 eyJ）链路可用、落盘原子且 0600、'
          '失败不写坏 token、不碰既有会话文件')
    return 0

def main():
    ap = argparse.ArgumentParser(description='手机号登录拿 token')
    ap.add_argument('--mobile', default='13000000000')
    ap.add_argument('--code', help='短信验证码')
    ap.add_argument('--xid', help='发码会话的 XP-Xid（官方 App 发码时拿到）')
    ap.add_argument('--validate', help='易盾票据；给了就由本脚本发码')
    ap.add_argument('--self-test', action='store_true',
                    help='离线解码自检：用历史 trace 的密钥池验 save() 落盘 JWT（不联网）')
    ap.add_argument('--live-dir', help='自检要读的 work/live 目录（默认仓库内那份）')
    a = ap.parse_args()

    if a.self_test:
        return self_test(a.live_dir)

    xid = a.xid
    if not xid:
        if not a.validate:
            ap.error('要么给 --xid（复用官方 App 的发码会话），要么给 --validate 自行发码')
        xid = send_code(a.mobile, a.validate)
        print(f'已发码  xid={xid}')
    if not a.code:
        print(f'下一步：拿到验证码后重跑 --xid {xid} --code <验证码>')
        return 0

    verify_code(a.mobile, a.code, xid)
    print('验证码通过')
    at, rt, pool = login(a.mobile, xid)
    try:
        jwt_at, jwt_rt = save(at, rt, pool=pool)
    except RuntimeError as e:
        print(f'落盘失败: {e}', file=sys.stderr)
        return 1
    print(f'登录成功  已落盘 AT {len(jwt_at)} 字符 / RT {len(jwt_rt)} 字符（JWT）')
    return 0


if __name__ == '__main__':
    sys.exit(main())
