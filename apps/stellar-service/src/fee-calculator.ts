import { BASE_FEE } from '@stellar/stellar-sdk';
import logger from './logger.js';

/**
 * Minimal shape of a Horizon fee stats response needed for fee estimation.
 */
export interface HorizonFeeStats {
  last_ledger_base_fee?: string | number;
  base_fee?: string | number;
  fee_charged?: {
    min?: string | number;
    mode?: string | number;
    p50?: string | number;
    p90?: string | number;
    max?: string | number;
  };
  max_fee?: {
    min?: string | number;
    mode?: string | number;
    p50?: string | number;
    p90?: string | number;
    max?: string | number;
  };
}

export interface FeeStatsSnapshot {
  baseFeeRate: number;
  pendingOperations: number;
  fetchedAt: number;
  source: 'horizon' | 'fallback';
}

export interface FeeRecalculationResult extends FeeCalculationResult {
  feeStats: FeeStatsSnapshot;
  recalculated: boolean;
}

export interface FeeCalculatorOptions {
  /** Maximum age (ms) of a cached fee stats snapshot before it is refreshed. */
  cacheTtlMs?: number;
  /** Fetches current fee stats from Horizon. */
  fetchFeeStats?: () => Promise<HorizonFeeStats | null | undefined>;
  /** Clock used for TTL checks (injectable for tests). */
  now?: () => number;
}

const DEFAULT_CACHE_TTL_MS = 30_000;
const DEFAULT_FALLBACK_BASE_FEE = parseInt(BASE_FEE, 10) || 100;

function parsePositiveInt(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const num = typeof value === 'number' ? value : parseInt(String(value), 10);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.floor(num);
}

/**
 * Derive a base fee rate and pending-operation estimate from a Horizon fee
 * stats payload. Returns null when the payload is malformed or unusable so
 * callers can fall back to safe defaults.
 */
export function parseHorizonFeeStats(
  stats: HorizonFeeStats | null | undefined
): { baseFeeRate: number; pendingOperations: number } | null {
  if (!stats || typeof stats !== 'object') return null;

  const baseFeeRate =
    parsePositiveInt(stats.last_ledger_base_fee) ??
    parsePositiveInt(stats.base_fee) ??
    parsePositiveInt(stats.fee_charged?.mode) ??
    parsePositiveInt(stats.fee_charged?.p50);

  if (baseFeeRate === null) return null;

  // Horizon does not expose a pending-operation count directly; approximate
  // congestion from the ratio of p90 fee to base fee when available.
  const p90 = parsePositiveInt(stats.fee_charged?.p90);
  let pendingOperations = 0;
  if (p90 !== null && baseFeeRate > 0) {
    const ratio = p90 / baseFeeRate;
    if (Number.isFinite(ratio) && ratio > 1) {
      pendingOperations = Math.min(1000, Math.round((ratio - 1) * 100));
    }
  }

  return { baseFeeRate, pendingOperations };
}

/**
 * Fee calculator with a bounded TTL cache for Horizon fee stats.
 *
 * Estimates are always derived from the current fee stats snapshot; the cache
 * is invalidated when the snapshot changes or expires so stored estimates do
 * not drift from the fee submitted to Horizon.
 */
export class FeeCalculator {
  private readonly cacheTtlMs: number;
  private readonly fetchFeeStats?: () => Promise<HorizonFeeStats | null | undefined>;
  private readonly now: () => number;
  private snapshot: FeeStatsSnapshot | null = null;
  private inFlight: Promise<FeeStatsSnapshot> | null = null;

  constructor(options: FeeCalculatorOptions = {}) {
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.fetchFeeStats = options.fetchFeeStats;
    this.now = options.now ?? (() => Date.now());
  }

  /** Invalidate the cached snapshot so the next read refetches from Horizon. */
  invalidate(): void {
    this.snapshot = null;
  }

  /** Return the current cached snapshot, if any (for diagnostics/tests). */
  getCachedSnapshot(): FeeStatsSnapshot | null {
    return this.snapshot;
  }

