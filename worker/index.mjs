const SITE = 'ozzystrees.com.au';
const PHONE_TEXT = 'Please call or text us on 0451 308 349.';
const CONTACT_ALT = 'Online enquiries are temporarily unavailable. Call 0451 308 349 or email info@ozzystrees.com.au.';
const MAX_BODY = 24 * 1024;

function json(ok, message, status = 200, extraHeaders = {}) {
  return Response.json({ ok, message }, {
    status,
    headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extraHeaders },
  });
}

function configured(env) {
  const testKey = /^[123]x0{12}/;
  return Boolean(env.RESEND_API_KEY && env.TURNSTILE_SECRET_KEY && env.TURNSTILE_SITE_KEY
    && !testKey.test(env.TURNSTILE_SITE_KEY) && !testKey.test(env.TURNSTILE_SECRET_KEY)
    && env.QUOTE_FROM && env.QUOTE_TO);
}

async function readForm(request) {
  const contentType = request.headers.get('Content-Type') ?? '';
  if (!/^(multipart\/form-data|application\/x-www-form-urlencoded)(;|$)/i.test(contentType)) {
    throw new Error('unsupported');
  }
  if (!request.body) throw new Error('invalid');
  if (Number(request.headers.get('Content-Length')) > MAX_BODY) throw new Error('oversize');
  const reader = request.body.getReader();
  const body = new Uint8Array(MAX_BODY);
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > body.length) {
      await reader.cancel();
      throw new Error('oversize');
    }
    body.set(value, size);
    size += value.length;
  }
  return new Response(body.subarray(0, size), { headers: { 'Content-Type': contentType } }).formData();
}

function field(form, name, max) {
  const values = form.getAll(name);
  if (!values.length) return '';
  if (values.length !== 1 || typeof values[0] !== 'string' || values[0].length > max) throw new Error('invalid');
  return values[0].trim();
}

export async function submitQuote(request, env, requestUpstream = fetch) {
  if (request.method !== 'POST') return json(false, 'Method not allowed.', 405, { Allow: 'POST' });
  const requestUrl = new URL(request.url);
  const origin = request.headers.get('Origin');
  if (origin && origin !== requestUrl.origin) return json(false, 'Please submit from the contact page.', 403);

  let name, phone, email, suburb, service, message, token;
  try {
    const form = await readForm(request);
    if (field(form, 'company', 200)) return json(true, 'Thanks.');
    name = field(form, 'name', 120);
    phone = field(form, 'phone', 40);
    email = field(form, 'email', 254);
    suburb = field(form, 'suburb', 120);
    service = field(form, 'service', 120);
    message = field(form, 'message', 5000).replace(/\r\n?/g, '\n');
    token = field(form, 'cf-turnstile-response', 2048);
  } catch (error) {
    if (error.message === 'oversize') return json(false, 'That enquiry is too long. ' + PHONE_TEXT, 413);
    if (error.message === 'unsupported') return json(false, 'Please submit from the contact page.', 415);
    return json(false, 'Please check your details and try again. ' + PHONE_TEXT, 422);
  }
  if (!name || !phone || !message) return json(false, 'Please add your name, phone and a few details about the job.', 422);
  if (email && !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) {
    return json(false, 'Please check the email address or leave it blank.', 422);
  }
  if (!configured(env)) return json(false, CONTACT_ALT, 503);
  if (!token) return json(false, 'Please complete the verification below, then send again.', 422);

  try {
    const payload = new URLSearchParams({ secret: env.TURNSTILE_SECRET_KEY, response: token });
    const ip = request.headers.get('CF-Connecting-IP');
    if (ip) payload.set('remoteip', ip);
    const verification = await requestUpstream('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST', body: payload, signal: AbortSignal.timeout(8000),
    });
    if (!verification.ok) throw new Error('provider failure');
    const result = await verification.json();
    if (result.success !== true || result.hostname !== requestUrl.hostname || result.action !== 'quote') {
      return json(false, 'Verification didn’t pass. Please try again. ' + PHONE_TEXT, 422);
    }
  } catch {
    console.warn('Quote form: Turnstile verification unavailable');
    return json(false, 'Verification is temporarily unavailable. ' + PHONE_TEXT, 503);
  }

  try {
    const emailBody = {
      from: env.QUOTE_FROM,
      to: [env.QUOTE_TO],
      subject: 'New website quote enquiry',
      text: ['New website quote enquiry', '', 'Name: ' + name, 'Phone: ' + phone, 'Email: ' + (email || 'Not supplied'),
        'Suburb: ' + (suburb || 'Not supplied'), 'Service: ' + (service || 'Not supplied'), '', message].join('\n'),
    };
    if (email) emailBody.reply_to = email;
    const delivery = await requestUpstream('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify(emailBody),
      signal: AbortSignal.timeout(12000),
    });
    if (!delivery.ok) {
      console.warn('Quote form: Resend rejected request (' + delivery.status + ')');
      return json(false, 'We couldn’t send your enquiry just now. ' + PHONE_TEXT, 502);
    }
    const accepted = await delivery.json();
    if (typeof accepted.id !== 'string' || accepted.id === '') throw new Error('no message identifier');
    return json(true, 'Thanks, your enquiry is on its way.');
  } catch {
    console.warn('Quote form: Resend could not confirm acceptance');
    return json(false, 'We couldn’t confirm that your enquiry was sent. ' + PHONE_TEXT, 502);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const preview = url.hostname !== SITE && url.hostname !== 'www.' + SITE;
    if (!preview && (url.hostname !== SITE || url.protocol !== 'https:')) {
      const canonical = new URL('https://' + SITE);
      canonical.pathname = url.pathname;
      canonical.search = url.search;
      return Response.redirect(canonical, request.method === 'GET' || request.method === 'HEAD' ? 301 : 308);
    }
    if (url.pathname === '/api/quote') return submitQuote(request, env);
    if (!['GET', 'HEAD'].includes(request.method)) return json(false, 'Method not allowed.', 405, { Allow: 'GET, HEAD' });

    const asset = await env.ASSETS.fetch(request);
    const headers = new Headers(asset.headers);
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('X-Frame-Options', 'SAMEORIGIN');
    headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
    headers.set('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
    if (preview) headers.set('X-Robots-Tag', 'noindex, nofollow');
    if (url.pathname === '/contact') headers.set('Cache-Control', 'no-store');

    const response = new Response(asset.body, { status: asset.status === 307 ? 301 : asset.status, headers });
    if (url.pathname !== '/contact' || asset.status !== 200 || request.method === 'HEAD') return response;

    if (configured(env)) {
      return new HTMLRewriter()
        .on('.cf-turnstile', { element(el) { el.setAttribute('data-sitekey', env.TURNSTILE_SITE_KEY); } })
        .transform(response);
    }
    return new HTMLRewriter()
      .on('script[src*="/turnstile/"]', { element(el) { el.remove(); } })
      .on('#quote-form', { element(el) {
        el.setInnerContent(
          '<p class="form-status err">Online enquiries are temporarily unavailable.</p>'
          + '<div class="btn-row"><a class="btn btn--primary" href="tel:+61451308349">Call 0451 308 349</a>'
          + '<a class="btn btn--ghost" href="mailto:info@ozzystrees.com.au">Email us for a quote</a></div>',
          { html: true },
        );
      } })
      .transform(response);
  },
};
