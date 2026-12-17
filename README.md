<p align="center">
  <a href="https://nestjs.com/" target="_blank">
    <img src="https://nestjs.com/img/logo-small.svg" width="120" alt="Nest Logo" />
  </a>
</p>

<h1 align="center">Backend Base NestJS</h1>

<p align="center">
  Un backend base para tus proyectos, construido con NestJS y pensado como punto de partida sólido, ordenado y escalable.
</p>

<p align="center">
  Desarrollado por <strong>Ignacio Buffaz</strong>.
</p>

<p align="center">
  <a href="https://www.linkedin.com/in/ignacio-buffaz-9b707a276" target="_blank">
    <img src="https://img.shields.io/badge/LinkedIn-Ignacio%20Buffaz-0A66C2?style=for-the-badge&logo=linkedin&logoColor=white" alt="LinkedIn" />
  </a>
  <a href="https://wa.me/5493534133580" target="_blank">
    <img src="https://img.shields.io/badge/WhatsApp-Contactar-25D366?style=for-the-badge&logo=whatsapp&logoColor=white" alt="WhatsApp" />
  </a>
  <a href="mailto:ignaciobuffaz73@gmail.com" target="_blank">
    <img src="https://img.shields.io/badge/Email-ignaciobuffaz73%40gmail.com-EA4335?style=for-the-badge&logo=gmail&logoColor=white" alt="Email" />
  </a>
  <a href="https://ignaciobuffaz.vercel.app/" target="_blank">
    <img src="https://img.shields.io/badge/Portfolio-Ver%20sitio-111111?style=for-the-badge&logo=vercel&logoColor=white" alt="Portfolio" />
  </a>
</p>

## Sobre este proyecto

Este repositorio funciona como una base reutilizable para desarrollar APIs con NestJS. La idea es tener una estructura inicial prolija para crear nuevos proyectos sin empezar desde cero cada vez.

La documentación del proyecto se encuentra en `src/docs`:

- [Puesta en marcha](src/docs/puesta-en-marcha.md)
- [Estructura del proyecto](src/docs/estructura-del-proyecto.md)

## Autenticación temporal

Con `AUTH_DISABLED=true` en `.env`, la API no exige token ni consulta Clerk.
Usa el primer usuario activo de `app_user` cuyo negocio también esté activo.
Opcionalmente, `AUTH_DEV_USER_ID` permite seleccionar un usuario existente.
El acceso se limita al negocio del usuario seleccionado. Debe existir un usuario
activo para operar en este modo.

Para volver a exigir el token, configurar `AUTH_DISABLED=false` o eliminar la
variable y reiniciar el backend. En ambos modos, el acceso se valida por negocio:
los usuarios pueden operar sobre los recursos y sucursales de su propio negocio.

## Lectura RFID en una ejecución

Con el ESP32 y el lector CM2000 conectados, ejecutar:

```bash
npm run --silent esp32:read -- /dev/ttyUSB0
```

El puerto puede omitirse si hay un único dispositivo serial candidato. El comando
envía la apertura si el último estado confirmado no es abierto y busca en ANT4
durante 5 segundos completos. Solo devuelve una etiqueta si detecta exactamente
un EPC distinto durante ese intervalo; las lecturas repetidas del mismo EPC cuentan
como una sola etiqueta. Termina dejando la puerta abierta:

```json
{"found":true,"tag":{"epc":"E2000017221101441890ABCD","antenna":4,"rssiRaw":100}}
```

Con cero o varias etiquetas devuelve `{"found":false,"tag":null}`. Ante un fallo devuelve
`{"error":"Descripción del fallo"}` y termina con código 1. La salida estándar
contiene únicamente el JSON. La conexión y el fin de la ronda RFID pendiente
pueden sumar tiempo a los 5 segundos de búsqueda.

El firmware actual no consulta un sensor de posición: el estado corresponde al
último comando confirmado por ACK. Las constantes de apertura/cierre del backend
están invertidas respecto del archivo `src/modules/esp32/firmware/esp32.ino`;
este comando conserva la configuración de las consolas existentes. La apertura
física depende del firmware cargado y debe comprobarse en el dispositivo.

