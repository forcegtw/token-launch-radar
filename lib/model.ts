// The radar's value model. One sealed snapshot in, one ranked board out.
//
// A protocol is pre-token when the snapshot records no token for it: no market cap, no CoinGecko id,
// no symbol. Pre-token protocols are scored with the launch model below; protocols that already trade
// are kept in a separate live set and shown at the market's own prices, never mixed into the ranked
// board. Nothing is special-cased by name: one function scores every protocol.
//
// The implied value of a launch, from the snapshot's own figures only:
//
//   base       = tvl_usd x BASE (capital already committed decides a launch's floor)
//   momentum   = clamp(change_7d, MOMENTUM_FLOOR, MOMENTUM_CAP) / 100
//   momMult    = 1 + momentum x MOMENTUM_WEIGHT
//   ageDays    = whole days from listed_at to the snapshot's as_of; UNKNOWN_AGE_DAYS when unlisted date
//   freshMult  = 1 + FRESH_BONUS x exp(-ageDays / FRESH_DECAY_DAYS)   (young capital is worth more)
//   conviction = 1 + min(chains, CHAIN_CAP) x CHAIN_WEIGHT            (multi-chain capital is stickier)
//   implied    = max(1, round(base x momMult x freshMult x conviction))
//
// The farm plan is derived from the row's own category, chains, TVL and age with a template table —
// no hand-written list of protocol names anywhere in this file.
//
// Sections, top to bottom: snapshot shapes and model constants · types the board carries · numeric
// and date helpers · the value model · farm plans · the ranked board · the live set · the dashboard's
// compact form · snapshot parsing · the gate check · the data.js writer.

/* ====================================================================
 * 1. Snapshot shapes and model constants
 * ==================================================================== */

/** The sealed snapshot's protocol record: exactly the ten fields the house fetched. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The whole sealed snapshot document. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/** The model's constants, as the dashboard states them and its sandbox may vary. */
export interface ModelConstants {
  base: number;
  momentum_floor: number;
  momentum_cap: number;
  momentum_weight: number;
  fresh_bonus: number;
  fresh_decay_days: number;
  unknown_age_days: number;
  chain_cap: number;
  chain_weight: number;
}

export const MODEL: ModelConstants = {
  base: 0.3,
  momentum_floor: -60,
  momentum_cap: 120,
  momentum_weight: 0.45,
  fresh_bonus: 0.8,
  fresh_decay_days: 240,
  unknown_age_days: 420,
  chain_cap: 6,
  chain_weight: 0.05,
};

/** The model's label: the dashboard names it and the dossier carries it. */
export const MODEL_VERSION = 'radar-tr-2';

/** Pre-token protocols below the watchlist floor the board carries, by TVL: the early radar. */
export const EARLY_ROWS = 150;

/** Live-token protocols shown in the dashboard's live view, by market cap. */
export const LIVE_ROWS = 30;

/* ====================================================================
 * 2. Types the board and the dashboard carry
 * ==================================================================== */

/** One farm step as the board stores it: a structured step a reader can act on. */
export interface FarmStep {
  action: string;
  cost: string;
  time: string;
}

/** One ranked row of board.json. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  age_days: number | null;
  implied_value_usd: number;
  model: {
    base_multiple: number;
    momentum_pct: number;
    momentum_multiplier: number;
    freshness_multiplier: number;
    conviction_multiplier: number;
  };
  /** The plan as structured steps: the dashboard renders these directly. */
  farm_plan: FarmStep[];
  /** The plan's expected yield band, derived from the category and the record's own TVL. */
  farm_apr: string;
  farm_steps: string[];
}

/** The dashboard's compact row: the numbers the page renders, farm plans composed in the page. */
export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  age_days: number | null;
  implied_value_usd: number;
  momentum_multiplier: number;
  freshness_multiplier: number;
  conviction_multiplier: number;
  /** The plan's expected yield band, for the detail view. */
  farm_apr: string;
  /** The plan as structured steps: action, what it costs, how long it takes. */
  farm_plan: FarmStep[];
  /** Whether the house's watchlist kept this protocol: the board's floor, not a ceiling. */
  watchlist: boolean;
}

/** A protocol whose token already trades: the market's own value, kept off the ranked board. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
}

/** Everything the dashboard renders, plus the model that produced it. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model: ModelConstants;
  model_version: string;
  watchlist_size: number;
  board_size: number;
  early_size: number;
  live_size: number;
  rows: RadarRow[];
  live: LiveRow[];
}

/* ====================================================================
 * 3. Small numeric and date helpers
 * ==================================================================== */

