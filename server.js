const express = require('express');
const cheerio = require('cheerio');
const morgan = require('morgan');
const { URL } = require('url');
const http = require('http');
const https = require('https');

const app = express();
const PORT = process.env.PORT || 10000;

app.use(morgan('tiny'));
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(express.static('public', { index: false }));

function resolveUrl(base, href) {
  try {
    return new URL(href, base).toString();
  } catch (e) {
    return null;
  }
}

function isBlockedUrl(u) {
  if (!u) return true;
  const low = u.toLowerCase();
  if (
    low.startsWith('http://127.') ||
    low.startsWith('http://localhost') ||
    low.startsWith('http://0.0.0.0') ||
    low.includes('169.254.169.254') ||
    low.startsWith('http://169.254.')
  ) {
    return true;
  }
  return false;
}

function proxyRequest(rawUrl, method = 'GET', headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(rawUrl);
    } catch (err) {
      return reject(err);
    }
    const lib = u.protocol === 'https:' ? https : http;

    const opts = {
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + (u.search || ''),
      method: method,
      headers: headers,
    };
    opts.headers['connection'] = 'close';

    const req = lib.request(opts, (res) => {
      const statusCode = res.statusCode;
      const respHeaders = res.headers;

      let chunks = [];
      res.on('data', (chunk) => {
        chunks.push(Buffer.from(chunk));
      });
      res.on('end', () => {
        const bodyBuf = Buffer.concat(chunks);
        resolve({ statusCode, headers: respHeaders, body: bodyBuf });
      });
    });

    req.on('error', (err) => {
      reject(err);
    });

    if (body && method !== 'GET' && method !== 'HEAD') {
      if (Buffer.isBuffer(body) || typeof body === 'string') {
        req.write(body);
      } else if (typeof body === 'object') {
        const params = new URLSearchParams(body).toString();
        req.write(params);
      }
    }

    req.end();
  });
}

async function handleProxy(rawUrl, req, res) {
  if (!rawUrl) {
    res.status(400).send('Missing url');
    return;
  }
  if (isBlockedUrl(rawUrl)) {
    res.status(400).send('Blocked URL');
    return;
  }
  try {
    const headers = {};
    if (req.headers['user-agent']) headers['user-agent'] = req.headers['user-agent'];
    if (req.headers['accept']) headers['accept'] = req.headers['accept'];

    const resp = await proxyRequest(rawUrl, 'GET', headers, null);

    const contentType = resp.headers['content-type'];
    if (contentType && contentType.includes('text/html')) {
      // if HTML, rewrite links
      const html = resp.body.toString('utf8');
      const $ = cheerio.load(html);
      const baseUrl = rawUrl;

      // rewrite <a>
      $('a').each((i, el) => {
        const href = $(el).attr('href');
        if (!href) return;
        const resolved = resolveUrl(baseUrl, href);
        if (!resolved) return;
        if (resolved.startsWith('javascript:') || resolved.startsWith('mailto:')) return;
        $(el).attr('href', `/fetch?url=${encodeURIComponent(resolved)}`);
        $(el).attr('target', '_self');
      });
      // rewrite img
      $('img').each((i, el) => {
        const src = $(el).attr('src');
        if (!src) return;
        const resolved = resolveUrl(baseUrl, src);
        if (resolved) $(el).attr('src', `/fetch?url=${encodeURIComponent(resolved)}`);
      });
      // rewrite CSS links
      $("link[rel='stylesheet']").each((i, el) => {
        const href = $(el).attr('href');
        if (!href) return;
        const resolved = resolveUrl(baseUrl, href);
        if (resolved) $(el).attr('href', `/fetch?url=${encodeURIComponent(resolved)}`);
      });
      // rewrite script src
      $('script').each((i, el) => {
        const src = $(el).attr('src');
        if (!src) return;
        const resolved = resolveUrl(baseUrl, src);
        if (resolved) $(el).attr('src', `/fetch?url=${encodeURIComponent(resolved)}`);
      });

      res.set('Content-Type', 'text/html');
      return res.status(resp.statusCode).send($.html());
    }

    // for non-HTML types, just stream or send buffer
    if (contentType) {
      res.set('Content-Type', contentType);
    }
    const allowed = ['cache-control', 'content-length', 'last-modified', 'etag'];
    for (let key of Object.keys(resp.headers)) {
      if (allowed.includes(key.toLowerCase())) {
        res.set(key, resp.headers[key]);
      }
    }
    return res.status(resp.statusCode).send(resp.body);
  } catch (err) {
    console.error('Proxy error:', err && err.stack ? err.stack : err);
    res.status(500).send('Proxy fetch error');
  }
}

app.get('/', (req, res) => {
  res.sendFile('index.html', { root: 'public' });
});

app.get('/search', (req, res) => {
  const q = req.query.q;
  if (!q) return res.redirect('/');
  const ddg = `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(q)}`;
  return handleProxy(ddg, req, res);
});

app.all('/fetch', (req, res) => {
  const raw = req.query.url;
  // For GET
  if (req.method === 'GET') {
    return handleProxy(raw, req, res);
  }
  // For POST (forms)
  if (req.method === 'POST') {
    const headers = {};
    if (req.is('application/json')) {
      headers['content-type'] = 'application/json';
    }
    return proxyRequest(raw, 'POST', headers, req.body)
      .then(resp => {
        if (resp.headers['content-type']) {
          res.set('Content-Type', resp.headers['content-type']);
        }
        return res.status(resp.statusCode).send(resp.body);
      })
      .catch(err => {
        console.error('Fetch POST error:', err && err.stack ? err.stack : err);
        res.status(500).send('Error proxying POST');
      });
  }
  // fallback
  return handleProxy(raw, req, res);
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Proxy listening on port ${PORT}`);
});
