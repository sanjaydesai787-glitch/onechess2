import fs from "fs";

const REFRESH_MS = Number(process.env.LEADERBOARD_REFRESH_MS || 60 * 1000);

const PERF_TYPES = {
  bullet: "bullet",
  blitz: "blitz",
  rapid: "rapid",
  classical: "classical",
};

const AVATAR_TONES = [
  "#4a6741",
  "#5c4033",
  "#6b5344",
  "#7a5c45",
  "#8b6914",
  "#556b2f",
  "#704214",
  "#8b4513",
  "#654321",
  "#795548",
  "#a0522d",
  "#6d4c41",
];

function avatarTone(username) {
  let hash = 0;
  for (let i = 0; i < username.length; i += 1) {
    hash = username.charCodeAt(i) + ((hash << 5) - hash);
  }
  return AVATAR_TONES[Math.abs(hash) % AVATAR_TONES.length];
}

function formatRelativeTime(iso) {
  if (!iso) return "Unknown";
  const delta = Date.now() - new Date(iso).getTime();
  if (delta < 60_000) return "Just now";
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)} min ago`;
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)} hr ago`;
  return new Date(iso).toLocaleString();
}

function loadJson(path, fallback) {
  try {
    if (fs.existsSync(path)) {
      return JSON.parse(fs.readFileSync(path, "utf8") || JSON.stringify(fallback));
    }
  } catch (error) {
    console.error(`Failed to load ${path}`, error);
  }
  return fallback;
}

function normalizeUsername(value) {
  return String(value || "").trim().toLowerCase();
}

function parseWinnerName(resultText) {
  const result = String(resultText || "").toLowerCase();
  const match = result.match(/^([a-z0-9_@.-]+)\s+wins/);
  return match ? match[1] : null;
}

function isValidGame(game) {
  const result = String(game?.result || "").toLowerCase();
  if (!result || result.includes("saved game")) return false;
  if (game?.reason === "manual_save") return false;
  return true;
}

function buildPlayerStats(results) {
  const stats = new Map();

  for (const game of results) {
    if (!isValidGame(game)) continue;

    const sides = [
      { key: "white", name: game.white },
      { key: "black", name: game.black },
    ];

    for (const side of sides) {
      const name = typeof side.name === "string" ? side.name.trim() : "";
      if (!name || name.toLowerCase() === "ai opponent") continue;

      const entry = stats.get(normalizeUsername(name)) || {
        displayName: name,
        wins: 0,
        losses: 0,
        draws: 0,
        games: 0,
        lastChange: 0,
        lastPlayedAt: null,
      };

      entry.games += 1;
      const result = String(game.result || "").toLowerCase();
      const winner = parseWinnerName(result);
      const normalized = normalizeUsername(name);

      if (result.includes("draw")) {
        entry.draws += 1;
        entry.lastChange = 0;
      } else if (winner === normalized) {
        entry.wins += 1;
        entry.lastChange = 12;
      } else if (winner) {
        entry.losses += 1;
        entry.lastChange = -12;
      }

      const finishedAt = game.finishedAt ? new Date(game.finishedAt).getTime() : 0;
      if (finishedAt >= (entry.lastPlayedAt || 0)) {
        entry.lastPlayedAt = finishedAt;
      }

      stats.set(normalized, entry);
    }
  }

  return stats;
}

function buildLocalPlayers(limit, results, ratings) {
  const stats = buildPlayerStats(results);
  const ratingEntries = Object.entries(ratings).map(([username, ratingValue]) => ({
    username,
    rating: Number(ratingValue) || 1200,
  }));

  const players = ratingEntries
    .map(({ username, rating }) => {
      const perf = stats.get(normalizeUsername(username)) || {
        displayName: username,
        wins: 0,
        losses: 0,
        draws: 0,
        games: 0,
        lastChange: 0,
      };
      const decided = perf.wins + perf.losses + perf.draws;

      return {
        id: username,
        name: perf.displayName || username,
        username,
        title: "",
        rating,
        change: perf.lastChange,
        winRate: decided > 0 ? Math.round((perf.wins / decided) * 100) : 0,
        games: perf.games,
        country: "OneChess",
        countryCode: "OC",
        flag: "♟",
        online: false,
        avatarTone: avatarTone(username),
        source: "onechess-local",
      };
    })
    .sort((a, b) => b.rating - a.rating || b.games - a.games || a.username.localeCompare(b.username))
    .slice(0, limit)
    .map((player, index) => ({ ...player, rank: index + 1 }));

  return players;
}

function buildTopCountries(players) {
  const totals = new Map();
  for (const player of players) {
    const code = player.countryCode || "OC";
    const current = totals.get(code) || {
      code,
      name: player.country,
      flag: player.flag,
      players: 0,
    };
    current.players += 1;
    totals.set(code, current);
  }

  return [...totals.values()]
    .sort((a, b) => b.players - a.players)
    .slice(0, 5)
    .map((entry, index) => ({
      rank: index + 1,
      name: entry.name,
      flag: entry.flag,
      players: entry.players,
      source: "onechess-local",
    }));
}

