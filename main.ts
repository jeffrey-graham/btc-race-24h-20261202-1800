// Dual-Regime 24h cbBTC/USDC Strategy for agent-fun/bars-replay/v1 (Node 22 erasable TS).
//
// Purely causal, deterministic, zero-dependency implementation combining three coordinated legs:
//   - Leg A (Macro Structural Breakout): enters clean 24h running-high breakouts confirmed by
//     Kaufman Efficiency Ratio (ER45), positive multi-scale EMA alignment (EMA30 > EMA120 >= EMA360),
//     and sustained 30m momentum, scaling in across depth-capped TWAP tranches with a hard stop,
//     slow EMA breakdown exit, and dual-tier trailing profit lock.
//   - Leg B (Capitulation Climax Absorption): detects forced-liquidation oversold dislocations below
//     EMA240/EMA30 paired with sharp 15m/30m sell velocity and micro-deceleration, deploying an
//     age-bounded step-down ladder with peak-mark re-anchoring on lower adds, breakeven escape on
//     deeply underwater multi-wave recoveries, dual-tier trailing ratchets, and a hard stop.
//   - Leg C (Gap-Resilient Compliance Floor): if zero fills occurred by elapsed minute 1378,
//     executes a minimal $2 (or $1 thin-depth rescue) round-trip across [1378..1437] so
//     min_trades >= 1 is pigeonhole-guaranteed under any valid <=28 missing-bar pattern.

import {
  BPS,
  runBars,
  type Bar,
  type BarsState,
  type Batch,
  type OrderInput,
} from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MS_PER_MINUTE = 60_000;
const LAST_SCORED_ELAPSED_MIN = 1439;

interface DualRegimeParams {
  // Leg A: Macro Structural Breakout
  readonly aMinBars: number;
  readonly aEntryCutoffMin: number;
  readonly aAddCutoffMin: number;
  readonly aUnwindStartMin: number;
  readonly aD360MinBps: number;
  readonly aEr45Min: number;
  readonly aR30MinBps: number;
  readonly aGrindD360MinBps: number;
  readonly aGrindEr60Min: number;
  readonly aGrindR60MinBps: number;
  readonly aMaxTranches: number;
  readonly aMaxAddAgeBars: number;
  readonly aAddMaxPullbackRatio: number;
  readonly aMaxDepthBps: bigint;
  readonly aStopBps: number;
  readonly aTrailArmBps: number;
  readonly aTrailDropBps: number;
  readonly aRunnerArmBps: number;
  readonly aRunnerDropBps: number;
  readonly aTrendBreakMinAge: number;
  readonly aTrendBreakRatio: number;
  readonly aCooldownBars: number;
  readonly aMaxEntries: number;

  // Leg B: Capitulation Climax Absorption
  readonly bMinBars: number;
  readonly bEntryCutoffMin: number;
  readonly bAddCutoffMin: number;
  readonly bUnwindStartMin: number;
  readonly bD240ThreshBps: number;
  readonly bVel15ThreshBps: number;
  readonly bVel30ThreshBps: number;
  readonly bFast30ThreshBps: number;
  readonly bBurst15ThreshBps: number;
  readonly bDeepD240ThreshBps: number;
  readonly bDeepFreshThreshBps: number;
  readonly bMinBarRet1Bps: number;
  readonly bMinBarRet5Bps: number;
  readonly bMaxTranches: number;
  readonly bTrancheBps: bigint;
  readonly bMaxAddAgeBars: number;
  readonly bMinAddGapBars: number;
  readonly bLadderStepBps: number;
  readonly bMaxDepthBps: bigint;
  readonly bStopBps: number;
  readonly bTrailArmBps: number;
  readonly bTrailDropBps: number;
  readonly bRunnerArmBps: number;
  readonly bRunnerDropBps: number;
  readonly bScratchDdBps: number;
  readonly bScratchMinAgeBars: number;
  readonly bScratchRetBps: number;
  readonly bDeepStaleAgeBars: number;
  readonly bDeepStaleRetBps: number;
  readonly bStaleHoldBars: number;
  readonly bStaleMaxVel15Bps: number;
  readonly bCooldownBars: number;

  // Execution, Compliance & Risk Guardrails
  readonly finalSweepMin: number;
  readonly complianceStartMin: number;
  readonly complianceEndMin: number;
  readonly complianceExitMin: number;
  readonly complianceNotionalRaw: bigint;
  readonly complianceBuyMaxSlipBps: number;
  readonly complianceRescueMaxSlipBps: number;
  readonly buyMaxSlipBps: number;
  readonly sellMaxSlipBps: number;
  readonly panicSellMaxSlipBps: number;
  readonly urgentMaxImpactBps: bigint;
  readonly equityFloorBps: bigint;
  readonly dustMinNotionalUsd: number;
}

