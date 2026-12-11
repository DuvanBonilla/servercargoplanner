import { ContractType } from '@prisma/client';
import {
  addColombianDays,
  addColombianMonths,
} from 'src/common/utils/dateColombia';

/**
 * Reglas por modalidad de contrato. La duración se expresa en meses o días
 * calendario (días corrientes, no hábiles).
 *
 * Si un contrato a término llega a su vencimiento estipulado se renueva
 * automáticamente (temas contables), por eso la fecha de terminación que se
 * guarda es `terminationDaysBefore` días corrientes ANTES de ese vencimiento.
 * En las modalidades que terminan antes, el vencimiento es el aniversario
 * (inicio + duración, mismo día): 14/12/2026 + 1 año vence 14/12/2027 y la obra
 * labor termina el 12/12/2027, como lo maneja Contratación. Las que no terminan
 * antes (aprendizaje) vencen el día anterior al aniversario (13/12/2027).
 */
interface ContractRule {
  /** Duración por defecto para calcular el vencimiento estipulado */
  default?: { months?: number; days?: number };
  /** Duración mínima al registrar (solo aprendizaje) */
  min?: { months?: number; days?: number };
  /** Duración máxima al registrar */
  max?: { months?: number; days?: number };
  /** Días antes del vencimiento estipulado en que se termina el contrato */
  terminationDaysBefore: number;
}

export const CONTRACT_RULES: Record<ContractType, ContractRule> = {
  // Obra labor: no supera 1 año; el usuario indica el vencimiento de la obra
  OBRA_LABOR: { max: { months: 12 }, terminationDaysBefore: 2 },
  // Definido de 13 semanas
  FIXED_13_WEEKS: { default: { days: 13 * 7 }, max: { days: 13 * 7 }, terminationDaysBefore: 2 },
  // 3 meses prorrogable: GH lo aprueba a 1 año (4 periodos de 3 meses); termina 1 día antes, como el de 3 meses
  FIXED_3_MONTHS_RENEWABLE: { default: { months: 12 }, max: { months: 12 }, terminationDaysBefore: 1 },
  // Definido de 1 año
  FIXED_1_YEAR: { default: { months: 12 }, max: { months: 12 }, terminationDaysBefore: 2 },
  // Indefinido: solo fecha de inicio; la terminación se registra al cerrarlo
  INDEFINITE: { terminationDaysBefore: 0 },
  // Aprendizaje: 6 meses a 1 año desde el inicio; solo GH puede extenderlo después
  APPRENTICESHIP: { default: { months: 6 }, min: { months: 6 }, max: { months: 12 }, terminationDaysBefore: 0 },
};

/** Último día de un periodo que empieza en `start` y dura `duration` */
export const periodEnd = (start: Date, duration: { months?: number; days?: number }): Date =>
  duration.months !== undefined
    ? addColombianDays(addColombianMonths(start, duration.months), -1)
    : addColombianDays(start, (duration.days ?? 1) - 1);

/** Mismo día después de `duration` (aniversario): 14/12/2026 + 12 meses = 14/12/2027 */
const anniversary = (start: Date, duration: { months?: number; days?: number }): Date =>
  duration.months !== undefined ? addColombianMonths(start, duration.months) : addColombianDays(start, duration.days ?? 0);

/** Vencimiento estipulado de una duración: el aniversario si la modalidad termina antes, si no el día anterior */
const stipulatedFor = (type: ContractType, start: Date, duration: { months?: number; days?: number }): Date =>
  CONTRACT_RULES[type].terminationDaysBefore > 0 ? anniversary(start, duration) : periodEnd(start, duration);

/** Fecha de terminación a partir del vencimiento estipulado (días corrientes) */
export const terminationFrom = (type: ContractType, stipulatedEnd: Date): Date =>
  addColombianDays(stipulatedEnd, -CONTRACT_RULES[type].terminationDaysBefore);