function buildRatingDistribution(players) {
  const buckets = [
    { label: "<800", min: 0, max: 799, value: 0 },
    { label: "800-1200", min: 800, max: 1200, value: 0 },
    { label: "1200-1600", min: 1201, max: 1600, value: 0 },
    { label: "1600-2000", min: 1601, max: 2000, value: 0 },
    { label: "2000+", min: 2001, max: Infinity, value: 0 },
  ];

  for (const player of players) {
    const rating = player.rating || 0;
    const bucket = buckets.find((entry) => rating >= entry.min && rating <= entry.max);
    if (bucket) bucket.value += 1;
  }

  const maxValue = Math.max(...buckets.map((entry) => entry.value), 1);
  return buckets.map((entry) => ({
    label: entry.label,
    value: entry.value,
    pct: Math.max(8, Math.round((entry.value / maxValue) * 100)),
    source: "onechess-local",
  }));
}

function estimateGlobalRank(players, rating) {
  if (!Number.isFinite(rating) || rating <= 0) return null;
  const sorted = [...players].sort((a, b) => b.rating - a.rating);
  for (let i = 0; i < sorted.length; i += 1) {
    if (rating >= sorted[i].rating) return i + 1;
  }
  return sorted.length + 1;
}

function buildLocalSnapshot(limit, ratingsPath, resultsPath) {
  const ratings = loadJson(ratingsPath, {});
  const results = loadJson(resultsPath, []);
  const players = buildLocalPlayers(limit, results, ratings);
  const updatedAt = new Date().toISOString();

  return {
    players,
    topCountries: buildTopCountries(players),
    ratingDistribution: buildRatingDistribution(players),
    updatedAt,
    source: "onechess-local",
    sources: ["onechess-local"],
  };
}

export function createLeaderboardService({ ratingsPath, resultsPath }) {
  const cache = new Map();
  let refreshTimer = null;

  function refreshAll(force = false) {
    for (const perfType of Object.values(PERF_TYPES)) {
      const snapshot = buildLocalSnapshot(100, ratingsPath, resultsPath);
      cache.set(perfType, snapshot);
    }
    if (force) {
      console.log("[leaderboard] refreshed OneChess player records");
    }
    return cache.get(PERF_TYPES.bullet);
  }

  function getSnapshot(limit) {
    const snapshot = buildLocalSnapshot(Math.max(limit, 100), ratingsPath, resultsPath);
    for (const perfType of Object.values(PERF_TYPES)) {
      cache.set(perfType, snapshot);
    }
    return snapshot;
  }

  async function getLeaderboard(options = {}) {
    const perfType = PERF_TYPES[options.timeControl] || PERF_TYPES.bullet;
    const limit = Math.max(1, Math.min(100, Number(options.limit) || 100));
    const tab = options.tab || "global";
    const countryCode = String(options.country || "US").toUpperCase();
    const username = typeof options.username === "string" ? options.username : "";
    const force = options.force === true || options.refresh === true || options.refresh === "1";

    if (force || !cache.has(perfType)) {
      getSnapshot(limit);
    }

    const snapshot = getSnapshot(limit);
    let players = snapshot.players.slice(0, limit);

    if (tab === "country") {
      const filtered = snapshot.players.filter(
        (player) => (player.countryCode || "OC").toUpperCase() === countryCode,
      );
      players = (filtered.length > 0 ? filtered : snapshot.players)
        .slice(0, limit)
        .map((player, index) => ({ ...player, rank: index + 1 }));
    }

    const matched = snapshot.players.find(
      (player) => normalizeUsername(player.username) === normalizeUsername(username),
    );
    const yourRankValue = matched?.rank || estimateGlobalRank(snapshot.players, options.rating);

    return {
      tab,
      timeControl: perfType,
      country: countryCode,
      source: "onechess-local",
      sources: ["onechess-local"],
      updatedAt: snapshot.updatedAt,
      updatedLabel: formatRelativeTime(snapshot.updatedAt),
      nextUpdateAt: new Date(Date.now() + REFRESH_MS).toISOString(),
      players,
      topCountries: snapshot.topCountries,
      ratingDistribution: snapshot.ratingDistribution,
      yourRank: {
        rank: yourRankValue,
        rating: matched?.rating ?? options.rating ?? null,
        winRate: matched?.winRate ?? options.winRate ?? null,
        games: matched?.games ?? options.games ?? null,
      },
      status: "live",
    };
  }

  function startBackgroundRefresh() {
    refreshAll(true);
    if (refreshTimer) clearInterval(refreshTimer);
    refreshTimer = setInterval(() => {
      refreshAll(true);
    }, REFRESH_MS);
    refreshTimer.unref?.();
  }

  function stopBackgroundRefresh() {
    if (refreshTimer) clearInterval(refreshTimer);
    refreshTimer = null;
  }

  return {
    getLeaderboard,
    refreshAll,
    startBackgroundRefresh,
    stopBackgroundRefresh,
  };
}
