const express = require("express");
const axios = require("axios");
const cheerio = require("cheerio");
const puppeteer = require("puppeteer-core");
const path = require("path");
const fs = require("fs");

const app = express();
const PORT = 3000;

app.use(express.static(path.join(__dirname, "public")));
app.use(express.json());

function findBrowser() {
  const candidates = [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    process.env.LOCALAPPDATA + "\\Google\\Chrome\\Application\\chrome.exe",
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}
const BROWSER_PATH = findBrowser();
console.log("Browser:", BROWSER_PATH || "NONE");

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ═══════════════════════════════════════════════════════════════════════
// FEATURE 1: Crawl an entire domain and check for links to your site
// ═══════════════════════════════════════════════════════════════════════
app.post("/api/verify-domain", async (req, res) => {
  const { targetDomain, domainToCheck, maxPages } = req.body;
  if (!targetDomain || !domainToCheck)
    return res.status(400).json({ error: "Both fields required" });

  const target = targetDomain.replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/+$/, "");
  const checkDomain = domainToCheck.replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/+$/, "");
  const limit = Math.min(maxPages || 100, 200);

  console.log(`\nCrawling ${checkDomain} for links to ${target} (max ${limit} pages)`);

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");

  const send = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const visited = new Set();
  const queue = [`https://${checkDomain}`, `https://www.${checkDomain}`];
  const pagesWithLinks = [];
  let pagesScanned = 0;

  while (queue.length > 0 && pagesScanned < limit) {
    // Process in batches of 5
    const batch = [];
    while (batch.length < 5 && queue.length > 0) {
      const url = queue.shift();
      const normalized = normalizeUrl(url);
      if (!normalized || visited.has(normalized)) continue;
      visited.add(normalized);
      batch.push(url);
    }

    if (batch.length === 0) continue;

    send("status", {
      message: `Scanning page ${pagesScanned + 1}... (${pagesWithLinks.length} pages with links found, ${queue.length} in queue)`,
    });

    const results = await Promise.all(
      batch.map((url) => crawlPage(url, target, checkDomain))
    );

    for (const result of results) {
      pagesScanned++;
      if (!result) continue;

      // Add internal links to queue
      for (const link of result.internalLinks) {
        const n = normalizeUrl(link);
        if (n && !visited.has(n) && queue.length < 500) {
          queue.push(link);
        }
      }

      if (result.backlinks.length > 0) {
        pagesWithLinks.push({
          pageUrl: result.url,
          pageTitle: result.title,
          backlinks: result.backlinks,
        });

        // Stream each found page immediately
        send("found", {
          pageUrl: result.url,
          pageTitle: result.title,
          backlinks: result.backlinks,
          totalPages: pagesScanned,
          totalFound: pagesWithLinks.length,
        });
      }
    }
  }

  // Count totals
  let totalLinks = 0;
  let dofollowCount = 0;
  let nofollowCount = 0;
  for (const page of pagesWithLinks) {
    for (const bl of page.backlinks) {
      totalLinks++;
      if (bl.nofollow) nofollowCount++;
      else dofollowCount++;
    }
  }

  console.log(`  Done: ${pagesScanned} pages scanned, ${pagesWithLinks.length} pages with links, ${totalLinks} total links`);

  send("done", {
    pagesScanned,
    pagesWithLinks: pagesWithLinks.length,
    totalLinks,
    dofollowCount,
    nofollowCount,
    results: pagesWithLinks,
  });
  res.end();
});

async function crawlPage(url, targetDomain, sourceDomain) {
  try {
    const resp = await axios.get(url, {
      headers: { "User-Agent": UA },
      timeout: 10000,
      maxRedirects: 5,
      validateStatus: (s) => s < 400,
    });

    const html = typeof resp.data === "string" ? resp.data : "";
    const $ = cheerio.load(html);
    const title = $("title").text().trim();

    // Find links pointing to target domain
    const backlinks = [];
    $("a[href]").each((_, el) => {
      const href = $(el).attr("href") || "";
      const resolved = resolveUrl(href, url);
      if (
        resolved &&
        (resolved.includes(targetDomain) || resolved.includes("www." + targetDomain))
      ) {
        const rel = ($(el).attr("rel") || "").toLowerCase();
        backlinks.push({
          href: resolved,
          anchor: $(el).text().trim() || "[no text]",
          nofollow: rel.includes("nofollow"),
          sponsored: rel.includes("sponsored"),
          ugc: rel.includes("ugc"),
          rel: rel || "none",
          context: getContext($, el),
        });
      }
    });

    // Find internal links to crawl more pages
    const internalLinks = [];
    $("a[href]").each((_, el) => {
      const href = $(el).attr("href") || "";
      const resolved = resolveUrl(href, url);
      if (resolved && isInternal(resolved, sourceDomain)) {
        internalLinks.push(resolved);
      }
    });

    return { url, title, backlinks, internalLinks };
  } catch (e) {
    return null;
  }
}

function resolveUrl(href, base) {
  try {
    if (href.startsWith("javascript:") || href.startsWith("mailto:") || href.startsWith("tel:") || href === "#") return null;
    return new URL(href, base).href;
  } catch {
    return null;
  }
}

function isInternal(url, domain) {
  try {
    const h = new URL(url).hostname;
    return h === domain || h === "www." + domain || h.endsWith("." + domain);
  } catch {
    return false;
  }
}

function normalizeUrl(url) {
  try {
    const u = new URL(url);
    return u.hostname + u.pathname.replace(/\/$/, "");
  } catch {
    return null;
  }
}

function getContext($, el) {
  // Get surrounding text for context
  const parent = $(el).parent();
  const text = parent.text().trim();
  return text.length > 150 ? text.slice(0, 150) + "..." : text;
}

