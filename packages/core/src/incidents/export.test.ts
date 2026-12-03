import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import { type Incident, IncidentBook } from './book.js';
import {
  buildIncidentBundle,
  collectHostLiterals,
  collectPlaybookVersions,
  loadOrCreateInstallId,
  previewBundle,
  rescrub,
  writeBundleFile,
} from './export.js';
import { TelemetryStore } from './telemetry.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'vp-export-'));

const base = {
  scheme: { id: 'single-3xui', version: '0.1.0' },
  step: { key: 'common/init/apt-prepare', originVersion: '1.0.0' },
  env: { osId: 'ubuntu', osVersion: '24.04' },
  errorCode: 'E_PKG_UPDATE',
  errorMessage: 'apt failed',
  symptom: 'log',
};

function setup() {
  const dir = tmp();
  const book = new IncidentBook(join(dir, 'incidents'));
  return { dir, book };
}

/** 直接写一个错题文件（绕过 record 的脱敏，模拟有漏网的旧数据）。 */
function writeRaw(dir: string, over: Partial<Incident>): void {
  const i: Incident = {
    schemaVersion: 1,
    id: over.id ?? 'raw-1',
    status: 'new',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    scheme: { id: 's', version: '1' },
    step: { key: 'a/b', originVersion: '1' },
    env: {},
    errorCode: 'E_X',
    category: 'unknown',
    signature: 'E_X|x',
    symptom: '',
    resolved: false,
    rootCause: '',
    fix: { commands: [], notes: '' },
    occurrences: 1,
    absorbedIn: null,
    ...over,
  };
  mkdirSync(join(dir, 'incidents'), { recursive: true });
  writeFileSync(join(dir, 'incidents', `${i.id}.yaml`), stringify(i));
}

describe('installId', () => {
  it('首次生成后保持稳定，且不含个人信息（随机 UUID）', () => {
    const dir = tmp();
    const a = loadOrCreateInstallId(dir);
    expect(a).toMatch(/^[0-9a-f-]{36}$/);
    expect(loadOrCreateInstallId(dir)).toBe(a);
    expect(loadOrCreateInstallId(tmp())).not.toBe(a);
  });
});

describe('buildIncidentBundle', () => {
  it('基本字段与过滤', () => {
    const { dir, book } = setup();
    const a = book.record({ ...base, resolved: true, rootCause: 'r', fixCommands: ['x'] });
    const b = book.record({
      ...base,
      step: { key: 'other/step', originVersion: '1.0.0' },
      resolved: false,
    });
    const common = { dir, playbooks: { 'single-3xui': '0.1.0' }, appVersion: '9.9.9' };
    const all = buildIncidentBundle(book, common);
    expect(all.kind).toBe('vps-pilot-incidents');
    expect(all.schemaVersion).toBe(1);
    expect(all.app.version).toBe('9.9.9');
    expect(all.playbooks).toEqual({ 'single-3xui': '0.1.0' });
    expect(all.incidents).toHaveLength(2);
    expect(all.installId).toBe(loadOrCreateInstallId(dir));

    const unresolved = buildIncidentBundle(book, { ...common, onlyUnresolved: true });
    expect(unresolved.incidents.map((i) => i.id)).toEqual([b.id]);

    const byId = buildIncidentBundle(book, { ...common, ids: [a.id] });
    expect(byId.incidents.map((i) => i.id)).toEqual([a.id]);

    expect(buildIncidentBundle(book, { ...common, since: '2999-01-01' }).incidents).toHaveLength(0);
    expect(buildIncidentBundle(book, { ...common, since: '2000-01-01' }).incidents).toHaveLength(2);
    expect(() => buildIncidentBundle(book, { ...common, since: 'not-a-date' })).toThrow();
  });

  it('二次脱敏：IP / UUID / 邮箱 / 长随机串，并统计处数', () => {
    const { dir, book } = setup();
    writeRaw(dir, {
      symptom:
        'connect 203.0.113.9 failed, id 123e4567-e89b-12d3-a456-426614174000, mail me@example.com',
      rootCause: 'token abcdef0123456789abcdef0123456789 leaked',
      fix: { commands: ['curl http://198.51.100.7/x'], notes: '联系 admin@example.org' },
    });
    const bundle = buildIncidentBundle(book, { dir, playbooks: {} });
    const text = JSON.stringify(bundle);
    for (const leak of [
      '203.0.113.9',
      '123e4567',
      'me@example.com',
      'abcdef0123456789abcdef0123456789',
      '198.51.100.7',
      'admin@example.org',
    ]) {
      expect(text).not.toContain(leak);
    }
    expect(bundle.extraRedactions).toBe(6);
    expect(previewBundle(bundle)).toContain('导出前又发现并替换了 6 处疑似敏感信息');
  });

  it('已脱敏的数据不会再被计数；占位符保持不变', () => {
    const r = rescrub('ip <ip> id <uuid> key {{secret:apiToken}} path /usr/lib/systemd/system/x');
    expect(r.count).toBe(0);
    expect(r.text).toContain('{{secret:apiToken}}');
    expect(r.text).toContain('<ip>');
    // 没有数字的长单词、长路径不会被当成 Token
    expect(rescrub('systemd-networkd-wait-online-service-name').count).toBe(0);
  });

  it('含冒号的多出口密钥占位符（含长带数字出口名）：rescrub 保持不变且不产生 extraRedactions', () => {
    const line =
      'pw={{secret:landing:rack.panelPassword}} key={{secret:landing:landing1.cdnKey}} ' +
      'long={{secret:landing:landing12345678901234567890.cdnKey}}';
    const r = rescrub(line);
    expect(r).toEqual({ text: line, count: 0 });

    const { dir, book } = setup();
    writeRaw(dir, { symptom: line, rootCause: '{{secret:landing:landing1.cdnKey}}' });
    const bundle = buildIncidentBundle(book, { dir, playbooks: {} });
    expect(bundle.extraRedactions).toBe(0);
    expect(bundle.incidents[0]?.symptom).toBe(line);
    expect(bundle.incidents[0]?.rootCause).toBe('{{secret:landing:landing1.cdnKey}}');
  });

  it('不含日志全文、主机信息和密钥库内容', () => {
    const { dir, book } = setup();
    book.record({ ...base, resolved: false });
    const bundle = buildIncidentBundle(book, { dir, playbooks: {} });
    expect(Object.keys(bundle).sort()).toEqual(
      [
        'app',
        'exportedAt',
        'extraRedactions',
        'incidents',
        'installId',
        'kind',
        'playbooks',
        'schemaVersion',
      ].sort(),
    );
    const keys = Object.keys(bundle.incidents[0] as object);
    for (const forbidden of ['log', 'host', 'hostname', 'address', 'plan', 'planName']) {
      expect(keys).not.toContain(forbidden);
    }
  });
});

