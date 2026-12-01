const express = require('express');
const puppeteer = require('puppeteer-core');
const pLimit = require('p-limit');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  KeyStore,
  KeyStoreError,
  isBearerAuthorized,
  readJson
} = require('./key-store');
const { MetricsStore, fingerprintApiKey, emptyMetric } = require('./metrics-store');
const {
  createNetworkGuard,
  parseAllowedHosts,
  UrlNotAllowedError
} = require('./network-guard');

const MAX_CONCURRENT_REQUESTS =
  parseInt(process.env.MAX_CONCURRENT_REQUESTS, 10) || 20;
const MAX_QUEUE_SIZE =
  parseInt(process.env.MAX_QUEUE_SIZE, 10) || 200;
const NAVIGATION_TIMEOUT_MS =
  parseInt(process.env.NAVIGATION_TIMEOUT_MS, 10) || 30000;
const PAGE_TIMEOUT_MS =
  parseInt(process.env.PAGE_TIMEOUT_MS, 10) || 15000;
const FONT_TIMEOUT_MS =
  parseInt(process.env.FONT_TIMEOUT_MS, 10) || 5000;
const RENDER_DELAY_MS =
  parseInt(process.env.RENDER_DELAY_MS, 10) || 250;
const SHUTDOWN_TIMEOUT_MS =
  parseInt(process.env.SHUTDOWN_TIMEOUT_MS, 10) || 15000;

function parseBoundedInteger(name, defaultValue, minimum, maximum) {
  const rawValue = process.env[name];
  if (rawValue === undefined || rawValue === '') {
    return defaultValue;
  }
  const value = Number(rawValue);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(
      `${name} must be an integer between ${minimum} and ${maximum}`
    );
  }
  return value;
}

function parseBoolean(name, defaultValue) {
  const rawValue = process.env[name];
  if (rawValue === undefined || rawValue === '') return defaultValue;
  if (/^(?:1|true|yes|on)$/i.test(rawValue)) return true;
  if (/^(?:0|false|no|off)$/i.test(rawValue)) return false;
  throw new Error(`${name} must be true or false`);
}

function parseTrustProxy(rawValue) {
  if (rawValue === undefined || rawValue === '') return 'loopback';
  if (/^(?:true|false)$/i.test(rawValue)) return rawValue.toLowerCase() === 'true';
  if (/^\d+$/.test(rawValue)) return Number(rawValue);
  return rawValue.split(',').map(item => item.trim()).filter(Boolean);
}

const PDF_REQUEST_TIMEOUT_MS = parseBoundedInteger(
  'PDF_REQUEST_TIMEOUT_MS', 60000, 1000, 300000
);
const BROWSER_MAX_REQUESTS = parseBoundedInteger(
  'BROWSER_MAX_REQUESTS', 5000, 0, 1000000
);
const BROWSER_MAX_UPTIME_SECONDS = parseBoundedInteger(
  'BROWSER_MAX_UPTIME_SECONDS', 21600, 0, 604800
);
const PDF_TIMEOUT_CLEANUP_MS = parseBoundedInteger(
  'PDF_TIMEOUT_CLEANUP_MS', 3000, 100, 30000
);

const API_KEYS_FILE =
  process.env.API_KEYS_FILE || path.join(__dirname, 'apikeys.json');
const MASTER_KEY_FILE =
  process.env.MASTER_KEY_FILE || path.join(__dirname, 'master-key.json');
const API_KEY_METADATA_FILE =
  process.env.API_KEY_METADATA_FILE || path.join(__dirname, 'api-key-metadata.json');
const PORT = parseInt(process.env.PORT, 10) || 8214;
const LOG_DIR =
  process.env.LOG_DIR || path.join(__dirname, 'logs');
const CHROME_PATH =
  process.env.CHROME_PATH || '/usr/bin/google-chrome-stable';
const METRICS_DB_FILE =
  process.env.METRICS_DB_FILE || path.join(__dirname, 'data', 'metrics.sqlite');
const METRICS_ENABLED = !/^(?:0|false|no)$/i.test(process.env.METRICS_ENABLED || 'true');
const METRICS_FLUSH_INTERVAL_MS = parseBoundedInteger(
  'METRICS_FLUSH_INTERVAL_MS', 2000, 100, 60000
);
const METRICS_FLUSH_MAX_EVENTS = parseBoundedInteger(
  'METRICS_FLUSH_MAX_EVENTS', 100, 1, 10000
);
const METRICS_MAX_PENDING_EVENTS = parseBoundedInteger(
  'METRICS_MAX_PENDING_EVENTS', 10000, 100, 1000000
);
const METRICS_QUERY_TIMEOUT_MS = parseBoundedInteger(
  'METRICS_QUERY_TIMEOUT_MS', 1000, 100, 10000
);
// Chrome's sandbox is on unless explicitly disabled (only for hosts where it cannot start).
const CHROME_NO_SANDBOX = parseBoolean('CHROME_NO_SANDBOX', false);
// Kept on by default for compatibility with internal sites using self-signed certificates.
const IGNORE_HTTPS_ERRORS = parseBoolean('IGNORE_HTTPS_ERRORS', true);
// Blocks rendered pages from reaching loopback, private, link-local and reserved addresses.
const PDF_BLOCK_PRIVATE_NETWORKS = parseBoolean('PDF_BLOCK_PRIVATE_NETWORKS', true);
// Hosts that may be rendered even when they resolve to private addresses (e.g. intranet sites).
const PDF_ALLOWED_HOSTS = parseAllowedHosts(process.env.PDF_ALLOWED_HOSTS);
const NETWORK_IDLE_TIMEOUT_MS = parseBoundedInteger(
  'NETWORK_IDLE_TIMEOUT_MS', 10000, 0, 120000
);
const NETWORK_IDLE_TIME_MS = parseBoundedInteger(
  'NETWORK_IDLE_TIME_MS', 500, 0, 10000
);
const LOG_RETENTION_DAYS = parseBoundedInteger(
  'LOG_RETENTION_DAYS', 30, 0, 3650
);
const MAX_PENDING_PER_KEY = parseBoundedInteger(
  'MAX_PENDING_PER_KEY', 100, 0, 1000000
);
const MAX_HTML_BYTES = parseBoundedInteger(
  'MAX_HTML_BYTES', 5 * 1024 * 1024, 1024, 100 * 1024 * 1024
);
const ALLOW_QUERY_API_KEY = parseBoolean('ALLOW_QUERY_API_KEY', true);
const TRUST_PROXY = parseTrustProxy(process.env.TRUST_PROXY);
const networkGuard = createNetworkGuard({
  enabled: PDF_BLOCK_PRIVATE_NETWORKS,
  allowedHosts: PDF_ALLOWED_HOSTS
});

