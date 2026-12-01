// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// Feishu Jobs (飞书招聘, internal codename "ATSX"/"atsx-throne") careers
// provider — hits the public `/api/v1/search/job/posts` JSON endpoint that
// every tenant's own careers-site frontend calls. No login, no CSRF token,
// no signature. Verified 2026-08 by capturing live tenant sites:
//   POST /api/v1/search/job/posts
//   { "limit": N, "offset": N, "keyword": "AI" }
//
// Two tenants confirmed live: ByteDance's own site (jobs.bytedance.com) and
// a third-party tenant on the platform's shared domain (MiniMax, at
// vrfi1sk8a0.jobs.feishu.cn) — same API shape, same response schema. Any
// other company running its careers site on Feishu Jobs should work with
// the same provider; only the `careers_url` host changes per portals.yml entry.
//
// Quirks (both verified live):
//   - ByteDance's own domain (jobs.bytedance.com) runs a lightweight
//     UA-sniffing WAF rule: a macOS Chrome UA string passes (200), a Windows
//     Chrome UA on the *same* endpoint gets rejected (405) — no cookie, no
//     token involved, purely UA-string pattern matching. The third-party
//     tenant subdomain (*.jobs.feishu.cn) has no such rule. This provider
//     always sends a macOS Chrome UA + a same-origin Referer to satisfy the
//     strictest case; it is a no-op on tenants without the rule.
//   - The list payload already carries full `description` + `requirement`
//     text — no per-job detail request needed (same idiom as
//     alibaba/tencent/meituan).
//   - Detail routes differ by host class: ByteDance uses
//     `/experienced/position/{id}/detail`, while shared Feishu tenants use
//     `/index/position/{id}/detail`. Both routes cold-load the selected job and
//     expose its application control; the SPA root's `?position_id=` query does
//     not reliably select the posting.
//
// Recruitment types (verified live on jobs.bytedance.com, 2026-10-22): a query with no
// `recruitment_id_list` returns ONLY experienced hires (101). Graduate / new-grad (201) and
// intern (202) postings are invisible to it — "Security" is 422 rows on 101 but 115 more on
// 201 — so a PhD new-grad search must name them. `feishu_jobs_recruitment_ids` lists the
// types to query (each one is paged separately); absent = the old behaviour.
//
// portals.yml entry example:
//   - name: 字节跳动
//     careers_url: https://jobs.bytedance.com
//     keywords: ["AI", "大模型", "Agent"]
//     max_pages: 200               # optional safety bound; pageSize 100
//     feishu_jobs_recruitment_ids: ["101", "201", "202"]   # optional, see below
//
//   - name: MiniMax
//     careers_url: https://vrfi1sk8a0.jobs.feishu.cn
//     keywords: ["AI", "大模型"]
//     max_pages: 5
//
// TikTok (lifeattiktok.com, verified live 2026-11-30) runs the same ATSX backend
// on its own API host: POST https://api.lifeattiktok.com/api/v1/public/supplier/
// search/job/posts with a `website-path: tiktok` header, same request body and
// `job_post_list` / `count` response. Its reqs are NOT on jobs.bytedance.com
// (e.g. "Research Engineer Graduate (Agentic Arch) - 2027 Start (PhD)", A70921A,
// is only here). Differences: one `city_info` object (with a state / country
// parent chain) instead of `city_list`, no `publish_time`, and an unfiltered
// query already returns every recruitment type. Detail page:
// https://lifeattiktok.com/search/{id}.
//
//   - name: TikTok
//     careers_url: https://lifeattiktok.com
//     max_pages: 45

import { MACOS_BROWSER_LIKE_USER_AGENT, sleep } from './_http.mjs';
import { safeEncodeURIComponent } from './_safe-url.mjs';
import { markKeywordScope, markTruncated } from '../lib/board-truncation.mjs';

const PAGE_SIZE = 100;
const DEFAULT_KEYWORDS = [''];  // empty keyword = the whole board, no topical bias
const DEFAULT_MAX_PAGES = 200;
// Every request after the first pays it — across pages and keyword switches
// (same idiom as avature/workday/alibaba).
const INTER_PAGE_DELAY_MS = 300;
// Pages fetched in parallel after the first one. Checked live 2026-10: 8
// concurrent requests on jobs.bytedance.com and three rounds of 4 on the
// vrfi1sk8a0.jobs.feishu.cn tenant all returned code 0.
const PAGE_CONCURRENCY = 4;
// Sent unconditionally: a no-op on tenants without ByteDance's own domain's
// UA-sniffing rule, required on jobs.bytedance.com itself (see header).
// NOT the shared Windows BROWSER_LIKE_USER_AGENT from _http.mjs — that one is a
// Windows Chrome UA, and jobs.bytedance.com's rule rejects it (405, verified
// live) while accepting the shared macOS variant. The distinction is
// load-bearing, not cosmetic.

// TikTok's careers site (see header): same ATSX API on its own host.
const TIKTOK_ORIGIN = 'https://lifeattiktok.com';

