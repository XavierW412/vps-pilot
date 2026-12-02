import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { acquireLock, LOCK_STALE_MS, lockPath } from './lock.js';
import {
  decodeUtf8,
  describePlan,
  type ExecFn,
  launchdPlist,
  planInstall,
  planUninstall,
  runPlan,
  type ServiceSpec,
  serviceDefinitionPaths,
  serviceStatus,
  systemdQuote,
  systemdUnit,
  vbsString,
  windowsCommandLine,
  windowsTaskXml,
  windowsVbs,
  windowsVbsPath,
  winQuote,
  winUnquoteArgs,
} from './service.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'vp-service-'));
const ok: ExecFn = async () => ({ code: 0, stdout: '', stderr: '' });

const spec = (over: Partial<ServiceSpec> = {}): ServiceSpec => ({
  platform: 'linux',
  home: '/home/u',
  uid: 501,
  node: '/usr/bin/node',
  cli: '/opt/vps-pilot/cli/dist/index.js',
  dataDir: '/home/u/.config/vps-pilot',
  ...over,
});

describe('systemd', () => {
  it('单元内容与命令（一律传 --home）', () => {
    const plan = planInstall(spec());
    expect(plan.files[0]?.path).toBe('/home/u/.config/systemd/user/vps-pilot-daemon.service');
    const unit = plan.files[0]?.content ?? '';
    expect(unit).toContain(
      'ExecStart="/usr/bin/node" "/opt/vps-pilot/cli/dist/index.js" "daemon" "run" "--home" "/home/u/.config/vps-pilot"',
    );
    expect(unit).toContain('Restart=on-failure');
    expect(plan.mkdirs).toEqual(['/home/u/.config/vps-pilot/daemon']);
    expect(plan.commands.map((c) => [c.cmd, ...c.args].join(' '))).toEqual([
      'systemctl --user daemon-reload',
      'systemctl --user enable --now vps-pilot-daemon.service',
      'systemctl --user restart vps-pilot-daemon.service',
    ]);
    expect(plan.notes.join('')).toContain('loginctl enable-linger');
  });

  it('路径含空格、非 ASCII、% 与引号', () => {
    const s = spec({ node: '/opt/my node/bin/node', cli: '/home/张三/vps pilot/100%/"x"/cli.js' });
    const unit = systemdUnit(s);
    expect(unit).toContain('"/opt/my node/bin/node"');
    expect(unit).toContain('"/home/张三/vps pilot/100%%/\\"x\\"/cli.js"');
    expect(systemdQuote('a$b')).toBe('"a$$b"');
  });

  it('数据目录含空格与非 ASCII', () => {
    const unit = systemdUnit(spec({ dataDir: '/data/我的 目录' }));
    expect(unit).toContain('"daemon" "run" "--home" "/data/我的 目录"');
  });

  it('卸载', () => {
    const plan = planUninstall(spec());
    expect(plan.removeFiles).toEqual(['/home/u/.config/systemd/user/vps-pilot-daemon.service']);
    expect(plan.commands[0]?.args).toEqual([
      '--user',
      'disable',
      '--now',
      'vps-pilot-daemon.service',
    ]);
  });
});