if (!fs.existsSync(LOG_DIR)) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
}

let masterKey;
let keyStore;
const metricsStore = new MetricsStore({
  file: METRICS_DB_FILE,
  enabled: METRICS_ENABLED,
  flushIntervalMs: METRICS_FLUSH_INTERVAL_MS,
  flushMaxEvents: METRICS_FLUSH_MAX_EVENTS,
  maxPendingEvents: METRICS_MAX_PENDING_EVENTS,
  queryTimeoutMs: METRICS_QUERY_TIMEOUT_MS
});

try {
  keyStore = new KeyStore(API_KEYS_FILE, API_KEY_METADATA_FILE);
  const masterKeyDocument = readJson(MASTER_KEY_FILE);

  if (
    !masterKeyDocument ||
    typeof masterKeyDocument.key !== 'string' ||
    masterKeyDocument.key.length === 0
  ) {
    throw new Error('Master key file must contain a non-empty `key` string');
  }

  masterKey = masterKeyDocument.key;
} catch (err) {
  console.error('Failed to load API key configuration:', err.message);
  process.exit(1);
}

const limit = pLimit(MAX_CONCURRENT_REQUESTS);

let browser = null;
let browserLaunchPromise = null;
let browserTransitionPromise = null;
let server = null;
let shuttingDown = false;
let browserLaunchedAt = 0;
let browserProcessedRequests = 0;
let recyclePending = false;
let activePages = 0;
let activePdfOperations = 0;
const queuedPdfRequests = new Set();
const activityWaiters = new Set();

let currentDate = new Date().toISOString().slice(0, 10);
let logStream = openLogStream(currentDate);
const keyPendingCounts = new Map();

function openLogStream(date) {
  const stream = fs.createWriteStream(
    path.join(LOG_DIR, `${date}.log`),
    { flags: 'a' }
  );
  // A full or read-only disk must not crash the PDF service.
  stream.on('error', err => {
    console.error(`[LOG] Write error: ${err.message}`);
  });
  return stream;
}

function removeExpiredLogs(now = new Date()) {
  if (LOG_RETENTION_DAYS <= 0) return;
  const cutoff = new Date(now.getTime() - LOG_RETENTION_DAYS * 86400000)
    .toISOString()
    .slice(0, 10);
  let entries;
  try {
    entries = fs.readdirSync(LOG_DIR);
  } catch (err) {
    console.error(`[LOG] Cannot list ${LOG_DIR}: ${err.message}`);
    return;
  }
  for (const entry of entries) {
    const match = entry.match(/^(\d{4}-\d{2}-\d{2})\.log$/);
    if (!match || match[1] >= cutoff) continue;
    try {
      fs.unlinkSync(path.join(LOG_DIR, entry));
    } catch (err) {
      console.error(`[LOG] Cannot remove ${entry}: ${err.message}`);
    }
  }
}

function sanitizeRequestUrl(originalUrl) {
  try {
    const parsed = new URL(originalUrl, 'http://localhost');

    if (parsed.searchParams.has('apikey')) {
      parsed.searchParams.set('apikey', '[REDACTED]');
    }

    const pathname = parsed.pathname.replace(
      /^(\/admin\/(?:disable|enable|delete)-key\/)[^/]+$/,
      '$1[REDACTED]'
    );

    return `${pathname}${parsed.search}`;
  } catch (_err) {
    return originalUrl.replace(
      /([?&]apikey=)[^&]*/gi,
      '$1[REDACTED]'
    );
  }
}

function logRequest(req, requestId) {
  const now = new Date();
  const timestamp = now.toISOString();
  const today = timestamp.slice(0, 10);

  const ip =
    req.ip ||
    req.socket?.remoteAddress ||
    'unknown';

  const link = sanitizeRequestUrl(req.originalUrl);

  if (today !== currentDate) {
    logStream.end();

    currentDate = today;

    logStream = openLogStream(currentDate);
    removeExpiredLogs(now);
  }

  logStream.write(
    `[${timestamp}] requestId=${requestId} ip=${ip} ${link}\n`
  );
}

// puppeteer-core 25 replaced Browser#isConnected() with the `connected` getter.
function isBrowserConnected(instance) {
  return Boolean(instance?.connected);
}

async function launchBrowser() {
  console.log(`[BROWSER] Launching Chrome from ${CHROME_PATH}`);

  const launchedBrowser = await puppeteer.launch({
    executablePath: CHROME_PATH,

    // Cu IGNORE_HTTPS_ERRORS=true se acceptă certificatele expirate,
    // self-signed sau emise pentru un alt hostname.
    acceptInsecureCerts: IGNORE_HTTPS_ERRORS,

    args: [
      ...(CHROME_NO_SANDBOX
        ? ['--no-sandbox', '--disable-setuid-sandbox']
        : []),
      '--disable-dev-shm-usage',
      ...(IGNORE_HTTPS_ERRORS ? ['--ignore-certificate-errors'] : [])
    ]
  });

  launchedBrowser.on('disconnected', () => {
    console.error('[BROWSER] Chrome disconnected');

    if (browser === launchedBrowser) {
      browser = null;
    }
  });

  browser = launchedBrowser;
  browserLaunchedAt = Date.now();
  browserProcessedRequests = 0;
  recyclePending = false;

  console.log('[BROWSER] Chrome ready');

  return launchedBrowser;
}