/**
 * Keep host validation shared by detect() and fetch(): an explicit provider
 * selection bypasses detect(), so fetch() must enforce the same SSRF boundary.
 * @param {unknown} value
 * @returns {string|null}
 */
function resolveFeishuOrigin(value) {
  if (typeof value !== 'string') return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:') return null;
  const isByteDanceOwn = url.hostname === 'jobs.bytedance.com';
  const isSharedTenant = url.hostname.endsWith('.jobs.feishu.cn');
  if (url.hostname === 'lifeattiktok.com' || url.hostname === 'www.lifeattiktok.com') return TIKTOK_ORIGIN;
  return isByteDanceOwn || isSharedTenant ? url.origin : null;
}


/**
 * Per-host request details for a resolved origin.
 * @param {string} origin
 * @returns {{ api: string, headers: Record<string, string> }}
 */
function feishuEndpoint(origin) {
  if (origin === TIKTOK_ORIGIN) {
    return {
      api: 'https://api.lifeattiktok.com/api/v1/public/supplier/search/job/posts',
      headers: { 'website-path': 'tiktok', 'origin': TIKTOK_ORIGIN, 'referer': `${TIKTOK_ORIGIN}/` },
    };
  }
  return { api: `${origin}/api/v1/search/job/posts`, headers: { 'referer': `${origin}/` } };
}

/**
 * Detail-page URL for a posting id (already URL-encoded) on a resolved origin.
 * @param {string} origin
 * @param {string} encodedId
 */
function feishuDetailUrl(origin, encodedId) {
  if (origin === TIKTOK_ORIGIN) return `${origin}/search/${encodedId}`;
  if (origin === 'https://jobs.bytedance.com') return `${origin}/experienced/position/${encodedId}/detail`;
  return `${origin}/index/position/${encodedId}/detail`;
}

/**
 * `city_info` (lifeattiktok.com) is one location with a parent chain
 * (city → state → country); English names first, like city_list.
 * @param {any} info
 */
function cityInfoText(info) {
  const parts = [];
  for (let node = info, depth = 0; node && depth < 4; node = node.parent, depth++) {
    const name = node.en_name || node.i18n_name || node.name;
    if (name) parts.push(name);
  }
  return parts.join(', ');
}

/**
 * @param {any} json
 * @param {string} companyName
 * @param {string} origin
 * @returns {{ jobs: import('./_types.js').Job[], total: number }}
 */
export function parseFeishuJobsResponse(json, companyName, origin) {
  const list = json?.data?.job_post_list;
  const total = Number(json?.data?.count) || 0;
  if (!Array.isArray(list)) return { jobs: [], total };

  const jobs = [];
  for (const p of list) {
    const title = p?.title;
    const id = p?.id;
    if (!title || id == null) continue;
    // A lone surrogate in id throws URIError out of encodeURIComponent and
    // aborts this loop, losing every job on the page. Drop just this one.
    const encodedId = safeEncodeURIComponent(id);
    if (encodedId === null) continue;
    const cities = Array.isArray(p.city_list)
      // en_name first: location_filter matches English city names ("San Jose"), and the
      // localized `name` is Chinese on jobs.bytedance.com (圣何塞), which no US rule can match.
      ? p.city_list.map((c) => c?.en_name || c?.name).filter(Boolean).join('/')
      : (p.city_info ? cityInfoText(p.city_info) : '');
    const category = p?.job_category?.name || '';
    const recruitType = p?.recruit_type?.name || p?.recruit_type?.en_name || '';
    const subject = p?.job_subject?.en_name || '';
    jobs.push({
      title,
      url: feishuDetailUrl(origin, encodedId),
      company: companyName,
      location: cities,
      description: [
        category && `类别: ${category}`,
        recruitType && `类型: ${recruitType}`,
        subject && `Program: ${subject}`,
        p.description,
        p.requirement,
      ].filter(Boolean).join('\n').slice(0, 4000),
      postedAt: Number.isFinite(p.publish_time) ? p.publish_time : undefined,
    });
  }
  return { jobs, total };
}