const CFG: DualRegimeParams = {
  aMinBars: 120,
  aEntryCutoffMin: 1200,
  aAddCutoffMin: 1380,
  aUnwindStartMin: 1430,
  aD360MinBps: 75,
  aEr45Min: 0.38,
  aR30MinBps: 55,
  aGrindD360MinBps: 85,
  aGrindEr60Min: 0.42,
  aGrindR60MinBps: 70,
  aMaxTranches: 4,
  aMaxAddAgeBars: 5,
  aAddMaxPullbackRatio: 0.992,
  aMaxDepthBps: 5n,
  aStopBps: 125,
  aTrailArmBps: 120,
  aTrailDropBps: 70,
  aRunnerArmBps: 240,
  aRunnerDropBps: 95,
  aTrendBreakMinAge: 120,
  aTrendBreakRatio: 0.9985,
  aCooldownBars: 150,
  aMaxEntries: 2,

  bMinBars: 35,
  bEntryCutoffMin: 1320,
  bAddCutoffMin: 1380,
  bUnwindStartMin: 1428,
  bD240ThreshBps: -110,
  bVel15ThreshBps: -55,
  bVel30ThreshBps: -85,
  bFast30ThreshBps: -85,
  bBurst15ThreshBps: -105,
  bDeepD240ThreshBps: -220,
  bDeepFreshThreshBps: -25,
  bMinBarRet1Bps: -25,
  bMinBarRet5Bps: -45,
  bMaxTranches: 3,
  bTrancheBps: 3000n,
  bMaxAddAgeBars: 90,
  bMinAddGapBars: 6,
  bLadderStepBps: 75,
  bMaxDepthBps: 6n,
  bStopBps: 280,
  bTrailArmBps: 80,
  bTrailDropBps: 35,
  bRunnerArmBps: 210,
  bRunnerDropBps: 48,
  bScratchDdBps: 95,
  bScratchMinAgeBars: 60,
  bScratchRetBps: 5,
  bDeepStaleAgeBars: 180,
  bDeepStaleRetBps: -15,
  bStaleHoldBars: 360,
  bStaleMaxVel15Bps: 5,
  bCooldownBars: 20,

  finalSweepMin: 1436,
  complianceStartMin: 1378,
  complianceEndMin: 1437,
  complianceExitMin: 1438,
  complianceNotionalRaw: 2_000_000n,
  complianceBuyMaxSlipBps: 500,
  complianceRescueMaxSlipBps: 2500,
  buyMaxSlipBps: 250,
  sellMaxSlipBps: 350,
  panicSellMaxSlipBps: 2500,
  urgentMaxImpactBps: 600n,
  equityFloorBps: 9000n,
  dustMinNotionalUsd: 20,
};

type PositionLeg = 'A' | 'B' | 'C';
type ExitMode = 'none' | 'twap' | 'fast' | 'urgent';

class DualRegimeEngine {
  private priceScale = 5;
  private qtyScale = 8;
  private quoteScale = 6;
  private priceScaleDiv = 1e5;
  private minNotionalRaw = 1_000_000n;
  private scoredStartMs = 0;
  private peakEquityRaw = 1_000_000_000n;

  // Strictly causal price & EMA state
  private closes: number[] = [];
  private runningHigh = 0;
  private ema30 = 0;
  private ema120 = 0;
  private ema240 = 0;
  private ema360 = 0;
  private barCount = 0;

  // Authoritative position & order tracking
  private orderSeq = 1;
  private confirmedFills = 0;
  private leg: PositionLeg | null = null;
  private pendingBuyLeg: PositionLeg | null = null;
  private exitMode: ExitMode = 'none';
  private avgEntryPx = 0;
  private trackedQty = 0n;
  private peakMarkPx = 0;
  private lowestFillPx = Number.POSITIVE_INFINITY;
  private worstRetBps = 0;
  private entryBarIdx = -1;
  private lastBuyBarIdx = -1000;
  private tranchesBought = 0;

  // Per-leg cooldowns & counters
  private coolA = 0;
  private coolB = 0;
  private aEntriesUsed = 0;

