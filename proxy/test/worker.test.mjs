import assert from 'node:assert/strict';
import { test } from 'node:test';

import worker, { isAllowedHost, isOriginAllowed } from '../src/worker.js';

const ORIGIN = 'https://frontend.example';
const KEY = 'chave-super-secreta-de-teste';
const ENV = {
  ALLOWED_ORIGINS: `${ORIGIN},http://localhost:5173,http://localhost:*`,
  ACCESS_KEY: KEY,
};

const proxyUrl = (target) => `https://proxy.example/?url=${encodeURIComponent(target)}`;

function proxyRequest(target, { method = 'GET', origin = ORIGIN, key = KEY, headers, body } = {}) {
  const requestHeaders = new Headers();
  if (origin) requestHeaders.set('Origin', origin);
  if (key) requestHeaders.set('X-Ytdlp-Key', key);
  if (headers) requestHeaders.set('X-Ytdlp-Headers', JSON.stringify(headers));
  return new Request(proxyUrl(target), { method, headers: requestHeaders, body });
}

async function withFetch(implementation, fn) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init) => {
    calls.push({ input: String(input), init });
    return implementation(String(input), init);
  };
  try {
    await fn(calls);
  } finally {
    globalThis.fetch = original;
  }
}

test('isAllowedHost aceita apenas domínios do YouTube/Google Video', () => {
  for (const host of [
    'youtube.com',
    'www.youtube.com',
    'm.youtube.com',
    'music.youtube.com',
    'youtu.be',
    'www.youtube-nocookie.com',
    'rr1---sn-abc.googlevideo.com',
    'redirector.googlevideo.com',
    'WWW.YOUTUBE.COM',
  ]) {
    assert.equal(isAllowedHost(host), true, host);
  }
  for (const host of [
    'evil.com',
    'youtube.com.evil.com',
    'evil-youtube.com',
    'notyoutube.com',
    'youtube.com.br',
    'googlevideo.com.evil.net',
    'localhost',
    '127.0.0.1',
    'youtube.com@evil.com',
    '',
    'youtube.com..',
  ]) {
    assert.equal(isAllowedHost(host), false, host);
  }
});

test('isOriginAllowed exige origem exata e recusa curinga total', () => {
  const patterns = ['https://frontend.example', 'http://localhost:*'];
  assert.equal(isOriginAllowed('https://frontend.example', patterns), true);
  assert.equal(isOriginAllowed('http://localhost:5173', patterns), true);
  assert.equal(isOriginAllowed('http://localhost:99999', patterns), true);
  assert.equal(isOriginAllowed('https://frontend.example.evil.com', patterns), false);
  assert.equal(isOriginAllowed('http://frontend.example', patterns), false);
  assert.equal(isOriginAllowed('', patterns), false);
  assert.equal(isOriginAllowed('https://frontend.example', ['*']), false);
});

test('preflight do frontend permitido devolve CORS e os cabeçalhos esperados', async () => {
  const response = await worker.fetch(
    new Request(proxyUrl('https://www.youtube.com/watch?v=x'), {
      method: 'OPTIONS',
      headers: {
        Origin: ORIGIN,
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'x-ytdlp-headers, x-ytdlp-key',
      },
    }),
    ENV,
  );
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  assert.equal(response.headers.get('Access-Control-Allow-Headers'), 'X-Ytdlp-Headers, X-Ytdlp-Key');
  assert.match(response.headers.get('Access-Control-Expose-Headers'), /X-Ytdlp-Status/);
  assert.equal(response.headers.get('Vary'), 'Origin');
});

test('origem não permitida (ou ausente) é recusada sem cabeçalho CORS', async () => {
  for (const origin of ['https://outro.example', '', null]) {
    const response = await worker.fetch(proxyRequest('https://www.youtube.com/watch?v=x', { origin }), ENV);
    assert.equal(response.status, 403);
    assert.equal(await response.text(), 'Origin not allowed');
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), null);
  }
});

test('exige chave configurada e chave correta', async () => {
  const notConfigured = await worker.fetch(proxyRequest('https://www.youtube.com/watch?v=x'), {
    ALLOWED_ORIGINS: ORIGIN,
  });
  assert.equal(notConfigured.status, 403);
  assert.match(await notConfigured.text(), /not configured/);

  for (const key of ['', 'errada', KEY + 'x', KEY.slice(0, -1)]) {
    const response = await worker.fetch(proxyRequest('https://www.youtube.com/watch?v=x', { key }), ENV);
    assert.equal(response.status, 403);
    assert.equal(await response.text(), 'Invalid access key');
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  }
});

