/**
 * 用户级服务安装（以当前用户运行）：
 * - Linux：systemd 用户服务 ~/.config/systemd/user/vps-pilot-daemon.service
 * - macOS：LaunchAgent ~/Library/LaunchAgents/<标签>.plist
 * - Windows：计划任务（XML 导入，登录触发）vps-pilot-daemon，经 daemon-launch.vbs 隐藏窗口启动
 * 生成内容与命令是纯函数；执行器可注入（测试不真的安装）。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, posix, resolve, win32 } from 'node:path';
import { dataDir as defaultDataDir } from '../app.js';
import { lockHeartbeatFresh, lockPath, pidAlive, readLockPid } from './lock.js';
import { daemonDir, readState } from './state.js';

export const SERVICE_NAME = 'vps-pilot-daemon';
export const LAUNCHD_LABEL = 'io.github.vps-pilot.daemon';
export const WINDOWS_TASK_NAME = 'vps-pilot-daemon';

export interface ServiceSpec {
  platform: NodeJS.Platform;
  home: string;
  /** macOS：用户 uid（launchctl gui/<uid>） */
  uid?: number;
  /** node 可执行文件绝对路径 */
  node: string;
  /** CLI 入口脚本绝对路径 */
  cli: string;
  /** 数据目录（绝对路径；服务一律用 --home 指向它） */
  dataDir: string;
  /** Windows：当前用户，`<域>\<用户>` */
  user?: string;
}

export interface CommandSpec {
  cmd: string;
  args: string[];
  /** 失败不算错（如卸载 / 重装前的 bootout） */
  allowFail?: boolean;
  /** 失败后等这么多毫秒再重试一次（launchctl bootstrap 刚 bootout 之后偶尔会失败） */
  retryAfterMs?: number;
  /**
   * 执行完本命令后，读此数据目录的锁文件，若持有进程仍存活就结束它。
   * Windows：`schtasks /End` 只结束 wscript，不会结束它拉起的 node。
   */
  killLockHolderOf?: string;
}

export interface ServicePlan {
  /** 先创建的目录 */
  mkdirs: string[];
  /** encoding：Windows 的 XML / VBS 用 UTF-16LE 带 BOM */
  files: Array<{ path: string; content: string; encoding?: 'utf8' | 'utf16le-bom' }>;
  removeFiles: string[];
  commands: CommandSpec[];
  notes: string[];
}

/** 服务实际执行的参数：daemon run --home <绝对路径的数据目录> */
export function runArgs(spec: ServiceSpec): string[] {
  const path = spec.platform === 'win32' ? win32 : posix;
  return ['daemon', 'run', '--home', path.resolve(spec.dataDir)];
}

// ---- systemd ----

