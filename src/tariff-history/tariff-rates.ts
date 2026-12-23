import { Prisma, TariffHistory, TariffRate, TariffRateType } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  addColombianDays,
  formatColombianISODate,
  getColombianStartOfCalendarDay,
  toColombianDateOnly,
} from 'src/common/utils/dateColombia';
import { colombianDayOf, findInForce, loadVersions } from './tariff-version.resolver';

/**
 * Cada valor de nómina y de facturación (con sus recargos) tiene un rango de
 * vigencia. Para un día manda el último registrado cuyo rango lo incluye; si
 * ninguno lo incluye, sigue el último que venció. El historial de la tarifa es
 * la línea de tiempo que resulta de estos rangos.
 */
type Db = PrismaService | Prisma.TransactionClient;
type Values = Record<string, any>;

const FACTORS = ['OD', 'ON', 'ED', 'EN', 'FOD', 'FON', 'FED', 'FEN'] as const;

/** Columnas de la tarifa que pertenecen a cada tipo de rango */
export const RATE_GROUPS = {
  PAYSHEET: { price: 'paysheet_tariff', prefix: '', end: 'paysheet_end_date' },
  BILLING: { price: 'facturation_tariff', prefix: 'FAC_', end: 'facturation_end_date' },
} as const;

export const RATE_TYPES: TariffRateType[] = ['PAYSHEET', 'BILLING'];

/** Precio y recargos de un tipo, con los nombres que usa la tarifa */
export const rateFields = (type: TariffRateType): string[] => [
  RATE_GROUPS[type].price,
  ...FACTORS.map((factor) => RATE_GROUPS[type].prefix + factor),
];

/** Factores festivos (nómina y facturación): en 1 cuando la tarifa no tiene festivo */
export const HOLIDAY_FIELDS = RATE_TYPES.flatMap((type) =>
  FACTORS.filter((factor) => factor.startsWith('F')).map((factor) => RATE_GROUPS[type].prefix + factor),
);

/** Día (YYYY-MM-DD) de una columna de solo fecha */
const dayOf = (date: Date): string => formatColombianISODate(date);
const startOf = (rate: TariffRate) => dayOf(rate.start_date);
export const endOf = (rate: TariffRate) => dayOf(rate.end_date);

/** Columnas de una versión existente, sin las que son propias de la fila */
export function valuesOf(version: TariffHistory): Values {
  const { id, createdAt, valid_from, valid_to, action, id_user, pending, id_tariff, ...values } = version;
  return values;
}

/** Rangos de una tarifa en el orden en que se registraron */
export function loadRates(db: Db, id_tariff: number): Promise<TariffRate[]> {
  return db.tariffRate.findMany({ where: { id_tariff }, orderBy: { id: 'asc' } });
}

/**
 * Rango que aplica un día, entre los de un mismo tipo (ordenados por registro).
 * Si el día es anterior a todos, el que empieza primero.
 */
export function resolveRate(rates: TariffRate[], day: string): TariffRate | null {
  const covering = (date: string) =>
    rates.filter((r) => startOf(r) <= date && date <= endOf(r)).pop() ?? null;

  const direct = covering(day);
  if (direct) return direct;

  const lastEnd = rates.filter((r) => startOf(r) <= day).map(endOf).sort().pop();
  if (lastEnd) return covering(lastEnd);

  const firstStart = rates.map(startOf).sort()[0];
  return firstStart ? covering(firstStart) : null;
}

/** Nuevas fechas fin (YYYY-MM-DD) del rango que aplica hoy en cada tipo */
export interface CurrentEnds {
  paysheet?: string;
  facturation?: string;
}

const endFor = (ends: CurrentEnds, type: TariffRateType) =>
  type === 'PAYSHEET' ? ends.paysheet : ends.facturation;

