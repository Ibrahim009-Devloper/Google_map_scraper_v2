import 'dotenv/config';
import crypto from 'crypto';
import path from 'path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { generateLeadsCsv, generateLeadsExcel } from './server/exporter.ts';
import { runPipeline } from './server/pipeline.ts';
import { generatePlan } from './server/planner.ts';
import { proxyManager } from './server/proxy.ts';
import {
  ADMIN_USERNAME,
  adminLoginAllowed,
  ANONYMOUS_JOB_LIMIT,
  ANONYMOUS_LEAD_LIMIT,
  AuthError,
  bootstrapAdminPassword,
  clearAdminLoginFailures,
  getClientIdentifier,
  getCurrentUserOptional,
  isAdminPasswordConfigured,
  issueAdminToken,
  loginUserAccount,
  publicUser,
  recordAdminLoginFailure,
  registerUserAccount,
  requireAdminUser,
  verifyAdminCredentials,
} from './server/security.ts';
import { store } from './server/store.ts';
import {
  checkCloudHealth,
  cloudGetJobLeads,
  cloudGetUserLeads,
  cloudListJobs,
  cloudListUsers,
  cloudLogEvent,
  cloudSaveLeads,
  cloudUpdateUser,
  cloudUpsertJob,
  getCloudTableCounts,
  getSupabaseConfig,
} from './server/supabase.ts';

const app = express();
const PORT = Number(process.env.PORT || 3000);
const FRONTEND_DIR = path.resolve(process.cwd(), 'frontend');

app.set('trust proxy', true);
app.use(express.json({ limit: '2mb' }));

function isOriginAllowed(origin: string, host?: string): boolean {
  const cleanOrigin = origin.trim().replace(/\/+$/, '');
  const appUrl = (process.env.APP_URL || '').trim().replace(/\/+$/, '');
  if (appUrl && !appUrl.includes('MY_APP_URL') && cleanOrigin === appUrl) return true;
  if (host && (cleanOrigin === `https://${host}` || cleanOrigin === `http://${host}`)) return true;

  const extra = (process.env.FRONTEND_ORIGINS || process.env.CORS_ORIGINS || '').trim();
  if (!extra) return false;

  for (const rawPattern of extra.split(/[,\s]+/)) {
    const pattern = rawPattern.trim().replace(/\/+$/, '');
    if (!pattern) continue;
    if (pattern.includes('*')) {
      const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\\\*/g, '[a-z0-9-]+');
      if (new RegExp(`^${escaped}$`, 'i').test(cleanOrigin)) return true;
    } else if (cleanOrigin === pattern) {
      return true;
    }
  }
  return false;
}

// Restrictive same-origin / configured-origin CORS (no wildcard *)
app.use((req: Request, res: Response, next: NextFunction) => {
  const origin = req.headers.origin;
  if (origin && isOriginAllowed(origin, req.headers.host)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Device-Fingerprint');
  if (req.method === 'OPTIONS') {
    res.sendStatus(204);
    return;
  }
  next();
});

// Diagnostic HTTP middleware
app.use((req: Request, res: Response, next: NextFunction) => {
  const started = Date.now();
  res.on('finish', () => {
    const reqPath = req.path;
    const shouldLog =
      ['POST', 'PATCH', 'DELETE'].includes(req.method) ||
      reqPath.startsWith('/api/admin/') ||
      res.statusCode >= 400;

    if (
      shouldLog &&
      !['/api/admin/system-logs', '/api/admin/diagnostics', '/api/admin/lead-audit'].includes(reqPath)
    ) {
      const level = res.statusCode >= 500 ? 'ERROR' : res.statusCode >= 400 ? 'WARN' : 'INFO';
      const durationMs = Date.now() - started;
      const msg = `${req.method} ${reqPath} -> ${res.statusCode} in ${(durationMs / 1000).toFixed(2)}s`;
      store.logEvent(level, 'http', msg, {
        metadata: { method: req.method, path: reqPath, status: res.statusCode, duration_ms: durationMs },
      });
    }
  });
  next();
});

const activeControllers = new Map<string, AbortController>();
const ownerToActiveJob = new Map<string, string>();

app.use('/static', express.static(FRONTEND_DIR));
app.use('/', express.static(FRONTEND_DIR, { index: false }));

app.get('/', (_req: Request, res: Response) => {
  res.sendFile(path.join(FRONTEND_DIR, 'index.html'));
});

app.get('/admin', (_req: Request, res: Response) => {
  res.sendFile(path.join(FRONTEND_DIR, 'admin.html'));
});

app.get('/health', async (_req: Request, res: Response) => {
  const cloud = await checkCloudHealth();
  res.json({
    status: 'active',
    service: 'LeadPulse Harvester Pro',
    supabase_connected: cloud.connected,
    storage: cloud.connected ? 'supabase' : 'local_json',
    anonymous_lead_limit: ANONYMOUS_LEAD_LIMIT,
    proxy_count: proxyManager.count,
  });
});

app.get('/api/auth/config', (_req: Request, res: Response) => {
  const cfg = getSupabaseConfig();
  res.json({
    supabase_url: cfg.url || null,
    supabase_anon_key: cfg.anonKey || null,
    auth_mode: cfg.configured ? 'supabase_auth' : 'local_verified',
    mx_verification: true,
  });
});

// Auth & Approval Routes
app.post('/api/auth/register', async (req: Request, res: Response) => {
  const name = String(req.body?.name || '').trim();
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');

  if (!name || name.length > 100) {
    res.status(400).json({ detail: 'Full name is required.' });
    return;
  }

  const result = await registerUserAccount(name, email, password);
  if (!result.ok) {
    store.logEvent('WARN', 'auth', `Registration rejected for '${email}': ${result.message}`);
    res.status(result.status || 400).json({ detail: result.message || 'Registration failed.' });
    return;
  }

  const cloud = await checkCloudHealth();
  store.logEvent('INFO', 'auth', `New account registered: '${email}'. Awaiting approval.`);
  void cloudLogEvent('INFO', 'auth', `New account registered: '${email}'.`);

  res.json({
    status: 'success',
    message: 'Account created. Waiting for admin approval.',
    email,
    storage: cloud.connected ? 'supabase' : 'local_json',
  });
});

app.post('/api/auth/login', async (req: Request, res: Response) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');

  const result = await loginUserAccount(email, password);
  if (!result.ok || !result.token || !result.user) {
    store.logEvent('WARN', 'auth', `User login rejected for '${email}': ${result.message}`);
    res.status(result.status || 401).json({ detail: result.message || 'Invalid email or password.' });
    return;
  }

  await cloudUpdateUser(email, { last_login_at: new Date().toISOString() });
  store.logEvent('INFO', 'auth', `User login successful: '${email}'.`);

  res.json({
    status: 'success',
    access_token: result.token,
    token_type: 'bearer',
    user: {
      id: result.user.id,
      email: result.user.email,
      name: result.user.full_name || result.user.name,
      approved: Boolean(result.user.approved),
      daily_limit: Number(result.user.daily_limit || 200),
    },
  });
});

