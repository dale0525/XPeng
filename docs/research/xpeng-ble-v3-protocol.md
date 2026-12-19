# XPeng 三代蓝牙数字钥匙（V3）协议规格（阶段 1A 纯离线底座）

> **状态**：阶段 1A 归档文档（关联 Issue #21）。面向阶段 1B/2 的协议开发者，沉淀三代 V3 蓝牙数字钥匙的协议事实、旧文档勘误、脱敏黄金向量说明与实现边界。
>
> **范围**：仅覆盖三代 V3 蓝牙数字钥匙的**纯离线协议层**（信封 / TLV / 校验 / XOR / 加密派生 / Auth0 / Auth1 / RKE / Notify / TBox 外层帧 / 响应解析 / token 布局 / 会话流程）。**不包含**任何官方原生库、脱壳产物、反编译源码片段、真实凭证/token、本机绝对路径、二进制哈希或内存/函数地址表。
>
> **脱敏声明**：本文出现的全部十六进制值只分两类——**协议常量**（如 tag、固定 IV、魔数、长度上限）与**低熵合成测试常量**（如 `00 01 02 …` 递增序列）。本文不出现、也不描述任何真实账号、真实 token、真实密钥、VIN、MAC、手机号材料。
>
> **置信度标记**：
> - 【已验证事实】= 有 Java 字节码证据、native 行为证据或两者互证；
> - 【推论】= 由协议行为或业务命名推断，需阶段 1B/2 实车验证；
> - 【未解】= 现有证据不可判定，明确留给后续阶段。

---

## 0. 结论速览

| 能力 | 结论 | 置信度 |
| --- | --- | --- |
| V3 信封（`[type][len][payload][crc16-LE]`）与多帧流 | 完全锁定 | 【已验证事实】 |
| TLV 编解码（含 4 个 native quirk） | 完全锁定，按原样复刻不复刻 native 缺陷 | 【已验证事实】 |
| CRC16-KERMIT（init 0 / 反射 poly 0x8408） | 完全锁定 | 【已验证事实】 |
| CRC32（init 0 / 无最终异或，TBox 用） | 完全锁定 | 【已验证事实】 |
| XOR：`xorMin`（V3 全部路径）与 `xorCyclic`（仅 legacy/rescue） | 完全锁定，两者不可混用 | 【已验证事实】 |
| Auth0 明文 TLV + 外层不加密 TLV(0xa0) + AES-256-CBC/PKCS5 | 完全锁定 | 【已验证事实】 |
| Auth1 明文 TLV + `xorMin(sessionKey)` + 信封 | 完全锁定 | 【已验证事实】 |
| RKE 明文 TLV + authFlag 0/1 封装 + rkeType 0x7f60/61/62/65 | 完全锁定 | 【已验证事实】 |
| Notify 7 帧（`0xc0/c4/c5/c6/c7/c8/c9`） | 完全锁定 | 【已验证事实】 |
| TBox V3 外层帧 | 完全锁定 | 【已验证事实】 |
| 响应解析管线、output message 分类、语义字段与 JSON key | 完全锁定 | 【已验证事实】 |
| 密钥派生（sessionKey / hmacKey）与 token 布局 | 已由 Java 字节码闭合 | 【已验证事实】 |
| RKE 动作码表（`RkeAction`）与 `Status`/`ErrorCode` | 已由 Java 枚举闭合（保留官方怪点） | 【已验证事实】 |
| `0xd0` 容器 payload 位域、部分 RKE 语义、TBox 分片 | 未闭合 | 【未解】（留 1B/2） |

---

## 1. 范围与隔离红线

### 1.1 本阶段包含

- 共享协议包 `packages/protocol` 内的 V3 纯离线协议底座：类型与码表、编解码、密码学原语、token、Auth0/Auth1、RKE/Notify、响应解析、安全日志、可注入会话状态机、模拟假车；
- 83 条脱敏合成黄金向量与对应自动化测试；
- 本规格文档。

### 1.2 明确不包含

- 不修改 `apps/mobile/**` 任何界面、文案、蓝牙路由或开关；三代车型在客户端保持「暂不支持蓝牙数字钥匙（车控走云端网络）」，不发起扫描/连接/写入；
- 不调用任何真实云端接口，不连接真实车辆，不覆盖紧急钥匙链路；
- 不引入任何官方专有二进制、脱壳产物或反编译源码；不复刻 native 的内存缺陷；
- 不引入新的第三方依赖（仅复用既有 `@noble/hashes` 的 hkdf/hmac/sha2、`@noble/ciphers` 的 cbc、既有 `crc32Init0` 与既有定时器抽象）。

### 1.3 确定性与安全红线

- 协议层禁用 `Math.random` / `Date.now` / `new Date` / `setTimeout` / `setInterval`，随机数与时钟全部依赖注入；
- 密钥材料只存 `#private` 字段，访问器返回副本；`toJSON` / `toString` / `describe` 只暴露长度；
- 会话 `close()` 对敏感缓冲零填充清理；
- 安全日志只接受白名单结构化事件（事件名 + 数字 + 固定短标签），**绝不打印或序列化任何密钥材料、token、报文内容**；修正官方客户端调试日志明文打印密钥材料的缺陷；
- 测试密钥一律为低熵合成常量，不得写入真实材料。

---

## 2. 通用原语

### 2.1 字节序约定

| 数据 | 字节序 | 备注 |
| --- | --- | --- |
| TLV tag | 大端、最小字节数（1 或 2 字节） | 编码端按 `tag <= 0xff → 1 字节` |
| TLV length | 大端 | 长格式头字节 `0x80 \| (lenSize-1)` |
| 信封 CRC16 | 小端 2 字节 | 只覆盖 payload |
| Auth0 TLV(1) `m` / TLV(4) `m2` | LE64 | 8 字节 |
| Auth0 TLV(3) `subType` | LE32 | 4 字节 |
| Auth0 `flags`（TLV 0x7f53 内层 1） | LE32 | `LE32([flag&1, p1&0xff, p2&0xff, p3&0xff])` |
| Auth1 TLV(1) `val` | LE32 | 4 字节 |
| sessionKey 的 info / hmacKey 的明文 | `LE32(a)‖LE32(b)` | 8 字节 |
| Notify 各 payload 整数字段 | 全部 LE（u16/u32） | — |
| TBox 外层帧 | len / crc32 大端 | — |

### 2.2 TLV 编解码

#### 2.2.1 编码规则

```
tagSize = tlvTagSizeEncode(tag)
  if (tag & 0xff) == 0: return 0        // encodeTlv 返回 null
  n = 1; x = tag; while x > 0xff: x >>= 8; n++

lenSize = tlvLenSizeEncode(len)
  if len < 0x80: return 1
  if (len & 0xff) == 0: return 1        // ★ QUIRK-1
  n = 1; x = len
  loop: cont = (x & 0xff00) != 0; n++; x >>= 8; if !cont break
```

- tag 以最小大端字节写入（1 字节 tag 直接写；2 字节 tag 先写低字节再回写高字节）；
- 长度字段：
  - `lenSize == 1`：写单字节 `len & 0xff`（**无 0x80 前缀**）；
  - `lenSize > 1`：头字节 `0x80 | (lenSize - 1)`，随后 `lenSize - 1` 字节大端长度值。注意 `lenSize` 含头字节本身，故 `len = 0x80` 编为 `81 80`；
- value 原样追加；总长 = `tagSize + lenSize + len`。

#### 2.2.2 解码规则

- **tag 宽度**（`tlvTagSizeDecode`）：首字节 `(b0 & 0x1f) != 0x1f` → 1 字节；否则从 `b1` 起逐字节检查，只要当前字节 bit7 为 1 就继续，返回 `i + 1`；
- **tag 值**（`decodeTlvTag`）：首字节为 0 → `{tag: 0, tagSize: 0}`；否则按 tag 宽度读大端整数；
- **长度头**（`getTlvLenSizeDecode` / `getTlvLength`）：读 `b = buf[tagSize]`：
  - `b < 0x80` → 单字节长度 `b`（lenSize=1）；
  - `b == 0x80` 或 `b == 0xff` → **非法**（lenSize=0，length=0）；
  - 否则 `k = b & 0x7f`，lenSize = `k + 1`，length = 后 `k` 字节大端值；
- **总长**（`getTlvTotalSize`）= `tagSize + lenSize + len`（不校验缓冲长度）；
- **取首个 TLV**（`tlvMessageGetNext`）：总长超过可用长度返回 null，否则返回首 TLV 切片。

#### 2.2.3 4 个 native quirk（按原样复刻，不得「修正」）