### Lectura desde el frontend

`POST /esp32/read-tag` ejecuta la misma lectura y devuelve `200 OK` con el JSON
anterior. No recibe body ni parámetros; usa el único ESP32 local conectado a la PC
del backend. Requiere la autenticación habitual de la API y no necesita
`ESP32_BUSINESS_ID`.

```js
const response = await fetch(`${API_URL}/esp32/read-tag`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${token}` },
});
const result = await response.json();
```

Devuelve `409 Conflict` si ya hay una lectura u operación RFID en curso y
`503 Service Unavailable` si falla la conexión, la apertura o el lector.
La consola y el endpoint comparten la implementación de `Cm2000Service`;
no se inicia un proceso de consola por cada petición. La conexión USB permanece
abierta para reutilizarla. Ejecutar la consola en otro proceso requiere liberar
primero el puerto que usa el backend.

## Simular una compra sin ESP32 ni RFID

En Postman, enviar `POST http://localhost:3001/sales/test` con los encabezados:

```http
Authorization: Bearer <token de Luggo Box>
Content-Type: application/json
X-Idempotency-Key: 22222222-2222-4222-8222-222222222222
```

En **Body → raw → JSON**:

```json
{
  "branch_id": 2,
  "items": [
    { "product_id": 12, "quantity": 2 },
    { "product_id": 25, "quantity": 1 }
  ]
}
```

Usar IDs existentes del negocio del usuario y una sucursal asignada. No repetir
productos: indicar la cantidad total en una sola línea por producto. No se aceptan
precios, importes, descuentos ni otros campos del cliente. El backend obtiene
precios de productos activos y valida stock si está habilitado en la sucursal.

El endpoint registra una venta `OPEN`, sus ítems y un pago `PENDING`; crea una
orden real en Mercado Pago usando las credenciales configuradas. Solo se omite
el hardware; no se simula la acreditación del pago. Requiere la configuración
habitual de Mercado Pago, incluido `MERCADO_PAGO_BUSINESS_ID` para el negocio.

La respuesta `201` contiene `sale_id`, `items` con sus precios y subtotales,
`total_amount` como string decimal y `payment_order`. Usar
`payment_order.qr_data` para representar el QR; `qr_image` es `null` en este flujo.

Consultar `GET /mercadopago/orders/<payment_order.id>` con la misma autenticación
para verificar el pago (usar el UUID local `id`, no el ID externo `order_id`).
La acreditación confirmada por Mercado Pago completa venta y pago y descuenta
stock mediante el flujo existente. `checkout.success: true` confirma la compra
completada. También se puede usar el SSE existente de estados de órdenes.

Reutilizar el mismo `X-Idempotency-Key` para reintentar la misma compra, incluso
si la creación del QR falla o demora: se recuperan la venta y los precios guardados.
Cambiar productos, cantidades, usuario o sucursal con esa clave devuelve `409`.
Usar un UUID nuevo para otra compra. Las claves de compras RFID o de órdenes
independientes no pueden reutilizarse para esta simulación.

Tras completar el pago, solicitar el QR de fidelización con
`POST /sales/<sale_id>/loyalty`, sin body.

## Integración con Luggo Club

Configurar en el entorno privado de Luggo Box:

```dotenv
PORT=3001
LUGGO_CLUB_API_URL=http://localhost:3000
LUGGO_CLUB_API_KEY=<clave emitida por Luggo Club>
```

La URL debe apuntar a la base de la API (puede incluir un prefijo como `/api`).
Usar HTTPS para la instancia de producción. La clave se configura únicamente
en el backend; no debe enviarse al frontend ni guardarse en el repositorio.

Para consumir la integración, importar `LuggoClubModule` en el módulo consumidor
e inyectar `LuggoClubService`. `await luggoClubService.getIntegrationInfo()` consulta
`GET /integrations/me` con `X-API-Key`. La respuesta JSON tiene tipo `unknown`
hasta disponer del contrato de Luggo Club. La clave identifica la integración;
este módulo no recibe IDs de negocios desde clientes.

