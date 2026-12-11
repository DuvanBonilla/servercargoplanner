# Despliegue del módulo de incapacidades (rama `dev_inability`)

> Va en la raíz del repo (no en `docs/`, que está en `.gitignore` y el build la regenera).

## 1. Migraciones que van a producción

Las 27 migraciones de desarrollo se consolidaron en migraciones por tema con el estado final
(sin campos que se crean y luego se borran). En orden:

| # | Migración | Contenido | Datos |
|---|---|---|---|
| 1 | `20261208100000_hr_catalogs` | Eps, Arl, Company (con ARL) | Inserta 11 EPS |
| 2 | `20261208110000_worker_contracts` | WorkerContract, tipos de contrato, reubicados, ContractPeriod, MinimumWage | Inserta SMMLV 2025 y 2026 |
| 3 | `20261208120000_ai_usage_log` | AiUsageLog (consumo de IA) | — |
| 4 | `20261208130000_inability_module` | Campos nuevos de Inability, InabilityFollowUp, Cie10, InabilityReception | Incapacidades existentes: campos nuevos vacíos y recobro PENDING |
| 5 | `20261208140000_medical_attention_notifications` | Rol NOMINA, estado MEDICAL_ATTENTION, User.email, MedicalAttention, Notification, NotificationRead | — |

También pueden aparecer pendientes las de `main` que aún no estén en producción
(`add_bill_amount_bill`, `add_tariff_holiday`, backfills de alimentación).

**No va:** `20261016193903_backfill_bill_snapshots` (es de `dev_screenTariff`; ya se quitó de esta rama).

## 2. Prueba con el backup de ayer (antes de producción)

1. Restaurar el backup en una base aparte y apuntar `DATABASE_URL` a ella.
2. `npx prisma migrate status` → solo deben salir como pendientes las de la tabla anterior.
3. `npx prisma migrate deploy`.
4. `npx prisma migrate diff --from-url "$DATABASE_URL" --to-schema-datamodel prisma/schema.prisma --script`
   → no debe proponer cambios del módulo.
5. Pruebas funcionales: crear trabajador con contrato que inicia en una fecha futura (queda "Inicia dd/mm/aaaa" y se habilita ese día),
   recibir incapacidad, gestión de atención, contratos.

## 3. Datos que no vienen en migraciones

| Dato | Cómo |
|---|---|
| CIE-10 | Se carga solo al primer arranque desde SISPRO (`CIE10_AUTO_IMPORT=false` lo apaga; alternativa `POST /api/cie10/import`) |
| Empresas y ARL | Gestión Humana › Empresas / Seguridad Social |
| Usuarios de Nómina, correos de supervisores y GH | Completar User.email: avisos y correos dependen de él |
| Contratos vigentes | Carga masiva; luego `POST /api/contracts/sync-periods` (SUPERADMIN) |
| SMMLV de años nuevos | Seguridad › Configuraciones › "SMMLV por año" |

## 4. DigitalOcean (App Platform)

Nest y el lector de certificados (Python) van en **la misma imagen** (`Dockerfile` en la raíz):
Nest enciende el lector por dentro en `127.0.0.1:8001` al arrancar; no queda expuesto a internet
y se reinicia con cada deploy. Sin costo extra (el componente de 4 GB alcanza).

### 4.1 Variables nuevas del componente `servercargoplanner`

| Variable | Valor | Encrypt |
|---|---|---|
| `EXTRACTOR_API_KEY` | Clave larga nueva | Sí |
| `OPENAI_API_KEY` | Clave de OpenAI | Sí |
| `OPENAI_MODEL` | `gpt-6-luna` | No |
| `SHAREPOINT_SITE` | `cargoban3.sharepoint.com:/sites/GHIncapacidades` | No |
| `SHAREPOINT_FOLDER` | `Incapacidades` | No |
| `ARCHIVE_EMAIL` | `archivo@cargoban.com` (confirmar que el buzón existe) | No |

Opcionales: `SHAREPOINT_LIBRARY` (vacío = "Documentos"), `SHAREPOINT_CONTRACTS_FOLDER` (por defecto `Contratos`),
`CIE10_AUTO_IMPORT`, `OPENAI_TIMEOUT_SECONDS`, `OPENAI_PRICE_INPUT_PER_1M`, `OPENAI_PRICE_OUTPUT_PER_1M`.
**No** poner `EXTRACTOR_URL` ni `EXTRACTOR_AUTOSTART` (sin ellas Nest enciende el lector local).

### 4.2 Usar el Dockerfile

App `seal-app` › Settings › App Spec › Edit: en el servicio `servercargoplanner` quitar
`environment_slug`, `build_command` y `run_command` y agregar `dockerfile_path: Dockerfile`.
Hacerlo cuando `main` ya tenga el Dockerfile. En Runtime Logs debe salir `[Extractor] Listo en http://127.0.0.1:8001`.

### 4.3 Archivos

El disco de App Platform se borra en cada deploy: los certificados y contratos van a SharePoint;
en `storage/` solo quedan borradores temporales.

## 5. Permisos de SharePoint

Se dan en Azure, no en DigitalOcean: la app de `AZURE_CLIENT_ID` necesita `Sites.Selected` con permiso
de escritura sobre el sitio GHIncapacidades. Si producción usa otro client id, hay que darle el permiso.
Revisar la fecha de vencimiento del secreto.

## 6. Orden el día del despliegue

1. Backup de producción.
2. `npx prisma migrate deploy` contra producción.
3. Variables de entorno (4.1).
4. Merge de `dev_inability` a `main` (autodeploy).
5. Cambiar el App Spec al Dockerfile (4.2) y revisar Runtime Logs.
6. Cargar datos (sección 3).
