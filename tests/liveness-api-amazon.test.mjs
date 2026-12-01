// tests/liveness-api-amazon.test.mjs — the amazon.jobs rung of the liveness
// ladder and its JD text fetcher.
//
//   search answer lists this posting (id_icims)  -> active
//   anything else (empty list, other ids, 5xx)   -> null, the browser decides
//
// amazon.jobs has no per-posting endpoint, so absence from a search is never
// read as closure.
//
// Run:  node --test tests/liveness-api-amazon.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveAtsApi, checkLivenessViaApi, classifyAmazonPosting, isAtsPosting, JD_TEXT_API_ATS } from '../liveness-api.mjs';
import { fetchJdViaKnownApi, normalizeAmazonJob } from '../browser-extract.mjs';

const POSTING = 'https://www.amazon.jobs/en/jobs/10595783/applied-scientist-aws-science-of-security';
const API = 'https://www.amazon.jobs/en/search.json?result_limit=10&base_query=10595783';

const job = (over = {}) => ({
  id: '0e157794-7385-4f76-a686-85d761aa4c2f',
  id_icims: '10595783',
  title: 'Applied Scientist, AWS Science of Security',
  job_category: 'Applied Science',
  posted_date: 'November  3, 2026',
  normalized_location: 'New York, New York, USA',
  locations: [
    JSON.stringify({ city: 'Seattle', normalizedStateName: 'Washington' }),
    JSON.stringify({ city: 'New York', normalizedStateName: 'New York' }),
    JSON.stringify({ city: 'Seattle', normalizedStateName: 'Washington' }),
  ],
  description: 'Application deadline: Dec 3, 2026<br/><br/>You will build <b>verification</b> tools &amp; services.',
  basic_qualifications: 'PhD or equivalent research experience<br/>Experience in program analysis',
  preferred_qualifications: 'Experience programming in Rust',
  ...over,
});

const answer = (jobs, over = {}) => ({ error: null, hits: jobs.length, jobs, ...over });
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

async function withFetch(mock, run) {
  const previous = globalThis.fetch;
  globalThis.fetch = mock;
  try { return await run(); } finally { globalThis.fetch = previous; }
}

test('posting URLs resolve to the fixed search API with the numeric id', () => {
  const r = resolveAtsApi(POSTING);
  assert.equal(r.ats, 'amazon');
  assert.equal(r.apiUrl, API);
  assert.deepEqual(r.parts, { id: '10595783' });
  assert.equal(r.headers['accept-encoding'], 'gzip, deflate, br');
  assert.equal(resolveAtsApi('https://www.amazon.jobs/en/jobs/10595783').apiUrl, API);
  assert.equal(resolveAtsApi('https://amazon.jobs/en-gb/jobs/10595783/x/').apiUrl, API);
  assert.equal(resolveAtsApi(`${POSTING}?cmpid=abc`).apiUrl, API);
  assert.ok(JD_TEXT_API_ATS.has('amazon'));
});

test('search pages, other hosts and lookalike hosts do not resolve', () => {
  for (const url of [
    'https://www.amazon.jobs/en/search?base_query=security',
    'https://www.amazon.jobs/en/jobs/abc',
    'https://www.amazon.jobs/en/jobs/123',
    'https://www.amazon.jobs/en/teams/aws',
    'https://www.amazon.com/jobs/10595783',
    'https://amazon.jobs.evil.test/en/jobs/10595783',
    'https://evilamazon.jobs/en/jobs/10595783',
  ]) {
    assert.equal(isAtsPosting(url), false, url);
  }
});

test('a search that lists the posting answers active; the request refuses redirects and zstd', async () => {
  const calls = [];
  const verdict = await withFetch(async (url, opts) => {
    calls.push([String(url), opts.redirect, new Headers(opts.headers).get('accept-encoding')]);
    return json(answer([job()]));
  }, () => checkLivenessViaApi(POSTING));
  assert.equal(verdict.result, 'active');
  assert.equal(verdict.code, 'amazon_api_ok');
  assert.deepEqual(calls, [[API, 'error', 'gzip, deflate, br']]);
});

