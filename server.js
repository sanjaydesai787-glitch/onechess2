import { createServer } from "http";
import { Server } from "socket.io";
import { spawn } from "child_process";
import { Chess } from "chess.js";
import fs from "fs";
import path from "path";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { fileURLToPath } from "url";
import zlib from "zlib";
import { Readable } from "stream";
import { Transform } from "stream";
import { loadEnvFile } from "./loadEnv.js";
import { isBookMove } from "./openingBook.js";
import { correctPuzzleBatch } from "./puzzleEngine.js";
import {
  countPuzzles,
  getDailyPuzzle,
  getPuzzleLibraryStats,
  getPuzzlesBatch,
  getRandomPuzzle,
  isPuzzleDbReady,
} from "./puzzleDb.js";
import { classifyMoveQuality, moveQualityLabel } from "./moveClassification.js";
import { createLeaderboardService } from "./leaderboardService.js";
import {
  PREMIUM_PLANS,
  PREMIUM_BENEFITS,
  activatePremium,
  confirmCheckoutSession,
  createBillingPortalSession,
  createCheckoutSession,
  getBillingMode,
  getPremiumStatus,
  handleStripeWebhook,
  isPremiumActive,
  isStripeCheckoutConfigured,
} from "./billingService.js";
import {
  consumeGameReview,
  getGameReviewQuota,
} from "./reviewQuotaService.js";
import {
  consumePuzzleSolve,
  getPuzzleQuota,
  canPlayCoinStake,
} from "./puzzleQuotaService.js";
import {
  collectCoinsForPlayer,
  chargeGameEntryForRoom,
  chargeRoomCreationForPlayer,
  GAME_ENTRY_COST,
  ROOM_CREATE_COST,
  equipBoardTheme,
  getShopCatalog,
  getCoinPackCatalog,
  purchaseCoinPackForPlayer,
  purchaseCustomCoinPackForPlayer,
  spendCoinsForPlayer,
  spendCoinAmountForPlayer,
  transferCoinsBetweenPlayers,
  serializeCoinWallet,
  resolveOutcomeFromPayload,
  usePuzzleHint,
  payInstantHint,
  consumeGameHintForPlayer,
} from "./coinService.js";
import {
  TICKET_COIN_COST,
  TICKET_DISCOUNT_COINS,
  TICKET_INR_VALUE,
  convertCoinsToTickets,
  getActiveRedemption,
  redeemTicketsForTournament,
} from "./ticketService.js";
import {
  applyReferralOnSignup,
  applyReferralFirstGameRewards,
  getReferralStats,
} from "./referralService.js";
import {
  createTournamentForPlayer,
  joinTournamentForPlayer,
  seedTournamentsIfEmpty,
} from "./tournamentService.js";
import {
  DEFAULT_COIN_STAKE,
  resolveCoinStake,
} from "./coinStake.js";
import {
  createPendingVerification,
  getVerificationMode,
  maskPhone,
  normalizePhone,
  sendOtpSms,
  sendWelcomeMessages,
  validateEmail,
  verifyPendingOtp,
} from "./verificationService.js";
import {
  getIndiaOfflineTournament,
  listIndiaOfflineTournaments,
} from "./chessResultsService.js";
import {
  acceptCoinRequest,
  addProfileFriend,
  createCoinRequest,
  declineCoinRequest,
  listCoinRequests,
  listProfileFriends,
  removeProfileFriend,
  sendCoinsToProfileFriend,
} from "./friendService.js";

loadEnvFile();

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const STOCKFISH_BIN_NAME = process.platform === "win32" ? "stockfish.exe" : "stockfish";
const BUNDLED_STOCKFISH_PATH = path.join(process.cwd(), "bin", STOCKFISH_BIN_NAME);

function getStockfishPath() {
  const configured = process.env.STOCKFISH_PATH;
  if (configured && fs.existsSync(configured)) {
    return configured;
  }
  if (fs.existsSync(BUNDLED_STOCKFISH_PATH)) {
    return BUNDLED_STOCKFISH_PATH;
  }
  return null;
}

function waitForEngineOutput(getStdout, needle, timeout = 5000) {
  return new Promise((resolve) => {
    const start = Date.now();
    const iv = setInterval(() => {
      try {
        const stdout = typeof getStdout === "function" ? getStdout() : String(getStdout || "");
        if (stdout.indexOf(needle) !== -1) {
          clearInterval(iv);
          resolve(true);
          return;
        }
      } catch (e) {
        // ignore and keep waiting
      }
      if (Date.now() - start > timeout) {
        clearInterval(iv);
        resolve(false);
      }
    }, 20);
  });
}

async function queryStockfishVersion(enginePath) {
  return new Promise((resolve) => {
    const engine = spawn(enginePath, [], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    const finish = (value) => {
      clearTimeout(timer);
      try {
        engine.kill();
      } catch (e) {}
      resolve(value);
    };
    engine.stdout.on("data", (chunk) => {
      stdout += String(chunk);
      const match = stdout.match(/id name (.+)/);
      if (match) {
        finish(match[1].trim());
      }
    });
    engine.stdin.write("uci\n");
    const timer = setTimeout(() => finish(null), 4000);
  });
}

async function getStockfishMove(enginePath, { fen, moves, movetime }) {
  const engine = spawn(enginePath, [], { stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  engine.stdout.on("data", (chunk) => {
    stdout += String(chunk);
  });
  engine.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });

  engine.stdin.write("uci\n");
  engine.stdin.write("setoption name Use NNUE value true\n");
  engine.stdin.write("setoption name Threads value 2\n");
  engine.stdin.write("setoption name Hash value 64\n");
  engine.stdin.write("isready\n");

  const ready = await waitForEngineOutput(() => stdout, "readyok", 5000);
  if (!ready) {
    try {
      engine.kill();
    } catch (e) {}
    throw new Error("engine_not_ready");
  }

  if (moves && moves.length) {
    engine.stdin.write(`ucinewgame\nposition startpos moves ${moves}\n`);
  } else if (fen && fen.length) {
    engine.stdin.write(`ucinewgame\nposition fen ${fen}\n`);
  } else {
    engine.stdin.write("ucinewgame\nposition startpos\n");
  }

  engine.stdin.write(`go movetime ${movetime}\n`);

  const got = await waitForEngineOutput(() => stdout, "bestmove", movetime + 5000);
  const out = stdout || "";
  const bmMatch = out.match(/bestmove\s+(\S+)/);
  const bestmove = got && bmMatch ? bmMatch[1] : null;
  try {
    engine.kill();
  } catch (e) {}

  if (!bestmove || bestmove === "(none)") {
    throw new Error(out || stderr || "no_bestmove");
  }

  return bestmove;
}

function parseEngineScore(stdout) {
  const lines = String(stdout || "").split("\n");
  let cp = null;
  let mate = null;
  let pv = null;
  for (const line of lines) {
    if (!line.startsWith("info ")) continue;
    const cpMatch = line.match(/\bscore cp (-?\d+)/);
    const mateMatch = line.match(/\bscore mate (-?\d+)/);
    const pvMatch = line.match(/\bpv (.+)/);
    if (cpMatch) {
      cp = Number.parseInt(cpMatch[1], 10);
      mate = null;
    } else if (mateMatch) {
      mate = Number.parseInt(mateMatch[1], 10);
      cp = null;
    }
    if (pvMatch) {
      pv = pvMatch[1].trim().split(/\s+/);
    }
  }
  const bestmoveMatch = stdout.match(/bestmove\s+(\S+)/);
  const bestmove = bestmoveMatch?.[1];
  return {
    cp,
    mate,
    pv,
    bestmove: bestmove && bestmove !== "(none)" ? bestmove : pv?.[0] || null,
  };
}

function parseMultiPvScore(stdout) {
  const lines = String(stdout || "").split("\n");
  const pvMap = new Map();

  for (const line of lines) {
    if (!line.startsWith("info ")) continue;
    if (!/\bscore (cp|mate) /.test(line) || !/\bpv /.test(line)) continue;

    const depthMatch = line.match(/\bdepth (\d+)/);
    const depth = depthMatch ? Number.parseInt(depthMatch[1], 10) : 0;
    const mpvMatch = line.match(/\bmultipv (\d+)/);
    const index = mpvMatch ? Number.parseInt(mpvMatch[1], 10) : 1;

    const cpMatch = line.match(/\bscore cp (-?\d+)/);
    const mateMatch = line.match(/\bscore mate (-?\d+)/);
    const pvMatch = line.match(/\bpv (.+)/);
    let cp = null;
    let mate = null;
    let pv = null;
    if (cpMatch) cp = Number.parseInt(cpMatch[1], 10);
    else if (mateMatch) mate = Number.parseInt(mateMatch[1], 10);
    if (pvMatch) pv = pvMatch[1].trim().split(/\s+/);

    const existing = pvMap.get(index);
    if (!existing || depth >= existing.depth) {
      pvMap.set(index, { depth, cp, mate, pv, multipv: index });
    }
  }

  const bestmoveMatch = stdout.match(/bestmove\s+(\S+)/);
  const bestmove = bestmoveMatch?.[1] && bestmoveMatch[1] !== "(none)" ? bestmoveMatch[1] : null;

  const parsed = [...pvMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, data]) => ({ ...data, bestmove: data.pv?.[0] || bestmove }));

  if (parsed.length) return parsed;

  const single = parseEngineScore(stdout);
  if (!single.pv && !single.bestmove) return [];
  return [{ ...single, multipv: 1, depth: 0, bestmove: single.bestmove || single.pv?.[0] || null }];
}

function scoreToWhiteCp({ cp, mate }, sideToMove) {
  if (mate != null) {
    const signedMate = sideToMove === "w" ? mate : -mate;
    return signedMate > 0 ? 10000 - Math.min(Math.abs(signedMate), 90) * 10 : -10000 + Math.min(Math.abs(signedMate), 90) * 10;
  }
  if (cp == null) return 0;
  return sideToMove === "w" ? cp : -cp;
}

function categoryLabel(category) {
  return moveQualityLabel(category);
}

function buildReviewExplanation({
  player,
  actualMove,
  bestMove,
  bestReply,
  engineLine,
  category,
  isBestMove,
  actualScore,
}) {
  const opponent = player === "White" ? "Black" : "White";
  const evalLabel = `${actualScore >= 0 ? "+" : ""}${Number(actualScore).toFixed(1)}`;

  if (category === "book") {
    let text = `${player} played ${actualMove} — book move (opening theory, eval ${evalLabel}).`;
    if (bestReply) text += ` ${opponent}'s best reply: ${bestReply}.`;
    if (engineLine) text += ` Line: ${engineLine}.`;
    return text;
  }

  if (isBestMove || category === "best" || category === "excellent") {
    let text = `${player} played ${actualMove} — engine best (eval ${evalLabel}).`;
    if (bestReply) text += ` ${opponent}'s best reply: ${bestReply}.`;
    if (engineLine) text += ` Best line: ${engineLine}.`;
    return text;
  }

  let text = `${player} played ${actualMove} (${categoryLabel(category)}, eval ${evalLabel}). Engine best was ${bestMove || "—"}.`;
  if (bestReply) text += ` ${opponent}'s best reply now: ${bestReply}.`;
  if (engineLine) text += ` Best continuation: ${engineLine}.`;
  return text;
}

function uciToSan(uciPrefix, uciMove, startFen = null) {
  if (!uciMove) return "";
  const game = startFen ? new Chess(startFen) : new Chess();
  for (const uci of uciPrefix) {
    if (!applyUciMove(game, uci)) break;
  }
  const played = applyUciMove(game, uciMove);
  return played?.san || uciMove;
}

function applyUciMove(game, uciMove) {
  if (!uciMove) return null;
  const from = uciMove.slice(0, 2);
  const to = uciMove.slice(2, 4);
  const promotion = uciMove.length > 4 ? uciMove[4] : undefined;
  try {
    return game.move({ from, to, promotion });
  } catch {
    return null;
  }
}

function sanMovesToUci(sanMoves) {
  const game = new Chess();
  const uciMoves = [];
  for (const san of sanMoves) {
    const played = game.move(san, { strict: false });
    if (!played) break;
    uciMoves.push(`${played.from}${played.to}${played.promotion || ""}`);
  }
  return uciMoves;
}

function pvUciToSanLine(uciPrefix, pvUci, startFen = null) {
  if (!Array.isArray(pvUci) || !pvUci.length) return "";
  const game = startFen ? new Chess(startFen) : new Chess();
  for (const uci of uciPrefix) {
    if (!applyUciMove(game, uci)) break;
  }
  const parts = [];
  for (let i = 0; i < Math.min(pvUci.length, 12); i += 1) {
    const moveNum = game.moveNumber();
    const turn = game.turn();
    const played = applyUciMove(game, pvUci[i]);
    if (!played) break;
    if (turn === "w") {
      parts.push(`${moveNum}. ${played.san}`);
    } else {
      parts.push(played.san);
    }
  }
  return parts.join(" ");
}

function withTimeout(promise, ms, label = "operation") {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error(`${label}_timeout`)), ms);
    }),
  ]);
}

async function analyzePosition(enginePath, sanMoves, movetime = 280, multiPv = 1, startFen = null) {
  const game = startFen ? new Chess(startFen) : new Chess();
  for (const san of sanMoves) {
    game.move(san, { strict: false });
  }
  const sideToMove = game.turn();

  const uciPrefix = [];
  const replay = startFen ? new Chess(startFen) : new Chess();
  for (const san of sanMoves) {
    const played = replay.move(san, { strict: false });
    if (!played) break;
    uciPrefix.push(`${played.from}${played.to}${played.promotion || ""}`);
  }

  const rawLines = multiPv > 1
    ? await positionEngine.analyzeMultiPv(enginePath, uciPrefix, movetime, multiPv, startFen)
    : [await positionEngine.analyze(enginePath, uciPrefix, movetime, startFen)];

  if (!Array.isArray(rawLines) || !rawLines.length) {
    throw new Error("engine_no_lines");
  }

  const formatted = rawLines.map((line, index) => {
    const evalWhite = scoreToWhiteCp(line, sideToMove);
    const mateIn = line.mate != null
      ? (sideToMove === "w" ? line.mate : -line.mate)
      : null;
    const bestUci = line.pv?.[0] || line.bestmove;
    const bestMove = uciToSan(uciPrefix, bestUci, startFen);
    const pvLine = pvUciToSanLine(uciPrefix, line.pv, startFen) || bestMove;
    return {
      multipv: line.multipv || index + 1,
      eval: Number((evalWhite / 100).toFixed(2)),
      mateIn,
      bestMove,
      pvLine,
      pv: line.pv || [],
    };
  });

  return {
    lines: formatted,
    eval: formatted[0]?.eval ?? 0,
    bestMove: formatted[0]?.bestMove ?? "",
    pvLine: formatted[0]?.pvLine ?? "",
  };
}

