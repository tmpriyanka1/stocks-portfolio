/**
 * LEDGER.JS - Transaction History & Advanced Filtering
 * 
 * CODE FLOW & ARCHITECTURE:
 * 1. INITIALIZATION: Sets up the transaction viewer, handles date range picker logic (30d, YTD, All Time), and sets up filter buttons.
 * 2. DATA FETCHING: Retrieves raw trades and cash ledger actions from the backend API (`/api/trades` and `/api/cash`).
 * 3. FILTERING PIPELINE: Sorts and filters the historical transactions based on the user's active selections (Asset Type, Action, Date Ranges).
 * 4. HISTORICAL P&L CALCULATION: Reconstructs closed positions by matching past BUY/SELL batches (FIFO logic) to calculate Historical Realized P&L accurately.
 * 5. TABLE RENDERING: Maps over the filtered transaction list and renders the detailed HTML table, including profit badges, stop-losses, and exact transaction timestamps.
 * 6. EDITING MODALS: Houses the logic to click any historical transaction, open an edit modal, and send PUT/DELETE requests to correct mistakes in the backend.
 */
const isLocalhost = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
const BASE_BACKEND_URL = isLocalhost ? 'http://127.0.0.1:5001/api/' : '/api/';

const LOCAL_BACKEND_CONFIG = {
  endpointUrl: BASE_BACKEND_URL + "trades"
};

const CLOUD_ENDPOINT = {
  endpointUrl: BASE_BACKEND_URL
};

const defaultAssetData = {
  'NVDA': { name: 'NVIDIA Corporation', currentPrice: 485.00, stopLoss: 380.00, change24h: 3.25, icon: 'NV' },
  'AAPL': { name: 'Apple Inc.', currentPrice: 175.50, stopLoss: 150.00, change24h: 1.92, icon: 'AP' },
  'TSLA': { name: 'Tesla Inc.', currentPrice: 198.20, stopLoss: 185.00, change24h: -2.17, icon: 'TS' },
  'SPY': { name: 'SPDR S&P 500 ETF Trust', currentPrice: 512.42, stopLoss: 490.00, change24h: 0.45, icon: 'SP' },
  'SPX': { name: 'S&P 500 Index', currentPrice: 5120.30, stopLoss: 5000.00, change24h: 0.52, icon: 'SX' },
  'NVDA $490 Call': { name: 'Exp 07/16/26 • Buy to Open', currentPrice: 18.50, stopLoss: 12.00, change24h: 20.31, icon: 'OC' },
  'AAPL $180 Call': { name: 'Exp 06/18/26 • Buy to Open', currentPrice: 4.80, stopLoss: 4.00, change24h: -13.43, icon: 'OC' }
};

let tickersDb = {};
async function loadTickersDb() {
  if (Object.keys(tickersDb).length > 0) return;
  try {
    const res = await fetch('tickers.json');
    if (res.ok) {
      tickersDb = await res.json();
    }
  } catch (e) {
    console.warn('Failed to load tickers.json:', e);
  }
}

function getVal(obj, key) {
  if (!obj) return undefined;
  if (obj[key] !== undefined) return obj[key];
  const lowerKey = key.toLowerCase();
  for (const k in obj) {
    if (k.toLowerCase() === lowerKey) {
      return obj[k];
    }
  }
  return undefined;
}

function getDefaultAsset(ticker) {
  if (!ticker) return {};
  const upper = ticker.trim().toUpperCase();
  if (defaultAssetData[upper]) return defaultAssetData[upper];
  for (const key in defaultAssetData) {
    if (key.trim().toUpperCase() === upper) {
      return defaultAssetData[key];
    }
  }
  return {};
}

function resolveAssetName(ticker) {
  const capitalized = ticker.trim().toUpperCase();

  let marketPrices = {};
  try {
    marketPrices = JSON.parse(localStorage.getItem('portfolio_market_prices') || '{}');
  } catch (e) { }

  if (marketPrices[capitalized] && marketPrices[capitalized].name && marketPrices[capitalized].name !== capitalized) {
    return marketPrices[capitalized].name;
  }

  const defAsset = getDefaultAsset(ticker);
  if (defAsset && defAsset.name && !defAsset.name.toLowerCase().startsWith('exp ')) {
    return defAsset.name;
  }
  if (tickersDb && tickersDb[capitalized]) {
    return tickersDb[capitalized];
  }

  // Try matching option underlying ticker
  const isOption = ticker.includes('@') || (/\$\d/.test(ticker) && /\b(call|put)\b/i.test(ticker));
  if (isOption) {
    const underlying = ticker.split(/[\s$@]/)[0].toUpperCase();
    if (marketPrices[underlying] && marketPrices[underlying].name) {
      return marketPrices[underlying].name;
    }
    const undAsset = getDefaultAsset(underlying);
    if (undAsset && undAsset.name) {
      return undAsset.name;
    }
    if (tickersDb && tickersDb[underlying]) {
      return tickersDb[underlying];
    }
  }

  // Fallback to extraction from regex
  const underlyingMatch = ticker.match(/^([A-Za-z]+)/);
  if (underlyingMatch) {
    const underlying = underlyingMatch[1].toUpperCase();
    if (marketPrices[underlying] && marketPrices[underlying].name) {
      return marketPrices[underlying].name;
    }
    const undAsset = getDefaultAsset(underlying);
    if (undAsset && undAsset.name) {
      return undAsset.name;
    }
    if (tickersDb && tickersDb[underlying]) {
      return tickersDb[underlying];
    }
  }

  return capitalized;
}

const SIMULATED_TODAY = new Date();

let currentStartDate = null;
let currentEndDate = null;
let currentRangeType = 'daily';



document.addEventListener('DOMContentLoaded', () => {
  // Apply saved color theme
  const savedAccent = localStorage.getItem('portfolio_accent_color');
  if (savedAccent) {
    applyAccentColor(savedAccent);
  }

  initNavigationRedirects();
  initAINotesCollapsible();

  // Load tickers DB, then initialize dropdowns and render ledger
  loadTickersDb().then(() => {
    initDropdownFilters();
  });

  // Background cloud pull — updates UI silently once fresh data arrives
  pullCloudData();
});

function applyAccentColor(hexColor) {
  document.documentElement.style.setProperty('--accent', hexColor);
  const r = parseInt(hexColor.slice(1, 3), 16);
  const g = parseInt(hexColor.slice(3, 5), 16);
  const b = parseInt(hexColor.slice(5, 7), 16);
  document.documentElement.style.setProperty('--accent-glow', `rgba(${r}, ${g}, ${b}, 0.15)`);
}

/**
 * Checks if a transaction is within a start/end date range
 */
function isTxInRange(tx, startDate, endDate) {
  if (!tx || !tx.date) return false;
  const txDate = new Date(tx.date);
  if (isNaN(txDate.getTime())) return false; // Skip malformed dates
  if (!startDate || !endDate) return false;
  return txDate >= startDate && txDate <= endDate;
}

function getAllTransactions() {
  let txs = [];
  const stored = localStorage.getItem('portfolio_transactions');
  if (stored) {
    try {
      txs = JSON.parse(stored);
    } catch (e) {
      txs = [];
    }
  }
  return txs;
}

/**
 * Filters the transaction list by start and end dates
 */
function getFilteredTransactions(startDate, endDate) {
  const txs = getAllTransactions();
  return txs.filter(tx => isTxInRange(tx, startDate, endDate));
}

/**
 * Splits a ticker's chronologically sorted transactions into independent trade cycles.
 * Whenever running net shares returns to 0 (position fully closed), the current trade
 * cycle ends so any future re-entry on the same ticker starts fresh as a new trade.
 */
function splitIntoTradeCycles(sortedTxs) {
  const cycles = [];
  let currentCycle = [];
  let runningShares = 0;

  sortedTxs.forEach(tx => {
    const sharesNum = parseFloat(tx.shares) || 0;
    const action = String(tx.action || 'BUY').toUpperCase();
    currentCycle.push(tx);
    if (action === 'BUY') {
      runningShares += sharesNum;
    } else if (action === 'SELL') {
      runningShares -= sharesNum;
    }
    if (Math.abs(runningShares) < 1e-9) {
      runningShares = 0;
      cycles.push(currentCycle);
      currentCycle = [];
    }
  });

  if (currentCycle.length > 0) {
    cycles.push(currentCycle);
  }

  return cycles;
}

/**
 * Groups raw transactions by ticker & trade cycle and computes weighted metrics
 */
