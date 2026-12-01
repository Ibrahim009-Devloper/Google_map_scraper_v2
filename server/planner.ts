import { GoogleGenAI, Type } from '@google/genai';
import type { ActionPlan, SubLocation } from './types.ts';

const PLANNER_SYSTEM_PROMPT = `You are an expert B2B Lead Generation Strategist and Geographic Data Planner.
Your job is to convert a user's natural language lead request into a strict JSON execution plan.

RULES:
1. KEYWORDS (CLEAN BUSINESS CATEGORY ONLY — NO CONVERSATIONAL OR FILTER WORDS):
   - Extract ONLY the clean business category/type to search on Google Maps.
   - ALWAYS strip conversational prefixes ("looking for", "find me", "give me", "i need", "search for") and filter modifiers ("low rating", "poor rating", "below 4 stars", "with email", "without website", "50 leads", location names).
   - Example: "looking for low rating b2b lead generation agency in london,uk" -> keywords: ["b2b lead generation agency"].
   - If the user specifies ONE category, return an array with ONLY THAT 1 CLEAN KEYWORD.
   - DO NOT invent or add unrelated categories unless the user explicitly asked for multiple categories.
2. GEO-SPLITTING & SUB-LOCATIONS (CRITICAL - MUST NEVER BE EMPTY):
   - "sub_locations" MUST NEVER BE EMPTY! Return 5 to 20 sub-locations with valid center Latitude (lat), Longitude (lon), and radius in meters (2500 to 4000).
   - If the user specifies a city or neighborhood, break it down into smaller neighborhoods/sub-areas around that city.
   - If the user specifies a country without a city, cover major metropolitan commercial hubs across that country.
   - If no location is specified, default to Dhaka, Bangladesh neighborhoods.
3. TARGET LEADS:
   - Extract integer lead count if specified (e.g. "50 leads", "10k leads"). Otherwise null. Never confuse star ratings with lead counts.
4. WEBSITE & CONTACT FILTERS:
   - "no_website" if user wants leads without websites; "has_real_website" if user wants businesses with websites; otherwise "any".
   - Set must_have_phone: true if user asks for phone numbers; set must_have_email: true if user asks for email addresses.
5. RATING & REVIEWS FILTERS (STRICT):
   - Extract exact min_rating, max_rating, min_reviews, max_reviews if mentioned (e.g. "under 3.8 stars" -> max_rating: 3.8; "above 4.5 stars" -> min_rating: 4.5).
   - Qualitative rating mapping:
     - "low rating", "low rated", "poor rating", "bad rating", "weak rating" -> min_rating: 0, max_rating: 4.0.
     - "high rating", "top rated", "best rated" -> min_rating: 4.5, max_rating: null.
   - Qualitative review mapping:
     - "low reviews", "few reviews" -> min_reviews: 0, max_reviews: 20.
6. COUNTRY & LANGUAGE:
   - Infer 2-letter country_code ("us", "gb", "bd", "in", "ca", "au", "ae", etc.) and language ("en").
7. PAGINATION:
   - Set max_pages_per_search to 6.
Respond ONLY with valid JSON matching the schema.`;