El timeout de 5 segundos incluye la lectura de la respuesta. Los errores de
configuración generan `503`, los timeouts `504`, y los errores HTTP, de red o de
JSON generan `502`, sin propagar cuerpos de error ni credenciales del proveedor.
No se siguen redirecciones ni se hacen reintentos automáticos.

La configuración se valida al invocar el servicio: no se consulta Luggo Club al
arrancar la aplicación.
Las pruebas aisladas de comunicación se ejecutan con:

```bash
npm test -- --runInBand --runTestsByPath src/modules/luggo-club/testing/luggo-club.service.spec.ts
```

### Solicitar el QR de una venta pagada

En Postman, enviar `POST http://localhost:3001/sales/123/loyalty`, reemplazando
`123` por el ID de la venta. Usar la autenticación habitual de Luggo Box
(`Authorization: Bearer <token>`, salvo modo de desarrollo con autenticación
deshabilitada). No enviar body ni la API Key de Luggo Club.

El usuario debe pertenecer al negocio de la venta y tener asignada su sucursal.
La venta debe estar `COMPLETED`, tener un total positivo y estar cubierta por
pagos `COMPLETED`. Una venta completada sin cobro o con pago parcial no habilita
el QR. Se usa el total guardado en la base de datos, nunca un importe del cliente.

Luggo Box envía a `POST /integrations/claims` de Luggo Club el ID de la venta como
`external_reference` (string) y su `total_amount` como `amount`. Devuelve `201`
con los campos `id`, `external_reference`, `status`, `qr_data` y `expires_at` de
Luggo Club. El frontend puede representar el QR usando `qr_data`.

El endpoint rechaza datos en el body con `400`, negocio o sucursal no autorizados
con `403`, venta inexistente o de otro negocio con `404`, y venta no elegible con
`409`. Los errores de comunicación usan los códigos indicados arriba; no modifican
la venta ni sus pagos. La solicitud no se reintenta automáticamente: el manejo
de solicitudes repetidas con la misma referencia depende de Luggo Club.

La prueba real requiere ambos backends disponibles y una API Key válida configurada
en Luggo Box. No se incorpora polling ni sincronización de clientes.

### Consultar el estado de fidelización

En Postman, enviar la siguiente petición con **Body → none**:

```http
GET http://localhost:3001/sales/123/loyalty
Authorization: Bearer <token de Luggo Box>
```

Reemplazar `123` por el ID de la venta pagada. Se aplican los mismos controles de
negocio, sucursal y pago del POST. Luggo Box consulta
`GET /integrations/claims/123` de Luggo Club con la API Key privada. La ruta de
Luggo Club busca por `external_reference`, no por el ID interno del claim.

Devuelve `200` con `id`, `external_reference`, `status`, `points_earned`, `customer`
y `completed_at`. Los estados admitidos son `PENDING`, `COMPLETED` y `EXPIRED`;
los puntos, el cliente y la fecha pueden ser `null` según la respuesta de Luggo
Club. Cuando hay cliente, se devuelven únicamente `id`, `name`, `phone` y `email`.

La consulta es exclusivamente de lectura: no crea claims, sincroniza clientes ni
actualiza ventas o pagos. Una solicitud inexistente en Luggo Club devuelve `404`.
Los errores de red o respuestas inválidas devuelven `502`, el timeout de 5 segundos
devuelve `504` y la configuración faltante devuelve `503`. No se exponen cuerpos
de error del proveedor ni la API Key. No se incorpora polling automático.

### Sincronizar el cliente de una acreditación completada

Aplicar primero `migrations/008_add_customer_external_reference.sql`. Agrega
`customer.external_reference` nullable y la restricción única
`(business_id, external_reference)`, necesaria para evitar duplicados concurrentes.

Cuando el polling detecte `COMPLETED`, enviar sin body:

```http
POST http://localhost:3001/sales/123/loyalty/sync
Authorization: Bearer <token de Luggo Box>
```

El backend vuelve a consultar Luggo Club, valida la referencia de la venta y
sincroniza nombre, teléfono y email del cliente usando `customer.id` de Luggo Club
como `customer.external_reference`. Los correos `@local.invalid` se guardan como
`NULL`. No se buscan coincidencias por teléfono ni se confunden IDs externos con
IDs locales.

