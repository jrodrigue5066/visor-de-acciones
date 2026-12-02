#!/usr/bin/env python3
"""Servidor local del visor de acciones v1.

Yahoo Finance no publica una API oficial con clave gratuita estable, pero su
endpoint de gráfico (v8) y el RSS de titulares siguen respondiendo sin
autenticación. El navegador no puede llamarlos: Yahoo no envía
Access-Control-Allow-Origin. Este proceso solo escucha en 127.0.0.1, pide
esos datos y los sirve a la página en el mismo origen.

No es un proxy abierto: el símbolo, el rango y la búsqueda están validados.
"""

from __future__ import annotations

import json
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime
from email.utils import parsedate_to_datetime
from html import unescape
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from xml.etree import ElementTree as ET
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "static"
HOST = "127.0.0.1"
PORT = int(os.environ.get("VISOR_PORT", "8765"))

YAHOO_CHART = "https://query1.finance.yahoo.com/v8/finance/chart/{symbol}"
YAHOO_SEARCH = "https://query1.finance.yahoo.com/v1/finance/search"
YAHOO_NEWS = "https://feeds.finance.yahoo.com/rss/2.0/headline"
USER_AGENT = "Mozilla/5.0 (compatible; VisorAcciones/1.0)"

SYMBOL_RE = re.compile(r"^[A-Z0-9.^=-]{1,16}$")
TAG_RE = re.compile(r"<[^>]+>")

RANGES: dict[str, tuple[str, str]] = {
    "1d": ("1d", "5m"),
    "5d": ("5d", "15m"),
    "1mo": ("1mo", "1d"),
    "3mo": ("3mo", "1d"),
    "6mo": ("6mo", "1d"),
    "1y": ("1y", "1d"),
    "5y": ("5y", "1wk"),
    "max": ("max", "1wk"),
}
INTRADAY = {"1d", "5d"}

_cache_lock = threading.Lock()
_cache: dict[str, tuple[float, dict]] = {}


def _cache_get(key: str, ttl: float) -> dict | None:
    now = time.monotonic()
    with _cache_lock:
        hit = _cache.get(key)
        if hit and now - hit[0] < ttl:
            return hit[1]
    return None


def _cache_set(key: str, value: dict) -> None:
    with _cache_lock:
        _cache[key] = (time.monotonic(), value)


def validate_symbol(raw: str | None) -> str:
    symbol = (raw or "").strip().upper()
    if not SYMBOL_RE.fullmatch(symbol):
        raise ValueError("Símbolo no válido. Usa letras, números y . ^ = - (máximo 16).")
    return symbol


def _fetch(url: str, timeout: float = 12) -> bytes:
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "*/*"})
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return response.read()


def _bar_time(timestamp: int, timezone: str, intraday: bool) -> str | int:
    if intraday:
        return timestamp
    zone = ZoneInfo(timezone or "America/New_York")
    moment = datetime.fromtimestamp(timestamp, zone)
    return moment.strftime("%Y-%m-%d")


