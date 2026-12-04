import { render } from 'preact';
import { Notice } from './components/basic.js';
import { useHashRoute } from './hooks.js';
import { Home } from './pages/Home.js';
import { Hosts } from './pages/Hosts.js';
import { Incidents } from './pages/Incidents.js';
import { Outputs } from './pages/Outputs.js';
import { Plan } from './pages/Plan.js';
import { Run } from './pages/Run.js';
import { ServerInfo } from './pages/ServerInfo.js';
import { Wizard } from './pages/Wizard.js';
import './styles.css';

const NAV: { href: string; label: string; match: (r: string) => boolean }[] = [
  {
    href: '#/',
    label: '首页',
    match: (r) => r === '/' || r.startsWith('/plans') || r.startsWith('/run'),
  },
  { href: '#/wizard', label: '新建部署', match: (r) => r.startsWith('/wizard') },
  { href: '#/hosts', label: '主机', match: (r) => r.startsWith('/hosts') },
  { href: '#/incidents', label: '错题本', match: (r) => r.startsWith('/incidents') },
];

/** 解析 hash 路径，返回要渲染的页面。 */
function Page(props: { route: string }) {
  const parts = props.route.split('?')[0]?.split('/').filter(Boolean) ?? [];
  const seg = (i: number) => {
    try {
      return decodeURIComponent(parts[i] ?? '');
    } catch {
      return undefined;
    }
  };
  if (parts.some((_, i) => seg(i) === undefined)) return <Notice tone="warn">页面不存在。</Notice>;
  const [a, , c] = parts;
  if (parts.length === 0) return <Home />;
  if (a === 'wizard') return <Wizard />;
  if (a === 'run' && parts[1]) return <Run key={seg(1)} runId={seg(1) ?? ''} />;
  if (a === 'plans' && parts[1]) {
    if (c === 'outputs') return <Outputs key={seg(1)} name={seg(1) ?? ''} />;
    if (c === 'server-info') return <ServerInfo key={seg(1)} name={seg(1) ?? ''} />;
    return <Plan key={seg(1)} name={seg(1) ?? ''} />;
  }
  if (a === 'hosts') return <Hosts />;
  if (a === 'incidents') return <Incidents />;
  return <Notice tone="warn">页面不存在。</Notice>;
}

function App() {
  const route = useHashRoute();
  return (
    <>
      <header class="topbar">
        <a class="brand" href="#/">
          vps-pilot
        </a>
        <nav>
          {NAV.map((n) => (
            <a key={n.href} href={n.href} class={n.match(route) ? 'active' : ''}>
              {n.label}
            </a>
          ))}
        </nav>
      </header>
      <main class="container">
        <Page route={route} />
      </main>
    </>
  );
}

const root = document.getElementById('app');
if (root) render(<App />, root);