describe('launchd', () => {
  const mac = spec({
    platform: 'darwin',
    home: '/Users/u',
    dataDir: '/Users/u/Library/Application Support/vps-pilot',
  });

  it('plist 内容与 launchctl 命令', () => {
    const plan = planInstall(mac);
    expect(plan.files[0]?.path).toBe(
      '/Users/u/Library/LaunchAgents/io.github.vps-pilot.daemon.plist',
    );
    const plist = plan.files[0]?.content ?? '';
    expect(plist).toContain('<key>RunAtLoad</key>\n  <true/>');
    expect(plist).toContain(
      '<key>KeepAlive</key>\n  <dict>\n    <key>SuccessfulExit</key>\n    <false/>\n  </dict>',
    );
    expect(plist).toContain('<string>/usr/bin/node</string>');
    expect(plist).toContain('<string>--home</string>');
    expect(plist).toContain('<string>/Users/u/Library/Application Support/vps-pilot</string>');
    expect(plist).toContain('/Users/u/Library/Application Support/vps-pilot/daemon/daemon.log');
    expect(plan.mkdirs).toEqual(['/Users/u/Library/Application Support/vps-pilot/daemon']);
    expect(plan.commands.at(-1)).toEqual({
      cmd: 'launchctl',
      args: [
        'bootstrap',
        'gui/501',
        '/Users/u/Library/LaunchAgents/io.github.vps-pilot.daemon.plist',
      ],
      retryAfterMs: 1000,
    });
  });

  it('XML 转义（路径含 & 和非 ASCII）', () => {
    const plist = launchdPlist({ ...mac, cli: '/Users/张三/A&B/cli.js' });
    expect(plist).toContain('<string>/Users/张三/A&amp;B/cli.js</string>');
  });

  it('卸载用 bootout 并删除 plist', () => {
    const plan = planUninstall(mac);
    expect(plan.commands[0]?.args).toEqual(['bootout', 'gui/501/io.github.vps-pilot.daemon']);
    expect(plan.removeFiles).toHaveLength(1);
  });

  it('bootstrap 失败时等待后重试一次', async () => {
    const calls: string[] = [];
    const waits: number[] = [];
    let n = 0;
    const exec: ExecFn = async (_c, args) => {
      calls.push(args[0] as string);
      if (args[0] === 'bootstrap' && n++ === 0) return { code: 5, stdout: '', stderr: 'busy' };
      return { code: 0, stdout: '', stderr: '' };
    };
    const home = tmp();
    await runPlan(planInstall({ ...mac, home, dataDir: join(home, 'data') }), exec, async (ms) => {
      waits.push(ms);
    });
    expect(calls).toEqual(['bootout', 'bootstrap', 'bootstrap']);
    expect(waits).toEqual([1000]);
  });
});

