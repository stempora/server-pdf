const assert = require('node:assert/strict');
const test = require('node:test');
const {
  createNetworkGuard,
  isBlockedAddress,
  parseAllowedHosts,
  UrlNotAllowedError
} = require('../network-guard');

test('private, loopback, link-local and mapped addresses are blocked', () => {
  for (const address of [
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254',
    '100.64.0.1', '0.0.0.0', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1',
    '::ffff:7f00:1', '[::1]'
  ]) {
    assert.equal(isBlockedAddress(address), true, address);
  }
  for (const address of ['93.184.216.34', '8.8.8.8', '2606:4700::1111', 'example.com']) {
    assert.equal(isBlockedAddress(address), false, address);
  }
});

test('guard rejects blocked URLs and accepts public or allow-listed hosts', async () => {
  const lookups = [];
  const guard = createNetworkGuard({
    allowedHosts: parseAllowedHosts('intranet.local, *.corp.example'),
    lookup: async hostname => {
      lookups.push(hostname);
      if (hostname === 'public.example') return [{ address: '93.184.216.34', family: 4 }];
      if (hostname === 'rebind.example') {
        return [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }];
      }
      if (hostname === 'missing.example') throw Object.assign(new Error('nope'), { code: 'ENOTFOUND' });
      return [{ address: '127.0.0.1', family: 4 }];
    }
  });

  for (const url of [
    'http://127.0.0.1:8214/health', 'http://2130706433/', 'http://[::1]/',
    'http://169.254.169.254/latest/meta-data/', 'http://localhost/',
    'https://rebind.example/', 'https://missing.example/', 'file:///etc/passwd',
    'ftp://public.example/', 'chrome://version', 'not a url'
  ]) {
    await assert.rejects(guard.assertAllowed(url), UrlNotAllowedError, url);
  }
  for (const url of [
    'https://public.example/page', 'http://intranet.local/', 'https://app.corp.example/x',
    'data:text/html,hi', 'about:blank', 'blob:https://public.example/uuid', 'wss://public.example/'
  ]) {
    await guard.assertAllowed(url);
  }
  await assert.rejects(guard.assertAllowed('https://corp.example/'), UrlNotAllowedError);
  const before = lookups.filter(name => name === 'public.example').length;
  await guard.assertAllowed('https://public.example/other');
  assert.equal(lookups.filter(name => name === 'public.example').length, before, 'DNS answer is cached');
});

test('disabled guard still refuses non-web protocols', async () => {
  const guard = createNetworkGuard({ enabled: false, lookup: async () => [] });
  await guard.assertAllowed('http://127.0.0.1/');
  await assert.rejects(guard.assertAllowed('file:///etc/passwd'), UrlNotAllowedError);
});
