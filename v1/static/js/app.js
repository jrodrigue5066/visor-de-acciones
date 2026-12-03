import { alojado, obtenerRemoto } from "./remoto.js?v=4";

const STORAGE_KEY = "visor-acciones-favoritos-v1";
const CHART_KEY = "visor-acciones-grafica-v1";
const PRICE_MS = 15_000;
const NEWS_MS = 60_000;
const DEFAULT_SYMBOL = "ZURA";
const DEFAULT_RANGE = "6mo";

const $ = (id) => document.getElementById(id);

const nodes = {
  form: $("form-buscar"),
  query: $("buscar"),
  results: $("resultados"),
  sync: $("sincronizacion"),
  notice: $("aviso"),
  symbol: $("titulo-simbolo"),
  name: $("nombre-empresa"),
  price: $("precio"),
  change: $("variacion"),
  chart: $("grafica"),
  emptyChart: $("grafica-vacia"),
  table: $("cuerpo-tabla"),
  caption: $("caption-tabla"),
  stats: $("estadisticas"),
  news: $("noticias"),
  favorites: $("lista-favoritos"),
  save: $("guardar-favorito"),
};

const state = {
  symbol: DEFAULT_SYMBOL,
  name: "Zura Bio Limited",
  range: DEFAULT_RANGE,
  favorites: readFavorites(),
  chart: null,
  candle: null,
  line: null,
  volume: null,
  chartStyle: readChartStyle(),
  lastQuote: null,
  lastPrice: null,
  newsUrls: [],
  priceTimer: 0,
  newsTimer: 0,
  searchTimer: 0,
  quoteAbort: null,
  priceAbort: null,
  newsAbort: null,
  searchAbort: null,
};

function readChartStyle() {
  try {
    return localStorage.getItem(CHART_KEY) === "linea" ? "linea" : "velas";
  } catch {
    return "velas";
  }
}

function readFavorites() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null) {
      return [{ symbol: DEFAULT_SYMBOL, name: "Zura Bio Limited" }];
    }
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item) => item && typeof item.symbol === "string" && typeof item.name === "string",
    );
  } catch {
    return [{ symbol: DEFAULT_SYMBOL, name: "Zura Bio Limited" }];
  }
}

function writeFavorites() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state.favorites));
}

function money(value, currency, digits = 2) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return "—";
  const fraction = Math.min(Math.max(Number(digits) || 2, 2), 4);
  return new Intl.NumberFormat("es-ES", {
    style: "currency",
    currency: currency || "USD",
    minimumFractionDigits: fraction,
    maximumFractionDigits: fraction,
  }).format(value);
}

function compact(value) {
  if (value === null || value === undefined) return "—";
  return new Intl.NumberFormat("es-ES", {
    notation: "compact",
    maximumFractionDigits: 2,
  }).format(value);
}

function when(epochSeconds, withTime = false) {
  if (!epochSeconds) return "";
  return new Intl.DateTimeFormat("es-ES", {
    dateStyle: "medium",
    timeStyle: withTime ? "short" : undefined,
  }).format(new Date(epochSeconds * 1000));
}

function barLabel(time, intraday) {
  if (typeof time === "number") return when(time, true);
  const [year, month, day] = String(time).split("-").map(Number);
  return new Intl.DateTimeFormat("es-ES", {
    dateStyle: intraday ? "medium" : "medium",
  }).format(new Date(year, month - 1, day));
}

async function getJson(url, signal) {
  if (alojado()) return obtenerRemoto(url, signal);
  const response = await fetch(url, { signal, headers: { Accept: "application/json" } });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error || "No se pudieron leer los datos.");
  }
  return payload;
}

function showError(message) {
  nodes.notice.hidden = !message;
  nodes.notice.textContent = message || "";
}

