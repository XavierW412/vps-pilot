import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { Client, type ConnectConfig } from 'ssh2';

export interface SshTarget {
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: string;
  passphrase?: string;
  /** 已信任的主机指纹（sha256 hex）。为空表示首次连接，接受并通过 onNewHostKey 返回。 */
  knownHostKey?: string;
}

export interface ExecOptions {
  stdin?: string;
  timeoutMs?: number;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

export interface ExecResult {
  /** null 表示超时或连接中断 */
  code: number | null;
  stdout: string;
  stderr: string;
  /** 执行过程中 SSH 连接断开 */
  disconnected?: boolean;
}

/** SSH 连接已经断开（需要重连）。 */
export class SshDisconnectedError extends Error {
  constructor(detail?: string) {
    super(`SSH 连接已断开${detail ? `：${detail}` : ''}`);
  }
}

export class HostKeyMismatchError extends Error {
  constructor(
    readonly expected: string,
    readonly actual: string,
  ) {
    super(
      `主机指纹与上次不一致（期望 ${expected.slice(0, 16)}…，实际 ${actual.slice(0, 16)}…）。` +
        '如果刚刚重装了系统，这是正常的，请用 `host trust` 重新信任；否则可能存在中间人攻击。',
    );
  }
}

export function loadPrivateKey(path: string): string {
  return readFileSync(path, 'utf8');
}

/** 编排器依赖的 SSH 会话接口（测试可用假实现替换）。 */
export interface SshLike {
  exec(command: string, opts?: ExecOptions): Promise<ExecResult>;
  close(): void;
  readonly closed: boolean;
  readonly hostKey: string;
  onClose(listener: () => void): void;
  forwardLocal(localPort: number, remoteHost: string, remotePort: number): Promise<Server>;
}

/**
 * 只握手取服务器的主机指纹（sha256 hex），不发送任何凭据：
 * hostVerifier 记下指纹后返回 false 中止连接，认证阶段不会开始。
 * 用于首次信任前让用户核对指纹，避免把密码发给未确认的服务器。
 */
export function fetchHostKey(
  target: Pick<SshTarget, 'host' | 'port'>,
  readyTimeoutMs = 20_000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let seen = '';
    client.on('error', (err) => {
      client.end();
      if (seen) resolve(seen);
      else reject(err);
    });
    client.on('close', () => {
      if (seen) resolve(seen);
      else reject(new Error('连接在取得主机指纹前关闭'));
    });
    client.connect({
      host: target.host,
      port: target.port,
      // 不带密码 / 私钥；用户名只是占位，不会走到认证
      username: 'vps-pilot-hostkey-probe',
      readyTimeout: readyTimeoutMs,
      hostHash: 'sha256',
      hostVerifier: (hash: string) => {
        seen = hash;
        return false;
      },
    });
  });
}

/** 对 ssh2 的轻量封装：一个连接上执行多条命令。 */
export class SshSession implements SshLike {
  private _closed = false;

  private constructor(
    private readonly client: Client,
    readonly hostKey: string,
  ) {
    const markClosed = () => {
      this._closed = true;
    };
    client.on('close', markClosed);
    client.on('end', markClosed);
    // 连接建立后的错误（例如 keepalive 超时）必须有监听器，否则会让进程崩溃
    client.on('error', markClosed);
  }

  /** 连接是否已经断开 */
  get closed(): boolean {
    return this._closed;
  }

  static connect(target: SshTarget, readyTimeoutMs = 20_000): Promise<SshSession> {
    return new Promise((resolve, reject) => {
      const client = new Client();
      let seenKey = '';
      let mismatch: HostKeyMismatchError | null = null;
      const config: ConnectConfig = {
        host: target.host,
        port: target.port,
        username: target.username,
        password: target.password,
        privateKey: target.privateKey,
        passphrase: target.passphrase,
        readyTimeout: readyTimeoutMs,
        keepaliveInterval: 15_000,
        keepaliveCountMax: 4,
        hostHash: 'sha256',
        hostVerifier: (hash: string) => {
          seenKey = hash;
          if (target.knownHostKey && target.knownHostKey !== hash) {
            mismatch = new HostKeyMismatchError(target.knownHostKey, hash);
            return false;
          }
          return true;
        },
      };
      // 握手阶段可能连续报错，保留一个空监听器防止未处理的 error 让进程崩溃
      client.on('error', () => {});
      client
        .once('ready', () => resolve(new SshSession(client, seenKey)))
        .once('error', (err) => reject(mismatch ?? err))
        .connect(config);
    });
  }

  exec(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    if (this._closed) return Promise.reject(new SshDisconnectedError());
    return new Promise((resolve, reject) => {
      this.client.exec(command, (err, stream) => {
        if (err) {
          reject(this._closed ? new SshDisconnectedError(err.message) : err);
          return;
        }
        let stdout = '';
        let stderr = '';
        let done = false;
        const timer =
          opts.timeoutMs !== undefined
            ? setTimeout(() => {
                if (done) return;
                done = true;
                try {
                  stream.signal('KILL');
                } catch {
                  // 部分服务端不支持 signal，直接关闭通道
                }
                stream.close();
                resolve({ code: null, stdout, stderr, disconnected: this._closed });
              }, opts.timeoutMs)
            : undefined;
        stream.on('data', (d: Buffer) => {
          const s = d.toString('utf8');
          stdout += s;
          opts.onStdout?.(s);
        });
        stream.stderr.on('data', (d: Buffer) => {
          const s = d.toString('utf8');
          stderr += s;
          opts.onStderr?.(s);
        });
        stream.on('close', (code: number | null) => {
          if (done) return;
          done = true;
          if (timer) clearTimeout(timer);
          // 连接断开时 close 事件可能先于 client 的 close 到达，稍等一下再判断
          setImmediate(() =>
            resolve({
              code: typeof code === 'number' ? code : null,
              stdout,
              stderr,
              disconnected: typeof code !== 'number' && this._closed,
            }),
          );
        });
        if (opts.stdin !== undefined) stream.end(opts.stdin);
        else stream.end();
      });
    });
  }

  /**
   * 本地端口转发（相当于 ssh -L localPort:remoteHost:remotePort）。
   * 返回本地监听的 server，关闭它即可停止转发。
   */
  forwardLocal(localPort: number, remoteHost: string, remotePort: number): Promise<Server> {
    return new Promise((resolve, reject) => {
      const server = createServer((socket) => {
        this.client.forwardOut('127.0.0.1', 0, remoteHost, remotePort, (err, stream) => {
          if (err) {
            socket.destroy();
            return;
          }
          socket.pipe(stream).pipe(socket);
          socket.on('error', () => stream.close());
          stream.on('error', () => socket.destroy());
        });
      });
      server.once('error', reject);
      server.listen(localPort, '127.0.0.1', () => resolve(server));
    });
  }

  onClose(listener: () => void): void {
    this.client.on('close', listener);
  }

  close(): void {
    this.client.end();
  }
}
