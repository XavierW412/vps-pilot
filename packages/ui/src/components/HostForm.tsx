import { useRef, useState } from 'preact/hooks';
import { api } from '../api.js';
import { toApiError } from '../hooks.js';
import type { HostSummary, NewHostInput } from '../types.js';
import { Button, Field, Notice } from './basic.js';

/** 添加主机表单。首次连接需要确认 host key 指纹（E_HOSTKEY_CONFIRM）时，确认后带 trustFingerprint 重发。 */
export function HostForm(props: { onAdded: (h: HostSummary) => void; onCancel?: () => void }) {
  const [id, setId] = useState('');
  const [address, setAddress] = useState('');
  const [port, setPort] = useState('22');
  const [username, setUsername] = useState('root');
  const [auth, setAuth] = useState<'password' | 'key'>('password');
  const [secret, setSecret] = useState('');
  const [provider, setProvider] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [fingerprint, setFingerprint] = useState<string | undefined>();
  const [editingKey, setEditingKey] = useState(true);
  const fileRef = useRef<HTMLInputElement>(null);

  // 连接目标一变，之前取得的指纹就不再适用
  const clearFp = () => setFingerprint(undefined);

  const readKeyFile = (file: File | undefined) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      setSecret(String(reader.result ?? ''));
      setEditingKey(false);
    };
    reader.onerror = () => setError('读取密钥文件失败');
    reader.readAsText(file);
  };

  const submit = async (trust?: string) => {
    setError(undefined);
    const portNum = Number(port);
    if (!id.trim() || !address.trim() || !username.trim() || !secret) {
      setError('请填写主机名称、地址、用户名和密码 / 私钥');
      return;
    }
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      setError('端口必须是 1–65535 的整数');
      return;
    }
    const input: NewHostInput = {
      id: id.trim(),
      address: address.trim(),
      port: portNum,
      username: username.trim(),
      ...(auth === 'password' ? { password: secret } : { privateKey: secret }),
      ...(provider.trim() ? { provider: provider.trim() } : {}),
      ...(trust ? { trustFingerprint: trust } : {}),
    };
    setBusy(true);
    try {
      const { host } = await api.addHost(input);
      setSecret('');
      setFingerprint(undefined);
      props.onAdded(host);
    } catch (e) {
      const err = toApiError(e);
      if (err.code === 'E_HOSTKEY_CONFIRM' && typeof err.extra.fingerprint === 'string') {
        setFingerprint(err.extra.fingerprint);
      } else if (err.code === 'E_HOSTKEY_MISMATCH') {
        // 服务器的指纹与已确认的不同：旧指纹作废，重新连接取得新指纹再确认
        setFingerprint(undefined);
        setError(err.message);
      } else {
        setError(err.message);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    // 不用 <form>：HostForm 会嵌在向导的 <form> 里，嵌套提交会冒泡到外层
    // biome-ignore lint/a11y/noStaticElementInteractions: 只用来处理输入框里的回车
    <div
      class="form"
      onKeyDown={(e) => {
        if (e.key === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT' && !busy) {
          e.preventDefault();
          void submit(fingerprint);
        }
      }}
    >
      <div class="grid2">
        <Field label="主机名称（自定）">
          <input value={id} onInput={(e) => setId(e.currentTarget.value)} placeholder="lisa" />
        </Field>
        <Field label="服务商（可选）">
          <input value={provider} onInput={(e) => setProvider(e.currentTarget.value)} />
        </Field>
        <Field label="地址">
          <input
            value={address}
            onInput={(e) => {
              setAddress(e.currentTarget.value);
              clearFp();
            }}
            placeholder="203.0.113.9"
          />
        </Field>
        <Field label="SSH 端口">
          <input
            value={port}
            inputMode="numeric"
            onInput={(e) => {
              setPort(e.currentTarget.value);
              clearFp();
            }}
          />
        </Field>
        <Field label="用户名">
          <input
            value={username}
            onInput={(e) => {
              setUsername(e.currentTarget.value);
              clearFp();
            }}
          />
        </Field>
        <Field label="认证方式">
          <select
            value={auth}
            onChange={(e) => {
              setAuth(e.currentTarget.value === 'key' ? 'key' : 'password');
              setSecret('');
              setEditingKey(true);
            }}
          >
            <option value="password">密码</option>
            <option value="key">私钥</option>
          </select>
        </Field>
      </div>
      <Field
        label={auth === 'password' ? '密码' : '私钥（粘贴 PEM 内容，或选择密钥文件）'}
        hint="只保存到本机密钥库，不写入日志"
      >
        {auth === 'password' ? (
          <input
            type="password"
            autocomplete="new-password"
            value={secret}
            onInput={(e) => setSecret(e.currentTarget.value)}
          />
        ) : secret && !editingKey ? (
          <div class="row">
            <span>已填入私钥（{secret.split('\n').length} 行）</span>
            <Button
              small
              onClick={() => {
                setSecret('');
                setEditingKey(true);
              }}
            >
              清除
            </Button>
          </div>
        ) : (
          <div class="stack">
            <textarea
              rows={4}
              class="mono"
              value={secret}
              onInput={(e) => setSecret(e.currentTarget.value)}
              onBlur={() => setEditingKey(false)}
            />
            <input
              ref={fileRef}
              type="file"
              onChange={(e) => readKeyFile(e.currentTarget.files?.[0])}
            />
          </div>
        )}
      </Field>

      {fingerprint && (
        <Notice tone="warn">
          首次连接这台主机，请核对它的 SSH 指纹（可在服务商控制台或主机上用 ssh-keygen -lf 核对）：
          <div class="mono fingerprint">{fingerprint}</div>
          核对无误后点“信任并添加”。
        </Notice>
      )}
      {error && <Notice tone="bad">{error}</Notice>}

      <div class="row">
        <Button variant="primary" disabled={busy} onClick={() => void submit(fingerprint)}>
          {busy ? '正在连接测试…' : fingerprint ? '信任并添加' : '添加主机'}
        </Button>
        {props.onCancel && (
          <Button onClick={props.onCancel} disabled={busy}>
            取消
          </Button>
        )}
      </div>
    </div>
  );
}