function ensureChart() {
  if (state.chart || !window.LightweightCharts) {
    if (!window.LightweightCharts) {
      showError("No se cargó la librería de gráficas.");
    }
    return;
  }
  const line = "rgba(255,255,255,0.08)";
  state.chart = LightweightCharts.createChart(nodes.chart, {
    autoSize: true,
    layout: {
      background: { type: "solid", color: "#121820" },
      textColor: "#c5d0dc",
      fontFamily: "Segoe UI, sans-serif",
    },
    grid: {
      vertLines: { color: line },
      horzLines: { color: line },
    },
    rightPriceScale: { borderColor: "rgba(255,255,255,0.14)" },
    timeScale: { borderColor: "rgba(255,255,255,0.14)", timeVisible: false },
    crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
    localization: { locale: "es-ES" },
  });
  state.candle = state.chart.addCandlestickSeries({
    upColor: "#3dbe7a",
    downColor: "#e15b64",
    borderVisible: false,
    wickUpColor: "#3dbe7a",
    wickDownColor: "#e15b64",
  });
  state.line = state.chart.addLineSeries({
    color: "#8eb7dc",
    lineWidth: 2,
    priceLineVisible: false,
    lastValueVisible: false,
  });
  state.volume = state.chart.addHistogramSeries({
    priceFormat: { type: "volume" },
    priceScaleId: "volume",
    color: "rgba(125, 176, 214, 0.45)",
  });
  state.chart.priceScale("volume").applyOptions({
    scaleMargins: { top: 0.82, bottom: 0 },
  });
  state.candle.priceScale().applyOptions({
    scaleMargins: { top: 0.08, bottom: 0.22 },
  });
  state.line.priceScale().applyOptions({
    scaleMargins: { top: 0.08, bottom: 0.22 },
  });
}

function paintChartStyle() {
  for (const button of document.querySelectorAll("[data-chart]")) {
    button.setAttribute("aria-pressed", button.dataset.chart === state.chartStyle ? "true" : "false");
  }
}

function setChartStyle(style) {
  state.chartStyle = style === "linea" ? "linea" : "velas";
  try {
    localStorage.setItem(CHART_KEY, state.chartStyle);
  } catch {
    /* El tipo de gráfica se mantiene solo en esta visita. */
  }
  paintChartStyle();
  if (state.lastQuote) paintChart(state.lastQuote);
}

function paintChart(quote) {
  ensureChart();
  if (!state.chart) return;
  const asLine = state.chartStyle === "linea";
  state.candle.applyOptions({
    visible: !asLine,
    priceLineVisible: !asLine,
    upColor: "#3dbe7a",
    downColor: "#e15b64",
  });
  state.line.applyOptions({
    visible: asLine,
    priceLineVisible: asLine,
    lastValueVisible: asLine,
  });
  state.chart.applyOptions({
    timeScale: { timeVisible: Boolean(quote.intraday), secondsVisible: false },
  });
  const candles = quote.bars.map((bar) => ({
    time: bar.time,
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
  }));
  const line = quote.bars.map((bar) => ({ time: bar.time, value: bar.close }));
  const volumes = quote.bars.map((bar) => ({
    time: bar.time,
    value: bar.volume || 0,
    color: bar.close >= bar.open ? "rgba(61,190,122,0.45)" : "rgba(225,91,100,0.45)",
  }));
  state.candle.setData(candles);
  state.line.setData(line);
  state.volume.setData(volumes);
  state.chart.timeScale().fitContent();
  nodes.emptyChart.hidden = candles.length > 0;
  const kind = asLine ? "en línea" : "en velas";
  nodes.chart.setAttribute(
    "aria-label",
    candles.length
      ? `Gráfica de ${quote.symbol} ${kind}, ${candles.length} puntos, último cierre ${money(quote.price, quote.currency, quote.priceHint)}`
      : `Gráfica de ${quote.symbol} sin datos en este rango`,
  );
}