| 编号 | 行为 | 后果 |
| --- | --- | --- |
| **QUIRK-1** | `len >= 0x80` 且 `(len & 0xff) == 0`（256、512、…）时 `tlvLenSizeEncode` 返回 1，编码器写出 `tag 00` + 完整 len 字节 value | 解码方读成 length=0、total=2（畸形 TLV）；该 TLV 随后被 `nextBleKeyV3Content` 拒绝。同源的位检测缺陷：`len >= 0x10000` 时 `tlvLenSizeEncode` 少算字节数（V3 信封 len 为 u8，协议内不可达） |
| **QUIRK-2** | `(tag & 0xff) == 0` 时 `tlvTagSizeEncode` 返回 0，`encodeTlv` 返回 null；`value === null` 即使 `len == 0` 也返回 null；`value` 非 null 且 `len == 0` 返回两字节 `tag 00` | 低字节为 0 的 tag 不可编码；空值 TLV 合法编码为 2 字节 |
| **QUIRK-3** | 编码端按 `tag <= 0xff` 判 1 字节，解码端按 `(b0 & 0x1f) == 0x1f` 判多字节 | 往返歧义：低 5 位为 `0x1f` 的单字节 tag（如 `0x7f`）编码为 1 字节、解码按多字节（`7f 01` 被读成 tag `0x7f01`）；首字节低 5 位非 `0x1f` 的 2 字节 tag（如 `0x0201`）编码为 2 字节、解码按单字节（读成 tag `0x02`，长度字节被当成值） |
| **QUIRK-4** | `nextBleKeyV3Content` 在 tag/tagSize/lenSize 非零校验之外，还拒绝 `(len & 0xff) == 0` 或 `len == 0` 的 TLV | QUIRK-1 编出的 256 字节 TLV 无法被解析；零长度 TLV 一律被拒 |

> 实现注释编号：`ble-v3-codec.ts` 中 QUIRK-1 = 上表 QUIRK-1、QUIRK-2 = 上表 QUIRK-1 的 `len >= 0x10000` 分支、QUIRK-3a/3 = 上表 QUIRK-2；上表 QUIRK-3/QUIRK-4 见 `tlvTagSizeDecode` 与 `nextBleKeyV3Content` 注释。行为与上表一致。

### 2.3 CRC16（KERMIT 参数）

- 参数等价 CRC-16/KERMIT：`poly = 0x1021`（反射形式 `0x8408`）、`init = 0x0000`、`refin = refout = true`、`xorout = 0x0000`；
- 逐字节：`crc ^= byte; 8 次 { crc = (crc & 1) ? (crc >> 1) ^ 0x8408 : crc >> 1 }`，最终取低 16 位；
- check：`crc16("123456789") = 0x2189`；`crc16(空) = 0x0000`；
- 信封内以小端 2 字节存储；只覆盖 payload（不含 type/len 头）。

### 2.4 CRC32（TBox 用，init 0 / 无最终异或）

- `crc = 0`；逐字节 `crc = TABLE[(crc ^ b) & 0xff] ^ (crc >> 8)`；表为标准反射多项式 `0xEDB88320`；
- **无初值 `0xFFFFFFFF`、无最终异或**，因此 ≠ 常见 `zlib.crc32`；
- check：`crc32_init0("123456789") = 0x2DFD2D88`（zlib 为 `0xCBF43926`）；
- 只覆盖 TBox payload（不含 len/crc/type 头）。

### 2.5 XOR：`xorMin` 与 `xorCyclic`

| 函数 | 语义 | 用途 |
| --- | --- | --- |
| `xorMin(data, key)` | `n = min(len(data), len(key))`，`out[i] = data[i] ^ key[i]`，输出长度 `n` | **V3 全部路径**：Auth1 / RKE / Notify 的 `authFlag != 0`、响应解密 type 2/3/4 |
| `xorCyclic(data, key)` | `out[i] = data[i] ^ key[i % len(key)]`，输出长度 = `len(data)` | **仅 legacy/rescue Auth1 路径**，V3 请求与解密不用 |

- 两个函数**不可混用**：V3 里 sessionKey 长 256 字节，通常比报文长，`xorMin` 等价于取 sessionKey 前缀，而 `xorCyclic` 会按循环密钥流展开、输出长度也不同；
- `xorCyclic` 在 key 为空时抛固定错误（不回显输入）。

---

## 3. V3 信封与 TBox 外层帧

### 3.1 V3 信封

线上布局（`packV3Message` / `unpackV3Message`）：

```
offset 0         : type (u8)
offset 1         : len  (u8 = payload 字节数)
offset 2..2+len  : payload
offset 2+len     : crc16(payload) 小端 2 字节
total            : len + 4
```

- CRC16 只覆盖 payload；`unpackV3Message` 与 native 一致**不校验 CRC**，调用方自行比对 `frame.crc16 === crc16CcittKermit(frame.payload)`；
- `isEffectiveV3MessageData(type, len, total)`：`1 <= type <= 5` 且 `len + 4 === total`；只适用于单帧快速判定，**多帧拼接流中首帧长度 ≠ 总长必然返回 false**；
- 一条链路数据可拼接多帧：`iterV3Messages` 按 `len + 4` 步进循环，遇到不完整/非法帧即停止；
- `packV3Message` 拒绝 `payload.length > 0xff`（信封 len 是 u8）。

### 3.2 type 取值

| type | 含义 | 方向 |
| --- | --- | --- |
| 1 | Auth0 | 双向（请求 AES 加密；响应 AES 解密） |
| 2 | Auth1 | 双向（XOR） |
| 3 | RKE | 双向（XOR；请求 authFlag≠0 时附 HMAC） |
| 4 | Notify | 双向（XOR） |
| 5 | 保留 | 仅出现在有效性判定范围 1..5 内；无请求构造器；解密路径是 native 缺陷，TS 侧显式拒绝（见 §7.1） |

### 3.3 TBox V3 外层帧

```
frame = [len : u16 BE][crc32 : u32 BE][type : u8][payload : len bytes]
crc32 = crc32Init0(payload)
```

- 对应 `packV3Tbox(payload, type)`；
- `type` 为 u8，`payload` 上限 0xffff 字节；
- native 侧分段 chunk 形参在单帧构造中未使用（单帧）；**分片策略留阶段 1B/2 实车确认**（见 §11.5）；
- `keyStringCommandPayload(hexString)`：把 hex 字符串按每 2 字符解为字节，奇数长度时最后一个半字节丢弃；非法 hex 抛固定错误且不回显输入。

---

## 4. 常量、token 与密钥派生

### 4.1 协议常量

| 常量 | 值 | 用途 |
| --- | --- | --- |
| 固定 AES IV（`V3_AES_IV`） | `ccf3e8342bd6071fde7270dfa0876bb8`（16 字节） | Auth0 请求加密 / Auth0 响应解密 / hmacKey 派生 |
| AES 密钥长度 | 32 字节（`V3_AES_KEY_SIZE`） | Auth0 / hmacKey 派生 |
| AES 分组长度 | 16 字节（`V3_AES_BLOCK_SIZE`） | — |
| sessionKey 输出长度 | 256 字节（`V3_HKDF_SHA256_SIZE`） | HKDF 输出 |
| rescue 魔数（`V3_RESCUE_MAGIC`） | `796a7973`（"yjys"） | 响应入口识别 legacy/rescue 分支 |
| RKE 动作 type | `0xB0`（`RKE_ACTION_TYPE`） | 官方 `RkeAction` 枚举 type 默认值 |

> 旧文档曾记 IV 的二进制偏移；偏移随版本变化且不属于协议事实，本文只以 16 字节 IV 值为准。

### 4.2 token 布局（服务端下发 `authData`）

```
indicator(8) | keyId(16) | authKey(32) | message(>= 0)
```

- 总长下限 56 字节（8 + 16 + 32）；
- `authKey` 32 字节 = Auth0 AES key；
- `keyId` 16 字节 = HKDF salt；
- `message` = safeToken（Auth1 请求的 `data`）；
- 解析由 `V3AuthToken` 完成：材料只在 `#private` 字段，`describe()`/`toJSON()`/`toString()` 只暴露各段长度，校验失败错误只报长度不回显字节，`wipe()` 幂等清零；
- token 由服务端按钥匙/按次下发，**不能纯离线推导**；来源与端点见 §11.4。

### 4.3 sessionKey 派生

```
sessionKey = HKDF-SHA256(ikm = authKey(32B), salt = keyId(16B),
                        info = LE32(R0) || LE32(R1), L = 256B)
```

- 算法为标准 RFC 5869 HKDF-SHA256（extract + expand），对应 Java 层 `hkdfSha256(input, inputKey, salt, outputLength)`；
- 参数角色：`input = LE32(R0)‖LE32(R1)`（8 字节）、`inputKey = authKey`、`salt = keyId`、`outputLength = 256`；
- `R0` 为客户端生成的随机 uint32；`R1` 为车端 Auth0 响应返回的随机数；两者均以 **LE32** 写入（不是大端）；
- 输出 256 字节；Auth1 报文通常 16 字节，`xorMin` 取 min 后信封为 20 字节（`2 + 16 + 2`）；
- 实现：`deriveSessionKey(authKey, keyId, r0, r1)`。

### 4.4 hmacKey 派生

```
hmacKey = AES-256-CBC-PKCS5( plaintext = LE32(R01) || LE32(R12),
                             key = authKey(32B), IV = V3_AES_IV )
```

- 明文 8 字节（R01 与 R12 各 LE32），AES 一个分组 + PKCS#5 padding → 输出 **16 字节**；
- `R01` 为 Auth0 响应回显的 R0+1，`R12 = R1 + 2`（见 §6）；
- 实现：`deriveHmacKey(authKey, r01, r12)`。

### 4.5 各环节密钥来源

