import type {
  DeltaProduct,
  DeltaTicker,
  PriceChangeDistributionState,
  DistributionBucket,
  ExchangeConfig,
} from '../../src/types/index.js';

export class PriceChangeDistributionEngine {
  private lastState: PriceChangeDistributionState | null = null;
  private lastComputeTime = 0;

  /**
   * Determines whether a Delta Exchange ticker represents an active Futures contract
   * (perpetual_future or futures). Excludes options (C-, P-), move contracts (MV-), and spot.
   */
  public static isFuturesContract(
    ticker: DeltaTicker,
    futuresProducts?: DeltaProduct[]
  ): boolean {
    if (!ticker || !ticker.symbol) return false;
    const sym = ticker.symbol.toUpperCase();

    // Hard-exclude Delta options & move/spot contracts by naming convention
    if (
      sym.startsWith('C-') ||
      sym.startsWith('P-') ||
      sym.startsWith('MV-') ||
      sym.includes('_OPT')
    ) {
      return false;
    }

    const tickerContractType = (ticker.contract_type || '').toLowerCase();
    if (
      tickerContractType &&
      (tickerContractType.includes('option') ||
        tickerContractType.includes('spot') ||
        tickerContractType.includes('move'))
    ) {
      return false;
    }

    // When Delta products catalog is provided, strictly match listed operational futures contracts
    if (futuresProducts && futuresProducts.length > 0) {
      const match = futuresProducts.find(
        (p) =>
          p.contract_type?.toLowerCase().includes('future') &&
          (!p.trading_status || p.trading_status === 'operational') &&
          (p.symbol === ticker.symbol || (ticker.product_id && p.id === ticker.product_id))
      );
      return Boolean(match);
    }

    // Fallback when products list isn't passed: require futures contract_type if present or perpetual/expiry symbol
    if (tickerContractType) {
      return tickerContractType.includes('future');
    }

    return true;
  }