// ═══════════════════════════════════════════════════════════════════════
// FEATURE 2: Find 200 most recent backlinks via Brave API
// Brave API offset = page number 0-9, count = max 20
// So max 10 pages × 20 = 200 per query. We use multiple queries.
// ═══════════════════════════════════════════════════════════════════════
app.post("/api/backlinks", async (req, res) => {
  const { domain, braveApiKey } = req.body;
  if (!domain) return res.status(400).json({ error: "Domain required" });
  if (!braveApiKey) return res.status(400).json({ error: "Brave API key required" });

  const clean = domain.replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/+$/, "");

  console.log(`\n=== Finding recent backlinks for: ${clean} ===`);

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");

  const send = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const allResults = [];
  const seen = new Set();

  // Multiple queries to maximize coverage
  const queries = [
    `"${clean}" -site:${clean}`,
    `"www.${clean}" -site:${clean}`,
    `"https://${clean}" -site:${clean}`,
    `link:${clean}`,
  ];

  let totalApiCalls = 0;

  for (const query of queries) {
    const shortQ = query.length > 45 ? query.slice(0, 45) + "..." : query;

    // Brave offset is 0-9 (page number), count max 20
    for (let page = 0; page <= 9; page++) {
      try {
        totalApiCalls++;
        send("status", {
          message: `Query "${shortQ}" page ${page + 1}/10 (${allResults.length} found)`,
        });

        const { data } = await axios.get(
          "https://api.search.brave.com/res/v1/web/search",
          {
            params: {
              q: query,
              count: 20,
              offset: page,
              text_decorations: false,
              result_filter: "web",
            },
            headers: {
              Accept: "application/json",
              "Accept-Encoding": "gzip",
              "X-Subscription-Token": braveApiKey,
            },
            timeout: 12000,
          }
        );

        if (!data.web?.results?.length) {
          console.log(`  q="${shortQ}" pg=${page}: empty, stopping`);
          break;
        }

        let newCount = 0;
        for (const r of data.web.results) {
          if (!r.url || r.url.includes(clean) || seen.has(r.url)) continue;
          seen.add(r.url);
          newCount++;

          // Extract date
          let date = null;
          if (r.page_age) date = parseDate(r.page_age);
          if (!date && r.age) date = parseRelativeDate(r.age);
          if (!date) date = extractDateFromUrl(r.url);

          allResults.push({
            url: r.url,
            title: r.title || r.url,
            description: r.description || "",
            date,
            source_domain: extractDomain(r.url),
          });
        }

        console.log(`  q="${shortQ}" pg=${page}: ${data.web.results.length} raw, ${newCount} new`);

        // If no new results, skip remaining pages for this query
        if (newCount === 0 && page > 0) break;

        // Respect rate limit (1 req/sec)
        await sleep(1100);
      } catch (e) {
        if (e.response?.status === 401 || e.response?.status === 403) {
          send("done", { error: "Invalid Brave API key", results: [], total: 0 });
          return res.end();
        }
        if (e.response?.status === 429) {
          console.log("  Rate limited, waiting 5s...");
          send("status", { message: "Rate limited, waiting..." });
          await sleep(5000);
          continue;
        }
        console.error(`  Error: ${e.message}`);
        break;
      }
    }

    // Stop if we have plenty
    if (allResults.length >= 300) break;
  }

  // Sort by date (most recent first)
  allResults.sort((a, b) => {
    if (!a.date && !b.date) return 0;
    if (!a.date) return 1;
    if (!b.date) return -1;
    return new Date(b.date) - new Date(a.date);
  });

  const top200 = allResults.slice(0, 200);
  const uniqueDomains = new Set(top200.map((r) => r.source_domain)).size;
  const withDates = top200.filter((r) => r.date).length;

  console.log(`=== Done: ${allResults.length} total, showing ${top200.length}, ${totalApiCalls} API calls ===\n`);

  send("done", {
    results: top200,
    total: allResults.length,
    showing: top200.length,
    unique_domains: uniqueDomains,
    with_dates: withDates,
    api_calls: totalApiCalls,
  });
  res.end();
});

// ── Helpers ─────────────────────────────────────────────────────────────
function extractDomain(url) {
  try { return new URL(url).hostname; } catch { return url; }
}

function parseDate(str) {
  if (!str) return null;
  const d = new Date(str);
  return isNaN(d) ? null : d.toISOString();
}

function extractDateFromUrl(url) {
  const m = url.match(/\/(\d{4})[/-](\d{1,2})[/-](\d{1,2})/);
  if (m) {
    const d = new Date(+m[1], +m[2] - 1, +m[3]);
    if (!isNaN(d) && d.getFullYear() > 2000 && d.getFullYear() < 2030) return d.toISOString();
  }
  return null;
}

function parseRelativeDate(str) {
  if (!str) return null;
  const now = new Date();
  const m = str.match(/(\d+)\s+(second|minute|hour|day|week|month|year)/i);
  if (m) {
    const n = parseInt(m[1]);
    const unit = m[2].toLowerCase();
    if (unit.startsWith("second")) now.setSeconds(now.getSeconds() - n);
    else if (unit.startsWith("minute")) now.setMinutes(now.getMinutes() - n);
    else if (unit.startsWith("hour")) now.setHours(now.getHours() - n);
    else if (unit.startsWith("day")) now.setDate(now.getDate() - n);
    else if (unit.startsWith("week")) now.setDate(now.getDate() - n * 7);
    else if (unit.startsWith("month")) now.setMonth(now.getMonth() - n);
    else if (unit.startsWith("year")) now.setFullYear(now.getFullYear() - n);
    return now.toISOString();
  }
  return parseDate(str);
}

app.listen(PORT, () => {
  console.log(`Backlink checker running at http://localhost:${PORT}`);
});
