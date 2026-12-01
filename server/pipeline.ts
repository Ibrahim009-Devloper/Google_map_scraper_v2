import { enrichLeadsConcurrently } from './enricher.ts';
import { fetchAllPagesForLocation } from './gmaps.ts';
import { ANONYMOUS_LEAD_LIMIT } from './security.ts';
import { store } from './store.ts';
import { cloudSaveLeads, cloudUpsertJob } from './supabase.ts';
import type { ActionPlan, LeadItem } from './types.ts';

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function isNonBusinessPin(lead: LeadItem): boolean {
  const noCat = !lead.category || !lead.category.trim();
  const zeroReviews = (lead.reviews_count || 0) === 0;
  const noPhone = !lead.phone || !lead.phone.trim();
  if (noCat && zeroReviews && noPhone) return true;

  if (lead.website_url) {
    try {
      const host = new URL(lead.website_url).hostname.replace(/^www\./, '').toLowerCase();
      if (host.endsWith('.gov') || host.endsWith('.edu') || host.includes('.gov.') || host.includes('.edu.')) {
        return true;
      }
    } catch {
      // ignore
    }
  }
  return false;
}

function isCategoryRelevant(leadCategory: string | null, keywords: string[], prompt: string): boolean {
  if (!leadCategory || !leadCategory.trim()) return true;
  if (!keywords.length) return true;
  const catLow = leadCategory.toLowerCase();
  const terms = [...keywords, prompt];
  for (const term of terms) {
    const tLow = term.toLowerCase().trim();
    if (!tLow) continue;
    if (catLow.includes(tLow) || tLow.includes(catLow)) return true;
    const words = tLow.split(/\s+/).filter((w) => w.length >= 4);
    for (const w of words) {
      const stem = w.endsWith('s') ? w.slice(0, -1) : w;
      if (catLow.includes(stem)) return true;
    }
  }
  return true;
}

function filterLead(lead: LeadItem, plan: ActionPlan): boolean {
  if (isNonBusinessPin(lead)) return false;

  const f = plan.filters;
  if (f.website_requirement === 'no_website') {
    if (lead.website_status !== 'No Website' && lead.website_status !== 'Social Link Only') return false;
  } else if (f.website_requirement === 'has_real_website') {
    if (lead.website_status !== 'Has Own Website') return false;
  }

  if (f.must_have_phone && (!lead.phone || !lead.phone.trim())) return false;

  if (f.min_rating > 0 || f.max_rating !== null) {
    if (lead.rating === null) return false;
    if (f.min_rating > 0 && lead.rating < f.min_rating) return false;
    if (f.max_rating !== null && lead.rating > f.max_rating) return false;
  }

  if (f.min_reviews > 0 && lead.reviews_count < f.min_reviews) return false;
  if (f.max_reviews !== null && lead.reviews_count > f.max_reviews) return false;

  if (!isCategoryRelevant(lead.category, plan.keywords, plan.user_prompt)) return false;

  return true;
}