/** Modalidades a término que pueden quedar sin terminación por reubicación del trabajador */
export const RELOCATION_TYPES: ContractType[] = ['OBRA_LABOR', 'FIXED_13_WEEKS', 'FIXED_3_MONTHS_RENEWABLE', 'FIXED_1_YEAR'];

/** Modalidades en las que el usuario indica el vencimiento estipulado */
export const STIPULATED_END_TYPES: ContractType[] = ['OBRA_LABOR'];

/**
 * Vencimiento estipulado según la modalidad. `months` permite escoger la
 * duración del aprendizaje (6 a 12); en obra labor lo indica el usuario.
 */
export const stipulatedEndDate = (
  type: ContractType,
  start: Date,
  options: { months?: number; stipulatedEnd?: Date } = {},
): Date | null => {
  if (type === 'OBRA_LABOR') return options.stipulatedEnd ?? null;
  if (type === 'APPRENTICESHIP' && options.months !== undefined) return stipulatedFor(type, start, { months: options.months });
  const rule = CONTRACT_RULES[type];
  return rule.default ? stipulatedFor(type, start, rule.default) : null;
};

/** Fecha de terminación calculada (null = sin cálculo: indefinido u obra labor sin vencimiento) */
export const calculateEndDate = (
  type: ContractType,
  start: Date,
  options: { months?: number; stipulatedEnd?: Date } = {},
): Date | null => {
  const stipulated = stipulatedEndDate(type, start, options);
  return stipulated ? terminationFrom(type, stipulated) : null;
};

/** Fecha de terminación máxima permitida al registrar */
export const maxEndDate = (type: ContractType, start: Date): Date | null => {
  const rule = CONTRACT_RULES[type];
  return rule.max ? terminationFrom(type, stipulatedFor(type, start, rule.max)) : null;
};

export const minEndDate = (type: ContractType, start: Date): Date | null => {
  const rule = CONTRACT_RULES[type];
  return rule.min ? terminationFrom(type, stipulatedFor(type, start, rule.min)) : null;
};

/** Modalidad que se divide en periodos de 3 meses con carta de terminación en cada uno */
export const RENEWABLE_TYPE: ContractType = 'FIXED_3_MONTHS_RENEWABLE';
export const PERIOD_MONTHS = 3;
export const PERIOD_COUNT = 4;
/** Meses antes del fin de cada periodo en que se avisa a GH para entregar la carta */
export const NOTICE_MONTHS_BEFORE = 1;

/** Mismo día N meses antes; si ese mes es más corto, su último día (31 de marzo -> 28 de febrero) */
const monthsBefore = (date: Date, months: number) => {
  const target = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  return new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), Math.min(date.getUTCDate(), lastDay)));
};

export interface PeriodPlan {
  number: number;
  startDate: Date;
  endDate: Date;
  noticeDate: Date;
  /** El contrato terminó antes de que empezara este periodo */
  cancelled: boolean;
}

/**
 * Periodos de un contrato prorrogable: inicial + 3 prórrogas de 3 meses. Cada periodo termina el día
 * anterior al inicio del siguiente; el último termina en la fecha de terminación del contrato. Si el
 * contrato se terminó antes (endDate más temprana), el periodo en curso termina ese día y los
 * siguientes quedan cancelados. El aviso es 1 mes antes del fin de cada periodo.
 */
export const contractPeriods = (start: Date, end: Date | null): PeriodPlan[] =>
  Array.from({ length: PERIOD_COUNT }, (_, i) => {
    const periodStart = addColombianMonths(start, PERIOD_MONTHS * i);
    let periodEnd = addColombianDays(addColombianMonths(start, PERIOD_MONTHS * (i + 1)), -1);
    if (i === PERIOD_COUNT - 1 && end) periodEnd = end;
    const cancelled = !!end && periodStart > end;
    if (!cancelled && end && periodEnd > end) periodEnd = end;
    return {
      number: i + 1,
      startDate: periodStart,
      endDate: periodEnd,
      noticeDate: monthsBefore(periodEnd, NOTICE_MONTHS_BEFORE),
      cancelled,
    };
  });
