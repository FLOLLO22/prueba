# AgroVigilante – PWA de Monitoreo Fitosanitario

PWA **offline-first** para registrar hallazgos de plagas en parcelas sin señal: GPS del foco, evidencia fotográfica comprimida, severidad automática, alerta cuarentenaria y órdenes de tratamiento. Se sincroniza sola cuando vuelve la red.

- **100 % JavaScript Vanilla.** No usa frameworks ni librerías (ni Workbox, ni Dexie, ni idb, ni PouchDB).
- **Sin `async/await`.** Toda la asincronía usa `new Promise()`, `.then()`, `.catch()` y `Promise.all()`.
- **Rutas relativas (`./`)** en todo el proyecto. Funciona en `https://usuario.github.io/repo/` sin tocar nada.
- **Scripts clásicos (no módulos ES).** Así funciona en iOS/Safari y el Service Worker puede reutilizar los mismos archivos con `importScripts`.

---

## 1. Despliegue en GitHub Pages

1. Crea un repositorio **público** y sube **el contenido** de esta carpeta a la raíz del repositorio (`index.html` debe quedar en la raíz).
2. Ve a **Settings → Pages → Build and deployment**. Elige *Deploy from a branch*, rama `main` y carpeta `/ (root)`.
3. Espera 1–2 minutos y abre `https://TU-USUARIO.github.io/TU-REPO/`.
4. Revisa en Chrome DevTools:
   - **Application → Manifest:** sin errores e íconos de 192 y 512.
   - **Application → Service Workers:** activado.
   - **Application → Cache Storage:** 4 cachés.
   - **Console:** sin errores 404.

El archivo `.nojekyll` evita que GitHub procese el sitio con Jekyll.

> **Primera carga con red:** la app necesita abrirse una vez con internet para precachear el App Shell y los catálogos. A partir de ahí funciona en Modo Avión.

---

## 2. Estructura

```
├── index.html              App Shell (5 vistas, cámara, canvas oculto)
├── manifest.json           standalone, start_url ./index.html, scope ./, íconos 192/512
├── sw.js                   Estrategias de caché + Background Sync        (Int. 1 y 3)
├── css/styles.css          Alto contraste para luz solar + "Modo sol"     (Int. 1)
├── js/
│   ├── config.js           Constantes compartidas página/SW
│   ├── install-helper.js   beforeinstallprompt + guía manual iOS           (Int. 1)
│   ├── db-helper.js        Wrapper IndexedDB promisificado, Outbox, RN-07  (Int. 2)
│   ├── sync-engine.js      Envío del Outbox, candado anti-duplicados       (Int. 3)
│   ├── geo-helper.js       GPS alta precisión, Haversine, Pre-Permiso      (Int. 3)
│   ├── camera-helper.js    getUserMedia, compresión canvas, track.stop()   (Int. 3)
│   ├── reglas-negocio.js   RN-01…RN-06: severidad, cuarentena, dosis       (Int. 4)
│   ├── tablero.js          Tablero regional, alertas por zona, croquis     (Int. 4)
│   ├── ui.js               Toasts, modales con Promise, tarjetas Pre-Permiso
│   └── app.js              Orquestación de vistas y eventos
├── data/                   "API" de catálogos (parcelas, plagas, técnicos, boletines)
├── img/plagas/             36 ilustraciones de referencia (12 plagas × 3)
└── icons/                  192, 512, maskable, apple-touch-icon (180)
```

---

## 3. Esquema de IndexedDB (`agrovigilante-db`, versión 1)

| Object Store | keyPath | Índices | Contenido |
| --- | --- | --- | --- |
| `parcelas_productores` | `idParcela` | `tipoCultivo` | Copia del catálogo de parcelas, más las parcelas demo creadas en el teléfono |
| `catalogo_plagas` | `codigoPlaga` | `cultivoAfectado` | Copia del catálogo de plagas (dosis, cuarentena) |
| `outbox_hallazgos` | `folioHallazgo` | `estado`, `idParcela`, `timestampCaptura` | Reportes de campo con fotos (ArrayBuffer) |
| `bitacora_tratamientos` | `folioOrden` | `estado`, `folioHallazgoOrigen`, `estatusAplicacion` | Órdenes de tratamiento |

**Estados de sincronización (`estado`):**

- `pendiente`: está en cola.
- `alerta_roja`: está en cola con severidad crítica, así que se envía primero.
- `sincronizado`: el servidor ya lo confirmó. A partir de aquí aplica RN-07.

**Estatus de aplicación (`estatusAplicacion`):** `pendiente_aplicar` → `en_aplicacion` → `aplicado`.

