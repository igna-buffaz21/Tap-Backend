# Analytics de Luggo Box

Todos los endpoints usan `Authorization: Bearer <token de Luggo Box>`, sin body,
y retornan `200 OK`. El negocio y las sucursales permitidas se obtienen del
contexto autenticado. No se aceptan IDs de negocio ni sucursal desde la query.
Una asignación de sucursales vacía produce estadísticas vacías.

## Filtros compartidos

| Parámetro | Valores y reglas |
| --- | --- |
| `period` | `day`, `week`, `month` o `custom`; por defecto `month`. |
| `date` | Fecha local `YYYY-MM-DD`, sólo para day/week/month; por defecto hoy en la zona configurada. |
| `from` | Fecha inicial inclusiva, obligatoria para custom. |
| `to` | Fecha final inclusiva, obligatoria para custom; debe ser igual o posterior a from. |
| `limit` | Sólo top-products; entero de 1 a 100, por defecto 10. |

Se validan fechas reales, incluyendo febrero y años bisiestos. No se pueden
mezclar `date` con `custom`, ni `from`/`to` con períodos de calendario. Se rechazan
valores múltiples, parámetros desconocidos, fechas con hora y límites inválidos.

```http
GET /analytics/overview?period=day&date=2026-12-16
GET /analytics/revenue?period=week&date=2026-12-16
GET /analytics/top-products?period=month&date=2026-12-16&limit=10
GET /analytics/sales-by-hour?period=custom&from=2026-12-01&to=2026-12-16
GET /analytics/checkout-time?period=month&date=2026-12-16
```

Los días son días calendario completos; las semanas comienzan el lunes y terminan
el domingo; los meses abarcan desde el primer día hasta el último. Internamente
se usan intervalos UTC `[inicio, siguiente medianoche)`, convirtiendo ambos
extremos por separado para respetar los cambios de offset.

**Zona horaria:** el esquema actual de `business` no tiene una columna de zona
horaria ni un servicio que la resuelva. Se usa `TZ` del backend cuando está
configurada; de lo contrario, la zona del proceso Node. Para el despliegue local
se puede configurar `TZ=America/Argentina/Cordoba`. El alias `America/Cordoba`,
que Node puede devolver automáticamente, se normaliza a `America/Argentina/Cordoba`
antes de calcular los rangos y consultar PostgreSQL. No se agrega una configuración
ficticia por negocio ni se cambia el esquema para hacerlo. Si en el futuro los
negocios operan en distintas zonas, deberá incorporarse esa configuración y
usarla en el resolvedor compartido `resolveCalendarRange` de
`src/common/utils/timezone.ts`.

## Ventas incluidas

Las cinco consultas comparten exactamente la misma selección:

- Venta `COMPLETED` del negocio y de una sucursal asignada.
- Pagos locales `COMPLETED` vinculados a órdenes de Mercado Pago del mismo negocio,
  con estado `processed/accredited` y monto acreditado igual al solicitado.
- La suma de esos pagos debe cubrir el total de la venta. El importe del pago debe
  coincidir con el de su orden, según el contrato actual del checkout.
- Se excluyen ventas con un pago `REFUNDED` o una orden reembolsada, así como
  ventas canceladas, incompletas, pendientes o sin fecha de acreditación.
- Si una venta tiene varios pagos válidos, se cuenta una sola vez y se utiliza la
  última acreditación de esos pagos. Nunca se usa `sale.created_at` para el período.

Los pagos se agregan antes de unir detalles. Los importes son `NUMERIC` en SQL;
el backend devuelve dinero como strings con dos decimales, sin convertirlo a
`Number` para realizar cálculos. Las cantidades admiten unidades fraccionarias.

Las ventas manuales sin una fecha de acreditación verificable no se incluyen.
El esquema actual no registra acreditación para pagos manuales ni devoluciones
parciales por línea; no se inventan fechas ni reglas de reembolso parcial.
`accredited_at` puede provenir de `last_updated_date` cuando Mercado Pago omite
`date_approved`, conforme al comportamiento existente; en ese caso la duración
usa la actualización de la orden acreditada y puede diferir de la aprobación exacta.

## GET /analytics/overview

```json
{
  "total_revenue": "280.00",
  "total_sales": 2,
  "average_ticket": "140.00",
  "total_products_sold": 3,
  "average_checkout_seconds": 20,
  "gross_profit": null
}
```

La facturación usa `sale.total_amount`, que ya incluye el descuento de cabecera.
El ticket promedio divide la facturación por cantidad de ventas. Las unidades se
suman desde `sale_item.quantity`. El promedio de checkout comparte la misma
expresión y selección de muestras que `/checkout-time`.