function notifyActivityChange() {
  for (const waiter of activityWaiters) {
    waiter();
  }
}

function waitForCondition(predicate) {
  if (predicate()) {
    return Promise.resolve();
  }
  return new Promise(resolve => {
    const check = () => {
      if (!predicate()) return;
      activityWaiters.delete(check);
      resolve();
    };
    activityWaiters.add(check);
  });
}

function settleWithin(promise, timeoutMs) {
  if (timeoutMs <= 0) {
    promise.catch(() => {});
    return Promise.resolve({ settled: false });
  }
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve({ settled: false }), timeoutMs);
    promise.then(
      value => {
        clearTimeout(timer);
        resolve({ settled: true, value });
      },
      error => {
        clearTimeout(timer);
        resolve({ settled: true, error });
      }
    );
  });
}

function remainingUntil(deadline) {
  return Math.max(0, deadline - Date.now());
}

async function closeBrowserInstance(instance) {
  if (!instance) return;
  try {
    if (isBrowserConnected(instance)) {
      await instance.close();
    }
  } catch (err) {
    console.error(`[BROWSER] Close error: ${err.message}`);
  } finally {
    if (browser === instance) {
      browser = null;
    }
  }
}

async function getOrLaunchBrowser() {
  if (browserTransitionPromise) {
    await browserTransitionPromise;
  }
  if (browser && isBrowserConnected(browser)) {
    return browser;
  }
  if (!browserLaunchPromise) {
    browserLaunchPromise = launchBrowser().finally(() => {
      browserLaunchPromise = null;
    });
  }
  return browserLaunchPromise;
}

function browserUptimeLimitReached() {
  return BROWSER_MAX_UPTIME_SECONDS > 0 &&
    browserLaunchedAt > 0 &&
    Date.now() - browserLaunchedAt >= BROWSER_MAX_UPTIME_SECONDS * 1000;
}

function scheduleBrowserRecycle() {
  if (recyclePending || shuttingDown) return;
  recyclePending = true;
  console.log(
    `[BROWSER RECYCLE] Scheduled after ${browserProcessedRequests} requests`
  );
}

function recycleBrowser() {
  if (!recyclePending || shuttingDown) {
    return Promise.resolve(browser);
  }
  if (browserTransitionPromise) {
    return browserTransitionPromise;
  }
  browserTransitionPromise = (async () => {
    await waitForCondition(() => activePages === 0 || shuttingDown);
    if (shuttingDown) return browser;
    const oldBrowser = browser;
    console.log('[BROWSER RECYCLE] Closing old browser');
    await closeBrowserInstance(oldBrowser);
    await launchBrowser();
    console.log('[BROWSER RECYCLE] New browser ready');
    return browser;
  })().finally(() => {
    browserTransitionPromise = null;
  });
  return browserTransitionPromise;
}

async function recoverBrowser(failedBrowser) {
  if (
    browser &&
    browser !== failedBrowser &&
    isBrowserConnected(browser)
  ) {
    return browser;
  }
  if (browserTransitionPromise) {
    return browserTransitionPromise;
  }
  browserTransitionPromise = (async () => {
    console.log('[BROWSER RECOVERY] Relaunching Chrome');
    if (browser === failedBrowser) browser = null;
    await closeBrowserInstance(failedBrowser);
    if (shuttingDown) {
      throw new Error('Service is shutting down');
    }
    await launchBrowser();
    return browser;
  })().finally(() => {
    browserTransitionPromise = null;
  });
  return browserTransitionPromise;
}

async function recycleTimedOutBrowser(affectedBrowser, cleanupDeadline) {
  if (browserTransitionPromise) {
    await settleWithin(
      browserTransitionPromise,
      Math.min(remainingUntil(cleanupDeadline), 250)
    );
  }
  if (affectedBrowser && !isBrowserConnected(affectedBrowser)) {
    const launchResult = await settleWithin(
      getOrLaunchBrowser(),
      remainingUntil(cleanupDeadline)
    );
    return { processStopped: true, browserReady: launchResult.settled && !launchResult.error };
  }
  const chromeProcess = typeof affectedBrowser?.process === 'function'
    ? affectedBrowser.process()
    : null;
  let processStopped = false;
  let killSent = false;

  browserTransitionPromise = (async () => {
    console.log('[PDF TIMEOUT] Invalidating affected browser');
    const closeBudget = Math.min(
      remainingUntil(cleanupDeadline),
      Math.max(50, Math.floor(PDF_TIMEOUT_CLEANUP_MS / 3))
    );
    const closeResult = await settleWithin(
      Promise.resolve().then(() => affectedBrowser?.close()),
      closeBudget
    );
    if (closeResult.settled && !closeResult.error) {
      processStopped = true;
    } else if (chromeProcess && typeof chromeProcess.kill === 'function') {
      console.error('[PDF TIMEOUT] browser.close() timed out; sending SIGKILL');
      try {
        killSent = chromeProcess.kill('SIGKILL') !== false;
        processStopped = killSent;
      } catch (killError) {
        console.error(`[PDF TIMEOUT] SIGKILL failed: ${killError.message}`);
      }
    }
    if (shuttingDown) return browser;
    if (browser === affectedBrowser) browser = null;
    if (browser && isBrowserConnected(browser)) return browser;
    return launchBrowser();
  })().finally(() => {
    browserTransitionPromise = null;
  });
  const transitionResult = await settleWithin(
    browserTransitionPromise,
    remainingUntil(cleanupDeadline)
  );
  browserTransitionPromise.catch(() => {});
  return {
    processStopped,
    killSent,
    browserReady: transitionResult.settled && !transitionResult.error
  };
}