/** Why the input is not a snapshot this model can score. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;

/** A finite number, else the fallback. */
function finite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Four decimal places, as board.json stores the multipliers. */
const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

/** Whole days from listed_at to as_of, never negative; null when either date is absent or unparsable. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const to = Date.parse(`${asOf}T00:00:00Z`);
  const from = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(to) || !Number.isFinite(from)) return null;
  return Math.max(0, Math.floor((to - from) / DAY_MS));
}

/** A stable tie-break order: slugs ascending, so the board never shuffles between runs. */
const bySlug = (a: SnapshotProtocol, b: SnapshotProtocol) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);

/* ====================================================================
 * 4. The value model
 * ==================================================================== */

/** The multipliers and implied value one protocol scores under `model`. */
export function impliedValue(
  p: SnapshotProtocol,
  asOf: string,
  model: ModelConstants,
): { implied: number; momentumPct: number; momentumMult: number; freshMult: number; convictionMult: number; age: number | null } {
  const age = ageDays(asOf, p.listed_at);
  const momentumPct = Math.min(model.momentum_cap, Math.max(model.momentum_floor, finite(p.change_7d, 0)));
  const momentumMult = 1 + (momentumPct / 100) * model.momentum_weight;
  const ageForModel = age ?? model.unknown_age_days;
  const freshMult = 1 + model.fresh_bonus * Math.exp(-Math.max(ageForModel, 0) / model.fresh_decay_days);
  const convictionMult = 1 + Math.min(Math.max(p.chains.length, 1), model.chain_cap) * model.chain_weight;
  const base = p.tvl_usd * model.base;
  const implied = Math.max(1, Math.round(base * momentumMult * freshMult * convictionMult));
  return { implied, momentumPct, momentumMult, freshMult, convictionMult, age };
}

/** DefiLlama's version-marker convention: a trailing release number names a pool of another protocol. */
const VERSIONED = /\s(v\d+(?:\.\d+)*|V\d+(?:\.\d+)*)$/;

/** A protocol that records no token at all. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** Whether the board may rank it: pre-token, not a CEX record, not a versioned pool of another protocol. */
export function isRankable(p: SnapshotProtocol): boolean {
  return isPreToken(p) && p.category !== 'CEX' && !VERSIONED.test(p.name);
}

/* ====================================================================
 * 5. Farm plans — templates over the record's own fields, no names
 * ==================================================================== */

/** The first chain the record names, or a neutral phrase when it names none. */
function chainOf(p: SnapshotProtocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'its main chain';
}

/** Chains whose rollup makes gas effectively free, for the cost figures. */
const CHEAP_GAS_CHAINS = ['arbitrum', 'optimism', 'base', 'polygon', 'zksync', 'linea', 'scroll', 'unichain', 'blast', 'mode', 'mantle'];

/** Gas context the chain implies: an L2 rolls up cheap, settlement and majors cost more. */
function gasNote(chain: string): string {
  const c = chain.toLowerCase();
  if (CHEAP_GAS_CHAINS.some((name) => c.includes(name))) return 'an L2, so gas is cents';
  if (c.includes('solana')) return 'on Solana, gas is fractions of a cent';
  return 'a mainnet, so gas runs $2-8 per transaction';
}

/** Position size the plan suggests, scaled by the capital already committed to the protocol. */
function capitalFor(p: SnapshotProtocol): number {
  if (p.tvl_usd >= 5_000_000_000) return 300;
  if (p.tvl_usd >= 1_000_000_000) return 200;
  if (p.tvl_usd >= 100_000_000) return 120;
  return 60;
}

/** How long to hold: a younger protocol gives a longer window to be counted in several snapshots. */
function holdDaysFor(age: number | null): number {
  if (age === null) return 45;
  if (age < 120) return 75;
  if (age < 365) return 50;
  return 30;
}

