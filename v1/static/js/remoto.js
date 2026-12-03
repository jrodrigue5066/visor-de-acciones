const PROXIES = [
  (target) => `https://proxy.cors.dev/?url=${encodeURIComponent(target)}`,
  (target) => `https://api.cors.lol/?url=${encodeURIComponent(target)}`,
];
const translationCache = new Map();
const RANGES = {
  "1d": ["1d", "5m"],
  "5d": ["5d", "15m"],
  "1mo": ["1mo", "1d"],
  "3mo": ["3mo", "1d"],
  "6mo": ["6mo", "1d"],
  "1y": ["1y", "1d"],
  "5y": ["5y", "1wk"],
  max: ["max", "1wk"],
};
const INTRADAY = new Set(["1d", "5d"]);
const EXCHANGES = {
  NasdaqCM: "Nasdaq",
  NasdaqGS: "Nasdaq",
  NasdaqGM: "Nasdaq",
  NCM: "Nasdaq",
  NGM: "Nasdaq",
  NMS: "Nasdaq",
  NASDAQ: "Nasdaq",
  NYSE: "Bolsa de Nueva York",
  NYQ: "Bolsa de Nueva York",
  PCX: "NYSE Arca",
  ASE: "NYSE American",
  BATS: "Cboe BZX",
};

export function alojado() {
  return location.hostname !== "localhost" && location.hostname !== "127.0.0.1";
}

function exchangeLabel(name) {
  return EXCHANGES[name] || name || "";
}

function dayKey(timestamp, timeZone) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: timeZone || "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(timestamp * 1000));
}

function marketSession(timeZone) {
  const zone = timeZone || "America/New_York";
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    })
      .formatToParts(new Date())
      .map((part) => [part.type, part.value]),
  );
  const sessionDate = `${parts.year}-${parts.month}-${parts.day}`;
  if (parts.weekday === "Sat" || parts.weekday === "Sun") {
    return ["cerrado", "Mercado cerrado", sessionDate];
  }
  const minute = Number(parts.hour) * 60 + Number(parts.minute);
  if (minute >= 4 * 60 && minute < 9 * 60 + 30) return ["preapertura", "Preapertura", sessionDate];
  if (minute >= 9 * 60 + 30 && minute < 16 * 60) return ["abierto", "En sesión", sessionDate];
  if (minute >= 16 * 60 && minute < 20 * 60) return ["after", "Después del cierre", sessionDate];
  return ["cerrado", "Mercado cerrado", sessionDate];
}