app.post('/api/request-approval', async (req: Request, res: Response) => {
  const user = await getCurrentUserOptional(req.headers.authorization);
  if (!user) {
    res.status(401).json({ detail: 'Sign in required' });
    return;
  }
  store.updateUser(user.email, { approval_requested: true });
  await cloudUpdateUser(user.email, { approval_requested: true });
  res.json({
    status: user.approved ? 'approved' : 'pending',
    approved: user.approved,
    email: user.email,
    message: user.approved ? 'Approved. You can scrape.' : 'Waiting for admin approval.',
  });
});

app.get('/api/approval-status', async (req: Request, res: Response) => {
  const user = await getCurrentUserOptional(req.headers.authorization);
  if (!user) {
    res.json({ approved: false, authenticated: false });
    return;
  }
  const usage = store.getOwnerUsageToday(user.email);
  const cloud = await checkCloudHealth();
  res.json({
    authenticated: true,
    approved: user.approved,
    email: user.email,
    name: user.full_name,
    limit: user.daily_limit,
    used: usage.total_leads_scraped,
    jobs_today: usage.jobs_count,
    storage: cloud.connected ? 'supabase' : 'local_json',
  });
});

app.get('/api/quota', async (req: Request, res: Response) => {
  const user = await getCurrentUserOptional(req.headers.authorization);
  if (user) {
    const usage = store.getOwnerUsageToday(user.email);
    const used = usage.total_leads_scraped;
    const cloud = await checkCloudHealth();
    res.json({
      is_authenticated: true,
      session_owner: user.user_uid,
      email: user.email,
      approved: user.approved,
      total_leads_scraped: used,
      used,
      limit: user.daily_limit,
      remaining: Math.max(0, user.daily_limit - used),
      jobs_today: usage.jobs_count,
      plan_name: 'Admin approved',
      plan_id: 'custom',
      is_limit_reached: used >= user.daily_limit,
      storage: cloud.connected ? 'supabase' : 'local_json',
    });
    return;
  }

  const sessionOwner = getClientIdentifier(req);
  const anon = store.getAnonymousUsage(sessionOwner);
  const remaining = Math.max(0, ANONYMOUS_LEAD_LIMIT - anon.total_leads_scraped);
  res.json({
    is_authenticated: false,
    session_owner: sessionOwner,
    total_leads_scraped: anon.total_leads_scraped,
    used: anon.total_leads_scraped,
    jobs_count: anon.jobs_count,
    limit: ANONYMOUS_LEAD_LIMIT,
    remaining,
    job_limit: ANONYMOUS_JOB_LIMIT,
    is_limit_reached: remaining <= 0,
  });
});

app.post('/api/dev/reset-quota', (req: Request, res: Response) => {
  const sessionOwner = getClientIdentifier(req);
  store.resetAnonymousQuota(sessionOwner);
  res.json({
    status: 'success',
    message: `Anonymous quota for ${sessionOwner} reset to 0.`,
    session_owner: sessionOwner,
    total_leads_scraped: 0,
  });
});