function groupTransactionsByTicker(transactions, startDate, endDate) {
  let start = (startDate instanceof Date) ? startDate : null;
  let end = (endDate instanceof Date) ? endDate : null;

  if (!start || !end) {
    if (typeof startDate === 'string') {
      const refDate = new Date(SIMULATED_TODAY.getTime());
      if (startDate === 'daily') {
        start = new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate(), 0, 0, 0);
        end = new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate(), 23, 59, 59, 999);
      } else if (startDate === 'weekly') {
        start = new Date(refDate.getTime() - 7 * 24 * 60 * 60 * 1000);
        end = refDate;
      } else if (startDate === 'monthly') {
        start = new Date(refDate.getTime() - 30 * 24 * 60 * 60 * 1000);
        end = refDate;
      } else if (startDate === 'yearly') {
        start = new Date(refDate.getFullYear() - 1, refDate.getMonth(), refDate.getDate(), 12, 0, 0);
        end = refDate;
      } else {
        start = new Date(0);
        end = new Date();
      }
    } else {
      start = new Date(0);
      end = new Date();
    }
  }

  const groups = {};
  transactions.forEach(tx => {
    if (!tx || !tx.ticker) return;
    if (tx.ticker === 'CASH' || tx.assetType === 'CASH') return;
    const ticker = tx.ticker;
    const assetType = tx.assetType || 'stocks';
    if (!groups[ticker]) {
      groups[ticker] = {
        ticker: ticker,
        assetType: assetType,
        transactions: []
      };
    }
    groups[ticker].transactions.push(tx);
  });

  const results = [];
  for (const ticker in groups) {
    const g = groups[ticker];
    g.transactions.sort((a, b) => new Date(a.date) - new Date(b.date));

    const cycles = splitIntoTradeCycles(g.transactions);

    cycles.forEach((cycleTxs, cycleIndex) => {
      let runningShares = 0;
      let realizedPLInRange = 0;
      let realizedPLAllTime = 0;
      let buyQtyInRange = 0;
      let buyValInRange = 0;
      let sellQtyInRange = 0;
      let sellValInRange = 0;
      let hasSellInRange = false;
      const inRangeTransactions = [];

      // Rolling balance as of end date
      let netSharesAsOfEndDate = 0;
      let avgBuyAsOfEndDate = 0;
      let avgShortAsOfEndDate = 0;
      let lots = []; // FIFO queue

      cycleTxs.forEach(tx => {
        const sharesNum = parseFloat(tx.shares) || 0;
        const priceNum = parseFloat(tx.price) || 0;
        const action = tx.action || 'BUY';
        const txDate = new Date(tx.date);
        const isBeforeOrOnEnd = txDate <= end;
        const inRange = txDate >= start && txDate <= end;

        if (action === 'BUY') {
          let realizedPnL = 0;
          if (runningShares < 0) {
            // Covering a short
            let sharesToCover = sharesNum;
            while (sharesToCover > 0 && lots.length > 0) {
              let lot = lots[0];
              let coveredNow = Math.min(sharesToCover, lot.shares);
              realizedPnL += coveredNow * (lot.price - priceNum); // Inverted logic for shorts
              
              if (lot.shares <= sharesToCover) {
                sharesToCover -= lot.shares;
                lots.shift();
              } else {
                lot.shares -= sharesToCover;
                sharesToCover = 0;
              }
            }
            
            if (sharesToCover > 0) {
              // Flipped to long
              lots.push({ shares: sharesToCover, price: priceNum });
            }
          } else {
            // Adding to long
            lots.push({ shares: sharesNum, price: priceNum });
          }
          runningShares += sharesNum;

          if (realizedPnL !== 0) {
            realizedPLAllTime += realizedPnL;
          }

          if (inRange) {
            buyQtyInRange += sharesNum;
            buyValInRange += sharesNum * priceNum;
            if (realizedPnL !== 0) {
              realizedPLInRange += realizedPnL;
            }
            inRangeTransactions.push(tx);
          }
        } else if (action === 'SELL') {
          let realizedPnL = 0;
          if (runningShares > 0) {
            // Closing a long
            let sharesToClose = sharesNum;
            while (sharesToClose > 0 && lots.length > 0) {
              let lot = lots[0];
              let closedNow = Math.min(sharesToClose, lot.shares);
              realizedPnL += closedNow * (priceNum - lot.price); // Standard logic for longs
              
              if (lot.shares <= sharesToClose) {
                sharesToClose -= lot.shares;
                lots.shift();
              } else {
                lot.shares -= sharesToClose;
                sharesToClose = 0;
              }
            }
            
            if (sharesToClose > 0) {
              // Flipped to short
              lots.push({ shares: sharesToClose, price: priceNum });
            }
          } else {
            // Adding to short
            lots.push({ shares: sharesNum, price: priceNum });
          }
          runningShares -= sharesNum;

          if (realizedPnL !== 0) {
            realizedPLAllTime += realizedPnL;
          }

          if (inRange) {
            sellQtyInRange += sharesNum;
            sellValInRange += sharesNum * priceNum;
            hasSellInRange = true;
            if (realizedPnL !== 0) {
              realizedPLInRange += realizedPnL;
            }
            inRangeTransactions.push(tx);
          }
        }

        if (isBeforeOrOnEnd) {
          netSharesAsOfEndDate = runningShares;
          let totalCost = 0;
          let totalShares = 0;
          lots.forEach(lot => {
            totalCost += lot.shares * lot.price;
            totalShares += lot.shares;
          });
          const currentAvg = totalShares > 0 ? totalCost / totalShares : 0;
          
          if (runningShares > 0) {
            avgBuyAsOfEndDate = currentAvg;
            avgShortAsOfEndDate = 0;
          } else if (runningShares < 0) {
            avgShortAsOfEndDate = currentAvg;
            avgBuyAsOfEndDate = 0;
          } else {
            avgBuyAsOfEndDate = 0;
            avgShortAsOfEndDate = 0;
          }
        }
      });

      // Compute net shares today (for this trade cycle)
      let runningSharesAllTime = 0;
      let allTimeSellQty = 0;
      let allTimeSellVal = 0;
      let allTimeBuyQty = 0;
      let allTimeBuyVal = 0;
      cycleTxs.forEach(tx => {
        const sharesNum = parseFloat(tx.shares) || 0;
        const priceNum = parseFloat(tx.price) || 0;
        const action = tx.action || 'BUY';
        if (action === 'BUY') {
          runningSharesAllTime += sharesNum;
          allTimeBuyQty += sharesNum;
          allTimeBuyVal += sharesNum * priceNum;
        } else if (action === 'SELL') {
          runningSharesAllTime -= sharesNum;
          allTimeSellQty += sharesNum;
          allTimeSellVal += sharesNum * priceNum;
        }
      });
      const currentSharesToday = runningSharesAllTime;
      const allTimeSellAvg = allTimeSellQty > 0 ? (allTimeSellVal / allTimeSellQty) : 0;
      const allTimeBuyAvg = allTimeBuyQty > 0 ? (allTimeBuyVal / allTimeBuyQty) : 0;

      if (netSharesAsOfEndDate !== 0 || hasSellInRange) {
        const avgBuy = netSharesAsOfEndDate === 0
          ? (allTimeBuyAvg || (buyQtyInRange > 0 ? (buyValInRange / buyQtyInRange) : 0))
          : (avgBuyAsOfEndDate || (buyQtyInRange > 0 ? (buyValInRange / buyQtyInRange) : allTimeBuyAvg));
        const avgSell = sellQtyInRange > 0 ? (sellValInRange / sellQtyInRange) : allTimeSellAvg;

        results.push({
          ticker: g.ticker,
          cycleIndex: cycleIndex,
          assetType: g.assetType,
          buyQty: buyQtyInRange,
          buyAvg: avgBuy,
          sellQty: sellQtyInRange,
          sellAvg: avgSell,
          netShares: netSharesAsOfEndDate,
          realizedPL: realizedPLInRange,
          realizedPLAllTime: realizedPLAllTime,
          transactions: cycleTxs,
          inRangeTransactions: inRangeTransactions,
          hasSellInRange: hasSellInRange,
          currentSharesToday: currentSharesToday,
          avgBuyAsOfEndDate: avgBuyAsOfEndDate,
          avgShortAsOfEndDate: avgShortAsOfEndDate
        });
      }
    });
  }

  return results;
}

function cleanAssetName(name) {
  if (!name) return '';
  // If the name is just a raw options contract ticker (e.g. contains $ strike and Call/Put),
  // we replace it with the underlying stock name to keep the layout clean and remove clutter.
  const isOptionName = /\$\d/.test(name) && /\b(call|put)\b/i.test(name);
  if (isOptionName) {
    const rootMatch = name.match(/^([A-Za-z]+)/);
    if (rootMatch) {
      const root = rootMatch[1].toUpperCase();
      if (defaultAssetData[root] && defaultAssetData[root].name) {
        return defaultAssetData[root].name
          .replace(/\b(Corporation|Corp|Inc|Incorporated|LLC|Ltd|Co)\b\.?/gi, '')
          .trim();
      }
      return root;
    }
  }
  return name
    .replace(/\b(Corporation|Corp|Inc|Incorporated|LLC|Ltd|Co)\b\.?/gi, '')
    .trim();
}

function getAssetName(ticker) {
  let marketPrices = {};
  try {
    marketPrices = JSON.parse(localStorage.getItem('portfolio_market_prices') || '{}');
  } catch (e) {
    marketPrices = {};
  }

  if (marketPrices[ticker] && marketPrices[ticker].name) {
    return marketPrices[ticker].name;
  }

  return resolveAssetName(ticker);
}

function normalizeCycleExpiry(txs) {
  if (!Array.isArray(txs)) return '';
  const match = txs.find(tx => tx && (tx.expiryDate || tx['Expiry Date'] || tx.expiry));
  if (!match) return '';
  return String(match.expiryDate || match['Expiry Date'] || match.expiry).trim().toUpperCase();
}

function formatTradeCycleDateRange(txs) {
  if (!Array.isArray(txs) || txs.length === 0) return '';
  const times = txs
    .map(tx => tx && tx.date ? new Date(tx.date).getTime() : NaN)
    .filter(t => !isNaN(t));
  if (times.length === 0) return '';

  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const first = new Date(Math.min(...times));
  const last = new Date(Math.max(...times));
  const sameYear = first.getFullYear() === last.getFullYear();
  const sameDay = sameYear && first.getMonth() === last.getMonth() && first.getDate() === last.getDate();

  const fmt = (d, includeYear) =>
    `${months[d.getMonth()]} ${d.getDate()}${includeYear ? `, ${d.getFullYear()}` : ''}`;

  if (sameDay) return fmt(first, false);
  return `${fmt(first, !sameYear)} – ${fmt(last, !sameYear)}`;
}

/**
 * Combines closed trade cycles within the selected reporting period ONLY when
 * they share the exact same ticker AND expiry date. Different expiries remain
 * separate cards, and active/sold-later cards are never merged with closed ones.
 */
function mergeCompletedCardsByContract(completedCards) {
  const byContract = new Map();

  completedCards.forEach(card => {
    const expiryKey = normalizeCycleExpiry(card.transactions);
    const key = `${String(card.ticker || '').trim().toUpperCase()}|||${expiryKey}`;
    if (!byContract.has(key)) {
      byContract.set(key, []);
    }
    byContract.get(key).push(card);
  });

  const merged = [];
  byContract.forEach(group => {
    if (group.length === 1) {
      merged.push(group[0]);
      return;
    }

    const base = group[0];
    const allTxs = group
      .flatMap(c => c.transactions || [])
      .sort((a, b) => new Date(a.date) - new Date(b.date));
    const allInRangeTxs = group
      .flatMap(c => c.inRangeTransactions || [])
      .sort((a, b) => new Date(a.date) - new Date(b.date));

    let totalBuyQty = 0;
    let totalBuyVal = 0;
    let totalSellQtyInRange = 0;
    let totalSellValInRange = 0;
    let totalSellQtyAll = 0;
    let totalSellValAll = 0;

    allTxs.forEach(tx => {
      const qty = parseFloat(tx.shares) || 0;
      const price = parseFloat(tx.price) || 0;
      const action = String(tx.action || 'BUY').toUpperCase();
      if (action === 'BUY') {
        totalBuyQty += qty;
        totalBuyVal += qty * price;
      } else if (action === 'SELL') {
        totalSellQtyAll += qty;
        totalSellValAll += qty * price;
      }
    });

    allInRangeTxs.forEach(tx => {
      const qty = parseFloat(tx.shares) || 0;
      const price = parseFloat(tx.price) || 0;
      if (String(tx.action || '').toUpperCase() === 'SELL') {
        totalSellQtyInRange += qty;
        totalSellValInRange += qty * price;
      }
    });

    const combinedBuyQty = group.reduce((s, c) => s + (c.buyQty || 0), 0);
    const combinedSellQty = group.reduce((s, c) => s + (c.sellQty || 0), 0);
    const combinedRealizedPL = group.reduce((s, c) => s + (c.realizedPL || 0), 0);
    const combinedRealizedAllTime = group.reduce((s, c) => s + (c.realizedPLAllTime || 0), 0);

    const mergedCycles = group.map((c, idx) => {
      const cTxs = (c.transactions || []).slice().sort((a, b) => new Date(a.date) - new Date(b.date));
      let cBuyQty = 0;
      let cBuyVal = 0;
      let cSellQty = 0;
      let cSellVal = 0;
      cTxs.forEach(tx => {
        const qty = parseFloat(tx.shares) || 0;
        const price = parseFloat(tx.price) || 0;
        const act = String(tx.action || 'BUY').toUpperCase();
        if (act === 'BUY') {
          cBuyQty += qty;
          cBuyVal += qty * price;
        } else if (act === 'SELL') {
          cSellQty += qty;
          cSellVal += qty * price;
        }
      });
      return {
        tradeNumber: idx + 1,
        dateRange: formatTradeCycleDateRange(cTxs),
        boughtQty: cBuyQty,
        buyAvg: cBuyQty > 0 ? (cBuyVal / cBuyQty) : (c.buyAvg || 0),
        soldQty: cSellQty,
        sellAvg: cSellQty > 0 ? (cSellVal / cSellQty) : (c.sellAvg || 0),
        realizedPL: c.realizedPL || 0,
        transactions: cTxs
      };
    });

    merged.push({
      ...base,
      buyQty: combinedBuyQty,
      buyAvg: totalBuyQty > 0 ? (totalBuyVal / totalBuyQty) : base.buyAvg,
      sellQty: combinedSellQty,
      sellAvg: totalSellQtyInRange > 0
        ? (totalSellValInRange / totalSellQtyInRange)
        : (totalSellQtyAll > 0 ? (totalSellValAll / totalSellQtyAll) : base.sellAvg),
      netShares: 0,
      avgBuyAsOfEndDate: 0,
      avgShortAsOfEndDate: 0,
      realizedPL: combinedRealizedPL,
      realizedPLAllTime: combinedRealizedAllTime,
      transactions: allTxs,
      inRangeTransactions: allInRangeTxs,
      mergedCycles: mergedCycles,
      hasSellInRange: group.some(c => c.hasSellInRange),
      currentSharesToday: 0
    });
  });

  return merged;
}

