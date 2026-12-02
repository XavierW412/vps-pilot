import { describe, expect, it } from 'vitest';
import { UPLOAD_LIMITS } from '../../core/src/incidents/limits.js';
import { LIMITS } from './limits.js';

describe('客户端截断上限与服务端校验上限一致', () => {
  it('两边的常量完全相同', () => {
    expect({ ...UPLOAD_LIMITS }).toEqual({ ...LIMITS });
  });
});
