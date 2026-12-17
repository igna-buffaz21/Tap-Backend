# Mercado Pago: órdenes QR independientes

El módulo `src/modules/mercadopago` exporta `MercadoPagoService`. Usa Orders API
mediante `fetch` nativo y genera PNG con `qrcode` para órdenes independientes.
El checkout RFID integra la orden con una venta pendiente y un pago. No administra
tiendas ni cajas. El frontend genera el QR de compras RFID a partir de `qr_data`.

## Preparación

1. Ejecutar `npm install` para instalar las dependencias del lockfile.
2. Aplicar `migrations/006_create_mercadopago_orders.sql` mediante el procedimiento
   habitual de PostgreSQL. La migración incluye `BEGIN` y `COMMIT`; no se ejecuta
   automáticamente al iniciar NestJS. No altera tablas existentes.
3. Completar las variables en el entorno de ejecución y reiniciar el backend.

Para el checkout RFID, aplicar también `007_link_rfid_checkout_payments.sql`.
Requiere la columna de sucursal incluida en la migración 005. La migración 007
agrega `payment.mercadopago_order_id` (FK única y nullable) y `sale_item.rfid_epcs`.
Los pagos manuales anteriores conservan la relación en `NULL`.

Si ya se aplicó una versión anterior de la migración 006, editar su archivo no
modifica la tabla existente. Es necesario preparar una migración de actualización
para esa base antes de usar las consultas del esquema reducido. Esta implementación
se verificó con la versión actual de 006 en una base nueva y temporal.

```env
MERCADO_PAGO_ACCESS_TOKEN=
MERCADO_PAGO_PUBLIC_KEY=
MERCADO_PAGO_USER_ID=2631965428
MERCADO_PAGO_STORE_ID=90517090
MERCADO_PAGO_EXTERNAL_STORE_ID=TAP001
MERCADO_PAGO_POS_ID=141494417
MERCADO_PAGO_EXTERNAL_POS_ID=TAPPOS001
MERCADO_PAGO_WEBHOOK_SECRET=
MERCADO_PAGO_EXPIRATION_TIME=PT5M
MERCADO_PAGO_BUSINESS_ID=
MERCADO_PAGO_TIMEOUT_MS=8000
```

`MERCADO_PAGO_BUSINESS_ID` es el ID interno del negocio de TAP que pertenece a
esta cuenta de Mercado Pago. Es obligatorio: las credenciales globales no pueden
ser usadas por cualquier tenant. La API obtiene el negocio del usuario autenticado
y lo compara con esta configuración. Las consultas locales también filtran por
`business_id`. Esta primera integración admite una cuenta y un negocio configurados
por instancia; no implementa OAuth ni configuración de credenciales por tenant.

`PUBLIC_KEY`, `STORE_ID`, `EXTERNAL_STORE_ID` y `POS_ID` se mantienen como datos
existentes de configuración; estas operaciones backend requieren el token,
el vendedor y `EXTERNAL_POS_ID`. Ninguna credencial se devuelve en las respuestas.

La expiración admite duraciones ISO 8601 de horas, minutos y segundos entre 1 segundo
y 24 horas; Mercado Pago puede imponer restricciones adicionales. El timeout por
llamada admite de 1000 a 10000 ms. Un timeout no significa que la operación remota
haya fallado: se debe reintentar con la misma clave.

## Postman

Variables sugeridas: `base_url` (por ejemplo `http://localhost:3000`), `token`,
`mp_request_key` (un UUID), `mp_local_order_id` y `mp_order_id`.
Usar credenciales y cuentas de prueba para las comprobaciones de integración.
Las pruebas automatizadas del repositorio no llaman a Mercado Pago.

### Crear una orden

```http
POST {{base_url}}/mercadopago/orders
Authorization: Bearer {{token}}
Content-Type: application/json
X-Idempotency-Key: {{mp_request_key}}
```

```json
{
  "amount": "1000.00",
  "description": "Compra de prueba TAP"
}
```

