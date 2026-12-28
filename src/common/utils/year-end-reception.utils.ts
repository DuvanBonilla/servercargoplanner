import { isHoliday } from './dateType';

/**
 * Excepción de fin de año para RECEPTION: el 24 y el 31 de diciembre se labora,
 * pero el 25 de diciembre y el 1 de enero no, así que las operaciones del 24/31
 * se registran el siguiente día hábil de oficina (lunes a viernes no festivo).
 * Ej: 24/12/2026 -> lunes 28/12/2026; 31/12/2026 -> lunes 04/01/2027.
 *
 * Las fechas son de calendario, como las que devuelve toLocalDate (getters locales).
 * La web replica esta regla en operationRestrictions.ts.
 *
 * @returns Último día para registrar la operación, o null si la fecha no es 24/31 de diciembre
 */
export function getYearEndReceptionDeadline(operationDate: Date): Date | null {
  const day = operationDate.getDate();
  if (operationDate.getMonth() !== 11 || (day !== 24 && day !== 31)) return null;

  const deadline = new Date(operationDate);
  // El día siguiente (25/12 o 01/01) nunca se labora
  deadline.setDate(deadline.getDate() + 2);
  while (
    deadline.getDay() === 0 ||
    deadline.getDay() === 6 ||
    isHoliday(deadline)
  ) {
    deadline.setDate(deadline.getDate() + 1);
  }
  return deadline;
}

/** true si [today] está entre la fecha de la operación y su plazo de fin de año (inclusive). */
export function isYearEndReceptionAllowed(
  operationDate: Date,
  today: Date,
): boolean {
  const deadline = getYearEndReceptionDeadline(operationDate);
  return deadline !== null && today >= operationDate && today <= deadline;
}
