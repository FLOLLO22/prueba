/*
 * install-helper.js – Instalabilidad multiplataforma (Integrante 1)
 * -----------------------------------------------------------------
 * Android/Chrome/Edge: se captura `beforeinstallprompt`, se evita el mini-banner
 *   automático y se muestra nuestro botón "Instalar"; al pulsarlo se llama prompt().
 * iOS/iPadOS (Safari no emite beforeinstallprompt): se detecta la plataforma y se
 *   muestran instrucciones visuales: Compartir → "Agregar a pantalla de inicio".
 * Si la app ya corre instalada (display-mode standalone / navigator.standalone)
 *   no se muestra nada.
 */
(function (global) {
  'use strict';

  var eventoDiferido = null;
  var alCambiar = function () {};

  function esIOS() {
    var nav = global.navigator;
    var ua = nav.userAgent || '';
    // iPadOS 13+ se presenta como "MacIntel" pero con pantalla táctil.
    return /iPad|iPhone|iPod/.test(ua) || (nav.platform === 'MacIntel' && nav.maxTouchPoints > 1);
  }

  function esSafariIOS() {
    var ua = global.navigator.userAgent || '';
    return esIOS() && !/CriOS|FxiOS|EdgiOS|OPiOS|GSA\//.test(ua);
  }

  function esAndroid() {
    return /Android/i.test(global.navigator.userAgent || '');
  }

  function estaInstalada() {
    var mm = global.matchMedia && global.matchMedia('(display-mode: standalone)').matches;
    return !!(mm || global.navigator.standalone === true);
  }

  /** 'instalada' | 'prompt' (Chrome listo) | 'ios' | 'manual' */
  function modo() {
    if (estaInstalada()) return 'instalada';
    if (eventoDiferido) return 'prompt';
    if (esIOS()) return 'ios';
    return 'manual';
  }

  function iniciar(callback) {
    alCambiar = callback || alCambiar;
    global.addEventListener('beforeinstallprompt', function (e) {
      e.preventDefault();          // guardamos el evento para lanzarlo con NUESTRO botón
      eventoDiferido = e;
      alCambiar(modo());
    });
    global.addEventListener('appinstalled', function () {
      eventoDiferido = null;
      alCambiar('instalada');
    });
    alCambiar(modo());
  }

  /** Lanza el diálogo nativo (sólo Chrome/Edge/Android). Promise<'accepted'|'dismissed'> */
  function instalar() {
    if (!eventoDiferido) return Promise.resolve('no_disponible');
    var e = eventoDiferido;
    eventoDiferido = null;          // prompt() sólo se puede llamar una vez por evento
    e.prompt();
    return e.userChoice.then(function (r) {
      alCambiar(modo());
      return r.outcome;
    });
  }

  var ICONO_COMPARTIR =
    '<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true" class="ico-compartir">' +
    '<path d="M12 3v12M7.5 7.5 12 3l4.5 4.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>' +
    '<path d="M8 10H6a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-9a1 1 0 0 0-1-1h-2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
  var ICONO_AGREGAR =
    '<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><rect x="3.5" y="3.5" width="17" height="17" rx="4" fill="none" stroke="currentColor" stroke-width="2"/>' +
    '<path d="M12 8v8M8 12h8" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';

  function htmlInstruccionesIOS() {
    var aviso = esSafariIOS() ? '' :
      '<p class="aviso">Estás en un navegador distinto a Safari. En iOS 16.4 o superior también funciona desde el menú Compartir; ' +
      'en versiones anteriores abre esta página en <strong>Safari</strong>.</p>';
    return aviso +
      '<ol class="pasos-ios">' +
      '<li><span class="paso-ico">' + ICONO_COMPARTIR + '</span> Toca el botón <strong>Compartir</strong> (barra inferior en iPhone, superior en iPad).</li>' +
      '<li><span class="paso-ico">' + ICONO_AGREGAR + '</span> Desliza y elige <strong>Agregar a pantalla de inicio</strong>.</li>' +
      '<li><span class="paso-ico">✓</span> Pulsa <strong>Agregar</strong>. Abre AgroVigilante desde su ícono para usarla sin conexión.</li>' +
      '</ol>' +
      '<p class="nota">En iPhone la app instalada guarda sus datos aparte de Safari: registra tus hallazgos desde el ícono instalado.</p>';
  }

  function htmlInstruccionesManual() {
    if (esAndroid()) {
      return '<ol class="pasos-ios"><li>Abre el menú <strong>⋮</strong> del navegador.</li>' +
        '<li>Elige <strong>Instalar aplicación</strong> o <strong>Agregar a pantalla principal</strong>.</li></ol>';
    }
    return '<p>Usa el ícono de instalación de la barra de direcciones (Chrome/Edge) o el menú del navegador → <strong>Instalar AgroVigilante</strong>.</p>';
  }

  global.InstallHelper = {
    iniciar: iniciar,
    instalar: instalar,
    modo: modo,
    esIOS: esIOS,
    esSafariIOS: esSafariIOS,
    esAndroid: esAndroid,
    estaInstalada: estaInstalada,
    htmlInstruccionesIOS: htmlInstruccionesIOS,
    htmlInstruccionesManual: htmlInstruccionesManual
  };
})(self);
