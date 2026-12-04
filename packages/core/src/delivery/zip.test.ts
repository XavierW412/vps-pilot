import { crc32, inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { buildZip } from './zip.js';

function parseZip(buf: Buffer) {
  const eocdSig = 0x06054b50;
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === eocdSig) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('missing EOCD');
  const count = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const items: Array<{ name: string; content: Buffer; flags: number }> = [];
  let pos = cdOffset;
  for (let i = 0; i < count; i++) {
    expect(buf.readUInt32LE(pos)).toBe(0x02014b50);
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const crc = buf.readUInt32LE(pos + 16);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    expect(buf.readUInt32LE(localOffset)).toBe(0x04034b50);
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const rawComp = buf.subarray(dataStart, dataStart + compSize);
    const content = method === 8 ? inflateRawSync(rawComp) : rawComp;
    expect(crc32(content) >>> 0).toBe(crc);
    items.push({ name, content, flags });
  }
  return items;
}

describe('buildZip', () => {
  it('生成标准 ZIP：支持中文 UTF-8 路径、Deflate/Store 与 CRC-32 校验', () => {
    const big = '服务器信息 line\n'.repeat(50);
    const buf = buildZip([
      { name: '服务器信息.md', data: big },
      { name: '客户端配置\\mihomo.yaml', data: 'ok' },
    ]);
    const parsed = parseZip(buf);
    expect(parsed.map((x) => x.name)).toEqual(['服务器信息.md', '客户端配置/mihomo.yaml']);
    expect(parsed[0]?.flags & 0x0800).toBe(0x0800);
    expect(parsed[0]?.content.toString('utf8')).toBe(big);
    expect(parsed[1]?.content.toString('utf8')).toBe('ok');
  });

  it('拒绝路径穿越', () => {
    expect(() => buildZip([{ name: '../secret', data: 'x' }])).toThrow('非法的 ZIP 条目路径');
  });
});
