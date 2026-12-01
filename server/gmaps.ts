import { fetch as undiciFetch } from 'undici';
import { extractFetchErrorInfo, proxyManager } from './proxy.ts';
import { store } from './store.ts';
import type { LeadItem, SocialLinks } from './types.ts';

const SOCIAL_OR_DIRECTORY_DOMAINS = [
  'facebook.com',
  'fb.com',
  'instagram.com',
  'linkedin.com',
  'linktr.ee',
  'wa.me',
  'youtube.com',
  'tiktok.com',
  'foodpanda.',
  'twitter.com',
  'x.com',
];

function safeGet(data: unknown, path: number[]): unknown {
  let curr: unknown = data;
  for (const idx of path) {
    if (Array.isArray(curr) && idx >= 0 && idx < curr.length && curr[idx] !== null && curr[idx] !== undefined) {
      curr = curr[idx];
    } else {
      return undefined;
    }
  }
  return curr;
}

export function buildPbParameter(lat: number, lon: number, offset = 0, radius = 3500): string {
  // CRITICAL: !1d=radius, !2d=LON first, !3d=LAT second, !7i20, !8i{offset}
  return (
    `!4m8!1m3!1d${radius}!2d${lon}!3d${lat}` +
    `!3m2!1i1024!2i768!4f13.1` +
    `!7i20!8i${offset}` +
    `!10b1!12m8!1m1!18b1!2m3!5m1!6e2!20e3!10b1!16b1`
  );
}

export function buildSearchUrl(params: {
  keyword: string;
  areaName: string;
  lat: number;
  lon: number;
  offset?: number;
  radius?: number;
  gl?: string;
  hl?: string;
}): string {
  const fullQuery = `${params.keyword} in ${params.areaName}`;
  const pb = buildPbParameter(params.lat, params.lon, params.offset ?? 0, params.radius ?? 3500);
  const hl = params.hl || 'en';
  const gl = params.gl || 'us';
  return `https://www.google.com/search?tbm=map&authuser=0&hl=${encodeURIComponent(hl)}&gl=${encodeURIComponent(gl)}&q=${encodeURIComponent(fullQuery)}&pb=${pb}`;
}

