/*
 * sync-engine.js – Motor de envío del Outbox (Integrante 3)
 * ----------------------------------------------------------
 * Lo importa el Service Worker (importScripts) para el evento `sync`
 * y para el respaldo `online` de Safari/iOS (la página le manda un mensaje).
 * Sólo si no hay Service Worker activo la página lo ejecuta directamente.
 *
 * PREVENCIÓN DE ENVÍOS DUPLICADOS (pregunta típica de la defensa):
 *  1. El listener `online` SOLO se registra si el navegador NO tiene SyncManager
 *     (ver app.js → configurarSincronizacion). Chrome usa sync; Safari usa online.
 *  2. Candado: Web Locks API (navigator.locks, compartido entre página y SW);
 *     si no existe, una promesa en curso por contexto (coalescencia).
 *  3. Antes de cada POST se RELEE el registro en IndexedDB: si ya está
 *     'sincronizado' se omite. La transición se hace con DB.marcarSincronizado,
 *     que también es idempotente.
 *  4. Cada envío lleva `claveIdempotencia` = folio, para que un backend real
 *     descarte repeticiones si la respuesta se perdió en el camino.
 */
(function (global) {
  'use strict';

  var CFG = global.AGRO_CONFIG;
  var S = CFG.STORES;
  var E = CFG.ESTADOS;
  var promesaEnCurso = null;

  function fetchConTimeout(url, opciones, ms) {
    return new Promise(function (resolve, reject) {
      var controlador = global.AbortController ? new global.AbortController() : null;
      if (controlador) opciones.signal = controlador.signal;
      var temporizador = setTimeout(function () {
        if (controlador) controlador.abort();
        reject(new Error('Tiempo de espera agotado (' + ms + ' ms)'));
      }, ms);
      global.fetch(url, opciones).then(function (r) {
        clearTimeout(temporizador);
        resolve(r);
      }, function (err) {
        clearTimeout(temporizador);
        reject(err);
      });
    });
  }

  function bufferABase64(buffer) {
    var bytes = new Uint8Array(buffer);
    var binario = '';
    var bloque = 0x8000;
    for (var i = 0; i < bytes.length; i += bloque) {
      binario += String.fromCharCode.apply(null, bytes.subarray(i, i + bloque));
    }
    return global.btoa(binario);
  }

  /** Copia del hallazgo lista para JSON (sin ArrayBuffer). */
  function cuerpoHallazgo(h) {
    var copia = {};
    Object.keys(h).forEach(function (k) { if (k !== 'fotos') copia[k] = h[k]; });
    copia.tipoMensaje = 'alta_hallazgo';
    copia.claveIdempotencia = h.folioHallazgo;
    copia.fotos = (h.fotos || []).map(function (f) {
      var m = { tipo: f.tipo, mime: f.mime, ancho: f.ancho, alto: f.alto, bytes: f.bytes, sha256: f.sha256 };
      if (CFG.API.ENVIAR_FOTOS_BASE64 && f.datos) m.base64 = bufferABase64(f.datos);
      return m;
    });
    return copia;
  }

  function cuerpoOrden(o) {
    var copia = {};
    Object.keys(o).forEach(function (k) { copia[k] = o[k]; });
    copia.tipoMensaje = o.requiereActualizacionRemota ? 'actualizacion_estatus' : 'alta_orden';
    copia.claveIdempotencia = o.folioOrden + ':' + (o.fechaEstatus || o.fechaGeneracion);
    return copia;
  }

  function enviar(url, cuerpo) {
    var ms = CFG.API.TIMEOUT_MS;
    if (CFG.API.MODO === 'simulada') {
      // API simulada: comprobamos que hay red real pidiendo un recurso sin caché.
      return fetchConTimeout(CFG.API.URL_PING + '?t=' + Date.now(), { cache: 'no-store' }, ms)
        .then(function (r) {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return { id: 'SIM-' + Date.now() };
        });
    }
    return fetchConTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify(cuerpo)
    }, ms).then(function (r) {
      if (!r.ok) throw new Error('El servidor respondió HTTP ' + r.status);
      return r.json().catch(function () { return {}; });
    });
  }

  /** Ejecuta fn sobre cada elemento EN SERIE (uno tras otro) con .then encadenados. */
  function enSerie(lista, fn) {
    return lista.reduce(function (cadena, item) {
      return cadena.then(function () { return fn(item); });
    }, Promise.resolve());
  }

  function procesarHallazgo(h, origen, resumen) {
    // Releer: otro contexto pudo haberlo enviado mientras tanto.
    return global.DB.obtener(S.OUTBOX, h.folioHallazgo).then(function (actual) {
      if (!actual || actual.estado === E.SINCRONIZADO) {
        resumen.omitidos++;
        return null;
      }
      return enviar(CFG.API.URL_HALLAZGOS, cuerpoHallazgo(actual))
        .then(function (resp) {
          return global.DB.marcarSincronizado(S.OUTBOX, actual.folioHallazgo, { origen: origen, idRemoto: resp && resp.id });
        })
        .then(function (cambio) {
          if (cambio) {
            resumen.hallazgos++;
            resumen.folios.push(actual.folioHallazgo);
            if (actual.requiereCuarentena) resumen.alertasRojas++;
          } else {
            resumen.omitidos++;
          }
        });
    });
  }

  function procesarOrden(o, origen, resumen) {
    return Promise.all([
      global.DB.obtener(S.TRATAMIENTOS, o.folioOrden),
      global.DB.obtener(S.OUTBOX, o.folioHallazgoOrigen)
    ]).then(function (r) {
      var actual = r[0];
      var hallazgo = r[1];
      if (!actual || actual.estado === E.SINCRONIZADO) {
        resumen.omitidos++;
        return null;
      }
      // Integridad referencial: la orden viaja DESPUÉS de su hallazgo de origen.
      if (!hallazgo || hallazgo.estado !== E.SINCRONIZADO) {
        resumen.omitidos++;
        return null;
      }
      return enviar(CFG.API.URL_TRATAMIENTOS, cuerpoOrden(actual))
        .then(function (resp) {
          return global.DB.marcarSincronizado(S.TRATAMIENTOS, actual.folioOrden, { origen: origen, idRemoto: resp && resp.id });
        })
        .then(function (cambio) {
          if (cambio) resumen.ordenes++;
        });
    });
  }

  function ejecutar(origen) {
    var resumen = { origen: origen, hallazgos: 0, ordenes: 0, omitidos: 0, alertasRojas: 0, folios: [], inicio: new Date().toISOString() };
    return global.DB.obtenerPendientes(S.OUTBOX)
      .then(function (lista) {
        return enSerie(lista, function (h) { return procesarHallazgo(h, origen, resumen); });
      })
      .then(function () { return global.DB.obtenerPendientes(S.TRATAMIENTOS); })
      .then(function (ordenes) {
        return enSerie(ordenes, function (o) { return procesarOrden(o, origen, resumen); });
      })
      .then(function () {
        resumen.fin = new Date().toISOString();
        return resumen;
      });
  }

  /**
   * Punto de entrada único. `origen` queda grabado en cada registro
   * ('background-sync', 'online-fallback', 'apertura-app', 'manual').
   * Si falla, la promesa se RECHAZA para que el navegador reprograme el evento sync.
   */
  function sincronizarTodo(origen) {
    if (promesaEnCurso) return promesaEnCurso;

    var nav = global.navigator;
    var p;
    if (nav && nav.locks && typeof nav.locks.request === 'function') {
      p = nav.locks.request(CFG.LOCK_SYNC, { ifAvailable: true }, function (lock) {
        if (!lock) {
          return { origen: origen, hallazgos: 0, ordenes: 0, omitidos: 0, folios: [], enCursoEnOtroContexto: true };
        }
        return ejecutar(origen);
      });
    } else {
      p = ejecutar(origen);
    }

    promesaEnCurso = p.then(function (r) {
      promesaEnCurso = null;
      return r;
    }, function (err) {
      promesaEnCurso = null;
      throw err;
    });
    return promesaEnCurso;
  }

  function contarPendientes() {
    return Promise.all([
      global.DB.obtenerPendientes(S.OUTBOX),
      global.DB.obtenerPendientes(S.TRATAMIENTOS)
    ]).then(function (r) {
      return { hallazgos: r[0].length, ordenes: r[1].length, total: r[0].length + r[1].length };
    });
  }

  global.SyncEngine = {
    sincronizarTodo: sincronizarTodo,
    contarPendientes: contarPendientes
  };
})(self);