const CITY_HUBS: Array<{ match: RegExp; country: string; hubs: SubLocation[] }> = [
  {
    match: /\bmiami\b/i,
    country: 'us',
    hubs: [
      { area_name: 'Downtown Miami, FL', lat: 25.7743, lon: -80.1937, radius: 3500 },
      { area_name: 'Brickell, Miami, FL', lat: 25.7617, lon: -80.1918, radius: 3000 },
      { area_name: 'Coral Gables, FL', lat: 25.7215, lon: -80.2684, radius: 3500 },
      { area_name: 'Wynwood & Midtown, Miami, FL', lat: 25.8042, lon: -80.1989, radius: 3000 },
      { area_name: 'Coconut Grove, Miami, FL', lat: 25.7271, lon: -80.2416, radius: 3000 },
      { area_name: 'Miami Beach, FL', lat: 25.7907, lon: -80.13, radius: 3500 },
      { area_name: 'Doral, FL', lat: 25.8195, lon: -80.3553, radius: 3500 },
      { area_name: 'Kendall, Miami, FL', lat: 25.6793, lon: -80.3173, radius: 3500 },
    ],
  },
  {
    match: /\blittle rock\b/i,
    country: 'us',
    hubs: [
      { area_name: 'Downtown Little Rock, AR', lat: 34.7465, lon: -92.2896, radius: 3500 },
      { area_name: 'West Little Rock, AR', lat: 34.7568, lon: -92.3935, radius: 4000 },
      { area_name: 'Hillcrest, Little Rock, AR', lat: 34.7574, lon: -92.3178, radius: 3000 },
      { area_name: 'Heights, Little Rock, AR', lat: 34.7697, lon: -92.3338, radius: 3000 },
      { area_name: 'Midtown Little Rock, AR', lat: 34.7493, lon: -92.3389, radius: 3500 },
      { area_name: 'North Little Rock, AR', lat: 34.7695, lon: -92.2671, radius: 4000 },
    ],
  },
  {
    match: /\bchicago\b/i,
    country: 'us',
    hubs: [
      { area_name: 'Chicago Loop, IL', lat: 41.8837, lon: -87.6324, radius: 3000 },
      { area_name: 'Lincoln Park, Chicago, IL', lat: 41.9214, lon: -87.6513, radius: 3500 },
      { area_name: 'Wicker Park, Chicago, IL', lat: 41.9088, lon: -87.6796, radius: 3000 },
      { area_name: 'River North, Chicago, IL', lat: 41.8924, lon: -87.6341, radius: 3000 },
      { area_name: 'Lakeview, Chicago, IL', lat: 41.9436, lon: -87.6584, radius: 3500 },
      { area_name: 'West Loop, Chicago, IL', lat: 41.8855, lon: -87.652, radius: 3000 },
    ],
  },
  {
    match: /\bnew york\b|\bnyc\b|\bmanhattan\b|\bbrooklyn\b/i,
    country: 'us',
    hubs: [
      { area_name: 'Midtown Manhattan, NY', lat: 40.7549, lon: -73.984, radius: 3000 },
      { area_name: 'Lower Manhattan, NY', lat: 40.7128, lon: -74.006, radius: 3000 },
      { area_name: 'Upper East Side, NY', lat: 40.7736, lon: -73.9566, radius: 3000 },
      { area_name: 'Williamsburg, Brooklyn, NY', lat: 40.7081, lon: -73.9571, radius: 3000 },
      { area_name: 'Downtown Brooklyn, NY', lat: 40.696, lon: -73.9845, radius: 3000 },
      { area_name: 'Astoria, Queens, NY', lat: 40.7644, lon: -73.9235, radius: 3500 },
    ],
  },
  {
    match: /\blondon\b/i,
    country: 'gb',
    hubs: [
      { area_name: 'Central London, UK', lat: 51.5074, lon: -0.1278, radius: 3500 },
      { area_name: 'Soho & West End, London', lat: 51.5136, lon: -0.1365, radius: 3000 },
      { area_name: 'Shoreditch, London', lat: 51.5245, lon: -0.0786, radius: 3000 },
      { area_name: 'Canary Wharf, London', lat: 51.5054, lon: -0.0235, radius: 3500 },
      { area_name: 'Camden Town, London', lat: 51.539, lon: -0.1426, radius: 3000 },
      { area_name: 'Kensington, London', lat: 51.4991, lon: -0.1938, radius: 3000 },
    ],
  },
  {
    match: /\bdhaka\b/i,
    country: 'bd',
    hubs: [
      { area_name: 'Dhanmondi, Dhaka', lat: 23.7461, lon: 90.3742, radius: 3000 },
      { area_name: 'Gulshan, Dhaka', lat: 23.7925, lon: 90.4078, radius: 3500 },
      { area_name: 'Banani, Dhaka', lat: 23.7937, lon: 90.4047, radius: 3000 },
      { area_name: 'Uttara, Dhaka', lat: 23.8759, lon: 90.3795, radius: 3500 },
      { area_name: 'Mirpur, Dhaka', lat: 23.807, lon: 90.3686, radius: 3500 },
      { area_name: 'Motijheel, Dhaka', lat: 23.733, lon: 90.4172, radius: 3000 },
      { area_name: 'Mohammadpur, Dhaka', lat: 23.7658, lon: 90.3584, radius: 3000 },
    ],
  },
];

const DEFAULT_COUNTRY_HUBS: Record<string, SubLocation[]> = {
  us: [
    { area_name: 'Midtown Manhattan, NY', lat: 40.7549, lon: -73.984, radius: 3500 },
    { area_name: 'Chicago Loop, IL', lat: 41.8837, lon: -87.6324, radius: 3500 },
    { area_name: 'Downtown Los Angeles, CA', lat: 34.0407, lon: -118.2468, radius: 3500 },
    { area_name: 'Downtown Houston, TX', lat: 29.7604, lon: -95.3698, radius: 3500 },
    { area_name: 'Downtown Miami, FL', lat: 25.7743, lon: -80.1937, radius: 3500 },
    { area_name: 'Downtown Austin, TX', lat: 30.2672, lon: -97.7431, radius: 3500 },
  ],
  gb: [
    { area_name: 'Central London, UK', lat: 51.5074, lon: -0.1278, radius: 3500 },
    { area_name: 'Manchester City Centre, UK', lat: 53.4808, lon: -2.2426, radius: 3500 },
    { area_name: 'Birmingham City Centre, UK', lat: 52.4862, lon: -1.8904, radius: 3500 },
    { area_name: 'Leeds City Centre, UK', lat: 53.8008, lon: -1.5491, radius: 3500 },
    { area_name: 'Bristol City Centre, UK', lat: 51.4545, lon: -2.5879, radius: 3500 },
  ],
  ca: [
    { area_name: 'Downtown Toronto, ON', lat: 43.6532, lon: -79.3832, radius: 3500 },
    { area_name: 'Downtown Vancouver, BC', lat: 49.2827, lon: -123.1207, radius: 3500 },
    { area_name: 'Downtown Montreal, QC', lat: 45.5017, lon: -73.5673, radius: 3500 },
    { area_name: 'Downtown Calgary, AB', lat: 51.0447, lon: -114.0719, radius: 3500 },
  ],
  in: [
    { area_name: 'Bandra, Mumbai', lat: 19.0596, lon: 72.8295, radius: 3500 },
    { area_name: 'Connaught Place, New Delhi', lat: 28.6315, lon: 77.2167, radius: 3500 },
    { area_name: 'Indiranagar, Bengaluru', lat: 12.9784, lon: 77.6408, radius: 3500 },
    { area_name: 'Banjara Hills, Hyderabad', lat: 17.4156, lon: 78.4347, radius: 3500 },
  ],
  au: [
    { area_name: 'Sydney CBD, NSW', lat: -33.8688, lon: 151.2093, radius: 3500 },
    { area_name: 'Melbourne CBD, VIC', lat: -37.8136, lon: 144.9631, radius: 3500 },
    { area_name: 'Brisbane CBD, QLD', lat: -27.4698, lon: 153.0251, radius: 3500 },
  ],
  ae: [
    { area_name: 'Downtown Dubai, UAE', lat: 25.1972, lon: 55.2744, radius: 3500 },
    { area_name: 'Dubai Marina, UAE', lat: 25.0805, lon: 55.1403, radius: 3500 },
    { area_name: 'Abu Dhabi Corniche, UAE', lat: 24.4764, lon: 54.3705, radius: 3500 },
  ],
  bd: CITY_HUBS.find((c) => c.country === 'bd')!.hubs,
};