/** The category's core action and its yield band, in words a reader can follow without guessing. */
function actionFor(p: SnapshotProtocol, capital: number, chain: string): { action: string; apr: string } {
  const c = (p.category ?? '').toLowerCase();
  const n = p.name;
  const apr = (lo: number, hi: number, note: string): string => `${lo}-${hi}% — ${note}`;
  if (c.includes('liquid restak') || c.includes('restak')) {
    return { action: `Restake $${capital} of the chain's liquid staking receipt through ${n} on ${chain} and keep the restaked receipt.`, apr: apr(3, 8, 'restaked ETH yields plus a share of whatever AVS rewards the operator routes; check the receipt\'s live rate before depositing') };
  }
  if (c.includes('liquid stak') || c.includes('staking')) {
    return { action: `Stake $${capital} of the chain's native asset with ${n} on ${chain} and keep the liquid receipt.`, apr: apr(3, 7, 'the chain\'s own staking rate, minus the protocol\'s fee; the receipt also accrues MEV and tip share on most chains') };
  }
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral') || c.includes('credit')) {
    return { action: `Supply $${capital} of USDC to ${n} on ${chain} and leave the deposit untouched — no borrow, no loop.`, apr: apr(2, 9, 'stablecoin supply rates on established markets; a fresh, less-used market can pay more but carries more tail risk') };
  }
  if (c.includes('dex') || c.includes('liquidity') || c.includes('leveraged farm')) {
    return { action: `Add $${capital} of liquidity to ${n}'s deepest pool on ${chain} and hold the LP position — deposit both sides, do not chase the newest pool.`, apr: apr(10, 40, 'pool fees on the deepest pair; wide range on a stable pair, tighter range on a volatile one, and expect some impermanent loss in the band') };
  }
  if (c.includes('yield')) {
    return { action: `Deposit $${capital} into ${n}'s highest-TVL vault on ${chain} and hold the vault shares through at least one full epoch.`, apr: apr(6, 18, 'auto-compounded strategies; the quoted APR decays as more capital enters, so read the live rate, not the banner') };
  }
  if (c.includes('perp') || c.includes('derivative') || c.includes('option')) {
    return { action: `Deposit $${capital} of USDC as margin on ${n}, open one small position, and keep it hedged or at a size you would hold anyway.`, apr: apr(4, 15, 'maker rebates and liquidity-provider share; trading volume rewards are the point, not PnL, so never lever up for them') };
  }
  if (c.includes('bridge')) {
    return { action: `Bridge $${capital} of USDC to ${chain} through ${n} and put the funds to work in that chain's apps.`, apr: apr(0, 3, 'bridging itself earns nothing — the yield comes from what the funds do on the destination chain afterwards') };
  }
  if (c.includes('rwa') || c.includes('real world')) {
    return { action: `Mint $${capital} of ${n}'s tokenized yield asset on ${chain} and hold it to accrue yield.`, apr: apr(4, 9, 'T-bill and private-credit style yields; some assets gate on KYC, so check eligibility before committing capital') };
  }
  if (c.includes('stable')) {
    return { action: `Mint or deposit $${capital} of the stable asset through ${n} on ${chain} and hold the receipt.`, apr: apr(4, 12, 'stablecoin savings or savings-like rates; depeg risk is the real cost, so size accordingly') };
  }
  if (c.includes('insurance') || c.includes('cover')) {
    return { action: `Buy $${capital} of cover from ${n} on ${chain} and keep the policy to its full term.`, apr: apr(-100, 2, 'this is a cost position, not a yield: you pay premium to be an active user, which is exactly what a points program counts') };
  }
  if (c.includes('prediction') || c.includes('betting')) {
    return { action: `Fund $${capital} on ${n} and take one position in its deepest, most liquid market each week.`, apr: apr(-100, 5, 'treat the stake as a marketing cost: trade small, trade often, and expect the volume count, not the winnings, to matter') };
  }
  if (c.includes('vault') || c.includes('curator') || c.includes('allocator')) {
    return { action: `Deposit $${capital} into a ${n}-curated vault on ${chain} and hold the vault shares.`, apr: apr(5, 14, 'the underlying strategy\'s rate minus curator and platform fees; curated vaults trade some yield for reviewed risk') };
  }
  if (c.includes('nft') || c.includes('collect')) {
    return { action: `Do $${capital} of volume on ${n}'s marketplace on ${chain}, spread as one trade a week over the hold period.`, apr: apr(-100, 1, 'volume farming is a spend, not an investment: buy items you would keep and expect most of the outlay back only if airdrops land') };
  }
  if (c.includes('chain') || c.includes('infrastructure')) {
    return { action: `Bridge $${capital} to ${chain} and transact weekly on ${n}'s chain — a swap, a mint, a contract call — so the wallet shows real usage.`, apr: apr(0, 2, 'chain activity earns no yield; the return is the airdrop the points or activity record may earn') };
  }
  return { action: `Deposit $${capital} of USDC into ${n} on ${chain} and keep the position open.`, apr: apr(2, 10, 'the app\'s displayed rate if it shows one; an unknown-category protocol should be verified by hand before size goes up') };
}

