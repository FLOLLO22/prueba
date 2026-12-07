# Guía de defensa – AgroVigilante

## A. Antes del día de la defensa

1. **Haz commits por integrante.** No subas todo en un solo commit: el historial debe mostrar la participación de los 4. Un orden sugerido es que cada quien suba sus archivos con su propia cuenta de GitHub:
   - **Integrante 1:** `index.html`, `css/`, `manifest.json`, `icons/`, `js/install-helper.js` y `sw.js`.
   - **Integrante 2:** `js/config.js` y `js/db-helper.js`.
   - **Integrante 3:** `js/sync-engine.js`, `js/geo-helper.js` y `js/camera-helper.js`. También puede hacer un commit con un ajuste en la sección de sync de `sw.js`.
   - **Integrante 4:** `js/reglas-negocio.js`, `js/tablero.js`, `data/` e `img/`.
   - **Todos:** `js/ui.js`, `js/app.js` y `README.md`, en commits separados, por ejemplo "vista de reportes" o "flujo de cámara".

   Si alguien usa una computadora ajena, debe configurar su identidad antes de hacer commit: `git config user.name` y `git config user.email`.
2. Despliega en GitHub Pages y **abre la URL una vez con red** en el teléfono.
3. **Instala la app:**
   - **Android:** Chrome → botón **Instalar** (o menú ⋮ → *Instalar aplicación*).
   - **iPhone:** **Safari** → Compartir → *Agregar a pantalla de inicio*. Después ábrela **desde el ícono** y déjala cargar con red una vez, porque en iOS la app instalada no comparte datos con Safari.
4. Dentro de la app instalada: **Ajustes → elige técnico** y **Ajustes → Descargar guía visual**.
5. **Ajustes → Crear parcela en mi ubicación.** Hazlo en el salón, con la ubicación activada. Así RN-02 dará "dentro del predio" durante la demo.
6. **Ensayo general:** registra un hallazgo, sincronízalo y borra los datos de prueba si quieres. Para borrar, en Android: *Información de la app → Almacenamiento*; en iPhone: elimina la app y vuelve a instalarla.
7. **Plan de respaldo de la API:** si `jsonplaceholder.typicode.com` falla, cambia `API.MODO` a `'simulada'` en `js/config.js` y sube el cambio.

> **Usa Android para la demo de Background Sync si es posible.** iOS **no implementa** la Background Sync API. En iPhone, la sincronización ocurre al reabrir la app o al recuperar la señal con la app abierta (el respaldo `online`). Si el profesor pregunta, dilo con claridad: está previsto en la especificación ("respaldo controlado `online` para Safari/iOS").

---

## B. Guion de la demostración (5 minutos)

| Tiempo | Acción | Qué decir |
| --- | --- | --- |
| 0:00 | Mostrar la app instalada (ícono) y DevTools en la laptop (Application → Manifest/SW/Cache) | "Standalone, scope `./`, 4 cachés con estrategias distintas." |
| 0:40 | **Activar Modo Avión** y abrir la app | "El App Shell viene de Cache First; el indicador muestra *Sin señal*." |
| 1:00 | Guía → ver una plaga cuarentenaria | "Catálogo Cache First con TTL de 24 h y FIFO de 30 imágenes." |
| 1:30 | Nuevo hallazgo → parcela demo → **Palomilla del tomate** | — |
| 1:50 | **Capturar GPS** → tarjeta Pre-Permiso → permitir | "Antes no pedimos ningún permiso. `enableHighAccuracy`, umbral de 25 m, distancia Haversine al centroide." |
| 2:30 | **Tomar foto** → Pre-Permiso → capturar | "Se apaga la cámara con `track.stop()` y se comprime en canvas a 800 px, JPEG 0.7: miren el peso." |
| 3:00 | Porcentaje **10 %** | "Aunque es 10 %, la plaga es cuarentenaria, así que la severidad es **crítico** con alerta roja. La orden se calcula como ha × dosis/ha." |
| 3:20 | Guardar → modal "encolado" → Reportes | "El estado es `alerta_roja`, con una transacción que cubre dos stores." |
| 3:40 | **Cerrar la app por completo** (quitarla de recientes) | — |
| 3:50 | **Quitar Modo Avión**, esperar unos 10–30 s | "Chrome despierta al Service Worker con el evento `sync`." |
| 4:20 | Reabrir → Reportes | "Estado **Sincronizado vía Background Sync**. Si se intenta editar, RN-07 lo bloquea: botón *Probar RN-07*." |

