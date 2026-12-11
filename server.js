/**
 * SERVER.JS - Node.js Express Backend
 * 
 * CODE FLOW & ARCHITECTURE:
 * 1. INITIALIZATION: Loads environment variables, configures Express server, and sets up CORS middleware.
 * 2. DATABASE BOOTSTRAP: On startup, checks the /data directory and initializes local JSON/NDJSON databases (trades, users, prices, overrides).
 * 3. AUTHENTICATION API: Manages login, registration, password/OTP validation, and provides JWT-like token authorization headers.
 * 4. MARKET DATA PROXY: Acts as a secure intermediary between the frontend and the Unusual Whales API (so frontend doesn't leak API keys). Fetches stock and options prices.
 * 5. CRUD ENDPOINTS: Provides REST APIs (GET, POST, PUT, DELETE) for the frontend to manipulate Trades, Cash Ledger, Users, and Dashboard Overrides.
 * 6. PERSISTENCE: Writes all updates synchronously to the local NDJSON flat-files in the /data folder.
 */
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');


const app = express();
const PORT = process.env.PORT || 5001;
const uwToken = process.env.UW_TOKEN;

// Enable CORS and JSON body parsing
app.use(cors());
app.use(express.json());



// Auto-commit middleware (serialized queue to prevent concurrent .git/index.lock collisions)
const { exec } = require('child_process');
let gitSyncInFlight = false;
let gitSyncPendingMessage = null;

function enqueueGitAutoCommit(message) {
  gitSyncPendingMessage = message;
  if (gitSyncInFlight) return;

  const runNext = () => {
    if (!gitSyncPendingMessage) {
      gitSyncInFlight = false;
      return;
    }
    gitSyncInFlight = true;
    const commitMsg = gitSyncPendingMessage;
    gitSyncPendingMessage = null;
    const remote = process.env.GIT_TOKEN
      ? `https://${process.env.GIT_TOKEN}@github.com/tmpriyanka1/stocks-portfolio.git`
      : 'origin';
    exec(
      `git config user.name "Portfolio Bot" && git config user.email "bot@portfolio.com" && git add data/ && (git commit -m "${commitMsg}" || true) && git push ${remote} HEAD:main`,
      { cwd: __dirname },
      (err, stdout, stderr) => {
        if (err) {
          console.error("[Auto-Commit] Error Message:", err.message);
          console.error("[Auto-Commit] Stderr:", stderr);
          console.error("[Auto-Commit] Stdout:", stdout);
        } else {
          console.log("[Auto-Commit] Success:", stdout.trim());
        }
        runNext();
      }
    );
  };

  runNext();
}

app.use((req, res, next) => {
  res.on('finish', () => {
    if (['POST', 'PUT', 'DELETE'].includes(req.method) && res.statusCode >= 200 && res.statusCode < 300) {
      // Do not auto-commit if a tester is modifying test data
      if (req.headers['x-user-role'] === 'tester') {
        return;
      }

      // Do not auto-commit for automatic live price syncs
      if (req.body && req.body.action && req.body.action.trim().toUpperCase() === 'UPDATEPRICE') {
        return;
      }

      const excludePaths = ['/api/login', '/api/forgot-password/otp', '/api/forgot-password/login'];
      if (!excludePaths.includes(req.path) && req.path.startsWith('/api/')) {
        const timestamp = new Date().toISOString();
        enqueueGitAutoCommit(`Data modification ${timestamp}`);
      }
    }
  });
  next();
});

const USERS_DB_PATH = path.join(__dirname, 'data', 'users.ndjson');

function getDatabasePath(req, fileName) {
  const userRole = req && req.headers['x-user-role'] || 'production';
  const targetFolder = userRole === 'tester' ? 'test_data' : 'data';

  const portfolioId = req && req.headers['x-portfolio-id'] || 'long_term';
  const folderPath = path.join(__dirname, targetFolder, portfolioId);
  
  // Auto-create folder if missing so the user doesn't have to do it manually
  if (!fs.existsSync(folderPath)) {
    fs.mkdirSync(folderPath, { recursive: true });
  }

  return path.join(folderPath, fileName);
}



const DEFAULT_PRICES = {
  'NVDA': 485.00,
  'AAPL': 175.50,
  'TSLA': 198.20,
  'SPY': 512.42,
  'SPX': 5120.30,
  'NVDA $490 CALL': 18.50,
  'AAPL $180 CALL': 4.80
};

// =============================================================================
// DATA LAYER BOOTSTRAP — runs synchronously at the very top of startup.
// Ensures all required directories and database files exist before any route
// or middleware handler can attempt a read/write operation. Creates missing
// assets in-place and emits a granular diagnostic report to the console.
// =============================================================================

/**
 * bootstrapDataLayer()
 * Verifies and initialises the full data storage layer on every server start.
 * Reports [CREATED] for newly scaffolded assets and [OK] for pre-existing ones.
 */
function bootstrapDataLayer() {
  console.log('');
  console.log('╔══════════════════════════════════════════════════════╗');
  console.log('║       DATA LAYER BOOTSTRAP — Initializing...         ║');
  console.log('╚══════════════════════════════════════════════════════╝');

  // ── 1. Data Directory ────────────────────────────────────────────────────
  const dataDir = path.join(__dirname, 'data');
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
    console.log(`  [CREATED] data/ directory → ${dataDir}`);
  } else {
    console.log(`  [OK]      data/ directory → ${dataDir}`);
  }

  const portfolios = ['long_term', 'short_term', 'kids'];

  portfolios.forEach(portfolioId => {
    const portfolioDir = path.join(dataDir, portfolioId);
    if (!fs.existsSync(portfolioDir)) fs.mkdirSync(portfolioDir, { recursive: true });

    const DB_PATH = path.join(portfolioDir, 'trades.ndjson');
    const NOTES_DB_PATH = path.join(portfolioDir, 'journal_notes.ndjson');
    const PRICES_PATH = path.join(portfolioDir, 'prices.json');
    const CASH_LEDGER_PATH = path.join(portfolioDir, 'cash_ledger.ndjson');
    const OVERRIDES_PATH = path.join(portfolioDir, 'overrides.json');

    // ── Core NDJSON Ledger Files ──────────────────────────────────────────
    const coreFiles = [
      { label: `[${portfolioId}] trades.ndjson     `, path: DB_PATH, content: '' },
      { label: `[${portfolioId}] cash_ledger.ndjson`, path: CASH_LEDGER_PATH, content: '' },
      { label: `[${portfolioId}] journal_notes.ndjson`, path: NOTES_DB_PATH, content: '' },
    ];

    coreFiles.forEach(({ label, path: filePath, content }) => {
      if (!fs.existsSync(filePath)) {
        fs.writeFileSync(filePath, content, 'utf8');
        console.log(`  [CREATED] ${label} → ${filePath}`);
      } else {
        console.log(`  [OK]      ${label} → ${filePath}`);
      }
    });

    // ── Supporting JSON Files ─────────────────────────────────────────────
    if (!fs.existsSync(PRICES_PATH)) {
      fs.writeFileSync(PRICES_PATH, '{}', 'utf8');
      console.log(`  [CREATED] [${portfolioId}] prices.json       → ${PRICES_PATH}`);
    } else {
      console.log(`  [OK]      [${portfolioId}] prices.json       → ${PRICES_PATH}`);
    }

    if (!fs.existsSync(OVERRIDES_PATH)) {
      fs.writeFileSync(OVERRIDES_PATH, '[]', 'utf8');
      console.log(`  [CREATED] [${portfolioId}] overrides.json    → ${OVERRIDES_PATH}`);
    } else {
      console.log(`  [OK]      [${portfolioId}] overrides.json    → ${OVERRIDES_PATH}`);
    }
  });

  // ── 4. Users Database + Default Admin Seeding ───────────────────────────
  if (!fs.existsSync(USERS_DB_PATH)) {
    fs.writeFileSync(USERS_DB_PATH, '', 'utf8');
    console.log(`  [CREATED] users.ndjson      → ${USERS_DB_PATH}`);
  } else {
    console.log(`  [OK]      users.ndjson      → ${USERS_DB_PATH}`);
  }

  // Seed default admin if the file has no user records at all
  try {
    const usersContent = fs.readFileSync(USERS_DB_PATH, 'utf8').trim();
    if (usersContent.length === 0) {
      const defaultAdmin = {
        username: 'admin',
        role: 'admin',
        email: 'admin@portfolio.com',
        phoneNumber: '1234567890',
        password: 'Admin@123!',
        createdAt: new Date().toISOString()
      };
      fs.writeFileSync(USERS_DB_PATH, JSON.stringify(defaultAdmin) + '\n', 'utf8');
      console.log('  [SEEDED]  Default admin account → username: admin, password: Admin@123!');
    } else {
      console.log('  [OK]      Default admin account → existing user records found, no seeding required');
    }
  } catch (seedErr) {
    console.warn('  [WARN]    Could not verify/seed default admin:', seedErr.message);
  }

  console.log('╔══════════════════════════════════════════════════════╗');
  console.log('║       DATA LAYER BOOTSTRAP — Complete ✓              ║');
  console.log('╚══════════════════════════════════════════════════════╝');
  console.log('');
}