def fetch_quote(symbol: str, range_key: str) -> dict:
    if range_key not in RANGES:
        raise ValueError("Rango no admitido.")
    cache_key = f"quote:{symbol}:{range_key}"
    cached = _cache_get(cache_key, 20)
    if cached:
        return cached

    yahoo_range, interval = RANGES[range_key]
    query = urllib.parse.urlencode(
        {
            "range": yahoo_range,
            "interval": interval,
            "includePrePost": "false",
            "events": "div|split",
        }
    )
    url = f"{YAHOO_CHART.format(symbol=urllib.parse.quote(symbol))}?{query}"
    try:
        payload = json.loads(_fetch(url))
    except urllib.error.HTTPError as error:
        raise RuntimeError(f"Yahoo Finance respondió HTTP {error.code}.") from error
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as error:
        raise RuntimeError("No hay conexión con Yahoo Finance.") from error

    chart = payload.get("chart") or {}
    if chart.get("error"):
        description = (chart["error"] or {}).get("description") or "Símbolo sin datos."
        raise LookupError(description)

    result = (chart.get("result") or [None])[0]
    if not result:
        raise LookupError("Símbolo sin datos.")

    meta = result.get("meta") or {}
    quote = ((result.get("indicators") or {}).get("quote") or [{}])[0]
    timestamps = result.get("timestamp") or []
    timezone = meta.get("exchangeTimezoneName") or "America/New_York"
    intraday = range_key in INTRADAY
    opens = quote.get("open") or []
    highs = quote.get("high") or []
    lows = quote.get("low") or []
    closes = quote.get("close") or []
    volumes = quote.get("volume") or []

    bars: list[dict] = []
    seen: set[str | int] = set()
    for index, timestamp in enumerate(timestamps):
        close = closes[index] if index < len(closes) else None
        if close is None:
            continue
        moment = _bar_time(int(timestamp), timezone, intraday)
        if moment in seen:
            continue
        seen.add(moment)
        bars.append(
            {
                "time": moment,
                "open": opens[index] if index < len(opens) and opens[index] is not None else close,
                "high": highs[index] if index < len(highs) and highs[index] is not None else close,
                "low": lows[index] if index < len(lows) and lows[index] is not None else close,
                "close": close,
                "volume": volumes[index] if index < len(volumes) and volumes[index] is not None else 0,
            }
        )

    price = meta.get("regularMarketPrice")
    change_percent = meta.get("regularMarketChangePercent")
    # En rangos distintos de 1d, Yahoo omite previousClose y deja en
    # chartPreviousClose el primer cierre del gráfico, no el de ayer.
    previous = meta.get("previousClose")
    if previous is None and price not in (None, 0) and change_percent is not None:
        previous = price / (1 + (change_percent / 100))
    change = None
    if price is not None and previous not in (None, 0):
        change = price - previous
        if change_percent is None:
            change_percent = (change / previous) * 100

    data = {
        "symbol": meta.get("symbol") or symbol,
        "name": meta.get("longName") or meta.get("shortName") or symbol,
        "currency": meta.get("currency") or "USD",
        "exchange": exchange_label(meta.get("fullExchangeName") or meta.get("exchangeName") or ""),
        "timezone": timezone,
        "price": price,
        "previousClose": previous,
        "change": change,
        "changePercent": change_percent,
        "dayHigh": meta.get("regularMarketDayHigh"),
        "dayLow": meta.get("regularMarketDayLow"),
        "volume": meta.get("regularMarketVolume"),
        "fiftyTwoWeekHigh": meta.get("fiftyTwoWeekHigh"),
        "fiftyTwoWeekLow": meta.get("fiftyTwoWeekLow"),
        "marketTime": meta.get("regularMarketTime"),
        "priceHint": meta.get("priceHint") or 2,
        "range": range_key,
        "interval": interval,
        "intraday": intraday,
        "bars": bars,
        "fetchedAt": int(time.time()),
    }
    _cache_set(cache_key, data)
    return data


def _market_session(timezone: str) -> tuple[str, str, str]:
    """Sesión en la zona del mercado: código, etiqueta visible y fecha local."""
    now = datetime.now(ZoneInfo(timezone or "America/New_York"))
    session_date = now.strftime("%Y-%m-%d")
    if now.weekday() >= 5:
        return "cerrado", "Mercado cerrado", session_date
    minute = now.hour * 60 + now.minute
    if 4 * 60 <= minute < 9 * 60 + 30:
        return "preapertura", "Preapertura", session_date
    if 9 * 60 + 30 <= minute < 16 * 60:
        return "abierto", "En sesión", session_date
    if 16 * 60 <= minute < 20 * 60:
        return "after", "Después del cierre", session_date
    return "cerrado", "Mercado cerrado", session_date


