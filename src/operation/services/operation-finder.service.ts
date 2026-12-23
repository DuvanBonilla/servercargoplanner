import { Injectable } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { Prisma, StatusOperation, YES_NO } from '@prisma/client';
import { OperationTransformerService } from './operation-transformer.service';
import { OperationFilterDto } from '../dto/fliter-operation.dto';
import { PaginateOperationService } from 'src/common/services/pagination/operation/paginate-operation.service';
import {
  createOperationInclude,
  OperationIncludeConfig,
} from '../entities/operation-include.types';
import {
  ITransformTariff,
  TariffTransformerService,
} from 'src/tariff/service/tariff-transformer.service';
import { createTariffInclude } from '../../tariff/entities/tariff-include.types';
import { formatColombianISODate } from 'src/common/utils/dateColombia';
import {
  applyVersionToTariff,
  findVersionForDay,
} from 'src/tariff-history/tariff-version.resolver';

/**
 * Servicio para buscar operaciones
 */
@Injectable()
export class OperationFinderService {
  // Configuraciones de consulta reutilizables

  private readonly defaultInclude: OperationIncludeConfig =
    createOperationInclude();

  constructor(
    private prisma: PrismaService,
    private transformer: OperationTransformerService,
    private paginationService: PaginateOperationService,
    private tariffTransformer: TariffTransformerService,
  ) { }

  /**
   * Obtiene todas las operaciones con información detallada
   * @returns Lista de operaciones con relaciones incluidas
   */
  async findAll(id_site?: number, id_subsite?: number) {
    try {
      const where: any = {};
      if (typeof id_site === 'number') where.id_site = id_site;
      if (typeof id_subsite === 'number') where.id_subsite = id_subsite;

      const response = await this.prisma.operation.findMany({
        where,
        include: this.defaultInclude,
      });


      return response.map((op) => {
        const transformed = this.transformer.transformOperationResponse(op);
        const isSpecial =
          op?.workers?.some((w) => w.tariff?.isSpecial === YES_NO.YES) ?? false; //operation a aprobar por parte del cliente

        return {
          ...transformed,
          isSpecial,
        };
      });
    } catch (error) {
      console.error('Error getting all operations:', error);
      throw new Error((error as Error).message);
    }
  }

  /**
   * Obtiene el resumen de operaciones para el dashboard: conteo por estado
   * (calculado con groupBy, sin traer todos los registros) más las últimas
   * operaciones recientes.
   * @returns Conteo de operaciones por estado y las últimas 5 operaciones
   */
  async getSummary(id_site?: number, id_subsite?: number) {
    try {
      const where: any = {};
      if (typeof id_site === 'number') where.id_site = id_site;
      if (typeof id_subsite === 'number') where.id_subsite = id_subsite;

      const [statusCounts, recentOperations] = await Promise.all([
        this.prisma.operation.groupBy({
          by: ['status'],
          where,
          _count: { _all: true },
        }),
        this.prisma.operation.findMany({
          where,
          include: this.defaultInclude,
          orderBy: { dateStart: 'desc' },
          take: 5,
        }),
      ]);

      const counts: Record<StatusOperation, number> = {
        PENDING: 0,
        INPROGRESS: 0,
        TO_APPROVED: 0,
        APPROVED: 0,
        REJECTED: 0,
        COMPLETED: 0,
        CANCELED: 0,
        DEACTIVATED: 0,
      };
      statusCounts.forEach((row) => {
        counts[row.status] = row._count._all;
      });

      return {
        counts,
        recent: recentOperations.map((op) =>
          this.transformer.transformOperationResponse(op),
        ),
      };
    } catch (error) {
      console.error('Error getting operation summary:', error);
      throw new Error(
        `Error getting operation summary: ${(error as Error).message}`,
      );
    }
  }

  /**
   * Busca una operación por su ID
   * @param id - ID de la operación a buscar
   * @returns Operación encontrada o mensaje de error
   */
  async findOne(id: number, id_site?: number, id_subsite?: number) {
    try {
      const where: any = { id };
      if (typeof id_site === 'number') where.id_site = id_site;
      if (typeof id_subsite === 'number') where.id_subsite = id_subsite;

      const findOneInclude = {
        ...this.defaultInclude,
        confirmation: {  //confirmacion de las operaciones aprobadas por parte del cliente
          select: {
            id: true,
            id_operation: true,
            clientObservation: true,
            confirmedAt: true,
            ipAddress: true,
            device: true,
          },
        },
      };

      const response = await this.prisma.operation.findFirst({
        where,
        include: findOneInclude,
      });

      if (!response) {
        return { message: 'Operation not found', status: 404 };
      }
      //
      const transformed = this.transformer.transformOperationResponse(response);
      // Verificar si algún trabajador tiene una tarifa especial
      const isSpecial =
        response.workers?.some((w) => w.tariff?.isSpecial === YES_NO.YES) ?? false;

      return {
        ...transformed,
        isSpecial,
      };

    } catch (error) {
      console.error(`Error finding operation with ID ${id}:`, error);
      throw new Error((error as Error).message);
    }
  }