  /**
   * Computes the full 7-bracket Price Change Distribution strictly across Delta Exchange Futures contracts.
   * Also computes Futures Average & Median 24H % change and sorts Relative Strength / Weakness leaders.
   */
  public computeDistribution(
    tickers: DeltaTicker[],
    futuresProducts?: DeltaProduct[]
  ): PriceChangeDistributionState {
    // Filter strictly to active Delta Exchange futures contracts with valid live prices
    const validTickers = tickers.filter((t) => {
      if (!PriceChangeDistributionEngine.isFuturesContract(t, futuresProducts)) return false;
      const hasPrice = Number(t.close || t.mark_price || 0) > 0;
      const hasChange = t.price_change_percent_24h !== undefined || hasPrice;
      return hasPrice && hasChange;
    });

    const totalCoins = validTickers.length;
    if (totalCoins === 0) {
      return this.getEmptyState();
    }

    let positiveCount = 0;
    let negativeCount = 0;
    let neutralCount = 0;
    let totalChangeSum = 0;
    const allChanges: number[] = [];

    // Define 7 institutional buckets
    const bucketDefs = [
      { range: '< -10%', min: -Infinity, max: -10, color: '#ef4444' }, // Deep Dump
      { range: '-10% to -5%', min: -10, max: -5, color: '#f87171' }, // Strong Bearish
      { range: '-5% to -2%', min: -5, max: -2, color: '#fb923c' }, // Mild Bearish
      { range: '-2% to +2%', min: -2, max: 2, color: '#94a3b8' }, // Neutral / Compression Chop
      { range: '+2% to +5%', min: 2, max: 5, color: '#38bdf8' }, // Mild Bullish
      { range: '+5% to +10%', min: 5, max: 10, color: '#4ade80' }, // Strong Bullish
      { range: '> +10%', min: 10, max: Infinity, color: '#10b981' }, // Explosive Pump / Leaders
    ];

    const bucketCoins: Record<number, Array<{ symbol: string; change24h: number; volume: number }>> = {
      0: [],
      1: [],
      2: [],
      3: [],
      4: [],
      5: [],
      6: [],
    };

    for (const t of validTickers) {
      const change = Number(t.price_change_percent_24h ?? 0);
      const vol = Number(t.turnover || t.volume || 0);

      totalChangeSum += change;
      allChanges.push(change);

      if (change > 0.05) positiveCount++;
      else if (change < -0.05) negativeCount++;
      else neutralCount++;

      // Assign to bucket
      let assigned = false;
      for (let i = 0; i < bucketDefs.length; i++) {
        const b = bucketDefs[i];
        if (change >= b.min && change < b.max) {
          bucketCoins[i].push({ symbol: t.symbol, change24h: change, volume: vol });
          assigned = true;
          break;
        }
      }
      if (!assigned) {
        if (change >= 10) bucketCoins[6].push({ symbol: t.symbol, change24h: change, volume: vol });
        else if (change <= -10) bucketCoins[0].push({ symbol: t.symbol, change24h: change, volume: vol });
      }
    }

    const avgChange24h = Math.round((totalChangeSum / totalCoins) * 100) / 100;
    const sortedChanges = [...allChanges].sort((a, b) => a - b);
    const mid = Math.floor(sortedChanges.length / 2);
    const rawMedian =
      sortedChanges.length % 2 !== 0
        ? sortedChanges[mid]
        : (sortedChanges[mid - 1] + sortedChanges[mid]) / 2;
    const medianChange24h = Math.round(rawMedian * 100) / 100;

    const buckets: DistributionBucket[] = bucketDefs.map((def, idx) => {
      const coins = bucketCoins[idx].sort((a, b) => b.volume - a.volume);
      const count = coins.length;
      const percent = totalCoins > 0 ? Math.round((count / totalCoins) * 1000) / 10 : 0;
      return {
        range: def.range,
        min: def.min,
        max: def.max,
        count,
        percent,
        color: def.color,
        coins,
      };
    });

    const bullishRatio = totalCoins > 0 ? Math.round((positiveCount / totalCoins) * 1000) / 10 : 50;
    const bearishRatio = totalCoins > 0 ? Math.round((negativeCount / totalCoins) * 1000) / 10 : 50;

    // Determine Market Breadth Regime across Delta Futures
    let marketRegime: PriceChangeDistributionState['marketRegime'] = 'NEUTRAL_CHOP';
    let regimeLabel = 'Neutral Futures Compression / Chop';
    let regimeAdvice = `Futures breadth is balanced (Avg ${avgChange24h >= 0 ? '+' : ''}${avgChange24h}%). High selective gating active.`;

    const chopBucketPercent = buckets[3].percent; // [-2%, +2%]

    if (chopBucketPercent >= 60) {
      marketRegime = 'NEUTRAL_CHOP';
      regimeLabel = `Extreme Futures Chop (${chopBucketPercent}% in [-2%, +2%])`;
      regimeAdvice = `High risk of fake wicks (Futures Avg ${avgChange24h >= 0 ? '+' : ''}${avgChange24h}%). Only high-RVOL breakout futures allowed.`;
    } else if (bullishRatio >= 65 || (bullishRatio >= 58 && avgChange24h >= 2.0)) {
      marketRegime = 'STRONG_BULLISH';
      regimeLabel = `Strong Bullish Futures Breadth (${bullishRatio}% Green • Avg +${avgChange24h}%)`;
      regimeAdvice = 'Broad Delta futures risk-on rally. Long 1:5 futures setups favored with high follow-through.';
    } else if (bullishRatio >= 55) {
      marketRegime = 'MODERATE_BULLISH';
      regimeLabel = `Moderate Bullish Futures Drift (${bullishRatio}% Green • Avg ${avgChange24h >= 0 ? '+' : ''}${avgChange24h}%)`;
      regimeAdvice = 'Mild upward futures breadth. Long futures aligned above average have positive edge.';
    } else if (bearishRatio >= 65 || (bearishRatio >= 58 && avgChange24h <= -2.0)) {
      marketRegime = 'STRONG_BEARISH';
      regimeLabel = `Strong Bearish Futures Breadth (${bearishRatio}% Red • Avg ${avgChange24h}%)`;
      regimeAdvice = 'Market-wide futures sell-off. Longs restricted to strong Relative Strength outliers only.';
    } else if (bearishRatio >= 55) {
      marketRegime = 'MODERATE_BEARISH';
      regimeLabel = `Moderate Bearish Futures Drift (${bearishRatio}% Red • Avg ${avgChange24h}%)`;
      regimeAdvice = 'Short futures momentum favored. High scrutiny on long breakouts.';
    }

    // Relative Strength Outliers (Futures beating market average by >= +3.5% or >= +4% 24h gain)
    const relativeStrengthCoins: Array<{ symbol: string; change24h: number; reason: string }> = [];
    const relativeWeaknessCoins: Array<{ symbol: string; change24h: number; reason: string }> = [];

    for (const t of validTickers) {
      const change = Number(t.price_change_percent_24h ?? 0);
      const alphaVsAvg = Math.round((change - avgChange24h) * 100) / 100;

      if (change >= 4.0 || (change > 1.5 && alphaVsAvg >= 3.5)) {
        if (bearishRatio >= 55) {
          relativeStrengthCoins.push({
            symbol: t.symbol,
            change24h: change,
            reason: `Defying Bearish Futures (${change >= 0 ? '+' : ''}${change.toFixed(1)}% vs Avg ${avgChange24h.toFixed(1)}%, +${alphaVsAvg.toFixed(1)}% alpha)`,
          });
        } else {
          relativeStrengthCoins.push({
            symbol: t.symbol,
            change24h: change,
            reason: `Futures Momentum Leader (${change >= 0 ? '+' : ''}${change.toFixed(1)}% vs Futures Avg ${avgChange24h >= 0 ? '+' : ''}${avgChange24h.toFixed(1)}%)`,
          });
        }
      }

      if (change <= -4.0 || (change < -1.5 && alphaVsAvg <= -3.5)) {
        relativeWeaknessCoins.push({
          symbol: t.symbol,
          change24h: change,
          reason: `Futures Downside Laggard (${change.toFixed(1)}% vs Avg ${avgChange24h >= 0 ? '+' : ''}${avgChange24h.toFixed(1)}%, ${alphaVsAvg.toFixed(1)}% alpha)`,
        });
      }
    }

    relativeStrengthCoins.sort((a, b) => b.change24h - a.change24h);
    relativeWeaknessCoins.sort((a, b) => a.change24h - b.change24h);

    const state: PriceChangeDistributionState = {
      totalCoins,
      positiveCoins: positiveCount,
      negativeCoins: negativeCount,
      neutralCoins: neutralCount,
      bullishRatio,
      bearishRatio,
      avgChange24h,
      medianChange24h,
      universeType: 'FUTURES_ONLY',
      marketRegime,
      regimeLabel,
      regimeAdvice,
      buckets,
      relativeStrengthCoins: relativeStrengthCoins.slice(0, 15),
      relativeWeaknessCoins: relativeWeaknessCoins.slice(0, 15),
      updatedAt: new Date().toISOString(),
    };

    this.lastState = state;
    this.lastComputeTime = Date.now();
    return state;
  }

