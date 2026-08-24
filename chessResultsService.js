const LIST_BASE = "https://chess-results.com/fed.aspx?lan=1&fed=IND";
const SOURCE_HOME = "https://chess-results.com/fed.aspx?fed=IND&lan=1";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const LIST_TTL_MS = 5 * 60 * 1000;
const DETAIL_TTL_MS = 10 * 60 * 1000;
const CACHE_VERSION = 3;

const TIME_CONTROL_MAP = {
  St: "Classical",
  Rp: "Rapid",
  Bz: "Blitz",
  Bl: "Bullet",
};

const STATUS_MAP = {
  p_5: "Not started",
  p_17: "Playing",
  p_18: "Finalized",
};

const ONLINE_NAME_RE =
  /\b(online|lichess|chess\.com|chesscom|virtual|e-chess|internet)\b/i;

const TITLE_RE = /^(GM|IM|FM|WGM|WIM|WFM|CM|WCM|AGM|AIM|AFM|NM)$/i;

let listCache = { at: 0, version: 0, payload: null };
const detailCache = new Map();

function decodeHtml(value = "") {
  return String(value)
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#8211;/g, "–")
    .replace(/&#8212;/g, "—")
    .replace(/&#8377;/g, "₹")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function stripTags(html = "") {
  return decodeHtml(
    String(html)
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
  );
}

async function fetchHtml(url) {
  const response = await fetch(url, {
    redirect: "follow",
    headers: {
      "User-Agent": USER_AGENT,
      Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
    },
  });
  if (!response.ok) {
    throw new Error(`chess_results_http_${response.status}`);
  }
  return response.text();
}

function extractTnr(href = "") {
  const numbered = href.match(/tnr(\d+)\.aspx/i);
  if (numbered) return numbered[1];
  const query = href.match(/[?&]tnr=(\d+)/i);
  return query ? query[1] : null;
}

function parseStatus(rowHtml) {
  for (const [cls, label] of Object.entries(STATUS_MAP)) {
    if (rowHtml.includes(`Class="${cls}"`) || rowHtml.includes(`class="${cls}"`)) {
      return label;
    }
  }
  return null;
}

function parseIndiaList(html) {
  const tournaments = [];
  const seen = new Set();
  const rowRe = /<tr class="CR[^"]*\sIND">([\s\S]*?)<\/tr>/gi;
  let match;
  while ((match = rowRe.exec(html))) {
    const row = match[1];
    const link = row.match(/<a[^>]+href=["']([^"']*tnr[^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
    if (!link) continue;
    const tnr = extractTnr(link[1]);
    const name = stripTags(link[2]);
    if (!tnr || seen.has(tnr) || !name || name.length < 4) continue;
    if (ONLINE_NAME_RE.test(name) || name.toLowerCase().includes("view more")) continue;
    seen.add(tnr);
    const codeMatch = row.match(/<small>\s*(St|Rp|Bz|Bl)\s*<\/small>/i);
    const code = codeMatch ? codeMatch[1] : null;
    const updateMatch = row.match(/<\/small>\s*([^<]+)/i);
    tournaments.push({
      id: tnr,
      name,
      region: "India",
      federation: "IND",
      status: parseStatus(row),
      timeControl: TIME_CONTROL_MAP[code] || "Over-the-board",
      timeControlCode: code,
      lastUpdate: updateMatch ? stripTags(updateMatch[1]) : null,
      chessResultsId: tnr,
      sourceUrl: `https://chess-results.com/tnr${tnr}.aspx?lan=1`,
      source: "chess-results.com",
    });
  }
  return tournaments;
}

function parseNotice(html) {
  const match = html.match(/<h3[^>]*class="CRmsg"[^>]*>([\s\S]*?)<\/h3>/i);
  if (!match) return null;
  const text = decodeHtml(
    match[1]
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t]+/g, " ")
    .replace(/\n{2,}/g, "\n")
    .trim();
  return text || null;
}

function parseInfoFields(html) {
  const fields = {};
  const rowRe =
    /<tr[^>]*>\s*<td[^>]*class="CR"[^>]*>([\s\S]*?)<\/td>\s*<td[^>]*class="CR"[^>]*>([\s\S]*?)<\/td>\s*<\/tr>/gi;
  let match;
  while ((match = rowRe.exec(html))) {
    const label = stripTags(match[1]).replace(/:+$/, "").trim();
    const value = stripTags(match[2]);
    if (!label || !value || label.length > 60 || value.length > 800) continue;
    if (/logout|login|fontsize|home|faq|pictures|database|parameters|lists|excel|download/i.test(label)) continue;
    if (/swiss-manager|pairing program/i.test(label)) continue;
    fields[label] = value;
  }
  return fields;
}

function parseTitle(html, fallback) {
  const h2 = html.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
  if (h2) {
    const title = stripTags(h2[1]);
    if (title && !title.toLowerCase().includes("chess-results") && title.toLowerCase() !== "starting rank") {
      return title;
    }
  }
  const pageTitle = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (pageTitle) {
    const raw = stripTags(pageTitle[1]).replace(/^Chess-Results Server Chess-results\.com\s*-\s*/i, "").trim();
    if (raw) return raw;
  }
  return fallback;
}

function headerKey(label) {
  return stripTags(label).toLowerCase().replace(/\s+/g, "");
}

function parseStartingRank(html) {
  const tableMatch = html.match(/<h2[^>]*>Starting rank<\/h2>[\s\S]*?<table[^>]*class="CR[^"]*"[^>]*>([\s\S]*?)<\/table>/i);
  const table = tableMatch ? tableMatch[1] : html;
  const headerRow = table.match(/<tr[^>]*>([\s\S]*?)<\/tr>/i);
  if (!headerRow) return [];
  const headers = [...headerRow[1].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)].map((cell) => headerKey(cell[1]));
  const fideIdx = headers.findIndex((h) => h === "fideid" || h === "fide-id");
  const idIdx = headers.findIndex((h) => h === "id");
  const nameIdx = headers.findIndex((h) => h === "name");
  const fedIdx = headers.findIndex((h) => h === "fed");
  const ratingIdx = headers.findIndex((h) => h === "rtgi" || h === "rtg" || h === "rtgnat");
  const groupIdx = headers.findIndex((h) => h === "gr");
  const typeIdx = headers.findIndex((h) => h === "typ");
  const clubIdx = headers.findIndex((h) => h === "club/city" || h === "club" || h === "city");
  const sexIdx = headers.findIndex((h) => h === "sex");
  const snoIdx = headers.findIndex((h) => h === "no." || h === "no" || h === "sno");

  const players = [];
  const rowRe = /<tr class="CR[^"]*">([\s\S]*?)<\/tr>/gi;
  let match;
  while ((match = rowRe.exec(table))) {
    const cells = [...match[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((cell) => cell[1]);
    if (cells.length < 3) continue;
    const nameHtml = nameIdx >= 0 ? cells[nameIdx] : cells.find((cell) => /CRdb/i.test(cell)) || "";
    const name = stripTags(nameHtml);
    if (!name || TITLE_RE.test(name)) continue;
    const fideFromLink = match[1].match(/ratings\.fide\.com\/profile\/(\d+)/i);
    const fideId = fideFromLink
      ? fideFromLink[1]
      : (fideIdx >= 0 ? stripTags(cells[fideIdx]).replace(/\D/g, "") : "") || null;
    const nationalId = idIdx >= 0 ? stripTags(cells[idIdx]).replace(/\s+/g, "") : null;
    const rank = snoIdx >= 0 ? Number(stripTags(cells[snoIdx])) : players.length + 1;
    const ratingRaw = ratingIdx >= 0 ? stripTags(cells[ratingIdx]) : "";
    const rating = /^\d{3,4}$/.test(ratingRaw) ? Number(ratingRaw) : null;
    const titleCell = cells.find((cell, index) => TITLE_RE.test(stripTags(cell)) && index !== nameIdx);
    players.push({
      rank: Number.isFinite(rank) ? rank : players.length + 1,
      name,
      title: titleCell ? stripTags(titleCell) : null,
      fideId: fideId || null,
      nationalId: nationalId && /^\d{4,}$/.test(nationalId) ? nationalId : null,
      federation: fedIdx >= 0 ? stripTags(cells[fedIdx]) || "IND" : "IND",
      rating,
      group: groupIdx >= 0 ? stripTags(cells[groupIdx]) || null : null,
      type: typeIdx >= 0 ? stripTags(cells[typeIdx]) || null : null,
      club: clubIdx >= 0 ? stripTags(cells[clubIdx]) || null : null,
      sex: sexIdx >= 0 ? stripTags(cells[sexIdx]) || null : null,
    });
    if (players.length >= 300) break;
  }
  return players;
}

function pickField(fields, fragments) {
  const entry = Object.entries(fields).find(([label]) => {
    const lower = label.toLowerCase();
    return fragments.some((fragment) => lower.includes(fragment));
  });
  return entry ? entry[1] : null;
}

export async function listIndiaOfflineTournaments({ refresh = false } = {}) {
  if (!refresh && listCache.payload && listCache.version === CACHE_VERSION && Date.now() - listCache.at < LIST_TTL_MS) {
    return listCache.payload;
  }
  const urls = [LIST_BASE, ...[1, 2, 3, 4, 5, 7].map((ts) => `${LIST_BASE}&ts=${ts}`)];
  const pages = await Promise.all(urls.map((url) => fetchHtml(url).catch(() => "")));
  const seen = new Set();
  const tournaments = [];
  for (const html of pages) {
    for (const item of parseIndiaList(html)) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      tournaments.push(item);
    }
  }
  const payload = {
    region: "India",
    federation: "IND",
    source: "chess-results.com",
    sourceUrl: SOURCE_HOME,
    fetchedAt: new Date().toISOString(),
    count: tournaments.length,
    tournaments,
  };
  listCache = { at: Date.now(), version: CACHE_VERSION, payload };
  return payload;
}

export async function getIndiaOfflineTournament(tnr, { refresh = false } = {}) {
  const id = String(tnr || "").replace(/\D/g, "");
  if (!id) {
    throw new Error("invalid_tournament_id");
  }
  const cached = detailCache.get(id);
  if (!refresh && cached && cached.version === CACHE_VERSION && Date.now() - cached.at < DETAIL_TTL_MS) {
    return cached.payload;
  }

  const list = await listIndiaOfflineTournaments({ refresh: false });
  const summary = list.tournaments.find((item) => item.id === id) || {
    id,
    name: `Tournament ${id}`,
    region: "India",
    federation: "IND",
    sourceUrl: `https://chess-results.com/tnr${id}.aspx?lan=1`,
  };

  const detailsUrl = `https://chess-results.com/tnr${id}.aspx?lan=1&turdet=YES`;
  const startListUrl = `https://chess-results.com/tnr${id}.aspx?lan=1&art=0&zeilen=999`;
  const [detailsHtml, startHtml] = await Promise.all([
    fetchHtml(detailsUrl),
    fetchHtml(startListUrl).catch(() => ""),
  ]);

  const fields = parseInfoFields(detailsHtml);
  const players = startHtml ? parseStartingRank(startHtml) : [];
  const payload = {
    id,
    name: parseTitle(detailsHtml, summary.name),
    description: parseNotice(detailsHtml),
    region: "India",
    federation: pickField(fields, ["federation"]) || "IND",
    timeControl: pickField(fields, ["time control"]) || summary.timeControl || "Over-the-board",
    location: pickField(fields, ["location"]),
    dates: pickField(fields, ["date"]),
    organizer: pickField(fields, ["organizer"]),
    director: pickField(fields, ["director"]),
    chiefArbiter: pickField(fields, ["chief arbiter"]),
    deputyArbiter: pickField(fields, ["deputy chief arbiter"]),
    rounds: pickField(fields, ["number of rounds"]),
    tournamentType: pickField(fields, ["tournament type"]),
    ratingCalculation: pickField(fields, ["rating calculation", "rating-ø", "rating"]),
    fideEventId: pickField(fields, ["fide-event", "fide event id", "fide-event-id"]),
    status: summary.status || null,
    lastUpdate: summary.lastUpdate || null,
    chessResultsId: id,
    fields,
    players,
    playerCount: players.length,
    source: "chess-results.com",
    sourceUrl: summary.sourceUrl || `https://chess-results.com/tnr${id}.aspx?lan=1`,
    detailsUrl,
    startListUrl: `https://chess-results.com/tnr${id}.aspx?lan=1&art=0`,
    fetchedAt: new Date().toISOString(),
  };

  detailCache.set(id, { at: Date.now(), version: CACHE_VERSION, payload });
  return payload;
}
