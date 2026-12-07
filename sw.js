/*
 * sw.js – Service Worker de AgroVigilante
 * ----------------------------------------
 * Integrante 1: App Shell (Cache First), catálogos e imágenes (Cache First + TTL 24 h
 *               + FIFO 30 imágenes) y boletines (Network First con fallback a caché).
 * Integrante 3: Background Sync (evento `sync`), avisos a pestañas con postMessage
 *               y atención del respaldo `online` de Safari/iOS (mensaje SINCRONIZAR_AHORA).
 *
 * Es un SW "clásico" (no módulo ES) para que funcione en iOS/Safari; por eso usa importScripts.
 * Todas las rutas son relativas a la ubicación de este archivo → funciona en
 * https://usuario.github.io/nombre-repo/ sin tocar nada.
 */
'use strict';

importScripts('./js/config.js', './js/db-helper.js', './js/sync-engine.js');

var VERSION = 'v1.0.0';
var CACHE_SHELL = 'agro-shell-' + VERSION;
var CACHE_DATOS = 'agro-datos-v1';
var CACHE_IMG = 'agro-img-v1';
var CACHE_BOLETINES = 'agro-boletines-v1';
var CACHES_VIGENTES = [CACHE_SHELL, CACHE_DATOS, CACHE_IMG, CACHE_BOLETINES];

var TTL_MS = 24 * 60 * 60 * 1000;      // 24 horas
var MAX_IMAGENES = 30;                 // límite FIFO de imágenes de referencia
var TIMEOUT_RED_MS = 5000;             // Network First: señal débil en campo
var CABECERA_TS = 'x-sw-timestamp';
var CABECERA_ORIGEN = 'x-sw-origen';

var APP_SHELL = [
  './index.html',
  './manifest.json',
  './css/styles.css',
  './js/config.js',
  './js/db-helper.js',
  './js/sync-engine.js',
  './js/geo-helper.js',
  './js/camera-helper.js',
  './js/reglas-negocio.js',
  './js/tablero.js',
  './js/install-helper.js',
  './js/ui.js',
  './js/app.js',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-192.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
  './icons/favicon-32.png'
];
var CATALOGOS = ['./data/parcelas.json', './data/plagas.json', './data/tecnicos.json'];

/* =========================== Utilidades =========================== */
function rutaRelativa(url) {
  // Ruta respecto al scope (sirve igual en / que en /nombre-repo/)
  return url.href.replace(self.registration.scope, '');
}

/** Clona una respuesta agregando/cambiando cabeceras. También "limpia" respuestas
 *  redirigidas: Safari rechaza servir una navegación con response.redirected = true. */
function conCabeceras(respuesta, extra) {
  return respuesta.blob().then(function (cuerpo) {
    var cabeceras = new Headers(respuesta.headers);
    Object.keys(extra).forEach(function (k) { cabeceras.set(k, extra[k]); });
    return new Response(cuerpo, { status: respuesta.status, statusText: respuesta.statusText, headers: cabeceras });
  });
}

function estampar(respuesta) {
  var extra = {};
  extra[CABECERA_TS] = String(Date.now());
  return conCabeceras(respuesta, extra);
}

function esVigente(respuesta) {
  var ts = parseInt(respuesta.headers.get(CABECERA_TS) || '0', 10);
  return ts > 0 && (Date.now() - ts) < TTL_MS;
}

function respuestaSinConexion(request) {
  var url = new URL(request.url);
  if (/\.(svg|png|jpe?g|webp)$/i.test(url.pathname)) {
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 320"><rect width="480" height="320" fill="#e5e7eb"/>' +
      '<text x="240" y="150" font-size="22" text-anchor="middle" font-family="sans-serif" fill="#111">Imagen no disponible sin conexión</text>' +
      '<text x="240" y="185" font-size="15" text-anchor="middle" font-family="sans-serif" fill="#374151">(expulsada por FIFO o nunca descargada)</text></svg>';
    return new Response(svg, { status: 200, headers: { 'Content-Type': 'image/svg+xml', 'x-sw-offline': '1' } });
  }
  return new Response(JSON.stringify({ offline: true, mensaje: 'Sin conexión y sin copia en caché' }), {
    status: 503, headers: { 'Content-Type': 'application/json; charset=utf-8' }
  });
}

