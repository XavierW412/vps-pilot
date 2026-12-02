import { HttpError, type Router, requireString, type UiDeps } from '../types.js';
import type { WizardAnswer } from '../web-wizard.js';

export function registerWizardRoutes(router: Router, deps: UiDeps): void {
  // body 里的 mode 等字段忽略：推荐 / 自定义由决策树节点自己问
  router.add('POST', '/api/wizard', async ({ body, json }) => {
    await body();
    json(200, await deps.wizards.create());
  });

  router.add('POST', '/api/wizard/:wid/answer', async ({ params, body, json }) => {
    const b = await body();
    const nodeId = requireString(b, 'nodeId', { optional: true });
    let answer: WizardAnswer;
    if (b.back === true) answer = { back: true, ...(nodeId ? { nodeId } : {}) };
    else if (typeof b.value === 'string' || typeof b.value === 'boolean') {
      answer = { value: b.value, ...(nodeId ? { nodeId } : {}) };
    } else {
      throw new HttpError(400, 'E_BAD_REQUEST', '需要 value（字符串或布尔值）或 back: true');
    }
    json(200, await deps.wizards.answer(params.wid as string, answer));
  });

  router.add('DELETE', '/api/wizard/:wid', ({ params, noContent }) => {
    deps.wizards.cancel(params.wid as string);
    noContent();
  });
}
