-- LeadPulse Harvester Pro — Supabase PostgreSQL Schema
-- Run this once in Supabase Dashboard -> SQL Editor

CREATE TABLE IF NOT EXISTS public.app_users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL DEFAULT '',
  approved BOOLEAN NOT NULL DEFAULT FALSE,
  daily_limit INTEGER NOT NULL DEFAULT 200,
  approval_requested BOOLEAN NOT NULL DEFAULT TRUE,
  last_login_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.app_jobs (
  job_id TEXT PRIMARY KEY,
  session_owner TEXT NOT NULL DEFAULT '',
  is_authenticated BOOLEAN NOT NULL DEFAULT FALSE,
  user_email TEXT,
  prompt TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'running',
  target_leads INTEGER NOT NULL DEFAULT 50,
  leads_scraped INTEGER NOT NULL DEFAULT 0,
  scrape_website BOOLEAN NOT NULL DEFAULT TRUE,
  audit_seo BOOLEAN NOT NULL DEFAULT FALSE,
  current_area TEXT NOT NULL DEFAULT '',
  error_message TEXT,
  duration_seconds DOUBLE PRECISION NOT NULL DEFAULT 0,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.app_leads (
  id BIGSERIAL PRIMARY KEY,
  job_id TEXT NOT NULL,
  user_email TEXT,
  place_id TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  phone TEXT,
  website_url TEXT,
  emails JSONB NOT NULL DEFAULT '[]'::jsonb,
  social_links JSONB NOT NULL DEFAULT '{}'::jsonb,
  address TEXT,
  rating DOUBLE PRECISION,
  lead_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT app_leads_job_place_unique UNIQUE (job_id, place_id)
);

CREATE TABLE IF NOT EXISTS public.job_logs (
  id BIGSERIAL PRIMARY KEY,
  job_id TEXT NOT NULL,
  timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  level TEXT NOT NULL DEFAULT 'INFO',
  message TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS public.system_logs (
  id BIGSERIAL PRIMARY KEY,
  timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  level TEXT NOT NULL DEFAULT 'INFO',
  source TEXT NOT NULL DEFAULT 'backend',
  message TEXT NOT NULL DEFAULT '',
  job_id TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE IF NOT EXISTS public.anonymous_quotas (
  session_owner TEXT PRIMARY KEY,
  date TEXT NOT NULL,
  total_leads_scraped INTEGER NOT NULL DEFAULT 0,
  jobs_count INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_app_leads_job_id ON public.app_leads(job_id);
CREATE INDEX IF NOT EXISTS idx_app_leads_user_email ON public.app_leads(user_email);
CREATE INDEX IF NOT EXISTS idx_app_jobs_user_email ON public.app_jobs(user_email);
CREATE INDEX IF NOT EXISTS idx_app_jobs_created_at ON public.app_jobs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_system_logs_timestamp ON public.system_logs(timestamp DESC);

-- Enable Row Level Security (backend uses service_role key; public/anon clients cannot query tables directly)
ALTER TABLE public.app_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.app_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.app_leads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.job_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.system_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.anonymous_quotas ENABLE ROW LEVEL SECURITY;
