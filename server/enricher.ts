import dns from 'dns/promises';
import net from 'net';
import * as cheerio from 'cheerio';
import { fetch as undiciFetch } from 'undici';
import { extractFetchErrorInfo, proxyManager, type ProxyEndpoint } from './proxy.ts';
import { store } from './store.ts';
import type { LeadItem } from './types.ts';

const FREE_WEBMAIL_DOMAINS = new Set([
  'gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'live.com',
  'aol.com', 'icloud.com', 'me.com', 'protonmail.com', 'proton.me', 'ymail.com',
]);

const ROLE_PREFIXES = new Set([
  'info', 'contact', 'hello', 'support', 'sales', 'admin', 'office',
  'team', 'help', 'service', 'services', 'enquiries', 'inquiries', 'mail', 'hello', 'billing',
]);

const JUNK_EMAIL_DOMAINS = new Set([
  'example.com', 'example.org', 'domain.com', 'email.com', 'yoursite.com',
  'wixpress.com', 'sentry.io', 'sentry-next.wixpress.com', 'squarespace.com',
  'w3.org', 'schema.org', 'wordpress.org', 'googleapis.com', 'gstatic.com',
  'cloudflare.com', 'fontawesome.com', 'jquery.com',
]);

const JUNK_EXTENSIONS = /\.(png|jpe?g|gif|svg|webp|ico|css|js|woff2?|ttf|eot|mp4|pdf|zip|xml)$/i;

const SKIP_SUBPAGE_PATTERNS =
  /\.(pdf|jpe?g|png|gif|svg|webp|zip|rar|mp4|mp3|doc|docx|xls|xlsx|css|js)$/i;

const SKIP_SUBPAGE_PATHS =
  /\/(wp-admin|wp-login|wp-content|wp-includes|cart|checkout|my-account|login|register|signup|signin|search|feed|tag|category|product|shop|blog\/\d|cdn-cgi)\b/i;

const SUBPAGE_PRIORITIES: Array<{ pattern: RegExp; score: number }> = [
  { pattern: /\b(contact(?:-us|_us|us)?|get-in-touch|reach-us|enquiry|inquiry|book-now|appointment)\b/i, score: 100 },
  { pattern: /\b(about(?:-us|_us|us)?|who-we-are|our-story|company|profile|overview)\b/i, score: 85 },
  { pattern: /\b(leadership|team|our-team|people|staff|management|founders?|executives?|board|partners?|doctors?|attorneys?|dentists?)\b/i, score: 75 },
  { pattern: /\b(locations?|branches?|offices?|find-us|store-locator|visit-us)\b/i, score: 60 },
  { pattern: /\b(support|help|customer-care|customer-service|info|faq)\b/i, score: 45 },
  { pattern: /\b(impressum|legal|privacy|terms)\b/i, score: 30 },
];

/**
 * SSRF Guard: Ensures outbound website enrichment only connects to public HTTP(S) hosts
 * and never loopback, link-local metadata, or private RFC1918 networks.
 */
export function isSafePublicUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!host) return false;
    if (
      host === 'localhost' ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host === '0.0.0.0' ||
      host === '::1'
    ) {
      return false;
    }

    const ipType = net.isIP(host);
    if (ipType === 4) {
      const octets = host.split('.').map(Number);
      if (octets[0] === 10) return false;
      if (octets[0] === 127) return false;
      if (octets[0] === 0) return false;
      if (octets[0] === 169 && octets[1] === 254) return false;
      if (octets[0] === 192 && octets[1] === 168) return false;
      if (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) return false;
    } else if (ipType === 6) {
      if (host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function decodeCloudflareEmail(hex: string): string | null {
  try {
    const clean = hex.trim();
    if (clean.length < 4) return null;
    const key = parseInt(clean.slice(0, 2), 16);
    let out = '';
    for (let i = 2; i < clean.length; i += 2) {
      out += String.fromCharCode(parseInt(clean.slice(i, i + 2), 16) ^ key);
    }
    return out.trim().toLowerCase();
  } catch {
    return null;
  }
}

function isValidEmail(email: string): boolean {
  const clean = email.trim().toLowerCase();
  if (!clean || clean.length > 120) return false;
  if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,12}$/i.test(clean)) return false;
  if (JUNK_EXTENSIONS.test(clean)) return false;
  const domain = clean.split('@')[1];
  if (!domain || JUNK_EMAIL_DOMAINS.has(domain)) return false;
  if (domain.includes('wixpress.com') || domain.includes('sentry.io')) return false;
  return true;
}