**Limitación de ganancia bruta:** `sale_item.unit_price` y `sale_item.subtotal`
son históricos, pero no existe costo unitario histórico en el detalle.
`product.cost_price` es el costo actual del catálogo y los movimientos automáticos
de venta se crean con `unit_cost: null`; además, esos movimientos no tienen una FK
que garantice la asociación a cada línea vendida. No permiten reconstruir costos
históricos fiables. Por eso `gross_profit` es `null` cuando hay ventas, aunque el
catálogo tenga costos, y `"0.00"` si el período está vacío. No se agregó ni se
rellenó una columna de costo sin autorización. Un cálculo real requiere registrar
el costo por línea al vender, con una futura migración explícita; los históricos
desconocidos deberán seguir identificándose como tales.

Sin ventas, revenue, sales y unidades son cero; average_ticket y
average_checkout_seconds son `null`.

## GET /analytics/revenue

```json
{
  "granularity": "day",
  "data": [
    { "date": "2026-12-14", "revenue": "0.00" },
    { "date": "2026-12-15", "revenue": "100.00" },
    { "date": "2026-12-16", "revenue": "180.00" },
    { "date": "2026-12-17", "revenue": "0.00" },
    { "date": "2026-12-18", "revenue": "0.00" },
    { "date": "2026-12-19", "revenue": "0.00" },
    { "date": "2026-12-20", "revenue": "0.00" }
  ]
}
```

Se devuelve toda la serie, ordenada cronológicamente, incluidos intervalos vacíos.
Granularidad automática: day usa horas; week y month usan días. Custom usa horas
para un solo día, días para 2 a 92 días inclusivos y meses para rangos mayores.

Formato de `date`: horas en ISO UTC (`2026-12-16T15:00:00Z`), días locales
`YYYY-MM-DD` y meses locales `YYYY-MM`. Los buckets horarios comienzan en la
medianoche local y avanzan por horas reales; esto admite offsets de media hora y
días de 23 o 25 horas sin duplicar etiquetas en cambios de horario de verano.
En custom, los meses del inicio y fin pueden representar meses parciales: nunca
se incluyen ventas fuera de `from`/`to`.

## GET /analytics/top-products

```json
{
  "data": [
    { "product_id": "1", "product_name": "Café", "quantity_sold": 2, "total_revenue": "190.00" },
    { "product_id": "2", "product_name": "Agua", "quantity_sold": 1, "total_revenue": "90.00" }
  ]
}
```

Agrupa por ID de producto, ordena por unidades descendentes y desempata por ID.
El nombre es el actual del producto del mismo negocio; no se usa para agrupar.
Los ingresos usan los subtotales históricos y distribuyen el descuento de
cabecera proporcionalmente. Los centavos residuales se asignan a los mayores
restos, desempatando por ID de línea, para conservar exactamente el total de cada
venta. No se consultan precios actuales para calcular ingresos. Sin ventas,
`data` es `[]`. Con un `limit` que excluye productos, su suma representa sólo el top.

## GET /analytics/sales-by-hour

La respuesta tiene siempre 24 elementos, del 0 al 23, con horas locales y ceros
en las franjas vacías. Este fragmento ilustra el formato de cada elemento:

```json
{
  "data": [
    { "hour": 0, "total_sales": 0 },
    { "hour": 1, "total_sales": 0 },
    { "hour": 2, "total_sales": 3 }
  ]
}
```

## GET /analytics/checkout-time

```json
{
  "average_seconds": 20,
  "median_seconds": 20,
  "min_seconds": 10,
  "max_seconds": 30,
  "p90_seconds": 28,
  "sample_size": 2,
  "granularity": "hour",
  "evolution": [
    { "date": "2026-12-16T14:00:00Z", "average_seconds": null, "sample_size": 0 },
    { "date": "2026-12-16T15:00:00Z", "average_seconds": 20, "sample_size": 2 }
  ]
}
```

El ejemplo de evolución está abreviado; la respuesta incluye todos los intervalos.
Se calcula `accredited_at - cart_detected_at` únicamente para timestamps finitos y
duraciones no negativas, incluido cero. Los promedios se redondean a milisegundos;
mediana y p90 usan percentiles continuos de PostgreSQL. Sin muestras, todas las
estadísticas son `null` y sample_size es cero. Un intervalo sin muestras tiene
average_seconds `null`, nunca cero. La granularidad coincide con `/revenue`.

## Errores