describe('previewBundle', () => {
  it('包含条数、方案、错误码分布和每条的 step / errorCode / signature', () => {
    const { dir, book } = setup();
    book.record({ ...base, resolved: true });
    book.record({ ...base, step: { key: 'x/y', originVersion: '1' }, resolved: false });
    const bundle = buildIncidentBundle(book, { dir, playbooks: {} });
    const out = previewBundle(bundle);
    expect(out).toContain('错题 2 条');
    expect(out).toContain('single-3xui@0.1.0×2');
    expect(out).toContain('E_PKG_UPDATE×2');
    expect(out).toContain('common/init/apt-prepare');
    expect(out).toContain('E_PKG_UPDATE|apt failed');
    expect(out).not.toContain('又发现并替换');
  });

  it('没有错题时只有一行摘要', () => {
    const { dir, book } = setup();
    const out = previewBundle(buildIncidentBundle(book, { dir, playbooks: {} }));
    expect(out).toContain('错题 0 条');
  });
});

describe('writeBundleFile', () => {
  it('写出可解析的 JSON', () => {
    const { dir, book } = setup();
    const bundle = buildIncidentBundle(book, { dir, playbooks: {} });
    const file = join(dir, 'out.json');
    writeBundleFile(file, bundle);
    expect(JSON.parse(readFileSync(file, 'utf8')).installId).toBe(bundle.installId);
  });
});

describe('collectPlaybookVersions', () => {
  it('包含真实方案和模块版本', () => {
    const v = collectPlaybookVersions();
    expect(v['single-3xui']).toMatch(/^\d+\.\d+\.\d+/);
    expect(Object.keys(v).some((k) => k.startsWith('common/'))).toBe(true);
  });
});

describe('TelemetryStore', () => {
  it('默认关闭，可开关并保留其他字段', () => {
    const dir = tmp();
    const store = new TelemetryStore(dir);
    expect(store.get()).toEqual({ enabled: false });
    store.set({ enabled: true, endpoint: 'https://example.invalid/x' });
    expect(new TelemetryStore(dir).get()).toEqual({
      enabled: true,
      endpoint: 'https://example.invalid/x',
    });
    store.set({ enabled: false });
    expect(store.get().enabled).toBe(false);
    expect(store.get().endpoint).toBe('https://example.invalid/x');
  });
});

