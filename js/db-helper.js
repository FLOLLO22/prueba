/*
 * db-helper.js – Mini-wrapper promisificado de IndexedDB (Integrante 2)
 * ----------------------------------------------------------------------
 * - Sin librerías externas; asincronía sólo con new Promise, .then, .catch y Promise.all.
 * - Toda operación se envuelve en `new Promise()` y se resuelve en
 *   `tx.oncomplete` (no en request.onsuccess) para garantizar que los datos
 *   ya están escritos en disco cuando la promesa se cumple.
 * - Se usa tanto en la página (<script>) como en el Service Worker
 *   (importScripts), por eso sólo depende de `self` e `indexedDB`.
 *
 * Object Stores:
 *   parcelas_productores  keyPath idParcela        índices: tipoCultivo
 *   catalogo_plagas       keyPath codigoPlaga      índices: cultivoAfectado
 *   outbox_hallazgos      keyPath folioHallazgo    índices: estado, idParcela, timestampCaptura
 *   bitacora_tratamientos keyPath folioOrden       índices: estado, folioHallazgoOrigen, estatusAplicacion
 *
 * Estados de sincronización: 'pendiente' | 'alerta_roja' | 'sincronizado'
 *   'alerta_roja' = pendiente con severidad crítica → se envía primero.
 */