| 环节 | 算法 | 密钥 |
| --- | --- | --- |
| Auth0 请求 / 响应 | AES-256-CBC + PKCS#5，固定 IV `V3_AES_IV` | `authKey`（32B，token 内） |
| Auth1 请求 / 响应 | `xorMin(data, sessionKey)` | `sessionKey`（256B，HKDF） |
| RKE 请求（authFlag≠0） | `xorMin(plain, sessionKey)` + HMAC-SHA256 | XOR key = `sessionKey`；MAC key = `hmacKey`（16B） |
| RKE 响应 / Auth1 响应 / Notify 响应 | `xorMin(payload, sessionKey)` | `sessionKey` |
| Notify 请求（authFlag≠0） | `xorMin(tlv, sessionKey)` | `sessionKey` |
| RKE 请求（authFlag=0） | 明文 TLV | — |

> HMAC 输入是 **XOR 前的明文** `rkePlain`，不是 XOR 后的密文。

---

## 5. 请求构造

### 5.1 Auth0（type = 1）

明文（AES 前）= `Auth0FactorTLV ‖ PollingConfigTLV`：

```
TLV(0x7f50,
      TLV(1, LE64(m))
    ‖ TLV(2, data)                // data 为空 → 参数错误
    ‖ TLV(3, LE32(subType))
    ‖ TLV(4, LE64(m2)))

TLV(0x7f53,
      TLV(1, LE32(flags) ‖ u8(len(pollingData)) ‖ pollingData)
    ‖ TLV(2, arg2)
    ‖ TLV(3, arg4)
    ‖ TLV(4, [h & 0xff]))
```

- `flags = LE32([flag & 1, p1 & 0xff, p2 & 0xff, p3 & 0xff])`；`flag` 不是加密开关，而是 flags 最低字节（Auth0 始终加密）；`h` 单独进 TLV(4) 单字节；
- 封装：

```
payload = TLV(0xa0, a0Data) ‖ AES-256-CBC(key = authKey 32B, IV = V3_AES_IV, PKCS#5(plain))
envelope = packV3Message(type = 1, payload)
```

- **`TLV(0xa0, a0Data)` 是不加密的外层明文前缀**；AES 只覆盖 `0x7f50` + `0x7f53` 两段；CRC16 覆盖整个 payload（`0xa0` TLV + 密文）；
- `key` 必须为 32 字节：native 固定读 32 字节 key，短于 32 字节会越界读（1A 侧直接拒绝非 32 字节 key）；
- `a0Data` 为 Java 传入的不透明字节；`m`/`m2`/`subType`/`flags`/`h`/`arg2`/`arg4` 的业务含义【未解】。

### 5.2 Auth1（type = 2）

```
plain = TLV(0x7f52,
          TLV(1, LE32(val))
        ‖ TLV(2, data))

body  = xorMin(plain, xorKey)         // 长度 = min(len(plain), len(xorKey))
envelope = packV3Message(type = 2, body)
```

- 会话中 `val = R12`，`data = safeToken`（token 的 `message`），`xorKey = sessionKey`；
- 当 `len(xorKey) >= len(plain)` 时 body 长度 = len(plain)（典型 16 字节 → 信封 20 字节）；key 更短时按 min 截断。

### 5.3 RKE（type = 3）

公共明文：

```
rkePlain = TLV(rkeType,
              TLV(0x0a, [subType & 0xff])
            ‖ TLV(0xb0, data))
```

封装：

- `authFlag == 0`：`payload = rkePlain`，`envelope = packV3Message(type = 3, payload)`；
- `authFlag != 0`：

```
xorPart = xorMin(rkePlain, sessionKey)                  // len = min(len(rkePlain), len(sessionKey))
mac     = HMAC-SHA256(key = hmacKey, msg = rkePlain)    // 32 字节，输入为 XOR 前明文
payload = xorPart ‖ mac
envelope = packV3Message(type = 3, payload)
```

rkeType 与 data 约定：

| 入口 | rkeType | data | 备注 |
| --- | --- | --- | --- |
| QueryState | `0x7f60` | `OR(data)` 单字节（对传入 data 所有字节按位或） | 不是拼接 |
| NotifyState | `0x7f61` | `OR(data)` 单字节 | — |
| RkeControl（车控） | `0x7f62`（官方 `secondRkeTag` 默认 98） | `[action]` 1 字节（native 形参名叫 `keyId`，V3 车控 Java 语义传的是 `action`，见 §11.3） | 会话流程使用 |
| NotifyPollingFuncState | `0x7f65`（官方 `SECOND_POLLING_STATUS` = 101） | `OR(data)` 单字节 | — |
| （保留）`0x7f63` / `0x7f64` | 官方 `SECOND_AUTH_TAG` = 99 / `SECOND_UID_TAG` = 100 | — | native 无对应请求构造器，1A 只保留码表识别 |

### 5.4 Notify（type = 4）7 帧

封装：`tlv = TLV(tag, layout)`；`body = authFlag ? xorMin(tlv, sessionKey) : tlv`；`envelope = packV3Message(type = 4, body)`。

| tag | 名称 | payload 布局（TLV value） |
| --- | --- | --- |
| `0xc0` | ParkingHeart | `[a & 0xff, b & 0xff]`（2 字节，等价 u16 LE） |
| `0xc4` | SelfCalibration | `[flag] ‖ [trunc(f * 10)] ‖ LE32(a) ‖ LE32(b) ‖ LE32(c) ‖ data`（前 14 字节定长） |
| `0xc5` | PollingCustom | `[b0 & 0xff, b1 & 0xff, b2 & 0xff, b3 & 0xff, len(data)] ‖ data` |
| `0xc6` | RssiCollect | `[flag] ‖ [trunc(f * 10)] ‖ LE32(a) ‖ [b ? 1 : 0] ‖ LE16(c) ‖ LE32(d) ‖ data`（前 13 字节定长） |
| `0xc7` | DeviceModel | `data` |
| `0xc8` | ParkingLimitDistance | `[value & 0xff]` |
| `0xc9` | PollingEnableConfig | `[value & 0xff]` |

> `trunc(f * 10)` 表示浮点乘 10 后截断取整。

### 5.5 请求 TLV tag 总表

| tag | 位置 | 所属 | value 布局 |
| --- | --- | --- | --- |
| `0x0a` | 内层 | RKE plain | `[subType]` 1 字节 |
| `0xa0` | 外层（不加密） | Auth0 payload 前缀 | `a0Data` |
| `0xb0` | 内层 | RKE plain | `data`（RkeControl 为 1 字节 `action`） |
| `0x7f50` | 内层 | Auth0 明文 | `TLV(1,LE64 m) ‖ TLV(2,data) ‖ TLV(3,LE32 subType) ‖ TLV(4,LE64 m2)` |
| `0x7f52` | 内层 | Auth1 明文 | `TLV(1,LE32 val) ‖ TLV(2,data)` |
| `0x7f53` | 内层 | Auth0 明文 | `TLV(1,LE32 flags‖len‖pollingData) ‖ TLV(2,arg2) ‖ TLV(3,arg4) ‖ TLV(4,[h])` |
| `0x7f60` | 内层 | QueryState RKE | `TLV(0x0a,[subType]) ‖ TLV(0xb0,[OR(data)])` |
| `0x7f61` | 内层 | NotifyState RKE | 同上 |
| `0x7f62` | 内层 | RkeControl RKE | `TLV(0x0a,[subType]) ‖ TLV(0xb0,[action])` |
| `0x7f63` | 内层 | 保留（SECOND_AUTH） | 无 native 构造器 |
| `0x7f64` | 内层 | 保留（SECOND_UID） | 无 native 构造器 |
| `0x7f65` | 内层 | NotifyPollingFuncState | `TLV(0x0a,[subType]) ‖ TLV(0xb0,[OR(data)])` |
| `0xc0` | 外层 | ParkingHeart | 见 §5.4 |
| `0xc4` | 外层 | SelfCalibration | 见 §5.4 |
| `0xc5` | 外层 | PollingCustom | 见 §5.4 |
| `0xc6` | 外层 | RssiCollect | 见 §5.4 |
| `0xc7` | 外层 | DeviceModel | 见 §5.4 |
| `0xc8` | 外层 | ParkingLimitDistance | 见 §5.4 |
| `0xc9` | 外层 | PollingEnableConfig | 见 §5.4 |

响应侧容器与子 tag（`0x7f51`/`0x7f6f`、`0x0a/0x10/0x11/0x12`、`0xd0..0xd9`）见 §7，编号与请求侧不同层，同一数字在不同层含义不同。

---

## 6. 会话流程（Auth0 → Auth1 → RKE）