function getOptionExpiry(ticker, name, cycleTransactions) {
  const formatExpVal = (exp) => {
    let formattedExp = exp;
    const ymdMatch = exp.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (ymdMatch) {
      formattedExp = `${parseInt(ymdMatch[2], 10)}/${parseInt(ymdMatch[3], 10)}/${ymdMatch[1].slice(-2)}`;
    }
    return `Exp ${formattedExp}`;
  };

  // 0. Prefer expiry date from this specific trade cycle's own transactions
  if (Array.isArray(cycleTransactions) && cycleTransactions.length > 0) {
    const cycleMatch = cycleTransactions.find(tx => tx && (tx.expiryDate || tx['Expiry Date'] || tx.expiry));
    if (cycleMatch) {
      return formatExpVal(cycleMatch.expiryDate || cycleMatch['Expiry Date'] || cycleMatch.expiry);
    }
  }

  // 1. Try to find from local storage transactions (newest-first so old closed cycles are not picked)
  try {
    const stored = localStorage.getItem('portfolio_transactions');
    if (stored) {
      const txs = JSON.parse(stored).slice().sort((a, b) => new Date(a.date) - new Date(b.date));
      for (let i = txs.length - 1; i >= 0; i--) {
        const tx = txs[i];
        if (tx && tx.ticker === ticker && (tx.expiryDate || tx['Expiry Date'] || tx.expiry)) {
          return formatExpVal(tx.expiryDate || tx['Expiry Date'] || tx.expiry);
        }
      }
    }
  } catch (e) {
    console.warn(e);
  }

  // 2. Try to extract date from ticker string FIRST (most reliable)
  const tickerDateMatch = ticker.match(/\b(\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)\b/);
  if (tickerDateMatch) return `Exp ${tickerDateMatch[1]}`;

  // 3. Try to get it from defaultAssetData case-insensitively
  const defaultAsset = getDefaultAsset(ticker);
  if (defaultAsset && defaultAsset.name) {
    const nameMatch = defaultAsset.name.match(/Exp\s+(\d{1,2}\/\d{1,2}\/\d{2,4})/i);
    if (nameMatch) return `Exp ${nameMatch[1]}`;
  }

  // 4. Fallback: try name field if it contains "Exp MM/DD/YY"
  if (name) {
    const nameMatch = name.match(/Exp\s+(\d{1,2}\/\d{1,2}\/\d{2,4})/i);
    if (nameMatch) return `Exp ${nameMatch[1]}`;
  }
  return '';
}

function formatDateTime(d) {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const monthName = months[d.getMonth()];
  const day = d.getDate();
  const year = d.getFullYear();
  const datePart = `${monthName} ${day},${year}`;

  let hours = d.getHours();
  const minutes = String(d.getMinutes()).padStart(2, '0');
  const seconds = String(d.getSeconds()).padStart(2, '0');
  const ampm = hours >= 12 ? 'PM' : 'AM';
  hours = hours % 12;
  hours = hours ? hours : 12;
  const timePart = `${hours}:${minutes}:${seconds} ${ampm}`;
  return `${datePart} ${timePart}`;
}

function isQuickDrawerComment(comment) {
  if (!comment) return false;
  const trimmed = comment.trim();
  return trimmed === 'Quick buy from portfolio drawer' || trimmed === 'Quick sell from portfolio drawer';
}

function formatOptionTicker(ticker) {
  const strikeMatch = ticker.match(/\$(\d+(?:\.\d+)?)/);
  const strikePrice = strikeMatch ? strikeMatch[1] : null;
  const expiryMatch = ticker.match(/\b(\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)\b/);
  const expiry = expiryMatch ? expiryMatch[1] : null;
  const rootMatch = ticker.match(/^([A-Za-z]+)/);
  const root = rootMatch ? rootMatch[1].toUpperCase() : ticker.split(' ')[0].toUpperCase();
  if (strikePrice) {
    return `${root} [$${strikePrice}]${expiry ? ' ' + expiry : ''}`;
  }
  return ticker;
}

/**
 * Builds HTML code dynamically for a grouped Position Master Card
 */
