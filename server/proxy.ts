import crypto from 'crypto';
import { ProxyAgent, fetch as undiciFetch, type Dispatcher } from 'undici';
import { store } from './store.ts';

export type ProxyStatus = 'healthy' | 'cooldown' | 'down' | 'untested';

export interface ProxyEndpoint {
  id: string;
  url: string;
  label: string;
  source: 'env' | 'admin';
  hasAuth: boolean;
  status: ProxyStatus;
  successCount: number;
  failCount: number;
  consecutiveFailures: number;
  latencyMs: number | null;
  lastCheckedAt: string | null;
  lastError: string | null;
  cooldownUntil: number;
  inUseCount: number;
}

export interface ProxyPublicInfo {
  id: string;
  label: string;
  source: 'env' | 'admin';
  has_auth: boolean;
  status: ProxyStatus;
  success_count: number;
  fail_count: number;
  consecutive_failures: number;
  latency_ms: number | null;
  last_checked_at: string | null;
  last_error: string | null;
  cooldown_remaining_sec: number;
  in_use: number;
}

export interface ExecutionPlan {
  mode: 'proxy' | 'direct';
  activeWorkers: number;
  healthyProxies: number;
  totalProxies: number;
}

export function redactProxyText(input: unknown): string {
  const str = String(input ?? '');
  return str
    .replace(/(?:https?|socks5?):\/\/[^@\s]+@/gi, 'http://***:***@')
    .replace(/\b(\d{1,3}(?:\.\d{1,3}){3}:\d{2,5}):[^:\s,;]+:[^\s,;]+/g, '$1:***:***');
}

export function extractFetchErrorInfo(err: unknown, outerAborted = false): {
  message: string;
  isProxyTransportError: boolean;
  isAuthError: boolean;
} {
  const e = err as {
    name?: string;
    message?: string;
    code?: string;
    cause?: { name?: string; message?: string; code?: string };
  } | null;

  const topMsg = e?.message ? String(e.message) : String(err ?? 'Unknown error');
  const causeMsg = e?.cause?.message ? String(e.cause.message) : '';
  const code = e?.cause?.code || e?.code || '';
  const causeName = e?.cause?.name || '';

  const parts: string[] = [];
  if (topMsg && topMsg.toLowerCase() !== 'fetch failed') parts.push(topMsg);
  if (causeMsg && causeMsg !== topMsg) parts.push(causeMsg);
  if (code && code !== '0') parts.push(String(code));
  if (!parts.length && causeName) parts.push(causeName);
  if (!parts.length) parts.push(topMsg);

  const combined = redactProxyText(parts.join(' — '));
  const isAuthError =
    /407|proxy authentication|UND_ERR_INVALID_ARG/i.test(combined) ||
    (!outerAborted &&
      (causeName === 'RequestAbortedError' || /request was cancelled|proxy response/i.test(combined)));

  const isProxyTransportError =
    isAuthError ||
    /proxy|tunnel|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|socket|UND_ERR|RequestAbortedError|connect/i.test(
      `${combined} ${causeName} ${code}`
    );

  return { message: combined, isProxyTransportError, isAuthError };
}

function makeProxyId(url: string): string {
  return 'px_' + crypto.createHash('sha256').update(url).digest('hex').slice(0, 12);
}

export interface ParsedProxyEntry {
  url: string;
  label: string;
  hasAuth: boolean;
}