```
1. 取 token：indicator(8) | keyId(16) | authKey(32) | message(>=0)   （每次会话取下一个）
2. 生成 R0（4B 随机 uint32，依赖注入）
3. 发送 Auth0（type=1）：TLV(0xa0, a0Data) ‖ AES-256-CBC(authKey, IV, PKCS5(0x7f50‖0x7f53))
4. 接收 Auth0 响应（type=1）：AES 解密 → TLV(0x7f51) → 嵌套 tag1=R01、tag2=R1
   校验：int(LE32(R01)) == int(LE32(R0)) + 1；不成立 → 会话失败
5. R12 = R1 + 2
6. sessionKey = HKDF(ikm=authKey, salt=keyId, info=LE32(R0)||LE32(R1), L=256)
   hmacKey    = AES-256-CBC-PKCS5(LE32(R01)||LE32(R12), key=authKey, IV=V3_AES_IV)  // 16B
7. 发送 Auth1（type=2）：TLV(0x7f52, TLV(1,LE32(R12)) ‖ TLV(2,message)) 经 xorMin(sessionKey)
8. 接收 Auth1 响应（type=2）：xorMin(sessionKey) → TLV 0x10 status（失败时看 0x11 errorCode）
9. 发送 RKE（type=3，authFlag=1）：
     rkeType=0x7f62，subType=ctrlId，data=[action]（1 字节；native 形参名叫 keyId）
     payload = xorMin(rkePlain, sessionKey) ‖ HMAC-SHA256(hmacKey, rkePlain)
10. 接收 RKE 响应（type=3）：xorMin(sessionKey) → TLV 0x0a ctrlId / 0x10 status /
    0x11 errorCode / 0x12 errorReason / 0xd0.. 车况容器
    ctrlId 不匹配 → 忽略该帧，不唤醒等待中的命令
```

- **ctrlId**：静态计数器从 0 开始，每次生成 RKE 包后 `(ctrlId + 1) % 128` 循环（0..127）；回显在请求 TLV `0x0a` 与响应 TLV `0x0a`；
- **错误语义**：Auth1 响应 `status == 2 (AUTH_FAILED)` 时解析 `0x11 errorCode`；RKE 响应 `status` 取 `RkeStatus` 码表（§7.5）；
- **超时/乱序/重复**：由会话状态机按注入时钟实现；未认证状态下拒绝 RKE；关闭时清零密钥缓冲；
- 官方车控链路不要求客户端 IFAA/ETAS；真正的服务端/车端前置（IFAA 是否强制、证书预置）见 §11.4。

---

## 7. 响应解析

### 7.1 入口与解密分派

- 解析入口参数：`(algorithm, data, key1 = XOR key, key2 = AES key, flag = 是否解密)`；返回解析出的 output message 列表/语义对象；
- 入口先检查 rescue 魔数 `79 6a 79 73`（"yjys"）：命中则走 legacy/rescue 分支（非 V3 主路径，见 §8）；
- 按 `flag` 与信封 type 分派：

| 条件 | 处理 |
| --- | --- |
| `flag == 0` | payload 按明文直接解析 |
| `flag != 0` 且 type ∈ {2,3,4} | `xorMin(payload, key1)`（长度 = min） |
| `flag != 0` 且 type == 1 | AES-256-CBC 解密（key = key2，IV = `V3_AES_IV`，PKCS#5 去填充） |
| `flag != 0` 且 type ∈ {0,5} | **native 缺陷**：解析未初始化的 256 字节堆缓冲，结果未定义 → TS 侧**显式拒绝**（抛 `V3ProtocolError`，code `unsupported`/`frame_invalid`），不复刻缺陷 |

### 7.2 TLV 内容分派与 output message 分类

解密后的明文按 `nextBleKeyV3Content` 逐 TLV 迭代（注意其 u8 截断：单个 TLV > 255 字节会错位，协议实际不使用），按 tag 分派：

1. **2 字节容器**（`tagSize == 2`，仅识别以下两个，其余忽略）：
   - `0x7f51` → output type **1**（Auth0Response），payload 18 字节（全 0 初始化）：嵌套 `tag 1` → `payload[0] = len`、`payload[1..] = value`；嵌套 `tag 2` → `payload[9] = len`、`payload[0xa..] = value`；
   - `0x7f6f` → output type **5**（RkeResponse），payload 36 字节（全 0 初始化）：嵌套 `0x0a` → `payload[0] = len`、`payload[1..] = value`；`0x10` → `payload[9] = len`、`payload[0xa..]`；`0x11` → `payload[0x12] = len`、`payload[0x13..]`；`0x12` → `payload[0x1b] = len`、`payload[0x1c..]`。
2. **`(tag & 0xf0) == 0xd0`** → 特殊大内容（`0xd0..0xd9`）：

| tag | output type | 固定长度 | payload 布局 |
| --- | --- | --- | --- |
| `0xd0` | 6 | 0x61（97） | value 拷贝，不足补 `0xFF`（CommonCarState） |
| `0xd1` | 7 | 6 | 同上（ChargeState） |
| `0xd2` | 8 | 0x44（68） | 同上（ParkingState） |
| `0xd3` | 9 | 10 | 同上（CarNumData） |
| `0xd4` | 10 | 0x19（25） | 对象：`u8 v[0]`、`u8 n = v[1]`、`ptr → v[2..2+n]`、`u32 v[2+n..6+n]`、`u16 v[6+n..8+n]`、`u8 tailLen`、`ptr → v[8+n..]`（SelfCalibration） |
| `0xd6` | 11 | 0x10（16） | 对象：`v[0..6]` 原样、`u8 tailLen = len - 7`、`ptr → v[7..]`（RssiCollect） |
| `0xd8` | 12 | 1 | `[v[0]]`，空则 `0xFF`（ParkingControlState） |
| `0xd9` | 13 | 1 | `[v[0]]`，空则 `0xFF`（PollingFuncState） |
| 其他（`0xd5`/`0xd7`/`0xda..0xdf`） | 0xff | valueLen | 原样复制 value |
3. **单 TLV 普通**（`tag & 0xff`）：

| tag | output type | 语义 |
| --- | --- | --- |
| `0x10` | 2 | status（CommonResponse） |
| `0x11` | 3 | errorCode（CommonResponse） |
| `0x12` | 4 | errorReason（CommonResponse） |
| 其他 | 忽略 | — |

### 7.3 output message 语义分派

| output type | 语义 | 解析规则 / 字段 |
| --- | --- | --- |
| 1 | Auth0Response | 条件 `payload[0] <= 4 && payload[9] <= 4`；`rand01 = LE32(payload[1..5])`、`rand1 = LE32(payload[0xa..0xe])`；字段 `authRandom` / `rand01` / `rand1` |
| 2 / 3 / 4 | CommonResponse | 汇总为 `commonStatus`（type 2，`LE32(payload[0..4])`，缺省 `0xFFFFFFFF`）、`commonErrorCode`（type 3，`LE32(payload[0..4])`，缺省 `0xFFFFFFFF`）、`commonErrorReason`（type 4，`payload[0]`=len、`payload[1..]`=字节串）；即使没有 type 2/3/4 也按缺省值构建 |
| 5 | RkeControl（RKE 回执） | `controlId = payload[1]`；`controlState = (qword(payload[0xa..0x12]) != 0) ? LE32(payload[0x13..0x17]) : 200`；字段 `carControlResult` / `controlId` / `controlState` |
| 6 | CommonCarState | `door` / `window` / `extDoor` / `hook` / `wireMode` 五个对象（payload 97 字节，偏移见阶段 0 规格） |
| 7 | ChargeState | `charge`（`slow_charge_port_status`、`fast_charge_port_status`、`charge_gun_lock_status`）+ `chargeExtension`（`vehicleState`、`chargePortState`、`chargePortAction`、`powerBatteryState`、`chargePortInsertState`、`reserveChargeState`） |
| 8 | ParkingState | `parking`（`canEvent`、`eventType`、`parkingState`、`speed`、`gearValue`、`parkingAnimation`、`parkingProcess`、`parkingExpType`、`leaveParkState`、`welcomeParkOutState`、`parkOutAvailableDirection`、`parkOutCurrentDirection`、`parkOutDirectionIfOk`、`parkOutRecommendDirection`、`parkOutState`、`parkInState`、`smartPKOutTips`、`parkingCollision`、`parkingCollisionStatus`、`parkingRSLAreaLevel`…`parkingFORAreaLevel`） |
| 9 | CarNumData | `vehicleState`、`totalDistances`、`vcuMileage`、`totalBatteryLife`、`carSpeed`、`carSpeedState`、`carNumeric` |
| 10 | SelfCalibration | `selfCalirationData`、`result`、`resultLen`、`resultData`、`direction`、`distance`、`uid`、`deviceModel` |
| 11 | RssiCollect | `rssiCollectData`、`result`、`direction`、`distance`、`uid`、`deviceModel` |
| 12 | ParkingControlState | `parkingControl`、`parkingControlState` |
| 13 | PollingFuncState | `pollingFuncState`、`pollingUnlockState` |

> 字段名按官方 JSON key 原样保留（含 `selfCalirationData` 这类官方拼写）。车况/泊车/充电字段的具体枚举语义与位域【未解】，见 §11.5。

### 7.4 响应 TLV 子 tag 语义（`0x0a` / `0x10` / `0x11` / `0x12` / `0xd0..0xd9`）

RKE 响应（type 3）先 `xorMin(sessionKey)` 再解析 TLV：

| 子 tag | 含义 | 说明 |
| --- | --- | --- |
| `0x0a` | `ctrlId` | 回显请求的 `messageId`（1 字节），用于匹配待处理命令；不匹配则忽略 |
| `0x10` | `status` | 1 字节，映射 `RkeStatus`（§7.5） |
| `0x11` | `errorCode` | 1 字节，映射 `RkeErrorCode`（§7.5） |
| `0x12` | `errorReason` | 字节串，原样保留 |
| `0xd0` | `VehicleResponse` 容器 | 子 tag 见下表 |