  public getCachedState(): PriceChangeDistributionState {
    if (this.lastState) return this.lastState;
    return this.getEmptyState();
  }

  /**
   * Evaluates whether a proposed Delta futures setup is permissible under current Price Change Distribution breadth & average rules.
   */
  public evaluateBreadthPermission(
    direction: 'BUY/LONG' | 'SELL/SHORT',
    symbol: string,
    change24h: number,
    config: ExchangeConfig
  ): { allowed: boolean; reason: string; scoreBonus: number } {
    if (!config.pcdEnabled) {
      return { allowed: true, reason: 'PCD Intelligence disabled', scoreBonus: 0 };
    }

    const state = this.getCachedState();
    const isLong = direction.includes('BUY') || direction.includes('LONG');
    const futuresAvg = state.avgChange24h ?? 0;
    const relativeAlpha = change24h - futuresAvg;
    const minOutlierThreshold = config.pcdMinOutlierGainPercent ?? 5.0;
    const isOutlier = change24h >= minOutlierThreshold || relativeAlpha >= minOutlierThreshold;
    const bonus = config.pcdConfluenceScoreBonus ?? 10;

    // 1. Check Chop Protection
    if (config.pcdChopProtectionEnabled && state.marketRegime === 'NEUTRAL_CHOP') {
      const isStrongLeader = Math.abs(change24h) >= 4.0 || Math.abs(relativeAlpha) >= 3.5;
      if (!isStrongLeader) {
        return {
          allowed: false,
          reason: `PCD Chop Protection: Delta Futures are compressed in neutral chop (${state.buckets[3]?.percent || 0}% in [-2%, +2%], Avg ${futuresAvg.toFixed(1)}%). Only high-volatility futures breakout leaders allowed.`,
          scoreBonus: 0,
        };
      }
    }

    // 2. Check Breadth Directional Gating
    if (config.pcdBreadthFilterEnabled) {
      const minBullishRatio = config.pcdMinBullishRatioForLongs ?? 40;
      const minBearishRatio = config.pcdMaxBearishRatioForShorts ?? 40;

      if (isLong) {
        // Market is heavily bearish
        if (state.bullishRatio < minBullishRatio) {
          if (config.pcdAllowOutliersInOppositeMarket && isOutlier) {
            return {
              allowed: true,
              reason: `PCD Futures Strength Exemption: Futures breadth is bearish (${state.bullishRatio}% Green, Avg ${futuresAvg.toFixed(1)}%), but ${symbol} leads with +${change24h.toFixed(1)}% (+${relativeAlpha.toFixed(1)}% vs Futures Avg).`,
              scoreBonus: Math.round(bonus * 1.5),
            };
          }
          return {
            allowed: false,
            reason: `PCD Breadth Gate Block: Delta Futures are heavily bearish (${state.bearishRatio}% Red, Avg ${futuresAvg.toFixed(1)}%). Long blocked to prevent bull trap.`,
            scoreBonus: 0,
          };
        }

        // Long aligns with bullish breadth & outperforms or matches futures avg -> Award bonus
        if (state.bullishRatio >= 58 || (state.bullishRatio >= 48 && relativeAlpha >= 2.5)) {
          const extra = relativeAlpha >= 3.0 ? Math.round(bonus * 1.25) : bonus;
          return {
            allowed: true,
            reason: `PCD Futures Bullish Alignment: ${symbol} (${change24h >= 0 ? '+' : ''}${change24h.toFixed(1)}% vs Futures Avg ${futuresAvg >= 0 ? '+' : ''}${futuresAvg.toFixed(1)}%) aligns with ${state.bullishRatio}% green futures breadth (+${extra} pts).`,
            scoreBonus: extra,
          };
        }
      } else {
        // Short setup
        const isShortOutlier = change24h <= -minOutlierThreshold || relativeAlpha <= -minOutlierThreshold;
        if (state.bearishRatio < minBearishRatio) {
          if (config.pcdAllowOutliersInOppositeMarket && isShortOutlier) {
            return {
              allowed: true,
              reason: `PCD Futures Weakness Exemption: Futures breadth is bullish (Avg +${futuresAvg.toFixed(1)}%), but ${symbol} shows heavy downside divergence (${change24h.toFixed(1)}%, ${relativeAlpha.toFixed(1)}% vs Futures Avg).`,
              scoreBonus: Math.round(bonus * 1.5),
            };
          }
          return {
            allowed: false,
            reason: `PCD Breadth Gate Block: Delta Futures are heavily bullish (${state.bullishRatio}% Green, Avg +${futuresAvg.toFixed(1)}%). Short blocked to prevent bear squeeze.`,
            scoreBonus: 0,
          };
        }

        if (state.bearishRatio >= 58 || (state.bearishRatio >= 48 && relativeAlpha <= -2.5)) {
          const extra = relativeAlpha <= -3.0 ? Math.round(bonus * 1.25) : bonus;
          return {
            allowed: true,
            reason: `PCD Futures Bearish Alignment: ${symbol} (${change24h.toFixed(1)}% vs Futures Avg ${futuresAvg >= 0 ? '+' : ''}${futuresAvg.toFixed(1)}%) aligns with ${state.bearishRatio}% red futures breadth (+${extra} pts).`,
            scoreBonus: extra,
          };
        }
      }
    }

    return {
      allowed: true,
      reason: `PCD Futures Clearance (Futures Avg: ${futuresAvg >= 0 ? '+' : ''}${futuresAvg.toFixed(2)}%, ${state.bullishRatio}% Green)`,
      scoreBonus: isLong && relativeAlpha >= 2.5 ? Math.round(bonus * 0.5) : !isLong && relativeAlpha <= -2.5 ? Math.round(bonus * 0.5) : 0,
    };
  }

  private getEmptyState(): PriceChangeDistributionState {
    return {
      totalCoins: 0,
      positiveCoins: 0,
      negativeCoins: 0,
      neutralCoins: 0,
      bullishRatio: 50,
      bearishRatio: 50,
      avgChange24h: 0,
      medianChange24h: 0,
      universeType: 'FUTURES_ONLY',
      marketRegime: 'NEUTRAL_CHOP',
      regimeLabel: 'Calibrating Delta Futures Breadth...',
      regimeAdvice: 'Computing 24H price change distribution & average across Delta Exchange Futures contracts.',
      buckets: [],
      relativeStrengthCoins: [],
      relativeWeaknessCoins: [],
      updatedAt: new Date().toISOString(),
    };
  }
}
