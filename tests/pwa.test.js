// PWA：manifest / 图标 / service worker / /app 前缀作用域所需的相对路径与响应头
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

function pngSize(buf) {
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG signature');
  return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
}

async function waitHealth(base, child) {
  const started = Date.now();
  while (Date.now() - started < 10000) {
    if (child.exitCode !== null) throw new Error('server exited ' + child.exitCode);
    try {
      const r = await fetch(base + '/api/health');
      if (r.ok) return;
    } catch (e) { /* retry */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server health timeout');
}

test('PWA files: manifest, icons and service worker are installable-shaped', () => {
  const pub = path.join(__dirname, '..', 'public');
  const manifest = JSON.parse(fs.readFileSync(path.join(pub, 'manifest.webmanifest'), 'utf8'));
  assert.equal(manifest.name, '创作工作台');
  assert.equal(manifest.short_name, '创作工作台');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.start_url, '.');
  assert.equal(manifest.scope, '.');
  assert.equal(manifest.theme_color, '#0a0a0c');
  assert.equal(manifest.background_color, '#0a0a0c');
  const bySize = Object.fromEntries(manifest.icons.map((i) => [i.sizes + ':' + i.purpose, i]));
  assert.ok(bySize['192x192:any']);
  assert.ok(bySize['512x512:any']);
  assert.ok(bySize['512x512:maskable']);
  assert.deepEqual(pngSize(fs.readFileSync(path.join(pub, 'icons', 'icon-192.png'))), [192, 192]);
  assert.deepEqual(pngSize(fs.readFileSync(path.join(pub, 'icons', 'icon-512.png'))), [512, 512]);
  assert.deepEqual(pngSize(fs.readFileSync(path.join(pub, 'icons', 'maskable-512.png'))), [512, 512]);
  assert.deepEqual(pngSize(fs.readFileSync(path.join(pub, 'icons', 'apple-touch-icon.png'))), [180, 180]);
  const sw = fs.readFileSync(path.join(pub, 'sw.js'), 'utf8');
  assert.match(sw, /cache\.addAll\(SHELL\)/);
  assert.match(sw, /url\.pathname\.includes\('\/api\/'\)/);
  assert.match(sw, /req\.mode === 'navigate'/);
  assert.match(sw, /caches\.match\('\.\/'\)/);
  const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
  assert.match(html, /<link rel="manifest" href="manifest\.webmanifest">/);
  assert.match(html, /navigator\.serviceWorker\.register\('sw\.js'\)/);
  assert.match(html, /<meta name="theme-color" content="#0a0a0c">/);
});

test('PWA HTTP: shell assets served with correct types and cache headers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-pwa-'));
  const port = 36000 + (process.pid % 1000);
  const base = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: Object.assign({}, process.env, { PORT: String(port), DATA_DIR: dir }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    await waitHealth(base, child);
    const manifestRes = await fetch(base + '/manifest.webmanifest');
    assert.equal(manifestRes.status, 200);
    assert.match(manifestRes.headers.get('content-type') || '', /application\/manifest\+json/);
    assert.equal(manifestRes.headers.get('cache-control'), 'no-cache');
    const manifest = await manifestRes.json();
    assert.equal(manifest.display, 'standalone');

    const swRes = await fetch(base + '/sw.js');
    assert.equal(swRes.status, 200);
    assert.match(swRes.headers.get('content-type') || '', /text\/javascript/);
    assert.equal(swRes.headers.get('cache-control'), 'no-cache');
    assert.equal(swRes.headers.get('service-worker-allowed'), '/');

    for (const name of ['icon-192.png', 'icon-512.png', 'maskable-512.png', 'apple-touch-icon.png']) {
      const r = await fetch(base + '/icons/' + name);
      assert.equal(r.status, 200, name);
      assert.match(r.headers.get('content-type') || '', /image\/png/);
      assert.ok((await r.arrayBuffer()).byteLength > 500, name + ' has content');
    }
    const bad = await fetch(base + '/icons/../server.js');
    assert.notEqual(bad.status, 200, 'icon route does not escape public/icons');
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 150));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