function extractDomain(urlStr?: string | null): string {
  if (!urlStr) return '';
  try {
    return new URL(urlStr).hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return '';
  }
}

export function classifyEmailType(email: string, websiteUrl?: string | null): string {
  const clean = email.trim().toLowerCase();
  const [local, domain] = clean.split('@');
  if (!local || !domain) return 'Unknown';
  const siteDomain = extractDomain(websiteUrl);
  if (siteDomain && (domain === siteDomain || domain.endsWith(`.${siteDomain}`) || siteDomain.endsWith(`.${domain}`))) {
    return ROLE_PREFIXES.has(local) ? 'Role Business Email' : 'Domain Email';
  }
  if (FREE_WEBMAIL_DOMAINS.has(domain)) return 'Free Webmail';
  return ROLE_PREFIXES.has(local) ? 'Role Email' : 'Custom Domain';
}

const mxCache = new Map<string, string>();

export async function verifyEmailMx(email: string): Promise<string> {
  const domain = email.trim().toLowerCase().split('@')[1];
  if (!domain) return 'Invalid Syntax';
  if (mxCache.has(domain)) return mxCache.get(domain)!;
  try {
    const records = await Promise.race([
      dns.resolveMx(domain),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('DNS timeout')), 2500)),
    ]);
    const status = Array.isArray(records) && records.length > 0 ? 'MX Verified' : 'No MX Record';
    mxCache.set(domain, status);
    return status;
  } catch {
    mxCache.set(domain, 'Unverified');
    return 'Unverified';
  }
}

function detectCms(html: string, headers?: Headers): string | null {
  const low = html.toLowerCase();
  const poweredBy = (headers?.get('x-powered-by') || '').toLowerCase();
  const generatorMatch = low.match(/<meta[^>]+name=["']generator["'][^>]+content=["']([^"']+)["']/i);
  const generator = generatorMatch ? generatorMatch[1].toLowerCase() : '';

  if (headers?.get('x-shopify-stage') || low.includes('cdn.shopify.com') || low.includes('shopify.theme')) {
    return 'Shopify';
  }
  if (low.includes('wp-content') || low.includes('wp-includes') || generator.includes('wordpress')) {
    if (low.includes('elementor')) return 'WordPress / Elementor';
    if (low.includes('woocommerce')) return 'WordPress / WooCommerce';
    if (low.includes('divi')) return 'WordPress / Divi';
    return 'WordPress';
  }
  if (headers?.get('x-wix-request-id') || low.includes('wixstatic.com') || low.includes('wix.com')) {
    return 'Wix';
  }
  if (low.includes('squarespace.com') || low.includes('static1.squarespace')) return 'Squarespace';
  if (low.includes('webflow.com') || low.includes('data-wf-site')) return 'Webflow';
  if (low.includes('__next_data__') || low.includes('/_next/') || poweredBy.includes('next.js')) return 'Next.js';
  if (low.includes('__nuxt') || low.includes('/_nuxt/')) return 'Nuxt.js';
  if (low.includes('framerusercontent.com') || generator.includes('framer')) return 'Framer';
  if (low.includes('hs-scripts.com') || generator.includes('hubspot')) return 'HubSpot CMS';
  if (generator.includes('joomla') || low.includes('/media/jui/')) return 'Joomla';
  if (generator.includes('drupal') || headers?.get('x-drupal-cache') || low.includes('drupal-settings-json')) {
    return 'Drupal';
  }
  if (low.includes('mage/cookies') || low.includes('magento')) return 'Magento';
  if (generator.includes('ghost')) return 'Ghost';
  if (low.includes('godaddy') || low.includes('wsimg.com')) return 'GoDaddy';
  if (low.includes('weebly.com') || low.includes('editmysite.com')) return 'Weebly';
  if (low.includes('bootstrap')) return 'Bootstrap';
  return null;
}

function extractJsonLdObjects($: cheerio.CheerioAPI): Array<Record<string, unknown>> {
  const objects: Array<Record<string, unknown>> = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).html();
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw);
      const pushNode = (node: unknown) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
          node.forEach(pushNode);
          return;
        }
        const rec = node as Record<string, unknown>;
        objects.push(rec);
        if (Array.isArray(rec['@graph'])) {
          rec['@graph'].forEach(pushNode);
        }
      };
      pushNode(parsed);
    } catch {
      // ignore malformed JSON-LD
    }
  });
  return objects;
}