function createMasterCardHTML(cardData, listType) {
  // Dual-source options detection: type field OR ticker pattern ($price + CALL/PUT)
  const isOption = cardData.assetType === 'options'
    || (/\$\d/.test(cardData.ticker) && /\b(call|put)\b/i.test(cardData.ticker));
  // Options: apply standard 100-share leverage multiplier to P&L display
  const multiplier = isOption ? 100 : 1;

  const buyAvgVal = cardData.avgBuyAsOfEndDate || cardData.buyAvg || 0;
  const buyAvgStr = buyAvgVal > 0 ? `$${buyAvgVal.toFixed(2)}` : '—';
  const sellAvgStr = cardData.sellAvg > 0 ? `$${cardData.sellAvg.toFixed(2)}` : '—';

  // Retrieve current market price for Unrealized P&L
  let marketPrices = {};
  try {
    marketPrices = JSON.parse(localStorage.getItem('portfolio_market_prices') || '{}');
  } catch (e) {
    marketPrices = {};
  }
  const marketEntry = getVal(marketPrices, cardData.ticker) || {};
  let currentPrice = parseFloat(marketEntry.currentPrice);
  if (isNaN(currentPrice)) {
    const defaultAsset = getDefaultAsset(cardData.ticker) || {};
    currentPrice = parseFloat(defaultAsset.currentPrice) || buyAvgVal || 0;
  }

  // Inject dynamic badges based on state matrix check (using calculateTradeStatus)
  const badge = cardData.hasOwnProperty('badgeOverride') && cardData.badgeOverride
    ? cardData.badgeOverride
    : calculateTradeStatus(cardData);
  
  let badgeHTML = '';
  if (badge) {
    badgeHTML = `<span class="badge ${badge.class}">${badge.icon} ${badge.label}</span>`;
  }

  const isSoldLater = badge && badge.type === 'sold_later';

  // 3-Tier P&L calculations
  let realizedPL = 0;
  if (listType === 'active') {
    if (isSoldLater) {
      realizedPL = (cardData.realizedPLAllTime || 0) * multiplier;
    } else {
      realizedPL = (cardData.realizedPL || 0) * multiplier;
    }
  } else {
    realizedPL = (cardData.realizedPL || 0) * multiplier;
  }
  
  const unrealizedPL = (cardData.netShares * currentPrice - cardData.netShares * buyAvgVal) * multiplier;

  let rightColumnHTML = '';
  if (listType === 'active') {
    const valueAmt = cardData.netShares * currentPrice * multiplier;
    rightColumnHTML = `
      <span class="stat-mini-label">Value</span>
      <span class="stat-mini-value">$${valueAmt.toFixed(2)}</span>
    `;
  } else {
    rightColumnHTML = `
      <span class="stat-mini-label">Sell Average</span>
      <span class="stat-mini-value">${sellAvgStr}${isOption ? ' <span class="option-multiplier-hint">×100</span>' : ''}</span>
    `;
  }

  // Class / sign formatting
  let realizedClass = 'pnl-neutral';
  let realizedSign = '';
  if (isSoldLater) {
    realizedClass = 'pnl-warning" style="color: #f59e0b;'; // Orange/Yellow
    if (realizedPL > 0) realizedSign = '+';
    else if (realizedPL < 0) realizedSign = '-';
  } else {
    if (realizedPL > 0) { realizedClass = 'pnl-up'; realizedSign = '+'; }
    else if (realizedPL < 0) { realizedClass = 'pnl-down'; realizedSign = '-'; }
  }

  let unrealizedClass = 'pnl-neutral';
  let unrealizedSign = '';
  if (unrealizedPL > 0) { unrealizedClass = 'pnl-up'; unrealizedSign = '+'; }
  else if (unrealizedPL < 0) { unrealizedClass = 'pnl-down'; unrealizedSign = '-'; }

  const assetTypeLabel = isOption ? 'Option' : 'Stock';

  // OPTIONS CONTRACT SPECIFICATION PARSER
  let optionBadgeHTML = '';
  let colorPillarHTML = '';
  if (isOption) {
    const contractType = /\bCall\b/i.test(cardData.ticker) ? 'call'
      : /\bPut\b/i.test(cardData.ticker) ? 'put' : null;
    if (contractType) {
      optionBadgeHTML += `<span class="option-badge ${contractType}">${contractType.toUpperCase()}</span>`;
      colorPillarHTML = `<span class="color-pillar ${contractType}" title="${contractType.toUpperCase()}"></span>`;
    }
  }

  const displayTicker = isOption ? formatOptionTicker(cardData.ticker) : cardData.ticker;
  const rawAssetName = getAssetName(cardData.ticker);
  const cleanName = cleanAssetName(rawAssetName);
  const optionExpiry = isOption ? getOptionExpiry(cardData.ticker, rawAssetName, cardData.transactions) : '';
  const tradeDateRange = formatTradeCycleDateRange(cardData.transactions);
  const cycleCountLabel = Array.isArray(cardData.mergedCycles) && cardData.mergedCycles.length > 1
    ? `${cardData.mergedCycles.length} trades`
    : '';
  const metaSubline = [optionExpiry, tradeDateRange, cycleCountLabel].filter(Boolean).join(' • ');

  const renderTimelineItem = (tx) => {
    if (!tx) return '';

    const txDate = tx.date ? new Date(tx.date) : new Date();
    const action = tx.action || 'BUY';
    const actionClass = action.toLowerCase();
    const actionLabel = action === 'SELL' ? 'Sold' : 'Bought';

    const sharesVal = parseFloat(tx.shares) || 0;
    const priceVal = parseFloat(tx.price) || 0;
    const comment = tx.comment || '';

    const dateTimeStr = formatDateTime(txDate);

    // Filter out quick buy/sell drawer comments
    let displayComment = comment;
    if (isQuickDrawerComment(displayComment)) {
      displayComment = '';
    }

    const sessionRole = typeof window.getSessionRole === 'function' ? window.getSessionRole() : '';
    const localUser = localStorage.getItem('logged_in_username') || '';
    const isAdmin = sessionRole === 'admin' || localUser.toLowerCase() === 'admin';
    
    const safeComment = (comment || '').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    
    const adminControls = isAdmin ? `
      <div class="timeline-controls" style="margin-left: auto; display: flex; gap: 8px;">
        <button class="glass-btn" style="padding: 4px 8px; font-size: 10px; border-radius: 4px; background: rgba(59,130,246,0.15); border: 1px solid rgba(59,130,246,0.35); color: #60a5fa; cursor: pointer; font-weight: 600;" onclick="editSingleTrade('${cardData.ticker}', '${tx.date}', ${sharesVal}, ${priceVal}, this.getAttribute('data-comment'), '${action}')" data-comment="${safeComment}" title="Edit Trade">Edit</button>
        <button class="glass-btn" style="padding: 4px 8px; font-size: 10px; border-radius: 4px; background: rgba(239,68,68,0.12); border: 1px solid rgba(239,68,68,0.35); color: #f87171; cursor: pointer; font-weight: 600;" onclick="deleteSingleTrade('${cardData.ticker}', '${tx.date}', '${action}', ${sharesVal}, ${priceVal})" title="Delete Trade">Delete</button>
      </div>
    ` : '';

    return `
          <div class="timeline-item ${actionClass}" style="display: flex; flex-direction: column;">
            <div class="timeline-dot"></div>
            <div class="timeline-header" style="display: flex; align-items: center; width: 100%;">
              <span class="timeline-action-text">${actionLabel} ${sharesVal} @ $${priceVal.toFixed(2)} - ${dateTimeStr}</span>
              ${adminControls}
            </div>
            ${displayComment ? `<div class="timeline-comment">${displayComment}</div>` : ''}
          </div>
        `;
  };

  // Generate timeline nodes (grouped per closed cycle when multiple same-contract trades are combined)
  let timelineHTML = '';
  if (cardData.transactions.length === 0) {
    timelineHTML = `<div style="padding: 10px 0; font-size: 11px; color: var(--text-muted); text-align: center; font-style: italic;">No transactions in this period.</div>`;
  } else if (Array.isArray(cardData.mergedCycles) && cardData.mergedCycles.length > 1) {
    timelineHTML = cardData.mergedCycles.slice().reverse().map(cycle => {
      const cyclePL = (cycle.realizedPL || 0) * multiplier;
      const cyclePLClass = cyclePL > 0 ? 'pnl-up' : cyclePL < 0 ? 'pnl-down' : 'pnl-neutral';
      const cyclePLSign = cyclePL > 0 ? '+' : cyclePL < 0 ? '-' : '';
      const cycleQtyUnit = isOption ? 'contracts' : 'shares';
      const cycleItemsHTML = cycle.transactions.slice()
        .sort((a, b) => new Date(b.date) - new Date(a.date))
        .map(renderTimelineItem)
        .join('');

      return `
        <div class="closed-cycle-group" style="margin-bottom: 12px; padding: 10px 12px; border-radius: 8px; background: rgba(255, 255, 255, 0.025); border: 1px solid rgba(255, 255, 255, 0.06);">
          <div class="closed-cycle-header" style="display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; padding-bottom: 8px; margin-bottom: 8px; border-bottom: 1px dashed rgba(255, 255, 255, 0.08); font-size: 11px;">
            <div style="display: flex; flex-wrap: wrap; align-items: center; gap: 8px;">
              <strong style="color: var(--text-primary); font-weight: 600;">Trade #${cycle.tradeNumber} • ${cycle.dateRange}</strong>
              <span style="color: var(--text-muted);">Bought ${cycle.boughtQty} ${cycleQtyUnit} @ $${cycle.buyAvg.toFixed(2)} • Sold ${cycle.soldQty} @ $${cycle.sellAvg.toFixed(2)}</span>
            </div>
            <div>
              <span style="color: var(--text-muted); font-size: 10px;">Realized P&L:</span>
              <strong class="${cyclePLClass}" style="font-size: 12px; margin-left: 4px;">${cyclePLSign}$${Math.abs(cyclePL).toFixed(2)}</strong>
            </div>
          </div>
          ${cycleItemsHTML}
        </div>
      `;
    }).join('');
  } else {
    timelineHTML = cardData.transactions.slice()
      .sort((a, b) => new Date(b.date) - new Date(a.date))
      .map(renderTimelineItem)
      .join('');
  }

  // Retrieve local notes database to build notes history timeline
  let tickerTimelineHTML = '';
  try {
    const allNotes = JSON.parse(localStorage.getItem('portfolio_notes') || '[]');
    const combinedNotes = [];

    // Scope notes to this specific trade cycle's timeframe so prior closed cycles' notes don't bleed into a new trade
    let cycleStartMs = -Infinity;
    let cycleEndMs = Infinity;
    if (Array.isArray(cardData.transactions) && cardData.transactions.length > 0) {
      const txTimes = cardData.transactions
        .map(tx => tx && tx.date ? new Date(tx.date).getTime() : NaN)
        .filter(t => !isNaN(t));
      if (txTimes.length > 0) {
        const firstDay = new Date(Math.min(...txTimes));
        firstDay.setHours(0, 0, 0, 0);
        cycleStartMs = firstDay.getTime();
        if (cardData.currentSharesToday === 0) {
          const lastDay = new Date(Math.max(...txTimes));
          lastDay.setHours(23, 59, 59, 999);
          cycleEndMs = lastDay.getTime();
        }
      }
    }

    // 1. Collect notes from portfolio_notes for this ticker within this trade cycle
    allNotes.forEach(n => {
      if (n.ticker && n.ticker.trim().toUpperCase() === cardData.ticker.trim().toUpperCase()) {
        const dateStr = n.date || '2026-06-03';
        const timeStr = n.time || '00:00:00';
        const noteDate = new Date(`${dateStr}T${timeStr}`);
        const noteMs = noteDate.getTime();
        if (!isNaN(noteMs) && (noteMs < cycleStartMs || noteMs > cycleEndMs)) {
          return;
        }
        combinedNotes.push({
          author: n.author || 'Admin',
          timestamp: noteDate,
          text: n.text || n.comment || ''
        });
      }
    });

    // Sort notes chronologically (oldest at the top)
    combinedNotes.sort((a, b) => a.timestamp - b.timestamp);

    if (combinedNotes.length > 0) {
      const formatTimestamp = (d) => formatDateTime(d);

      const notesListHTML = combinedNotes.map(n => `
        <div class="ticker-timeline-node" style="position: relative; padding-left: 20px; margin-bottom: 12px;">
          <div class="ticker-timeline-dot" style="position: absolute; left: 4px; top: 4px; width: 8px; height: 8px; border-radius: 50%; background: var(--accent, #a855f7); border: 2px solid var(--bg-primary, #06070c); box-shadow: 0 0 8px var(--accent-glow, rgba(168, 85, 247, 0.4));"></div>
          <div class="ticker-timeline-meta" style="display: flex; justify-content: space-between; font-size: 10px; color: var(--text-muted); margin-bottom: 2px; font-family: var(--font-main);">
            <span class="ticker-timeline-author">👤 ${n.author}</span>
            <span class="ticker-timeline-timestamp">${formatTimestamp(n.timestamp)}</span>
          </div>
          <div class="ticker-timeline-text" style="font-size: 11px; color: var(--text-primary); text-align: left; line-height: 1.4; white-space: pre-wrap; font-family: var(--font-main);">${n.text}</div>
        </div>
      `).join('');

      tickerTimelineHTML = `
        <div class="ticker-timeline" style="margin-top: 14px; border-top: 1px dashed rgba(255,255,255,0.08); padding-top: 10px; position: relative;">
          <div style="font-size: 10px; font-weight: 600; color: var(--text-secondary); text-transform: uppercase; margin-bottom: 8px; letter-spacing: 0.5px; text-align: left; font-family: var(--font-main);">Journal Notes Timeline</div>
          <div class="ticker-timeline-list" style="position: relative;">
            <div style="position: absolute; left: 7px; top: 6px; bottom: 6px; width: 1px; background: rgba(255,255,255,0.05);"></div>
            ${notesListHTML}
          </div>
        </div>
      `;
    } else {
      tickerTimelineHTML = `
        <div class="ticker-timeline" style="margin-top: 14px; border-top: 1px dashed rgba(255,255,255,0.08); padding-top: 10px; text-align: center; font-size: 11px; color: var(--text-muted); font-style: italic; font-family: var(--font-main);">
          No journal notes logged for this asset.
        </div>
      `;
    }
  } catch (err) {
    console.error('Error generating notes history timeline:', err);
  }

  let pnlDisplayHTML = '';
  if (listType === 'active') {
    let activeRealizedHTML = '';
    if (Math.abs(realizedPL) > 0.001 || isSoldLater) {
      activeRealizedHTML = `
        <div style="margin-top: 4px; font-size: 12px; text-align: left;">
          <span style="color: var(--text-muted); font-size: 11px;">Realized P&L:</span> <strong class="realized-val ${realizedClass}" style="font-size: 13px;">${realizedSign}$${Math.abs(realizedPL).toFixed(2)}</strong>
        </div>
      `;
    }

    let unrealizedHTML = '';
    if (!isSoldLater) {
      unrealizedHTML = `
        <div style="font-size: 12px; text-align: left;">
          <span style="color: var(--text-muted); font-size: 11px;">Unrealized P&L:</span> <strong class="unrealized-val ${unrealizedClass}" style="font-size: 13px;">${unrealizedSign}$${Math.abs(unrealizedPL).toFixed(2)}</strong>
        </div>
      `;
    }

    pnlDisplayHTML = `
      <div class="pnl-single-display" style="margin-top: 10px; border-top: 1px solid rgba(255, 255, 255, 0.05); padding-top: 8px; font-family: var(--font-main); display: flex; flex-direction: column; gap: 4px;">
        ${unrealizedHTML}
        ${activeRealizedHTML}
      </div>
    `;
  } else {
    pnlDisplayHTML = `
      <div class="pnl-single-display" style="margin-top: 10px; font-size: 12px; border-top: 1px solid rgba(255, 255, 255, 0.05); padding-top: 8px; font-family: var(--font-main); text-align: left;">
        <span style="color: var(--text-muted); font-size: 11px;">Realized P&L:</span> <strong class="realized-val ${realizedClass}" style="font-size: 13px;">${realizedSign}$${Math.abs(realizedPL).toFixed(2)}</strong>
      </div>
    `;
  }

  return `
    <div class="master-card" data-ticker="${cardData.ticker}">
      <div class="card-header-row">
        <div class="card-title-box">
          <div class="ticker-text-container" style="display: flex; flex-direction: column; align-items: flex-start; gap: 2px;">
            <div class="ticker-title-row" style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
              <span class="card-ticker" style="margin-bottom: 0;">${displayTicker}</span>
              ${badgeHTML}
            </div>
            <div style="display: flex; align-items: center; gap: 4px;">
              ${colorPillarHTML}
              <span class="card-asset-name">${cleanName}</span>
            </div>
            ${metaSubline ? `<span class="card-asset-expiry" style="color: var(--text-muted); font-size: 10px; display: block; margin-top: 2px;">${metaSubline}</span>` : ''}
          </div>
          ${assetTypeLabel === 'Stock' ? '' : `<span class="card-asset-type">${assetTypeLabel}</span>`}
          ${optionBadgeHTML ? `<div class="option-badges-row">${optionBadgeHTML}</div>` : ''}
        </div>
        <div class="card-actions-area">
          <div class="expand-caret">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
               <polyline points="6 9 12 15 18 9"></polyline>
            </svg>
          </div>
        </div>
      </div>
      
      <div class="card-stats-row">
        <div class="stat-mini-item">
          <span class="stat-mini-label">Buy Average</span>
          <span class="stat-mini-value">${buyAvgStr}${isOption ? ' <span class="option-multiplier-hint">×100</span>' : ''}</span>
        </div>
        <div class="stat-mini-item" style="text-align: center;">
          <span class="stat-mini-label">Net Holdings</span>
          <span class="stat-mini-value" style="color: ${listType === 'active' ? 'var(--success)' : 'var(--text-muted)'}">
            ${listType === 'active' ? `${cardData.netShares}` : `Sold ${cardData.sellQty}`}
          </span>
        </div>
        <div class="stat-mini-item">
          ${rightColumnHTML}
        </div>
      </div>

      ${pnlDisplayHTML}
      
      <!-- Expandable Chronological Timeline -->
      <div class="timeline-wrapper">
        <div class="timeline-container">
          ${timelineHTML}
        </div>
        ${tickerTimelineHTML}
      </div>
    </div>
  `;
}

/**
 * Groups, formats, and renders Master Cards into Active vs Completed sections
 */