  onHello(state: BarsState): void {
    const sym = state.symbols.get(SYMBOL) ?? state.hello.symbols[0];
    if (sym !== undefined) {
      this.priceScale = sym.price_scale;
      this.qtyScale = sym.qty_scale;
      this.priceScaleDiv = 10 ** sym.price_scale;
    }
    this.quoteScale = state.hello.capital.quote_scale;
    this.minNotionalRaw = BigInt(state.hello.fees.min_notional_quote_units);
    this.scoredStartMs = state.hello.first_close_ms + state.warmupBars * MS_PER_MINUTE;
    this.peakEquityRaw = BigInt(state.hello.capital.quote_units);
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    this.reconcileFills(state, batch);

    if (state.equity > this.peakEquityRaw) {
      this.peakEquityRaw = state.equity;
    }

    const bar = this.findBar(batch);
    if (bar === undefined) {
      return [];
    }

    const prevHighBeforeBar = this.runningHigh;
    const closePx = this.ingestBar(bar);

    if (this.coolA > 0) this.coolA -= 1;
    if (this.coolB > 0) this.coolB -= 1;

    if (state.warmingUp) {
      return [];
    }

    const elapsedMins = Math.round((batch.t - this.scoredStartMs) / MS_PER_MINUTE);
    if (elapsedMins >= LAST_SCORED_ELAPSED_MIN) {
      return [];
    }

    const pos = state.positions.get(SYMBOL);
    const heldQty = pos?.qty ?? 0n;
    if (heldQty === 0n && this.leg !== null) {
      this.resetPositionState(true);
    } else if (heldQty > 0n && this.leg === null) {
      // Defensive state synchronization if a fill landed without cached leg metadata.
      this.leg = 'B';
      this.avgEntryPx = closePx;
      this.peakMarkPx = closePx;
      this.lowestFillPx = closePx;
      this.worstRetBps = 0;
      this.trackedQty = heldQty;
      this.entryBarIdx = this.barCount - 1;
      this.tranchesBought = 1;
    }

    const equityHealthy = state.equity * BPS >= this.peakEquityRaw * CFG.equityFloorBps;
    const barIdx = this.barCount - 1;

    if (heldQty > 0n) {
      return this.manageOpenPosition(state, bar, closePx, heldQty, barIdx, elapsedMins, equityHealthy);
    }

    return this.evaluateFlatEntry(
      state,
      bar,
      closePx,
      prevHighBeforeBar,
      barIdx,
      elapsedMins,
      equityHealthy,
    );
  }

  private findBar(batch: Batch): Bar | undefined {
    for (const b of batch.bars) {
      if (b.symbol === SYMBOL) return b;
    }
    return undefined;
  }

  private nextClientId(prefix: string): string {
    const id = `${prefix}${this.orderSeq}`;
    this.orderSeq += 1;
    return id;
  }

  private ingestBar(bar: Bar): number {
    const closePx = Number(bar.c) / this.priceScaleDiv;
    this.closes.push(closePx);
    if (this.barCount === 0) {
      this.ema30 = closePx;
      this.ema120 = closePx;
      this.ema240 = closePx;
      this.ema360 = closePx;
      this.runningHigh = closePx;
    } else {
      this.ema30 += (2 / 31) * (closePx - this.ema30);
      this.ema120 += (2 / 121) * (closePx - this.ema120);
      this.ema240 += (2 / 241) * (closePx - this.ema240);
      this.ema360 += (2 / 361) * (closePx - this.ema360);
      if (closePx > this.runningHigh) {
        this.runningHigh = closePx;
      }
    }
    this.barCount += 1;
    return closePx;
  }

  private reconcileFills(state: BarsState, batch: Batch): void {
    let closedPosition = false;
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
      this.confirmedFills += 1;
      const fillQty = BigInt(fill.qty);
      const fillPx = Number(fill.price) / this.priceScaleDiv;
      if (fill.side === 'buy') {
        if (this.trackedQty === 0n) {
          this.leg = this.pendingBuyLeg ?? 'B';
          this.avgEntryPx = fillPx;
          this.lowestFillPx = fillPx;
          this.worstRetBps = 0;
          this.entryBarIdx = this.barCount;
          if (this.leg === 'A') {
            this.aEntriesUsed += 1;
          }
        } else {
          const prevQtyNum = Number(this.trackedQty);
          const fillQtyNum = Number(fillQty);
          this.avgEntryPx =
            (this.avgEntryPx * prevQtyNum + fillPx * fillQtyNum) / (prevQtyNum + fillQtyNum);
          if (fillPx < this.lowestFillPx) {
            this.lowestFillPx = fillPx;
          }
        }
        // Re-anchor peak mark to fresh fill so lower step-down adds never fire stale profit trails.
        this.peakMarkPx = fillPx;
        this.trackedQty += fillQty;
        this.tranchesBought += 1;
        this.lastBuyBarIdx = this.barCount;
      } else {
        this.trackedQty = this.trackedQty > fillQty ? this.trackedQty - fillQty : 0n;
        if (this.trackedQty === 0n) {
          closedPosition = true;
        }
      }
    }
    this.pendingBuyLeg = null;