function unwrapGmapsJson(rawText: string): unknown[] {
  let text = (rawText || '').trim();
  if (!text) return [];
  if (text.startsWith('{')) {
    try {
      const outer = JSON.parse(text) as { d?: string };
      if (typeof outer.d === 'string') text = outer.d;
    } catch {
      // ignore
    }
  }
  const clean = text.replace(/^\)\]\}'[\n\s]*/, '').trim();
  if (!clean) return [];
  try {
    const parsed = JSON.parse(clean);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function classifyWebsite(rawUrl?: string | null): {
  status: 'No Website' | 'Social Link Only' | 'Has Own Website';
  url: string | null;
  socials: SocialLinks;
} {
  const socials: SocialLinks = { facebook: null, instagram: null, linkedin: null, whatsapp: null };
  if (!rawUrl || !String(rawUrl).trim()) {
    return { status: 'No Website', url: null, socials };
  }
  let urlStr = String(rawUrl).trim();
  if (/google\./i.test(urlStr) && urlStr.includes('/url')) {
    try {
      const u = new URL(urlStr.startsWith('http') ? urlStr : `https://${urlStr}`);
      const q = u.searchParams.get('q');
      if (q) urlStr = q;
    } catch {
      // ignore
    }
  }
  const lower = urlStr.toLowerCase();
  const isSocial = SOCIAL_OR_DIRECTORY_DOMAINS.some((d) => lower.includes(d));
  if (isSocial) {
    if (lower.includes('facebook.com') || lower.includes('fb.com')) socials.facebook = urlStr;
    else if (lower.includes('instagram.com')) socials.instagram = urlStr;
    else if (lower.includes('linkedin.com')) socials.linkedin = urlStr;
    else if (lower.includes('wa.me') || lower.includes('whatsapp')) socials.whatsapp = urlStr;
    return { status: 'Social Link Only', url: null, socials };
  }
  if (!/^https?:\/\//i.test(urlStr)) {
    urlStr = `https://${urlStr}`;
  }
  return { status: 'Has Own Website', url: urlStr, socials };
}

function checkIsUnclaimed(bData: unknown[]): boolean {
  const claimText = safeGet(bData, [57, 1]);
  if (typeof claimText === 'string' && /claim this business|own this business/i.test(claimText)) {
    return true;
  }
  const scan = (node: unknown, depth = 0): boolean => {
    if (depth > 3) return false;
    if (typeof node === 'string') {
      return /claim this business|own this business/i.test(node);
    }
    if (Array.isArray(node)) {
      return node.some((item) => scan(item, depth + 1));
    }
    return false;
  };
  return scan(bData);
}

function cleanText(val?: unknown): string {
  return String(val ?? '').replace(/\s+/g, ' ').trim();
}

function cleanPhoneNumber(phone: string | null, countryCode: string): string | null {
  if (!phone) return null;
  let cleaned = phone.replace(/[^\d+()\-\s]/g, '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  if (countryCode.toLowerCase() === 'bd') {
    const digits = cleaned.replace(/\D/g, '');
    if (digits.startsWith('880') && digits.length >= 13) {
      const rest = digits.slice(3);
      cleaned = `+880 ${rest.slice(0, 4)}-${rest.slice(4)}`;
    } else if (digits.startsWith('01') && digits.length === 11) {
      cleaned = `+880 ${digits.slice(1, 5)}-${digits.slice(5)}`;
    }
  }
  return cleaned;
}

function extractAddressFromBData(bData: unknown[], name: string): string | null {
  // 1. Primary formatted full address (bData[39])
  const primary = cleanText(safeGet(bData, [39]));
  if (primary) return primary;

  // 2. Address lines array (bData[2], e.g. ["20 St Thomas St", "London SE1 9RS", "United Kingdom"])
  const addrLines = safeGet(bData, [2]);
  if (Array.isArray(addrLines) && addrLines.length) {
    const parts: string[] = [];
    for (const part of addrLines) {
      const txt = cleanText(part);
      if (txt && !parts.some((p) => p.toLowerCase() === txt.toLowerCase())) {
        parts.push(txt);
      }
    }
    if (parts.length) return parts.join(', ');
  }

  // 3. Structured address components (bData[183][1]: [building, street, sublocality, city, postal, region, country])
  const struct = safeGet(bData, [183, 1]);
  if (Array.isArray(struct) && struct.length) {
    const parts: string[] = [];
    for (const idx of [0, 1, 2, 3, 5, 4, 6]) {
      const val = cleanText(struct[idx]);
      if (val && !parts.some((p) => p.toLowerCase() === val.toLowerCase())) {
        parts.push(val);
      }
    }
    if (parts.length) return parts.join(', ');
  }

  // 4. Fallback display label (bData[18], often "Business Name, Street, City")
  const fallback18 = cleanText(safeGet(bData, [18]));
  if (fallback18) {
    const lowerName = name.toLowerCase();
    if (fallback18.toLowerCase().startsWith(`${lowerName},`)) {
      const stripped = fallback18.slice(name.length + 1).trim();
      if (stripped) return stripped;
    }
    if (fallback18.toLowerCase() !== lowerName) {
      return fallback18;
    }
  }

  return null;
}

function extractNeighborhoodFromBData(bData: unknown[]): string | null {
  const n14 = cleanText(safeGet(bData, [14]));
  if (n14) return n14;

  // UK/European & newer Google Maps responses put locality/area in bData[166] (e.g. "London", "London, N1C 4AG")
  const n166 = cleanText(safeGet(bData, [166]));
  if (n166) return n166;

  // Structured locality/sublocality in bData[183][1][2] or [183][1][3]
  const n183Sub = cleanText(safeGet(bData, [183, 1, 2]));
  if (n183Sub) return n183Sub;
  const n183City = cleanText(safeGet(bData, [183, 1, 3]));
  if (n183City) return n183City;

  return null;
}

export function parseGmapsLeads(rawResponseText: string, sourceQuery: string, countryCode = 'us'): LeadItem[] {
  const root = unwrapGmapsJson(rawResponseText);
  if (!root.length) return [];
  const rawResults = safeGet(root, [0, 1]);
  if (!Array.isArray(rawResults)) return [];

  const leads: LeadItem[] = [];
  for (const item of rawResults) {
    if (!Array.isArray(item)) continue;
    const bData = safeGet(item, [14]);
    if (!Array.isArray(bData)) continue;

    const name = cleanText(safeGet(bData, [11]));
    const placeId = cleanText(safeGet(bData, [78]));
    if (!name || !placeId) continue;

    const categories = safeGet(bData, [13]);
    const categoryList = Array.isArray(categories) ? categories.map((c) => cleanText(c)).filter(Boolean) : [];
    const category = categoryList.length ? categoryList[0] : null;
    const isServiceArea = categoryList.some((c) => /service establishment/i.test(c));

    const neighborhood = extractNeighborhoodFromBData(bData);
    const address = extractAddressFromBData(bData, name);
    const rawPhone =
      safeGet(bData, [178, 0, 1, 1, 0]) ??
      safeGet(bData, [178, 0, 0]) ??
      safeGet(bData, [178, 0, 3]);
    const phone = cleanPhoneNumber(rawPhone ? String(rawPhone) : null, countryCode);

    const rawWebsite = safeGet(bData, [7, 0]);
    const classified = classifyWebsite(rawWebsite ? String(rawWebsite) : null);

    const ratingRaw = safeGet(bData, [4, 7]);
    const rating = typeof ratingRaw === 'number' && Number.isFinite(ratingRaw) ? ratingRaw : null;

    const reviewsRaw = safeGet(bData, [4, 8]);
    const reviewsCount = typeof reviewsRaw === 'number' && Number.isFinite(reviewsRaw) ? Math.trunc(reviewsRaw) : 0;

    const priceRangeRaw = safeGet(bData, [4, 2]);
    const priceRange = priceRangeRaw ? cleanText(priceRangeRaw) : null;

    const latRaw = safeGet(bData, [9, 2]);
    const lonRaw = safeGet(bData, [9, 3]);
    const lat = typeof latRaw === 'number' && Number.isFinite(latRaw) ? latRaw : null;
    const lon = typeof lonRaw === 'number' && Number.isFinite(lonRaw) ? lonRaw : null;

    const orderLinkRaw = safeGet(bData, [75, 0, 0, 2, 0, 1, 2, 0]);
    const orderLink = orderLinkRaw ? cleanText(orderLinkRaw) : null;

    leads.push({
      place_id: placeId,
      name,
      category,
      phone,
      website_status: classified.status,
      website_url: classified.url,
      social_links: classified.socials,
      emails: [],
      cms_tech: null,
      rating,
      reviews_count: reviewsCount,
      price_range: priceRange,
      is_unclaimed_business: checkIsUnclaimed(bData),
      neighborhood,
      address,
      lat,
      lon,
      order_link: orderLink,
      google_maps_url: `https://www.google.com/maps/place/?q=place_id:${encodeURIComponent(placeId)}`,
      source_query: sourceQuery,
      is_service_area: isServiceArea,
    });
  }
  return leads;
}

async function interruptibleSleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return true;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(false);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(true);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function fetchSinglePage(params: {
  keyword: string;
  areaName: string;
  lat: number;
  lon: number;
  offset?: number;
  radius?: number;
  gl?: string;
  hl?: string;
  retries?: number;
  signal?: AbortSignal;
  jobId?: string;
}): Promise<string | null> {
  if (params.signal?.aborted) return null;
  const url = buildSearchUrl(params);
  const retries = params.retries ?? 3;

  const headers: Record<string, string> = {
    Accept: '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
    Referer: 'https://www.google.com/maps',
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'X-Requested-With': 'XMLHttpRequest',
  };

  const triedProxyIds = new Set<string>();

  for (let attempt = 1; attempt <= retries; attempt++) {
    if (params.signal?.aborted) return null;
    const endpoint = proxyManager.acquire(triedProxyIds);
    if (endpoint) triedProxyIds.add(endpoint.id);

    const proxyId = endpoint ? endpoint.id : 'direct_server_ip';
    const proxyLabel = endpoint ? endpoint.label : 'Direct Server IP';
    const proxyMode: 'proxy' | 'direct' = endpoint ? 'proxy' : 'direct';

    const started = Date.now();
    let timedOut = false;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 15000);
      const onOuterAbort = () => controller.abort();
      params.signal?.addEventListener('abort', onOuterAbort, { once: true });

      const res = await undiciFetch(url, {
        headers,
        signal: controller.signal,
        dispatcher: proxyManager.getDispatcher(endpoint),
      });
      clearTimeout(timeout);
      params.signal?.removeEventListener('abort', onOuterAbort);

      if (res.status === 200) {
        proxyManager.markSuccess(endpoint, Date.now() - started);
        store.recordJobProxyEvent(params.jobId, {
          proxyId,
          label: proxyLabel,
          mode: proxyMode,
          ok: true,
        });
        return await res.text();
      }
      await res.body?.cancel().catch(() => {});
      const isBlockedStatus = [429, 403, 407, 503].includes(res.status);
      if (isBlockedStatus) {
        proxyManager.markFailed(endpoint, `HTTP ${res.status}`, { httpStatus: res.status });
      }
      store.recordJobProxyEvent(params.jobId, {
        proxyId,
        label: proxyLabel,
        mode: proxyMode,
        ok: false,
        blocked: isBlockedStatus,
        reason: isBlockedStatus ? `Maps HTTP ${res.status}` : `HTTP ${res.status}`,
      });
      const waitMs = (res.status === 429 || res.status === 403 ? 600 : 500) + Math.random() * 400;
      if (await interruptibleSleep(waitMs, params.signal)) return null;
    } catch (err) {
      const info = extractFetchErrorInfo(err, timedOut);
      proxyManager.markFailed(endpoint, info.message, info.isAuthError ? { httpStatus: 407 } : undefined);
      store.recordJobProxyEvent(params.jobId, {
        proxyId,
        label: proxyLabel,
        mode: proxyMode,
        ok: false,
        blocked: info.isAuthError || info.isProxyTransportError,
        reason: `Maps ${info.message}`,
      });
      if (params.signal?.aborted) return null;
      const waitMs = 450 * attempt + Math.random() * 250;
      if (await interruptibleSleep(waitMs, params.signal)) return null;
    } finally {
      proxyManager.release(endpoint);
    }
  }
  return null;
}

