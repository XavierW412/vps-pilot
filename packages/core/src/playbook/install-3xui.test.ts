import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { playbooksDir } from '../app.js';
import { loadScheme } from './loader.js';

// N1-4：3x-ui 版本锁补面板包 + Xray sha256，本地下载校验并安装（不依赖外网，macOS/Linux 通用）。
const hasBash =
  process.platform !== 'win32' &&
  spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0;

const root = mkdtempSync(join(tmpdir(), 'vp-xui-'));
let caseNo = 0;

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function buildTarball(
  dir: string,
  arch: 'amd64' | 'arm64',
  opts: { includeXray?: boolean } = {},
): { tgzPath: string; sha256: string } {
  const pkgRoot = join(dir, `pkg-${arch}`);
  const xuiRoot = join(pkgRoot, 'x-ui');
  mkdirSync(join(xuiRoot, 'bin'), { recursive: true });
  writeFileSync(
    join(xuiRoot, 'x-ui'),
    `#!/bin/sh
echo "x-ui $*" >>"$CASE_DIR/xui.log"
case "$1" in
  -v) echo "v3.12.0" ;;
  setting)
    echo "Port set successfully: $7"
    echo "Username and password updated successfully"
    echo "Base URI path set successfully"
    ;;
esac
exit 0
`,
  );
  chmodSync(join(xuiRoot, 'x-ui'), 0o755);
  writeFileSync(join(xuiRoot, 'x-ui.sh'), '#!/bin/sh\necho x-ui-cli\n');
  writeFileSync(
    join(xuiRoot, 'x-ui.service.debian'),
    '[Unit]\nDescription=x-ui Service\n[Service]\nExecStart=/usr/local/x-ui/x-ui\n',
  );
  if (opts.includeXray !== false) {
    writeFileSync(join(xuiRoot, 'bin', `xray-linux-${arch}`), 'fake-xray-binary');
  }
  const tgzPath = join(dir, `x-ui-linux-${arch}.tar.gz`);
  const tarRes = spawnSync('tar', ['-czf', tgzPath, '-C', pkgRoot, 'x-ui'], { encoding: 'utf8' });
  if (tarRes.status !== 0) {
    throw new Error(`tar 打包失败: ${tarRes.stderr}`);
  }
  return { tgzPath, sha256: sha256File(tgzPath) };
}

function makeCase(
  opts: {
    arch?: string;
    amd64Tar?: { tgzPath: string; sha256: string };
    arm64Tar?: { tgzPath: string; sha256: string };
    amd64ShaOverride?: string;
    preSetup?: string;
    body?: string;
  } = {},
) {
  const dir = join(root, `case-${caseNo++}`);
  const binDir = join(dir, 'bin');
  const tmpWork = join(dir, 'tmp');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(tmpWork, { recursive: true });

  const amd64Tar = opts.amd64Tar ?? buildTarball(dir, 'amd64');
  const arm64Tar = opts.arm64Tar ?? buildTarball(dir, 'arm64');

  // 跨平台 sha256sum stub（macOS 默认只有 shasum，没有 sha256sum）
  writeFileSync(
    join(binDir, 'sha256sum'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const crypto = require('node:crypto');
const line = fs.readFileSync(0, 'utf8').trim();
const m = line.match(/^([0-9a-fA-F]{64})\\s+(.+)$/);
if (!m) process.exit(2);
const actual = crypto.createHash('sha256').update(fs.readFileSync(m[2])).digest('hex');
process.exit(actual === m[1].toLowerCase() ? 0 : 1);
`,
  );
  chmodSync(join(binDir, 'sha256sum'), 0o755);

  writeFileSync(
    join(binDir, 'curl'),
    `#!/bin/sh
out=""
url=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
echo "curl $url" >>"$CASE_DIR/curl.log"
case "$url" in
  *amd64.tar.gz) cp "$CASE_AMD64_TGZ" "$out" ;;
  *arm64.tar.gz) cp "$CASE_ARM64_TGZ" "$out" ;;
  *) exit 22 ;;
esac
exit 0
`,
  );
  chmodSync(join(binDir, 'curl'), 0o755);

  writeFileSync(
    join(binDir, 'systemctl'),
    `#!/bin/sh
echo "systemctl $*" >>"$CASE_DIR/systemctl.log"
case "$1" in
  restart) : >"$CASE_DIR/xui.active" ;;
  stop) rm -f "$CASE_DIR/xui.active" ;;
  is-active) [ -f "$CASE_DIR/xui.active" ] && exit 0 || exit 3 ;;