function renderLedger(rangeType, startDate, endDate) {
  currentRangeType = rangeType;
  currentStartDate = startDate;
  currentEndDate = endDate;

  // Add skeleton pulse loading state to metric cards
  const metricCards = document.querySelectorAll('.metric-card');
  metricCards.forEach(card => card.classList.add('loading'));

  const activeList = document.getElementById('active-ledger-list');
  const completedList = document.getElementById('completed-ledger-list');

  if (!activeList || !completedList) return;

  const allTxs = getAllTransactions();
  const grouped = groupTransactionsByTicker(allTxs, startDate, endDate);

  const activeCards = [];
  const completedCards = [];

  grouped.forEach(g => {
    // Determine netSharesAsOfEndDate
    let netSharesAsOfEndDate = 0;
    let runningSharesTemp = 0;
    g.transactions.forEach(tx => {
      const txDate = new Date(tx.date);
      const sharesNum = parseFloat(tx.shares) || 0;
      const action = tx.action || 'BUY';
      if (action === 'BUY') {
        runningSharesTemp += sharesNum;
      } else if (action === 'SELL') {
        runningSharesTemp = Math.max(0, runningSharesTemp - sharesNum);
      }
      if (txDate <= endDate) {
        netSharesAsOfEndDate = runningSharesTemp;
      }
    });

    const badge = getAssetStateBadge(g, startDate, endDate);

    // Make sure card's netShares reflects the state at the end of the period
    g.netShares = netSharesAsOfEndDate;

    if (badge && badge.type === 'partial') {
      // Partially closed: keep only in active, no badge
      const activePortion = {
        ...g,
        badgeOverride: null // No badge under active positions
      };
      activeCards.push(activePortion);
    } else if (badge && badge.type === 'sold_later') {
      // Sold later: active at the time, closed later
      const activePortion = {
        ...g,
        badgeOverride: badge
      };
      activeCards.push(activePortion);
    } else if (badge && badge.type === 'closed') {
      // Closed during the period: only in completed list
      const completedPortion = {
        ...g,
        netShares: 0,
        badgeOverride: badge
      };
      completedCards.push(completedPortion);
    } else if (netSharesAsOfEndDate > 0) {
      // Regular active position (no sells in range): only in active list
      activeCards.push(g);
    }
  });

  // Merge closed cards within this period only if ticker AND expiry date match
  const finalCompletedCards = mergeCompletedCardsByContract(completedCards);

  // Render 🟢 Active Positions
  if (activeCards.length === 0) {
    activeList.innerHTML = `<div class="ledger-empty">No active positions in this period.</div>`;
  } else {
    activeList.innerHTML = activeCards.map(c => createMasterCardHTML(c, 'active')).join('');
  }

  // Render ⚪ Closed Positions
  if (finalCompletedCards.length === 0) {
    completedList.innerHTML = `<div class="ledger-empty">No closed positions in this period.</div>`;
  } else {
    completedList.innerHTML = finalCompletedCards.map(c => createMasterCardHTML(c, 'closed')).join('');
  }

  // Calculate and update Section 1 metrics
  calculateSection1Metrics(rangeType, startDate, endDate);

  // Sync timeframe data packets from the backend skeleton route
  fetch(CLOUD_ENDPOINT.endpointUrl + `reports?filter=${rangeType}`)
    .then(res => {
      if (res.ok) return res.json();
      throw new Error(`Server returned status ${res.status}`);
    })
    .then(data => {
      // Remove skeleton loading state
      const cards = document.querySelectorAll('.metric-card');
      cards.forEach(card => card.classList.remove('loading'));

      console.log(`[Reports Endpoint Sync] Successfully loaded timeframe packet for filter="${rangeType}":`, data);

      const containerEl = document.getElementById('ledger-scroll-container');
      const tableSection = document.querySelector('.table-section');
      let existingPlaceholder = document.getElementById('reports-empty-state-placeholder');

      if (data.trades && data.trades.length === 0) {
        // Hide the empty table structure
        if (containerEl) {
          containerEl.style.display = 'none';
        }

        // Inject a beautifully styled placeholder message
        if (!existingPlaceholder) {
          existingPlaceholder = document.createElement('div');
          existingPlaceholder.id = 'reports-empty-state-placeholder';
          existingPlaceholder.innerHTML = `
            <div style="text-align: center; padding: 48px 24px; color: var(--text-muted); font-family: var(--font-main); font-size: 14px;">
              <div style="font-size: 28px; margin-bottom: 12px; filter: grayscale(1); opacity: 0.5;">📊</div>
              <div style="font-weight: 550; letter-spacing: 0.3px;">No transaction history logged for this interval.</div>
            </div>
          `;
          if (tableSection) {
            tableSection.parentNode.insertBefore(existingPlaceholder, tableSection);
          }
        } else {
          existingPlaceholder.style.display = 'block';
        }
      } else {
        // Show table layout, hide placeholder
        if (containerEl) {
          containerEl.style.display = 'block';
        }
        if (existingPlaceholder) {
          existingPlaceholder.style.display = 'none';
        }
      }
    })
    .catch(err => {
      // Remove skeleton loading state
      const cards = document.querySelectorAll('.metric-card');
      cards.forEach(card => card.classList.remove('loading'));
      console.error(`[Reports Endpoint Sync Error] Failed to fetch reports timeframe packet:`, err);
    });

  // Fetch and update AI Journal Digest summary
  const filteredTxs = getFilteredTransactions(startDate, endDate);
  fetchAIJournalSummary(filteredTxs, rangeType);

  // Attach expanding interaction event listeners
  const cards = document.querySelectorAll('.master-card');
  cards.forEach(card => {
    card.addEventListener('click', (e) => {
      // Ignore clicks inside timeline comments/details so users can select text/comments
      if (e.target.closest('.timeline-wrapper')) {
        return;
      }
      card.classList.toggle('expanded');
    });
  });
}

/**
 * Initial setup for top sliding filter pills row
 */
/**
 * Initial setup for dropdown filters row
 */
function initDropdownFilters() {
  generatePeriodOptions();

  const containers = document.querySelectorAll('.pill-dropdown-container');
  const pillGroup = document.querySelector('.pill-group');

  function closeAllDropdowns() {
    containers.forEach(container => {
      const dropdown = container.querySelector('.glass-dropdown');
      if (dropdown) dropdown.classList.remove('show');
    });

    containers.forEach(container => {
      const type = container.getAttribute('data-type') || container.querySelector('.dropdown-toggle')?.getAttribute('data-type');
      if (type === currentRangeType) {
        container.classList.add('active');
      } else {
        container.classList.remove('active');
      }
    });
    if (pillGroup) {
      pillGroup.classList.remove('pill-group-dimmed');
      if (document.querySelector('.pill-dropdown-container.active')) {
        pillGroup.classList.add('pill-group-dimmed');
      }
    }
  }

  containers.forEach(container => {
    const type = container.getAttribute('data-type') || container.querySelector('.dropdown-toggle')?.getAttribute('data-type');
    const button = container.querySelector('.dropdown-toggle');
    const dropdown = container.querySelector('.glass-dropdown');

    button.addEventListener('click', (e) => {
      e.stopPropagation();
      const isShown = dropdown.classList.contains('show');

      closeAllDropdowns();

      if (!isShown) {
        dropdown.classList.add('show');
        containers.forEach(c => {
          if (c === container) {
            c.classList.add('active');
          } else {
            c.classList.remove('active');
          }
        });
        if (pillGroup) {
          pillGroup.classList.add('pill-group-dimmed');
        }
      } else {
        dropdown.classList.remove('show');
        closeAllDropdowns();
      }
    });

    dropdown.addEventListener('click', (e) => {
      const li = e.target.closest('li');
      if (!li) return;
      e.stopPropagation();

      const value = li.getAttribute('data-value');

      const { startDate, endDate } = getPeriodDateRange(type, value);
      currentStartDate = startDate;
      currentEndDate = endDate;
      currentRangeType = type;

      dropdown.querySelectorAll('li').forEach(item => {
        item.classList.remove('selected');
      });
      li.classList.add('selected');

      let displayText = value;
      if (type === 'monthly') {
        displayText = value.split(' ')[0];
      }
      
      const typeAbbreviation = {
        'daily': 'D',
        'weekly': 'W',
        'monthly': 'M',
        'quarterly': 'Q',
        'yearly': 'Y'
      }[type] || type.charAt(0).toUpperCase();
      
      button.innerHTML = `${typeAbbreviation}: ${displayText} <span class="chevron">⌵</span>`;

      containers.forEach(c => {
        if (c !== container) {
          const otherType = c.getAttribute('data-type') || c.querySelector('.dropdown-toggle')?.getAttribute('data-type');
          const otherButton = c.querySelector('.dropdown-toggle');
          const typeAbbr = {
            'daily': 'D',
            'weekly': 'W',
            'monthly': 'M',
            'quarterly': 'Q',
            'yearly': 'Y'
          }[otherType] || otherType.charAt(0).toUpperCase();
          otherButton.innerHTML = `${typeAbbr} <span class="chevron">⌵</span>`;
          const otherDropdown = c.querySelector('.glass-dropdown');
          if (otherDropdown) {
            otherDropdown.querySelectorAll('li').forEach(item => {
              item.classList.remove('selected');
            });
          }
        }
      });

      const contextLabel = document.getElementById('reporting-context-label');
      if (contextLabel) {
        contextLabel.textContent = `Reporting for: ${formatDateRange(startDate, endDate)}`;
      }

      dropdown.classList.remove('show');
      closeAllDropdowns();

      renderLedger(currentRangeType, currentStartDate, currentEndDate);
    });
  });

  document.addEventListener('click', () => {
    closeAllDropdowns();
  });

  const dailyDropdown = document.getElementById('dropdown-daily');
  if (dailyDropdown) {
    const todayOption = dailyDropdown.querySelector('li[data-value="Today"]');
    if (todayOption) {
      todayOption.click();
    }
  }
}

function generatePeriodOptions() {
  const refDate = new Date(SIMULATED_TODAY.getTime());

  // 1. Daily
  const dailyUl = document.getElementById('dropdown-daily');
  if (dailyUl) {
    dailyUl.innerHTML = '';
    const options = ['Today', 'D-1', 'D-2', 'D-3'];
    options.forEach(opt => {
      const li = document.createElement('li');
      li.textContent = opt;
      li.setAttribute('data-value', opt);
      dailyUl.appendChild(li);
    });
  }

  // 2. Weekly
  const weeklyUl = document.getElementById('dropdown-weekly');
  if (weeklyUl) {
    weeklyUl.innerHTML = '';
    const options = ['This Week', 'W-1', 'W-2', 'W-3'];
    options.forEach(opt => {
      const li = document.createElement('li');
      li.textContent = opt;
      li.setAttribute('data-value', opt);
      weeklyUl.appendChild(li);
    });
  }

  // 3. Monthly
  const monthlyUl = document.getElementById('dropdown-monthly');
  if (monthlyUl) {
    monthlyUl.innerHTML = '';
    const monthNames = [
      'January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December'
    ];
    let currentYear = refDate.getFullYear();
    let currentMonthIdx = refDate.getMonth();
    for (let i = 0; i < 12; i++) {
      const label = `${monthNames[currentMonthIdx]} ${currentYear}`;
      const li = document.createElement('li');
      li.textContent = label;
      li.setAttribute('data-value', label);
      monthlyUl.appendChild(li);

      currentMonthIdx--;
      if (currentMonthIdx < 0) {
        currentMonthIdx = 11;
        currentYear--;
      }
    }
  }

  // 4. Quarterly
  const quarterlyUl = document.getElementById('dropdown-quarterly');
  if (quarterlyUl) {
    quarterlyUl.innerHTML = '';
    let currentYear = refDate.getFullYear();
    let currentQuarter = Math.floor(refDate.getMonth() / 3) + 1;
    for (let i = 0; i < 8; i++) {
      const label = `${currentYear}-Q${currentQuarter}`;
      const li = document.createElement('li');
      li.textContent = label;
      li.setAttribute('data-value', label);
      quarterlyUl.appendChild(li);

      currentQuarter--;
      if (currentQuarter === 0) {
        currentQuarter = 4;
        currentYear--;
      }
    }
  }

  // 5. Yearly
  const yearlyUl = document.getElementById('dropdown-yearly');
  if (yearlyUl) {
    yearlyUl.innerHTML = '';
    for (let i = 0; i < 4; i++) {
      const year = refDate.getFullYear() - i;
      const label = `${year}`;
      const li = document.createElement('li');
      li.textContent = label;
      li.setAttribute('data-value', label);
      yearlyUl.appendChild(li);
    }
  }
}

