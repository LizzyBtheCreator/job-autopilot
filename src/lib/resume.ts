import "server-only";
import { clearanceReason, notRemoteReason, parseSalary, salaryReason } from "./filters";
import { ADDITIONAL_EXPERIENCE, CATEGORY_FOCUS, CERTIFICATIONS, CONTACT, EDUCATION_LINE, SKILLS, WORK_HISTORY, workHistoryText } from "./profile";
import { resumeFileName } from "./filename";
import type { Job, Settings } from "./types";

// ---------- Step 1: fetch the real posting ----------

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<(br|\/p|\/li|\/h\d|\/div)[^>]*>/gi, "\n")
      .replace(/<li[^>]*>/gi, "\n- ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

// Many applicant tracking systems embed the full posting as JSON-LD. Prefer it when present.
function jsonLdPosting(html: string): string | null {
  for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const parsed = JSON.parse(m[1].trim());
      const items: unknown[] = Array.isArray(parsed) ? parsed : parsed["@graph"] ?? [parsed];
      for (const item of items) {
        const it = item as Record<string, unknown>;
        if (it["@type"] === "JobPosting" && typeof it.description === "string") {
          const parts = [
            typeof it.title === "string" ? `Title: ${it.title}` : "",
            it.hiringOrganization && typeof (it.hiringOrganization as Record<string, unknown>).name === "string"
              ? `Company: ${decodeEntities(String((it.hiringOrganization as Record<string, unknown>).name))}`
              : "",
            it.jobLocationType ? `Location type: ${String(it.jobLocationType)}` : "",
            it.baseSalary ? `Salary: ${JSON.stringify(it.baseSalary)}` : "",
            htmlToText(decodeEntities(it.description)),
          ];
          return parts.filter(Boolean).join("\n");
        }
      }
    } catch {
      // not valid JSON, try the next block
    }
  }
  return null;
}

// The employer name a job site publishes with the posting, e.g. "Brown & Brown, Inc".
// Workday prefixes it with an entity number ("001 Brown & Brown, Inc"), which is dropped.
export function companyFromPosting(posting: string | null): string | null {
  const m = posting?.match(/^Company: (.+)$/m);
  if (!m) return null;
  const name = decodeEntities(m[1]).replace(/^\d+\s+/, "").trim();
  return name || null;
}

// Starts a job description you pasted by hand, so it is never replaced by a fetch.
export const PASTED_MARK = "Source: pasted from the job posting\n";

// The job title the job site publishes with the posting.
export function titleFromPosting(posting: string | null): string | null {
  const m = posting?.match(/^Title: (.+)$/m);
  return m ? decodeEntities(m[1]).trim() || null : null;
}

// True when the text reads like a job description rather than a site menu or error page.
export function looksLikePosting(text: string | null): boolean {
  if (text?.startsWith(PASTED_MARK)) return true;
  if (!text || text.length < 400) return false;
  if (/^(Title|Source): /m.test(text)) return true;
  const hits = text.match(/responsibilit|qualification|requirement|experience|you will|what you.ll do|about the role|duties|preferred|benefits/gi);
  return (hits?.length ?? 0) >= 4;
}

async function getHtml(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml",
      },
      redirect: "follow",
      signal: AbortSignal.timeout(15000),
      cache: "no-store",
    });
    return res.ok ? await res.text() : null;
  } catch {
    return null;
  }
}

// Returns the posting text, or "" when the page did not contain a real job description.
// iCIMS and some other sites load the posting in an iframe on the same site, so that page is tried too.
export async function fetchPosting(url: string): Promise<string> {
  const candidates = [url];
  try {
    const u = new URL(url);
    if (u.hostname.endsWith("icims.com") && !u.searchParams.has("in_iframe")) {
      u.searchParams.set("in_iframe", "1");
      candidates.unshift(u.toString());
    }
  } catch {
    return "";
  }
  for (let i = 0; i < candidates.length; i++) {
    const html = await getHtml(candidates[i]);
    if (!html) continue;
    const ld = jsonLdPosting(html);
    if (ld) return ld.slice(0, 40000);
    const text = htmlToText(html);
    if (looksLikePosting(text)) return text.slice(0, 40000);
    const host = new URL(candidates[i]).hostname;
    for (const m of html.matchAll(/<iframe[^>]+src="([^"]+)"/gi)) {
      try {
        const src = new URL(decodeEntities(m[1]), candidates[i]);
        if (src.hostname === host && !candidates.includes(src.toString())) candidates.push(src.toString());
      } catch {
        // not a usable link
      }
    }
  }
  return "";
}

// ---------- The prompt you paste into a Claude chat ----------

