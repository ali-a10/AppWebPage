/*
 * Link previews for shared event links (Cloudflare Pages Function, runs only for /event/<id>).
 *
 * Messaging apps build the card under a link from the page's preview tags (og:title etc.) and
 * don't run the page's JavaScript. So this fills those tags in for the event before the page is
 * sent. Everything else about the page is untouched: it is the same 404.html the site has always
 * served for event links, and event.js still loads the event in the browser as before.
 *
 * Safety:
 * - Uses the same public get-public-event function as the page, and never sends it the invite
 *   code, so private events always get a generic card and no wrong-guess limit is used up.
 * - If anything fails or is slow (2 s), the page is sent with its normal generic tags.
 * - Text is set through HTMLRewriter, which escapes it, so an event title can't inject HTML.
 */

const LOOKUP_TIMEOUT_MS = 2000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SPORTS = new Set([
  'badminton', 'baseball', 'basketball', 'cricket', 'cycling', 'football', 'golf', 'hockey',
  'padel', 'pickleball', 'running', 'soccer', 'squash', 'swimming', 'table_tennis', 'tennis',
  'volleyball',
]);
const PROVINCE_RE = /^(ON|QC|BC|AB|MB|SK|NS|NB|NL|PE|YT|NT|NU)\b/;

/** Serves the event page, with preview tags filled in for the event when it can be looked up. */
export async function onRequestGet({ request, env, params }) {
  const page = await env.ASSETS.fetch(new URL('/404', request.url));
  let card = null;
  try {
    card = await buildCard(String(params.id || ''), request.url, env);
  } catch (err) {
    console.error('link preview failed:', err && err.message ? err.message : err);
  }

  const headers = new Headers(page.headers);
  headers.set('Cache-Control', 'public, max-age=60');
  // Served as a normal page (200). GitHub served it as "not found" (404), which some preview bots skip.
  const res = new Response(page.body, { status: 200, headers });
  return card ? withCard(res, card) : res;
}

/** Looks the event up and returns the card's title, description and image, or null for the generic card. */
async function buildCard(id, pageUrl, env) {
  if (!UUID_RE.test(id) || !env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LOOKUP_TIMEOUT_MS);
  let body;
  try {
    const res = await fetch(`${env.SUPABASE_URL}/functions/v1/get-public-event`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: env.SUPABASE_ANON_KEY,
        Authorization: `Bearer ${env.SUPABASE_ANON_KEY}`,
      },
      body: JSON.stringify({ event_id: id }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    body = await res.json();
  } finally {
    clearTimeout(timer);
  }

  const fallbackImage = new URL('/assets/og/default.png', pageUrl).href;
  switch (body && body.status) {
    case 'ok':
      break;
    case 'invite_only':
      return {
        title: "You're invited to a private event",
        description: 'Open the link to see the details and join on LetsPlay.',
        image: fallbackImage,
      };
    case 'cancelled':
      return { title: 'This event was cancelled', description: 'Find another game near you on LetsPlay.', image: fallbackImage };
    case 'started':
      return { title: 'This event has already started', description: 'Find another game near you on LetsPlay.', image: fallbackImage };
    default:
      return null; // not_found, paused, rate_limited: keep the generic card
  }

  const ev = body.event;
  const sport = String(ev.sport || '').toLowerCase();
  const image = ev.photo_url
    || new URL(`/assets/og/${SPORTS.has(sport) ? sport : 'default'}.png`, pageUrl).href;

  const parts = [formatWhen(ev.date), placeOf(ev), ev.is_paid ? formatPrice(ev.price_cents) : 'Free'];
  if (ev.host_first_name) parts.push(`Hosted by ${ev.host_first_name}`);

  return {
    title: String(ev.title || 'Event on LetsPlay'),
    description: parts.filter(Boolean).join(' · '),
    image,
  };
}

/** Formats the start like "Sat, Jan 16 · 8:00 PM" in Toronto time. */
function formatWhen(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const tz = 'America/Toronto';
  const day = d.toLocaleDateString('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric' });
  const time = d.toLocaleTimeString('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' });
  return `${day} · ${time}`;
}

/** Returns the venue name, or the city taken from the address ("…, Toronto, ON M5V…"), or ''. */
function placeOf(ev) {
  if (ev.venue_name) return String(ev.venue_name);
  const bits = String(ev.location || '').split(',').map((s) => s.trim());
  const i = bits.findIndex((b) => PROVINCE_RE.test(b));
  return i > 0 ? bits[i - 1] : '';
}

/** Formats cents as "$14" or "$14.50". */
function formatPrice(cents) {
  const n = Number(cents) / 100;
  if (!Number.isFinite(n)) return '';
  return Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`;
}

/** Rewrites the page's preview tags with the card's text and image. */
function withCard(res, card) {
  const setContent = (value) => ({ element: (el) => el.setAttribute('content', value) });
  return new HTMLRewriter()
    .on('title', { element: (el) => el.setInnerContent(`${card.title} · LetsPlay`) })
    .on('meta[name="description"]', setContent(card.description))
    .on('meta[property="og:title"]', setContent(card.title))
    .on('meta[property="og:description"]', setContent(card.description))
    .on('meta[property="og:image"]', setContent(card.image))
    .on('meta[name="twitter:card"]', setContent('summary_large_image'))
    .transform(res);
}
