import { createServer, type Server as NetServer } from 'node:net';
import { Server, utils } from 'ssh2';
import { afterEach, describe, expect, it } from 'vitest';
import { fetchHostKey, SshSession } from './client.js';

const closers: Array<() => void> = [];
afterEach(() => {
  for (const c of closers.splice(0)) c();
});

function listen(server: { listen: (...a: never[]) => unknown; address(): unknown }) {
  return new Promise<number>((resolve) => {
    (server.listen as (port: number, host: string, cb: () => void) => void)(0, '127.0.0.1', () =>
      resolve((server.address() as { port: number }).port),
    );
  });
}

async function sshServer() {
  // ssh2 生成的私钥有约 0.5% 的概率无法 parseKey，用一把现成的钥匙会让用例偶发失败：多生成几把挑一把能解析的
  let kp = utils.generateKeyPairSync('ed25519');
  for (let i = 0; i < 10 && utils.parseKey(kp.private) instanceof Error; i++) {
    kp = utils.generateKeyPairSync('ed25519');
  }
  if (utils.parseKey(kp.private) instanceof Error) {
    throw new Error('连续生成 10 把 ed25519 私钥都无法解析');
  }
  const state = { auth: 0 };
  const srv = new Server({ hostKeys: [kp.private] }, (c) => {
    c.on('authentication', (ctx) => {
      state.auth += 1;
      ctx.accept();
    });
    c.on('error', () => {});
  });
  const port = await listen(srv as never);
  closers.push(() => srv.close());
  return { port, state };
}

describe('fetchHostKey（真实 ssh2 本地回环）', () => {
  it('不发起认证；指纹与 SshSession.connect 得到的 hostKey 一致', async () => {
    const { port, state } = await sshServer();
    const fp = await fetchHostKey({ host: '127.0.0.1', port });
    expect(fp).toMatch(/^[0-9a-f]{64}$|^[A-Za-z0-9+/=]{20,}$/);
    // 给服务端一点时间：即使有认证请求也该到了
    await new Promise((r) => setTimeout(r, 100));
    expect(state.auth).toBe(0);
    const s = await SshSession.connect({
      host: '127.0.0.1',
      port,
      username: 'u',
      password: 'pw',
      knownHostKey: fp,
    });
    expect(s.hostKey).toBe(fp);
    expect(state.auth).toBe(1);
    s.close();
  });

  it('端口拒绝连接 → reject', async () => {
    // 先占一个端口再关掉，得到肯定没人监听的端口
    const tmp: NetServer = createServer();
    const port = await listen(tmp as never);
    await new Promise<void>((r) => tmp.close(() => r()));
    await expect(fetchHostKey({ host: '127.0.0.1', port }, 2000)).rejects.toThrow();
  });

  it('握手超时（服务端不说话）→ reject', async () => {
    const silent = createServer(() => {});
    const port = await listen(silent as never);
    closers.push(() => silent.close());
    await expect(fetchHostKey({ host: '127.0.0.1', port }, 300)).rejects.toThrow();
  });
});
