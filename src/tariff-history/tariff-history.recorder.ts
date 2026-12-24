import { Prisma, TariffHistory, TariffHistoryAction } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  addColombianDays,
  getColombianStartOfCalendarDay,
  getColombianToday,
} from 'src/common/utils/dateColombia';
import {
  colombianDayOf,
  findInForce,
  loadVersions,
  versionInForceNow,
} from './tariff-version.resolver';
import {
  createRate,
  describeRates,
  endOfYear,
  HOLIDAY_FIELDS,
  CurrentEnds,
  endOf,
  loadRates,
  rateFields,
  RATE_TYPES,
  rebuildTimeline,
  resolveRate,
  applyEndChange,
  planEndChanges,
  valuesOf,
} from './tariff-rates';

/**
 * Cada versión rige desde su valid_from hasta que empieza la siguiente. La fila
 * de Tariff siempre tiene los valores vigentes HOY; los cambios con fecha futura
 * quedan como versiones pendientes hasta que llega su día. El precio y los
 * recargos de cada versión salen de los rangos de vigencia (tariff-rates).
 */
type Db = PrismaService | Prisma.TransactionClient;
type Values = Record<string, any>;

/** Precio y recargos: cambian con los rangos de vigencia */
const PRICE_FIELDS = RATE_TYPES.flatMap(rateFields);
/** Fin del rango que aplica en cada versión */
const END_FIELDS = ['paysheet_end_date', 'facturation_end_date'];
/** Resto de datos de cálculo: entran con el primer rango nuevo, o hoy */
const SHARED_FIELDS = [
  'id_unidOfMeasure', 'id_facturation_unit', 'full_tariff', 'compensatory',
  'alternative_paid_service', 'group_tariff', 'settle_payment', 'holiday',
  'holiday_surcharge', 'transport_allowance', 'agreed_hours', 'isSpecial',
];
/** Identidad de la tarifa: el cambio aplica de inmediato */
const IMMEDIATE_FIELDS = [
  'status', 'code', 'pay_units', 'id_subtask', 'subTaskName', 'id_costCenter',
  'costCenterCode', 'costCenterName', 'id_client', 'clientName', 'id_subsite',
  'subSiteName', 'id_site', 'siteName',
];
/** Nombre que acompaña a cada id de unidad */
const COMPANIONS: Record<string, string> = {
  id_unidOfMeasure: 'unitOfMeasureName',
  id_facturation_unit: 'facturationUnitName',
};

const COPIED_FIELDS = [
  ...PRICE_FIELDS, ...END_FIELDS, ...SHARED_FIELDS,
  'code', 'id_subtask', 'id_costCenter', 'status', 'pay_units',
];

/** Fechas YYYY-MM-DD: sin inicio, hoy; sin fin, el 31 de diciembre del año de inicio */
export interface DateRange {
  start?: string;
  end?: string;
}

export interface RateRanges {
  paysheet?: DateRange;
  facturation?: DateRange;
}

const rangeOf = (range: DateRange | undefined, today: string) => {
  const start = range?.start ?? today;
  return { start, end: range?.end ?? endOfYear(start) };
};

/** Valores actuales de la fila de la tarifa, con los nombres que guarda el historial */
export async function buildVersion(db: Db, id_tariff: number): Promise<Values | null> {
  const tariff: any = await db.tariff.findUnique({
    where: { id: id_tariff },
    include: {
      subTask: { select: { name: true } },
      unitOfMeasure: { select: { name: true } },
      facturationUnit: { select: { name: true } },
      costCenter: {
        include: {
          client: { select: { name: true } },
          subSite: { include: { site: { select: { name: true } } } },
        },
      },
    },
  });
  if (!tariff) return null;

  const { costCenter } = tariff;
  return {
    ...Object.fromEntries(COPIED_FIELDS.map((field) => [field, tariff[field]])),
    subTaskName: tariff.subTask?.name ?? null,
    costCenterCode: costCenter?.code ?? null,
    costCenterName: costCenter?.name ?? null,
    id_client: costCenter?.id_client ?? null,
    clientName: costCenter?.client?.name ?? null,
    id_subsite: costCenter?.id_subsite ?? null,
    subSiteName: costCenter?.subSite?.name ?? null,
    id_site: costCenter?.subSite?.id_site ?? null,
    siteName: costCenter?.subSite?.site?.name ?? null,
    unitOfMeasureName: tariff.unitOfMeasure?.name ?? null,
    facturationUnitName: tariff.facturationUnit?.name ?? null,
  };
}

