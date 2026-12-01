export interface SocialLinks {
  facebook: string | null;
  instagram: string | null;
  linkedin: string | null;
  whatsapp: string | null;
}

export interface LeadItem {
  place_id: string;
  name: string;
  category: string | null;
  phone: string | null;
  website_status: 'No Website' | 'Social Link Only' | 'Has Own Website';
  website_url: string | null;
  social_links: SocialLinks;
  emails: string[];
  email_type?: string | null;
  email_verification_status?: string | null;
  shared_contact_flag?: string | null;
  cms_tech: string | null;
  rating: number | null;
  reviews_count: number;
  price_range: string | null;
  is_unclaimed_business: boolean;
  neighborhood: string | null;
  address: string | null;
  lat: number | null;
  lon: number | null;
  order_link: string | null;
  google_maps_url: string;
  source_query: string | null;
  is_service_area?: boolean;
}

export interface SubLocation {
  area_name: string;
  lat: number;
  lon: number;
  radius: number;
}

export interface FilterConfig {
  website_requirement: 'no_website' | 'has_real_website' | 'any';
  must_have_phone: boolean;
  must_have_email: boolean;
  min_rating: number;
  max_rating: number | null;
  min_reviews: number;
  max_reviews: number | null;
  max_pages_per_search: number;
}

export interface EnrichmentConfig {
  enabled: boolean;
  extract_emails: boolean;
  extract_socials: boolean;
  detect_cms: boolean;
  audit_seo: boolean;
}

export interface ActionPlan {
  user_prompt: string;
  keywords: string[];
  country_code: string;
  language: string;
  target_leads: number | null;
  sub_locations: SubLocation[];
  filters: FilterConfig;
  enrichment: EnrichmentConfig;
}

export interface UserRecord {
  id: string;
  name: string;
  full_name: string;
  email: string;
  password_hash: string;
  approved: boolean;
  approval_requested: boolean;
  daily_limit: number;
  role: string;
  created_at: string;
}

export interface JobProxyEntry {
  proxy_id: string;
  label: string;
  mode: 'proxy' | 'direct';
  requests: number;
  successes: number;
  failures: number;
  blocked: boolean;
  block_reasons: string[];
  last_used_at: string;
}

export interface JobRecord {
  job_id: string;
  session_owner: string;
  is_authenticated: boolean;
  user_email: string | null;
  prompt: string;
  status: 'running' | 'completed' | 'stopped' | 'limit_reached' | 'failed';
  current_area: string;
  leads_count: number;
  target_leads: number;
  scrape_website: boolean;
  audit_seo: boolean;
  created_at: string;
  started_at: string;
  completed_at?: string;
  duration_seconds: number;
  error_message?: string | null;
  applied_filters?: Record<string, unknown>;
}

export interface StoredLeadRow {
  id: number;
  job_id: string;
  place_id: string;
  lead: LeadItem;
}

export interface JobLogRecord {
  id: number;
  job_id: string;
  timestamp: string;
  level: string;
  message: string;
}

export interface SystemLogRecord {
  id: number;
  timestamp: string;
  level: string;
  source: string;
  message: string;
  job_id?: string | null;
  kind?: string;
  metadata?: Record<string, unknown> | null;
}

export interface ReviewRecord {
  id: number;
  name: string;
  rating: number;
  comment: string;
  wants_paid_version: boolean;
  created_at: string;
}