async function getBrowser() {
  if (shuttingDown) {
    throw new Error('Service is shutting down');
  }
  if (browserUptimeLimitReached()) {
    scheduleBrowserRecycle();
  }
  if (recyclePending) {
    await recycleBrowser();
  }
  return getOrLaunchBrowser();
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function validateTargetUrl(value) {
  const parsed = new URL(value);

  if (
    parsed.protocol !== 'http:' &&
    parsed.protocol !== 'https:'
  ) {
    throw new Error(
      'Only http:// and https:// URLs are supported'
    );
  }

  return parsed.toString();
}

const PDF_FORMATS = new Map(
  ['A3', 'A4', 'A5', 'Letter', 'Legal', 'Tabloid'].map(name => [name.toLowerCase(), name])
);

class PdfOptionsError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PdfOptionsError';
  }
}

function firstValue(value) {
  return Array.isArray(value) ? value[0] : value;
}

function parseOptionalBoolean(value, name) {
  value = firstValue(value);
  if (value === undefined || value === null || value === '') return false;
  if (typeof value === 'boolean') return value;
  if (/^(?:1|true|yes)$/i.test(String(value))) return true;
  if (/^(?:0|false|no)$/i.test(String(value))) return false;
  throw new PdfOptionsError(`\`${name}\` must be true or false`);
}

function parseMargin(value) {
  value = firstValue(value);
  const defaults = { top: 20, right: 15, bottom: 20, left: 15 };
  if (value === undefined || value === null || value === '') return defaults;
  const parts = (typeof value === 'number' ? [value] : String(value).split(','))
    .map(part => Number(String(part).trim().replace(/mm$/i, '')));
  if (
    ![1, 2, 4].includes(parts.length) ||
    parts.some(part => !Number.isFinite(part) || part < 0 || part > 100)
  ) {
    throw new PdfOptionsError(
      '`margin` must be 1, 2 or 4 comma-separated values in mm between 0 and 100'
    );
  }
  if (parts.length === 1) {
    return { top: parts[0], right: parts[0], bottom: parts[0], left: parts[0] };
  }
  if (parts.length === 2) {
    return { top: parts[0], right: parts[1], bottom: parts[0], left: parts[1] };
  }
  return { top: parts[0], right: parts[1], bottom: parts[2], left: parts[3] };
}

function sanitizeFilename(value) {
  value = firstValue(value);
  if (value === undefined || value === null || value === '') return 'document.pdf';
  const base = String(value)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\.pdf$/i, '')
    .replace(/[^A-Za-z0-9._ -]+/g, '_')
    .replace(/^[.\s]+/, '')
    .trim()
    .slice(0, 150);
  return `${base || 'document'}.pdf`;
}

function parsePdfOptions(input) {
  const formatValue = firstValue(input.format);
  let format = 'A4';
  if (formatValue !== undefined && formatValue !== null && formatValue !== '') {
    format = PDF_FORMATS.get(String(formatValue).toLowerCase());
    if (!format) {
      throw new PdfOptionsError(
        `\`format\` must be one of ${Array.from(PDF_FORMATS.values()).join(', ')}`
      );
    }
  }
  const margin = parseMargin(input.margin);
  return {
    pdf: {
      format,
      landscape: parseOptionalBoolean(input.landscape, 'landscape'),
      printBackground: true,
      margin: Object.fromEntries(
        Object.entries(margin).map(([side, mm]) => [side, `${mm}mm`])
      )
    },
    filename: sanitizeFilename(input.filename),
    download: parseOptionalBoolean(input.download, 'download')
  };
}

function contentDisposition(filename, download) {
  return `${download ? 'attachment' : 'inline'}; filename="${filename}"`;
}

async function handleInterceptedRequest(request, page, context, requestId) {
  if (request.isInterceptResolutionHandled?.()) return;
  const requestUrl = request.url();
  try {
    await networkGuard.assertAllowed(requestUrl);
  } catch (error) {
    const reason = error instanceof UrlNotAllowedError ? error.message : 'Guard failure';
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
      context.blockedNavigation = reason;
    }
    console.error(
      `[BLOCKED] requestId=${requestId} url=${requestUrl.slice(0, 300)} reason=${reason}`
    );
    await request.abort('blockedbyclient').catch(() => {});
    return;
  }
  await request.continue().catch(() => {});
}

async function waitForPageAssets(page, context, requestId) {
  // Lazy images below the fold would otherwise be missing from the PDF.
  await page.evaluate(() => {
    for (const image of document.querySelectorAll('img[loading="lazy"]')) {
      image.loading = 'eager';
    }
  });
  if (NETWORK_IDLE_TIMEOUT_MS <= 0) return;
  const timeout = Math.min(NETWORK_IDLE_TIMEOUT_MS, remainingUntil(context.deadline));
  if (timeout <= 0) return;
  try {
    await page.waitForNetworkIdle({ idleTime: NETWORK_IDLE_TIME_MS, timeout });
  } catch (error) {
    if (error.name !== 'TimeoutError') throw error;
    console.warn(
      `[PDF] Network still busy after ${timeout} ms; rendering anyway requestId=${requestId}`
    );
  }
}

class PdfRequestTimeoutError extends Error {
  constructor() {
    super(`PDF request exceeded ${PDF_REQUEST_TIMEOUT_MS} ms`);
    this.name = 'TimeoutError';
  }
}

function keyNameFor(apiKey) {
  return keyStore.list().keys.find(item => item.key === apiKey)?.name ?? null;
}

function listKeyMetrics(metric) {
  const value = { ...emptyMetric(), ...(metric || {}) };
  return Object.fromEntries([
    'request_count', 'started_count', 'success_count', 'error_count',
    'timeout_count', 'queue_rejected_count', 'client_aborted_count',
    'validation_error_count', 'average_duration_ms', 'min_duration_ms',
    'max_duration_ms', 'last_used_at', 'last_success_at', 'last_error_at'
  ].map(name => [name, value[name]]));
}

function parseDate(value, name) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) {
    const error = new Error(`${name} must use YYYY-MM-DD`);
    error.status = 400;
    throw error;
  }
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    const error = new Error(`${name} is not a valid date`);
    error.status = 400;
    throw error;
  }
  return date;
}