/** Rangos que aplican hoy y cuya fecha fin cambia */
function endChanges(rates: TariffRate[], ends: CurrentEnds, today: string) {
  return RATE_TYPES.flatMap((type) => {
    const end = endFor(ends, type);
    const rate = end ? resolveRate(rates.filter((r) => r.type === type), today) : null;
    return rate && endOf(rate) !== end ? [{ rate, end: end! }] : [];
  });
}

/** Mensaje de error si alguna fecha fin queda antes del inicio de su rango; si no, null */
export function validateCurrentEnds(rates: TariffRate[], ends: CurrentEnds, today: string) {
  const invalid = endChanges(rates, ends, today).some(({ rate, end }) => end < startOf(rate));
  return invalid ? 'The end date cannot be before the start date of the rate in force' : null;
}

export const hasEndChanges = (rates: TariffRate[], ends: CurrentEnds, today: string) =>
  endChanges(rates, ends, today).length > 0;

export const dayBefore = (day: string): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

/**
 * Cambio de la fecha fin del rango que aplica hoy. Si el rango ya empezó antes de hoy y la nueva
 * fecha fin no es pasada, no se sobrescribe: se registra un rango nuevo desde hoy y el anterior
 * conserva su registro (si seguía vigente, termina ayer). En los demás casos se corrige en sitio.
 */
export function planEndChanges(rates: TariffRate[], ends: CurrentEnds, today: string) {
  return endChanges(rates, ends, today).map(({ rate, end }) => ({
    type: rate.type,
    rate,
    end,
    asNewRange: startOf(rate) < today && end >= today,
  }));
}

/** Corrige en sitio la fecha fin de un rango, o la corta ayer si lo reemplaza un rango nuevo */
export async function applyEndChange(
  db: Db,
  plan: ReturnType<typeof planEndChanges>[number],
  today: string,
) {
  const end = plan.asNewRange
    ? endOf(plan.rate) >= today
      ? dayBefore(today)
      : endOf(plan.rate)
    : plan.end;
  await db.tariffRate.update({ where: { id: plan.rate.id }, data: { end_date: toColombianDateOnly(end) } });
}

/** Columnas de precio, recargos y fin de vigencia que aplican un día */
export function rateColumns(rates: TariffRate[], day: string, holiday: string): Values {
  const data: Values = {};
  for (const type of RATE_TYPES) {
    const rate = resolveRate(rates.filter((r) => r.type === type), day);
    if (!rate) continue;
    const { price, prefix, end } = RATE_GROUPS[type];
    data[price] = rate.rate;
    for (const factor of FACTORS) data[prefix + factor] = rate[factor];
    data[end] = rate.end_date;
  }
  if (holiday === 'NO') {
    for (const field of HOLIDAY_FIELDS) if (field in data) data[field] = 1;
  }
  return data;
}

/** Registra un rango con el precio y los recargos de `values` */
export function createRate(
  db: Db,
  id_tariff: number,
  type: TariffRateType,
  values: Values,
  start: string,
  end: string,
  id_user: number | null,
) {
  const { price, prefix } = RATE_GROUPS[type];
  return db.tariffRate.create({
    data: {
      id_tariff,
      type,
      rate: values[price],
      ...(Object.fromEntries(FACTORS.map((f) => [f, values[prefix + f]])) as any),
      start_date: toColombianDateOnly(start),
      end_date: toColombianDateOnly(end),
      id_user,
    },
  });
}

/** 31 de diciembre del año de una fecha YYYY-MM-DD */
export const endOfYear = (day: string): string => `${day.slice(0, 4)}-12-31`;

/**
 * Ajusta el historial a los rangos: crea una versión en cada día en que cambia el
 * valor que aplica, pone en cada versión el precio de su día y quita las
 * programadas que ya no cambian nada.
 */
