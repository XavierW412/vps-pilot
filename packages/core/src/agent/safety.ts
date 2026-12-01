/**
 * agent 命令安全检查。
 * - block：绝对禁止（即使用户同意也不执行，应交给用户自己处理）
 * - confirm：需要用户确认后才执行
 */
export type CommandVerdict =
  | { action: 'allow' }
  | { action: 'confirm'; reason: string }
  | { action: 'block'; reason: string };

const BLOCK: Array<[RegExp, string]> = [
  [/\brm\s+(-[a-z]*\s+)*-[a-z]*r[a-z]*f?[a-z]*\s+\/(\s|$|\*)/i, '删除根目录'],
  [/\bmkfs(\.\w+)?\b/, '格式化磁盘'],
  [/\bdd\b[^|;&]*\bof=\/dev\//, '直接写磁盘设备'],
  [/:\(\)\s*\{\s*:\|:&\s*\};:/, 'fork 炸弹'],
  [/\b(reboot|poweroff|halt|shutdown)\b/, '重启或关机'],
  [/\binit\s+[06]\b/, '重启或关机'],
  [/\bsystemctl\s+(reboot|poweroff|halt|kexec)\b/, '重启或关机'],
  [/\b(passwd|chpasswd|usermod|userdel|deluser)\b/, '修改系统账号'],
  [
    /(?=[\s\S]*vps-pilot-rollback)(?=[\s\S]*(?:\b(?:stop|disable|mask|kill|pkill|rm|unlink|mv|cp|install|tee|truncate|shred|reset-failed|revert|chmod)\b|\bsed\s+(?:-\w+\s+)*-i|(?<![0-9&])>(?!&)))/,
    '操作自动回滚定时器（取消回滚会导致失联后无法恢复）',
  ],
  [
    /(?=[\s\S]*(?:\/var\/lib\/vps-pilot|\brollback\S*\.sh\b))(?=[\s\S]*rollback)(?=[\s\S]*(?:\b(?:rm|unlink|mv|cp|install|tee|truncate|shred|chmod)\b|\bsed\s+(?:-\w+\s+)*-i|(?<![0-9&])>(?!&)))/,
    '删除或修改自动回滚记录',
  ],
  [/authorized_keys/, '修改 SSH 授权密钥'],
  [/\bcurl\b[^|]*\|\s*(sudo\s+)?(ba)?sh\b/, '下载并直接执行未经校验的脚本'],
  [/\bwget\b[^|]*\|\s*(sudo\s+)?(ba)?sh\b/, '下载并直接执行未经校验的脚本'],
];

const CONFIRM: Array<[RegExp, string]> = [
  [
    /(?:>>?|\btee\b[^|;&]*|\b(?:cp|mv|install|ln)\b[^|;&]*)\s*\/(?:usr\/(?:local\/)?s?bin|usr\/lib|lib\/systemd|etc\/systemd|etc\/profile|etc\/environment|etc\/ld\.so)/,
    '在系统目录写入或替换文件（可能是在迁就剧本缺陷）',
  ],
  [/sshd_config|\/etc\/ssh\//, '修改 SSH 配置（可能导致失联）'],
  [/\bsystemctl\s+(stop|disable|mask|restart)\s+(ssh|sshd)\b/, '操作 SSH 服务（可能导致失联）'],
  [/\bufw\s+(disable|reset|delete|deny)\b/, '修改防火墙规则'],
  [/\b(iptables|ip6tables|nft)\b.*(-F|--flush|flush|-X|-P\s+\w+\s+DROP)/, '清空或收紧防火墙'],
  [/\brm\s+(-[a-z]*\s+)*-[a-z]*r/i, '递归删除文件'],
  [/\bapt(-get)?\s+(purge|remove|autoremove)\b/, '卸载软件包'],
  [/\bkill(all)?\s+-9\b|\bpkill\b/, '强制结束进程'],
  [/\bx-ui\s+uninstall\b/, '卸载 3x-ui'],
  [/\bsystemctl\s+(stop|disable|mask)\b/, '停止系统服务'],
  [/\b(fdisk|parted|wipefs|lvremove)\b/, '磁盘分区操作'],
];

export function checkCommand(command: string): CommandVerdict {
  for (const [re, reason] of BLOCK) if (re.test(command)) return { action: 'block', reason };
  for (const [re, reason] of CONFIRM) if (re.test(command)) return { action: 'confirm', reason };
  return { action: 'allow' };
}