function normalizeBengaliDigits(input: string): string {
  const digits = '০১২৩৪৫৬৭৮৯';
  let out = input;
  for (let i = 0; i < digits.length; i++) {
    out = out.replaceAll(digits[i], String(i));
  }
  return out;
}

function stripFilterPhrases(input: string): string {
  return normalizeBengaliDigits(input)
    // Rating ranges & comparisons
    .replace(/\b(?:with\s+)?(?:a\s+)?rating\s+(?:between\s+)?\d(?:\.\d+)?\s*(?:to|and|-)\s*\d(?:\.\d+)?(?:\s*stars?)?\b/gi, ' ')
    .replace(/\b(?:between\s+)?\d(?:\.\d+)?\s*(?:to|-)\s*\d(?:\.\d+)?\s*(?:stars?|rating)\b/gi, ' ')
    .replace(/\b(?:below|under|less\s+than|lower\s+than|max(?:imum)?|up\s+to|<=|<)\s*\d(?:\.\d+)?\s*(?:stars?|rating)\b/gi, ' ')
    .replace(/\b(?:above|over|more\s+than|higher\s+than|min(?:imum)?|at\s+least|>=|>)\s*\d(?:\.\d+)?\s*(?:stars?|rating)\b/gi, ' ')
    .replace(/\b(?:rating\s+(?:below|under|less\s+than|above|over|min|max|<=|>=|<|>)\s*\d(?:\.\d+)?)\b/gi, ' ')
    .replace(/\b\d(?:\.\d+)?\+?\s*(?:stars?)\s*(?:or\s*(?:less|lower|below|more|higher)|and\s*(?:below|under|up|above))?\b/gi, ' ')
    .replace(/\b(?:very\s+)?(?:low|poor|poorly|bad|weak|worst|negative|struggling|terrible|subpar|high|top|best|great|excellent|highest)[\s-]+(?:rated|ratings?|stars?|score)\b/gi, ' ')
    .replace(/কম\s*রেটিং|ভালো\s*রেটিং/g, ' ')
    // Review counts & qualitative review filters
    .replace(/\breviews?\s*(?:between\s*)?\d+\s*(?:to|and|-)\s*\d+\b/gi, ' ')
    .replace(/\b\d+\s*(?:to|-)\s*\d+\s*reviews?\b/gi, ' ')
    .replace(/\b(?:under|below|less\s+than|fewer\s+than|max(?:imum)?|up\s+to|at\s+least|min(?:imum)?|over|above|more\s+than|<=|>=|<|>)\s*\d+\s*reviews?\b/gi, ' ')
    .replace(/\b\d+\+\s*reviews?\b/gi, ' ')
    .replace(/\b(?:low|few|little|minimal|less|high|many)\s+reviews?\b/gi, ' ')
    // Target lead counts (explicitly paired with count units)
    .replace(/\b\d[\d,._]*[km]?\s*(?:leads?|results?|ta|ti|টি|টা)\b/gi, ' ')
    // Website & contact requirements
    .replace(/\b(?:without|with|no|must\s+have|has|have|only\s+with)\s+(?:an?\s+|their\s+own\s+)?(?:real\s+)?websites?\b/gi, ' ')
    .replace(/\bwebsite\s+chara\b|ওয়েবসাইট\s*(?:নেই|ছাড়া)/gi, ' ')
    .replace(/\b(?:with|must\s+have|has|have|only\s+with)\s+(?:an?\s+|verified\s+)?emails?(?:\s+address(?:es)?)?\b/gi, ' ')
    .replace(/\b(?:with|must\s+have|has|have|only\s+with)\s+(?:a\s+)?phones?(?:\s+numbers?)?\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractTargetCount(prompt: string): number | null {
  if (!prompt) return null;
  // Remove rating and review numbers first so "under 3.8 stars" or "below 4 rating" is never mistaken for target_leads
  const scrubbed = normalizeBengaliDigits(prompt)
    .replace(/\b(?:rating|stars?|reviews?)\s*(?:between\s*)?\d(?:\.\d+)?(?:\s*(?:to|and|-)\s*\d(?:\.\d+)?)?/gi, ' ')
    .replace(/\b\d(?:\.\d+)?\+?\s*(?:stars?|rating|reviews?)\b/gi, ' ')
    .replace(/\b(?:below|under|above|over|less\s+than|more\s+than|min|max|at\s+least|<=|>=|<|>)\s*\d(?:\.\d+)?\b/gi, ' ');

  const match = scrubbed.match(
    /\b(\d[\d,._]*[km]?)\s*(?:leads?|results?|businesses?|companies?|firms?|agencies?|restaurants?|cafes?|contractors?|dentists?|plumbers?|shops?|stores?|ta|ti|টি|টা)\b/i
  );
  if (!match) return null;
  const raw = match[1].toLowerCase().replace(/[,_]/g, '');
  if (raw.endsWith('k')) {
    const num = parseFloat(raw.slice(0, -1)) * 1000;
    return Number.isFinite(num) && num >= 1 ? Math.round(num) : null;
  }
  if (raw.endsWith('m')) {
    const num = parseFloat(raw.slice(0, -1)) * 1_000_000;
    return Number.isFinite(num) && num >= 1 ? Math.round(num) : null;
  }
  const num = parseInt(raw, 10);
  if (!Number.isFinite(num) || num < 1 || num > 1_000_000) return null;
  return num;
}

function detectCountryCode(prompt: string): string {
  const low = prompt.toLowerCase();
  if (/\b(india|indian|delhi|mumbai|bangalore|bengaluru|hyderabad|chennai|kolkata)\b/.test(low)) return 'in';
  if (/\b(canada|toronto|vancouver|montreal|calgary|ottawa|ontario|quebec)\b/.test(low)) return 'ca';
  if (/\b(usa|united states|new york|nyc|los angeles|chicago|miami|houston|texas|california|florida|little rock|arkansas|austin|seattle|boston|dallas|atlanta|phoenix|denver)\b/.test(low)) return 'us';
  if (/\b(uk|united kingdom|london|manchester|birmingham|england|leeds|bristol)\b/.test(low)) return 'gb';
  if (/\b(australia|sydney|melbourne|brisbane|perth)\b/.test(low)) return 'au';
  if (/\b(uae|dubai|abu dhabi|sharjah)\b/.test(low)) return 'ae';
  if (/\b(dhaka|chittagong|chattogram|sylhet|bangladesh|dhanmondi|gulshan|banani|uttara|mirpur)\b/.test(low)) return 'bd';
  return 'us';
}

function extractLocationPhrase(prompt: string): string | null {
  const cleaned = stripFilterPhrases(prompt)
    .replace(/\b(?:and|or|that|which|having)\s*$/i, '')
    .trim();
  const match = cleaned.match(/\b(?:in|near|at|around|within)\s+([a-zA-Z0-9\s,.-]{2,60})$/i);
  if (!match) return null;
  return match[1].trim().replace(/[,.]+$/, '');
}

const geocodeCache = new Map<string, { lat: number; lon: number; countryCode: string; displayName: string } | null>();

async function geocodeLocationPhrase(
  place: string
): Promise<{ lat: number; lon: number; countryCode: string; displayName: string } | null> {
  const key = place.trim().toLowerCase();
  if (!key) return null;
  if (geocodeCache.has(key)) return geocodeCache.get(key) ?? null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(place)}&format=json&addressdetails=1&limit=1`;
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'LeadPulseHarvester/1.0' },
    });
    if (!res.ok) {
      geocodeCache.set(key, null);
      return null;
    }
    const rows = (await res.json()) as Array<{
      lat?: string;
      lon?: string;
      display_name?: string;
      address?: { country_code?: string };
    }>;
    const first = rows?.[0];
    const lat = Number(first?.lat);
    const lon = Number(first?.lon);
    if (!first || !Number.isFinite(lat) || !Number.isFinite(lon)) {
      geocodeCache.set(key, null);
      return null;
    }
    const result = {
      lat,
      lon,
      countryCode: String(first.address?.country_code || 'us').toLowerCase(),
      displayName: place,
    };
    geocodeCache.set(key, result);
    return result;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function buildRadialSubLocations(areaLabel: string, lat: number, lon: number): SubLocation[] {
  return [
    { area_name: areaLabel, lat: Number(lat.toFixed(5)), lon: Number(lon.toFixed(5)), radius: 4000 },
    { area_name: `North ${areaLabel}`, lat: Number((lat + 0.035).toFixed(5)), lon: Number(lon.toFixed(5)), radius: 3500 },
    { area_name: `South ${areaLabel}`, lat: Number((lat - 0.035).toFixed(5)), lon: Number(lon.toFixed(5)), radius: 3500 },
    { area_name: `East ${areaLabel}`, lat: Number(lat.toFixed(5)), lon: Number((lon + 0.035).toFixed(5)), radius: 3500 },
    { area_name: `West ${areaLabel}`, lat: Number(lat.toFixed(5)), lon: Number((lon - 0.035).toFixed(5)), radius: 3500 },
  ];
}

function extractCoreKeyword(prompt: string): string {
  let cleaned = stripFilterPhrases(prompt);

  // Strip trailing location phrase ("in london,uk", "near miami fl")
  cleaned = cleaned.replace(/\b(?:in|near|at|around|within)\s+[a-zA-Z0-9\s,.-]+$/i, ' ').trim();

  // Strip conversational prefixes (applied repeatedly for "i am looking for some ...")
  const leadInRegex =
    /^(?:please\s+)?(?:i(?:'m|\s+am)?\s+)?(?:looking\s+for|find(?:\s+me)?|get(?:\s+me)?|give(?:\s+me)?|search(?:\s+for)?|scrape|extract|collect|fetch|show(?:\s+me)?|list(?:\s+of)?|i\s+need|i\s+want|need|want)\s+/i;
  for (let i = 0; i < 3; i++) {
    const next = cleaned.replace(leadInRegex, '').trim();
    if (next === cleaned) break;
    cleaned = next;
  }

  // Strip leading articles/quantifiers and dangling conjunctions/punctuation
  cleaned = cleaned
    .replace(/^(?:a|an|the|some|all|any|only)\s+/i, '')
    .replace(/\s+(?:with|and|or|that|which|having|who\s+have)$/i, '')
    .replace(/^[,.\-–—:;]+|[,.\-–—:;]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  return cleaned || prompt.trim().slice(0, 60);
}

function clampRating(val: number): number {
  return Math.min(5, Math.max(0, Number(val.toFixed(1))));
}

function extractRatingRange(prompt: string): { min: number; max: number | null } {
  const text = normalizeBengaliDigits(prompt);

  // 1. Explicit ranges: "rating 2 to 4", "2.5 - 4.0 stars", "between 2 and 4 stars"
  const range1 = text.match(/rating\s+(?:between\s+)?(\d(?:\.\d+)?)\s*(?:to|and|-)\s*(\d(?:\.\d+)?)/i);
  if (range1) {
    const a = clampRating(parseFloat(range1[1]));
    const b = clampRating(parseFloat(range1[2]));
    return { min: Math.min(a, b), max: Math.max(a, b) };
  }
  const range2 = text.match(/\b(?:between\s+)?(\d(?:\.\d+)?)\s*(?:to|and|-)\s*(\d(?:\.\d+)?)\s*(?:stars?|rating)\b/i);
  if (range2) {
    const a = clampRating(parseFloat(range2[1]));
    const b = clampRating(parseFloat(range2[2]));
    return { min: Math.min(a, b), max: Math.max(a, b) };
  }

  let min = 0;
  let max: number | null = null;

  // 2. Explicit upper bound: "below 4 stars", "under 3.8 rating", "rating under 4", "4 stars or less"
  const maxMatch =
    text.match(/\b(?:below|under|less\s+than|lower\s+than|max(?:imum)?|up\s+to|<=|<)\s*(\d(?:\.\d+)?)\s*(?:stars?|rating)\b/i) ||
    text.match(/\brating\s*(?:below|under|less\s+than|lower\s+than|max(?:imum)?|up\s+to|<=|<)\s*(\d(?:\.\d+)?)\b/i) ||
    text.match(/\b(\d(?:\.\d+)?)\s*(?:stars?|rating)\s*(?:or\s*(?:less|lower|below)|and\s*(?:below|under))\b/i);
  if (maxMatch) {
    const v = parseFloat(maxMatch[1]);
    if (Number.isFinite(v) && v > 0 && v <= 5) max = clampRating(v);
  }

  // 3. Explicit lower bound: "above 4.5 stars", "4+ stars", "rating above 4", "at least 4.2 stars"
  const minMatch =
    text.match(/\b(?:above|over|more\s+than|higher\s+than|min(?:imum)?|at\s+least|>=|>)\s*(\d(?:\.\d+)?)\s*(?:stars?|rating)\b/i) ||
    text.match(/\brating\s*(?:above|over|more\s+than|higher\s+than|min(?:imum)?|at\s+least|>=|>)\s*(\d(?:\.\d+)?)\b/i) ||
    text.match(/\b(\d(?:\.\d+)?)\+\s*(?:stars?|rating)\b/i);
  if (minMatch) {
    const v = parseFloat(minMatch[1]);
    if (Number.isFinite(v) && v >= 0 && v <= 5) min = clampRating(v);
  }

  if (min > 0 || max !== null) {
    return { min, max };
  }

  // 4. Qualitative Low Rating: "low rating", "low-rated", "poor rating", "bad rating", "কম রেটিং"
  if (/\b(?:very\s+)?(?:low|poor|poorly|bad|weak|worst|negative|struggling|terrible|subpar)[\s-]+(?:rated|ratings?|stars?|score)\b|কম\s*রেটিং/i.test(text)) {
    return { min: 0, max: 4.0 };
  }

  // 5. Qualitative High Rating: "high rating", "top rated", "best rated", "ভালো রেটিং"
  if (/\b(?:high|top|best|great|excellent|highest)[\s-]+(?:rated|ratings?|stars?)\b|ভালো\s*রেটিং/i.test(text)) {
    return { min: 4.5, max: null };
  }

  return { min: 0, max: null };
}

function extractReviewRange(prompt: string): { min: number; max: number | null } {
  const text = normalizeBengaliDigits(prompt);

  const range1 = text.match(/reviews?\s*(?:between\s*)?(\d+)\s*(?:to|and|-)\s*(\d+)/i);
  if (range1) return { min: parseInt(range1[1], 10), max: parseInt(range1[2], 10) };

  const range2 = text.match(/\b(\d+)\s*(?:to|-)\s*(\d+)\s*reviews?\b/i);
  if (range2) return { min: parseInt(range2[1], 10), max: parseInt(range2[2], 10) };

  let min = 0;
  let max: number | null = null;

  const maxRev = text.match(/\b(?:under|below|less\s+than|fewer\s+than|max(?:imum)?|up\s+to|<=|<)\s*(\d+)\s*reviews?\b/i);
  if (maxRev) max = parseInt(maxRev[1], 10);

  const minRev =
    text.match(/\b(?:at\s+least|min(?:imum)?|over|above|more\s+than|>=|>)\s*(\d+)\s*reviews?\b/i) ||
    text.match(/\b(\d+)\+\s*reviews?\b/i);
  if (minRev) min = parseInt(minRev[1], 10);

  if (min === 0 && max === null && /\b(?:low|few|little|minimal|less)\s+reviews?\b/i.test(text)) {
    return { min: 0, max: 20 };
  }

  return { min, max };
}

function expandSubLocations(
  base: SubLocation[],
  targetLeads: number | null,
  strictFilter = false
): SubLocation[] {
  const effectiveTarget = targetLeads || 50;
  const leadsPerZone = strictFilter ? 10 : 40;
  const minZones = strictFilter ? Math.min(18, Math.max(base.length, 12)) : base.length;
  const needed = Math.min(48, Math.max(minZones, Math.ceil(effectiveTarget / leadsPerZone)));
  if (base.length >= needed) return base;

  const expanded = [...base];
  const offsets = [
    [0.025, 0],
    [-0.025, 0],
    [0, 0.025],
    [0, -0.025],
    [0.02, 0.02],
    [-0.02, -0.02],
    [0.045, 0.015],
    [-0.045, -0.015],
  ];
  let idx = 0;
  while (expanded.length < needed && idx < base.length * offsets.length) {
    const src = base[idx % base.length];
    const [dLat, dLon] = offsets[Math.floor(idx / base.length) % offsets.length];
    expanded.push({
      area_name: `${src.area_name} (Zone ${Math.floor(idx / base.length) + 2})`,
      lat: Number((src.lat + dLat).toFixed(5)),
      lon: Number((src.lon + dLon).toFixed(5)),
      radius: src.radius || 3500,
    });
    idx++;
  }
  return expanded;
}

function isStrictFilterActive(filters: ActionPlan['filters']): boolean {
  return Boolean(
    filters.max_rating !== null ||
      filters.min_rating >= 4.5 ||
      filters.must_have_email ||
      filters.website_requirement === 'no_website' ||
      filters.max_reviews !== null
  );
}

async function buildOfflineFallbackPlanAsync(
  userPrompt: string,
  targetLeads?: number | null
): Promise<ActionPlan> {
  const base = buildOfflineFallbackPlan(userPrompt, targetLeads);
  const matchedCity = CITY_HUBS.find((c) => c.match.test(userPrompt));
  if (!matchedCity) {
    const locPhrase = extractLocationPhrase(userPrompt);
    if (locPhrase) {
      const geo = await geocodeLocationPhrase(locPhrase);
      if (geo) {
        base.country_code = geo.countryCode || base.country_code;
        base.sub_locations = expandSubLocations(
          buildRadialSubLocations(geo.displayName, geo.lat, geo.lon),
          base.target_leads,
          isStrictFilterActive(base.filters)
        );
      }
    }
  }
  return base;
}

function buildOfflineFallbackPlan(userPrompt: string, targetLeads?: number | null): ActionPlan {
  const countryCode = detectCountryCode(userPrompt);
  const matchedCity = CITY_HUBS.find((c) => c.match.test(userPrompt));
  const baseHubs = matchedCity ? matchedCity.hubs : (DEFAULT_COUNTRY_HUBS[countryCode] || DEFAULT_COUNTRY_HUBS.us);

  const low = userPrompt.toLowerCase();
  const isNoWebsite = /no website|without website|without a website|website chara|ওয়েবসাইট নেই|ওয়েবসাইট ছাড়া/i.test(low);
  const isHasWebsite = /\bwith\s+(?:a\s+|their\s+own\s+)?(?:real\s+)?websites?\b/i.test(low) && !isNoWebsite;
  const mustHavePhone = /\b(?:with|must\s+have|has|have|only\s+with)\s+(?:a\s+)?phones?(?:\s+numbers?)?\b/i.test(low);
  const mustHaveEmail = /\b(?:with|must\s+have|has|have|only\s+with)\s+(?:an?\s+|verified\s+)?emails?(?:\s+address(?:es)?)?\b/i.test(low);

  const extractedTarget = targetLeads ?? extractTargetCount(userPrompt);
  const rRange = extractRatingRange(userPrompt);
  const revRange = extractReviewRange(userPrompt);

  const filters: ActionPlan['filters'] = {
    website_requirement: isNoWebsite ? 'no_website' : isHasWebsite ? 'has_real_website' : 'any',
    must_have_phone: mustHavePhone,
    must_have_email: mustHaveEmail,
    min_rating: rRange.min,
    max_rating: rRange.max,
    min_reviews: revRange.min,
    max_reviews: revRange.max,
    max_pages_per_search: 6,
  };

  return {
    user_prompt: userPrompt,
    keywords: [extractCoreKeyword(userPrompt)],
    country_code: matchedCity ? matchedCity.country : countryCode,
    language: 'en',
    target_leads: extractedTarget,
    sub_locations: expandSubLocations(baseHubs, extractedTarget, isStrictFilterActive(filters)),
    filters,
    enrichment: {
      enabled: !isNoWebsite || mustHaveEmail,
      extract_emails: !isNoWebsite || mustHaveEmail,
      extract_socials: !isNoWebsite,
      detect_cms: !isNoWebsite,
      audit_seo: false,
    },
  };
}

async function planWithGemini(userPrompt: string, apiKey: string): Promise<ActionPlan> {
  const ai = new GoogleGenAI({ apiKey });
  const response = await ai.models.generateContent({
    model: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
    contents: userPrompt,
    config: {
      systemInstruction: PLANNER_SYSTEM_PROMPT,
      temperature: 0.2,
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          user_prompt: { type: Type.STRING },
          keywords: { type: Type.ARRAY, items: { type: Type.STRING } },
          country_code: { type: Type.STRING },
          language: { type: Type.STRING },
          target_leads: { type: Type.INTEGER, nullable: true },
          sub_locations: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                area_name: { type: Type.STRING },
                lat: { type: Type.NUMBER },
                lon: { type: Type.NUMBER },
                radius: { type: Type.NUMBER },
              },
              required: ['area_name', 'lat', 'lon', 'radius'],
            },
          },
          filters: {
            type: Type.OBJECT,
            properties: {
              website_requirement: { type: Type.STRING },
              must_have_phone: { type: Type.BOOLEAN },
              must_have_email: { type: Type.BOOLEAN },
              min_rating: { type: Type.NUMBER },
              max_rating: { type: Type.NUMBER, nullable: true },
              min_reviews: { type: Type.INTEGER },
              max_reviews: { type: Type.INTEGER, nullable: true },
              max_pages_per_search: { type: Type.INTEGER },
            },
          },
          enrichment: {
            type: Type.OBJECT,
            properties: {
              enabled: { type: Type.BOOLEAN },
              extract_emails: { type: Type.BOOLEAN },
              extract_socials: { type: Type.BOOLEAN },
              detect_cms: { type: Type.BOOLEAN },
              audit_seo: { type: Type.BOOLEAN },
            },
          },
        },
        required: ['keywords', 'country_code', 'sub_locations'],
      },
    },
  });

  const text = (response.text || '').trim();
  const cleanJson = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const parsed = JSON.parse(cleanJson) as Partial<ActionPlan>;
  const fallback = buildOfflineFallbackPlan(userPrompt);
  return {
    user_prompt: parsed.user_prompt || userPrompt,
    keywords: Array.isArray(parsed.keywords) && parsed.keywords.length ? parsed.keywords : fallback.keywords,
    country_code: parsed.country_code || fallback.country_code,
    language: parsed.language || 'en',
    target_leads: parsed.target_leads ?? fallback.target_leads,
    sub_locations:
      Array.isArray(parsed.sub_locations) && parsed.sub_locations.length
        ? parsed.sub_locations
        : fallback.sub_locations,
    filters: {
      ...fallback.filters,
      ...(parsed.filters || {}),
      must_have_email: Boolean(parsed.filters?.must_have_email || fallback.filters.must_have_email),
      max_pages_per_search: Math.min(6, Math.max(1, Number(parsed.filters?.max_pages_per_search || 6))),
    },
    enrichment: {
      ...fallback.enrichment,
      ...(parsed.enrichment || {}),
      audit_seo: false,
    },
  };
}

async function planWithGroq(userPrompt: string, apiKey: string): Promise<ActionPlan> {
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile',
      temperature: 0.2,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: PLANNER_SYSTEM_PROMPT },
        { role: 'user', content: userPrompt },
      ],
    }),
  });
  if (!res.ok) {
    throw new Error(`Groq API returned HTTP ${res.status}`);
  }
  const payload = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  const raw = payload.choices?.[0]?.message?.content || '';
  const cleanJson = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const parsed = JSON.parse(cleanJson) as Partial<ActionPlan>;
  const fallback = buildOfflineFallbackPlan(userPrompt);
  return {
    ...fallback,
    ...parsed,
    keywords: Array.isArray(parsed.keywords) && parsed.keywords.length ? parsed.keywords : fallback.keywords,
    sub_locations:
      Array.isArray(parsed.sub_locations) && parsed.sub_locations.length
        ? parsed.sub_locations
        : fallback.sub_locations,
    filters: {
      ...fallback.filters,
      ...(parsed.filters || {}),
      must_have_email: Boolean(parsed.filters?.must_have_email || fallback.filters.must_have_email),
    },
    enrichment: { ...fallback.enrichment, ...(parsed.enrichment || {}), audit_seo: false },
  };
}

function applyDeterministicSafeguards(plan: ActionPlan, userPrompt: string): ActionPlan {
  const det = buildOfflineFallbackPlan(userPrompt, plan.target_leads);

  // Merge deterministic filters so explicit or qualitative prompt criteria are never lost
  if (det.filters.max_rating !== null && (plan.filters.max_rating === null || plan.filters.max_rating === undefined)) {
    plan.filters.max_rating = det.filters.max_rating;
  }
  if (det.filters.min_rating > 0 && (!plan.filters.min_rating || plan.filters.min_rating === 0)) {
    plan.filters.min_rating = det.filters.min_rating;
  }
  if (det.filters.max_reviews !== null && (plan.filters.max_reviews === null || plan.filters.max_reviews === undefined)) {
    plan.filters.max_reviews = det.filters.max_reviews;
  }
  if (det.filters.min_reviews > 0 && (!plan.filters.min_reviews || plan.filters.min_reviews === 0)) {
    plan.filters.min_reviews = det.filters.min_reviews;
  }
  if (det.filters.must_have_phone) {
    plan.filters.must_have_phone = true;
  }
  if (det.filters.must_have_email) {
    plan.filters.must_have_email = true;
  }
  if (det.filters.website_requirement !== 'any' && plan.filters.website_requirement === 'any') {
    plan.filters.website_requirement = det.filters.website_requirement;
  }

  // Sanitize keywords if an LLM left conversational lead-ins or rating modifiers inside the query
  plan.keywords = (plan.keywords || [])
    .map((kw) => {
      const trimmed = String(kw || '').trim();
      if (!trimmed) return '';
      if (
        /^(?:looking\s+for|find\s+me|give\s+me|search\s+for|i\s+need|i\s+want)\b/i.test(trimmed) ||
        /\b(?:low|poor|bad|high|top)[\s-]+(?:rated|ratings?|stars?)\b|\b(?:under|below|above)\s+\d(?:\.\d+)?\s*(?:stars?|rating)\b/i.test(trimmed)
      ) {
        return extractCoreKeyword(trimmed);
      }
      return trimmed;
    })
    .filter(Boolean);

  if (!plan.keywords.length) {
    plan.keywords = det.keywords;
  }

  return plan;
}

export async function generatePlan(
  userPrompt: string,
  opts?: { provider?: string | null; targetLeads?: number | null }
): Promise<ActionPlan> {
  const geminiKey = (process.env.GEMINI_API_KEY || '').trim();
  const groqKey = (process.env.GROQ_API_KEY || '').trim();
  const preferred = (opts?.provider || process.env.DEFAULT_LLM_PROVIDER || 'gemini').toLowerCase().trim();

  let plan: ActionPlan | null = null;

  if (preferred === 'groq' && groqKey && !groqKey.startsWith('your_') && !groqKey.startsWith('MY_')) {
    try {
      plan = await planWithGroq(userPrompt, groqKey);
    } catch (err) {
      console.warn('[Planner] Groq planning failed, trying fallback:', err);
    }
  }

  if (!plan && geminiKey && !geminiKey.startsWith('your_') && !geminiKey.startsWith('MY_')) {
    try {
      plan = await planWithGemini(userPrompt, geminiKey);
    } catch (err) {
      console.warn('[Planner] Gemini planning failed, trying fallback:', err);
    }
  }

  if (!plan && groqKey && preferred !== 'groq' && !groqKey.startsWith('your_') && !groqKey.startsWith('MY_')) {
    try {
      plan = await planWithGroq(userPrompt, groqKey);
    } catch (err) {
      console.warn('[Planner] Groq fallback failed:', err);
    }
  }

  if (!plan) {
    plan = await buildOfflineFallbackPlanAsync(userPrompt, opts?.targetLeads);
  }

  plan = applyDeterministicSafeguards(plan, userPrompt);

  const effectiveTarget = opts?.targetLeads || plan.target_leads || extractTargetCount(userPrompt) || null;
  plan.target_leads = effectiveTarget;
  plan.sub_locations = expandSubLocations(
    plan.sub_locations,
    effectiveTarget,
    isStrictFilterActive(plan.filters)
  );
  plan.enrichment.audit_seo = false;

  return plan;
}