export function parseProxyInput(rawSource: string): { entries: ParsedProxyEntry[]; invalidCount: number } {
  if (!rawSource || !rawSource.trim()) return { entries: [], invalidCount: 0 };

  // Support newline, comma, semicolon, or whitespace-separated lists while preserving credentials
  const rawLines = rawSource
    .split(/[\r\n,;]+/)
    .flatMap((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) return [];
      // If someone pasted multiple space-separated proxies on one line
      return trimmed.split(/\s+/).filter(Boolean);
    });

  const entries: ParsedProxyEntry[] = [];
  const seen = new Set<string>();
  let invalidCount = 0;

  for (const rawToken of rawLines) {
    const token = rawToken.trim().replace(/^["']|["']$/g, '');
    if (!token || token.startsWith('#')) continue;

    let proxyUrl = '';
    let label = '';
    let hasAuth = false;

    if (/^(?:https?|socks5?):\/\//i.test(token)) {
      try {
        const u = new URL(token);
        const portNum = Number(u.port);
        if (!u.hostname || !portNum || portNum < 1 || portNum > 65535) {
          invalidCount++;
          continue;
        }
        proxyUrl = u.toString().replace(/\/$/, '');
        label = `${u.hostname}:${portNum}`;
        hasAuth = Boolean(u.username || u.password);
      } catch {
        invalidCount++;
        continue;
      }
    } else if (token.includes('@')) {
      // username:password@ip:port
      try {
        const u = new URL(`http://${token}`);
        const portNum = Number(u.port);
        if (!u.hostname || !portNum || portNum < 1 || portNum > 65535) {
          invalidCount++;
          continue;
        }
        proxyUrl = u.toString().replace(/\/$/, '');
        label = `${u.hostname}:${portNum}`;
        hasAuth = Boolean(u.username || u.password);
      } catch {
        invalidCount++;
        continue;
      }
    } else {
      const parts = token.split(':').map((p) => p.trim());
      if (parts.length >= 4) {
        // ip:port:username:password (password might contain ':')
        const ip = parts[0];
        const portNum = Number(parts[1]);
        const user = parts[2];
        const pass = parts.slice(3).join(':');
        if (!ip || !portNum || portNum < 1 || portNum > 65535 || !user || !pass) {
          invalidCount++;
          continue;
        }
        proxyUrl = `http://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${ip}:${portNum}`;
        label = `${ip}:${portNum}`;
        hasAuth = true;
      } else if (parts.length === 2) {
        const ip = parts[0];
        const portNum = Number(parts[1]);
        if (!ip || !portNum || portNum < 1 || portNum > 65535) {
          invalidCount++;
          continue;
        }
        proxyUrl = `http://${ip}:${portNum}`;
        label = `${ip}:${portNum}`;
        hasAuth = false;
      } else {
        invalidCount++;
        continue;
      }
    }

    if (!seen.has(proxyUrl)) {
      seen.add(proxyUrl);
      entries.push({ url: proxyUrl, label, hasAuth });
    }
  }

  return { entries, invalidCount };
}

const MAX_ACTIVE_AGENTS = 48;
const COOLDOWN_MS_BASE = 60_000;
const DOWN_COOLDOWN_MS = 5 * 60_000;
const MAX_CONSECUTIVE_FAILURES = 3;
const MAX_PROXIES_ALLOWED = 2500;

class SmartProxyController {
  private endpoints: ProxyEndpoint[] = [];
  private agentCache = new Map<string, ProxyAgent>();
  private roundRobinIndex = 0;
  private isHealthChecking = false;
  private monitorTimer: NodeJS.Timeout | null = null;
  private fallbackNoticeLogged = false;

  constructor() {
    this.reload();
    this.startBackgroundMonitor();
  }

  private createEndpoint(entry: ParsedProxyEntry, source: 'env' | 'admin', prev?: ProxyEndpoint): ProxyEndpoint {
    return {
      id: makeProxyId(entry.url),
      url: entry.url,
      label: entry.label,
      source,
      hasAuth: entry.hasAuth,
      status: prev?.status ?? 'untested',
      successCount: prev?.successCount ?? 0,
      failCount: prev?.failCount ?? 0,
      consecutiveFailures: prev?.consecutiveFailures ?? 0,
      latencyMs: prev?.latencyMs ?? null,
      lastCheckedAt: prev?.lastCheckedAt ?? null,
      lastError: prev?.lastError ?? null,
      cooldownUntil: prev?.cooldownUntil ?? 0,
      inUseCount: 0,
    };
  }

  reload(): ProxyEndpoint[] {
    const prevByUrl = new Map(this.endpoints.map((e) => [e.url, e]));
    const nextList: ProxyEndpoint[] = [];
    const seenUrls = new Set<string>();

    const envRaw = (process.env.WEBSHARE_PROXIES || '').trim();
    const { entries: envEntries } = parseProxyInput(envRaw);
    for (const entry of envEntries) {
      if (seenUrls.has(entry.url) || nextList.length >= MAX_PROXIES_ALLOWED) continue;
      seenUrls.add(entry.url);
      nextList.push(this.createEndpoint(entry, 'env', prevByUrl.get(entry.url)));
    }

    const customStored = store.getCustomProxies();
    const { entries: adminEntries } = parseProxyInput(customStored.join('\n'));
    for (const entry of adminEntries) {
      if (seenUrls.has(entry.url) || nextList.length >= MAX_PROXIES_ALLOWED) continue;
      seenUrls.add(entry.url);
      nextList.push(this.createEndpoint(entry, 'admin', prevByUrl.get(entry.url)));
    }

    // Evict agents for removed proxies
    for (const [url, agent] of this.agentCache.entries()) {
      if (!seenUrls.has(url)) {
        this.agentCache.delete(url);
        agent.close().catch(() => {});
      }
    }

    this.endpoints = nextList;
    this.roundRobinIndex = 0;
    return this.endpoints;
  }

  /**
   * Lazy-bounded ProxyAgent pool so 1,000+ proxies do not exhaust memory or sockets.
   */
  getDispatcher(endpoint: ProxyEndpoint | null): Dispatcher | undefined {
    if (!endpoint) return undefined;
    const existing = this.agentCache.get(endpoint.url);
    if (existing) {
      // Refresh LRU position
      this.agentCache.delete(endpoint.url);
      this.agentCache.set(endpoint.url, existing);
      return existing as unknown as Dispatcher;
    }

    if (this.agentCache.size >= MAX_ACTIVE_AGENTS) {
      const oldestKey = this.agentCache.keys().next().value;
      if (oldestKey) {
        const oldAgent = this.agentCache.get(oldestKey);
        this.agentCache.delete(oldestKey);
        oldAgent?.close().catch(() => {});
      }
    }

    const agent = new ProxyAgent({
      uri: endpoint.url,
      connectTimeout: 8000,
      connections: 6,
    });
    this.agentCache.set(endpoint.url, agent);
    return agent as unknown as Dispatcher;
  }

  private evictAgent(url: string): void {
    const agent = this.agentCache.get(url);
    if (agent) {
      this.agentCache.delete(url);
      agent.close().catch(() => {});
    }
  }

  private refreshExpiredCooldowns(): void {
    const now = Date.now();
    for (const ep of this.endpoints) {
      if ((ep.status === 'cooldown' || ep.status === 'down') && ep.cooldownUntil > 0 && now >= ep.cooldownUntil) {
        ep.status = 'untested';
        ep.consecutiveFailures = 0;
        ep.cooldownUntil = 0;
      }
    }
  }

  getUsableEndpoints(): ProxyEndpoint[] {
    this.refreshExpiredCooldowns();
    return this.endpoints.filter((e) => e.status === 'healthy' || e.status === 'untested');
  }

  /**
   * Decides how many workers should run right now and whether to use Proxy Pool or Server Direct IP.
   * - Up to 10 workers when >=10 healthy/usable proxies exist.
   * - Scales down workers automatically if fewer than 10 proxies are usable (prevents rate-limit overload).
   * - Falls back automatically to Direct Server IP (max 3 throttled workers) if 0 proxies are usable.
   */
  getExecutionPlan(desiredWorkers = 10): ExecutionPlan {
    const usable = this.getUsableEndpoints();
    const total = this.endpoints.length;
    if (usable.length > 0) {
      this.fallbackNoticeLogged = false;
      return {
        mode: 'proxy',
        activeWorkers: Math.min(desiredWorkers, usable.length),
        healthyProxies: usable.length,
        totalProxies: total,
      };
    }

    if (total > 0 && !this.fallbackNoticeLogged) {
      this.fallbackNoticeLogged = true;
      store.logEvent(
        'WARN',
        'proxy',
        `All ${total} proxies are currently down or rate-limited. Switching automatically to Server Direct IP fallback.`
      );
    }

    return {
      mode: 'direct',
      activeWorkers: Math.min(3, desiredWorkers),
      healthyProxies: 0,
      totalProxies: total,
    };
  }

  /**
   * Acquires a healthy proxy for a worker, preferring proxies with the lowest active load
   * and healthiest latency so 10 workers spread across 10 distinct proxies.
   */
  acquire(excludedIds?: Set<string>): ProxyEndpoint | null {
    const usable = this.getUsableEndpoints().filter((e) => !excludedIds || !excludedIds.has(e.id));
    if (!usable.length) return null;

    // Prefer least-used + already-verified healthy proxies
    const sorted = [...usable].sort((a, b) => {
      if (a.inUseCount !== b.inUseCount) return a.inUseCount - b.inUseCount;
      const aRank = a.status === 'healthy' ? 0 : 1;
      const bRank = b.status === 'healthy' ? 0 : 1;
      if (aRank !== bRank) return aRank - bRank;
      return (a.latencyMs ?? 9999) - (b.latencyMs ?? 9999);
    });

    // Among top least-used tier, rotate round-robin so all proxies get fair rotation
    const minLoad = sorted[0].inUseCount;
    const tier = sorted.filter((e) => e.inUseCount === minLoad);
    const chosen = tier[this.roundRobinIndex % tier.length];
    this.roundRobinIndex = (this.roundRobinIndex + 1) % Math.max(1, tier.length);
    chosen.inUseCount++;
    return chosen;
  }

  release(endpoint: ProxyEndpoint | null): void {
    if (!endpoint) return;
    endpoint.inUseCount = Math.max(0, endpoint.inUseCount - 1);
  }

  next(): ProxyEndpoint | null {
    return this.acquire();
  }

  markSuccess(endpoint: ProxyEndpoint | null, latencyMs?: number): void {
    if (!endpoint) return;
    endpoint.status = 'healthy';
    endpoint.successCount++;
    endpoint.consecutiveFailures = 0;
    endpoint.cooldownUntil = 0;
    endpoint.lastError = null;
    endpoint.lastCheckedAt = new Date().toISOString();
    if (typeof latencyMs === 'number' && Number.isFinite(latencyMs)) {
      endpoint.latencyMs = Math.round(latencyMs);
    }
  }

  markFailed(endpoint: ProxyEndpoint | null, reason = 'request failed', opts?: { httpStatus?: number }): void {
    if (!endpoint) return;
    const cleanReason = redactProxyText(reason).slice(0, 140);
    endpoint.failCount++;
    endpoint.consecutiveFailures++;
    endpoint.lastError = cleanReason;
    endpoint.lastCheckedAt = new Date().toISOString();

    const isAuthOrDead =
      opts?.httpStatus === 407 ||
      /407|proxy authentication|Proxy Tunnel rejected|ECONNREFUSED|ENOTFOUND|ERR_PROXY|UND_ERR_INVALID_ARG/i.test(
        cleanReason
      );

    if (isAuthOrDead || endpoint.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      endpoint.status = 'down';
      endpoint.cooldownUntil = Date.now() + DOWN_COOLDOWN_MS;
      this.evictAgent(endpoint.url);
      store.logEvent(
        'WARN',
        'proxy',
        `Proxy ${endpoint.label} marked DOWN (${cleanReason}). Worker reassigned to healthy pool.`
      );
    } else {
      endpoint.status = 'cooldown';
      const backoff = COOLDOWN_MS_BASE * Math.min(3, endpoint.consecutiveFailures);
      endpoint.cooldownUntil = Date.now() + backoff;
    }
  }

  async checkSingleProxy(endpoint: ProxyEndpoint, timeoutMs = 6500): Promise<boolean> {
    const started = Date.now();
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      const res = await undiciFetch('https://www.google.com/generate_204', {
        method: 'GET',
        signal: controller.signal,
        dispatcher: this.getDispatcher(endpoint),
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        },
      });
      await res.body?.cancel().catch(() => {});
      const latency = Date.now() - started;
      if (res.status === 204 || res.status === 200) {
        this.markSuccess(endpoint, latency);
        return true;
      }
      this.markFailed(endpoint, `Health check HTTP ${res.status}`, { httpStatus: res.status });
      return false;
    } catch (err) {
      const info = extractFetchErrorInfo(err, timedOut);
      const reason = timedOut
        ? `Timeout after ${timeoutMs}ms`
        : info.isAuthError
          ? `Proxy auth/tunnel rejected (${info.message})`
          : `Health check failed: ${info.message}`;
      this.markFailed(endpoint, reason, info.isAuthError ? { httpStatus: 407 } : undefined);
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async checkAllProxies(opts?: { proxyId?: string; maxBatch?: number; concurrency?: number }): Promise<{
    checked: number;
    healthy: number;
    failed: number;
  }> {
    if (opts?.proxyId) {
      const target = this.endpoints.find((e) => e.id === opts.proxyId);
      if (!target) return { checked: 0, healthy: 0, failed: 0 };
      const ok = await this.checkSingleProxy(target);
      return { checked: 1, healthy: ok ? 1 : 0, failed: ok ? 0 : 1 };
    }

    if (this.isHealthChecking) {
      return { checked: 0, healthy: 0, failed: 0 };
    }

    this.isHealthChecking = true;
    try {
      const targets = opts?.maxBatch ? this.endpoints.slice(0, opts.maxBatch) : [...this.endpoints];
      const concurrency = Math.max(1, Math.min(opts?.concurrency ?? 20, 30));
      let cursor = 0;
      let healthy = 0;
      let failed = 0;

      const worker = async () => {
        while (cursor < targets.length) {
          const ep = targets[cursor++];
          const ok = await this.checkSingleProxy(ep);
          if (ok) healthy++;
          else failed++;
        }
      };

      await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()));
      store.logEvent(
        healthy > 0 ? 'SUCCESS' : 'WARN',
        'proxy',
        `Proxy health check finished: ${healthy}/${targets.length} healthy, ${failed} down/cooldown.`
      );
      return { checked: targets.length, healthy, failed };
    } finally {
      this.isHealthChecking = false;
    }
  }

  private startBackgroundMonitor(): void {
    if (this.monitorTimer) return;
    this.monitorTimer = setInterval(() => {
      if (!this.endpoints.length || this.isHealthChecking) return;
      this.refreshExpiredCooldowns();
      // Periodically verify up to 30 untested or stale proxies to keep pool fresh without excessive bandwidth
      const staleThreshold = Date.now() - 10 * 60_000;
      const toCheck = this.endpoints
        .filter((e) => e.status === 'untested' || !e.lastCheckedAt || Date.parse(e.lastCheckedAt) < staleThreshold)
        .slice(0, 30);
      if (!toCheck.length) return;

      void (async () => {
        this.isHealthChecking = true;
        try {
          let cursor = 0;
          const worker = async () => {
            while (cursor < toCheck.length) {
              await this.checkSingleProxy(toCheck[cursor++]);
            }
          };
          await Promise.all(Array.from({ length: Math.min(10, toCheck.length) }, () => worker()));
        } finally {
          this.isHealthChecking = false;
        }
      })();
    }, 4 * 60_000);
    this.monitorTimer.unref();
  }

  // --- Admin CRM Pool Mutation Methods ---
  addAdminProxies(rawText: string, mode: 'append' | 'replace' = 'append'): {
    added: number;
    invalid: number;
    total: number;
  } {
    const { entries, invalidCount } = parseProxyInput(rawText);
    const existingCustom = mode === 'replace' ? [] : store.getCustomProxies();
    const mergedSet = new Set<string>(existingCustom);

    let added = 0;
    for (const entry of entries) {
      if (mergedSet.size >= MAX_PROXIES_ALLOWED) break;
      if (!mergedSet.has(entry.url)) {
        mergedSet.add(entry.url);
        added++;
      }
    }

    store.setCustomProxies(Array.from(mergedSet));
    this.reload();
    store.logEvent(
      'INFO',
      'proxy',
      `Admin updated proxy pool (${mode}): +${added} added, ${invalidCount} invalid skipped, total active=${this.endpoints.length}.`
    );
    return { added, invalid: invalidCount, total: this.endpoints.length };
  }

  removeAdminProxy(proxyId: string): boolean {
    const target = this.endpoints.find((e) => e.id === proxyId && e.source === 'admin');
    if (!target) return false;
    const current = store.getCustomProxies();
    const { entries } = parseProxyInput(current.join('\n'));
    const remaining = entries.filter((e) => makeProxyId(e.url) !== proxyId).map((e) => e.url);
    store.setCustomProxies(remaining);
    this.reload();
    store.logEvent('INFO', 'proxy', `Admin removed proxy ${target.label}.`);
    return true;
  }

  clearAdminProxies(): number {
    const prevCount = store.getCustomProxies().length;
    store.setCustomProxies([]);
    this.reload();
    store.logEvent('WARN', 'proxy', `Admin cleared ${prevCount} custom proxies.`);
    return prevCount;
  }

  reviveAll(): void {
    for (const ep of this.endpoints) {
      ep.status = 'untested';
      ep.consecutiveFailures = 0;
      ep.cooldownUntil = 0;
      ep.lastError = null;
    }
    this.fallbackNoticeLogged = false;
    store.logEvent('INFO', 'proxy', `Admin revived all ${this.endpoints.length} proxies.`);
  }

  get count(): number {
    return this.endpoints.length;
  }

  get labels(): string[] {
    return this.endpoints.map((e) => e.label);
  }

  getSnapshot(opts?: { limit?: number; status?: string; search?: string }): {
    total: number;
    healthy: number;
    untested: number;
    cooldown: number;
    down: number;
    checking: boolean;
    execution_mode: 'proxy' | 'direct';
    active_workers: number;
    proxies: ProxyPublicInfo[];
  } {
    this.refreshExpiredCooldowns();
    const plan = this.getExecutionPlan(10);
    const now = Date.now();

    let healthy = 0;
    let untested = 0;
    let cooldown = 0;
    let down = 0;

    for (const ep of this.endpoints) {
      if (ep.status === 'healthy') healthy++;
      else if (ep.status === 'untested') untested++;
      else if (ep.status === 'cooldown') cooldown++;
      else down++;
    }

    let list = this.endpoints;
    if (opts?.status && opts.status !== 'all') {
      list = list.filter((e) => e.status === opts.status);
    }
    if (opts?.search && opts.search.trim()) {
      const needle = opts.search.trim().toLowerCase();
      list = list.filter(
        (e) => e.label.toLowerCase().includes(needle) || (e.lastError || '').toLowerCase().includes(needle)
      );
    }

    const limit = Math.min(1000, Math.max(1, opts?.limit ?? 200));
    const proxies: ProxyPublicInfo[] = list.slice(0, limit).map((e) => ({
      id: e.id,
      label: e.label,
      source: e.source,
      has_auth: e.hasAuth,
      status: e.status,
      success_count: e.successCount,
      fail_count: e.failCount,
      consecutive_failures: e.consecutiveFailures,
      latency_ms: e.latencyMs,
      last_checked_at: e.lastCheckedAt,
      last_error: e.lastError,
      cooldown_remaining_sec: e.cooldownUntil > now ? Math.ceil((e.cooldownUntil - now) / 1000) : 0,
      in_use: e.inUseCount,
    }));

    return {
      total: this.endpoints.length,
      healthy,
      untested,
      cooldown,
      down,
      checking: this.isHealthChecking,
      execution_mode: plan.mode,
      active_workers: plan.activeWorkers,
      proxies,
    };
  }
}

export const proxyManager = new SmartProxyController();