export async function fetchAllPagesForLocation(params: {
  keyword: string;
  areaName: string;
  lat: number;
  lon: number;
  radius?: number;
  maxPages?: number;
  gl?: string;
  hl?: string;
  signal?: AbortSignal;
  jobId?: string;
  shouldStop?: () => boolean;
  onPageLeads?: (leads: LeadItem[]) => void | Promise<void>;
}): Promise<LeadItem[]> {
  const maxPages = Math.min(6, Math.max(1, params.maxPages ?? 6));
  const seen = new Set<string>();
  const allLeads: LeadItem[] = [];
  const sourceQuery = `${params.keyword} in ${params.areaName}`;

  for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
    if (params.signal?.aborted || params.shouldStop?.()) break;
    const rawText = await fetchSinglePage({
      keyword: params.keyword,
      areaName: params.areaName,
      lat: params.lat,
      lon: params.lon,
      offset: pageIdx * 20,
      radius: params.radius,
      gl: params.gl,
      hl: params.hl,
      signal: params.signal,
      jobId: params.jobId,
    });
    if (!rawText || params.signal?.aborted) break;

    const pageLeads = parseGmapsLeads(rawText, sourceQuery, params.gl || 'us');
    if (!pageLeads.length) break;

    const newLeads: LeadItem[] = [];
    for (const lead of pageLeads) {
      if (!seen.has(lead.place_id)) {
        seen.add(lead.place_id);
        allLeads.push(lead);
        newLeads.push(lead);
      }
    }
    if (!newLeads.length) break;
    if (params.onPageLeads) {
      await params.onPageLeads(newLeads);
    }
    if (params.signal?.aborted || params.shouldStop?.()) break;
    if (pageLeads.length < 15) break;
    if (await interruptibleSleep(700 + Math.random() * 900, params.signal)) break;
  }

  return allLeads;
}