const FILLER = [
  "results-driven", "results driven", "detail-oriented", "detail oriented", "dynamic", "passionate",
  "proven track record", "team player", "self-starter", "go-getter", "synergy", "hard-working", "hardworking",
  "think outside the box", "seasoned professional", "highly motivated", "best-in-class", "rockstar",
];

// The original tool's resume prompt (the one that got her the most interviews), run in a Claude chat.
// It keeps the original's two steps and rules. Changes from the original are only her later corrections:
// $472M+, her own-results dollar rule, role-related titles instead of Founder, no trial offer, and Claude
// making the PDF. On 2026-12-03 the structure of her four interview-winning resumes was brought back:
// Federal Contracting Solutions near the top with the most bullets, 3 to 5 roles, no Core Competencies,
// bullets in the posting's own words, and the master's in progress on every resume.
export function buildChatPrompt(job: Job, posting: string): string {
  const extra = ADDITIONAL_EXPERIENCE.map((e) => `- ${e}`).join("\n") || "(none)";
  const file = resumeFileName(job.title);
  return `You are writing a highly tailored, interview-winning resume for ${CONTACT.name}. This resume must be so well-matched to the job that a hiring manager immediately sees her as a top candidate.

STEP 1 (do this silently, do not show it): extract the key requirements and must-have skills from the job posting below. Be specific: pull the exact phrases and keywords the employer used.
- Required skills and tools (exact names)
- Years of experience and any degree or education requirement, if mentioned
- Key responsibilities in the employer's language
- Nice-to-have / bonus qualifications
- Industry or domain knowledge required

STEP 2: write the resume, mirroring those extracted requirements exactly in the employer's language.

JOB TITLE: ${job.title}
COMPANY: ${job.company ?? "the employer"}

FULL JOB DESCRIPTION (use only this text; do not open any link or search the web for the posting):
${posting.slice(0, 30000)}

CATEGORY FOCUS: ${CATEGORY_FOCUS[job.category]}

ELIZABETH'S INFO:
${CONTACT.name} | ${CONTACT.location} | ${CONTACT.phone} | ${CONTACT.email}

WORK HISTORY - LOCKED ORDER (use this order exactly, even where the dates are not in date order):
${workHistoryText()}

ADDITIONAL REAL EXPERIENCE (facts she may use, under the role named in each item):
${extra}

CERTIFICATIONS:
${CERTIFICATIONS.map((c) => `- ${c}`).join("\n")}

FULL SKILLS BANK (pull relevant skills from here based on the role):
${SKILLS}

RESUME WRITING RULES:
- Do NOT use em dashes or en dashes anywhere. Use a hyphen (-) or rewrite the sentence.
- Do NOT use generic filler phrases like "results-driven", "detail-oriented", "dynamic", "passionate", or "proven track record of success".
- Every bullet must contain a specific achievement, metric, or named skill. No vague statements.
- Mirror the employer's EXACT language and keywords from the extracted requirements. If they say "win/loss ratio", use "win/loss ratio"; if they say "sales themes", use "sales themes"; if they say "solutioning", use "solutioning".
- The Professional Summary (4 sentences max) must open with a professional identity that matches this role (for example, "Federal proposal manager with 18+ years..." or "Federal contract specialist with 18+ years..."), put numbers in the first two sentences (72% win rate and $472M+ framed to the job; when the category focus says not to lead with BD or sales metrics, use its numbers instead, such as zero audit findings across 100+ engagements), and name the employer's top 2-3 priorities directly. If the first line does not pull the reader in, they stop reading. Hiring managers often read only this top portion, so make it the strongest part of the resume.
- Each bullet in the PRIMARY role must address at least one requirement from the extracted key requirements.
- If the job names a specific agency, branch, or domain (e.g., Air Force, Space Force), name it prominently in the summary AND in the relevant bullets.
- If the job names a methodology (e.g., Shipley), name it in the summary AND experience.
- If the job names a tool (e.g., Salesforce), name it in experience.
- Use 3 to 5 roles. Omit roles that add no value for this specific position, but NEVER reorder the roles you keep. Keep them in the locked order above.
- Federal Contracting Solutions is the anchor role on every resume: include it and give it the most bullets (5 to 8), each one rewriting a duty or requirement from the posting as something she did there.
- Always include BidWinAlert with 2 or 3 bullets that show she built it. Interviewers ask about it.
- Include Defense Compliance Solutions only for compliance, GRC, CMMC, cybersecurity, IT security, or regulatory roles. For any other role, leave it out.
- Leave out the Tax and Financial Services Practice. Leave out Found Crisis Services, and the Found Crisis facts in the additional experience, unless the role is HR, people operations, DEI, or community or workforce development.
- Mirror the posting word for word: where her history supports a duty or requirement, use the posting's exact wording for it in a bullet. Applicant tracking systems score exact matches.
- Titles for her own businesses (marked MY OWN BUSINESS): use a functional title closely related to this job and similar to the posting's title, but never the posting's exact title (for a "Proposal Manager" posting, use something like "Senior Proposal Consultant"). Never use Founder, Co-Founder, Owner, Owner/Operator, Proprietor, President, CEO, or Self-Employed, and never write founded, launched my, my firm, or my company. Keep employer role titles exactly as given.
- Show what she built (BidWinAlert, the Defense Comply platform) whenever the job involves technology, software, automation, data, process improvement, or building something new. Interviewers value that she builds tools.
- Use only facts and numbers from her history. Never invent a metric, employer, tool, clearance, degree, or certification. Her government contract activity is $472M+, her own individual result; never change the number, but frame it in the job's terms (for example, captured or won for a capture role, analyzed or managed for an analyst or contracts role).
- Dollar amounts only for results she personally produced. Never mention budgets, costs, prices, or any organization's revenue or funding.
- Education: every resume ends with an EDUCATION section of exactly this one line: ${EDUCATION_LINE}. List no other school or degree.
- No references section. No salary. No personal notes. No trial or engagement offers.
- Target length: 1 to 1.5 pages. Strong and complete, not padded, not cut short.

OUTPUT:
1. Create a PDF named "${file}.pdf" and give it to me to download. Build it with code so the text is real, selectable text that applicant tracking systems can read (not an image). Format: US Letter, one column, 0.6 to 0.75 inch margins, Helvetica at 10 to 11 pt for body text, her name larger at the top, bold section headings, simple bullets, no tables, text boxes, images, colors, icons, or headers and footers. Use plain characters only: write "T&M" with no added semicolon, and draw bullets as a plain hyphen or a true bullet character, never a control character. Do not show the resume text in the chat. Follow this structure (no Core Competencies or skills section):

${CONTACT.name}
${CONTACT.location} | ${CONTACT.phone} | ${CONTACT.email}

PROFESSIONAL SUMMARY
4 sentences max. Lead with the strongest match. Name the role's top priorities. Close with a differentiator.

PROFESSIONAL EXPERIENCE
Company Name - Job Title (location as given) | Start Date - End Date
- Bullet using the posting's exact wording
- Bullet with specific metric or achievement

CERTIFICATIONS
- Certification

EDUCATION
${EDUCATION_LINE}

2. Before handing me the file, check it against every rule above and fix anything that breaks one.

3. After the file, add a short note of 3 to 5 lines: which roles you left out and why, and any posting requirements she doesn't clearly meet, so she can prepare for them in an interview.`;
}