function extractAddressFromJsonLd(jsonLd: Array<Record<string, unknown>>): string | null {
  for (const obj of jsonLd) {
    const addr = obj.address;
    if (!addr) continue;
    if (typeof addr === 'string') {
      const clean = addr.replace(/\s+/g, ' ').trim();
      if (clean.length >= 6 && clean.length <= 220) return clean;
    } else if (typeof addr === 'object' && !Array.isArray(addr)) {
      const rec = addr as Record<string, unknown>;
      const parts: string[] = [];
      for (const key of ['streetAddress', 'addressLocality', 'addressRegion', 'postalCode', 'addressCountry']) {
        const val = rec[key];
        let str = '';
        if (typeof val === 'string') str = val.replace(/\s+/g, ' ').trim();
        else if (val && typeof val === 'object' && typeof (val as Record<string, unknown>).name === 'string') {
          str = String((val as Record<string, unknown>).name).replace(/\s+/g, ' ').trim();
        }
        if (str && !parts.some((p) => p.toLowerCase() === str.toLowerCase())) {
          parts.push(str);
        }
      }
      if (parts.length >= 2) return parts.join(', ').slice(0, 220);
    }
  }
  return null;
}

function extractEmailsFromHtml($: cheerio.CheerioAPI, rawHtml: string, jsonLd: Array<Record<string, unknown>>): Set<string> {
  const found = new Set<string>();

  // 1. mailto: links
  $('a[href^="mailto:"]').each((_, el) => {
    const href = $(el).attr('href') || '';
    const candidate = decodeURIComponent(href.replace(/^mailto:/i, '').split('?')[0]).trim().toLowerCase();
    if (isValidEmail(candidate)) found.add(candidate);
  });

  // 2. Cloudflare XOR email protection
  $('[data-cfemail]').each((_, el) => {
    const hex = $(el).attr('data-cfemail');
    if (hex) {
      const decoded = decodeCloudflareEmail(hex);
      if (decoded && isValidEmail(decoded)) found.add(decoded);
    }
  });
  const cfMatches = rawHtml.match(/\/cdn-cgi\/l\/email-protection#([0-9a-f]{4,})/gi) || [];
  for (const m of cfMatches) {
    const hex = m.split('#')[1];
    if (hex) {
      const decoded = decodeCloudflareEmail(hex);
      if (decoded && isValidEmail(decoded)) found.add(decoded);
    }
  }

  // 3. Schema.org JSON-LD email
  for (const obj of jsonLd) {
    const em = obj.email;
    if (typeof em === 'string') {
      const clean = em.replace(/^mailto:/i, '').trim().toLowerCase();
      if (isValidEmail(clean)) found.add(clean);
    }
  }

  // 4. De-obfuscated text + raw HTML regex
  const text = rawHtml
    .replace(/\[at\]|\(at\)|\s+at\s+(?=[a-z0-9.-]+\.[a-z]{2,})/gi, '@')
    .replace(/\[dot\]|\(dot\)/gi, '.');
  const matches = text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,10}/g) || [];
  for (const m of matches) {
    const lower = m.toLowerCase();
    if (isValidEmail(lower)) found.add(lower);
  }
  return found;
}

function cleanCandidatePhone(raw: string): string | null {
  const cleaned = raw.replace(/[^\d+()\-\s.]/g, '').replace(/\s+/g, ' ').trim();
  const digits = cleaned.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return null;
  // Reject obvious fake sequences like 0000000000, 1234567890, or dates like 2024-01-15
  if (/^(\d)\1{6,}$/.test(digits)) return null;
  if (/^(?:19|20)\d{2}[-./](?:0[1-9]|1[0-2])[-./](?:0[1-9]|[12]\d|3[01])$/.test(cleaned)) return null;
  if (digits === '1234567890' || digits === '0123456789') return null;
  return cleaned;
}

