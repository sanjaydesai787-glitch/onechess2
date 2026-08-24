/**
 * Offline India tournament tickets.
 * Rate: 100 ONECHESS coins = 1 ticket = 100 coin entry discount.
 */

export const TICKET_COIN_COST = 100;
export const TICKET_DISCOUNT_COINS = 100;
/** @deprecated Use TICKET_DISCOUNT_COINS */
export const TICKET_INR_VALUE = TICKET_DISCOUNT_COINS;

function makeCode(username, id) {
  const safeUser = String(username || "player")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 10);
  return `OC-${safeUser}-${String(id).slice(-6).toUpperCase()}`;
}

export function ensureTicketFields(player) {
  return {
    ...player,
    ticketBalance: typeof player.ticketBalance === "number" ? player.ticketBalance : 0,
    ticketLifetimeConverted: typeof player.ticketLifetimeConverted === "number"
      ? player.ticketLifetimeConverted
      : 0,
    ticketLifetimeRedeemed: typeof player.ticketLifetimeRedeemed === "number"
      ? player.ticketLifetimeRedeemed
      : 0,
    ticketRedemptions: Array.isArray(player.ticketRedemptions) ? player.ticketRedemptions : [],
  };
}

/**
 * Convert coins into tournament tickets (100 coins = 100 coin discount ticket).
 */
export function convertCoinsToTickets(player, quantity = 1) {
  const p = ensureTicketFields(player);
  const qty = Math.max(1, Math.min(50, Math.floor(Number(quantity) || 1)));
  const cost = qty * TICKET_COIN_COST;
  const balance = typeof p.coinBalance === "number" ? p.coinBalance : 0;

  if (balance < cost) {
    return {
      ok: false,
      error: "insufficient_coins",
      player: p,
      needed: cost,
      have: balance,
    };
  }

  return {
    ok: true,
    player: {
      ...p,
      coinBalance: balance - cost,
      coinLifetimeSpent: (p.coinLifetimeSpent || 0) + cost,
      ticketBalance: p.ticketBalance + qty,
      ticketLifetimeConverted: p.ticketLifetimeConverted + qty,
    },
    ticketsAdded: qty,
    coinsSpent: cost,
    discountCoins: qty * TICKET_DISCOUNT_COINS,
    inrValue: qty * TICKET_DISCOUNT_COINS,
  };
}

/**
 * Redeem tickets against an India offline tournament as a coin discount voucher.
 */
export function redeemTicketsForTournament(player, {
  tournamentId,
  tournamentName,
  quantity = 1,
} = {}) {
  const p = ensureTicketFields(player);
  const qty = Math.max(1, Math.min(20, Math.floor(Number(quantity) || 1)));
  const tnr = String(tournamentId || "").trim();
  const name = String(tournamentName || "").trim() || "Offline tournament";

  if (!tnr) {
    return { ok: false, error: "tournament_required", player: p };
  }
  if (p.ticketBalance < qty) {
    return {
      ok: false,
      error: "insufficient_tickets",
      player: p,
      needed: qty,
      have: p.ticketBalance,
    };
  }

  const already = p.ticketRedemptions.some(
    (row) => row.tournamentId === tnr && row.status === "active",
  );
  if (already) {
    return { ok: false, error: "already_redeemed", player: p };
  }

  const id = `tr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  const redemption = {
    id,
    code: makeCode(p.username, id),
    tournamentId: tnr,
    tournamentName: name,
    ticketsUsed: qty,
    discountCoins: qty * TICKET_DISCOUNT_COINS,
    discountInr: qty * TICKET_DISCOUNT_COINS,
    status: "active",
    createdAt: new Date().toISOString(),
  };

  return {
    ok: true,
    player: {
      ...p,
      ticketBalance: p.ticketBalance - qty,
      ticketLifetimeRedeemed: p.ticketLifetimeRedeemed + qty,
      ticketRedemptions: [redemption, ...p.ticketRedemptions].slice(0, 100),
    },
    redemption,
  };
}

export function getActiveRedemption(player, tournamentId) {
  const p = ensureTicketFields(player);
  const tnr = String(tournamentId || "").trim();
  return p.ticketRedemptions.find((row) => row.tournamentId === tnr && row.status === "active") || null;
}
