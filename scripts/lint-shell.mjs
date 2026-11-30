// 用 shellcheck 检查 playbooks 下所有 shell 脚本。
// 优先使用 PATH 里的 shellcheck；没有时尝试 `uvx --from shellcheck-py shellcheck`。
import { spawnSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

function collect(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) collect(p, out);
    else if (name.endsWith('.sh')) out.push(p);
  }
  return out;
}

const files = collect('playbooks');
const candidates = [
  ['shellcheck', []],
  ['uvx', ['--from', 'shellcheck-py', 'shellcheck']],
];
for (const [cmd, prefix] of candidates) {
  const probe = spawnSync(cmd, [...prefix, '--version'], { stdio: 'ignore' });
  if (probe.status !== 0) continue;
  const r = spawnSync(cmd, [...prefix, '--severity=style', ...files], { stdio: 'inherit' });
  process.exit(r.status ?? 1);
}
console.error('找不到 shellcheck：请安装 shellcheck，或安装 uv 后重试');
process.exit(1);
