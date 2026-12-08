// JSON HTTP client with a TTL cache, in-flight de-duplication, a token-bucket
// rate limiter, a concurrency cap, timeouts and retries with backoff.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const redact = (url) => String(url).replace(/([?&]token=)[^&]+/gi, '$1***');

export class HttpError extends Error {
  constructor(message, { status = 0, url = '', retryable = false, cause } = {}) {
    super(message, { cause });
    this.name = 'HttpError';
    this.status = status;
    this.url = redact(url);
    this.retryable = retryable;
  }
}

export class TtlCache {
  constructor(max = 5000) {
    this.max = max;
    this.map = new Map();
  }
  get(key) {
    const e = this.map.get(key);
    if (!e) return undefined;
    if (e.expires < Date.now()) {
      this.map.delete(key);
      return undefined;
    }
    return e.value;
  }
  set(key, value, ttlMs) {
    if (!(ttlMs > 0)) return;
    this.map.delete(key);
    this.map.set(key, { value, expires: Date.now() + ttlMs });
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
  }
}

/** Token bucket (requests/second with burst) plus a max-concurrency semaphore. */
export class RateLimiter {
  constructor({ ratePerSec = 5, burst = ratePerSec, concurrency = 4 } = {}) {
    this.rate = ratePerSec;
    this.burst = Math.max(1, burst);
    this.tokens = this.burst;
    this.last = Date.now();
    this.max = concurrency;
    this.active = 0;
    this.waiters = [];
  }
  async #token() {
    for (;;) {
      const now = Date.now();
      this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) / 1000) * this.rate);
      this.last = now;
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      await sleep(Math.ceil(((1 - this.tokens) / this.rate) * 1000));
    }
  }
  async run(fn) {
    if (this.active >= this.max) await new Promise((r) => this.waiters.push(r));
    this.active++;
    try {
      await this.#token();
      return await fn();
    } finally {
      this.active--;
      this.waiters.shift()?.();
    }
  }
}

export class HttpClient {
  constructor({
    baseUrl,
    headers = {},
    ratePerSec = 5,
    burst,
    concurrency = 4,
    timeoutMs = 12_000,
    retries = 3,
    logger = console,
  } = {}) {
    this.baseUrl = baseUrl;
    this.headers = headers;
    this.timeoutMs = timeoutMs;
    this.retries = retries;
    this.logger = logger;
    this.limiter = new RateLimiter({ ratePerSec, burst: burst ?? ratePerSec, concurrency });
    this.cache = new TtlCache();
    this.inflight = new Map();
    this.stats = { requests: 0, cacheHits: 0, retries: 0, errors: 0 };
  }

  /**
   * GET a JSON resource.
   * @param {string} path  Path relative to baseUrl, or an absolute URL.
   * @param {{query?:Record<string, any>, ttlMs?:number}} [opts]
   */
  async getJson(path, { query, ttlMs = 0 } = {}) {
    const url = new URL(path, this.baseUrl);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
    const key = url.href;
    const hit = this.cache.get(key);
    if (hit !== undefined) {
      this.stats.cacheHits++;
      return hit;
    }
    if (this.inflight.has(key)) return this.inflight.get(key);
    const p = this.#fetchWithRetry(url)
      .then((v) => {
        this.cache.set(key, v, ttlMs);
        return v;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  async #fetchWithRetry(url) {
    let lastErr;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      let wait = Math.min(8000, 500 * 2 ** attempt) + Math.random() * 250;
      try {
        return await this.limiter.run(() => this.#once(url));
      } catch (err) {
        lastErr = err;
        if (!err.retryable || attempt === this.retries) break;
        if (err.retryAfterMs) wait = Math.max(wait, err.retryAfterMs);
        this.stats.retries++;
        this.logger.warn?.(`[http] retry ${attempt + 1}/${this.retries} in ${Math.round(wait)}ms: ${err.message}`);
        await sleep(wait);
      }
    }
    this.stats.errors++;
    throw lastErr;
  }

  async #once(url) {
    this.stats.requests++;
    let res;
    try {
      res = await fetch(url, { headers: this.headers, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (cause) {
      // Network failure or timeout: worth retrying.
      throw new HttpError(`network error for ${redact(url)}: ${cause.message}`, { url, retryable: true, cause });
    }
    const text = await res.text();
    const type = res.headers.get('content-type') ?? '';

    if (!res.ok) {
      const retryable = res.status === 429 || res.status >= 500;
      const challenge = /<html/i.test(text) && /cloudflare|challenge|just a moment/i.test(text);
      const err = new HttpError(
        challenge
          ? `HTTP ${res.status} Cloudflare challenge for ${redact(url)}: slow down, or run the fetcher from a residential IP`
          : `HTTP ${res.status} for ${redact(url)}`,
        { status: res.status, url, retryable: retryable && !challenge },
      );
      const ra = Number(res.headers.get('retry-after'));
      if (Number.isFinite(ra) && ra > 0) err.retryAfterMs = ra * 1000;
      throw err;
    }
    if (!type.includes('json') && /^\s*</.test(text)) {
      throw new HttpError(`expected JSON, got HTML from ${redact(url)} (bot challenge or wrong path)`, {
        status: res.status,
        url,
      });
    }
    try {
      return JSON.parse(text);
    } catch (cause) {
      throw new HttpError(`invalid JSON from ${redact(url)}`, { status: res.status, url, cause });
    }
  }
}

/** Run fn over items with at most `limit` in flight, preserving order. */
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
