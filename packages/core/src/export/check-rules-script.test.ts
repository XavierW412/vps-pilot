import { describe, expect, it } from 'vitest';
import { checkRuleUrls, collectRuleUrls } from '../../../../scripts/check-client-rules.mjs';
import { loadVersionsLock } from '../playbook/loader.js';

describe('check-client-rules 脚本', () => {
  it('collectRuleUrls 从 versions.lock.yaml 构造所有 .mrs 和 .srs URL', () => {
    const urls = collectRuleUrls(loadVersionsLock());
    expect(urls).toHaveLength(20);
    expect(urls.filter((u) => u.endsWith('.mrs'))).toHaveLength(10);
    expect(urls.filter((u) => u.endsWith('.srs'))).toHaveLength(10);
    expect(urls.some((u) => u.endsWith('/geo/geosite/cn.mrs'))).toBe(true);
    expect(urls.some((u) => u.endsWith('/geo/geosite/category-ads-all.srs'))).toBe(true);
  });

  it('checkRuleUrls：全部 200 通过；405 时回退 GET；404 记为失败', async () => {
    const okFetch = async (_url: string, init?: { method?: string }) =>
      ({ status: init?.method === 'HEAD' ? 405 : 200 }) as Response;
    const okRes = await checkRuleUrls(['https://example.com/a.mrs'], okFetch);
    expect(okRes).toEqual([{ url: 'https://example.com/a.mrs', ok: true, status: 200 }]);

    const failFetch = async () => ({ status: 404 }) as Response;
    const failRes = await checkRuleUrls(['https://example.com/missing.srs'], failFetch);
    expect(failRes[0]).toMatchObject({
      url: 'https://example.com/missing.srs',
      ok: false,
      status: 404,
    });
  });
});
