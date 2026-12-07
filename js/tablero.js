/*
 * tablero.js – Tablero regional de contingencias (Integrante 4)
 * --------------------------------------------------------------
 * Agrega los hallazgos y órdenes de IndexedDB por cultivo y por zona,
 * detecta alertas tempranas de propagación (misma plaga en varias parcelas
 * de la misma zona) y dibuja un croquis offline de los focos de una parcela.
 */
(function (global) {
  'use strict';

  var UI = global.UI;
  var VENTANA_DIAS = 14;

  function estaActiva(h, ordenPorFolio) {
    if (h.nivelSeveridad === 'leve') return false;
    var o = ordenPorFolio[h.folioHallazgo];
    return !o || o.estatusAplicacion !== 'aplicado';
  }

  function calcularResumen(hallazgos, ordenes) {
    var ordenPorFolio = {};
    ordenes.forEach(function (o) { ordenPorFolio[o.folioHallazgoOrigen] = o; });

    var r = {
      total: hallazgos.length,
      pendientesSync: 0,
      alertasRojas: 0,
      contingenciasActivas: 0,
      enVigilancia: 0,
      ordenesPorAplicar: 0,
      porCultivo: {},
      insumos: {},
      alertasZona: []
    };

    var limite = Date.now() - VENTANA_DIAS * 86400000;
    var porZonaPlaga = {};

    hallazgos.forEach(function (h) {
      if (h.estado !== 'sincronizado') r.pendientesSync++;
      var activa = estaActiva(h, ordenPorFolio);
      if (activa) r.contingenciasActivas++;
      if (activa && h.nivelSeveridad === 'critico') r.alertasRojas++;
      if (h.nivelSeveridad === 'leve') r.enVigilancia++;

      var c = r.porCultivo[h.tipoCultivo] || (r.porCultivo[h.tipoCultivo] = { leve: 0, moderado: 0, critico: 0, activas: 0, sumaPct: 0, n: 0 });
      c[h.nivelSeveridad]++;
      c.sumaPct += h.porcentajeAfectacion;
      c.n++;
      if (activa) c.activas++;

      if (new Date(h.timestampCaptura).getTime() >= limite && h.nivelSeveridad !== 'leve') {
        var clave = h.zona + '|' + h.codigoPlaga;
        var g = porZonaPlaga[clave] || (porZonaPlaga[clave] = { zona: h.zona, plaga: h.nombrePlaga, parcelas: {}, critico: false, cuarentenaria: false });
        g.parcelas[h.nombrePredio] = true;
        if (h.nivelSeveridad === 'critico') g.critico = true;
        if (h.esPlagaCuarentenaria) g.cuarentenaria = true;
      }
    });

    ordenes.forEach(function (o) {
      if (o.estatusAplicacion !== 'aplicado') {
        r.ordenesPorAplicar++;
        var k = o.insumoSugerido + '|' + o.unidadDosis;
        r.insumos[k] = (r.insumos[k] || 0) + o.cantidadTotalInsumo;
      }
    });

    // Alerta temprana: plaga cuarentenaria en la zona, o la misma plaga en ≥ 2 parcelas.
    Object.keys(porZonaPlaga).forEach(function (k) {
      var g = porZonaPlaga[k];
      var nombres = Object.keys(g.parcelas);
      if (g.cuarentenaria || nombres.length >= 2) {
        r.alertasZona.push({
          zona: g.zona,
          plaga: g.plaga,
          parcelas: nombres,
          nivel: g.cuarentenaria || g.critico ? 'critico' : 'moderado',
          motivo: g.cuarentenaria ? 'Plaga cuarentenaria detectada en la zona' : 'Misma plaga en ' + nombres.length + ' parcelas: posible propagación'
        });
      }
    });
    return r;
  }

  function render(contenedor, r) {
    var tarjetas =
      '<div class="kpis">' +
      kpi('Contingencias activas', r.contingenciasActivas, r.contingenciasActivas ? 'kpi-moderado' : '') +
      kpi('Alertas rojas', r.alertasRojas, r.alertasRojas ? 'kpi-critico' : '') +
      kpi('Pendientes de enviar', r.pendientesSync, r.pendientesSync ? 'kpi-pendiente' : '') +
      kpi('Órdenes por aplicar', r.ordenesPorAplicar, '') +
      '</div>';

    var filas = Object.keys(r.porCultivo).map(function (c) {
      var d = r.porCultivo[c];
      return '<tr><th scope="row">' + UI.esc(UI.cultivo(c)) + '</th><td>' + d.leve + '</td><td>' + d.moderado +
        '</td><td class="td-critico">' + d.critico + '</td><td>' + d.activas + '</td><td>' + (d.sumaPct / d.n).toFixed(0) + '%</td></tr>';
    }).join('');
    var tabla = filas
      ? '<div class="tabla-scroll"><table class="tabla"><caption>Contingencias por cultivo</caption><thead><tr><th>Cultivo</th><th>Leve</th><th>Mod.</th><th>Crít.</th><th>Activas</th><th>% prom.</th></tr></thead><tbody>' + filas + '</tbody></table></div>'
      : '<p class="vacio">Aún no hay hallazgos registrados en este dispositivo.</p>';

    var alertas = r.alertasZona.length
      ? r.alertasZona.map(function (a) {
        return '<div class="alerta-zona alerta-' + a.nivel + '"><strong>Zona ' + UI.esc(a.zona) + ': ' + UI.esc(a.plaga) + '</strong>' +
          '<span>' + UI.esc(a.motivo) + '</span><small>' + UI.esc(a.parcelas.join(' · ')) + '</small></div>';
      }).join('')
      : '<p class="vacio">Sin alertas de propagación en los últimos ' + VENTANA_DIAS + ' días.</p>';

    var insumos = Object.keys(r.insumos).map(function (k) {
      var p = k.split('|');
      return '<li><span>' + UI.esc(p[0]) + '</span><strong>' + (Math.round(r.insumos[k] * 1000) / 1000) + ' ' + UI.esc(p[1]) + '</strong></li>';
    }).join('');

    contenedor.innerHTML = tarjetas +
      '<section class="tarjeta"><h3>Alertas tempranas por zona</h3>' + alertas + '</section>' +
      '<section class="tarjeta">' + tabla + '</section>' +
      (insumos ? '<section class="tarjeta"><h3>Insumos requeridos (órdenes no aplicadas)</h3><ul class="lista-insumos">' + insumos + '</ul></section>' : '');
  }

  function kpi(titulo, valor, clase) {
    return '<div class="kpi ' + clase + '"><span class="kpi-valor">' + valor + '</span><span class="kpi-titulo">' + UI.esc(titulo) + '</span></div>';
  }

  /**
   * Croquis offline: centroide y radio del predio + focos (proyección local en metros).
   * No necesita mapas en línea, sirve para orientar a la cuadrilla en campo.
   */
  function dibujarCroquis(canvas, parcela, hallazgos) {
    var dpr = global.devicePixelRatio || 1;
    var anchoCss = canvas.clientWidth || 320;
    var altoCss = Math.round(anchoCss * 0.75);
    canvas.style.height = altoCss + 'px';
    canvas.width = anchoCss * dpr;
    canvas.height = altoCss * dpr;
    var ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#f7fee7';
    ctx.fillRect(0, 0, anchoCss, altoCss);
    if (!parcela) return;

    var focos = hallazgos.filter(function (h) { return h.idParcela === parcela.idParcela && h.coordenadasFoco; });
    var mPorGradoLat = 111320;
    var mPorGradoLng = 111320 * Math.cos(parcela.latitudCentro * Math.PI / 180);
    var puntos = focos.map(function (h) {
      return {
        x: (h.coordenadasFoco.lng - parcela.longitudCentro) * mPorGradoLng,
        y: (h.coordenadasFoco.lat - parcela.latitudCentro) * mPorGradoLat,
        h: h
      };
    });
    var extension = parcela.radioMaxMetros * 1.3;
    puntos.forEach(function (p) { extension = Math.max(extension, Math.abs(p.x) * 1.15, Math.abs(p.y) * 1.15); });
    var escala = (Math.min(anchoCss, altoCss) / 2 - 16) / extension;
    var cx = anchoCss / 2;
    var cy = altoCss / 2;

    // Predio
    ctx.beginPath();
    ctx.arc(cx, cy, parcela.radioMaxMetros * escala, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(22,101,52,0.12)';
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = '#166534';
    ctx.setLineDash([8, 6]);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#166534';
    ctx.fillRect(cx - 4, cy - 4, 8, 8);

    // Norte y escala
    ctx.fillStyle = '#111';
    ctx.font = 'bold 14px system-ui, sans-serif';
    ctx.fillText('N ↑', anchoCss - 40, 22);
    var barra = 50 * escala;
    var etiqueta = '50 m';
    if (barra < 30) { barra = 200 * escala; etiqueta = '200 m'; }
    if (barra > 120) { barra = 10 * escala; etiqueta = '10 m'; }
    ctx.fillRect(12, altoCss - 16, barra, 4);
    ctx.fillText(etiqueta, 12, altoCss - 22);

    var colores = { leve: '#ca8a04', moderado: '#ea580c', critico: '#dc2626' };
    puntos.forEach(function (p, i) {
      var x = cx + p.x * escala;
      var y = cy - p.y * escala;
      ctx.beginPath();
      ctx.arc(x, y, 9, 0, Math.PI * 2);
      ctx.fillStyle = colores[p.h.nivelSeveridad] || '#111';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#fff';
      ctx.stroke();
      ctx.fillStyle = '#fff';
      ctx.font = 'bold 11px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(String(i + 1), x, y + 4);
      ctx.textAlign = 'left';
    });
    return puntos.length;
  }

  global.Tablero = {
    calcularResumen: calcularResumen,
    render: render,
    dibujarCroquis: dibujarCroquis
  };
})(self);