(function (global) {
  'use strict';

  var CFG = global.AGRO_CONFIG;
  var S = CFG.STORES;
  var E = CFG.ESTADOS;

  // Campos de un hallazgo que RN-07 congela una vez sincronizado.
  var CAMPOS_PROTEGIDOS = ['coordenadasFoco', 'fotos', 'porcentajeAfectacion', 'nivelSeveridad',
    'codigoPlaga', 'idParcela', 'timestampCaptura', 'ubicacionManual', 'validacionParcela'];

  var conexion = null;          // IDBDatabase reutilizable
  var promesaApertura = null;   // evita abrir dos veces en paralelo

  function crearError(codigo, mensaje) {
    var err = new Error(mensaje);
    err.name = codigo === 'RN-07' ? 'RN07Error' : 'DBError';
    err.codigo = codigo;
    return err;
  }

  /* ---------------------- Apertura y migraciones ---------------------- */
  function abrirUnaVez() {
    return new Promise(function (resolve, reject) {
      if (!global.indexedDB) {
        reject(crearError('SIN_IDB', 'Este navegador no soporta IndexedDB.'));
        return;
      }
      var req = global.indexedDB.open(CFG.DB_NOMBRE, CFG.DB_VERSION);

      req.onupgradeneeded = function (evento) {
        var db = req.result;
        var versionAnterior = evento.oldVersion;
        // Migraciones incrementales: si mañana se sube a v2, se agrega un bloque `if (versionAnterior < 2)`.
        if (versionAnterior < 1) {
          var parcelas = db.createObjectStore(S.PARCELAS, { keyPath: 'idParcela' });
          parcelas.createIndex('tipoCultivo', 'tipoCultivo', { unique: false });

          var plagas = db.createObjectStore(S.PLAGAS, { keyPath: 'codigoPlaga' });
          plagas.createIndex('cultivoAfectado', 'cultivoAfectado', { unique: false });

          var outbox = db.createObjectStore(S.OUTBOX, { keyPath: 'folioHallazgo' });
          outbox.createIndex('estado', 'estado', { unique: false });
          outbox.createIndex('idParcela', 'idParcela', { unique: false });
          outbox.createIndex('timestampCaptura', 'timestampCaptura', { unique: false });

          var bitacora = db.createObjectStore(S.TRATAMIENTOS, { keyPath: 'folioOrden' });
          bitacora.createIndex('estado', 'estado', { unique: false });
          bitacora.createIndex('folioHallazgoOrigen', 'folioHallazgoOrigen', { unique: false });
          bitacora.createIndex('estatusAplicacion', 'estatusAplicacion', { unique: false });
        }
      };

      req.onsuccess = function () {
        var db = req.result;
        // Si otra pestaña/SW sube la versión, cerramos para no bloquearla.
        db.onversionchange = function () {
          db.close();
          conexion = null;
          promesaApertura = null;
        };
        resolve(db);
      };
      req.onerror = function () { reject(req.error || crearError('OPEN', 'No se pudo abrir IndexedDB')); };
      req.onblocked = function () {
        // Otra pestaña con versión vieja sigue abierta: se informa pero se espera.
        if (global.console) console.warn('[DB] Apertura bloqueada: cierre otras pestañas de AgroVigilante.');
      };
    });
  }

  function abrir() {
    if (conexion) return Promise.resolve(conexion);
    if (promesaApertura) return promesaApertura;
    promesaApertura = abrirUnaVez()
      .catch(function () {
        // Safari (iOS) ocasionalmente falla la primera apertura tras arrancar la app:
        // reintentamos una vez tras 150 ms antes de rendirnos.
        return new Promise(function (r) { setTimeout(r, 150); }).then(abrirUnaVez);
      })
      .then(function (db) {
        conexion = db;
        return db;
      })
      .catch(function (err) {
        promesaApertura = null;
        throw err;
      });
    return promesaApertura;
  }

  /* ------------------ Núcleo transaccional genérico ------------------ */
  /**
   * Ejecuta `trabajo(tx, ctx)` dentro de una transacción y resuelve en tx.oncomplete.
   * ctx.fijar(valor)  → valor con el que se resolverá la promesa.
   * ctx.abortar(err)  → aborta la transacción (rollback) y rechaza con err.
   */
  function transaccion(stores, modo, trabajo) {
    return abrir().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx;
        var resultado;
        var errorPropio = null;
        var terminado = false;

        function fallar() {
          if (terminado) return;
          terminado = true;
          var err = errorPropio || tx.error || crearError('TX', 'La transacción fue abortada.');
          if (err && err.name === 'QuotaExceededError') {
            err = crearError('CUOTA', 'Almacenamiento lleno: sincronice o libere espacio en Ajustes.');
          }
          reject(err);
        }

        try {
          tx = db.transaction(stores, modo);
        } catch (e) {
          reject(e);
          return;
        }

        tx.oncomplete = function () {
          if (terminado) return;
          terminado = true;
          resolve(resultado);
        };
        tx.onerror = fallar;
        tx.onabort = fallar;

        var ctx = {
          fijar: function (v) { resultado = v; },
          abortar: function (err) {
            errorPropio = err;
            try { tx.abort(); } catch (e) { fallar(); }
          }
        };
        try {
          trabajo(tx, ctx);
        } catch (e) {
          ctx.abortar(e);
        }
      });
    });
  }

  /* ---------------------- Operaciones genéricas ---------------------- */
  function obtener(store, clave) {
    return transaccion([store], 'readonly', function (tx, ctx) {
      var req = tx.objectStore(store).get(clave);
      req.onsuccess = function () { ctx.fijar(req.result || null); };
    });
  }

  function obtenerTodos(store) {
    return transaccion([store], 'readonly', function (tx, ctx) {
      var req = tx.objectStore(store).getAll();
      req.onsuccess = function () { ctx.fijar(req.result || []); };
    });
  }

  function obtenerPorIndice(store, indice, valor) {
    return transaccion([store], 'readonly', function (tx, ctx) {
      var req = tx.objectStore(store).index(indice).getAll(global.IDBKeyRange.only(valor));
      req.onsuccess = function () { ctx.fijar(req.result || []); };
    });
  }

  function contar(store) {
    return transaccion([store], 'readonly', function (tx, ctx) {
      var req = tx.objectStore(store).count();
      req.onsuccess = function () { ctx.fijar(req.result); };
    });
  }

  function verificarStoreLibre(store) {
    if (store === S.OUTBOX || store === S.TRATAMIENTOS) {
      throw crearError('API', 'Use las funciones específicas para "' + store + '" (protegen RN-07).');
    }
  }

  /** put genérico: SOLO para catálogos (parcelas y plagas). */
  function guardar(store, objeto) {
    try { verificarStoreLibre(store); } catch (e) { return Promise.reject(e); }
    return transaccion([store], 'readwrite', function (tx, ctx) {
      tx.objectStore(store).put(objeto);
      ctx.fijar(objeto);
    });
  }

  /** put masivo en UNA transacción (todo o nada). */
  function guardarVarios(store, lista) {
    try { verificarStoreLibre(store); } catch (e) { return Promise.reject(e); }
    return transaccion([store], 'readwrite', function (tx, ctx) {
      var os = tx.objectStore(store);
      lista.forEach(function (o) { os.put(o); });
      ctx.fijar(lista.length);
    });
  }

  function eliminar(store, clave) {
    try { verificarStoreLibre(store); } catch (e) { return Promise.reject(e); }
    return transaccion([store], 'readwrite', function (tx) {
      tx.objectStore(store).delete(clave);
    });
  }

  /* ------------- Operaciones de negocio (Outbox multi-store) ------------- */

  /**
   * Encolado dual atómico: guarda el hallazgo en outbox_hallazgos y, si existe,
   * su OrdenTratamiento en bitacora_tratamientos dentro de LA MISMA transacción.
   * Si cualquiera falla (p.ej. cuota llena) no queda ninguno guardado.
   */
  function guardarHallazgoConOrden(hallazgo, orden) {
    return transaccion([S.OUTBOX, S.TRATAMIENTOS], 'readwrite', function (tx, ctx) {
      var outbox = tx.objectStore(S.OUTBOX);
      var existe = outbox.get(hallazgo.folioHallazgo);
      existe.onsuccess = function () {
        if (existe.result) {
          ctx.abortar(crearError('DUPLICADO', 'Ya existe un hallazgo con folio ' + hallazgo.folioHallazgo));
          return;
        }
        outbox.add(hallazgo);
        if (orden) tx.objectStore(S.TRATAMIENTOS).add(orden);
        ctx.fijar({ hallazgo: hallazgo, orden: orden || null });
      };
    });
  }

  /**
   * Reemplaza un hallazgo que AÚN está pendiente (edición permitida) y su orden.
   * RN-07: si el registro en disco ya está 'sincronizado' se aborta la transacción.
   * La verificación se hace dentro de la transacción leyendo el valor real de disco,
   * así no puede saltarse manipulando la interfaz.
   */
  function reemplazarHallazgoPendiente(hallazgoNuevo, ordenNueva) {
    return transaccion([S.OUTBOX, S.TRATAMIENTOS], 'readwrite', function (tx, ctx) {
      var outbox = tx.objectStore(S.OUTBOX);
      var bitacora = tx.objectStore(S.TRATAMIENTOS);
      var req = outbox.get(hallazgoNuevo.folioHallazgo);
      req.onsuccess = function () {
        var actual = req.result;
        if (!actual) {
          ctx.abortar(crearError('NO_EXISTE', 'El hallazgo no existe.'));
          return;
        }
        if (actual.estado === E.SINCRONIZADO) {
          ctx.abortar(crearError('RN-07', 'RN-07: el hallazgo ' + actual.folioHallazgo +
            ' ya fue sincronizado; coordenadas, fotos y porcentajes están bloqueados.'));
          return;
        }
        // Lo que nunca cambia aunque esté pendiente: folio, captura, fotos y GPS originales.
        hallazgoNuevo.timestampCaptura = actual.timestampCaptura;
        hallazgoNuevo.fotos = actual.fotos;
        hallazgoNuevo.coordenadasFoco = actual.coordenadasFoco;
        hallazgoNuevo.ubicacionManual = actual.ubicacionManual;
        outbox.put(hallazgoNuevo);

        // Se reemplazan las órdenes ligadas (siguen pendientes porque el hallazgo lo está).
        var reqOrdenes = bitacora.index('folioHallazgoOrigen').getAll(global.IDBKeyRange.only(actual.folioHallazgo));
        reqOrdenes.onsuccess = function () {
          (reqOrdenes.result || []).forEach(function (o) {
            if (ordenNueva && o.folioOrden === ordenNueva.folioOrden) {
              // Conservar el avance de campo ya registrado sobre la orden.
              ordenNueva.estatusAplicacion = o.estatusAplicacion;
              ordenNueva.fechaGeneracion = o.fechaGeneracion;
            }
            if (o.estado !== E.SINCRONIZADO) bitacora.delete(o.folioOrden);
          });
          if (ordenNueva) bitacora.put(ordenNueva);
          ctx.fijar({ hallazgo: hallazgoNuevo, orden: ordenNueva || null });
        };
      };
    });
  }

  /** Elimina un hallazgo pendiente y sus órdenes. Prohibido si ya se sincronizó (RN-07). */
  function eliminarHallazgoPendiente(folio) {
    return transaccion([S.OUTBOX, S.TRATAMIENTOS], 'readwrite', function (tx, ctx) {
      var outbox = tx.objectStore(S.OUTBOX);
      var bitacora = tx.objectStore(S.TRATAMIENTOS);
      var req = outbox.get(folio);
      req.onsuccess = function () {
        if (!req.result) return;
        if (req.result.estado === E.SINCRONIZADO) {
          ctx.abortar(crearError('RN-07', 'RN-07: un hallazgo sincronizado no puede eliminarse.'));
          return;
        }
        outbox.delete(folio);
        var reqO = bitacora.index('folioHallazgoOrigen').getAll(global.IDBKeyRange.only(folio));
        reqO.onsuccess = function () {
          (reqO.result || []).forEach(function (o) { bitacora.delete(o.folioOrden); });
        };
      };
    });
  }

  /**
   * RN-07: único campo editable después de sincronizar → estatusAplicacion.
   * Se vuelve a marcar la orden como 'pendiente' para que el cambio de estatus viaje al servidor.
   */
  var ESTATUS_VALIDOS = ['pendiente_aplicar', 'en_aplicacion', 'aplicado'];
  function actualizarEstatusAplicacion(folioOrden, nuevoEstatus) {
    if (ESTATUS_VALIDOS.indexOf(nuevoEstatus) === -1) {
      return Promise.reject(crearError('VALOR', 'Estatus de aplicación inválido: ' + nuevoEstatus));
    }
    return transaccion([S.TRATAMIENTOS], 'readwrite', function (tx, ctx) {
      var os = tx.objectStore(S.TRATAMIENTOS);
      var req = os.get(folioOrden);
      req.onsuccess = function () {
        var orden = req.result;
        if (!orden) {
          ctx.abortar(crearError('NO_EXISTE', 'La orden no existe.'));
          return;
        }
        // Copia con SÓLO el campo permitido modificado.
        orden.estatusAplicacion = nuevoEstatus;
        orden.fechaEstatus = new Date().toISOString();
        if (orden.estado === E.SINCRONIZADO) {
          orden.estado = E.PENDIENTE;
          orden.requiereActualizacionRemota = true;
        }
        os.put(orden);
        ctx.fijar(orden);
      };
    });
  }

  /**
   * Lista de registros por enviar: 'alerta_roja' primero, luego 'pendiente',
   * y dentro de cada grupo el más antiguo primero (orden de captura).
   */
  function obtenerPendientes(store) {
    return transaccion([store], 'readonly', function (tx, ctx) {
      var indice = tx.objectStore(store).index('estado');
      var rojas = indice.getAll(global.IDBKeyRange.only(E.ALERTA_ROJA));
      var normales = indice.getAll(global.IDBKeyRange.only(E.PENDIENTE));
      var listos = 0;
      function unir() {
        listos++;
        if (listos < 2) return;
        var porFecha = function (a, b) {
          return String(a.timestampCaptura || a.fechaGeneracion).localeCompare(String(b.timestampCaptura || b.fechaGeneracion));
        };
        ctx.fijar((rojas.result || []).sort(porFecha).concat((normales.result || []).sort(porFecha)));
      }
      rojas.onsuccess = unir;
      normales.onsuccess = unir;
    });
  }

  /**
   * Transición pendiente → sincronizado. Relee el registro dentro de la transacción:
   * si otro proceso ya lo marcó, no hace nada (idempotente).
   * Sólo toca metadatos de sincronización, nunca datos de negocio.
   */
  function marcarSincronizado(store, clave, meta) {
    return transaccion([store], 'readwrite', function (tx, ctx) {
      var os = tx.objectStore(store);
      var req = os.get(clave);
      req.onsuccess = function () {
        var reg = req.result;
        if (!reg || reg.estado === E.SINCRONIZADO) {
          ctx.fijar(false);
          return;
        }
        reg.estado = E.SINCRONIZADO;
        reg.fechaSincronizacion = new Date().toISOString();
        reg.sincronizadoPor = meta && meta.origen ? meta.origen : 'desconocido';
        if (meta && meta.idRemoto !== undefined) reg.idRemoto = meta.idRemoto;
        reg.requiereActualizacionRemota = false;
        os.put(reg);
        ctx.fijar(true);
      };
    });
  }

  global.DB = {
    abrir: abrir,
    obtener: obtener,
    obtenerTodos: obtenerTodos,
    obtenerPorIndice: obtenerPorIndice,
    contar: contar,
    guardar: guardar,
    guardarVarios: guardarVarios,
    eliminar: eliminar,
    guardarHallazgoConOrden: guardarHallazgoConOrden,
    reemplazarHallazgoPendiente: reemplazarHallazgoPendiente,
    eliminarHallazgoPendiente: eliminarHallazgoPendiente,
    actualizarEstatusAplicacion: actualizarEstatusAplicacion,
    obtenerPendientes: obtenerPendientes,
    marcarSincronizado: marcarSincronizado,
    CAMPOS_PROTEGIDOS: CAMPOS_PROTEGIDOS,
    ESTATUS_APLICACION: ESTATUS_VALIDOS
  };
})(self);