function extractPhoneFromHtml($: cheerio.CheerioAPI, jsonLd: Array<Record<string, unknown>>): string | null {
  // 1. tel: links (highest confidence)
  let bestTel: string | null = null;
  $('a[href^="tel:"]').each((_, el) => {
    if (bestTel) return;
    const href = ($(el).attr('href') || '').replace(/^tel:/i, '').split('?')[0];
    const candidate = cleanCandidatePhone(decodeURIComponent(href));
    if (candidate) bestTel = candidate;
  });
  if (bestTel) return bestTel;

  // 2. JSON-LD telephone field
  for (const obj of jsonLd) {
    const tel = obj.telephone;
    if (typeof tel === 'string') {
      const candidate = cleanCandidatePhone(tel);
      if (candidate) return candidate;
    }
  }

  // 3. Visible page text (excluding scripts/styles/svgs)
  const clone = $.root().clone();
  clone.find('script, style, noscript, svg, template').remove();
  const visibleText = clone.text();
  const phoneRegex = /(?:\+?\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)[\s.-]?|\d{2,4}[\s.-])\d{3,4}[\s.-]\d{3,4}\b/g;
  const matches = visibleText.match(phoneRegex) || [];
  for (const m of matches) {
    const candidate = cleanCandidatePhone(m);
    if (candidate) return candidate;
  }

  return null;
}

function extractSocials(
  $: cheerio.CheerioAPI,
  existing: LeadItem['social_links'],
  jsonLd: Array<Record<string, unknown>>
): LeadItem['social_links'] {
  const socials = { ...existing };

  const inspectUrl = (rawHref: string) => {
    const href = rawHref.trim();
    if (!href || !/^https?:\/\//i.test(href)) return;
    const low = href.toLowerCase();
    if (
      !socials.facebook &&
      (low.includes('facebook.com/') || low.includes('fb.com/')) &&
      !low.includes('sharer') &&
      !low.includes('/share') &&
      !low.includes('facebook.com/tr')
    ) {
      socials.facebook = href;
    } else if (
      !socials.instagram &&
      low.includes('instagram.com/') &&
      !low.includes('/p/') &&
      !low.includes('/reel/')
    ) {
      socials.instagram = href;
    } else if (
      !socials.linkedin &&
      low.includes('linkedin.com/') &&
      !low.includes('sharearticle') &&
      !low.includes('/sharing/')
    ) {
      socials.linkedin = href;
    } else if (
      !socials.whatsapp &&
      (low.includes('wa.me/') || low.includes('api.whatsapp.com/') || low.includes('chat.whatsapp.com/'))
    ) {
      socials.whatsapp = href;
    }
  };

  $('a[href]').each((_, el) => {
    const href = $(el).attr('href') || '';
    if (href) inspectUrl(href);
  });

  for (const obj of jsonLd) {
    const sameAs = obj.sameAs;
    if (typeof sameAs === 'string') inspectUrl(sameAs);
    else if (Array.isArray(sameAs)) {
      sameAs.forEach((item) => {
        if (typeof item === 'string') inspectUrl(item);
      });
    }
  }

  return socials;
}

/**
 * Discovers and ranks relevant internal subpages on the website homepage
 * (Contact, Contact Us, About, About Us, Leadership, Team, Locations, etc.)
 */
function discoverTargetSubpages($: cheerio.CheerioAPI, baseUrl: string, maxSubpages = 5): string[] {
  const baseDomain = extractDomain(baseUrl);
  let normalizedBase = baseUrl;
  try {
    const u = new URL(baseUrl);
    normalizedBase = `${u.origin}${u.pathname.replace(/\/+$/, '') || '/'}`;
  } catch {
    // ignore
  }

  const scoredMap = new Map<string, number>();

  $('a[href]').each((_, el) => {
    const href = ($(el).attr('href') || '').trim();
    const label = ($(el).text() || '').replace(/\s+/g, ' ').trim();
    if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:') || href.startsWith('javascript:')) {
      return;
    }
    try {
      const resolved = new URL(href, baseUrl);
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return;
      if (baseDomain && extractDomain(resolved.href) !== baseDomain) return;
      resolved.hash = '';
      const canonical = `${resolved.origin}${resolved.pathname.replace(/\/+$/, '') || '/'}`;
      if (canonical === normalizedBase) return;
      if (SKIP_SUBPAGE_PATTERNS.test(resolved.pathname) || SKIP_SUBPAGE_PATHS.test(resolved.pathname)) return;

      const targetText = `${resolved.pathname.replace(/[-_/]+/g, ' ')} ${label}`.toLowerCase();
      let bestScore = 0;
      for (const rule of SUBPAGE_PRIORITIES) {
        if (rule.pattern.test(targetText) && rule.score > bestScore) {
          bestScore = rule.score;
        }
      }
      if (bestScore > 0) {
        const prev = scoredMap.get(canonical) || 0;
        if (bestScore > prev) scoredMap.set(canonical, bestScore);
      }
    } catch {
      // ignore invalid URLs
    }
  });

  return Array.from(scoredMap.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxSubpages)
    .map(([url]) => url);
}