def fetch_price(symbol: str) -> dict:
    """Último precio, con caché de 5 segundos para poder refrescar la pantalla."""
    cache_key = f"price:{symbol}"
    cached = _cache_get(cache_key, 5)
    if cached:
        return cached

    query = urllib.parse.urlencode({"range": "1d", "interval": "1m", "includePrePost": "true"})
    url = f"{YAHOO_CHART.format(symbol=urllib.parse.quote(symbol))}?{query}"
    try:
        payload = json.loads(_fetch(url))
    except urllib.error.HTTPError as error:
        raise RuntimeError(f"Yahoo Finance respondió HTTP {error.code}.") from error
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as error:
        raise RuntimeError("No hay conexión con Yahoo Finance.") from error

    chart = payload.get("chart") or {}
    if chart.get("error"):
        description = (chart["error"] or {}).get("description") or "Símbolo sin datos."
        raise LookupError(description)
    result = (chart.get("result") or [None])[0]
    if not result:
        raise LookupError("Símbolo sin datos.")

    meta = result.get("meta") or {}
    timezone = meta.get("exchangeTimezoneName") or "America/New_York"
    session, session_label, session_date = _market_session(timezone)
    quote = ((result.get("indicators") or {}).get("quote") or [{}])[0]
    timestamps = result.get("timestamp") or []
    closes = quote.get("close") or []
    opens = quote.get("open") or []
    highs = quote.get("high") or []
    lows = quote.get("low") or []
    volumes = quote.get("volume") or []
    bar = None
    for index in range(len(timestamps) - 1, -1, -1):
        close = closes[index] if index < len(closes) else None
        if close is None:
            continue
        bar = {
            "time": int(timestamps[index]),
            "open": opens[index] if index < len(opens) and opens[index] is not None else close,
            "high": highs[index] if index < len(highs) and highs[index] is not None else close,
            "low": lows[index] if index < len(lows) and lows[index] is not None else close,
            "close": close,
            "volume": volumes[index] if index < len(volumes) and volumes[index] is not None else 0,
        }
        break

    price = meta.get("regularMarketPrice")
    market_time = meta.get("regularMarketTime")
    if session == "preapertura" and meta.get("preMarketPrice") is not None:
        price = meta["preMarketPrice"]
        market_time = meta.get("preMarketTime") or market_time
    elif session == "after" and meta.get("postMarketPrice") is not None:
        price = meta["postMarketPrice"]
        market_time = meta.get("postMarketTime") or market_time
    elif session == "abierto" and bar is not None:
        price = bar["close"]
        market_time = bar["time"]

    previous = meta.get("previousClose") or meta.get("chartPreviousClose")
    change = None
    change_percent = meta.get("regularMarketChangePercent")
    if price is not None and previous not in (None, 0):
        if session != "cerrado":
            change = price - previous
            change_percent = (change / previous) * 100
        else:
            change = price - previous
            if change_percent is None:
                change_percent = (change / previous) * 100

    day_high = meta.get("regularMarketDayHigh")
    day_low = meta.get("regularMarketDayLow")
    if price is not None and session == "abierto":
        day_high = price if day_high is None else max(day_high, price)
        day_low = price if day_low is None else min(day_low, price)

    data = {
        "symbol": meta.get("symbol") or symbol,
        "price": price,
        "previousClose": previous,
        "change": change,
        "changePercent": change_percent,
        "dayHigh": day_high,
        "dayLow": day_low,
        "volume": meta.get("regularMarketVolume"),
        "marketTime": market_time,
        "session": session,
        "sessionLabel": session_label,
        "sessionDate": session_date,
        "currency": meta.get("currency") or "USD",
        "priceHint": meta.get("priceHint") or 2,
        "bar": bar if session != "cerrado" else None,
        "fetchedAt": int(time.time()),
    }
    _cache_set(cache_key, data)
    return data


def search_symbols(query: str) -> dict:
    text = " ".join(query.split())
    if not text or len(text) > 40:
        raise ValueError("Escribe entre 1 y 40 caracteres.")
    cache_key = f"search:{text.lower()}"
    cached = _cache_get(cache_key, 60)
    if cached:
        return cached

    url = f"{YAHOO_SEARCH}?{urllib.parse.urlencode({'q': text, 'quotesCount': 10, 'newsCount': 0})}"
    try:
        payload = json.loads(_fetch(url))
    except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, json.JSONDecodeError) as error:
        raise RuntimeError("No se pudo buscar el símbolo.") from error

    matches = []
    for item in payload.get("quotes") or []:
        if item.get("quoteType") != "EQUITY":
            continue
        symbol = str(item.get("symbol") or "")
        if not SYMBOL_RE.fullmatch(symbol):
            continue
        matches.append(
            {
                "symbol": symbol,
                "name": item.get("shortname") or item.get("longname") or symbol,
                "exchange": exchange_label(item.get("exchDisp") or item.get("exchange") or ""),
            }
        )
        if len(matches) == 8:
            break
    data = {"query": text, "results": matches}
    _cache_set(cache_key, data)
    return data


EXCHANGE_LABELS = {
    "NasdaqCM": "Nasdaq",
    "NasdaqGS": "Nasdaq",
    "NasdaqGM": "Nasdaq",
    "NCM": "Nasdaq",
    "NGM": "Nasdaq",
    "NMS": "Nasdaq",
    "NASDAQ": "Nasdaq",
    "NYSE": "Bolsa de Nueva York",
    "NYQ": "Bolsa de Nueva York",
    "PCX": "NYSE Arca",
    "ASE": "NYSE American",
    "BATS": "Cboe BZX",
}


def exchange_label(name: str) -> str:
    """Nombre de mercado que se muestra en pantalla."""
    return EXCHANGE_LABELS.get(name, name)


def _clean_text(value: str | None, limit: int = 280) -> str:
    text = unescape(TAG_RE.sub(" ", value or ""))
    text = " ".join(text.split())
    if len(text) > limit:
        return text[: limit - 1].rstrip() + "…"
    return text


