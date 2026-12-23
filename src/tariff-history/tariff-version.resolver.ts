import { Prisma, TariffHistory } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  formatColombianISODate,
  getColombianStartOfDay,
} from 'src/common/utils/dateColombia';

type Db = PrismaService | Prisma.TransactionClient;

/** Día calendario (YYYY-MM-DD) en Colombia de un instante */
export const colombianDayOf = (instant: Date): string =>
  formatColombianISODate(getColombianStartOfDay(instant));

/** Versiones de una tarifa en orden de vigencia */
export function loadVersions(db: Db, id_tariff: number): Promise<TariffHistory[]> {
  return db.tariffHistory.findMany({
    where: { id_tariff },
    orderBy: [{ valid_from: 'asc' }, { id: 'asc' }],
  });
}

/**
 * Versión que rige un día: la última que empezó ese día o antes. Si el día es
 * anterior a todas, la más antigua.
 */
export function findInForce(versions: TariffHistory[], day: string): TariffHistory | null {
  let found: TariffHistory | null = null;
  for (const version of versions) {
    if (colombianDayOf(version.valid_from) <= day) found = version;
  }
  return found ?? versions[0] ?? null;
}

/** Versión vigente en este momento */
export function versionInForceNow(versions: TariffHistory[], now: Date): TariffHistory | null {
  let found: TariffHistory | null = null;
  for (const version of versions) {
    if (version.valid_from <= now) found = version;
  }
  return found ?? versions[0] ?? null;
}

/**
 * Versión con la que se debe calcular un servicio que inicia el día `day`.
 * Devuelve null cuando es la misma que rige hoy: en ese caso mandan los datos
 * de la tarifa tal como están.
 */
export async function findVersionForDay(
  db: Db,
  id_tariff: number,
  day: string,
): Promise<TariffHistory | null> {
  const versions = await loadVersions(db, id_tariff);
  const version = findInForce(versions, day);
  if (!version) return null;

  const current = versionInForceNow(versions, new Date());
  return version.id === current?.id && !version.pending ? null : version;
}

/**
 * Reemplaza en una tarifa (con la forma de TariffTransformerService) los datos
 * de cálculo por los de una versión del historial.
 */
export function applyVersionToTariff(tariff: any, version: TariffHistory) {
  const number = (value: unknown) => Number(value ?? 0);
  const unit = (id: number | null, name: string | null, fallback: any) =>
    name ? { id: id ?? fallback?.id, name } : null;

  return {
    ...tariff,
    paysheet_tariff: number(version.paysheet_tariff),
    facturation_tariff: number(version.facturation_tariff),
    full_tariff: version.full_tariff,
    compensatory: version.compensatory,
    isSpecial: version.isSpecial,
    alternative_paid_service: version.alternative_paid_service,
    group_tariff: version.group_tariff,
    settle_payment: version.settle_payment,
    holiday: version.holiday,
    transport_allowance: version.transport_allowance,
    holiday_surcharge:
      version.holiday_surcharge != null ? Number(version.holiday_surcharge) : null,
    agreed_hours: number(version.agreed_hours),
    unitOfMeasure:
      unit(version.id_unidOfMeasure, version.unitOfMeasureName, tariff.unitOfMeasure) ??
      tariff.unitOfMeasure,
    facturationUnit: unit(
      version.id_facturation_unit,
      version.facturationUnitName,
      tariff.facturationUnit,
    ),
    hours: {
      OD: number(version.OD),
      ON: number(version.ON),
      ED: number(version.ED),
      EN: number(version.EN),
      FOD: number(version.FOD),
      FON: number(version.FON),
      FED: number(version.FED),
      FEN: number(version.FEN),
      FAC_OD: number(version.FAC_OD),
      FAC_ON: number(version.FAC_ON),
      FAC_ED: number(version.FAC_ED),
      FAC_EN: number(version.FAC_EN),
      FAC_FOD: number(version.FAC_FOD),
      FAC_FON: number(version.FAC_FON),
      FAC_FED: number(version.FAC_FED),
      FAC_FEN: number(version.FAC_FEN),
    },
  };
}
