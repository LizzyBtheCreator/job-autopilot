import "server-only";
import { db } from "./db";
import { clearanceReason, notAJobReason, notRemoteReason, parseSalary, salaryReason } from "./filters";
import type { DroppedResult, QueryStats, SearchQuery, Settings } from "./types";

// Searching these application sites returns one posting per result instead of job-board lists.
// Google limits how long a query can be, so the sites go out in groups, one search per group.
// Workday is left out on purpose: its applications are long and none of them led to an interview.
// JazzHR (applytojob.com) is left out too: many applications there and no responses.
// iCIMS is left out too: it needs an account and keeps the resume from an earlier application on file.
const ATS_SITE_GROUPS = [
  ["greenhouse.io", "lever.co", "ashbyhq.com", "apply.workable.com"],
  ["smartrecruiters.com", "jobvite.com", "bamboohr.com", "breezy.hr", "recruitee.com", "ats.rippling.com"],
];
const SITE_FILTERS = ATS_SITE_GROUPS.map((g) => `(${g.map((s) => `site:${s}`).join(" OR ")})`);

// Most results pages read per site group when Serper only returns 10 results at a time.
const MAX_PAGES = 3;

// How many queries search at the same time.
const QUERIES_AT_ONCE = 3;

// Sites left out of open-web queries. LinkedIn, Indeed and the other big aggregators block page
// fetching, so a tailored resume could not read the full posting. Workday, JazzHR and iCIMS are left out by choice.
export const EXCLUDED_SITES = [
  "linkedin.com", "indeed.com", "glassdoor.com", "ziprecruiter.com", "monster.com",
  "careerbuilder.com", "simplyhired.com", "salary.com", "myworkdayjobs.com", "applytojob.com", "icims.com",
];

// A query that names Houston, Texas, on-site, or energy, utility, oilfield or data center work is
// looking for jobs you would move or commute for, so on-site and hybrid results from it are kept
// instead of dropped by the remote-only filter.
export const ONSITE_OK_QUERY =
  /\b(houston|texas|on-?site|data cent(er|re)s?|power plants?|utilit(y|ies)|oil|gas|oilfield|energy|refiner(y|ies)|pipelines?|EPC)\b/i;

// Postings on these sites are dropped even if a search returns them.
const SKIPPED_HOSTS = /(^|\.)(applytojob\.com|myworkdayjobs\.com|icims\.com)$/i;

interface SerperResult {
  title?: string;
  link?: string;
  snippet?: string;
  date?: string;
}

// Serper answers 429 when too many requests arrive at once; those are retried after a short wait.
const RETRY_WAITS_MS = [1500, 4000];

