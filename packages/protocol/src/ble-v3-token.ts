/**
 * V3 服务端下发 token（官方 BleV3EtxKt.parseAuthData 布局）：
 * `indicator(8) | keyId(16) | authKey(32) | message(>=0)`，总长 >= 56。
 *
 * 不透明封装：材料只放在 #private 字段里，访问器返回副本；
 * describe()/toJSON()/toString()/util.inspect 只暴露长度，校验失败的错误只报长度、不回显输入字节。
 */
import { fromHex } from './bytes.ts';
import { V3ProtocolError } from './ble-v3-types.ts';

export const V3_TOKEN_INDICATOR_SIZE = 8;
export const V3_TOKEN_KEY_ID_SIZE = 16;
export const V3_TOKEN_AUTH_KEY_SIZE = 32;
export const V3_TOKEN_MIN_SIZE =
  V3_TOKEN_INDICATOR_SIZE + V3_TOKEN_KEY_ID_SIZE + V3_TOKEN_AUTH_KEY_SIZE;

/** token 各段长度摘要（describe/toJSON 唯一暴露的内容）。 */
export interface V3AuthTokenLengths {
  readonly total: number;
  readonly indicator: number;
  readonly keyId: number;
  readonly authKey: number;
  readonly message: number;
}

export class V3AuthToken {
  readonly #indicator: Uint8Array;
  readonly #keyId: Uint8Array;
  readonly #authKey: Uint8Array;
  readonly #message: Uint8Array;

  constructor(raw: Uint8Array) {
    if (raw.length < V3_TOKEN_MIN_SIZE) {
      throw new V3ProtocolError(
        'token_invalid',
        `auth token must be at least ${V3_TOKEN_MIN_SIZE} bytes`,
      );
    }
    const a = V3_TOKEN_INDICATOR_SIZE;
    const b = a + V3_TOKEN_KEY_ID_SIZE;
    const c = V3_TOKEN_MIN_SIZE;
    this.#indicator = raw.slice(0, a);
    this.#keyId = raw.slice(a, b);
    this.#authKey = raw.slice(b, c);
    this.#message = raw.slice(c);
  }

  /** 从原始字节解析 token（长度 >= 56）。 */
  static fromBytes(raw: Uint8Array): V3AuthToken {
    return new V3AuthToken(raw);
  }

  /** 从 hex 字符串解析 token（偶数长度 hex；非法输入只报固定错误）。 */
  static fromHex(hex: string): V3AuthToken {
    if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
      throw new V3ProtocolError('token_invalid', 'auth token hex must be even-length hex');
    }
    return new V3AuthToken(fromHex(hex));
  }

  get indicator(): Uint8Array {
    return this.#indicator.slice();
  }

  get keyId(): Uint8Array {
    return this.#keyId.slice();
  }

  get authKey(): Uint8Array {
    return this.#authKey.slice();
  }

  get message(): Uint8Array {
    return this.#message.slice();
  }

  get lengths(): V3AuthTokenLengths {
    return {
      total:
        this.#indicator.length + this.#keyId.length + this.#authKey.length + this.#message.length,
      indicator: this.#indicator.length,
      keyId: this.#keyId.length,
      authKey: this.#authKey.length,
      message: this.#message.length,
    };
  }

  describe(): string {
    const l = this.lengths;
    return `V3AuthToken(total=${l.total}, indicator=${l.indicator}, keyId=${l.keyId}, authKey=${l.authKey}, message=${l.message})`;
  }

  toJSON(): V3AuthTokenLengths {
    return this.lengths;
  }

  toString(): string {
    return this.describe();
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return this.describe();
  }

  /** 清零内部材料缓冲（会话关闭时调用，幂等）。 */
  wipe(): void {
    this.#indicator.fill(0);
    this.#keyId.fill(0);
    this.#authKey.fill(0);
    this.#message.fill(0);
  }
}
