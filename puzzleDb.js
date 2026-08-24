import { DatabaseSync } from "node:sqlite";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = path.join(__dirname, "data", "puzzles.db");
const STEP_COUNT = 8;
const STEP_TITLES = [
  "Pawn Pathfinder",
  "Knight Novice",
  "Bishop Initiate",
  "Rook Contender",
  "Queen Analyst",
  "King Crusher",
  "Grandmaster Eye",
  "Puzzle Legend",
];
const STEP_CLEAR_SOLVES = [10, 15, 20, 25, 30, 40, 50, 75];

let db = null;

function getDb() {
  if (db) return db;
  if (!fs.existsSync(DB_PATH)) return null;
  db = new DatabaseSync(DB_PATH, { readOnly: true });
  return db;
}

export function isPuzzleDbReady() {
  return Boolean(getDb());
}

export function getPuzzleDbPath() {
  return DB_PATH;
}

function parseThemes(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map(String);
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return String(raw).split(/\s+/).filter(Boolean);
  }
}

function rowToPuzzle(row) {
  if (!row) return null;
  const themes = parseThemes(row.themes);
  const moves = String(row.moves || "").trim();
  const solutionMoves = moves.split(/\s+/).filter(Boolean);
  const rating = Number(row.rating);
  return {
    id: row.puzzle_id || String(row.id),
    title: `Puzzle ${row.puzzle_id || row.id}`,
    subtitle: Number.isFinite(rating) ? `Rated ${rating}` : "ONECHESS puzzle",
    tag: themes[0] || "Puzzle",
    rating: Number.isFinite(rating) ? rating : null,
    themes,
    description: `Themes: ${themes.slice(0, 4).join(", ") || "Mixed"}`,
    position: "To move",
    fen: row.fen,
    solution: moves,
    solutionMoves,
    hint:
      row.popularity != null
        ? `Popularity ${row.popularity}, plays ${row.nb_plays || 0}`
        : "Find the best continuation.",
  };
}

function ratingBounds(filter) {
  if (filter === "Under 1400") return { min: 0, max: 1399 };
  if (filter === "1400-1799") return { min: 1400, max: 1799 };
  if (filter === "1800+") return { min: 1800, max: 9999 };
  return { min: 0, max: 9999 };
}

function normalizeTheme(theme) {
  const t = String(theme || "").trim();
  if (!t || t.toLowerCase() === "all themes") return null;
  return t;
}

export function buildStepRanges(total) {
  const safeTotal = Math.max(STEP_COUNT, Number(total) || 0);
  const base = Math.floor(safeTotal / STEP_COUNT);
  const rem = safeTotal % STEP_COUNT;
  let startId = 1;
  return STEP_TITLES.map((title, index) => {
    const poolCount = base + (index < rem ? 1 : 0);
    const endId = startId + poolCount - 1;
    const step = {
      id: index + 1,
      title,
      poolCount,
      startId,
      endId,
      clearSolves: STEP_CLEAR_SOLVES[index],
    };
    startId = endId + 1;
    return step;
  });
}

function resolveStepRange(stepId, total) {
  const steps = buildStepRanges(total);
  return steps.find((item) => item.id === Number(stepId)) || steps[0] || null;
}

export function getPuzzleLibraryStats() {
  const database = getDb();
  if (!database) {
    return { ready: false, total: 0, themes: [], steps: [], path: DB_PATH };
  }
  const totalRow = database.prepare("SELECT value FROM meta WHERE key = 'total'").get();
  const total = Number(totalRow?.value) || Number(database.prepare("SELECT COUNT(*) AS c FROM puzzles").get()?.c) || 0;
  const themes = database
    .prepare("SELECT theme, count FROM theme_stats ORDER BY count DESC")
    .all()
    .map((row) => ({ theme: row.theme, count: row.count }));
  return {
    ready: true,
    total,
    themes,
    steps: buildStepRanges(total),
    path: DB_PATH,
  };
}

export function countPuzzles({ theme = null, ratingFilter = "All ratings" } = {}) {
  const database = getDb();
  if (!database) return 0;
  const bounds = ratingBounds(ratingFilter);
  const themeName = normalizeTheme(theme);

  if (themeName) {
    const row = database
      .prepare(
        `SELECT COUNT(*) AS c FROM puzzle_themes
         WHERE theme = ? AND rating BETWEEN ? AND ?`,
      )
      .get(themeName, bounds.min, bounds.max);
    return Number(row?.c) || 0;
  }

  const row = database
    .prepare("SELECT COUNT(*) AS c FROM puzzles WHERE rating BETWEEN ? AND ?")
    .get(bounds.min, bounds.max);
  return Number(row?.c) || 0;
}