class StockfishSession {
  constructor(enginePath) {
    this.enginePath = enginePath;
    this.engine = null;
    this.stdout = "";
    this.multiPv = 1;
  }

  async start() {
    this.engine = spawn(this.enginePath, [], { stdio: ["pipe", "pipe", "pipe"] });
    this.engine.stdout.on("data", (chunk) => {
      this.stdout += String(chunk);
    });
    this.engine.stdin.write("uci\n");
    await waitForEngineOutput(() => this.stdout, "uciok", 5000);
    this.engine.stdin.write("setoption name Use NNUE value true\n");
    this.engine.stdin.write("setoption name Threads value 2\n");
    this.engine.stdin.write("setoption name Hash value 128\n");
    this.engine.stdin.write("isready\n");
    const ready = await waitForEngineOutput(() => this.stdout, "readyok", 5000);
    if (!ready) {
      throw new Error("engine_not_ready");
    }
    this.multiPv = 1;
  }

  async setMultiPv(count) {
    const next = Math.max(1, Math.min(5, count));
    if (this.multiPv === next) return;
    this.stdout = "";
    this.engine.stdin.write(`setoption name MultiPV value ${next}\n`);
    this.engine.stdin.write("isready\n");
    const ready = await waitForEngineOutput(() => this.stdout, "readyok", 5000);
    if (!ready) throw new Error("engine_not_ready");
    this.multiPv = next;
  }

  writePosition(uciMoves, startFen = null) {
    const prefix = uciMoves.length ? uciMoves.join(" ") : "";
    if (startFen) {
      if (prefix) {
        this.engine.stdin.write(`position fen ${startFen} moves ${prefix}\n`);
      } else {
        this.engine.stdin.write(`position fen ${startFen}\n`);
      }
      return;
    }
    if (prefix) {
      this.engine.stdin.write(`position startpos moves ${prefix}\n`);
    } else {
      this.engine.stdin.write("position startpos\n");
    }
  }

  async analyze(uciMoves, movetime, startFen = null) {
    if (this.multiPv !== 1) {
      await this.setMultiPv(1);
    }
    this.stdout = "";
    this.writePosition(uciMoves, startFen);
    this.engine.stdin.write(`go movetime ${movetime}\n`);
    await waitForEngineOutput(() => this.stdout, "bestmove", movetime + 5000);
    return parseEngineScore(this.stdout);
  }

  async analyzeMultiPv(uciMoves, movetime, multiPv = 3, startFen = null) {
    await this.setMultiPv(multiPv);
    this.stdout = "";
    this.writePosition(uciMoves, startFen);
    this.engine.stdin.write(`go movetime ${movetime}\n`);
    await waitForEngineOutput(() => this.stdout, "bestmove", movetime + 5000);
    return parseMultiPvScore(this.stdout);
  }

  stop() {
    try {
      this.engine?.kill();
    } catch (e) {}
    this.engine = null;
    this.multiPv = 1;
  }
}

class PositionEnginePool {
  constructor() {
    this.session = null;
    this.enginePath = null;
    this.chain = Promise.resolve();
  }

  enqueue(task) {
    const run = this.chain.then(task);
    this.chain = run.catch(() => {});
    return run;
  }

  async ensureSession(enginePath) {
    if (this.session && this.enginePath === enginePath) return this.session;
    if (this.session) {
      this.session.stop();
      this.session = null;
    }
    this.enginePath = enginePath;
    this.session = new StockfishSession(enginePath);
    await this.session.start();
    return this.session;
  }

  analyze(enginePath, uciPrefix, movetime, startFen = null) {
    return this.enqueue(async () => {
      const session = await this.ensureSession(enginePath);
      return session.analyze(uciPrefix, movetime, startFen);
    });
  }

  analyzeMultiPv(enginePath, uciPrefix, movetime, multiPv, startFen = null) {
    return this.enqueue(async () => {
      const session = await this.ensureSession(enginePath);
      return session.analyzeMultiPv(uciPrefix, movetime, multiPv, startFen);
    });
  }
}

const positionEngine = new PositionEnginePool();

async function analyzeGameReview(enginePath, sanMoves, movetime = 100) {
  const session = new StockfishSession(enginePath);
  await session.start();

  const uciMoves = [];
  const steps = [];
  const game = new Chess();
  const beforeTime = Math.max(60, movetime);
  const afterTime = Math.max(35, Math.floor(movetime * 0.45));

  try {
    for (let i = 0; i < sanMoves.length; i += 1) {
      const sideToMove = game.turn();
      const isWhite = sideToMove === "w";
      const prefix = [...uciMoves];

      const before = await session.analyze(prefix, beforeTime);
      const bestUci = before.bestmove;

      const beforeFen = game.fen();
      const played = game.move(sanMoves[i], { strict: false });
      if (!played) {
        continue;
      }

      const playedUci = `${played.from}${played.to}${played.promotion || ""}`;
      uciMoves.push(playedUci);
      const isBestMove = !!bestUci && playedUci === bestUci;

      const afterActual = await session.analyze(uciMoves, afterTime);
      const evalAfterActualWhite = scoreToWhiteCp(afterActual, game.turn());

      let evalAfterBestWhite = evalAfterActualWhite;
      if (bestUci && !isBestMove) {
        const afterBest = await session.analyze([...prefix, bestUci], afterTime);
        const stmAfterBest = isWhite ? "b" : "w";
        evalAfterBestWhite = scoreToWhiteCp(afterBest, stmAfterBest);
      }

      const cpLoss = isWhite
        ? Math.max(0, evalAfterBestWhite - evalAfterActualWhite)
        : Math.max(0, evalAfterActualWhite - evalAfterBestWhite);

      const movesSoFar = sanMoves.slice(0, i + 1);
      const category = isBookMove(movesSoFar)
        ? "book"
        : classifyMoveQuality({
          cpLoss,
          beforeFen,
          afterFen: game.fen(),
          move: played,
          isWhite,
        });
      const bestMove = uciToSan(prefix, bestUci);
      const bestReply = uciToSan(uciMoves, afterActual.bestmove);
      const engineLine = pvUciToSanLine(prefix, before.pv);
      const actualScore = Number((evalAfterActualWhite / 100).toFixed(2));
      const annotation = categoryLabel(category);
      const explanation = buildReviewExplanation({
        player: isWhite ? "White" : "Black",
        actualMove: sanMoves[i],
        bestMove,
        bestReply,
        engineLine,
        category,
        isBestMove,
        actualScore,
      });

      steps.push({
        moveNumber: i + 1,
        player: isWhite ? "White" : "Black",
        actualMove: sanMoves[i],
        actualScore,
        bestMove,
        bestScore: Number((evalAfterBestWhite / 100).toFixed(2)),
        scoreDelta: Number((cpLoss / 100).toFixed(2)),
        cpLoss,
        category,
        annotation,
        bestReply,
        engineLine,
        explanation,
      });
    }
  } finally {
    session.stop();
  }

  return steps;
}

async function buildEngineOptimalLine(enginePath, options = {}) {
  const startFen = typeof options.startFen === "string" && options.startFen.trim() ? options.startFen.trim() : null;
  const maxPlies = Math.max(2, Math.min(120, Number(options.maxPlies) || 40));
  const movetime = Math.max(40, Math.min(200, Number(options.movetime) || 90));

  const session = new StockfishSession(enginePath);
  await session.start();
  const uciMoves = [];
  const sanMoves = [];
  const game = startFen ? new Chess(startFen) : new Chess();

  try {
    while (sanMoves.length < maxPlies && !game.isGameOver()) {
      const before = await session.analyze(uciMoves, movetime, startFen);
      const bestUci = before.bestmove;
      if (!bestUci || bestUci === "(none)") break;

      const san = uciToSan(uciMoves, bestUci, startFen);
      if (!san) break;

      const played = game.move(san, { strict: false });
      if (!played) break;

      uciMoves.push(`${played.from}${played.to}${played.promotion || ""}`);
      sanMoves.push(san);
    }
  } finally {
    session.stop();
  }

  return sanMoves;
}

const httpServer = createServer();
const io = new Server(httpServer, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"],
    credentials: false,
    allowEIO3: true,
  },
  transports: ["websocket", "polling"],
});

function parseCsvLine(line) {
  const out = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (ch === "," && !inQuotes) {
      out.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  out.push(current);
  return out;
}

function lichessRowToPuzzle(row, index) {
  const [id, fen, moves, rating, _rd, popularity, plays, themes] = row;
  if (!fen) return null;
  const ratingValue = Number(rating);
  const popularityValue = Number(popularity);
  const playsValue = Number(plays);
  const themesText = (themes || "").split(" ").filter(Boolean);
  return {
    id: id || `lichess-${index + 1}`,
    title: `Lichess Puzzle ${id || index + 1}`,
    subtitle: Number.isFinite(ratingValue) ? `Rated ${ratingValue}` : "Lichess database puzzle",
    tag: themesText[0] || "Lichess",
    rating: Number.isFinite(ratingValue) ? ratingValue : null,
    themes: themesText,
    description: `Themes: ${themesText.slice(0, 4).join(", ") || "Mixed"}`,
    position: "White to move",
    fen,
    solution: moves || "",
    solutionMoves: (moves || "").split(" ").filter(Boolean),
    hint: Number.isFinite(popularityValue) && Number.isFinite(playsValue)
      ? `Popularity ${popularityValue}, plays ${playsValue}`
      : "Imported from Lichess puzzle database",
  };
}

function createSkippableFrameStripper() {
  let headerBuffer = Buffer.alloc(0);
  let passedHeader = false;
  return new Transform({
    transform(chunk, _encoding, callback) {
      if (passedHeader) {
        callback(null, chunk);
        return;
      }

      headerBuffer = Buffer.concat([headerBuffer, chunk]);
      while (headerBuffer.length >= 8) {
        const magic = headerBuffer.readUInt32LE(0);
        const isSkippable = magic >= 0x184d2a50 && magic <= 0x184d2a5f;
        if (!isSkippable) {
          passedHeader = true;
          callback(null, headerBuffer);
          headerBuffer = Buffer.alloc(0);
          return;
        }
        const frameLength = headerBuffer.readUInt32LE(4);
        const totalLength = 8 + frameLength;
        if (headerBuffer.length < totalLength) {
          callback();
          return;
        }
        headerBuffer = headerBuffer.slice(totalLength);
      }
      callback();
    },
    flush(callback) {
      if (!passedHeader && headerBuffer.length > 0) {
        this.push(headerBuffer);
      }
      callback();
    },
  });
}

async function importLichessPuzzles(url, limit = 200) {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) {
    throw new Error(`failed_to_download: ${response.status}`);
  }
  if (!response.body) {
    throw new Error("empty_response_body");
  }

  const source = Readable.fromWeb(response.body);
  const skipFrames = createSkippableFrameStripper();
  const decompressor = zlib.createZstdDecompress();
  const stream = source.pipe(skipFrames).pipe(decompressor);

  return await new Promise((resolve, reject) => {
    const puzzles = [];
    let lineIndex = 0;
    let pending = "";
    let finished = false;

    function finish() {
      if (finished) return;
      finished = true;
      source.destroy();
      skipFrames.destroy();
      decompressor.destroy();
      resolve(puzzles);
    }

    function processLine(line) {
      if (!line) {
        lineIndex += 1;
        return;
      }
      if (lineIndex === 0 && line.toLowerCase().startsWith("puzzleid,")) {
        lineIndex += 1;
        return;
      }
      const cols = parseCsvLine(line);
      const puzzle = lichessRowToPuzzle(cols, lineIndex);
      if (puzzle) {
        puzzles.push(puzzle);
      }
      lineIndex += 1;
    }

    stream.on("data", (chunk) => {
      if (finished) return;
      pending += chunk.toString("utf8");
      let newLineIndex = pending.indexOf("\n");
      while (newLineIndex !== -1) {
        const rawLine = pending.slice(0, newLineIndex).replace(/\r$/, "");
        pending = pending.slice(newLineIndex + 1);
        processLine(rawLine);
        if (puzzles.length >= limit) {
          finish();
          return;
        }
        newLineIndex = pending.indexOf("\n");
      }
    });

    stream.on("end", () => {
      if (finished) return;
      if (pending.length > 0) {
        processLine(pending.replace(/\r$/, ""));
      }
      finish();
    });

    stream.on("error", (err) => {
      if (finished) return;
      reject(err);
    });
  });
}