function selectBestEmail(emails: Set<string>, websiteUrl: string): string[] {
  if (!emails.size) return [];
  const siteDomain = extractDomain(websiteUrl);
  const scored = Array.from(emails).map((email) => {
    const [local, domain] = email.split('@');
    let score = 0;
    if (siteDomain && (domain === siteDomain || domain.endsWith(`.${siteDomain}`))) score += 60;
    if (!FREE_WEBMAIL_DOMAINS.has(domain)) score += 20;
    if (ROLE_PREFIXES.has(local)) score += 10;
    if (/noreply|no-reply|donotreply|bounce|mailer-daemon/.test(local)) score -= 100;
    return { email, score };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored[0] && scored[0].score > -50 ? [scored[0].email] : [];
}

function hasAnySocial(s: LeadItem['social_links']): boolean {
  return Boolean(s.facebook || s.instagram || s.linkedin || s.whatsapp);
}

function hasDomainEmail(emails: Set<string>, websiteUrl: string): boolean {
  const siteDomain = extractDomain(websiteUrl);
  if (!siteDomain) return emails.size > 0;
  for (const em of emails) {
    const d = em.split('@')[1] || '';
    if (d === siteDomain || d.endsWith(`.${siteDomain}`)) return true;
  }
  return false;
}

interface FetchResult {
  html: string;
  headers: Headers;
}

/**
 * Fetches website HTML using the assigned healthy proxy (rotating on proxy failure)
 * and automatically falling back to Direct Server IP when all proxies are down.
 */
async function fetchHtmlSmart(
  url: string,
  opts: { timeoutMs?: number; signal?: AbortSignal; preferredProxy?: ProxyEndpoint | null; jobId?: string }
): Promise<FetchResult | null> {
  if (opts.signal?.aborted || !isSafePublicUrl(url)) return null;

  const timeoutMs = opts.timeoutMs ?? 7500;
  const triedProxyIds = new Set<string>();
  const maxAttempts = 2;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (opts.signal?.aborted) return null;

    let endpoint: ProxyEndpoint | null = null;
    let ownsLease = false;

    if (attempt === 0 && opts.preferredProxy && (opts.preferredProxy.status === 'healthy' || opts.preferredProxy.status === 'untested')) {
      endpoint = opts.preferredProxy;
    } else {
      endpoint = proxyManager.acquire(triedProxyIds);
      ownsLease = Boolean(endpoint);
    }

    if (endpoint) triedProxyIds.add(endpoint.id);
    const proxyId = endpoint ? endpoint.id : 'direct_server_ip';
    const proxyLabel = endpoint ? endpoint.label : 'Direct Server IP';
    const proxyMode: 'proxy' | 'direct' = endpoint ? 'proxy' : 'direct';

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onAbort = () => controller.abort();
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    const started = Date.now();
    try {
      let currentUrl = url;
      let res = await undiciFetch(currentUrl, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        redirect: 'manual',
        signal: controller.signal,
        dispatcher: endpoint ? proxyManager.getDispatcher(endpoint) : undefined,
      });

      // Safely follow redirects up to 4 hops, checking every hop against SSRF guard
      let hops = 0;
      while (res.status >= 300 && res.status < 400 && hops < 4) {
        const location = res.headers.get('location');
        await res.body?.cancel().catch(() => {});
        if (!location) break;
        const nextUrl = new URL(location, currentUrl).toString();
        if (!isSafePublicUrl(nextUrl)) return null;
        currentUrl = nextUrl;
        hops++;
        res = await undiciFetch(currentUrl, {
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.9',
          },
          redirect: 'manual',
          signal: controller.signal,
          dispatcher: endpoint ? proxyManager.getDispatcher(endpoint) : undefined,
        });
      }

      if (res.status === 407) {
        await res.body?.cancel().catch(() => {});
        proxyManager.markFailed(endpoint, 'Proxy Auth 407', { httpStatus: 407 });
        store.recordJobProxyEvent(opts.jobId, {
          proxyId,
          label: proxyLabel,
          mode: proxyMode,
          ok: false,
          blocked: true,
          reason: 'Proxy Auth 407',
        });
        continue;
      }
      if (res.status === 429 || res.status === 503) {
        await res.body?.cancel().catch(() => {});
        if (endpoint) proxyManager.markFailed(endpoint, `HTTP ${res.status}`, { httpStatus: res.status });
        store.recordJobProxyEvent(opts.jobId, {
          proxyId,
          label: proxyLabel,
          mode: proxyMode,
          ok: false,
          blocked: true,
          reason: `Web HTTP ${res.status}`,
        });
        continue;
      }
      if (res.status === 403 && endpoint) {
        store.recordJobProxyEvent(opts.jobId, {
          proxyId,
          label: proxyLabel,
          mode: proxyMode,
          ok: false,
          blocked: true,
          reason: 'Web WAF 403',
        });
        if (attempt + 1 < maxAttempts) {
          // Shared proxy IP may be blocked by site WAF; try one alternate proxy or direct fallback
          await res.body?.cancel().catch(() => {});
          continue;
        }
        await res.body?.cancel().catch(() => {});
        return null;
      }
      if (endpoint) {
        proxyManager.markSuccess(endpoint, Date.now() - started);
      }
      store.recordJobProxyEvent(opts.jobId, {
        proxyId,
        label: proxyLabel,
        mode: proxyMode,
        ok: true,
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return null;
      }

      const ct = res.headers.get('content-type') || '';
      if (ct && !ct.includes('text/html') && !ct.includes('application/xhtml')) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      const text = await res.text();
      return { html: text.slice(0, 650_000), headers: res.headers };
    } catch (err) {
      if (opts.signal?.aborted) return null;
      const info = extractFetchErrorInfo(err, timedOut);
      if (endpoint && info.isProxyTransportError) {
        proxyManager.markFailed(
          endpoint,
          info.message,
          info.isAuthError ? { httpStatus: 407 } : undefined
        );
        store.recordJobProxyEvent(opts.jobId, {
          proxyId,
          label: proxyLabel,
          mode: proxyMode,
          ok: false,
          blocked: true,
          reason: `Proxy ${info.message}`,
        });
        continue;
      }
      // Website itself timed out or rejected TLS/host; avoid penalizing a healthy proxy
      store.recordJobProxyEvent(opts.jobId, {
        proxyId,
        label: proxyLabel,
        mode: proxyMode,
        ok: false,
        blocked: false,
        reason: null,
      });
      return null;
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (ownsLease) proxyManager.release(endpoint);
    }
  }

  return null;
}

