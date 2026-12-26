import { runBars, BPS, type BarsState, type Batch, type OrderInput, type BuyInput } from './vendor/makefun-bars.ts';

const SCALE = 10000n;

interface SymbolHistory {
  closes: bigint[];
  peak: bigint;
  seenSeq: number;
}

interface TideLedgerState {
  history: Map<string, SymbolHistory>;
  cooldowns: Map<string, number>;
  pendingBuys: string[];
  lastRebalanceSeq: number;
  tradableBarsSeen: number;
}

const stateData: TideLedgerState = {
  history: new Map(),
  cooldowns: new Map(),
  pendingBuys: [],
  lastRebalanceSeq: -999,
  tradableBarsSeen: 0,
};

runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const b of batch.bars) {
      let h = stateData.history.get(b.symbol);
      if (!h) {
        h = { closes: [], peak: 0n, seenSeq: state.seq };
        stateData.history.set(b.symbol, h);
      }
      const symObj = state.symbols.get(b.symbol);
      if (symObj) {
        const rawClose = BigInt(b.c);
        const scaleFactor = 10n ** BigInt(symObj.price_scale);
        const normalizedClose = (rawClose * SCALE) / scaleFactor;
        h.closes.push(normalizedClose);
        if (h.closes.length > 200) {
          h.closes.shift();
        }
      }
    }

    if (state.warmingUp) {
      return [];
    }

    stateData.tradableBarsSeen++;

    const orders: OrderInput[] = [];
    const executedPendingBuys = [...stateData.pendingBuys];
    stateData.pendingBuys = [];

    for (const [sym, pos] of state.positions) {
      let h = stateData.history.get(sym);
      const currentClose = state.close(sym);
      if (h && currentClose !== null) {
        if (currentClose > h.peak) {
          h.peak = currentClose;
        }
      }
    }

    for (const [sym, pos] of state.positions) {
      let h = stateData.history.get(sym);
      const currentClose = state.close(sym);
      if (!h || currentClose === null) continue;

      const val = state.value(sym, pos.qty);
      const stopLossPrice = (pos.cost * 955n) / 1000n;
      const peakStopPrice = (h.peak * 962n) / 1000n;

      if (val <= stopLossPrice || currentClose <= peakStopPrice) {
        orders.push({
          side: 'sell',
          symbol: sym,
          qty: pos.qty,
          max_slippage_bps: 450,
        });
        stateData.cooldowns.set(sym, state.seq + 10);
        h.peak = 0n;
      }
    }

    const filledTradesCount = batch.fills.filter(f => f.status === 'filled').length;

    const shouldRebalance = (stateData.tradableBarsSeen - 1) % 9 === 0;
    let wantSymbols: string[] = [];
    let sellsOccurred = false;

    if (shouldRebalance) {
      const scored: Array<{ symbol: string; score: bigint }> = [];
      for (const [sym, h] of stateData.history) {
        if (h.closes.length >= 6) {
          const len = h.closes.length;
          const cNow = h.closes[len - 1];
          const c5 = h.closes[len - 1 - 5] ?? h.closes[0];
          const c18Index = len - 19;
          const c18 = c18Index >= 0 ? h.closes[c18Index] : h.closes[0];
          const ret18 = cNow - c18;
          const ret5 = cNow - c5;
          const score = (ret18 * 55n) / 100n - ret5;
          scored.push({ symbol: sym, score });
        }
      }

      scored.sort((a, b) => {
        if (b.score !== a.score) {
          return b.score > a.score ? 1 : -1;
        }
        return a.symbol.localeCompare(b.symbol);
      });

      const validWant: string[] = [];
      for (const item of scored) {
        const cd = stateData.cooldowns.get(item.symbol) || 0;
        if (item.score > 0n && state.seq >= cd) {
          validWant.push(item.symbol);
          if (validWant.length === 3) break;
        }
      }
      wantSymbols = validWant;

      for (const [sym, pos] of state.positions) {
        if (!wantSymbols.includes(sym)) {
          const alreadySelling = orders.some(o => o.side === 'sell' && o.symbol === sym);
          if (!alreadySelling) {
            orders.push({
              side: 'sell',
              symbol: sym,
              qty: pos.qty,
              max_slippage_bps: 450,
            });
            sellsOccurred = true;
          }
        }
      }

      const wantNotHeld = wantSymbols.filter(sym => !state.positions.has(sym));
      if (sellsOccurred) {
        stateData.pendingBuys = wantNotHeld;
      } else {
        executedPendingBuys.push(...wantNotHeld);
      }
    }

    const totalPositionsCount = state.positions.size + orders.filter(o => o.side === 'buy').length - orders.filter(o => o.side === 'sell').length;
    const fallbackTriggered = stateData.tradableBarsSeen > 36 && filledTradesCount < 8 && totalPositionsCount === 0 && stateData.pendingBuys.length === 0;

    let symbolsToBuy: string[] = [];
    if (fallbackTriggered) {
      const scoredAll: Array<{ symbol: string; score: bigint }> = [];
      for (const [sym, h] of stateData.history) {
        if (h.closes.length >= 6) {
          const len = h.closes.length;
          const cNow = h.closes[len - 1];
          const c5 = h.closes[len - 1 - 5] ?? h.closes[0];
          const c18Index = len - 1 - 18;
          const c18 = c18Index >= 0 ? h.closes[c18Index] : h.closes[0];
          const score = ((cNow - c18) * 55n) / 100n - (cNow - c5);
          scoredAll.push({ symbol: sym, score });
        }
      }
      scoredAll.sort((a, b) => (b.score > a.score ? 1 : b.score < a.score ? -1 : a.symbol.localeCompare(b.symbol)));
      symbolsToBuy = scoredAll.slice(0, 2).map(x => x.symbol);
    } else {
      symbolsToBuy = Array.from(new Set(executedPendingBuys));
    }

    for (const sym of symbolsToBuy) {
      if (state.positions.has(sym)) continue;
      if (orders.length >= state.hello.caps.max_orders_per_bar) break;
      if (state.positions.size >= state.hello.caps.max_open_positions) break;

      let targetNotional = (state.equity * 72n) / 100n / 3n;
      if (fallbackTriggered) {
        targetNotional = (state.equity * 6n) / 100n;
      }

      let notional = targetNotional;
      const cashCap = state.cash / BigInt(Math.max(1, symbolsToBuy.length));
      if (notional > cashCap) notional = cashCap;

      const room = state.weightRoom(sym);
      if (notional > room) notional = room;

      if (notional < BigInt(state.hello.fees.min_notional_quote_units)) continue;

      orders.push({
        side: 'buy',
        symbol: sym,
        notional_quote_units: notional,
        max_slippage_bps: 350,
      });

      let h = stateData.history.get(sym);
      if (h) {
        const cc = state.close(sym);
        if (cc !== null && cc > h.peak) {
          h.peak = cc;
        }
      }
    }

    return orders;
  },
});