function paintQuote(quote) {
  state.name = quote.name;
  nodes.symbol.textContent = quote.symbol;
  nodes.name.textContent = [quote.name, quote.exchange].filter(Boolean).join(" · ");
  nodes.price.textContent = money(quote.price, quote.currency, quote.priceHint);
  nodes.change.textContent = variationText(quote.change, quote.changePercent, quote.currency, quote.priceHint);
  nodes.change.classList.toggle("up", quote.change > 0);
  nodes.change.classList.toggle("down", quote.change < 0);
  document.title = `${quote.symbol} ${money(quote.price, quote.currency, quote.priceHint)} — Visor de acciones`;

  const rows = [
    ["Máximo del día", money(quote.dayHigh, quote.currency, quote.priceHint)],
    ["Mínimo del día", money(quote.dayLow, quote.currency, quote.priceHint)],
    ["Cierre anterior", money(quote.previousClose, quote.currency, quote.priceHint)],
    ["Volumen", compact(quote.volume)],
    ["Máximo 52 semanas", money(quote.fiftyTwoWeekHigh, quote.currency, quote.priceHint)],
    ["Mínimo 52 semanas", money(quote.fiftyTwoWeekLow, quote.currency, quote.priceHint)],
  ];
  nodes.stats.replaceChildren(
    ...rows.map(([label, value]) => {
      const wrap = document.createElement("div");
      const term = document.createElement("dt");
      const desc = document.createElement("dd");
      term.textContent = label;
      desc.textContent = value;
      wrap.append(term, desc);
      return wrap;
    }),
  );

  const latest = [...quote.bars].reverse().slice(0, 12);
  nodes.caption.textContent = quote.intraday
    ? `Últimas ${latest.length} velas de ${quote.symbol}`
    : `Últimas ${latest.length} sesiones de ${quote.symbol}`;
  nodes.table.replaceChildren(
    ...latest.map((bar) => {
      const row = document.createElement("tr");
      for (const value of [
        barLabel(bar.time, quote.intraday),
        money(bar.open, quote.currency, quote.priceHint),
        money(bar.high, quote.currency, quote.priceHint),
        money(bar.low, quote.currency, quote.priceHint),
        money(bar.close, quote.currency, quote.priceHint),
        compact(bar.volume),
      ]) {
        const cell = document.createElement("td");
        cell.textContent = value;
        row.append(cell);
      }
      return row;
    }),
  );

  const marketClock = quote.marketTime ? when(quote.marketTime, true) : "sin hora de mercado";
  nodes.sync.textContent = `Actualizado ${when(quote.fetchedAt, true)} · último precio ${marketClock}`;
  state.lastQuote = quote;
  state.lastPrice = quote.price;
  paintChart(quote);
  paintFavoriteButton();
}

function variationText(change, changePercent, currency, hint) {
  const sign = change > 0 ? "+" : "";
  const percent =
    changePercent === null || changePercent === undefined
      ? ""
      : ` (${sign}${new Intl.NumberFormat("es-ES", { maximumFractionDigits: 2 }).format(changePercent)} %)`;
  if (change === null || change === undefined) return "Variación no disponible";
  return `${sign}${money(change, currency, hint)}${percent} frente al cierre anterior`;
}