`0xd0` 容器（Java 侧 `VehicleResponse` / `VehicleStatus`）的子 tag 语义：

| 子 tag | 语义 |
| --- | --- |
| `0xd0` | VEHICLE_STATUS（车况） |
| `0xd1` | CHARGE_INFO（充电） |
| `0xd2` | PARK_STATUS（泊车） |
| `0xd3` | NUMBER_STATUS（车辆数值） |
| `0xd4` | ADJUST_BLE_INFO（自校准/BLE 调整） |
| `0xd5` | BLE_INFO |
| `0xd6` | COLLECT_DATA_INFO（采集数据） |
| `0xd8` | GLOBAL_PARK_ENABLE |
| `0xd9` | POLLING_ENABLE_STATUS |

其它消息类型：

- **Auth1 响应（type 2）**：`xorMin(sessionKey)` → TLV `0x10` status；`status == AUTH_FAILED (2)` 时解析 `0x11` errorCode；类中虽定义了 `0xd0/0xd1/0xd5` 常量，解析代码只处理 `0x10/0x11`；
- **Notify / BleToApp 响应（type 4）**：`xorMin(sessionKey)` → TLV `0xde`（222）为 `protocolResult`；若为空则解析 `0xd0` VehicleResponse。

### 7.5 `Status` 与 `ErrorCode` 码表

`RkeStatus`（官方 `Status` 枚举）：

| 名称 | 值 |
| --- | --- |
| SUCCESS | 0 |
| UNKNOWN | 1 |
| AUTH_FAILED | 2 |
| NO_CTRL_PERMISSION | 3 |
| TIMEOUT | 4 |
| NOT_SUPPORTED_MESSAGE | 5 |
| NOT_SUPPORTED_COMMAND | 6 |
| DATA_ERROR | 7 |
| CRC_ERROR | 8 |
| VEHICLE_CONDITION_ERROR | 32 |
| CTRL_TIME_OUT | 33 |

`RkeErrorCode`（官方 `ErrorCode` 枚举，Auth0/Auth1 失败原因）：

| 名称 | 值 |
| --- | --- |
| UNKNOWN_ERROR | 0 |
| RANDOM_ERROR | 1 |
| SECPACK_ERROR | 2 |
| KEYID_ERROR | 3 |
| UID_ERROR | 4 |
| TIMESTAMP_ERROR | 5 |
| VINMD5_ERROR | 6 |
| COUNTER_ERROR | 7 |

> RKE 回执缺省结果码 200 与资源串 `vsdk_ble_msg_200 = 成功` 一致【推论：结果码表与 `vsdk_ble_msg_*` 同族】；`163` 等未定义码不得自行判定成功/失败，留给 1B/2 实车样本。

### 7.6 `RkeAction` 完整码表

官方枚举的 `type` 恒为 `0xB0`（Java byte `-80`）。

车控动作类：

| 名称 | action |
| --- | --- |
| CAR_CTRL_UNLOCK | 1 |
| CAR_CTRL_LOCK | 2 |
| CAR_CTRL_ENTER_BLE_PARK | 3 |
| CAR_CTRL_UNLOCK_TRUNK | 4 |
| CAR_CTRL_UNLOCK_SLOW_CHARGING | 5 |
| CAR_CTRL_LOCK_SLOW_CHARGING | 6 |
| CAR_CTRL_LOCK_NOT_POWER_OFF | 7 |
| CAR_CTRL_UNLOCK_QUICK_CHARGING | 8 |
| CAR_CTRL_LOCK_QUICK_CHARGING | 9 |
| CAR_CTRL_OPEN_WINDOW | 12 |
| CAR_CTRL_CLOSE_WINDOW | 13 |
| CAR_CTRL_CLOSE_TRUNK | 14 |
| CAR_CTRL_FLASH_LIGHT | 38 |
| CAR_CTRL_WHISTLE | 39 |
| CAR_CTRL_OPEN_LEFT_SLID_DOOR | 39 |
| CAR_CTRL_CLOSE_LEFT_SLID_DOOR | 56 |
| CAR_CTRL_OPEN_RIGHT_SLID_DOOR | 57 |
| CAR_CTRL_CLOSE_RIGHT_SLID_DOOR | 58 |
| CAR_CTRL_REQ_AUTO_PARK | 68 |
| CAR_CTRL_REQ_SUPER_LOCK_UNLOCK | 81 |
| CAR_CTRL_REQ_SUPER_LOCK_LOCK | 82 |
| CAR_CTRL_REQ_OPEN_LEFT_FRONT_ELECTRIC_DOOR | 83 |
| CAR_CTRL_REQ_CLOSE_LEFT_FRONT_ELECTRIC_DOOR | 84 |
| CAR_CTRL_REQ_OPEN_LEFT_REAR_ELECTRIC_DOOR | 85 |
| CAR_CTRL_REQ_CLOSE_LEFT_REAR_ELECTRIC_DOOR | 86 |
| CAR_CTRL_REQ_OPEN_RIGHT_FRONT_ELECTRIC_DOOR | 87 |
| CAR_CTRL_REQ_CLOSE_RIGHT_FRONT_ELECTRIC_DOOR | 88 |
| CAR_CTRL_REQ_OPEN_RIGHT_REAR_ELECTRIC_DOOR | 89 |
| CAR_CTRL_REQ_CLOSE_RIGHT_REAR_ELECTRIC_DOOR | 90 |

查询 / 订阅位掩码类：

| 名称 | action |
| --- | --- |
| QUERY_COMMON | 1 |
| QUERY_CHARGING | 2 |
| QUERY_PARK | 4 |
| QUERY_NUM | 8 |
| QUERY_RSSI | 16 |
| QUERY_ALL | 31（官方表达式 3\|4\|8\|16） |
| SUBSCRIBE_COMMON | 1 |
| SUBSCRIBE_CHARGING | 2 |
| SUBSCRIBE_PARK | 4 |
| SUBSCRIBE_NUM | 8 |
| SUBSCRIBE_RSSI | 16 |
| SUBSCRIBE_PART | 7（官方表达式 3\|4） |

其他：

| 名称 | action |
| --- | --- |
| LOGIN_AUTH_CODE | 0xB0（-80） |
| LOGIN_SET_UID | 0xB0（-80） |
| REQUEST_POLLING_STATUS | 0xB0（-80） |
| RKE_UNDEFINED_CMD | 0 |

**官方怪点（按原样保留，不得「修正」）**：

- `CAR_CTRL_WHISTLE = 39` 与 `CAR_CTRL_OPEN_LEFT_SLID_DOOR = 39` 重复；
- `LOGIN_AUTH_CODE` / `LOGIN_SET_UID` / `REQUEST_POLLING_STATUS` 的 action 为 `0xB0`（与 `RkeAction` 的 type 默认值相同）；
- `QUERY_ALL` 取 31（含 bit0/bit1）、`SUBSCRIBE_PART` 取 7，按官方表达式原样记录；
- 官方 `findByAction` 找不到时会把 action 改成未知值；1B 实车验证前不得据此推断物理动作。

---

## 8. 应急 / 救援路径（不在 1A 范围）

以下仅作背景说明，**阶段 1A 不实现、不测试、不承诺**：

- token 布局变为 `indicator(8) | keyId(16) | authKey(16) | message(>=0)`（`authKey` 为 16 字节，总长下限 40）；
- `sessionKey = MD5(LE32(rand0) || LE32(rand1))`，16 字节，无 HKDF；
- Auth0 使用 AES-128-CBC，**IV 为全 0（16 字节零）**，明文 TLV `0x7f50{1, 2 keyId, 3 rand0, 4 timestamp}` 加密后拼 `0xA0 indicator`，再包 `msgId = 1`；
- token 仍来自服务端应急接口（`/xp-smart-digital-key-boot/app/ble/v1/getEmergencyAuthData`），**不能仅凭公开信息离线伪造**；
- 1A 只在响应入口识别 rescue 魔数 `796a7973` 并标记为 legacy/rescue 分支；具体应急流程留阶段 2。

---

## 9. 旧文档勘误与命名对齐

### 9.1 旧文档 5 处实质勘误（以一手证据为准）

| # | 旧文档说法 | 一手证据与结论 |
| --- | --- | --- |
| 1 | TLV 长格式头字节为 `0x80 \| (后续字节数 - 1)` | 正确公式是 **`0x80 \| (lenSize - 1)`**，`lenSize` 含头字节本身，即 `0x80 \| 后续字节数`；`len = 0x80` 编为 `81 80`。另 `0x80` / `0xff` 头字节本身非法 |
| 2 | RKE authFlag≠0 时 `payload = RKE 明文 ‖ MAC`；IV 由 `getXorResult` 用 hmacKey/keyId 派生 | **`payload = xorMin(rkePlain, sessionKey) ‖ HMAC-SHA256(hmacKey, rkePlain)`**；XOR 对象是 `sessionKey`，payload 是 XOR 后的结果而非明文；HMAC 输入是 XOR 前明文 |
| 3 | sessionKey 输出 16 字节（由 20 字节信封反推） | **输出 256 字节**（`L = 256`）；20 字节信封 = `2 + 16 + 2`，因为 `xorMin` 取 `min(len(plain), len(key))` |
| 4 | `IKM = be32(a)‖be32(b)` | **`info = LE32(a)‖LE32(b)`**（旧文档字节序写反） |
| 5 | Auth0 factor 的 tag 是 `0xA0`；IV 位于旧文档所记偏移 | `0x7f50` 是内层 factor tag；**`0xa0` 是外层不加密的明文前缀**；IV 只以 16 字节值 `V3_AES_IV` 为准（偏移随版本变化，不作为协议事实） |