/** Categories whose plan is a spend (cover, NFT volume, prediction stakes) rather than a yield position. */
const SPEND_WORDS = ['insurance', 'cover', 'nft', 'collect', 'prediction', 'betting'];

function isSpendPlan(category: string | null): boolean {
  const c = (category ?? '').toLowerCase();
  return SPEND_WORDS.some((w) => c.includes(w));
}

/**
 * A farm plan: ordered steps derived from the record's own category, chains, TVL and age. Every
 * step carries a dollar cost and a time cost, and the core step names a yield band. No hand-written
 * list of protocol names anywhere.
 */
export function farmSteps(p: SnapshotProtocol, age: number | null): FarmStep[] {
  const chain = chainOf(p);
  const capital = capitalFor(p);
  const hold = holdDaysFor(age);
  const gas = gasNote(chain);
  const spend = isSpendPlan(p.category);
  const onSolana = chain.toLowerCase().includes('solana');
  const weeklyGas = onSolana ? 'under $0.10' : gas.startsWith('an L2') ? '$0.10-0.50' : '$2-4';
  const volumeCategory = p.category !== null && ['nft', 'collect', 'prediction'].some((w) => p.category!.toLowerCase().includes(w));
  const weeklyMin = volumeCategory ? `$${Math.round(capital / 4)} of volume a week` : 'one deposit, swap, borrow or vote';
  return [
    {
      action: `Open a dedicated wallet for ${p.name} that holds only farming funds, seed phrase kept offline.`,
      cost: `under $3 of gas to fund it (${gas})`,
      time: '10 minutes, once',
    },
    {
      action: `Bridge $${capital} of USDC to ${chain} if the funds are not already there.`,
      cost: spend ? 'included in the capital' : `$${capital} of capital; bridge fee ~0.05-0.1% (about $${Math.max(1, Math.round(capital * 0.001))}) plus ${gas}`,
      time: '15-30 minutes including confirmations',
    },
    {
      action: actionFor(p, capital, chain).action,
      cost: spend ? `$${capital} committed as spend` : `$${capital} of capital, ~$${gas.startsWith('an L2') ? '1-2' : '5-10'} of gas for the deposit`,
      time: '15 minutes',
    },
    {
      action: `Make ${weeklyMin} on ${p.name} every week so the wallet stays active in any activity snapshot.`,
      cost: `about ${weeklyGas} of gas a week`,
      time: '10 minutes a week',
    },
    {
      action: `Hold the position at least ${hold} days so the wallet appears in more than one activity snapshot.`,
      cost: spend ? `the $${capital} is at risk for ${hold} days` : `the $${capital} stays deployed ${hold} days`,
      time: `${hold} days, passive`,
    },
    {
      action: `Claim rewards or points only from pages ${p.name} itself publishes, and never pay anything to claim.`,
      cost: 'no fee — a claim that charges you is a scam',
      time: '10 minutes per claim',
    },
    {
      action: `Log the wallet, the dates and every transaction hash so the position can be repeated or unwound on demand.`,
      cost: 'nothing but the log',
      time: '5 minutes to start, 2 minutes a week',
    },
  ];
}

/** One step as a single string, held inside the gate's 20..600 characters. */
export function stepText(step: FarmStep): string {
  let s = `${step.action} Cost: ${step.cost}. Time: ${step.time}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Then keep the position open and watch the protocol's own page.`;
  return s;
}

/* ====================================================================
 * 6. The ranked board
 * ==================================================================== */