function getPeriodDateRange(type, value) {
  let startDate = new Date();
  let endDate = new Date();
  const refDate = new Date(SIMULATED_TODAY.getTime());

  if (type === 'daily') {
    if (value === 'Today') {
      startDate = new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate(), 0, 0, 0);
      endDate = new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate(), 23, 59, 59, 999);
    } else {
      const num = parseInt(value.replace('D-', ''), 10);
      const targetDate = new Date(refDate.getTime() - num * 24 * 60 * 60 * 1000);
      startDate = new Date(targetDate.getFullYear(), targetDate.getMonth(), targetDate.getDate(), 0, 0, 0);
      endDate = new Date(targetDate.getFullYear(), targetDate.getMonth(), targetDate.getDate(), 23, 59, 59, 999);
    }
  } else if (type === 'weekly') {
    if (value === 'This Week') {
      const day = refDate.getDay();
      const sunday = new Date(refDate.getTime() - day * 24 * 60 * 60 * 1000);
      startDate = new Date(sunday.getFullYear(), sunday.getMonth(), sunday.getDate(), 0, 0, 0);
      endDate = new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate(), 23, 59, 59, 999);
    } else {
      const num = parseInt(value.replace('W-', ''), 10);
      const day = refDate.getDay();
      const sundayOfThisWeek = new Date(refDate.getTime() - day * 24 * 60 * 60 * 1000);
      const targetSunday = new Date(sundayOfThisWeek.getTime() - num * 7 * 24 * 60 * 60 * 1000);
      const targetSaturday = new Date(targetSunday.getTime() + 6 * 24 * 60 * 60 * 1000);

      startDate = new Date(targetSunday.getFullYear(), targetSunday.getMonth(), targetSunday.getDate(), 0, 0, 0);
      endDate = new Date(targetSaturday.getFullYear(), targetSaturday.getMonth(), targetSaturday.getDate(), 23, 59, 59, 999);
    }
  } else if (type === 'monthly') {
    const parts = value.split(' ');
    const monthName = parts[0];
    const year = parseInt(parts[1], 10);
    const monthIndex = [
      'January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December'
    ].indexOf(monthName);

    startDate = new Date(year, monthIndex, 1, 0, 0, 0);
    endDate = new Date(year, monthIndex + 1, 0, 23, 59, 59, 999);
  } else if (type === 'quarterly') {
    const parts = value.split('-Q');
    const year = parseInt(parts[0], 10);
    const qNum = parseInt(parts[1], 10);

    let startMonth = 0;
    let endMonth = 2;
    if (qNum === 1) { startMonth = 0; endMonth = 2; }
    else if (qNum === 2) { startMonth = 3; endMonth = 5; }
    else if (qNum === 3) { startMonth = 6; endMonth = 8; }
    else if (qNum === 4) { startMonth = 9; endMonth = 11; }

    startDate = new Date(year, startMonth, 1, 0, 0, 0);
    endDate = new Date(year, endMonth + 1, 0, 23, 59, 59, 999);
  } else if (type === 'yearly') {
    const year = parseInt(value, 10);
    startDate = new Date(year, 0, 1, 0, 0, 0);
    endDate = new Date(year, 11, 31, 23, 59, 59, 999);
  }

  return { startDate, endDate };
}

function formatShortDate(date) {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${months[date.getMonth()]} ${date.getDate()}, ${date.getFullYear()}`;
}

function formatDateRange(startDate, endDate) {
  const startStr = formatShortDate(startDate);
  const endStr = formatShortDate(endDate);
  if (startStr === endStr) {
    return startStr;
  }
  return `${startStr} - ${endStr}`;
}

/**
 * Handles bottom navigation tab redirects and page routing
 */
function initNavigationRedirects() {
  const tabs = document.querySelectorAll('.tab-btn');
  tabs.forEach(tab => {
    tab.addEventListener('click', (e) => {
      const targetId = tab.getAttribute('data-target');

      if (targetId === 'screen-ledger') {
        e.preventDefault();
        return; // Already on Ledger page
      }

      e.preventDefault();
      // Redirect to portfolio.html with tab selection query params
      if (targetId === 'screen-dashboard') {
        window.location.href = 'portfolio.html';
      } else if (targetId === 'screen-entry') {
        window.location.href = 'entry.html';
      } else if (targetId === 'settings-screen') {
        window.location.href = 'settings.html';
      } else {
        window.location.href = `portfolio.html?tab=${targetId}`;
      }
    });
  });
}

async function pullCloudData() {
  const url = LOCAL_BACKEND_CONFIG.endpointUrl;
  if (!url || url.includes("YOUR_API_URL")) return;

  try {
    await loadTickersDb();

    // Fetch trades
    const response = await fetch(url, { method: 'GET' });
    if (!response.ok) throw new Error('Network response error.');
    const data = await response.json();

    // Fetch notes/comments from local server
    try {
      const notesUrl = url.replace('/trades', '/notes');
      const notesResponse = await fetch(notesUrl, { method: 'GET' });
      if (notesResponse.ok) {
        const notesData = await notesResponse.json();
        localStorage.setItem('portfolio_notes', JSON.stringify(notesData));
      }
    } catch (notesErr) {
      console.warn('Failed to fetch notes from server:', notesErr);
    }

    if (Array.isArray(data)) {
      let marketPrices = JSON.parse(localStorage.getItem('portfolio_market_prices') || '{}');

      const parsedTxs = data.map(tx => {
        const ticker = String(getVal(tx, 'Symbol') || tx.ticker || '').trim().toUpperCase();
        let name = String(getVal(tx, 'Name') || tx.name || '').trim();
        if (!name) {
          name = resolveAssetName(ticker);
        }
        const action = String(getVal(tx, 'Action') || tx.action || 'BUY');
        const shares = parseInt(getVal(tx, 'Shares') || tx.shares || tx.quantity || 0, 10);
        const costBasis = parseFloat(getVal(tx, 'Price') || getVal(tx, 'CostBasis') || getVal(tx, 'Avg Price') || tx.price || 0);
        const rawCurrentPrice = parseFloat(getVal(tx, 'CurrentPrice') || tx.currentPrice || 0);
        const hasRealPrice = rawCurrentPrice && rawCurrentPrice > 0;
        const rawDate = getVal(tx, 'Date') || tx.date;
        const date = (rawDate && String(rawDate).trim()) ? String(rawDate).trim() : '2026-01-01T00:00:00.000Z';
        const comment = String(getVal(tx, 'Trade Journal Note') || tx.comment || tx.note || '');
        const stopLoss = parseFloat(getVal(tx, 'SL') || tx.stopLoss || tx.stopLimit || 0);

        let rawType = String(getVal(tx, 'Asset Type') || tx.assetType || 'Stock');
        let assetType = rawType.toLowerCase().includes('option') ? 'options' : 'stocks';
        if (rawType.toUpperCase() === 'CASH' || ticker === 'CASH') {
          assetType = 'CASH';
        } else {
          if (!rawType.toLowerCase().includes('option') && /\b(call|put)\b/i.test(ticker)) {
            assetType = 'options';
          }
        }

        if (ticker && assetType !== 'CASH') {
          const priceEntry = {
            name: name,
            change24h: parseFloat(getVal(tx, 'change24h') || tx.change24h || 0),
            icon: getVal(tx, 'Icon') || tx.icon || ticker.slice(0, 2).toUpperCase(),
            stopLoss: stopLoss
          };
          if (hasRealPrice) {
            priceEntry.currentPrice = rawCurrentPrice;
          }
          // Preserve existing live price if we already have one in cache
          const existing = marketPrices[ticker];
          if (existing && existing.currentPrice && !hasRealPrice) {
            priceEntry.currentPrice = existing.currentPrice;
          }
          marketPrices[ticker] = priceEntry;


        }

        const expiryDate = tx['Expiry Date'] || tx.expiryDate || tx.expiry || '';
        return { ticker, assetType, action, shares, price: costBasis, date, comment, stopLoss, expiryDate };
      }).filter(tx => tx.ticker !== '');

      localStorage.setItem('portfolio_market_prices', JSON.stringify(marketPrices));
      localStorage.setItem('portfolio_transactions', JSON.stringify(parsedTxs));

      // Fetch and save cash transactions
      try {
        const cashUrl = url.replace('/trades', '/cash');
        const cashResponse = await fetch(cashUrl, { method: 'GET' });
        if (cashResponse.ok) {
          const cashData = await cashResponse.json();
          localStorage.setItem('portfolio_cash_ledger', JSON.stringify(cashData));
        }
      } catch (cashErr) {
        console.warn('Failed to fetch cash ledger from server:', cashErr);
      }

      // Re-render ledger with the current range
      renderLedger(currentRangeType, currentStartDate, currentEndDate);
    }
  } catch (err) {
    console.error('Background pull failed:', err);
  }
}

/**
 * Checks if a transaction occurred before the specified start date
 */
function isTxBeforeRange(tx, startDate) {
  if (!tx || !tx.date) return false;
  const txDate = new Date(tx.date);
  if (isNaN(txDate.getTime())) return false;
  if (!startDate) return false;
  return txDate < startDate;
}

/**
 * Calculates Section 1 metrics and updates DOM snapshot card plus sparkline
 */
function calculateSection1Metrics(rangeType, startDate, endDate) {
  // ── CASH (buying power) CALCULATIONS ──
  let cashTxs = [];
  try {
    cashTxs = JSON.parse(localStorage.getItem('portfolio_cash_ledger') || '[]');
  } catch (e) {
    cashTxs = [];
  }

  let dynamicCash = 0;
  cashTxs.forEach(tx => {
    if (!tx) return;
    const action = String(tx.action || '').toUpperCase();
    const amount = parseFloat(tx.price) || 0;
    if (action === 'DEPOSIT') {
      dynamicCash += amount;
    } else if (action === 'WITHDRAWAL') {
      dynamicCash -= amount;
    }
  });

  const rawTxs = getAllTransactions();
  rawTxs.forEach(tx => {
    if (!tx || !tx.ticker) return;
    if (tx.ticker === 'CASH' || tx.assetType === 'CASH') return;
    const action = String(tx.action || '').toUpperCase();
    const sharesNum = parseFloat(tx.shares) || 0;
    const priceNum = parseFloat(tx.price) || 0;
    const isOpt = tx.assetType === 'options' || (/\$\d/.test(tx.ticker) && /\b(call|put)\b/i.test(tx.ticker));
    const multiplier = isOpt ? 100 : 1;
    const cost = sharesNum * priceNum * multiplier;

    if (action === 'BUY') {
      dynamicCash -= cost;
    } else if (action === 'SELL') {
      dynamicCash += cost;
    }
  });

  let buyingPower = Math.max(0, dynamicCash);

  const isUserSet = localStorage.getItem('portfolio_buying_power_user_set') === 'true';
  if (isUserSet) {
    buyingPower = parseFloat(localStorage.getItem('portfolio_buying_power') || '0');
  }

  const allTxs = getAllTransactions().filter(tx => tx.ticker !== 'CASH' && tx.assetType !== 'CASH');

  const intervalTimes = [];
  const start = new Date(startDate.getTime());
  const end = new Date(endDate.getTime());

  if (rangeType === 'daily') {
    for (let h = 0; h <= 24; h++) {
      intervalTimes.push(new Date(start.getTime() + h * 60 * 60 * 1000));
    }
  } else if (rangeType === 'weekly') {
    for (let d = 0; d <= 7; d++) {
      intervalTimes.push(new Date(start.getTime() + d * 24 * 60 * 60 * 1000));
    }
  } else if (rangeType === 'monthly') {
    const numDays = Math.round((end.getTime() - start.getTime()) / (24 * 60 * 60 * 1000));
    for (let d = 0; d <= numDays; d++) {
      intervalTimes.push(new Date(start.getTime() + d * 24 * 60 * 60 * 1000));
    }
  } else if (rangeType === 'quarterly') {
    const step = (end.getTime() - start.getTime()) / 12;
    for (let i = 0; i <= 12; i++) {
      intervalTimes.push(new Date(start.getTime() + i * step));
    }
  } else {
    const step = (end.getTime() - start.getTime()) / 12;
    for (let i = 0; i <= 12; i++) {
      intervalTimes.push(new Date(start.getTime() + i * step));
    }
  }

  // Calculate valuation at each interval boundary
  const rollingValuations = intervalTimes.map(t => {
    let val = 0;
    allTxs.forEach(tx => {
      if (new Date(tx.date) <= t) {
        const isOption = tx.assetType === 'options' || (/\$\d/.test(tx.ticker) && /\b(call|put)\b/i.test(tx.ticker));
        const multiplier = isOption ? 100 : 1;
        const txVal = (parseFloat(tx.shares) || 0) * (parseFloat(tx.price) || 0) * multiplier;
        if (tx.action === 'BUY') {
          val += txVal;
        } else if (tx.action === 'SELL') {
          val -= txVal;
        }
      }
    });
    return val;
  });

  const periodOpenCost = rollingValuations[0];
  const periodCurrentValue = rollingValuations[rollingValuations.length - 1];
  const netPnL = periodCurrentValue - periodOpenCost;

  // DOM elements updates
  const startValEl = document.getElementById('snap-start-value');
  const currentValEl = document.getElementById('snap-current-value');
  const pnlEl = document.getElementById('snap-pnl-value');

  let closedPL = 0;
  let activePL = 0;

  let marketPrices = {};
  try {
    marketPrices = JSON.parse(localStorage.getItem('portfolio_market_prices') || '{}');
  } catch (e) {
    marketPrices = {};
  }

  const allGroups = groupTransactionsByTicker(allTxs, startDate, endDate);
  allGroups.forEach(pos => {
    const isOption = pos.assetType === 'options' || (/\$\d/.test(pos.ticker) && /\b(call|put)\b/i.test(pos.ticker));
    const multiplier = isOption ? 100 : 1;

    // Closed P&L
    closedPL += pos.realizedPL * multiplier;

    // Active P&L
    if (pos.netShares !== 0) {
      const isShort = pos.netShares < 0;
      const activeShares = Math.abs(pos.netShares);
      const marketEntry = getVal(marketPrices, pos.ticker) || {};
      const costBasis = pos.avgBuyAsOfEndDate || pos.buyAvg || 0;
      let currentPrice = parseFloat(marketEntry.currentPrice);
      if (isNaN(currentPrice)) {
        const defaultAsset = getDefaultAsset(pos.ticker) || {};
        currentPrice = parseFloat(defaultAsset.currentPrice) || costBasis || 0;
      }
      
      let unrealizedPL = 0;
      if (isShort) {
        unrealizedPL = activeShares * (costBasis - currentPrice) * multiplier;
      } else {
        unrealizedPL = activeShares * (currentPrice - costBasis) * multiplier;
      }
      
      activePL += unrealizedPL;

    }
  });

  let totalAssetValue = 0;
  allGroups.forEach(pos => {
    if (pos.netShares !== 0) {
      const marketEntry = getVal(marketPrices, pos.ticker) || {};
      let costBasis = 0;
      if (pos.netShares < 0) {
        costBasis = pos.avgShortAsOfEndDate || pos.sellAvg || 0;
      } else {
        costBasis = pos.avgBuyAsOfEndDate || pos.buyAvg || 0;
      }
      let currentPrice = parseFloat(marketEntry.currentPrice);
      if (isNaN(currentPrice)) {
        const defaultAsset = getDefaultAsset(pos.ticker) || {};
        currentPrice = parseFloat(defaultAsset.currentPrice) || costBasis || 0;
      }
      const isOption = pos.assetType === 'options' || (/\$\d/.test(pos.ticker) && /\b(call|put)\b/i.test(pos.ticker));
      const multiplier = isOption ? 100 : 1;
      
      const isShort = pos.netShares < 0;
      const activeShares = Math.abs(pos.netShares);
      const rawAssetValue = activeShares * currentPrice * multiplier;
      
      if (isShort) {
        totalAssetValue -= rawAssetValue;
      } else {
        totalAssetValue += rawAssetValue;
      }
    }
  });

  const totalPortfolioValue = buyingPower + totalAssetValue;
  const totalValueEl = document.getElementById('summary-total-value');
  if (totalValueEl) {
    totalValueEl.textContent = '$' + totalPortfolioValue.toFixed(2);
  }

  const totalPerformance = closedPL + activePL;
  const perfEl = document.getElementById('total-performance-value');
  if (perfEl) {
    perfEl.classList.remove('pnl-up', 'pnl-down', 'pnl-neutral', 'text-profit', 'text-loss');
    if (totalPerformance > 0) {
      perfEl.textContent = `+$${totalPerformance.toFixed(2)}`;
      perfEl.classList.add('pnl-up', 'text-profit');
    } else if (totalPerformance < 0) {
      perfEl.textContent = `-$${Math.abs(totalPerformance).toFixed(2)}`;
      perfEl.classList.add('pnl-down', 'text-loss');
    } else {
      perfEl.textContent = `$0.00`;
      perfEl.classList.add('pnl-neutral');
    }
  }

  // Update the Realized, Unrealized, and Total P&L elements
  const summaryRealizedEl = document.getElementById('summary-realized-pnl');
  const summaryUnrealizedEl = document.getElementById('summary-unrealized-pnl');
  const summaryTotalEl = document.getElementById('summary-total-pnl');

  const updatePnLElement = (el, val) => {
    if (!el) return;
    el.classList.remove('pnl-up', 'pnl-down', 'pnl-neutral', 'neutral', 'text-profit', 'text-loss');
    if (val > 0) {
      el.textContent = `+$${val.toFixed(2)}`;
      el.classList.add('pnl-up', 'text-profit');
    } else if (val < 0) {
      el.textContent = `-$${Math.abs(val).toFixed(2)}`;
      el.classList.add('pnl-down', 'text-loss');
    } else {
      el.textContent = `$0.00`;
      el.classList.add('pnl-neutral');
    }
  };

  updatePnLElement(summaryRealizedEl, closedPL);
  updatePnLElement(summaryUnrealizedEl, activePL);
  updatePnLElement(summaryTotalEl, totalPerformance);

  const accountValueOverride = localStorage.getItem('portfolio_value_override');
  if (accountValueOverride && accountValueOverride.trim() !== '') {
    const trimmedOverride = accountValueOverride.trim();
    if (perfEl) {
      perfEl.textContent = trimmedOverride;
      perfEl.className = 'pnl-neutral';
    }
    if (totalValueEl) {
      totalValueEl.textContent = trimmedOverride;
    }
  }
  if (startValEl) startValEl.textContent = "$" + periodOpenCost.toFixed(2);
  if (currentValEl) currentValEl.textContent = "$" + periodCurrentValue.toFixed(2);

  if (pnlEl) {
    pnlEl.classList.remove('pnl-up', 'pnl-down', 'pnl-neutral');
    if (netPnL > 0) {
      pnlEl.textContent = `+$${netPnL.toFixed(2)}`;
      pnlEl.classList.add('pnl-up');
    } else if (netPnL < 0) {
      pnlEl.textContent = `-$${Math.abs(netPnL).toFixed(2)}`;
      pnlEl.classList.add('pnl-down');
    } else {
      pnlEl.textContent = `$0.00`;
      pnlEl.classList.add('pnl-neutral');
    }
  }

  // Draw SVG sparkline
  const width = 300;
  const height = 60;
  const padding = 5;
  const points = [];

  const minVal = Math.min(...rollingValuations);
  const maxVal = Math.max(...rollingValuations);
  const valRange = maxVal - minVal;

  if (rollingValuations.length === 1) {
    points.push({ x: 0, y: height / 2 });
    points.push({ x: width, y: height / 2 });
  } else {
    rollingValuations.forEach((val, index) => {
      const x = (index / (rollingValuations.length - 1)) * width;
      let y = height / 2;
      if (valRange > 0) {
        y = (height - 2 * padding) - ((val - minVal) / valRange) * (height - 2 * padding) + padding;
      }
      points.push({ x, y });
    });
  }

  const lineD = points.map((p, idx) => (idx === 0 ? 'M' : 'L') + ` ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
  const areaD = lineD + ` L ${points[points.length - 1].x.toFixed(1)} ${height} L ${points[0].x.toFixed(1)} ${height} Z`;

  const trendPath = document.getElementById('snap-trend-path');
  const graphArea = document.getElementById('snap-graph-area');
  const dotsGroup = document.getElementById('snap-graph-dots');

  if (trendPath) {
    trendPath.setAttribute('d', lineD);
    if (netPnL > 0) {
      trendPath.setAttribute('stroke', 'var(--success, #10b981)');
    } else if (netPnL < 0) {
      trendPath.setAttribute('stroke', 'var(--danger, #ef4444)');
    } else {
      trendPath.setAttribute('stroke', 'var(--text-muted)');
    }
  }
  if (graphArea) {
    graphArea.setAttribute('d', areaD);
  }

  if (dotsGroup) {
    dotsGroup.innerHTML = '';
    points.forEach(p => {
      const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      circle.setAttribute('cx', p.x.toFixed(1));
      circle.setAttribute('cy', p.y.toFixed(1));
      circle.setAttribute('r', '3');
      circle.setAttribute('fill', netPnL > 0 ? 'var(--success, #10b981)' : netPnL < 0 ? 'var(--danger, #ef4444)' : 'var(--text-muted)');
      circle.setAttribute('stroke', 'var(--bg-primary, #06070c)');
      circle.setAttribute('stroke-width', '1');
      circle.style.transition = 'all 0.25s cubic-bezier(0.4, 0, 0.2, 1)';
      circle.style.cursor = 'pointer';

      circle.addEventListener('mouseover', () => {
        circle.setAttribute('r', '5.5');
        circle.setAttribute('stroke-width', '1.5');
      });
      circle.addEventListener('mouseout', () => {
        circle.setAttribute('r', '3');
        circle.setAttribute('stroke-width', '1');
      });

      dotsGroup.appendChild(circle);
    });
  }
}