function metricsDateRange(query) {
  const today = new Date();
  const defaultFrom = new Date(today.getTime() - 30 * 86400000);
  const fromText = query.from || defaultFrom.toISOString().slice(0, 10);
  const toText = query.to || today.toISOString().slice(0, 10);
  const from = parseDate(fromText, 'from');
  const to = parseDate(toText, 'to');
  const days = Math.floor((to - from) / 86400000) + 1;
  if (days < 1 || days > 366) {
    const error = new Error('Date range must contain between 1 and 366 days');
    error.status = 400;
    throw error;
  }
  const fingerprint = query.fingerprint || null;
  if (fingerprint && !/^[a-f0-9]{64}$/.test(fingerprint)) {
    const error = new Error('fingerprint must be a SHA-256 hexadecimal value');
    error.status = 400;
    throw error;
  }
  return { from: fromText, to: toText, fingerprint };
}

function isRecoverableBrowserError(error) {
  if (!error || error.name === 'TimeoutError') return false;
  const text = `${error.name || ''} ${error.message || ''}`;
  return /TargetClosedError|ProtocolError|Browser disconnected|Session closed|Connection closed/i.test(text);
}

function closeContextPage(context, requestId, url) {
  if (!context.page) return Promise.resolve(true);
  if (context.closePromise) return context.closePromise;

  const page = context.page;
  context.closePromise = (async () => {
    if (!page.isClosed()) {
      await page.close();
    }
    return true;
  })().catch(closeError => {
    console.error(
      `[PAGE CLOSE ERROR] requestId=${requestId} ` +
      `url=${url} message=${closeError.message}`
    );
    return false;
  });

  return context.closePromise;
}

function releaseContextPage(context, page) {
  if (!context.pageActive || context.page !== page) return;
  context.pageActive = false;
  activePages -= 1;
  notifyActivityChange();
}

async function generatePdfAttempt(source, requestId, context) {
  const url = source.url || 'inline-html';
  let page = null;
  let attemptBrowser = null;

  try {
    if (Date.now() >= context.deadline) {
      throw new PdfRequestTimeoutError();
    }
    attemptBrowser = await getBrowser();
    context.attemptBrowser = attemptBrowser;

    page = await attemptBrowser.newPage();
    context.page = page;
    context.closePromise = null;
    context.pageActive = true;
    activePages += 1;
    notifyActivityChange();
    if (context.timedOut || Date.now() >= context.deadline) {
      throw new PdfRequestTimeoutError();
    }

    page.setDefaultNavigationTimeout(
      NAVIGATION_TIMEOUT_MS
    );

    page.setDefaultTimeout(
      PAGE_TIMEOUT_MS
    );

    context.blockedNavigation = null;
    await page.setRequestInterception(true);
    page.on('request', request => {
      void handleInterceptedRequest(request, page, context, requestId);
    });

    try {
      if (source.html !== undefined) {
        await page.setContent(source.html, {
          waitUntil: 'domcontentloaded',
          timeout: NAVIGATION_TIMEOUT_MS
        });
      } else {
        await page.goto(url, {
          waitUntil: 'domcontentloaded',
          timeout: NAVIGATION_TIMEOUT_MS
        });
      }
    } catch (error) {
      if (context.blockedNavigation) {
        throw new UrlNotAllowedError(
          `Navigation blocked: ${context.blockedNavigation}`
        );
      }
      throw error;
    }

    await waitForPageAssets(page, context, requestId);

    await page.evaluate(async fontTimeout => {
      if (!document.fonts || !document.fonts.ready) {
        return;
      }

      await Promise.race([
        document.fonts.ready,
        new Promise(resolve =>
          setTimeout(resolve, fontTimeout)
        )
      ]);
    }, FONT_TIMEOUT_MS);

    if (RENDER_DELAY_MS > 0) {
      await sleep(RENDER_DELAY_MS);
    }

    const pdfBuffer = await page.pdf(source.pdfOptions);

    console.log(
      `[PDF OK] requestId=${requestId} url=${url}`
    );

    return { pdfBuffer: Buffer.from(pdfBuffer), attemptBrowser };
  } catch (error) {
    error.attemptBrowser = attemptBrowser;
    throw error;
  } finally {
    if (page) {
      await closeContextPage(context, requestId, url);
      releaseContextPage(context, page);
      if (context.page === page) {
        context.page = null;
        context.closePromise = null;
      }
      if (recyclePending) void recycleBrowser().catch(err => {
        console.error(`[BROWSER RECYCLE] Failed: ${err.message}`);
      });
    }
  }
}

async function generatePdfWithRetry(source, requestId, context) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const result = await generatePdfAttempt(source, requestId, context);
      if (browser === result.attemptBrowser) {
        browserProcessedRequests += 1;
      }
      if (
        browser === result.attemptBrowser &&
        BROWSER_MAX_REQUESTS > 0 &&
        browserProcessedRequests >= BROWSER_MAX_REQUESTS
      ) {
        scheduleBrowserRecycle();
        void recycleBrowser().catch(err => {
          console.error(`[BROWSER RECYCLE] Failed: ${err.message}`);
        });
      }
      return result.pdfBuffer;
    } catch (error) {
      if (context.timedOut || Date.now() >= context.deadline) {
        throw new PdfRequestTimeoutError();
      }
      if (attempt > 0 || !isRecoverableBrowserError(error)) {
        throw error;
      }
      console.error('[BROWSER RECOVERY] Recoverable error detected');
      await recoverBrowser(error.attemptBrowser);
      if (Date.now() >= context.deadline) {
        throw new PdfRequestTimeoutError();
      }
      console.log('[BROWSER RECOVERY] Chrome ready; retrying request');
    }
  }
  throw new Error('PDF generation failed after browser recovery');
}