  private isFresh(snapshot: FeeStatsSnapshot | null): snapshot is FeeStatsSnapshot {
    if (!snapshot) return false;
    return this.now() - snapshot.fetchedAt < this.cacheTtlMs;
  }

  /**
   * Fetch (or reuse a fresh) fee stats snapshot. Concurrent callers share a
   * single in-flight request to avoid stampeding Horizon.
   */
  async getFeeStats(): Promise<FeeStatsSnapshot> {
    if (this.isFresh(this.snapshot)) {
      return this.snapshot;
    }

    if (this.inFlight) {
      return this.inFlight;
    }

    const request = this.loadFeeStats();
    this.inFlight = request;
    try {
      return await request;
    } finally {
      if (this.inFlight === request) {
        this.inFlight = null;
      }
    }
  }

  private async loadFeeStats(): Promise<FeeStatsSnapshot> {
    const fetchedAt = this.now();
    let parsed: { baseFeeRate: number; pendingOperations: number } | null = null;

    if (this.fetchFeeStats) {
      try {
        const raw = await this.fetchFeeStats();
        parsed = parseHorizonFeeStats(raw);
        if (!parsed) {
          logger.warn('Malformed Horizon fee stats response; using fallback fee');
        }
      } catch (error) {
        logger.warn({ error }, 'Failed to fetch Horizon fee stats; using fallback fee');
      }
    }

    const snapshot: FeeStatsSnapshot = parsed
      ? { ...parsed, fetchedAt, source: 'horizon' }
      : {
          baseFeeRate: DEFAULT_FALLBACK_BASE_FEE,
          pendingOperations: 0,
          fetchedAt,
          source: 'fallback',
        };

    this.snapshot = snapshot;
    return snapshot;
  }

  /**
   * Recalculate the complete fee using current Horizon fee stats. This is the
   * path used when building/submitting transactions so the stored estimate
   * matches the fee submitted to Horizon.
   */
  async recalculateFee(options: {
    numberOfOperations?: number;
    subsidyLevel?: string;
    forceRefresh?: boolean;
  } = {}): Promise<FeeRecalculationResult> {
    if (options.forceRefresh) {
      this.invalidate();
    }

    const stats = await this.getFeeStats();
    const result = calculateCompleteFeatures({
      numberOfOperations: options.numberOfOperations,
      baseFeeRate: stats.baseFeeRate,
      pendingOperations: stats.pendingOperations,
      subsidyLevel: options.subsidyLevel,
    });

    return { ...result, feeStats: stats, recalculated: true };
  }
}

/**
 * Fee calculation service for Stellar transactions
 * Handles base fees, surge pricing, and subsidies
 */

interface FeeCalculationResult {
  baseFee: number;
  surgePricedFee: number;
  subsidizedFee: number;
  discountPercentage: number;
  totalFee: number;
}

interface SurgeMultiplier {
  threshold: number;
  multiplier: number;
}

// Configuration for surge pricing tiers
const SURGE_MULTIPLIERS: SurgeMultiplier[] = [
  { threshold: 0, multiplier: 1.0 }, // Normal
  { threshold: 50, multiplier: 1.5 }, // 50% increase at 50 ops
  { threshold: 100, multiplier: 2.0 }, // 100% increase at 100 ops
  { threshold: 200, multiplier: 3.0 }, // 200% increase at 200 ops
  { threshold: 500, multiplier: 5.0 }, // 500% increase at 500 ops
];

// Subsidy configurations
interface SubsidyConfig {
  percentage: number;
  maxSubsidyPerTransaction: number;
}

const SUBSIDY_CONFIGS: Record<string, SubsidyConfig> = {
  NONE: { percentage: 0, maxSubsidyPerTransaction: 0 },
  LOW: { percentage: 25, maxSubsidyPerTransaction: 50 }, // 25% subsidy, max 50 stroops
  MEDIUM: { percentage: 50, maxSubsidyPerTransaction: 100 }, // 50% subsidy, max 100 stroops
  HIGH: { percentage: 100, maxSubsidyPerTransaction: 200 }, // 100% subsidy, max 200 stroops
};