describe('Windows 计划任务', () => {
  const win = spec({
    platform: 'win32',
    node: 'C:\\Program Files\\nodejs\\node.exe',
    cli: 'C:\\Users\\张三\\app data\\cli.js',
    dataDir: 'C:\\Users\\张三\\AppData\\Roaming\\vps-pilot',
    user: 'DESKTOP\\张三',
  });

  it('命令行：每部分都加引号，含 --home', () => {
    expect(windowsCommandLine(win)).toBe(
      '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\张三\\app data\\cli.js" "daemon" "run" "--home" "C:\\Users\\张三\\AppData\\Roaming\\vps-pilot"',
    );
  });

  it('VBS：循环运行，退出码 0 才结束，否则等 60 秒重启；含空格与引号路径正确转义', () => {
    const vbs = windowsVbs(win);
    const cmdLit =
      '"""C:\\Program Files\\nodejs\\node.exe"" ""C:\\Users\\张三\\app data\\cli.js"" ""daemon"" ""run"" ""--home"" ""C:\\Users\\张三\\AppData\\Roaming\\vps-pilot"""';
    expect(vbs).toBe(
      [
        'Set sh = CreateObject("WScript.Shell")',
        'Do',
        `  rc = sh.Run(${cmdLit}, 0, True)`,
        '  If rc = 0 Then Exit Do',
        '  WScript.Sleep 60000',
        'Loop',
        'WScript.Quit rc',
        '',
      ].join('\r\n'),
    );
    expect(vbsString('a"b')).toBe('"a""b"');

    // 路径含空格、引号与末尾反斜杠时的转义与还原
    const tricky = {
      ...win,
      node: 'C:\\my "node"\\node.exe',
      cli: 'C:\\Users\\张三\\app "v1"\\cli.js',
    };
    const vbsTricky = windowsVbs(tricky);
    expect(vbsTricky).toContain('""C:\\my \\""node\\""\\node.exe""');
    expect(vbsTricky).toContain('""C:\\Users\\张三\\app \\""v1\\""\\cli.js""');
    expect(winUnquoteArgs(windowsCommandLine(tricky)).slice(0, 2)).toEqual([
      tricky.node,
      tricky.cli,
    ]);
    expect(winUnquoteArgs(winQuote('C:\\'))).toEqual(['C:\\']);
  });

  it('任务 XML：当前用户、LeastPrivilege、不限时、重启策略、wscript 隐藏启动', () => {
    const xml = windowsTaskXml(win);
    expect(xml).toContain('<?xml version="1.0" encoding="UTF-16"?>');
    expect(xml).toContain('<LogonTrigger>');
    expect(xml.match(/<UserId>DESKTOP\\张三<\/UserId>/g)).toHaveLength(2);
    expect(xml).toContain('<LogonType>InteractiveToken</LogonType>');
    expect(xml).toContain('<RunLevel>LeastPrivilege</RunLevel>');
    expect(xml).toContain('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>');
    expect(xml).toContain('<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>');
    expect(xml).toContain('<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>');
    expect(xml).toContain('<RestartOnFailure>');
    expect(xml).toContain('<Interval>PT1M</Interval>');
    expect(xml).toContain('<Count>999</Count>');
    expect(xml).toContain('<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>');
    expect(xml).toContain('<Command>wscript.exe</Command>');
    expect(xml).toContain(
      '<Arguments>//B //Nologo &quot;C:\\Users\\张三\\AppData\\Roaming\\vps-pilot\\daemon-launch.vbs&quot;</Arguments>',
    );
    expect(xml).not.toContain('管理员权限');
    // 无域名的本地用户名
    expect(windowsTaskXml({ ...win, user: '张三' }).match(/<UserId>张三<\/UserId>/g)).toHaveLength(
      2,
    );
  });

  it('用户名含 & 时 XML 转义', () => {
    expect(windowsTaskXml({ ...win, user: 'D\\A&B' })).toContain('<UserId>D\\A&amp;B</UserId>');
  });

  it('计划：先 /End，再 /Create /XML，再 /Run；文件 UTF-16LE 带 BOM', () => {
    const plan = planInstall(win);
    expect(plan.commands.map((c) => [c.cmd, ...c.args])).toEqual([
      ['schtasks', '/End', '/TN', 'vps-pilot-daemon'],
      [
        'schtasks',
        '/Create',
        '/XML',
        'C:\\Users\\张三\\AppData\\Roaming\\vps-pilot\\daemon-task.xml',
        '/TN',
        'vps-pilot-daemon',
        '/F',
      ],
      ['schtasks', '/Run', '/TN', 'vps-pilot-daemon'],
    ]);
    expect(plan.commands[0]?.killLockHolderOf).toBe(win.dataDir);
    expect(plan.commands[0]?.allowFail).toBe(true);
    expect(plan.commands[1]?.allowFail).toBeFalsy();
    expect(plan.commands[2]?.allowFail).toBeFalsy();
    expect(plan.files.map((f) => f.encoding)).toEqual(['utf16le-bom', 'utf16le-bom']);
    expect(plan.mkdirs).toEqual(['C:\\Users\\张三\\AppData\\Roaming\\vps-pilot\\daemon']);
    expect(plan.notes.join('')).toContain('以当前用户运行');
    const un = planUninstall(win);
    expect(un.commands.at(-1)?.args).toEqual(['/Delete', '/TN', 'vps-pilot-daemon', '/F']);
    // 任务不存在时 /Delete 失败也要继续删除文件
    expect(un.commands.at(-1)?.allowFail).toBe(true);
    expect(un.commands[0]?.killLockHolderOf).toBe(win.dataDir);
  });

  it('路径含 % 时拒绝安装并给出明确提示', () => {
    expect(() => planInstall({ ...win, node: 'C:\\100%\\node.exe' })).toThrow(/含有 % 字符/);
    expect(() => planInstall({ ...win, dataDir: 'C:\\%APPDATA%\\vp' })).toThrow(/含有 % 字符/);
    expect(() => planInstall({ ...win, cli: 'C:\\a%b\\cli.js' })).toThrow(/移到不含 %/);
    expect(() => planInstall(win)).not.toThrow();
  });

  it('Windows 计划在 POSIX 数据目录下 mkdirs 不会变成 \\tmp\\ 相对路径', () => {
    const posixWin = { ...win, dataDir: '/tmp/vp-data', node: '/n', cli: '/c.js' };
    expect(planInstall(posixWin).mkdirs).toEqual(['/tmp/vp-data/daemon']);
  });

  it('runPlan 不替换 mkdirs：临时目录数据目录不会在 cwd 下建出 \\tmp 之类目录', async () => {
    const dir = tmp();
    const s = { ...win, dataDir: join(dir, 'd'), node: '/n', cli: '/c.js' };
    const before = readdirSync(process.cwd()).sort();
    await runPlan(planInstall(s), ok);
    expect(existsSync(join(dir, 'd', 'daemon'))).toBe(true);
    expect(existsSync(windowsVbsPath(s.dataDir))).toBe(true);
    expect(readdirSync(process.cwd()).sort()).toEqual(before);
  });

  it('runPlan：/End 之后、/Create 之前结束锁文件里仍存活的 node；顺序可断言', async () => {
    const dir = tmp();
    const s = { ...win, dataDir: join(dir, 'd'), node: '/n', cli: '/c.js' };
    acquireLock(s.dataDir, { pid: 424242 });
    const events: string[] = [];
    const exec: ExecFn = async (_cmd, args) => {
      events.push(`exec ${args[0]}`);
      return { code: 0, stdout: '', stderr: '' };
    };
    await runPlan(planInstall(s), exec, async () => {}, {
      kill: (pid) => events.push(`kill ${pid}`),
      isAlive: () => true,
    });
    expect(events).toEqual(['exec /End', 'kill 424242', 'exec /Create', 'exec /Run']);

    // 卸载同样先 /End、再结束，再 /Delete
    events.length = 0;
    await runPlan(planUninstall(s), exec, async () => {}, {
      kill: (pid) => events.push(`kill ${pid}`),
      isAlive: () => true,
    });
    expect(events).toEqual(['exec /End', 'kill 424242', 'exec /Delete']);
  });

  it('runPlan：结束 node 后确认已不存活才删除锁文件；仍是别的 pid 或仍存活则不删', async () => {
    const dir = tmp();
    const s = { ...win, dataDir: join(dir, 'd'), node: '/n', cli: '/c.js' };
    acquireLock(s.dataDir, { pid: 424242 });
    let dead = false;
    await runPlan(planUninstall(s), ok, async () => {}, {
      kill: () => {
        dead = true;
      },
      isAlive: () => !dead,
    });
    expect(existsSync(lockPath(s.dataDir))).toBe(false);

    // 杀不掉（仍存活）：锁保留
    acquireLock(s.dataDir, { pid: 424242 });
    await runPlan(planUninstall(s), ok, async () => {}, { kill: () => {}, isAlive: () => true });
    expect(existsSync(lockPath(s.dataDir))).toBe(true);
  });

  it('runPlan：进程已不存在、心跳过期（pid 可能被复用）时不结束；kill 抛错不中断', async () => {
    const dir = tmp();
    const s = { ...win, dataDir: join(dir, 'd'), node: '/n', cli: '/c.js' };
    acquireLock(s.dataDir, { pid: 424242 });
    const killed: number[] = [];
    await runPlan(planUninstall(s), ok, async () => {}, {
      kill: (pid) => killed.push(pid),
      isAlive: () => false,
    });
    const old = new Date(Date.now() - LOCK_STALE_MS - 1_000);
    utimesSync(lockPath(s.dataDir), old, old);
    await runPlan(planUninstall(s), ok, async () => {}, {
      kill: (pid) => killed.push(pid),
      isAlive: () => true,
    });
    expect(killed).toEqual([]);
    utimesSync(lockPath(s.dataDir), new Date(), new Date());
    await expect(
      runPlan(planUninstall(s), ok, async () => {}, {
        kill: () => {
          throw new Error('EPERM');
        },
        isAlive: () => true,
      }),
    ).resolves.toBeUndefined();
  });

  it('runPlan 写出的 VBS 与 XML 文件均带 UTF-16LE BOM 且内容可完整还原', async () => {
    const dir = tmp();
    const s = { ...win, dataDir: join(dir, '数据 目录') };
    const plan = planInstall(s);
    // 将写入路径映射到临时目录下验证真实写盘编码
    const mapped = {
      ...plan,
      mkdirs: [join(dir, 'daemon')],
      files: plan.files.map((f, idx) => ({ ...f, path: join(dir, idx === 0 ? 'a.vbs' : 'a.xml') })),
    };
    await runPlan(mapped, ok);
    for (const [file, expected] of [
      ['a.vbs', windowsVbs(s)],
      ['a.xml', windowsTaskXml(s)],
    ] as const) {
      const buf = readFileSync(join(dir, file));
      expect([...buf.subarray(0, 2)]).toEqual([0xff, 0xfe]);
      expect(buf.subarray(2).toString('utf16le')).toBe(expected);
    }
  });
});

