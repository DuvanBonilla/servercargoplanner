import { getColombianToday, toColombianDateOnly } from './dateColombia';

/**
 * La fecha de inicio del contrato es el día en que el trabajador queda disponible.
 * Si se registra antes, queda UNAVALIABLE (no se puede asignar) hasta ese día.
 */

/** true si la fecha (inicio del contrato, 'YYYY-MM-DD' o @db.Date) es posterior a hoy en Colombia */
export const startsWorkLater = (
  startDate?: Date | string | null,
): boolean =>
  !!startDate &&
  toColombianDateOnly(startDate).getTime() > getColombianToday().getTime();

type ContractDates = { startDate: Date | null; endDate: Date | null };

/** Contrato que cubre hoy (inició y no ha terminado) */
const coversToday = (c: ContractDates, today: number): boolean =>
  !!c.startDate &&
  c.startDate.getTime() <= today &&
  (!c.endDate || c.endDate.getTime() >= today);

/**
 * Fecha de inicio del trabajador = inicio del contrato vigente hoy; si no tiene
 * vigente, el del próximo contrato (aún no inicia) o, si no, el más reciente.
 * `pending` = aún no inicia: ningún contrato cubre hoy y tiene uno que empieza después.
 */
export const contractStart = (
  contracts: ContractDates[],
): { startDate: Date | null; pending: boolean } => {
  const today = getColombianToday().getTime();
  const current = contracts.find((c) => coversToday(c, today));
  if (current) return { startDate: current.startDate, pending: false };

  const withStart = contracts.filter((c) => c.startDate) as { startDate: Date }[];
  const next = withStart
    .filter((c) => c.startDate.getTime() > today)
    .sort((a, b) => a.startDate.getTime() - b.startDate.getTime())[0];
  if (next) return { startDate: next.startDate, pending: true };

  const latest = withStart.sort((a, b) => b.startDate.getTime() - a.startDate.getTime())[0];
  return { startDate: latest?.startDate ?? null, pending: false };
};