function same(a: unknown, b: unknown): boolean {
  if (a === null || a === undefined || b === null || b === undefined) {
    return (a ?? null) === (b ?? null);
  }
  return String(a) === String(b);
}

/**
 * Aplica unos cambios que rigen desde `day`:
 * - fecha pasada u hoy: el nuevo valor rige desde ese día hasta ahora, y sigue en
 *   las versiones programadas que no tenían previsto cambiarlo.
 * - fecha futura: queda programado sin tocar lo vigente.
 */
async function applyFromDay(
  db: Db,
  id_tariff: number,
  changes: Values,
  day: string,
  id_user: number | null,
) {
  const now = new Date();
  const today = colombianDayOf(now);
  const isFuture = day > today;
  const validFrom = day === today ? now : getColombianStartOfCalendarDay(day);

  let versions = await loadVersions(db, id_tariff);

  // El cambio empieza antes que la primera versión: conservar los valores previos
  // para las operaciones que sean todavía más antiguas
  const oldest = versions[0];
  if (validFrom < oldest.valid_from) {
    const tariff = await db.tariff.findUnique({
      where: { id: id_tariff },
      select: { createdAt: true },
    });
    const dayBefore = getColombianStartOfCalendarDay(
      addColombianDays(new Date(`${day}T00:00:00.000Z`), -1),
    );
    const createdAt = tariff?.createdAt;
    await db.tariffHistory.create({
      data: {
        ...(valuesOf(oldest) as any),
        id_tariff,
        action: oldest.action,
        id_user: oldest.id_user,
        valid_from: createdAt && createdAt < dayBefore ? createdAt : dayBefore,
      },
    });
    versions = await loadVersions(db, id_tariff);
  }

  const base = findInForce(versions, day)!;
  const currentBefore = valuesOf(versionInForceNow(versions, now)!);
  const sameDayScheduled = isFuture && colombianDayOf(base.valid_from) === day;

  if (sameDayScheduled) {
    await db.tariffHistory.update({
      where: { id: base.id },
      data: { ...(changes as any), id_user },
    });
  } else {
    await db.tariffHistory.create({
      data: {
        ...(valuesOf(base) as any),
        ...(changes as any),
        id_tariff,
        action: 'UPDATE',
        id_user,
        valid_from: validFrom,
        pending: isFuture,
      },
    });
  }

  // Incluye la versión base cuando el cambio empieza antes que ella (mismo día)
  const later = versions.filter((v) => v.valid_from > validFrom);
  // Columnas a propagar (el nombre de la unidad va junto con su id)
  const fields = Object.keys(changes).filter((f) => !Object.values(COMPANIONS).includes(f));
  const stopped = new Set<string>();
  const reference: Values = isFuture ? valuesOf(base) : currentBefore;

  for (const version of later) {
    const data: Values = {};
    const alreadyInForce = !isFuture && version.valid_from <= now;
    for (const field of fields) {
      if (stopped.has(field)) continue;
      if (!alreadyInForce && !same((version as any)[field], reference[field])) {
        stopped.add(field);
        continue;
      }
      data[field] = changes[field];
      const companion = COMPANIONS[field];
      if (companion) data[companion] = changes[companion];
    }
    if (Object.keys(data).length) {
      await db.tariffHistory.update({ where: { id: version.id }, data: data as any });
    }
  }
}