/** systemd 命令行引用：双引号包裹，转义 \ 和 "，% 与 $ 需要写成 %% 和 $$。 */
export function systemdQuote(s: string): string {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`;
}

export function systemdUnit(spec: ServiceSpec): string {
  const exec = [spec.node, spec.cli, ...runArgs(spec)].map(systemdQuote).join(' ');
  return [
    '[Unit]',
    'Description=vps-pilot 入口巡检常驻服务',
    'After=network-online.target',
    '',
    '[Service]',
    `ExecStart=${exec}`,
    'Restart=on-failure',
    'RestartSec=30',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

export const systemdUnitPath = (home: string) =>
  join(home, '.config', 'systemd', 'user', `${SERVICE_NAME}.service`);

// ---- launchd ----

export function xmlEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function launchdPlist(spec: ServiceSpec): string {
  const args = [spec.node, spec.cli, ...runArgs(spec)]
    .map((a) => `    <string>${xmlEscape(a)}</string>`)
    .join('\n');
  const log = xmlEscape(join(daemonDir(spec.dataDir), 'daemon.log'));
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${LAUNCHD_LABEL}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    args,
    '  </array>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>SuccessfulExit</key>',
    '    <false/>',
    '  </dict>',
    '  <key>StandardOutPath</key>',
    `  <string>${log}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${log}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export const launchdPlistPath = (home: string) =>
  join(home, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);

// ---- Windows ----

/** Windows 命令行参数引用：双引号包裹，内部 `"` 转义为 `\"`，紧邻 `"` 前的 `\` 翻倍。 */
export function winQuote(arg: string): string {
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

/** 从双引号包裹的 Windows 命令行还原各个参数。 */
export function winUnquoteArgs(cmdLine: string): string[] {
  const args: string[] = [];
  let i = 0;
  while (i < cmdLine.length) {
    while (i < cmdLine.length && /\s/.test(cmdLine[i] as string)) i++;
    if (i >= cmdLine.length) break;
    if (cmdLine[i] !== '"') {
      const start = i;
      while (i < cmdLine.length && !/\s/.test(cmdLine[i] as string)) i++;
      args.push(cmdLine.slice(start, i));
      continue;
    }
    i++;
    let cur = '';
    while (i < cmdLine.length) {
      let slashes = 0;
      while (i < cmdLine.length && cmdLine[i] === '\\') {
        slashes++;
        i++;
      }
      if (i < cmdLine.length && cmdLine[i] === '"') {
        cur += '\\'.repeat(Math.floor(slashes / 2));
        i++;
        if (slashes % 2 === 0) break;
        cur += '"';
      } else {
        cur += '\\'.repeat(slashes);
        if (i < cmdLine.length) cur += cmdLine[i++];
      }
    }
    args.push(cur);
  }
  return args;
}

/** 命令行：每个部分都加双引号并按 Windows 规则转义。 */
export function windowsCommandLine(spec: ServiceSpec): string {
  return [spec.node, spec.cli, ...runArgs(spec)].map(winQuote).join(' ');
}

/**
 * 按数据目录本身的写法拼路径：真实 Windows 上是 `C:\\…`（win32）；在其他系统上生成 / 测试 Windows 方案时
 * 数据目录是 POSIX 路径，用 win32.join 会变成相对路径 `\\tmp\\…`，文件被写进当前目录。
 */
const joinLike = (dir: string, name: string) =>
  /^[A-Za-z]:[\\/]|\\/.test(dir) ? win32.join(dir, name) : posix.join(dir, name);
export const windowsVbsPath = (dataDir: string) => joinLike(dataDir, 'daemon-launch.vbs');
export const windowsTaskXmlPath = (dataDir: string) => joinLike(dataDir, 'daemon-task.xml');

/** VBS 字符串字面量：双引号双写。 */
export const vbsString = (s: string) => `"${s.replace(/"/g, '""')}"`;

/**
 * 隐藏窗口启动：wscript 以窗口样式 0 运行命令并等待。
 * 计划任务的 RestartOnFailure 看的是 wscript 的退出码，而 wscript 拿到的动作进程退出码并不可靠，
 * 所以在 VBS 里自己循环：退出码 0（正常退出或已有实例在运行）才结束，否则等 60 秒后重启。
 * `schtasks /End` 结束 wscript 即结束循环。
 */
export function windowsVbs(spec: ServiceSpec): string {
  const run = vbsString(windowsCommandLine(spec));
  return [
    'Set sh = CreateObject("WScript.Shell")',
    'Do',
    `  rc = sh.Run(${run}, 0, True)`,
    '  If rc = 0 Then Exit Do',
    '  WScript.Sleep 60000',
    'Loop',
    'WScript.Quit rc',
    '',
  ].join('\r\n');
}

/** WshShell.Run 会展开 %VAR%，且没有可靠的转义办法：路径含 % 时拒绝安装。 */
export function assertNoPercent(spec: ServiceSpec): void {
  const bad = [spec.node, spec.cli, spec.dataDir].find((p) => p.includes('%'));
  if (bad !== undefined) {
    throw new Error(
      `路径含有 % 字符，Windows 会把它当作环境变量展开，无法安全安装服务：${bad}\n请把 Node、vps-pilot 或数据目录（VPS_PILOT_HOME）移到不含 % 的路径后再安装。`,
    );
  }
}

export function windowsTaskXml(spec: ServiceSpec): string {
  const user = xmlEscape(spec.user ?? '');
  const vbs = windowsVbsPath(spec.dataDir);
  const args = `//B //Nologo ${winQuote(vbs)}`;
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo>',
    '    <Description>vps-pilot 入口巡检常驻服务（以当前用户运行）</Description>',
    '  </RegistrationInfo>',
    '  <Triggers>',
    '    <LogonTrigger>',
    '      <Enabled>true</Enabled>',
    `      <UserId>${user}</UserId>`,
    '    </LogonTrigger>',
    '  </Triggers>',
    '  <Principals>',
    '    <Principal id="Author">',
    `      <UserId>${user}</UserId>`,
    '      <LogonType>InteractiveToken</LogonType>',
    '      <RunLevel>LeastPrivilege</RunLevel>',
    '    </Principal>',
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
    '    <RestartOnFailure>',
    '      <Interval>PT1M</Interval>',
    '      <Count>999</Count>',
    '    </RestartOnFailure>',
    '    <Enabled>true</Enabled>',
    '  </Settings>',
    '  <Actions Context="Author">',
    '    <Exec>',
    '      <Command>wscript.exe</Command>',
    `      <Arguments>${xmlEscape(args)}</Arguments>`,
    '    </Exec>',
    '  </Actions>',
    '</Task>',
    '',
  ].join('\r\n');
}

/** UTF-16LE 带 BOM（schtasks /XML 与 wscript 都能正确读取非 ASCII 路径）。 */
export function utf16leBom(text: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
}

// ---- 计划 ----

export function planInstall(spec: ServiceSpec): ServicePlan {
  if (spec.platform === 'win32') assertNoPercent(spec);
  const mkdirs = [
    spec.platform === 'win32'
      ? joinLike(spec.dataDir, 'daemon')
      : posix.join(spec.dataDir, 'daemon'),
  ];
  switch (spec.platform) {
    case 'darwin': {
      const path = launchdPlistPath(spec.home);
      const domain = `gui/${spec.uid ?? 0}`;
      return {
        mkdirs,
        files: [{ path, content: launchdPlist(spec) }],
        removeFiles: [],
        commands: [
          { cmd: 'launchctl', args: ['bootout', `${domain}/${LAUNCHD_LABEL}`], allowFail: true },
          { cmd: 'launchctl', args: ['bootstrap', domain, path], retryAfterMs: 1000 },
        ],
        notes: [],
      };
    }
    case 'win32': {
      const xml = windowsTaskXmlPath(spec.dataDir);
      return {
        mkdirs,
        files: [
          {
            path: windowsVbsPath(spec.dataDir),
            content: windowsVbs(spec),
            encoding: 'utf16le-bom',
          },
          { path: xml, content: windowsTaskXml(spec), encoding: 'utf16le-bom' },
        ],
        removeFiles: [],
        commands: [
          {
            cmd: 'schtasks',
            args: ['/End', '/TN', WINDOWS_TASK_NAME],
            allowFail: true,
            killLockHolderOf: spec.dataDir,
          },
          { cmd: 'schtasks', args: ['/Create', '/XML', xml, '/TN', WINDOWS_TASK_NAME, '/F'] },
          { cmd: 'schtasks', args: ['/Run', '/TN', WINDOWS_TASK_NAME] },
        ],
        notes: ['计划任务在你登录 Windows 时启动（以当前用户运行），退出登录后停止。'],
      };
    }
    default:
      return {
        mkdirs,
        files: [{ path: systemdUnitPath(spec.home), content: systemdUnit(spec) }],
        removeFiles: [],
        commands: [
          { cmd: 'systemctl', args: ['--user', 'daemon-reload'] },
          { cmd: 'systemctl', args: ['--user', 'enable', '--now', `${SERVICE_NAME}.service`] },
          // 重装时 enable --now 不会重启已在运行的服务：显式 restart 让新定义生效
          { cmd: 'systemctl', args: ['--user', 'restart', `${SERVICE_NAME}.service`] },
        ],
        notes: [
          '默认只在你登录期间运行；想在未登录时也运行，需要自己执行（需要权限）：loginctl enable-linger $USER',
        ],
      };
  }
}

export function planUninstall(spec: ServiceSpec): ServicePlan {
  switch (spec.platform) {
    case 'darwin':
      return {
        mkdirs: [],
        files: [],
        removeFiles: [launchdPlistPath(spec.home)],
        commands: [
          {
            cmd: 'launchctl',
            args: ['bootout', `gui/${spec.uid ?? 0}/${LAUNCHD_LABEL}`],
            allowFail: true,
          },
        ],
        notes: [],
      };
    case 'win32':
      return {
        mkdirs: [],
        files: [],
        removeFiles: [windowsVbsPath(spec.dataDir), windowsTaskXmlPath(spec.dataDir)],
        commands: [
          {
            cmd: 'schtasks',
            args: ['/End', '/TN', WINDOWS_TASK_NAME],
            allowFail: true,
            killLockHolderOf: spec.dataDir,
          },
          // 任务已不存在时（如上次卸载到一半）也要继续删文件
          { cmd: 'schtasks', args: ['/Delete', '/TN', WINDOWS_TASK_NAME, '/F'], allowFail: true },
        ],
        notes: [],
      };
    default:
      return {
        mkdirs: [],
        files: [],
        removeFiles: [systemdUnitPath(spec.home)],
        commands: [
          {
            cmd: 'systemctl',
            args: ['--user', 'disable', '--now', `${SERVICE_NAME}.service`],
            allowFail: true,
          },
          { cmd: 'systemctl', args: ['--user', 'daemon-reload'], allowFail: true },
        ],
        notes: [],
      };
  }
}

/** 给用户确认用：将创建 / 删除的文件和将执行的命令。 */
export function describePlan(plan: ServicePlan): string[] {
  const quote = (s: string) => (/[\s"]/.test(s) ? `"${s}"` : s);
  return [
    ...plan.mkdirs.map((d) => `创建目录：${d}`),
    ...plan.files.map((f) => `写入文件：${f.path}`),
    ...plan.removeFiles.map((f) => `删除文件：${f}`),
    ...plan.commands.map((c) => `执行命令：${[c.cmd, ...c.args].map(quote).join(' ')}`),
  ];
}

// ---- 执行 ----

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** 输出不是合法 UTF-8（如中文 Windows 的 GBK），已省略，避免拼出乱码 */
  undecodable?: boolean;
}

/** 可注入的命令执行器：参数数组，不经 shell。 */
export type ExecFn = (cmd: string, args: string[]) => Promise<ExecResult>;

export function decodeUtf8(chunks: readonly Buffer[]): { text: string; ok: boolean } {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    return { text, ok: !text.includes('\uFFFD') };
  } catch {
    return { text: '', ok: false };
  }
}

export const defaultExec: ExecFn = (cmd, args) =>
  new Promise((done) => {
    try {
      const child = spawn(cmd, args, { windowsHide: true, timeout: 60_000 });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      child.stdout?.on('data', (d: Buffer) => out.push(d));
      child.stderr?.on('data', (d: Buffer) => err.push(d));
      child.once('error', (e) => done({ code: null, stdout: '', stderr: e.message }));
      child.once('close', (code) => {
        const o = decodeUtf8(out);
        const e = decodeUtf8(err);
        done({
          code,
          stdout: o.text,
          stderr: e.text,
          undecodable: !o.ok || !e.ok ? true : undefined,
        });
      });
    } catch (e) {
      done({ code: null, stdout: '', stderr: e instanceof Error ? e.message : String(e) });
    }
  });

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface RunPlanHooks {
  /**
   * 结束进程：用 process.kill(pid)（Windows 上即 TerminateProcess，不用外部命令，跨平台一致）。
   * 不带 /T：要结束的 node 正是锁文件里的进程，wscript 已被 /End 结束。
   */
  kill?: (pid: number) => void;
  isAlive?: (pid: number) => boolean;
}

export async function runPlan(
  plan: ServicePlan,
  exec: ExecFn = defaultExec,
  wait: (ms: number) => Promise<void> = sleep,
  hooks: RunPlanHooks = {},
): Promise<void> {
  const kill = hooks.kill ?? ((pid: number) => process.kill(pid));
  const alive = hooks.isAlive ?? pidAlive;
  for (const d of plan.mkdirs) mkdirSync(d, { recursive: true });
  for (const f of plan.files) {
    mkdirSync(dirname(f.path), { recursive: true });
    writeFileSync(f.path, f.encoding === 'utf16le-bom' ? utf16leBom(f.content) : f.content, {
      mode: 0o644,
    });
  }
  for (const c of plan.commands) {
    let r = await exec(c.cmd, c.args);
    if (r.code !== 0 && c.retryAfterMs) {
      await wait(c.retryAfterMs);
      r = await exec(c.cmd, c.args);
    }
    if (c.killLockHolderOf !== undefined) {
      const pid = readLockPid(c.killLockHolderOf);
      // 心跳过期说明锁已陈旧，pid 可能已被别的进程复用：不能结束
      if (
        pid !== undefined &&
        pid !== process.pid &&
        lockHeartbeatFresh(c.killLockHolderOf) &&
        alive(pid)
      ) {
        try {
          kill(pid);
        } catch {
          // 已退出或无权限：不影响后续步骤
        }
        // 确认进程已不存活后删除锁文件（仅当锁里仍是这个 pid）
        for (let i = 0; i < 10 && alive(pid); i++) await wait(100);
        if (!alive(pid) && readLockPid(c.killLockHolderOf) === pid) {
          rmSync(lockPath(c.killLockHolderOf), { force: true });
        }
      }
    }
    if (r.code !== 0 && !c.allowFail) {
      const rawMsg = r.stderr.trim() || r.stdout.trim();
      const garbled = Boolean(r.undecodable) || rawMsg.includes('\uFFFD');
      const detail = garbled
        ? '（命令输出不是 UTF-8，已省略；请在终端手动执行上面的命令查看详情）'
        : rawMsg
          ? `\n${rawMsg}`
          : '';
      throw new Error(
        `命令失败：${c.cmd} ${c.args.join(' ')}（退出码 ${r.code ?? '无法启动'}）${detail}`,
      );
    }
  }
  for (const f of plan.removeFiles) rmSync(f, { force: true });
}

/** 当前进程对应的服务参数（node + CLI 入口绝对路径）。 */
export function currentServiceSpec(cliEntry: string): ServiceSpec {
  let username = process.env.USERNAME ?? '';
  try {
    username = userInfo().username;
  } catch {
    // 沿用环境变量
  }
  const domain = process.env.USERDOMAIN;
  return {
    platform: process.platform,
    home: homedir(),
    uid: typeof process.getuid === 'function' ? process.getuid() : undefined,
    node: process.execPath,
    cli: resolve(cliEntry),
    dataDir: resolve(defaultDataDir()),
    user: domain ? `${domain}\\${username}` : username,
  };
}

// ---- 状态 ----

export interface ServiceStatus {
  installed: boolean;
  /** 服务管理器里的状态（拿不到时为 undefined） */
  managerState?: string;
  /** 常驻进程是否在跑（根据单实例锁里的 pid） */
  running: boolean;
  lastCheckAt?: string;
  /** 服务定义里引用的 node / CLI 路径中已不存在的（升级 Node 或移动安装目录后会出现） */
  missingPaths: string[];
}

export function statusCommands(spec: ServiceSpec): CommandSpec[] {
  switch (spec.platform) {
    case 'darwin':
      return [{ cmd: 'launchctl', args: ['print', `gui/${spec.uid ?? 0}/${LAUNCHD_LABEL}`] }];
    case 'win32':
      return [{ cmd: 'schtasks', args: ['/Query', '/TN', WINDOWS_TASK_NAME] }];
    default:
      return [
        { cmd: 'systemctl', args: ['--user', 'is-enabled', `${SERVICE_NAME}.service`] },
        { cmd: 'systemctl', args: ['--user', 'is-active', `${SERVICE_NAME}.service`] },
      ];
  }
}

const unescapeXml = (v: string) =>
  v
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

/** 服务定义文件里写的 node 与 CLI 路径（读不到定义返回 undefined）。 */
export function serviceDefinitionPaths(spec: ServiceSpec): string[] | undefined {
  try {
    if (spec.platform === 'darwin') {
      const text = readFileSync(launchdPlistPath(spec.home), 'utf8');
      const block = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1];
      return [...(block ?? '').matchAll(/<string>([\s\S]*?)<\/string>/g)]
        .slice(0, 2)
        .map((m) => unescapeXml(m[1] as string));
    }
    if (spec.platform === 'win32') {
      const buf = readFileSync(windowsVbsPath(spec.dataDir));
      const text = buf.subarray(0, 2).equals(Buffer.from([0xff, 0xfe]))
        ? buf.subarray(2).toString('utf16le')
        : buf.toString('utf8');
      const lit = /sh\.Run\("((?:[^"]|"")*)"/.exec(text)?.[1];
      if (lit === undefined) return undefined;
      return winUnquoteArgs(lit.replace(/""/g, '"')).slice(0, 2);
    }
    const text = readFileSync(systemdUnitPath(spec.home), 'utf8');
    const line = /^ExecStart=(.*)$/m.exec(text)?.[1] ?? '';
    return [...line.matchAll(/"((?:[^"\\]|\\.)*)"/g)]
      .slice(0, 2)
      .map((m) =>
        (m[1] as string).replace(/\\(.)/g, '$1').replace(/%%/g, '%').replace(/\$\$/g, '$'),
      );
  } catch {
    return undefined;
  }
}

export async function serviceStatus(
  spec: ServiceSpec,
  exec: ExecFn = defaultExec,
  isAlive: (pid: number) => boolean = pidAlive,
): Promise<ServiceStatus> {
  const cmds = statusCommands(spec);
  const first = await exec((cmds[0] as CommandSpec).cmd, (cmds[0] as CommandSpec).args);
  let managerState: string | undefined;
  if (spec.platform !== 'darwin' && spec.platform !== 'win32' && cmds[1]) {
    const second = await exec(cmds[1].cmd, cmds[1].args);
    managerState = second.stdout.trim() || undefined;
  }
  const pid = readLockPid(spec.dataDir);
  return {
    installed: first.code === 0,
    managerState,
    running: pid !== undefined && isAlive(pid) && lockHeartbeatFresh(spec.dataDir),
    lastCheckAt: readState(spec.dataDir).lastCheckAt,
    missingPaths: (serviceDefinitionPaths(spec) ?? []).filter((p) => !existsSync(p)),
  };
}
