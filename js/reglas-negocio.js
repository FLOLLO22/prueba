/*
 * reglas-negocio.js – Motor de reglas agronómicas (Integrante 4)
 * ---------------------------------------------------------------
 * Funciones PURAS (sin DOM, sin IndexedDB): reciben datos y devuelven resultados.
 * Así se pueden probar aisladas y nadie puede "alterar la fórmula" desde la
 * interfaz: al guardar, app.js vuelve a llamar a construirHallazgo() con la
 * parcela y la plaga leídas de IndexedDB, ignorando lo que muestre la pantalla.
 *
 *  RN-01 Georreferenciación obligatoria (≤ 25 m, bandera baja_precision_gps o Plan B manual)
 *  RN-02 Validación de pertenencia al predio (Haversine vs radioMaxMetros)
 *  RN-03 Evidencia fotográfica: mínimo 1, máximo 2 (detalle + panorámica)
 *  RN-04 Fotos comprimidas: ancho ≤ 800 px, JPEG
 *  RN-05 Severidad: 1–15 leve · 16–40 moderado · >40 o cuarentenaria → crítico
 *  RN-06 Orden de tratamiento automática para moderado/crítico (ha × dosis/ha)
 *  RN-07 Inmutabilidad post-sincronización (se hace cumplir en db-helper.js)
 */