- `400`: período, fechas, combinación de filtros, parámetro desconocido o limit inválidos.
- `401`: token ausente o inválido, mediante el guard global existente.
- `403`: falta de negocio autorizado o intento de consultar otro negocio.
- `429`: límite global de solicitudes.
- `503`: configuración de zona horaria inválida.

## Arquitectura y despliegue

`AnalyticsController -> AnalyticsService -> SalesService.getAnalytics ->
SalesRepository.getAnalytics -> DatabaseService`.

Analytics centraliza autorización y resolución temporal; ventas conserva las
consultas sobre su agregado, pagos y productos. No se duplican consultas CRUD ni
se recuperan ventas masivas para procesarlas en memoria. No hay un repository de
analytics que sólo envuelva otro repository: el módulo no tiene persistencia
propia. No hay dependencias desde ventas hacia analytics ni ciclos nuevos.
Config y autorización provienen de los módulos globales existentes. No se
requiere importar stock porque no provee un costo histórico fiable para estas
métricas. Todas las agregaciones, series y percentiles se ejecutan en PostgreSQL.

No se crean tablas, columnas, índices ni dependencias nuevas. Se reutilizan
`cart_detected_at` de la migración 009, `accredited_at` de la 006 y el vínculo de
pagos de la 007. El flujo RFID ya transporta la detección original hasta crear la
venta; analytics no modifica ese flujo ni rellena históricos.

Se revisaron `sale_business_date_idx`, `sale_branch_date_idx`, `payment_sale_idx`,
`sale_item_sale_idx`, los índices de negocio de órdenes y el UNIQUE de su vínculo
con payment. Las consultas filtran negocio/sucursal y usan las relaciones
indexadas. No se agregan índices sin evidencia de volumen/planes de producción;
para grandes historiales deberá medirse el plan sobre acreditación antes de
proponer una migración.

El frontend deberá invocar los cinco endpoints con los mismos filtros, tratar
dinero como decimal/string, mostrar ausencia de costo histórico para gross_profit,
mostrar `null` como dato no disponible y respetar la granularidad retornada y las
etiquetas UTC de las horas. No debe enviar negocio/sucursal arbitrarios ni calcular
las métricas descargando listas completas. No se implementó el dashboard.

Pruebas: unitarias de rangos, validación y guard, y PostgreSQL temporal para
agregaciones, descuentos, estados, reembolsos, límites, DST, aislamiento,
duplicaciones y consistencia. Las de PostgreSQL requieren
`ANALYTICS_TEST_PG_SOCKET` apuntando a un clúster desechable en
`/tmp/tap-analytics-pg.*`, puerto 55443; crean una base de prueba propia y nunca
usan las variables `DB_*` de la aplicación.

## Filtros del listado de ventas

`GET /sales` reutiliza el mismo cálculo de períodos y zona horaria. En este
listado el rango se aplica a `sale.created_at` (fecha de creación), mientras que
estadísticas usa la acreditación. Por eso los resultados pueden diferir.
Sin `period`, `date`, `from` ni `to`, el listado conserva todo el historial.
Si se envía `date` sin `period`, se usa `month`, igual que en estadísticas.
Con un período de calendario sin `date`, se toma hoy en la zona configurada.

Los filtros se pueden combinar y se aplican también al total de paginación:

| Parámetro | Valores y reglas |
| --- | --- |
| `period`, `date`, `from`, `to` | Las mismas reglas de calendario de estadísticas; `custom` incluye ambos días completos. |
| `minAmount`, `maxAmount` | Límites inclusivos sobre `total_amount`, no negativos y con hasta 2 decimales; mínimo <= máximo. |
| `status` | `OPEN`, `COMPLETED` o `CANCELLED`. |
| `branchId` | ID positivo de una sucursal del negocio autenticado; se rechaza si pertenece a otro negocio o no existe. |
| `sortBy` | `created_at` (predeterminado) o `total_amount`. |
| `order` | `desc` (predeterminado, mayor a menor) o `asc` (menor a mayor). |
| `page`, `limit` | Página desde 1; tamaño por defecto 10 y máximo 100. |
| `businessId` | Opcional; debe coincidir con el negocio autenticado. |

El orden se desempata por ID de venta para mantener una paginación estable.
El formato de respuesta sigue siendo `{ data, pagination: { page, limit, total, totalPages } }`.

```http
GET /sales?period=day&date=2026-12-16
GET /sales?period=custom&from=2026-12-01&to=2026-12-16&status=COMPLETED
GET /sales?minAmount=1000&maxAmount=5000&sortBy=total_amount&order=desc
GET /sales?branchId=2&sortBy=total_amount&order=asc&page=1&limit=20
```
