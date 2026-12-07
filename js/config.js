/*
 * config.js – Constantes compartidas entre la página y el Service Worker.
 * Se carga con <script> en index.html y con importScripts() en sw.js,
 * por eso NO usa window ni document: todo cuelga de `self`
 * (en la página self === window; en el SW self === ServiceWorkerGlobalScope).
 */
(function (global) {
  'use strict';

  global.AGRO_CONFIG = {
    VERSION_APP: '1.0.0',

    // ---------- IndexedDB (Integrante 2) ----------
    DB_NOMBRE: 'agrovigilante-db',
    DB_VERSION: 1,
    STORES: {
      PARCELAS: 'parcelas_productores',
      PLAGAS: 'catalogo_plagas',
      OUTBOX: 'outbox_hallazgos',
      TRATAMIENTOS: 'bitacora_tratamientos'
    },
    ESTADOS: {
      PENDIENTE: 'pendiente',
      ALERTA_ROJA: 'alerta_roja',   // pendiente de enviar CON prioridad (severidad crítica)
      SINCRONIZADO: 'sincronizado'
    },

    // ---------- API REST simulada (Integrante 3) ----------
    // MODO 'remota'  → POST real a JSONPlaceholder (API pública de pruebas, responde 201).
    // MODO 'simulada'→ sólo verifica conectividad pidiendo ./data/ping.json sin caché.
    //                  Úsalo si JSONPlaceholder no responde el día de la defensa.
    API: {
      MODO: 'remota',
      URL_HALLAZGOS: 'https://jsonplaceholder.typicode.com/posts',
      URL_TRATAMIENTOS: 'https://jsonplaceholder.typicode.com/posts',
      URL_PING: './data/ping.json',
      TIMEOUT_MS: 15000,
      // false: se envía el "manifiesto" de cada foto (dimensiones, bytes, SHA-256),
      // no el binario, para no exceder el límite de tamaño de la API de pruebas.
      ENVIAR_FOTOS_BASE64: false
    },
    SYNC_TAG: 'sync-hallazgos',
    LOCK_SYNC: 'agrovigilante-sync',

    // ---------- Reglas de hardware (RN-01 / RN-03 / RN-04) ----------
    GPS: {
      PRECISION_MAX_M: 25,
      TIMEOUT_MS: 20000,
      ESPERA_ESTABILIZACION_MS: 30000
    },
    FOTO: {
      ANCHO_MAX: 800,
      CALIDAD_JPEG: 0.7,
      MIN: 1,
      MAX: 2
    }
  };
})(self);