export async function runPipeline(params: {
  plan: ActionPlan;
  jobId: string;
  sessionOwner: string;
  isAuthenticated: boolean;
  userEmail?: string | null;
  maxQuotaLimit?: number | null;
  signal: AbortSignal;
}): Promise<{ status: 'completed' | 'stopped' | 'limit_reached'; leads: LeadItem[]; totalRaw: number }> {
  const { plan, jobId, sessionOwner, isAuthenticated, userEmail = null, signal } = params;
  const startedAtMs = Date.now();
  const seenPlaceIds = new Set<string>();
  const collected: LeadItem[] = [];
  let totalRaw = 0;

  let effectiveTarget = plan.target_leads || 50;
  if (!isAuthenticated) {
    const anonUsage = store.getAnonymousUsage(sessionOwner);
    const remainingAnon = Math.max(0, ANONYMOUS_LEAD_LIMIT - anonUsage.total_leads_scraped);
    effectiveTarget = Math.min(effectiveTarget, remainingAnon);
  } else if (params.maxQuotaLimit && params.maxQuotaLimit > 0) {
    effectiveTarget = Math.min(effectiveTarget, params.maxQuotaLimit);
  }

  if (effectiveTarget <= 0) {
    const updated = store.updateJob(jobId, {
      status: 'limit_reached',
      current_area: 'Quota limit reached',
      completed_at: new Date().toISOString(),
    });
    if (updated) void cloudUpsertJob(updated);
    return { status: 'limit_reached', leads: [], totalRaw: 0 };
  }

  let limitReached = false;

  const activeFilterSummary: string[] = [];
  if (plan.filters.min_rating > 0) activeFilterSummary.push(`min_rating>=${plan.filters.min_rating}`);
  if (plan.filters.max_rating !== null) activeFilterSummary.push(`max_rating<=${plan.filters.max_rating}`);
  if (plan.filters.min_reviews > 0) activeFilterSummary.push(`min_reviews>=${plan.filters.min_reviews}`);
  if (plan.filters.max_reviews !== null) activeFilterSummary.push(`max_reviews<=${plan.filters.max_reviews}`);
  if (plan.filters.website_requirement !== 'any') activeFilterSummary.push(`website=${plan.filters.website_requirement}`);
  if (plan.filters.must_have_email) activeFilterSummary.push('must_have_email=true');
  if (plan.filters.must_have_phone) activeFilterSummary.push('must_have_phone=true');
  store.addJobLog(
    jobId,
    `Applied Plan -> keywords=[${plan.keywords.join(', ')}] | country=${plan.country_code} | zones=${plan.sub_locations.length} | filters: ${activeFilterSummary.length ? activeFilterSummary.join(', ') : 'none'}`,
    'PLAN'
  );

  for (const kw of plan.keywords) {
    if (signal.aborted || collected.length >= effectiveTarget) break;

    for (const loc of plan.sub_locations) {
      if (signal.aborted || collected.length >= effectiveTarget) break;

      const areaLabel = `${kw} in ${loc.area_name}`;
      store.updateJob(jobId, { current_area: areaLabel });
      store.addJobLog(jobId, `Scanning ${areaLabel}...`, 'INFO');

      const pageQueue: LeadItem[] = [];
      await fetchAllPagesForLocation({
        keyword: kw,
        areaName: loc.area_name,
        lat: loc.lat,
        lon: loc.lon,
        radius: loc.radius,
        maxPages: plan.filters.max_pages_per_search,
        gl: plan.country_code || 'us',
        hl: plan.language || 'en',
        signal,
        jobId,
        shouldStop: () => collected.length >= effectiveTarget,
        onPageLeads: async (rawBatch) => {
          totalRaw += rawBatch.length;
          const filteredBatch: LeadItem[] = [];
          for (const lead of rawBatch) {
            if (seenPlaceIds.has(lead.place_id)) continue;
            seenPlaceIds.add(lead.place_id);
            // Geo-sanity guard: reject wrong-continent remote pins > 250 km from searched sub-location
            if (lead.lat !== null && lead.lon !== null && Number.isFinite(loc.lat) && Number.isFinite(loc.lon)) {
              const distKm = haversineKm(loc.lat, loc.lon, lead.lat, lead.lon);
              if (distKm > 250) continue;
            }
            if (filterLead(lead, plan)) {
              filteredBatch.push(lead);
            }
          }
          if (!filteredBatch.length) return;

          if (plan.enrichment.enabled) {
            await enrichLeadsConcurrently(filteredBatch, {
              extractEmails: plan.enrichment.extract_emails,
              extractSocials: plan.enrichment.extract_socials,
              detectCms: plan.enrichment.detect_cms,
              concurrency: 10,
              signal,
              jobId,
              shouldStop: () => collected.length >= effectiveTarget,
              onLeadCompleted: (enriched) => {
                if (signal.aborted || collected.length >= effectiveTarget) return;
                if (plan.filters.must_have_email && (!enriched.emails || !enriched.emails.length)) {
                  return;
                }
                collected.push(enriched);
                const added = store.saveLeadsBatch(jobId, [enriched]);
                if (added > 0) {
                  void cloudSaveLeads(jobId, userEmail, [enriched]);
                }
                if (!isAuthenticated && added > 0) {
                  store.incrementAnonymousQuota(sessionOwner, added, 0);
                }
                pageQueue.push(enriched);
              },
            });
          } else {
            const room = effectiveTarget - collected.length;
            const accepted = filteredBatch.slice(0, Math.max(0, room)).map((lead) =>
              !lead.address && lead.is_service_area
                ? { ...lead, address: 'Service Area Business (Hidden on Maps)' }
                : lead
            );
            if (accepted.length) {
              collected.push(...accepted);
              const added = store.saveLeadsBatch(jobId, accepted);
              if (added > 0) {
                void cloudSaveLeads(jobId, userEmail, accepted);
              }
              if (!isAuthenticated && added > 0) {
                store.incrementAnonymousQuota(sessionOwner, added, 0);
              }
              pageQueue.push(...accepted);
            }
          }
        },
      });

      if (!isAuthenticated) {
        const usage = store.getAnonymousUsage(sessionOwner);
        if (usage.total_leads_scraped >= ANONYMOUS_LEAD_LIMIT) {
          limitReached = true;
          break;
        }
      }
    }
    if (limitReached) break;
  }

  const durationSeconds = Math.max(0.1, Number(((Date.now() - startedAtMs) / 1000).toFixed(1)));
  const finalStatus: 'completed' | 'stopped' | 'limit_reached' = signal.aborted
    ? 'stopped'
    : limitReached
      ? 'limit_reached'
      : 'completed';

  const finalJob = store.updateJob(jobId, {
    status: finalStatus,
    current_area:
      finalStatus === 'stopped'
        ? 'Stopped by user'
        : finalStatus === 'limit_reached'
          ? 'Free limit reached'
          : 'Completed',
    leads_count: collected.length,
    duration_seconds: durationSeconds,
    completed_at: new Date().toISOString(),
  });
  if (finalJob) {
    await cloudUpsertJob(finalJob);
  }
  if (collected.length) {
    await cloudSaveLeads(jobId, userEmail, collected);
  }

  store.addJobLog(
    jobId,
    `Finished (${finalStatus}): ${collected.length} leads saved in ${durationSeconds}s.`,
    finalStatus === 'stopped' ? 'WARN' : 'SUCCESS'
  );

  return { status: finalStatus, leads: collected, totalRaw };
}