test('bloqueia destinos fora do YouTube, http, credenciais e portas não padrão', async () => {
  await withFetch(async () => new Response('não deveria ser chamado'), async (calls) => {
    const cases = [
      ['https://evil.com/x', 403, 'Target domain not allowed'],
      ['https://youtube.com.evil.com/x', 403, 'Target domain not allowed'],
      ['https://evil-youtube.com/x', 403, 'Target domain not allowed'],
      ['http://www.youtube.com/x', 403, 'Only https targets are allowed'],
      // O parser entende isto como usuário "www.youtube.com" no host evil.com;
      // a checagem de credenciais vem antes e recusa do mesmo jeito.
      ['https://www.youtube.com@evil.com/x', 403, 'Credentials in target URL are not allowed'],
      ['https://user:pass@www.youtube.com/x', 403, 'Credentials in target URL are not allowed'],
      ['https://www.youtube.com:8443/x', 403, 'Only the default HTTPS port is allowed'],
      ['ftp://www.youtube.com/x', 403, 'Only https targets are allowed'],
      ['https://www.google.com/sorry/index?continue=https://www.youtube.com/', 403, 'Target domain not allowed'],
      ['https://www.google.com/search?q=youtube', 403, 'Target domain not allowed'],
      ['not a url', 400, 'Invalid url parameter'],
    ];
    for (const [target, status, message] of cases) {
      const response = await worker.fetch(proxyRequest(target), ENV);
      assert.equal(response.status, status, target);
      assert.equal(await response.text(), message, target);
    }
    const missing = await worker.fetch(
      new Request('https://proxy.example/', { headers: { Origin: ORIGIN, 'X-Ytdlp-Key': KEY } }),
      ENV,
    );
    assert.equal(missing.status, 400);
    assert.equal(await missing.text(), 'Missing url parameter');
    assert.equal(calls.length, 0);
  });
});

test('transforma o redirecionamento para google.com/sorry em 429 (bot check)', async () => {
  await withFetch(
    async () =>
      new Response(null, {
        status: 302,
        headers: { Location: 'https://www.google.com/sorry/index?continue=https://www.youtube.com/watch%3Fv%3Dx' },
      }),
    async () => {
      const response = await worker.fetch(proxyRequest('https://www.youtube.com/watch?v=x'), ENV);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('X-Ytdlp-Status'), '429');
      assert.equal(response.headers.get('X-Ytdlp-Reason'), 'Too Many Requests');
      assert.equal(response.headers.get('Access-Control-Allow-Origin'), ORIGIN);
      assert.match(await response.text(), /Sign in to confirm you're not a bot/);
    },
  );
});

test('repassa streaming, status, cabeçalhos e Range sem bufferizar', async () => {
  const chunks = [new TextEncoder().encode('primeiro-'), new TextEncoder().encode('segundo')];
  await withFetch(
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
            controller.close();
          },
        }),
        {
          status: 206,
          statusText: 'Partial Content',
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Range': 'bytes 0-14/1000',
            'Content-Length': '15',
            'Accept-Ranges': 'bytes',
            'Set-Cookie': 'SID=abc; Path=/; HttpOnly',
          },
        },
      ),
    async (calls) => {
      const target = 'https://rr1---sn-abc.googlevideo.com/videoplayback?id=1&range=0-14';
      const response = await worker.fetch(
        proxyRequest(target, {
          headers: {
            Range: 'bytes=0-14',
            Cookie: 'SID=abc',
            'User-Agent': 'Mozilla/5.0 teste',
            Referer: 'https://www.youtube.com/',
            'Accept-Encoding': 'gzip, br',
            Host: 'host-errado.example',
          },
        }),
        ENV,
      );

      assert.equal(response.status, 200, 'o status real vai em X-Ytdlp-Status');
      assert.equal(response.headers.get('X-Ytdlp-Status'), '206');
      assert.equal(response.headers.get('X-Ytdlp-Reason'), 'Partial Content');
      assert.equal(response.headers.get('Access-Control-Allow-Origin'), ORIGIN);
      assert.match(response.headers.get('Access-Control-Expose-Headers'), /X-Ytdlp-Response-Headers/);

      const upstreamHeaders = new Map(JSON.parse(response.headers.get('X-Ytdlp-Response-Headers')));
      assert.equal(upstreamHeaders.get('content-range'), 'bytes 0-14/1000');
      assert.equal(upstreamHeaders.get('content-type'), 'video/mp4');
      assert.match(upstreamHeaders.get('set-cookie'), /SID=abc/);

      assert.equal(calls.length, 1);
      const call = calls[0];
      assert.equal(call.input, target);
      assert.equal(call.init.method, 'GET');
      assert.equal(call.init.redirect, 'manual');
      assert.ok(call.init.body === undefined);
      assert.equal(call.init.headers.get('range'), 'bytes=0-14');
      assert.equal(call.init.headers.get('cookie'), 'SID=abc');
      assert.equal(call.init.headers.get('user-agent'), 'Mozilla/5.0 teste');
      assert.equal(call.init.headers.get('referer'), 'https://www.youtube.com/');
      assert.equal(call.init.headers.get('accept-encoding'), null, 'compressão é negociada pelo runtime');
      assert.equal(call.init.headers.get('host'), null);

      assert.equal(await response.text(), 'primeiro-segundo');
    },
  );
});

