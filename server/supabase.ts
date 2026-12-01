import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { JobRecord, LeadItem, UserRecord } from './types.ts';

function cleanEnv(val?: string): string {
  if (!val) return '';
  const cleaned = val.trim().replace(/^["']|["']$/g, '').trim();
  if (/^(?:your_|MY_)/i.test(cleaned)) return '';
  return cleaned;
}

export function getSupabaseConfig(): {
  url: string;
  serviceKey: string;
  anonKey: string;
  configured: boolean;
} {
  const url = cleanEnv(process.env.SUPABASE_URL).replace(/\/+$/, '');
  const serviceKey = cleanEnv(process.env.SUPABASE_KEY);
  const anonKey = cleanEnv(process.env.SUPABASE_ANON_KEY);
  return {
    url,
    serviceKey,
    anonKey,
    configured: Boolean(url && (serviceKey || anonKey)),
  };
}

let serviceClient: SupabaseClient | null = null;
let authClient: SupabaseClient | null = null;

export function getServiceClient(): SupabaseClient | null {
  const { url, serviceKey } = getSupabaseConfig();
  if (!url || !serviceKey) return null;
  if (!serviceClient) {
    serviceClient = createClient(url, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  return serviceClient;
}

export function getAuthClient(): SupabaseClient | null {
  const { url, anonKey, serviceKey } = getSupabaseConfig();
  const key = anonKey || serviceKey;
  if (!url || !key) return null;
  if (!authClient) {
    authClient = createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  return authClient;
}

let cachedHealth: { checkedAt: number; ok: boolean; error: string | null } = {
  checkedAt: 0,
  ok: false,
  error: null,
};

export async function checkCloudHealth(force = false): Promise<{
  connected: boolean;
  error: string | null;
  url: string;
}> {
  const { url, serviceKey } = getSupabaseConfig();
  if (!url || !serviceKey) {
    return {
      connected: false,
      error: 'SUPABASE_URL or SUPABASE_KEY is not configured in environment.',
      url,
    };
  }
  if (!force && Date.now() - cachedHealth.checkedAt < 30_000) {
    return { connected: cachedHealth.ok, error: cachedHealth.error, url };
  }
  const client = getServiceClient();
  if (!client) {
    return { connected: false, error: 'Supabase client unavailable.', url };
  }
  try {
    const { error } = await client.from('app_users').select('id', { count: 'exact', head: true });
    if (error) {
      cachedHealth = { checkedAt: Date.now(), ok: false, error: error.message };
    } else {
      cachedHealth = { checkedAt: Date.now(), ok: true, error: null };
    }
  } catch (err) {
    cachedHealth = {
      checkedAt: Date.now(),
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  return { connected: cachedHealth.ok, error: cachedHealth.error, url };
}

export async function getCloudTableCounts(): Promise<Record<string, { count: number }>> {
  const client = getServiceClient();
  if (!client) return {};
  const tables = ['app_users', 'app_jobs', 'app_leads', 'job_logs', 'system_logs', 'anonymous_quotas'];
  const result: Record<string, { count: number }> = {};
  await Promise.all(
    tables.map(async (table) => {
      try {
        const { count, error } = await client.from(table).select('*', { count: 'exact', head: true });
        if (!error) {
          result[table] = { count: count || 0 };
        }
      } catch {
        // ignore missing tables
      }
    })
  );
  return result;
}

// --- Users (public.app_users) ---
export async function cloudUpsertUser(user: UserRecord): Promise<boolean> {
  const client = getServiceClient();
  if (!client) return false;
  try {
    const now = new Date().toISOString();
    const { error } = await client.from('app_users').upsert(
      {
        id: user.id,
        name: user.name,
        email: user.email.toLowerCase(),
        password_hash: user.password_hash,
        approved: Boolean(user.approved),
        daily_limit: Number(user.daily_limit || 200),
        approval_requested: Boolean(user.approval_requested),
        created_at: user.created_at || now,
        updated_at: now,
      },
      { onConflict: 'email' }
    );
    return !error;
  } catch {
    return false;
  }
}

export async function cloudGetUser(email: string): Promise<UserRecord | null> {
  const client = getServiceClient();
  if (!client) return null;
  try {
    const { data, error } = await client
      .from('app_users')
      .select('*')
      .eq('email', email.trim().toLowerCase())
      .maybeSingle();
    if (error || !data) return null;
    return {
      id: String(data.id),
      name: String(data.name || ''),
      full_name: String(data.name || ''),
      email: String(data.email),
      password_hash: String(data.password_hash || ''),
      approved: Boolean(data.approved),
      approval_requested: Boolean(data.approval_requested),
      daily_limit: Number(data.daily_limit || 200),
      role: 'user',
      created_at: String(data.created_at || new Date().toISOString()),
    };
  } catch {
    return null;
  }
}

export async function cloudListUsers(): Promise<UserRecord[] | null> {
  const client = getServiceClient();
  if (!client) return null;
  try {
    const { data, error } = await client
      .from('app_users')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(200);
    if (error || !data) return null;
    return data.map((row) => ({
      id: String(row.id),
      name: String(row.name || ''),
      full_name: String(row.name || ''),
      email: String(row.email),
      password_hash: String(row.password_hash || ''),
      approved: Boolean(row.approved),
      approval_requested: Boolean(row.approval_requested),
      daily_limit: Number(row.daily_limit || 200),
      role: 'user',
      created_at: String(row.created_at || new Date().toISOString()),
    }));
  } catch {
    return null;
  }
}

export async function cloudUpdateUser(email: string, patch: Record<string, unknown>): Promise<UserRecord | null> {
  const client = getServiceClient();
  if (!client) return null;
  try {
    const payload = { ...patch, updated_at: new Date().toISOString() };
    const { data, error } = await client
      .from('app_users')
      .update(payload)
      .eq('email', email.trim().toLowerCase())
      .select('*')
      .maybeSingle();
    if (error || !data) return null;
    return {
      id: String(data.id),
      name: String(data.name || ''),
      full_name: String(data.name || ''),
      email: String(data.email),
      password_hash: String(data.password_hash || ''),
      approved: Boolean(data.approved),
      approval_requested: Boolean(data.approval_requested),
      daily_limit: Number(data.daily_limit || 200),
      role: 'user',
      created_at: String(data.created_at || new Date().toISOString()),
    };
  } catch {
    return null;
  }
}

// --- Jobs (public.app_jobs) ---
export async function cloudUpsertJob(job: JobRecord): Promise<void> {
  const client = getServiceClient();
  if (!client) return;
  try {
    await client.from('app_jobs').upsert(
      {
        job_id: job.job_id,
        session_owner: job.session_owner,
        is_authenticated: Boolean(job.is_authenticated),
        user_email: job.user_email,
        prompt: job.prompt,
        status: job.status,
        target_leads: Number(job.target_leads || 0),
        leads_scraped: Number(job.leads_count || 0),
        scrape_website: Boolean(job.scrape_website),
        audit_seo: false,
        current_area: job.current_area,
        error_message: job.error_message || null,
        duration_seconds: Number(job.duration_seconds || 0),
        started_at: job.started_at,
        completed_at: job.completed_at || null,
        created_at: job.created_at,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'job_id' }
    );
  } catch {
    // non-fatal
  }
}

export async function cloudListJobs(limit = 200): Promise<JobRecord[] | null> {
  const client = getServiceClient();
  if (!client) return null;
  try {
    const { data, error } = await client
      .from('app_jobs')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error || !data) return null;
    return data.map((row) => ({
      job_id: String(row.job_id),
      session_owner: String(row.session_owner || ''),
      is_authenticated: Boolean(row.is_authenticated),
      user_email: row.user_email ? String(row.user_email) : null,
      prompt: String(row.prompt || ''),
      status: (row.status || 'completed') as JobRecord['status'],
      current_area: String(row.current_area || ''),
      leads_count: Number(row.leads_scraped || 0),
      target_leads: Number(row.target_leads || 0),
      scrape_website: Boolean(row.scrape_website),
      audit_seo: Boolean(row.audit_seo),
      created_at: String(row.created_at || new Date().toISOString()),
      started_at: String(row.started_at || row.created_at || new Date().toISOString()),
      completed_at: row.completed_at ? String(row.completed_at) : undefined,
      duration_seconds: Number(row.duration_seconds || 0),
      error_message: row.error_message ? String(row.error_message) : null,
    }));
  } catch {
    return null;
  }
}

// --- Leads (public.app_leads) ---
export async function cloudSaveLeads(
  jobId: string,
  userEmail: string | null,
  leads: LeadItem[]
): Promise<void> {
  const client = getServiceClient();
  if (!client || !leads.length) return;
  try {
    const records = leads.map((lead) => ({
      job_id: jobId,
      user_email: (userEmail || '').trim().toLowerCase() || null,
      place_id: lead.place_id,
      name: lead.name,
      phone: lead.phone,
      website_url: lead.website_url,
      emails: lead.emails || [],
      social_links: lead.social_links || {},
      address: lead.address,
      rating: lead.rating,
      lead_json: lead,
      created_at: new Date().toISOString(),
    }));
    for (let i = 0; i < records.length; i += 50) {
      await client
        .from('app_leads')
        .upsert(records.slice(i, i + 50), { onConflict: 'job_id,place_id' });
    }
  } catch {
    // non-fatal
  }
}

export async function cloudGetJobLeads(jobId: string, limit = 500): Promise<LeadItem[] | null> {
  const client = getServiceClient();
  if (!client) return null;
  try {
    const { data, error } = await client
      .from('app_leads')
      .select('lead_json')
      .eq('job_id', jobId)
      .limit(limit);
    if (error || !data) return null;
    return data.map((r) => r.lead_json as LeadItem).filter(Boolean);
  } catch {
    return null;
  }
}

export async function cloudGetUserLeads(email: string, limit = 500): Promise<LeadItem[] | null> {
  const client = getServiceClient();
  if (!client) return null;
  try {
    const { data, error } = await client
      .from('app_leads')
      .select('lead_json')
      .eq('user_email', email.trim().toLowerCase())
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error || !data) return null;
    return data.map((r) => r.lead_json as LeadItem).filter(Boolean);
  } catch {
    return null;
  }
}

// --- Logs ---
export async function cloudLogEvent(
  level: string,
  source: string,
  message: string,
  jobId?: string | null,
  metadata?: Record<string, unknown> | null
): Promise<void> {
  const client = getServiceClient();
  if (!client) return;
  try {
    await client.from('system_logs').insert({
      timestamp: new Date().toISOString(),
      level: level.toUpperCase(),
      source,
      message,
      job_id: jobId || null,
      metadata: metadata || {},
    });
  } catch {
    // ignore
  }
}