function isInfoComplete(
  lead: LeadItem,
  allEmails: Set<string>,
  websiteUrl: string,
  opts: { extractEmails: boolean; extractSocials: boolean; detectCms: boolean }
): boolean {
  const emailDone = !opts.extractEmails || hasDomainEmail(allEmails, websiteUrl);
  const phoneDone = Boolean(lead.phone && lead.phone.trim());
  const socialDone = !opts.extractSocials || hasAnySocial(lead.social_links);
  return emailDone && phoneDone && socialDone;
}

/**
 * Smart Multi-Page Website Analyzer:
 * 1. Scrapes homepage first and discovers prioritized subpages (Contact, About, Leadership/Team, Locations, Support).
 * 2. If all required info (Domain Email + Phone + Social) is already found on homepage, stops immediately
 *    and moves straight to the next website!
 * 3. Otherwise crawls discovered subpages one by one (up to 5 max) and stops the instant all missing info is found.
 */
export async function enrichSingleLead(
  lead: LeadItem,
  opts: {
    extractEmails: boolean;
    extractSocials: boolean;
    detectCms: boolean;
    maxSubpages?: number;
    signal?: AbortSignal;
    workerProxy?: ProxyEndpoint | null;
    jobId?: string;
  }
): Promise<LeadItem> {
  if (lead.website_status !== 'Has Own Website' || !lead.website_url) {
    if (!lead.address && lead.is_service_area) {
      return { ...lead, address: 'Service Area Business (Hidden on Maps)' };
    }
    return lead;
  }
  if (opts.signal?.aborted) return lead;

  const homeRes = await fetchHtmlSmart(lead.website_url, {
    timeoutMs: 7500,
    signal: opts.signal,
    preferredProxy: opts.workerProxy,
    jobId: opts.jobId,
  });
  if (!homeRes || opts.signal?.aborted) {
    if (!lead.address && lead.is_service_area) {
      return { ...lead, address: 'Service Area Business (Hidden on Maps)' };
    }
    return lead;
  }

  const $home = cheerio.load(homeRes.html);
  const homeJsonLd = extractJsonLdObjects($home);
  const updated: LeadItem = { ...lead, social_links: { ...lead.social_links } };

  if (opts.detectCms && !updated.cms_tech) {
    updated.cms_tech = detectCms(homeRes.html, homeRes.headers);
  }
  if (opts.extractSocials) {
    updated.social_links = extractSocials($home, updated.social_links, homeJsonLd);
  }
  if (!updated.phone) {
    updated.phone = extractPhoneFromHtml($home, homeJsonLd);
  }
  if (!updated.address) {
    updated.address = extractAddressFromJsonLd(homeJsonLd);
  }

  const allEmails = opts.extractEmails ? extractEmailsFromHtml($home, homeRes.html, homeJsonLd) : new Set<string>();

  // Smart Early-Stop: Only visit subpages if something important is still missing!
  if (!isInfoComplete(updated, allEmails, lead.website_url, opts) && !opts.signal?.aborted) {
    const subpages = discoverTargetSubpages($home, lead.website_url, opts.maxSubpages ?? 5);

    for (const subUrl of subpages) {
      if (opts.signal?.aborted) break;
      if (isInfoComplete(updated, allEmails, lead.website_url, opts)) break;

      const subRes = await fetchHtmlSmart(subUrl, {
        timeoutMs: 4000,
        signal: opts.signal,
        preferredProxy: opts.workerProxy,
        jobId: opts.jobId,
      });
      if (!subRes || opts.signal?.aborted) continue;

      const $sub = cheerio.load(subRes.html);
      const subJsonLd = extractJsonLdObjects($sub);

      if (opts.extractEmails) {
        for (const em of extractEmailsFromHtml($sub, subRes.html, subJsonLd)) {
          allEmails.add(em);
        }
      }
      if (opts.extractSocials) {
        updated.social_links = extractSocials($sub, updated.social_links, subJsonLd);
      }
      if (!updated.phone) {
        updated.phone = extractPhoneFromHtml($sub, subJsonLd);
      }
      if (!updated.address) {
        updated.address = extractAddressFromJsonLd(subJsonLd);
      }
      if (opts.detectCms && !updated.cms_tech) {
        updated.cms_tech = detectCms(subRes.html, subRes.headers);
      }

      // Stop crawling remaining subpages the moment all target fields are found
      if (isInfoComplete(updated, allEmails, lead.website_url, opts)) {
        break;
      }
    }
  }

  if (opts.extractEmails && !opts.signal?.aborted) {
    updated.emails = selectBestEmail(allEmails, lead.website_url);
    if (updated.emails.length) {
      updated.email_type = classifyEmailType(updated.emails[0], lead.website_url);
      updated.email_verification_status = await verifyEmailMx(updated.emails[0]);
    }
  }

  if (!updated.address && updated.is_service_area) {
    updated.address = 'Service Area Business (Hidden on Maps)';
  }

  return updated;
}