const OWNER_WORDS = /\b(founder|co-founder|founded|owner|owner\/operator|proprietor|self-employed|my firm|my practice|my company)\b/i;
// Applied after the model writes, so the rules hold even if the model slips.
export function enforceRules(resume: string): { text: string; warnings: string[] } {
  const warnings: string[] = [];
  let text = resume
    .replace(/\s*[—―]\s*/g, ", ") // em dash and horizontal bar
    .replace(/(\d)\s*–\s*(\d)/g, "$1-$2") // en dash in number ranges
    .replace(/\s*–\s*/g, " - ") // any other en dash
    .replace(/,\s*,/g, ",")
    .trim();
  text = text.replace(/^```[a-z]*\n?|\n?```$/g, "").trim();

  const lower = text.toLowerCase();
  for (const f of FILLER) if (lower.includes(f)) warnings.push(`Contains filler phrase "${f}"`);

  // Check the locked role order.
  const positions = WORK_HISTORY.map((r) => text.indexOf(`### ${r.key} -`)).filter((p) => p >= 0);
  for (let i = 1; i < positions.length; i++) {
    if (positions[i] < positions[i - 1]) {
      warnings.push("Roles are not in the locked order");
      break;
    }
  }
  const owner = text.match(OWNER_WORDS);
  if (owner) warnings.push(`Mentions self-employment ("${owner[0]}")`);
  return { text, warnings };
}

// Flags from reading the full posting. These do not delete the job; they warn you.
export function postingFlags(job: Job, posting: string, settings: Settings): string[] {
  const flags: string[] = [];
  const text = `${job.title}\n${posting}`;
  if (!posting) flags.push("Could not load the full posting; paste the job description on the job page");
  const clearance = clearanceReason(text);
  if (clearance) flags.push(clearance);
  const notRemote = notRemoteReason(text);
  if (notRemote) flags.push(notRemote);
  const low = salaryReason(parseSalary(text).max, settings.min_salary);
  if (low) flags.push(low);
  return flags;
}
