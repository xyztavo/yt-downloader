// Proxy CORS mínimo para o yt-downloader.
//
// O yt-dlp roda no navegador (Pyodide) e não consegue ler respostas do YouTube
// por causa de CORS. Este Worker busca o recurso no lugar da página e devolve a
// resposta em streaming, sem bufferizar o corpo.
//
// Protocolo (o mesmo que o yt-dlp-wasm espera):
//   - Requisição: OPTIONS/GET/HEAD/POST/PUT/PATCH/DELETE em /?url=<destino>
//     - X-Ytdlp-Key: chave de acesso configurada em ACCESS_KEY
//     - X-Ytdlp-Headers: JSON com os cabeçalhos que o yt-dlp quer enviar
//       (inclusive Range, Cookie, User-Agent, Referer...)
//   - Resposta: corpo e status do destino; status original em X-Ytdlp-Status,
//     motivo em X-Ytdlp-Reason e cabeçalhos originais (JSON) em
//     X-Ytdlp-Response-Headers.
//
// Regras de segurança:
//   - Só origens listadas em ALLOWED_ORIGINS (e nunca "*").
//   - Só destinos https nos domínios do YouTube e do Google Video.
//   - Chave de acesso obrigatória (ACCESS_KEY).
//   - Redirecionamentos não são seguidos aqui (o yt-dlp os segue sozinho).

const EXPOSED_HEADERS = 'X-Ytdlp-Status, X-Ytdlp-Reason, X-Ytdlp-Response-Headers';
const ALLOWED_METHODS = 'GET, HEAD, POST, OPTIONS';
const PROXY_TIMEOUT_MS = 120_000;

// Domínios do YouTube aceitos (e todos os subdomínios deles).
const YOUTUBE_HOSTS = [
  'youtube.com',
  'youtu.be',
  'youtube-nocookie.com',
  'googlevideo.com',
];

