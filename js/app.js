/*
 * app.js – Orquestador de la interfaz
 * ------------------------------------
 * Une los módulos: DB (IndexedDB), GeoHelper, CameraHelper, Reglas, Tablero,
 * InstallHelper y SyncEngine. 100% Vanilla JS: asincronía sólo con new Promise/then/catch.
 */
(function (global) {
  'use strict';

  var CFG = global.AGRO_CONFIG;
  var S = CFG.STORES;
  var UI = global.UI;
  var $ = UI.$;
  var $$ = UI.$$;
  var esc = UI.esc;

  var tieneSyncManager = 'serviceWorker' in navigator && 'SyncManager' in global;

  var estado = {
    parcelas: [],
    plagas: [],
    tecnicos: [],
    tecnico: null,
    borrador: null,
    vigilanciaGps: null,
    tipoFotoActual: null,
    urlsMiniaturas: [],
    vistaActual: null,
    alertaCriticaMostrada: false
  };

  /* =============================== Utilidades =============================== */
  function leerLocal(clave, defecto) {
    try {
      var v = global.localStorage.getItem(clave);
      return v === null ? defecto : JSON.parse(v);
    } catch (e) { return defecto; }
  }
  function guardarLocal(clave, valor) {
    try { global.localStorage.setItem(clave, JSON.stringify(valor)); } catch (e) { /* modo privado */ }
  }

  function bufferAUrl(foto) {
    var url = URL.createObjectURL(new Blob([foto.datos], { type: foto.mime }));
    return url;
  }

  function buscar(lista, campo, valor) {
    for (var i = 0; i < lista.length; i++) if (lista[i][campo] === valor) return lista[i];
    return null;
  }

  function nuevoBorrador() {
    return {
      ubicacion: null,
      focoColindanteConfirmado: false,
      fotos: [],
      porcentajeAfectacion: null,
      areaModo: 'parcela',
      hectareasAfectadas: null,
      observaciones: ''
    };
  }

  /* ============================ Service Worker ============================ */
  function registrarServiceWorker() {
    if (!('serviceWorker' in navigator)) {
      UI.toast('Este navegador no soporta Service Workers: no funcionará sin conexión.', 'error', 6000);
      return Promise.resolve(null);
    }
    navigator.serviceWorker.addEventListener('message', manejarMensajeSW);
    if (navigator.serviceWorker.startMessages) navigator.serviceWorker.startMessages();
    return navigator.serviceWorker.register('./sw.js', { scope: './' })
      .then(function (reg) { return reg; })
      .catch(function (err) {
        console.error('[SW] Registro fallido', err);
        UI.toast('No se pudo registrar el Service Worker: ' + err.message, 'error', 6000);
        return null;
      });
  }

  /* ======================== Sincronización (Integrante 3) ======================== */
  function configurarSincronizacion() {
    if (tieneSyncManager) {
      // Chrome/Edge/Android: el SW recibirá el evento `sync` al volver la red,
      // incluso con la app cerrada. NO se registra el listener `online` → sin duplicados.
      return;
    }
    // Safari/iOS y Firefox: no existe SyncManager → respaldo controlado con `online`.
    global.addEventListener('online', function () {
      solicitarSync('online-fallback');
    });
    // iOS no siempre emite `online` si la app estaba en segundo plano: al volver a
    // primer plano se revisa si hay red y pendientes.
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && navigator.onLine) {
        global.SyncEngine.contarPendientes().then(function (c) {
          if (c.total > 0) solicitarSync('regreso-primer-plano');
        });
      }
    });
  }

  function pedirSyncAlSW(reg, origen) {
    var sw = (reg && reg.active) || navigator.serviceWorker.controller;
    if (sw) {
      sw.postMessage({ tipo: 'SINCRONIZAR_AHORA', origen: origen });
      return Promise.resolve('mensaje-sw');
    }
    // Sin SW activo (primer arranque): la página ejecuta el motor directamente.
    manejarMensajeSW({ data: { tipo: 'SYNC_INICIO', origen: origen } });
    return global.SyncEngine.sincronizarTodo(origen)
      .then(function (r) { manejarMensajeSW({ data: { tipo: 'SYNC_COMPLETADO', resumen: r } }); return 'pagina'; })
      .catch(function (e) { manejarMensajeSW({ data: { tipo: 'SYNC_ERROR', origen: origen, mensaje: e.message } }); return 'error'; });
  }

  /**
   * Punto único para pedir sincronización desde la interfaz.
   * - Con SyncManager: registra la etiqueta (el navegador decide cuándo hay red).
   * - Sin SyncManager: sólo si hay red, se le pide al SW por mensaje.
   */
  function solicitarSync(origen) {
    if (!('serviceWorker' in navigator)) {
      return navigator.onLine ? global.SyncEngine.sincronizarTodo(origen) : Promise.resolve('sin-red');
    }
    return navigator.serviceWorker.ready.then(function (reg) {
      if (tieneSyncManager && reg.sync) {
        return reg.sync.register(CFG.SYNC_TAG)
          .then(function () { return 'background-sync-registrado'; })
          .catch(function () {
            // Background Sync bloqueado en ajustes del sitio → respaldo por mensaje.
            return navigator.onLine ? pedirSyncAlSW(reg, origen) : 'sin-red';
          });
      }
      if (!navigator.onLine) return 'esperando-online';
      return pedirSyncAlSW(reg, origen);
    });
  }

  var NOMBRES_ORIGEN = {
    'background-sync': 'Background Sync',
    'online-fallback': 'respaldo online (iOS/Safari)',
    'regreso-primer-plano': 'al volver a la app',
    'apertura-app': 'al abrir la app',
    'manual': 'manual',
    'nuevo-hallazgo': 'al guardar'
  };

  function manejarMensajeSW(evento) {
    var d = evento.data || {};
    if (d.tipo === 'SYNC_INICIO') {
      $('#indicador-red').textContent = '⟳ Enviando…';
    } else if (d.tipo === 'SYNC_COMPLETADO') {
      var r = d.resumen || {};
      actualizarIndicadorRed();
      if (r.hallazgos + r.ordenes > 0) {
        UI.toast('✔ Sincronizados ' + r.hallazgos + ' hallazgo(s) y ' + r.ordenes + ' orden(es) · vía ' +
          (NOMBRES_ORIGEN[r.origen] || r.origen), 'ok', 5500);
      }
      refrescarDatosVisibles();
    } else if (d.tipo === 'SYNC_ERROR') {
      actualizarIndicadorRed();
      if (navigator.onLine) UI.toast('No se pudo sincronizar: ' + d.mensaje + '. Se reintentará.', 'error', 5000);
    }
  }

  /* ============================ Red e indicadores ============================ */
  function actualizarIndicadorRed() {
    var ind = $('#indicador-red');
    if (navigator.onLine) {
      ind.textContent = '● En línea';
      ind.classList.remove('offline');
    } else {
      ind.textContent = '✈ Sin señal';
      ind.classList.add('offline');
    }
  }

  function actualizarContadores() {
    return global.SyncEngine.contarPendientes().then(function (c) {
      var b = $('#btn-pendientes');
      b.hidden = c.total === 0;
      b.textContent = '⇪ ' + c.total;
      b.setAttribute('aria-label', c.total + ' registros pendientes por sincronizar');
      return c;
    }).catch(function () { return { total: 0 }; });
  }

  function refrescarDatosVisibles() {
    actualizarContadores();
    if (estado.vistaActual === 'reportes') renderReportes();
    if (estado.vistaActual === 'inicio') renderTablero();
    if (estado.vistaActual === 'ajustes') renderAjustesSync();
  }

  /* ============================== Catálogos ============================== */
  function pedirJSON(url) {
    return fetch(url).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
  }

  /**
   * Parcelas y plagas: red/Cache API (Cache First TTL en el SW) → se copian a IndexedDB.
   * Si no hay red ni caché, se usa lo que ya exista en IndexedDB.
   */
  function cargarCatalogos() {
    var pParcelas = pedirJSON('./data/parcelas.json')
      .then(function (d) { return global.DB.guardarVarios(S.PARCELAS, d.parcelas); })
      .catch(function () { return null; })
      .then(function () { return global.DB.obtenerTodos(S.PARCELAS); });

    var pPlagas = pedirJSON('./data/plagas.json')
      .then(function (d) { return global.DB.guardarVarios(S.PLAGAS, d.plagas); })
      .catch(function () { return null; })
      .then(function () { return global.DB.obtenerTodos(S.PLAGAS); });

    var pTecnicos = pedirJSON('./data/tecnicos.json')
      .then(function (d) { return d.tecnicos; })
      .catch(function () { return []; });

    return Promise.all([pParcelas, pPlagas, pTecnicos]).then(function (r) {
      estado.parcelas = r[0].sort(function (a, b) { return a.idParcela.localeCompare(b.idParcela); });
      estado.plagas = r[1].sort(function (a, b) { return a.codigoPlaga.localeCompare(b.codigoPlaga); });
      estado.tecnicos = r[2];
      if (!estado.tecnicos.length && estado.tecnico) estado.tecnicos = [estado.tecnico];
    });
  }

  /** Precarga las imágenes de referencia. completa=false → sólo las 12 principales. */
  function descargarGuia(completa) {
    var urls = [];
    if (completa) {
      // Primero las galerías y AL FINAL las principales: con FIFO, las primeras en
      // entrar son las primeras en salir, así sobreviven las imágenes principales.
      estado.plagas.forEach(function (p) { urls = urls.concat(p.galeria || []); });
    }
    estado.plagas.forEach(function (p) { urls.push(p.imagenReferenciaUrl); });
    return urls.reduce(function (cadena, url) {
      return cadena.then(function (ok) {
        return fetch(url).then(function (r) { return ok + (r.ok ? 1 : 0); }).catch(function () { return ok; });
      });
    }, Promise.resolve(0)).then(function (ok) { return { solicitadas: urls.length, ok: ok }; });
  }

  /* ================================ Navegación ================================ */
  var VISTAS = ['inicio', 'nuevo', 'guia', 'reportes', 'ajustes'];

  function navegar() {
    var vista = (global.location.hash || '#inicio').slice(1);
    if (VISTAS.indexOf(vista) === -1) vista = 'inicio';
    if (estado.vistaActual === 'nuevo' && vista !== 'nuevo') liberarHardware();
    estado.vistaActual = vista;
    VISTAS.forEach(function (v) { $('#vista-' + v).hidden = v !== vista; });
    $$('.nav-inferior a').forEach(function (a) {
      var activa = a.getAttribute('data-vista') === vista;
      a.classList.toggle('activa', activa);
      if (activa) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    });
    global.scrollTo(0, 0);
    if (vista === 'inicio') { renderTablero(); cargarBoletines(); }
    if (vista === 'nuevo') prepararFormulario();
    if (vista === 'guia') renderGuia();
    if (vista === 'reportes') renderReportes();
    if (vista === 'ajustes') renderAjustes();
  }

  function liberarHardware() {
    if (estado.vigilanciaGps) {
      estado.vigilanciaGps.cancelar();
      estado.vigilanciaGps = null;
    }
    global.CameraHelper.detener();
    $('#modal-camara').hidden = true;
  }

  /* ================================ Técnico ================================ */
  function aplicarTecnico() {
    var t = estado.tecnico;
    $('#txt-tecnico').textContent = t ? t.nombreCompleto + ' · ' + t.zonaAsignada : 'Sin técnico seleccionado';
  }

  /* ============================ Tablero y boletines ============================ */
  function renderTablero() {
    return Promise.all([global.DB.obtenerTodos(S.OUTBOX), global.DB.obtenerTodos(S.TRATAMIENTOS)]).then(function (r) {
      var resumen = global.Tablero.calcularResumen(r[0], r[1]);
      global.Tablero.render($('#tablero-resumen'), resumen);
      poblarCroquis(r[0]);
    });
  }

  function poblarCroquis(hallazgos) {
    var sel = $('#sel-croquis');
    var previo = sel.value;
    var conFocos = {};
    hallazgos.forEach(function (h) { if (h.coordenadasFoco) conFocos[h.idParcela] = (conFocos[h.idParcela] || 0) + 1; });
    var ordenadas = estado.parcelas.slice().sort(function (a, b) { return (conFocos[b.idParcela] || 0) - (conFocos[a.idParcela] || 0); });
    sel.innerHTML = ordenadas.map(function (p) {
      return '<option value="' + esc(p.idParcela) + '">' + esc(p.nombrePredio) + ' (' + (conFocos[p.idParcela] || 0) + ' focos)</option>';
    }).join('');
    if (previo && buscar(estado.parcelas, 'idParcela', previo)) sel.value = previo;
    sel.onchange = function () { dibujarCroquis(hallazgos); };
    dibujarCroquis(hallazgos);
  }

  function dibujarCroquis(hallazgos) {
    var p = buscar(estado.parcelas, 'idParcela', $('#sel-croquis').value);
    global.Tablero.dibujarCroquis($('#canvas-croquis'), p, hallazgos);
  }

  /** Network First (lo resuelve el SW). La cabecera x-sw-origen indica red o caché. */
  function cargarBoletines() {
    var info = $('#boletines-origen');
    info.textContent = 'Consultando…';
    return fetch('./data/boletines.json')
      .then(function (r) {
        var origen = r.headers.get('x-sw-origen') || 'red';
        var ts = parseInt(r.headers.get('x-sw-timestamp') || '0', 10);
        if (!r.ok) throw new Error('sin datos');
        return r.json().then(function (d) { return { datos: d, origen: origen, ts: ts }; });
      })
      .then(function (res) {
        info.textContent = res.origen === 'cache'
          ? '⚠ Sin conexión: mostrando la última copia guardada (' + (res.ts ? UI.fecha(new Date(res.ts).toISOString()) : 'fecha desconocida') + ').'
          : '✔ Actualizado desde la red · emitido ' + UI.fecha(res.datos.generadoEn) + '.';
        $('#lista-boletines').innerHTML = res.datos.boletines.map(function (b) {
          return '<article class="boletin nivel-' + esc(b.nivel) + '"><div class="linea">' + UI.chipSeveridad(b.nivel) +
            ' <strong>' + esc(b.titulo) + '</strong></div><p>' + esc(b.mensaje) + '</p><p class="nota">' +
            esc(b.zona) + ' · ' + esc(UI.cultivo(b.cultivo)) + ' · ' + esc(b.fecha) + ' · ' + esc(b.id) + '</p></article>';
        }).join('');
      })
      .catch(function () {
        info.textContent = 'Sin conexión y sin boletines guardados todavía.';
        $('#lista-boletines').innerHTML = '';
      });
  }

  /* ================================ Guía visual ================================ */
  function renderGuia() {
    var cultivo = $('#filtro-cultivo').value;
    var texto = $('#filtro-texto').value.trim().toLowerCase();
    var lista = estado.plagas.filter(function (p) {
      if (cultivo && p.cultivoAfectado !== cultivo) return false;
      if (texto && (p.nombreComun + ' ' + p.nombreCientifico + ' ' + p.codigoPlaga).toLowerCase().indexOf(texto) === -1) return false;
      return true;
    });
    $('#estado-guia').textContent = estado.plagas.length
      ? lista.length + ' de ' + estado.plagas.length + ' plagas · disponible sin conexión'
      : 'El catálogo aún no se ha descargado. Conéctate una vez para guardarlo.';
    $('#lista-plagas').innerHTML = lista.map(function (p) {
      return '<article class="ficha-plaga">' +
        '<img src="' + esc(p.imagenReferenciaUrl) + '" alt="Síntoma de ' + esc(p.nombreComun) + '" width="480" height="320">' +
        '<div class="contenido"><h3>' + esc(p.nombreComun) + '</h3>' +
        '<p class="cientifico">' + esc(p.nombreCientifico) + '</p>' +
        (p.esCuarentenaria ? '<span class="chip chip-cuarentena">CUARENTENARIA</span> ' : '') +
        '<span class="chip">' + esc(UI.cultivo(p.cultivoAfectado)) + '</span>' +
        '<dl><dt>Código</dt><dd>' + esc(p.codigoPlaga) + '</dd><dt>Insumo</dt><dd>' + esc(p.insumoRecomendado) + '</dd>' +
        '<dt>Dosis</dt><dd>' + p.dosisPorHectarea + ' ' + esc(p.unidadDosis) + '/ha</dd></dl>' +
        '<button type="button" class="btn btn-secundario btn-chico" data-plaga="' + esc(p.codigoPlaga) + '">Ver síntomas</button>' +
        '</div></article>';
    }).join('');
    $$('#lista-plagas button[data-plaga]').forEach(function (b) {
      b.addEventListener('click', function () { verPlaga(b.getAttribute('data-plaga')); });
    });
  }

  function verPlaga(codigo) {
    var p = buscar(estado.plagas, 'codigoPlaga', codigo);
    if (!p) return;
    var imgs = [p.imagenReferenciaUrl].concat(p.galeria || []);
    UI.modal({
      titulo: p.nombreComun,
      html: '<p class="cientifico"><em>' + esc(p.nombreCientifico) + '</em> · ' + esc(UI.cultivo(p.cultivoAfectado)) + '</p>' +
        (p.esCuarentenaria ? '<p class="errores">Plaga CUARENTENARIA: cualquier hallazgo se clasifica como CRÍTICO y genera alerta roja.</p>' : '') +
        '<div class="galeria">' + imgs.map(function (u) { return '<img src="' + esc(u) + '" alt="Referencia visual de ' + esc(p.nombreComun) + '">'; }).join('') + '</div>' +
        '<h4>Síntomas</h4><p>' + esc(p.sintomas) + '</p>' +
        '<h4>Control recomendado</h4><p>' + esc(p.insumoRecomendado) + ' — <strong>' + p.dosisPorHectarea + ' ' + esc(p.unidadDosis) + '/ha</strong></p>',
      botones: [{ texto: 'Cerrar', valor: true, clase: 'btn-primario' }]
    });
  }

  /* ============================ Formulario de hallazgo ============================ */
  function prepararFormulario() {
    $('#aviso-tecnico').hidden = !!estado.tecnico;
    if (!estado.borrador) reiniciarFormulario();
  }

  function poblarSelectParcelas() {
    var sel = $('#sel-parcela');
    var previo = sel.value;
    var grupos = {};
    estado.parcelas.forEach(function (p) { (grupos[p.tipoCultivo] = grupos[p.tipoCultivo] || []).push(p); });
    sel.innerHTML = '<option value="">— Selecciona la parcela —</option>' + Object.keys(grupos).map(function (c) {
      return '<optgroup label="' + esc(UI.cultivo(c)) + '">' + grupos[c].map(function (p) {
        return '<option value="' + esc(p.idParcela) + '">' + esc(p.idParcela + ' · ' + p.nombrePredio) + '</option>';
      }).join('') + '</optgroup>';
    }).join('');
    if (previo && buscar(estado.parcelas, 'idParcela', previo)) sel.value = previo;
  }

  function parcelaSeleccionada() { return buscar(estado.parcelas, 'idParcela', $('#sel-parcela').value); }
  function plagaSeleccionada() { return buscar(estado.plagas, 'codigoPlaga', $('#sel-plaga').value); }

  function alCambiarParcela() {
    var p = parcelaSeleccionada();
    var info = $('#info-parcela');
    var selPlaga = $('#sel-plaga');
    if (!p) {
      info.hidden = true;
      selPlaga.disabled = true;
      selPlaga.innerHTML = '<option value="">Primero elige la parcela</option>';
      $('#ref-plaga').hidden = true;
      evaluarPredio();
      actualizarEvaluacion();
      return;
    }
    info.hidden = false;
    info.innerHTML = '<dl><dt>Productor</dt><dd>' + esc(p.productorTitular) + '</dd>' +
      '<dt>Cultivo</dt><dd>' + esc(UI.cultivo(p.tipoCultivo)) + '</dd>' +
      '<dt>Superficie</dt><dd>' + p.superficieHectareas + ' ha</dd>' +
      '<dt>Centroide</dt><dd>' + p.latitudCentro.toFixed(5) + ', ' + p.longitudCentro.toFixed(5) + ' (radio ' + p.radioMaxMetros + ' m)</dd>' +
      '<dt>Ubicación</dt><dd>' + esc(p.municipio + ', ' + p.entidad) + '</dd></dl>';
    var candidatas = estado.plagas.filter(function (pl) { return pl.cultivoAfectado === p.tipoCultivo; });
    var previa = selPlaga.value;
    selPlaga.disabled = false;
    selPlaga.innerHTML = '<option value="">— Selecciona la plaga —</option>' + candidatas.map(function (pl) {
      return '<option value="' + esc(pl.codigoPlaga) + '">' + esc(pl.nombreComun) + (pl.esCuarentenaria ? ' ⚠ CUARENTENARIA' : '') + '</option>';
    }).join('');
    if (previa && buscar(candidatas, 'codigoPlaga', previa)) selPlaga.value = previa;
    alCambiarPlaga();
    evaluarPredio();
  }

  function alCambiarPlaga() {
    var pl = plagaSeleccionada();
    var ref = $('#ref-plaga');
    estado.alertaCriticaMostrada = false;
    if (!pl) {
      ref.hidden = true;
      actualizarEvaluacion();
      return;
    }
    ref.hidden = false;
    ref.innerHTML = '<img src="' + esc(pl.imagenReferenciaUrl) + '" alt="Referencia de ' + esc(pl.nombreComun) + '">' +
      '<div><strong>' + esc(pl.nombreComun) + '</strong> <em>(' + esc(pl.nombreCientifico) + ')</em>' +
      (pl.esCuarentenaria ? '<p><span class="chip chip-cuarentena">CUARENTENARIA → CRÍTICO</span></p>' : '') +
      '<p>' + esc(pl.sintomas) + '</p>' +
      '<button type="button" class="btn btn-secundario btn-chico" id="btn-ver-guia">Ver guía visual</button></div>';
    $('#btn-ver-guia').addEventListener('click', function () { verPlaga(pl.codigoPlaga); });
    actualizarEvaluacion();
  }

  /* -------------------------- RN-01: GPS -------------------------- */
  function mostrarPrePermisoGPS() {
    return UI.prePermiso({
      icono: '📍',
      titulo: 'Ubicación del foco de plaga',
      proposito: 'AgroVigilante necesita tu ubicación GPS para registrar el punto exacto del brote y guiar después a la cuadrilla de fumigación.',
      detalles: [
        'Sólo se lee al pulsar el botón, nunca en segundo plano.',
        'Funciona sin internet: el GPS usa satélites, no datos móviles.',
        'Se exige precisión ≤ 25 m; si no se logra podrás esperar o usar el Plan B manual.'
      ]
    });
  }

  function pintarLecturaGPS(l, clase, extra) {
    var caja = $('#estado-gps');
    caja.className = 'estado-gps ' + clase;
    caja.innerHTML = '<div class="precision-grande">± ' + l.precisionMetros + ' m</div>' +
      '<div class="codigo">' + l.lat.toFixed(6) + ', ' + l.lng.toFixed(6) + '<br>' +
      global.GeoHelper.aDMS(l.lat, true) + ' ' + global.GeoHelper.aDMS(l.lng, false) + '</div>' + (extra || '');
  }

  function procesarLectura(l) {
    estado.borrador.ubicacion = { metodo: 'gps', lectura: l, confirmadaBajaPrecision: false };
    $('#plan-b').hidden = true;
    var ev = global.GeoHelper.evaluarPrecision(l);
    if (ev.aceptable) {
      pintarLecturaGPS(l, 'ok', '<p><span class="chip chip-ok">✔ Precisión aceptada (≤ ' + ev.umbral + ' m)</span></p>');
      $('#acciones-precision').hidden = true;
    } else {
      pintarLecturaGPS(l, 'advertencia', '<p><strong>⚠ RN-01:</strong> precisión mayor a ' + ev.umbral +
        ' m. Espera la estabilización satelital (cielo abierto, lejos de árboles) o confirma la lectura con la bandera <code>baja_precision_gps</code>.' +
        (global.GeoHelper.esIOS() ? '<br><small>En iPhone verifica que "Ubicación exacta" esté activada para esta app.</small>' : '') + '</p>');
      $('#acciones-precision').hidden = false;
    }
    evaluarPredio();
  }

  function capturarGPS() {
    var btn = $('#btn-gps');
    global.GeoHelper.capturarConPrePermiso(function () {
      return mostrarPrePermisoGPS().then(function (ok) {
        if (ok) {
          btn.disabled = true;
          btn.textContent = '🛰 Buscando satélites…';
          var caja = $('#estado-gps');
          caja.className = 'estado-gps';
          caja.textContent = 'Obteniendo posición en alta precisión… (hasta 20 s)';
        }
        return ok;
      });
    })
      .then(procesarLectura)
      .catch(function (err) {
        if (err && err.code === -1) return;
        // RN-01: GPS falló por completo → Plan B manual automático.
        var caja = $('#estado-gps');
        caja.className = 'estado-gps error';
        caja.innerHTML = '<strong>GPS no disponible.</strong> ' + esc(global.GeoHelper.describirError(err)) +
          '<br>Se activó el <strong>Plan B manual</strong>: indica surco y cuadrante.';
        activarPlanB();
      })
      .then(function () {
        btn.disabled = false;
        btn.textContent = '📍 Capturar ubicación GPS';
      });
  }

  function esperarEstabilizacion() {
    var btn = $('#btn-esperar-gps');
    if (estado.vigilanciaGps) {
      estado.vigilanciaGps.cancelar();
      return;
    }
    btn.textContent = '⏹ Detener espera';
    var segundos = Math.round(CFG.GPS.ESPERA_ESTABILIZACION_MS / 1000);
    estado.vigilanciaGps = global.GeoHelper.esperarPrecision({
      onLectura: function (l, mejor) {
        pintarLecturaGPS(mejor, 'advertencia', '<p>Estabilizando… última lectura ± ' + l.precisionMetros + ' m (máx. ' + segundos + ' s)</p>');
      }
    });
    estado.vigilanciaGps.promesa
      .then(function (r) {
        procesarLectura(r.lectura);
        if (r.alcanzada) UI.toast('Precisión alcanzada: ± ' + r.lectura.precisionMetros + ' m', 'ok');
      })
      .catch(function (err) {
        UI.toast(global.GeoHelper.describirError(err), 'error');
      })
      .then(function () {
        estado.vigilanciaGps = null;
        btn.textContent = '⏳ Esperar estabilización';
      });
  }

  function aceptarBajaPrecision() {
    var u = estado.borrador.ubicacion;
    if (!u || !u.lectura) return;
    UI.confirmar('Confirmar lectura de baja precisión',
      '<p>La lectura tiene un margen de <strong>± ' + u.lectura.precisionMetros + ' m</strong>. El reporte se guardará con la bandera <code>baja_precision_gps</code> y no se validará la pertenencia al predio (RN-02).</p>',
      'Usar esta lectura', 'btn-advertencia')
      .then(function (ok) {
        if (!ok) return;
        u.confirmadaBajaPrecision = true;
        $('#acciones-precision').hidden = true;
        pintarLecturaGPS(u.lectura, 'advertencia', '<p><span class="chip chip-advertencia">Aceptada con bandera baja_precision_gps</span></p>');
        evaluarPredio();
      });
  }

  function activarPlanB() {
    $('#plan-b').hidden = false;
    $('#acciones-precision').hidden = true;
    estado.borrador.ubicacion = {
      metodo: 'manual',
      lectura: null,
      manual: { surco: $('#inp-surco').value, cuadrante: $('#inp-cuadrante').value }
    };
    evaluarPredio();
    $('#inp-surco').focus();
  }

  function actualizarPlanB() {
    var u = estado.borrador.ubicacion;
    if (u && u.metodo === 'manual') {
      u.manual = { surco: $('#inp-surco').value, cuadrante: $('#inp-cuadrante').value };
    }
  }

  /* -------------------------- RN-02: predio -------------------------- */
  function evaluarPredio() {
    var caja = $('#validacion-predio');
    var lbl = $('#lbl-colindante');
    var u = estado.borrador && estado.borrador.ubicacion;
    var p = parcelaSeleccionada();
    lbl.hidden = true;
    caja.className = '';
    caja.textContent = '';
    if (!u || !p) return;
    if (u.metodo === 'manual') {
      caja.className = 'neutro';
      caja.textContent = 'Ubicación manual (Plan B): no se valida distancia al centroide.';
      return;
    }
    var r = global.Reglas.evaluarUbicacion(u, p);
    if (r.bajaPrecisionGps) {
      caja.className = 'neutro';
      caja.textContent = 'RN-02 no aplica: la precisión supera 25 m.';
      return;
    }
    if (r.validacionParcela === 'dentro_predio') {
      caja.className = 'dentro';
      caja.textContent = '✔ Dentro del predio: ' + r.distanciaCentroMetros + ' m del centroide (radio ' + p.radioMaxMetros + ' m).';
      estado.borrador.focoColindanteConfirmado = false;
      $('#chk-colindante').checked = false;
    } else {
      caja.className = 'fuera';
      caja.textContent = '⚠ Fuera del predio: ' + r.distanciaCentroMetros + ' m del centroide (radio ' + p.radioMaxMetros + ' m). Se marcará como fuera_predio.';
      lbl.hidden = false;
      $('#chk-colindante').checked = !!estado.borrador.focoColindanteConfirmado;
    }
  }

  /* -------------------------- RN-03/04: fotos -------------------------- */
  var TITULOS_FOTO = { detalle: 'Foto de detalle (hoja o tallo afectado)', panoramica: 'Foto panorámica del surco' };

  function mostrarPrePermisoCamara() {
    return UI.prePermiso({
      icono: '📷',
      titulo: 'Evidencia fotográfica del cultivo',
      proposito: 'Usaremos la cámara trasera para tomar la evidencia que el agrónomo necesita para validar la severidad del brote.',
      detalles: [
        'Sólo se activa mientras ves la vista previa; se apaga al capturar.',
        'No se graba audio ni video: sólo una imagen fija.',
        'La foto se reduce a 800 px (JPEG) para no llenar la memoria del teléfono.'
      ]
    });
  }

  function abrirCamara(tipo) {
    estado.tipoFotoActual = tipo;
    if (!global.CameraHelper.soportaGetUserMedia()) {
      UI.toast('Cámara en vivo no disponible en este navegador: usa "Cámara del sistema".', 'error', 5000);
      return;
    }
    var modal = $('#modal-camara');
    var video = $('#video-camara');
    var btnCapturar = $('#btn-capturar');
    var txt = $('#camara-estado');
    global.CameraHelper.abrirConPrePermiso(function () {
      return mostrarPrePermisoCamara().then(function (ok) {
        if (ok) {
          $('#camara-titulo').textContent = TITULOS_FOTO[tipo];
          txt.textContent = 'Iniciando cámara…';
          btnCapturar.disabled = true;
          modal.hidden = false;
          document.body.classList.add('con-modal');
        }
        return ok;
      });
    }, video)
      .then(function (dim) {
        txt.textContent = 'Cámara lista · ' + dim.ancho + '×' + dim.alto + ' px. Enfoca y pulsa Capturar.';
        btnCapturar.disabled = false;
      })
      .catch(function (err) {
        cerrarCamara();
        if (err && err.name === 'Cancelado') return;
        UI.toast(global.CameraHelper.describirError(err), 'error', 7000);
      });
  }

  function cerrarCamara() {
    global.CameraHelper.detener();
    $('#modal-camara').hidden = true;
    if (!$('.modal-fondo')) document.body.classList.remove('con-modal');
  }

  function capturarFoto() {
    var btn = $('#btn-capturar');
    btn.disabled = true;
    $('#camara-estado').textContent = 'Comprimiendo…';
    global.CameraHelper.capturar($('#video-camara'), estado.tipoFotoActual)
      .then(function (foto) {
        cerrarCamara();
        agregarFoto(foto);
      })
      .catch(function (err) {
        cerrarCamara();
        UI.toast(global.CameraHelper.describirError(err), 'error');
      });
  }

  function fotoDesdeArchivo(input) {
    var archivo = input.files && input.files[0];
    var tipo = input.getAttribute('data-tipo');
    if (!archivo) return;
    global.CameraHelper.desdeArchivo(archivo, tipo)
      .then(agregarFoto)
      .catch(function (err) { UI.toast(global.CameraHelper.describirError(err), 'error'); })
      .then(function () { input.value = ''; });
  }

  function agregarFoto(foto) {
    var fotos = estado.borrador.fotos.filter(function (f) { return f.tipo !== foto.tipo; });
    if (fotos.length >= CFG.FOTO.MAX) {
      UI.toast('RN-03: máximo ' + CFG.FOTO.MAX + ' fotografías.', 'error');
      return;
    }
    fotos.push(foto);
    estado.borrador.fotos = fotos;
    renderMiniaturas();
    var ahorro = Math.round((1 - foto.ancho / foto.anchoOriginal) * 100);
    UI.toast('Foto guardada: ' + foto.ancho + '×' + foto.alto + ' px · ' + UI.bytes(foto.bytes) +
      (ahorro > 0 ? ' (reducida ' + ahorro + '% en ancho)' : ''), 'ok');
  }

  function renderMiniaturas() {
    estado.urlsMiniaturas.forEach(function (u) { URL.revokeObjectURL(u); });
    estado.urlsMiniaturas = [];
    ['detalle', 'panoramica'].forEach(function (tipo) {
      var caja = $('#mini-' + tipo);
      var foto = null;
      estado.borrador.fotos.forEach(function (f) { if (f.tipo === tipo) foto = f; });
      if (!foto) {
        caja.innerHTML = '<span>Sin foto</span>';
        return;
      }
      var url = bufferAUrl(foto);
      estado.urlsMiniaturas.push(url);
      caja.innerHTML = '<img src="' + url + '" alt="Foto ' + tipo + '">' +
        '<span class="info-foto">' + foto.ancho + '×' + foto.alto + ' · ' + UI.bytes(foto.bytes) + ' · JPEG ' + foto.calidad + '</span>' +
        '<button type="button" class="quitar" data-quitar="' + tipo + '" aria-label="Quitar foto ' + tipo + '">✕</button>';
      caja.querySelector('[data-quitar]').addEventListener('click', function () {
        estado.borrador.fotos = estado.borrador.fotos.filter(function (f) { return f.tipo !== tipo; });
        renderMiniaturas();
      });
    });
  }

  /* -------------------------- RN-05/06: evaluación -------------------------- */
  function actualizarEvaluacion() {
    var b = estado.borrador;
    if (!b) return;
    var p = parcelaSeleccionada();
    var pl = plagaSeleccionada();
    var caja = $('#resultado-severidad');
    var bloque = $('#bloque-orden');
    $('#txt-porcentaje').textContent = b.porcentajeAfectacion ? b.porcentajeAfectacion + '%' : '—';

    if (b.porcentajeAfectacion === null) {
      caja.className = 'resultado-severidad';
      caja.textContent = '';
      bloque.hidden = true;
      return;
    }
    var errP = global.Reglas.validarPorcentaje(b.porcentajeAfectacion);
    if (errP) {
      caja.className = 'resultado-severidad';
      caja.textContent = errP;
      bloque.hidden = true;
      return;
    }
    if (!pl) {
      caja.className = 'resultado-severidad';
      caja.textContent = 'Elige la plaga para calcular la severidad.';
      bloque.hidden = true;
      return;
    }
    var sev = global.Reglas.clasificarSeveridad(b.porcentajeAfectacion, pl);
    caja.className = 'resultado-severidad ' + sev.nivelSeveridad;
    caja.innerHTML = 'Severidad: ' + sev.nivelSeveridad.toUpperCase() + '<br><small>' + esc(sev.motivo) + '</small>' +
      (sev.alertaRoja ? '<br>🚨 ALERTA ROJA · requiereCuarentena: true' : '');
    if (sev.alertaRoja && !estado.alertaCriticaMostrada) {
      estado.alertaCriticaMostrada = true;
      UI.toast('🚨 Severidad CRÍTICA: se activará alerta roja y cuarentena.', 'alerta', 5000);
      if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
    }
    if (!sev.alertaRoja) estado.alertaCriticaMostrada = false;

    bloque.hidden = !sev.generaOrden;
    if (!sev.generaOrden || !p) return;

    var radioAfectada = $('input[name="areaModo"][value="afectada"]');
    radioAfectada.disabled = sev.requiereCuarentena;
    if (sev.requiereCuarentena) {
      $('input[name="areaModo"][value="parcela"]').checked = true;
      b.areaModo = 'parcela';
    }
    $('#campo-ha').hidden = b.areaModo !== 'afectada';
    $('#inp-ha').max = p.superficieHectareas;

    var calc = global.Reglas.calcularOrden({
      parcela: p, plaga: pl, severidad: sev, areaModo: b.areaModo, hectareasAfectadas: b.hectareasAfectadas
    });
    var out = $('#out-orden');
    if (calc.errores.length) {
      out.textContent = calc.errores.join(' ');
    } else {
      out.innerHTML = esc(calc.orden.insumoSugerido) + '<br>' + esc(calc.orden.formula) +
        (sev.requiereCuarentena ? '<br>Crítico: se trata la parcela completa (contención del foco).' : '');
    }
  }

  function leerPorcentaje(valor) {
    var b = estado.borrador;
    b.porcentajeAfectacion = valor === '' ? null : Number(valor);
    $('#inp-porcentaje').value = valor;
    if (valor !== '' && Number(valor) >= 1 && Number(valor) <= 100) $('#rng-porcentaje').value = valor;
    actualizarEvaluacion();
  }

  /* -------------------------- Guardar -------------------------- */
  function mostrarErrores(errores) {
    var caja = $('#errores-form');
    if (!errores.length) {
      caja.hidden = true;
      caja.innerHTML = '';
      return;
    }
    caja.hidden = false;
    caja.innerHTML = 'No se puede guardar todavía:<ul>' + errores.map(function (e) { return '<li>' + esc(e) + '</li>'; }).join('') + '</ul>';
    caja.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function guardarHallazgo(evento) {
    evento.preventDefault();
    var b = estado.borrador;
    b.observaciones = $('#inp-obs').value;
    b.focoColindanteConfirmado = $('#chk-colindante').checked;
    actualizarPlanB();
    var btn = $('#btn-guardar');
    btn.disabled = true;

    // Se releen parcela y plaga DESDE IndexedDB: la fórmula usa el catálogo, no la pantalla.
    Promise.all([
      global.DB.obtener(S.PARCELAS, $('#sel-parcela').value || '-'),
      global.DB.obtener(S.PLAGAS, $('#sel-plaga').value || '-')
    ])
      .then(function (r) {
        var res = global.Reglas.construirHallazgo(b, { parcela: r[0], plaga: r[1], tecnico: estado.tecnico });
        if (!res.ok) {
          mostrarErrores(res.errores);
          return null;
        }
        mostrarErrores([]);
        return global.DB.guardarHallazgoConOrden(res.hallazgo, res.orden).then(function () { return res; });
      })
      .then(function (res) {
        if (!res) return;
        var h = res.hallazgo;
        var o = res.orden;
        solicitarSync('nuevo-hallazgo');
        actualizarContadores();
        reiniciarFormulario();
        var enLinea = navigator.onLine;
        return UI.modal({
          titulo: h.requiereCuarentena ? '🚨 Hallazgo CRÍTICO encolado' : '✔ Hallazgo encolado',
          html: '<p>Folio <strong class="codigo">' + esc(h.folioHallazgo) + '</strong></p>' +
            '<p>' + UI.chipSeveridad(h.nivelSeveridad) + ' ' + UI.chipEstado(h.estado) + '</p>' +
            '<p>Guardado en <code>outbox_hallazgos</code>' + (o ? ' y la orden <strong class="codigo">' + esc(o.folioOrden) +
              '</strong> en <code>bitacora_tratamientos</code> (' + esc(o.formula) + ')' : ' (severidad leve: sin orden de tratamiento)') + '.</p>' +
            '<p class="nota">' + (enLinea
              ? 'Hay conexión: se enviará en este momento.'
              : (tieneSyncManager
                ? 'Sin señal: se envió una solicitud de Background Sync. Se sincronizará sola al recuperar la red, aunque cierres la app.'
                : 'Sin señal: se enviará automáticamente al recuperar la red con la app abierta (iOS/Safari no tiene Background Sync).')) + '</p>',
          botones: [
            { texto: 'Nuevo hallazgo', valor: 'nuevo', clase: 'btn-secundario' },
            { texto: 'Ver reportes', valor: 'reportes', clase: 'btn-primario' }
          ]
        }).then(function (v) {
          if (v === 'reportes') global.location.hash = '#reportes';
          else global.scrollTo(0, 0);
        });
      })
      .catch(function (err) {
        UI.toast('Error al guardar: ' + (err && err.message), 'error', 6000);
      })
      .then(function () { btn.disabled = false; });
  }

  function reiniciarFormulario() {
    liberarHardware();
    estado.borrador = nuevoBorrador();
    estado.alertaCriticaMostrada = false;
    $('#form-hallazgo').reset();
    $('#estado-gps').className = 'estado-gps';
    $('#estado-gps').innerHTML = '';
    $('#acciones-precision').hidden = true;
    $('#plan-b').hidden = true;
    $('#inp-porcentaje').value = '';
    mostrarErrores([]);
    poblarSelectParcelas();
    alCambiarParcela();
    renderMiniaturas();
    actualizarEvaluacion();
  }

  /* ================================ Reportes ================================ */
  function renderReportes() {
    var filtro = $('#filtro-estado').value;
    return Promise.all([global.DB.obtenerTodos(S.OUTBOX), global.DB.obtenerTodos(S.TRATAMIENTOS)]).then(function (r) {
      var ordenes = {};
      r[1].forEach(function (o) { ordenes[o.folioOrden] = o; });
      var lista = r[0]
        .filter(function (h) { return !filtro || h.estado === filtro; })
        .sort(function (a, b) { return b.timestampCaptura.localeCompare(a.timestampCaptura); });
      var cont = $('#lista-reportes');
      if (!lista.length) {
        cont.innerHTML = '<p class="vacio">No hay hallazgos' + (filtro ? ' con ese estado' : '') + '.</p>';
        return;
      }
      cont.innerHTML = lista.map(function (h) {
        var o = h.folioOrden ? ordenes[h.folioOrden] : null;
        return '<button type="button" class="reporte sev-' + esc(h.nivelSeveridad) + '" data-folio="' + esc(h.folioHallazgo) + '">' +
          '<div class="linea"><span class="folio">' + esc(h.folioHallazgo) + '</span>' + UI.chipEstado(h.estado) + '</div>' +
          '<p><strong>' + esc(h.nombrePlaga) + '</strong> · ' + esc(h.nombrePredio) + '</p>' +
          '<p>' + UI.chipSeveridad(h.nivelSeveridad) + ' ' + h.porcentajeAfectacion + '% · ' + esc(UI.fecha(h.timestampCaptura)) + '</p>' +
          (o ? '<p class="nota">Orden ' + esc(o.folioOrden) + ': ' + esc(UI.estatus(o.estatusAplicacion)) + (o.estado !== 'sincronizado' ? ' · por enviar' : '') + '</p>' : '') +
          (h.banderas && h.banderas.length ? '<p class="nota">Banderas: ' + esc(h.banderas.join(', ')) + '</p>' : '') +
          (h.estado === 'sincronizado' ? '<p class="nota">🔒 Sincronizado ' + esc(UI.fecha(h.fechaSincronizacion)) + ' vía ' + esc(NOMBRES_ORIGEN[h.sincronizadoPor] || h.sincronizadoPor) + '</p>' : '') +
          '</button>';
      }).join('');
      $$('#lista-reportes .reporte').forEach(function (el) {
        el.addEventListener('click', function () { verDetalle(el.getAttribute('data-folio')); });
      });
    });
  }

  function verDetalle(folio) {
    Promise.all([global.DB.obtener(S.OUTBOX, folio), global.DB.obtenerPorIndice(S.TRATAMIENTOS, 'folioHallazgoOrigen', folio)])
      .then(function (r) {
        var h = r[0];
        var o = r[1][0] || null;
        if (!h) return;
        var urls = [];
        var bloqueado = h.estado === 'sincronizado';
        var c = h.coordenadasFoco;
        var tecnico = buscar(estado.tecnicos, 'idTecnico', h.idTecnico);

        var ubicacion = c
          ? '<dl><dt>Coordenadas</dt><dd class="codigo">' + c.lat.toFixed(6) + ', ' + c.lng.toFixed(6) + '<br>' +
            global.GeoHelper.aDMS(c.lat, true) + ' ' + global.GeoHelper.aDMS(c.lng, false) + '</dd>' +
            '<dt>Precisión</dt><dd>± ' + c.precisionMetros + ' m</dd>' +
            '<dt>Validación</dt><dd>' + esc(UI.validacion(h.validacionParcela)) + (h.distanciaCentroMetros !== null ? ' (' + h.distanciaCentroMetros + ' m del centro)' : '') + '</dd></dl>' +
            '<p><a class="btn btn-secundario btn-chico" target="_blank" rel="noopener" href="https://www.google.com/maps/search/?api=1&query=' + c.lat + ',' + c.lng + '">Abrir en mapa (requiere red)</a></p>'
          : '<dl><dt>Plan B</dt><dd>Surco ' + esc(h.ubicacionManual.surco) + ' · Cuadrante ' + esc(h.ubicacionManual.cuadrante) + '</dd></dl>';

        var fotos = '<div class="fotos-detalle">' + (h.fotos || []).map(function (f, i) {
          var u = bufferAUrl(f);
          urls.push(u);
          return '<figure><img src="' + u + '" alt="Evidencia ' + esc(f.tipo) + '"><figcaption><strong>' + esc(f.tipo) + '</strong> · ' + f.ancho + '×' + f.alto +
            ' · ' + UI.bytes(f.bytes) + '<br>SHA-256: ' + esc(f.sha256 ? f.sha256.slice(0, 16) + '…' : 'n/d') +
            ' <span data-hash="' + i + '"></span></figcaption></figure>';
        }).join('') + '</div>';

        var orden = o
          ? '<h4>Orden de tratamiento ' + esc(o.folioOrden) + '</h4>' +
            '<dl><dt>Insumo</dt><dd>' + esc(o.insumoSugerido) + '</dd><dt>Cálculo</dt><dd>' + esc(o.formula) + '</dd>' +
            '<dt>Base</dt><dd>' + (o.baseCalculo === 'area_afectada' ? 'Área afectada' : 'Parcela completa') + '</dd>' +
            '<dt>Cuarentena</dt><dd>' + (o.requiereCuarentena ? 'Sí' : 'No') + '</dd>' +
            '<dt>Envío</dt><dd>' + esc(UI.estado(o.estado)) + '</dd></dl>' +
            '<label for="sel-estatus">Estatus de aplicación (siempre editable)</label>' +
            '<select id="sel-estatus">' + global.DB.ESTATUS_APLICACION.map(function (e) {
              return '<option value="' + e + '"' + (e === o.estatusAplicacion ? ' selected' : '') + '>' + esc(UI.estatus(e)) + '</option>';
            }).join('') + '</select>'
          : '<p class="nota">Severidad leve: no genera orden de tratamiento (RN-06).</p>';

        var html =
          '<p>' + UI.chipSeveridad(h.nivelSeveridad) + ' ' + UI.chipEstado(h.estado) +
          (h.esPlagaCuarentenaria ? ' <span class="chip chip-cuarentena">CUARENTENARIA</span>' : '') + '</p>' +
          (bloqueado ? '<div class="bloqueado">🔒 RN-07: sincronizado el ' + esc(UI.fecha(h.fechaSincronizacion)) +
            '. Coordenadas, fotografías y porcentajes están bloqueados; sólo puede cambiarse el estatus de aplicación.</div>' : '') +
          '<dl class="info-caja"><dt>Plaga</dt><dd>' + esc(h.nombrePlaga) + ' (' + esc(h.codigoPlaga) + ')</dd>' +
          '<dt>Parcela</dt><dd>' + esc(h.nombrePredio) + ' (' + esc(h.idParcela) + ')</dd>' +
          '<dt>Técnico</dt><dd>' + esc(tecnico ? tecnico.nombreCompleto : h.idTecnico) + '</dd>' +
          '<dt>Captura</dt><dd>' + esc(UI.fecha(h.timestampCaptura)) + '</dd>' +
          '<dt>Afectación</dt><dd>' + h.porcentajeAfectacion + '%</dd>' +
          (h.banderas && h.banderas.length ? '<dt>Banderas</dt><dd>' + esc(h.banderas.join(', ')) + '</dd>' : '') +
          (h.observaciones ? '<dt>Notas</dt><dd>' + esc(h.observaciones) + '</dd>' : '') + '</dl>' +
          '<h4>Ubicación del foco</h4>' + ubicacion +
          '<h4>Evidencia</h4>' + fotos +
          '<button type="button" id="btn-verificar" class="btn btn-secundario btn-chico">Verificar integridad de fotos</button>' +
          orden;

        var botones = [{ texto: 'Cerrar', valor: 'cerrar', clase: 'btn-secundario' }];
        if (o) botones.push({ texto: 'Guardar estatus', valor: 'estatus', clase: 'btn-primario', obtenerValor: function (raiz) { return 'estatus:' + raiz.querySelector('#sel-estatus').value; } });
        if (!bloqueado) botones.splice(1, 0, { texto: 'Editar', valor: 'editar', clase: 'btn-secundario' });
        else botones.splice(1, 0, { texto: 'Probar RN-07', valor: 'probar-rn07', clase: 'btn-advertencia' });

        return UI.modal({
          titulo: 'Hallazgo ' + h.folioHallazgo,
          html: html,
          botones: botones,
          alAbrir: function (raiz) {
            raiz.querySelector('#btn-verificar').addEventListener('click', function () { verificarIntegridad(h, raiz); });
          }
        }).then(function (accion) {
          urls.forEach(function (u) { URL.revokeObjectURL(u); });
          if (accion && accion.indexOf('estatus:') === 0) {
            return global.DB.actualizarEstatusAplicacion(o.folioOrden, accion.split(':')[1]).then(function (ord) {
              UI.toast('Estatus actualizado: ' + UI.estatus(ord.estatusAplicacion) + '. Se enviará al servidor.', 'ok');
              solicitarSync('manual');
              refrescarDatosVisibles();
            });
          }
          if (accion === 'editar') return editarHallazgo(h);
          if (accion === 'probar-rn07') return probarRN07(h);
          return null;
        });
      })
      .catch(function (err) { UI.toast(err.message, 'error', 6000); });
  }

  function verificarIntegridad(h, raiz) {
    if (!(global.crypto && global.crypto.subtle)) {
      UI.toast('Web Crypto no disponible en este contexto.', 'error');
      return;
    }
    Promise.all((h.fotos || []).map(function (f) {
      return global.crypto.subtle.digest('SHA-256', f.datos).then(function (hash) {
        var hex = Array.prototype.map.call(new Uint8Array(hash), function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
        return hex === f.sha256;
      });
    })).then(function (res) {
      res.forEach(function (ok, i) {
        var span = raiz.querySelector('[data-hash="' + i + '"]');
        if (span) span.innerHTML = ok ? '<span class="chip chip-ok">íntegra</span>' : '<span class="chip chip-critico">ALTERADA</span>';
      });
    });
  }

  /** Intenta modificar un hallazgo sincronizado para demostrar que la capa de datos lo impide. */
  function probarRN07(h) {
    var copia = JSON.parse(JSON.stringify(h, function (k, v) { return k === 'datos' ? undefined : v; }));
    copia.porcentajeAfectacion = 99;
    return global.DB.reemplazarHallazgoPendiente(copia, null)
      .then(function () { UI.toast('ERROR: la edición no debió permitirse.', 'error'); })
      .catch(function (err) {
        UI.modal({
          titulo: '🔒 Edición rechazada por IndexedDB',
          html: '<p>Se intentó cambiar el porcentaje a 99% directamente en la capa de datos.</p><p class="errores">' + esc(err.message) +
            '</p><p class="nota">db-helper.js relee el registro dentro de la transacción y la aborta (rollback) si su estado es "sincronizado".</p>',
          botones: [{ texto: 'Entendido', valor: true, clase: 'btn-primario' }]
        });
      });
  }

  function editarHallazgo(h) {
    var parcela = buscar(estado.parcelas, 'idParcela', h.idParcela);
    var plaga = buscar(estado.plagas, 'codigoPlaga', h.codigoPlaga);
    var o = null;
    return global.DB.obtenerPorIndice(S.TRATAMIENTOS, 'folioHallazgoOrigen', h.folioHallazgo).then(function (ords) {
      o = ords[0] || null;
      return UI.modal({
        titulo: 'Editar hallazgo pendiente',
        html: '<p class="nota">Mientras está pendiente puedes corregir el porcentaje, el área tratada y las notas. GPS y fotos originales no se modifican.</p>' +
          '<label for="ed-pct">Porcentaje de afectación</label><input id="ed-pct" type="number" inputmode="numeric" min="1" max="100" step="1" value="' + h.porcentajeAfectacion + '">' +
          '<label for="ed-area">Área a tratar</label><select id="ed-area"><option value="parcela">Parcela completa</option><option value="afectada"' +
          (o && o.baseCalculo === 'area_afectada' ? ' selected' : '') + '>Sólo área afectada</option></select>' +
          '<label for="ed-ha">Hectáreas afectadas (si aplica)</label><input id="ed-ha" type="number" inputmode="decimal" step="0.01" min="0.01" value="' +
          (o && o.baseCalculo === 'area_afectada' ? o.hectareasATratar : '') + '">' +
          '<label for="ed-obs">Observaciones</label><textarea id="ed-obs" maxlength="500">' + esc(h.observaciones) + '</textarea>',
        botones: [
          { texto: 'Eliminar', valor: 'eliminar', clase: 'btn-peligro' },
          { texto: 'Cancelar', valor: null, clase: 'btn-secundario' },
          {
            texto: 'Guardar', clase: 'btn-primario',
            obtenerValor: function (raiz) {
              return {
                pct: raiz.querySelector('#ed-pct').value,
                area: raiz.querySelector('#ed-area').value,
                ha: raiz.querySelector('#ed-ha').value,
                obs: raiz.querySelector('#ed-obs').value
              };
            }
          }
        ]
      });
    }).then(function (v) {
      if (!v) return null;
      if (v === 'eliminar') {
        return UI.confirmar('Eliminar hallazgo', '<p>Se eliminará el hallazgo pendiente y su orden. Esta acción no se puede deshacer.</p>', 'Eliminar', 'btn-peligro')
          .then(function (ok) {
            if (!ok) return null;
            return global.DB.eliminarHallazgoPendiente(h.folioHallazgo).then(function () {
              UI.toast('Hallazgo eliminado.', 'ok');
              refrescarDatosVisibles();
            });
          });
      }
      var borrador = {
        folioHallazgo: h.folioHallazgo,
        timestampCaptura: h.timestampCaptura,
        ubicacion: h.coordenadasFoco
          ? { metodo: 'gps', lectura: { lat: h.coordenadasFoco.lat, lng: h.coordenadasFoco.lng, precisionMetros: h.coordenadasFoco.precisionMetros, timestamp: h.coordenadasFoco.timestampGps }, confirmadaBajaPrecision: true }
          : { metodo: 'manual', manual: h.ubicacionManual },
        focoColindanteConfirmado: h.focoColindanteConfirmado,
        fotos: h.fotos,
        porcentajeAfectacion: v.pct === '' ? null : Number(v.pct),
        areaModo: v.area,
        hectareasAfectadas: v.ha,
        observaciones: v.obs
      };
      var tecnico = buscar(estado.tecnicos, 'idTecnico', h.idTecnico) || { idTecnico: h.idTecnico };
      var res = global.Reglas.construirHallazgo(borrador, { parcela: parcela, plaga: plaga, tecnico: tecnico });
      if (!res.ok) {
        UI.modal({ titulo: 'Corrige los datos', html: '<ul class="errores">' + res.errores.map(function (e) { return '<li>' + esc(e) + '</li>'; }).join('') + '</ul>' });
        return null;
      }
      return global.DB.reemplazarHallazgoPendiente(res.hallazgo, res.orden).then(function () {
        UI.toast('Hallazgo actualizado: ' + res.hallazgo.nivelSeveridad.toUpperCase(), res.hallazgo.requiereCuarentena ? 'alerta' : 'ok');
        refrescarDatosVisibles();
      });
    }).catch(function (err) { UI.toast(err.message, 'error', 6000); });
  }

  /* ================================= Ajustes ================================= */
  function renderAjustes() {
    var sel = $('#sel-tecnico');
    sel.innerHTML = '<option value="">— Selecciona —</option>' + estado.tecnicos.map(function (t) {
      return '<option value="' + esc(t.idTecnico) + '">' + esc(t.nombreCompleto) + '</option>';
    }).join('');
    if (estado.tecnico) sel.value = estado.tecnico.idTecnico;
    $('#info-tecnico').textContent = estado.tecnico
      ? 'Cédula ' + estado.tecnico.cedulaProfesional + ' · Zona ' + estado.tecnico.zonaAsignada
      : 'El catálogo de técnicos se guarda en Cache API (TTL 24 h).';
    $('#chk-modo-sol').checked = document.body.classList.contains('modo-sol');
    $('#txt-version').textContent = 'v' + CFG.VERSION_APP;
    actualizarEstadoInstalacion(global.InstallHelper.modo());
    renderAjustesSync();
    renderAlmacenamiento();
  }

  function renderAjustesSync() {
    global.SyncEngine.contarPendientes().then(function (c) {
      var mecanismo = tieneSyncManager
        ? 'Este navegador soporta <strong>Background Sync</strong>: los pendientes se envían solos al volver la señal, incluso con la app cerrada.'
        : 'Este navegador <strong>no tiene SyncManager</strong> (Safari/iOS o Firefox): se usa el respaldo <code>online</code> y la revisión al abrir/volver a la app.';
      var permiso = global.Notification ? Notification.permission : 'no soportado';
      $('#info-sync').innerHTML = mecanismo + '<br>Pendientes: <strong>' + c.hallazgos + '</strong> hallazgo(s), <strong>' + c.ordenes + '</strong> orden(es).' +
        '<br>API: ' + esc(CFG.API.MODO === 'remota' ? CFG.API.URL_HALLAZGOS : 'simulada (ping local)') +
        '<br>Avisos del sistema: ' + esc(permiso);
    });
  }

  function contarCache(nombre) {
    if (!global.caches) return Promise.resolve(0);
    return caches.has(nombre).then(function (existe) {
      if (!existe) return 0;
      return caches.open(nombre).then(function (c) { return c.keys(); }).then(function (k) { return k.length; });
    });
  }

  function renderAlmacenamiento() {
    var caja = $('#info-almacenamiento');
    var estimado = navigator.storage && navigator.storage.estimate ? navigator.storage.estimate() : Promise.resolve(null);
    var persistente = navigator.storage && navigator.storage.persisted ? navigator.storage.persisted() : Promise.resolve(null);
    var nombresShell = global.caches ? caches.keys() : Promise.resolve([]);
    nombresShell.then(function (nombres) {
      var shell = nombres.filter(function (n) { return n.indexOf('agro-shell-') === 0; })[0] || 'agro-shell';
      return Promise.all([
        estimado.catch(function () { return null; }),
        persistente.catch(function () { return null; }),
        contarCache(shell), contarCache('agro-datos-v1'), contarCache('agro-img-v1'), contarCache('agro-boletines-v1'),
        global.DB.obtenerTodos(S.OUTBOX), global.DB.contar(S.TRATAMIENTOS), global.DB.contar(S.PARCELAS), global.DB.contar(S.PLAGAS)
      ]);
    }).then(function (r) {
      var est = r[0];
      var bytesFotos = 0;
      var nFotos = 0;
      r[6].forEach(function (h) { (h.fotos || []).forEach(function (f) { bytesFotos += f.bytes; nFotos++; }); });
      var uso = est ? UI.bytes(est.usage) + ' de ' + UI.bytes(est.quota) + ' (' + (est.quota ? (est.usage / est.quota * 100).toFixed(2) : 0) + '%)' : 'No disponible en este navegador';
      caja.innerHTML = '<dl>' +
        '<dt>Cuota</dt><dd>' + esc(uso) + '</dd>' +
        '<dt>Persistente</dt><dd>' + (r[1] === null ? 'n/d' : (r[1] ? 'Sí (protegido de expulsión)' : 'No')) + '</dd>' +
        '<dt>App Shell</dt><dd>' + r[2] + ' archivos (Cache First)</dd>' +
        '<dt>Catálogos</dt><dd>' + r[3] + ' JSON (Cache First · TTL 24 h)</dd>' +
        '<dt>Imágenes</dt><dd><strong>' + r[4] + ' / 30</strong> (FIFO)' + (r[4] >= 30 ? ' · límite alcanzado, las más antiguas se expulsan' : '') + '</dd>' +
        '<dt>Boletines</dt><dd>' + r[5] + ' (Network First)</dd>' +
        '<dt>IndexedDB</dt><dd>' + r[6].length + ' hallazgos · ' + r[7] + ' órdenes · ' + r[8] + ' parcelas · ' + r[9] + ' plagas</dd>' +
        '<dt>Fotos</dt><dd>' + nFotos + ' · ' + UI.bytes(bytesFotos) + '</dd></dl>';
    }).catch(function (e) {
      caja.textContent = 'No se pudo leer el almacenamiento: ' + e.message;
    });
  }

  function actualizarEstadoInstalacion(modo) {
    var banner = $('#banner-instalar');
    var cerrado = leerLocal('bannerCerrado', false);
    banner.hidden = modo === 'instalada' || cerrado || (modo === 'manual');
    $('#btn-instalar').textContent = modo === 'ios' ? 'Cómo instalar' : 'Instalar';
    var txt = $('#estado-instalacion');
    if (!txt) return;
    var textos = {
      instalada: '✔ La app está instalada y se ejecuta en modo standalone.',
      prompt: 'Lista para instalarse en este dispositivo.',
      ios: 'iPhone/iPad detectado: la instalación es manual desde el botón Compartir de Safari.',
      manual: 'Instala desde el menú del navegador.'
    };
    txt.textContent = textos[modo] || '';
    $('#btn-instalar-ajustes').hidden = modo === 'instalada';
  }

  function flujoInstalacion() {
    var modo = global.InstallHelper.modo();
    if (modo === 'prompt') {
      global.InstallHelper.instalar().then(function (r) {
        if (r === 'accepted') UI.toast('Instalando AgroVigilante…', 'ok');
      });
      return;
    }
    UI.modal({
      titulo: modo === 'ios' ? 'Instalar en iPhone / iPad' : 'Instalar AgroVigilante',
      html: modo === 'ios' ? global.InstallHelper.htmlInstruccionesIOS() : global.InstallHelper.htmlInstruccionesManual(),
      botones: [{ texto: 'Entendido', valor: true, clase: 'btn-primario' }]
    });
  }

  function activarAvisos() {
    if (!global.Notification) {
      UI.toast(global.InstallHelper.esIOS()
        ? 'En iPhone los avisos sólo existen con la app instalada (iOS 16.4+). Instálala y vuelve a intentar.'
        : 'Este navegador no soporta avisos del sistema.', 'error', 6000);
      return;
    }
    if (Notification.permission === 'granted') {
      UI.toast('Los avisos ya están activados.', 'ok');
      return;
    }
    UI.prePermiso({
      icono: '🔔',
      titulo: 'Avisos de sincronización',
      proposito: 'Te avisaremos cuando tus hallazgos guardados sin señal lleguen al servidor, aunque la app esté cerrada.',
      detalles: ['Sólo un aviso por sincronización completada.', 'Sin publicidad ni seguimiento.']
    }).then(function (ok) {
      if (!ok) return;
      return new Promise(function (resolve) {
        var r = Notification.requestPermission(function (p) { resolve(p); });   // Safari antiguo: callback
        if (r && r.then) r.then(resolve);
      }).then(function (p) {
        UI.toast(p === 'granted' ? 'Avisos activados.' : 'Avisos no autorizados.', p === 'granted' ? 'ok' : 'error');
        renderAjustesSync();
      });
    });
  }

  function crearParcelaDemo() {
    var radio = Number($('#demo-radio').value);
    var sup = Number($('#demo-superficie').value);
    if (!(radio >= 10) || !(sup > 0)) {
      UI.toast('Radio (≥ 10 m) y superficie (> 0 ha) son obligatorios.', 'error');
      return;
    }
    var btn = $('#btn-crear-demo');
    global.GeoHelper.capturarConPrePermiso(function () {
      return mostrarPrePermisoGPS().then(function (ok) {
        if (ok) { btn.disabled = true; btn.textContent = '🛰 Buscando satélites…'; }
        return ok;
      });
    })
      .then(function (l) {
        var cultivo = $('#demo-cultivo').value;
        var parcela = {
          idParcela: 'DEMO-' + Date.now().toString(36).toUpperCase().slice(-5),
          nombrePredio: 'Parcela demo (' + UI.cultivo(cultivo) + ')',
          productorTitular: estado.tecnico ? estado.tecnico.nombreCompleto : 'Demostración',
          tipoCultivo: cultivo,
          superficieHectareas: sup,
          latitudCentro: l.lat,
          longitudCentro: l.lng,
          radioMaxMetros: radio,
          municipio: 'Ubicación actual',
          entidad: 'Demo',
          zona: estado.tecnico ? estado.tecnico.zonaAsignada : 'Demo',
          origen: 'local'
        };
        return global.DB.guardar(S.PARCELAS, parcela).then(function () {
          estado.parcelas.push(parcela);
          poblarSelectParcelas();
          UI.toast('Parcela ' + parcela.idParcela + ' creada (centro ± ' + l.precisionMetros + ' m).', 'ok', 5000);
        });
      })
      .catch(function (err) {
        if (err && err.code === -1) return;
        UI.toast(global.GeoHelper.describirError(err), 'error', 6000);
      })
      .then(function () { btn.disabled = false; btn.textContent = '📍 Crear parcela en mi ubicación'; });
  }

  /* ============================ Eventos de la UI ============================ */
  function enlazarEventos() {
    global.addEventListener('hashchange', navegar);
    global.addEventListener('online', function () { actualizarIndicadorRed(); if (estado.vistaActual === 'inicio') cargarBoletines(); });
    global.addEventListener('offline', actualizarIndicadorRed);
    document.addEventListener('visibilitychange', function () {
      // Liberar cámara/GPS si la app pasa a segundo plano.
      if (document.visibilityState === 'hidden' && global.CameraHelper.estaActiva()) cerrarCamara();
    });

    $('#btn-pendientes').addEventListener('click', function () { global.location.hash = '#reportes'; });
    $('#btn-instalar').addEventListener('click', flujoInstalacion);
    $('#btn-instalar-ajustes').addEventListener('click', flujoInstalacion);
    $('#btn-cerrar-banner').addEventListener('click', function () { guardarLocal('bannerCerrado', true); $('#banner-instalar').hidden = true; });

    // Formulario
    $('#sel-parcela').addEventListener('change', alCambiarParcela);
    $('#sel-plaga').addEventListener('change', alCambiarPlaga);
    $('#btn-gps').addEventListener('click', capturarGPS);
    $('#btn-esperar-gps').addEventListener('click', esperarEstabilizacion);
    $('#btn-aceptar-baja').addEventListener('click', aceptarBajaPrecision);
    $('#btn-plan-b').addEventListener('click', activarPlanB);
    $('#inp-surco').addEventListener('input', actualizarPlanB);
    $('#inp-cuadrante').addEventListener('input', actualizarPlanB);
    $('#chk-colindante').addEventListener('change', function (e) { estado.borrador.focoColindanteConfirmado = e.target.checked; });
    $$('.btn-foto').forEach(function (b) {
      b.addEventListener('click', function () { abrirCamara(b.getAttribute('data-tipo')); });
    });
    $$('.inp-archivo').forEach(function (inp) {
      inp.addEventListener('change', function () { fotoDesdeArchivo(inp); });
    });
    $('#btn-capturar').addEventListener('click', capturarFoto);
    $('#btn-cancelar-camara').addEventListener('click', cerrarCamara);
    $('#rng-porcentaje').addEventListener('input', function (e) { leerPorcentaje(e.target.value); });
    $('#inp-porcentaje').addEventListener('input', function (e) { leerPorcentaje(e.target.value); });
    $$('input[name="areaModo"]').forEach(function (r) {
      r.addEventListener('change', function () { estado.borrador.areaModo = r.value; actualizarEvaluacion(); });
    });
    $('#inp-ha').addEventListener('input', function (e) { estado.borrador.hectareasAfectadas = e.target.value; actualizarEvaluacion(); });
    $('#form-hallazgo').addEventListener('submit', guardarHallazgo);
    $('#btn-limpiar').addEventListener('click', function () {
      UI.confirmar('Limpiar formulario', '<p>Se descartarán ubicación, fotos y evaluación capturadas.</p>', 'Limpiar', 'btn-peligro')
        .then(function (ok) { if (ok) reiniciarFormulario(); });
    });

    // Guía, reportes, tablero
    $('#filtro-cultivo').addEventListener('change', renderGuia);
    $('#filtro-texto').addEventListener('input', renderGuia);
    $('#filtro-estado').addEventListener('change', renderReportes);
    $('#btn-boletines').addEventListener('click', cargarBoletines);
    $('#btn-sync-ahora').addEventListener('click', sincronizarManual);

    // Ajustes
    $('#sel-tecnico').addEventListener('change', function (e) {
      estado.tecnico = buscar(estado.tecnicos, 'idTecnico', e.target.value);
      guardarLocal('tecnico', estado.tecnico);
      aplicarTecnico();
      renderAjustes();
    });
    $('#chk-modo-sol').addEventListener('change', function (e) {
      document.body.classList.toggle('modo-sol', e.target.checked);
      guardarLocal('modoSol', e.target.checked);
    });
    $('#btn-sync-ajustes').addEventListener('click', sincronizarManual);
    $('#btn-avisos').addEventListener('click', activarAvisos);
    $('#btn-descargar-guia').addEventListener('click', function () {
      if (!navigator.onLine) { UI.toast('Necesitas conexión para descargar la guía.', 'error'); return; }
      UI.toast('Descargando 36 imágenes de referencia…', 'info');
      descargarGuia(true).then(function (r) {
        guardarLocal('guiaDescargada', Date.now());
        UI.toast('Guía descargada (' + r.ok + '/' + r.solicitadas + '). Caché limitado a 30 imágenes por FIFO.', 'ok', 6000);
        renderAlmacenamiento();
      });
    });
    $('#btn-persistir').addEventListener('click', function () {
      if (!(navigator.storage && navigator.storage.persist)) { UI.toast('Este navegador no permite solicitar almacenamiento persistente.', 'error'); return; }
      navigator.storage.persist().then(function (ok) {
        UI.toast(ok ? 'Datos protegidos contra limpieza automática.' : 'El navegador no concedió almacenamiento persistente (instala la app y úsala seguido).', ok ? 'ok' : 'info', 6000);
        renderAlmacenamiento();
      });
    });
    $('#btn-crear-demo').addEventListener('click', crearParcelaDemo);
  }

  function sincronizarManual() {
    if (!navigator.onLine) {
      UI.toast('Sin señal: los registros siguen en cola y se enviarán al volver la red.', 'info', 5000);
      return;
    }
    global.SyncEngine.contarPendientes().then(function (c) {
      if (!c.total) { UI.toast('No hay registros pendientes.', 'ok'); return; }
      solicitarSync('manual');
    });
  }

  /* ================================ Arranque ================================ */
  function iniciar() {
    if (leerLocal('modoSol', false)) document.body.classList.add('modo-sol');
    estado.tecnico = leerLocal('tecnico', null);
    aplicarTecnico();
    actualizarIndicadorRed();
    enlazarEventos();
    configurarSincronizacion();
    global.InstallHelper.iniciar(actualizarEstadoInstalacion);

    registrarServiceWorker()
      .then(function () { return global.DB.abrir(); })
      .then(cargarCatalogos)
      .then(function () {
        estado.borrador = null;
        navegar();
        return actualizarContadores();
      })
      .then(function (c) {
        // Reapertura con pendientes y red: se pide sincronizar (cubre iOS al reabrir la app).
        if (c.total > 0 && navigator.onLine) solicitarSync('apertura-app');
        // Precarga ligera de las 12 imágenes principales (no dispara la FIFO).
        if (navigator.onLine) descargarGuia(false);
      })
      .catch(function (err) {
        console.error(err);
        UI.toast('Error al iniciar: ' + (err && err.message), 'error', 8000);
      });
  }

  iniciar();
})(self);
