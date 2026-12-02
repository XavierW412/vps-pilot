/**
 * 错题各字段的长度上限。客户端（packages/core/src/incidents/limits.ts）上传前按同样的值截断；
 * Worker 包不能引用 core，所以两边各保留一份，limits.test.ts 断言两边一致。
 */
export const LIMITS = {
  id: 64,
  schemeId: 100,
  schemeVersion: 50,
  step: 200,
  errorCode: 100,
  category: 30,
  signature: 500,
  symptom: 8000,
  rootCause: 4000,
  fixNotes: 4000,
  fixCommands: 50,
  fixCommand: 2000,
  envKey: 32,
  envValue: 100,
} as const;
