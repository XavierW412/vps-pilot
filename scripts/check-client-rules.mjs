// 检查 playbooks/versions.lock.yaml 中固定的客户端规则集 URL 是否全部返回 HTTP 200。
// 用法：node scripts/check-client-rules.mjs（在单独的 CI 工作流中定期运行，不放进 pnpm check）。
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parse } from 'yaml';

export const CLIENT_RULE_PATHS = [
  'geo/geosite/private.mrs',
  'geo/geoip/private.mrs',
  'geo/geosite/cn.mrs',
  'geo/geoip/cn.mrs',
  'geo/geosite/geolocation-!cn.mrs',
  'geo/geosite/category-ai-!cn.mrs',
  'geo/geosite/category-entertainment.mrs',
  'geo/geosite/telegram.mrs',
  'geo/geoip/telegram.mrs',
  'geo/geosite/category-ads-all.mrs',
];

export function collectRuleUrls(lock) {
  const c = lock?.components?.['client-rules'];
  if (!c?.repo || !c?.commit || !c?.singCommit || !c?.urlTemplate) {
    throw new Error(
      'versions.lock.yaml 缺少 components.client-rules（repo/commit/singCommit/urlTemplate）',
    );
  }
  const fill = (commit, path) =>
    c.urlTemplate
      .replaceAll('{repo}', c.repo)
      .replaceAll('{commit}', commit)
      .replaceAll('{path}', path);

  const mihomoUrls = CLIENT_RULE_PATHS.map((p) => fill(c.commit, p));
  const singUrls = CLIENT_RULE_PATHS.map((p) => fill(c.singCommit, p.replace(/\.mrs$/, '.srs')));
  return [...mihomoUrls, ...singUrls];
}

export async function checkUrl(url, fetchImpl = fetch) {
  let lastStatus = 0;
  let lastError = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      let res = await fetchImpl(url, { method: 'HEAD' });
      if (res.status === 405) {
        res = await fetchImpl(url, { method: 'GET' });
      }
      if (res.status === 200) return { url, ok: true, status: 200 };
      lastStatus = res.status;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  return { url, ok: false, status: lastStatus, error: lastError || undefined };
}

export async function checkRuleUrls(urls, fetchImpl = fetch) {
  const results = [];
  for (const url of urls) {
    results.push(await checkUrl(url, fetchImpl));
  }
  return results;
}

const isMain =
  typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const lock = parse(
    readFileSync(new URL('../playbooks/versions.lock.yaml', import.meta.url), 'utf8'),
  );
  const urls = collectRuleUrls(lock);
  const results = await checkRuleUrls(urls);
  const failed = results.filter((r) => !r.ok);
  for (const r of results) {
    console.log(
      `${r.ok ? 'OK' : 'FAIL'} ${r.status || 'ERR'} ${r.url}${r.error ? ` (${r.error})` : ''}`,
    );
  }
  console.log(`\n检查完成：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length > 0) process.exit(1);
}