async function serperCall(body: Record<string, unknown>): Promise<{ ok: true; rows: SerperResult[] } | { ok: false; status: number; text: string }> {
  const key = process.env.SERPER_API_KEY;
  if (!key) throw new Error("SERPER_API_KEY is not set in Vercel");
  const send = () =>
    fetch("https://google.serper.dev/search", {
      method: "POST",
      headers: { "X-API-KEY": key, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
    });
  let res = await send();
  for (const wait of RETRY_WAITS_MS) {
    if (res.status !== 429) break;
    await new Promise((r) => setTimeout(r, wait));
    res = await send();
  }
  const text = await res.text();
  if (!res.ok) return { ok: false, status: res.status, text: text.slice(0, 200) };
  const data = JSON.parse(text) as { organic?: SerperResult[] };
  return { ok: true, rows: data.organic ?? [] };
}

// Serper's free plan rejects some options ("Query pattern not allowed for free accounts").
// Try the most precise request first, then step down to what the plan accepts, and say which one worked.
// When only 10 results come back at a time, later pages are read too, up to Results per query.
async function serper(query: string, sites: string, exclusions: string, settings: Settings): Promise<{ rows: SerperResult[]; note: string | null; openWeb: boolean }> {
  const precise: Record<string, unknown> = { q: `${query} ${sites}`, num: settings.results_per_query, gl: "us", hl: "en" };
  if (settings.recency !== "any") precise.tbs = `qdr:${settings.recency}`;
  const attempts: { body: Record<string, unknown>; note: string | null; openWeb: boolean }[] = [
    { body: precise, note: null, openWeb: false },
    { body: { q: `${query} ${sites}`, num: 10 }, note: "Serper plan limit: ran without the date filter, 10 results per page", openWeb: false },
    { body: { q: `${query} ${exclusions}`, num: 10 }, note: "Serper plan limit: searched the open web instead of application sites", openWeb: true },
    { body: { q: query, num: 10 }, note: "Serper plan limit: searched the open web with no site exclusions", openWeb: true },
  ];
  let last = "";
  for (const a of attempts) {
    const r = await serperCall(a.body);
    if (r.ok) {
      const rows = [...r.rows];
      let note = a.note;
      const pages = a.body.num === 10 ? Math.min(MAX_PAGES, Math.ceil(settings.results_per_query / 10)) : 1;
      // A short page means Google has nothing more for this search.
      let lastCount = r.rows.length;
      for (let page = 2; page <= pages && lastCount >= 10; page++) {
        const more = await serperCall({ ...a.body, page });
        if (!more.ok) {
          note = `${note ? `${note}; ` : ""}page ${page} not read (Serper returned ${more.status})`;
          break;
        }
        rows.push(...more.rows);
        lastCount = more.rows.length;
      }
      return { rows, note, openWeb: a.openWeb };
    }
    last = `Serper returned ${r.status}: ${r.text}`;
    if (!(r.status === 400 && /not allowed/i.test(r.text))) break;
  }
  throw new Error(last);
}

// Runs one query against every site group. If the plan forces an open-web search, that search
// already covers every site, so the remaining groups are skipped instead of repeating it.
async function searchAllSites(query: string, exclusions: string, settings: Settings): Promise<{ rows: SerperResult[]; note: string | null }> {
  const rows: SerperResult[] = [];
  const notes: string[] = [];
  let firstError: unknown = null;
  for (const [i, sites] of SITE_FILTERS.entries()) {
    try {
      const r = await serper(query, sites, exclusions, settings);
      rows.push(...r.rows);
      if (r.note && !notes.includes(r.note)) notes.push(r.note);
      if (r.openWeb) break;
    } catch (e) {
      firstError ??= e;
      notes.push(`site group ${i + 1} not searched (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  // Only a failure of every group fails the query; otherwise the results that came back are kept.
  if (!rows.length && firstError) throw firstError;
  return { rows, note: notes.join("; ") || null };
}

// Serper's free plan rejects the date filter, so searches fall back to running without it and
// months-old postings come back. When Google gives a result's date, it is checked here instead.
const RECENCY_DAYS: Record<Settings["recency"], number | null> = { d: 1, w: 7, m: 30, y: 365, any: null };

// Days since a Serper date such as "3 days ago", "2 weeks ago" or "Oct 5, 2026". Null when unreadable.
export function ageInDays(date: string | undefined, now = Date.now()): number | null {
  if (!date) return null;
  const rel = date.trim().match(/^(\d+)\s+(minute|hour|day|week|month|year)s?\s+ago$/i);
  if (rel) {
    const n = Number(rel[1]);
    const perUnit: Record<string, number> = { minute: 1 / 1440, hour: 1 / 24, day: 1, week: 7, month: 30, year: 365 };
    return n * perUnit[rel[2].toLowerCase()];
  }
  const t = Date.parse(date);
  return Number.isNaN(t) ? null : Math.max(0, (now - t) / 86_400_000);
}

function normalizeUrl(raw: string): string {
  try {
    const u = new URL(raw);
    u.hash = "";
    for (const k of [...u.searchParams.keys()]) {
      if (/^(utm_|ref$|src$|source$|gclid$|fbclid$)/i.test(k)) u.searchParams.delete(k);
    }
    return u.toString();
  } catch {
    return raw;
  }
}

function parseTitleAndCompany(rawTitle: string, url: string): { title: string; company: string | null } {
  const cleaned = rawTitle.replace(/\s*\.\.\.$/, "").trim();
  const pipe = cleaned.split(/\s+\|\s+/);
  let title = pipe[0].trim();
  let company: string | null = null;

  const dash = title.split(/\s+[-–]\s+/);
  if (dash.length >= 2) {
    title = dash[0].trim();
    company = dash[1].trim();
  } else if (pipe.length >= 2 && !/careers|jobs|hiring|apply/i.test(pipe[1])) {
    company = pipe[1].trim();
  }
  const at = title.match(/^(.*?)\s+at\s+(.+)$/i);
  if (at) {
    title = at[1].trim();
    company = company ?? at[2].trim();
  }
  if (title.toLowerCase().startsWith("job application for ")) title = title.slice(20);
  // "Business Development Director in Remote" and similar location tails.
  title = title.replace(/\s+(in|-)\s+(remote|united states|usa|us)\b.*$/i, "").replace(/\s*\((remote|us remote)[^)]*\)\s*$/i, "").trim();

  if (!company) {
    try {
      const u = new URL(url);
      const host = u.hostname.replace(/^www\./, "");
      const seg = u.pathname.split("/").filter(Boolean)[0];
      if (/greenhouse\.io|lever\.co|ashbyhq\.com|workable\.com|smartrecruiters\.com|jobvite\.com|rippling\.com/.test(host) && seg) company = seg;
      else if (/myworkdayjobs\.com|icims\.com|applytojob\.com|paylocity|ultipro|recruitee|bamboohr|breezy\.hr/.test(host)) company = host.split(".")[0];
      else company = host.split(".").slice(-2, -1)[0] ?? host;
      company = company.replace(/^(careers|jobs)[-_]/i, "").replace(/[-_](careers|jobs)$/i, "").replace(/[-_]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
    } catch {
      company = null;
    }
  }
  return { title, company };
}

export async function loadSettings(): Promise<Settings> {
  const { data, error } = await db().from("app_settings").select("*").eq("id", 1).single();
  if (error) throw new Error(`Could not read app_settings: ${error.message}. Did you run supabase/schema.sql?`);
  return data as Settings;
}

export async function runSearch(): Promise<string> {
  const supabase = db();
  const settings = await loadSettings();

  const { data: queryRows, error: qErr } = await supabase
    .from("search_queries")
    .select("*")
    .eq("enabled", true)
    .order("sort_order");
  if (qErr) throw new Error(`Could not read search_queries: ${qErr.message}`);
  const queries = (queryRows ?? []) as SearchQuery[];
  if (!queries.length) throw new Error("No search queries are turned on. Turn some on in Settings.");

  const { data: run, error: runErr } = await supabase.from("search_runs").insert({}).select("id").single();
  if (runErr) throw new Error(`Could not start search run: ${runErr.message}`);
  const runId = run.id as string;

  const exclusions = EXCLUDED_SITES.map((s) => `-site:${s}`).join(" ");
  const perQuery: QueryStats[] = [];
  const dropped: DroppedResult[] = [];
  const seenThisRun = new Set<string>();
  let totalReturned = 0;
  let totalNew = 0;
  let totalSeenBefore = 0;

  // A few queries run at a time so Serper does not turn requests away; each one's failure is
  // recorded and does not stop the others. Results keep the order of the queries.
  const runOne = async (q: SearchQuery) => {
    try {
      const r = await searchAllSites(q.query, exclusions, settings);
      return { q, rows: r.rows, note: r.note, error: null as string | null };
    } catch (e) {
      return { q, rows: [] as SerperResult[], note: null, error: e instanceof Error ? e.message : String(e) };
    }
  };
  const results: Awaited<ReturnType<typeof runOne>>[] = new Array(queries.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(QUERIES_AT_ONCE, queries.length) }, async () => {
      while (next < queries.length) {
        const i = next++;
        results[i] = await runOne(queries[i]);
      }
    }),
  );

  for (const { q, rows, note, error } of results) {
    const stats: QueryStats = { label: q.label, query: q.query, returned: rows.length, new: 0, seen_before: 0, dropped: 0, error, note };
    totalReturned += rows.length;

    const keep: { url: string; title: string; company: string | null; snippet: string; salary: ReturnType<typeof parseSalary> }[] = [];
    for (const r of rows) {
      const url = r.link ? normalizeUrl(r.link) : "";
      const rawTitle = r.title ?? "";
      const snippet = r.snippet ?? "";
      const text = `${rawTitle} ${snippet}`;
      const drop = (reason: string) => {
        stats.dropped++;
        dropped.push({ query_label: q.label, title: rawTitle, url, reason });
      };

      if (!url || !rawTitle) { drop("Missing link or title"); continue; }
      if (seenThisRun.has(url)) { drop("Duplicate of another result in this run"); continue; }
      try {
        if (SKIPPED_HOSTS.test(new URL(url).hostname)) { drop("JazzHR, Workday or iCIMS posting (left out by choice)"); continue; }
      } catch { /* a bad URL is handled by the checks below */ }
      seenThisRun.add(url);

      const maxDays = RECENCY_DAYS[settings.recency];
      const age = ageInDays(r.date);
      if (maxDays !== null && age !== null && age > maxDays) { drop(`Posted ${r.date} (older than your date setting)`); continue; }

      const salary = parseSalary(text);
      const reason =
        notAJobReason(url, rawTitle) ??
        clearanceReason(text) ??
        (ONSITE_OK_QUERY.test(q.query) ? null : notRemoteReason(text)) ??
        salaryReason(salary.max, settings.min_salary);
      if (reason) { drop(reason); continue; }

      const { title, company } = parseTitleAndCompany(rawTitle, url);
      keep.push({ url, title, company, snippet, salary });
    }

    if (keep.length) {
      const { data: existing, error: exErr } = await supabase
        .from("jobs")
        .select("url")
        .in("url", keep.map((k) => k.url));
      if (exErr) throw new Error(`Could not check existing jobs: ${exErr.message}`);
      const existingUrls = new Set((existing ?? []).map((e: { url: string }) => e.url));

      const fresh = keep.filter((k) => !existingUrls.has(k.url));
      const old = keep.filter((k) => existingUrls.has(k.url));

      if (fresh.length) {
        const { error: insErr } = await supabase.from("jobs").upsert(
          fresh.map((k) => ({
            url: k.url,
            title: k.title,
            company: k.company,
            snippet: k.snippet,
            category: q.category,
            query_label: q.label,
            salary_text: k.salary.text,
            salary_min: k.salary.min,
            salary_max: k.salary.max,
            last_run_id: runId,
          })),
          { onConflict: "url", ignoreDuplicates: true },
        );
        if (insErr) throw new Error(`Could not save jobs: ${insErr.message}`);
      }
      if (old.length) {
        // Already in your list: shown again, never silently thrown away.
        await supabase
          .from("jobs")
          .update({ last_seen_at: new Date().toISOString(), last_run_id: runId })
          .in("url", old.map((k) => k.url));
      }
      stats.new = fresh.length;
      stats.seen_before = old.length;
      totalNew += fresh.length;
      totalSeenBefore += old.length;
    }
    perQuery.push(stats);
  }

  const failed = perQuery.filter((p) => p.error);
  await supabase
    .from("search_runs")
    .update({
      finished_at: new Date().toISOString(),
      total_returned: totalReturned,
      total_new: totalNew,
      total_seen_before: totalSeenBefore,
      total_dropped: dropped.length,
      per_query: perQuery,
      dropped,
      error: failed.length ? `${failed.length} of ${perQuery.length} queries failed. First error: ${failed[0].error}` : null,
    })
    .eq("id", runId);

  return runId;
}