**Detalles de la implementación:**

- Cada operación se resuelve en `tx.oncomplete` y se rechaza en `tx.onerror` o `tx.onabort`. La función `transaccion()` de `db-helper.js` lo centraliza.
- `guardarHallazgoConOrden()` escribe en **dos stores dentro de una sola transacción**: si falla uno (por ejemplo, por cuota llena), no se guarda ninguno.
- **RN-07** se valida **dentro de la transacción**. `reemplazarHallazgoPendiente()` relee el registro y, si su estado es `sincronizado`, aborta la transacción (rollback).
- El `put` genérico está bloqueado para `outbox_hallazgos` y `bitacora_tratamientos`.

### Entidades

- **ReporteCampo:** `folioHallazgo`, `idParcela`, `idTecnico`, `codigoPlaga`, `timestampCaptura`, `coordenadasFoco {lat, lng, precisionMetros}`, `metodoUbicacion`, `ubicacionManual {surco, cuadrante}`, `validacionParcela` (`dentro_predio` | `fuera_predio` | `no_verificada`), `distanciaCentroMetros`, `banderas` (`baja_precision_gps`, `ubicacion_manual`, `foco_colindante`), `porcentajeAfectacion`, `nivelSeveridad`, `requiereCuarentena`, `fotos[]` (`tipo`, `ancho`, `alto`, `bytes`, `sha256`, `datos`), `estado`.
- **OrdenTratamiento:** `folioOrden`, `folioHallazgoOrigen`, `hectareasATratar`, `insumoSugerido`, `dosisPorHectarea`, `cantidadTotalInsumo`, `formula`, `requiereCuarentena`, `estatusAplicacion`, `estado`.

---

## 4. Reglas de negocio

| Regla | Dónde se implementa | Comportamiento |
| --- | --- | --- |
| **RN-01** | `geo-helper.js`, `Reglas.evaluarUbicacion` | `enableHighAccuracy: true`, `maximumAge: 0`. Si `accuracy > 25` se muestra una advertencia con dos opciones: **Esperar estabilización** (`watchPosition` hasta 30 s) o **Usar lectura** (bandera `baja_precision_gps`). Si el GPS falla, se activa el **Plan B** (surco y cuadrante obligatorios). |
| **RN-02** | `GeoHelper.distanciaMetros` (Haversine) | Sólo si `accuracy ≤ 25`. Si la distancia supera `radioMaxMetros`, el reporte queda como `fuera_predio` y no se guarda hasta marcar "foco colindante". |
| **RN-03** | `camera-helper.js`, `Reglas.validarFotos` | Mínimo 1 y máximo 2 fotos (`detalle` y `panoramica`). Antes de abrir la cámara se muestra la tarjeta de Pre-Permiso. |
| **RN-04** | `CameraHelper.comprimir` | Se redimensiona en `<canvas id="canvas-compresion" hidden>` a un ancho ≤ 800 px y se codifica JPEG con calidad 0.7. Se guarda como ArrayBuffer junto con su SHA-256. |
| **RN-05** | `Reglas.clasificarSeveridad` | 1–15 % es `leve`; 16–40 % es `moderado`; más de 40 % **o** `esCuarentenaria === true` es `critico`, con alerta roja y `requiereCuarentena: true`. |
| **RN-06** | `Reglas.calcularOrden` | Sólo para `moderado` y `critico`: `superficieHectareas × dosisPorHectarea`, o bien hectáreas afectadas × dosis. Si es crítico se trata siempre la parcela completa. Al guardar se recalcula con parcela y plaga **leídas de IndexedDB**, no de la pantalla. |
| **RN-07** | `db-helper.js` | Un registro `sincronizado` no puede editarse ni borrarse. Sólo cambia `estatusAplicacion` (con `actualizarEstatusAplicacion`), que se vuelve a encolar para enviarse. |

---

## 5. Estrategias de caché (`sw.js`)

| Caché | Recursos | Estrategia |
| --- | --- | --- |
| `agro-shell-v1.0.0` | HTML, CSS, JS e íconos | **Cache First.** Se precachea en `install` con `cache: 'reload'`. Las cachés viejas se borran en `activate`. |
| `agro-datos-v1` | `parcelas.json`, `plagas.json`, `tecnicos.json` | **Cache First con TTL de 24 h** (cabecera `x-sw-timestamp`). Si la copia expiró y no hay red, se sirve la copia caducada. |
| `agro-img-v1` | `img/plagas/*` | **Cache First con TTL de 24 h + FIFO de 30 imágenes.** `cache.keys()` devuelve las entradas en orden de inserción y se borran las más antiguas. Las escrituras pasan por una cola para que el conteo sea determinista. |
| `agro-boletines-v1` | `boletines.json` | **Network First** con un timeout de 5 s y respaldo en caché. La cabecera `x-sw-origen` indica a la interfaz si la respuesta vino de la red o de la caché. |