// ── Dynamic version of ensureDbExists ──
function ensureDbExists(req) {
  const userRole = req && req.headers['x-user-role'] || 'production';
  const targetFolder = userRole === 'tester' ? 'test_data' : 'data';
  const folderPath = path.join(__dirname, targetFolder);
  if (!fs.existsSync(folderPath)) {
    fs.mkdirSync(folderPath, { recursive: true });
  }
  
  const dbPath = getDatabasePath(req, 'trades.ndjson');
  const notesPath = getDatabasePath(req, 'journal_notes.ndjson');
  const cashLedgerPath = getDatabasePath(req, 'cash_ledger.ndjson');
  const overridesPath = getDatabasePath(req, 'overrides.json');
  const pricesPath = getDatabasePath(req, 'prices.json');

  const guards = [dbPath, notesPath, cashLedgerPath];
  guards.forEach(p => { if (!fs.existsSync(p)) fs.writeFileSync(p, '', 'utf8'); });
  if (!fs.existsSync(pricesPath)) fs.writeFileSync(pricesPath, '{}', 'utf8');
  if (!fs.existsSync(overridesPath)) fs.writeFileSync(overridesPath, '{}', 'utf8');
  if (!fs.existsSync(USERS_DB_PATH)) fs.writeFileSync(USERS_DB_PATH, '', 'utf8');
}

// Run the full bootstrap synchronously before any routes are registered
bootstrapDataLayer();




function loadPrices(req) {
  ensureDbExists(req);
  try {
    const pricesPath = getDatabasePath(req, 'prices.json');
    const data = fs.readFileSync(pricesPath, 'utf8');
    return JSON.parse(data || '{}');
  } catch (err) {
    console.error('Failed to read or parse prices.json:', err);
    return {};
  }
}

function savePrices(req, prices) {
  ensureDbExists(req);
  try {
    const pricesPath = getDatabasePath(req, 'prices.json');

    // Only save production prices if running on Render to avoid local git diff noise
    if (!pricesPath.includes('test_data') && !process.env.GIT_TOKEN && !process.env.RENDER) {
      return;
    }

    fs.writeFileSync(pricesPath, JSON.stringify(prices, null, 2), 'utf8');
  } catch (err) {
    console.error('Failed to write prices.json:', err);
  }
}



const INDEX_OPTION_ROOT_MAP = {
  VIX: { underlying: 'VIX', alternates: ['VIX', 'VIXW'] },
  VIXW: { underlying: 'VIX', alternates: ['VIXW', 'VIX'] },
  SPX: { underlying: 'SPX', alternates: ['SPX', 'SPXW'] },
  SPXW: { underlying: 'SPX', alternates: ['SPXW', 'SPX'] },
  NDX: { underlying: 'NDX', alternates: ['NDX', 'NDXP'] },
  NDXP: { underlying: 'NDX', alternates: ['NDXP', 'NDX'] },
  RUT: { underlying: 'RUT', alternates: ['RUT', 'RUTW'] },
  RUTW: { underlying: 'RUT', alternates: ['RUTW', 'RUT'] }
};

const YAHOO_INDEX_SYMBOL_MAP = {
  VIX: '^VIX',
  SPX: '^GSPC',
  SPXW: '^GSPC',
  NDX: '^NDX',
  NDXP: '^NDX',
  RUT: '^RUT',
  DJI: '^DJI'
};

async function fetchYahooIndexPrice(symbol) {
  const yahooSym = YAHOO_INDEX_SYMBOL_MAP[symbol.toUpperCase()];
  if (!yahooSym) return null;
  try {
    const res = await fetch(
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSym)}?interval=1d&range=1d`,
      { headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' } }
    );
    if (!res.ok) return null;
    const json = await res.json();
    const meta = json && json.chart && json.chart.result && json.chart.result[0] && json.chart.result[0].meta;
    if (!meta) return null;
    const livePrice = parseFloat(meta.regularMarketPrice || meta.previousClose || 0) || 0;
    const prevClose = parseFloat(meta.chartPreviousClose || meta.previousClose || livePrice) || livePrice;
    if (livePrice <= 0) return null;
    return {
      symbol,
      ticker: symbol,
      price: livePrice,
      close: livePrice,
      prev_close: prevClose,
      change_percent: prevClose > 0 ? ((livePrice - prevClose) / prevClose) * 100 : 0
    };
  } catch (e) {
    return null;
  }
}

async function fetchOptionLivePrice(symbol, savedPrices) {
  const upper = symbol.toUpperCase();
  const osiMatch = upper.match(/^([A-Z]{1,6})(\d{6}[CP]\d{8})$/);
  const root = osiMatch ? osiMatch[1] : upper;
  const suffix = osiMatch ? osiMatch[2] : '';
  const rootInfo = INDEX_OPTION_ROOT_MAP[root] || { underlying: root, alternates: [root] };
  const headers = {
    'Authorization': `Bearer ${uwToken}`,
    'Accept': 'application/json'
  };

  for (const candidateRoot of rootInfo.alternates) {
    const candidateOsi = `${candidateRoot}${suffix}`;

    // 1. Primary: /api/stock/{underlying}/option-contracts?option_symbol={osi}
    //    Works even when an option (e.g. LEAPS) has 0 trades today via live NBBO bid/ask midpoint.
    try {
      const contractsUrl = `https://api.unusualwhales.com/api/stock/${encodeURIComponent(rootInfo.underlying)}/option-contracts?option_symbol=${encodeURIComponent(candidateOsi)}`;
      const cRes = await fetch(contractsUrl, { method: 'GET', headers });
      if (cRes.ok) {
        const cJson = await cRes.json();
        const contract = Array.isArray(cJson.data) && cJson.data.length > 0 ? cJson.data[0] : null;
        if (contract) {
          const bid = parseFloat(contract.nbbo_bid) || 0;
          const ask = parseFloat(contract.nbbo_ask) || 0;
          const mid = (bid > 0 && ask > 0) ? Number(((bid + ask) / 2).toFixed(4)) : 0;
          const last = parseFloat(contract.last_price) || 0;
          const avg = parseFloat(contract.avg_price) || 0;
          const resolvedPrice = mid > 0 ? mid : (last > 0 ? last : avg);
          if (resolvedPrice > 0) {
            return {
              ...contract,
              symbol,
              ticker: symbol,
              price: resolvedPrice
            };
          }
        }
      }
    } catch (e) {
      // Fall through to intraday endpoint
    }

    // 2. Fallback: /api/option-contract/{osi}/intraday
    try {
      const intradayUrl = `https://api.unusualwhales.com/api/option-contract/${encodeURIComponent(candidateOsi)}/intraday`;
      const iRes = await fetch(intradayUrl, { method: 'GET', headers });
      if (iRes.ok) {
        const item = await iRes.json();
        let priceData = null;
        if (Array.isArray(item.data) && item.data.length > 0) {
          priceData = item.data[0];
        } else if (item.data && !Array.isArray(item.data) && typeof item.data === 'object') {
          priceData = item.data;
        }
        if (priceData) {
          const resolvedPrice = parseFloat(priceData.close || priceData.last_price || priceData.price || priceData.avg_price) || 0;
          if (resolvedPrice > 0) {
            return {
              ...priceData,
              symbol,
              ticker: symbol,
              price: resolvedPrice
            };
          }
        }
      }
    } catch (e) {
      // Try next alternate root
    }
  }

  return { symbol, ticker: symbol, price: parseFloat(savedPrices[upper]) || 0, change_percent: 0 };
}

// GET /api/market-prices - Secure pass-through proxy for Unusual Whales API with local fallback
app.get('/api/market-prices', async (req, res) => {
  const { tickers } = req.query;
  const tickerArray = tickers ? tickers.split(',').map(t => t.trim()).filter(Boolean) : [];
  if (tickerArray.length === 0) return res.status(200).json([]);

  const savedPrices = loadPrices(req);

  if (!uwToken) {
    const fallbackResults = tickerArray.map(symbol => {
      const upper = symbol.toUpperCase();
      const p = parseFloat(savedPrices[upper]) || 0;
      return { symbol, price: p, change_percent: 0 };
    });
    return res.status(200).json(fallbackResults);
  }

  try {
    const fetchPromises = tickerArray.map(async (symbol) => {
      const upper = symbol.toUpperCase();
      if (/^[A-Z]{1,6}\d{6}[CP]\d{8}$/i.test(upper)) {
        return fetchOptionLivePrice(symbol, savedPrices);
      }

      const url = `https://api.unusualwhales.com/api/stock/${encodeURIComponent(upper)}/stock-state`;
      try {
        const response = await fetch(url, {
          method: 'GET',
          headers: {
            'Authorization': `Bearer ${uwToken}`,
            'Accept': 'application/json'
          }
        });

        if (response.ok) {
          const item = await response.json();
          let priceData = item;
          if (Array.isArray(item.data) && item.data.length > 0) {
            priceData = item.data[0];
          } else if (item.data && typeof item.data === 'object') {
            priceData = item.data;
          }
          const resolvedPrice = parseFloat(priceData.close || priceData.last_price || priceData.price) || parseFloat(savedPrices[upper]) || 0;
          return {
            ...priceData,
            symbol,
            ticker: symbol,
            price: resolvedPrice
          };
        }

        // Index tickers (e.g. VIX, SPX, NDX) return 422 on UW stock-state — try Yahoo index chart fallback
        const indexFallback = await fetchYahooIndexPrice(symbol);
        if (indexFallback) return indexFallback;

        return { symbol, ticker: symbol, price: parseFloat(savedPrices[upper]) || 0, change_percent: 0 };
      } catch (err) {
        const indexFallback = await fetchYahooIndexPrice(symbol);
        if (indexFallback) return indexFallback;
        return { symbol, ticker: symbol, price: parseFloat(savedPrices[upper]) || 0, change_percent: 0 };
      }
    });

    const results = await Promise.all(fetchPromises);
    res.status(200).json(results);
  } catch (error) {
    console.error('Error proxying to Unusual Whales:', error);
    const fallbackResults = tickerArray.map(symbol => {
      const upper = symbol.toUpperCase();
      return { symbol, price: parseFloat(savedPrices[upper]) || 0, change_percent: 0 };
    });
    res.status(200).json(fallbackResults);
  }
});