function attemptSignal(parent, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  if (parent) {
    if (parent.aborted) controller.abort();
    else parent.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    finish() {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onAbort);
    },
  };
}

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      return;
    }
    const timer = setTimeout(finish, ms);
    const onAbort = () => {
      clearTimeout(timer);
      finish(false);
    };
    function finish(ok = true) {
      signal?.removeEventListener("abort", onAbort);
      if (ok) resolve();
      else reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function proxied(url, signal, asText = false) {
  const attempts = [PROXIES[0], PROXIES[0], PROXIES[1], PROXIES[0]];
  let limited = 0;
  for (let index = 0; index < attempts.length; index += 1) {
    if (index > 0) await wait(700 * index, signal);
    const attempt = attemptSignal(signal, 12000);
    try {
      const response = await fetch(attempts[index](url), { signal: attempt.signal });
      if (response.status === 429 || response.status >= 500) {
        limited += 1;
        continue;
      }
      if (!response.ok) continue;
      return asText ? await response.text() : await response.json();
    } catch (error) {
      if (signal?.aborted) throw error;
    } finally {
      attempt.finish();
    }
  }
  if (limited) {
    throw new Error("No se pudieron leer los datos: el servicio está saturado. Recarga la página en unos segundos.");
  }
  throw new Error("No se pudieron leer los datos. Si usas un bloqueador, permite proxy.cors.dev y recarga.");
}

function chartUrl(symbol, params) {
  return `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?${params}`;
}

function readChart(payload) {
  const chart = payload.chart || {};
  if (chart.error) throw new Error(chart.error.description || "Símbolo sin datos.");
  const result = (chart.result || [])[0];
  if (!result) throw new Error("Símbolo sin datos.");
  return result;
}

function barsFrom(result, intraday) {
  const meta = result.meta || {};
  const quote = ((result.indicators || {}).quote || [{}])[0];
  const timestamps = result.timestamp || [];
  const opens = quote.open || [];
  const highs = quote.high || [];
  const lows = quote.low || [];
  const closes = quote.close || [];
  const volumes = quote.volume || [];
  const timezone = meta.exchangeTimezoneName || "America/New_York";
  const bars = [];
  const seen = new Set();
  timestamps.forEach((timestamp, index) => {
    const close = closes[index];
    if (close == null) return;
    const time = intraday ? timestamp : dayKey(timestamp, timezone);
    if (seen.has(time)) return;
    seen.add(time);
    bars.push({
      time,
      open: opens[index] ?? close,
      high: highs[index] ?? close,
      low: lows[index] ?? close,
      close,
      volume: volumes[index] ?? 0,
    });
  });
  return { meta, bars, timezone };
}

async function quote(symbol, rangeKey, signal) {
  const pair = RANGES[rangeKey];
  if (!pair) throw new Error("Rango no admitido.");
  const [yahooRange, interval] = pair;
  const intraday = INTRADAY.has(rangeKey);
  const params = new URLSearchParams({
    range: yahooRange,
    interval,
    includePrePost: "false",
    events: "div|split",
  });
  const result = readChart(await proxied(chartUrl(symbol, params), signal));
  const { meta, bars, timezone } = barsFrom(result, intraday);
  const price = meta.regularMarketPrice;
  let changePercent = meta.regularMarketChangePercent;
  let previous = meta.previousClose;
  if (previous == null && price && changePercent != null) previous = price / (1 + changePercent / 100);
  let change = null;
  if (price != null && previous) {
    change = price - previous;
    if (changePercent == null) changePercent = (change / previous) * 100;
  }
  return {
    symbol: meta.symbol || symbol,
    name: meta.longName || meta.shortName || symbol,
    currency: meta.currency || "USD",
    exchange: exchangeLabel(meta.fullExchangeName || meta.exchangeName),
    timezone,
    price,
    previousClose: previous,
    change,
    changePercent,
    dayHigh: meta.regularMarketDayHigh,
    dayLow: meta.regularMarketDayLow,
    volume: meta.regularMarketVolume,
    fiftyTwoWeekHigh: meta.fiftyTwoWeekHigh,
    fiftyTwoWeekLow: meta.fiftyTwoWeekLow,
    marketTime: meta.regularMarketTime,
    priceHint: meta.priceHint || 2,
    range: rangeKey,
    interval,
    intraday,
    bars,
    fetchedAt: Math.floor(Date.now() / 1000),
  };
}

async function price(symbol, signal) {
  const params = new URLSearchParams({ range: "1d", interval: "1m", includePrePost: "true" });
  const result = readChart(await proxied(chartUrl(symbol, params), signal));
  const { meta, bars, timezone } = barsFrom(result, true);
  const [session, sessionLabel, sessionDate] = marketSession(timezone);
  const bar = bars.at(-1) || null;
  let value = meta.regularMarketPrice;
  let marketTime = meta.regularMarketTime;
  if (session === "preapertura" && meta.preMarketPrice != null) {
    value = meta.preMarketPrice;
    marketTime = meta.preMarketTime || marketTime;
  } else if (session === "after" && meta.postMarketPrice != null) {
    value = meta.postMarketPrice;
    marketTime = meta.postMarketTime || marketTime;
  } else if (session === "abierto" && bar) {
    value = bar.close;
    marketTime = bar.time;
  }
  const previous = meta.previousClose || meta.chartPreviousClose;
  let change = null;
  let changePercent = meta.regularMarketChangePercent;
  if (value != null && previous) {
    change = value - previous;
    if (session !== "cerrado" || changePercent == null) changePercent = (change / previous) * 100;
  }
  let dayHigh = meta.regularMarketDayHigh;
  let dayLow = meta.regularMarketDayLow;
  if (value != null && session === "abierto") {
    dayHigh = dayHigh == null ? value : Math.max(dayHigh, value);
    dayLow = dayLow == null ? value : Math.min(dayLow, value);
  }
  return {
    symbol: meta.symbol || symbol,
    price: value,
    previousClose: previous,
    change,
    changePercent,
    dayHigh,
    dayLow,
    volume: meta.regularMarketVolume,
    marketTime,
    session,
    sessionLabel,
    sessionDate,
    currency: meta.currency || "USD",
    priceHint: meta.priceHint || 2,
    bar: session === "cerrado" ? null : bar,
    fetchedAt: Math.floor(Date.now() / 1000),
  };
}

async function search(text, signal) {
  const url = `https://query1.finance.yahoo.com/v1/finance/search?${new URLSearchParams({ q: text, quotesCount: "10", newsCount: "0" })}`;
  const payload = await proxied(url, signal);
  const results = [];
  for (const item of payload.quotes || []) {
    if (item.quoteType !== "EQUITY") continue;
    if (!/^[A-Z0-9.^=-]{1,16}$/.test(item.symbol || "")) continue;
    results.push({
      symbol: item.symbol,
      name: item.shortname || item.longname || item.symbol,
      exchange: exchangeLabel(item.exchDisp || item.exchange),
    });
    if (results.length === 8) break;
  }
  return { query: text, results };
}

function clean(value, limit = 280) {
  const text = (value || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return text.length > limit ? `${text.slice(0, limit - 1).trim()}…` : text;
}

async function translate(texts, signal) {
  const output = texts.map((text) => translationCache.get(text) ?? text);
  let changed = output.some((text, index) => text !== texts[index]);
  const pending = texts
    .map((text, index) => [index, text])
    .filter(([, text]) => text.trim() && !translationCache.has(text));
  for (let start = 0; start < pending.length; start += 6) {
    const chunk = pending.slice(start, start + 6);
    const url = `https://translate.googleapis.com/translate_a/single?${new URLSearchParams({
      client: "gtx",
      sl: "auto",
      tl: "es",
      dt: "t",
      q: chunk.map(([, text]) => text).join("\n"),
    })}`;
    try {
      const attempt = attemptSignal(signal, 8000);
      let response;
      try {
        response = await fetch(url, { signal: attempt.signal });
      } finally {
        attempt.finish();
      }
      if (!response.ok) continue;
      const data = await response.json();
      const merged = (data[0] || []).map((part) => part?.[0] || "").join("");
      const lines = merged.split("\n").map((line) => line.trim());
      if (lines.length !== chunk.length) continue;
      chunk.forEach(([index, original], position) => {
        const line = lines[position] || original;
        translationCache.set(original, line);
        output[index] = line;
        changed = changed || line !== original;
      });
    } catch (error) {
      if (signal?.aborted) throw error;
    }
  }
  return [output, changed];
}

async function news(symbol, signal) {
  const url = `https://feeds.finance.yahoo.com/rss/2.0/headline?${new URLSearchParams({ s: symbol, region: "US", lang: "en-US" })}`;
  const xml = await proxied(url, signal, true);
  const document = new DOMParser().parseFromString(xml, "text/xml");
  const articles = [];
  for (const item of document.querySelectorAll("item")) {
    const link = item.querySelector("link")?.textContent?.trim() || "";
    const title = clean(item.querySelector("title")?.textContent, 180);
    if (!title || !link.startsWith("http")) continue;
    const published = item.querySelector("pubDate")?.textContent;
    const epoch = published ? Math.floor(new Date(published).getTime() / 1000) : null;
    articles.push({
      title,
      summary: clean(item.querySelector("description")?.textContent),
      url: link,
      publishedAt: Number.isFinite(epoch) ? epoch : null,
    });
    if (articles.length === 12) break;
  }
  const flat = articles.flatMap((article) => [article.title, article.summary]);
  const [translated, changed] = await translate(flat, signal);
  articles.forEach((article, index) => {
    article.title = translated[index * 2] || article.title;
    article.summary = translated[index * 2 + 1] || "";
  });
  return { symbol, translated: changed, articles };
}

export async function obtenerRemoto(url, signal) {
  const parsed = new URL(url, location.origin);
  const symbol = (parsed.searchParams.get("symbol") || "ZURA").toUpperCase();
  if (!/^[A-Z0-9.^=-]{1,16}$/.test(symbol)) throw new Error("Símbolo no válido.");
  if (parsed.pathname.endsWith("/quote")) return quote(symbol, parsed.searchParams.get("range") || "6mo", signal);
  if (parsed.pathname.endsWith("/price")) return price(symbol, signal);
  if (parsed.pathname.endsWith("/search")) {
    const text = (parsed.searchParams.get("q") || "").trim();
    if (!text || text.length > 40) throw new Error("Escribe entre 1 y 40 caracteres.");
    return search(text, signal);
  }
  if (parsed.pathname.endsWith("/news")) return news(symbol, signal);
  throw new Error("Ruta no encontrada.");
}