Si se activaron los **Avisos** en Ajustes, en Android aparece una notificación del sistema cuando termina la sincronización con la app cerrada. Es una prueba visible.

---

## C. Preguntas probables por integrante

### Integrante 1 – App Shell, caché e instalabilidad

**¿Cómo funciona el TTL?** Cuando guardamos una respuesta, `estampar()` la clona y le agrega la cabecera `x-sw-timestamp` con `Date.now()`. Al leerla, `esVigente()` compara la edad contra `TTL_MS` (24 h). Si la copia caducó, se va a la red; si no hay red, se sirve la copia caducada, porque en campo vale más un dato viejo que ninguno.

**¿Cómo es la expulsión FIFO?** `recortarFIFO()` llama a `cache.keys()`, que devuelve las entradas en orden de inserción, y borra las primeras `length - 30`. Para que una entrada renovada pase al final de la fila, primero se hace `cache.delete` y luego `put`. Las escrituras van en la cola `colaImagenes` para que 36 descargas simultáneas no corrompan el conteo. La guía descarga primero las galerías y al final las imágenes principales, así que las principales sobreviven a la expulsión.

**¿Por qué Network First en boletines?** Porque son datos que cambian y deben ser los más recientes. El timeout de 5 s evita que la app se quede colgada con señal débil. La cabecera `x-sw-origen` le dice a la interfaz si debe mostrar "copia guardada".

**¿Y en iOS?** Safari no emite `beforeinstallprompt`. Por eso detectamos la plataforma en `InstallHelper.esIOS()` (incluido iPadOS, que se presenta como `MacIntel` con pantalla táctil) y mostramos los pasos Compartir → Agregar a inicio. Además usamos `apple-touch-icon` porque iOS ignora los íconos del manifest.

**¿Qué pasa al publicar una versión nueva?** Se cambia `VERSION` en `sw.js`. En `install` se precachea el nuevo shell y en `activate` se borran las cachés que ya no están en `CACHES_VIGENTES`.

### Integrante 2 – IndexedDB

**¿Por qué resolver en `tx.oncomplete` y no en `request.onsuccess`?** Porque `onsuccess` sólo significa que la petición se procesó. La transacción todavía puede abortar, por ejemplo por cuota llena. `oncomplete` garantiza que los datos ya quedaron escritos.

**¿Qué es el patrón Outbox?** Todo lo que debe llegar al servidor se guarda primero en un store local con estado `pendiente`. Un proceso aparte, el motor de sync, lo vacía cuando hay red. Así la interfaz nunca depende de la red.

**¿Cómo garantizas la atomicidad?** `guardarHallazgoConOrden()` abre **una** transacción sobre `outbox_hallazgos` y `bitacora_tratamientos`. Si falla cualquiera, `onabort` revierte las dos escrituras.

**¿Cómo se cumple RN-07?** En `reemplazarHallazgoPendiente()`, dentro de la transacción, se relee el registro y, si `estado === 'sincronizado'`, se llama a `ctx.abortar(...)`. Como se valida en la capa de datos, no se puede saltar desde la interfaz. Además, `guardar()` genérico rechaza los stores protegidos.

**¿Qué hace `onupgradeneeded`?** Crea los stores y los índices. Se basa en `event.oldVersion` para aplicar migraciones de forma incremental.

**¿Dónde está `alerta_roja`?** Es un estado pendiente con prioridad: `obtenerPendientes()` devuelve primero las alertas rojas.

### Integrante 3 – Sync y hardware

**¿Cómo evitas peticiones duplicadas entre `sync` y `online`?** Con cuatro capas:

1. `online` sólo se registra si **no** hay `SyncManager` (en `configurarSincronizacion()`).
2. La página no envía nada: le pide al SW con `postMessage`, y así todo pasa por un solo motor.
3. `navigator.locks.request(..., {ifAvailable: true})` sirve como candado entre contextos, y una promesa en curso agrupa las llamadas.
4. Antes de cada POST se relee el registro: si ya está sincronizado, se omite.

Hay una prueba automática que lanza 3 disparos simultáneos y verifica que salga un solo POST.

**¿Por qué el evento `sync` funciona con la app cerrada?** El navegador despierta al Service Worker cuando hay conectividad. `event.waitUntil(promesa)` lo mantiene vivo y, si la promesa se rechaza, el navegador **reintenta** más tarde.