def _translate_chunk(lines: list[str]) -> list[str] | None:
    """Traduce un bloque al español. None si la respuesta no encaja con el bloque."""
    query = urllib.parse.urlencode(
        {
            "client": "gtx",
            "sl": "auto",
            "tl": "es",
            "dt": "t",
            "q": "\n".join(lines),
        }
    )
    payload = json.loads(_fetch(f"https://translate.googleapis.com/translate_a/single?{query}", timeout=15))
    pieces = [part[0] for part in payload[0] if part and part[0]]
    translated = [line.strip() for line in "".join(pieces).split("\n")]
    while translated and not translated[-1] and len(translated) > len(lines):
        translated.pop()
    if len(translated) != len(lines):
        return None
    return [line or original for line, original in zip(translated, lines)]


def translate_to_spanish(texts: list[str]) -> tuple[list[str], bool]:
    """Traduce los textos no vacíos. Si un bloque falla, conserva el original."""
    output = list(texts)
    changed = False
    pending = [(index, text) for index, text in enumerate(texts) if text.strip()]
    for start in range(0, len(pending), 6):
        chunk = pending[start : start + 6]
        originals = [text for _, text in chunk]
        try:
            translated = _translate_chunk(originals)
        except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, json.JSONDecodeError, IndexError, TypeError, KeyError):
            translated = None
        if not translated:
            continue
        for (index, original), line in zip(chunk, translated):
            output[index] = line
            changed = changed or line != original
    return output, changed


def fetch_news(symbol: str) -> dict:
    cache_key = f"news:{symbol}"
    cached = _cache_get(cache_key, 50)
    if cached:
        return cached

    url = f"{YAHOO_NEWS}?{urllib.parse.urlencode({'s': symbol, 'region': 'US', 'lang': 'en-US'})}"
    try:
        raw = _fetch(url)
        root = ET.fromstring(raw)
    except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, ET.ParseError) as error:
        raise RuntimeError("No se pudieron leer las noticias.") from error

    articles = []
    for item in root.findall("./channel/item"):
        link = (item.findtext("link") or "").strip()
        title = _clean_text(item.findtext("title"), 180)
        if not title or not link.startswith("http"):
            continue
        published = item.findtext("pubDate") or ""
        epoch = None
        if published:
            try:
                epoch = int(parsedate_to_datetime(published).timestamp())
            except (TypeError, ValueError, OverflowError):
                epoch = None
        articles.append(
            {
                "title": title,
                "summary": _clean_text(item.findtext("description")),
                "url": link,
                "publishedAt": epoch,
            }
        )
        if len(articles) == 12:
            break

    flat = [piece for article in articles for piece in (article["title"], article["summary"])]
    translated, changed = translate_to_spanish(flat)
    for index, article in enumerate(articles):
        article["title"] = translated[index * 2] or article["title"]
        article["summary"] = translated[index * 2 + 1]
    data = {"symbol": symbol, "translated": changed, "articles": articles}
    _cache_set(cache_key, data)
    return data


class VisorHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(STATIC), **kwargs)

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path.startswith("/api/"):
            self._api(parsed)
            return
        if parsed.path == "/":
            self.path = "/index.html"
        super().do_GET()

    def _api(self, parsed: urllib.parse.ParseResult) -> None:
        params = urllib.parse.parse_qs(parsed.query)
        try:
            if parsed.path == "/api/quote":
                symbol = validate_symbol(params.get("symbol", ["ZURA"])[0])
                range_key = params.get("range", ["6mo"])[0]
                self._json(fetch_quote(symbol, range_key))
            elif parsed.path == "/api/price":
                symbol = validate_symbol(params.get("symbol", ["ZURA"])[0])
                self._json(fetch_price(symbol))
            elif parsed.path == "/api/search":
                self._json(search_symbols(params.get("q", [""])[0]))
            elif parsed.path == "/api/news":
                symbol = validate_symbol(params.get("symbol", ["ZURA"])[0])
                self._json(fetch_news(symbol))
            else:
                self._json({"error": "Ruta no encontrada."}, 404)
        except ValueError as error:
            self._json({"error": str(error)}, 400)
        except LookupError as error:
            self._json({"error": str(error)}, 404)
        except RuntimeError as error:
            self._json({"error": str(error)}, 502)

    def _json(self, payload: dict, status: int = 200) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args) -> None:
        print(f"[{self.log_date_time_string()}] {self.address_string()} {format % args}")


def main() -> None:
    if not (STATIC / "index.html").is_file():
        raise SystemExit(f"No encuentro la página en {STATIC}")
    server = ThreadingHTTPServer((HOST, PORT), VisorHandler)
    print(f"Visor de acciones v1 en http://{HOST}:{PORT}")
    print("Pulsa Ctrl+C para detenerlo.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nServidor detenido.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