function applyLiveBar(live) {
  if (!state.candle || !state.line || !state.lastQuote?.bars?.length || live.price === null || live.price === undefined) return;
  const last = state.lastQuote.bars.at(-1);
  try {
    if (state.lastQuote.intraday) {
      if (!live.bar || live.session === "cerrado") return;
      const candle = {
        time: live.bar.time,
        open: live.bar.open,
        high: Math.max(live.bar.high, live.price),
        low: Math.min(live.bar.low, live.price),
        close: live.price,
      };
      state.candle.update(candle);
      state.line.update({ time: candle.time, value: candle.close });
      state.volume?.update({
        time: candle.time,
        value: live.bar.volume || 0,
        color: candle.close >= candle.open ? "rgba(61,190,122,0.45)" : "rgba(225,91,100,0.45)",
      });
      return;
    }
    if (live.session !== "abierto" || String(last.time) > live.sessionDate) return;
    const sameDay = String(last.time) === live.sessionDate;
    const open = sameDay ? last.open : live.price;
    const high = Math.max(sameDay ? last.high : live.price, live.dayHigh ?? live.price, live.price);
    const low = Math.min(sameDay ? last.low : live.price, live.dayLow ?? live.price, live.price);
    const candle = { time: live.sessionDate, open, high, low, close: live.price };
    state.candle.update(candle);
    state.line.update({ time: candle.time, value: candle.close });
    if (sameDay) Object.assign(last, candle);
    else state.lastQuote.bars.push({ ...candle, volume: live.volume || 0 });
  } catch {
    /* Una vela más antigua que la última no se puede insertar. */
  }
}

function paintLive(live) {
  if (!state.lastQuote || live.symbol !== state.symbol || state.lastQuote.symbol !== state.symbol) return;
  const hint = state.lastQuote.priceHint;
  const currency = live.currency || state.lastQuote.currency;
  const changed = state.lastPrice !== null && live.price !== state.lastPrice;
  state.lastPrice = live.price;
  state.lastQuote.price = live.price;
  state.lastQuote.change = live.change;
  state.lastQuote.changePercent = live.changePercent;
  state.lastQuote.dayHigh = live.dayHigh;
  state.lastQuote.dayLow = live.dayLow;
  state.lastQuote.volume = live.volume;
  nodes.price.textContent = money(live.price, currency, hint);
  nodes.change.textContent = variationText(live.change, live.changePercent, currency, hint);
  nodes.change.classList.toggle("up", live.change > 0);
  nodes.change.classList.toggle("down", live.change < 0);
  document.title = `${live.symbol} ${money(live.price, currency, hint)} — Visor de acciones`;
  if (changed) {
    nodes.price.classList.remove("is-new");
    void nodes.price.offsetWidth;
    nodes.price.classList.add("is-new");
  }
  const rows = [
    ["Máximo del día", money(live.dayHigh, currency, hint)],
    ["Mínimo del día", money(live.dayLow, currency, hint)],
    ["Cierre anterior", money(live.previousClose, currency, hint)],
    ["Volumen", compact(live.volume)],
    ["Máximo 52 semanas", money(state.lastQuote.fiftyTwoWeekHigh, currency, hint)],
    ["Mínimo 52 semanas", money(state.lastQuote.fiftyTwoWeekLow, currency, hint)],
  ];
  nodes.stats.replaceChildren(
    ...rows.map(([label, value]) => {
      const wrap = document.createElement("div");
      const term = document.createElement("dt");
      const desc = document.createElement("dd");
      term.textContent = label;
      desc.textContent = value;
      wrap.append(term, desc);
      return wrap;
    }),
  );
  applyLiveBar(live);
  const checked = when(live.fetchedAt, true);
  nodes.sync.textContent = `${live.sessionLabel} · precio comprobado ${checked}`;
}

function paintNews(payload, markNew = false) {
  const note = $("nota-noticias");
  note.hidden = !payload.translated;
  const known = new Set(state.newsUrls);
  if (!payload.articles.length) {
    const item = document.createElement("li");
    item.className = "empty";
    item.textContent = `No hay titulares recientes para ${payload.symbol}.`;
    nodes.news.replaceChildren(item);
    state.newsUrls = [];
    return;
  }
  nodes.news.replaceChildren(
    ...payload.articles.map((article) => {
      const item = document.createElement("li");
      const piece = document.createElement("article");
      const link = document.createElement("a");
      const title = document.createElement("h3");
      const summary = document.createElement("p");
      link.href = article.url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      title.textContent = article.title;
      summary.textContent = article.summary || "Sin resumen.";
      link.append(title, summary);
      piece.append(link);
      if (markNew && known.size && !known.has(article.url)) item.classList.add("is-new");
      if (article.publishedAt) {
        const time = document.createElement("time");
        time.dateTime = new Date(article.publishedAt * 1000).toISOString();
        time.textContent = when(article.publishedAt, true);
        piece.append(time);
      }
      item.append(piece);
      return item;
    }),
  );
  state.newsUrls = payload.articles.map((article) => article.url);
}