/** @type {Provider} */
export default {
  id: 'feishu-jobs',

  detect(entry) {
    const origin = resolveFeishuOrigin(entry.careers_url);
    return origin ? { url: origin } : null;
  },

  async fetch(entry, ctx) {
    const origin = resolveFeishuOrigin(entry.careers_url);
    if (!origin) {
      throw new Error('feishu-jobs: careers_url must use HTTPS on jobs.bytedance.com, lifeattiktok.com or a *.jobs.feishu.cn tenant');
    }
    const { api, headers: hostHeaders } = feishuEndpoint(origin);

    const rawKeywords = Array.isArray(entry.feishu_jobs_keywords) ? entry.feishu_jobs_keywords : entry.keywords;
    const keywords = Array.isArray(rawKeywords) && rawKeywords.length
      ? rawKeywords
      : DEFAULT_KEYWORDS;
    const recruitIds = Array.isArray(entry.feishu_jobs_recruitment_ids)
      ? entry.feishu_jobs_recruitment_ids.map(String).filter((v) => /^\d{1,6}$/.test(v))
      : [];
    // null = the unfiltered default query (experienced hires only).
    const recruitTypes = recruitIds.length ? recruitIds : [null];
    const entryLimit = Number(entry.max_pages);
    const probeLimit = Number(ctx?.maxPages);
    const entryMaxPages = Number.isSafeInteger(entryLimit) && entryLimit > 0
      ? entryLimit
      : DEFAULT_MAX_PAGES;
    const probeMaxPages = Number.isSafeInteger(probeLimit) && probeLimit > 0
      ? probeLimit
      : Infinity;
    const maxPages = Math.min(entryMaxPages, probeMaxPages);

    /** @type {Map<string, import('./_types.js').Job>} */
    const seen = new Map();
    const companyName = entry.name || origin;
    const fetchPage = async (keyword, page, recruitType) => {
      const offset = (page - 1) * PAGE_SIZE;
      const json = /** @type {any} */ (await ctx.fetchJson(api, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'accept': 'application/json',
          'user-agent': MACOS_BROWSER_LIKE_USER_AGENT,
          ...hostHeaders,
        },
        body: JSON.stringify({
          limit: PAGE_SIZE,
          offset,
          ...(keyword ? { keyword } : {}),
          ...(recruitType ? { recruitment_id_list: [recruitType] } : {}),
        }),
        redirect: 'error',
      }));
      if (json?.code !== 0) {
        throw new Error(`API error: code=${json?.code}`);
      }
      return json;
    };
    let firstRequest = true;
    // Why part of the board went unread, first cause first; null while it is whole.
    /** @type {'page-cap' | null} */
    let partialReason = null;

    for (const [recruitIndex, recruitType] of recruitTypes.entries()) for (const [keywordIndex, keyword] of keywords.entries()) {
      // Page 1 tells us the inventory size; the rest of the keyword's pages are
      // then fetched PAGE_CONCURRENCY at a time. Each request takes ~3s server
      // side, so a 5000-post board was ~150s sequential.
      let page = 1;
      let lastPage = 1;
      let total = 0;
      // Raw rows of the last page read: an empty or short page is the end of
      // the board, not a cap stop.
      let lastRawRows = 0;
      while (page <= lastPage) {
        const batch = page === 1
          ? [1]
          : Array.from({ length: Math.min(PAGE_CONCURRENCY, lastPage - page + 1) }, (_, i) => page + i);
        if (firstRequest) firstRequest = false;
        else await sleep(INTER_PAGE_DELAY_MS, ctx);
        const results = await Promise.allSettled(batch.map((p) => fetchPage(keyword, p, recruitType)));
        let exhausted = false;
        for (let i = 0; i < batch.length; i++) {
          const result = results[i];
          if (result.status === 'rejected') {
            const err = result.reason;
            if (seen.size === 0) throw err;
            console.error(`  ⚠ feishu-jobs: keyword "${keyword}" page ${batch[i]} failed (${err.message}) — keeping the ${seen.size} jobs collected so far`);
            // The rest of the board was never read: the result says so, so scan.mjs
            // logs it partial instead of reachable (ADDING_A_PROVIDER.md).
            return markKeywordScope(markTruncated([...seen.values()], partialReason ?? 'fetch-error', { fetched: seen.size }), 'keywords', recruitIndex > 0 ? keywords : keywords.slice(0, keywordIndex + 1));
          }
          const json = result.value;
          const sourcePage = Array.isArray(json?.data?.job_post_list) ? json.data.job_post_list : [];
          const parsed = parseFeishuJobsResponse(json, companyName, origin);
          lastRawRows = sourcePage.length;
          if (sourcePage.length === 0) { exhausted = true; break; }
          for (const job of parsed.jobs) {
            if (!seen.has(job.url)) seen.set(job.url, job);
          }
          if (batch[i] === 1) {
            total = parsed.total;
            // With no count the page budget stands; a short page then ends the
            // keyword below. A missing count used to leave a budget of zero pages.
            lastPage = total > 0 ? Math.min(maxPages, Math.ceil(total / PAGE_SIZE)) : maxPages;
          }
          if (total <= 0 && sourcePage.length < PAGE_SIZE) { exhausted = true; break; }
        }
        if (exhausted) break;
        page = batch[batch.length - 1] + 1;
      }
      // Postings left: the reported count says so, or, with no count, the page
      // budget ran out on a full page.
      const covered = Math.min(lastPage * PAGE_SIZE, total);
      const moreLeft = total > 0 ? covered < total : true;
      if (moreLeft && lastPage === maxPages && lastRawRows >= PAGE_SIZE && probeMaxPages > entryMaxPages) {
        console.error(`  ⚠ feishu-jobs: keyword "${keyword}" truncated at ${total > 0 ? `${covered} of ${total}` : lastPage * PAGE_SIZE} postings — raise max_pages for complete coverage`);
        partialReason ??= 'page-cap';
      }
    }

    const result = [...seen.values()];
    // A keyword max_pages cut is a page-cap stop: the warning above says so, and
    // the result does too, so scan.mjs logs the board partial (lib/board-truncation.mjs).
    if (partialReason) markTruncated(result, partialReason, { fetched: result.length });
    return markKeywordScope(result, 'keywords', keywords);
  },
};