/* ======================= Expulsión FIFO de imágenes ======================= */
// Las escrituras al caché de imágenes se SERIALIZAN en esta cola para que el
// conteo y la expulsión sean deterministas aunque lleguen 36 peticiones a la vez.
var colaImagenes = Promise.resolve();

function recortarFIFO(cache, maximo) {
  // cache.keys() devuelve las entradas en ORDEN DE INSERCIÓN → la [0] es la más antigua.
  return cache.keys().then(function (claves) {
    var sobrantes = claves.length - maximo;
    if (sobrantes <= 0) return 0;
    var aBorrar = claves.slice(0, sobrantes);
    return Promise.all(aBorrar.map(function (k) { return cache.delete(k); })).then(function () {
      return sobrantes;
    });
  });
}

function guardarEnCache(nombreCache, request, respuesta, aplicarFifo) {
  var tarea = function () {
    return caches.open(nombreCache).then(function (cache) {
      // delete + put: la entrada renovada pasa al final de la fila FIFO.
      return cache.delete(request)
        .then(function () { return cache.put(request, respuesta); })
        .then(function () { return aplicarFifo ? recortarFIFO(cache, MAX_IMAGENES) : 0; });
    });
  };
  if (!aplicarFifo) return tarea();
  colaImagenes = colaImagenes.then(tarea, tarea);
  return colaImagenes;
}

/* ============================ Estrategias ============================ */

/** Cache First con TTL: si hay copia vigente (<24 h) se sirve; si caducó o no existe,
 *  se va a la red; si la red falla se sirve la copia caducada (mejor que nada en campo). */
function cacheFirstConTTL(event, nombreCache, aplicarFifo) {
  var request = event.request;
  return caches.open(nombreCache).then(function (cache) {
    return cache.match(request).then(function (enCache) {
      if (enCache && esVigente(enCache)) return enCache;

      return fetch(new Request(request.url, { cache: 'no-cache' }))
        .then(function (red) {
          if (!red || !red.ok) return enCache || red;
          return estampar(red).then(function (sellada) {
            var escritura = guardarEnCache(nombreCache, request, sellada.clone(), aplicarFifo);
            event.waitUntil(escritura.catch(function () { /* cuota llena: se sirve igual */ }));
            return sellada;
          });
        })
        .catch(function () {
          return enCache || respuestaSinConexion(request);
        });
    });
  });
}

/** Network First con timeout: datos frescos si hay red; si la red falla o tarda
 *  más de TIMEOUT_RED_MS y existe copia, se sirve la última versión en caché. */
function networkFirst(event, nombreCache) {
  var request = event.request;
  return new Promise(function (resolve) {
    var resuelto = false;
    function entregar(r) {
      if (resuelto) return;
      resuelto = true;
      resolve(r);
    }
    function desdeCache() {
      return caches.open(nombreCache)
        .then(function (c) { return c.match(request); })
        .then(function (r) {
          if (!r) return null;
          var extra = {};
          extra[CABECERA_ORIGEN] = 'cache';
          return conCabeceras(r, extra);
        });
    }

    var temporizador = setTimeout(function () {
      desdeCache().then(function (r) { if (r) entregar(r); });  // si no hay copia, seguimos esperando a la red
    }, TIMEOUT_RED_MS);

    fetch(new Request(request.url, { cache: 'no-cache' }))
      .then(function (red) {
        clearTimeout(temporizador);
        if (!red.ok) throw new Error('HTTP ' + red.status);
        var extra = {};
        extra[CABECERA_ORIGEN] = 'red';
        extra[CABECERA_TS] = String(Date.now());
        return conCabeceras(red, extra).then(function (fresca) {
          event.waitUntil(guardarEnCache(nombreCache, request, fresca.clone(), false).catch(function () {}));
          entregar(fresca);
        });
      })
      .catch(function () {
        clearTimeout(temporizador);
        desdeCache().then(function (r) { entregar(r || respuestaSinConexion(request)); });
      });
  });
}

/** App Shell: Cache First puro (los archivos se versionan con el nombre del caché). */
function appShell(request) {
  return caches.open(CACHE_SHELL)
    .then(function (cache) { return cache.match(request); })
    .then(function (r) { return r || fetch(request); });
}