async function generatePdf(source, requestId) {
  const url = source.url || 'inline-html';
  const context = {
    deadline: Date.now() + PDF_REQUEST_TIMEOUT_MS,
    page: null,
    closePromise: null,
    attemptBrowser: null,
    pageActive: false,
    timedOut: false
  };
  let timeoutId;
  const operationPromise = generatePdfWithRetry(source, requestId, context);
  const timeoutPromise = new Promise(resolve => {
    timeoutId = setTimeout(() => {
      context.timedOut = true;
      resolve({ timedOut: true });
    }, PDF_REQUEST_TIMEOUT_MS);
  });

  try {
    const result = await Promise.race([
      operationPromise.then(value => ({ value })),
      timeoutPromise
    ]);
    if (!result.timedOut) return result.value;

    console.error(`[PDF TIMEOUT] requestId=${requestId} url=${url}`);
    const cleanupDeadline = Date.now() + PDF_TIMEOUT_CLEANUP_MS;
    const pageCloseResult = await settleWithin(
      closeContextPage(context, requestId, url),
      Math.min(
        remainingUntil(cleanupDeadline),
        Math.max(50, Math.floor(PDF_TIMEOUT_CLEANUP_MS / 3))
      )
    );
    let operationResult = await settleWithin(
      operationPromise,
      Math.min(
        remainingUntil(cleanupDeadline),
        pageCloseResult.settled && pageCloseResult.value === true
          ? Math.max(50, Math.floor(PDF_TIMEOUT_CLEANUP_MS / 3))
          : 0
      )
    );

    if (!operationResult.settled) {
      console.error(
        `[PDF TIMEOUT] Cleanup incomplete; recycling affected browser ` +
        `requestId=${requestId}`
      );
      try {
        const recycleResult = await recycleTimedOutBrowser(
          context.attemptBrowser,
          cleanupDeadline
        );
        if (!recycleResult.processStopped) {
          console.error(
            `[PDF TIMEOUT] Affected Chrome process could not be confirmed stopped ` +
            `requestId=${requestId}`
          );
        }
      } catch (recoveryError) {
        console.error(
          `[PDF TIMEOUT] Browser recycle failed requestId=${requestId} ` +
          `message=${recoveryError.message}`
        );
      }
      operationResult = await settleWithin(
        operationPromise,
        remainingUntil(cleanupDeadline)
      );
      if (!operationResult.settled) {
        operationPromise.catch(() => {});
        releaseContextPage(context, context.page);
      }
    }

    throw new PdfRequestTimeoutError();
  } finally {
    clearTimeout(timeoutId);
    operationPromise.catch(() => {});
  }
}

