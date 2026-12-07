/*
 * ui.js – Utilidades de interfaz: toasts, modales con Promise, tarjetas de
 * Pre-Permiso y formateadores. Sin frameworks.
 */
(function (global) {
  'use strict';

  var doc = global.document;

  function $(sel, raiz) { return (raiz || doc).querySelector(sel); }
  function $$(sel, raiz) { return Array.prototype.slice.call((raiz || doc).querySelectorAll(sel)); }

  function esc(texto) {
    return String(texto === null || texto === undefined ? '' : texto)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /* ------------------------------ Toasts ------------------------------ */
  function toast(mensaje, tipo, ms) {
    var zona = $('#toasts');
    var t = doc.createElement('div');
    t.className = 'toast toast-' + (tipo || 'info');
    t.setAttribute('role', tipo === 'error' || tipo === 'alerta' ? 'alert' : 'status');
    t.textContent = mensaje;
    zona.appendChild(t);
    setTimeout(function () {
      t.classList.add('saliendo');
      setTimeout(function () { if (t.parentNode) t.parentNode.removeChild(t); }, 300);
    }, ms || 3800);
  }

  /* ------------------------------ Modales ------------------------------ */
  /**
   * Abre un modal y devuelve Promise con el `valor` del botón pulsado.
   * opciones: { titulo, html, botones:[{texto, valor, clase}], alAbrir(raiz), clase }
   */
  function modal(opciones) {
    return new Promise(function (resolve) {
      var fondo = doc.createElement('div');
      fondo.className = 'modal-fondo';
      var caja = doc.createElement('div');
      caja.className = 'modal ' + (opciones.clase || '');
      caja.setAttribute('role', 'dialog');
      caja.setAttribute('aria-modal', 'true');
      caja.setAttribute('aria-label', opciones.titulo || 'Diálogo');

      var botones = (opciones.botones || [{ texto: 'Aceptar', valor: true, clase: 'btn-primario' }])
        .map(function (b, i) {
          return '<button type="button" class="btn ' + (b.clase || 'btn-secundario') + '" data-i="' + i + '">' + esc(b.texto) + '</button>';
        }).join('');

      caja.innerHTML =
        (opciones.titulo ? '<h2 class="modal-titulo">' + esc(opciones.titulo) + '</h2>' : '') +
        '<div class="modal-cuerpo">' + (opciones.html || '') + '</div>' +
        '<div class="modal-acciones">' + botones + '</div>';
      fondo.appendChild(caja);
      doc.body.appendChild(fondo);
      doc.body.classList.add('con-modal');

      function cerrar(valor) {
        if (fondo.parentNode) fondo.parentNode.removeChild(fondo);
        if (!$('.modal-fondo')) doc.body.classList.remove('con-modal');
        resolve(valor);
      }
      $$('.modal-acciones button', caja).forEach(function (btn) {
        btn.addEventListener('click', function () {
          var b = opciones.botones ? opciones.botones[Number(btn.getAttribute('data-i'))] : { valor: true };
          if (b.validar && !b.validar(caja)) return;
          cerrar(b.obtenerValor ? b.obtenerValor(caja) : b.valor);
        });
      });
      if (opciones.alAbrir) opciones.alAbrir(caja, cerrar);
      var primero = $('.modal-acciones button:last-child', caja);
      if (primero) primero.focus();
    });
  }

  function confirmar(titulo, mensajeHtml, textoSi, claseSi) {
    return modal({
      titulo: titulo,
      html: mensajeHtml,
      botones: [
        { texto: 'Cancelar', valor: false, clase: 'btn-secundario' },
        { texto: textoSi || 'Confirmar', valor: true, clase: claseSi || 'btn-primario' }
      ]
    });
  }

  /**
   * Tarjeta de Pre-Permiso UX: explica POR QUÉ se necesita el recurso antes de que
   * el navegador muestre su diálogo. El diálogo nativo sólo aparece si se pulsa "Permitir".
   */
  function prePermiso(cfg) {
    var lista = (cfg.detalles || []).map(function (d) { return '<li>' + esc(d) + '</li>'; }).join('');
    return modal({
      titulo: cfg.titulo,
      clase: 'modal-prepermiso',
      html:
        '<div class="prepermiso-icono" aria-hidden="true">' + cfg.icono + '</div>' +
        '<p class="prepermiso-proposito">' + esc(cfg.proposito) + '</p>' +
        '<ul class="prepermiso-lista">' + lista + '</ul>' +
        '<p class="prepermiso-nota">Después de pulsar <strong>Permitir</strong>, tu teléfono mostrará su propio aviso de permiso.' +
        ' Puedes revocarlo cuando quieras desde los ajustes del navegador.</p>',
      botones: [
        { texto: 'Ahora no', valor: false, clase: 'btn-secundario' },
        { texto: 'Permitir', valor: true, clase: 'btn-primario' }
      ]
    });
  }

  /* --------------------------- Formateadores --------------------------- */
  var CULTIVOS = { cana: 'Caña de azúcar', sorgo: 'Sorgo', hortalizas: 'Hortalizas', vivero: 'Vivero' };
  var ESTADOS = { pendiente: 'Pendiente', alerta_roja: 'Alerta roja · pendiente', sincronizado: 'Sincronizado' };
  var ESTATUS = { pendiente_aplicar: 'Pendiente de aplicar', en_aplicacion: 'En aplicación', aplicado: 'Aplicado' };
  var VALIDACION = { dentro_predio: 'Dentro del predio', fuera_predio: 'Fuera del predio (colindante)', no_verificada: 'No verificada' };

  function cultivo(c) { return CULTIVOS[c] || c; }
  function estado(e) { return ESTADOS[e] || e; }
  function estatus(e) { return ESTATUS[e] || e; }
  function validacion(v) { return VALIDACION[v] || v; }

  function fecha(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    return d.toLocaleString('es-MX', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  function bytes(n) {
    if (n === null || n === undefined) return '—';
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
    return (n / 1073741824).toFixed(2) + ' GB';
  }

  function chipSeveridad(nivel) {
    return '<span class="chip chip-' + esc(nivel) + '">' + esc(nivel ? nivel.toUpperCase() : '—') + '</span>';
  }

  function chipEstado(e) {
    return '<span class="chip chip-estado-' + esc(e) + '">' + esc(estado(e)) + '</span>';
  }

  global.UI = {
    $: $, $$: $$, esc: esc,
    toast: toast, modal: modal, confirmar: confirmar, prePermiso: prePermiso,
    cultivo: cultivo, estado: estado, estatus: estatus, validacion: validacion,
    fecha: fecha, bytes: bytes, chipSeveridad: chipSeveridad, chipEstado: chipEstado,
    CULTIVOS: CULTIVOS
  };
})(self);
