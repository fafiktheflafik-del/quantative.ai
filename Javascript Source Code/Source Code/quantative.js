// ==UserScript==
// @name         Dev Scanner (uxento theme)
// @namespace    local.devscanner
// @version      2.0.0
// @description  Movable overlay for Solana developer wallets: risk score, launch history, ATHs, launch-block supply and linked wallets. Survives pump.fun 403s.
// @match        https://pump.fun/*
// @match        https://*.uxento.io/*
// @match        https://uxento.io/*
// @match        https://axiom.trade/*
// @match        https://gmgn.ai/*
// @match        https://dexscreener.com/*
// @match        https://photon-sol.tinyastro.io/*
// @match        https://solscan.io/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_setClipboard
// @grant        GM_registerMenuCommand
// @connect      frontend-api-v3.pump.fun
// @connect      frontend-api-v2.pump.fun
// @connect      swap-api.pump.fun
// @connect      api.geckoterminal.com
// @connect      api.mainnet-beta.solana.com
// @connect      mainnet.helius-rpc.com
// @connect      uxento.io
// @connect      www.uxento.io
// @connect      cdn.jsdelivr.net
// @connect      *
// @run-at       document-idle
// @noframes
// ==/UserScript==

(() => {
  'use strict';

  /* ───────────────────────── config ───────────────────────── */
  const PUMP_HOSTS = ['https://frontend-api-v3.pump.fun', 'https://frontend-api-v2.pump.fun'];
  const SWAP = 'https://swap-api.pump.fun';
  const GECKO = 'https://api.geckoterminal.com/api/v2';
  const PUMP_PROGRAM = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
  const ADDR = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
  const onPump = /(^|\.)pump\.fun$/.test(location.hostname);
  const DEFAULTS = {
    rpc: 'https://api.mainnet-beta.solana.com',
    rps: 4,            // RPC requests per second
    depth: 5,          // launches analysed for supply
    slots: 0,          // slots after the creation slot counted as "launch"
    maxPages: 15,      // x1000 signatures walked back to find a launch
    maxTokens: 500,
    chainScan: 300,    // transactions scanned in on-chain fallback mode
    enrich: 20,        // coins enriched via GeckoTerminal in fallback mode
    pumpToken: '',     // optional pump.fun JWT (auth_token cookie value)
    hotkey: 'Insert',
  };
  const store = {
    get: (k, d) => { try { return GM_getValue(k, d); } catch { return d; } },
    set: (k, v) => { try { GM_setValue(k, v); } catch { /* storage unavailable */ } },
  };
  const cfg = { ...DEFAULTS, ...store.get('cfg', {}) };

  /* ───────────────────────── network ──────────────────────── */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function raw(opts) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        timeout: 20000, ...opts,
        onload: resolve,
        onerror: () => reject(new Error('Network error (blocked or offline)')),
        ontimeout: () => reject(new Error('Request timed out')),
      });
    });
  }

  // Serial spacing queue so we stay under provider rate limits.
  function limiter(getGap) {
    let next = 0;
    return async () => {
      const now = Date.now();
      const at = Math.max(now, next);
      next = at + getGap();
      if (at > now) await sleep(at - now);
    };
  }
  const pumpSlot = limiter(() => 1100);
  const rpcSlot = limiter(() => 1000 / Math.max(1, cfg.rps));
  const geckoSlot = limiter(() => 2200);                     // free tier: ~30/min

  class HttpError extends Error {
    constructor(status, where, cf = false) { super(`${where} returned HTTP ${status}${cf ? ' (Cloudflare check)' : ''}`); this.status = status; this.cf = cf; }
  }

  async function request(slot, where, opts, job) {
    for (let attempt = 0; ; attempt++) {
      job?.check();
      await slot();
      job?.check();
      let res;
      try { res = await raw(opts); } catch (e) {
        if (attempt >= 2) throw new Error(`${where}: ${e.message}`);
        await sleep(800 * (attempt + 1)); continue;
      }
      if ((res.status === 429 || res.status >= 500) && attempt < 4) { await sleep(1200 * 2 ** attempt); continue; }
      if (res.status < 200 || res.status >= 300) throw new HttpError(res.status, where);
      if (!res.responseText) return null;
      try { return JSON.parse(res.responseText); } catch { throw new Error(`${where} sent a non-JSON reply`); }
    }
  }

  /* pump.fun: several hosts x several transports. A 403 from one path often works on another. */
  const cookieToken = () => (document.cookie.match(/(?:^|; )auth_token=([^;]+)/) || [])[1] || '';
  function pumpHeaders(kind) {
    const h0 = { Accept: 'application/json' };
    if (kind === 'gm') { h0.Origin = 'https://pump.fun'; h0.Referer = 'https://pump.fun/'; }
    const tok = cfg.pumpToken || (onPump ? cookieToken() : '');
    if (tok) h0.Authorization = `Bearer ${tok}`;
    return h0;
  }
  const TRANSPORTS = {
    gm: (url, headers) => raw({ method: 'GET', url, headers, anonymous: false }),
    page: async (url, headers) => {
      const r = await fetch(url, { credentials: 'include', headers });
      return { status: r.status, responseText: await r.text() };
    },
  };
  const kindsAvailable = () => (onPump ? ['page', 'gm'] : ['gm']);
  const looksLikeCf = (res) => /just a moment|cf-chl|challenge-platform|attention required/i.test(res?.responseText || '');
  let pumpHostIdx = 0;

  async function pumpGet(path, job) {
    let last = null;
    for (let hi = 0; hi < PUMP_HOSTS.length; hi++) {
      const idx = (pumpHostIdx + hi) % PUMP_HOSTS.length;
      for (const kind of kindsAvailable()) {
        for (let attempt = 0; attempt < 3; attempt++) {
          job?.check(); await pumpSlot(); job?.check();
          let res;
          try { res = await TRANSPORTS[kind](PUMP_HOSTS[idx] + path, pumpHeaders(kind)); }
          catch (e) { last = new Error(`pump.fun: ${e.message}`); break; }
          if (res.status === 429) { await sleep(1500 * 2 ** attempt); continue; }
          if (res.status >= 200 && res.status < 300) {
            pumpHostIdx = idx;
            if (!res.responseText) return null;
            try { return JSON.parse(res.responseText); } catch { last = new Error('pump.fun sent a non-JSON reply'); break; }
          }
          if (res.status === 400 || res.status === 404) throw new HttpError(res.status, 'pump.fun');
          last = new HttpError(res.status, 'pump.fun', looksLikeCf(res));
          break;
        }
      }
    }
    throw last || new Error('pump.fun unreachable');
  }
  // True when pump.fun itself is unusable (as opposed to "coin not found" or user cancel).
  const isBlocked = (e) => e && e.message !== 'cancelled' && !(e instanceof HttpError && [400, 404].includes(e.status)) && /pump\.fun/.test(e.message);

  const geckoGet = (path, job) => request(geckoSlot, 'GeckoTerminal',
    { method: 'GET', url: GECKO + path, headers: { Accept: 'application/json;version=20230302' } }, job);

  async function rpc(method, params, job) {
    const body = await request(rpcSlot, 'Solana RPC', {
      method: 'POST', url: cfg.rpc, headers: { 'Content-Type': 'application/json' },
      data: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }, job);
    if (body?.error) throw new Error(`RPC ${method}: ${body.error.message}`);
    return body?.result;
  }

  /* ───────────────────────── pump.fun data ────────────────── */
  const num = (v) => (Number.isFinite(+v) && v !== null && v !== '' ? +v : null);
  const short = (a) => `${a.slice(0, 4)}…${a.slice(-4)}`;

  function normalise(c) {
    return {
      mint: c.mint, name: String(c.name || 'Unnamed'), symbol: String(c.symbol || '?'),
      image: /^https:\/\//.test(c.image_uri || '') ? c.image_uri : null,
      creator: c.creator, curve: c.bonding_curve,
      created: num(c.created_timestamp),
      mcap: num(c.usd_market_cap),
      ath: num(c.ath_market_cap) || null, athEstimated: false,
      graduated: !!c.complete,
      supply: num(c.total_supply) || 1e15,
    };
  }

  async function resolveInput(address, job) {
    try {
      const c = await pumpGet(`/coins-v2/${address}`, job);
      if (c?.mint && c.creator) return { dev: c.creator, from: normalise(c) };
    } catch (e) {
      if (isBlocked(e)) { S.degraded = true; return resolveOnChain(address, job); }
      if (!(e instanceof HttpError) || ![400, 404].includes(e.status)) throw e;
    }
    return { dev: address, from: null };
  }

  // Without pump.fun: if the address is a mint, its creator is the fee payer of its first transaction.
  async function resolveOnChain(address, job) {
    const info = await rpc('getAccountInfo', [address, { encoding: 'jsonParsed' }], job);
    if (info?.value?.data?.parsed?.type !== 'mint') return { dev: address, from: null };
    const sigs = await launchSignatures({ mint: address, curve: null, symbol: 'mint' }, job, () => {});
    const oldest = sigs?.filter((s) => !s.err).pop();
    const tx = oldest && await getTx(oldest.signature, job);
    const dev = tx?.transaction?.message?.accountKeys?.[0]?.pubkey;
    if (!dev) throw new Error('Could not find the creator of this mint (too much history). Paste the dev wallet instead.');
    return { dev, from: null };
  }

  async function createdCoins(dev, job, progress) {
    const seen = new Map();
    let offset = 0, total = null;
    while (seen.size < cfg.maxTokens) {
      const r = await pumpGet(`/coins-v2/user-created-coins/${dev}?offset=${offset}&limit=50&includeNsfw=true`, job);
      const list = Array.isArray(r) ? r : r?.coins;
      if (!Array.isArray(list)) throw new Error('pump.fun changed its response format (no coin list)');
      total = num(r?.count) ?? total;
      const before = seen.size;
      list.forEach((c) => c?.mint && seen.set(c.mint, normalise(c)));
      offset += list.length;
      progress(`Loaded ${seen.size}${total ? ` of ${total}` : ''} launches`);
      if (!list.length || seen.size === before || (total !== null && offset >= total)) break;
    }
    return {
      coins: [...seen.values()].slice(0, cfg.maxTokens).sort((a, b) => (b.created || 0) - (a.created || 0)),
      total: Math.max(total || 0, seen.size),
    };
  }

  // Fallback 1: the pump swap API's hourly candles.
  async function athFromCandles(coin, job) {
    const url = `${SWAP}/v2/coins/${coin.mint}/candles?interval=1h&limit=1000&currency=USD&createdTs=${coin.created || 0}`;
    const r = await request(pumpSlot, 'pump.fun', { method: 'GET', url, headers: { Accept: 'application/json', Origin: 'https://pump.fun' } }, job);
    const rows = Array.isArray(r) ? r : r?.candles;
    if (!rows?.length) return;
    const high = rows.reduce((m, k) => Math.max(m, +k.high || 0), 0);
    if (high > 0) { coin.ath = high * (coin.supply / 1e6); coin.athEstimated = true; }
  }

  // Fallback 2: GeckoTerminal (no key, no Cloudflare wall). Fills name, price and ATH.
  async function enrichGecko(coin, job) {
    let t;
    try { t = await geckoGet(`/networks/solana/tokens/${coin.mint}?include=top_pools`, job); }
    catch (e) { if (e instanceof HttpError && e.status === 404) return; throw e; }
    const a = t?.data?.attributes;
    if (!a) return;
    if (coin.degraded) {
      coin.name = a.name || coin.name; coin.symbol = a.symbol || coin.symbol;
      if (/^https:\/\//.test(a.image_url || '')) coin.image = a.image_url;
    }
    coin.mcap = num(a.market_cap_usd) ?? num(a.fdv_usd) ?? coin.mcap;
    const pool = t.data.relationships?.top_pools?.data?.[0]?.id?.replace(/^solana_/, '');
    if (!pool || coin.ath) return;
    try {
      const o = await geckoGet(`/networks/solana/pools/${pool}/ohlcv/hour?aggregate=1&limit=1000&currency=usd`, job);
      const rows = o?.data?.attributes?.ohlcv_list || [];
      const high = rows.reduce((m, k) => Math.max(m, +k[2] || 0), 0);
      if (high > 0) { coin.ath = Math.max(high * (coin.supply / 1e6), coin.mcap || 0); coin.athEstimated = true; }
    } catch (e) { if (e.message === 'cancelled') throw e; }
  }

  /* ───────────────────────── on-chain ─────────────────────── */
  const txCache = new Map(), fundCache = new Map(), hubCache = new Map();

  async function getTx(sig, job) {
    if (!txCache.has(sig)) {
      const tx = await rpc('getTransaction', [sig, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 1, commitment: 'confirmed' }], job);
      if (!tx) return null;
      txCache.set(sig, tx);
    }
    return txCache.get(sig);
  }

  const sigsFor = (address, extra, job) => rpc('getSignaturesForAddress', [address, { limit: 1000, commitment: 'confirmed', ...extra }], job);

  const allIx = (tx) => {
    const all = [...(tx.transaction?.message?.instructions || [])];
    (tx.meta?.innerInstructions || []).forEach((i) => all.push(...i.instructions));
    return all;
  };

  function transfers(tx) {
    return allIx(tx).filter((i) => i.program === 'system' && ['transfer', 'createAccount', 'transferWithSeed'].includes(i.parsed?.type))
      .map((i) => ({
        from: i.parsed.info.source, to: i.parsed.info.destination || i.parsed.info.newAccount,
        lamports: +i.parsed.info.lamports || 0,
      }));
  }

  // Fallback when pump.fun's API is unreachable: find the dev's pump.fun creations from their own history.
  async function createdCoinsOnChain(dev, job, progress) {
    const coins = new Map();
    let before, scanned = 0;
    while (scanned < cfg.chainScan && coins.size < cfg.maxTokens) {
      const batch = await sigsFor(dev, { ...(before ? { before } : {}), limit: Math.min(1000, cfg.chainScan - scanned) }, job);
      if (!batch?.length) break;
      for (const s of batch) {
        if (scanned >= cfg.chainScan) break;
        scanned++; before = s.signature;
        if (s.err) continue;
        if (scanned % 4 === 0) progress(`On-chain scan: ${scanned}/${cfg.chainScan} txs, ${coins.size} launches`);
        const tx = await getTx(s.signature, job);
        if (!tx?.meta) continue;
        const keys = tx.transaction.message.accountKeys;
        const ixs = allIx(tx);
        if (!keys.some((k) => k.signer && k.pubkey === dev) || !ixs.some((i) => i.programId === PUMP_PROGRAM)) continue;
        const mint = ixs.find((i) => /^initializeMint/.test(i.parsed?.type || ''))?.parsed?.info?.mint;
        if (!mint || coins.has(mint)) continue;
        const holder = (tx.meta.postTokenBalances || []).filter((b) => b.mint === mint)
          .sort((a, b) => Number(b.uiTokenAmount.amount) - Number(a.uiTokenAmount.amount))[0];
        coins.set(mint, {
          mint, name: short(mint), symbol: mint.slice(0, 4), image: null, creator: dev, curve: holder?.owner || null,
          created: tx.blockTime ? tx.blockTime * 1000 : null, mcap: null, ath: null, athEstimated: false,
          graduated: null, supply: 1e15, degraded: true,
        });
      }
      if (batch.length < 1000) break;
    }
    const list = [...coins.values()].sort((a, b) => (b.created || 0) - (a.created || 0));
    return { coins: list, total: list.length };
  }

  async function launchSignatures(coin, job, progress) {
    const address = coin.curve || coin.mint;
    let before, all = [];
    for (let page = 0; page < cfg.maxPages; page++) {
      const batch = await sigsFor(address, before ? { before } : {}, job);
      if (!batch?.length) return all;
      all = batch.concat(all.slice(0, 1000));              // keep only the oldest region
      if (batch.length < 1000) return all;
      before = batch[batch.length - 1].signature;
      progress(`$${coin.symbol}: walking history, page ${page + 2}`);
    }
    return null;                                             // never reached creation
  }

  // Who first sent SOL to this wallet before `beforeSig` (walks back up to 4 pages).
  async function firstFunder(wallet, beforeSig, job) {
    if (fundCache.has(wallet)) return fundCache.get(wallet);
    let result = null, history = null, before = beforeSig;
    for (let p = 0; p < 4; p++) {
      const batch = await sigsFor(wallet, before ? { before } : {}, job);
      if (!batch?.length) break;
      history = batch;
      if (batch.length < 1000) break;
      before = batch[batch.length - 1].signature;
      if (p === 3) history = null;                           // too old: likely a busy wallet
    }
    if (history?.length) {
      const oldest = history.filter((s) => !s.err).slice(-3).reverse();
      for (const s of oldest) {
        const tx = await getTx(s.signature, job);
        const t = tx && transfers(tx).find((x) => x.to === wallet && x.from !== wallet);
        if (t) { result = t.from; break; }
      }
    }
    fundCache.set(wallet, result);
    return result;
  }

  // Exchange hot wallets fund thousands of strangers, so a shared hub proves nothing.
  async function isHub(address, job) {
    if (!hubCache.has(address)) hubCache.set(address, ((await sigsFor(address, {}, job))?.length || 0) >= 1000);
    return hubCache.get(address);
  }

  async function balanceOf(wallet, mint, job) {
    const r = await rpc('getTokenAccountsByOwner', [wallet, { mint }, { encoding: 'jsonParsed', commitment: 'confirmed' }], job);
    return (r?.value || []).reduce((s, a) => s + Number(a.account.data.parsed.info.tokenAmount.amount), 0);
  }

  async function analyseLaunch(coin, dev, job, progress) {
    const sigs = await launchSignatures(coin, job, progress);
    if (!sigs) return { coin, skipped: `History longer than ${cfg.maxPages},000 transactions. Raise the page limit in Settings.` };
    const ok = sigs.filter((s) => !s.err).reverse();
    if (!ok.length) return { coin, skipped: 'No transactions found for this coin.' };
    const slot0 = ok[0].slot;
    const inWindow = ok.filter((s) => s.slot <= slot0 + cfg.slots);
    const window = inWindow.slice(0, 40);

    const bought = new Map(), buySig = new Map(), direct = new Set();
    let failed = 0;
    for (let i = 0; i < window.length; i++) {
      progress(`$${coin.symbol}: launch tx ${i + 1}/${window.length}`);
      const tx = await getTx(window[i].signature, job);
      if (!tx?.meta) { failed++; continue; }
      const signers = new Set(tx.transaction.message.accountKeys.filter((k) => k.signer).map((k) => k.pubkey));
      const delta = new Map();
      const add = (list, sign) => (list || []).forEach((b) => {
        if (b.mint === coin.mint && b.owner) delta.set(b.owner, (delta.get(b.owner) || 0) + sign * Number(b.uiTokenAmount.amount));
      });
      add(tx.meta.postTokenBalances, 1);
      add(tx.meta.preTokenBalances, -1);
      delta.forEach((d, owner) => {
        if (owner === coin.curve || (!signers.has(owner) && owner !== dev)) return;
        bought.set(owner, (bought.get(owner) || 0) + d);
        if (!buySig.has(owner)) buySig.set(owner, window[i].signature);
      });
      transfers(tx).forEach((t) => { if (t.from === dev && t.lamports > 5e6) direct.add(t.to); });
    }

    const buyers = [...bought].filter(([, a]) => a > 0).sort((a, b) => b[1] - a[1]);
    const picked = buyers.filter(([w]) => w !== dev).slice(0, 16);
    progress(`$${coin.symbol}: tracing wallet funding`);
    const devFunder = await firstFunder(dev, ok[0].signature, job);
    const devFunderIsHub = devFunder ? await isHub(devFunder, job) : false;

    const wallets = [];
    const devEntry = bought.get(dev) > 0 ? bought.get(dev) : 0;
    wallets.push({ address: dev, amount: devEntry, isDev: true, funder: devFunder, hub: devFunderIsHub });
    for (const [address, amount] of picked) {
      const funder = await firstFunder(address, buySig.get(address), job);
      const hub = funder && funder !== dev ? await isHub(funder, job) : false;
      wallets.push({ address, amount, funder, hub, direct: direct.has(address) || funder === dev || devFunder === address });
    }
    for (let i = 0; i < wallets.length; i++) {
      progress(`$${coin.symbol}: current balances ${i + 1}/${wallets.length}`);
      wallets[i].now = await balanceOf(wallets[i].address, coin.mint, job);
    }
    const truncated = inWindow.length > window.length || buyers.filter(([w]) => w !== dev).length > picked.length;
    return { coin, dev, wallets, devFunder, devFunderIsHub, truncated, failed };
  }

  // Tags are recomputed from all analysed launches, so repeat wallets surface as data arrives.
  function classify(results) {
    const good = results.filter((r) => !r.skipped);
    const appearances = new Map();
    good.forEach((r) => r.wallets.forEach((w) => !w.isDev && appearances.set(w.address, (appearances.get(w.address) || 0) + 1)));
    return results.map((r) => {
      if (r.skipped) return r;
      const funders = new Map();
      r.wallets.forEach((w) => !w.isDev && w.funder && !w.hub && funders.set(w.funder, (funders.get(w.funder) || 0) + 1));
      const wallets = r.wallets.map((w) => {
        let tag = 'block';
        if (w.isDev) tag = 'dev';
        else if (w.direct || (w.funder && !w.hub && w.funder === r.devFunder)) tag = 'funded';
        else if (w.funder && !w.hub && funders.get(w.funder) > 1) tag = 'cluster';
        else if (appearances.get(w.address) > 1) tag = 'repeat';
        return { ...w, tag, seen: appearances.get(w.address) || 0 };
      });
      const pct = (tags, key = 'amount') => wallets.filter((w) => tags.includes(w.tag)).reduce((s, w) => s + w[key], 0) / r.coin.supply * 100;
      const mine = ['dev', 'funded'], likely = [...mine, 'cluster', 'repeat'], every = [...likely, 'block'];
      return {
        ...r, wallets,
        devPct: pct(['dev']), linkedPct: pct(mine), likelyPct: pct(likely), blockPct: pct(every),
        heldPct: pct(mine, 'now'), likelyHeldPct: pct(likely, 'now'),
        linkedCount: wallets.filter((w) => mine.includes(w.tag)).length,
        likelyCount: wallets.filter((w) => likely.includes(w.tag)).length,
      };
    });
  }

  const median = (a) => {
    if (!a.length) return null;
    const s = [...a].sort((x, y) => x - y), m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };

  /* ───────────────────────── formatting ───────────────────── */
  const usd = (v) => {
    if (v === null || v === undefined) return '–';
    if (v >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
    if (v >= 1e6) return `$${(v / 1e6).toFixed(2)}M`;
    if (v >= 1e3) return `$${(v / 1e3).toFixed(1)}K`;
    return `$${v.toFixed(0)}`;
  };
  const pc = (v) => (v === null || v === undefined ? '–' : `${v >= 10 ? v.toFixed(1) : v.toFixed(2)}%`);
  const ago = (t) => {
    if (!t) return '–';
    const s = (Date.now() - t) / 1000;
    if (s < 3600) return `${Math.max(1, s / 60 | 0)}m`;
    if (s < 86400) return `${s / 3600 | 0}h`;
    return `${s / 86400 | 0}d`;
  };

  /* ───────────────────────── DOM helpers ──────────────────── */
  // Token names are attacker-controlled: everything is built as text nodes, never innerHTML.
  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'class') el.className = v;
      else if (v !== false && v !== null && v !== undefined) el.setAttribute(k, v);
    }
    el.append(...kids.flat().filter((c) => c !== null && c !== undefined && c !== false));
    return el;
  }
  const copy = (text, msg = 'Copied') => {
    try { GM_setClipboard(text); } catch { navigator.clipboard?.writeText(text); }
    toast(msg);
  };
  const link = (label, url) => h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, label);
  const addr = (a) => h('button', { class: 'addr', title: `Copy ${a}`, onclick: (e) => { e.stopPropagation(); copy(a); } }, short(a));

  /* ───────────────────────── styles ───────────────────────── */
  const CSS = `
  :host{all:initial}
  *{box-sizing:border-box;margin:0;padding:0}
  .root{--bg:#08090d;--panel:#0e1016;--raise:#14171f;--line:#ffffff12;--line2:#ffffff22;--text:#eef0f6;--mute:#858b9d;
    --blue:#4a5aff;--blue2:#7c88ff;--green:#3ddc97;--amber:#f5b74a;--red:#ff5d6c;
    --ease:cubic-bezier(.22,1,.36,1);
    font:13px/1.45 uxv-ui,Geist,Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--text);
    -webkit-font-smoothing:antialiased;font-variant-numeric:tabular-nums}
  button,input,select{font:inherit;color:inherit}
  button{cursor:pointer;background:none;border:0}
  :focus-visible{outline:2px solid var(--blue2);outline-offset:2px}
  .win{position:fixed;left:0;top:0;z-index:2147483646;display:flex;flex-direction:column;overflow:hidden;
    background:linear-gradient(180deg,#0f1119f7,var(--bg) 180px);border:1px solid var(--line2);border-radius:14px;
    box-shadow:0 30px 80px #000a,0 0 0 1px #0008,0 0 60px #4a5aff1f;backdrop-filter:blur(18px);
    min-width:360px;min-height:380px;max-width:calc(100vw - 12px);max-height:calc(100vh - 12px);
    transition:opacity .22s var(--ease),scale .32s var(--ease),box-shadow .25s;transform-origin:50% 20%}
  .win.hidden{opacity:0;scale:.95;pointer-events:none;visibility:hidden;transition:opacity .16s,scale .2s,visibility 0s .2s}
  .win.drag{box-shadow:0 44px 100px #000c,0 0 0 1px #4a5aff66,0 0 80px #4a5aff33;user-select:none}
  .bar{display:flex;align-items:center;gap:10px;padding:11px 12px 11px 14px;cursor:grab;touch-action:none;border-bottom:1px solid var(--line)}
  .drag .bar{cursor:grabbing}
  .mark{width:22px;height:22px;border-radius:7px;background:var(--blue);display:grid;place-items:center;font-weight:700;font-size:13px;box-shadow:0 0 18px #4a5aff99}
  .title{font-weight:600;letter-spacing:-.02em;font-size:14px}
  .title span{color:var(--mute);font-weight:400;margin-left:6px}
  .grow{flex:1}
  .icon{width:26px;height:26px;border-radius:7px;color:var(--mute);transition:.18s}
  .icon:hover{background:#ffffff10;color:var(--text)}
  .search{display:flex;gap:8px;padding:12px 14px 0}
  input,select{background:var(--panel);border:1px solid var(--line);border-radius:9px;padding:9px 11px;min-width:0;transition:border-color .18s,box-shadow .18s}
  input:focus,select:focus{outline:0;border-color:var(--blue);box-shadow:0 0 0 3px #4a5aff2e}
  .search input{flex:1}
  .go{background:var(--blue);border-radius:9px;padding:0 17px;font-weight:600;transition:transform .15s var(--ease),filter .15s,box-shadow .2s;box-shadow:0 4px 18px #4a5aff44}
  .go:hover{filter:brightness(1.12);box-shadow:0 6px 24px #4a5aff77}
  .go:active{transform:scale(.96)}
  .go.stop{background:var(--raise);box-shadow:none}
  .chips{display:flex;gap:6px;padding:8px 14px 0;overflow-x:auto;scrollbar-width:none}
  .chips:empty{display:none}
  .chip{flex:none;border:1px solid var(--line);background:var(--panel);border-radius:99px;padding:2px 9px;font-size:11px;color:var(--mute);transition:.18s;font-family:uxv-mono,"Geist Mono",ui-monospace,monospace}
  .chip:hover{color:var(--text);border-color:var(--blue)}
  .tabs{position:relative;display:grid;grid-template-columns:repeat(4,1fr);margin:12px 14px 0;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:3px}
  .tabs button{position:relative;padding:6px 0;color:var(--mute);font-weight:500;transition:color .2s}
  .tabs button[aria-selected=true],.tabs button:hover{color:var(--text)}
  .glide{position:absolute;top:3px;bottom:3px;left:3px;width:calc(25% - 1.5px);background:var(--raise);border:1px solid var(--line2);border-radius:7px;transition:transform .38s var(--ease)}
  .status{display:flex;align-items:center;gap:8px;padding:9px 16px 0;color:var(--mute);font-size:12px;min-height:27px}
  .dot{width:6px;height:6px;border-radius:50%;background:var(--mute);flex:none;transition:background .2s}
  .busy .dot{background:var(--blue2);animation:pulse 1s ease-in-out infinite}
  .bad .dot{background:var(--red)} .bad{color:#ffb0b7}
  .progress{height:1px;margin:8px 14px 0;overflow:hidden;background:var(--line)}
  .progress i{display:block;height:100%;width:35%;background:linear-gradient(90deg,transparent,var(--blue2),transparent);transform:translateX(-110%)}
  .busy+.progress i{animation:sweep 1.2s linear infinite}
  .body{flex:1;overflow:auto;padding:12px 14px 16px;scrollbar-width:thin;scrollbar-color:#ffffff22 transparent;overscroll-behavior:contain}
  .body.enter>*{animation:rise .42s var(--ease) backwards}
  .body.enter>*:nth-child(2){animation-delay:.04s}.body.enter>*:nth-child(3){animation-delay:.08s}.body.enter>*:nth-child(n+4){animation-delay:.12s}
  .empty{text-align:center;color:var(--mute);padding:46px 22px}
  .empty b{display:block;color:var(--text);font-size:15px;margin-bottom:5px;letter-spacing:-.01em}
  .card{background:var(--panel);border:1px solid var(--line);border-radius:11px;padding:12px;margin-bottom:9px}
  .devhead{display:flex;align-items:center;gap:10px;justify-content:space-between;flex-wrap:wrap}
  .links{display:flex;gap:12px}
  a{color:var(--blue2);text-decoration:none} a:hover{text-decoration:underline}
  .grid{display:grid;grid-template-columns:repeat(3,1fr);gap:1px;background:var(--line);border:1px solid var(--line);border-radius:11px;overflow:hidden;margin-bottom:9px}
  .stat{background:var(--panel);padding:11px 12px}
  .stat label{display:block;color:var(--mute);font-size:11px}
  .stat strong{display:block;font-size:18px;font-weight:600;letter-spacing:-.03em;margin-top:2px}
  .stat small{color:var(--mute);font-size:11px}
  .blue{color:var(--blue2)} .green{color:var(--green)} .amber{color:var(--amber)} .red{color:var(--red)} .mute{color:var(--mute)}
  .note{border-left:2px solid var(--amber);padding:3px 0 3px 10px;margin-bottom:9px;color:#d9c39b;font-size:12px}
  .head{display:flex;justify-content:space-between;align-items:center;margin:14px 0 8px;font-weight:600}
  .ghost{border:1px solid var(--line2);border-radius:8px;padding:5px 10px;font-size:12px;transition:.18s}
  .ghost:hover{border-color:var(--blue);background:#4a5aff1a}
  .tools{display:flex;gap:7px;margin-bottom:9px} .tools input{flex:1;padding:7px 10px} .tools select{padding:7px 8px}
  .risk{display:flex;gap:14px;align-items:flex-start}
  .ring{width:52px;height:52px;border-radius:50%;display:grid;place-items:center;font-weight:700;font-size:18px;border:2px solid currentColor;flex:none;box-shadow:0 0 22px -6px currentColor}
  .riskbody{flex:1;min-width:0}
  .riskbody b{font-size:15px;letter-spacing:-.02em}
  .spark{display:block;width:100%;height:48px;margin-top:8px}
  .row{display:grid;grid-template-columns:34px minmax(0,1fr) 74px 74px;gap:10px;align-items:center;width:100%;text-align:left;padding:8px;border-radius:10px;border:1px solid transparent;transition:background .18s,border-color .18s,transform .25s var(--ease)}
  .row:hover{background:var(--panel);border-color:var(--line);transform:translateX(2px)}
  .pic{width:34px;height:34px;border-radius:9px;background:var(--raise);display:grid;place-items:center;color:var(--mute);font-weight:600;overflow:hidden}
  .pic img{width:100%;height:100%;object-fit:cover}
  .name{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-weight:500}
  .sub{color:var(--mute);font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .r{text-align:right}
  .detail{margin:2px 0 8px 44px;display:flex;gap:12px;flex-wrap:wrap;align-items:center;font-size:12px;animation:rise .3s var(--ease)}
  .meter{height:5px;background:#ffffff0d;border-radius:9px;overflow:hidden;display:flex;margin:10px 0 8px}
  .meter i{height:100%;transition:width .6s var(--ease)}
  .kv{display:flex;justify-content:space-between;gap:10px;font-size:12px;padding:2px 0}
  .wallet{display:grid;grid-template-columns:88px 62px 1fr 58px 58px;gap:6px;align-items:center;font-size:12px;padding:5px 0;border-top:1px solid var(--line)}
  .wallet.th{color:var(--mute);font-size:11px;border:0}
  .tag{font-size:10px;font-weight:600;padding:2px 6px;border-radius:5px;justify-self:start;background:#ffffff0d;color:var(--mute)}
  .tag.dev{background:#4a5aff33;color:#c3c9ff}.tag.funded{background:#ff5d6c26;color:#ff9aa4}
  .tag.cluster,.tag.repeat{background:#f5b74a22;color:var(--amber)}
  .addr{color:var(--text);text-align:left;font-family:uxv-mono,"Geist Mono",ui-monospace,monospace;font-size:12px}
  .addr:hover{color:var(--blue2)}
  summary{cursor:pointer;color:var(--blue2);font-size:12px;margin-top:6px}
  .field{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:9px 0;border-bottom:1px solid var(--line)}
  .field div small{display:block;color:var(--mute);font-size:11px}
  .field input,.field select{width:130px}
  .field.wide{flex-direction:column;align-items:stretch;gap:7px}.field.wide input{width:100%}
  .diag{font-size:12px;color:var(--mute);padding:3px 0;font-family:uxv-mono,"Geist Mono",ui-monospace,monospace}
  .grip{position:absolute;right:2px;bottom:2px;width:16px;height:16px;cursor:nwse-resize;touch-action:none;
    background:linear-gradient(135deg,transparent 55%,#ffffff44 55% 62%,transparent 62% 75%,#ffffff44 75% 82%,transparent 82%)}
  .pill{position:fixed;right:18px;bottom:18px;z-index:2147483646;display:flex;align-items:center;gap:8px;background:#0e1016ee;border:1px solid var(--line2);border-radius:99px;padding:7px 14px 7px 8px;font-weight:600;box-shadow:0 10px 30px #0009,0 0 30px #4a5aff33;transition:transform .3s var(--ease),opacity .2s}
  .pill:hover{transform:translateY(-2px)} .pill.hidden{opacity:0;transform:translateY(10px);pointer-events:none;visibility:hidden}
  .toast{position:absolute;left:50%;bottom:14px;translate:-50% 0;background:var(--blue);border-radius:99px;padding:5px 14px;font-size:12px;font-weight:600;opacity:0;transform:translateY(8px);transition:.25s var(--ease);pointer-events:none}
  .toast.on{opacity:1;transform:none}
  @keyframes rise{from{opacity:0;transform:translateY(8px)}}
  @keyframes sweep{to{transform:translateX(300%)}}
  @keyframes pulse{50%{opacity:.3}}
  @media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
  `;

  /* ───────────────────────── state & shell ────────────────── */
  const S = { tab: 'overview', dev: null, from: null, coins: [], total: 0, results: [], job: null, query: '', sort: 'new', open: null, degraded: false, devSol: null, diag: [] };
  const TABS = [['overview', 'Overview'], ['tokens', 'Launches'], ['supply', 'Supply'], ['settings', 'Settings']];

  const host = h('div', { id: 'dev-scanner-host' });
  const shadow = host.attachShadow({ mode: 'open' });
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(CSS);
    shadow.adoptedStyleSheets = [sheet];
  } catch {
    shadow.append(h('style', null, CSS));
  }

  const input = h('input', { placeholder: 'Dev wallet or token mint', spellcheck: 'false', autocomplete: 'off', 'aria-label': 'Dev wallet or token mint' });
  input.addEventListener('paste', (e) => {
    const t = (e.clipboardData?.getData('text') || '').trim();
    if (ADDR.test(t)) setTimeout(() => scan(t), 0);          // paste an address and it scans immediately
  });
  const goBtn = h('button', { class: 'go', onclick: () => (S.job ? stop() : scan(input.value)) }, 'Scan');
  const recentEl = h('div', { class: 'chips' });
  const glide = h('i', { class: 'glide' });
  const tabBtns = TABS.map(([id, label]) => h('button', { role: 'tab', onclick: () => setTab(id) }, label));
  const statusText = h('span', null, 'Ready');
  const status = h('div', { class: 'status', role: 'status' }, h('i', { class: 'dot' }), statusText);
  const body = h('div', { class: 'body' });
  const toastEl = h('div', { class: 'toast' });
  const bar = h('div', { class: 'bar' },
    h('div', { class: 'mark' }, 'u'),
    h('div', { class: 'title' }, 'devscan', h('span', null, 'solana')),
    h('div', { class: 'grow' }),
    h('button', { class: 'icon', title: 'Read address from this page', 'aria-label': 'Read address from this page', onclick: grabFromPage }, '⌖'),
    h('button', { class: 'icon', title: 'Minimise', 'aria-label': 'Minimise', onclick: () => toggle(false) }, '–'));
  const grip = h('div', { class: 'grip' });
  const win = h('section', { class: 'win hidden', 'aria-label': 'Developer scanner' },
    bar, h('div', { class: 'search' }, input, goBtn), recentEl, h('div', { class: 'tabs', role: 'tablist' }, glide, tabBtns),
    status, h('div', { class: 'progress' }, h('i')), body, grip, toastEl);
  const pill = h('button', { class: 'pill', onclick: () => toggle(true) }, h('div', { class: 'mark' }, 'u'), 'devscan');
  shadow.append(h('div', { class: 'root' }, win, pill));
  document.documentElement.append(host);

  // Keep the host site's hotkeys from firing while typing in the menu.
  ['keydown', 'keyup', 'keypress'].forEach((t) => shadow.addEventListener(t, (e) => {
    if (t === 'keydown' && e.key === 'Enter' && e.target === input) scan(input.value);
    if (!isToggle(e)) e.stopPropagation();
  }));

  let toastTimer;
  function toast(msg) {
    toastEl.textContent = msg; toastEl.classList.add('on');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => toastEl.classList.remove('on'), 1400);
  }
  function say(msg, mode = '') { statusText.textContent = msg; status.className = `status ${mode}`; }

  // Recently scanned devs (one tap to rescan)
  function remember(dev, label) {
    const list = [{ dev, label: label || short(dev) }, ...store.get('recent', []).filter((x) => x.dev !== dev)].slice(0, 8);
    store.set('recent', list); renderRecent();
  }
  function renderRecent() {
    recentEl.replaceChildren(...store.get('recent', []).map((x) => h('button', { class: 'chip', title: x.dev, onclick: () => { input.value = x.dev; scan(x.dev); } }, x.label)));
  }

  /* ───────────────────────── window motion ────────────────── */
  const geo = { x: Math.max(8, innerWidth - 480), y: 70, w: 450, h: 640, open: true, ...store.get('geo', {}) };
  const pos = { x: geo.x, y: geo.y };
  let raf = 0;
  const clamp = () => {
    geo.w = Math.max(360, Math.min(geo.w, innerWidth - 12));
    geo.h = Math.max(380, Math.min(geo.h, innerHeight - 12));
    geo.x = Math.max(6, Math.min(geo.x, innerWidth - Math.min(geo.w, innerWidth - 12) - 6));
    geo.y = Math.max(6, Math.min(geo.y, innerHeight - Math.min(geo.h, innerHeight - 12) - 6));
  };
  const paint = () => {
    win.style.transform = `translate3d(${pos.x}px,${pos.y}px,0)`;
    win.style.width = `${geo.w}px`; win.style.height = `${geo.h}px`;
  };
  // Damped follow: the window glides after the cursor instead of snapping.
  function follow() {
    pos.x += (geo.x - pos.x) * 0.32; pos.y += (geo.y - pos.y) * 0.32;
    if (Math.abs(geo.x - pos.x) + Math.abs(geo.y - pos.y) < 0.4) { pos.x = geo.x; pos.y = geo.y; raf = 0; }
    else raf = requestAnimationFrame(follow);
    paint();
  }
  const kick = () => { if (!raf) raf = requestAnimationFrame(follow); };
  function dragger(handle, onMove) {
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('button')) return;
      e.preventDefault(); handle.setPointerCapture(e.pointerId); win.classList.add('drag');
      const start = { px: e.clientX, py: e.clientY, ...geo };
      const move = (m) => { onMove(start, m.clientX - start.px, m.clientY - start.py); clamp(); kick(); paint(); };
      const up = () => {
        handle.removeEventListener('pointermove', move); handle.removeEventListener('lostpointercapture', up);
        win.classList.remove('drag'); store.set('geo', geo);
      };
      handle.addEventListener('pointermove', move); handle.addEventListener('lostpointercapture', up);
    });
  }
  dragger(bar, (s, dx, dy) => { geo.x = s.x + dx; geo.y = s.y + dy; });
  dragger(grip, (s, dx, dy) => { geo.w = s.w + dx; geo.h = s.h + dy; });
  addEventListener('resize', () => { clamp(); pos.x = geo.x; pos.y = geo.y; paint(); });

  function toggle(open = !geo.open) {
    geo.open = open; win.classList.toggle('hidden', !open); pill.classList.toggle('hidden', open);
    store.set('geo', geo);
  }
  const isToggle = (e) => e.code === cfg.hotkey || (e.altKey && e.code === 'KeyX');
  addEventListener('keydown', (e) => { if (isToggle(e) && !e.repeat) { e.preventDefault(); toggle(); } }, true);
  try { GM_registerMenuCommand('Show / hide devscan', () => toggle()); } catch { /* optional */ }

  /* ───────────────────────── scanning ─────────────────────── */
  function newJob() {
    const job = { dead: false, check() { if (this.dead) throw new Error('cancelled'); } };
    S.job = job; goBtn.textContent = 'Stop'; goBtn.classList.add('stop');
    return job;
  }
  function endJob(job) {
    if (S.job !== job) return;
    S.job = null; goBtn.textContent = 'Scan'; goBtn.classList.remove('stop');
  }
  function stop() {
    if (!S.job) return;
    S.job.dead = true; endJob(S.job); say('Stopped'); render(false);
  }
  async function run(fn) {
    if (S.job) { S.job.dead = true; }
    const job = newJob();
    const progress = (m) => { if (S.job === job) say(m, 'busy'); };
    try { await fn(job, progress); }
    catch (e) {
      if (S.job === job) say(/HTTP 40[13]/.test(e.message) && e.message.startsWith('Solana')
        ? 'Your RPC refused the request. Add your own RPC URL in Settings.' : e.message, 'bad');
    }
    finally { endJob(job); }
  }

  function scan(value) {
    const address = (value || '').trim();
    if (!ADDR.test(address)) { say('Enter a valid Solana address', 'bad'); return; }
    input.value = address;
    return run(async (job, progress) => {
      Object.assign(S, { dev: null, from: null, coins: [], total: 0, results: [], open: null, degraded: false, devSol: null });
      setTab('overview');
      progress('Resolving address');
      const { dev, from } = await resolveInput(address, job);

      let data = null;
      if (!S.degraded) {
        try { data = await createdCoins(dev, job, progress); }
        catch (e) { if (job.dead || !isBlocked(e)) throw e; S.degraded = true; }
      }
      if (S.degraded) {
        say('pump.fun refused the request. Switching to on-chain mode', 'busy');
        data = await createdCoinsOnChain(dev, job, progress);
      }
      job.check();
      Object.assign(S, { dev, from, coins: data.coins, total: data.total });
      remember(dev, from?.symbol ? `$${from.symbol}` : null);
      render();
      rpc('getBalance', [dev], job).then((r) => { S.devSol = r?.value / 1e9; render(false); }).catch(() => {});
      if (!S.coins.length) { say(S.degraded ? `No pump.fun launches in the last ${cfg.chainScan} transactions` : 'No pump.fun launches found for this wallet'); return; }

      // Fill missing all-time highs: pump candles first, GeckoTerminal as the backstop.
      const need = S.coins.filter((c) => !c.ath || c.degraded).slice(0, S.degraded ? cfg.enrich : 15);
      for (let i = 0; i < need.length; i++) {
        progress(`Filling market data ${i + 1}/${need.length}`);
        const c = need[i];
        try {
          if (!c.degraded) { try { await athFromCandles(c, job); } catch (e) { if (job.dead) throw e; } }
          if (!c.ath || c.degraded) await enrichGecko(c, job);
        } catch (e) { if (job.dead) throw e; }
        if (i % 4 === 3) render(false);
      }
      render(false);
      await analyseMany(S.coins.slice(0, cfg.depth), job, progress);
    });
  }

  async function analyseMany(coins, job, progress) {
    let errors = 0, lastError = '';
    for (const coin of coins) {
      if (S.results.some((r) => r.coin.mint === coin.mint && !r.skipped)) continue;
      let result;
      try { result = await analyseLaunch(coin, S.dev, job, progress); }
      catch (e) {
        if (job.dead) throw e;
        errors++; lastError = e.message; result = { coin, skipped: e.message };
        if (/HTTP 40[13]/.test(e.message)) throw e;
      }
      job.check();
      S.results = S.results.filter((r) => r.coin.mint !== coin.mint).concat(result);
      render(false);
    }
    const done = S.results.filter((r) => !r.skipped).length;
    if (errors) say(`${done} launches analysed, ${errors} failed: ${lastError}`, 'bad');
    else say(`Scan complete: ${S.coins.length} launches, ${done} analysed on-chain${S.degraded ? ' (on-chain mode)' : ''}`);
  }

  function analyseOne(coin) {
    setTab('supply');
    return run(async (job, progress) => { S.results = S.results.filter((r) => r.coin.mint !== coin.mint); await analyseMany([coin], job, progress); });
  }

  function grabFromPage() {
    const selected = String(getSelection()).trim();
    const inPath = location.pathname.split(/[/?#]/).reverse().find((p) => ADDR.test(p));
    const found = ADDR.test(selected) ? selected : inPath;
    if (!found) { toast('No address on this page. Highlight one first.'); return; }
    input.value = found; scan(found);
  }

  /* ───────────────────────── views ────────────────────────── */
  const stat = (label, value, sub, tone = '') => h('div', { class: 'stat' }, h('label', null, label), h('strong', { class: tone }, value), h('small', null, sub || ' '));
  const empty = (title, text) => h('div', { class: 'empty' }, h('b', null, title), text);
  const heat = (p) => (p === null || p === undefined ? '' : p >= 30 ? 'red' : p >= 10 ? 'amber' : 'green');

  function supplySummary() {
    const good = classify(S.results).filter((r) => !r.skipped);
    const m = (k) => median(good.map((r) => r[k]));
    return {
      n: good.length, dev: m('devPct'), linked: m('linkedPct'), likely: m('likelyPct'), block: m('blockPct'),
      held: m('heldPct'), wallets: m('linkedCount'), likelyWallets: m('likelyCount'),
    };
  }

  // Transparent heuristic: every point is listed so the user can disagree with it.
  function devScore(s) {
    const c = S.coins;
    if (!c.length) return null;
    const known = c.filter((x) => x.ath);
    const day = c.filter((x) => x.created && Date.now() - x.created < 864e5).length;
    const f = []; let sc = 0;
    const add = (pts, txt) => { if (Math.abs(pts) < 0.5) return; sc += pts; f.push([txt, Math.round(pts)]); };
    if (known.length >= 2) { const dead = known.filter((x) => x.ath < 2e4).length / known.length; add(dead * 30, `${pc(dead * 100)} of launches never passed $20K`); }
    if (!S.degraded && c.length >= 3) {
      const g = c.filter((x) => x.graduated).length / c.length;
      add((1 - Math.min(1, g * 5)) * 15, `Only ${pc(g * 100)} graduated`);
      add(g >= 0.2 ? -8 : 0, `${pc(g * 100)} graduated`);
    }
    if (day >= 3) add(Math.min(15, day * 2.5), `${day} launches in the last 24h`);
    if (s.n) {
      const l = s.linked ?? 0, k = s.likely ?? 0, hd = s.held ?? 0;
      add(l >= 30 ? 25 : l >= 10 ? 15 : l >= 3 ? 6 : 0, `Dev + funded wallets took ${pc(l)} at launch`);
      add(k >= 50 ? 10 : k >= 25 ? 5 : 0, `Likely cluster took ${pc(k)}`);
      add(hd >= 10 ? 5 : 0, `Still holding ${pc(hd)} through funded wallets`);
    }
    if (known.some((x) => x.ath >= 1e6)) add(-10, 'Has at least one $1M+ coin');
    sc = Math.max(0, Math.min(100, Math.round(sc)));
    const [label, tone] = sc < 25 ? ['Low risk', 'green'] : sc < 50 ? ['Moderate', 'amber'] : sc < 75 ? ['High risk', 'red'] : ['Very high risk', 'red'];
    return { score: sc, label, tone, factors: f, thin: c.length < 3 || !s.n };
  }

  const NS = 'http://www.w3.org/2000/svg';
  function spark(coins) {
    const list = coins.slice(0, 40).reverse();
    const W = 400, H = 48, bw = W / list.length;
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.setAttribute('preserveAspectRatio', 'none'); svg.setAttribute('class', 'spark');
    const top = Math.log10(Math.max(1e5, ...list.map((c) => c.ath || 0)));
    list.forEach((c, i) => {
      const v = c.ath ? Math.max(0.05, (Math.log10(Math.max(c.ath, 1e3)) - 3) / (top - 3)) : 0.05;
      const hh = Math.max(2, v * H);
      const r = document.createElementNS(NS, 'rect');
      r.setAttribute('x', i * bw + 1); r.setAttribute('width', Math.max(1, bw - 2));
      r.setAttribute('y', H - hh); r.setAttribute('height', hh); r.setAttribute('rx', 1.5);
      r.style.fill = c.graduated ? 'var(--green)' : c.ath >= 1e5 ? 'var(--blue2)' : '#ffffff30';
      const t = document.createElementNS(NS, 'title'); t.textContent = `$${c.symbol} · ATH ${usd(c.ath)}`;
      r.append(t); svg.append(r);
    });
    return svg;
  }

  function report() {
    const s = supplySummary(), r = devScore(s);
    const aths = S.coins.map((x) => x.ath).filter(Boolean);
    const lines = [
      `Dev ${S.dev}`, `Launches: ${S.total}   Best ATH: ${usd(Math.max(0, ...aths) || null)}   Median ATH: ${usd(median(aths))}`,
      r ? `Risk score: ${r.score}/100 (${r.label})` : '',
      ...(r?.factors || []).map(([t, p]) => `  ${p > 0 ? '+' : ''}${p}  ${t}`),
      s.n ? `Median supply at launch: dev ${pc(s.dev)}, dev+funded ${pc(s.linked)}, likely cluster ${pc(s.likely)}, all buyers ${pc(s.block)}` : '',
      `https://solscan.io/account/${S.dev}`,
    ];
    copy(lines.filter(Boolean).join('\n'), 'Report copied');
  }

  function overview() {
    if (!S.dev) return [empty('Scan a developer', 'Paste a wallet or any pump.fun mint. The ⌖ button reads the address from the page you are on.')];
    const c = S.coins, aths = c.map((x) => x.ath).filter(Boolean);
    const best = c.reduce((b, x) => ((x.ath || 0) > (b?.ath || 0) ? x : b), null);
    const grads = c.filter((x) => x.graduated).length;
    const day = c.filter((x) => x.created && Date.now() - x.created < 864e5).length;
    const over = (v) => aths.filter((a) => a >= v).length;
    const s = supplySummary();
    const risk = devScore(s);
    return [
      h('div', { class: 'card devhead' },
        h('div', null, h('div', { class: 'sub' }, S.from ? `Developer of $${S.from.symbol}` : 'Developer wallet'), addr(S.dev),
          S.devSol !== null ? h('span', { class: 'sub' }, `  ◎ ${S.devSol.toFixed(2)}`) : null),
        h('div', { class: 'links' }, link('pump.fun', `https://pump.fun/profile/${S.dev}`), link('Solscan', `https://solscan.io/account/${S.dev}`))),
      S.degraded ? h('div', { class: 'note' }, `pump.fun blocked the request (usually a Cloudflare check). Running in on-chain mode: only the last ${cfg.chainScan} transactions are scanned and graduation data is unavailable. Open pump.fun in this browser to clear the check, or set a token in Settings, then scan again.`) : null,
      risk ? h('div', { class: 'card risk' },
        h('div', { class: `ring ${risk.tone}` }, String(risk.score)),
        h('div', { class: 'riskbody' },
          h('b', { class: risk.tone }, risk.label),
          h('div', { class: 'sub', style: 'white-space:normal' }, `Heuristic from on-chain clues, not a verdict.${risk.thin ? ' Low confidence: little data so far.' : ''}`),
          ...risk.factors.map(([t, p]) => h('div', { class: 'kv' }, h('span', { class: 'mute' }, t), h('span', { class: p > 0 ? 'amber' : 'green' }, `${p > 0 ? '+' : ''}${p}`))))) : null,
      day >= 3 ? h('div', { class: 'note' }, `Serial launcher: ${day} coins in the last 24 hours.`) : null,
      S.total > c.length ? h('div', { class: 'note' }, `Showing ${c.length} of ${S.total} launches. Raise the token limit in Settings.`) : null,
      h('div', { class: 'grid' },
        stat('Launches', String(S.total), `${day} in 24h`),
        stat('Graduated', S.degraded || !c.length ? '–' : pc(grads / c.length * 100), S.degraded ? 'unavailable' : `${grads} of ${c.length}`, grads ? 'green' : ''),
        stat('Best ATH', usd(best?.ath ?? null), best?.ath ? `$${best.symbol}` : '', 'blue'),
        stat('Median ATH', usd(median(aths)), `${aths.length} with data`),
        stat('Reached $100K', String(over(1e5)), aths.length ? pc(over(1e5) / aths.length * 100) : ''),
        stat('Reached $1M', String(over(1e6)), aths.length ? pc(over(1e6) / aths.length * 100) : '')),
      c.length >= 2 ? h('div', { class: 'card' }, h('div', { class: 'kv' }, h('b', null, 'ATH per launch'), h('span', { class: 'sub' }, 'oldest → newest · green graduated')), spark(c)) : null,
      h('div', { class: 'head' }, 'Typical supply at launch', h('span', { class: 'sub' }, s.n ? `median of ${s.n}` : 'analysing…')),
      h('div', { class: 'grid' },
        stat('Dev wallet', pc(s.dev), 'creator only', heat(s.dev)),
        stat('Dev + funded', pc(s.linked), s.n ? `${+s.wallets.toFixed(1)} wallets` : '', heat(s.linked)),
        stat('Likely cluster', pc(s.likely), s.n ? `${+s.likelyWallets.toFixed(1)} wallets` : '', heat(s.likely)),
        stat('All launch buyers', pc(s.block), 'includes snipers'),
        stat('Funded, held now', pc(s.held), 'still in wallets', heat(s.held))),
      h('button', { class: 'ghost', onclick: report }, 'Copy report'),
    ];
  }

  function coinRow(c) {
    const pic = h('div', { class: 'pic' }, c.symbol.slice(0, 1).toUpperCase());
    if (c.image) {
      const img = h('img', { src: c.image, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
      img.addEventListener('error', () => img.remove());
      pic.replaceChildren(img);
    }
    const open = S.open === c.mint;
    return h('div', null,
      h('button', { class: 'row', 'aria-expanded': String(open), onclick: () => { S.open = open ? null : c.mint; render(false); } },
        pic,
        h('div', { style: 'min-width:0' }, h('div', { class: 'name' }, c.name), h('div', { class: 'sub' }, `$${c.symbol} · ${ago(c.created)} ago${c.graduated ? ' · graduated' : ''}`)),
        h('div', { class: 'r' }, h('div', { class: 'blue', title: c.athEstimated ? 'Estimated from hourly candles' : '' }, `${c.athEstimated ? '~' : ''}${usd(c.ath)}`), h('div', { class: 'sub' }, 'ATH')),
        h('div', { class: 'r' }, h('div', null, usd(c.mcap)), h('div', { class: `sub ${c.ath && c.mcap !== null && c.mcap / c.ath < 0.2 ? 'red' : ''}` }, c.ath && c.mcap !== null ? `${Math.min(0, (c.mcap / c.ath - 1) * 100).toFixed(0)}%` : 'now'))),
      open ? h('div', { class: 'detail' }, addr(c.mint), link('pump.fun', `https://pump.fun/coin/${c.mint}`), link('Solscan', `https://solscan.io/token/${c.mint}`),
        h('button', { class: 'ghost', onclick: () => analyseOne(c) }, 'Analyse supply')) : null);
  }

  function tokens() {
    if (!S.coins.length) return [empty('No launches yet', 'Run a scan to list every coin this developer created.')];
    const list = h('div');
    const fill = () => {
      const q = S.query.toLowerCase();
      const rows = S.coins.filter((c) => !q || `${c.name} ${c.symbol} ${c.mint}`.toLowerCase().includes(q));
      const by = { new: (c) => c.created || 0, ath: (c) => c.ath || 0, now: (c) => c.mcap || 0 }[S.sort];
      rows.sort((a, b) => by(b) - by(a));
      list.replaceChildren(...(rows.length ? rows.map(coinRow) : [empty('No match', 'Try another name or ticker.')]));
    };
    const filter = h('input', { placeholder: 'Filter launches', value: S.query, oninput: (e) => { S.query = e.target.value; fill(); } });
    const sort = h('select', { 'aria-label': 'Sort', onchange: (e) => { S.sort = e.target.value; fill(); } },
      [['new', 'Newest'], ['ath', 'Highest ATH'], ['now', 'Market cap']].map(([v, l]) => h('option', { value: v, selected: S.sort === v ? '' : false }, l)));
    fill();
    return [h('div', { class: 'tools' }, filter, sort, h('button', { class: 'ghost', onclick: exportCsv }, 'CSV')), list];
  }

  const openCards = new Set();
  const TAGS = { dev: 'DEV', funded: 'FUNDED', cluster: 'CLUSTER', repeat: 'REPEAT', block: 'BLOCK' };

  function supply() {
    if (!S.results.length) return [empty('No supply data yet', 'Launch analysis runs after a scan. You can also pick any coin under Launches.')];
    const next = S.coins.filter((c) => !S.results.some((r) => r.coin.mint === c.mint)).slice(0, cfg.depth);
    return [
      h('div', { class: 'note' }, 'FUNDED: SOL trail to the dev. CLUSTER: buyers sharing a funder. REPEAT: bought early in several of these launches. BLOCK: bought at launch, no link found. These are on-chain clues, not proof of ownership.'),
      ...classify(S.results).map((r) => {
        const title = h('div', { class: 'devhead' }, h('div', null, h('b', null, `$${r.coin.symbol} `), h('span', { class: 'sub' }, `${ago(r.coin.created)} ago`)),
          h('span', { class: 'blue' }, `ATH ${r.coin.athEstimated ? '~' : ''}${usd(r.coin.ath)}`));
        if (r.skipped) return h('div', { class: 'card' }, title, h('div', { class: 'sub', style: 'white-space:normal;margin:6px 0' }, r.skipped),
          h('button', { class: 'ghost', onclick: () => analyseOne(r.coin) }, 'Retry'));
        const seg = (w, color) => h('i', { style: `width:${Math.max(0, Math.min(100, w))}%;background:${color}` });
        const kv = (k, v, tone) => h('div', { class: 'kv' }, h('span', { class: 'mute' }, k), h('span', { class: tone || '' }, v));
        const det = h('details', openCards.has(r.coin.mint) ? { open: '' } : null,
          h('summary', null, `${r.wallets.length} wallets`),
          h('div', { class: 'wallet th' }, h('span', null, 'Wallet'), h('span', null, 'Link'), h('span', null, 'Funder'), h('span', { class: 'r' }, 'Launch'), h('span', { class: 'r' }, 'Now')),
          r.wallets.map((w) => h('div', { class: 'wallet' }, addr(w.address), h('span', { class: `tag ${w.tag}` }, TAGS[w.tag]),
            w.funder ? h('span', null, addr(w.funder), w.hub ? h('span', { class: 'sub' }, ' hub') : null) : h('span', { class: 'mute' }, 'unknown'),
            h('span', { class: 'r' }, pc(w.amount / r.coin.supply * 100)), h('span', { class: 'r' }, pc(w.now / r.coin.supply * 100)))));
        det.addEventListener('toggle', () => (det.open ? openCards.add(r.coin.mint) : openCards.delete(r.coin.mint)));
        return h('div', { class: 'card' }, title,
          h('div', { class: 'meter', title: 'Blue: dev. Red: funded. Amber: cluster or repeat. Grey: other launch buyers.' },
            seg(r.devPct, 'var(--blue)'), seg(r.linkedPct - r.devPct, 'var(--red)'), seg(r.likelyPct - r.linkedPct, 'var(--amber)'), seg(r.blockPct - r.likelyPct, '#ffffff33')),
          kv('Dev wallet at launch', pc(r.devPct)),
          kv(`Dev + funded (${r.linkedCount} wallets)`, pc(r.linkedPct), heat(r.linkedPct)),
          kv(`Likely cluster (${r.likelyCount} wallets)`, pc(r.likelyPct), heat(r.likelyPct)),
          kv('All launch buyers', pc(r.blockPct)),
          kv('Still held: funded / likely', `${pc(r.heldPct)} / ${pc(r.likelyHeldPct)}`),
          r.truncated || r.failed ? h('div', { class: 'sub amber', style: 'white-space:normal' }, `Partial: ${r.truncated ? 'busy launch, only the first 40 transactions and 16 largest buyers checked. ' : ''}${r.failed ? `${r.failed} transactions unavailable.` : ''}`) : null,
          det);
      }),
      next.length ? h('button', { class: 'ghost', onclick: () => run((j, p) => analyseMany(next, j, p)) }, `Analyse ${next.length} more`) : null,
    ];
  }

  function settings() {
    const save = () => store.set('cfg', cfg);
    const field = (label, hint, key, attrs, wide) => h('div', { class: `field${wide ? ' wide' : ''}` },
      h('div', null, label, h('small', null, hint)),
      h('input', { ...attrs, value: cfg[key], 'aria-label': label, onchange: (e) => {
        if (attrs.type === 'number') cfg[key] = Math.max(attrs.min, Math.min(attrs.max, Math.round(+e.target.value || 0)));
        else if (key === 'rpc') {
          if (!/^https:\/\//.test(e.target.value.trim())) { e.target.value = cfg.rpc; toast('RPC URL must start with https://'); return; }
          cfg.rpc = e.target.value.trim(); hubCache.clear(); fundCache.clear(); txCache.clear();
        } else cfg[key] = e.target.value.trim() || DEFAULTS[key];
        e.target.value = cfg[key]; save(); toast('Saved');
      } }));
    return [
      field('RPC URL', 'The public default is slow and often refuses requests. A free Helius key works well.', 'rpc', { type: 'password', autocomplete: 'off' }, true),
      field('pump.fun token (optional)', 'Only if pump.fun keeps returning 401/403. Value of your auth_token cookie.', 'pumpToken', { type: 'password', autocomplete: 'off' }, true),
      field('RPC requests per second', 'Lower this if you see HTTP 429', 'rps', { type: 'number', min: 1, max: 50 }),
      field('Launches to analyse', 'Newest first', 'depth', { type: 'number', min: 1, max: 30 }),
      field('Extra launch slots', '0 = creation block only', 'slots', { type: 'number', min: 0, max: 10 }),
      field('History pages', '1,000 transactions each', 'maxPages', { type: 'number', min: 1, max: 200 }),
      field('Token limit', 'Launches loaded per dev', 'maxTokens', { type: 'number', min: 50, max: 5000 }),
      field('On-chain scan depth', 'Transactions read in fallback mode', 'chainScan', { type: 'number', min: 50, max: 3000 }),
      field('Fallback market lookups', 'Coins priced via GeckoTerminal in fallback mode', 'enrich', { type: 'number', min: 1, max: 60 }),
      field('Toggle key', 'KeyboardEvent code. Alt+X always works.', 'hotkey', { type: 'text' }),
      h('div', { class: 'head' }, 'Connection check', h('button', { class: 'ghost', onclick: diagnose }, 'Run test')),
      ...S.diag.map((l) => h('div', { class: 'diag' }, l)),
    ];
  }

  function diagnose() {
    return run(async (job, progress) => {
      const out = [];
      const probe = '/coins?offset=0&limit=1&sort=created_timestamp&order=DESC&includeNsfw=false';
      for (const host of PUMP_HOSTS) {
        for (const kind of kindsAvailable()) {
          progress(`Testing ${host.replace('https://', '')} via ${kind}`);
          await pumpSlot();
          const name = `${host.replace('https://frontend-', '')} / ${kind}`;
          try {
            const r = await TRANSPORTS[kind](host + probe, pumpHeaders(kind));
            out.push(`${r.status >= 200 && r.status < 300 ? 'OK  ' : 'FAIL'} ${name}: HTTP ${r.status}${looksLikeCf(r) ? ' Cloudflare check' : ''}`);
          } catch (e) { out.push(`FAIL ${name}: ${e.message}`); }
          job.check();
        }
      }
      const test = async (label, fn) => {
        progress(`Testing ${label}`);
        try { await fn(); out.push(`OK   ${label}`); } catch (e) { if (job.dead) throw e; out.push(`FAIL ${label}: ${e.message}`); }
      };
      await test('Solana RPC', () => rpc('getSignaturesForAddress', [PUMP_PROGRAM, { limit: 1 }], job));
      await test('GeckoTerminal', () => geckoGet('/networks/solana/tokens/So11111111111111111111111111111111111111112', job));
      S.diag = out;
      const pumpOk = out.some((l) => l.startsWith('OK') && /\/ (gm|page)/.test(l));
      say(pumpOk ? 'pump.fun reachable' : 'pump.fun blocked. On-chain mode will be used automatically.', pumpOk ? '' : 'bad');
      if (S.tab === 'settings') { body.replaceChildren(...settings()); }
    });
  }

  function exportCsv() {
    const cell = (v) => {
      let s = String(v ?? '');
      if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;               // stop spreadsheet formula injection
      return `"${s.replace(/"/g, '""')}"`;
    };
    const res = new Map(classify(S.results).filter((r) => !r.skipped).map((r) => [r.coin.mint, r]));
    const rows = [['name', 'symbol', 'mint', 'created', 'ath_usd', 'ath_estimated', 'mcap_usd', 'graduated', 'dev_pct', 'dev_funded_pct', 'likely_pct', 'all_launch_pct']];
    S.coins.forEach((c) => {
      const r = res.get(c.mint);
      rows.push([c.name, c.symbol, c.mint, c.created ? new Date(c.created).toISOString() : '', c.ath, c.athEstimated, c.mcap, c.graduated, r?.devPct, r?.linkedPct, r?.likelyPct, r?.blockPct]);
    });
    const url = URL.createObjectURL(new Blob([rows.map((r) => r.map(cell).join(',')).join('\n')], { type: 'text/csv' }));
    h('a', { href: url, download: `devscan-${S.dev.slice(0, 6)}.csv` }).click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  const VIEWS = { overview, tokens, supply, settings };
  function render(animate = true) {
    // Background updates must not wipe a form the user is typing in.
    if (!animate && (S.tab === 'settings' || (S.tab === 'tokens' && shadow.activeElement?.tagName === 'INPUT' && shadow.activeElement !== input))) return;
    const top = body.scrollTop;
    body.classList.remove('enter');
    body.replaceChildren(...VIEWS[S.tab]().filter(Boolean));
    if (animate) { void body.offsetWidth; body.classList.add('enter'); body.scrollTop = 0; }
    else body.scrollTop = top;
  }
  function setTab(id) {
    S.tab = id;
    const i = TABS.findIndex((t) => t[0] === id);
    glide.style.transform = `translateX(${i * 100}%)`;
    tabBtns.forEach((b, n) => b.setAttribute('aria-selected', String(n === i)));
    render();
  }

  /* ───────────────────────── fonts ────────────────────────── */
  async function addFont(name, url, descriptors) {
    const r = await raw({ method: 'GET', url, responseType: 'arraybuffer' });
    if (r.status !== 200 || !r.response) throw new Error('font unavailable');
    const face = new FontFace(name, r.response, descriptors);
    await face.load();
    document.fonts.add(face);
  }
  // Reads the font files uxento.io itself serves; falls back to Geist if that fails.
  async function loadFonts() {
    try {
      const base = 'https://www.uxento.io/';
      const page = (await raw({ method: 'GET', url: base })).responseText;
      const sheets = [...page.matchAll(/href="([^"]+\.css[^"]*)"/g)].map((m) => new URL(m[1], base).href).slice(0, 6);
      const faces = [];
      for (const url of sheets) {
        const css = (await raw({ method: 'GET', url })).responseText;
        for (const [, block] of css.matchAll(/@font-face\s*{([^}]*)}/g)) {
          const family = /font-family:\s*['"]?([^;'"]+)/.exec(block)?.[1];
          const src = /url\(['"]?([^'")]+\.woff2)/.exec(block)?.[1];
          const range = /unicode-range:\s*([^;}]+)/.exec(block)?.[1];
          if (!family || !src || /fallback|icon/i.test(family) || (range && !/u\+0000|u\+0?0-|u\+\?\?/i.test(range))) continue;
          faces.push({ family, url: new URL(src, url).href, weight: /font-weight:\s*([^;}]+)/.exec(block)?.[1]?.trim() || '400' });
        }
      }
      const main = faces.find((f) => !/mono/i.test(f.family));
      if (!main) throw new Error('no font found');
      for (const f of faces.filter((x) => x.family === main.family).slice(0, 6)) await addFont('uxv-ui', f.url, { weight: f.weight });
      const mono = faces.find((f) => /mono/i.test(f.family));
      if (mono) await addFont('uxv-mono', mono.url, { weight: mono.weight });
    } catch {
      try { await addFont('uxv-ui', 'https://cdn.jsdelivr.net/npm/@fontsource-variable/geist@5/files/geist-latin-wght-normal.woff2', { weight: '100 900' }); }
      catch { /* system font stack */ }
    }
  }

  /* ───────────────────────── boot ─────────────────────────── */
  clamp(); pos.x = geo.x; pos.y = geo.y; paint(); setTab('overview'); renderRecent();
  requestAnimationFrame(() => toggle(geo.open));
  loadFonts();
})();