describe('runPlan / describePlan', () => {
  it('创建目录、写文件、按顺序执行命令（不真的安装）', async () => {
    const home = tmp();
    const dataDir = join(home, 'data');
    const plan = planInstall(spec({ home, dataDir }));
    const calls: string[] = [];
    const exec: ExecFn = async (cmd, args) => {
      calls.push([cmd, ...args].join(' '));
      return { code: 0, stdout: '', stderr: '' };
    };
    await runPlan(plan, exec);
    expect(existsSync(join(dataDir, 'daemon'))).toBe(true);
    expect(readFileSync(plan.files[0]?.path as string, 'utf8')).toContain('ExecStart=');
    expect(calls).toHaveLength(3);
    const lines = describePlan(plan);
    expect(lines[0]).toContain('创建目录');
    expect(lines.some((l) => l.includes('执行命令：systemctl --user daemon-reload'))).toBe(true);
  });

  it('命令失败抛错；allowFail 的失败被忽略', async () => {
    const home = tmp();
    const failing: ExecFn = async () => ({ code: 1, stdout: '', stderr: 'nope' });
    await expect(
      runPlan(planInstall(spec({ home, dataDir: join(home, 'd') })), failing),
    ).rejects.toThrow('nope');
    await expect(
      runPlan(
        {
          mkdirs: [],
          files: [],
          removeFiles: [],
          notes: [],
          commands: [{ cmd: 'x', args: [], allowFail: true }],
        },
        failing,
      ),
    ).resolves.toBeUndefined();
  });

  it('输出不是 UTF-8（GBK 字节或替换符）时不拼乱码，只给退出码与提示', async () => {
    // GBK 编码的“错误：拒绝访问”字节不是合法 UTF-8
    const gbk = Buffer.from([0xb4, 0xed, 0xce, 0xf3, 0xa3, 0xba, 0xbe, 0xdc, 0xbe, 0xf8]);
    expect(decodeUtf8([gbk])).toEqual({ text: '', ok: false });
    expect(decodeUtf8([Buffer.from('正常文本', 'utf8')])).toEqual({ text: '正常文本', ok: true });

    const plan = {
      mkdirs: [],
      files: [],
      removeFiles: [],
      notes: [],
      commands: [{ cmd: 'schtasks', args: ['/Create'] }],
    };
    const bad: ExecFn = async () => ({ code: 1, stdout: '', stderr: '', undecodable: true });
    await expect(runPlan(plan, bad)).rejects.toThrow(/退出码 1.*不是 UTF-8/);

    const replacement: ExecFn = async () => ({ code: 1, stdout: '', stderr: '错误\uFFFD乱码' });
    await expect(runPlan(plan, replacement)).rejects.toThrow(/退出码 1.*不是 UTF-8/);
  });

  it('卸载删除文件', async () => {
    const home = tmp();
    const s = spec({ home, dataDir: join(home, 'd') });
    await runPlan(planInstall(s), ok);
    const path = planInstall(s).files[0]?.path as string;
    expect(existsSync(path)).toBe(true);
    await runPlan(planUninstall(s), ok);
    expect(existsSync(path)).toBe(false);
  });
});