### 9.2 补充勘误与边界（旧文档未提或混淆）

- **两个 XOR 函数不可混用**：V3 请求（Auth1/RKE/Notify）与响应解密全部走 `xorMin`（min-len）；`xorCyclic` 仅用于 legacy/rescue Auth1 路径；
- **Auth0 加密范围**：AES 只覆盖 `0x7f50` + `0x7f53` 两段，`TLV(0xa0)` 在密文之外；CRC16 覆盖整个 payload；
- **TLV tag 编解码不对称**：解码端按 `(b0 & 0x1f) == 0x1f` 判多字节，导致 `0x7f`（单字节编码/多字节解码）与 `0x0201`（两字节编码/单字节解码）往返歧义；
- **`nextBleKeyV3Content` 拒绝长度字节为 0 或长度为 0 的 TLV**，与 QUIRK-1 联动；
- **native 缺陷不复刻**：`flag=1 && type∈{0,5}` 的未初始化堆缓冲路径在 TS 侧**显式拒绝**（抛 `V3ProtocolError`）；TLV totalSize 的 u8 截断（> 255 字节错位）按原样保留并注释，协议实际不使用；
- **`isEffectiveV3MessageData` 只对单帧有效**：多帧拼接流必然返回 false，迭代必须按帧步进；
- **`0x7f60/0x7f61/0x7f62/0x7f65` 四个 rkeType 为 native 固定值**；`0x7f63/0x7f64` 只有官方 Java 常量、无 native 构造器；
- **rkeType/subType/data 语义**：native 只透传，不校验 rkeType 数值；会话中 `subType = ctrlId`、`data = [action]`（1 字节，RkeControl；native 形参名叫 `keyId` 但 Java 车控语义传 `action`），QueryState/NotifyState/NotifyPollingFuncState 的 `data` 取所有字节按位或成 1 字节；
- **响应 JSON key 与字段偏移**：旧文档未系统给出，已归档于阶段 0 规格与 1A 解析模块。

### 9.3 命名对齐（旧文档 → 1A 实现）

| 旧文档（native / Java 名称） | 1A 实现导出名 | 位置 |
| --- | --- | --- |
| `encodeTlvMessage` | `encodeTlv` | `ble-v3-codec.ts` |
| `tlvTagSizeEncode` / `tlvLenSizeEncode` | `tlvTagSizeEncode` / `tlvLenSizeEncode` | `ble-v3-codec.ts` |
| `tlvTagSizeDecode` / `tlvTagDecode` / `getTlvTag` | `tlvTagSizeDecode` / `decodeTlvTag` | `ble-v3-codec.ts` |
| `getTlvLenSizeDecode` / `getTlvLength` / `getTlvTotalSize` | 同名 | `ble-v3-codec.ts` |
| `tlvMessageGetNext` | `tlvMessageGetNext` | `ble-v3-codec.ts` |
| `nextBleKeyV3Content` | `nextBleKeyV3Content` | `ble-v3-codec.ts` |
| （新增严格解码） | `decodeTlv` | `ble-v3-codec.ts` |
| `calc_crc16_ccitt` | `crc16CcittKermit` | `ble-v3-codec.ts` |
| TBox CRC32（native 表） | `crc32Init0`（复用既有 `ble.ts`） | `ble.ts` |
| `getXorResult` / `BLERescueKeyData::xorData` | `xorMin` / `xorCyclic` | `ble-v3-codec.ts` |
| `copyBleV3MessageRawData` / `nextBleKeyV3Message` | `packV3Message` / `unpackV3Message` | `ble-v3-codec.ts` |
| `sizeOfBLEKeyV3Message` / `isEffectiveBLEKeyV3MessageData` | `frame.total` / `isEffectiveV3MessageData` | `ble-v3-codec.ts` |
| `decodeBleKeyV3CanMessage` | `iterV3Messages` | `ble-v3-codec.ts` |
| `TBoxMessage::bleTboxMessage` | `packV3Tbox` | `ble-v3-codec.ts` |
| `createKeyStringCommandPayloadV3` | `keyStringCommandPayload` | `ble-v3-codec.ts` |
| `AlgorithmUtils.encryptCbc` / `decryptCbc` | `aesCbcEncryptPkcs5` / `aesCbcDecryptPkcs5` | `ble-v3-crypto.ts` |
| `AlgorithmUtils` HMAC 方法 | `hmacSha256`（标准 HMAC-SHA256） | `ble-v3-crypto.ts` |
| `AlgorithmUtils` HKDF 方法 | `hkdfSha256`（标准 RFC 5869 HKDF-SHA256） | `ble-v3-crypto.ts` |
| `getSessionKey` / `getHmacKey` | `deriveSessionKey` / `deriveHmacKey` | `ble-v3-crypto.ts` |
| `AlgorithmUtils` 注入接口 | `V3Crypto` + `defaultV3Crypto` | `ble-v3-types.ts` / `ble-v3-crypto.ts` |
| `BleV3EtxKt.parseAuthData` | `V3AuthToken`（`fromBytes` / `fromHex` / `wipe`） | `ble-v3-token.ts` |
| `BleV3EtxKt.AES_IV` | `V3_AES_IV` | `ble-v3-types.ts` |
| `BleKeyV3Message` type | `V3MessageType` | `ble-v3-types.ts` |
| Java `RkeAction` | `RkeAction` + `RKE_ACTION_TYPE` | `ble-v3-types.ts` |
| Java `Status` / `ErrorCode` | `RkeStatus` / `RkeErrorCode` | `ble-v3-types.ts` |
| Java `RkeResponse` 字段 `ctrlId` | `V3RkeResult.controlId` | `ble-v3-types.ts` |
| Java `secondRkeTag` / `SECOND_*_TAG` | `V3RkeType` | `ble-v3-types.ts` |
| rescue 魔数 | `V3_RESCUE_MAGIC` | `ble-v3-types.ts` |
| （新增）协议错误 | `V3ProtocolError` + `V3ErrorCode` | `ble-v3-types.ts` |
| （新增）安全日志 | `V3SafeLogger` / `V3LogEvent` / `createV3SafeLogger` / `sanitizeV3LogEvent` | `ble-v3-log.ts` |
| `createBleKeyV3Auth0RequestWithInput` / `getAuth0FactorTlvData` / `getPollingConfigTlvData` | `buildAuth0Request` / `buildAuth0FactorTlv` / `buildPollingConfigTlv` | `ble-v3-auth.ts` |
| `createBleKeyV3Auth1RequestWithInput` / `getAuth1FactorTlvData` | `buildAuth1Request` / `buildAuth1FactorTlv` | `ble-v3-auth.ts` |
| Auth0 / Auth1 响应解析 | `parseAuth0Response` / `parseAuth1Response` | `ble-v3-auth.ts` |
| `getRKEDataWithRkeType` / `createBleKeyV3RkeRequestWithInput` | `buildRkePlain` / `buildRkeRequest` | `ble-v3-rke.ts` |
| RkeControl / QueryState / NotifyState / NotifyPollingFuncState 请求 | `buildRkeControlRequest` / `buildQueryStateRequest` / `buildNotifyStateRequest` / `buildNotifyPollingFuncStateRequest` | `ble-v3-rke.ts` |
| 车控请求集中封装（【推论】单点调整） | `buildCarControlRequest` | `ble-v3-rke.ts` |
| Notify 7 帧（`0xc0..0xc9`） | `buildNotifyFrame` | `ble-v3-rke.ts` |
| RKE 响应解析 | `parseRkeResponse` | `ble-v3-rke.ts` |
| `native_parseBleV3Data` / `isRescueBleKeyV3Message` | `parseV3Response` / `isRescueV3Message` | `ble-v3-parser.ts` |
| （新增）模拟假车 | `MockV3Car` | `ble-v3-mock-car.ts` |

> W3 会话模块（`ble-v3-session.ts`）的导出名以该文件实际实现为准，见 §11.1。

### 9.4 w1（Java 字节码）与 w2（native 行为）结论对齐

w2 纯静态阶段把若干项标为【未解】（只能看到 native 把参数转发给 Java 方法、看不到方法体）；w1 拿到 Java 字节码后全部闭合，两者对齐如下：

