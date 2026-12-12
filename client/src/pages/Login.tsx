import CardFan from '../components/CardFan';
import { useState, useEffect } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useAuthStore } from '../stores/gameStore';
import { getSocket } from '../hooks/useSocket';
import { GIT_VERSION } from '../buildInfo';

export default function Login() {
  const [tab, setTab] = useState<'login' | 'register'>('login');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { setAuth, isLoggedIn } = useAuthStore();
  const requestedNext = searchParams.get('next');
  const nextPath = requestedNext?.startsWith('/game/') ? requestedNext : '/lobby';

  useEffect(() => {
    if (isLoggedIn) navigate(nextPath);
  }, [isLoggedIn, navigate, nextPath]);

  const handleSubmit = () => {
    if (!username || !password) {
      setError('请输入用户名和密码');
      return;
    }
    setError('');
    const socket = getSocket();
    if (!socket) {
      setError('无法连接服务器');
      return;
    }

    const event = tab === 'login' ? 'login' : 'register';
    const successEvent = tab === 'login' ? 'login_success' : 'register_success';
    const errorEvent = tab === 'login' ? 'login_error' : 'register_error';

    socket.once(successEvent, (data: any) => {
      setAuth(data.userId, data.username, data.token, data.level || 2);
      navigate(nextPath);
    });

    socket.once(errorEvent, (data: any) => {
      setError(data.message || '操作失败');
    });

    socket.emit(event, { username, password });
  };

  return (
    <main className="login-page felt-page">
      <div className="login-stage">
        <div className="login-brand">
          <CardFan />
          <h1>掼蛋</h1>
          <p>四人组队 · 在线对战</p>
        </div>
        <form className="login-card" onSubmit={e => { e.preventDefault(); handleSubmit(); }}>
          <div className="login-tabs">
            {(['login', 'register'] as const).map(mode =>
              <button type="button" key={mode} aria-pressed={tab === mode}
                onClick={() => { setTab(mode); setError(''); }}>
                {mode === 'login' ? '登录' : '注册'}
              </button>)}
          </div>
          <label>用户名<input type="text" autoComplete="username" placeholder="用户名"
            value={username} onChange={e => setUsername(e.target.value)} /></label>
          <label>密码<input type="password" placeholder="密码"
            autoComplete={tab === 'login' ? 'current-password' : 'new-password'}
            value={password} onChange={e => setPassword(e.target.value)} /></label>
          {error && <p role="alert">{error}</p>}
          <button className="btn-primary" type="submit">{tab === 'login' ? '登录大厅' : '注册账号'}</button>
        </form>
      </div>
      <small>版本 {GIT_VERSION}</small>
    </main>
  );
}