/** valid_to de cada versión = inicio de la siguiente */
async function linkVersions(db: Db, id_tariff: number) {
  const versions = await loadVersions(db, id_tariff);
  for (let i = 0; i < versions.length; i++) {
    const valid_to = versions[i + 1]?.valid_from ?? null;
    if (versions[i].valid_to?.getTime() === valid_to?.getTime()) continue;
    await db.tariffHistory.update({ where: { id: versions[i].id }, data: { valid_to } });
  }
}

/** Deja en la fila de Tariff los datos de cálculo vigentes hoy */
async function syncTariffRow(db: Db, id_tariff: number) {
  const version = versionInForceNow(await loadVersions(db, id_tariff), new Date());
  if (!version) return;

  const data: Values = {};
  for (const field of [...PRICE_FIELDS, ...END_FIELDS, ...SHARED_FIELDS]) {
    const value = (version as any)[field];
    // Las versiones sin id de unidad de nómina no pueden reemplazar el de la tarifa
    if (field === 'id_unidOfMeasure' && value === null) continue;
    data[field] = value;
  }
  await db.tariff.update({ where: { id: id_tariff }, data: data as any });
}

/** Activa las versiones programadas cuya fecha ya llegó */
export async function applyDueVersions(db: Db, id_tariff: number) {
  const where = { id_tariff, pending: true, valid_from: { lte: new Date() } };
  if (!(await db.tariffHistory.count({ where }))) return false;

  await syncTariffRow(db, id_tariff);
  await db.tariffHistory.updateMany({ where, data: { pending: false } });
  return true;
}

/** Primera versión de una tarifa que todavía no tiene historial */
async function ensureHistory(
  db: Db,
  id_tariff: number,
  values: Values,
  action: TariffHistoryAction,
  id_user: number | null,
  validFrom: Date,
) {
  if (await db.tariffHistory.count({ where: { id_tariff } })) return false;
  await db.tariffHistory.create({
    data: { ...(values as any), id_tariff, action, id_user, valid_from: validFrom },
  });
  return true;
}

/** Primer rango de una tarifa que todavía no tiene */
async function ensureRates(
  db: Db,
  id_tariff: number,
  values: Values,
  id_user: number | null,
  ranges: RateRanges,
) {
  const existing = await db.tariffRate.findMany({ where: { id_tariff }, select: { type: true } });
  const today = colombianDayOf(new Date());
  let created = false;
  for (const type of RATE_TYPES) {
    if (existing.some((rate) => rate.type === type)) continue;
    const { start, end } = rangeOf(type === 'PAYSHEET' ? ranges.paysheet : ranges.facturation, today);
    await createRate(db, id_tariff, type, values, start, end, id_user);
    created = true;
  }
  return created;
}

/** Deja el historial y la fila de la tarifa al día con los rangos */
async function refresh(db: Db, id_tariff: number, id_user: number | null) {
  await rebuildTimeline(db, id_tariff, id_user);
  await linkVersions(db, id_tariff);
  await syncTariffRow(db, id_tariff);
}

/**
 * El histórico muestra primero lo último modificado (orden por createdAt). Una corrección en
 * el mismo registro no crea otro, así que se actualiza la fecha de las versiones de esos días.
 */
async function markAsModified(db: Db, id_tariff: number, days: string[]) {
  const versions = await loadVersions(db, id_tariff);
  const ids = days.flatMap((day) => findInForce(versions, day)?.id ?? []);
  if (!ids.length) return;

  await db.tariffHistory.updateMany({
    where: { id: { in: ids } },
    data: { createdAt: new Date() },
  });
}

/**
 * Registra una edición ya guardada en la fila de la tarifa. `before` son los
 * valores que tenía antes. El precio y los recargos quedan en un rango de
 * vigencia nuevo (cuando cambian o se envían fechas) y la fila vuelve a quedar
 * con los valores de hoy. Devuelve las fechas futuras que quedaron programadas.
 */