// GET /api/prices - Return the cached prices.json
app.get('/api/prices', (req, res) => {
  try {
    const prices = loadPrices(req);
    res.status(200).json(prices);
  } catch (err) {
    res.status(500).json({ error: 'Failed to read prices.' });
  }
});




// GET /api/trades - Read and parse all trades
app.get('/api/trades', (req, res) => {
  try {
    ensureDbExists(req);
    const tradesPath = getDatabasePath(req, 'trades.ndjson');
    const fileContent = fs.readFileSync(tradesPath, 'utf8');

    // Process line-by-line, filtering out empty lines
    const trades = fileContent
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0)
      .map(line => {
        try {
          return JSON.parse(line);
        } catch (err) {
          console.error('Failed to parse NDJSON line:', line, err);
          return null;
        }
      })
      .filter(trade => trade !== null);

    res.status(200).json(trades);
  } catch (error) {
    console.error('Error fetching trades:', error);
    res.status(500).json({ error: 'Internal Server Error while reading trades.' });
  }
});

// Helper to verify if value is numeric
function isNumeric(val) {
  if (val === undefined || val === null || val === '') return false;
  if (typeof val === 'object' || Array.isArray(val)) return false;
  const parsed = parseFloat(val);
  return !isNaN(parsed) && isFinite(parsed);
}

// POST /api/trades - Add a new trade with validation
app.post('/api/trades', (req, res) => {
  try {
    ensureDbExists(req);

    // Check if this is a price sync request
    if (req.body.action && req.body.action.trim().toUpperCase() === 'UPDATEPRICE') {
      const symbol = (req.body.Symbol || req.body.ticker || '').trim().toUpperCase();
      const currentPrice = parseFloat(req.body.CurrentPrice !== undefined ? req.body.CurrentPrice : req.body.price);
      if (!symbol || isNaN(currentPrice)) {
        return res.status(400).json({ error: "Invalid parameters for updatePrice action" });
      }
      const prices = loadPrices(req);
      prices[symbol] = currentPrice;
      savePrices(req, prices);
      return res.status(200).json({ success: true, ticker: symbol, price: currentPrice });
    }

    const { ticker, price, quantity, shares } = req.body;

    // Support either 'quantity' or 'shares' (UI matching property name)
    const targetQuantity = quantity !== undefined ? quantity : shares;

    // Ticker Normalization & Validation
    const normalizedTicker = (ticker !== undefined && ticker !== null) ? String(ticker).trim().toUpperCase() : '';
    if (!normalizedTicker) {
      return res.status(400).json({ error: "Invalid or missing parameter: 'ticker' is required and must be a non-empty string." });
    }

    // Numeric Validation
    if (!isNumeric(price) || parseFloat(price) <= 0) {
      return res.status(400).json({ error: "Invalid or missing parameter: 'price' is required and must be a positive number." });
    }
    if (!isNumeric(targetQuantity) || parseFloat(targetQuantity) <= 0) {
      return res.status(400).json({ error: "Invalid or missing parameter: 'quantity' (or 'shares') is required and must be a positive number." });
    }

    const parsedPrice = parseFloat(price);
    const parsedQuantity = parseFloat(targetQuantity);

    // Fallback Timestamps
    let finalDate = req.body.date;
    const incomingTime = req.body.time;

    if (!finalDate || typeof finalDate !== 'string' || finalDate.trim() === '') {
      finalDate = new Date().toISOString();
    } else if (incomingTime && typeof incomingTime === 'string' && incomingTime.trim() !== '') {
      if (!finalDate.includes('T')) {
        finalDate = `${finalDate.trim()}T${incomingTime.trim()}`;
      }
    } else {
      if (!finalDate.includes('T')) {
        const now = new Date();
        const timePart = now.toISOString().split('T')[1];
        finalDate = `${finalDate.trim()}T${timePart}`;
      }
    }

    // Construct standardized trade record matching front-end schema
    const tradeRecord = {
      ticker: normalizedTicker,
      shares: parsedQuantity,
      price: parsedPrice,
      action: req.body.action ? req.body.action.trim().toUpperCase() : 'BUY',
      assetType: req.body.assetType ? req.body.assetType.trim().toLowerCase() : 'stocks',
      date: finalDate,
      comment: req.body.comment !== undefined ? String(req.body.comment).trim() : (req.body.note !== undefined ? String(req.body.note).trim() : ''),
      stopLoss: req.body.stopLoss !== undefined ? parseFloat(req.body.stopLoss) : (req.body.stopLimit !== undefined ? parseFloat(req.body.stopLimit) : 0)
    };

    if (req.body.erDate) {
      tradeRecord.erDate = req.body.erDate;
      tradeRecord.erTime = req.body.erTime || 'AH';
    }

    if (tradeRecord.assetType === 'options') {
      tradeRecord['Expiry Date'] = req.body['Expiry Date'] || req.body.expiryDate || req.body.expiry || '';
    }

    // Append to file in NDJSON format
    const tradesPath = getDatabasePath(req, 'trades.ndjson');
    fs.appendFileSync(tradesPath, JSON.stringify(tradeRecord) + '\n', 'utf8');

    // Server Logs
    console.log(`Successfully saved sanitized trade record: Ticker=${tradeRecord.ticker}, Action=${tradeRecord.action}, Shares=${tradeRecord.shares}, Price=$${tradeRecord.price.toFixed(2)}, Date=${tradeRecord.date}`);

    res.status(201).json(tradeRecord);
  } catch (error) {
    console.error('Error saving trade:', error);
    res.status(500).json({ error: 'Internal Server Error while saving trade.' });
  }
});

// Shared FIFO helper: identify which lines belong to currently open lot(s) for a ticker
// so Edit Asset and Delete Asset never wipe out previously closed BUY/SELL trade history.
function analyzeTickerOpenLots(lines, targetTicker) {
  const parsedEntries = lines.map((line, index) => {
    if (!line.trim()) return { index, raw: line, trade: null, matches: false };
    try {
      const trade = JSON.parse(line);
      const matches = Boolean(trade.ticker && trade.ticker.trim().toUpperCase() === targetTicker);
      return { index, raw: line, trade, matches };
    } catch (err) {
      return { index, raw: line, trade: null, matches: false };
    }
  });

  // Sort matching ticker entries chronologically (matching ledger.js) while retaining original indices
  const matchingEntries = parsedEntries
    .filter(entry => entry.matches && entry.trade)
    .sort((a, b) => {
      const da = new Date(a.trade.date).getTime();
      const db = new Date(b.trade.date).getTime();
      if (isNaN(da) || isNaN(db)) return a.index - b.index;
      return da - db || a.index - b.index;
    });

  let runningShares = 0;
  const openLongLots = [];
  const openShortLots = [];

  for (const entry of matchingEntries) {
    const action = String(entry.trade.action || 'BUY').trim().toUpperCase();
    const qty = parseFloat(entry.trade.shares) || 0;
    if (qty <= 0) continue;

    if (action === 'BUY') {
      let remaining = qty;
      if (runningShares < 0) {
        while (remaining > 0 && openShortLots.length > 0) {
          const lot = openShortLots[0];
          if (lot.remainingShares <= remaining) {
            remaining -= lot.remainingShares;
            openShortLots.shift();
          } else {
            lot.remainingShares -= remaining;
            remaining = 0;
          }
        }
      }
      if (remaining > 0) {
        openLongLots.push({
          index: entry.index,
          trade: entry.trade,
          originalShares: qty,
          remainingShares: remaining
        });
      }
      runningShares += qty;
    } else if (action === 'SELL') {
      let remaining = qty;
      if (runningShares > 0) {
        while (remaining > 0 && openLongLots.length > 0) {
          const lot = openLongLots[0];
          if (lot.remainingShares <= remaining) {
            remaining -= lot.remainingShares;
            openLongLots.shift();
          } else {
            lot.remainingShares -= remaining;
            remaining = 0;
          }
        }
      }
      if (remaining > 0) {
        openShortLots.push({
          index: entry.index,
          trade: entry.trade,
          originalShares: qty,
          remainingShares: remaining
        });
      }
      runningShares -= qty;
    }
  }

  return { parsedEntries, openLongLots, openShortLots };
}

// Helper: delete only the currently open FIFO lot(s) for a ticker, preserving all closed history
function deleteOpenPositionLines(lines, targetTicker) {
  const { parsedEntries, openLongLots, openShortLots } = analyzeTickerOpenLots(lines, targetTicker);
  const openLotByIndex = new Map();
  for (const lot of [...openLongLots, ...openShortLots]) {
    openLotByIndex.set(lot.index, lot);
  }

  const remainingLines = [];
  let deletedCount = 0;

  for (const entry of parsedEntries) {
    if (!entry.raw.trim()) continue;
    if (entry.matches && openLotByIndex.has(entry.index)) {
      const lot = openLotByIndex.get(entry.index);
      const closedShares = lot.originalShares - lot.remainingShares;
      deletedCount++;
      if (closedShares > 1e-9) {
        const closedPortion = { ...lot.trade, shares: Number(closedShares.toFixed(8)) };
        remainingLines.push(JSON.stringify(closedPortion));
      }
    } else {
      remainingLines.push(entry.raw);
    }
  }

  return { remainingLines, deletedCount };
}