/**
 * Issues a POST request to Google Apps Script endpoint to get Gemini summary of Trade Journal notes
 */
async function fetchAIJournalSummary(transactions, currentRange) {
  const briefTextEl = document.getElementById('snap-ai-brief-text');
  if (!briefTextEl) return;

  // 1. Load notes from portfolio_notes
  let allNotes = [];
  try {
    allNotes = JSON.parse(localStorage.getItem('portfolio_notes') || '[]');
  } catch (e) {
    allNotes = [];
  }

  // 2. Filter comments that match the current date range
  const matchedNotes = [];

  allNotes.forEach(n => {
    if (!n.date) return;
    const timeStr = n.time || '00:00:00';
    const noteDate = new Date(`${n.date}T${timeStr}`);
    if (noteDate >= currentStartDate && noteDate <= currentEndDate) {
      if (n.text && n.text.trim().length > 0) {
        matchedNotes.push(n.text.trim());
      }
    }
  });

  // Also include transaction comments in the period
  transactions.forEach(tx => {
    if (tx.comment && tx.comment.trim().length > 0) {
      matchedNotes.push(tx.comment.trim());
    }
  });

  if (matchedNotes.length === 0) {
    briefTextEl.textContent = "No journal notes logged for this reporting period.";
    return;
  }

  briefTextEl.textContent = "Generating AI Summary...";

  const compileLocalSummary = (notesList, range) => {
    // Unique notes
    const unique = [...new Set(notesList)];
    if (unique.length === 0) return "No journal notes logged for this reporting period.";
    return `Compiled Trades & Notes: ${unique.join(' ')}`;
  };

  const enforceLineLimit = (text, range) => {
    if (!text) return '';
    let cleanText = text.replace(/^(📝\s*)?Compiled\s+Journal\s+Digest\s*(\([^)]*\))?:?\s*\n?/i, '').trim();
    const lines = cleanText.split('\n').filter(l => l.trim().length > 0);
    const maxLines = (range === 'daily' || range === 'weekly') ? 5 : 10;
    if (lines.length > maxLines) {
      return lines.slice(0, maxLines).join('\n');
    }
    return cleanText;
  };

  const url = LOCAL_BACKEND_CONFIG.endpointUrl;
  if (!url || url.includes("YOUR_API_URL") || url.includes("localhost") || url.includes("127.0.0.1")) {
    briefTextEl.textContent = compileLocalSummary(matchedNotes, currentRange);
    return;
  }

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      redirect: 'follow',
      body: JSON.stringify({
        action: 'getAIJournalSummary',
        notes: matchedNotes,
        range: currentRange
      })
    });
    if (!response.ok) {
      throw new Error('Network response error.');
    }
    const data = await response.text();

    let isJson = false;
    let jsonParsed = null;
    try {
      const trimmed = data.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        jsonParsed = JSON.parse(trimmed);
        isJson = true;
      }
    } catch (e) {
      isJson = false;
    }

    if (isJson && jsonParsed) {
      if (jsonParsed.summary) {
        briefTextEl.textContent = enforceLineLimit(jsonParsed.summary, currentRange);
      } else {
        briefTextEl.textContent = compileLocalSummary(matchedNotes, currentRange);
      }
    } else {
      briefTextEl.textContent = enforceLineLimit(data, currentRange) || compileLocalSummary(matchedNotes, currentRange);
    }
  } catch (err) {
    console.error('AI Journal summary fetch failed:', err);
    briefTextEl.textContent = compileLocalSummary(matchedNotes, currentRange);
  }
}

