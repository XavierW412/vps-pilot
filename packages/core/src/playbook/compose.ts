import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { playbooksDir } from '../app.js';
import { exportLine, toEnvName } from '../util/shell.js';
import type { ResolvedStep } from './types.js';

export interface StepEnv {
  stepKey: string;
  runId: string;
  mode: 'run' | 'verify';
  inputs: Record<string, string>;
  facts: Record<string, string>;
  withParams: Record<string, string>;
  secrets: Record<string, string>;
}

/** 生成脚本前导里的变量。前缀规则见 docs/playbook-spec.md。 */
export function buildEnv(env: StepEnv): Array<[string, string]> {
  const out: Array<[string, string]> = [
    ['VP_STEP_ID', env.stepKey],
    ['VP_RUN_ID', env.runId],
    ['VP_MODE', env.mode],
  ];
  const add = (prefix: string, values: Record<string, string>) => {
    for (const [k, v] of Object.entries(values)) out.push([`${prefix}_${toEnvName(k)}`, v]);
  };
  add('IN', env.inputs);
  add('FACT', env.facts);
  add('WITH', env.withParams);
  add('SECRET', env.secrets);
  return out;
}

function read(file: string): string {
  return readFileSync(file, 'utf8');
}

/**
 * 拼接最终在 VPS 上执行的脚本（通过 stdin 交给 `bash -s`）。
 * 最后一行 `vp_main </dev/null`：bash 读完整个脚本后才执行它，且步骤里的子进程不会误读 stdin。
 */
export function composeScript(
  step: ResolvedStep,
  env: StepEnv,
  osFamily: string | undefined,
  root = playbooksDir(),
): string {
  if (step.kind !== 'remote' || !step.scriptFile) throw new Error(`不是远程步骤：${step.key}`);
  const parts: string[] = [
    '#!/usr/bin/env bash',
    'set -Eeuo pipefail',
    'umask 077',
    'export LC_ALL=C',
    ...buildEnv(env).map(([k, v]) => exportLine(k, v)),
    `# ---- lib/common.sh`,
    read(join(root, 'lib', 'common.sh')),
  ];
  if (step.osAdapter) {
    if (!osFamily)
      throw new Error(`步骤 ${step.key} 需要系统适配层，但还不知道系统族（先运行 common/probe）`);
    parts.push(`# ---- lib/os/${osFamily}.sh`, read(join(root, 'lib', 'os', `${osFamily}.sh`)));
  }
  parts.push(`# ---- ${step.key}`, read(step.scriptFile), 'vp_main </dev/null', '');
  return parts.join('\n');
}