async function shutdown(signal) {
  if (shuttingDown) {
    return;
  }

  shuttingDown = true;

  console.log(`[SHUTDOWN] Received ${signal}`);

  // Armed first so that a slow client cannot keep the process alive past the deadline.
  const forceExitTimer = setTimeout(() => {
    console.error(
      '[SHUTDOWN] Timed out; forcing exit'
    );

    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);

  forceExitTimer.unref();

  const queuedResponseFlushes = [];
  for (const queued of queuedPdfRequests) {
    if (!queued.res.headersSent && !queued.res.writableEnded) {
      queuedResponseFlushes.push(new Promise(resolve => {
        queued.res.once('finish', resolve);
        queued.res.once('close', resolve);
      }));
      queued.res.status(503).send('Service is shutting down');
    }
  }
  queuedPdfRequests.clear();
  await Promise.all(queuedResponseFlushes);

  const serverClosePromise = server
    ? new Promise(resolve => server.close(resolve))
    : Promise.resolve();

  try {
    console.log(
      `[SHUTDOWN] Waiting for ${activePdfOperations} active PDF request(s)`
    );
    await waitForCondition(() => activePdfOperations === 0);
    await metricsStore.shutdown(2000);
    if (server && typeof server.closeIdleConnections === 'function') {
      server.closeIdleConnections();
    }
    await serverClosePromise;
    if (browserTransitionPromise) {
      try {
        await browserTransitionPromise;
      } catch (err) {
        console.error(`[SHUTDOWN] Browser transition error: ${err.message}`);
      }
    }
    await closeBrowserInstance(browser);
    console.log('[SHUTDOWN] Browser closed');
  } catch (err) {
    console.error(
      `[SHUTDOWN] Browser close error: ${err.message}`
    );
  }

  clearTimeout(forceExitTimer);
  console.log('[SHUTDOWN] Complete');
  logStream.end(() => process.exit(0));
}

async function main() {
  await metricsStore.initialize();
  for (const item of keyStore.list().keys) {
    metricsStore.record(item.key, item.name, 'registered');
  }
  removeExpiredLogs();
  await getBrowser();

  const app = express();

  app.set('trust proxy', TRUST_PROXY);
  app.disable('x-powered-by');
  const adminJson = express.json({ limit: '16kb' });
  const pdfJson = express.json({ limit: MAX_HTML_BYTES });

  app.use((req, res, next) => {
    req.requestId =
      crypto.randomBytes(8).toString('hex');

    res.setHeader(
      'X-Request-ID',
      req.requestId
    );

    logRequest(req, req.requestId);

    next();
  });

  app.use('/pdf', (req, res, next) => {
    const headerKey = req.headers['x-api-key'];
    const queryKey = ALLOW_QUERY_API_KEY ? req.query.apikey : undefined;
    const key = headerKey || queryKey;

    if (!keyStore.isValid(key)) {
      return res
        .status(401)
        .send(
          'Unauthorized: invalid or missing API key'
        );
    }

    req.apiKey = key;
    req.apiKeyName = keyNameFor(key);
    metricsStore.record(key, req.apiKeyName, 'request');
    let abortRecorded = false;
    const recordAbort = () => {
      if (abortRecorded || res.writableEnded) return;
      abortRecorded = true;
      metricsStore.record(key, req.apiKeyName, 'client_aborted');
    };
    req.once('aborted', recordAbort);
    res.once('close', recordAbort);
    next();
  });

  app.use('/admin', (req, res, next) => {
    if (!isBearerAuthorized(req.headers.authorization, masterKey)) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }

    next();
  });
  app.use('/admin', adminJson);

  app.use((req, res, next) => {
    if (shuttingDown) {
      return res.status(503).send('Service is shutting down');
    }
    next();
  });

  app.post('/admin/create-key', (req, res, next) => {
    try {
      const created = keyStore.create(req.body?.name);
      metricsStore.record(created.key, created.name, 'registered');
      res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  });

  app.get('/admin/list-keys', async (_req, res, next) => {
    try {
      const listed = keyStore.list();
      const fingerprints = listed.keys.map(item => fingerprintApiKey(item.key));
      const metrics = await metricsStore.metricsForFingerprints(fingerprints);
      res.json({
        success: true,
        keys: listed.keys.map(item => ({
          ...item,
          ...listKeyMetrics(metrics.get(fingerprintApiKey(item.key)))
        }))
      });
    } catch (err) {
      next(err);
    }
  });

  app.get('/admin/metrics', async (req, res, next) => {
    try {
      const limitValue = Number(req.query.limit || 100);
      const offset = Number(req.query.offset || 0);
      if (!Number.isInteger(limitValue) || limitValue < 1 || limitValue > 500 ||
          !Number.isInteger(offset) || offset < 0) {
        const error = new Error('limit must be 1-500 and offset must be non-negative');
        error.status = 400;
        throw error;
      }
      const activeByFingerprint = new Map(
        keyStore.list().keys.map(item => [fingerprintApiKey(item.key), item])
      );
      const rows = await metricsStore.summary(limitValue, offset);
      res.json({
        success: true,
        limit: limitValue,
        offset,
        metrics: rows.map(row => {
          const active = activeByFingerprint.get(row.key_fingerprint);
          return {
            ...row,
            key: active ? active.key : null,
            key_name: row.key_name ?? active?.name ?? null
          };
        })
      });
    } catch (err) {
      next(err);
    }
  });

  app.get('/admin/metrics/daily', async (req, res, next) => {
    try {
      const filters = metricsDateRange(req.query);
      res.json({
        success: true,
        ...filters,
        metrics: await metricsStore.daily(filters.from, filters.to, filters.fingerprint)
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/admin/disable-key/:key', (req, res, next) => {
    try {
      res.json(keyStore.setEnabled(req.params.key, false));
    } catch (err) {
      next(err);
    }
  });

  app.post('/admin/enable-key/:key', (req, res, next) => {
    try {
      res.json(keyStore.setEnabled(req.params.key, true));
    } catch (err) {
      next(err);
    }
  });

  app.delete('/admin/delete-key/:key', (req, res, next) => {
    try {
      const name = keyNameFor(req.params.key);
      const result = keyStore.delete(req.params.key);
      metricsStore.markDeleted(req.params.key, name);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  function rejectPdfRequest(req, res, status, message) {
    metricsStore.record(req.apiKey, req.apiKeyName, 'validation_error');
    return res.status(status).send(message);
  }

  async function handlePdfRequest(req, res, input) {
    // req.destroyed cannot signal a disconnect: Node destroys the request stream
    // as soon as a POST body has been fully read. Track the response instead.
    let clientClosed = false;
    res.once('close', () => { clientClosed = true; });
    const clientGone = () => clientClosed || res.writableEnded;

    if (shuttingDown) {
      return res
        .status(503)
        .send('Service is shutting down');
    }

    const source = {};

    try {
      source.pdfOptions = parsePdfOptions(input);
    } catch (err) {
      return rejectPdfRequest(req, res, 400, `Invalid options: ${err.message}`);
    }

    const html = firstValue(input.html);
    const rawUrl = firstValue(input.url);
    if (html !== undefined && html !== null) {
      if (typeof html !== 'string' || html.length === 0) {
        return rejectPdfRequest(req, res, 400, '`html` must be a non-empty string');
      }
      source.html = html;
    } else {
      try {
        if (!rawUrl) {
          return rejectPdfRequest(req, res, 400, 'Missing `url` parameter');
        }

        source.url = validateTargetUrl(String(rawUrl));
      } catch (err) {
        return rejectPdfRequest(req, res, 400, `Invalid URL: ${err.message}`);
      }

      try {
        await networkGuard.assertAllowed(source.url);
      } catch (err) {
        console.error(
          `[BLOCKED] requestId=${req.requestId} url=${source.url} reason=${err.message}`
        );
        return rejectPdfRequest(req, res, 400, `URL not allowed: ${err.message}`);
      }
    }

    const url = source.url || 'inline-html';
    const filename = source.pdfOptions.filename;
    const download = source.pdfOptions.download;
    source.pdfOptions = source.pdfOptions.pdf;

    if (clientGone()) return;

    if (limit.pendingCount >= MAX_QUEUE_SIZE) {
      metricsStore.record(req.apiKey, req.apiKeyName, 'queue_rejected');
      console.error(
        `[QUEUE FULL] ` +
        `requestId=${req.requestId} ` +
        `active=${limit.activeCount} ` +
        `pending=${limit.pendingCount} ` +
        `url=${url}`
      );

      res.setHeader('Retry-After', '10');

      return res
        .status(503)
        .send(
          'PDF queue is full, please try again later'
        );
    }

    const keyPending = keyPendingCounts.get(req.apiKey) || 0;
    if (MAX_PENDING_PER_KEY > 0 && keyPending >= MAX_PENDING_PER_KEY) {
      metricsStore.record(req.apiKey, req.apiKeyName, 'queue_rejected');
      console.error(
        `[KEY LIMIT] requestId=${req.requestId} key=${req.apiKeyName || 'unnamed'} ` +
        `pending=${keyPending} url=${url}`
      );
      res.setHeader('Retry-After', '10');
      return res
        .status(429)
        .send('Too many concurrent PDF requests for this API key');
    }
    keyPendingCounts.set(req.apiKey, keyPending + 1);
    const releaseKeySlot = () => {
      const remaining = (keyPendingCounts.get(req.apiKey) || 1) - 1;
      if (remaining > 0) keyPendingCounts.set(req.apiKey, remaining);
      else keyPendingCounts.delete(req.apiKey);
    };

    const queuedRequest = { req, res };
    queuedPdfRequests.add(queuedRequest);

    limit(async () => {
      queuedPdfRequests.delete(queuedRequest);
      if (clientGone()) {
        return;
      }

      if (shuttingDown) {
        if (!res.headersSent && !res.writableEnded) {
          res.status(503).send('Service is shutting down');
        }
        return;
      }

      activePdfOperations += 1;
      notifyActivityChange();
      const metricsStartedAt = Date.now();
      metricsStore.record(req.apiKey, req.apiKeyName, 'started');
      try {
        const pdfBuffer = await generatePdf(
          source,
          req.requestId
        );
        metricsStore.record(
          req.apiKey, req.apiKeyName, 'success', Date.now() - metricsStartedAt
        );

        if (
          !res.headersSent &&
          !res.writableEnded
        ) {
          res
            .type('application/pdf')
            .setHeader('Content-Disposition', contentDisposition(filename, download));
          res.send(pdfBuffer);
        }
      } catch (err) {
        console.error(
          `[PDF ERROR] ` +
          `requestId=${req.requestId} ` +
          `url=${url} ` +
          `type=${err.name} ` +
          `message=${err.message}`
        );

        if (
          !res.headersSent &&
          !res.writableEnded
        ) {
          if (err instanceof UrlNotAllowedError) {
            metricsStore.record(req.apiKey, req.apiKeyName, 'validation_error');
            res.status(400).send(`URL not allowed: ${err.message}`);
            return;
          }

          const status =
            err.name === 'TimeoutError'
              ? 504
              : 500;

          metricsStore.record(
            req.apiKey,
            req.apiKeyName,
            status === 504 ? 'timeout' : 'error',
            Date.now() - metricsStartedAt
          );

          res
            .status(status)
            .send('Error generating PDF');
        }
      } finally {
        activePdfOperations -= 1;
        notifyActivityChange();
      }
    }).catch(err => {
      queuedPdfRequests.delete(queuedRequest);
      console.error(
        `[QUEUE ERROR] ` +
        `requestId=${req.requestId} ` +
        `url=${url} ` +
        `type=${err.name} ` +
        `message=${err.message}`
      );

      if (
        !res.headersSent &&
        !res.writableEnded
      ) {
        res
          .status(503)
          .send(
            'PDF service unavailable, please try again later'
          );
      }
    }).finally(releaseKeySlot);
  }

  app.get('/pdf', (req, res, next) => {
    handlePdfRequest(req, res, req.query).catch(next);
  });

  app.post('/pdf', pdfJson, (req, res, next) => {
    if (!req.is('application/json') || !req.body || typeof req.body !== 'object') {
      return rejectPdfRequest(
        req, res, 415, 'POST /pdf expects a JSON body with `html` or `url`'
      );
    }
    handlePdfRequest(req, res, req.body).catch(next);
  });

  app.get('/health', async (req, res) => {
    try {
      const connected = Boolean(
        browser && isBrowserConnected(browser)
      );

      const status =
        connected && !shuttingDown
          ? 'ok'
          : 'error';

      // Unauthenticated callers (load balancers, the watchdog) only get the status;
      // versions, queue and memory details require the master key.
      if (!isBearerAuthorized(req.headers.authorization, masterKey)) {
        return res
          .status(status === 'ok' ? 200 : 503)
          .json({
            status,
            browser: connected ? 'connected' : 'disconnected',
            shuttingDown
          });
      }

      let version = null;

      if (connected) {
        version = await browser.version();
      }

      res
        .status(status === 'ok' ? 200 : 503)
        .json({
          status,
          browser: connected
            ? 'connected'
            : 'disconnected',
          version,
          shuttingDown,
          queue: {
            active: limit.activeCount,
            pending: limit.pendingCount,
            maxConcurrent:
              MAX_CONCURRENT_REQUESTS,
            maxPending:
              MAX_QUEUE_SIZE
          },
          operations: {
            activePages,
            activePdfOperations
          },
          metrics: metricsStore.health(),
          memory: process.memoryUsage(),
          uptimeSeconds:
            Math.round(process.uptime())
        });
    } catch (err) {
      console.error(`[HEALTH] ${err.message}`);
      res.status(503).json({
        status: 'error',
        browser: 'unavailable'
      });
    }
  });

  app.use((err, req, res, _next) => {
    const status = err instanceof KeyStoreError
      ? err.statusCode
      : Number.isInteger(err?.status) ? err.status : 500;

    console.error(
      `[REQUEST ERROR] requestId=${req.requestId} ` +
      `type=${err.name || 'Error'} message=${err.message}`
    );

    if (res.headersSent) return;

    let message;
    if (status >= 500) {
      message = status === 503 ? err.message : 'Internal server error';
    } else if (err.type === 'entity.parse.failed') {
      message = 'Invalid JSON payload';
    } else if (err.type === 'entity.too.large') {
      message = 'Payload too large';
    } else {
      message = err.message;
    }

    res.status(status).json({ success: false, error: message });
  });

  server = app.listen(PORT, () => {
    console.log(
      `PDF service listening on port ${PORT}; ` +
      `concurrency=${MAX_CONCURRENT_REQUESTS}; ` +
      `maxQueue=${MAX_QUEUE_SIZE}`
    );
  });
}

process.on(
  'SIGTERM',
  () => shutdown('SIGTERM')
);

process.on(
  'SIGINT',
  () => shutdown('SIGINT')
);

process.on('unhandledRejection', reason => {
  console.error(
    '[UNHANDLED REJECTION]',
    reason
  );
});

process.on('uncaughtException', err => {
  console.error(
    '[UNCAUGHT EXCEPTION]',
    err
  );

  shutdown('uncaughtException');
});

main().catch(err => {
  console.error('[STARTUP ERROR]', err);
  process.exit(1);
});