function getAssetStateBadge(cardData, startDate, endDate) {
  const start = new Date(startDate);
  const end = new Date(endDate);

  let runningShares = 0;
  let liquidationDate = null;

  // Transactions are already sorted chronologically in cardData.transactions
  cardData.transactions.forEach(tx => {
    const sharesNum = parseFloat(tx.shares) || 0;
    const action = tx.action || 'BUY';

    if (action === 'BUY') {
      runningShares += sharesNum;
    } else if (action === 'SELL') {
      runningShares = Math.max(0, runningShares - sharesNum);
      if (runningShares === 0) {
        liquidationDate = new Date(tx.date);
      } else {
        liquidationDate = null;
      }
    }
  });

  const currentSharesToday = runningShares;
  const hasSellInRange = cardData.hasSellInRange;

  // Calculate netSharesAsOfEndDate
  let netSharesAsOfEndDate = 0;
  let runningSharesTemp = 0;
  cardData.transactions.forEach(tx => {
    const txDate = new Date(tx.date);
    const sharesNum = parseFloat(tx.shares) || 0;
    const action = tx.action || 'BUY';
    if (action === 'BUY') {
      runningSharesTemp += sharesNum;
    } else if (action === 'SELL') {
      runningSharesTemp = Math.max(0, runningSharesTemp - sharesNum);
    }
    if (txDate <= end) {
      netSharesAsOfEndDate = runningSharesTemp;
    }
  });

  if (netSharesAsOfEndDate > 0) {
    if (currentSharesToday === 0 && liquidationDate && liquidationDate > end) {
      return {
        type: 'sold_later',
        label: 'Sold Later',
        class: 'badge-sold-later',
        icon: '🟡'
      };
    }
    if (hasSellInRange) {
      return {
        type: 'partial',
        label: 'Partial Close',
        class: 'badge-partial',
        icon: '🔵'
      };
    }
    return null;
  } else {
    if (liquidationDate && liquidationDate >= start && liquidationDate <= end) {
      return {
        type: 'closed',
        label: 'Closed',
        class: 'badge-closed',
        icon: '⚪'
      };
    }
    return null;
  }
}

function getOptionExpiryDate(ticker, name, cycleTransactions) {
  const expiryStr = getOptionExpiry(ticker, name, cycleTransactions);
  if (!expiryStr) return null;
  const match = expiryStr.match(/Exp\s+(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?/i);
  if (!match) return null;
  const month = parseInt(match[1], 10) - 1;
  const day = parseInt(match[2], 10);
  let year = match[3] ? parseInt(match[3], 10) : null;
  if (year === null) {
    year = (typeof SIMULATED_TODAY !== 'undefined' ? SIMULATED_TODAY : new Date()).getFullYear();
  } else if (year < 100) {
    year += 2000;
  }
  const dateObj = new Date(year, month, day);
  dateObj.setHours(0, 0, 0, 0);
  return dateObj;
}

function calculateTradeStatus(trade) {
  if (!trade) return null;

  const sharesRemaining = typeof trade.shares_remaining !== 'undefined'
    ? parseFloat(trade.shares_remaining)
    : (typeof trade.netShares !== 'undefined' ? parseFloat(trade.netShares) : 0);

  const isOption = trade.assetType === 'options'
    || (trade.ticker && /\$\d/.test(trade.ticker) && /\b(call|put)\b/i.test(trade.ticker));

  if (isOption) {
    const isExercised = trade.exercised === true
      || (trade.transactions && trade.transactions.some(tx => tx && tx.action && tx.action.toUpperCase() === 'EXERCISE'));

    if (isExercised) {
      return {
        class: 'badge-exercised',
        icon: '🔵',
        label: 'Exercised'
      };
    }

    const rawAssetName = typeof getAssetName === 'function' ? getAssetName(trade.ticker) : '';
    const expiryDate = getOptionExpiryDate(trade.ticker, rawAssetName, trade.transactions);
    if (expiryDate) {
      const currentDate = new Date((typeof SIMULATED_TODAY !== 'undefined' ? SIMULATED_TODAY : new Date()).getTime());
      currentDate.setHours(0, 0, 0, 0);

      if (currentDate > expiryDate) {
        return {
          class: 'badge-expired',
          icon: '🔴',
          label: 'Expired'
        };
      }
    }
  }

  if (sharesRemaining > 0) {
    return {
      class: 'badge-active',
      icon: '🟢',
      label: 'Active'
    };
  } else {
    return {
      class: 'badge-closed',
      icon: '⚪',
      label: 'Closed'
    };
  }
}

function initAINotesCollapsible() {
  const openBtn = document.getElementById('open-ai-modal-btn');
  const container = document.getElementById('ai-digest-container');
  const header = document.getElementById('ai-digest-header');
  const body = document.getElementById('ai-digest-body');
  const dismissBtn = document.getElementById('dismiss-ai-digest-btn');
  const toggleIcon = document.getElementById('ai-digest-toggle-icon');

  if (!container || !header || !body || !dismissBtn || !toggleIcon) return;

  // Toggle expand/collapse when clicking header (excluding dismiss button click)
  header.addEventListener('click', (e) => {
    if (e.target.closest('#dismiss-ai-digest-btn')) {
      return; // Handled by dismiss button listener
    }

    const isCollapsed = body.style.display === 'none';
    if (isCollapsed) {
      body.style.display = 'block';
      toggleIcon.textContent = '▼';
      container.classList.remove('collapsed');
    } else {
      body.style.display = 'none';
      toggleIcon.textContent = '▶';
      container.classList.add('collapsed');
    }
  });

  // Dismiss button hides container entirely
  dismissBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    container.style.display = 'none';
  });

  // Open button displays and expands container
  if (openBtn) {
    openBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      container.style.display = 'block';
      body.style.display = 'block';
      toggleIcon.textContent = '▼';
      container.classList.remove('collapsed');

      // Auto-scroll to show the container
      container.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  }
}

// Single Trade Actions
window.deleteSingleTrade = async function(ticker, date, action, shares, price) {
  if (!confirm('Are you sure you want to delete this specific trade?')) return;
  const portfolioId = localStorage.getItem('active_portfolio_id') || 'long_term';
  const role = typeof window.getSessionRole === 'function' ? window.getSessionRole() : 'production';
  const params = new URLSearchParams({ ticker, date });
  if (action) params.set('action', action);
  if (shares !== undefined && shares !== null && shares !== '') params.set('shares', String(shares));
  if (price !== undefined && price !== null && price !== '') params.set('price', String(price));
  try {
    const res = await fetch(`/api/trades/single?${params.toString()}`, {
      method: 'DELETE',
      headers: { 'x-user-role': role, 'x-portfolio-id': portfolioId }
    });
    const data = await res.json();
    if (data.success) {
      window.location.reload();
    } else {
      alert('Error deleting trade');
    }
  } catch (err) {
    console.error(err);
    alert('Error deleting trade');
  }
};


window.editSingleTrade = function(ticker, date, shares, price, comment, action) {
  const modal = document.getElementById('editSingleTradeModal');
  if (!modal) return;
  
  document.getElementById('editSingleTradeModalTitle').textContent = 'Edit Trade — ' + ticker;
  document.getElementById('editTradeSharesInput').value = shares || '';
  document.getElementById('editTradePriceInput').value = price || '';
  document.getElementById('editTradeDateInput').value = date ? date.split('T')[0] : '';
  document.getElementById('editTradeCommentInput').value = comment || '';
  
  const role = typeof window.getSessionRole === 'function' ? window.getSessionRole() : 'production';
  const tickerContainer = document.getElementById('editTradeTickerContainer');
  if (tickerContainer) {
    if (role === 'admin') {
      tickerContainer.style.display = 'flex';
      document.getElementById('editTradeTickerInput').value = ticker || '';
    } else {
      tickerContainer.style.display = 'none';
      document.getElementById('editTradeTickerInput').value = '';
    }
  }

  modal.setAttribute('data-ticker', ticker);
  modal.setAttribute('data-old-date', date);
  modal.setAttribute('data-old-action', action || '');
  modal.setAttribute('data-old-shares', shares !== undefined && shares !== null ? String(shares) : '');
  modal.setAttribute('data-old-price', price !== undefined && price !== null ? String(price) : '');
  
  modal.classList.add('active');
};

document.addEventListener('DOMContentLoaded', () => {
  const closeBtn = document.getElementById('closeEditSingleTradeModalBtn');
  const submitBtn = document.getElementById('submitEditSingleTradeBtn');
  const modal = document.getElementById('editSingleTradeModal');
  
  if (closeBtn) {
    closeBtn.addEventListener('click', () => {
      modal.classList.remove('active');
    });
  }
  
  if (submitBtn) {
    submitBtn.addEventListener('click', async () => {
      const ticker = modal.getAttribute('data-ticker');
      const oldDate = modal.getAttribute('data-old-date');
      
      const shares = document.getElementById('editTradeSharesInput').value;
      const price = document.getElementById('editTradePriceInput').value;
      const newDate = document.getElementById('editTradeDateInput').value;
      const comment = document.getElementById('editTradeCommentInput').value;
      const role = typeof window.getSessionRole === 'function' ? window.getSessionRole() : 'production';
      let newTickerVal = null;
      if (role === 'admin') {
        const tickerInput = document.getElementById('editTradeTickerInput').value;
        if (tickerInput && tickerInput.trim().toUpperCase() !== ticker) {
          newTickerVal = tickerInput.trim().toUpperCase();
        }
      }
      
      if (!shares || !price) {
        alert('Shares and price are required.');
        return;
      }
      
      submitBtn.disabled = true;
      submitBtn.textContent = 'Saving...';
      
      const portfolioId = localStorage.getItem('active_portfolio_id') || 'long_term';
      
      try {
        const payload = { shares: parseFloat(shares), price: parseFloat(price), comment: comment };
        if (newTickerVal) payload.newTicker = newTickerVal;
        if (newDate) {
          const parts = newDate.split('-');
          if (parts.length === 3) {
            const oldDateObj = new Date(oldDate);
            if (!isNaN(oldDateObj.getTime()) && oldDateObj.getFullYear() == parts[0] && oldDateObj.getMonth() == (parts[1]-1) && oldDateObj.getDate() == parts[2]) {
              payload.newDate = oldDate;
            } else {
              const userDate = new Date(parts[0], parts[1] - 1, parts[2], 12, 0, 0);
              payload.newDate = userDate.toISOString();
            }
          } else {
            const oldTime = oldDate.includes('T') ? oldDate.split('T')[1] : '00:00:00.000Z';
            payload.newDate = newDate + 'T' + oldTime;
          }
        }
        
        const params = new URLSearchParams({ ticker, date: oldDate });
        const oldAction = modal.getAttribute('data-old-action');
        const oldShares = modal.getAttribute('data-old-shares');
        const oldPrice = modal.getAttribute('data-old-price');
        if (oldAction) params.set('action', oldAction);
        if (oldShares) params.set('shares', oldShares);
        if (oldPrice) params.set('price', oldPrice);

        const res = await fetch(`/api/trades/single?${params.toString()}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', 'x-user-role': role, 'x-portfolio-id': portfolioId },
          body: JSON.stringify(payload)
        });
        
        const data = await res.json();
        if (data.success) {
          modal.classList.remove('active');
          window.location.reload();
        } else {
          alert('Error updating trade: ' + (data.error || 'Unknown error'));
          submitBtn.disabled = false;
          submitBtn.textContent = 'Submit';
        }
      } catch (err) {
        console.error(err);
        alert('Error updating trade');
        submitBtn.disabled = false;
        submitBtn.textContent = 'Submit';
      }
    });
  }
});