/* ============================ Ciclo de vida ============================ */
self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_SHELL)
      .then(function (cache) {
        // cache:'reload' evita que el precaché tome copias viejas del caché HTTP de GitHub Pages.
        return cache.addAll(APP_SHELL.map(function (u) { return new Request(u, { cache: 'reload' }); }));
      })
      .then(function () {
        // Precalentar catálogos (no bloquea la instalación si falla).
        return caches.open(CACHE_DATOS).then(function (cache) {
          return Promise.all(CATALOGOS.map(function (u) {
            return fetch(new Request(u, { cache: 'reload' }))
              .then(function (r) { return r.ok ? estampar(r).then(function (s) { return cache.put(u, s); }) : null; })
              .catch(function () { return null; });
          }));
        });
      })
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys()
      .then(function (nombres) {
        return Promise.all(nombres.map(function (n) {
          if (CACHES_VIGENTES.indexOf(n) === -1) return caches.delete(n);
          return null;
        }));
      })
      .then(function () { return self.clients.claim(); })
  );
});

/* ================================ Fetch ================================ */
self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET') return;                 // POST a la API: directo a la red
  var url = new URL(request.url);
  if (url.origin !== self.location.origin) return;      // otros dominios: sin interceptar

  var ruta = rutaRelativa(url).split('?')[0];

  if (ruta === 'data/ping.json') return;                // sólo red (prueba de conectividad)

  if (request.mode === 'navigate') {
    // Toda navegación dentro del scope recibe el App Shell (funciona en Modo Avión).
    event.respondWith(
      caches.open(CACHE_SHELL)
        .then(function (cache) { return cache.match('./index.html'); })
        .then(function (r) { return r || fetch(request); })
    );
    return;
  }

  if (ruta === 'data/boletines.json') {
    event.respondWith(networkFirst(event, CACHE_BOLETINES));
    return;
  }

  if (ruta === 'data/parcelas.json' || ruta === 'data/plagas.json' || ruta === 'data/tecnicos.json') {
    event.respondWith(cacheFirstConTTL(event, CACHE_DATOS, false));
    return;
  }

  if (ruta.indexOf('img/plagas/') === 0) {
    event.respondWith(cacheFirstConTTL(event, CACHE_IMG, true));
    return;
  }

  event.respondWith(appShell(request));
});

/* ======================= Sincronización (Integrante 3) ======================= */
function avisarPestanas(mensaje) {
  return self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (lista) {
    lista.forEach(function (cliente) { cliente.postMessage(mensaje); });
    return lista.length;
  });
}

function ejecutarSync(origen) {
  return avisarPestanas({ tipo: 'SYNC_INICIO', origen: origen })
    .then(function () { return self.SyncEngine.sincronizarTodo(origen); })
    .then(function (resumen) {
      return avisarPestanas({ tipo: 'SYNC_COMPLETADO', resumen: resumen }).then(function (pestanas) {
        // Aviso de sistema opcional: sólo si el usuario lo autorizó antes desde Ajustes.
        var hayCambios = resumen.hallazgos + resumen.ordenes > 0;
        if (hayCambios && pestanas === 0 && self.Notification && self.Notification.permission === 'granted') {
          return self.registration.showNotification('AgroVigilante: sincronización completa', {
            body: resumen.hallazgos + ' hallazgo(s) y ' + resumen.ordenes + ' orden(es) enviados (' + origen + ').',
            icon: './icons/icon-192.png',
            badge: './icons/icon-192.png',
            tag: 'agro-sync'
          });
        }
        return null;
      }).then(function () { return resumen; });
    })
    .catch(function (err) {
      return avisarPestanas({ tipo: 'SYNC_ERROR', origen: origen, mensaje: String(err && err.message || err) })
        .then(function () { throw err; });  // rechazar → el navegador reintenta el evento sync
    });
}

// Background Sync API (Chrome/Edge/Android). Se dispara aunque la app esté cerrada.
self.addEventListener('sync', function (event) {
  if (event.tag === self.AGRO_CONFIG.SYNC_TAG) {
    event.waitUntil(ejecutarSync('background-sync'));
  }
});

// Mensajes desde la página: respaldo `online` de Safari/iOS y botón "Sincronizar ahora".
self.addEventListener('message', function (event) {
  var datos = event.data || {};
  if (datos.tipo === 'SINCRONIZAR_AHORA') {
    var tarea = ejecutarSync(datos.origen || 'manual').catch(function () { /* ya se avisó a la pestaña */ });
    if (event.waitUntil) event.waitUntil(tarea);
  } else if (datos.tipo === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (lista) {
      if (lista.length) return lista[0].focus();
      return self.clients.openWindow('./index.html#reportes');
    })
  );
});