// Scraper Routes
app.post('/api/scrape/start', async (req: Request, res: Response) => {
  const prompt = String(req.body?.prompt || '').trim();
  if (prompt.length < 5 || prompt.length > 300) {
    res.status(400).json({ detail: 'Prompt must be between 5 and 300 characters.' });
    return;
  }

  const user = await getCurrentUserOptional(req.headers.authorization);
  const isAuthenticated = Boolean(user);
  const sessionOwner = user ? user.user_uid : getClientIdentifier(req);
  const userEmail = user ? user.email : null;

  if (user && !user.approved) {
    res.status(403).json({
      detail: {
        code: 'PENDING_APPROVAL',
        message: 'Your account is waiting for admin approval.',
      },
    });
    return;
  }

  let effectiveLimitForJob: number | null = null;
  if (user) {
    const usage = store.getOwnerUsageToday(user.email);
    const remaining = user.daily_limit - usage.total_leads_scraped;
    if (remaining <= 0) {
      res.status(403).json({
        detail: {
          code: 'LIMIT_REACHED',
          message: `Daily lead limit (${user.daily_limit}) reached.`,
        },
      });
      return;
    }
    effectiveLimitForJob = remaining;
  } else {
    const anon = store.getAnonymousUsage(sessionOwner);
    const remaining = ANONYMOUS_LEAD_LIMIT - anon.total_leads_scraped;
    if (remaining <= 0) {
      res.status(401).json({
        detail: {
          code: 'LOGIN_REQUIRED',
          message: `You have used all ${ANONYMOUS_LEAD_LIMIT} free guest leads. Sign in or create an account to continue.`,
        },
      });
      return;
    }
    effectiveLimitForJob = remaining;
  }

  const existingJobId = ownerToActiveJob.get(sessionOwner);
  if (existingJobId) {
    const existing = store.getJob(existingJobId);
    if (existing && existing.status === 'running') {
      res.status(409).json({ detail: 'A scraping job is already running for your session.' });
      return;
    }
  }

  const requestedTarget = req.body?.target_leads ? Number(req.body.target_leads) : null;
  const provider = req.body?.provider ? String(req.body.provider) : null;
  const scrapeWebsite = Boolean(req.body?.scrape_website);
  const mustHaveEmail = Boolean(req.body?.must_have_email);

  let actionPlan;
  try {
    actionPlan = await generatePlan(prompt, {
      provider,
      targetLeads: requestedTarget && Number.isFinite(requestedTarget) ? requestedTarget : null,
    });
  } catch (err) {
    res.status(400).json({ detail: `Failed to generate search action plan: ${String(err)}` });
    return;
  }

  const promptWantsEmail = Boolean(actionPlan.filters.must_have_email);
  const shouldScrapeWeb = scrapeWebsite || actionPlan.enrichment.enabled || mustHaveEmail || promptWantsEmail;
  if (!shouldScrapeWeb) {
    actionPlan.enrichment.enabled = false;
    actionPlan.enrichment.extract_emails = false;
    actionPlan.enrichment.extract_socials = false;
    actionPlan.enrichment.detect_cms = false;
    actionPlan.filters.must_have_email = false;
  } else {
    actionPlan.enrichment.enabled = true;
    actionPlan.enrichment.extract_emails = true;
    actionPlan.enrichment.extract_socials = true;
    actionPlan.enrichment.detect_cms = true;
    actionPlan.filters.must_have_email = mustHaveEmail || promptWantsEmail;
  }

  const jobId = `job_${crypto.randomBytes(6).toString('hex')}`;
  const controller = new AbortController();
  activeControllers.set(jobId, controller);
  ownerToActiveJob.set(sessionOwner, jobId);

  const now = new Date().toISOString();
  const targetLeads = actionPlan.target_leads || requestedTarget || 50;

  const jobRecord = {
    job_id: jobId,
    session_owner: sessionOwner,
    is_authenticated: isAuthenticated,
    user_email: userEmail,
    prompt,
    status: 'running' as const,
    current_area: 'Initializing AI Geo-Planner...',
    leads_count: 0,
    target_leads: targetLeads,
    scrape_website: shouldScrapeWeb,
    audit_seo: false,
    created_at: now,
    started_at: now,
    duration_seconds: 0,
    error_message: null,
    applied_filters: {
      keywords: actionPlan.keywords,
      country_code: actionPlan.country_code,
      min_rating: actionPlan.filters.min_rating,
      max_rating: actionPlan.filters.max_rating,
      min_reviews: actionPlan.filters.min_reviews,
      max_reviews: actionPlan.filters.max_reviews,
      website_requirement: actionPlan.filters.website_requirement,
      must_have_phone: actionPlan.filters.must_have_phone,
      must_have_email: actionPlan.filters.must_have_email,
    },
  };

  store.createJob(jobRecord);
  void cloudUpsertJob(jobRecord);

  if (!isAuthenticated) {
    store.incrementAnonymousQuota(sessionOwner, 0, 1);
  }

  store.addJobLog(jobId, `Scraper job initialized for ${userEmail || sessionOwner}`, 'INFO');
  store.addJobLog(jobId, `Search prompt: '${prompt}'`, 'PLAN');
  store.addJobLog(
    jobId,
    `AI Geo-Planner mapped ${actionPlan.sub_locations.length} sub-locations & ${actionPlan.keywords.length} keywords.`,
    'PLAN'
  );
  store.logEvent(
    'INFO',
    'scraper',
    `Scrape job ${jobId} queued: '${prompt.slice(0, 120)}' | target=${targetLeads} | ${isAuthenticated ? 'user' : 'guest'}.`,
    { job_id: jobId, metadata: { target: targetLeads, authenticated: isAuthenticated } }
  );

  void (async () => {
    try {
      const result = await runPipeline({
        plan: actionPlan,
        jobId,
        sessionOwner,
        isAuthenticated,
        userEmail,
        maxQuotaLimit: effectiveLimitForJob,
        signal: controller.signal,
      });
      store.logEvent(
        result.leads.length ? 'SUCCESS' : 'WARN',
        'scraper',
        `Worker finished job ${jobId}: status=${result.status}, leads=${result.leads.length}, raw=${result.totalRaw}.`,
        { job_id: jobId, metadata: { status: result.status, leads: result.leads.length, raw: result.totalRaw } }
      );
      void cloudLogEvent(
        result.leads.length ? 'SUCCESS' : 'WARN',
        'scraper',
        `Worker finished job ${jobId}: status=${result.status}, leads=${result.leads.length}`,
        jobId
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const updated = store.updateJob(jobId, {
        status: 'failed',
        current_area: `Error: ${msg.slice(0, 100)}`,
        error_message: msg.slice(0, 1000),
        completed_at: new Date().toISOString(),
      });
      if (updated) void cloudUpsertJob(updated);
      store.addJobLog(jobId, `Scraper execution error: ${msg}`, 'ERROR');
      store.logEvent('ERROR', 'scraper', `Worker crashed for job ${jobId}: ${msg}`, { job_id: jobId });
    } finally {
      activeControllers.delete(jobId);
      if (ownerToActiveJob.get(sessionOwner) === jobId) {
        ownerToActiveJob.delete(sessionOwner);
      }
    }
  })();

  res.json({
    status: 'started',
    job_id: jobId,
    is_authenticated: isAuthenticated,
    session_owner: sessionOwner,
    prompt,
    keywords: actionPlan.keywords,
    country_code: actionPlan.country_code,
    sub_locations_count: actionPlan.sub_locations.length,
    target_leads: targetLeads,
    enrichment_enabled: actionPlan.enrichment.enabled,
    filters: actionPlan.filters,
  });
});

app.get('/api/scrape/stream/:job_id', (req: Request, res: Response) => {
  const jobId = String(req.params.job_id);
  const initialJob = store.getJob(jobId);
  if (!initialJob) {
    res.status(404).json({ detail: 'Scraping job not found.' });
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  let lastSeenId = 0;
  let closed = false;

  const sendTick = () => {
    if (closed) return;
    const job = store.getJob(jobId);
    if (!job) {
      res.write(`data: ${JSON.stringify({ error: 'Job disappeared', done: true })}\n\n`);
      cleanup();
      return;
    }

    const rows = store.getJobLeadsSince(jobId, lastSeenId, 50);
    if (rows.length) {
      lastSeenId = rows[rows.length - 1].id;
    }
    const newLeads = rows.map((r) => r.lead);
    const isDone = ['completed', 'stopped', 'limit_reached', 'failed'].includes(job.status);

    const payload: Record<string, unknown> = {
      job_id: jobId,
      status: job.status,
      current_area: job.current_area,
      leads_count: job.leads_count,
      target_leads: job.target_leads || 100,
      started_at: job.started_at,
      duration_seconds: job.duration_seconds || 0,
      new_leads: newLeads,
      done: isDone,
    };

    res.write(`data: ${JSON.stringify(payload)}\n\n`);

    if (isDone && newLeads.length === 0) {
      if ((job.leads_count || 0) <= 300) {
        payload.final_leads = store.getJobLeads(jobId);
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      }
      cleanup();
    }
  };

  const timer = setInterval(sendTick, 500);
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    res.end();
  };

  req.on('close', cleanup);
  sendTick();
});

app.post('/api/scrape/stop/:job_id', (req: Request, res: Response) => {
  const jobId = String(req.params.job_id);
  const job = store.getJob(jobId);
  if (!job) {
    res.status(404).json({ detail: 'Job not found.' });
    return;
  }

  const controller = activeControllers.get(jobId);
  if (controller) {
    controller.abort();
  }

  const durSec = job.started_at
    ? Math.max(0.1, Number(((Date.now() - Date.parse(job.started_at)) / 1000).toFixed(1)))
    : 0;

  const updated = store.updateJob(jobId, {
    status: 'stopped',
    current_area: 'Stopped by user',
    duration_seconds: durSec,
    completed_at: new Date().toISOString(),
  });
  if (updated) void cloudUpsertJob(updated);
  store.addJobLog(jobId, `Scraper stopped by user after ${durSec}s runtime.`, 'WARN');
  store.logEvent('WARN', 'scraper', `Job ${jobId} stopped by user with ${job.leads_count} leads preserved.`, {
    job_id: jobId,
  });

  res.json({
    status: 'stopped',
    job_id: jobId,
    message: 'Scraper stopped successfully. Preserved all scraped leads.',
    leads_count: job.leads_count,
  });
});

app.get('/api/scrape/download/:job_id', async (req: Request, res: Response) => {
  const jobId = String(req.params.job_id);
  const format = String(req.query.format || 'csv').toLowerCase();
  if (!['csv', 'json', 'xlsx'].includes(format)) {
    res.status(400).json({ detail: 'Unsupported format. Use csv, json, or xlsx.' });
    return;
  }

  let leads = store.getJobLeads(jobId);
  if (!leads.length) {
    const cloudLeads = await cloudGetJobLeads(jobId, 1000);
    if (cloudLeads && cloudLeads.length) leads = cloudLeads;
  }
  if (!leads.length) {
    res.status(404).json({
      detail: 'No leads found for this job ID. Job may still be initializing or returned zero results.',
    });
    return;
  }

  const job = store.getJob(jobId);
  const includeEnrichment = Boolean(
    job?.scrape_website ||
      leads.some((l) => l.emails?.length || l.cms_tech || l.social_links?.facebook || l.social_links?.instagram)
  );

  if (format === 'xlsx') {
    const buf = await generateLeadsExcel(leads, includeEnrichment);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="leads_${jobId}.xlsx"`);
    res.send(buf);
    return;
  }

  if (format === 'json') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="leads_${jobId}.json"`);
    res.send(JSON.stringify(leads, null, 2));
    return;
  }

  const csv = generateLeadsCsv(leads, includeEnrichment);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="leads_${jobId}.csv"`);
  res.send(csv);
});

// User Dashboard & Reviews
app.post('/api/auth/sync-session', async (req: Request, res: Response) => {
  const user = await getCurrentUserOptional(req.headers.authorization);
  if (!user) {
    res.status(401).json({ detail: 'Sign in required' });
    return;
  }
  const jobId = String(req.body?.job_id || '').trim();
  const job = store.getJob(jobId);
  if (job) {
    const updated = store.updateJob(jobId, { user_email: user.email, is_authenticated: true });
    if (updated) await cloudUpsertJob(updated);
    const leads = store.getJobLeads(jobId);
    if (leads.length) await cloudSaveLeads(jobId, user.email, leads);
  }
  res.json({ status: 'synced', job_id: jobId, leads_synced: job?.leads_count || 0 });
});

app.get('/api/user/my-leads', async (req: Request, res: Response) => {
  const user = await getCurrentUserOptional(req.headers.authorization);
  if (!user) {
    res.status(401).json({ detail: 'Sign in required' });
    return;
  }
  const cloudLeads = await cloudGetUserLeads(user.email, 500);
  const leads = cloudLeads && cloudLeads.length ? cloudLeads : store.getUserLeads(user.email, 500);
  res.json({ count: leads.length, leads });
});

app.get('/api/user/me', async (req: Request, res: Response) => {
  const user = await getCurrentUserOptional(req.headers.authorization);
  if (!user) {
    res.status(401).json({ detail: 'Sign in required' });
    return;
  }
  const usage = store.getOwnerUsageToday(user.email);
  res.json({
    id: user.id,
    email: user.email,
    name: user.full_name,
    approved: user.approved,
    daily_limit: user.daily_limit,
    used_today: usage.total_leads_scraped,
  });
});

app.get('/api/user/jobs', async (req: Request, res: Response) => {
  const user = await getCurrentUserOptional(req.headers.authorization);
  if (!user) {
    res.status(401).json({ detail: 'Sign in required' });
    return;
  }
  const jobs = store.listUserJobs(user.email, 100);
  res.json({ count: jobs.length, jobs });
});

app.post('/api/reviews', (req: Request, res: Response) => {
  const name = String(req.body?.name || 'Anonymous User').slice(0, 100);
  const rating = Math.min(5, Math.max(1, Number(req.body?.rating || 5)));
  const comment = String(req.body?.comment || '').trim().slice(0, 1000);
  if (comment.length < 3) {
    res.status(400).json({ detail: 'Comment must be at least 3 characters.' });
    return;
  }
  const review = store.addReview({
    name,
    rating,
    comment,
    wants_paid_version: Boolean(req.body?.wants_paid_version),
  });
  res.json({ status: 'success', review });
});

app.get('/api/reviews', (_req: Request, res: Response) => {
  const reviews = store.getReviews(50);
  res.json({ count: reviews.length, reviews });
});

// Admin Endpoints
app.get('/api/admin/bootstrap-status', (_req: Request, res: Response) => {
  res.json({
    configured: isAdminPasswordConfigured(),
    needs_setup: !isAdminPasswordConfigured(),
    admin_username: ADMIN_USERNAME,
  });
});

app.post('/api/admin/bootstrap', (req: Request, res: Response) => {
  const password = String(req.body?.password || '');
  const result = bootstrapAdminPassword(password);
  if (!result.ok) {
    res.status(result.status || 400).json({ detail: result.message || 'Bootstrap failed.' });
    return;
  }
  const token = issueAdminToken();
  store.logEvent('SUCCESS', 'auth', 'Initial admin password claimed via one-time setup.');
  res.json({ access_token: token, token_type: 'bearer', expires_in_days: 7, admin_username: ADMIN_USERNAME });
});

app.post('/api/admin/login', (req: Request, res: Response) => {
  if (!isAdminPasswordConfigured()) {
    store.logEvent(
      'WARN',
      'auth',
      'Admin login blocked: ADMIN_PASSWORD is not configured yet.'
    );
    res.status(401).json({ detail: 'Admin password is not set yet. Complete initial setup first.' });
    return;
  }

  const clientIp = req.ip || 'unknown';
  const guard = adminLoginAllowed(clientIp);
  if (!guard.allowed) {
    res.setHeader('Retry-After', String(guard.retryAfter));
    res.status(429).json({ detail: `Too many failed attempts. Try again in ${guard.retryAfter} seconds.` });
    return;
  }

  const username = String(req.body?.username || '').trim().toLowerCase();
  const password = String(req.body?.password || '');

  if (!verifyAdminCredentials(username, password)) {
    recordAdminLoginFailure(clientIp);
    store.logEvent('WARN', 'auth', `Admin login failed for username '${username || '(empty)'}' from ${clientIp}.`);
    res.status(401).json({ detail: 'Invalid admin credentials' });
    return;
  }

  clearAdminLoginFailures(clientIp);
  const token = issueAdminToken();
  store.logEvent('SUCCESS', 'auth', `Admin login successful from ${clientIp}.`);
  res.json({ access_token: token, token_type: 'bearer', expires_in_days: 7 });
});

function withAdmin(handler: (req: Request, res: Response) => void | Promise<void>) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      requireAdminUser(req.headers.authorization);
      await handler(req, res);
    } catch (err) {
      if (err instanceof AuthError) {
        res.status(err.status).json({ detail: err.message });
        return;
      }
      next(err);
    }
  };
}

app.get(
  '/api/admin/pending-users',
  withAdmin(async (_req, res) => {
    const cloudUsers = await cloudListUsers();
    const users = cloudUsers || store.listUsers();
    const pending = users.filter((u) => !u.approved);
    res.json({
      count: pending.length,
      pending: pending.map((u) => u.email),
      users: pending.map(publicUser),
    });
  })
);

app.post(
  '/api/admin/approve',
  withAdmin(async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!email) {
      res.status(400).json({ detail: 'email required' });
      return;
    }
    const patch: Record<string, unknown> = { approved: true, approval_requested: false };
    if (req.body?.daily_limit !== undefined && req.body?.daily_limit !== null) {
      patch.daily_limit = Number(req.body.daily_limit);
    }
    const cloudUpdated = await cloudUpdateUser(email, patch);
    const localUpdated = store.updateUser(email, patch);
    const updated = cloudUpdated || localUpdated;
    if (!updated) {
      res.status(404).json({ detail: 'User not found' });
      return;
    }
    store.logEvent('SUCCESS', 'admin', `User '${email}' approved with daily limit ${updated.daily_limit}.`);
    res.json({ status: 'approved', email, user: publicUser(updated) });
  })
);

app.get(
  '/api/admin/overview',
  withAdmin(async (_req, res) => {
    const cloudUsers = await cloudListUsers();
    const cloudJobs = await cloudListJobs(500);
    const cloud = await checkCloudHealth();
    const users = cloudUsers || store.listUsers();
    const jobs = cloudJobs || store.listJobs(500);
    const today = new Date().toISOString().slice(0, 10);
    const jobsToday = jobs.filter((j) => j.created_at.startsWith(today)).length;
    const totalLeads = jobs.reduce((sum, j) => sum + (j.leads_count || 0), 0);
    const approved = users.filter((u) => u.approved).length;
    res.json({
      total_users: users.length,
      approved_users: approved,
      pending_users: users.length - approved,
      total_jobs: jobs.length,
      jobs_today: jobsToday,
      total_leads_scraped: totalLeads,
      total_revenue_bdt: 0,
      storage: { connected: cloud.connected, mode: cloud.connected ? 'supabase' : 'local_json' },
    });
  })
);

app.get(
  '/api/admin/users',
  withAdmin(async (req, res) => {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit || 50)));
    const cloudUsers = await cloudListUsers();
    const cloud = await checkCloudHealth();
    const users = (cloudUsers || store.listUsers()).slice(0, limit);
    res.json({
      count: users.length,
      users: users.map(publicUser),
      storage: { connected: cloud.connected, mode: cloud.connected ? 'supabase' : 'local_json' },
    });
  })
);

app.patch(
  '/api/admin/users/:target_user_id',
  withAdmin(async (req, res) => {
    const target = store.getUserById(String(req.params.target_user_id));
    const email = String(req.body?.email || target?.email || req.params.target_user_id).trim().toLowerCase();
    const patch: Record<string, unknown> = {};
    if (req.body?.approved !== undefined) {
      patch.approved = Boolean(req.body.approved);
      if (patch.approved) patch.approval_requested = false;
    }
    if (req.body?.daily_limit !== undefined) {
      patch.daily_limit = Math.max(1, Number(req.body.daily_limit));
    }
    if (req.body?.name) {
      patch.name = String(req.body.name);
    }
    const cloudUpdated = await cloudUpdateUser(email, patch);
    const localUpdated = store.updateUser(email, {
      ...patch,
      ...(patch.name ? { full_name: String(patch.name) } : {}),
    });
    const updated = cloudUpdated || localUpdated;
    if (!updated) {
      res.status(404).json({ detail: 'User not found' });
      return;
    }
    store.logEvent('INFO', 'admin', `User '${email}' updated.`);
    res.json({ status: 'success', user: publicUser(updated) });
  })
);

app.get(
  '/api/admin/jobs',
  withAdmin(async (req, res) => {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit || 50)));
    const search = String(req.query.search || '').trim().toLowerCase();
    const statusFilter = String(req.query.status || '');
    const userType = String(req.query.user_type || '');
    const errorsOnly = req.query.errors_only === 'true';

    const cloudJobs = await cloudListJobs(500);
    let jobs = cloudJobs || store.listJobs(500);
    if (search) {
      jobs = jobs.filter(
        (j) =>
          j.prompt.toLowerCase().includes(search) ||
          (j.user_email || '').toLowerCase().includes(search) ||
          j.job_id.toLowerCase().includes(search)
      );
    }
    if (userType === 'guest') jobs = jobs.filter((j) => !j.is_authenticated);
    else if (userType === 'user') jobs = jobs.filter((j) => j.is_authenticated);
    if (errorsOnly) jobs = jobs.filter((j) => j.error_message || j.status === 'failed');
    else if (statusFilter && statusFilter !== 'all') jobs = jobs.filter((j) => j.status === statusFilter);

    const sliced = jobs.slice(0, limit).map((j) => {
      const localCount = store.getJobLeadsCount(j.job_id);
      const stored = localCount > 0 ? localCount : j.leads_count || 0;
      const proxyStats = store.getJobProxyStats(j.job_id);
      return {
        ...j,
        stored_leads: stored,
        reported_leads: j.leads_count || 0,
        lead_match: stored === (j.leads_count || 0),
        proxy_summary: proxyStats.summary,
      };
    });

    res.json({ count: sliced.length, jobs: sliced });
  })
);

app.get(
  '/api/admin/jobs/:job_id/proxies',
  withAdmin((req, res) => {
    const jobId = String(req.params.job_id);
    const job = store.getJob(jobId);
    const stats = store.getJobProxyStats(jobId);
    res.json({
      job_id: jobId,
      prompt: job?.prompt || null,
      status: job?.status || null,
      ...stats,
    });
  })
);

app.get(
  '/api/admin/jobs/:job_id/logs',
  withAdmin((req, res) => {
    const jobId = String(req.params.job_id);
    const logs = store.getJobLogs(jobId);
    const jobInfo = store.getJob(jobId);
    res.json({
      job_id: jobId,
      job_info: jobInfo,
      count: logs.length,
      logs,
      raw_text: logs.map((l) => `[${l.timestamp}] [${l.level}] ${l.message}`).join('\n'),
    });
  })
);

app.get(
  '/api/admin/jobs/:job_id/leads',
  withAdmin(async (req, res) => {
    const jobId = String(req.params.job_id);
    const limit = Math.min(500, Math.max(1, Number(req.query.limit || 100)));
    const localLeads = store.getJobLeads(jobId).slice(0, limit);
    if (localLeads.length) {
      res.json({ job_id: jobId, count: localLeads.length, source: 'local_cache', leads: localLeads });
      return;
    }
    const cloudLeads = await cloudGetJobLeads(jobId, limit);
    res.json({
      job_id: jobId,
      count: cloudLeads ? cloudLeads.length : 0,
      source: 'cloud_db',
      leads: cloudLeads || [],
    });
  })
);

app.get(
  '/api/admin/storage',
  withAdmin(async (req, res) => {
    const force = req.query.force === 'true';
    const cloud = await checkCloudHealth(force);
    res.json({
      connected: cloud.connected,
      mode: cloud.connected ? 'supabase' : 'local_json',
      supabase_url: cloud.url || undefined,
      error: cloud.error,
    });
  })
);

app.get(
  '/api/admin/system-logs',
  withAdmin((req, res) => {
    const result = store.getSystemLogs({
      level: req.query.level ? String(req.query.level) : 'ALL',
      source: req.query.source ? String(req.query.source) : 'all',
      job_id: req.query.job_id ? String(req.query.job_id) : undefined,
      search: req.query.search ? String(req.query.search) : undefined,
      limit: Math.min(500, Math.max(1, Number(req.query.limit || 200))),
      offset: Math.max(0, Number(req.query.offset || 0)),
      since_id: req.query.since_id !== undefined ? Number(req.query.since_id) : undefined,
    });
    res.json(result);
  })
);

app.get(
  '/api/admin/diagnostics',
  withAdmin(async (req, res) => {
    const force = req.query.force === 'true';
    const diag = store.getDiagnostics();
    const cloud = await checkCloudHealth(force);
    const tables = cloud.connected ? await getCloudTableCounts() : {};
    const cfg = getSupabaseConfig();

    res.json({
      ...diag,
      runtime_store: cloud.connected ? 'supabase' : 'local_json',
      cloud: {
        available: cloud.connected,
        error: cloud.error,
        tables,
      },
      storage: { connected: cloud.connected, mode: cloud.connected ? 'supabase' : 'local_json' },
      recent_jobs: store.getLeadAudit(20),
      runtime: {
        platform: process.platform,
        node_version: process.version,
        pid: process.pid,
        cwd: process.cwd(),
        port_configured: Boolean(process.env.PORT),
        render_detected: Boolean(process.env.RENDER),
      },
      env_flags: {
        admin_password_configured: isAdminPasswordConfigured(),
        groq_api_key_configured: Boolean(process.env.GROQ_API_KEY && !process.env.GROQ_API_KEY.startsWith('your_')),
        gemini_api_key_configured: Boolean(process.env.GEMINI_API_KEY && !process.env.GEMINI_API_KEY.startsWith('MY_')),
        supabase_url_configured: Boolean(cfg.url),
        supabase_key_configured: Boolean(cfg.serviceKey),
        supabase_anon_key_configured: Boolean(cfg.anonKey),
        webshare_proxies_configured: proxyManager.count > 0,
      },
      proxy_pool: {
        configured: proxyManager.count > 0,
        count: proxyManager.count,
        healthy: proxyManager.getSnapshot({ limit: 1 }).healthy,
        execution_mode: proxyManager.getExecutionPlan(10).mode,
        active_workers: proxyManager.getExecutionPlan(10).activeWorkers,
        hosts: proxyManager.labels.slice(0, 25),
      },
    });
  })
);

// Smart Proxy Pool Management Endpoints (Admin Only)
app.get(
  '/api/admin/proxies',
  withAdmin((req, res) => {
    const limit = Math.min(1000, Math.max(1, Number(req.query.limit || 250)));
    const status = req.query.status ? String(req.query.status) : 'all';
    const search = req.query.search ? String(req.query.search) : undefined;
    res.json(proxyManager.getSnapshot({ limit, status, search }));
  })
);

app.post(
  '/api/admin/proxies',
  withAdmin(async (req, res) => {
    const rawProxies = String(req.body?.proxies || '');
    const mode = req.body?.mode === 'replace' ? 'replace' : 'append';
    const autoCheck = req.body?.auto_check !== false;

    if (!rawProxies.trim()) {
      res.status(400).json({ detail: 'Paste at least one proxy (ip:port:username:password or http://user:pass@ip:port).' });
      return;
    }

    const result = proxyManager.addAdminProxies(rawProxies, mode);
    let checkSummary: { checked: number; healthy: number; failed: number } | null = null;
    if (autoCheck && result.total > 0) {
      // For <= 25 proxies, check inline so admin immediately sees health; for larger lists, run background check
      if (result.total <= 25) {
        checkSummary = await proxyManager.checkAllProxies({ concurrency: 10 });
      } else {
        void proxyManager.checkAllProxies({ concurrency: 20 });
      }
    }

    res.json({
      status: 'success',
      mode,
      added: result.added,
      invalid: result.invalid,
      total: result.total,
      check_summary: checkSummary,
      background_check_started: autoCheck && result.total > 25,
      snapshot: proxyManager.getSnapshot({ limit: 250 }),
    });
  })
);

app.post(
  '/api/admin/proxies/check',
  withAdmin(async (req, res) => {
    const proxyId = req.body?.proxy_id ? String(req.body.proxy_id) : undefined;
    const summary = await proxyManager.checkAllProxies({ proxyId, concurrency: 20 });
    res.json({
      status: 'success',
      summary,
      snapshot: proxyManager.getSnapshot({ limit: 250 }),
    });
  })
);

app.post(
  '/api/admin/proxies/revive',
  withAdmin((_req, res) => {
    proxyManager.reviveAll();
    res.json({
      status: 'success',
      snapshot: proxyManager.getSnapshot({ limit: 250 }),
    });
  })
);

app.delete(
  '/api/admin/proxies/:id',
  withAdmin((req, res) => {
    const removed = proxyManager.removeAdminProxy(String(req.params.id));
    if (!removed) {
      res.status(404).json({ detail: 'Custom proxy not found (environment proxies must be edited in Secrets).' });
      return;
    }
    res.json({ status: 'deleted', snapshot: proxyManager.getSnapshot({ limit: 250 }) });
  })
);

app.delete(
  '/api/admin/proxies',
  withAdmin((_req, res) => {
    const cleared = proxyManager.clearAdminProxies();
    res.json({ status: 'cleared', cleared, snapshot: proxyManager.getSnapshot({ limit: 250 }) });
  })
);

app.get(
  '/api/admin/lead-audit',
  withAdmin((req, res) => {
    const limit = Math.min(100, Math.max(1, Number(req.query.limit || 30)));
    const jobs = store.getLeadAudit(limit);
    res.json({
      count: jobs.length,
      mismatches: jobs.filter((j) => !j.lead_match).length,
      jobs_with_leads: jobs.filter((j) => j.stored_leads > 0).length,
      jobs,
    });
  })
);

app.get(
  '/api/admin/crm/metrics',
  withAdmin((_req, res) => {
    const jobs = store.listJobs(500);
    const failed = jobs.filter((j) => j.status === 'failed').length;
    const active = jobs.filter((j) => j.status === 'running').length;
    const avgDuration =
      jobs.length > 0 ? Number((jobs.reduce((s, j) => s + (j.duration_seconds || 0), 0) / jobs.length).toFixed(2)) : 0;
    res.json({
      total_searches: jobs.length,
      failed_searches: failed,
      error_rate_pct: jobs.length ? Number(((failed / jobs.length) * 100).toFixed(1)) : 0,
      active_jobs: active,
      avg_runtime_seconds: avgDuration,
    });
  })
);

app.get(
  '/api/admin/payments',
  withAdmin((_req, res) => {
    res.json({ count: 0, payments: [] });
  })
);

app.get(
  '/api/admin/reviews',
  withAdmin((req, res) => {
    const limit = Math.min(500, Math.max(1, Number(req.query.limit || 100)));
    const reviews = store.getReviews(limit);
    res.json({ count: reviews.length, reviews });
  })
);

app.delete(
  '/api/admin/reviews/:review_id',
  withAdmin((req, res) => {
    const ok = store.deleteReview(Number(req.params.review_id));
    if (!ok) {
      res.status(404).json({ detail: 'Review not found' });
      return;
    }
    res.json({ status: 'deleted' });
  })
);

app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
  const msg = err instanceof Error ? err.message : String(err);
  store.logEvent('ERROR', 'backend', `Unhandled exception on ${req.method} ${req.path}: ${msg}`);
  res.status(500).json({ detail: 'Internal server error. Check admin system logs.' });
});

app.listen(PORT, '0.0.0.0', async () => {
  const cloud = await checkCloudHealth(true);
  store.logEvent(
    'INFO',
    'startup',
    `Backend started: node ${process.version} on 0.0.0.0:${PORT} | proxies=${proxyManager.count} | supabase=${cloud.connected}.`,
    { metadata: { pid: process.pid, port: PORT, proxies: proxyManager.count, supabase: cloud.connected } }
  );
  console.log(
    `[LeadPulse] Server running on http://0.0.0.0:${PORT} (proxies: ${proxyManager.count}, supabase: ${cloud.connected ? 'connected' : 'local'})`
  );
});