export function getRandomPuzzle({
  theme = null,
  ratingFilter = "All ratings",
  step = null,
} = {}) {
  const database = getDb();
  if (!database) return null;
  const bounds = ratingBounds(ratingFilter);
  const themeName = normalizeTheme(theme);
  const stats = getPuzzleLibraryStats();
  const stepRange = step ? resolveStepRange(step, stats.total) : null;

  if (stepRange && !themeName) {
    const span = Math.max(1, stepRange.endId - stepRange.startId + 1);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const id = stepRange.startId + Math.floor(Math.random() * span);
      const row = database.prepare("SELECT * FROM puzzles WHERE id = ?").get(id);
      if (row) return rowToPuzzle(row);
    }
    const row = database
      .prepare(
        `SELECT * FROM puzzles
         WHERE id BETWEEN ? AND ?
         LIMIT 1 OFFSET ?`,
      )
      .get(stepRange.startId, stepRange.endId, Math.floor(Math.random() * Math.min(span, 2000)));
    return rowToPuzzle(row);
  }

  if (themeName) {
    const total = countPuzzles({ theme: themeName, ratingFilter });
    if (total <= 0) return null;
    const probe = database
      .prepare(
        `SELECT p.* FROM puzzles p
         JOIN puzzle_themes t ON t.puzzle_id = p.puzzle_id
         WHERE t.theme = ? AND t.rating BETWEEN ? AND ?
           AND p.id >= abs(random()) % (SELECT IFNULL(MAX(id),1) FROM puzzles)
         LIMIT 1`,
      )
      .get(themeName, bounds.min, bounds.max);
    if (probe) return rowToPuzzle(probe);
    const offset = Math.floor(Math.random() * Math.min(total, 5000));
    const row = database
      .prepare(
        `SELECT p.* FROM puzzles p
         JOIN puzzle_themes t ON t.puzzle_id = p.puzzle_id
         WHERE t.theme = ? AND t.rating BETWEEN ? AND ?
         LIMIT 1 OFFSET ?`,
      )
      .get(themeName, bounds.min, bounds.max, offset);
    return rowToPuzzle(row);
  }

  const maxRow = database.prepare("SELECT MAX(id) AS m FROM puzzles").get();
  const maxId = Number(maxRow?.m) || 0;
  if (maxId <= 0) return null;

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const id = 1 + Math.floor(Math.random() * maxId);
    const row = database
      .prepare(
        `SELECT * FROM puzzles
         WHERE id = ? AND rating BETWEEN ? AND ?`,
      )
      .get(id, bounds.min, bounds.max);
    if (row) return rowToPuzzle(row);
  }

  const row = database
    .prepare(
      `SELECT * FROM puzzles
       WHERE rating BETWEEN ? AND ?
       LIMIT 1 OFFSET ?`,
    )
    .get(bounds.min, bounds.max, Math.floor(Math.random() * 1000));
  return rowToPuzzle(row);
}

export function getPuzzlesBatch({
  theme = null,
  ratingFilter = "All ratings",
  limit = 100,
  offset = 0,
  step = null,
} = {}) {
  const database = getDb();
  if (!database) return [];
  const bounds = ratingBounds(ratingFilter);
  const themeName = normalizeTheme(theme);
  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
  const safeOffset = Math.max(0, Number(offset) || 0);
  const stats = getPuzzleLibraryStats();
  const stepRange = step ? resolveStepRange(step, stats.total) : null;

  if (stepRange && !themeName) {
    const rows = database
      .prepare(
        `SELECT * FROM puzzles
         WHERE id BETWEEN ? AND ?
         ORDER BY id
         LIMIT ? OFFSET ?`,
      )
      .all(stepRange.startId, stepRange.endId, safeLimit, safeOffset);
    return rows.map(rowToPuzzle).filter(Boolean);
  }

  if (themeName) {
    const rows = database
      .prepare(
        `SELECT p.* FROM puzzles p
         JOIN puzzle_themes t ON t.puzzle_id = p.puzzle_id
         WHERE t.theme = ? AND t.rating BETWEEN ? AND ?
         ORDER BY p.id
         LIMIT ? OFFSET ?`,
      )
      .all(themeName, bounds.min, bounds.max, safeLimit, safeOffset);
    return rows.map(rowToPuzzle).filter(Boolean);
  }

  const rows = database
    .prepare(
      `SELECT * FROM puzzles
       WHERE rating BETWEEN ? AND ?
       ORDER BY id
       LIMIT ? OFFSET ?`,
    )
    .all(bounds.min, bounds.max, safeLimit, safeOffset);
  return rows.map(rowToPuzzle).filter(Boolean);
}

export function getDailyPuzzle() {
  const database = getDb();
  if (!database) return null;
  const totalRow = database.prepare("SELECT value FROM meta WHERE key = 'total'").get();
  const total = Number(totalRow?.value) || 0;
  if (total <= 0) return null;
  const dayKey = new Date().toISOString().slice(0, 10);
  let hash = 0;
  for (let i = 0; i < dayKey.length; i += 1) {
    hash = (hash * 31 + dayKey.charCodeAt(i)) >>> 0;
  }
  const id = (hash % total) + 1;
  const row = database.prepare("SELECT * FROM puzzles WHERE id = ?").get(id);
  return rowToPuzzle(row);
}
