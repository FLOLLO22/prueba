/*
 * camera-helper.js – Módulo reutilizable de cámara y compresión (Integrante 3)
 * ---------------------------------------------------------------------------
 * RN-03: evidencia en vivo (getUserMedia) previa tarjeta de Pre-Permiso.
 * RN-04: cada foto se redimensiona en un <canvas> oculto a máx. 800 px de ancho
 *        y se codifica JPEG calidad 0.7 antes de guardarse en IndexedDB.
 * Recursos: track.stop() inmediatamente después de capturar (se apaga el LED).
 *
 * Compatibilidad iOS/Safari:
 *  - El <video> lleva autoplay + playsinline + muted (sin playsinline iOS abre
 *    el reproductor a pantalla completa y sin muted no permite autoplay).
 *  - En iOS videoWidth puede valer 0 hasta que el video está reproduciéndose:
 *    se espera a que haya dimensiones reales antes de habilitar la captura.
 *  - Se guarda la foto como ArrayBuffer (no Blob) porque versiones antiguas de
 *    Safari fallaban al persistir Blobs en IndexedDB.
 *  - Tras comprimir se reduce el canvas a 0×0 para liberar memoria (límite de canvas en iOS).
 *  - Plan B: si no hay getUserMedia se usa <input type="file" capture="environment">,
 *    que también abre la cámara en vivo y pasa por la MISMA compresión.
 */