| 项 | w2 静态边界 | w1 Java 证据闭合后 |
| --- | --- | --- |
| AES padding | 假设 PKCS5【推论】 | `AlgorithmUtils.encryptCbc/decryptCbc` 为 `AES/CBC/PKCS5Padding`【已验证事实】 |
| HMAC 参数顺序 | 假设 `(data=rkePlain, key=hmacKey)`【推论】 | 标准 `HMAC-SHA256(key=hmacKey, msg=rkePlain)`，且 HMAC 输入为 XOR 前明文【已验证事实】 |
| HKDF 参数角色 | native 传 `(p2, p1, LE32(a)‖LE32(b), 256)`，角色不可见【未解】 | `input = LE32(R0)‖LE32(R1)`、`inputKey = authKey`、`salt = keyId`、`outputLength = 256`；标准 RFC 5869 HKDF-SHA256【已验证事实】 |
| sessionKey 输出长度 | native 以 256 调 HKDF【已验证事实】 | 输出 256 字节；`xor` 截断到 min 故 Auth1 信封 20 字节【已验证事实】 |
| hmacKey | AES-CBC(LE32(a)‖LE32(b), key32, IV) 16 字节【已验证事实】 | `key = authKey`、`IV = V3_AES_IV`、`LE32(R01)‖LE32(R12)`，16 字节【已验证事实】 |
| 密钥来源 | 全部由 Java 传入，静态不可得【未解】 | `authKey`/`keyId`/`indicator`/`message` 全部来自服务端 token；Auth0 key = `authKey`、Auth1 XOR key = `sessionKey`、RKE HMAC key = `hmacKey`【已验证事实】 |
| Auth0 TLV 业务字段名 | 只有字节布局（`m`/`data`/`subType`/`m2`、`flags`/`pollingData`/`arg2`/`arg4`/`h`） | Java 侧命名对应 `uid`/`keyId`/`R0`/`timestamp`、`pollingConfig`/`deviceModel`/`bleName`/`peLockUnlock`【推论：业务语义命名，字节布局以 native 规格为准】 |
| rkeType/subType/data | native 只透传，枚举不可见【未解】 | rkeType 四值固定；RKE 控制 `subType = ctrlId`、`data = [action]`（1 字节；native 形参名叫 `keyId`）；`secondRkeTag` 默认 98 = `0x7f62`，`SECOND_AUTH_TAG = 99`、`SECOND_UID_TAG = 100`、`SECOND_POLLING_STATUS = 101`【已验证事实】 |
| 会话流程 | 无 | Auth0 → 校验 `R01 == R0 + 1` → `R12 = R1 + 2` → Auth1 → RKE；`ctrlId` 从 0 起每次 `(ctrlId + 1) % 128`【已验证事实】 |

> 冲突处理原则：**结构/字节布局以 native 行为规格为准，算法语义与密钥来源以 Java 字节码证据为准**；两者不矛盾，只是观测层不同。

### 9.5 fixture 层 5 条手写 expected 笔误修正记录

阶段 0 生成 83 条向量时，5 条 `derived_from_disasm` 向量的手写 expected 字段与同文件 `steps`/规范推导不一致（笔误）。1A 在 **fixture 层** 按协调者裁定修正，并逐条记录在 `scripts/ble-v3-golden-vectors.json` 的 `meta.corrections`（含 `id` / `original_expected` / `corrected_expected` / `basis`）；**未改动任何推导逻辑，也未静默改向量**：

| 向量 id | 修正内容（fixture 层） | 依据 |
| --- | --- | --- |
| `tlv_enc_10` | 2 字节 tag + 长度 + value 的期望字节原漏掉长度字节，修正为 `02 01 01 aa`（4 字节） | encodeTlv：`tagSize(2) + lenSize(1) + value(1)` |
| `tlv_enc_14` | `total_len` 131 → 132 | 2 字节 tag + 2 字节长格式长度 `81 80` + 128 字节 value = 132；同向量 `bytes_head_hex` 已含 4 字节头 |
| `xor_min_03` | XOR 输出原误写为 `0100000000`，修正为 `0103010701` | `min(5,16)` 逐字节 XOR，低熵合成输入 |
| `key_01` | `info_bytes_hex` 第二个 LE32 原写成大端 `aabbccdd`，修正为 `ddccbbaa` | `LE32(a)‖LE32(b)` |
| `notify_03` | payload/tlv 中的 u32 字段 `c` 原写成大端，修正为 LE32 `ccbbaa99` | `0xc4` 布局的 `LE32(c)`；同向量 `envelope_hex` 已含正确字节 |

---

## 10. 脱敏测试向量说明

### 10.1 来源与性质

- 文件：`scripts/ble-v3-golden-vectors.json`（`meta.schema = 1`、`meta.synthetic = true`、`meta.source = "stage-0 静态协议重建的合成向量"`、`meta.vector_count = 83`）；
- 来源：阶段 0 纯静态协议重建的**合成向量**（不来自真实车辆、真实账号、真实 token）；fixture 不含二进制来源字段、二进制哈希、本地路径、函数地址表；
- 每条向量字段：`id` / `category` / `description` / `confidence` / `input` / `expected` / `steps`；输入密钥全部是低熵合成常量（如 `00 01 02 …` 序列或固定短串），**不是任何真实材料**；
- 置信度分布：`derived_from_disasm` 70 条、`doc_native_run_cross_checked` 8 条、`inferred_java_layer` 5 条。

### 10.2 分类计数

| category | 条数 | 覆盖 |
| --- | --- | --- |
| `tlv_encode` | 15 | 1/2 字节 tag、127/128/255/256/257 长度边界、tag 低字节 0、null value、len=0、往返歧义 |
| `tlv_decode` | 8 | 含 `0x80`/`0xff` 非法头、长度字节 0、tag `0x0201` 歧义 |
| `crc16` | 4 | KERMIT 参数与 check |
| `crc32` | 3 | init 0 / 无最终异或 |
| `xor` | 5 | `xorMin` 等长/截断/扩展、`xorCyclic` |
| `envelope` | 5 | pack / 校验 / 示例 |
| `auth0` | 4 | factor / polling / 明文 / 完整信封 |
| `auth1` | 5 | TLV len=1/5/8/`0xffffffff`/空 data |
| `rke` | 10 | 明文 / authFlag 0/1 / control / querystate / notifystate / notifypollingfunc / 空 data / 短 sessionKey |
| `notify` | 10 | `0xc0/0xc4/0xc6/0xc5/0xc8/0xc9/0xc7`、authFlag=1 截断、两 int 映射 |
| `tbox` | 1 | 外层帧 |
| `misc` | 1 | hex 字符串解码 |
| `parser` | 10 | commonResponse / auth0Response / rkeControl / special large 映射 / `0xd0` / XOR 加密 / AES 加密 / len0 拒绝 / rescue 魔数×2 |
| `key_contract` | 2 | sessionKey 256B + IKM LE、hmacKey AES 派生 |
| **合计** | **83** | — |

### 10.3 5 条升级硬断言

以下 5 条向量置信度为 `inferred_java_layer`（依赖标准 AES/CBC/PKCS5Padding 与 HMAC-SHA256 语义），在 1A 中被升级为**逐字节硬断言**；若 1B 实车证据与语义冲突，须暂停并上报，**严禁静默改向量**：

| 向量 id | 断言内容 |
| --- | --- |
| `auth0_04` | Auth0 完整信封：明文 TLV、`TLV(0xa0)` 前缀、密文长度、信封字节、CRC16 与 AES 解密往返 |
| `rke_04` | RKE authFlag=1 完整信封：`xor_part = xorMin(plain, sessionKey)`、`hmac_part = HMAC-SHA256(hmacKey, plain)`、payload 拼接与信封 |
| `rke_10` | sessionKey 长度 8 < 明文长度 10：xor 部分 8 字节 + 32 字节 MAC，断言 payload 长度与信封 |
| `parse_07` | 加密 type=1 帧：AES-256-CBC 解密后明文 TLV 解析，再加密往返等于原帧 |
| `key_02` | hmacKey 派生：`AES-256-CBC(IV=V3_AES_IV, PKCS5(LE32(a)‖LE32(b)))` 的明文与 16 字节密文 |

### 10.4 运行测试

```bash
# V3 全部测试（codec / parser / session / privacy 随 W2/W3 落地补齐）
node --test scripts/ble-v3-*.test.mts

# 全量脚本测试（含既有基线）
node --test scripts/*.test.mts
```

---

## 11. 实现边界与 1B 预留

### 11.1 模块清单与职责

