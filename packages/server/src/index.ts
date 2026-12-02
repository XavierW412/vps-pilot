/** Cloudflare Worker 入口：只保留 default 导出，逻辑在 handler.ts。 */
import { createHandler } from './handler.js';

export default createHandler();
