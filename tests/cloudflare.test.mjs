import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import worker, { submitQuote } from '../worker/index.mjs';

const site = 'https://ozzystrees.com.au';
const defaults = { name: 'Test Person', phone: '0400 000 000', email: 'visitor@example.com',
  service: 'Pruning', suburb: 'Stafford', message: 'First line\nSecond line', 'cf-turnstile-response': 'test-fixture-token' };
const env = { QUOTE_FROM: 'quote@ozzystrees.com.au', QUOTE_TO: 'info@ozzystrees.com.au',
  RESEND_API_KEY: 'fixture-only', TURNSTILE_SITE_KEY: 'non-test-widget-fixture', TURNSTILE_SECRET_KEY: 'fixture-only' };

function request(values = {}, options = {}) {
  return new Request(site + '/api/quote', { method: 'POST', headers: { Origin: site },
    body: new URLSearchParams({ ...defaults, ...values }), ...options });
}

async function noUpstream() { assert.fail('Should not reach either upstream'); }

test('staging publishes public files only and sends the form to the Worker', () => {
  const out = new URL('../dist-cloudflare/', import.meta.url);
  const html = readFileSync(new URL('contact.html', out), 'utf8');
  assert.match(html, /action="\/api\/quote"/);
  assert.doesNotMatch(html, /data-sitekey=|php\/send\.php/);
  for (const path of ['php/', 'assets/originals/', 'worker/', 'scripts/', '.git/', '.dev.vars']) {
    assert.equal(existsSync(new URL(path, out)), false, path + ' must not be published');
  }
  assert.match(readFileSync(new URL('404.html', out), 'utf8'), /<base href="\/">/);
  for (const path of ['index.html', 'gallery.html', 'css/styles.css', 'js/gallery-data.js', 'sitemap.xml', 'robots.txt']) {
    assert.ok(existsSync(new URL(path, out)), path);
  }
});

test('empty, malformed, oversized and cross-origin requests never send', async () => {
  assert.equal((await submitQuote(request({ name: '' }), env, noUpstream)).status, 422);
  assert.equal((await submitQuote(request({ email: 'not-an-email' }), env, noUpstream)).status, 422);
  assert.equal((await submitQuote(request({}, { body: 'a'.repeat(27000), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }), env, noUpstream)).status, 413);
  assert.equal((await submitQuote(request({}, { headers: { Origin: 'https://example.com' } }), env, noUpstream)).status, 403);
  assert.equal((await submitQuote(new Request(site + '/api/quote'), env, noUpstream)).status, 405);
});

test('missing credentials and public Turnstile test keys fail closed', async () => {
  assert.equal((await submitQuote(request(), { ...env, RESEND_API_KEY: '' }, noUpstream)).status, 503);
  assert.equal((await submitQuote(request(), { ...env, TURNSTILE_SITE_KEY: '1x00000000000000000000AA' }, noUpstream)).status, 503);
  assert.equal((await submitQuote(request({ 'cf-turnstile-response': '' }), env, noUpstream)).status, 422);
});

test('wrong challenge hostname or action blocks email', async () => {
  for (const result of [{ hostname: 'example.com', action: 'quote' }, { hostname: 'ozzystrees.com.au', action: 'login' }]) {
    const response = await submitQuote(request(), env, async (url) => {
      assert.equal(url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
      return Response.json({ success: true, ...result });
    });
    assert.equal(response.status, 422);
  }
});

test('valid multipart form verifies then addresses Resend enquiry to the Titan mailbox', async () => {
  const form = new FormData();
  for (const [key, value] of Object.entries(defaults)) form.set(key, value);
  const calls = [];
  const response = await submitQuote(request({}, { body: form }), env, async (url, options) => {
    calls.push(url);
    if (calls.length === 1) {
      assert.equal(options.body.get('response'), defaults['cf-turnstile-response']);
      return Response.json({ success: true, hostname: 'ozzystrees.com.au', action: 'quote' });
    }
    const sent = JSON.parse(options.body);
    assert.deepEqual(sent.to, ['info@ozzystrees.com.au']);
    assert.equal(sent.from, env.QUOTE_FROM);
    assert.equal(sent.reply_to, defaults.email);
    assert.match(sent.text, /First line\nSecond line/);
    return Response.json({ id: 'test-message-id' });
  });
  assert.deepEqual(calls, ['https://challenges.cloudflare.com/turnstile/v0/siteverify', 'https://api.resend.com/emails']);
  assert.equal((await response.json()).ok, true);
});

test('a provider rejection or malformed success never claims delivery', async () => {
  for (const providerResponse of [Response.json({}, { status: 403 }), Response.json({})]) {
    const response = await submitQuote(request(), env, async url => url.includes('siteverify')
      ? Response.json({ success: true, hostname: 'ozzystrees.com.au', action: 'quote' })
      : providerResponse);
    assert.equal(response.status, 502);
    assert.equal((await response.json()).ok, false);
  }
});

test('Worker directs www to the canonical domain and keeps preview out of search', async () => {
  const redirect = await worker.fetch(new Request('https://www.ozzystrees.com.au/services?source=test'), {});
  assert.equal(redirect.status, 301);
  assert.equal(redirect.headers.get('Location'), site + '/services?source=test');
  const preview = await worker.fetch(new Request('https://preview.workers.dev/'), { ASSETS: { fetch: () => new Response('home') } });
  assert.equal(preview.headers.get('X-Robots-Tag'), 'noindex, nofollow');
  assert.equal(preview.headers.get('X-Content-Type-Options'), 'nosniff');
});