Solo se aceptan esos dos campos. `amount` debe ser un string decimal positivo,
con hasta 12 dígitos enteros y dos decimales. Moneda: ARS. `description` debe tener
entre 1 y 150 caracteres. La referencia externa y la configuración QR se generan
en el backend; no se aceptan IDs de vendedor, caja o negocio desde el body.

Respuesta `201` de ejemplo. Los valores de QR se abrevian únicamente en este documento:

```json
{
  "id": "11111111-1111-4111-8111-111111111111",
  "order_id": "ORD00001111222233334444555566",
  "payment_id": "PAY01J67CQQH5904WDBVZEM4JMEP3",
  "external_reference": "TAP-11111111-1111-4111-8111-111111111111",
  "amount": "1000.00",
  "accredited_amount": "0.00",
  "currency": "ARS",
  "status": "created",
  "status_detail": "created",
  "accredited": false,
  "payment_method": null,
  "expires_at": "2026-11-26T13:05:00.000Z",
  "accredited_at": null,
  "qr_data": "contenido devuelto por Mercado Pago",
  "qr_image": "data:image/png;base64,...",
  "checkout": null,
  "created_at": "2026-11-26T13:00:00.000Z",
  "updated_at": "2026-11-26T13:00:00.000Z"
}
```

Guardar `id` en `mp_local_order_id` y `order_id` en `mp_order_id`.
`qr_image` es un PNG como Data URL, generado a partir de `type_response.qr_data`.
La base guarda el contenido QR, nunca la imagen Base64.

Mantener `mp_request_key` sin cambios para todos los reintentos de esta operación,
incluso si se perdió la respuesta o se recibió un error. Crear otro UUID únicamente
para una operación nueva. El UUID recibido se guarda directamente como
`idempotency_key`, con unicidad global. Si pertenece a otro negocio, se devuelve
`409` sin exponer la operación. Cambiar el importe con la misma clave también
devuelve `409` antes de llamar al proveedor.

Descripción, duración, vendedor y caja no se guardan en esta versión del esquema.
Por eso es necesario repetir el mismo body y mantener la configuración de la cuenta,
caja y duración durante los reintentos de creación. Mercado Pago puede devolver
`409` si se reenvía un payload diferente con una clave ya utilizada; el backend no
reemplaza la clave para eludir ese conflicto. Si la orden remota ya está registrada,
el POST sincroniza esa orden y no modifica su descripción.

La referencia externa, el importe y la clave de creación se conservan aunque la
aplicación se reinicie. El módulo reserva la fila antes de llamar al proveedor y
serializa los intentos mediante un bloqueo de fila. Sin el body original no puede
reconstruir una creación pendiente únicamente desde la base de datos.

Una creación ambigua pendiente durante 23 horas requiere conciliación manual; el
módulo rechaza nuevos POST remotos para evitar duplicados después de la ventana de
idempotencia del proveedor. No borrar esa fila ni cambiar su clave para reintentar.

### Consultar y sincronizar

```http
GET {{base_url}}/mercadopago/orders/{{mp_local_order_id}}
Authorization: Bearer {{token}}
```

Devuelve `200` con la misma estructura. Consulta el estado real y lo persiste antes
de responder. Si la creación no pudo completarse, puede devolver `pending_creation`
con IDs remotos y QR en `null`; repetir el POST original con su misma clave permite
recuperarla. No crea una orden nueva desde este GET.

