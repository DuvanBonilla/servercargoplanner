# Despliegue: catálogo de buques

Autocompletado del nombre del buque (`Operation.motorShip`) con los buques que arriban a Colombia, según DIMAR.

## 1. Migración

| Migración | Contenido | Datos |
|---|---|---|
| `20261229100000_vessel_catalog` | Tabla `Vessel` (solo agrega, no toca tablas existentes) | — |

`npx prisma migrate deploy`

## 2. Datos

- El catálogo se carga solo al primer arranque desde DIMAR (3 años, 1 a 2 minutos, en segundo plano).
- Se actualiza cada día a las 3:30 a. m. (hora de Colombia).
- Carga manual: `POST /api/vessels/import/remote` (SUPERADMIN, ADMIN). Estado: `GET /api/vessels/summary`.

## 3. Variables de entorno (opcionales)

| Variable | Uso |
|---|---|
| `VESSEL_AUTO_IMPORT` | `false` apaga la carga inicial y la diaria |
| `DIMAR_VESSELS_URL` | Cambia la dirección de la consulta de DIMAR |

El servidor necesita salida a internet hacia `sitmar.dimar.mil.co`.