// Simple proxy endpoint to fetch external resources server-side (avoids CORS)
httpServer.on("request", async (req, res) => {
  try {
    if (res.writableEnded || res.headersSent) return;
    const url = new URL(req.url || "", `http://${req.headers.host || "localhost"}`);
    // Allow preflight
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (url.pathname === "/api/proxy") {
      const target = url.searchParams.get("url");
      if (!target) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "missing url parameter" }));
        return;
      }
      if (!/^https?:\/\//i.test(target)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid url" }));
        return;
      }
      try {
        const fetched = await fetch(target, { redirect: "follow" });
        const contentType = fetched.headers.get("content-type") || "text/plain";
        const body = await fetched.text();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ url: target, contentType, body }));
        return;
      } catch (e) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "fetch_failed", details: String(e) }));
        return;
      }
    }

    if (url.pathname === "/api/puzzles/stats" && req.method === "GET") {
      const stats = getPuzzleLibraryStats();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(stats));
      return;
    }

    if (url.pathname === "/api/puzzles/quota" && req.method === "GET") {
      const player = requireAuthenticatedPlayer(req, res);
      if (!player) return;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(getPuzzleQuota(player)));
      return;
    }

    if (url.pathname === "/api/puzzles/solve" && req.method === "POST") {
      const player = requireAuthenticatedPlayer(req, res);
      if (!player) return;
      const result = consumePuzzleSolve(player);
      if (!result.ok) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          error: result.error || "puzzle_limit",
          message: result.quota?.message || "Puzzle limit reached.",
          quota: result.quota,
        }));
        return;
      }
      savePlayerRecord(result.player);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, quota: result.quota }));
      return;
    }

    if (url.pathname === "/api/puzzles/batch" && req.method === "GET") {
      if (!isPuzzleDbReady()) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          error: "puzzle_db_missing",
          hint: "Run: python scripts/import_puzzles_parquet.py",
        }));
        return;
      }
      const theme = url.searchParams.get("theme") || null;
      const ratingFilter = url.searchParams.get("rating") || "All ratings";
      const stepParam = Number(url.searchParams.get("step") || "0");
      const step = Number.isFinite(stepParam) && stepParam >= 1 && stepParam <= 8 ? stepParam : null;
      const limit = Number(url.searchParams.get("limit") || "120");
      const offset = Number(url.searchParams.get("offset") || "0");
      const stats = getPuzzleLibraryStats();
      const stepInfo = step ? stats.steps?.find((item) => item.id === step) : null;
      const total = stepInfo
        ? stepInfo.poolCount
        : countPuzzles({ theme, ratingFilter });
      const puzzles = getPuzzlesBatch({ theme, ratingFilter, limit, offset, step });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        total,
        count: puzzles.length,
        offset,
        step: stepInfo || null,
        steps: stats.steps || [],
        puzzles,
      }));
      return;
    }

    if (url.pathname === "/api/puzzles/random" && req.method === "GET") {
      if (!isPuzzleDbReady()) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          error: "puzzle_db_missing",
          hint: "Run: python scripts/import_puzzles_parquet.py",
        }));
        return;
      }
      const theme = url.searchParams.get("theme") || null;
      const ratingFilter = url.searchParams.get("rating") || "All ratings";
      const stepParam = Number(url.searchParams.get("step") || "0");
      const step = Number.isFinite(stepParam) && stepParam >= 1 && stepParam <= 8 ? stepParam : null;
      const stats = getPuzzleLibraryStats();
      const stepInfo = step ? stats.steps?.find((item) => item.id === step) : null;
      const puzzle = getRandomPuzzle({ theme, ratingFilter, step });
      if (!puzzle) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "no_puzzles_match" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        puzzle,
        total: stepInfo ? stepInfo.poolCount : countPuzzles({ theme, ratingFilter }),
        step: stepInfo || null,
      }));
      return;
    }

    if (url.pathname === "/api/puzzles/daily" && req.method === "GET") {
      if (!isPuzzleDbReady()) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "puzzle_db_missing" }));
        return;
      }
      const puzzle = getDailyPuzzle();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ puzzle }));
      return;
    }

    if (url.pathname === "/api/lichess-puzzles") {
      const sourceUrl = url.searchParams.get("url") || "https://database.lichess.org/lichess_db_puzzle.csv.zst";
      const limitParam = Number(url.searchParams.get("limit") || "200");
      const limit = Number.isFinite(limitParam) ? Math.max(1, Math.min(2000, Math.floor(limitParam))) : 200;
      if (limit > 50 && !requirePremiumPlayer(req, res)) {
        return;
      }
      if (!/^https?:\/\//i.test(sourceUrl)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid url" }));
        return;
      }
      try {
        const puzzles = await importLichessPuzzles(sourceUrl, limit);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ source: sourceUrl, count: puzzles.length, puzzles }));
      } catch (e) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "lichess_import_failed", details: String(e?.message || e) }));
      }
      return;
    }

    if (url.pathname === "/api/puzzles/engine-correct" && req.method === "POST") {
      const enginePath = getStockfishPath();
      if (!enginePath) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          error: "stockfish_not_installed",
          hint: "Run npm run setup-stockfish:windows or npm run setup-stockfish:unix",
        }));
        return;
      }

      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", async () => {
        try {
          const payload = JSON.parse(body || "{}");
          const puzzles = Array.isArray(payload.puzzles) ? payload.puzzles : [];
          const movetime = Number.isFinite(Number(payload.movetime))
            ? Math.max(40, Math.min(160, Number(payload.movetime)))
            : 90;
          const maxBatch = Math.max(1, Math.min(25, puzzles.length));
          const batch = puzzles.slice(0, maxBatch);
          const timeoutMs = maxBatch * 12 * (movetime + 200) + 15000;
          const result = await withTimeout(
            correctPuzzleBatch(enginePath, batch, buildEngineOptimalLine, { movetime }),
            timeoutMs,
            "puzzle_engine_correct",
          );
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ...result, engine: "stockfish" }));
        } catch (e) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "puzzle_engine_correct_failed", details: String(e?.message || e) }));
        }
      });
      return;
    }

    // Tournament API endpoints
    if (url.pathname === "/api/tournaments" && req.method === "GET") {
      try {
        const tournaments = seedTournamentsIfEmpty(loadTournaments());
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ tournaments }));
        return;
      } catch (e) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "load_tournaments_failed", details: String(e) }));
        return;
      }
    }

    if (url.pathname === "/api/tournaments/join" && req.method === "POST") {
      const player = requireAuthenticatedPlayer(req, res);
      if (!player) return;
      parseJsonBody(req, (err, parsed) => {
        if (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_json" }));
          return;
        }
        const tournamentId = String(parsed?.tournamentId || "").trim();
        if (!tournamentId) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "tournament_id_required", message: "Tournament id is required." }));
          return;
        }
        const tournaments = seedTournamentsIfEmpty(loadTournaments());
        const result = joinTournamentForPlayer(player, tournamentId, tournaments);
        if (!result.ok) {
          res.writeHead(result.error === "premium_required" ? 403 : 400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            error: result.error,
            message: result.message,
            feature: result.feature,
            coinCost: result.coinCost,
            have: result.have,
          }));
          return;
        }
        saveTournaments(result.tournaments);
        savePlayerRecord(result.player);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          tournament: result.tournament,
          tournaments: result.tournaments,
          coinsSpent: result.coinsSpent,
          wallet: serializeCoinWallet(result.player),
        }));
      });
      return;
    }

    if (url.pathname === "/api/tournaments/create" && req.method === "POST") {
      const player = requireAuthenticatedPlayer(req, res);
      if (!player) return;
      parseJsonBody(req, (err, parsed) => {
        if (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_json" }));
          return;
        }
        const tournaments = seedTournamentsIfEmpty(loadTournaments());
        const result = createTournamentForPlayer(player, parsed, tournaments);
        if (!result.ok) {
          res.writeHead(result.error === "premium_required" ? 403 : 400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            error: result.error,
            message: result.message,
            feature: result.feature,
          }));
          return;
        }
        saveTournaments(result.tournaments);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          tournament: result.tournament,
          tournaments: result.tournaments,
        }));
      });
      return;
    }

    if (url.pathname === "/api/offline-tournaments" && req.method === "GET") {
      try {
        const payload = await listIndiaOfflineTournaments({
          refresh: url.searchParams.get("refresh") === "1",
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      } catch (e) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          error: "chess_results_list_failed",
          details: String(e?.message || e),
        }));
      }
      return;
    }

    const offlineDetail = url.pathname.match(/^\/api\/offline-tournaments\/(\d+)$/);
    if (offlineDetail && req.method === "GET") {
      try {
        const payload = await getIndiaOfflineTournament(offlineDetail[1], {
          refresh: url.searchParams.get("refresh") === "1",
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      } catch (e) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          error: "chess_results_detail_failed",
          details: String(e?.message || e),
        }));
      }
      return;
    }

    if (url.pathname === "/api/tournaments" && req.method === "POST") {
      if (!requireOrganizer(req, res)) return;
      let body = "";
      req.on("data", (chunk) => {
        body += chunk.toString();
      });
      req.on("end", () => {
        try {
          const { tournaments } = JSON.parse(body);
          if (!Array.isArray(tournaments)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "tournaments must be an array" }));
            return;
          }
          saveTournaments(tournaments);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: true, count: tournaments.length }));
        } catch (e) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "save_tournaments_failed", details: String(e) }));
        }
      });
      return;
    }

    if (url.pathname === "/api/leaderboard" && req.method === "GET") {
      if (!leaderboardService) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "leaderboard_not_ready" }));
        return;
      }
      try {
        const payload = await leaderboardService.getLeaderboard({
          timeControl: (url.searchParams.get("timeControl") || "bullet").toLowerCase(),
          limit: url.searchParams.get("limit") || "100",
          tab: (url.searchParams.get("tab") || "global").toLowerCase(),
          country: url.searchParams.get("country") || "US",
          username: url.searchParams.get("username") || "",
          rating: Number(url.searchParams.get("rating") || "0") || null,
          winRate: Number(url.searchParams.get("winRate") || "0") || null,
          games: Number(url.searchParams.get("games") || "0") || null,
          refresh: url.searchParams.get("refresh") === "1",
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
        return;
      } catch (error) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "leaderboard_fetch_failed", details: String(error) }));
        return;
      }
    }

    if (url.pathname === "/api/billing/plans" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        plans: Object.values(PREMIUM_PLANS),
        benefits: PREMIUM_BENEFITS,
        billingMode: getBillingMode(),
      }));
      return;
    }

    if (url.pathname === "/api/billing/status" && req.method === "GET") {
      const payload = getAuthPayload(req);
      if (!payload?.username) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "auth_required" }));
        return;
      }
      const player = findPlayer(payload.username);
      if (!player) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "user_not_found" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(getPremiumStatus(player)));
      return;
    }

    if (url.pathname === "/api/review/quota" && req.method === "GET") {
      const payload = getAuthPayload(req);
      if (!payload?.username) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "auth_required" }));
        return;
      }
      const player = findPlayer(payload.username);
      if (!player) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "user_not_found" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(getGameReviewQuota(player)));
      return;
    }

    if (url.pathname === "/api/billing/create-checkout-session" && req.method === "POST") {
      const payload = getAuthPayload(req);
      if (!payload?.username) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "auth_required" }));
        return;
      }
      const player = findPlayer(payload.username);
      if (!player) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "user_not_found" }));
        return;
      }
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", async () => {
        try {
          const request = JSON.parse(body || "{}");
          const plan = request.plan === "yearly" ? "yearly" : "monthly";
          const origin = request.origin || `http://${req.headers.host}`;
          const session = await createCheckoutSession({
            player,
            plan,
            successUrl: `${origin}/?premium=success&session_id={CHECKOUT_SESSION_ID}`,
            cancelUrl: `${origin}/?premium=cancel`,
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(session));
        } catch (error) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "checkout_failed", details: String(error?.message || error) }));
        }
      });
      return;
    }

    if (url.pathname === "/api/billing/confirm-checkout" && req.method === "POST") {
      const payload = getAuthPayload(req);
      if (!payload?.username) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "auth_required" }));
        return;
      }
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", async () => {
        try {
          const request = JSON.parse(body || "{}");
          const sessionId = String(request.sessionId || "").trim();
          const status = await confirmCheckoutSession(sessionId, payload.username, {
            findPlayer,
            savePlayer: savePlayerRecord,
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(status));
        } catch (error) {
          const message = String(error?.message || error);
          const code = message === "payment_not_complete" ? 409 : 400;
          res.writeHead(code, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: message }));
        }
      });
      return;
    }

    if (url.pathname === "/api/billing/activate-demo" && req.method === "POST") {
      if (isStripeCheckoutConfigured()) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "demo_disabled", message: "Stripe checkout is enabled. Use Continue to checkout." }));
        return;
      }
      const payload = getAuthPayload(req);
      if (!payload?.username) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "auth_required" }));
        return;
      }
      const player = findPlayer(payload.username);
      if (!player) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "user_not_found" }));
        return;
      }
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        try {
          const request = JSON.parse(body || "{}");
          const plan = request.plan === "yearly" ? "yearly" : "monthly";
          const updated = activatePremium(player, {
            plan,
            grantCoins: true,
            grantKey: `demo:${player.username}:${plan}:${new Date().toISOString().slice(0, 10)}`,
          });
          savePlayerRecord(updated);
          const status = getPremiumStatus(updated);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            ...status,
            coinsGranted: updated.lastPremiumCoinsGranted || 0,
          }));
        } catch (error) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "demo_activation_failed", details: String(error?.message || error) }));
        }
      });
      return;
    }

    if (url.pathname === "/api/billing/create-portal-session" && req.method === "POST") {
      const payload = getAuthPayload(req);
      if (!payload?.username) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "auth_required" }));
        return;
      }
      const player = findPlayer(payload.username);
      if (!player) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "user_not_found" }));
        return;
      }
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", async () => {
        try {
          const request = JSON.parse(body || "{}");
          const origin = request.origin || `http://${req.headers.host}`;
          const session = await createBillingPortalSession({
            player,
            returnUrl: `${origin}/?page=settings`,
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(session));
        } catch (error) {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "billing_portal_unavailable", details: String(error?.message || error) }));
        }
      });
      return;
    }

    if (url.pathname === "/api/billing/webhook" && req.method === "POST") {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", async () => {
        try {
          const rawBody = Buffer.concat(chunks);
          await handleStripeWebhook(rawBody, req.headers["stripe-signature"], {
            findPlayer,
            savePlayer: savePlayerRecord,
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ received: true }));
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "webhook_failed", details: String(error?.message || error) }));
        }
      });
      return;
    }

    if (url.pathname === "/api/coins/shop" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ items: getShopCatalog() }));
      return;
    }

    if (url.pathname === "/api/coins/packs" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        packs: getCoinPackCatalog(),
        billingMode: getBillingMode(),
      }));
      return;
    }

    if (url.pathname === "/api/coins/buy-pack" && req.method === "POST") {
      const payload = getAuthPayload(req);
      if (!payload?.username) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "auth_required" }));
        return;
      }
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const player = findPlayer(payload.username);
        if (!player) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "user_not_found" }));
          return;
        }
        let parsed = {};
        try {
          parsed = JSON.parse(body || "{}");
        } catch {
          parsed = {};
        }
        const result = purchaseCoinPackForPlayer(player, parsed.packId);
        if (!result.ok) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: result.error || "purchase_failed" }));
          return;
        }
        savePlayerRecord(result.player);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          wallet: serializeCoinWallet(result.player),
          pack: result.pack,
          billingMode: getBillingMode(),
        }));
      });
      return;
    }

    if (url.pathname === "/api/coins/buy-custom-pack" && req.method === "POST") {
      const player = requireAuthenticatedPlayer(req, res);
      if (!player) return;
      parseJsonBody(req, (err, parsed) => {
        if (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_json" }));
          return;
        }
        const coins = Math.floor(Number(parsed?.coins) || 0);
        if (coins < 1) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_amount", message: "Enter at least 1 coin." }));
          return;
        }
        const result = purchaseCustomCoinPackForPlayer(player, coins);
        if (!result.ok) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: result.error, message: result.message }));
          return;
        }
        savePlayerRecord(result.player);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          wallet: serializeCoinWallet(result.player),
          pack: result.pack,
          quote: result.quote,
          billingMode: getBillingMode(),
        }));
      });
      return;
    }

    if (url.pathname === "/api/coins/wallet" && req.method === "GET") {
      const payload = getAuthPayload(req);
      if (!payload?.username) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "auth_required" }));
        return;
      }
      const player = findPlayer(payload.username);
      if (!player) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "user_not_found" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(serializeCoinWallet(player)));
      return;
    }

    if (url.pathname === "/api/referral/me" && req.method === "GET") {
      const payload = getAuthPayload(req);
      if (!payload?.username) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "auth_required" }));
        return;
      }
      const player = findPlayer(payload.username);
      if (!player) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "user_not_found" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(getReferralStats(player)));
      return;
    }

    if (url.pathname === "/api/coins/collect" && req.method === "POST") {
      const payload = getAuthPayload(req);
      if (!payload?.username) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "auth_required" }));
        return;
      }
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const player = findPlayer(payload.username);
        if (!player) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "user_not_found" }));
          return;
        }
        let parsed = {};
        try {
          parsed = JSON.parse(body || "{}");
        } catch {
          parsed = {};
        }
        const result = collectCoinsForPlayer(player, {
          gameKey: parsed.gameKey,
          outcome: parsed.outcome,
          moveCount: Number(parsed.moveCount) || 0,
          resultText: parsed.resultText || null,
          aiMode: Boolean(parsed.aiMode),
          stakeMode: parsed.stakeMode === "coin" ? "coin" : "ranked",
          coinStakeAmount: resolveLedgerStake(parsed.roomId, parsed.coinStakeAmount),
          roomId: parsed.roomId || null,
        });
        if (result.collected) {
          savePlayerRecord(result.player);
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          collected: result.collected,
          reward: result.reward,
          wallet: serializeCoinWallet(result.player),
        }));
      });
      return;
    }

    if (url.pathname === "/api/coins/spend" && req.method === "POST") {
      const payload = getAuthPayload(req);
      if (!payload?.username) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "auth_required" }));
        return;
      }
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const player = findPlayer(payload.username);
        if (!player) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "user_not_found" }));
          return;
        }
        let parsed = {};
        try {
          parsed = JSON.parse(body || "{}");
        } catch {
          parsed = {};
        }
        const result = spendCoinsForPlayer(player, parsed.itemId);
        if (!result.ok) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: result.error || "purchase_failed" }));
          return;
        }
        savePlayerRecord(result.player);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          wallet: serializeCoinWallet(result.player),
          item: result.item ? { id: result.item.id, name: result.item.name } : undefined,
        }));
      });
      return;
    }

    if (url.pathname === "/api/coins/spend-amount" && req.method === "POST") {
      const payload = getAuthPayload(req);
      if (!payload?.username) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "auth_required" }));
        return;
      }
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const player = findPlayer(payload.username);
        if (!player) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "user_not_found" }));
          return;
        }
        let parsed = {};
        try {
          parsed = JSON.parse(body || "{}");
        } catch {
          parsed = {};
        }
        const result = spendCoinAmountForPlayer(player, parsed.amount);
        if (!result.ok) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: result.error || "insufficient_coins" }));
          return;
        }
        savePlayerRecord(result.player);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          spent: result.spent,
          wallet: serializeCoinWallet(result.player),
        }));
      });
      return;
    }

    if (url.pathname === "/api/coins/transfer" && req.method === "POST") {
      const player = requireAuthenticatedPlayer(req, res);
      if (!player) return;
      parseJsonBody(req, (err, parsed) => {
        if (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_json" }));
          return;
        }
        const toUsername = String(parsed?.toUsername || parsed?.username || "").trim();
        const amount = Math.floor(Number(parsed?.amount) || 0);
        if (!toUsername) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "recipient_required", message: "Enter a username to send coins to." }));
          return;
        }
        const recipient = findPlayer(toUsername);
        if (!recipient) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "recipient_not_found", message: "That player was not found." }));
          return;
        }
        const result = sendCoinsToProfileFriend(player, recipient, amount, findPlayer);
        if (!result.ok) {
          const status =
            result.error === "recipient_not_premium"
              ? 403
              : result.error === "pack_required" || result.error === "not_profile_friend"
                ? 403
                : 400;
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            error: result.error,
            message: result.message,
            have: result.have,
          }));
          return;
        }
        savePlayerRecord(result.sender);
        savePlayerRecord(result.recipient);
        notifyUsername(result.recipientUsername, {
          type: "coin_request",
          title: "Coins received",
          message: `${player.username} sent you ${result.amount} coins.`,
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          amount: result.amount,
          recipient: result.recipientUsername,
          wallet: serializeCoinWallet(result.sender),
        }));
      });
      return;
    }

    if (url.pathname === "/api/friends" && req.method === "GET") {
      const player = requireAuthenticatedPlayer(req, res);
      if (!player) return;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ friends: listProfileFriends(player, findPlayer) }));
      return;
    }

    if (url.pathname === "/api/friends" && req.method === "POST") {
      const player = requireAuthenticatedPlayer(req, res);
      if (!player) return;
      parseJsonBody(req, (err, parsed) => {
        if (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_json" }));
          return;
        }
        const username = String(parsed?.username || "").trim();
        if (!username) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "username_required", message: "Enter a username to add." }));
          return;
        }
        const result = addProfileFriend(player, username, findPlayer);
        if (!result.ok) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: result.error, message: result.message }));
          return;
        }
        savePlayerRecord(result.player);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ friends: listProfileFriends(result.player, findPlayer), friend: result.friend }));
      });
      return;
    }

    const friendRemoveMatch = url.pathname.match(/^\/api\/friends\/([^/]+)$/);
    if (friendRemoveMatch && req.method === "DELETE") {
      const player = requireAuthenticatedPlayer(req, res);
      if (!player) return;
      const username = decodeURIComponent(friendRemoveMatch[1] || "");
      const result = removeProfileFriend(player, username);
      if (!result.ok) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: result.error, message: result.message }));
        return;
      }
      savePlayerRecord(result.player);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ friends: listProfileFriends(result.player, findPlayer) }));
      return;
    }

    if (url.pathname === "/api/coins/requests" && req.method === "GET") {
      const player = requireAuthenticatedPlayer(req, res);
      if (!player) return;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(listCoinRequests(player)));
      return;
    }

    if (url.pathname === "/api/coins/request" && req.method === "POST") {
      const player = requireAuthenticatedPlayer(req, res);
      if (!player) return;
      parseJsonBody(req, (err, parsed) => {
        if (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_json" }));
          return;
        }
        const toUsername = String(parsed?.toUsername || parsed?.username || "").trim();
        const amount = Math.floor(Number(parsed?.amount) || 0);
        const result = createCoinRequest(player, toUsername, amount, findPlayer);
        if (!result.ok) {
          const status = result.error === "pack_required" ? 403 : 400;
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: result.error, message: result.message }));
          return;
        }
        savePlayerRecord(result.requester);
        savePlayerRecord(result.recipient);
        notifyUsername(result.recipient.username, {
          type: "coin_request",
          title: "Coin request",
          message: `${result.requester.username} requested ${result.request.amount} coins from you.`,
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ request: result.request }));
      });
      return;
    }

    const coinRequestActionMatch = url.pathname.match(/^\/api\/coins\/request\/([^/]+)\/(accept|decline)$/);
    if (coinRequestActionMatch && req.method === "POST") {
      const player = requireAuthenticatedPlayer(req, res);
      if (!player) return;
      const requestId = decodeURIComponent(coinRequestActionMatch[1] || "");
      const action = coinRequestActionMatch[2];
      if (action === "accept") {
        const result = acceptCoinRequest(player, requestId, findPlayer);
        if (!result.ok) {
          const status =
            result.error === "recipient_not_premium" || result.error === "pack_required" || result.error === "not_profile_friend"
              ? 403
              : 400;
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: result.error, message: result.message, have: result.have }));
          return;
        }
        savePlayerRecord(result.recipient);
        savePlayerRecord(result.requester);
        notifyUsername(result.requester.username, {
          type: "coin_request",
          title: "Coins received",
          message: `${result.recipient.username} sent you ${result.amount} coins.`,
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          amount: result.amount,
          wallet: serializeCoinWallet(result.recipient),
        }));
        return;
      }
      const result = declineCoinRequest(player, requestId, findPlayer);
      if (!result.ok) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: result.error, message: result.message }));
        return;
      }
      savePlayerRecord(result.recipient);
      if (result.requester) savePlayerRecord(result.requester);
      if (result.request) {
        notifyUsername(result.request.fromUsername, {
          type: "coin_request",
          title: "Request declined",
          message: `${player.username} declined your request for ${result.request.amount} coins.`,
        });
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (url.pathname === "/api/tickets/convert" && req.method === "POST") {
      const payload = getAuthPayload(req);
      if (!payload?.username) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "auth_required" }));
        return;
      }
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const player = findPlayer(payload.username);
        if (!player) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "user_not_found" }));
          return;
        }
        let parsed = {};
        try {
          parsed = JSON.parse(body || "{}");
        } catch {
          parsed = {};
        }
        const result = convertCoinsToTickets(player, parsed.quantity || 1);
        if (!result.ok) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            error: result.error || "convert_failed",
            needed: result.needed,
            have: result.have,
            rate: { coins: TICKET_COIN_COST, discountCoins: TICKET_DISCOUNT_COINS },
          }));
          return;
        }
        savePlayerRecord(result.player);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          wallet: serializeCoinWallet(result.player),
          ticketsAdded: result.ticketsAdded,
          coinsSpent: result.coinsSpent,
          discountCoins: result.discountCoins,
          inrValue: result.discountCoins,
          rate: { coins: TICKET_COIN_COST, discountCoins: TICKET_DISCOUNT_COINS },
        }));
      });
      return;
    }

    if (url.pathname === "/api/tickets/redeem" && req.method === "POST") {
      const payload = getAuthPayload(req);
      if (!payload?.username) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "auth_required" }));
        return;
      }
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const player = findPlayer(payload.username);
        if (!player) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "user_not_found" }));
          return;
        }
        let parsed = {};
        try {
          parsed = JSON.parse(body || "{}");
        } catch {
          parsed = {};
        }
        const result = redeemTicketsForTournament(player, {
          tournamentId: parsed.tournamentId,
          tournamentName: parsed.tournamentName,
          quantity: parsed.quantity || 1,
        });
        if (!result.ok) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: result.error || "redeem_failed" }));
          return;
        }
        savePlayerRecord(result.player);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          wallet: serializeCoinWallet(result.player),
          redemption: result.redemption,
        }));
      });
      return;
    }

    if (url.pathname === "/api/tickets/rate" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        coinsPerTicket: TICKET_COIN_COST,
        discountCoinsPerTicket: TICKET_DISCOUNT_COINS,
        inrPerTicket: TICKET_DISCOUNT_COINS,
        description: "100 coins = 100 coin discount ticket",
      }));
      return;
    }

    if (url.pathname.startsWith("/api/tickets/redemption/") && req.method === "GET") {
      const payload = getAuthPayload(req);
      if (!payload?.username) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "auth_required" }));
        return;
      }
      const tournamentId = decodeURIComponent(url.pathname.replace("/api/tickets/redemption/", ""));
      const player = findPlayer(payload.username);
      if (!player) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "user_not_found" }));
        return;
      }
      const redemption = getActiveRedemption(player, tournamentId);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        redemption,
        ticketBalance: serializeCoinWallet(player).ticketBalance,
        rate: { coins: TICKET_COIN_COST, discountCoins: TICKET_DISCOUNT_COINS },
      }));
      return;
    }

    if (url.pathname === "/api/coins/equip-theme" && req.method === "POST") {
      const payload = getAuthPayload(req);
      if (!payload?.username) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "auth_required" }));
        return;
      }
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const player = findPlayer(payload.username);
        if (!player) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "user_not_found" }));
          return;
        }
        let parsed = {};
        try {
          parsed = JSON.parse(body || "{}");
        } catch {
          parsed = {};
        }
        const result = equipBoardTheme(player, parsed.themeId);
        if (!result.ok) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: result.error || "equip_failed" }));
          return;
        }
        savePlayerRecord(result.player);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ wallet: serializeCoinWallet(result.player) }));
      });
      return;
    }

    if (url.pathname === "/api/coins/use-hint" && req.method === "POST") {
      const payload = getAuthPayload(req);
      if (!payload?.username) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "auth_required" }));
        return;
      }
      const player = findPlayer(payload.username);
      if (!player) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "user_not_found" }));
        return;
      }
      const result = usePuzzleHint(player);
      if (!result.ok) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: result.error || "no_hints" }));
        return;
      }
      savePlayerRecord(result.player);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ wallet: serializeCoinWallet(result.player) }));
      return;
    }

    if (url.pathname === "/api/coins/pay-game-hint" && req.method === "POST") {
      const player = requireAuthenticatedPlayer(req, res);
      if (!player) return;
      parseJsonBody(req, (err, parsed) => {
        if (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_json" }));
          return;
        }
        const roomId = String(parsed?.roomId || "").trim();
        const result = consumeGameHintForPlayer(player, roomId);
        if (!result.ok) {
          const status = result.error === "insufficient_coins" ? 400 : result.error === "hint_limit" ? 403 : 400;
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            error: result.error,
            message: result.message,
            used: result.used,
            remaining: result.remaining,
            have: result.have,
          }));
          return;
        }
        savePlayerRecord(result.player);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          wallet: serializeCoinWallet(result.player),
          used: result.used,
          remaining: result.remaining,
          charged: result.charged,
          limit: result.limit,
        }));
      });
      return;
    }

    if (url.pathname === "/api/coins/pay-instant-hint" && req.method === "POST") {
      const payload = getAuthPayload(req);
      if (!payload?.username) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "auth_required" }));
        return;
      }
      const player = findPlayer(payload.username);
      if (!player) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "user_not_found" }));
        return;
      }
      const result = payInstantHint(player);
      if (!result.ok) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: result.error || "insufficient_coins" }));
        return;
      }
      savePlayerRecord(result.player);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ wallet: serializeCoinWallet(result.player) }));
      return;
    }

    if (url.pathname === "/api/stockfish-status" && req.method === "GET") {
      const enginePath = getStockfishPath();
      if (!enginePath) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          available: false,
          error: "stockfish_not_installed",
          hint: "Run npm run setup-stockfish:windows or npm run setup-stockfish:unix",
        }));
        return;
      }
      const version = await queryStockfishVersion(enginePath);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ available: true, version, path: enginePath, engine: "stockfish" }));
      return;
    }

    if (url.pathname === "/api/stockfish-move" && req.method === "POST") {
      const enginePath = getStockfishPath();
      if (!enginePath) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          error: "stockfish_not_installed",
          hint: "Run npm run setup-stockfish:windows or npm run setup-stockfish:unix",
        }));
        return;
      }

      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", async () => {
        try {
          const payload = JSON.parse(body || "{}");
          const fen = typeof payload.fen === "string" ? payload.fen : null;
          const moves = typeof payload.moves === "string" ? payload.moves : null;
          const difficulty = payload.difficulty || "super";
          let movetime = Number.isFinite(Number(payload.movetime)) ? Number(payload.movetime) : 1600;
          if (difficulty === "easy") movetime = 120;
          else if (difficulty === "medium") movetime = 350;
          else if (difficulty === "hard") movetime = 800;

          const bestmove = await getStockfishMove(enginePath, { fen, moves, movetime });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ bestmove, engine: "stockfish" }));
        } catch (e) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "stockfish_move_failed", details: String(e) }));
        }
      });
      return;
    }

    if (url.pathname === "/api/stockfish-analyze-game" && req.method === "POST") {
      const player = requireAuthenticatedPlayer(req, res);
      if (!player) {
        return;
      }
      const reviewQuota = getGameReviewQuota(player);
      if (!reviewQuota.allowed) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          error: "review_daily_limit",
          message: "Free accounts include 1 ONECHESS game review per day. Upgrade to Premium for unlimited reviews.",
          ...reviewQuota,
        }));
        return;
      }
      const enginePath = getStockfishPath();
      if (!enginePath) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          error: "stockfish_not_installed",
          hint: "Run npm run setup-stockfish:windows or npm run setup-stockfish:unix",
        }));
        return;
      }

      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", async () => {
        try {
          const payload = JSON.parse(body || "{}");
          const moves = Array.isArray(payload.moves)
            ? payload.moves.filter((move) => typeof move === "string" && move.trim())
            : [];
          const movetime = Number.isFinite(Number(payload.movetime))
            ? Math.max(60, Math.min(400, Number(payload.movetime)))
            : 100;

          if (!moves.length) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "no_moves" }));
            return;
          }

          const steps = await analyzeGameReview(enginePath, moves, movetime);
          const updatedPlayer = consumeGameReview(player);
          savePlayerRecord(updatedPlayer);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            steps,
            engine: "stockfish",
            movetime,
            quota: getGameReviewQuota(updatedPlayer),
          }));
        } catch (e) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "stockfish_analyze_failed", details: String(e) }));
        }
      });
      return;
    }

    if (url.pathname === "/api/stockfish-engine-line" && req.method === "POST") {
      const enginePath = getStockfishPath();
      if (!enginePath) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          error: "stockfish_not_installed",
          hint: "Run npm run setup-stockfish:windows or npm run setup-stockfish:unix",
        }));
        return;
      }

      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", async () => {
        try {
          const payload = JSON.parse(body || "{}");
          const startFen = typeof payload.fen === "string" && payload.fen.trim() ? payload.fen.trim() : null;
          const maxPlies = Number.isFinite(Number(payload.maxPlies))
            ? Math.max(2, Math.min(120, Number(payload.maxPlies)))
            : 40;
          const movetime = Number.isFinite(Number(payload.movetime))
            ? Math.max(40, Math.min(200, Number(payload.movetime)))
            : 90;

          const moves = await withTimeout(
            buildEngineOptimalLine(enginePath, { startFen, maxPlies, movetime }),
            maxPlies * (movetime + 120) + 10000,
            "stockfish_engine_line",
          );

          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ moves, engine: "stockfish", movetime, maxPlies }));
        } catch (e) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "stockfish_engine_line_failed", details: String(e?.message || e) }));
        }
      });
      return;
    }

    if (url.pathname === "/api/stockfish-analyze-position" && req.method === "POST") {
      const enginePath = getStockfishPath();
      if (!enginePath) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          error: "stockfish_not_installed",
          hint: "Run npm run setup-stockfish:windows or npm run setup-stockfish:unix",
        }));
        return;
      }

      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", async () => {
        try {
          const payload = JSON.parse(body || "{}");
          const moves = Array.isArray(payload.moves)
            ? payload.moves.filter((move) => typeof move === "string" && move.trim())
            : [];
          const movetime = Number.isFinite(Number(payload.movetime))
            ? Math.max(80, Math.min(500, Number(payload.movetime)))
            : 250;
          const multiPv = Number.isFinite(Number(payload.multiPv))
            ? Math.max(1, Math.min(5, Number(payload.multiPv)))
            : 1;
          const startFen = typeof payload.fen === "string" && payload.fen.trim() ? payload.fen.trim() : null;

          const analysis = await withTimeout(
            analyzePosition(enginePath, moves, movetime, multiPv, startFen),
            movetime * multiPv + 8000,
            "stockfish_position",
          );
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ...analysis, engine: "stockfish", movetime, multiPv }));
        } catch (e) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "stockfish_position_failed", details: String(e?.message || e) }));
        }
      });
      return;
    }

    if (url.pathname === "/api/auth/username-available" && req.method === "GET") {
      const validation = validateUsername(url.searchParams.get("username") || "");
      if (!validation.ok) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ available: false, reason: validation.reason }));
        return;
      }
      const taken = isUsernameTaken(validation.username);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        available: !taken,
        username: validation.username,
        reason: taken ? "username_taken" : null,
      }));
      return;
    }

    if (url.pathname.startsWith("/api/")) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "api_not_found", path: url.pathname }));
      return;
    }
  } catch (e) {
    console.error("API handler error:", e);
  }
});