/**
 * Convert stroops to XLM
 */
export function stroopsToXlm(stroops: string | number): string {
  const stroopsNum = typeof stroops === 'string' ? parseInt(stroops, 10) : stroops;
  return (stroopsNum / 10_000_000).toFixed(7);
}

/**
 * Convert XLM to stroops
 */
export function xlmToStroops(xlm: string | number): number {
  const xlmNum = typeof xlm === 'string' ? parseFloat(xlm) : xlm;
  return Math.round(xlmNum * 10_000_000);
}

/**
 * Calculate base fee for a transaction
 * @param numberOfOperations Number of operations in the transaction
 * @param baseFeeRate Base fee per operation (in stroops)
 */
export function calculateBaseFee(
  numberOfOperations: number = 1,
  baseFeeRate: number = parseInt(BASE_FEE, 10)
): number {
  logger.debug({ numberOfOperations, baseFeeRate }, 'Calculating base fee');
  return baseFeeRate * numberOfOperations;
}

/**
 * Get surge multiplier based on network backlog/pending operations
 * @param pendingOperations Number of pending operations in the network
 */
export function getSurgeMultiplier(pendingOperations: number): number {
  const multiplier = SURGE_MULTIPLIERS.reduce((current, tier) => {
    if (pendingOperations >= tier.threshold) {
      return tier.multiplier;
    }
    return current;
  }, 1.0);

  logger.debug({ pendingOperations, multiplier }, 'Calculated surge multiplier');
  return multiplier;
}

/**
 * Calculate surge-priced fee based on network conditions
 * @param baseFee Base fee in stroops
 * @param pendingOperations Number of pending operations
 */
export function calculateSurgedFee(baseFee: number, pendingOperations: number = 0): number {
  const multiplier = getSurgeMultiplier(pendingOperations);
  const surgedFee = Math.ceil(baseFee * multiplier);

  logger.debug({ baseFee, multiplier, surgedFee }, 'Calculated surged fee');
  return surgedFee;
}

/**
 * Calculate subsidized fee
 * @param baseFee Fee to subsidize
 * @param subsidyLevel Subsidy level (NONE, LOW, MEDIUM, HIGH)
 */
export function calculateSubsidizedFee(
  baseFee: number,
  subsidyLevel: string = 'NONE'
): { subsidizedFee: number; discountPercentage: number; subsidyAmount: number } {
  const config = SUBSIDY_CONFIGS[subsidyLevel] || SUBSIDY_CONFIGS['NONE'];

  const subsidyAmount = Math.min(
    Math.ceil(baseFee * (config.percentage / 100)),
    config.maxSubsidyPerTransaction
  );

  const subsidizedFee = Math.max(0, baseFee - subsidyAmount);

  logger.debug(
    { baseFee, subsidyLevel, subsidyAmount, subsidizedFee },
    'Calculated subsidized fee'
  );

  return {
    subsidizedFee,
    discountPercentage: config.percentage,
    subsidyAmount,
  };
}

/**
 * Complete fee calculation with all components
 */
export function calculateCompleteFeatures(options: {
  numberOfOperations?: number;
  baseFeeRate?: number;
  pendingOperations?: number;
  subsidyLevel?: string;
}): FeeCalculationResult {
  const {
    numberOfOperations = 1,
    baseFeeRate = parseInt(BASE_FEE, 10),
    pendingOperations = 0,
    subsidyLevel = 'NONE',
  } = options;

  const baseFee = calculateBaseFee(numberOfOperations, baseFeeRate);
  const surgePricedFee = calculateSurgedFee(baseFee, pendingOperations);
  const subsidy = calculateSubsidizedFee(surgePricedFee, subsidyLevel);

  const result: FeeCalculationResult = {
    baseFee,
    surgePricedFee,
    subsidizedFee: subsidy.subsidizedFee,
    discountPercentage: subsidy.discountPercentage,
    totalFee: subsidy.subsidizedFee,
  };

  logger.debug(result, 'Complete fee calculation result');
  return result;
}