/**
 * 10-Worker Proxy-Managed Enrichment Pool:
 * - Spawns up to 10 workers, each paired with a distinct healthy proxy.
 * - Dynamically scales down excess workers if proxies go down (preventing rate-limit bursts).
 * - Automatically falls back to throttled Direct Server IP mode (up to 3 workers) if all proxies are exhausted.
 */
export async function enrichLeadsConcurrently(
  leads: LeadItem[],
  opts: {
    extractEmails: boolean;
    extractSocials: boolean;
    detectCms: boolean;
    concurrency?: number;
    signal?: AbortSignal;
    jobId?: string;
    shouldStop?: () => boolean;
    onLeadCompleted?: (lead: LeadItem) => void | Promise<void>;
  }
): Promise<LeadItem[]> {
  if (!leads.length) return [];

  const desiredWorkers = Math.max(1, Math.min(opts.concurrency ?? 10, 10));
  const initialPlan = proxyManager.getExecutionPlan(desiredWorkers);
  const maxSpawn = Math.min(leads.length, Math.max(initialPlan.activeWorkers, 1));

  const results = new Array<LeadItem>(leads.length);
  let cursor = 0;

  async function worker(workerIndex: number): Promise<void> {
    while (cursor < leads.length) {
      if (opts.signal?.aborted || opts.shouldStop?.()) break;

      // Dynamic Smart Control: re-check healthy proxy count before each lead
      const livePlan = proxyManager.getExecutionPlan(desiredWorkers);
      if (workerIndex >= livePlan.activeWorkers) {
        // Excess worker powers down cleanly when proxy pool shrinks or switches to Direct IP fallback
        break;
      }

      const idx = cursor++;
      if (idx >= leads.length) break;

      const lead = leads[idx];
      const leasedProxy = livePlan.mode === 'proxy' ? proxyManager.acquire() : null;

      try {
        const enriched = await enrichSingleLead(lead, {
          extractEmails: opts.extractEmails,
          extractSocials: opts.extractSocials,
          detectCms: opts.detectCms,
          maxSubpages: 5,
          signal: opts.signal,
          workerProxy: leasedProxy,
          jobId: opts.jobId,
        });
        results[idx] = enriched;
        if (opts.onLeadCompleted && !opts.signal?.aborted && !opts.shouldStop?.()) {
          await opts.onLeadCompleted(enriched);
        }
      } catch {
        const fallbackLead =
          !lead.address && lead.is_service_area
            ? { ...lead, address: 'Service Area Business (Hidden on Maps)' }
            : lead;
        results[idx] = fallbackLead;
        if (opts.onLeadCompleted && !opts.signal?.aborted && !opts.shouldStop?.()) {
          await opts.onLeadCompleted(fallbackLead);
        }
      } finally {
        if (leasedProxy) proxyManager.release(leasedProxy);
      }

      // Polite jitter when running in Direct Server IP fallback mode
      if (livePlan.mode === 'direct' && !opts.signal?.aborted && !opts.shouldStop?.()) {
        await new Promise((r) => setTimeout(r, 250 + Math.random() * 250));
      }
    }
  }

  const workers = Array.from({ length: maxSpawn }, (_, i) => worker(i));
  await Promise.all(workers);

  // If workers scaled down mid-batch and some leads remained unvisited, finish safely with remaining active workers
  if (cursor < leads.length && !opts.signal?.aborted && !opts.shouldStop?.()) {
    const fallbackPlan = proxyManager.getExecutionPlan(desiredWorkers);
    const finishWorkers = Array.from(
      { length: Math.min(fallbackPlan.activeWorkers, leads.length - cursor) },
      (_, i) => worker(i)
    );
    await Promise.all(finishWorkers);
  }

  return results.map((r, i) => r || leads[i]);
}