const rooms = new Map();
const RESULTS_PATH = path.join(process.cwd(), "results.json");
const PLAYERS_PATH = path.join(process.cwd(), "players.json");
const CONNECTIONS_PATH = path.join(process.cwd(), "connections.json");
const RATINGS_PATH = path.join(process.cwd(), "ratings.json");
const TOURNAMENTS_PATH = path.join(process.cwd(), "tournaments.json");
const JWT_SECRET = process.env.JWT_SECRET || "jwt-secret";
const quickMatchQueue = [];
/** roomId -> { coinStakeAmount, white, black } for validated coin payouts */
const coinGameLedger = new Map();
let leaderboardService = null;

function emitUserNotification(socketId, payload) {
  if (!socketId) return;
  io.to(socketId).emit("notification", {
    id: `n-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    createdAt: Date.now(),
    read: false,
    ...payload,
  });
}

function notifyRoomPlayers(room, payload, excludeSocketId = null) {
  for (const socketId of [room.white.id, room.black.id]) {
    if (socketId && socketId !== excludeSocketId) {
      emitUserNotification(socketId, payload);
    }
  }
}

function findSocketIdByUsername(username) {
  const needle = String(username || "").trim().toLowerCase();
  if (!needle) return null;
  for (const room of rooms.values()) {
    if (String(room.white?.name || "").toLowerCase() === needle) return room.white?.id || null;
    if (String(room.black?.name || "").toLowerCase() === needle) return room.black?.id || null;
  }
  try {
    if (typeof io !== "undefined" && io?.sockets?.sockets) {
      for (const [id, socket] of io.sockets.sockets) {
        if (String(socket.data?.user?.username || "").toLowerCase() === needle) return id;
      }
    }
  } catch {
    /* io not ready */
  }
  return null;
}

function notifyUsername(username, payload) {
  const socketId = findSocketIdByUsername(username);
  if (socketId) emitUserNotification(socketId, payload);
}

function notifyGameFinished(room) {
  notifyRoomPlayers(room, {
    type: "game_result",
    title: "Game finished",
    message: room.resultText || "Your game has ended.",
    roomId: room.id,
  });

  // First multiplayer game referral bonuses (skip pure AI rooms).
  const isAiRoom = Boolean(room.aiMode) || room.white?.name === "ONECHESS AI" || room.black?.name === "ONECHESS AI";
  if (!isAiRoom) {
    for (const name of [room.white?.name, room.black?.name].filter(Boolean)) {
      try {
        const result = applyReferralFirstGameRewards(name, findPlayer, savePlayerRecord);
        if (result.paid && result.referrer) {
          notifyUsername(result.referrer.username, {
            type: "coin_reward",
            title: "Friend played!",
            message: `+${result.referrerReward} coins — ${name} finished their first game.`,
          });
        }
        if (result.paid && result.invitee) {
          notifyUsername(result.invitee.username, {
            type: "coin_reward",
            title: "Welcome bonus",
            message: `+${result.friendReward} coins for your first multiplayer game.`,
          });
        }
      } catch (err) {
        console.error("referral first-game reward failed", err);
      }
    }
  }
}

function loadResults() {
  try {
    if (fs.existsSync(RESULTS_PATH)) {
      const raw = fs.readFileSync(RESULTS_PATH, "utf8");
      return JSON.parse(raw || "[]");
    }
  } catch (e) {
    console.error("Failed to load results", e);
  }
  return [];
}

function saveResult(entry) {
  try {
    const all = loadResults();
    all.push(entry);
    fs.writeFileSync(RESULTS_PATH, JSON.stringify(all, null, 2), "utf8");
  } catch (e) {
    console.error("Failed to save result", e);
  }
}

function loadPlayers() {
  try {
    if (fs.existsSync(PLAYERS_PATH)) {
      const raw = fs.readFileSync(PLAYERS_PATH, "utf8");
      return JSON.parse(raw || "[]");
    }
  } catch (e) {
    console.error("Failed to load players", e);
  }
  return [];
}

function savePlayers(list) {
  try {
    fs.writeFileSync(PLAYERS_PATH, JSON.stringify(list, null, 2), "utf8");
  } catch (e) {
    console.error("Failed to save players", e);
  }
}

function loadRatings() {
  try {
    if (fs.existsSync(RATINGS_PATH)) {
      const raw = fs.readFileSync(RATINGS_PATH, "utf8");
      return JSON.parse(raw || "{}");
    }
  } catch (e) {
    console.error("Failed to load ratings", e);
  }
  return {};
}

function saveRatings(ratings) {
  try {
    fs.writeFileSync(RATINGS_PATH, JSON.stringify(ratings, null, 2), "utf8");
  } catch (e) {
    console.error("Failed to save ratings", e);
  }
}

function loadConnections() {
  try {
    if (fs.existsSync(CONNECTIONS_PATH)) {
      const raw = fs.readFileSync(CONNECTIONS_PATH, "utf8");
      return JSON.parse(raw || "[]");
    }
  } catch (e) {
    console.error("Failed to load connections", e);
  }
  return [];
}

function saveConnections(list) {
  try {
    fs.writeFileSync(CONNECTIONS_PATH, JSON.stringify(list, null, 2), "utf8");
  } catch (e) {
    console.error("Failed to save connections", e);
  }
}

function loadTournaments() {
  try {
    if (fs.existsSync(TOURNAMENTS_PATH)) {
      const raw = fs.readFileSync(TOURNAMENTS_PATH, "utf8");
      return seedTournamentsIfEmpty(JSON.parse(raw || "[]"));
    }
  } catch (e) {
    console.error("Failed to load tournaments", e);
  }
  return seedTournamentsIfEmpty([]);
}

function saveTournaments(list) {
  try {
    fs.writeFileSync(TOURNAMENTS_PATH, JSON.stringify(list, null, 2), "utf8");
  } catch (e) {
    console.error("Failed to save tournaments", e);
  }
}

function getPlayers() {
  return loadPlayers();
}

function findPlayer(username) {
  const needle = String(username || "").trim().toLowerCase();
  if (!needle) return undefined;
  return getPlayers().find((player) => player.username.toLowerCase() === needle);
}

function isUsernameTaken(username) {
  const trimmed = String(username || "").trim();
  if (!trimmed) return false;
  const needle = trimmed.toLowerCase();
  return getPlayers().some((player) => player.username.toLowerCase() === needle);
}

function validateUsername(username) {
  const trimmed = String(username || "").trim();
  if (!trimmed) {
    return { ok: false, reason: "username_required" };
  }
  if (trimmed.length < 3) {
    return { ok: false, reason: "username_too_short" };
  }
  if (trimmed.length > 20) {
    return { ok: false, reason: "username_too_long" };
  }
  if (!/^[a-zA-Z0-9_]+$/.test(trimmed)) {
    return { ok: false, reason: "username_invalid_chars" };
  }
  return { ok: true, username: trimmed };
}

function savePlayerRecord(player) {
  const players = getPlayers().map((entry) => (entry.username === player.username ? player : entry));
  savePlayers(players);
  return player;
}

function serializeAuthUser(user) {
  const premium = getPremiumStatus(user);
  return {
    username: user.username,
    role: user.role,
    isPremium: premium.isPremium,
    premiumExpiresAt: premium.premiumExpiresAt,
    premiumPlan: premium.premiumPlan,
  };
}

function requireAuthenticatedPlayer(req, res) {
  const payload = getAuthPayload(req);
  if (!payload?.username) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "auth_required", message: "Sign in to use this feature." }));
    return null;
  }
  const player = findPlayer(payload.username);
  if (!player) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "user_not_found" }));
    return null;
  }
  return player;
}

function requirePremiumPlayer(req, res) {
  const player = requireAuthenticatedPlayer(req, res);
  if (!player) {
    return null;
  }
  if (!isPremiumActive(player)) {
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      error: "premium_required",
      message: "Upgrade to ONECHESS Premium to unlock this feature.",
    }));
    return null;
  }
  return player;
}

function isPhoneTaken(phone) {
  const normalized = normalizePhone(phone);
  if (!normalized) return false;
  return getPlayers().some((player) => player.phone === normalized);
}

function isEmailTaken(email) {
  const trimmed = String(email || "").trim().toLowerCase();
  if (!trimmed) return false;
  return getPlayers().some((player) => String(player.email || "").toLowerCase() === trimmed);
}

function createPlayer(username, password, role = "player", meta = {}) {
  const players = getPlayers();
  const trimmed = String(username || "").trim();
  if (isUsernameTaken(trimmed)) {
    return null;
  }
  const passwordHash = meta.passwordHash ?? bcrypt.hashSync(password, 10);
  const nowIso = new Date().toISOString();
  const newPlayer = {
    username: trimmed,
    passwordHash,
    role,
    rating: 1200,
    lastRoomId: null,
    lastColor: null,
    isPremium: role === "organizer",
    premiumPlan: role === "organizer" ? "lifetime" : null,
    premiumExpiresAt: null,
    premiumActivatedAt: null,
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    coinBalance: 0,
    coinLifetimeEarned: 0,
    coinLifetimeSpent: 0,
    coinWinStreak: 0,
    coinCollectedGameKeys: [],
    coinLastPlayedDate: null,
    ownedShopItems: [],
    puzzleHints: 0,
    ticketBalance: 0,
    ticketLifetimeConverted: 0,
    ticketLifetimeRedeemed: 0,
    ticketRedemptions: [],
    selectedBoardTheme: "walnut",
    termsAcceptedAt: meta.termsAcceptedAt ?? null,
    termsVersion: meta.termsVersion ?? null,
    fullName: meta.fullName ?? null,
    email: meta.email ?? null,
    phone: meta.phone ?? null,
    phoneVerifiedAt: meta.phoneVerifiedAt ?? null,
    emailVerifiedAt: meta.emailVerifiedAt ?? null,
    lastGameReviewDate: null,
    puzzleLifetimeSolves: 0,
    puzzleSolvesDate: null,
    puzzleSolvesToday: 0,
  };
  players.push(newPlayer);
  savePlayers(players);

  const referredBy = meta.referredBy ? String(meta.referredBy).trim() : "";
  if (referredBy) {
    const referral = applyReferralOnSignup(newPlayer, referredBy, findPlayer, savePlayerRecord);
    if (referral.signupRewardPaid && referral.referrer) {
      try {
        notifyUsername(referral.referrer.username, {
          type: "coin_reward",
          title: "Invite accepted!",
          message: `+${referral.signupReward} coins — ${newPlayer.username} joined ONECHESS.`,
        });
      } catch {
        /* optional notify */
      }
    }
    return findPlayer(newPlayer.username) || newPlayer;
  }

  return newPlayer;
}

function getRating(username) {
  const ratings = loadRatings();
  return typeof ratings[username] === "number" ? ratings[username] : 1200;
}

function updateRatings(whiteName, blackName, result) {
  if (!whiteName || !blackName || whiteName === "BYE" || blackName === "BYE") {
    return;
  }
  const ratings = loadRatings();
  const whiteRating = getRating(whiteName);
  const blackRating = getRating(blackName);
  const expectedWhite = 1 / (1 + Math.pow(10, (blackRating - whiteRating) / 400));
  const expectedBlack = 1 / (1 + Math.pow(10, (whiteRating - blackRating) / 400));
  const kWhite = whiteRating >= 2400 ? 20 : 40;
  const kBlack = blackRating >= 2400 ? 20 : 40;
  let whiteScore = 0.5;
  let blackScore = 0.5;
  if (result.includes("wins")) {
    if (result.includes(whiteName)) {
      whiteScore = 1;
      blackScore = 0;
    } else if (result.includes(blackName)) {
      whiteScore = 0;
      blackScore = 1;
    }
  } else if (result.toLowerCase().includes("draw")) {
    whiteScore = 0.5;
    blackScore = 0.5;
  }
  ratings[whiteName] = Math.round(whiteRating + kWhite * (whiteScore - expectedWhite));
  ratings[blackName] = Math.round(blackRating + kBlack * (blackScore - expectedBlack));
  saveRatings(ratings);
}

function ensureOrganizerAccount() {
  const players = getPlayers();
  const existing = players.find((player) => player.role === "organizer");
  if (existing) {
    return;
  }
  const username = process.env.ORGANIZER_USER || "admin";
  const password = process.env.ORGANIZER_PASS || "admin";
  console.log(`Creating default organizer account ${username}`);
  createPlayer(username, password, "organizer");
}

function generateToken(user) {
  return jwt.sign({ username: user.username, role: user.role }, JWT_SECRET, { expiresIn: "7d" });
}

function verifyToken(token) {
  try {
    return jwt.verify(token, JWT_SECRET);
  } catch (e) {
    return null;
  }
}

function serializeRooms() {
  const out = [];
  for (const room of rooms.values()) {
    out.push({
      id: room.id,
      status: room.status,
      whiteName: room.white.name || null,
      blackName: room.black.name || null,
    });
  }
  return out;
}

const connections = new Map(loadConnections().map((entry) => [entry.username, entry]));

function persistConnections() {
  saveConnections(Array.from(connections.values()));
}

function parseJsonBody(req, onComplete) {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    try {
      onComplete(null, JSON.parse(body || "{}"));
    } catch (e) {
      onComplete(e);
    }
  });
}

function getAuthPayload(req) {
  const authHeader = req.headers["authorization"];
  if (!authHeader || typeof authHeader !== "string") {
    return null;
  }
  const token = authHeader.replace(/^Bearer\s+/i, "");
  return verifyToken(token);
}

function requireOrganizer(req, res) {
  const payload = getAuthPayload(req);
  if (!payload || typeof payload !== "object" || payload.role !== "organizer") {
    writeJson(res, 403, { error: "forbidden" });
    return null;
  }
  return payload;
}

function emitRoomsList() {
  io.emit("roomsList", serializeRooms());
}

function createRoom(roomId, playerName, baseTime, increment, socketId, stakeMode = "ranked", coinStakeAmount = DEFAULT_COIN_STAKE) {
  const chess = new Chess();
  const normalizedStake = stakeMode === "coin" ? "coin" : "ranked";
  const room = {
    id: roomId,
    chess,
    status: "waiting",
    white: { id: socketId, name: playerName },
    black: { id: null, name: null },
    spectators: [],
    baseTime,
    increment,
    whiteTime: baseTime,
    blackTime: baseTime,
    resultText: null,
    timer: null,
    stakeMode: normalizedStake,
    coinStakeAmount: normalizedStake === "coin" ? resolveCoinStake(coinStakeAmount) : 0,
    entryCharged: false,
  };
  rooms.set(roomId, room);
  return room;
}

function registerCoinGameLedger(room) {
  if (room.stakeMode !== "coin" || !room.entryCharged) return;
  coinGameLedger.set(room.id, {
    coinStakeAmount: resolveCoinStake(room.coinStakeAmount),
    white: room.white?.name || null,
    black: room.black?.name || null,
  });
}

function resolveLedgerStake(roomId, parsedStake) {
  const ledger = coinGameLedger.get(String(roomId || "").trim());
  if (ledger?.coinStakeAmount) return ledger.coinStakeAmount;
  return resolveCoinStake(parsedStake);
}

function tryStartPlayingRoom(room, socket) {
  if (room.status === "playing") return true;

  const charge = chargeGameEntryForRoom(
    room,
    (username) => findPlayer(username),
    (player) => savePlayerRecord(player),
  );
  if (!charge.ok) {
    const needed = room.stakeMode === "coin" ? resolveCoinStake(room.coinStakeAmount) : GAME_ENTRY_COST;
    if (socket) socket.emit("errorMessage", charge.message || `Each player needs ${needed} coins for this game.`);
    return false;
  }

  registerCoinGameLedger(room);

  room.status = "playing";
  room.resultText = null;
  room.whiteTime = room.baseTime;
  room.blackTime = room.baseTime;
  startRoomTimer(room);
  return true;
}

function getRoomState(room) {
  return {
    roomId: room.id,
    status: room.status,
    whiteName: room.white.name || "White",
    blackName: room.black.name || "Black",
    fen: room.chess.fen(),
    history: room.chess.history(),
    currentTurn: room.chess.turn(),
    whiteTime: room.whiteTime,
    blackTime: room.blackTime,
    increment: room.increment || 0,
    resultText: room.resultText,
    stakeMode: room.stakeMode || "ranked",
    coinStakeAmount: room.stakeMode === "coin" ? resolveCoinStake(room.coinStakeAmount) : 0,
  };
}

function startRoomTimer(room) {
  if (room.timer || room.status !== "playing") {
    return;
  }

  room.timer = setInterval(() => {
    if (room.status !== "playing") {
      return;
    }

    if (room.chess.turn() === "w") {
      room.whiteTime -= 1;
      if (room.whiteTime <= 0) {
        room.whiteTime = 0;
        room.status = "finished";
        room.resultText = `${room.black.name || "Black"} wins on time`;
        stopRoomTimer(room);
        saveResult({
          roomId: room.id,
          reason: "time",
          result: room.resultText,
          finishedAt: new Date().toISOString(),
          white: room.white.name,
          black: room.black.name,
        });
        notifyGameFinished(room);
      }
    } else {
      room.blackTime -= 1;
      if (room.blackTime <= 0) {
        room.blackTime = 0;
        room.status = "finished";
        room.resultText = `${room.white.name || "White"} wins on time`;
        stopRoomTimer(room);
        saveResult({
          roomId: room.id,
          reason: "time",
          result: room.resultText,
          finishedAt: new Date().toISOString(),
          white: room.white.name,
          black: room.black.name,
        });
        notifyGameFinished(room);
      }
    }

    io.to(room.id).emit("roomUpdate", getRoomState(room));
  }, 1000);
}

function stopRoomTimer(room) {
  if (room.timer) {
    clearInterval(room.timer);
    room.timer = null;
  }
}

function findRoomBySocket(socketId) {
  for (const room of rooms.values()) {
    if (room.white.id === socketId || room.black.id === socketId) {
      return room;
    }
  }
  return null;
}

io.use((socket, next) => {
  const token = socket.handshake.auth?.token || null;
  if (token) {
    const payload = verifyToken(token);
    if (payload && typeof payload === "object") {
      socket.data.user = payload;
    }
  }
  next();
});

io.on("connection", (socket) => {
  socket.on("joinRoom", ({ roomId, playerName, baseTime, increment, spectator, stakeMode, coinStakeAmount }) => {
    // support spectator join: pass { spectator: true }
    const isSpectator = spectator === true;
    if ((!playerName && !socket.data.user?.username) || (playerName && typeof playerName !== "string")) {
      socket.emit("errorMessage", "Enter a valid player name.");
      return;
    }

    if (!roomId || typeof roomId !== "string") {
      socket.emit("errorMessage", "Provide a valid room id.");
      return;
    }

    const authUser = socket.data.user?.username;
    const effectiveName = authUser || playerName;
    const normalizedStake = stakeMode === "coin" ? "coin" : "ranked";
    const requestedStake = normalizedStake === "coin" ? resolveCoinStake(coinStakeAmount) : 0;

    if (normalizedStake === "coin") {
      if (!authUser) {
        socket.emit("errorMessage", "Sign in to play coin-staked games.");
        return;
      }
      const stakePlayer = findPlayer(authUser);
      if (!canPlayCoinStake(stakePlayer)) {
        socket.emit("errorMessage", "Upgrade to Premium to play coin games and earn coins.");
        return;
      }
      if ((stakePlayer.coinBalance || 0) < requestedStake) {
        socket.emit("errorMessage", `You need ${requestedStake} coins to play this coin match.`);
        return;
      }
    }

    let room = rooms.get(roomId);
    let playerColor = "white";

    if (!room) {
      const createCharge = chargeRoomCreationForPlayer(
        effectiveName,
        (username) => findPlayer(username),
        (player) => savePlayerRecord(player),
      );
      if (!createCharge.ok) {
        socket.emit("errorMessage", createCharge.message || `You need ${ROOM_CREATE_COST} coins to create a room.`);
        return;
      }
      room = createRoom(roomId, effectiveName, baseTime || 300, typeof increment === "number" ? increment : 0, socket.id, normalizedStake, requestedStake);
      socket.join(roomId);
      playerColor = "white";
      emitRoomsList();
    } else {
      if (isSpectator) {
        room.spectators.push({ id: socket.id, name: effectiveName });
        socket.join(roomId);
        socket.emit("roomJoined", { roomId: room.id, playerColor: "spectator", ...getRoomState(room) });
        io.to(room.id).emit("roomUpdate", getRoomState(room));
        emitRoomsList();
        return;
      }

      if (room.white.name === effectiveName && !room.white.id) {
        room.white.id = socket.id;
        playerColor = "white";
        socket.join(roomId);
      } else if (room.black.name === effectiveName && !room.black.id) {
        room.black.id = socket.id;
        playerColor = "black";
        socket.join(roomId);
      } else {
        const alreadyWhite = room.white.id === socket.id;
        const alreadyBlack = room.black.id === socket.id;

        if (alreadyWhite || alreadyBlack) {
          playerColor = alreadyWhite ? "white" : "black";
          socket.join(roomId);
        } else if (!room.black.id) {
          if (room.stakeMode === "coin" && !findPlayer(effectiveName)) {
            socket.emit("errorMessage", "Sign in to play coin-staked games.");
            return;
          }
          if (room.stakeMode === "coin") {
            const joinStake = resolveCoinStake(room.coinStakeAmount);
            const joinPlayer = findPlayer(effectiveName);
            if (!joinPlayer || (joinPlayer.coinBalance || 0) < joinStake) {
              socket.emit("errorMessage", `You need ${joinStake} coins to join this coin match.`);
              return;
            }
          }
          room.black.id = socket.id;
          room.black.name = effectiveName;
          playerColor = "black";
          socket.join(roomId);
          if (!tryStartPlayingRoom(room, socket)) {
            room.black.id = null;
            room.black.name = null;
            playerColor = "white";
            return;
          }
          emitUserNotification(room.white.id, {
            type: "game_join",
            title: "Opponent joined",
            message: `${effectiveName} joined room ${room.id}. Your game is starting!`,
            roomId: room.id,
          });
          emitUserNotification(room.black.id, {
            type: "quick_match",
            title: "Game started",
            message: `Your match in room ${room.id} has begun.`,
            roomId: room.id,
          });
          emitRoomsList();
        } else {
          socket.emit("errorMessage", "This room is full. Create a new match or join another room.");
          return;
        }
      }
    }

    if (authUser && playerColor !== "spectator") {
      const playerRecord = findPlayer(authUser);
      if (playerRecord) {
        playerRecord.lastRoomId = room.id;
        playerRecord.lastColor = playerColor;
        savePlayers(getPlayers().map((p) => (p.username === playerRecord.username ? playerRecord : p)));
        connections.set(playerRecord.username, { username: playerRecord.username, roomId: room.id, color: playerColor });
        persistConnections();
      }
    }

    socket.emit("roomJoined", {
      roomId: room.id,
      playerColor,
      ...getRoomState(room),
    });

    io.to(room.id).emit("roomUpdate", getRoomState(room));
    emitRoomsList();
  });

    socket.on("makeMove", ({ roomId, from, to, promotion }) => {
    const room = rooms.get(roomId);
    if (!room) {
      socket.emit("errorMessage", "Match not found.");
      return;
    }

    // Only assigned players may make moves
    if (room.white.id !== socket.id && room.black.id !== socket.id) {
      socket.emit("errorMessage", "Only players in the match can make moves.");
      return;
    }

    if (room.status !== "playing") {
      socket.emit("errorMessage", "The match is not active yet.");
      return;
    }

    const movingColor = room.chess.turn() === "w" ? "white" : "black";
    const move = room.chess.move({ from, to, promotion: promotion || "q" });
    if (!move) {
      socket.emit("errorMessage", "Illegal move.");
      return;
    }

    const bonus = typeof room.increment === "number" ? room.increment : 0;
    if (movingColor === "white") {
      room.whiteTime += bonus;
    } else {
      room.blackTime += bonus;
    }

    if (room.chess.isCheckmate()) {
      room.status = "finished";
      room.resultText = room.chess.turn() === "w"
        ? `${room.black.name || "Black"} wins by checkmate`
        : `${room.white.name || "White"} wins by checkmate`;
      stopRoomTimer(room);
      saveResult({ roomId: room.id, reason: "checkmate", result: room.resultText, finishedAt: new Date().toISOString(), white: room.white.name, black: room.black.name });
      notifyGameFinished(room);
    }

    io.to(room.id).emit("roomUpdate", getRoomState(room));
  });

  socket.on("resign", ({ roomId }) => {
    const room = rooms.get(roomId);
    if (!room) {
      socket.emit("errorMessage", "Match not found.");
      return;
    }

    const resigningIsWhite = room.white.id === socket.id;
    const resigningIsBlack = room.black.id === socket.id;
    if (!resigningIsWhite && !resigningIsBlack) {
      socket.emit("errorMessage", "Only players in the match can resign.");
      return;
    }

    if (room.status !== "playing") {
      socket.emit("errorMessage", "The match is not active.");
      return;
    }

    const winnerName = resigningIsWhite ? room.black.name || "Black" : room.white.name || "White";
    room.status = "finished";
    room.resultText = `${winnerName} wins by resignation`;
    stopRoomTimer(room);
    saveResult({
      roomId: room.id,
      reason: "resignation",
      result: room.resultText,
      finishedAt: new Date().toISOString(),
      white: room.white.name,
      black: room.black.name,
      pgn: room.chess.pgn(),
    });
    updateRatings(room.white.name, room.black.name, room.resultText);
    notifyGameFinished(room);
    io.to(room.id).emit("roomUpdate", getRoomState(room));
  });

  socket.on("leaveRoom", ({ roomId }) => {
    const room = rooms.get(roomId);
    if (!room) {
      return;
    }

    if (room.white.id === socket.id) {
      room.white.id = null;
    }
    if (room.black.id === socket.id) {
      room.black.id = null;
    }

    if (room.white.id === null && room.black.id === null) {
      stopRoomTimer(room);
      rooms.delete(roomId);
      emitRoomsList();
      return;
    }

    room.status = "waiting";
    stopRoomTimer(room);
    io.to(room.id).emit("roomUpdate", getRoomState(room));
    emitRoomsList();
  });

  socket.on("requestQuickMatch", ({ baseTime = 300, increment = 0, playerName, stakeMode = "ranked", coinStakeAmount }) => {
    const effectiveName = socket.data.user?.username || playerName || `Guest-${socket.id.slice(-4)}`;
    const normalizedStake = stakeMode === "coin" ? "coin" : "ranked";
    const requestedStake = normalizedStake === "coin" ? resolveCoinStake(coinStakeAmount) : 0;
    if (normalizedStake === "coin") {
      if (!socket.data.user?.username) {
        socket.emit("errorMessage", "Sign in to play coin-staked quick matches.");
        return;
      }
      const stakePlayer = findPlayer(socket.data.user.username);
      if (!canPlayCoinStake(stakePlayer)) {
        socket.emit("errorMessage", "Upgrade to Premium to play coin games and earn coins.");
        return;
      }
      if ((stakePlayer.coinBalance || 0) < requestedStake) {
        socket.emit("errorMessage", `You need ${requestedStake} coins for this coin match.`);
        return;
      }
    }
    const waiting = quickMatchQueue.find((entry) => entry.socket.id === socket.id);
    if (waiting) {
      socket.emit("errorMessage", "You are already searching for a match.");
      return;
    }

    const queued = { socket, playerName: effectiveName, baseTime, increment, stakeMode: normalizedStake, coinStakeAmount: requestedStake };
    const opponentIndex = quickMatchQueue.findIndex((entry) =>
      entry.stakeMode === normalizedStake
      && (normalizedStake !== "coin" || resolveCoinStake(entry.coinStakeAmount) === requestedStake),
    );
    if (opponentIndex === -1) {
      quickMatchQueue.push(queued);
      socket.emit("quickMatchQueued", { message: "Searching for an opponent..." });
      return;
    }
    const opponent = quickMatchQueue.splice(opponentIndex, 1)[0];

    const roomId = Math.random().toString(36).slice(2, 8).toUpperCase();
    const whiteFirst = Math.random() < 0.5;
    const whitePlayer = whiteFirst ? queued : opponent;
    const blackPlayer = whiteFirst ? opponent : queued;

    const room = createRoom(roomId, whitePlayer.playerName, baseTime, increment, whitePlayer.socket.id, normalizedStake, requestedStake);
    room.black = { id: blackPlayer.socket.id, name: blackPlayer.playerName };
    if (!tryStartPlayingRoom(room, whitePlayer.socket)) {
      quickMatchQueue.unshift(opponent, queued);
      whitePlayer.socket.emit("errorMessage", `Each player needs ${requestedStake} coins for a coin game.`);
      blackPlayer.socket.emit("errorMessage", `Each player needs ${requestedStake} coins for a coin game.`);
      rooms.delete(roomId);
      return;
    }

    room.white.socket = whitePlayer.socket.id;
    room.black.socket = blackPlayer.socket.id;

    whitePlayer.socket.join(roomId);
    blackPlayer.socket.join(roomId);

    whitePlayer.socket.emit("roomJoined", { roomId: room.id, playerColor: "white", ...getRoomState(room) });
    blackPlayer.socket.emit("roomJoined", { roomId: room.id, playerColor: "black", ...getRoomState(room) });
    emitUserNotification(whitePlayer.socket.id, {
      type: "quick_match",
      title: "Match found",
      message: `You are playing ${blackPlayer.playerName} in room ${room.id}.`,
      roomId: room.id,
    });
    emitUserNotification(blackPlayer.socket.id, {
      type: "quick_match",
      title: "Match found",
      message: `You are playing ${whitePlayer.playerName} in room ${room.id}.`,
      roomId: room.id,
    });
    io.to(room.id).emit("roomUpdate", getRoomState(room));
    emitRoomsList();
  });

  socket.on("cancelQuickMatch", () => {
    const index = quickMatchQueue.findIndex((entry) => entry.socket.id === socket.id);
    if (index !== -1) {
      quickMatchQueue.splice(index, 1);
      socket.emit("quickMatchCanceled", { message: "Quick match search canceled." });
    }
  });

  socket.on("disconnect", () => {
    const queueIndex = quickMatchQueue.findIndex((entry) => entry.socket.id === socket.id);
    if (queueIndex !== -1) {
      quickMatchQueue.splice(queueIndex, 1);
    }
    const room = findRoomBySocket(socket.id);
    if (!room) {
      return;
    }

    if (room.white.id === socket.id) {
      room.white.id = null;
    }
    if (room.black.id === socket.id) {
      room.black.id = null;
    }

    if (room.white.id === null && room.black.id === null) {
      stopRoomTimer(room);
      rooms.delete(room.id);
      emitRoomsList();
      return;
    }

    room.status = "waiting";
    stopRoomTimer(room);
    io.to(room.id).emit("roomUpdate", getRoomState(room));
    emitRoomsList();
  });

  socket.on("reconnectLastRoom", () => {
    if (!socket.data.user?.username) {
      socket.emit("errorMessage", "Authentication required to reconnect.");
      return;
    }
    const record = connections.get(socket.data.user.username);
    if (!record || !record.roomId) {
      socket.emit("errorMessage", "No previous room found.");
      return;
    }
    const room = rooms.get(record.roomId);
    if (!room) {
      socket.emit("errorMessage", "Previous room is no longer available.");
      return;
    }
    const username = socket.data.user.username;
    if (record.color === "white" && !room.white.id) {
      room.white.id = socket.id;
      socket.join(room.id);
    } else if (record.color === "black" && !room.black.id) {
      room.black.id = socket.id;
      socket.join(room.id);
    } else {
      socket.emit("errorMessage", "Unable to reconnect to the previous seat.");
      return;
    }
    socket.emit("roomJoined", { roomId: room.id, playerColor: record.color, ...getRoomState(room) });
    io.to(room.id).emit("roomUpdate", getRoomState(room));
  });

  socket.on("chatMessage", ({ roomId, author, message }) => {
    const payload = { author, message, at: new Date().toISOString() };
    io.to(roomId).emit("chatMessage", payload);
  });
});

function setCorsHeaders(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization");
}

function writeJson(res, statusCode, data) {
  setCorsHeaders(res);
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,Authorization",
  });
  res.end(JSON.stringify(data));
}

function writeNoContent(res) {
  setCorsHeaders(res);
  res.writeHead(204, {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,Authorization",
  });
  res.end();
}

// Simple HTTP endpoint to list rooms
httpServer.on("request", (req, res) => {
  if (res.writableEnded || res.headersSent) {
    return;
  }

  if (req.url && req.url.startsWith("/socket.io")) {
    return;
  }

  const requestUrl = req.url ? req.url.split("?")[0] : "/";
  const safePath = requestUrl === "/" ? "index.html" : requestUrl.replace(/^\/+/, "");
  const filePath = path.join(__dirname, "dist", safePath);
  const ext = path.extname(filePath);
  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    const contentType = {
      '.html': 'text/html',
      '.js': 'application/javascript',
      '.css': 'text/css',
      '.json': 'application/json',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.svg': 'image/svg+xml',
    }[ext] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': contentType });
    res.end(fs.readFileSync(filePath));
    return;
  }

  setCorsHeaders(res);
  if (req.method === "OPTIONS") {
    writeNoContent(res);
    return;
  }

  if (req.method === "GET" && (req.url === "/health" || req.url === "/api/health")) {
    writeJson(res, 200, { status: "ok" });
    return;
  }

  if (req.method === "GET" && req.url === "/rooms") {
    writeJson(res, 200, serializeRooms());
    return;
  }

  if (req.method === "GET" && req.url?.startsWith("/auth/username-available")) {
    const requestUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const validation = validateUsername(requestUrl.searchParams.get("username") || "");
    if (!validation.ok) {
      writeJson(res, 200, { available: false, reason: validation.reason });
      return;
    }
    writeJson(res, 200, {
      available: !isUsernameTaken(validation.username),
      username: validation.username,
      reason: isUsernameTaken(validation.username) ? "username_taken" : null,
    });
    return;
  }

  if (req.method === "POST" && req.url === "/auth/register/send-otp") {
    parseJsonBody(req, async (err, payload) => {
      if (err) {
        writeJson(res, 400, { error: "invalid payload" });
        return;
      }
      const {
        username,
        password,
        phone,
        email,
        fullName,
        agreeToTerms,
        termsVersion,
      } = payload || {};

      if (!username || !password || !phone || !email) {
        writeJson(res, 400, { error: "missing_fields" });
        return;
      }
      if (!agreeToTerms) {
        writeJson(res, 400, { error: "terms_required" });
        return;
      }
      if (!validateEmail(email)) {
        writeJson(res, 400, { error: "invalid_email" });
        return;
      }
      const normalizedPhone = normalizePhone(phone);
      if (!normalizedPhone) {
        writeJson(res, 400, { error: "invalid_phone" });
        return;
      }
      const validation = validateUsername(username);
      if (!validation.ok) {
        writeJson(res, 400, { error: validation.reason });
        return;
      }
      if (isUsernameTaken(validation.username)) {
        writeJson(res, 409, { error: "username_taken" });
        return;
      }
      if (isPhoneTaken(normalizedPhone)) {
        writeJson(res, 409, { error: "phone_taken" });
        return;
      }
      if (isEmailTaken(email)) {
        writeJson(res, 409, { error: "email_taken" });
        return;
      }

      const pending = createPendingVerification({
        username: validation.username,
        password,
        phone: normalizedPhone,
        email,
        fullName,
        agreeToTerms,
        termsVersion,
      });

      if (!pending.ok) {
        writeJson(res, 429, {
          error: pending.error,
          retryAfterSeconds: pending.retryAfterSeconds ?? null,
        });
        return;
      }

      try {
        await sendOtpSms(pending.record.phone, pending.otp);
        const mode = getVerificationMode();
        writeJson(res, 200, {
          pendingId: pending.record.id,
          phoneMasked: maskPhone(pending.record.phone),
          expiresInMinutes: Number(process.env.OTP_EXPIRY_MINUTES) || 10,
          verificationMode: mode,
          devOtp: mode.sms === "dev" ? pending.otp : undefined,
        });
      } catch (sendError) {
        console.error("[auth] send-otp failed:", sendError);
        writeJson(res, 502, { error: "sms_failed" });
      }
    });
    return;
  }

  if (req.method === "POST" && req.url === "/auth/register/verify-otp") {
    parseJsonBody(req, async (err, payload) => {
      if (err) {
        writeJson(res, 400, { error: "invalid payload" });
        return;
      }
      const { pendingId, otp, referredBy } = payload || {};
      if (!pendingId || !otp) {
        writeJson(res, 400, { error: "missing_fields" });
        return;
      }

      const verification = verifyPendingOtp(String(pendingId), String(otp).trim());
      if (!verification.ok) {
        writeJson(res, 400, {
          error: verification.error,
          attemptsLeft: verification.attemptsLeft ?? null,
        });
        return;
      }

      const pending = verification.record;
      if (isUsernameTaken(pending.username) || isPhoneTaken(pending.phone) || isEmailTaken(pending.email)) {
        writeJson(res, 409, { error: "account_conflict" });
        return;
      }

      const nowIso = new Date().toISOString();
      const user = createPlayer(pending.username, "", "player", {
        passwordHash: pending.passwordHash,
        termsAcceptedAt: nowIso,
        termsVersion: pending.termsVersion,
        fullName: pending.fullName,
        email: pending.email,
        phone: pending.phone,
        phoneVerifiedAt: nowIso,
        emailVerifiedAt: nowIso,
        referredBy: referredBy || pending.referredBy || "",
      });

      if (!user) {
        writeJson(res, 409, { error: "username_taken" });
        return;
      }

      const welcome = await sendWelcomeMessages({
        phone: pending.phone,
        email: pending.email,
        fullName: pending.fullName,
        username: pending.username,
      });

      const token = generateToken(user);
      writeJson(res, 201, {
        token,
        ...serializeAuthUser(user),
        welcomeSent: {
          sms: Boolean(welcome.sms?.sent),
          email: Boolean(welcome.email?.sent),
        },
        message: `Welcome to ONECHESS! A confirmation was sent to your mobile and email.`,
      });
    });
    return;
  }

  if (req.method === "POST" && req.url === "/auth/register") {
    parseJsonBody(req, (err, payload) => {
      if (err) {
        writeJson(res, 400, { error: "invalid payload" });
        return;
      }
      const { username, password, agreeToTerms, termsVersion, referredBy } = payload;
      if (!username || !password || typeof username !== "string" || typeof password !== "string") {
        writeJson(res, 400, { error: "username and password are required" });
        return;
      }
      if (!agreeToTerms) {
        writeJson(res, 400, { error: "terms_required" });
        return;
      }
      const validation = validateUsername(username);
      if (!validation.ok) {
        writeJson(res, 400, { error: validation.reason });
        return;
      }
      const user = createPlayer(validation.username, password, "player", {
        termsAcceptedAt: new Date().toISOString(),
        termsVersion: String(termsVersion || "1.0"),
        referredBy: referredBy || "",
      });
      if (!user) {
        writeJson(res, 409, { error: "username already exists" });
        return;
      }
      const token = generateToken(user);
      writeJson(res, 201, { token, ...serializeAuthUser(user) });
    });
    return;
  }

  if (req.method === "POST" && req.url === "/auth/login") {
    parseJsonBody(req, (err, payload) => {
      if (err) {
        writeJson(res, 400, { error: "invalid payload" });
        return;
      }
      const { username, password } = payload;
      if (!username || !password || typeof username !== "string" || typeof password !== "string") {
        writeJson(res, 400, { error: "username and password are required" });
        return;
      }
      const user = findPlayer(username.trim());
      if (!user || !bcrypt.compareSync(password, user.passwordHash)) {
        writeJson(res, 401, { error: "invalid credentials" });
        return;
      }
      const token = generateToken(user);
      writeJson(res, 200, { token, ...serializeAuthUser(user) });
    });
    return;
  }

  if (req.method === "GET" && req.url === "/auth/me") {
    const payload = getAuthPayload(req);
    if (!payload || typeof payload !== "object") {
      writeJson(res, 401, { error: "unauthorized" });
      return;
    }
    const user = findPlayer(payload.username);
    if (!user) {
      writeJson(res, 404, { error: "user_not_found" });
      return;
    }
    writeJson(res, 200, serializeAuthUser(user));
    return;
  }

  if (req.method === "GET" && req.url === "/player/history") {
    const payload = getAuthPayload(req);
    if (!payload || typeof payload !== "object") {
      writeJson(res, 401, { error: "unauthorized" });
      return;
    }
    const username = payload.username;
    const needle = String(username || "").toLowerCase();
    const results = loadResults()
      .filter((game) => {
        if (game.white === username || game.black === username) return true;
        const result = typeof game.result === "string" ? game.result.toLowerCase() : "";
        return needle && result.includes(needle);
      })
      .sort((a, b) => {
        const aTime = a.finishedAt ? new Date(a.finishedAt).getTime() : 0;
        const bTime = b.finishedAt ? new Date(b.finishedAt).getTime() : 0;
        return bTime - aTime;
      });
    writeJson(res, 200, results);
    return;
  }

  if (req.method === "POST" && req.url === "/player/game-result") {
    const payload = getAuthPayload(req);
    if (!payload || typeof payload !== "object") {
      writeJson(res, 401, { error: "unauthorized" });
      return;
    }
    parseJsonBody(req, (err, body) => {
      if (err || !body || typeof body !== "object") {
        writeJson(res, 400, { error: "invalid payload" });
        return;
      }
      const username = payload.username;
      const result = typeof body.result === "string" ? body.result.trim() : "";
      if (!result) {
        writeJson(res, 400, { error: "result required" });
        return;
      }
      const entry = {
        roomId: typeof body.roomId === "string" ? body.roomId : `client-${Date.now()}`,
        reason: typeof body.reason === "string" ? body.reason : "client",
        result,
        finishedAt: typeof body.finishedAt === "string" ? body.finishedAt : new Date().toISOString(),
        white: typeof body.white === "string" ? body.white : username,
        black: typeof body.black === "string" ? body.black : "Opponent",
        timeControl: typeof body.timeControl === "string" ? body.timeControl : undefined,
        pgn: typeof body.pgn === "string" ? body.pgn : undefined,
      };
      const existing = loadResults();
      const duplicate = existing.some(
        (game) => game.roomId === entry.roomId && game.result === entry.result,
      );
      if (!duplicate) {
        saveResult(entry);
        if (entry.white && entry.black) {
          updateRatings(entry.white, entry.black, entry.result);
        }
      }
      writeJson(res, 200, { ok: true, entry });
    });
    return;
  }

  if (req.method === "GET" && req.url === "/ratings") {
    const payload = getAuthPayload(req);
    if (!payload || typeof payload !== "object") {
      writeJson(res, 401, { error: "unauthorized" });
      return;
    }
    const username = payload.username;
    const rating = getRating(username);
    writeJson(res, 200, { rating });
    return;
  }

  if (req.url && req.url.startsWith("/organizer/")) {
    const authPayload = requireOrganizer(req, res);
    if (!authPayload) {
      return;
    }

    if (req.method === "POST" && req.url === "/organizer/start-round") {
      parseJsonBody(req, (err, payload) => {
        if (err) {
          writeJson(res, 400, { error: "invalid payload" });
          return;
        }

        let players = Array.isArray(payload.players) ? payload.players.filter((p) => typeof p === "string") : [];
        const baseTime = typeof payload.baseTime === "number" ? payload.baseTime : 300;
        const mode = payload.mode || "sequential";

        players = players.map((p) => p.trim()).filter(Boolean);

        if (mode === "random") {
          for (let i = players.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [players[i], players[j]] = [players[j], players[i]];
          }
        }

        const results = loadResults();
        const scores = {};
        const playedPairs = new Set();
        const byeHistory = new Map();

        for (const r of results) {
          if (r.white && r.black) {
            const key = `${r.white}::${r.black}`;
            playedPairs.add(key);
            playedPairs.add(`${r.black}::${r.white}`);
          }
          if (r.white && !r.black) {
            byeHistory.set(r.white, (byeHistory.get(r.white) || 0) + 1);
          }
          if (r.black && !r.white) {
            byeHistory.set(r.black, (byeHistory.get(r.black) || 0) + 1);
          }
          if (r.result && typeof r.result === "string" && r.white && r.black) {
            const w = r.white;
            const b = r.black;
            if (r.result.includes(w) && !r.result.includes("draw")) {
              scores[w] = (scores[w] || 0) + 1;
              scores[b] = (scores[b] || 0) + 0;
            } else if (r.result.includes(b) && !r.result.includes("draw")) {
              scores[b] = (scores[b] || 0) + 1;
              scores[w] = (scores[w] || 0) + 0;
            } else {
              scores[w] = (scores[w] || 0) + 0.5;
              scores[b] = (scores[b] || 0) + 0.5;
            }
          }
        }

        const sortedPlayers = [...players].sort((a, b) => {
          const scoreDiff = (scores[b] || 0) - (scores[a] || 0);
          if (scoreDiff !== 0) return scoreDiff;
          return a.localeCompare(b);
        });

        const created = [];
        const used = new Set();

        const assignBye = () => {
          const candidates = [...sortedPlayers].filter((player) => !used.has(player));
          candidates.sort((a, b) => {
            const aBye = byeHistory.get(a) || 0;
            const bBye = byeHistory.get(b) || 0;
            if (aBye !== bBye) return aBye - bBye;
            return (scores[a] || 0) - (scores[b] || 0);
          });
          return candidates[0] || null;
        };

        if (mode === "swiss" && sortedPlayers.length % 2 === 1) {
          const byePlayer = assignBye();
          if (byePlayer) {
            used.add(byePlayer);
            const rid = Math.random().toString(36).slice(2, 8).toUpperCase();
            const room = createRoom(rid, byePlayer, baseTime, null);
            room.black.name = "BYE";
            room.status = "finished";
            room.resultText = `${byePlayer} receives a bye`;
            rooms.set(rid, room);
            created.push({ roomId: rid, white: byePlayer, black: null, bye: true });
          }
        }

        const pairPlayer = (player) => {
          const candidates = sortedPlayers.filter((opponent) => opponent !== player && !used.has(opponent));
          candidates.sort((a, b) => {
            const aScore = scores[a] || 0;
            const bScore = scores[b] || 0;
            if (aScore !== bScore) return Math.abs((scores[player] || 0) - aScore) - Math.abs((scores[player] || 0) - bScore);
            return a.localeCompare(b);
          });
          const opponent = candidates.find((opponent) => !playedPairs.has(`${player}::${opponent}`));
          return opponent || candidates[0] || null;
        };

        for (const player of sortedPlayers) {
          if (used.has(player)) continue;
          const opponent = pairPlayer(player);
          if (!opponent) {
            used.add(player);
            const rid = Math.random().toString(36).slice(2, 8).toUpperCase();
            const room = createRoom(rid, player, baseTime, null);
            room.black.name = "BYE";
            room.status = "finished";
            room.resultText = `${player} receives a bye`;
            rooms.set(rid, room);
            created.push({ roomId: rid, white: player, black: null, bye: true });
            continue;
          }
          used.add(player);
          used.add(opponent);
          const rid = Math.random().toString(36).slice(2, 8).toUpperCase();
          const room = createRoom(rid, player, baseTime, null);
          room.black.name = opponent;
          rooms.set(rid, room);
          created.push({ roomId: rid, white: player, black: opponent });
        }

        if (mode !== "swiss") {
          const pairs = [];
          for (let i = 0; i < players.length; i += 2) {
            const a = players[i];
            const b = players[i + 1] || null;
            pairs.push([a, b]);
          }
          created.length = 0;
          for (const [a, b] of pairs) {
            const rid = Math.random().toString(36).slice(2, 8).toUpperCase();
            const room = createRoom(rid, a || "Player", baseTime, null);
            if (b) {
              room.black.name = b;
            }
            rooms.set(rid, room);
            created.push({ roomId: rid, white: a, black: b });
          }
        }

        emitRoomsList();
        writeJson(res, 200, { created });
      });
      return;
    }

    if (req.method === "POST" && req.url === "/organizer/stop-round") {
      parseJsonBody(req, (err, payload) => {
        if (err) {
          writeJson(res, 400, { error: "invalid payload" });
          return;
        }
        const roomIds = Array.isArray(payload.roomIds) ? payload.roomIds : [];
        for (const rid of roomIds) {
          const room = rooms.get(rid);
          if (!room) continue;
          room.status = "finished";
          room.resultText = "Stopped by organizer";
          stopRoomTimer(room);
          saveResult({ roomId: room.id, reason: "stopped", result: room.resultText, finishedAt: new Date().toISOString(), white: room.white.name, black: room.black.name });
          io.to(room.id).emit("roomUpdate", getRoomState(room));
        }
        emitRoomsList();
        writeJson(res, 200, { stopped: roomIds });
      });
      return;
    }

    if (req.method === "GET" && req.url === "/organizer/results") {
      const results = loadResults();
      writeJson(res, 200, results);
      return;
    }

    if (req.method === "GET" && req.url === "/organizer/dashboard") {
      const data = {
        rooms: Array.from(rooms.values()).map((r) => ({ id: r.id, status: r.status, white: r.white.name, black: r.black.name, fen: r.chess.fen(), whiteTime: r.whiteTime, blackTime: r.blackTime })),
        results: loadResults(),
      };
      writeJson(res, 200, data);
      return;
    }

    if (req.method === "GET" && req.url === "/organizer/printable") {
      const rows = Array.from(rooms.values())
        .map((r) => `<tr><td>${r.id}</td><td>${r.white.name || ""}</td><td>${r.black.name || ""}</td><td>${r.status}</td></tr>`)
        .join("");
      const html = `<!doctype html><html><head><meta charset="utf-8"><title>Pairings</title></head><body><h1>Pairings</h1><table border="1" cellspacing="0" cellpadding="6"><thead><tr><th>Room</th><th>White</th><th>Black</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table></body></html>`;
      setCorsHeaders(res);
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(html);
      return;
    }
  }

  if (req.method === "GET" && req.headers.accept && req.headers.accept.includes("text/html")) {
    const indexPath = path.join(__dirname, "dist", "index.html");
    if (fs.existsSync(indexPath)) {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(fs.readFileSync(indexPath));
      return;
    }
  }

  if (requestUrl.startsWith("/api/")) {
    return;
  }

  // allow other requests to pass through (e.g. socket.io)
});

ensureOrganizerAccount();
const PORT = process.env.PORT || 4000;
httpServer.on("error", (error) => {
  console.error("HTTP server error:", error);
});

process.on("uncaughtException", (error) => {
  console.error("Uncaught exception:", error);
});

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled promise rejection:", reason);
});

// Graceful shutdown for Render and container environments
function gracefulShutdown(signal) {
  console.log(`Received ${signal}, shutting down gracefully.`);
  try {
    // stop accepting new connections
    httpServer.close(() => {
      console.log('HTTP server closed.');
      try {
        io.close(() => {
          console.log('Socket.IO closed.');
          persistConnections();
          process.exit(0);
        });
      } catch (e) {
        console.error('Error closing Socket.IO:', e);
        persistConnections();
        process.exit(1);
      }
    });
    // force exit after timeout
    setTimeout(() => {
      console.error('Shutdown timed out, forcing exit.');
      persistConnections();
      process.exit(1);
    }, 10000).unref();
  } catch (e) {
    console.error('Error during graceful shutdown:', e);
    persistConnections();
    process.exit(1);
  }
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

httpServer.listen(PORT, "0.0.0.0", async () => {
  console.log(`Multiplayer server running on port ${PORT}`);
  console.log(`Billing mode: ${getBillingMode()}${isStripeCheckoutConfigured() ? " (Stripe Checkout enabled)" : " (demo activation)"}`);
  try {
    const puzzleStats = getPuzzleLibraryStats();
    if (puzzleStats.ready) {
      console.log(`Puzzle DB ready: ${puzzleStats.total.toLocaleString()} puzzles`);
    } else {
      console.warn("Puzzle DB missing — run: npm run import-puzzles");
    }
  } catch (err) {
    console.warn("Puzzle DB check failed:", err?.message || err);
  }
  if (isStripeCheckoutConfigured() && !process.env.STRIPE_WEBHOOK_SECRET) {
    console.warn("STRIPE_WEBHOOK_SECRET not set — run: npm run stripe:listen");
  }
  leaderboardService = createLeaderboardService({
    ratingsPath: RATINGS_PATH,
    resultsPath: RESULTS_PATH,
  });
  leaderboardService.startBackgroundRefresh();
  const stockfishPath = getStockfishPath();
  if (!stockfishPath) {
    console.error("Stockfish not found. AI will not work until you install it:");
    console.error("  npm run setup-stockfish:windows   (Windows)");
    console.error("  npm run setup-stockfish:unix      (macOS/Linux)");
    return;
  }
  const version = await queryStockfishVersion(stockfishPath);
  console.log(`AI engine: ${version || "ONECHESS"} (${stockfishPath})`);
  positionEngine.analyzeMultiPv(stockfishPath, [], 80, 3).catch((error) => {
    console.warn("Engine warm-up skipped:", error?.message || error);
  });
});