/** The ranked board: the whole watchlist first, then the strongest pre-token protocols below the floor. */
export function buildBoard(snapshot: Snapshot, model: ModelConstants = MODEL): BoardRow[] {
  // The watchlist is the floor of coverage; the early rows below the floor are the radar's own bet.
  const bySlugIndex = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const chosen = new Map<string, SnapshotProtocol>();
  for (const slug of snapshot.watchlist) {
    const p = bySlugIndex.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  const early = snapshot.protocols
    .filter((p) => !chosen.has(p.slug) && isRankable(p) && p.tvl_usd < snapshot.floor_usd)
    .sort((a, b) => b.tvl_usd - a.tvl_usd || bySlug(a, b))
    .slice(0, EARLY_ROWS);
  for (const p of early) chosen.set(p.slug, p);

  const scored = [...chosen.values()].map((p) => ({ p, ...impliedValue(p, snapshot.as_of, model) }));
  scored.sort((a, b) => b.implied - a.implied || bySlug(a.p, b.p));
  return scored.map((s, i) => {
    const plan = farmSteps(s.p, s.age);
    return {
      rank: i + 1,
      slug: s.p.slug,
      name: s.p.name,
      category: s.p.category,
      chains: s.p.chains,
      tvl_usd: s.p.tvl_usd,
      change_7d: s.p.change_7d,
      mcap_usd: s.p.mcap_usd,
      listed_at: s.p.listed_at,
      gecko_id: s.p.gecko_id,
      symbol: s.p.symbol,
      token_status: 'pre-token' as const,
      age_days: s.age,
      implied_value_usd: s.implied,
      model: {
        base_multiple: model.base,
        momentum_pct: s.momentumPct,
        momentum_multiplier: round4(s.momentumMult),
        freshness_multiplier: round4(s.freshMult),
        conviction_multiplier: round4(s.convictionMult),
      },
      farm_plan: plan,
      farm_apr: actionFor(s.p, capitalFor(s.p), chainOf(s.p)).apr,
      farm_steps: plan.map(stepText),
    };
  });
}

/* ====================================================================
 * 7. The live set — protocols whose token already trades
 * ==================================================================== */

/** The live-token protocols, strongest market cap first, for the dashboard's live view. */
export function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX')
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd)
    .slice(0, LIVE_ROWS)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      change_7d: p.change_7d,
    }));
}

/* ====================================================================
 * 8. The dashboard's compact form
 * ==================================================================== */

/** The dashboard's compact form of one board row. */
export function radarRow(row: BoardRow, watchlist: Set<string>): RadarRow {
  return {
    rank: row.rank,
    slug: row.slug,
    name: row.name,
    category: row.category,
    chains: row.chains,
    tvl_usd: row.tvl_usd,
    change_7d: row.change_7d,
    mcap_usd: row.mcap_usd,
    listed_at: row.listed_at,
    age_days: row.age_days,
    implied_value_usd: row.implied_value_usd,
    momentum_multiplier: row.model.momentum_multiplier,
    freshness_multiplier: row.model.freshness_multiplier,
    conviction_multiplier: row.model.conviction_multiplier,
    farm_apr: row.farm_apr,
    farm_plan: row.farm_plan,
    watchlist: watchlist.has(row.slug),
  };
}

/** Everything the dashboard renders, from the snapshot. */
export function buildRadar(snapshot: Snapshot, model: ModelConstants = MODEL): { board: BoardRow[]; radar: RadarData } {
  const board = buildBoard(snapshot, model);
  const live = liveRows(snapshot);
  const early = board.filter((r) => !snapshot.watchlist.includes(r.slug)).length;
  const wlSet = new Set(snapshot.watchlist);
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model,
    model_version: MODEL_VERSION,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: early,
    live_size: live.length,
    rows: board.map((r) => radarRow(r, wlSet)),
    live,
  };
  return { board, radar };
}

/* ====================================================================
 * 9. Snapshot parsing — refuse anything the model cannot score
 * ==================================================================== */

/** The snapshot out of a file's text, refused unless it is the shape this model scores. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map(protocolFrom);
  return { as_of: o.as_of, source: o.source, floor_usd: o.floor_usd, protocols, watchlist: o.watchlist as string[] };
}

/** One protocol record out of parsed JSON, with every optional field defaulted honestly. */
function protocolFrom(v: unknown, i: number): SnapshotProtocol {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
  }
  const p = v as Record<string, unknown>;
  if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
    throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
  }
  return {
    slug: p.slug,
    name: p.name,
    category: typeof p.category === 'string' ? p.category : null,
    chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
    tvl_usd: p.tvl_usd,
    change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
    mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
    listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
    gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
    symbol: typeof p.symbol === 'string' ? p.symbol : null,
  };
}

/* ====================================================================
 * 10. The gate check — the same refusals the scorer would raise
 * ==================================================================== */

/** Why the gate would refuse this board, or null: watchlist coverage, ranks, order, steps, values. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slug${missing.length === 1 ? '' : 's'}: ${missing.slice(0, 5).join(', ')}`;
  for (let i = 0; i < board.length; i++) if (board[i]!.rank !== i + 1) return `rank ${i + 1} is ${board[i]!.rank}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value $${board[0]!.implied_value_usd}`;
  }
  for (const r of board) {
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} has ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) if (s.length < 20 || s.length > 600) return `${r.slug} has a farm step of ${s.length} characters`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}

/* ====================================================================
 * 11. The data.js writer — the dashboard's dataset as one script
 * ==================================================================== */

/** A compact data.js: the dashboard's whole dataset as one script, no fetch, no network. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