function paintFavorites() {
  if (!state.favorites.length) {
    const item = document.createElement("li");
    item.className = "empty";
    item.textContent = "Todavía no hay favoritos.";
    nodes.favorites.replaceChildren(item);
    paintFavoriteButton();
    return;
  }
  nodes.favorites.replaceChildren(
    ...state.favorites.map((favorite) => {
      const item = document.createElement("li");
      item.className = "favorite-row";
      if (favorite.symbol === state.symbol) item.setAttribute("aria-current", "true");
      const open = document.createElement("button");
      open.type = "button";
      open.dataset.symbol = favorite.symbol;
      open.dataset.name = favorite.name;
      open.dataset.action = "abrir";
      const symbol = document.createElement("span");
      symbol.className = "result-symbol";
      symbol.textContent = favorite.symbol;
      const name = document.createElement("span");
      name.textContent = ` ${favorite.name}`;
      open.append(symbol, name);
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "remove";
      remove.dataset.symbol = favorite.symbol;
      remove.dataset.action = "quitar";
      remove.setAttribute("aria-label", `Quitar ${favorite.symbol} de favoritos`);
      remove.textContent = "×";
      item.append(open, remove);
      return item;
    }),
  );
  paintFavoriteButton();
}

function paintFavoriteButton() {
  const saved = state.favorites.some((item) => item.symbol === state.symbol);
  nodes.save.setAttribute("aria-pressed", saved ? "true" : "false");
  nodes.save.textContent = saved ? "En favoritos" : "Guardar";
}

function paintSearch(results) {
  if (!results.length) {
    nodes.results.hidden = true;
    nodes.results.replaceChildren();
    return;
  }
  nodes.results.hidden = false;
  nodes.results.replaceChildren(
    ...results.map((item) => {
      const li = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.action = "abrir";
      button.dataset.symbol = item.symbol;
      button.dataset.name = item.name;
      const symbol = document.createElement("span");
      symbol.className = "result-symbol";
      symbol.textContent = item.symbol;
      button.append(symbol, document.createTextNode(` ${item.name}${item.exchange ? ` · ${item.exchange}` : ""}`));
      li.append(button);
      return li;
    }),
  );
}

async function refreshPrice() {
  if (!state.lastQuote || document.hidden) return;
  const symbol = state.symbol;
  state.priceAbort?.abort();
  state.priceAbort = new AbortController();
  try {
    const live = await getJson(`/api/price?symbol=${encodeURIComponent(symbol)}`, state.priceAbort.signal);
    if (symbol !== state.symbol) return;
    paintLive(live);
  } catch (error) {
    if (error.name === "AbortError" || symbol !== state.symbol) return;
    nodes.sync.textContent = "No se pudo refrescar el precio. Se reintentará en breve.";
  }
}

async function refreshNews() {
  if (document.hidden) return;
  const symbol = state.symbol;
  state.newsAbort?.abort();
  state.newsAbort = new AbortController();
  try {
    const payload = await getJson(`/api/news?symbol=${encodeURIComponent(symbol)}`, state.newsAbort.signal);
    if (symbol !== state.symbol || payload.symbol !== symbol) return;
    paintNews(payload, state.newsUrls.length > 0);
  } catch (error) {
    if (error.name === "AbortError") return;
  }
}

function startRefresh() {
  clearInterval(state.priceTimer);
  clearInterval(state.newsTimer);
  state.priceTimer = setInterval(refreshPrice, PRICE_MS);
  state.newsTimer = setInterval(refreshNews, NEWS_MS);
}

