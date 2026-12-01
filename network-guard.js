'use strict';

const dns = require('node:dns');
const net = require('node:net');

// Address ranges a rendered page must never reach unless the host is explicitly allowed:
// loopback, private networks, link-local (cloud metadata), CGNAT, multicast and reserved space.
const BLOCKED_RANGES = [
  ['0.0.0.0', 8, 'ipv4'],
  ['10.0.0.0', 8, 'ipv4'],
  ['100.64.0.0', 10, 'ipv4'],
  ['127.0.0.0', 8, 'ipv4'],
  ['169.254.0.0', 16, 'ipv4'],
  ['172.16.0.0', 12, 'ipv4'],
  ['192.0.0.0', 24, 'ipv4'],
  ['192.0.2.0', 24, 'ipv4'],
  ['192.168.0.0', 16, 'ipv4'],
  ['198.18.0.0', 15, 'ipv4'],
  ['198.51.100.0', 24, 'ipv4'],
  ['203.0.113.0', 24, 'ipv4'],
  ['224.0.0.0', 4, 'ipv4'],
  ['240.0.0.0', 4, 'ipv4'],
  ['::', 128, 'ipv6'],
  ['::1', 128, 'ipv6'],
  ['64:ff9b::', 96, 'ipv6'],
  ['100::', 64, 'ipv6'],
  ['2001:db8::', 32, 'ipv6'],
  ['fc00::', 7, 'ipv6'],
  ['fe80::', 10, 'ipv6'],
  ['ff00::', 8, 'ipv6']
];

const blockList = new net.BlockList();
for (const [address, prefix, family] of BLOCKED_RANGES) {
  blockList.addSubnet(address, prefix, family);
}

const PASSTHROUGH_PROTOCOLS = new Set(['data:', 'blob:', 'about:']);
const NETWORK_PROTOCOLS = new Set(['http:', 'https:', 'ws:', 'wss:']);

class UrlNotAllowedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UrlNotAllowedError';
  }
}

function normalizeHostname(hostname) {
  return String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

function isBlockedAddress(address) {
  const normalized = normalizeHostname(address);
  const family = net.isIP(normalized);
  if (family === 0) return false;
  if (family === 6) {
    // IPv4-mapped IPv6 (::ffff:127.0.0.1) must be judged as the IPv4 address it maps to.
    const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return blockList.check(mapped[1], 'ipv4');
    const mappedHex = normalized.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
      const high = parseInt(mappedHex[1], 16);
      const low = parseInt(mappedHex[2], 16);
      return blockList.check(
        `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`,
        'ipv4'
      );
    }
    return blockList.check(normalized, 'ipv6');
  }
  return blockList.check(normalized, 'ipv4');
}

function parseAllowedHosts(value) {
  return String(value || '')
    .split(',')
    .map(item => normalizeHostname(item.trim()))
    .filter(Boolean);
}

function hostMatches(hostname, pattern) {
  if (pattern.startsWith('*.')) {
    const suffix = pattern.slice(1);
    return hostname.endsWith(suffix) && hostname.length > suffix.length;
  }
  return hostname === pattern;
}

function createNetworkGuard(options = {}) {
  const enabled = options.enabled !== false;
  const allowedHosts = options.allowedHosts || [];
  const lookup = options.lookup || ((hostname) =>
    dns.promises.lookup(hostname, { all: true, verbatim: true }));
  const cacheTtlMs = options.cacheTtlMs ?? 30000;
  const maxCacheEntries = options.maxCacheEntries ?? 1000;
  const cache = new Map();

  function isAllowedHost(hostname) {
    return allowedHosts.some(pattern => hostMatches(hostname, pattern));
  }

  async function resolve(hostname) {
    const cached = cache.get(hostname);
    if (cached && cached.expiresAt > Date.now()) return cached.addresses;
    const records = await lookup(hostname);
    const addresses = records.map(record => record.address);
    if (cache.size >= maxCacheEntries) cache.delete(cache.keys().next().value);
    cache.set(hostname, { addresses, expiresAt: Date.now() + cacheTtlMs });
    return addresses;
  }

  // Resolves with nothing when the URL may be loaded; rejects with UrlNotAllowedError otherwise.
  async function assertAllowed(value) {
    let parsed;
    try {
      parsed = new URL(value);
    } catch (_error) {
      throw new UrlNotAllowedError('Invalid URL');
    }
    if (PASSTHROUGH_PROTOCOLS.has(parsed.protocol)) return;
    if (!NETWORK_PROTOCOLS.has(parsed.protocol)) {
      throw new UrlNotAllowedError(`Protocol ${parsed.protocol} is not allowed`);
    }
    if (!enabled) return;

    const hostname = normalizeHostname(parsed.hostname);
    if (isAllowedHost(hostname)) return;
    if (net.isIP(hostname)) {
      if (isBlockedAddress(hostname)) {
        throw new UrlNotAllowedError('Destination address is not allowed');
      }
      return;
    }

    let addresses;
    try {
      addresses = await resolve(hostname);
    } catch (_error) {
      throw new UrlNotAllowedError(`Host ${hostname} could not be resolved`);
    }
    if (addresses.length === 0 || addresses.some(isBlockedAddress)) {
      throw new UrlNotAllowedError('Destination address is not allowed');
    }
  }

  return { assertAllowed, enabled, allowedHosts };
}

module.exports = {
  createNetworkGuard,
  isBlockedAddress,
  parseAllowedHosts,
  UrlNotAllowedError
};