**¿Cómo se avisa a la pantalla?** Con `self.clients.matchAll({type: 'window', includeUncontrolled: true})` y `client.postMessage({tipo: 'SYNC_COMPLETADO', ...})`. En `app.js`, `manejarMensajeSW` muestra el toast y refresca las vistas.

**¿Cómo se evalúa `coords.accuracy`?** Es el radio de error en metros con 68 % de confianza. Si es mayor a 25, no confiamos en la lectura. El técnico puede esperar (`watchPosition` hasta 30 s, guardando la mejor lectura y llamando a `clearWatch` al terminar) o aceptarla con la bandera `baja_precision_gps`.

**¿Cómo funciona la compresión en canvas?** El ancho queda en `min(800, anchoOriginal)` y el alto se calcula proporcional. Se dibuja con `drawImage` y se codifica con `toBlob('image/jpeg', 0.7)`. Después se reduce el canvas a 0×0 para liberar memoria. Una foto 1920×1080 de varios MB queda en decenas de KB.

**¿Cuándo se libera la cámara?** En `capturar()`, primero se copia el cuadro a un canvas y de inmediato se llama a `detener()`, que hace `track.stop()` en cada pista. También se libera al cancelar, al cambiar de vista o al mandar la app a segundo plano (`visibilitychange`).

**¿Por qué `playsinline muted autoplay`?** Sin `playsinline`, iOS abre el video a pantalla completa. Sin `muted`, no permite el autoplay.

### Integrante 4 – Reglas y tablero

**¿Cómo se calcula la severidad?** En `clasificarSeveridad()`, si `p > 40 || plaga.esCuarentenaria` es crítico, que tiene prioridad sobre el porcentaje. Si `p ≥ 16` es moderado, y si no, leve. Sólo se aceptan enteros entre 1 y 100, para que no queden huecos entre 15 y 16.

**¿Cómo evitas que alteren la fórmula?** El resultado se muestra en un `<output>` de sólo lectura. Al guardar, `app.js` relee la parcela y la plaga **desde IndexedDB** y `construirHallazgo()` recalcula todo. Lo que se vea en pantalla no importa.

**¿Cuál es la fórmula de dosis?** `hectáreas × dosisPorHectarea`, redondeado a 3 decimales. Si el hallazgo es crítico se trata la parcela completa para contener el foco.

**¿Cómo funcionan las alertas tempranas?** El tablero agrupa los hallazgos de los últimos 14 días por zona y plaga. Si la plaga es cuarentenaria o aparece en 2 o más parcelas de la misma zona, se marca "posible propagación".

---

## D. Modificaciones en vivo que podrían pedir

| Pedido | Dónde se cambia |
| --- | --- |
| Cambiar el umbral de precisión a 15 m | `js/config.js` → `GPS.PRECISION_MAX_M` |
| Ancho máximo 1024 o calidad 0.5 | `js/config.js` → `FOTO.ANCHO_MAX`, `FOTO.CALIDAD_JPEG` |
| FIFO de 20 imágenes | `sw.js` → `MAX_IMAGENES` (sube `VERSION` para forzar la actualización) |
| TTL de 12 h | `sw.js` → `TTL_MS = 12 * 60 * 60 * 1000` |
| Moderado desde 20 % | `js/reglas-negocio.js` → `clasificarSeveridad` (`p >= 20`) |
| Agregar un estatus "cancelado" | `db-helper.js` → `ESTATUS_VALIDOS` y `ui.js` → `ESTATUS` |
| Nuevo store | Sube `DB_VERSION` a 2 y agrega `if (versionAnterior < 2) {...}` en `onupgradeneeded` |

**Cómo ver los cambios del Service Worker en el teléfono:** sube `VERSION` en `sw.js`, cierra la app y vuelve a abrirla dos veces.

---

## E. Problemas comunes

- **Los cambios no aparecen:** es el SW viejo. En DevTools → Application → Service Workers, marca *Update on reload*. También puedes subir `VERSION`.
- **iPhone: la cámara no abre:** revisa Ajustes → Safari → Cámara. Mientras tanto, el botón "Cámara del sistema" funciona siempre.
- **iPhone: precisión de miles de metros:** desactivaron "Ubicación exacta". Actívala en Ajustes → Privacidad → Localización.
- **GPS lento en Modo Avión:** sin datos móviles no hay A-GPS y el primer fix tarda más. Haz la prueba cerca de una ventana o usa el Plan B.
- **No sincroniza en Android:** revisa que Chrome tenga permitida la "Sincronización en segundo plano" en Configuración del sitio.
