/**
 * 远程启动协议测试用的**合成**向量与独立 oracle。
 *
 * 这里不保存任何真实 `getXpKeyAuthData` 下发的帧、密钥（KI）或可直接下发的 token：
 * 全部是固定伪随机字节构造的 `XPBKTH` 形状帧，仅用于锁定算法形状。真实样本已消费，
 * 只有 CRC 数值常量 `OFFICIAL_SAMPLE_FRAME_CRC` 以注释形式保留作回归锚点。
 *
 * 独立 oracle `expectedRemoteStartToken` 用 Node 内置 `node:zlib` 复现 token 配方，
 * 与 `packages/protocol/src/remote-start.ts` 里的 `crc32Variant` 实现相互独立，
 * 因此测试断言的是「被测实现 === 独立计算」，而非自证。
 */
import { crc32 } from 'node:zlib';
import { concat, toHex } from '../packages/protocol/src/bytes.ts';

/**
 * 构造一条确定性的 `XPBKTH` 形状帧（合成，无真实密钥）：
 *
 *   magic(6) | ver(2) | authLen(2, 大端) | r4(4) | seq(2) | TLV(KI,ED,SN)
 *
 * `authLen` 等于整帧长度；TLV 长度自洽、正好闭合到帧尾；内容为 `seed` 派生的
 * 固定伪随机字节。`len` 必须 ≥ 60（16 头 + 12 KI + 12 ED + 4 SN）。
 */
export function syntheticAuthFrame(len: number, seed = 0): Uint8Array {
  if (len < 60) throw new Error(`synthetic frame too short: ${len}`);
  const frame = new Uint8Array(len);
  const magic = 'XPBKTH';
  for (let i = 0; i < magic.length; i++) frame[i] = magic.charCodeAt(i);
  frame[6] = 0x01;
  frame[7] = 0x00;
  frame[8] = (len >> 8) & 0xff;
  frame[9] = len & 0xff;
  for (let i = 10; i < 16; i++) frame[i] = (seed * 37 + i * 11) & 0xff;
  let offset = 16;
  const writeTlv = (tag: string, dataLen: number, tlvSeed: number): void => {
    frame[offset] = tag.charCodeAt(0);
    frame[offset + 1] = tag.charCodeAt(1);
    frame[offset + 2] = (dataLen >> 8) & 0xff;
    frame[offset + 3] = dataLen & 0xff;
    for (let i = 0; i < dataLen; i++) frame[offset + 4 + i] = (tlvSeed + i * 7) & 0xff;
    offset += 4 + dataLen;
  };
  writeTlv('KI', 16, seed + 1);
  writeTlv('ED', 16, seed + 2);
  writeTlv('SN', len - 60, seed + 3);
  if (offset !== len) throw new Error(`synthetic frame length mismatch: ${offset} != ${len}`);
  return frame;
}

/**
 * 独立 oracle：用 `node:zlib` 复现实车验证过的 token 配方。
 *
 *   frame  = authData ‖ [0x01]
 *   crc    = zlib.crc32(frame, 0xFFFFFFFF) ^ 0xFFFFFFFF
 *   prefix = [00, frame.length & 0xff, crc BE(4B), 00]
 *   token  = lowercaseHex(prefix ‖ frame)
 */
export function expectedRemoteStartToken(authData: Uint8Array): string {
  const frame = concat(authData, [0x01]);
  const crc = (crc32(frame, 0xffffffff) ^ 0xffffffff) >>> 0;
  const prefix = new Uint8Array([
    0x00,
    frame.length & 0xff,
    (crc >>> 24) & 0xff,
    (crc >>> 16) & 0xff,
    (crc >>> 8) & 0xff,
    crc & 0xff,
    0x00,
  ]);
  return toHex(concat(prefix, frame));
}

/**
 * 历史真实官方样本（132 B frame）的 variant CRC（`prefix[2:6]` 大端）。
 *
 * 仅保留数值：原始帧含长期 KI 密钥，已从仓库删除，不入库、不打印。此常量用于
 * 保证 `crc32Variant` 的语义（`zlib.crc32(data, 0xFFFFFFFF)^0xFFFFFFFF`）不漂移。
 */
export const OFFICIAL_SAMPLE_FRAME_CRC = 0x65322255;