Devuelve `201` con `{ sale_id, customer_id, status, points_earned }`; ambos IDs son
strings y `customer_id` es el ID local. Los puntos sólo se informan.
El alta/actualización del cliente y la asociación a la venta comparten una
transacción. Los reintentos conservan el mismo cliente. Una acreditación pendiente
o expirada, una venta sin pago completo o una venta asociada a otro cliente
devuelven `409`; este último caso revierte también los cambios del cliente.
Se validan el negocio y las sucursales autorizadas del usuario autenticado.

### Saldo de puntos en el detalle del cliente

`GET /customers/48` (Bearer token de Luggo Box, sin body) devuelve todos los
campos locales del cliente y agrega `balance`. Primero valida el negocio del
usuario y después consulta `GET /integrations/customers/158/points` de Luggo Club,
usando `customer.external_reference` como ID externo y la API Key privada
configurada en el backend.

`balance` es el saldo actual informado por Club, incluido `0` cuando no tiene
puntos. Si no hay `external_reference`, devuelve `balance: null` sin consultar
Club. El listado de clientes no consulta puntos.

Si el cliente externo no existe o no pertenece al negocio de la integración,
devuelve `404`. Un rechazo de autenticación de Club devuelve `502`, conforme al
manejo existente de errores del proveedor; un timeout devuelve `504` y la
configuración faltante devuelve `503`. Los errores no se convierten en saldo cero
ni exponen la API Key o el cuerpo de error remoto.

### Duración del flujo de compra

Aplicar `migrations/009_add_sale_cart_detected_at.sql` antes de desplegar el backend.
Agrega `sale.cart_detected_at` como `TIMESTAMPTZ` nullable. La fecha de acreditación
ya se guarda en `mercadopago_orders.accredited_at` (migración 006); no se duplica.

El backend captura la hora de la primera señal de una detección continua válida
del sensor, antes del segundo de confirmación y de la lectura RFID. Esa hora viaja
con el carrito y se guarda al crear la venta. Los reintentos recuperan la venta
original y no reemplazan la fecha.

`GET /sales`, `GET /sales/:id`, `payment_order` del flujo de compra,
`GET /mercadopago/orders/:id` y los eventos de estado del pago incluyen:

```json
{
  "cart_detected_at": "2026-12-16T15:30:00.000Z",
  "accredited_at": "2026-12-16T15:30:42.500Z",
  "duration_seconds": 42.5
}
```

La duración se calcula al consultar y abarca confirmación del sensor, lectura,
generación del QR y espera del pago. La acreditación usa `date_approved` informado
por Mercado Pago o, cuando falta, `last_updated_date` de la orden acreditada. Esta
alternativa representa la última actualización de la orden, no necesariamente la
hora exacta de aprobación. No usa la hora de recepción del webhook. La primera
fecha guardada se conserva ante notificaciones repetidas. Las órdenes acreditadas
con fecha nula se completan al volver a consultarlas si Mercado Pago sigue
informándolas como acreditadas.

Si falta alguna fecha o la acreditación es anterior a la detección,
`duration_seconds` es `null`. Las ventas históricas, manuales o de prueba no tienen
fecha de detección. Una detección que falla antes de crear la venta no queda
persistida; no se crean registros para intentos sin venta.

## Analytics

Estadísticas del dashboard con autenticación y filtros temporales compartidos:
`GET /analytics/overview`, `/analytics/revenue`, `/analytics/top-products`,
`/analytics/sales-by-hour` y `/analytics/checkout-time`.
Ver [contratos, filtros, errores y limitaciones](src/docs/analytics.md).
No requiere nuevas migraciones. La ganancia bruta queda en `null` cuando hay
ventas porque el esquema no conserva costos históricos por línea.

## Tecnologías principales

- NestJS
- TypeScript
- PostgreSQL
- Swagger
- ESLint y Prettier

## Autor

**Ignacio Buffaz**  
Backend developer

---

<p align="center">
  Hecho para construir más rápido, con una base simple y fácil de extender.
</p>