(function (global) {
  'use strict';

  var CFG = global.AGRO_CONFIG.FOTO;
  var streamActivo = null;
  var videoActivo = null;

  function soportaGetUserMedia() {
    var md = global.navigator && global.navigator.mediaDevices;
    return !!(md && typeof md.getUserMedia === 'function');
  }

  function prepararVideo(video) {
    // Propiedades Y atributos: Safari revisa los atributos al iniciar la reproducción.
    video.setAttribute('autoplay', '');
    video.setAttribute('playsinline', '');
    video.setAttribute('muted', '');
    video.autoplay = true;
    video.playsInline = true;
    video.muted = true;
  }

  function esperarDimensiones(video, msMax) {
    return new Promise(function (resolve, reject) {
      var inicio = Date.now();
      (function revisar() {
        if (video.videoWidth > 0 && video.videoHeight > 0) {
          resolve({ ancho: video.videoWidth, alto: video.videoHeight });
        } else if (Date.now() - inicio > msMax) {
          reject({ name: 'SinVideo', message: 'La cámara no entregó imagen.' });
        } else {
          setTimeout(revisar, 100);
        }
      })();
    });
  }

  /** Abre la cámara trasera y la muestra en `video`. Resuelve con las dimensiones reales. */
  function abrir(video) {
    if (!soportaGetUserMedia()) {
      return Promise.reject({ name: 'NoSoportado', message: 'getUserMedia no disponible' });
    }
    detener();
    prepararVideo(video);
    var md = global.navigator.mediaDevices;
    var ideales = {
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } }
    };
    return md.getUserMedia(ideales)
      .catch(function (err) {
        // Algunos Android/iPhone antiguos rechazan las restricciones ideales.
        if (err && (err.name === 'OverconstrainedError' || err.name === 'ConstraintNotSatisfiedError')) {
          return md.getUserMedia({ audio: false, video: true });
        }
        throw err;
      })
      .then(function (stream) {
        streamActivo = stream;
        videoActivo = video;
        video.srcObject = stream;
        var reproduccion = video.play();
        if (reproduccion && reproduccion.catch) reproduccion.catch(function () { /* iOS reintenta al tener datos */ });
        return esperarDimensiones(video, 6000);
      });
  }

  /** Libera la cámara: track.stop() en cada pista y desconecta el video. */
  function detener() {
    if (streamActivo) {
      streamActivo.getTracks().forEach(function (track) { track.stop(); });
    }
    if (videoActivo) {
      try { videoActivo.pause(); } catch (e) { /* nada */ }
      videoActivo.srcObject = null;
    }
    streamActivo = null;
    videoActivo = null;
  }

  function estaActiva() {
    return !!streamActivo;
  }

  function obtenerCanvas() {
    var c = global.document.getElementById('canvas-compresion');
    if (!c) {
      c = global.document.createElement('canvas');
      c.id = 'canvas-compresion';
      c.hidden = true;
    }
    return c;
  }

  function canvasABlob(canvas, tipo, calidad) {
    return new Promise(function (resolve, reject) {
      if (canvas.toBlob) {
        canvas.toBlob(function (b) {
          if (b) resolve(b);
          else reject(new Error('No se pudo codificar la imagen'));
        }, tipo, calidad);
        return;
      }
      // Respaldo para navegadores sin toBlob
      try {
        var dataUrl = canvas.toDataURL(tipo, calidad);
        var bin = global.atob(dataUrl.split(',')[1]);
        var arr = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        resolve(new Blob([arr], { type: tipo }));
      } catch (e) {
        reject(e);
      }
    });
  }

  function blobABuffer(blob) {
    return new Promise(function (resolve, reject) {
      var lector = new FileReader();       // FileReader: compatible con Safari < 14
      lector.onload = function () { resolve(lector.result); };
      lector.onerror = function () { reject(lector.error); };
      lector.readAsArrayBuffer(blob);
    });
  }

  function sha256Hex(buffer) {
    var sutil = global.crypto && global.crypto.subtle;
    if (!sutil) return Promise.resolve(null);
    return sutil.digest('SHA-256', buffer).then(function (hash) {
      return Array.prototype.map.call(new Uint8Array(hash), function (b) {
        return ('0' + b.toString(16)).slice(-2);
      }).join('');
    }).catch(function () { return null; });
  }

  /**
   * RN-04: redimensiona a ancho máx. 800 px (manteniendo proporción) y codifica JPEG 0.7.
   * `fuente` puede ser un <video> o un <img>.
   */
  function comprimir(fuente, anchoOriginal, altoOriginal, tipoFoto) {
    var canvas = obtenerCanvas();
    var ancho = Math.min(CFG.ANCHO_MAX, anchoOriginal);
    var alto = Math.round(altoOriginal * (ancho / anchoOriginal));
    canvas.width = ancho;
    canvas.height = alto;
    var ctx = canvas.getContext('2d');
    ctx.drawImage(fuente, 0, 0, ancho, alto);

    return canvasABlob(canvas, 'image/jpeg', CFG.CALIDAD_JPEG).then(function (blob) {
      canvas.width = 0;   // liberar memoria de inmediato (iOS)
      canvas.height = 0;
      return blobABuffer(blob).then(function (buffer) {
        return sha256Hex(buffer).then(function (hash) {
          return {
            tipo: tipoFoto,                     // 'detalle' | 'panoramica'
            mime: 'image/jpeg',
            ancho: ancho,
            alto: alto,
            anchoOriginal: anchoOriginal,
            altoOriginal: altoOriginal,
            calidad: CFG.CALIDAD_JPEG,
            bytes: buffer.byteLength,
            sha256: hash,                       // huella para trazabilidad (RN-07)
            capturadaEn: new Date().toISOString(),
            datos: buffer
          };
        });
      });
    });
  }

  /** Toma el cuadro actual del video, APAGA la cámara y comprime. */
  function capturar(video, tipoFoto) {
    if (!streamActivo) return Promise.reject({ name: 'SinCamara', message: 'La cámara no está activa' });
    var w = video.videoWidth;
    var h = video.videoHeight;
    // Copia del cuadro a resolución completa ANTES de apagar la cámara.
    var cuadro = global.document.createElement('canvas');
    cuadro.width = w;
    cuadro.height = h;
    cuadro.getContext('2d').drawImage(video, 0, 0, w, h);
    detener();                               // track.stop() inmediatamente después de capturar
    return comprimir(cuadro, w, h, tipoFoto).then(function (foto) {
      cuadro.width = 0;
      cuadro.height = 0;
      foto.metodo = 'getUserMedia';
      return foto;
    });
  }

  /** Plan B: archivo de <input type="file" capture="environment">. */
  function desdeArchivo(archivo, tipoFoto) {
    return new Promise(function (resolve, reject) {
      if (!archivo || !/^image\//.test(archivo.type)) {
        reject({ name: 'TipoInvalido', message: 'El archivo no es una imagen.' });
        return;
      }
      var url = URL.createObjectURL(archivo);
      var img = new Image();
      img.onload = function () {
        comprimir(img, img.naturalWidth, img.naturalHeight, tipoFoto)
          .then(function (foto) {
            URL.revokeObjectURL(url);
            foto.metodo = 'input-capture';
            resolve(foto);
          })
          .catch(function (e) {
            URL.revokeObjectURL(url);
            reject(e);
          });
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        reject({ name: 'ImagenIlegible', message: 'No se pudo leer la imagen.' });
      };
      img.src = url;
    });
  }

  /** Flujo ético: Pre-Permiso → getUserMedia. */
  function abrirConPrePermiso(mostrarPrePermiso, video) {
    return mostrarPrePermiso().then(function (acepto) {
      if (!acepto) throw { name: 'Cancelado', message: 'El técnico canceló el uso de la cámara.' };
      return abrir(video);
    });
  }

  function describirError(err) {
    var n = err && err.name;
    var ios = global.GeoHelper && global.GeoHelper.esIOS();
    if (n === 'Cancelado') return 'Uso de cámara cancelado.';
    if (n === 'NotAllowedError' || n === 'SecurityError' || n === 'PermissionDeniedError') {
      return ios
        ? 'Permiso de cámara denegado. En iPhone: Ajustes › Safari › Cámara › "Preguntar" o "Permitir", y vuelve a intentarlo. Puedes usar "Usar cámara del sistema".'
        : 'Permiso de cámara denegado. Actívalo en el candado de la barra de direcciones. Mientras tanto usa "Usar cámara del sistema".';
    }
    if (n === 'NotFoundError' || n === 'DevicesNotFoundError') return 'No se encontró una cámara en el dispositivo.';
    if (n === 'NotReadableError' || n === 'TrackStartError') return 'La cámara está ocupada por otra app. Ciérrala e intenta de nuevo.';
    if (n === 'NoSoportado') return 'Este navegador no permite la cámara en vivo; usa "Usar cámara del sistema".';
    return (err && err.message) || 'Error de cámara desconocido.';
  }

  global.CameraHelper = {
    soportaGetUserMedia: soportaGetUserMedia,
    abrir: abrir,
    abrirConPrePermiso: abrirConPrePermiso,
    capturar: capturar,
    desdeArchivo: desdeArchivo,
    detener: detener,
    estaActiva: estaActiva,
    describirError: describirError
  };
})(self);
