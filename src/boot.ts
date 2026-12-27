// Entry point: the real app only runs on the local Go backend (127.0.0.1:8787
// or the Vite dev server). The hosted GitHub Pages build is a small landing
// that points to the local app instead of trying to reach loopback from a
// public origin (which browsers block as a private-network request).
import './style.css';

const host = location.hostname;
const local =
  host === '127.0.0.1' ||
  host === 'localhost' ||
  host === '[::1]' ||
  host === '::1' ||
  Boolean((window as Window & { __YTDLP_LOCAL__?: unknown }).__YTDLP_LOCAL__);

// A hosted build can also point at a public HTTPS backend: when VITE_PROXY_URL
// is a remote https:// endpoint (or non-loopback http in dev), load the full app.
const configured = (import.meta.env.VITE_PROXY_URL ?? '').trim();
const loopback = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(configured);
const remoteConfigured = configured !== '' && /^https?:\/\//i.test(configured) && !loopback;

if (local || remoteConfigured) {
  void import('./main');
} else {
  document.title = 'yt — local app';
  document.body.innerHTML = `
    <main style="max-width:640px;margin:12vh auto;padding:0 24px;font-family:ui-sans-serif,system-ui,sans-serif;color:#e8e8ea;background:#0a0a0b;min-height:100vh">
      <h1 style="font-size:28px;margin:0 0 12px">yt — roda local</h1>
      <p style="color:#a0a0a6;line-height:1.55;margin:0 0 18px">
        Este site é só o atalho. O downloader roda no seu computador (Go + yt-dlp + ffmpeg nativos,
        sem proxy, sem túnel, sem Pyodide): inicie o backend local e abra o app em
        <strong>http://127.0.0.1:8787/</strong>.
      </p>
      <pre style="background:#141416;border:1px solid #26262a;border-radius:8px;padding:14px 16px;overflow:auto;color:#d8d8dc">npm run app
./server/ytd-server</pre>
      <p style="margin:20px 0 0">
        <a href="http://127.0.0.1:8787/" style="display:inline-block;background:#e8e8ea;color:#0a0a0b;text-decoration:none;font-weight:600;padding:10px 18px;border-radius:6px">
          Abrir app local (http://127.0.0.1:8787/)
        </a>
      </p>
      <p style="color:#6b6b72;font-size:12px;margin-top:18px">
        Serviço local (systemd de usuário): <code>systemctl --user status yt-downloader-proxy</code>
      </p>
    </main>`;
}