export function isAllowedHost(hostname) {
  const host = String(hostname).toLowerCase().replace(/\.$/, '');
  if (!host || host.includes('..')) return false;
  return YOUTUBE_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ALLOWED_ORIGINS: lista separada por vírgulas. Cada item é uma origem exata
// ("https://meu-site.pages.dev") ou um curinga de porta ("http://localhost:*").
// "*" é recusado de propósito: o proxy só atende ao frontend configurado.
export function isOriginAllowed(origin, allowedOrigins) {
  if (!origin) return false;
  return allowedOrigins.some((pattern) => {
    if (!pattern || pattern === '*') return false;
    if (pattern.endsWith(':*')) {
      return new RegExp(`^${escapeRegExp(pattern.slice(0, -1))}\\d+$`).test(origin);
    }
    return pattern === origin;
  });
}

// Valores de cabeçalho precisam ser ASCII para qualquer cliente conseguir ler.
function asciiJson(value) {
  return JSON.stringify(value).replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function asciiHeader(value) {
  return String(value ?? '').replace(/[^\x20-\x7e]/g, '');
}

function sameKey(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function parseList(value) {
  return String(value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function refuse(status, message, cors = {}) {
  return new Response(message, {
    status,
    headers: { ...cors, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function parseTarget(requestUrl) {
  const raw = new URL(requestUrl).searchParams.get('url');
  if (!raw) return { error: [400, 'Missing url parameter'] };
  let target;
  try {
    target = new URL(raw);
  } catch {
    return { error: [400, 'Invalid url parameter'] };
  }
  if (target.protocol !== 'https:') return { error: [403, 'Only https targets are allowed'] };
  if (target.username || target.password) return { error: [403, 'Credentials in target URL are not allowed'] };
  if (target.port && target.port !== '443') return { error: [403, 'Only the default HTTPS port is allowed'] };
  if (!isAllowedHost(target.hostname)) return { error: [403, 'Target domain not allowed'] };
  return { target };
}

export default {
  async fetch(request, env = {}) {
    const origin = request.headers.get('Origin');
    const allowedOrigins = parseList(env.ALLOWED_ORIGINS);

    if (!isOriginAllowed(origin, allowedOrigins)) {
      return refuse(403, 'Origin not allowed');
    }

    const cors = {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Expose-Headers': EXPOSED_HEADERS,
      Vary: 'Origin',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          ...cors,
          'Access-Control-Allow-Methods': ALLOWED_METHODS,
          'Access-Control-Allow-Headers': 'X-Ytdlp-Headers, X-Ytdlp-Key',
          'Access-Control-Max-Age': '86400',
        },
      });
    }

    if (!ALLOWED_METHODS.split(', ').includes(request.method)) {
      return refuse(405, 'Method not allowed', { ...cors, Allow: ALLOWED_METHODS });
    }

    if (!env.ACCESS_KEY) {
      return refuse(403, 'Proxy access key is not configured', cors);
    }
    if (!sameKey(request.headers.get('X-Ytdlp-Key') ?? '', env.ACCESS_KEY)) {
      return refuse(403, 'Invalid access key', cors);
    }

    const { target, error } = parseTarget(request.url);
    if (error) return refuse(error[0], error[1], cors);

    // Cabeçalhos que o yt-dlp quer enviar. O navegador não deixa a página
    // defini-los diretamente (Cookie, User-Agent, Referer, Range...), por isso
    // eles chegam como JSON dentro de X-Ytdlp-Headers.
    let headers;
    try {
      const parsed = JSON.parse(request.headers.get('X-Ytdlp-Headers') ?? '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      headers = new Headers();
      for (const [name, value] of Object.entries(parsed)) {
        if (value === undefined || value === null) continue;
        headers.append(name, String(value));
      }
    } catch {
      return refuse(400, 'Invalid X-Ytdlp-Headers', cors);
    }

    // O runtime do Worker negocia e decodifica a compressão sozinho.
    headers.delete('accept-encoding');
    // Deixa o fetch do Worker definir o Host a partir do destino.
    headers.delete('host');
    // O tamanho do corpo é o da requisição original (streaming sem alteração).
    const length = request.headers.get('Content-Length');
    if (length && request.body) headers.set('Content-Length', length);

    const hasBody = request.method !== 'GET' && request.method !== 'HEAD' && request.body !== null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROXY_TIMEOUT_MS);

    let upstream;
    try {
      upstream = await fetch(target.href, {
        method: request.method,
        headers,
        body: hasBody ? request.body : undefined,
        // Required by Node's fetch for streamed bodies; ignored by Workers.
        duplex: 'half',
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch (cause) {
      clearTimeout(timer);
      const detail = cause?.name === 'AbortError' ? 'Upstream timed out' : `Upstream fetch failed: ${cause?.message ?? cause}`;
      return refuse(502, detail, cors);
    }
    clearTimeout(timer);

    // YouTube answers flagged IPs with a redirect to Google's "sorry" CAPTCHA.
    // Surface that as HTTP 429 so yt-dlp reports a rate limit/bot check (and
    // the app retries with other player clients) instead of a blocked domain.
    if (upstream.status >= 300 && upstream.status < 400) {
      const location = upstream.headers.get('location');
      if (location) {
        try {
          const redirect = new URL(location, target);
          if (/(^|\.)google\.com$/i.test(redirect.hostname) && /^\/sorry(?:\/|$)/.test(redirect.pathname)) {
            try {
              await upstream.body?.cancel();
            } catch {
              /* body already consumed or empty */
            }
            return new Response("Sign in to confirm you're not a bot. YouTube flagged this proxy IP.\n", {
              status: 200,
              headers: {
                ...cors,
                'Cache-Control': 'no-store',
                'Content-Type': 'text/plain; charset=utf-8',
                'X-Ytdlp-Status': '429',
                'X-Ytdlp-Reason': 'Too Many Requests',
                'X-Ytdlp-Response-Headers': asciiJson([['content-type', 'text/plain; charset=utf-8']]),
              },
            });
          }
        } catch {
          /* relative or malformed Location: relay it as-is */
        }
      }
    }

    // O corpo é repassado como stream (sem await upstream.arrayBuffer()), então
    // downloads grandes e respostas 206 parcial (Range) fluem sem buffer.
    const responseHeaders = {
      ...cors,
      'Cache-Control': 'no-store',
      'X-Ytdlp-Status': String(upstream.status),
      'X-Ytdlp-Reason': asciiHeader(upstream.statusText),
      'X-Ytdlp-Response-Headers': asciiJson([...upstream.headers]),
    };

    if (upstream.status === 204 || upstream.status === 304) {
      return new Response(null, { status: 200, headers: responseHeaders });
    }

    return new Response(upstream.body, { status: 200, headers: responseHeaders });
  },
};