Las peticiones POST a la API y a otros dominios no se interceptan.

---

## 6. Sincronización

```
Guardar sin señal ──► outbox (pendiente / alerta_roja)
     │
     ├─ Chrome/Edge/Android (SyncManager): reg.sync.register('sync-hallazgos')
     │      └─► sw.js  self.addEventListener('sync')  ← funciona con la app CERRADA
     │
     └─ Safari/iOS/Firefox (sin SyncManager): window 'online' + visibilitychange + apertura
            └─► postMessage({tipo:'SINCRONIZAR_AHORA'}) ─► el SW ejecuta el MISMO motor
                                      │
                 SyncEngine.sincronizarTodo() ─► POST por registro ─► marcarSincronizado
                                      │
                 clients.matchAll() ─► postMessage SYNC_COMPLETADO ─► toast en pantalla
```

**Prevención de duplicados**, en cuatro capas:

1. El listener `online` sólo se registra si **no** existe `SyncManager`.
2. Un candado con Web Locks API (`navigator.locks`), compartido por la página y el SW. Si el navegador no lo soporta, se usa una promesa en curso para agrupar las llamadas.
3. Cada registro se relee antes de enviarlo y se omite si ya está `sincronizado`.
4. Cada envío incluye una `claveIdempotencia` (el folio).

**API:** en `js/config.js`, `API.MODO = 'remota'` hace POST a JSONPlaceholder, que responde 201. Si ese servicio no responde el día de la defensa, cambia a `'simulada'`: en ese modo sólo se verifica la conectividad real pidiendo `data/ping.json` sin caché.

---

## 7. Compatibilidad iOS / Safari

- `<link rel="apple-touch-icon">` de 180 px sin transparencia, `apple-mobile-web-app-capable` y `viewport-fit=cover` con `env(safe-area-inset-*)`.
- Safari no emite `beforeinstallprompt`, así que se detecta iPhone o iPad (incluido iPadOS, que se identifica como `MacIntel` con pantalla táctil) y se muestra la guía **Compartir → Agregar a pantalla de inicio**.
- El `<video>` lleva `autoplay playsinline muted` como atributos y como propiedades. Antes de capturar se espera a que `videoWidth > 0`.
- Las fotos se guardan como **ArrayBuffer** y no como Blob, porque Safari tenía fallos al guardar Blobs en IndexedDB. Para leerlas se usa `FileReader`.
- El tamaño de los canvas se reduce a 0×0 después de comprimir, para liberar memoria.
- Hay un respaldo `<input type="file" capture="environment">` si `getUserMedia` no está disponible.
- **Sin Background Sync en iOS:** la cola se envía en el evento `online`, al volver la app a primer plano o al reabrirla.
- La apertura de IndexedDB se reintenta una vez, por un fallo conocido de Safari.
- Las respuestas se reconstruyen en el SW, para evitar el error de Safari con respuestas redirigidas.
- Los campos de texto tienen 16 px o más, para que iOS no haga zoom al enfocarlos.
- Los mensajes de error explican dónde activar la cámara o la "Ubicación exacta" en Ajustes del iPhone.
- **Importante en iPhone:** la app instalada tiene su propio almacenamiento, separado de Safari. Haz la demo siempre desde el ícono instalado.

---

## 8. División del trabajo

| Integrante | Responsabilidad | Archivos |
| --- | --- | --- |
| 1 | App Shell, manifest, instalabilidad, caché y cuotas | `index.html`, `css/styles.css`, `manifest.json`, `js/install-helper.js`, `sw.js` (secciones de caché), `icons/` |
| 2 | IndexedDB y patrón Outbox multi-store | `js/db-helper.js`, `js/config.js` |
| 3 | Background Sync, postMessage, GPS y cámara | `js/sync-engine.js`, `sw.js` (sync y mensajes), `js/geo-helper.js`, `js/camera-helper.js` |
| 4 | Reglas agronómicas y tablero regional | `js/reglas-negocio.js`, `js/tablero.js`, `data/*.json` |
| Compartido | Integración de la interfaz | `js/app.js`, `js/ui.js` |

---

*Los datos de plagas, insumos y dosis son didácticos. No son recomendaciones agronómicas reales: en campo hay que seguir la etiqueta del producto y la indicación del técnico autorizado. Las ilustraciones son esquemas generados para el proyecto.*
