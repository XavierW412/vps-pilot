import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IncidentBook, TelemetryStore } from '@vps-pilot/core';
import { describe, expect, it } from 'vitest';
import { bundleFor, exportIncidents, telemetryStatusText } from './incidents.js';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'vp-cli-inc-'));
  const incidents = new IncidentBook(join(dir, 'incidents'));
  incidents.record({
    scheme: { id: 'single-3xui', version: '0.1.0' },
    step: { key: 'common/init/apt-prepare', originVersion: '1.0.0' },
    env: {},
    errorCode: 'E_PKG_UPDATE',
    errorMessage: 'apt failed',
    symptom: 'x',
    resolved: false,
  });
  return { dir, incidents };
}

describe('exportIncidents', () => {
  it('默认写到 cwd 下 vps-pilot-incidents-<日期>.json，权限 0600', () => {
    const env = setup();
    const cwd = mkdtempSync(join(tmpdir(), 'vp-cli-cwd-'));
    const r = exportIncidents(env, {}, cwd);
    expect(r.path).toBe(join(cwd, `vps-pilot-incidents-${r.bundle.exportedAt.slice(0, 10)}.json`));
    const parsed = JSON.parse(readFileSync(r.path, 'utf8'));
    expect(parsed.incidents).toHaveLength(1);
    expect(r.preview).toContain('错题 1 条');
    if (process.platform !== 'win32') {
      expect(statSync(r.path).mode & 0o777).toBe(0o600);
    }
  });

  it('--out 指定文件；--unresolved 过滤', () => {
    const env = setup();
    const cwd = mkdtempSync(join(tmpdir(), 'vp-cli-cwd-'));
    const out = join(cwd, 'my.json');
    expect(exportIncidents(env, { out, unresolved: true }, cwd).path).toBe(out);
    expect(JSON.parse(readFileSync(out, 'utf8')).incidents).toHaveLength(1);
    const resolvedOnly = bundleFor({ ...env, incidents: new IncidentBook(join(cwd, 'none')) }, {});
    expect(resolvedOnly.incidents).toHaveLength(0);
  });
});

describe('preview（bundleFor）', () => {
  it('不写导出文件，但数据目录里有 install-id', () => {
    const env = setup();
    const b = bundleFor(env, {});
    expect(b.incidents).toHaveLength(1);
    expect(readFileSync(join(env.dir, 'install-id'), 'utf8').trim()).toBe(b.installId);
  });
});

describe('telemetry', () => {
  it('默认关闭，开关后状态文本变化', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-cli-tel-'));
    const store = new TelemetryStore(dir);
    expect(telemetryStatusText(store.get())).toContain('已关闭');
    const on = telemetryStatusText(store.set({ enabled: true }));
    expect(on).toContain('已开启');
    expect(on).toContain('尚未上线');
    expect(telemetryStatusText(store.set({ enabled: false }))).toContain('已关闭');
  });
});