La acreditación exige estado de orden `processed/accredited`, estado de transacción
`processed/accredited`, importe pagado exacto, moneda ARS, vendedor, referencia
externa, caja y tipo QR dinámico coincidentes. Solo hay una transacción por orden.
También verifica `total_paid_amount` si la API lo incluye.
El nombre del medio se obtiene de `payment_method.id` o `type`.
`accredited_at` conserva la primera fecha guardada. Para una orden acreditada usa
`date_approved` cuando el proveedor lo entrega; si falta, usa `last_updated_date`
de la orden validada. Este fallback es la última actualización de la orden y puede
diferir de la hora exacta de aprobación. No usa la hora de recepción del webhook.
Una orden ya acreditada con fecha nula se completa al volver a sincronizarla si el
proveedor sigue informando su estado acreditado. El vencimiento se calcula
desde `created_date` y `expiration_time` del proveedor al sincronizar por primera vez;
luego conserva `expires_at`. No usa la duración actual del entorno para recalcular
el vencimiento de una orden existente.

No se ejecuta un proceso de polling en segundo plano: expiraciones, rechazos y
reembolsos se reflejan al consultar o recibir un webhook válido. `accredited_amount`
conserva el importe históricamente acreditado; un reembolso posterior cambia
el estado y `accredited` pasa a `false`. No representa el saldo disponible del vendedor.

### Cancelar una orden pendiente

```http
POST {{base_url}}/mercadopago/orders/{{mp_local_order_id}}/cancel
Authorization: Bearer {{token}}
```

Sin body. Devuelve `200` con la misma estructura actualizada. Sincroniza primero:
solo cancela `created`; una orden acreditada, expirada o en otro estado devuelve
`409`. Si ya está cancelada, devuelve su estado sin cancelarla otra vez. La clave
de cancelación empieza en `NULL`; se genera y confirma en base de datos antes del
primer intento de cancelación y se reutiliza en todos los intentos;
es distinta de la clave de creación. No realiza devoluciones.

### Webhook

```http
POST https://tu-dominio/mercadopago/webhook?data.id={{mp_order_id}}&type=order
x-signature: ts=<timestamp>,v1=<HMAC-SHA256 hexadecimal>
x-request-id: <identificador del request>
Content-Type: application/json
```

```json
{
  "type": "order",
  "action": "order.processed",
  "data": {
    "id": "ORD00001111222233334444555566"
  }
}
```

No requiere Bearer. Exige `data.id` en query y el mismo ID en el body. La firma se
verifica con `MERCADO_PAGO_WEBHOOK_SECRET` sobre
`id:<data.id>;request-id:<x-request-id>;ts:<ts>;`, preservando mayúsculas del ID como
en el SDK Node oficial actual. También admite el manifiesto con el ID en minúsculas
para compatibilidad; ambas variantes exigen HMAC válido y se comparan en tiempo
constante. El log `mercadopago_webhook_signature_compatibility` identifica la segunda
variante. El ID original se conserva para consultar la API y validar la operación.
Headers/query
repetidos en forma de arrays, firmas ausentes o inválidas se rechazan con `401`.
El timestamp debe ser numérico; no se impone una ventana de antigüedad porque los
reintentos pueden entregar notificaciones anteriores. Un replay válido solo provoca
otra consulta autenticada a la API y una sincronización de la misma fila.

No se confía en `status`, `user_id` ni referencias del body. El proveedor se consulta
para encontrar la operación local y se vuelve a consultar bajo bloqueo de fila.
Los snapshots anteriores por `provider_updated_at` se ignoran y un estado final no vuelve
a `created`. Las órdenes independientes no generan ventas ni pagos internos.
Las órdenes RFID reconcilian la venta y el pago vinculados en la misma transacción
que actualiza la orden, incluyendo el stock cuando está habilitado. Un webhook
duplicado encuentra el pago completado y no vuelve a descontar existencias.
Se responde `200` con `{"received":true}` después del commit. Ante error de red,
validación o base de datos, se responde un error para que el proveedor reintente;
no se confirma anticipadamente ni se requiere una cola externa. Una orden no local
devuelve `404`, incluyendo la carrera en que Mercado Pago notificó antes de que
termine una llamada de creación.

## Configurar las notificaciones