export async function applyTariffUpdate(
  db: Db,
  id_tariff: number,
  before: Values,
  ranges: RateRanges,
  id_user: number | null,
  currentEnds: CurrentEnds = {},
): Promise<string[]> {
  const after = await buildVersion(db, id_tariff);
  if (!after) return [];

  const today = colombianDayOf(new Date());
  const changed = (fields: string[]) =>
    fields.filter((field) => !same(before[field], after[field]));
  const shared = changed(SHARED_FIELDS);
  const immediate = changed(IMMEDIATE_FIELDS);

  const rates = await loadRates(db, id_tariff);
  const newRanges = RATE_TYPES.flatMap((type) => {
    const sent = type === 'PAYSHEET' ? ranges.paysheet : ranges.facturation;
    // Con festivo = NO los factores festivos se fuerzan a 1: eso no es un rango nuevo
    const prices = changed(rateFields(type)).filter(
      (field) => after.holiday !== 'NO' || !HOLIDAY_FIELDS.includes(field),
    );
    if (!sent?.start && !sent?.end && !prices.length) return [];

    // Sin fecha fin, el rango nuevo conserva la del rango que aplica hoy mientras no haya vencido
    const start = sent?.start ?? today;
    const inForce = resolveRate(
      rates.filter((rate) => rate.type === type),
      today,
    );
    const keptEnd = inForce ? endOf(inForce) : '';
    const end = sent?.end ?? (keptEnd >= start ? keptEnd : endOfYear(start));
    return [{ type, start, end }];
  });

  // Cambiar solo la fecha fin también deja un registro nuevo en el histórico
  const endPlans = planEndChanges(rates, currentEnds, today).filter(
    (plan) => !newRanges.some((range) => range.type === plan.type),
  );
  for (const plan of endPlans) {
    if (plan.asNewRange) newRanges.push({ type: plan.type, start: today, end: plan.end });
  }
  if (!newRanges.length && !shared.length && !immediate.length && !endPlans.length) return [];

  const tariff = await db.tariff.findUnique({
    where: { id: id_tariff },
    select: { createdAt: true },
  });
  await ensureHistory(db, id_tariff, before, 'INITIAL', id_user, tariff!.createdAt);
  const createdYear = colombianDayOf(tariff!.createdAt).slice(0, 4);
  const initial = { start: `${createdYear}-01-01`, end: `${createdYear}-12-31` };
  await ensureRates(db, id_tariff, before, id_user, { paysheet: initial, facturation: initial });

  const sharedDay = newRanges.map((r) => r.start).sort()[0] ?? today;
  const byDay = new Map<string, Values>();
  const add = (day: string, fields: string[]) => {
    if (!fields.length) return;
    const changes = byDay.get(day) ?? {};
    for (const field of fields) {
      changes[field] = after[field];
      const companion = COMPANIONS[field];
      if (companion) changes[companion] = after[companion];
    }
    byDay.set(day, changes);
  };
  add(today, immediate);
  add(sharedDay, shared);

  for (const day of [...byDay.keys()].sort()) {
    await applyFromDay(db, id_tariff, byDay.get(day)!, day, id_user);
  }
  // El rango de hoy se corta (o se corrige) antes de registrar los nuevos
  for (const plan of endPlans) await applyEndChange(db, plan, today);
  for (const { type, start, end } of newRanges) {
    await createRate(db, id_tariff, type, after, start, end, id_user);
  }
  await refresh(db, id_tariff, id_user);

  const days = [...newRanges.map((r) => r.start), ...byDay.keys()];
  await markAsModified(db, id_tariff, endPlans.length ? [...days, today] : days);
  return [...new Set(days.filter((day) => day > today))].sort();
}

/**
 * Para altas (con sus rangos) y cambios sin fecha de vigencia (renombrar el
 * servicio), que solo propagan los datos de identidad. Un fallo aquí se
 * registra pero nunca impide la operación que lo llamó.
 */