async function loadSymbol(symbol, name) {
  state.symbol = symbol.toUpperCase();
  if (name) state.name = name;
  state.newsUrls = [];
  paintFavorites();
  state.quoteAbort?.abort();
  state.quoteAbort = new AbortController();
  nodes.sync.textContent = `Consultando ${state.symbol}…`;
  showError("");
  const signal = state.quoteAbort.signal;
  try {
    const quote = await getJson(
      `/api/quote?symbol=${encodeURIComponent(state.symbol)}&range=${state.range}`,
      signal,
    );
    paintQuote(quote);
    paintFavorites();
  } catch (error) {
    if (error.name === "AbortError") return;
    showError(error.message);
    nodes.sync.textContent = "Sin actualización";
    return;
  }
  try {
    paintNews(await getJson(`/api/news?symbol=${encodeURIComponent(state.symbol)}`, signal));
  } catch (error) {
    if (error.name === "AbortError") return;
    const item = document.createElement("li");
    item.className = "empty";
    item.textContent = error.message;
    nodes.news.replaceChildren(item);
  }
}

async function search(query) {
  state.searchAbort?.abort();
  const text = query.trim();
  if (text.length < 1) {
    paintSearch([]);
    return;
  }
  state.searchAbort = new AbortController();
  try {
    const payload = await getJson(`/api/search?q=${encodeURIComponent(text)}`, state.searchAbort.signal);
    paintSearch(payload.results);
  } catch (error) {
    if (error.name === "AbortError") return;
    paintSearch([]);
  }
}

function toggleFavorite() {
  const index = state.favorites.findIndex((item) => item.symbol === state.symbol);
  if (index >= 0) {
    state.favorites.splice(index, 1);
  } else {
    state.favorites.unshift({ symbol: state.symbol, name: state.name });
  }
  writeFavorites();
  paintFavorites();
}

function setRange(range) {
  state.range = range;
  for (const button of document.querySelectorAll("[data-range]")) {
    button.setAttribute("aria-pressed", button.dataset.range === range ? "true" : "false");
  }
  loadSymbol(state.symbol, state.name);
}

nodes.form.addEventListener("submit", (event) => {
  event.preventDefault();
  const text = nodes.query.value.trim().toUpperCase();
  paintSearch([]);
  if (/^[A-Z0-9.^=-]{1,16}$/.test(text)) {
    loadSymbol(text);
    return;
  }
  search(text);
});

nodes.query.addEventListener("input", () => {
  clearTimeout(state.searchTimer);
  state.searchTimer = setTimeout(() => search(nodes.query.value), 300);
});

document.addEventListener("click", (event) => {
  const chartStyle = event.target.closest("[data-chart]");
  if (chartStyle) {
    setChartStyle(chartStyle.dataset.chart);
    return;
  }
  const range = event.target.closest("[data-range]");
  if (range) {
    setRange(range.dataset.range);
    return;
  }
  const action = event.target.closest("[data-action]");
  if (!action) {
    if (!event.target.closest(".search")) paintSearch([]);
    return;
  }
  if (action.dataset.action === "abrir") {
    nodes.query.value = "";
    paintSearch([]);
    loadSymbol(action.dataset.symbol, action.dataset.name);
  }
  if (action.dataset.action === "quitar") {
    state.favorites = state.favorites.filter((item) => item.symbol !== action.dataset.symbol);
    writeFavorites();
    paintFavorites();
  }
});

nodes.save.addEventListener("click", toggleFavorite);

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    clearInterval(state.priceTimer);
    clearInterval(state.newsTimer);
    return;
  }
  refreshPrice();
  refreshNews();
  startRefresh();
});

paintFavorites();
paintChartStyle();
loadSymbol(DEFAULT_SYMBOL, "Zura Bio Limited");
startRefresh();