  /**
   * Encuentra todas las operaciones con los estados especificados
   * @param statuses - Estados para filtrar las operaciones
   * @returns Lista de operaciones filtradas o mensaje de error
   */
  async findByStatuses(
    statuses: StatusOperation[],
    id_site?: number,
    id_subsite?: number,
  ) {
    try {
      const isCompletedOnly =
        statuses.length === 1 && statuses[0] === StatusOperation.COMPLETED;

      const where: any = {
        status: { in: statuses },
      };
      if (typeof id_site === 'number') where.id_site = id_site;
      if (typeof id_subsite === 'number') where.id_subsite = id_subsite;

      const queryConfig: any = {
        where,
        include: this.defaultInclude,
        orderBy: isCompletedOnly
          ? { dateStart: Prisma.SortOrder.desc }
          : { dateStart: Prisma.SortOrder.asc },
      };

      if (isCompletedOnly) {
        queryConfig['take'] = 30;
      }

      const response = await this.prisma.operation.findMany(queryConfig);

      if (response.length === 0) {
        return {
          message: `No operations found with statuses: ${statuses.join(', ')}`,
          status: 404,
        };
      }

      return response.map((operation) =>
        this.transformer.transformOperationResponse(operation),
      );
    } catch (error) {
      console.error('Error finding operations by status:', error);
      throw new Error(`Error finding operations by status: ${(error as Error).message}`);
    }
  }
  /**
   * Busca operaciones por rango de fechas
   * @param start Fecha de inicio
   * @param end Fecha de fin
   * @returns Resultado de la búsqueda
   */
  async findByDateRange(
    start: Date,
    end: Date,
    id_site?: number,
    id_subsite?: number,
  ) {
    try {
      // No normalizar horas - usar fechas tal como vienen
      const startDate = new Date(start);
      const endDate = new Date(end);

      // console.log('[OperationFinderService] Búsqueda por rango de fechas:');
      // console.log('  - Fecha inicio:', startDate.toISOString());
      // console.log('  - Fecha fin:', endDate.toISOString());

      const where: any = {
        dateStart: {
          gte: startDate,
          lte: endDate
        }
      };

      if (typeof id_site === 'number') where.id_site = id_site;
      if (typeof id_subsite === 'number') where.id_subsite = id_subsite;

      // console.log('[OperationFinderService] Filtros aplicados:', JSON.stringify(where, null, 2));

      const response = await this.prisma.operation.findMany({
        where,
        include: this.defaultInclude,
        orderBy: { dateStart: 'desc' },
      });

      // console.log(`[OperationFinderService] Operaciones encontradas: ${response.length}`);

      // if (response.length > 0) {
      //   response.forEach(op => {
      //     console.log(`  - ID: ${op.id}, Status: ${op.status}, dateStart: ${op.dateStart}, dateEnd: ${op.dateEnd}`);
      //   });
      // }

      if (response.length === 0) {
        return { message: 'No operations found in this range', status: 404 };
      }

      return response.map((op) =>
        this.transformer.transformOperationResponse(op),
      );
    } catch (error) {
      console.error('Error finding operations by date range:', error);
      throw new Error((error as Error).message);
    }
  }
  /**
   * Obtiene operaciones con paginación y filtros opcionales
   * @param page Número de página (por defecto: 1)
   * @param limit Elementos por página (por defecto: 10, máximo: 50)
   * @param filters Filtros opcionales para las operaciones
   * @returns Respuesta paginada con los datos actuales y prefetch de las siguientes 2 páginas
   */
  async findAllPaginated(
    page: number = 1,
    limit: number = 10,
    filters?: OperationFilterDto,
    activatePaginated: boolean = true,
  ) {
    try {
      // Usar el servicio de paginación mejorado
      return await this.paginationService.paginateOperations({
        prisma: this.prisma,
        page,
        limit,
        filters,
        activatePaginated,
        defaultInclude: this.defaultInclude,
        transformer: this.transformer,
      });
    } catch (error) {
      console.error('Error finding operations:', error);
      throw new Error(`Error finding operations: ${(error as Error).message}`);
    }
  }