export async function recordTariffVersion(
  prisma: PrismaService,
  id_tariff: number,
  action: TariffHistoryAction,
  id_user?: number | null,
  ranges: RateRanges = {},
) {
  try {
    await prisma.$transaction(async (db) => {
      const version = await buildVersion(db, id_tariff);
      if (!version) return;
      const isNew = await ensureHistory(db, id_tariff, version, action, id_user ?? null, new Date());
      if (await ensureRates(db, id_tariff, version, id_user ?? null, ranges)) {
        await refresh(db, id_tariff, id_user ?? null);
      }
      if (isNew) return;

      const current = versionInForceNow(await loadVersions(db, id_tariff), new Date()) as any;
      if (!current) return;
      const changes = Object.fromEntries(
        IMMEDIATE_FIELDS.filter((f) => !same(current[f], version[f])).map((f) => [f, version[f]]),
      );
      if (!Object.keys(changes).length) return;

      await applyFromDay(db, id_tariff, changes, colombianDayOf(new Date()), id_user ?? null);
      await linkVersions(db, id_tariff);
    });
  } catch (error) {
    console.error(`[TariffHistory] Could not record tariff ${id_tariff}:`, error);
  }
}

/** Rangos de vigencia de una tarifa */
export async function findRates(db: Db, id_tariff: number) {
  return describeRates(await loadRates(db, id_tariff), colombianDayOf(new Date()));
}

/** Elimina un rango que todavía no ha empezado */
export async function removeScheduledRate(
  db: Db,
  id_tariff: number,
  id_rate: number,
  id_user: number | null,
): Promise<'REMOVED' | 'NOT_FOUND' | 'STARTED'> {
  const rate = (await findRates(db, id_tariff)).find((r) => r.id === id_rate);
  if (!rate) return 'NOT_FOUND';
  if (!rate.canDelete) return 'STARTED';

  await db.tariffRate.delete({ where: { id: id_rate } });
  await refresh(db, id_tariff, id_user);
  return 'REMOVED';
}

/** Cierra las versiones cuando la tarifa se elimina (las programadas se anulan). */
export async function closeTariffVersion(prisma: PrismaService, id_tariff: number) {
  try {
    const now = new Date();
    const versions = await loadVersions(prisma, id_tariff);
    for (const version of versions) {
      if (version.valid_from > now) {
        await prisma.tariffHistory.update({
          where: { id: version.id },
          data: { valid_to: version.valid_from, pending: false },
        });
      } else if (!version.valid_to || version.valid_to > now) {
        await prisma.tariffHistory.update({
          where: { id: version.id },
          data: { valid_to: now },
        });
      }
    }
  } catch (error) {
    console.error(`[TariffHistory] Could not close tariff ${id_tariff}:`, error);
  }
}

/**
 * Elimina un cambio programado del historial: los rangos que empiezan ese día
 * (nómina y/o facturación) y la versión. Solo si todavía no ha empezado.
 */
export async function removeScheduledVersion(
  db: Db,
  id_version: number,
  id_user: number | null,
): Promise<'REMOVED' | 'NOT_FOUND' | 'NOT_SCHEDULED' | 'NOTHING_TO_DELETE'> {
  const version = await db.tariffHistory.findUnique({ where: { id: id_version } });
  if (!version) return 'NOT_FOUND';

  const now = new Date();
  const day = colombianDayOf(version.valid_from);
  if (version.valid_from <= now || day <= colombianDayOf(now)) return 'NOT_SCHEDULED';

  const { id_tariff } = version;
  const starting = (await findRates(db, id_tariff)).filter(
    (rate) => rate.canDelete && rate.start_date === day,
  );
  let deleted = 0;
  for (const rate of starting) {
    // Cada tipo conserva al menos un rango
    if ((await db.tariffRate.count({ where: { id_tariff, type: rate.type } })) <= 1) continue;
    await db.tariffRate.delete({ where: { id: rate.id } });
    deleted++;
  }
  if (!deleted) return 'NOTHING_TO_DELETE';

  await db.tariffHistory.delete({ where: { id: id_version } });
  await refresh(db, id_tariff, id_user);
  return 'REMOVED';
}

/** Hoy en Colombia (YYYY-MM-DD) */
export const todayInColombia = (): string => getColombianToday().toISOString().slice(0, 10);
