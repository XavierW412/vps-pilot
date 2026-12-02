import { describe, expect, it } from 'vitest';
import { categoryName, describeRunEvent, formatDuration, isSafeSvg, topologyName } from './util.js';

describe('isSafeSvg', () => {
  it('接受以 <svg 开头的二维码', () => {
    expect(
      isSafeSvg(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><path d="M0 0h1"/></svg>',
      ),
    ).toBe(true);
    expect(isSafeSvg('  <?xml version="1.0"?>\n<svg viewBox="0 0 1 1"></svg>')).toBe(true);
  });
  it('拒绝非 svg、script、事件属性、javascript:', () => {
    expect(isSafeSvg('<div></div>')).toBe(false);
    expect(isSafeSvg('<svg><script>alert(1)</script></svg>')).toBe(false);
    expect(isSafeSvg('<svg><SCRIPT>x</SCRIPT></svg>')).toBe(false);
    expect(isSafeSvg('<svg onload="x()"></svg>')).toBe(false);
    expect(isSafeSvg('<svg><a href="javascript:x()"/></svg>')).toBe(false);
    expect(isSafeSvg('<svgfoo></svgfoo>')).toBe(false);
    expect(isSafeSvg(undefined)).toBe(false);
    expect(isSafeSvg('')).toBe(false);
  });
});

describe('isSafeSvg 补充', () => {
  it('拒绝 / 分隔的事件属性与 foreignObject', () => {
    expect(isSafeSvg('<svg/onload=alert(1)></svg>')).toBe(false);
    expect(isSafeSvg('<svg><foreignObject></foreignObject></svg>')).toBe(false);
  });
});

describe('describeRunEvent', () => {
  it('取常见字段拼成一行，否则退回 JSON', () => {
    expect(describeRunEvent({ type: 'step_end', step: 's1', status: 'ok' })).toBe(
      '[step_end] s1 ok',
    );
    expect(describeRunEvent({ foo: 1 })).toBe('{"foo":1}');
  });
});

describe('文案', () => {
  it('拓扑与分类中文名', () => {
    expect(topologyName('single')).toBe('单机直连');
    expect(topologyName('relay')).toBe('中转 + 落地');
    expect(categoryName('playbook_bug')).toBe('剧本缺陷');
    expect(categoryName('other')).toBe('other');
  });
  it('时长', () => {
    expect(formatDuration(30)).toBe('30 秒');
    expect(formatDuration(120)).toBe('2 分钟');
    expect(formatDuration(125)).toBe('2 分 5 秒');
  });
});
