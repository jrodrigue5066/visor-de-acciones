# Visor de acciones v1

Pantalla local para ver el precio, la gráfica histórica, un resumen de la sesión, noticias y una lista de favoritos. Al abrir carga **Zura Bio Limited (ZURA)**, cotizada en el Nasdaq Capital Market.

## De dónde salen los datos

No hace falta una clave de API.

| Dato | Origen | Notas |
| --- | --- | --- |
| Precio, variación, volumen, rango del día y 52 semanas | `query1.finance.yahoo.com/v8/finance/chart/{símbolo}` | Responde sin cuenta. La cotización va en `meta` y las velas en `timestamp` + `indicators.quote`. |
| Búsqueda de símbolos | `query1.finance.yahoo.com/v1/finance/search` | Solo se muestran acciones (`EQUITY`). |
| Noticias del símbolo | RSS `feeds.finance.yahoo.com/rss/2.0/headline?s=` | Titulares ligados al ticker. |

Yahoo no envía cabeceras CORS, así que el navegador no puede llamar a esos endpoints directamente. `server.py` escucha solo en `127.0.0.1`, valida el símbolo y el rango, y entrega JSON a la página. El gráfico usa [Lightweight Charts](https://github.com/tradingview/lightweight-charts) 4.2.3 (Apache-2.0), guardada en `static/vendor`.

La caché del servidor es de 20 segundos para la cotización y 5 minutos para las noticias. La página vuelve a pedir los datos cada 45 segundos y se detiene si la pestaña queda en segundo plano.

Los favoritos viven en `localStorage` de este navegador (`visor-acciones-favoritos-v1`). ZURA se añade la primera vez.

Esto no es asesoramiento financiero. El endpoint no es una API oficial y puede dejar de responder.

## Cómo ejecutarlo

Hace falta Python 3.11 o superior (librería estándar, sin paquetes extra).

Doble clic en `iniciar.bat`, o desde esta carpeta:

```powershell
python server.py
```

Abre http://127.0.0.1:8765

Otro puerto: `set VISOR_PORT=8877` antes de arrancar.