// DELETE /api/trades/ticker/:ticker - Remove only the currently open position for a ticker, preserving closed trade history
app.delete('/api/trades/ticker/:ticker', (req, res) => {
  try {
    ensureDbExists(req);
    const tickerToDelete = req.params.ticker.trim().toUpperCase();
    if (!tickerToDelete) {
      return res.status(400).json({ error: "Ticker is required" });
    }
    const tradesPath = getDatabasePath(req, 'trades.ndjson');
    const fileContent = fs.readFileSync(tradesPath, 'utf8');
    const lines = fileContent.split('\n');

    const { remainingLines, deletedCount } = deleteOpenPositionLines(lines, tickerToDelete);

    fs.writeFileSync(tradesPath, remainingLines.join('\n') + (remainingLines.length ? '\n' : ''), 'utf8');
    console.log(`Deleted ${deletedCount} open trade lot(s) for ticker ${tickerToDelete} (closed history preserved)`);
    res.status(200).json({ success: true, deletedCount });
  } catch (error) {
    console.error('Error deleting trades:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Helper: update only the currently open FIFO lot(s) for a ticker so previously
// closed BUY/SELL trades for the same ticker are never deleted on Edit Asset.
function updateOpenPositionLines(lines, targetTicker, newTradeFields) {
  const { parsedEntries, openLongLots } = analyzeTickerOpenLots(lines, targetTicker);

  const openLotByIndex = new Map();
  for (const lot of openLongLots) {
    openLotByIndex.set(lot.index, lot);
  }

  // Preserve the original entry date of the open position when available
  const preservedDate = openLongLots.length > 0 && openLongLots[0].trade.date
    ? openLongLots[0].trade.date
    : new Date().toISOString();

  const newTradeRecord = {
    ...newTradeFields,
    date: preservedDate
  };

  // Determine where to place the updated open BUY record:
  // - If all open lots are completely unclosed (no partial sell), replace in-place at the first open lot.
  // - If any open lot was partially sold (closedShares > 0), keep the closed portion in-place and append
  //   the edited open lot at the end (after the partial SELL) so FIFO still matches the partial SELL first.
  const hasPartiallyClosedOpenLot = openLongLots.some(
    lot => lot.originalShares - lot.remainingShares > 1e-9
  );
  const firstOpenIndex = openLongLots.length > 0 ? openLongLots[0].index : -1;

  const remainingLines = [];
  let insertedUpdatedRecord = false;

  for (const entry of parsedEntries) {
    if (!entry.raw.trim()) continue;

    if (entry.matches && openLotByIndex.has(entry.index)) {
      const lot = openLotByIndex.get(entry.index);
      const closedShares = lot.originalShares - lot.remainingShares;

      if (closedShares > 1e-9) {
        // Preserve the already-closed portion of this BUY lot so historical SELL P&L stays exact
        const closedPortion = { ...lot.trade, shares: Number(closedShares.toFixed(8)) };
        remainingLines.push(JSON.stringify(closedPortion));
      } else if (!hasPartiallyClosedOpenLot && !insertedUpdatedRecord && entry.index === firstOpenIndex) {
        remainingLines.push(JSON.stringify(newTradeRecord));
        insertedUpdatedRecord = true;
      }
      // Unclosed open lot(s) are replaced by newTradeRecord
    } else {
      remainingLines.push(entry.raw);
    }
  }

  if (!insertedUpdatedRecord) {
    remainingLines.push(JSON.stringify(newTradeRecord));
  }

  return { remainingLines, newTradeRecord };
}

// PUT /api/trades/ticker/:ticker - Update the open position for a given ticker without deleting closed trade history
app.put('/api/trades/ticker/:ticker', (req, res) => {
  try {
    ensureDbExists(req);
    const targetTicker = req.params.ticker.trim().toUpperCase();
    if (!targetTicker) {
      return res.status(400).json({ error: "Ticker is required" });
    }

    const { shares, price, stopLoss, assetType, expiryDate, newTicker } = req.body;
    
    const finalTicker = newTicker ? newTicker.trim().toUpperCase() : targetTicker;

    if (!isNumeric(shares) || parseFloat(shares) <= 0) {
      return res.status(400).json({ error: "Shares must be a positive number." });
    }
    if (!isNumeric(price) || parseFloat(price) <= 0) {
      return res.status(400).json({ error: "Price must be a positive number." });
    }

    const parsedShares = parseFloat(shares);
    const parsedPrice = parseFloat(price);
    const parsedSL = stopLoss !== undefined ? parseFloat(stopLoss) : 0;
    const finalAssetType = assetType ? assetType.trim().toLowerCase() : 'stocks';

    // 1. Read existing file
    const tradesPath = getDatabasePath(req, 'trades.ndjson');
    const fileContent = fs.readFileSync(tradesPath, 'utf8');
    const lines = fileContent.split('\n');

    // 2. Construct the updated open BUY trade fields
    const newTradeFields = {
      ticker: finalTicker,
      shares: parsedShares,
      price: parsedPrice,
      action: 'BUY',
      assetType: finalAssetType,
      comment: req.body.comment !== undefined ? req.body.comment : '',
      stopLoss: parsedSL
    };

    if (req.body.erDate) {
      newTradeFields.erDate = req.body.erDate;
      newTradeFields.erTime = req.body.erTime || 'AH';
    }

    if (finalAssetType === 'options') {
      newTradeFields['Expiry Date'] = expiryDate || '';
    }

    // 3. Replace only the currently open lot(s), preserving all previously closed trades
    const { remainingLines, newTradeRecord } = updateOpenPositionLines(lines, targetTicker, newTradeFields);
    fs.writeFileSync(tradesPath, remainingLines.join('\n') + '\n', 'utf8');

    console.log(`Successfully updated open trade record for ${targetTicker} via PUT`);
    res.status(200).json({ success: true, trade: newTradeRecord });
  } catch (error) {
    console.error('Error updating trade:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});



// Helper: match a single trade by ticker + date, with optional action/shares/price tie-breakers
// so duplicate-timestamp trades on the same ticker are disambiguated cleanly.
function matchesSingleTrade(trade, query) {
  if (!trade || trade.ticker !== query.ticker || trade.date !== query.date) {
    return false;
  }
  if (query.action && String(trade.action || '').trim().toUpperCase() !== String(query.action).trim().toUpperCase()) {
    return false;
  }
  if (query.shares !== undefined && query.shares !== '' && !isNaN(parseFloat(query.shares))) {
    if (Math.abs((parseFloat(trade.shares) || 0) - parseFloat(query.shares)) > 1e-6) {
      return false;
    }
  }
  if (query.price !== undefined && query.price !== '' && !isNaN(parseFloat(query.price))) {
    if (Math.abs((parseFloat(trade.price) || 0) - parseFloat(query.price)) > 1e-6) {
      return false;
    }
  }
  return true;
}

// DELETE /api/trades/single - Delete a specific trade by ticker and date (with optional tie-breakers)
app.delete('/api/trades/single', (req, res) => {
  try {
    ensureDbExists(req);
    const { ticker, date } = req.query;
    if (!ticker || !date) return res.status(400).json({ error: "Ticker and date are required" });

    const tradesPath = getDatabasePath(req, 'trades.ndjson');
    const fileContent = fs.readFileSync(tradesPath, 'utf8');
    const lines = fileContent.split('\n');
    const remainingLines = [];
    let deleted = false;

    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const trade = JSON.parse(line);
        if (!deleted && matchesSingleTrade(trade, req.query)) {
          deleted = true;
        } else {
          remainingLines.push(line);
        }
      } catch (err) {
        remainingLines.push(line);
      }
    }

    fs.writeFileSync(tradesPath, remainingLines.join('\n') + (remainingLines.length ? '\n' : ''), 'utf8');
    res.status(200).json({ success: true, deleted });
  } catch (error) {
    console.error('Error deleting single trade:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// PUT /api/trades/single - Update a specific trade by ticker and date (with optional tie-breakers)
app.put('/api/trades/single', (req, res) => {
  try {
    ensureDbExists(req);
    const { ticker, date } = req.query;
    if (!ticker || !date) return res.status(400).json({ error: "Ticker and date are required" });

    const { shares, price, action, comment, stopLoss, newDate, newTicker, 'Expiry Date': expiryDate } = req.body;

    const tradesPath = getDatabasePath(req, 'trades.ndjson');
    const fileContent = fs.readFileSync(tradesPath, 'utf8');
    const lines = fileContent.split('\n');
    const updatedLines = [];
    let updated = false;
    let updatedTrade = null;

    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const trade = JSON.parse(line);
        if (!updated && matchesSingleTrade(trade, req.query)) {
          trade.shares = shares !== undefined ? parseFloat(shares) : trade.shares;
          trade.price = price !== undefined ? parseFloat(price) : trade.price;
          trade.action = action || trade.action;
          trade.comment = comment !== undefined ? comment : trade.comment;
          if (newDate !== undefined) trade.date = newDate;
          if (newTicker !== undefined) trade.ticker = newTicker;
          if (stopLoss !== undefined) trade.stopLoss = parseFloat(stopLoss);
          if (expiryDate !== undefined) trade['Expiry Date'] = expiryDate;
          updatedLines.push(JSON.stringify(trade));
          updatedTrade = trade;
          updated = true;
        } else {
          updatedLines.push(line);
        }
      } catch (err) {
        updatedLines.push(line);
      }
    }

    fs.writeFileSync(tradesPath, updatedLines.join('\n') + (updatedLines.length ? '\n' : ''), 'utf8');
    res.status(200).json({ success: true, trade: updatedTrade });
  } catch (error) {
    console.error('Error updating single trade:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// GET /api/notes - Read and parse all journal notes
app.get('/api/notes', (req, res) => {
  try {
    ensureDbExists(req);
    const notesPath = getDatabasePath(req, 'journal_notes.ndjson');
    const fileContent = fs.readFileSync(notesPath, 'utf8');

    const notes = fileContent
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0)
      .map(line => {
        try {
          return JSON.parse(line);
        } catch (err) {
          console.error('Failed to parse NDJSON line:', line, err);
          return null;
        }
      })
      .filter(note => note !== null);

    res.status(200).json(notes);
  } catch (error) {
    console.error('Error fetching notes:', error);
    res.status(500).json({ error: 'Internal Server Error while reading notes.' });
  }
});

// POST /api/notes - Add a new journal note with validation
app.post('/api/notes', (req, res) => {
  try {
    ensureDbExists(req);

    const { ticker, author, date, time, text } = req.body;

    // Explicit Data Validation
    if (!ticker || typeof ticker !== 'string' || ticker.trim() === '') {
      return res.status(400).json({ error: "Invalid or missing parameter: 'ticker' is required." });
    }
    if (!author || typeof author !== 'string' || author.trim() === '') {
      return res.status(400).json({ error: "Invalid or missing parameter: 'author' is required." });
    }
    if (!date || typeof date !== 'string' || date.trim() === '') {
      return res.status(400).json({ error: "Invalid or missing parameter: 'date' is required." });
    }
    if (!time || typeof time !== 'string' || time.trim() === '') {
      return res.status(400).json({ error: "Invalid or missing parameter: 'time' is required." });
    }
    if (!text || typeof text !== 'string' || text.trim() === '') {
      return res.status(400).json({ error: "Invalid or missing parameter: 'text' is required." });
    }

    const noteRecord = {
      ticker: ticker.trim().toUpperCase(),
      author: author.trim(),
      date: date.trim(),
      time: time.trim(),
      text: text.trim()
    };

    // Append to file in NDJSON format
    const notesPath = getDatabasePath(req, 'journal_notes.ndjson');
    fs.appendFileSync(notesPath, JSON.stringify(noteRecord) + '\n', 'utf8');

    res.status(201).json(noteRecord);
  } catch (error) {
    console.error('Error saving note:', error);
    res.status(500).json({ error: 'Internal Server Error while saving note.' });
  }
});

// POST /api/cash - Add a cash transaction to the cash ledger
app.post('/api/cash', (req, res) => {
  try {
    ensureDbExists(req);

    const { action, amount, date, time, author, reason } = req.body;

    // Explicit Data Validation
    if (!action || typeof action !== 'string' || !['DEPOSIT', 'WITHDRAWAL'].includes(action.toUpperCase())) {
      return res.status(400).json({ error: "Invalid or missing parameter: 'action' must be DEPOSIT or WITHDRAWAL." });
    }

    // Numeric Validation
    if (!isNumeric(amount) || parseFloat(amount) <= 0) {
      return res.status(400).json({ error: "Invalid or missing parameter: 'amount' is required and must be a positive number." });
    }
    const parsedAmount = parseFloat(amount);

    // Fallback Timestamps
    let finalDate = date;
    let finalTime = time;

    if (!finalDate || typeof finalDate !== 'string' || finalDate.trim() === '') {
      const now = new Date();
      const year = now.getFullYear();
      const month = String(now.getMonth() + 1).padStart(2, '0');
      const day = String(now.getDate()).padStart(2, '0');
      finalDate = `${year}-${month}-${day}`;
    }

    if (!finalTime || typeof finalTime !== 'string' || finalTime.trim() === '') {
      const now = new Date();
      const hours = String(now.getHours()).padStart(2, '0');
      const minutes = String(now.getMinutes()).padStart(2, '0');
      const seconds = String(now.getSeconds()).padStart(2, '0');
      finalTime = `${hours}:${minutes}:${seconds}`;
    }

    const cashRecord = {
      ticker: 'CASH',
      shares: 0,
      price: parsedAmount,
      action: action.trim().toUpperCase(),
      assetType: 'CASH',
      date: `${finalDate.trim()}T${finalTime.trim()}`,
      comment: (reason && typeof reason === 'string' && reason.trim()) ? reason.trim() : '',
      author: (author && typeof author === 'string' && author.trim()) ? author.trim() : 'Admin'
    };

    // Append to file in NDJSON format
    const cashLedgerPath = getDatabasePath(req, 'cash_ledger.ndjson');
    fs.appendFileSync(cashLedgerPath, JSON.stringify(cashRecord) + '\n', 'utf8');

    // Server Logs
    console.log(`Successfully saved sanitized cash record: Action=${cashRecord.action}, Amount=$${cashRecord.price.toFixed(2)}, Date=${cashRecord.date}, Author=${cashRecord.author}`);

    res.status(201).json(cashRecord);
  } catch (error) {
    console.error('Error saving cash transaction:', error);
    res.status(500).json({ error: 'Internal Server Error while saving cash transaction.' });
  }
});

// GET /api/cash - Read all cash transactions
app.get('/api/cash', (req, res) => {
  try {
    ensureDbExists(req);
    const cash = [];
    const cashLedgerPath = getDatabasePath(req, 'cash_ledger.ndjson');
    if (fs.existsSync(cashLedgerPath)) {
      const content = fs.readFileSync(cashLedgerPath, 'utf8');
      content.split('\n').forEach(line => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          cash.push(JSON.parse(trimmed));
        } catch (e) { }
      });
    }
    res.status(200).json(cash);
  } catch (error) {
    console.error('Error fetching cash ledger:', error);
    res.status(500).json({ error: 'Internal Server Error while reading cash ledger.' });
  }
});

// Helper to read all trades
function loadTrades(req) {
  ensureDbExists(req);
  const trades = [];
  try {
    const tradesPath = getDatabasePath(req, 'trades.ndjson');
    if (fs.existsSync(tradesPath)) {
      const content = fs.readFileSync(tradesPath, 'utf8');
      content.split('\n').forEach(line => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          trades.push(JSON.parse(trimmed));
        } catch (e) { }
      });
    }
  } catch (error) {
    console.error('Error loading trades:', error);
  }
  return trades;
}

// Helper to read all cash ledger entries
function loadCashLedger(req) {
  ensureDbExists(req);
  const cash = [];
  try {
    const cashLedgerPath = getDatabasePath(req, 'cash_ledger.ndjson');
    if (fs.existsSync(cashLedgerPath)) {
      const content = fs.readFileSync(cashLedgerPath, 'utf8');
      content.split('\n').forEach(line => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          cash.push(JSON.parse(trimmed));
        } catch (e) { }
      });
    }
  } catch (err) {
    console.error('Error loading cash ledger:', err);
  }
  return cash;
}

// GET /api/portfolio-summary - Calculate account values
app.get('/api/portfolio-summary', (req, res) => {
  try {
    const trades = loadTrades(req);
    const cashLedger = loadCashLedger(req);
    const prices = loadPrices(req);

    // 1. Calculate Running Cash (Buying Power)
    // Starting at $0, adding deposits, subtracting withdrawals, subtracting buy cost, adding sell proceeds.
    let runningCashCents = 0;

    // Process cash_ledger.ndjson
    cashLedger.forEach(t => {
      if (!t) return;
      const action = t.action ? t.action.toUpperCase() : '';
      const price = parseFloat(t.price) || 0;
      if (action === 'DEPOSIT') {
        runningCashCents += Math.round(price * 100);
      } else if (action === 'WITHDRAWAL') {
        runningCashCents -= Math.round(price * 100);
      }
    });

    // Process trades.ndjson
    trades.forEach(t => {
      if (!t) return;
      const isCash = t.ticker === 'CASH' || (t.assetType && t.assetType.toLowerCase() === 'cash');
      const action = t.action ? t.action.toUpperCase() : '';
      const price = parseFloat(t.price) || 0;
      const shares = parseFloat(t.shares) || 0;

      if (isCash) {
        if (action === 'DEPOSIT') {
          runningCashCents += Math.round(price * 100);
        } else if (action === 'WITHDRAWAL') {
          runningCashCents -= Math.round(price * 100);
        }
      } else {
        // Normal trade: check if Option (multiplier 100) or Stock (multiplier 1)
        const isOption = t.assetType === 'options' || (/\$\d/.test(t.ticker) && /\b(call|put)\b/i.test(t.ticker));
        const multiplier = isOption ? 100 : 1;
        const costCents = Math.round(shares * price * multiplier * 100);
        if (action === 'BUY') {
          runningCashCents -= costCents;
        } else if (action === 'SELL') {
          runningCashCents += costCents;
        }
      }
    });


    // 2. Asset Value Aggregation (Holdings)
    const openPositions = {};
    trades.forEach(t => {
      if (!t || !t.ticker) return;
      const isCash = t.ticker === 'CASH' || (t.assetType && t.assetType.toLowerCase() === 'cash');
      if (isCash) return;

      const ticker = t.ticker.toUpperCase();
      const action = t.action ? t.action.toUpperCase() : '';
      const shares = parseFloat(t.shares) || 0;
      const price = parseFloat(t.price) || 0;

      if (!openPositions[ticker]) {
        openPositions[ticker] = {
          shares: 0,
          assetType: t.assetType ? t.assetType.toLowerCase() : 'stocks',
          avgCostCents: 0
        };
      }

      if (action === 'BUY') {
        const newShares = openPositions[ticker].shares + shares;
        if (newShares > 0) {
          openPositions[ticker].avgCostCents = Math.round(
            (openPositions[ticker].shares * openPositions[ticker].avgCostCents + shares * price * 100) / newShares
          );
        }
        openPositions[ticker].shares = newShares;
      } else if (action === 'SELL') {
        openPositions[ticker].shares = Math.max(0, openPositions[ticker].shares - shares);
        if (openPositions[ticker].shares === 0) {
          openPositions[ticker].avgCostCents = 0;
        }
      }
    });

    let buyingPowerOverrideVal = null;
    let startingCashVal = null;
    let valOverride = null;
    try {
      const overridesPath = getDatabasePath(req, 'overrides.json');
      if (fs.existsSync(overridesPath)) {
        const overridesContent = fs.readFileSync(overridesPath, 'utf8');
        const overrides = JSON.parse(overridesContent || '{}');
        if (overrides.buyingPowerOverride !== undefined && overrides.buyingPowerOverride !== null) {
          buyingPowerOverrideVal = parseFloat(overrides.buyingPowerOverride);
          if (isNaN(buyingPowerOverrideVal)) {
            buyingPowerOverrideVal = null;
          }
        } else if (overrides.buyingPowerAdjust !== undefined && overrides.buyingPowerAdjust !== null) {
          // old fallback if it exists
          buyingPowerOverrideVal = parseFloat(overrides.buyingPowerAdjust);
          if (isNaN(buyingPowerOverrideVal)) {
            buyingPowerOverrideVal = null;
          }
        }
        if (overrides.startingCash !== undefined && overrides.startingCash !== null) {
          startingCashVal = parseFloat(overrides.startingCash);
          if (isNaN(startingCashVal)) {
            startingCashVal = null;
          }
        }
        if (overrides.portfolioValueOverride) {
          valOverride = overrides.portfolioValueOverride;
        }
      }
    } catch (e) {
      console.error('Failed to load overrides in portfolio-summary:', e);
    }

    let totalAssetValueCents = 0;
    for (const ticker in openPositions) {
      const pos = openPositions[ticker];
      if (pos.shares <= 0) continue;

      // Determine current live price
      let livePrice = 0;
      if (prices[ticker] !== undefined) {
        livePrice = prices[ticker];
      } else if (DEFAULT_PRICES[ticker] !== undefined) {
        livePrice = DEFAULT_PRICES[ticker];
      } else {
        // Fallback to average cost basis
        const avgCost = pos.avgCostCents / 100;
        livePrice = avgCost;
      }

      // Check if Option: standard leverage multiplier is 100
      const isOption = pos.assetType === 'options' || (/\$\d/.test(ticker) && /\b(call|put)\b/i.test(ticker));
      const multiplier = isOption ? 100 : 1;

      totalAssetValueCents += Math.round(pos.shares * livePrice * multiplier * 100);
    }

    const totalAssetValue = totalAssetValueCents / 100;
    let buyingPower = (runningCashCents / 100);
    if (buyingPowerOverrideVal !== null) {
      if (startingCashVal !== null) {
        buyingPower = startingCashVal + (runningCashCents / 100);
      } else {
        buyingPower = buyingPowerOverrideVal;
      }
    }

    let totalAccountValue = buyingPower + totalAssetValue;

    if (valOverride && valOverride.trim() !== '') {
      res.status(200).json({
        buyingPower: parseFloat(buyingPower.toFixed(2)),
        totalAssetValue: parseFloat(totalAssetValue.toFixed(2)),
        totalAccountValue: parseFloat(valOverride.trim()),
        activePositionsCount: Object.keys(openPositions).filter(t => openPositions[t].shares > 0).length
      });
    } else {
      res.status(200).json({
        buyingPower: parseFloat(buyingPower.toFixed(2)),
        totalAssetValue: parseFloat(totalAssetValue.toFixed(2)),
        totalAccountValue: parseFloat(totalAccountValue.toFixed(2)),
        activePositionsCount: Object.keys(openPositions).filter(t => openPositions[t].shares > 0).length
      });
    }
  } catch (error) {
    console.error('Error calculating portfolio summary:', error);
    res.status(500).json({ error: 'Internal Server Error while calculating portfolio summary.' });
  }
});

// GET /api/overrides - Read portfolio overrides config
app.get('/api/overrides', (req, res) => {
  try {
    ensureDbExists(req);
    const overridesPath = getDatabasePath(req, 'overrides.json');
    const data = fs.readFileSync(overridesPath, 'utf8');
    res.status(200).json(JSON.parse(data || '{}'));
  } catch (error) {
    res.status(500).json({ error: 'Failed to read overrides.' });
  }
});

// POST /api/overrides - Save portfolio overrides config
app.post('/api/overrides', (req, res) => {
  try {
    ensureDbExists(req);
    const { buyingPowerOverride, buyingPowerAdjust, portfolioValueOverride, buyingPowerOverrideTimestamp } = req.body;

    let bpVal = null;
    if (buyingPowerOverride !== undefined) {
      bpVal = (buyingPowerOverride === null || buyingPowerOverride === '') ? null : parseFloat(buyingPowerOverride);
    } else if (buyingPowerAdjust !== undefined) {
      bpVal = (buyingPowerAdjust === null || buyingPowerAdjust === '') ? null : parseFloat(buyingPowerAdjust);
    }

    const finalBuyingPowerOverride = (bpVal !== null && !isNaN(bpVal) && bpVal >= 0) ? bpVal : null;
    const finalPortfolioValueOverride = portfolioValueOverride !== undefined ? String(portfolioValueOverride).trim() : '';
    const finalTimestamp = buyingPowerOverrideTimestamp !== undefined ? buyingPowerOverrideTimestamp : null;

    const overrides = {
      buyingPowerOverride: finalBuyingPowerOverride,
      portfolioValueOverride: finalPortfolioValueOverride,
      buyingPowerOverrideTimestamp: finalTimestamp
    };
    const overridesPath = getDatabasePath(req, 'overrides.json');
    fs.writeFileSync(overridesPath, JSON.stringify(overrides, null, 2), 'utf8');
    console.log(`[Overrides] Saved overrides: buyingPowerOverride=${overrides.buyingPowerOverride}, portfolioValueOverride=${overrides.portfolioValueOverride}, timestamp=${overrides.buyingPowerOverrideTimestamp}`);
    res.status(200).json(overrides);
  } catch (error) {
    console.error('Failed to save overrides:', error);
    res.status(500).json({ error: 'Failed to save overrides.' });
  }
});

// POST /api/users - Register new user
app.post('/api/users', (req, res) => {
  try {
    ensureDbExists();
    const { username, role, email, phoneNumber, password } = req.body;
    if (!username || typeof username !== 'string' || username.trim() === '' ||
      !role || !['admin', 'member'].includes(role.toLowerCase()) ||
      !email || typeof email !== 'string' || email.trim() === '' ||
      !phoneNumber || typeof phoneNumber !== 'string' || phoneNumber.trim() === '' ||
      !password || typeof password !== 'string') {
      return res.status(400).json({ error: "All fields are mandatory." });
    }
    if (password.length <= 8) {
      return res.status(400).json({ error: "Password must contain more than 8 characters." });
    }
    const hasAlphabet = /[a-zA-Z]/.test(password);
    const hasNumber = /[0-9]/.test(password);
    const hasSpecial = /[^a-zA-Z0-9]/.test(password);
    if (!hasAlphabet || !hasNumber || !hasSpecial) {
      return res.status(400).json({ error: "Password must include alphabets, numbers, and special characters." });
    }

    const fileContent = fs.readFileSync(USERS_DB_PATH, 'utf8');
    const users = fileContent
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0)
      .map(line => JSON.parse(line));

    const usernameExists = users.some(u => u.username.toLowerCase() === username.trim().toLowerCase());
    if (usernameExists) {
      return res.status(400).json({ error: "User name already exist." });
    }

    const userRecord = {
      username: username.trim(),
      role: role.trim().toLowerCase(),
      email: email.trim(),
      phoneNumber: phoneNumber.trim(),
      password: password,
      createdAt: new Date().toISOString()
    };
    fs.appendFileSync(USERS_DB_PATH, JSON.stringify(userRecord) + '\n', 'utf8');
    console.log(`[User Management] Added new user: ${userRecord.username} (${userRecord.role})`);
    const { password: _pw, ...safeUserRecord } = userRecord;
    res.status(201).json(safeUserRecord);
  } catch (error) {
    console.error('Error saving user:', error);
    res.status(500).json({ error: 'Internal Server Error while saving user.' });
  }
});

// GET /api/users - Retrieve registered users list (without exposing passwords)
app.get('/api/users', (req, res) => {
  try {
    ensureDbExists();
    const fileContent = fs.readFileSync(USERS_DB_PATH, 'utf8');
    const users = fileContent
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0)
      .map(line => {
        const { password: _pw, ...safeUser } = JSON.parse(line);
        return safeUser;
      });
    res.status(200).json(users);
  } catch (e) {
    res.status(200).json([]);
  }
});

// POST /api/login - Authenticate user credentials against users.ndjson
app.post('/api/login', (req, res) => {
  try {
    ensureDbExists();
    const { username, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password are required.' });
    }

    const fileContent = fs.readFileSync(USERS_DB_PATH, 'utf8');
    const users = fileContent
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0)
      .map(line => JSON.parse(line));

    const matchedUser = users.find(
      u => u.username.toLowerCase() === username.trim().toLowerCase()
        && u.password === password
    );

    if (!matchedUser) {
      console.warn(`[Auth] Failed login attempt for username: "${username}"`);
      return res.status(401).json({ error: 'Invalid username or password.' });
    }

    console.log(`[Auth] Successful login: ${matchedUser.username} (${matchedUser.role})`);
    // Return profile without password
    res.status(200).json({
      success: true,
      username: matchedUser.username,
      role: matchedUser.role
    });
  } catch (error) {
    console.error('[Auth] Login error:', error);
    res.status(500).json({ error: 'Internal server error during authentication.' });
  }
});

const activeOtps = {};

// POST /api/forgot-password/otp - Generate and send OTP
app.post('/api/forgot-password/otp', (req, res) => {
  try {
    ensureDbExists();
    const { emailOrPhone } = req.body;
    if (!emailOrPhone || typeof emailOrPhone !== 'string' || emailOrPhone.trim() === '') {
      return res.status(400).json({ error: "Email or Phone Number is required." });
    }

    const fileContent = fs.readFileSync(USERS_DB_PATH, 'utf8');
    const users = fileContent
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0)
      .map(line => JSON.parse(line));

    const queryVal = emailOrPhone.trim().toLowerCase();
    const matchedUser = users.find(u =>
      (u.email && u.email.trim().toLowerCase() === queryVal) ||
      (u.phoneNumber && u.phoneNumber.trim().toLowerCase() === queryVal)
    );

    if (!matchedUser) {
      return res.status(404).json({ error: "Not Registered" });
    }

    const generatedOtp = String(Math.floor(100000 + Math.random() * 900000));
    const expires = Date.now() + 5 * 60 * 1000; // 5 mins expiry
    activeOtps[queryVal] = {
      username: matchedUser.username,
      role: matchedUser.role,
      otp: generatedOtp,
      expires: expires
    };

    // Write OTP to a file in the workspace
    const otpFilePath = path.join(__dirname, 'data', 'sent_otps.txt');
    fs.writeFileSync(otpFilePath, generatedOtp, 'utf8');

    console.log(`[OTP] Generated OTP ${generatedOtp} for ${matchedUser.username} (${emailOrPhone})`);

    res.status(200).json({ success: true, message: "OTP sent successfully." });
  } catch (error) {
    console.error('Error generating OTP:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// POST /api/forgot-password/login - Verify OTP and login
app.post('/api/forgot-password/login', (req, res) => {
  try {
    const { emailOrPhone, otp } = req.body;
    if (!emailOrPhone || !otp) {
      return res.status(400).json({ error: "Email or Phone and OTP are required." });
    }

    const queryVal = emailOrPhone.trim().toLowerCase();
    const otpRecord = activeOtps[queryVal];

    if (!otpRecord || otpRecord.otp !== otp.trim() || Date.now() > otpRecord.expires) {
      return res.status(400).json({ error: "Invalid or expired OTP." });
    }

    delete activeOtps[queryVal];

    console.log(`[Auth] Successful OTP login: ${otpRecord.username} (${otpRecord.role})`);
    res.status(200).json({
      success: true,
      username: otpRecord.username,
      role: otpRecord.role
    });
  } catch (error) {
    console.error('Error verifying OTP:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// GET /api/profile - Retrieve user profile details from backend
app.get('/api/profile', (req, res) => {
  try {
    ensureDbExists();
    const { username } = req.query;
    if (!username || typeof username !== 'string' || username.trim() === '') {
      return res.status(400).json({ error: "Username is required." });
    }

    const fileContent = fs.readFileSync(USERS_DB_PATH, 'utf8');
    const users = fileContent
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0)
      .map(line => JSON.parse(line));

    const matchedUser = users.find(u => u.username.toLowerCase() === username.trim().toLowerCase());
    if (!matchedUser) {
      return res.status(404).json({ error: "User not found." });
    }

    res.status(200).json({
      username: matchedUser.username,
      displayName: matchedUser.displayName || '',
      email: matchedUser.email || '',
      phoneNumber: matchedUser.phoneNumber || ''
    });
  } catch (error) {
    console.error('Error fetching user profile:', error);
    res.status(500).json({ error: 'Internal Server Error while retrieving profile.' });
  }
});

// POST /api/profile/update - Update profile info & password on backend
app.post('/api/profile/update', (req, res) => {
  try {
    ensureDbExists();
    const { username, displayName, email, phoneNumber, currentPassword, newPassword } = req.body;

    if (!username || typeof username !== 'string' || username.trim() === '' ||
      !displayName || typeof displayName !== 'string' || displayName.trim() === '' ||
      !email || typeof email !== 'string' || email.trim() === '' ||
      !phoneNumber || typeof phoneNumber !== 'string' || phoneNumber.trim() === '') {
      return res.status(400).json({ error: "All fields are mandatory." });
    }

    const fileContent = fs.readFileSync(USERS_DB_PATH, 'utf8');
    const users = fileContent
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0)
      .map(line => JSON.parse(line));

    const matchedUser = users.find(u => u.username.toLowerCase() === username.trim().toLowerCase());
    if (!matchedUser) {
      return res.status(404).json({ error: "User not found." });
    }

    // If password update is requested, check verification
    if (newPassword && newPassword.trim() !== '') {
      if (!currentPassword || currentPassword !== matchedUser.password) {
        return res.status(400).json({ error: "Current Password is incorrect." });
      }

      // Password strength check
      if (newPassword.length <= 8) {
        return res.status(400).json({ error: "Password must contain more than 8 characters." });
      }
      const hasAlphabet = /[a-zA-Z]/.test(newPassword);
      const hasNumber = /[0-9]/.test(newPassword);
      const hasSpecial = /[^a-zA-Z0-9]/.test(newPassword);
      if (!hasAlphabet || !hasNumber || !hasSpecial) {
        return res.status(400).json({ error: "Password must include alphabets, numbers, and special characters." });
      }
    }

    const updatedLines = users.map(u => {
      if (u.username.toLowerCase() === username.trim().toLowerCase()) {
        u.displayName = displayName.trim();
        u.email = email.trim();
        u.phoneNumber = phoneNumber.trim();
        if (newPassword && newPassword.trim() !== '') {
          u.password = newPassword;
        }
      }
      return JSON.stringify(u);
    });

    fs.writeFileSync(USERS_DB_PATH, updatedLines.join('\n') + '\n', 'utf8');
    console.log(`[User Profile] Updated profile details for user: ${username}`);
    res.status(200).json({ success: true, username: username.trim() });
  } catch (error) {
    console.error('Error updating user profile:', error);
    res.status(500).json({ error: 'Internal Server Error while updating profile.' });
  }
});

// POST /api/password - Update password handler (verifies current password and persists to users.ndjson)
app.post('/api/password', (req, res) => {
  try {
    ensureDbExists();
    const { username, currentPassword, newPassword } = req.body;
    if (!username || typeof username !== 'string' || username.trim() === '') {
      return res.status(400).json({ error: "Username is required." });
    }
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: "Missing password parameters." });
    }
    if (newPassword.length <= 8) {
      return res.status(400).json({ error: "Password must contain more than 8 characters." });
    }
    const hasAlphabet = /[a-zA-Z]/.test(newPassword);
    const hasNumber = /[0-9]/.test(newPassword);
    const hasSpecial = /[^a-zA-Z0-9]/.test(newPassword);
    if (!hasAlphabet || !hasNumber || !hasSpecial) {
      return res.status(400).json({ error: "Password must include alphabets, numbers, and special characters." });
    }

    const fileContent = fs.readFileSync(USERS_DB_PATH, 'utf8');
    const users = fileContent
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0)
      .map(line => JSON.parse(line));

    const targetName = username.trim().toLowerCase();
    const matchedUser = users.find(u => u.username && u.username.toLowerCase() === targetName);
    if (!matchedUser) {
      return res.status(404).json({ error: "User not found." });
    }
    if (matchedUser.password !== currentPassword) {
      return res.status(400).json({ error: "Current Password is incorrect." });
    }

    const updatedLines = users.map(u => {
      if (u.username && u.username.toLowerCase() === targetName) {
        u.password = newPassword;
      }
      return JSON.stringify(u);
    });

    fs.writeFileSync(USERS_DB_PATH, updatedLines.join('\n') + '\n', 'utf8');
    console.log(`[Security] Password updated for user: ${matchedUser.username}`);
    res.status(200).json({ success: true, message: "Password updated successfully" });
  } catch (error) {
    console.error('Error handling password update:', error);
    res.status(500).json({ error: 'Internal Server Error during password update.' });
  }
});

// Helper to read NDJSON asynchronously via standard fs streams
function readNdjsonStream(filePath) {
  return new Promise((resolve) => {
    if (!fs.existsSync(filePath)) {
      return resolve([]);
    }
    const results = [];
    const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
    let leftover = '';

    stream.on('data', chunk => {
      const lines = (leftover + chunk).split('\n');
      leftover = lines.pop();
      for (const line of lines) {
        if (line.trim()) {
          try {
            results.push(JSON.parse(line));
          } catch (e) {
            // ignore parse error
          }
        }
      }
    });

    stream.on('end', () => {
      if (leftover.trim()) {
        try {
          results.push(JSON.parse(leftover));
        } catch (e) {
          // ignore parse error
        }
      }
      resolve(results);
    });

    stream.on('error', () => {
      resolve([]);
    });
  });
}

// GET /api/reports - Fetch time-filtered ledger data packets
app.get('/api/reports', async (req, res) => {
  try {
    ensureDbExists(req);
    const filter = req.query.filter ? String(req.query.filter).toLowerCase() : 'all';
    const tradesPath = getDatabasePath(req, 'trades.ndjson');
    const cashPath = getDatabasePath(req, 'cash_ledger.ndjson');

    // Ingest data files using standard filesystem streams
    const trades = await readNdjsonStream(tradesPath);
    const cash = await readNdjsonStream(cashPath);

    let tradesResult = [];
    let cashResult = [];
    let realizedVal = 0.00;
    let unrealizedVal = 0.00;
    let totalVal = 0.00;

    switch (filter) {
      case 'daily':
        // Placeholder handling for daily filter
        tradesResult = trades;
        cashResult = cash;
        break;
      case 'weekly':
        // Placeholder handling for weekly filter
        tradesResult = trades;
        cashResult = cash;
        break;
      case 'monthly':
        // Placeholder handling for monthly filter
        tradesResult = trades;
        cashResult = cash;
        break;
      case 'quarterly':
        // Placeholder handling for quarterly filter
        tradesResult = trades;
        cashResult = cash;
        break;
      case 'yearly':
        // Placeholder handling for yearly filter
        tradesResult = trades;
        cashResult = cash;
        break;
      default:
        // Placeholder handling for all other filters
        tradesResult = trades;
        cashResult = cash;
        break;
    }

    res.status(200).json({
      trades: tradesResult,
      cash: cashResult,
      summary: {
        realized: realizedVal,
        unrealized: unrealizedVal,
        total: totalVal
      }
    });
  } catch (error) {
    console.error('Error in /api/reports endpoint:', error);
    res.status(500).json({ error: 'Failed to process reports data.' });
  }
});
function calculateTotalRealizedPnL(trades) {
  const sortedTrades = [...trades]
    .filter(t => t.ticker && t.ticker !== 'CASH' && (!t.assetType || t.assetType.toLowerCase() !== 'cash'))
    .sort((a, b) => new Date(a.date) - new Date(b.date));

  const buyQueues = {};
  let totalRealizedPnL = 0;

  sortedTrades.forEach(tx => {
    const ticker = tx.ticker.toUpperCase();
    const action = tx.action ? tx.action.toUpperCase() : 'BUY';
    const shares = parseFloat(tx.shares) || 0;
    const price = parseFloat(tx.price) || 0;
    const isOption = tx.assetType === 'options' || (/\$\d/.test(ticker) && /\b(call|put)\b/i.test(ticker));
    const multiplier = isOption ? 100 : 1;

    if (action === 'BUY') {
      if (!buyQueues[ticker]) {
        buyQueues[ticker] = [];
      }
      buyQueues[ticker].push({ shares, price });
    } else if (action === 'SELL') {
      let remainingToSell = shares;
      let sellPnL = 0;
      const queue = buyQueues[ticker] || [];

      while (remainingToSell > 0 && queue.length > 0) {
        const oldestLayer = queue[0];
        if (oldestLayer.shares <= remainingToSell) {
          sellPnL += oldestLayer.shares * (price - oldestLayer.price) * multiplier;
          remainingToSell -= oldestLayer.shares;
          queue.shift();
        } else {
          sellPnL += remainingToSell * (price - oldestLayer.price) * multiplier;
          oldestLayer.shares -= remainingToSell;
          remainingToSell = 0;
        }
      }
      totalRealizedPnL += sellPnL;
    }
  });

  return totalRealizedPnL;
}

function getActivePositions(trades) {
  const sortedTrades = [...trades]
    .filter(t => t.ticker && t.ticker !== 'CASH' && (!t.assetType || t.assetType.toLowerCase() !== 'cash'))
    .sort((a, b) => new Date(a.date) - new Date(b.date));

  const buyQueues = {};
  const assetTypes = {};

  sortedTrades.forEach(tx => {
    const ticker = tx.ticker.toUpperCase();
    const action = tx.action ? tx.action.toUpperCase() : 'BUY';
    const shares = parseFloat(tx.shares) || 0;
    const price = parseFloat(tx.price) || 0;
    if (tx.assetType) {
      assetTypes[ticker] = tx.assetType.toLowerCase();
    } else if (!assetTypes[ticker]) {
      assetTypes[ticker] = 'stocks';
    }

    if (action === 'BUY') {
      if (!buyQueues[ticker]) {
        buyQueues[ticker] = [];
      }
      buyQueues[ticker].push({ shares, price });
    } else if (action === 'SELL') {
      let remainingToSell = shares;
      const queue = buyQueues[ticker] || [];
      while (remainingToSell > 0 && queue.length > 0) {
        const oldestLayer = queue[0];
        if (oldestLayer.shares <= remainingToSell) {
          remainingToSell -= oldestLayer.shares;
          queue.shift();
        } else {
          oldestLayer.shares -= remainingToSell;
          remainingToSell = 0;
        }
      }
    }
  });

  const activePositions = [];
  for (const ticker in buyQueues) {
    const queue = buyQueues[ticker];
    let totalShares = 0;
    let totalCost = 0;
    queue.forEach(layer => {
      totalShares += layer.shares;
      totalCost += layer.shares * layer.price;
    });

    if (totalShares > 0) {
      const avgCost = totalCost / totalShares;
      activePositions.push({
        ticker,
        shares: totalShares,
        avgCost: parseFloat(avgCost.toFixed(2)),
        assetType: assetTypes[ticker] || 'stocks'
      });
    }
  }

  return activePositions;
}

// GET /api/ai-prompt-builder - Specialized context aggregation
app.get('/api/ai-prompt-builder', async (req, res) => {
  try {
    ensureDbExists(req);

    const trades = await readNdjsonStream(getDatabasePath(req, 'trades.ndjson'));
    const notes = await readNdjsonStream(getDatabasePath(req, 'journal_notes.ndjson'));

    const activePositions = getActivePositions(trades);
    const totalRealizedPnL = calculateTotalRealizedPnL(trades);

    const now = new Date();
    const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

    const recentNotes = notes.filter(note => {
      if (!note || !note.date) return false;
      const noteDate = new Date(`${note.date}T${note.time || '00:00:00'}`);
      return !isNaN(noteDate.getTime()) && noteDate >= sevenDaysAgo;
    });

    let activePositionsStr = 'None';
    if (activePositions.length > 0) {
      activePositionsStr = activePositions
        .map(p => `${p.ticker} (${p.shares} shares at $${p.avgCost.toFixed(2)})`)
        .join(', ');
    }

    const realizedPnLStr = `$${totalRealizedPnL.toFixed(2)}`;

    let recentNotesStr = 'None';
    if (recentNotes.length > 0) {
      recentNotesStr = recentNotes
        .map(n => `${n.ticker} - ${n.author} (${n.date}): ${n.text}`)
        .join('; ');
    }

    const promptContext = `SYSTEM CONTEXT: Portfolio Summary. Active Positions: ${activePositionsStr}. Realized P&L: ${realizedPnLStr}. Recent Journal Notes: ${recentNotesStr}.`;

    res.status(200).json({ promptContext });
  } catch (error) {
    console.error('Error building AI prompt context:', error);
    res.status(500).json({ error: 'Failed to build AI prompt context.' });
  }
});
// Hourly Git Push Scheduler for prices.json
setInterval(() => {
  console.log('[Scheduler] Checking for hourly prices.json updates...');
  exec('git status --porcelain data/prices.json', { cwd: __dirname }, (err, stdout) => {
    if (stdout.trim()) {
      const timestamp = new Date().toISOString();
      const message = `Hourly price sync ${timestamp}`;
      const remote = process.env.GIT_TOKEN
        ? `https://${process.env.GIT_TOKEN}@github.com/tmpriyanka1/stocks-portfolio.git`
        : 'origin';
      
      exec(`git config user.name "Portfolio Bot" && git config user.email "bot@portfolio.com" && git add data/prices.json && (git commit -m "${message}" || true) && git push ${remote} HEAD:main`, { cwd: __dirname }, (commitErr, commitStdout, commitStderr) => {
        if (commitErr) {
          console.error("[Scheduler] Error Message:", commitErr.message);
        } else {
          console.log("[Scheduler] Success:", commitStdout.trim());
        }
      });
    } else {
      console.log('[Scheduler] No changes to prices.json detected.');
    }
  });
}, 60 * 60 * 1000);

// Start the server
app.listen(PORT, () => {
  console.log(`Express server is running on http://localhost:${PORT}`);
});

