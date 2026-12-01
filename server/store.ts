import fs from 'fs';
import path from 'path';
import type {
  JobLogRecord,
  JobProxyEntry,
  JobRecord,
  LeadItem,
  ReviewRecord,
  StoredLeadRow,
  SystemLogRecord,
  UserRecord,
} from './types.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const STORE_PATH = path.join(DATA_DIR, 'store.json');

interface PersistedState {
  users: Record<string, UserRecord>;
  sessions: Record<string, { subject: string; role: 'user' | 'admin'; expiresAt: number }>;
  jobs: Record<string, JobRecord>;
  leadRows: StoredLeadRow[];
  nextLeadRowId: number;
  jobLogs: JobLogRecord[];
  nextJobLogId: number;
  systemLogs: SystemLogRecord[];
  nextSystemLogId: number;
  anonQuota: Record<string, { date: string; total_leads_scraped: number; jobs_count: number }>;
  reviews: ReviewRecord[];
  nextReviewId: number;
  customProxies: string[];
  adminPasswordHash: string | null;
  jobProxyStats: Record<string, Record<string, JobProxyEntry>>;
}

function ensureDataDir(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function nowIso(): string {
  return new Date().toISOString();
}

function createEmptyState(): PersistedState {
  return {
    users: {},
    sessions: {},
    jobs: {},
    leadRows: [],
    nextLeadRowId: 1,
    jobLogs: [],
    nextJobLogId: 1,
    systemLogs: [],
    nextSystemLogId: 1,
    anonQuota: {},
    reviews: [],
    nextReviewId: 1,
    customProxies: [],
    adminPasswordHash: null,
    jobProxyStats: {},
  };
}

class LocalStore {
  private state: PersistedState;
  private saveTimer: NodeJS.Timeout | null = null;

  constructor() {
    ensureDataDir();
    this.state = this.load();
  }

  private load(): PersistedState {
    try {
      if (fs.existsSync(STORE_PATH)) {
        const raw = fs.readFileSync(STORE_PATH, 'utf-8');
        const parsed = JSON.parse(raw) as Partial<PersistedState>;
        return {
          ...createEmptyState(),
          ...parsed,
          users: parsed.users || {},
          sessions: parsed.sessions || {},
          jobs: parsed.jobs || {},
          leadRows: Array.isArray(parsed.leadRows) ? parsed.leadRows : [],
          jobLogs: Array.isArray(parsed.jobLogs) ? parsed.jobLogs : [],
          systemLogs: Array.isArray(parsed.systemLogs) ? parsed.systemLogs : [],
          anonQuota: parsed.anonQuota || {},
          reviews: Array.isArray(parsed.reviews) ? parsed.reviews : [],
          customProxies: Array.isArray(parsed.customProxies) ? parsed.customProxies : [],
          adminPasswordHash: typeof parsed.adminPasswordHash === 'string' ? parsed.adminPasswordHash : null,
          jobProxyStats: parsed.jobProxyStats && typeof parsed.jobProxyStats === 'object' ? parsed.jobProxyStats : {},
        };
      }
    } catch (err) {
      console.warn('[Store] Failed to load existing store.json, starting fresh:', err);
    }
    return createEmptyState();
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flushSync();
    }, 150);
  }

  flushSync(): void {
    try {
      ensureDataDir();
      fs.writeFileSync(STORE_PATH, JSON.stringify(this.state), { encoding: 'utf-8', mode: 0o600 });
    } catch (err) {
      console.warn('[Store] Failed to persist store.json:', err);
    }
  }

  // --- Admin Bootstrap Password Hash ---
  getAdminPasswordHash(): string | null {
    return this.state.adminPasswordHash;
  }

  setAdminPasswordHashOnce(hash: string): boolean {
    if (this.state.adminPasswordHash) return false;
    this.state.adminPasswordHash = hash;
    this.flushSync();
    return true;
  }

  // --- Custom Proxies (Admin CRM Managed) ---
  getCustomProxies(): string[] {
    return [...this.state.customProxies];
  }

  setCustomProxies(proxies: string[]): void {
    this.state.customProxies = [...proxies];
    this.flushSync();
  }

  // --- Per-Job Proxy Usage & Block Audit ---
  recordJobProxyEvent(
    jobId: string | undefined,
    evt: {
      proxyId: string;
      label: string;
      mode: 'proxy' | 'direct';
      ok: boolean;
      blocked?: boolean;
      reason?: string | null;
    }
  ): void {
    if (!jobId) return;
    if (!this.state.jobProxyStats[jobId]) {
      this.state.jobProxyStats[jobId] = {};
      const keys = Object.keys(this.state.jobProxyStats);
      if (keys.length > 200) {
        const oldest = keys.slice(0, keys.length - 200);
        for (const k of oldest) {
          delete this.state.jobProxyStats[k];
        }
      }
    }

    const bucket = this.state.jobProxyStats[jobId];
    const cleanLabel = evt.label.replace(/\/\/[^@\s]+@/g, '//***@').slice(0, 80);
    const bucketKey = evt.mode === 'direct' ? 'direct_server_ip' : cleanLabel;
    const existing = bucket[bucketKey];
    const now = nowIso();

    if (!existing) {
      bucket[bucketKey] = {
        proxy_id: evt.proxyId,
        label: cleanLabel,
        mode: evt.mode,
        requests: 0,
        successes: 0,
        failures: 0,
        blocked: false,
        block_reasons: [],
        last_used_at: now,
      };
    }

    const entry = bucket[bucketKey];
    entry.requests += 1;
    if (evt.ok) {
      entry.successes += 1;
    } else {
      entry.failures += 1;
    }
    if (evt.blocked) {
      entry.blocked = true;
    }
    if (evt.reason) {
      const sanitizedReason = evt.reason
        .replace(/\/\/[^@\s]+@/g, '//***@')
        .replace(/([a-zA-Z0-9._-]+):([^@\s]+)@(\d+\.\d+\.\d+\.\d+)/g, '***@$3')
        .slice(0, 120);
      if (sanitizedReason && !entry.block_reasons.includes(sanitizedReason) && entry.block_reasons.length < 3) {
        entry.block_reasons.push(sanitizedReason);
      }
    }
    entry.last_used_at = now;
    this.scheduleSave();
  }

  getJobProxyStats(jobId: string): {
    used_proxies: JobProxyEntry[];
    blocked_proxies: JobProxyEntry[];
    summary: {
      total_requests: number;
      total_successes: number;
      total_failures: number;
      used_count: number;
      blocked_count: number;
      direct_requests: number;
      used_labels: string[];
      blocked_labels: string[];
    };
  } {
    const bucket = this.state.jobProxyStats[jobId] || {};
    const entries = Object.values(bucket).sort((a, b) => {
      if (a.blocked !== b.blocked) return a.blocked ? -1 : 1;
      return b.requests - a.requests;
    });
    const proxyEntries = entries.filter((e) => e.mode === 'proxy');
    const blockedProxies = entries.filter((e) => e.blocked);
    const directEntry = entries.find((e) => e.mode === 'direct');

    return {
      used_proxies: entries,
      blocked_proxies: blockedProxies,
      summary: {
        total_requests: entries.reduce((sum, e) => sum + e.requests, 0),
        total_successes: entries.reduce((sum, e) => sum + e.successes, 0),
        total_failures: entries.reduce((sum, e) => sum + e.failures, 0),
        used_count: proxyEntries.length,
        blocked_count: blockedProxies.filter((e) => e.mode === 'proxy').length,
        direct_requests: directEntry ? directEntry.requests : 0,
        used_labels: proxyEntries.slice(0, 10).map((e) => e.label),
        blocked_labels: blockedProxies.filter((e) => e.mode === 'proxy').slice(0, 10).map((e) => e.label),
      },
    };
  }

  // --- Storage diagnostics ---
  getDiagnostics(): Record<string, unknown> {
    let exists = false;
    let sizeBytes = 0;
    let writable = false;
    try {
      ensureDataDir();
      if (fs.existsSync(STORE_PATH)) {
        exists = true;
        sizeBytes = fs.statSync(STORE_PATH).size;
      }
      fs.accessSync(DATA_DIR, fs.constants.W_OK);
      writable = true;
    } catch {
      writable = false;
    }
    return {
      exists,
      size_bytes: sizeBytes,
      writable,
      path: STORE_PATH,
      runtime_store: 'local_json',
      cloud: {
        available: false,
        error: 'Running with local persistent storage (data/store.json).',
        tables: {},
      },
    };
  }

  // --- Users & Sessions ---
  getUser(email: string): UserRecord | null {
    return this.state.users[email.trim().toLowerCase()] || null;
  }

  getUserById(idOrEmail: string): UserRecord | null {
    const target = idOrEmail.trim().toLowerCase();
    if (this.state.users[target]) return this.state.users[target];
    return Object.values(this.state.users).find(
      (u) => u.id.toLowerCase() === target || u.email.toLowerCase() === target
    ) || null;
  }

  createUser(user: UserRecord): boolean {
    const email = user.email.trim().toLowerCase();
    if (this.state.users[email]) return false;
    this.state.users[email] = { ...user, email };
    this.scheduleSave();
    return true;
  }

  updateUser(email: string, patch: Partial<UserRecord>): UserRecord | null {
    const key = email.trim().toLowerCase();
    const existing = this.state.users[key];
    if (!existing) return null;
    const updated = { ...existing, ...patch };
    this.state.users[key] = updated;
    this.scheduleSave();
    return updated;
  }

  listUsers(): UserRecord[] {
    return Object.values(this.state.users).sort((a, b) =>
      b.created_at.localeCompare(a.created_at)
    );
  }

  listPendingUsers(): UserRecord[] {
    return this.listUsers().filter((u) => !u.approved);
  }

  countUsers(): number {
    return Object.keys(this.state.users).length;
  }

  saveSession(token: string, subject: string, role: 'user' | 'admin', ttlMs: number): void {
    this.state.sessions[token] = {
      subject,
      role,
      expiresAt: Date.now() + ttlMs,
    };
    this.scheduleSave();
  }

  getSessionSubject(token: string, role: 'user' | 'admin'): string | null {
    const sess = this.state.sessions[token];
    if (!sess) return null;
    if (sess.role !== role) return null;
    if (Date.now() > sess.expiresAt) {
      delete this.state.sessions[token];
      this.scheduleSave();
      return null;
    }
    return sess.subject;
  }

  // --- Jobs ---
  createJob(job: JobRecord): void {
    this.state.jobs[job.job_id] = job;
    this.scheduleSave();
  }

  getJob(jobId: string): JobRecord | null {
    return this.state.jobs[jobId] || null;
  }

  updateJob(jobId: string, patch: Partial<JobRecord>): JobRecord | null {
    const job = this.state.jobs[jobId];
    if (!job) return null;
    const updated = { ...job, ...patch };
    this.state.jobs[jobId] = updated;
    this.scheduleSave();
    return updated;
  }

  listJobs(limit = 500): JobRecord[] {
    return Object.values(this.state.jobs)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, limit);
  }

  listUserJobs(ownerOrEmail: string, limit = 100): JobRecord[] {
    const target = ownerOrEmail.toLowerCase();
    return Object.values(this.state.jobs)
      .filter(
        (j) =>
          (j.user_email && j.user_email.toLowerCase() === target) ||
          j.session_owner.toLowerCase() === target
      )
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, limit);
  }

  // --- Leads ---
  saveLeadsBatch(jobId: string, leads: LeadItem[]): number {
    if (!leads.length) return 0;
    const existingPids = new Set(
      this.state.leadRows
        .filter((r) => r.job_id === jobId)
        .map((r) => r.place_id)
    );
    let added = 0;
    for (const lead of leads) {
      if (existingPids.has(lead.place_id)) continue;
      existingPids.add(lead.place_id);
      this.state.leadRows.push({
        id: this.state.nextLeadRowId++,
        job_id: jobId,
        place_id: lead.place_id,
        lead,
      });
      added++;
    }
    if (added > 0) {
      const job = this.state.jobs[jobId];
      if (job) {
        job.leads_count = existingPids.size;
      }
      this.scheduleSave();
    }
    return added;
  }

  getJobLeadsSince(jobId: string, sinceId: number, limit = 50): StoredLeadRow[] {
    return this.state.leadRows
      .filter((r) => r.job_id === jobId && r.id > sinceId)
      .slice(0, limit);
  }

  getJobLeads(jobId: string): LeadItem[] {
    return this.state.leadRows
      .filter((r) => r.job_id === jobId)
      .map((r) => r.lead);
  }

  getJobLeadsCount(jobId: string): number {
    return this.state.leadRows.filter((r) => r.job_id === jobId).length;
  }

  getUserLeads(ownerOrEmail: string, limit = 500): LeadItem[] {
    const jobs = new Set(this.listUserJobs(ownerOrEmail, 500).map((j) => j.job_id));
    return this.state.leadRows
      .filter((r) => jobs.has(r.job_id))
      .slice(-limit)
      .reverse()
      .map((r) => r.lead);
  }

  // --- Quota ---
  getAnonymousUsage(sessionOwner: string): { total_leads_scraped: number; jobs_count: number } {
    const today = todayIso();
    const rec = this.state.anonQuota[sessionOwner];
    if (!rec || rec.date !== today) {
      return { total_leads_scraped: 0, jobs_count: 0 };
    }
    return { total_leads_scraped: rec.total_leads_scraped, jobs_count: rec.jobs_count };
  }

  incrementAnonymousQuota(sessionOwner: string, leadsDelta: number, jobsDelta = 0): void {
    const today = todayIso();
    const rec = this.state.anonQuota[sessionOwner];
    if (!rec || rec.date !== today) {
      this.state.anonQuota[sessionOwner] = {
        date: today,
        total_leads_scraped: Math.max(0, leadsDelta),
        jobs_count: Math.max(0, jobsDelta),
      };
    } else {
      rec.total_leads_scraped += Math.max(0, leadsDelta);
      rec.jobs_count += Math.max(0, jobsDelta);
    }
    this.scheduleSave();
  }

  resetAnonymousQuota(sessionOwner: string): void {
    this.state.anonQuota[sessionOwner] = {
      date: todayIso(),
      total_leads_scraped: 0,
      jobs_count: 0,
    };
    this.scheduleSave();
  }

  getOwnerUsageToday(ownerOrEmail: string): { total_leads_scraped: number; jobs_count: number } {
    const today = todayIso();
    const target = ownerOrEmail.toLowerCase();
    const jobs = Object.values(this.state.jobs).filter(
      (j) =>
        j.created_at.startsWith(today) &&
        ((j.user_email && j.user_email.toLowerCase() === target) ||
          j.session_owner.toLowerCase() === target)
    );
    return {
      total_leads_scraped: jobs.reduce((sum, j) => sum + (j.leads_count || 0), 0),
      jobs_count: jobs.length,
    };
  }

  // --- Logs ---
  addJobLog(jobId: string, message: string, level = 'INFO'): void {
    this.state.jobLogs.push({
      id: this.state.nextJobLogId++,
      job_id: jobId,
      timestamp: nowIso(),
      level: level.toUpperCase(),
      message,
    });
    if (this.state.jobLogs.length > 5000) {
      this.state.jobLogs = this.state.jobLogs.slice(-3000);
    }
    this.scheduleSave();
  }

  getJobLogs(jobId: string): JobLogRecord[] {
    return this.state.jobLogs.filter((l) => l.job_id === jobId);
  }

  logEvent(
    level: string,
    source: string,
    message: string,
    opts?: { job_id?: string | null; metadata?: Record<string, unknown> | null }
  ): void {
    this.state.systemLogs.push({
      id: this.state.nextSystemLogId++,
      timestamp: nowIso(),
      level: level.toUpperCase(),
      source,
      message,
      job_id: opts?.job_id ?? null,
      kind: source === 'scraper' ? 'job' : 'system',
      metadata: opts?.metadata ?? null,
    });
    if (this.state.systemLogs.length > 2500) {
      this.state.systemLogs = this.state.systemLogs.slice(-1500);
    }
    this.scheduleSave();
  }

  getSystemLogs(params: {
    level?: string;
    source?: string;
    job_id?: string;
    search?: string;
    limit?: number;
    offset?: number;
    since_id?: number;
  }): { logs: SystemLogRecord[]; count: number; source: string; level_counts: Record<string, number> } {
    const all = [...this.state.systemLogs].reverse();
    const levelCounts: Record<string, number> = {
      ALL: all.length,
      ERROR: 0,
      WARN: 0,
      INFO: 0,
      SUCCESS: 0,
    };
    for (const item of all) {
      const lvl = item.level.toUpperCase();
      levelCounts[lvl] = (levelCounts[lvl] || 0) + 1;
    }

    let filtered = all;
    if (params.level && params.level.toUpperCase() !== 'ALL') {
      const targetLevel = params.level.toUpperCase();
      filtered = filtered.filter((l) => l.level.toUpperCase() === targetLevel);
    }
    if (params.source && params.source.toLowerCase() !== 'all') {
      const targetSrc = params.source.toLowerCase();
      filtered = filtered.filter((l) => (l.source || '').toLowerCase() === targetSrc);
    }
    if (params.job_id) {
      filtered = filtered.filter((l) => l.job_id === params.job_id);
    }
    if (params.since_id !== undefined) {
      filtered = filtered.filter((l) => l.id > params.since_id!);
    }
    if (params.search && params.search.trim()) {
      const needle = params.search.trim().toLowerCase();
      filtered = filtered.filter(
        (l) =>
          l.message.toLowerCase().includes(needle) ||
          l.source.toLowerCase().includes(needle) ||
          (l.job_id || '').toLowerCase().includes(needle)
      );
    }

    const offset = params.offset || 0;
    const limit = params.limit || 200;
    return {
      logs: filtered.slice(offset, offset + limit),
      count: filtered.length,
      source: 'local_json',
      level_counts: levelCounts,
    };
  }

  getLeadAudit(limit = 30): Array<{
    job_id: string;
    status: string;
    reported_leads: number;
    stored_leads: number;
    lead_match: boolean;
  }> {
    return this.listJobs(limit).map((j) => {
      const stored = this.getJobLeadsCount(j.job_id);
      const reported = j.leads_count || 0;
      return {
        job_id: j.job_id,
        status: j.status,
        reported_leads: reported,
        stored_leads: stored,
        lead_match: stored === reported,
      };
    });
  }

  // --- Reviews ---
  addReview(review: Omit<ReviewRecord, 'id' | 'created_at'>): ReviewRecord {
    const item: ReviewRecord = {
      ...review,
      id: this.state.nextReviewId++,
      created_at: nowIso(),
    };
    this.state.reviews.unshift(item);
    this.scheduleSave();
    return item;
  }

  getReviews(limit = 50): ReviewRecord[] {
    return this.state.reviews.slice(0, limit);
  }

  deleteReview(id: number): boolean {
    const before = this.state.reviews.length;
    this.state.reviews = this.state.reviews.filter((r) => r.id !== id);
    if (this.state.reviews.length !== before) {
      this.scheduleSave();
      return true;
    }
    return false;
  }
}

export const store = new LocalStore();