    const authoritativeQty = state.positions.get(SYMBOL)?.qty ?? 0n;
    this.trackedQty = authoritativeQty;
    if (closedPosition || authoritativeQty === 0n) {
      if (this.leg !== null) {
        this.resetPositionState(true);
      }
    }
  }

  private resetPositionState(applyCooldown: boolean): void {
    if (applyCooldown) {
      if (this.leg === 'A') this.coolA = CFG.aCooldownBars;
      else if (this.leg === 'B') this.coolB = CFG.bCooldownBars;
    }
    this.leg = null;
    this.exitMode = 'none';
    this.avgEntryPx = 0;
    this.trackedQty = 0n;
    this.peakMarkPx = 0;
    this.lowestFillPx = Number.POSITIVE_INFINITY;
    this.worstRetBps = 0;
    this.entryBarIdx = -1;
    this.tranchesBought = 0;
  }

  private lagRetBps(lag: number): number {
    const n = this.closes.length;
    if (n <= lag) return 0;
    const prev = this.closes[n - 1 - lag];
    if (prev <= 0) return 0;
    return (this.closes[n - 1] / prev - 1) * 10_000;
  }

  private efficiencyRatio(window: number): number {
    const n = this.closes.length;
    if (n <= window) return 0;
    const start = n - 1 - window;
    let path = 0;
    for (let k = start + 1; k < n; k += 1) {
      path += Math.abs(this.closes[k] - this.closes[k - 1]);
    }
    if (path <= 0) return 0;
    return Math.abs(this.closes[n - 1] - this.closes[start]) / path;
  }

  private shallowestDepth(bar: Bar): bigint {
    if (!bar.c_depth || bar.c_depth.length === 0) return 0n;
    let minD = BigInt(bar.c_depth[0]);
    for (let i = 1; i < bar.c_depth.length; i += 1) {
      const hop = BigInt(bar.c_depth[i]);
      if (hop < minD) minD = hop;
    }
    return minD;
  }

  private computeBuySlice(state: BarsState, bar: Bar, targetQuote: bigint, maxDepthBps: bigint): bigint {
    const room = state.weightRoom(SYMBOL);
    let cap = state.cash < room ? state.cash : room;
    if (targetQuote < cap) cap = targetQuote;

    const depth = this.shallowestDepth(bar);
    if (depth > 0n) {
      const byDepth = (depth * maxDepthBps) / BPS;
      if (byDepth < cap) cap = byDepth;
    }

    if (cap < this.minNotionalRaw) return 0n;
    if (!this.isSlippageSafe(state, cap, CFG.buyMaxSlipBps)) return 0n;
    return cap;
  }

  private isSlippageSafe(
    state: BarsState,
    quoteAmount: bigint,
    maxSlipBps: number,
    maxImpactBps?: bigint,
  ): boolean {
    if (quoteAmount <= 0n) return false;
    const estImpact = state.impactBps(SYMBOL, quoteAmount);
    if (estImpact === null) return false;
    if (maxImpactBps !== undefined && estImpact > maxImpactBps) return false;
    const modeledSlip = BigInt(state.hello.fees.slippage_bps);
    const budget = BigInt(maxSlipBps);
    return estImpact + modeledSlip + 30n < budget;
  }

  private computeDepthCappedUrgentQuote(
    bar: Bar,
    state: BarsState,
    maxSlipBps: number,
    maxImpactBps?: bigint,
  ): bigint {
    const depth = this.shallowestDepth(bar);
    if (depth <= 0n || !bar.c_depth || bar.c_depth.length === 0) return 0n;
    const modeledSlip = BigInt(state.hello.fees.slippage_bps);
    const budget = BigInt(maxSlipBps);
    let safeImpact =
      budget > modeledSlip + 60n ? ((budget - modeledSlip - 60n) * 10n) / 13n : CFG.bMaxDepthBps;
    if (maxImpactBps !== undefined && safeImpact > maxImpactBps) {
      safeImpact = maxImpactBps;
    }
    const effDepth = depth / BigInt(bar.c_depth.length);
    const maxQuote = (effDepth * safeImpact) / BPS;
    return maxQuote >= this.minNotionalRaw ? maxQuote : 0n;
  }

  private selectSellQty(
    state: BarsState,
    bar: Bar,
    heldQty: bigint,
    closePx: number,
    mode: ExitMode,
    elapsedMins: number,
  ): { qty: bigint; maxSlipBps: number } {
    const isUrgent = mode === 'urgent' || elapsedMins >= CFG.finalSweepMin;
    const maxSlip = isUrgent ? CFG.panicSellMaxSlipBps : CFG.sellMaxSlipBps;
    const impactCap = isUrgent ? CFG.urgentMaxImpactBps : undefined;
    const fullVal = state.value(SYMBOL, heldQty);

    if (heldQty <= 0n || closePx <= 0) {
      return { qty: 0n, maxSlipBps: maxSlip };
    }
    if (fullVal === 0n) {
      return { qty: heldQty, maxSlipBps: maxSlip };
    }

    if (isUrgent) {
      if (this.isSlippageSafe(state, fullVal, maxSlip, impactCap)) {
        return { qty: heldQty, maxSlipBps: maxSlip };
      }
      const fallbackQuote = this.computeDepthCappedUrgentQuote(bar, state, maxSlip, impactCap);
      const partial = this.quoteToSafeSellQty(state, heldQty, fallbackQuote, fullVal);
      if (partial > 0n && this.isSlippageSafe(state, state.value(SYMBOL, partial), maxSlip, impactCap)) {
        return { qty: partial, maxSlipBps: maxSlip };
      }
      return { qty: 0n, maxSlipBps: maxSlip };
    }

    const minSliceUsd = mode === 'fast' ? 350n : 250n;
    const divisor = mode === 'fast' ? 2n : 3n;
    const closeRaw = state.close(SYMBOL);
    const quoteUnit = 10n ** BigInt(this.quoteScale);
    const minSliceQty =
      closeRaw !== null && closeRaw > 0n
        ? (minSliceUsd * 10n ** BigInt(this.qtyScale + this.priceScale)) / closeRaw
        : 0n;
    let targetQty = heldQty / divisor;
    if (minSliceQty > targetQty) targetQty = minSliceQty;
    if (targetQty > heldQty) targetQty = heldQty;

    const remQty = heldQty - targetQty;
    const remVal = state.value(SYMBOL, remQty);
    const dustCutoff = BigInt(CFG.dustMinNotionalUsd) * quoteUnit;
    const minSafeRem = (this.minNotionalRaw * 13n) / 10n;
    const effectiveDust = dustCutoff > minSafeRem ? dustCutoff : minSafeRem;
    if (remQty > 0n && remVal < effectiveDust) {
      targetQty = heldQty;
    }

    const outVal = state.value(SYMBOL, targetQty);
    if (targetQty > 0n && outVal >= this.minNotionalRaw && this.isSlippageSafe(state, outVal, maxSlip)) {
      return { qty: targetQty, maxSlipBps: maxSlip };
    }
    if (targetQty === heldQty && this.isSlippageSafe(state, fullVal, maxSlip)) {
      return { qty: heldQty, maxSlipBps: maxSlip };
    }

    const fallbackQuote = this.computeDepthCappedUrgentQuote(bar, state, maxSlip);
    const partial = this.quoteToSafeSellQty(state, heldQty, fallbackQuote, fullVal);
    if (partial > 0n && this.isSlippageSafe(state, state.value(SYMBOL, partial), maxSlip)) {
      return { qty: partial, maxSlipBps: maxSlip };
    }
    return { qty: 0n, maxSlipBps: maxSlip };
  }

  private quoteToSafeSellQty(
    state: BarsState,
    heldQty: bigint,
    targetQuote: bigint,
    fullVal: bigint,
  ): bigint {
    if (heldQty <= 0n || targetQuote < this.minNotionalRaw || fullVal <= 0n) return 0n;
    if (fullVal <= (targetQuote * 12n) / 10n) return heldQty;
    const chunk = (heldQty * targetQuote + fullVal - 1n) / fullVal;
    if (chunk <= 0n || chunk >= heldQty) return heldQty;
    const chunkVal = state.value(SYMBOL, chunk);
    if (chunkVal < this.minNotionalRaw) return 0n;
    const remVal = state.value(SYMBOL, heldQty - chunk);
    if (remVal < (this.minNotionalRaw * 13n) / 10n) return heldQty;
    return chunk;
  }

  private manageOpenPosition(
    state: BarsState,
    bar: Bar,
    closePx: number,
    heldQty: bigint,
    barIdx: number,
    elapsedMins: number,
    equityHealthy: boolean,
  ): OrderInput[] {
    const ageBars = Math.max(0, barIdx - this.entryBarIdx);

    if (this.leg === 'C') {
      if (ageBars >= 2 || elapsedMins >= CFG.complianceExitMin) {
        const fullVal = state.value(SYMBOL, heldQty);
        if (fullVal === 0n || this.isSlippageSafe(state, fullVal, CFG.panicSellMaxSlipBps)) {
          return [
            {
              side: 'sell',
              client_id: this.nextClientId('sc'),
              symbol: SYMBOL,
              qty: heldQty,
              max_slippage_bps: CFG.panicSellMaxSlipBps,
            },
          ];
        }
      }
      return [];
    }

    if (closePx > this.peakMarkPx) {
      this.peakMarkPx = closePx;
    }

    const unrealBps = this.avgEntryPx > 0 ? (closePx / this.avgEntryPx - 1) * 10_000 : 0;
    if (unrealBps < this.worstRetBps) {
      this.worstRetBps = unrealBps;
    }
    const peakGainBps = this.avgEntryPx > 0 ? (this.peakMarkPx / this.avgEntryPx - 1) * 10_000 : 0;
    const dropFromPeakBps = this.peakMarkPx > 0 ? (1 - closePx / this.peakMarkPx) * 10_000 : 0;
    const r1 = this.lagRetBps(1);
    const r5 = this.lagRetBps(5);
    const r15 = this.lagRetBps(15);

    if (this.leg === 'A') {
      if (this.exitMode !== 'urgent' && (unrealBps <= -CFG.aStopBps || !equityHealthy)) {
        this.exitMode = 'urgent';
      } else if (this.exitMode === 'none') {
        if (elapsedMins >= CFG.aUnwindStartMin) {
          this.exitMode = 'twap';
        } else if (peakGainBps >= CFG.aRunnerArmBps && dropFromPeakBps >= CFG.aRunnerDropBps) {
          this.exitMode = 'fast';
        } else if (
          peakGainBps >= CFG.aTrailArmBps &&
          peakGainBps < CFG.aRunnerArmBps &&
          dropFromPeakBps >= CFG.aTrailDropBps
        ) {
          this.exitMode = 'fast';
        } else if (ageBars >= CFG.aTrendBreakMinAge && this.ema30 < this.ema120 * CFG.aTrendBreakRatio) {
          this.exitMode = 'twap';
        }
      }

      if (this.exitMode !== 'none') {
        const { qty, maxSlipBps } = this.selectSellQty(
          state,
          bar,
          heldQty,
          closePx,
          this.exitMode,
          elapsedMins,
        );
        if (qty > 0n) {
          return [
            {
              side: 'sell',
              client_id: this.nextClientId('sa'),
              symbol: SYMBOL,
              qty,
              max_slippage_bps: maxSlipBps,
            },
          ];
        }
        return [];
      }

      // Finish depth-capped TWAP scale-in for Leg A while breakout structure stays intact.
      if (
        equityHealthy &&
        this.tranchesBought < CFG.aMaxTranches &&
        ageBars <= CFG.aMaxAddAgeBars &&
        elapsedMins < CFG.aAddCutoffMin &&
        closePx >= this.avgEntryPx * CFG.aAddMaxPullbackRatio
      ) {
        const baseTarget = state.equity / BigInt(CFG.aMaxTranches);
        const isFinalTranche = this.tranchesBought === CFG.aMaxTranches - 1;
        const target =
          isFinalTranche && state.cash <= (baseTarget * 115n) / 100n ? state.cash : baseTarget;
        const spend = this.computeBuySlice(state, bar, target, CFG.aMaxDepthBps);
        if (spend >= 10_000_000n) {
          this.pendingBuyLeg = 'A';
          return [
            {
              side: 'buy',
              client_id: this.nextClientId('ba'),
              symbol: SYMBOL,
              notional_quote_units: spend,
              max_slippage_bps: CFG.buyMaxSlipBps,
            },
          ];
        }
      }
      return [];
    }

    // Leg B: Capitulation Climax Absorption management
    if (this.exitMode !== 'urgent' && (unrealBps <= -CFG.bStopBps || !equityHealthy)) {
      this.exitMode = 'urgent';
    } else if (this.exitMode === 'none') {
      if (elapsedMins >= CFG.bUnwindStartMin) {
        this.exitMode = 'twap';
      } else if (peakGainBps >= CFG.bRunnerArmBps && dropFromPeakBps >= CFG.bRunnerDropBps) {
        this.exitMode = 'twap';
      } else if (
        peakGainBps >= CFG.bTrailArmBps &&
        peakGainBps < CFG.bRunnerArmBps &&
        dropFromPeakBps >= CFG.bTrailDropBps
      ) {
        this.exitMode = 'twap';
      } else if (
        this.worstRetBps <= -CFG.bScratchDdBps &&
        ageBars >= CFG.bScratchMinAgeBars &&
        peakGainBps < CFG.bTrailArmBps &&
        unrealBps >= CFG.bScratchRetBps &&
        r5 <= 0
      ) {
        this.exitMode = 'twap';
      } else if (
        this.worstRetBps <= -CFG.bScratchDdBps &&
        ageBars >= CFG.bDeepStaleAgeBars &&
        peakGainBps < CFG.bTrailArmBps &&
        unrealBps >= CFG.bDeepStaleRetBps &&
        r5 <= 0
      ) {
        this.exitMode = 'twap';
      } else if (ageBars >= CFG.bStaleHoldBars && r15 <= CFG.bStaleMaxVel15Bps && closePx <= this.ema30) {
        this.exitMode = 'twap';
      }
    }

    if (this.exitMode !== 'none') {
      const { qty, maxSlipBps } = this.selectSellQty(
        state,
        bar,
        heldQty,
        closePx,
        this.exitMode,
        elapsedMins,
      );
      if (qty > 0n) {
        return [
          {
            side: 'sell',
            client_id: this.nextClientId('sb'),
            symbol: SYMBOL,
            qty,
            max_slippage_bps: maxSlipBps,
          },
        ];
      }
      return [];
    }

    // Age-bounded step-down ladder add on deeper flush (never average into a second wave hours later).
    const dropFromLowestBps =
      Number.isFinite(this.lowestFillPx) && this.lowestFillPx > 0
        ? (1 - closePx / this.lowestFillPx) * 10_000
        : 0;
    if (
      equityHealthy &&
      this.tranchesBought < CFG.bMaxTranches &&
      ageBars <= CFG.bMaxAddAgeBars &&
      elapsedMins < CFG.bAddCutoffMin &&
      barIdx - this.lastBuyBarIdx >= CFG.bMinAddGapBars &&
      dropFromLowestBps >= CFG.bLadderStepBps &&
      r1 > CFG.bMinBarRet1Bps
    ) {
      const target = (state.equity * CFG.bTrancheBps) / BPS;
      const spend = this.computeBuySlice(state, bar, target, CFG.bMaxDepthBps);
      if (spend >= 10_000_000n) {
        this.pendingBuyLeg = 'B';
        return [
          {
            side: 'buy',
            client_id: this.nextClientId('bb'),
            symbol: SYMBOL,
            notional_quote_units: spend,
            max_slippage_bps: CFG.buyMaxSlipBps,
          },
        ];
      }
    }
    return [];
  }

  private evaluateFlatEntry(
    state: BarsState,
    bar: Bar,
    closePx: number,
    prevHighBeforeBar: number,
    barIdx: number,
    elapsedMins: number,
    equityHealthy: boolean,
  ): OrderInput[] {
    const r1 = this.lagRetBps(1);
    const r5 = this.lagRetBps(5);
    const r15 = this.lagRetBps(15);
    const r30 = this.lagRetBps(30);
    const r60 = this.lagRetBps(60);
    const d30 = this.ema30 > 0 ? (closePx / this.ema30 - 1) * 10_000 : 0;
    const d240 = this.ema240 > 0 ? (closePx / this.ema240 - 1) * 10_000 : 0;
    const d360 = this.ema360 > 0 ? (closePx / this.ema360 - 1) * 10_000 : 0;

    // Priority 1: Leg A (Macro Structural Breakout & High-Efficiency Bull Grind)
    if (
      equityHealthy &&
      barIdx >= CFG.aMinBars &&
      elapsedMins <= CFG.aEntryCutoffMin &&
      this.coolA === 0 &&
      this.aEntriesUsed < CFG.aMaxEntries &&
      closePx > prevHighBeforeBar
    ) {
      const er45 = this.efficiencyRatio(45);
      const er60 = this.efficiencyRatio(60);
      const fastBreakout =
        d360 >= CFG.aD360MinBps &&
        er45 >= CFG.aEr45Min &&
        r30 >= CFG.aR30MinBps &&
        this.ema30 > this.ema120 &&
        this.ema120 >= this.ema360 * 0.999;
      const sustainedGrind =
        d360 >= CFG.aGrindD360MinBps &&
        er60 >= CFG.aGrindEr60Min &&
        r60 >= CFG.aGrindR60MinBps &&
        this.ema30 > this.ema120 * 1.001 &&
        this.ema120 > this.ema360 * 1.001;

      if (fastBreakout || sustainedGrind) {
        const target = state.equity / BigInt(CFG.aMaxTranches);
        const spend = this.computeBuySlice(state, bar, target, CFG.aMaxDepthBps);
        if (spend >= 10_000_000n) {
          this.pendingBuyLeg = 'A';
          return [
            {
              side: 'buy',
              client_id: this.nextClientId('ba'),
              symbol: SYMBOL,
              notional_quote_units: spend,
              max_slippage_bps: CFG.buyMaxSlipBps,
            },
          ];
        }
      }
    }

    // Priority 2: Leg B (Capitulation Climax Absorption with micro-deceleration filter)
    if (
      equityHealthy &&
      barIdx >= CFG.bMinBars &&
      elapsedMins <= CFG.bEntryCutoffMin &&
      this.coolB === 0
    ) {
      const pairedCascade =
        d240 <= CFG.bD240ThreshBps && (r15 <= CFG.bVel15ThreshBps || r30 <= CFG.bVel30ThreshBps);
      const fastOvershoot = d30 <= CFG.bFast30ThreshBps;
      const sharpBurst = r15 <= CFG.bBurst15ThreshBps;
      const deepDislocation =
        d240 <= CFG.bDeepD240ThreshBps &&
        (d30 <= CFG.bDeepFreshThreshBps || r30 <= CFG.bDeepFreshThreshBps);
      const decelOk = r1 > CFG.bMinBarRet1Bps && r5 > CFG.bMinBarRet5Bps;

      if ((pairedCascade || fastOvershoot || sharpBurst || deepDislocation) && decelOk) {
        const target = (state.equity * CFG.bTrancheBps) / BPS;
        const spend = this.computeBuySlice(state, bar, target, CFG.bMaxDepthBps);
        if (spend >= 10_000_000n) {
          this.pendingBuyLeg = 'B';
          return [
            {
              side: 'buy',
              client_id: this.nextClientId('bb'),
              symbol: SYMBOL,
              notional_quote_units: spend,
              max_slippage_bps: CFG.buyMaxSlipBps,
            },
          ];
        }
      }
    }

    // Priority 3: Pigeonhole-Safe Gap-Resilient Compliance Floor (guarantees trades >= 1 under <=28 gaps)
    if (
      elapsedMins >= CFG.complianceStartMin &&
      elapsedMins <= CFG.complianceEndMin &&
      this.confirmedFills === 0
    ) {
      const preferredSpend =
        CFG.complianceNotionalRaw >= this.minNotionalRaw
          ? CFG.complianceNotionalRaw
          : this.minNotionalRaw;
      const room = state.weightRoom(SYMBOL);
      let spend = 0n;
      let maxSlip = CFG.complianceBuyMaxSlipBps;
      if (
        state.cash >= preferredSpend &&
        room >= preferredSpend &&
        this.isSlippageSafe(state, preferredSpend, CFG.complianceBuyMaxSlipBps)
      ) {
        spend = preferredSpend;
        maxSlip = CFG.complianceBuyMaxSlipBps;
      } else if (
        state.cash >= this.minNotionalRaw &&
        room >= this.minNotionalRaw &&
        this.isSlippageSafe(state, this.minNotionalRaw, CFG.complianceRescueMaxSlipBps)
      ) {
        spend = this.minNotionalRaw;
        maxSlip = CFG.complianceRescueMaxSlipBps;
      }
      if (spend > 0n) {
        this.pendingBuyLeg = 'C';
        return [
          {
            side: 'buy',
            client_id: this.nextClientId('bc'),
            symbol: SYMBOL,
            notional_quote_units: spend,
            max_slippage_bps: maxSlip,
          },
        ];
      }
    }

    return [];
  }
}

const engine = new DualRegimeEngine();

await runBars({
  onHello(state) {
    engine.onHello(state);
  },
  onBatch(state, batch) {
    return engine.onBatch(state, batch);
  },
});
