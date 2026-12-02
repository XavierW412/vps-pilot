import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { IncidentBook, normalizeSignature } from './book.js';

const base = {
  scheme: { id: 'single-3xui', version: '0.1.0' },
  step: { key: 'common/init/apt-prepare', originVersion: '1.0.0' },
  env: { osId: 'ubuntu', osVersion: '24.04' },
  errorCode: 'E_PKG_UPDATE',
  symptom: 'log',
};

describe('normalizeSignature', () => {
  it('去掉数字、哈希和引号内容，使不同机器的同类报错可比较', () => {
    const a = normalizeSignature('E_X', 'Failed to fetch "http://a/b" after 3 tries, pid 1234');
    const b = normalizeSignature('E_X', 'Failed to fetch "http://c/d" after 5 tries, pid 99');
    expect(a).toBe(b);
  });
});

describe('IncidentBook', () => {
  it('同一特征的错题合并计数，已解决的修复方法保留', () => {
    const book = new IncidentBook(mkdtempSync(join(tmpdir(), 'vp-inc-')));
    book.record({ ...base, errorMessage: 'apt update failed 1', resolved: false });
    const second = book.record({
      ...base,
      errorMessage: 'apt update failed 2',
      resolved: true,
      rootCause: '镜像源故障',
      fixCommands: ['apt-get update'],
    });
    expect(second.occurrences).toBe(2);
    expect(second.resolved).toBe(true);
    const third = book.record({ ...base, errorMessage: 'apt update failed 3', resolved: false });
    expect(third.resolved).toBe(true);
    expect(third.fix.commands).toEqual(['apt-get update']);
    expect(book.list()).toHaveLength(1);
    expect(book.match('common/init/apt-prepare', 'E_PKG_UPDATE')).toHaveLength(1);
    expect(book.match('common/init/apt-prepare', 'E_OTHER')).toHaveLength(0);
  });

  it('先记录未解决，agent 判断后再更新分类和根因', () => {
    const book = new IncidentBook(mkdtempSync(join(tmpdir(), 'vp-inc-')));
    const inc = book.record({ ...base, errorMessage: 'x', resolved: false });
    expect(inc.category).toBe('unknown');
    const updated = book.update(inc.id, {
      resolved: false,
      category: 'playbook_bug',
      rootCause: '管道 + pipefail',
    });
    expect(updated).toMatchObject({
      resolved: false,
      category: 'playbook_bug',
      rootCause: '管道 + pipefail',
    });
    expect(book.get(inc.id)?.category).toBe('playbook_bug');
  });

  it('update：已解决的错题不被后续未解决的结论覆盖，失败说明追加到 notes', () => {
    const book = new IncidentBook(mkdtempSync(join(tmpdir(), 'vp-inc-')));
    const inc = book.record({ ...base, errorMessage: 'x', resolved: false });
    book.update(inc.id, {
      resolved: true,
      category: 'environment',
      rootCause: 'ROOT-A',
      fixCommands: ['fix-a'],
      notes: 'note-a',
    });
    const after = book.update(inc.id, {
      resolved: false,
      category: 'needs_user',
      rootCause: 'ROOT-B',
      fixCommands: ['fix-b'],
      notes: 'FAIL-B',
    });
    expect(after?.resolved).toBe(true);
    expect(after?.category).toBe('environment');
    expect(after?.rootCause).toBe('ROOT-A');
    expect(after?.fix.commands).toEqual(['fix-a']);
    expect(after?.fix.notes).toContain('note-a');
    expect(after?.fix.notes).toContain('后续一次排错未能修复：ROOT-B；FAIL-B');
    // 同样的失败说明不重复追加；不同的最多保留 5 条
    book.update(inc.id, { resolved: false, rootCause: 'ROOT-B', notes: 'FAIL-B' });
    for (let i = 0; i < 8; i++) book.update(inc.id, { resolved: false, rootCause: `R${i}` });
    const notes = book.get(inc.id)?.fix.notes.split('\n') ?? [];
    expect(notes.filter((l) => l.startsWith('后续一次排错未能修复：'))).toHaveLength(5);
    expect(notes).toContain('note-a');
    expect(notes.at(-1)).toBe('后续一次排错未能修复：R7');
    // 多行说明压成一行，同样去重
    for (let i = 0; i < 3; i++) book.update(inc.id, { resolved: false, rootCause: 'L1\nL2' });
    const multi = book.get(inc.id)?.fix.notes.split('\n') ?? [];
    expect(multi.filter((l) => l === '后续一次排错未能修复：L1 L2')).toHaveLength(1);
    expect(multi).not.toContain('L2');
  });
});
