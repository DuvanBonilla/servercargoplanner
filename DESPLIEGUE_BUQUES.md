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

## 4. Orden de despliegue con la app móvil

El servidor rechaza (400) un buque que no esté en el catálogo. Las versiones de la app hasta la 1.0.12+16
envían texto libre, así que hay que retirarlas al desplegar:

1. Publicar en Google Play la versión de la app con la lista de buques (versionCode 17 o mayor) y esperar la aprobación.
2. Desplegar el servidor y comprobar con `GET /api/vessels/summary` que el catálogo cargó (unos 6.000 buques).
3. Desplegar la web.
4. En Configuraciones, crear o actualizar `VERSION_MINIMA_APP` (ACTIVE) con ese versionCode: las versiones
   anteriores muestran "Debes actualizar".