test('redirecionamentos não são seguidos e voltam com o status original', async () => {
  await withFetch(
    async () =>
      new Response(null, {
        status: 302,
        headers: { Location: 'https://www.youtube.com/watch?v=abc', 'Set-Cookie': 'A=1' },
      }),
    async () => {
      const response = await worker.fetch(proxyRequest('https://youtu.be/abc'), ENV);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('X-Ytdlp-Status'), '302');
      const upstreamHeaders = new Map(JSON.parse(response.headers.get('X-Ytdlp-Response-Headers')));
      assert.equal(upstreamHeaders.get('location'), 'https://www.youtube.com/watch?v=abc');
      assert.equal(upstreamHeaders.get('set-cookie'), 'A=1');
      assert.equal(await response.text(), '');
    },
  );
});

test('repassa POST com corpo e método', async () => {
  await withFetch(
    async (url, init) => {
      assert.equal(init.method, 'POST');
      assert.equal(init.headers.get('content-type'), 'application/json');
      assert.equal(init.headers.get('content-length'), '13');
      assert.equal(await new Response(init.body).text(), '{"a":"bcd"}');
      return new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
    async () => {
      const response = await worker.fetch(
        proxyRequest('https://www.youtube.com/youtubei/v1/player', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': '13' },
          body: '{"a":"bcd"}',
        }),
        ENV,
      );
      assert.equal(response.headers.get('X-Ytdlp-Status'), '200');
      assert.equal(await response.text(), '{"ok":true}');
    },
  );
});

test('cabeçalhos inválidos e falha no fetch do destino devolvem erros claros', async () => {
  const badHeaders = await worker.fetch(
    new Request(proxyUrl('https://www.youtube.com/'), {
      headers: { Origin: ORIGIN, 'X-Ytdlp-Key': KEY, 'X-Ytdlp-Headers': 'isto não é json' },
    }),
    ENV,
  );
  assert.equal(badHeaders.status, 400);
  assert.equal(await badHeaders.text(), 'Invalid X-Ytdlp-Headers');

  const arrayHeaders = await worker.fetch(
    new Request(proxyUrl('https://www.youtube.com/'), {
      headers: { Origin: ORIGIN, 'X-Ytdlp-Key': KEY, 'X-Ytdlp-Headers': '["Range"]' },
    }),
    ENV,
  );
  assert.equal(arrayHeaders.status, 400);

  await withFetch(
    async () => {
      throw new TypeError('fetch failed');
    },
    async () => {
      const response = await worker.fetch(proxyRequest('https://www.youtube.com/watch?v=x'), ENV);
      assert.equal(response.status, 502);
      assert.equal(response.headers.get('Access-Control-Allow-Origin'), ORIGIN);
      assert.match(await response.text(), /^Upstream fetch failed: fetch failed$/);
      assert.equal(response.headers.get('X-Ytdlp-Status'), null);
    },
  );
});

test('método não permitido é recusado', async () => {
  const response = await worker.fetch(proxyRequest('https://www.youtube.com/watch?v=x', { method: 'PUT' }), ENV);
  assert.equal(response.status, 405);
  assert.equal(await response.text(), 'Method not allowed');
});
