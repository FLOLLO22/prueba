/*
 * geo-helper.js – Módulo reutilizable de geolocalización (Integrante 3)
 * ---------------------------------------------------------------------
 * RN-01: lectura con enableHighAccuracy:true y evaluación de coords.accuracy.
 *        accuracy > 25 m → advertir (esperar estabilización o aceptar con
 *        bandera baja_precision_gps). Falla total → Plan B manual (surco/cuadrante).
 * RN-02: distancia Haversine entre el foco y el centroide de la parcela.
 *
 * Ético: NUNCA pide permiso por sí solo. `capturarConPrePermiso` recibe una
 * función que muestra la tarjeta de Pre-Permiso y sólo si el usuario acepta
 * se llama a getCurrentPosition().
 * No depende del DOM: la interfaz se inyecta desde app.js.
 */
(function (global) {
  'use strict';

  var CFG = global.AGRO_CONFIG.GPS;

  function soportado() {
    return !!(global.navigator && global.navigator.geolocation);
  }

  /** Estado del permiso sin disparar el diálogo del sistema ('granted'|'denied'|'prompt'|'desconocido'). */
  function estadoPermiso() {
    var nav = global.navigator;
    if (!nav.permissions || !nav.permissions.query) return Promise.resolve('desconocido');
    return nav.permissions.query({ name: 'geolocation' })
      .then(function (r) { return r.state; })
      .catch(function () { return 'desconocido'; });
  }

  function normalizar(pos) {
    return {
      lat: pos.coords.latitude,
      lng: pos.coords.longitude,
      precisionMetros: Math.round(pos.coords.accuracy * 10) / 10,
      altitud: pos.coords.altitude,
      timestamp: new Date(pos.timestamp || Date.now()).toISOString()
    };
  }

  /** Una sola lectura en alta precisión (Promise). */
  function obtenerUbicacion(opciones) {
    opciones = opciones || {};
    return new Promise(function (resolve, reject) {
      if (!soportado()) {
        reject({ code: 0, message: 'Geolocalización no soportada' });
        return;
      }
      global.navigator.geolocation.getCurrentPosition(
        function (pos) { resolve(normalizar(pos)); },
        function (err) { reject(err); },
        {
          enableHighAccuracy: true,                           // RN-01: obligatorio
          timeout: opciones.timeout || CFG.TIMEOUT_MS,
          maximumAge: 0                                       // nunca una posición vieja
        }
      );
    });
  }

  /**
   * "Esperar estabilización satelital": escucha posiciones con watchPosition
   * hasta que accuracy <= objetivo o se agote el tiempo. Devuelve la MEJOR lectura.
   * Retorna { promesa, cancelar } para que la UI pueda detenerlo.
   */
  function esperarPrecision(opciones) {
    opciones = opciones || {};
    var objetivo = opciones.objetivo || CFG.PRECISION_MAX_M;
    var tiempoMax = opciones.tiempoMax || CFG.ESPERA_ESTABILIZACION_MS;
    var idWatch = null;
    var temporizador = null;
    var mejor = null;
    var terminar = null;

    var promesa = new Promise(function (resolve, reject) {
      if (!soportado()) {
        reject({ code: 0, message: 'Geolocalización no soportada' });
        return;
      }
      function limpiar() {
        if (idWatch !== null) global.navigator.geolocation.clearWatch(idWatch);
        clearTimeout(temporizador);
        idWatch = null;
      }
      terminar = function (motivo) {
        limpiar();
        if (mejor) resolve({ lectura: mejor, alcanzada: mejor.precisionMetros <= objetivo, motivo: motivo });
        else reject({ code: 3, message: 'Sin lecturas: ' + motivo });
      };
      idWatch = global.navigator.geolocation.watchPosition(
        function (pos) {
          var l = normalizar(pos);
          if (!mejor || l.precisionMetros < mejor.precisionMetros) mejor = l;
          if (opciones.onLectura) opciones.onLectura(l, mejor);
          if (l.precisionMetros <= objetivo) terminar('precision_alcanzada');
        },
        function (err) {
          if (!mejor) {
            limpiar();
            reject(err);
          }
        },
        { enableHighAccuracy: true, timeout: tiempoMax, maximumAge: 0 }
      );
      temporizador = setTimeout(function () { terminar('tiempo_agotado'); }, tiempoMax);
    });

    return {
      promesa: promesa,
      cancelar: function () { if (terminar) terminar('cancelado'); }
    };
  }

  /**
   * Flujo ético completo: tarjeta de Pre-Permiso → lectura.
   * @param {Function} mostrarPrePermiso  devuelve Promise<boolean> (true = el técnico aceptó)
   */
  function capturarConPrePermiso(mostrarPrePermiso) {
    return mostrarPrePermiso().then(function (acepto) {
      if (!acepto) throw { code: -1, message: 'El técnico canceló la solicitud de ubicación' };
      return obtenerUbicacion();
    });
  }

  /** RN-01: ¿la lectura cumple el umbral de 25 m? */
  function evaluarPrecision(lectura) {
    var ok = lectura.precisionMetros <= CFG.PRECISION_MAX_M;
    return { aceptable: ok, bajaPrecisionGps: !ok, umbral: CFG.PRECISION_MAX_M };
  }

  /** RN-02: distancia en metros entre dos coordenadas (fórmula de Haversine). */
  function distanciaMetros(lat1, lng1, lat2, lng2) {
    var R = 6371000;
    var rad = Math.PI / 180;
    var dLat = (lat2 - lat1) * rad;
    var dLng = (lng2 - lng1) * rad;
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function esIOS() {
    var ua = global.navigator.userAgent || '';
    return /iPad|iPhone|iPod/.test(ua) || (global.navigator.platform === 'MacIntel' && global.navigator.maxTouchPoints > 1);
  }

  /** Mensaje entendible para el técnico según el código de error. */
  function describirError(err) {
    var code = err && err.code;
    if (code === -1) return 'Solicitud cancelada.';
    if (code === 1) {
      return esIOS()
        ? 'Permiso de ubicación denegado. En iPhone: Ajustes › Privacidad y seguridad › Localización › Sitios web de Safari (o AgroVigilante) › "Al usar la app" y activa "Ubicación exacta".'
        : 'Permiso de ubicación denegado. Actívalo en el candado de la barra de direcciones o en Ajustes del sitio.';
    }
    if (code === 2) return 'Posición no disponible: revisa que el GPS del teléfono esté encendido y busca cielo abierto.';
    if (code === 3) return 'El GPS tardó demasiado en responder (sin señal satelital).';
    return 'Este dispositivo no ofrece geolocalización.';
  }

  function aDMS(valor, esLat) {
    var abs = Math.abs(valor);
    var g = Math.floor(abs);
    var mFloat = (abs - g) * 60;
    var m = Math.floor(mFloat);
    var s = ((mFloat - m) * 60).toFixed(1);
    var h = esLat ? (valor >= 0 ? 'N' : 'S') : (valor >= 0 ? 'E' : 'O');
    return g + '°' + m + "'" + s + '"' + h;
  }

  global.GeoHelper = {
    soportado: soportado,
    estadoPermiso: estadoPermiso,
    obtenerUbicacion: obtenerUbicacion,
    esperarPrecision: esperarPrecision,
    capturarConPrePermiso: capturarConPrePermiso,
    evaluarPrecision: evaluarPrecision,
    distanciaMetros: distanciaMetros,
    describirError: describirError,
    aDMS: aDMS,
    esIOS: esIOS
  };
})(self);