export async function rebuildTimeline(db: Db, id_tariff: number, id_user: number | null) {
  const rates = await loadRates(db, id_tariff);
  let versions = await loadVersions(db, id_tariff);
  if (!rates.length || !versions.length) return;

  const now = new Date();
  const today = colombianDayOf(now);
  const key = (day: string) => JSON.stringify(rateColumns(rates, day, 'YES'));
  const insert = async (day: string) => {
    await db.tariffHistory.create({
      data: {
        ...(valuesOf(findInForce(versions, day)!) as any),
        id_tariff,
        action: 'UPDATE',
        id_user,
        valid_from: day === today ? now : getColombianStartOfCalendarDay(day),
        pending: day > today,
      },
    });
    versions = await loadVersions(db, id_tariff);
  };

  // Días en los que puede cambiar el valor: inicio de un rango y día siguiente a su fin
  const points = [
    ...new Set([
      ...rates.map(startOf),
      ...rates.map((r) => dayOf(addColombianDays(r.end_date, 1))),
      ...versions.map((v) => colombianDayOf(v.valid_from)),
    ]),
  ].sort();

  let previous = key(points[0]);
  for (const day of points.slice(1)) {
    const current = key(day);
    if (current !== previous && !versions.some((v) => colombianDayOf(v.valid_from) === day)) {
      await insert(day);
    }
    previous = current;
  }
  // Antes de la primera versión aplica la más antigua: debe tener el primer valor
  if (key(points[0]) !== key(colombianDayOf(versions[0].valid_from))) {
    await insert(points[0]);
  }

  for (const version of versions) {
    const data = rateColumns(rates, colombianDayOf(version.valid_from), version.holiday);
    if (Object.entries(data).some(([field, value]) => String((version as any)[field]) !== String(value))) {
      await db.tariffHistory.update({ where: { id: version.id }, data: data as any });
    }
  }

  let kept: string | null = null;
  for (const version of await loadVersions(db, id_tariff)) {
    const values = JSON.stringify(valuesOf(version));
    if (version.pending && values === kept) {
      await db.tariffHistory.delete({ where: { id: version.id } });
    } else {
      kept = values;
    }
  }
}

export type TariffRateStatus =
  | 'IN_FORCE' // aplica hoy
  | 'EXPIRED' // ya venció pero sigue aplicando porque no hay otro
  | 'SCHEDULED' // todavía no empieza
  | 'WAITING' // lo cubre otro rango por ahora y vuelve a aplicar después
  | 'REPLACED' // otro registrado después lo reemplazó
  | 'ENDED'; // ya terminó

export interface TariffRateView {
  id: number;
  type: TariffRateType;
  rate: number;
  /** YYYY-MM-DD */
  start_date: string;
  end_date: string;
  status: TariffRateStatus;
  canDelete: boolean;
}

function statusOf(rate: TariffRate, group: TariffRate[], today: string): TariffRateStatus {
  const start = startOf(rate);
  const end = endOf(rate);
  if (resolveRate(group, today)?.id === rate.id) {
    if (start > today) return 'SCHEDULED';
    return end < today ? 'EXPIRED' : 'IN_FORCE';
  }
  if (end < today) return 'ENDED';

  const from = start > today ? start : today;
  const days = [from, ...group.map((r) => dayOf(addColombianDays(r.end_date, 1)))];
  const appliesLater = days.some(
    (day) => day >= from && day <= end && resolveRate(group, day)?.id === rate.id,
  );
  if (!appliesLater) return 'REPLACED';
  return start > today ? 'SCHEDULED' : 'WAITING';
}

/** Rangos de una tarifa para mostrarlos: por tipo y fecha de inicio */
export function describeRates(rates: TariffRate[], today: string): TariffRateView[] {
  return rates
    .map((rate) => {
      const group = rates.filter((r) => r.type === rate.type);
      return {
        id: rate.id,
        type: rate.type,
        rate: Number(rate.rate),
        start_date: startOf(rate),
        end_date: endOf(rate),
        status: statusOf(rate, group, today),
        canDelete: startOf(rate) > today && group.length > 1,
      };
    })
    .sort(
      (a, b) =>
        a.type.localeCompare(b.type) * -1 || a.start_date.localeCompare(b.start_date) || a.id - b.id,
    );
}
