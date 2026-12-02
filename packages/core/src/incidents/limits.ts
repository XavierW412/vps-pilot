/**
 * 服务端（packages/server/src/validate.ts）对错题各字段的长度上限。
 * server 是独立的 Worker 包、不能引用 core，所以这里保留同样的值；
 * packages/server/src/limits.test.ts 断言两边一致。
 */
export const UPLOAD_LIMITS = {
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