test('absence from the search, other ids and bad answers stay inconclusive', async () => {
  for (const [body, status] of [
    [answer([]), 200],
    [answer([job({ id_icims: '10000001' })]), 200],
    [{ error: 'Result limit cannot be greater than 100', jobs: null }, 200],
    [{}, 200],
    [{ message: 'gone' }, 404],
    [{ message: 'gone' }, 410],
    [{}, 500],
  ]) {
    const verdict = await withFetch(async () => json(body, status), () => checkLivenessViaApi(POSTING));
    assert.equal(verdict, null, `${status} ${JSON.stringify(body).slice(0, 40)}`);
  }
  const html = await withFetch(async () => new Response('<html>nope</html>', { status: 200 }), () => checkLivenessViaApi(POSTING));
  assert.equal(html, null);
  const rejected = await withFetch(async () => { throw new TypeError('redirect'); }, () => checkLivenessViaApi(POSTING));
  assert.equal(rejected, null);
});

test('classifyAmazonPosting is pure on its inputs', () => {
  assert.equal(classifyAmazonPosting(null, '10595783'), null);
  assert.equal(classifyAmazonPosting(answer([job()]), '10595783').result, 'active');
  assert.equal(classifyAmazonPosting(answer([job()]), 10595783).result, 'active');
  assert.equal(classifyAmazonPosting(answer([job()]), '999'), null);
});

test('normalizeAmazonJob shapes the JD and rejects another posting', () => {
  const jd = normalizeAmazonJob(answer([job()]), '10595783', POSTING);
  assert.equal(jd.url, POSTING);
  assert.equal(jd.title, 'Applied Scientist, AWS Science of Security');
  // Offices de-duplicated, in the order the board lists them.
  assert.match(jd.text, /^Location: Seattle, Washington \| New York, New York$/m);
  assert.match(jd.text, /^Posted: November 3, 2026$/m);
  assert.match(jd.text, /^Category: Applied Science$/m);
  assert.match(jd.text, /You will build verification tools & services\./);
  assert.match(jd.text, /Basic qualifications\nPhD or equivalent research experience\nExperience in program analysis/);
  assert.match(jd.text, /Preferred qualifications\nExperience programming in Rust/);
  assert.doesNotMatch(jd.text, /<br|<b>|&amp;/);

  const noOffices = normalizeAmazonJob(answer([job({ locations: [] })]), '10595783', POSTING);
  assert.match(noOffices.text, /^Location: New York, New York, USA$/m);
  assert.equal(normalizeAmazonJob(answer([job()]), '999', POSTING), null);
  assert.equal(normalizeAmazonJob(answer([job({ description: '', basic_qualifications: '', preferred_qualifications: '' })]), '10595783', POSTING), null);
  assert.equal(normalizeAmazonJob({ jobs: null }, '10595783', POSTING), null);
  assert.equal(normalizeAmazonJob(null, '10595783', POSTING), null);
});

test('fetchJdViaKnownApi reads the JD through the search API', async () => {
  const calls = [];
  const jd = await withFetch(async (url, opts) => {
    calls.push([String(url), opts.redirect]);
    return json(answer([job()]));
  }, () => fetchJdViaKnownApi(POSTING));
  assert.equal(jd.ats, 'amazon');
  assert.match(jd.text, /PhD or equivalent research experience/);
  assert.deepEqual(calls, [[API, 'error']]);

  const miss = await withFetch(async () => json(answer([])), () => fetchJdViaKnownApi(POSTING));
  assert.equal(miss, null);
  const failed = await withFetch(async () => json({}, 500), () => fetchJdViaKnownApi(POSTING));
  assert.equal(failed, null);
});