esac
exit 0
`,
  );
  chmodSync(join(binDir, 'systemctl'), 0o755);

  writeFileSync(join(binDir, 'ss'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(binDir, 'ss'), 0o755);

  const pb = playbooksDir();
  const script = [
    'set -eEu -o pipefail',
    `source '${join(pb, 'lib', 'common.sh')}'`,
    `source '${join(pb, 'lib', 'os', 'apt.sh')}'`,
    `source '${join(pb, 'schemes', 'single-3xui', 'steps', 'install-3xui.sh')}'`,
    'pkg_install() { :; }',
    opts.preSetup ?? '',
    opts.body ?? 'step_apply && step_verify',
  ].join('\n');

  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: {
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      TMPDIR: tmpWork,
      CASE_DIR: dir,
      CASE_AMD64_TGZ: amd64Tar.tgzPath,
      CASE_ARM64_TGZ: arm64Tar.tgzPath,
      VP_STATE_DIR: join(dir, 'state'),
      XUI_DIR: join(dir, 'usr-local-x-ui'),
      XUI_CLI: join(dir, 'usr-bin-x-ui'),
      XUI_SERVICE: join(dir, 'systemd', 'x-ui.service'),
      XUI_LOG_DIR: join(dir, 'var-log-x-ui'),
      XUI_ETC_DIR: join(dir, 'etc-x-ui'),
      FACT_ARCH: opts.arch ?? 'amd64',
      WITH_VERSION: 'v3.12.0',
      WITH_TARBALL_AMD64_URL: 'https://example.invalid/x-ui-linux-amd64.tar.gz',
      WITH_TARBALL_AMD64_SHA256: opts.amd64ShaOverride ?? amd64Tar.sha256,
      WITH_TARBALL_ARM64_URL: 'https://example.invalid/x-ui-linux-arm64.tar.gz',
      WITH_TARBALL_ARM64_SHA256: arm64Tar.sha256,
      SECRET_PANEL_USERNAME: 'u_test_user',
      SECRET_PANEL_PASSWORD: 'p_secret_password_123',
      SECRET_PANEL_PORT: '45678',
      SECRET_PANEL_BASE_PATH: 'abc123base',
    },
  });

  const log = (name: string) => {
    try {
      return readFileSync(join(dir, name), 'utf8').split('\n').filter(Boolean);
    } catch {
      return [];
    }
  };
  return { status: r.status, out: r.stdout, err: r.stderr, dir, log };
}

describe('versions.lock.yaml 与 single-3xui：3x-ui 压缩包锁', () => {
  it('versions.lock.yaml 为 amd64 / arm64 锁定了 https 地址与 64 位 hex sha256', () => {
    const scheme = loadScheme('single-3xui');
    const lock = scheme.lock.components['3x-ui'];
    expect(lock?.version).toBe('v3.12.0');
    expect(lock?.tarballAmd64Url).toMatch(/^https:\/\/.*amd64\.tar\.gz$/);
    expect(lock?.tarballAmd64Sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(lock?.tarballArm64Url).toMatch(/^https:\/\/.*arm64\.tar\.gz$/);
    expect(lock?.tarballArm64Sha256).toMatch(/^[0-9a-f]{64}$/);

    const install = scheme.steps.find((s) => s.key === 'single-3xui/install-3xui');
    expect(install?.withRaw.tarballAmd64Sha256).toBe('${lock.components.3x-ui.tarballAmd64Sha256}');
    expect(install?.withRaw.tarballArm64Sha256).toBe('${lock.components.3x-ui.tarballArm64Sha256}');
  });
});

describe.skipIf(!hasBash)('single-3xui/install-3xui：sha256 校验与本地安装', () => {
  it('amd64 正常安装：校验 sha256、安装二进制/CLI/service、配置凭据、verify 通过且不打印密码', () => {
    const r = makeCase({ arch: 'amd64' });
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    expect(r.log('curl.log')).toEqual(['curl https://example.invalid/x-ui-linux-amd64.tar.gz']);
    expect(existsSync(join(r.dir, 'usr-local-x-ui', 'x-ui'))).toBe(true);
    expect(existsSync(join(r.dir, 'usr-local-x-ui', 'bin', 'xray-linux-amd64'))).toBe(true);
    expect(existsSync(join(r.dir, 'usr-bin-x-ui'))).toBe(true);
    expect(existsSync(join(r.dir, 'systemd', 'x-ui.service'))).toBe(true);
    expect(r.out).toContain('::fact::xui_version=3.12.0');
    expect(r.out).not.toContain('p_secret_password_123');
    expect(r.err).not.toContain('p_secret_password_123');
  });

  it('arm64 正常安装：下载 arm64 压缩包并安装 xray-linux-arm64', () => {
    const r = makeCase({ arch: 'arm64' });
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    expect(r.log('curl.log')).toEqual(['curl https://example.invalid/x-ui-linux-arm64.tar.gz']);
    expect(existsSync(join(r.dir, 'usr-local-x-ui', 'bin', 'xray-linux-arm64'))).toBe(true);
    expect(r.out).toContain('::fact::xui_version=3.12.0');
  });

  it('sha256 校验失败：报 E_CHECKSUM，不安装文件、不启动服务', () => {
    const r = makeCase({
      arch: 'amd64',
      amd64ShaOverride: '0'.repeat(64),
    });
    expect(r.status).toBe(1);
    expect(r.out).toContain('::error::E_CHECKSUM::');
    expect(existsSync(join(r.dir, 'usr-local-x-ui', 'x-ui'))).toBe(false);
    expect(r.log('systemctl.log')).toEqual([]);
  });

  it('不支持的架构：报 E_ARCH_UNSUPPORTED', () => {
    const r = makeCase({ arch: 's390x' });
    expect(r.status).toBe(1);
    expect(r.out).toContain('::error::E_ARCH_UNSUPPORTED::');
  });

  it('压缩包缺少 xray 内核：报 E_XUI_INSTALL', () => {
    const dir = join(root, 'missing-xray');
    mkdirSync(dir, { recursive: true });
    const badTar = buildTarball(dir, 'amd64', { includeXray: false });
    const r = makeCase({ arch: 'amd64', amd64Tar: badTar });
    expect(r.status).toBe(1);
    expect(r.out).toContain('::error::E_XUI_INSTALL::');
    expect(existsSync(join(r.dir, 'usr-local-x-ui', 'x-ui'))).toBe(false);
  });

  it('已有外来 3x-ui（无安装标记）：仍报 E_XUI_FOREIGN', () => {
    const r = makeCase({
      preSetup:
        'mkdir -p "$XUI_DIR"; printf "#!/bin/sh\\nexit 0\\n" >"$XUI_BIN"; chmod +x "$XUI_BIN"',
    });
    expect(r.status).toBe(1);
    expect(r.out).toContain('::error::E_XUI_FOREIGN::');
    expect(r.log('curl.log')).toEqual([]);
  });
});
