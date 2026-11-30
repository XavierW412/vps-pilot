import * as p from '@clack/prompts';
import {
  PROVIDER_PRESETS,
  type ProviderConfig,
  providerKeyName,
  testProvider,
} from '@vps-pilot/core';
import type { Command } from 'commander';
import pc from 'picocolors';
import type { Env } from '../env.js';
import { askConfirm, askPassword, askSelect, askText, validators } from '../prompts.js';

async function runTest(env: Env, cfg: ProviderConfig): Promise<boolean> {
  const key = await env.vault.get(providerKeyName(cfg.id));
  if (!key) {
    p.log.error('没有保存 API Key');
    return false;
  }
  const spin = p.spinner();
  spin.start(`测试 ${cfg.name}（${cfg.model}）：连通性 + 工具调用…`);
  try {
    const r = await testProvider(cfg, key);
    spin.stop(r.ok ? pc.green(r.detail) : pc.red(r.detail));
    return r.ok;
  } catch (err) {
    spin.stop(pc.red(`测试失败：${err instanceof Error ? err.message : String(err)}`));
    return false;
  }
}

export async function addProviderInteractive(env: Env): Promise<void> {
  const presetId = await askSelect(
    '选择模型供应商',
    PROVIDER_PRESETS.map((x) => ({
      value: x.presetId,
      label: x.name,
      hint: x.baseUrl || undefined,
    })),
  );
  const preset = PROVIDER_PRESETS.find((x) => x.presetId === presetId);
  if (!preset) throw new Error('未知预设');
  const baseUrl = await askText('接口地址（Base URL）', {
    initial: preset.baseUrl,
    validate: (v) => (/^https?:\/\//.test(v) ? undefined : '需要以 http:// 或 https:// 开头'),
  });
  const model = await askText('模型名（必须支持工具调用）', {
    initial: preset.suggestedModel,
    placeholder: '例如供应商文档里的模型 ID',
    validate: validators.required,
  });
  const id = await askText('配置名称', {
    initial: presetId.startsWith('custom') ? 'custom' : presetId,
    validate: validators.id,
  });
  const apiKey = await askPassword('API Key');

  const cfg: ProviderConfig = { id, name: preset.name, kind: preset.kind, baseUrl, model };
  await env.vault.set(providerKeyName(id), apiKey);
  const makeActive =
    env.providers.list().length === 0 || (await askConfirm('设为当前使用的供应商？', true));
  env.providers.upsert(cfg, makeActive);
  p.log.success(`已保存 ${id}${makeActive ? '（当前使用）' : ''}`);
  await runTest(env, cfg);
}

export function registerProviderCommands(program: Command, getEnv: () => Promise<Env>): void {
  const cmd = program
    .command('provider')
    .description('管理排错 agent 使用的模型供应商（可保存多个并切换）');

  cmd
    .command('add')
    .description('添加供应商（交互式）')
    .action(async () => {
      await addProviderInteractive(await getEnv());
    });

  cmd
    .command('list')
    .description('列出供应商')
    .action(async () => {
      const env = await getEnv();
      const active = env.providers.activeId();
      const list = env.providers.list();
      if (!list.length) {
        p.log.info(
          '还没有配置供应商，用 `provider add` 添加。没有供应商时，步骤失败不会自动排错。',
        );
        return;
      }
      for (const x of list) {
        const mark = x.id === active ? pc.green('● ') : '  ';
        p.log.message(`${mark}${pc.bold(x.id)}  ${x.name}  ${x.model}  ${pc.dim(x.baseUrl)}`);
      }
    });

  cmd
    .command('use [id]')
    .description('切换当前使用的供应商')
    .action(async (id?: string) => {
      const env = await getEnv();
      const target =
        id ??
        (await askSelect(
          '切换到',
          env.providers.list().map((x) => ({ value: x.id, label: `${x.id}（${x.model}）` })),
          env.providers.activeId() ?? undefined,
        ));
      env.providers.use(target);
      p.log.success(`当前供应商：${target}`);
    });

  cmd
    .command('test [id]')
    .description('测试供应商（连通性 + 工具调用）')
    .action(async (id?: string) => {
      const env = await getEnv();
      const cfg = id ? env.providers.get(id) : env.providers.active();
      if (!cfg) throw new Error('找不到供应商');
      const ok = await runTest(env, cfg);
      if (!ok) process.exitCode = 1;
    });

  cmd
    .command('remove <id>')
    .description('删除供应商及其 API Key')
    .action(async (id: string) => {
      const env = await getEnv();
      env.providers.remove(id);
      await env.vault.delete(providerKeyName(id));
      p.log.success(`已删除 ${id}`);
    });
}