describe('rescrub 误伤与精确替换', () => {
  it('systemd 单元、版本写法、构建目标等不被当成邮箱 / Token', () => {
    for (const t of [
      'wg-quick@wg0.service failed',
      'systemctl status getty@tty1.service',
      'pnpm@9.12.3 installed',
      'xray-linux-amd64',
      'x86_64-linux-gnu',
      'path=/usr/lib/x86_64-linux-gnu/libssl3.so',
    ]) {
      expect(rescrub(t)).toEqual({ text: t, count: 0 });
    }
  });

  it('key=VALUE 只替换值', () => {
    const r = rescrub('token=ghp_abcDEF0123456789abcDEF0123456789abcd end');
    expect(r.text).toBe('token=<token> end');
    expect(r.count).toBe(1);
  });

  it('真正的邮箱仍被替换', () => {
    expect(rescrub('contact a.b@mail.example.co ok').text).toBe('contact <email> ok');
  });

  it('按字面替换主机信息，长的先替换，并处理 unable to resolve host', () => {
    const lits = collectHostLiterals({
      hosts: [{ id: 'tokyo-1', address: 'vps.example.net', username: 'deploy', provider: 'Acme' }],
      plans: [{ name: 'my-plan', cdn: { domain: 'example.com', subdomain: 'cdn' } }],
      states: [
        {
          planName: 'my-plan',
          inputs: {
            realityTarget: 'www.microsoft.com',
            panelDomain: 'panel.mysite.org',
            port: '443',
          },
        },
      ],
    });
    const r = rescrub(
      'ssh deploy@vps.example.net plan my-plan host tokyo-1 cdn.example.com example.com ' +
        'panel.mysite.org www.microsoft.com sudo: unable to resolve host myvm-01: Name or service not known',
      lits,
    );
    expect(r.text).toBe(
      'ssh <user>@<host> plan <plan> host <host> <domain> <domain> ' +
        '<domain> www.microsoft.com sudo: unable to resolve host <host>: Name or service not known',
    );
    expect(r.count).toBe(8);
  });

  it('字面量按整词匹配：常见用户名、短 id / 计划名、厂商不收集，普通单词和域名不被误伤', () => {
    const lits = collectHostLiterals({
      hosts: [
        { id: 'vps', address: '203.0.113.9', username: 'ubuntu', provider: 'vultr' },
        { id: 'node', address: '203.0.113.10', username: 'admin', provider: 'vultr' },
      ],
      plans: [{ name: 'main' }],
    });
    expect(lits.map((l) => l.value).sort()).toEqual(['203.0.113.10', '203.0.113.9']);
    const text =
      'apt http://archive.ubuntu.com/ubuntu grep domain nodejs /etc/x-ui/main.conf ' +
      'administrator /home/ubuntu/.ssh vultr';
    expect(rescrub(text, lits)).toEqual({ text, count: 0 });
  });

  it('字面量按整词、不区分大小写匹配；左侧可以是点', () => {
    const lits = [
      { value: 'tokyo-box', placeholder: '<host>' },
      { value: 'example.com', placeholder: '<domain>' },
    ];
    expect(
      rescrub('TOKYO-BOX tokyo-boxes my-tokyo-box a.example.com example.community', lits),
    ).toEqual({
      text: '<host> tokyo-boxes my-tokyo-box a.<domain> example.community',
      count: 2,
    });
  });

  it('替换出的占位符不会被更短的字面量再次匹配', () => {
    const lits = [
      { value: 'host', placeholder: '<host>' },
      { value: 'myhost.example.org', placeholder: '<domain>' },
    ];
    expect(rescrub('myhost.example.org host', lits).text).toBe('<domain> <host>');
  });

  it('含 / 的 base64 整段替换；路径不动', () => {
    expect(rescrub('k=Zm9vYmFyYmF6cXV4/cXV1eHh5eXp6MTIzNDU2Nzg5MA== end').text).toBe(
      'k=<token> end',
    );
    const path = '/usr/lib/Python3Module/SomethingLong2024/x usr/lib/Python3Module/AbcDef2024';
    expect(rescrub(path).text).toBe(path);
  });

  it('bundle：env 字段不做字面量替换', () => {
    const { dir, book } = setup();
    writeRaw(dir, { env: { osId: 'ubuntu', osVersion: '24.04', provider: 'vultr-tokyo' } });
    const literals = collectHostLiterals({
      hosts: [{ id: 'vultr-tokyo', address: '203.0.113.9', username: 'ubuntu', provider: 'vultr' }],
      plans: [],
    });
    const bundle = buildIncidentBundle(book, { dir, playbooks: {}, extraLiterals: literals });
    expect(bundle.incidents[0]?.env).toEqual({
      osId: 'ubuntu',
      osVersion: '24.04',
      provider: 'vultr-tokyo',
    });
    expect(bundle.extraRedactions).toBe(0);
  });

  it('bundle：symptom 里的主机地址 / 域名 / 主机名被替换并计入 extraRedactions', () => {
    const { dir, book } = setup();
    writeRaw(dir, {
      symptom: 'curl https://vps.example.net:2053 -> cdn.example.com; unable to resolve host box-7',
    });
    const literals = collectHostLiterals({
      hosts: [{ id: 'h1', address: 'vps.example.net', username: 'root' }],
      plans: [{ name: 'p', cdn: { domain: 'example.com', subdomain: 'cdn' } }],
    });
    const bundle = buildIncidentBundle(book, { dir, playbooks: {}, extraLiterals: literals });
    const sym = bundle.incidents[0]?.symptom ?? '';
    expect(sym).not.toContain('example');
    expect(sym).not.toContain('box-7');
    expect(sym).toContain('<host>');
    expect(sym).toContain('<domain>');
    expect(bundle.extraRedactions).toBe(3);
    expect(previewBundle(bundle)).toContain('已尽量去除主机名、地址、计划名和密钥');
  });
});
