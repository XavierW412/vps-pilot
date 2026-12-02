import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { APP_VERSION } from './app.js';

describe('APP_VERSION', () => {
  it('与 packages/cli/package.json 的 version 一致', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(readFileSync(join(here, '..', '..', 'cli', 'package.json'), 'utf8'));
    expect(APP_VERSION).toBe(pkg.version);
  });
});