describe('serviceStatus', () => {
  it('锁里的 pid 存活但心跳已过期（pid 可能被复用）= 未运行', async () => {
    const dataDir = tmp();
    acquireLock(dataDir, { pid: 4242 });
    const old = new Date(Date.now() - LOCK_STALE_MS - 1_000);
    utimesSync(lockPath(dataDir), old, old);
    const st = await serviceStatus(spec({ dataDir, home: tmp() }), ok, () => true);
    expect(st.running).toBe(false);
  });

  it('已安装 + 锁里的进程存活 = 运行中', async () => {
    const dataDir = tmp();
    mkdirSync(join(dataDir, 'daemon'));
    acquireLock(dataDir, { pid: 4242 });
    const exec: ExecFn = async (_c, args) => ({
      code: 0,
      stdout: args.includes('is-active') ? 'active\n' : 'enabled\n',
      stderr: '',
    });
    const st = await serviceStatus(spec({ dataDir, home: tmp() }), exec, (pid) => pid === 4242);
    expect(st).toMatchObject({ installed: true, running: true, managerState: 'active' });
  });

  it('未安装、无锁', async () => {
    const dataDir = tmp();
    const exec: ExecFn = async () => ({ code: 1, stdout: '', stderr: '' });
    const st = await serviceStatus(spec({ dataDir, home: tmp() }), exec, () => false);
    expect(st.installed).toBe(false);
    expect(st.running).toBe(false);
    expect(st.missingPaths).toEqual([]);
  });

  it('服务定义里的 node / cli 已不存在 → 报出缺失路径', async () => {
    const home = tmp();
    const dataDir = join(home, 'data');
    const present = join(home, 'cli 目录.js');
    writeFileSync(present, '');
    const s = spec({ home, dataDir, node: join(home, 'gone node'), cli: present });
    await runPlan(planInstall(s), ok);
    expect(serviceDefinitionPaths(s)).toEqual([join(home, 'gone node'), present]);
    const st = await serviceStatus(s, ok, () => false);
    expect(st.missingPaths).toEqual([join(home, 'gone node')]);
  });

  it('macOS plist 的路径可解析（XML 转义还原）', async () => {
    const home = tmp();
    const s = spec({
      platform: 'darwin',
      home,
      dataDir: join(home, 'd'),
      node: '/n/A&B/node',
      cli: '/c/x y/cli.js',
    });
    await runPlan(planInstall(s), ok, async () => {});
    expect(serviceDefinitionPaths(s)).toEqual(['/n/A&B/node', '/c/x y/cli.js']);
  });

  it('Windows VBS（UTF-16LE BOM）里的 node / cli 路径可解析并检测缺失', async () => {
    const dir = tmp();
    const presentCli = join(dir, 'cli 入口.js');
    writeFileSync(presentCli, '');
    const goneNode = 'C:\\Program Files\\nodejs\\gone-node.exe';
    const s = spec({
      platform: 'win32',
      home: dir,
      dataDir: dir,
      node: goneNode,
      cli: presentCli,
      user: 'PC\\张三',
    });
    // 跳过 mkdirs 里的反斜杠子目录（在 Linux 上测试），直接写 VBS 文件验证读取逻辑
    const vbsFile = planInstall(s).files[0];
    await runPlan(
      { mkdirs: [], files: vbsFile ? [vbsFile] : [], removeFiles: [], commands: [], notes: [] },
      ok,
    );
    expect(serviceDefinitionPaths(s)).toEqual([goneNode, presentCli]);
    const st = await serviceStatus(s, ok, () => false);
    expect(st.missingPaths).toEqual([goneNode]);
  });
});