| 模块 | 职责 | 归属 |
| --- | --- | --- |
| `packages/protocol/src/ble-v3-types.ts` | 共享契约：常量（`V3_AES_IV` 等）、`V3MessageType`、`RkeAction`/`RkeStatus`/`RkeErrorCode`/`V3RkeType`、注入接口（`V3Crypto`/`V3Random`/`V3Clock`/`V3Peripheral`/`V3SafeLogger`）、`V3Frame`/`V3RkeResult`、`V3ProtocolError` | W1 |
| `packages/protocol/src/ble-v3-codec.ts` | TLV 编解码（含 4 个 quirk）、CRC16/CRC32、`xorMin`/`xorCyclic`、V3 信封 pack/unpack/迭代、TBox 外层帧、key string 解码 | W1 |
| `packages/protocol/src/ble-v3-crypto.ts` | AES-256-CBC/PKCS5 加解密、HMAC-SHA256、HKDF-SHA256、`deriveSessionKey`、`deriveHmacKey`、`defaultV3Crypto` | W1 |
| `packages/protocol/src/ble-v3-token.ts` | `V3AuthToken` 解析、不透明封装、长度摘要、`wipe()` | W1 |
| `packages/protocol/src/ble-v3-auth.ts` | Auth0 明文 TLV（`0x7f50`/`0x7f53`）与请求构造（`buildAuth0Request` 等）、Auth1 明文 TLV（`0x7f52`）与请求构造（`buildAuth1Request`）、Auth0/Auth1 响应解析（`parseAuth0Response` / `parseAuth1Response`） | W2 |
| `packages/protocol/src/ble-v3-rke.ts` | RKE 明文 TLV 与请求构造（`buildRkePlain` / `buildRkeRequest`、authFlag 0/1、rkeType 四入口、keyId=OR(data)）、车控请求集中封装（`buildCarControlRequest`，单点调整）、Notify 7 帧（`buildNotifyFrame`）、RKE 响应解析（`parseRkeResponse`） | W2 |
| `packages/protocol/src/ble-v3-parser.ts` | 响应解析管线（`parseV3Response` / `isRescueV3Message`）：信封迭代、解密分派、TLV 内容分派（`0x7f51`/`0x7f6f`/`0x10/0x11/0x12`/`0xd0..0xd9`）、output message 语义分派、commonResponse、RkeResponse/Auth1Response 语义 | W2 |
| `packages/protocol/src/ble-v3-log.ts` | `V3SafeLogger` 白名单日志：`V3_LOG_EVENT_KINDS`/`V3_LOG_REASONS`/`V3_LOG_EVENT_FIELDS`、`sanitizeV3LogEvent`、`describeFrame`、`createV3SafeLogger` | W3 |
| `packages/protocol/src/ble-v3-session.ts` | 可注入会话状态机：Auth0→Auth1→RKE、`R01 == R0+1` 校验、`ctrlId` 0..127、超时、乱序/重复/坏帧拒绝、`close()` 与失败终态共用零填充清理（解绑回调/拒绝 pending）、车控动作调用 `buildCarControlRequest` | W3 |
| `packages/protocol/src/ble-v3-mock-car.ts` | `MockV3Car`（实现 `V3Peripheral`）模拟假车：离线回执、错误状态/错误码、ctrlId 不匹配、超时（无真实定时器）；含 `MockV3CarScript`/`MockV3CarOptions`/`MockV3CarTraceEntry` | W3 |
| `scripts/ble-v3-codec.test.mts` | 83 条黄金向量逐字节回归 + quirk 边界 + token/crypto 单测 | W1 |
| `scripts/ble-v3-parser.test.mts` | 响应解析与语义单测 | W2 |
| `scripts/ble-v3-session.test.mts` | 假车端到端闭环单测 | W3 |
| `scripts/ble-v3-privacy.test.mts` | 负向防密钥泄漏 + 静态写边界断言 | W3 |
| `scripts/ble-v3-golden-vectors.json` | 83 条脱敏合成黄金向量 | W1 |

> 共享文件 `index.ts`、`vehicle-capability.ts`、`diagnostic-log.ts` 在 1A 零改动；`apps/mobile` 零改动、零引用 `ble-v3`。

### 11.2 安全与确定性红线

- **日志脱敏**：只允许 `V3LogEvent` 白名单字段（`event`、`messageType`、`length`、`controlId`、`status`、`errorCode`、`reason`）；任何密钥材料（`authKey`/`sessionKey`/`hmacKey`/`authData`/token）不得进入日志事件、错误 message/stack、`JSON.stringify`/`String`/`util.inspect`；
- **错误收敛**：解析/校验失败只抛固定短句（`V3ProtocolError` 的 `code` + 固定文本），不回显输入字节；
- **内存清理**：`V3AuthToken.wipe()` 与会话 `close()` 对密钥缓冲零填充；访问器返回副本；
- **确定性**：禁用 `Math.random`/`Date.now`/`new Date`/`setTimeout`/`setInterval`；无 `console.`/`fetch`/`storage`/`fs`；
- **不复刻 native 缺陷**：`flag=1 && type∈{0,5}` 显式拒绝；4 个 TLV quirk 按字节级原样复刻并注释。

### 11.3 车控动作映射（【推论】）

- 车控动作（解锁 / 锁车 / 尾门 / 车窗等）与 `RkeAction` 码值的映射**集中在单函数 `buildCarControlRequest`**（`ble-v3-rke.ts`），并标注【推论】；
- 原因：官方 `RkeAction` 存在怪点（WHISTLE=39 与 OPEN_LEFT_SLID_DOOR=39 重复、LOGIN/POLLING action=0xB0），且 `rkeType`/`subType`/`data` 的完整语义需实车确认；该函数默认 `rkeType = 0x7f62`、`subType = controlId`、`data = [action & 0xff]`、`authFlag = 1`；
- 阶段 1B/2 实车验证后只在该单函数单点调整，不散落到各调用点。

### 11.4 云端材料依赖与客户端硬阻塞结论

- **服务端材料接口（只记录，不在 1A 调用）**：
  - V3 token：`POST /xp-smart-digital-key-boot/app/ble/v1/getAuthData`，请求参数 `{keyId, count}`，响应 `BleV3AuthData{keyId, authDataList[{sortId, authData}]}`，`authData` 为 hex 字符串，解析后即 §4.2 的 token 布局；
  - 应急 token：`/xp-smart-digital-key-boot/app/ble/v1/getEmergencyAuthData`（不在 1A 范围）；
  - 本地按 FIFO（`sortId` 最小优先）逐条消费，每次会话取下一个 token；
- **无客户端代码硬阻塞**：V3 车控链路只要求 BLE 已连接 + 本地有服务端下发的 authData token，不要求客户端执行 IFAA/ETAS；旧文档中的「signature V3 check / getInstalledAppHashV2V3 / doCheckInstalledV2V3」属于**华为 HMS SDK**（`HMSPackageManager` / `HiPkgSignManager`）的签名自校验（防改包冒用），不是 IFAA，也不影响自研协议实现；TEE/Keystore（`XTeeSecurityAlias`）是官方 App 的本地 token 保护实现细节，协议层不依赖调用方硬件密钥；
- **真正的门禁在服务端/车端**：V3 是否强制 `ifaaRequest`（需三代账号实测）、车辆证书预置（`1019` 前置，需三代实车/服务端确认）；这两项都**不是** 1A 协议底座能决定的；
- **硬结论**：`authKey`/`keyId`/`indicator`/`message` 全部来自服务端 token，`R0`/`R1` 依赖对端；没有有效服务端 token 与对端时无法离线构造能被车端接受的认证/车控帧。1A 只保证协议层与假车闭环 100% 离线可确定性运行。

### 11.5 未解项与 1B/2 待办

| 项 | 状态 | 建议归属 |
| --- | --- | --- |
| `0xd0` 容器各子 tag（`0xd0..0xd9`）的 payload 位域（门/窗/泊车/充电枚举与 12 个区域字段归属） | 【未解】 | 1B 实车样本 + 抓包对照 |
| `0xd4`/`0xd6` 对象的变长字段语义、type 10/11/12/13 部分字段偏移 | 【未解】 | 1B |
| 部分 RKE 语义：`rkeType` 其余枚举、`subType`/`data` 业务含义、`ctrlId` 与结果码完整映射（含 `163` 等未定义码） | 【未解】 | 1B 实车 |
| `RkeAction` 怪点（WHISTLE=39 与 OPEN_LEFT_SLID_DOOR=39、LOGIN/POLLING action=0xB0）的真实行为 | 【未解】 | 1B 实车，单点调整映射函数 |
| TBox 分片策略（chunk 参数在单帧构造中未使用；若上层需分片） | 【未解】 | 1B/2 |
| Auth0 参数业务语义（`a0Data`、`m`/`m2`、`subType`、`flags` 四字节、`h`、`arg2`/`arg4`） | 【未解】 | 1B/2 |
| 应急/救援路径（MD5 sessionKey、16B authKey、全零 IV，仍依赖服务端应急 token） | 不在 1A 范围 | 2 |
| V3 服务端是否强制 `ifaaRequest`、三代车证书预置 `1019` | 【未解】 | 需三代账号/实车 |
| `0x7f51`/`0x7f6f` 之外的 2 字节容器是否存在 | 【未解】 | 1B 抓包 |
| `getAuthData` 等端点的 HTTP 方法、字段归属与真实响应形状 | 【未解】（静态仅得路径与字段名） | 1B 只读材料接口 |

---

## 12. 资料索引（阶段 0 归档，gitignored）

- `work/v3_stage0/w1_unpack/REPORT.md` —— Java 层：标准 JCA 原语、密钥派生公式、token 布局、`RkeAction`/`Status`/`ErrorCode`、会话流程、`ctrlId` 规则、端点与硬阻塞结论；
- `work/v3_stage0/w2_native/V3_PROTOCOL_SPEC.md`、`REPORT.md` —— native 层协议规格（信封/TLV/CRC/XOR/Auth0/Auth1/RKE/Notify/TBox/解析器/码表）、旧文档 5 处勘误与未解项；
- `work/v3_stage0/w3_static/REPORT.md` —— V3 端点路径、客户端硬阻塞核查、对旧可行性报告的 11 项勘误；
- `scripts/ble-v3-golden-vectors.json` —— 83 条脱敏合成黄金向量与 `meta.corrections`。