(function (global) {
  'use strict';

  var CFG = global.AGRO_CONFIG;
  var UMBRAL_GPS = CFG.GPS.PRECISION_MAX_M;

  var SEVERIDAD = { LEVE: 'leve', MODERADO: 'moderado', CRITICO: 'critico' };

  function redondear(valor, decimales) {
    var f = Math.pow(10, decimales);
    return Math.round(valor * f) / f;
  }

  /* ----------------------------- RN-05 ----------------------------- */
  function validarPorcentaje(p) {
    if (p === null || p === undefined || p === '' || isNaN(Number(p))) return 'Captura el porcentaje de afectación.';
    p = Number(p);
    if (Math.floor(p) !== p) return 'El porcentaje debe ser un número entero (1 a 100).';
    if (p < 1 || p > 100) return 'El porcentaje de afectación debe estar entre 1% y 100%.';
    return null;
  }

  function clasificarSeveridad(porcentaje, plaga) {
    var p = Number(porcentaje);
    var esCuarentenaria = !!(plaga && plaga.esCuarentenaria === true);
    var nivel;
    var motivo;
    if (p > 40 || esCuarentenaria) {
      nivel = SEVERIDAD.CRITICO;
      motivo = esCuarentenaria
        ? 'Plaga cuarentenaria: crítico sin importar el porcentaje (' + p + '%).'
        : 'Afectación mayor a 40% (' + p + '%).';
    } else if (p >= 16) {
      nivel = SEVERIDAD.MODERADO;
      motivo = 'Afectación entre 16% y 40%.';
    } else {
      nivel = SEVERIDAD.LEVE;
      motivo = 'Afectación entre 1% y 15%.';
    }
    var critico = nivel === SEVERIDAD.CRITICO;
    return {
      nivelSeveridad: nivel,
      requiereCuarentena: critico,       // bandera requiereCuarentena: true en todo crítico
      alertaRoja: critico,
      generaOrden: nivel !== SEVERIDAD.LEVE,
      esPlagaCuarentenaria: esCuarentenaria,
      motivo: motivo
    };
  }

  /* -------------------------- RN-01 / RN-02 -------------------------- */
  /**
   * @param ubicacion { metodo:'gps'|'manual', lectura, confirmadaBajaPrecision, manual:{surco,cuadrante} }
   */
  function evaluarUbicacion(ubicacion, parcela) {
    var r = {
      metodoUbicacion: ubicacion ? ubicacion.metodo : null,
      coordenadasFoco: null,
      ubicacionManual: null,
      validacionParcela: 'no_verificada',
      distanciaCentroMetros: null,
      bajaPrecisionGps: false,
      errores: []
    };
    if (!ubicacion || (!ubicacion.lectura && ubicacion.metodo !== 'manual')) {
      r.errores.push('RN-01: falta la ubicación del foco (GPS o Plan B manual).');
      return r;
    }

    if (ubicacion.metodo === 'manual') {
      var m = ubicacion.manual || {};
      var surco = Number(m.surco);
      if (!m.surco || isNaN(surco) || surco < 1 || Math.floor(surco) !== surco) {
        r.errores.push('RN-01 (Plan B): indica un número de surco válido (entero ≥ 1).');
      }
      if (!m.cuadrante || !String(m.cuadrante).trim()) {
        r.errores.push('RN-01 (Plan B): indica el cuadrante de la parcela.');
      }
      r.ubicacionManual = { surco: surco, cuadrante: String(m.cuadrante || '').trim().toUpperCase() };
      r.validacionParcela = 'no_verificada';
      return r;
    }

    var l = ubicacion.lectura;
    r.coordenadasFoco = { lat: l.lat, lng: l.lng, precisionMetros: l.precisionMetros, timestampGps: l.timestamp };

    if (l.precisionMetros > UMBRAL_GPS) {
      r.bajaPrecisionGps = true;
      if (!ubicacion.confirmadaBajaPrecision) {
        r.errores.push('RN-01: la precisión es de ' + l.precisionMetros + ' m (> ' + UMBRAL_GPS +
          ' m). Espera estabilización satelital o confirma la lectura con baja precisión.');
      }
      // RN-02 sólo aplica con coordenadas válidas (≤ 25 m): aquí no se verifica.
      r.validacionParcela = 'no_verificada';
      return r;
    }

    if (parcela) {
      var d = global.GeoHelper.distanciaMetros(l.lat, l.lng, parcela.latitudCentro, parcela.longitudCentro);
      r.distanciaCentroMetros = Math.round(d);
      r.validacionParcela = d > parcela.radioMaxMetros ? 'fuera_predio' : 'dentro_predio';
    }
    return r;
  }

  /* -------------------------- RN-03 / RN-04 -------------------------- */
  function validarFotos(fotos) {
    var errores = [];
    fotos = fotos || [];
    if (fotos.length < CFG.FOTO.MIN) errores.push('RN-03: se requiere al menos 1 fotografía en vivo del cultivo.');
    if (fotos.length > CFG.FOTO.MAX) errores.push('RN-03: máximo 2 fotografías (detalle y panorámica).');
    var tipos = {};
    fotos.forEach(function (f) {
      if (tipos[f.tipo]) errores.push('RN-03: sólo puede haber una foto de tipo "' + f.tipo + '".');
      tipos[f.tipo] = true;
      if (f.tipo !== 'detalle' && f.tipo !== 'panoramica') errores.push('RN-03: tipo de foto inválido.');
      if (f.ancho > CFG.FOTO.ANCHO_MAX) errores.push('RN-04: una foto excede ' + CFG.FOTO.ANCHO_MAX + ' px de ancho.');
      if (f.mime !== 'image/jpeg') errores.push('RN-04: las fotos deben estar en JPEG.');
    });
    return errores;
  }

  /* ----------------------------- RN-06 ----------------------------- */
  /**
   * Orden de tratamiento: hectáreas × dosis por hectárea.
   * - Por defecto toda la parcela (parcela.superficieHectareas).
   * - Puede limitarse al área afectada SÓLO si no es crítico; un crítico/cuarentena
   *   se trata en todo el predio para contener el foco.
   */
  function calcularOrden(datos) {
    var parcela = datos.parcela;
    var plaga = datos.plaga;
    var sev = datos.severidad;
    if (!sev.generaOrden) return { orden: null, errores: [] };

    var errores = [];
    var usarAfectada = datos.areaModo === 'afectada' && !sev.requiereCuarentena;
    var hectareas = parcela.superficieHectareas;
    if (usarAfectada) {
      var ha = Number(datos.hectareasAfectadas);
      if (isNaN(ha) || ha <= 0) errores.push('RN-06: indica las hectáreas afectadas (mayor a 0).');
      else if (ha > parcela.superficieHectareas) errores.push('RN-06: el área afectada no puede superar la superficie de la parcela (' + parcela.superficieHectareas + ' ha).');
      else hectareas = ha;
    }
    var total = redondear(hectareas * plaga.dosisPorHectarea, 3);
    return {
      errores: errores,
      orden: {
        hectareasATratar: redondear(hectareas, 2),
        baseCalculo: usarAfectada ? 'area_afectada' : 'parcela_completa',
        insumoSugerido: plaga.insumoRecomendado,
        dosisPorHectarea: plaga.dosisPorHectarea,
        unidadDosis: plaga.unidadDosis,
        cantidadTotalInsumo: total,
        formula: redondear(hectareas, 2) + ' ha × ' + plaga.dosisPorHectarea + ' ' + plaga.unidadDosis + '/ha = ' + total + ' ' + plaga.unidadDosis,
        requiereCuarentena: sev.requiereCuarentena
      }
    };
  }

  /* --------------------------- Folios --------------------------- */
  function dos(n) { return (n < 10 ? '0' : '') + n; }
  function generarFolio(fecha) {
    var d = fecha || new Date();
    var aleatorio = Math.random().toString(36).slice(2, 6).toUpperCase();
    while (aleatorio.length < 4) aleatorio += '0';
    return 'HZ-' + d.getFullYear() + dos(d.getMonth() + 1) + dos(d.getDate()) + '-' +
      dos(d.getHours()) + dos(d.getMinutes()) + dos(d.getSeconds()) + '-' + aleatorio;
  }
  function folioOrdenDe(folioHallazgo) {
    return 'OT-' + folioHallazgo.slice(3);
  }

  /* ---------------------- Validación integral ---------------------- */
  /**
   * Aplica TODAS las reglas y, si pasan, construye el hallazgo y su orden.
   * @returns { ok, errores[], hallazgo, orden, severidad, ubicacion }
   */
  function construirHallazgo(borrador, contexto) {
    var parcela = contexto.parcela;
    var plaga = contexto.plaga;
    var tecnico = contexto.tecnico;
    var errores = [];

    if (!tecnico) errores.push('Selecciona el técnico que levanta el reporte (Ajustes).');
    if (!parcela) errores.push('Selecciona la parcela inspeccionada.');
    if (!plaga) errores.push('Selecciona la plaga detectada.');
    if (parcela && plaga && plaga.cultivoAfectado !== parcela.tipoCultivo) {
      errores.push('La plaga seleccionada no afecta al cultivo de esta parcela.');
    }

    // RN-01 / RN-02
    var ubic = evaluarUbicacion(borrador.ubicacion, parcela);
    errores = errores.concat(ubic.errores);
    if (ubic.validacionParcela === 'fuera_predio' && !borrador.focoColindanteConfirmado) {
      errores.push('RN-02: el punto está a ' + ubic.distanciaCentroMetros + ' m del centro (radio ' +
        parcela.radioMaxMetros + ' m). Confirma si es un foco colindante.');
    }

    // RN-03 / RN-04
    errores = errores.concat(validarFotos(borrador.fotos));

    // RN-05
    var errP = validarPorcentaje(borrador.porcentajeAfectacion);
    if (errP) errores.push('RN-05: ' + errP);

    var resultado = { ok: false, errores: errores, ubicacion: ubic, severidad: null, hallazgo: null, orden: null };
    if (errP || !parcela || !plaga) return resultado;

    var sev = clasificarSeveridad(borrador.porcentajeAfectacion, plaga);
    resultado.severidad = sev;

    // RN-06
    var calc = calcularOrden({
      parcela: parcela, plaga: plaga, severidad: sev,
      areaModo: borrador.areaModo, hectareasAfectadas: borrador.hectareasAfectadas
    });
    errores = errores.concat(calc.errores);
    resultado.errores = errores;
    if (errores.length) return resultado;

    var ahora = new Date();
    var folio = borrador.folioHallazgo || generarFolio(ahora);
    var banderas = [];
    if (ubic.bajaPrecisionGps) banderas.push('baja_precision_gps');
    if (ubic.metodoUbicacion === 'manual') banderas.push('ubicacion_manual');
    if (ubic.validacionParcela === 'fuera_predio') banderas.push('foco_colindante');

    var hallazgo = {
      folioHallazgo: folio,
      idParcela: parcela.idParcela,
      idTecnico: tecnico.idTecnico,
      codigoPlaga: plaga.codigoPlaga,
      timestampCaptura: borrador.timestampCaptura || ahora.toISOString(),
      coordenadasFoco: ubic.coordenadasFoco,
      metodoUbicacion: ubic.metodoUbicacion,
      ubicacionManual: ubic.ubicacionManual,
      validacionParcela: ubic.validacionParcela,
      distanciaCentroMetros: ubic.distanciaCentroMetros,
      focoColindanteConfirmado: ubic.validacionParcela === 'fuera_predio' ? true : false,
      banderas: banderas,
      porcentajeAfectacion: Number(borrador.porcentajeAfectacion),
      nivelSeveridad: sev.nivelSeveridad,
      requiereCuarentena: sev.requiereCuarentena,
      esPlagaCuarentenaria: sev.esPlagaCuarentenaria,
      fotos: borrador.fotos,
      observaciones: String(borrador.observaciones || '').slice(0, 500),
      // denormalizados para el tablero regional
      tipoCultivo: parcela.tipoCultivo,
      zona: parcela.zona || 'Sin zona',
      nombrePredio: parcela.nombrePredio,
      nombrePlaga: plaga.nombreComun,
      estado: sev.alertaRoja ? CFG.ESTADOS.ALERTA_ROJA : CFG.ESTADOS.PENDIENTE,
      folioOrden: null,
      versionApp: CFG.VERSION_APP
    };

    var orden = null;
    if (calc.orden) {
      orden = calc.orden;
      orden.folioOrden = folioOrdenDe(folio);
      orden.folioHallazgoOrigen = folio;
      orden.idParcela = parcela.idParcela;
      orden.codigoPlaga = plaga.codigoPlaga;
      orden.nombrePredio = parcela.nombrePredio;
      orden.tipoCultivo = parcela.tipoCultivo;
      orden.estatusAplicacion = 'pendiente_aplicar';
      orden.estado = CFG.ESTADOS.PENDIENTE;
      orden.fechaGeneracion = ahora.toISOString();
      hallazgo.folioOrden = orden.folioOrden;
    }

    resultado.ok = true;
    resultado.hallazgo = hallazgo;
    resultado.orden = orden;
    return resultado;
  }

  global.Reglas = {
    SEVERIDAD: SEVERIDAD,
    validarPorcentaje: validarPorcentaje,
    clasificarSeveridad: clasificarSeveridad,
    evaluarUbicacion: evaluarUbicacion,
    validarFotos: validarFotos,
    calcularOrden: calcularOrden,
    construirHallazgo: construirHallazgo,
    generarFolio: generarFolio,
    folioOrdenDe: folioOrdenDe
  };
})(self);
