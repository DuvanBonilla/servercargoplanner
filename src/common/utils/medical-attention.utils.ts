import { Prisma, PrismaClient } from '@prisma/client';

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * Estado de un trabajador sin incapacidad ni permiso vigente: si tiene una
 * gestión de atención médica abierta sigue en MEDICAL_ATTENTION (no se puede
 * asignar hasta que GH la cierre o se registre la incapacidad); si no, AVALIABLE.
 */
export async function idleWorkerStatus(db: Db, workerId: number): Promise<'MEDICAL_ATTENTION' | 'AVALIABLE'> {
  const open = await db.medicalAttention.count({ where: { id_worker: workerId, status: 'OPEN' } });
  return open > 0 ? 'MEDICAL_ATTENTION' : 'AVALIABLE';
}

/** Trabajadores (de la lista) con gestión de atención médica abierta */
export async function workersWithOpenMedicalAttention(db: Db, workerIds: number[]): Promise<Set<number>> {
  if (!workerIds.length) return new Set();
  const rows = await db.medicalAttention.findMany({
    where: { id_worker: { in: workerIds }, status: 'OPEN' },
    select: { id_worker: true },
  });
  return new Set(rows.map((r) => r.id_worker));
}