  /**
   * Encuentra operaciones asociadas a un usuario específico
   * @param id_user ID del usuario para buscar operaciones
   * @returns Lista de operaciones asociadas al usuario o mensaje de error
   */
  async findByUser(id_user: number, id_site?: number, id_subsite?: number) {
    try {
      const where: any = { id_user };
      if (typeof id_site === 'number') where.id_site = id_site;
      if (typeof id_subsite === 'number') where.id_subsite = id_subsite;

      const response = await this.prisma.operation.findMany({
        where,
        include: this.defaultInclude,
      });

      if (response.length === 0) {
        return { message: 'No operations found for this user', status: 404 };
      }

      return response.map((op) =>
        this.transformer.transformOperationResponse(op),
      );
    } catch (error) {
      console.error(`Error finding operations for user ${id_user}:`, error);
      throw new Error((error as Error).message);
    }
  }

  /// Encuentra operaciones asociadas a un trabajador específico con paginación
  async findByWorker(
    idWorker: number,
    idSite?: number,
    page = 1,
    limit?: number,
    statuses: string[] = ['INPROGRESS'],
  ) {
    const worker = await this.prisma.worker.findUnique({
      where: { id: idWorker },
      select: { id: true, id_site: true },
    });

    if (!worker) return { message: 'Worker not found', status: 404 };
    if (idSite !== undefined && worker.id_site !== idSite) {
      return { message: 'Not authorized to access this worker', status: 403 };
    }

    const where: any = {
      status: { in: statuses as any[] },
      workers: { some: { id_worker: idWorker } },
      ...(typeof idSite === 'number' ? { id_site: idSite } : {}),
    };

    // Sin límite: devolver todo
    if (!limit || limit <= 0) {
      const items = await this.prisma.operation.findMany({
        where,
        orderBy: { dateStart: 'desc' },
        select: {
          id: true,
          status: true,
          dateStart: true,
          motorShip: true,
          zone: { select: { id: true, name: true } },
          task: { select: { id: true, name: true } },
          client: { select: { id: true, name: true } },
          jobArea: { select: { id: true, name: true } },
        },
      });

      return {
        items,
        pagination: {
          totalItems: items.length,
          currentPage: 1,
          totalPages: 1,
          itemsPerPage: items.length,
        },
      };
    }

    const skip = (page - 1) * limit;
    const [items, totalItems] = await this.prisma.$transaction([
      this.prisma.operation.findMany({
        where,
        skip,
        take: limit,
        orderBy: { dateStart: 'desc' },
        select: {
          id: true,
          status: true,
          dateStart: true,
          motorShip: true,
          zone: { select: { id: true, name: true } },
          task: { select: { id: true, name: true } },
          client: { select: { id: true, name: true } },
          jobArea: { select: { id: true, name: true } },
        },
      }),
      this.prisma.operation.count({ where }),
    ]);

    return {
      items,
      pagination: {
        totalItems,
        currentPage: page,
        totalPages: Math.ceil(totalItems / limit),
        itemsPerPage: limit,
      },
    };
  }
  /**
   * Actualiza la información de la operación para incluir detalles completos de tarifa
   * @param operationId ID de la operación
   */
  async getOperationWithDetailedTariffs(operationId: number) {
    if (!operationId) {
      throw new Error('operationId is required and must be a valid number');
    }
    try {
      // Obtenemos la operación con sus trabajadores y tarifas
      const operation = await this.prisma.operation.findUnique({
        where: { id: operationId },
        include: {
          ...this.defaultInclude,
          workers: {
            select: {
              ...this.defaultInclude.workers.select,
              tariff: {
                include: createTariffInclude(),
              },
            },
          },
        },
      });

      if (!operation) {
        return { message: 'Operation not found', status: 404 };
      }

      // ✅ AGREGAR LOG PARA VERIFICAR op_duration DE LA OPERACIÓN
      // console.log('=== OPERATION FINDER ===');
      // console.log('operation.op_duration:', operation.op_duration);

      // Transformar la operación con detalles de tarifa
      const transformedOperation =
        this.transformer.transformOperationResponse(operation);

      // ✅ AGREGAR LOG PARA VERIFICAR DESPUÉS DE TRANSFORMACIÓN
      // console.log('transformedOperation.op_duration:', transformedOperation.op_duration);
      // console.log('transformedOperation.workerGroups length:', transformedOperation.workerGroups.length);

      // Actualizar cada trabajador con detalles completos de tarifa
      transformedOperation.workerGroups.forEach((group, index) => {
        // ✅ OBTENER EL TARIFF_ID CORRECTO DEL PRIMER WORKER DEL GRUPO
        // Como el transformer ya creó grupos únicos por groupId+tariffId, 
        // todos los workers en este grupo DEBEN tener la misma tarifa
        const firstWorkerInGroup = group.workers?.[0];
        if (!firstWorkerInGroup) {
          console.warn(`[FinderService] Grupo ${group.groupId} no tiene trabajadores`);
          return;
        }

        // ✅ BUSCAR EL OPERATION_WORKER RECORD POR worker ID para obtener su tariff
        const firstWorkerRecord = operation.workers.find(
          (w) => w.id_worker === firstWorkerInGroup.id && w.id_group === group.groupId
        );

        if (!firstWorkerRecord) {
          console.warn(`[FinderService] No se encontró registro para worker ${firstWorkerInGroup.id} en grupo ${group.groupId}`);
          return;
        }

        const correctTariffId = firstWorkerRecord.tariff?.id;
        // console.log(`[FinderService] Grupo ${index + 1} (${group.groupId}) → Usando tariff ${correctTariffId} del worker ${firstWorkerInGroup.id}`);
        const originalWorkers = operation.workers.filter(
          (w) => w.id_group === group.groupId && w.tariff?.id === correctTariffId,
        );

        group.tariffDetails =
          originalWorkers.length > 0 && originalWorkers[0].tariff
            ? {
              ...this.tariffTransformer.transformTariffResponse(
                originalWorkers[0].tariff as unknown as ITransformTariff,
              ),
              paysheet_tariff: Number(
                (originalWorkers[0].tariff as any).paysheet_tariff ?? 0,
              ),
              facturation_tariff: Number(
                (originalWorkers[0].tariff as any).facturation_tariff ?? 0,
              ),
              // ✅ AGREGAR ID ÚNICO PARA VERIFICAR INDEPENDENCIA
              _uniqueId: `${group.groupId}_${correctTariffId}_${Date.now()}`,
            }
            : {
              paysheet_tariff: 0,
              facturation_tariff: 0,
              _uniqueId: `${group.groupId}_default_${Date.now()}`,
            };

        // ✅ PROPAGAR op_duration DE LA OPERACIÓN AL GRUPO
        group.op_duration = operation.op_duration;

        // ✅ AGREGAR LOG PARA VERIFICAR PROPAGACIÓN
        // console.log(`=== GRUPO ${index + 1} ===`);
        // console.log(`Grupo ${group.groupId} - paysheet_tariff:`, group.tariffDetails.paysheet_tariff);
        // console.log(`Grupo ${group.groupId} - facturation_tariff:`, group.tariffDetails.facturation_tariff);
        // console.log(`Grupo ${group.groupId} - op_duration:`, group.op_duration);
      });

      await this.applyTariffVersionsByDate(
        transformedOperation.workerGroups,
        operation.dateStart,
      );

      // ✅ VERIFICAR QUE op_duration ESTÉ EN LA RESPUESTA FINAL
      // console.log('=== RESPUESTA FINAL ===');
      // console.log('transformedOperation.op_duration:', transformedOperation.op_duration);
      // console.log('Grupos con op_duration:', transformedOperation.workerGroups.map(g => ({
      //   groupId: g.groupId,
      //   op_duration: g.op_duration,
      //   paysheet_tariff: g.tariffDetails?.paysheet_tariff,
      //   facturation_tariff: g.tariffDetails?.facturation_tariff
      // })
      // ));
      //   console.log('=== FIN OPERATION FINDER ===');

      return transformedOperation;
    } catch (error) {
      console.error(`Error finding operation with ID ${operationId}:`, error);
      throw new Error((error as Error).message);
    }
  }

  /**
   * Cada grupo se calcula con la tarifa que regía en su fecha de inicio. Si no es
   * la de hoy, reemplaza sus datos de cálculo y deja la actual en
   * `currentTariffDetails` para el recálculo con tarifa actualizada.
   */
  private async applyTariffVersionsByDate(groups: any[], operationDateStart: Date) {
    for (const group of groups) {
      const tariff = group.tariffDetails;
      if (!tariff?.id) continue;

      const day =
        group.schedule?.dateStart ?? formatColombianISODate(operationDateStart);
      const version = await findVersionForDay(this.prisma, tariff.id, day);
      if (!version) continue;

      const dated = applyVersionToTariff(tariff, version);
      group.currentTariffDetails = tariff;
      group.tariffDetails = dated;
      group.schedule = {
        ...group.schedule,
        id_unit_of_measure: dated.unitOfMeasure?.id ?? null,
        unit_of_measure: dated.unitOfMeasure?.name ?? null,
        id_facturation_unit: dated.facturationUnit?.id ?? null,
        facturation_unit: dated.facturationUnit?.name ?? null,
      };
    }
  }
}