En Mercado Pago Developers: **Tus integraciones → aplicación → Webhooks → Configurar
notificaciones**. Ingresar la URL pública HTTPS `/mercadopago/webhook`, seleccionar
**Order (Mercado Pago)**, guardar y copiar la firma secreta al entorno del backend.
Para QR con cuentas de prueba, seguir la guía oficial sobre configurar el entorno
de producción de la aplicación de ese vendedor de prueba. No se necesita una
variable `notification_url`: estas notificaciones se configuran en la aplicación.

**Discrepancia oficial que debe verificarse antes de producción:** la guía QR actual
describe firma para Order, pero el SDK Node oficial dice que las notificaciones QR
no se firman. Este módulo cumple la exigencia de firma obligatoria y rechaza
notificaciones sin firma. Confirmar en el simulador y los registros de entregas que
la aplicación emite `x-signature`, `x-request-id` y `data.id` compatibles. Si no los
emite, no desactivar la validación: debe definirse otra estrategia de recepción
autenticada o sincronización antes de habilitar webhooks en producción. La consulta
GET autenticada permite sincronizar independientemente del webhook.

## Errores y comprobaciones

- `400`: entrada inválida o notificación de tipo/ID incorrecto.
- `401`: autenticación requerida en órdenes o firma inválida en webhook.
- `403`: negocio no autorizado para esta cuenta.
- `404`: orden local inexistente o fuera del negocio.
- `409`: clave con otro payload, cancelación no permitida o conflicto del proveedor.
- `502`: respuesta del proveedor inválida, operación discordante o rechazo remoto.
- `503`: configuración incompleta, límite de solicitudes o error temporal remoto.
- `504`: timeout remoto. Reintentar manteniendo la clave de la operación.

No se publican cuerpos de error del proveedor, credenciales ni datos del comprador.
No se persiste ni devuelve `last_error`: los errores se informan mediante la
respuesta HTTP. Las claves de idempotencia no se exponen en la respuesta de órdenes.

Pruebas: `npm test -- --runInBand src/modules/mercadopago/testing`.
Compilación: `npm run build`; si un proceso de desarrollo está escribiendo en
`dist`, se puede comprobar tipos sin emitir con
`./node_modules/.bin/tsc --project tsconfig.build.json --noEmit --incremental false`.
Las pruebas del servicio usan API/base simuladas y generación PNG real. Las pruebas
de repositorio usan PostgreSQL real de forma opcional: requieren un clúster
descartable con socket `/tmp/tap-mercadopago-pg.*`, puerto 55439 y autenticación local
del usuario del sistema. Dentro de ese clúster crean una base nueva por ejecución y
aplican las migraciones 001 y 006. No leen las credenciales `DB_*` de TAP.

```sh
MERCADO_PAGO_TEST_PG_SOCKET=/tmp/tap-mercadopago-pg.XXXXXX npm test -- --runInBand src/modules/mercadopago/testing
```

Se verificaron la migración 006, la concurrencia, el rollback y el aislamiento en
PostgreSQL temporal. Aplicar la migración en TAP y validar el contrato contra una
cuenta de prueba siguen siendo comprobaciones del entorno de despliegue. No se
ejecutaron pagos reales ni se aplicaron migraciones en la base de TAP.

Validación del esquema reducido: 49 pruebas aprobadas (42 del servicio y 7 de
integración con PostgreSQL), `npm run build` aprobado y formato verificado.
La instancia temporal de PostgreSQL se detuvo al finalizar las comprobaciones.

## Fuentes oficiales consultadas