/**
 * Minimal shape of a Stellar Horizon path record needed for fee estimation.
 * Only the fields relevant to fee calculation are required.
 */
export interface DexPathRecord {
  source_amount?: string;
  destination_amount?: string;
  source_asset_type?: string;
  destination_asset_type?: string;
  path?: Array<{
    asset_type: string;
    asset_code?: string;
    asset_issuer?: string;
  }>;
}

interface DexConversionFeeBreakdown {
  networkFeeStroops: number;
  dexFeeStroops: number;
  totalFeeStroops: number;
  display: string;
}

// Additional surcharge (in stroops) applied per intermediate hop in a path payment.
// Path payments with more hops consume more network capacity and carry more
// slippage/liquidity risk, so we model that as a DEX fee component.
const DEX_FEE_PER_HOP_STROOPS = 100;

/**
 * Calculate the DEX conversion fee for a path payment.
 *
 * The total fee is composed of:
 *  - network fee: the base fee for the path payment operation (plus any
 *    additional operations already accounted for in `baseFee`)
 *  - DEX fee: a surcharge based on the number of intermediate hops in the
 *    conversion path, representing the spread/liquidity cost of routing
 *    through the Stellar DEX.
 *
 * @param pathRecord Horizon path record describing the conversion route
 * @param baseFee Base network fee in stroops (defaults to a single operation)
 */
export function calculateDexConversionFee(
  pathRecord: DexPathRecord | null | undefined,
  baseFee: number = parseInt(BASE_FEE, 10)
): DexConversionFeeBreakdown {
  const networkFeeStroops = Math.max(0, Math.ceil(baseFee));

  const hops = Array.isArray(pathRecord?.path) ? pathRecord!.path!.length : 0;
  const dexFeeStroops = hops * DEX_FEE_PER_HOP_STROOPS;

  const totalFeeStroops = networkFeeStroops + dexFeeStroops;

  const breakdown: DexConversionFeeBreakdown = {
    networkFeeStroops,
    dexFeeStroops,
    totalFeeStroops,
    display: `${stroopsToXlm(totalFeeStroops)} XLM (${totalFeeStroops} stroops: ${networkFeeStroops} network + ${dexFeeStroops} DEX)`,
  };

  logger.debug(
    { hops, networkFeeStroops, dexFeeStroops, totalFeeStroops },
    'Calculated DEX conversion fee'
  );

  return breakdown;
}

/**
 * Format fee for display with XLM conversion
 */
export function formatFeeForDisplay(feeInStroops: number): {
  stroops: string;
  xlm: string;
  display: string;
} {
  const xlm = stroopsToXlm(feeInStroops);
  return {
    stroops: feeInStroops.toString(),
    xlm,
    display: `${xlm} XLM (${feeInStroops} stroops)`,
  };
}

/**
 * Get available subsidy tiers
 */
export function getAvailableSubsidyTiers(): Array<{
  tier: string;
  percentage: number;
  maxSubsidy: number;
}> {
  return Object.entries(SUBSIDY_CONFIGS).map(([tier, config]) => ({
    tier,
    percentage: config.percentage,
    maxSubsidy: config.maxSubsidyPerTransaction,
  }));
}

/**
 * Get surge pricing tiers
 */
export function getSurgePricingTiers(): Array<{
  threshold: number;
  multiplier: number;
  description: string;
}> {
  const descriptions = [
    'Normal network conditions',
    'Moderate congestion',
    'High congestion',
    'Very high congestion',
    'Extreme congestion',
  ];

  return SURGE_MULTIPLIERS.map((tier, index) => ({
    threshold: tier.threshold,
    multiplier: tier.multiplier,
    description: descriptions[index] || 'Unknown',
  }));
}
