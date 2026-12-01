const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');

async function unusedPort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => listener.listen(0, '127.0.0.1', resolve).once('error', reject));
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  return port;
}

async function startServer(t, overrides = {}, setup = () => {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'server-pdf-features-'));
  const port = await unusedPort();
  const stateFile = path.join(directory, 'mock-state.json');
  fs.writeFileSync(path.join(directory, 'apikeys.json'), '["key-a","key-b"]');
  fs.writeFileSync(path.join(directory, 'master-key.json'), '{"key":"master"}');
  fs.mkdirSync(path.join(directory, 'logs'));
  setup(directory);
  const child = spawn(process.execPath, [
    '-r', path.join(root, 'test-support', 'mock-puppeteer.js'), path.join(root, 'server.js')
  ], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port),
      API_KEYS_FILE: path.join(directory, 'apikeys.json'),
      MASTER_KEY_FILE: path.join(directory, 'master-key.json'),
      API_KEY_METADATA_FILE: path.join(directory, 'api-key-metadata.json'),
      LOG_DIR: path.join(directory, 'logs'),
      MOCK_PUPPETEER_STATE_FILE: stateFile,
      RENDER_DELAY_MS: '0',
      PDF_ALLOWED_HOSTS: 'example.com',
      METRICS_ENABLED: 'false',
      ...overrides
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', value => { output += value; });
  child.stderr.on('data', value => { output += value; });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise(resolve => child.once('exit', resolve));
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Server exited early:\n${output}`);
    try { if ((await fetch(`${base}/health`)).ok) break; } catch (_error) {}
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return {
    base,
    directory,
    output: () => output,
    state: () => JSON.parse(fs.readFileSync(stateFile, 'utf8')),
    pdf: (query, key = 'key-a') => fetch(`${base}/pdf?${query}`, { headers: { 'X-API-Key': key } })
  };
}

test('URLs pointing at internal networks are refused before rendering', async t => {
  const server = await startServer(t);
  for (const target of [
    'http://127.0.0.1:8214/health', 'http://169.254.169.254/latest/meta-data/',
    'http://localhost/', 'http://[::1]/', 'http://10.0.0.1/', 'http://2130706433/'
  ]) {
    const response = await server.pdf(`url=${encodeURIComponent(target)}`);
    assert.equal(response.status, 400, target);
    assert.match(await response.text(), /URL not allowed/);
  }
  const events = server.state().events;
  assert.equal(events.some(event => event.type === 'pdf-start'), false);
});

test('allow-listed private hosts and disabled protection keep working', async t => {
  const server = await startServer(t, { PDF_ALLOWED_HOSTS: '127.0.0.1' });
  assert.equal((await server.pdf(`url=${encodeURIComponent('http://127.0.0.1:9/')}`)).status, 200);
  const open = await startServer(t, { PDF_BLOCK_PRIVATE_NETWORKS: 'false' });
  assert.equal((await open.pdf(`url=${encodeURIComponent('http://10.0.0.1/')}`)).status, 200);
});

test('PDF options, filename and POST html are applied', async t => {
  const server = await startServer(t);
  const response = await server.pdf(
    `url=${encodeURIComponent('https://example.com/')}&format=letter&landscape=true&margin=10,5&filename=${encodeURIComponent('Factură 12/2026')}&download=1`
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/pdf');
  assert.equal(response.headers.get('content-disposition'), 'attachment; filename="Factura 12_2026.pdf"');
  let options = server.state().events.filter(event => event.type === 'pdf-options').at(-1).options;
  assert.deepEqual(options, {
    format: 'Letter', landscape: true, printBackground: true,
    margin: { top: '10mm', right: '5mm', bottom: '10mm', left: '5mm' }
  });

  const defaults = await server.pdf(`url=${encodeURIComponent('https://example.com/')}`);
  assert.equal(defaults.headers.get('content-disposition'), 'inline; filename="document.pdf"');
  options = server.state().events.filter(event => event.type === 'pdf-options').at(-1).options;
  assert.deepEqual(options.margin, { top: '20mm', right: '15mm', bottom: '20mm', left: '15mm' });
  assert.equal(options.format, 'A4');

  for (const query of ['format=A9', 'landscape=maybe', 'margin=500', 'margin=1,2,3']) {
    const invalid = await server.pdf(`url=${encodeURIComponent('https://example.com/')}&${query}`);
    assert.equal(invalid.status, 400, query);
  }

  const posted = await fetch(`${server.base}/pdf`, {
    method: 'POST',
    headers: { 'X-API-Key': 'key-a', 'Content-Type': 'application/json' },
    body: JSON.stringify({ html: '<h1>Salut</h1>', format: 'A5', margin: 0 })
  });
  assert.equal(posted.status, 200);
  const events = server.state().events;
  assert.ok(events.some(event => event.type === 'set-content' && event.length === 14));
  assert.equal(events.filter(event => event.type === 'pdf-options').at(-1).options.format, 'A5');

  const unauthenticated = await fetch(`${server.base}/pdf`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"html":"x"}'
  });
  assert.equal(unauthenticated.status, 401);
  const emptyHtml = await fetch(`${server.base}/pdf`, {
    method: 'POST',
    headers: { 'X-API-Key': 'key-a', 'Content-Type': 'application/json' },
    body: JSON.stringify({ html: '' })
  });
  assert.equal(emptyHtml.status, 400);
  const largeHtml = await fetch(`${server.base}/pdf`, {
    method: 'POST',
    headers: { 'X-API-Key': 'key-a', 'Content-Type': 'application/json' },
    body: JSON.stringify({ html: 'x'.repeat(4096) })
  });
  assert.equal(largeHtml.status, 200);
});

test('queued POST requests are answered once a slot frees up', async t => {
  const server = await startServer(t, { MAX_CONCURRENT_REQUESTS: '1' });
  const slow = server.pdf(`url=${encodeURIComponent('https://example.com/?mockDelay=300')}`);
  await new Promise(resolve => setTimeout(resolve, 50));
  const post = body => fetch(`${server.base}/pdf`, {
    method: 'POST',
    headers: { 'X-API-Key': 'key-a', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000)
  });
  const [html, url] = await Promise.all([
    post({ html: '<p>queued</p>' }),
    post({ url: 'https://example.com/' })
  ]);
  assert.equal((await slow).status, 200);
  assert.equal(html.status, 200);
  assert.equal(url.status, 200);
});

test('POST body above MAX_HTML_BYTES is rejected with 413', async t => {
  const server = await startServer(t, { MAX_HTML_BYTES: '2048' });
  const response = await fetch(`${server.base}/pdf`, {
    method: 'POST',
    headers: { 'X-API-Key': 'key-a', 'Content-Type': 'application/json' },
    body: JSON.stringify({ html: 'x'.repeat(4096) })
  });
  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { success: false, error: 'Payload too large' });
});

test('one API key cannot occupy the whole queue', async t => {
  const server = await startServer(t, { MAX_CONCURRENT_REQUESTS: '1', MAX_PENDING_PER_KEY: '2' });
  const slow = `url=${encodeURIComponent('https://example.com/?mockDelay=400')}`;
  const first = server.pdf(slow);
  const second = server.pdf(slow);
  await new Promise(resolve => setTimeout(resolve, 100));
  const third = await server.pdf(slow);
  assert.equal(third.status, 429);
  assert.equal(third.headers.get('retry-after'), '10');
  const otherKey = server.pdf(slow, 'key-b');
  assert.equal((await first).status, 200);
  assert.equal((await second).status, 200);
  assert.equal((await otherKey).status, 200);
  assert.equal((await server.pdf(slow)).status, 200, 'slots are released after completion');
});

test('health hides details without the master key', async t => {
  const server = await startServer(t);
  const publicHealth = await (await fetch(`${server.base}/health`)).json();
  assert.deepEqual(publicHealth, { status: 'ok', browser: 'connected', shuttingDown: false });
  const fullHealth = await (await fetch(`${server.base}/health`, {
    headers: { Authorization: 'Bearer master' }
  })).json();
  assert.equal(fullHealth.status, 'ok');
  assert.equal(typeof fullHealth.version, 'string');
  assert.equal(typeof fullHealth.memory, 'object');
});

test('admin validation errors report the real reason', async t => {
  const server = await startServer(t);
  const headers = { Authorization: 'Bearer master' };
  const badDate = await fetch(`${server.base}/admin/metrics/daily?from=2026-13-01`, { headers });
  assert.equal(badDate.status, 400);
  assert.deepEqual(await badDate.json(), { success: false, error: 'from is not a valid date' });
  const badLimit = await fetch(`${server.base}/admin/metrics?limit=0`, { headers });
  assert.equal(badLimit.status, 400);
  assert.match((await badLimit.json()).error, /limit must be 1-500/);
});

test('query-string API keys can be disabled', async t => {
  const server = await startServer(t, { ALLOW_QUERY_API_KEY: 'false' });
  const target = encodeURIComponent('https://example.com/');
  assert.equal((await fetch(`${server.base}/pdf?apikey=key-a&url=${target}`)).status, 401);
  assert.equal((await server.pdf(`url=${target}`)).status, 200);
});

test('logs older than LOG_RETENTION_DAYS are removed at startup', async t => {
  const old = new Date(Date.now() - 40 * 86400000).toISOString().slice(0, 10);
  const recent = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
  const server = await startServer(t, { LOG_RETENTION_DAYS: '30' }, directory => {
    fs.writeFileSync(path.join(directory, 'logs', `${old}.log`), 'old\n');
    fs.writeFileSync(path.join(directory, 'logs', `${recent}.log`), 'recent\n');
    fs.writeFileSync(path.join(directory, 'logs', 'notes.txt'), 'keep\n');
  });
  const files = fs.readdirSync(path.join(server.directory, 'logs'));
  assert.equal(files.includes(`${old}.log`), false);
  assert.ok(files.includes(`${recent}.log`));
  assert.ok(files.includes('notes.txt'));
});