- [Crear orden QR](https://www.mercadopago.com.ar/developers/en/reference/in-person-payments/qr-code/orders/create-order/post)
- [Consultar orden QR](https://www.mercadopago.com.ar/developers/en/reference/in-person-payments/qr-code/orders/get-order/get)
- [Cancelar orden QR](https://www.mercadopago.com.ar/developers/en/reference/in-person-payments/qr-code/orders/cancel-order/post)
- [Notificaciones Order para QR](https://www.mercadopago.com.ar/developers/en/docs/qr-code/notifications)
- [Validador y manifiesto del SDK Node oficial](https://github.com/mercadopago/sdk-nodejs/blob/master/src/utils/webhook/index.ts)
- [Advertencia sobre QR en el SDK oficial](https://github.com/mercadopago/sdk-nodejs/blob/master/docs/webhooks.md)

El esquema referenciado por AGENTS.md (`database-schema.sql`) no existe en este
checkout; se consultaron `src/docs/database-schema.md` y las migraciones SQL.
La migración 007 vincula `payment` con la orden y conserva los EPCs de cada línea
en `sale_item`. La venta sigue siendo el documento de la compra.

## Checkout RFID para el frontend

```http
POST /esp32/run-flow
Authorization: Bearer <token de TAP>
Content-Type: application/json
X-Idempotency-Key: <UUID nuevo por compra; conservar al reintentar>
```

```json
{ "branch_id": 2 }
```

Se valida negocio, sucursal y clave antes de mover el hardware. La lectura debe
contener al menos un EPC y todos deben corresponder a productos activos y propios.
No se cobra parcialmente un carrito con tags desconocidos. Los EPCs repetidos se
deduplican en el lector y se agrupan por producto para calcular las cantidades.
Precios e importes se obtienen del backend; no se aceptan totales del frontend.

Antes de solicitar el QR se guardan, en una transacción, la venta `OPEN`, sus líneas
con precio cotizado y EPCs, y un pago `PENDING` vinculado a la orden. La relación
de pago a orden es única. Un cambio posterior del catálogo no cambia el importe de
esta compra. Repetir una clave ya preparada recupera el carrito sin ejecutar otra
lectura ni mover la puerta. `door` indica el último estado confirmado de la puerta.

La respuesta mantiene `products`, `total` (cantidad de unidades, no dinero) y
`door`, y agrega `payment_order`:

```json
{
  "products": [
    {
      "epc": "CAFE00000001000000000001",
      "product": { "id": 9, "name": "Café", "sale_price": 500 }
    }
  ],
  "total": 1,
  "door": "closed",
  "payment_order": {
    "id": "11111111-1111-4111-8111-111111111111",
    "order_id": "ORD...",
    "amount": "500.00",
    "currency": "ARS",
    "status": "created",
    "qr_data": "contenido QR de Mercado Pago",
    "qr_image": null,
    "checkout": {
      "sale_id": 10,
      "payment_id": 11,
      "sale_status": "OPEN",
      "payment_status": "PENDING",
      "status": "pending",
      "success": false
    }
  }
}
```

Ejemplo abreviado: el producto incluye el resto de sus datos y `payment_order`
incluye los campos habituales de la orden. `checkout.items` contiene cantidades,
precios unitarios, subtotales y EPCs. No se genera una imagen Base64 para este flujo.

El frontend renderiza `payment_order.qr_data` y abre el stream de estados:

```http
GET /mercadopago/orders/<payment_order.id>/events
Authorization: Bearer <token de TAP>
Accept: text/event-stream
```

Emite `payment` al conectar y cuando cambian los estados persistidos, `heartbeat`
cada 15 segundos, y `paymentError` antes de cerrar si falla una lectura. Validación
de usuario, negocio y existencia de la orden ocurre antes de abrir el stream. El
estado de orden, pago y venta se lee con una sola consulta, para observar un commit
consistente. El backend consulta la BD local cada segundo sin consultar Mercado
Pago desde el SSE, lo que también permite observar commits de otra instancia.

Ejemplo de evento luego de completar la compra:

```text
event: payment
data: {"id":"171f2ac2-5c0a-497a-b6db-1964798d163e","order_id":"ORD...","amount":"1000.00","accredited_amount":"1000.00","currency":"ARS","status":"processed","status_detail":"accredited","expires_at":"2026-11-26T15:05:00.000Z","accredited_at":"2026-11-26T15:01:00.000Z","checkout":{"payment_id":11,"sale_id":10,"sale_status":"COMPLETED","payment_status":"COMPLETED","status":"completed","success":true}}
```

El stream no repite estados idénticos ni incluye el carrito, QR o imagen: mantener
los productos y el QR recibidos en `run-flow` y actualizar sus indicadores con
`event.data`. Cerrar la suscripción al terminar o abandonar la pantalla. En una
reconexión se entrega el estado actual, sin replay de eventos anteriores. El
frontend debe usar un cliente SSE con soporte de `Authorization` (como el del
sensor), sin exponer tokens en la URL. El `EventSource` nativo del navegador no
permite configurar ese header.

Validación del SSE: 69 pruebas aprobadas del módulo (57 del servicio y 12 con
PostgreSQL temporal), build, ESLint de los archivos de producción modificados y
formato correctos. Se verificaron estado inicial, cambios sin duplicados,
reconexión, heartbeat, limpieza de timers, lecturas sin solaparse y aislamiento.

La consulta completa sigue disponible como respaldo para recuperar el carrito/QR
tras recargar la página o sincronizar con Mercado Pago si falta un webhook:

```http
GET /mercadopago/orders/<payment_order.id>
Authorization: Bearer <token de TAP>
```

El webhook confirma automáticamente y el SSE informa el commit. El GET permite
recuperar/sincronizar el resultado. Mostrar compra exitosa solo cuando
`checkout.success === true`:
requiere orden `processed/accredited`, venta `COMPLETED` y pago `COMPLETED`.
Los eventos SSE `flow.completed` informan el fin de la lectura, no la acreditación.
El frontend no debe enviar otro `POST /sales` ni `POST /payments` para esta compra.

La acreditación completa venta, pago y salida de stock una sola vez, de forma
atómica. Si `branch.sales_stock_enabled=false`, no valida ni descuenta stock.
La expiración/cancelación cierra la venta y el pago pendientes sin movimientos de
stock. Se bloquean confirmaciones, ediciones, eliminaciones y anulaciones manuales
que eludan la orden de Mercado Pago. Un reembolso informado por el proveedor marca
el pago `REFUNDED`; no realiza una devolución automática de mercadería.

La puerta permanece cerrada al terminar la lectura (`awaitingPayment`). El backend
observa el estado local del pago y la abre después de confirmar la acreditación y
la operación en la base de datos. El frontend sigue mostrando el QR y los estados
por el SSE de pagos; no tiene que ordenar la apertura.

Ante errores de lectura, preparación del QR o pago, se cancela la operación,
se intenta cancelar la orden pendiente en Mercado Pago y se abre la puerta.
El SSE `GET /esp32/sensor/events` emite `checkout` con `stage: "error"`,
`message`, `order_id` (puede ser null) y `door`. En éxito emite `stage: "completed"`.
Si el error ocurre durante la petición inicial, también se devuelve un error HTTP.
Si el hardware no confirma la apertura, se informa `door: "unknown"` y se pide
intervención del operador. La conexión SSE del frontend no controla la espera del backend.

**Falta de stock después de pagar:** se registra el dinero acreditado, se cancela
la venta sin descontar stock y se informa un error. No se informa compra exitosa
ni se realiza un reembolso automático. Un pago tardío de una compra cancelada se
registra para conciliación y no reactiva la venta ni vuelve a mover la puerta.

Para reintentar la misma petición se conserva la clave de idempotencia. Una compra
cancelada termina el flujo y una compra nueva necesita una clave nueva.

Validación de esta integración: 146 pruebas aprobadas en 9 suites, incluidas 12
pruebas con PostgreSQL temporal y API simulada; `npm run build` aprobado. Se probaron
las migraciones 005/006/007, dos webhooks simultáneos, conservación de precios,
reintentos sin repetir la lectura, expiración, falta de stock y stock deshabilitado.
El hardware y Mercado Pago se simularon en las pruebas. No se aplicaron migraciones
en TAP ni se realizaron pagos reales.
