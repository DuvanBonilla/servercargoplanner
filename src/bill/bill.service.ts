import { BadRequestException, ConflictException, forwardRef, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { CreateBillDto, GroupBillDto } from './dto/create-bill.dto';
import { UpdateBillDto, TariffSource } from './dto/update-bill.dto';
import { PrismaService } from 'src/prisma/prisma.service';
import { OperationFinderService } from 'src/operation/services/operation-finder.service';
import { WorkerGroupAnalysisService } from './services/worker-group-analysis.service';
import { PayrollCalculationService } from './services/payroll-calculation.service';
import { HoursCalculationService } from './services/hours-calculation.service';
import { ConfigurationService } from 'src/configuration/configuration.service';
import { getWeekNumber, hasSundayInRange, getDayName, toLocalDate, getNonSundayHoursInRange } from 'src/common/utils/dateType';
import { BaseCalculationService } from './services/base-calculation.service';
import { Decimal } from '@prisma/client/runtime/library';
import { group } from 'console';
import { BillStatus, Status, StatusOperation } from '@prisma/client';
import { getColombianDateTime, getColombianTimeString, } from 'src/common/utils/dateColombia';
import { FilterBillDto } from './dto/filter-bill.dto';
import * as ExcelJS from 'exceljs';
import { Response } from 'express';
import { Operation } from 'src/operation/entities/operation.entity';
import { ModuleRef } from '@nestjs/core';
import { OperationService } from 'src/operation/operation.service';
import { BillTariffSnapshotService } from './services/bill-tariff-snapshot.service';
import { BillDetailSnapshotService } from './services/bill-detail-snapshot.service';
import { TransportAllowanceCalculationService } from './services/transport-allowance-calculation.service';

@Injectable()
export class BillService {
  constructor(
    private prisma: PrismaService,
    private operationFinderService: OperationFinderService,
    private workerGroupAnalysisService: WorkerGroupAnalysisService,
    private payrollCalculationService: PayrollCalculationService,
    private hoursCalculationService: HoursCalculationService,
    private baseCalculationService: BaseCalculationService,
    private configurationService: ConfigurationService,
    @Inject(forwardRef(() => OperationService))
    private readonly operationService: OperationService,
    private billTariffSnapshotService: BillTariffSnapshotService,
    private billDetailSnapshotService: BillDetailSnapshotService,
    private transportAllowanceService: TransportAllowanceCalculationService,
  ) { }

  /**
   * Busca el tariffDetails crudo (forma de TariffTransformerService.transformTariffResponse)
   * de un grupo dentro de validateOperationID.workerGroups, para congelarlo en
   * BillTariffSnapshot al crear la Bill de ese grupo.
   */
  private getRawTariffDetails(validateOperationID: any, groupId: string | number) {
    const group = validateOperationID?.workerGroups?.find(
      (g: any) => String(g.groupId) === String(groupId),
    );
    return group?.tariffDetails ?? null;
  }

  /**
   * Auxilio de transporte de cada trabajador de una Bill: parte del valor diario que
   * asume este servicio (valor del día / servicios con auxilio del trabajador ese día).
   */
  async getTransportAllowance(id: number) {
    const bill = await this.prisma.bill.findUnique({
      where: { id },
      select: {
        id: true,
        billDetails: {
          select: {
            id: true,
            operationWorker: { select: { id: true, id_worker: true } },
          },
        },
      },
    });
    if (!bill) return null;

    const shares = await this.transportAllowanceService.getSharesByOperationWorker(
      bill.billDetails.map((d) => d.operationWorker?.id).filter((v): v is number => !!v),
    );

    const workers = bill.billDetails.map((d) => {
      const share = d.operationWorker ? shares.get(d.operationWorker.id) : undefined;
      return {
        id_bill_detail: d.id,
        id_operation_worker: d.operationWorker?.id ?? null,
        id_worker: d.operationWorker?.id_worker ?? null,
        applies: !!share,
        date: share?.date ?? null,
        daily_value: share?.dailyValue ?? 0,
        services_in_day: share?.servicesInDay ?? 0,
        amount: share?.amount ?? 0,
      };
    });

    return {
      id_bill: bill.id,
      total: Number(workers.reduce((sum, w) => sum + w.amount, 0).toFixed(2)),
      workers,
    };
  }
  async create(createBillDto: CreateBillDto, userId: number) {
    console.log('=== [BillService] Iniciando creación de factura ===');


    // ✅ VALIDAR QUE EXISTA id_operation
    if (!createBillDto.id_operation) {
      console.error('[BillService] ❌ Error: id_operation no proporcionado');
      throw new ConflictException('El ID de la operación es obligatorio para crear una factura');
    }

    // ✅ VALIDAR QUE EXISTAN GRUPOS
    if (!createBillDto.groups || createBillDto.groups.length === 0) {
      console.error('[BillService] ❌ Error: No se proporcionaron grupos');
      throw new ConflictException('La operación debe tener al menos un grupo de trabajadores para facturar');
    }

    // console.log(`[BillService] ✅ Validación básica correcta: ${createBillDto.groups.length} grupos a procesar`);

    const validateOperationID = await this.validateOperation(
      createBillDto.id_operation,
    );
    if (validateOperationID['status'] === 404) {
      return validateOperationID;
    }

    // console.log('[BillService] ✅ Operación validada correctamente');

    // ✅ EVITAR FACTURAS DUPLICADAS/OBSOLETAS: si alguno de estos grupos ya tenía una Bill
    // generada anteriormente (p. ej. la operación fue RECHAZADA, se le cambió el servicio a
    // uno de otra unidad_de_medida -JORNAL -> HORAS- y se reenvió), esa Bill vieja ya no
    // corresponde a los campos/horas del nuevo servicio. Se elimina (junto con sus
    // BillDetail) antes de crear la nueva, para que solo quede una factura vigente por grupo.
    await this.deleteExistingBillsForGroups(
      createBillDto.id_operation,
      createBillDto.groups,
    );

    // ================================
    // Una operación solo se considera "especial" (requiere aprobación del cliente)
    // si TODOS sus grupos usan un servicio especial. Si es una mezcla (algunos grupos especiales y otros no), tratarla como especial rompía el flujo de
    // facturación normal de los grupos no especiales. La app móvil ya exige esto.
    // ================================
    const isSpecialOperation = await this.isOperationFullySpecial(
      createBillDto.id_operation,
    );

    const billStatus =
      isSpecialOperation
        ? BillStatus.TO_APPROVED
        : BillStatus.ACTIVE;

    // Procesar todos los tipos de grupos
    await this.processJornalGroups(
      createBillDto,
      userId,
      validateOperationID,
      billStatus,
    );

    await this.processSimpleHoursGroups(
      createBillDto,
      userId,
      validateOperationID,
      billStatus,
    );
    await this.processAlternativeServiceGroups(
      createBillDto,
      userId,
      validateOperationID,
      billStatus,
    );
    await this.processQuantityGroups(
      createBillDto,
      userId,
      validateOperationID,
      billStatus,
      0,
    );

    // console.log('[BillService] ✅ Factura creada exitosamente');

    // ✅ COMPLETAR OPERACIÓN AUTOMÁTICAMENTE DESPUÉS DE GENERAR FACTURAS
    await this.completeOperationAfterBillCreation(createBillDto.id_operation);

    return {
      message: 'Cálculos y guardado de facturación realizados con éxito',
    };
  }

  /**
   * Elimina las Bill (y sus BillDetail) previamente generadas para los grupos indicados
   * de una operación. Se usa antes de (re)crear facturas para esos grupos, típicamente
   * cuando una operación RECHAZADA se corrige y reenvía: si el servicio de un grupo cambió
   * de unidad de medida (p. ej. JORNAL -> HORAS), la factura anterior ya no es válida para
   * los nuevos campos/horas y debe desaparecer en vez de quedar duplicada junto a la nueva.
   */
  private async deleteExistingBillsForGroups(
    id_operation: number,
    groups: { id?: string }[],
  ) {
    const groupIds = groups
      .map((g) => g.id)
      .filter((id): id is string => !!id);

    if (groupIds.length === 0) return;

    const staleBills = await this.prisma.bill.findMany({
      where: {
        id_operation,
        id_group: { in: groupIds },
      },
      select: { id: true },
    });

    if (staleBills.length === 0) return;

    const staleBillIds = staleBills.map((b) => b.id);
    console.log(
      `[BillService] 🧹 Eliminando ${staleBillIds.length} factura(s) previa(s) de la operación ${id_operation} (grupos: ${groupIds.join(', ')}) antes de regenerarlas`,
    );

    await this.prisma.$transaction([
      this.prisma.billDetail.deleteMany({ where: { id_bill: { in: staleBillIds } } }),
      this.prisma.bill.deleteMany({ where: { id: { in: staleBillIds } } }),
    ]);
  }

  /**
   * Una operación solo se considera "especial" (requiere aprobación del cliente vía QR/token, factura en TO_APPROVED) 
   */
  private async isOperationFullySpecial(operationId: number): Promise<boolean> {
    const totalWorkers = await this.prisma.operation_Worker.count({
      where: { id_operation: operationId, id_worker: { not: -1 } },
    });

    if (totalWorkers === 0) return false;

    const specialWorkers = await this.prisma.operation_Worker.count({
      where: {
        id_operation: operationId,
        id_worker: { not: -1 },
        tariff: { isSpecial: 'YES' },
      },
    });

    return specialWorkers === totalWorkers;
  }

  // Validar operación
  private async validateOperation(operationId: number) {
    const validateOperationID =
      await this.operationFinderService.getOperationWithDetailedTariffs(
        operationId,
      );

    if (!validateOperationID || validateOperationID.status === 404) {
      throw new NotFoundException('Operation not found');
    }


    if (validateOperationID.workerGroups) {
      validateOperationID.workerGroups.forEach((group, index) => {
        // console.log(`Grupo ${index + 1} - op_duration:`, group.op_duration);
      });
    }
    // console.log('=== FIN VALIDATE OPERATION ===');

    return validateOperationID;
  }

  // Procesar grupos JORNAL
  private async processJornalGroups(
    createBillDto: CreateBillDto,
    userId: number,
    validateOperationID: any,
    billStatus: BillStatus,
  ) {
    const jornalGroups =
      await this.workerGroupAnalysisService.findGroupsByCriteria(
        validateOperationID.workerGroups,
        { unit_of_measure: 'JORNAL', alternative_paid_service: 'NO' },
      );

    const jornalGroupsFiltered = jornalGroups.filter((jg) =>
      createBillDto.groups.some((g) => String(g.id) === String(jg.groupId)),
    );

    if (jornalGroupsFiltered.length === 0) return;

    const operationDate = jornalGroups[0].dateRange.start;
    const calculationResults =
      this.payrollCalculationService.processJornalGroups(
        jornalGroupsFiltered,
        createBillDto.groups,
        operationDate,
      );

    for (const result of calculationResults.groupResults) {
      const groupDto = this.getGroupDto(createBillDto.groups, result.groupId);


      // ✅ AGREGAR INFORMACIÓN DE LA OPERACIÓN AL RESULTADO
      result.operation = {
        dateStart: validateOperationID.dateStart,
        timeStrat: validateOperationID.timeStrat, // Usar el nombre real con typo
        dateEnd: validateOperationID.dateEnd,
        timeEnd: validateOperationID.timeEnd,
      };

      const billData = this.prepareBillData(
        result,
        createBillDto.id_operation,
        userId,
        groupDto,
      );
      const billSaved = await this.prisma.bill.create({
        data: { ...billData, status: billStatus },
      });

      // console.log(`Bill creada con ID: ${billSaved.id} para grupo: ${result.groupId}`);

      await this.billTariffSnapshotService.create(
        billSaved.id,
        this.getRawTariffDetails(validateOperationID, result.groupId),
        { billHours: billSaved },
      );

      await this.processBillDetails(
        result.workers,
        billSaved.id,
        createBillDto.id_operation,
        groupDto,
        result,
      );

      // ✅ Calcular automáticamente group_hours basándose en Operation_Worker
      await this.recalculateGroupHoursFromWorkerDates(
        createBillDto.id_operation,
        result.groupId,
      );
    }
  }

  // Procesar grupos HORAS (sin servicio alternativo)
  private async processSimpleHoursGroups(
    createBillDto: CreateBillDto,
    userId: number,
    validateOperationID: any,
    billStatus: BillStatus
  ) {
    const simpleHoursGroups =
      await this.workerGroupAnalysisService.findGroupsByCriteria(
        validateOperationID.workerGroups,
        {
          unit_of_measure: 'HORAS',
          alternative_paid_service: 'NO',
        },
      );

    const simpleHoursGroupsFiltered = simpleHoursGroups.filter((shg) =>
      createBillDto.groups.some((g) => String(g.id) === String(shg.groupId)),
    );

    if (simpleHoursGroupsFiltered.length === 0) return;

    for (const matchingGroupSummary of simpleHoursGroupsFiltered) {
      const group = createBillDto.groups.find(
        (g) =>
          String(g.id).trim() === String(matchingGroupSummary.groupId).trim(),
      );
      if (!group) continue;

      const result = await this.hoursCalculationService.processHoursGroups(
        matchingGroupSummary,
        group,
      );
      // console.log('método processSimpleHoursGroups - Facturación:', result);

      const billData = this.prepareHoursBillData(
        result,
        createBillDto.id_operation,
        userId,
        group,
        matchingGroupSummary, // ✅ Agregar este parámetro

      );

      //     console.log("============== COMPARACIÓN ==============");
      // console.log({
      //     resultTotalPayroll: result.totalFinalPayroll,
      //     billDataTotalPayroll: billData.total_paysheet,
      // });
      result.totalFinalPayroll = Number(billData.total_paysheet);
      result.totalFinalFacturation = Number(billData.total_bill);

      const billSaved = await this.prisma.bill.create({
        data: {
          ...billData,
          status: billStatus, // ✅ Asignar el estado de la factura

        },
      });

      await this.billTariffSnapshotService.create(
        billSaved.id,
        this.getRawTariffDetails(validateOperationID, matchingGroupSummary.groupId),
        { billHours: billSaved },
      );

      await this.processHoursBillDetails(
        matchingGroupSummary.workers,
        billSaved.id,
        createBillDto.id_operation,
        group,
        result,
      );

      // ✅ Calcular automáticamente group_hours basándose en Operation_Worker
      await this.recalculateGroupHoursFromWorkerDates(
        createBillDto.id_operation,
        matchingGroupSummary.groupId,
      );
    }
  }

  // Procesar grupos con servicio alternativo
  private async processAlternativeServiceGroups(
    createBillDto: CreateBillDto,
    userId: number,
    validateOperationID: any,
    billStatus: BillStatus
  ) {
    const twoUnitsGroups =
      await this.workerGroupAnalysisService.findGroupsByCriteria(
        validateOperationID.workerGroups,
        { alternative_paid_service: 'YES' },
      );

    const twoUnitsGroupsFiltered = twoUnitsGroups.filter((tug) =>
      createBillDto.groups.some((g) => String(g.id) === String(tug.groupId)),
    );

    if (twoUnitsGroupsFiltered.length === 0) return;

    for (const matchingGroupSummary of twoUnitsGroupsFiltered) {
      const group = createBillDto.groups.find(
        (g) =>
          String(g.id).trim() === String(matchingGroupSummary.groupId).trim(),
      );
      if (!group) continue;

      const { totalFacturation, totalPaysheet } =
        await this.calculateAlternativeServiceTotals(
          matchingGroupSummary,
          group,
        );

      // // Calcular duración real del grupo
      // const groupDuration = await this.calcularDuracionGrupo(
      //   createBillDto.id_operation,
      //   group.id
      // );

      const billData = this.prepareAlternativeServiceBillData(
        matchingGroupSummary,
        group,
        totalFacturation,
        totalPaysheet,
        createBillDto.id_operation,
        userId,
      );

      const billSaved = await this.prisma.bill.create({
        data: {
          ...billData,
          group_hours: group.group_hours ? Number(group.group_hours) : null,
          status: billStatus, // ✅ Asignar el estado de la factura
        },
      });

      await this.billTariffSnapshotService.create(
        billSaved.id,
        this.getRawTariffDetails(validateOperationID, matchingGroupSummary.groupId),
        { billHours: billSaved },
      );

      await this.processAlternativeServiceBillDetails(
        matchingGroupSummary.workers,
        billSaved.id,
        createBillDto.id_operation,
        group,
        totalFacturation,
        totalPaysheet,
        matchingGroupSummary,
      );

      // ✅ Calcular automáticamente group_hours basándose en Operation_Worker
      await this.recalculateGroupHoursFromWorkerDates(
        createBillDto.id_operation,
        matchingGroupSummary.groupId,
      );
    }
  }
  private async calcularDuracionGrupo(
    id_operation: number,
    id_group: string | number,
  ): Promise<number> {
    const workersGrupo = await this.prisma.operation_Worker.findMany({
      where: {
        id_operation,
        id_group: String(id_group),
      },
    });

    let totalHoras = 0;
    let count = 0;
    for (const w of workersGrupo) {
      if (w.dateStart && w.timeStart && w.dateEnd && w.timeEnd) {
        const start = new Date(w.dateStart);
        const [sh, sm] = w.timeStart.split(':').map(Number);
        start.setUTCHours(sh, sm, 0, 0);
        const end = new Date(w.dateEnd);
        const [eh, em] = w.timeEnd.split(':').map(Number);
        end.setUTCHours(eh, em, 0, 0);
        const diff = (end.getTime() - start.getTime()) / 3_600_000;
        if (diff > 0) {
          totalHoras += diff;
          count++;
        }
      }
    }
    return count > 0 ? Math.round((totalHoras / count) * 100) / 100 : 0;
  }

  private async processQuantityGroups(
    createBillDto: CreateBillDto,
    userId: number,
    validateOperationID: any,
    billStatus: BillStatus,
    amountDb: number,

  ) {
    // Si validateOperationID es un array de grupos, úsalo directamente
    const groupsSource = Array.isArray(validateOperationID.workerGroups)
      ? validateOperationID.workerGroups
      : validateOperationID;

    const quantityGroups = groupsSource.filter(
      (group) =>
        group.schedule?.unit_of_measure !== 'HORAS' &&
        group.schedule?.unit_of_measure !== 'JORNAL' &&
        group.schedule?.alternative_paid_service !== 'YES' &&
        // Acepta null o undefined en cualquiera de los dos campos
        (group.schedule?.id_facturation_unit === null ||
          group.schedule?.id_facturation_unit === undefined) &&
        (!group.tariffDetails?.facturationUnit ||
          group.tariffDetails?.facturationUnit === null),
    );

    const quantityGroupsFiltered = quantityGroups.filter((qg) =>
      createBillDto.groups.some((g) => String(g.id) === String(qg.groupId)),
    );

    if (quantityGroupsFiltered.length === 0) return;

    for (const group of createBillDto.groups) {
      const matchingGroupSummary = quantityGroupsFiltered.find(
        (summary) => summary.groupId === group.id
      );
      if (!matchingGroupSummary) continue;

      const { totalPaysheet, totalFacturation } = this.calculateQuantityTotals(
        matchingGroupSummary,
        group,
        amountDb,
      );

      // // Calcular duración real del grupo
      // const groupDuration = await this.calcularDuracionGrupo(
      //   createBillDto.id_operation,
      //   group.id
      // );

      const billData = this.prepareQuantityBillData(
        matchingGroupSummary,
        group,
        totalPaysheet,
        totalFacturation,
        createBillDto.id_operation,
        userId,
      );

      const billSaved = await this.prisma.bill.create({
        data: {
          ...billData,
          status: billStatus, // ✅ Asignar el estado de la factura
        },
      });

      await this.billTariffSnapshotService.create(
        billSaved.id,
        this.getRawTariffDetails(validateOperationID, matchingGroupSummary.groupId),
        { billHours: billSaved },
      );

      await this.processQuantityBillDetails(
        matchingGroupSummary.workers,
        billSaved.id,
        createBillDto.id_operation,
        group,
        totalPaysheet,
        totalFacturation,
        matchingGroupSummary,
      );

      // ✅ Calcular automáticamente group_hours basándose en Operation_Worker
      await this.recalculateGroupHoursFromWorkerDates(
        createBillDto.id_operation,
        matchingGroupSummary.groupId,
      );
    }
  }

  /**
   * Unidades de nómina y facturación de la tarifa para el Excel.
   * No alternativo: ambas son la unidad de medida. Alternativo: facturación
   * es id_facturation_unit (si falta, la de nómina).
   */
  private resolveExportUnits(tariff: any): {
    paysheetUnit: string;
    billingUnit: string;
  } {
    const paysheetUnit = tariff?.unitOfMeasure?.name ?? '';
    const billingUnit =
      tariff?.alternative_paid_service === 'YES'
        ? tariff?.facturationUnit?.name ?? paysheetUnit
        : paysheetUnit;
    return { paysheetUnit, billingUnit };
  }

  /**
   * Cantidad de un lado (nómina o facturación) según SU unidad:
   * HORAS → total de horas de ese lado, JORNAL → total pago, otra → cantidad.
   */
  private resolveExportQuantity(
    unitName: string,
    totalHours: number,
    totalPago: number,
    quantity: number,
  ): number {
    const unit = (unitName || '').toUpperCase();
    if (unit.includes('HORA')) return totalHours;
    if (unit.includes('JORNAL')) return totalPago;
    return quantity;
  }

  /** Cantidad de facturación: amount_bill en Pago Alternativo, si no amount */
  private resolveExportBillingAmount(
    alternativePaidService: string | null | undefined,
    bill: { amount?: unknown; amount_bill?: unknown },
  ): number {
    if (
      alternativePaidService === 'YES' &&
      bill.amount_bill !== null &&
      bill.amount_bill !== undefined
    ) {
      const value = Number(bill.amount_bill);
      if (!Number.isNaN(value)) return value;
    }
    return Number(bill.amount) || 0;
  }

  /**
   * Cantidad de FACTURACIÓN de un grupo con servicio alternativo.
   * `amount` es la cantidad de nómina; `amount_bill` la de facturación.
   * Facturas anteriores (amount_bill NULL) siguen usando `amount` para ambas.
   */
  private resolveBillingAmount(
    group: { amount?: number; amount_bill?: number },
    amountDb?: number | null,
    amountBillDb?: unknown,
  ): number {
    return (
      Number(group.amount_bill) ||
      Number(amountBillDb) ||
      Number(group.amount) ||
      Number(amountDb) ||
      0
    );
  }

  /**
   * Cantidad base del pay_rate de un trabajador en servicio alternativo cuando
   * la unidad de facturación es por cantidad: si la nómina también es por
   * cantidad se reparte la cantidad de nómina; si no, la de facturación.
   */
  private resolveAlternativePayRateAmount(
    paysheetUnit: string | undefined,
    group: { amount?: number; amount_bill?: number },
    amountDb?: number | null,
    amountBillDb?: unknown,
  ): number {
    const paysheetIsQuantity = paysheetUnit !== 'HORAS' && paysheetUnit !== 'JORNAL';
    return paysheetIsQuantity
      ? Number(group.amount) || Number(amountDb) || 0
      : this.resolveBillingAmount(group, amountDb, amountBillDb);
  }

  // Calcular totales para servicio alternativo
  private async calculateAlternativeServiceTotals(
    matchingGroupSummary: any,
    group: GroupBillDto,
    amountDb?: number,
    amountBillDb?: unknown,
  ) {
    const facturationUnit =
      matchingGroupSummary.facturation_unit ||
      matchingGroupSummary.schedule.facturation_unit ||
      matchingGroupSummary.schedule.unit_of_measure;
    const facturationTariff =
      matchingGroupSummary.facturation_tariff ??
      matchingGroupSummary.tariffDetails?.facturation_tariff ??
      0;
    const paysheetUnit =
      matchingGroupSummary.unit_of_measure ??
      matchingGroupSummary.schedule.unit_of_measure;
    const paysheetTariff =
      matchingGroupSummary.paysheet_tariff ??
      matchingGroupSummary.tariffDetails?.paysheet_tariff ??
      0;

    let totalFacturation = 0;
    let totalPaysheet = 0;

    // Calcular facturación
    if (facturationUnit === 'HORAS' || facturationUnit === 'JORNAL') {
      if (matchingGroupSummary.group_tariff === 'YES') {
        const groupHoursNum = group.group_hours ? Number(group.group_hours) : 0;
        const factResult =
          groupHoursNum * (matchingGroupSummary.facturation_tariff ?? 0);
        totalFacturation = factResult;
      } else if (facturationUnit === 'HORAS') {
        const factResult =

          await this.hoursCalculationService.processHoursGroups(
            matchingGroupSummary,
            group,
          );
        // console.log('método calculateAlternativeServiceTotals - Facturación:', factResult);
        totalFacturation = factResult.totalFinalFacturation;
      } else {
        const factResult = this.payrollCalculationService.processJornalGroups(
          [matchingGroupSummary],
          [group],
          matchingGroupSummary.dateRange.start,
        );
        totalFacturation = factResult.groupResults[0].billing.totalAmount;
      }
    } else {
      const amount = this.resolveBillingAmount(group, amountDb, amountBillDb);
      totalFacturation = amount * facturationTariff;
    }

    // Calcular nómina
    if (paysheetUnit === 'HORAS') {
      // 
      const paysheetResult =
        await this.hoursCalculationService.processHoursGroups(

          matchingGroupSummary,
          group,
        );

      // console.log('método calculateAlternativeServiceTotals - Nómina:', paysheetResult);

      totalPaysheet = paysheetResult.totalFinalPayroll;
    } else if (paysheetUnit === 'JORNAL') {
      const paysheetResult = this.payrollCalculationService.processJornalGroups(
        [matchingGroupSummary],
        [group],
        matchingGroupSummary.dateRange.start,
      );
      totalPaysheet = paysheetResult.groupResults[0].payroll.totalAmount;
    } else {
      const amount = group.amount || amountDb || 0;
      totalPaysheet = amount * paysheetTariff * this.payUnitsToSettle(matchingGroupSummary, group);
    }

    return { totalFacturation, totalPaysheet };
  }

  // Calcular totales para grupos por cantidad
  private calculateQuantityTotals(
    matchingGroupSummary: any,
    group: GroupBillDto,
    amountDb: number,
  ) {
    const paysheetTariff =
      matchingGroupSummary.tariffDetails?.paysheet_tariff ?? 0;
    const facturationTariff =
      matchingGroupSummary.tariffDetails?.facturation_tariff ?? 0;
    const amount = group.amount ?? amountDb ?? 0;

    // ✅ LOG PARA DEPURACIÓN
    // console.log('=== CALCULATE QUANTITY TOTALS ===');
    // console.log('Grupo:', matchingGroupSummary.groupId);
    // console.log('paysheetTariff:', paysheetTariff);
    // console.log('facturationTariff:', facturationTariff);
    // console.log('amount:', amount);
    // console.log('totalPaysheet:', amount * paysheetTariff);
    // console.log('totalFacturation:', amount * facturationTariff);
    // console.log('=================================');

    return {
      totalPaysheet:
        amount * paysheetTariff * this.payUnitsToSettle(matchingGroupSummary, group),
      totalFacturation: amount * facturationTariff,
    };
  }

  /**
   * Con "Liquidar pago" = SÍ, la nómina por cantidad se multiplica por las unidades de pago de
   * los trabajadores (la suma de sus "Pago"). El total de facturación NO cambia: es cantidad ×
   * tarifa y se reparte entre los trabajadores según su "Pago" (calculateTotalWorker), como en
   * HORAS. Sin "Liquidar pago", o sin pagos indicados, no cambia nada (1).
   */
  private payUnitsToSettle(matchingGroupSummary: any, group: { pays?: any[] }): number {
    if (matchingGroupSummary?.tariffDetails?.settle_payment !== 'YES') return 1;
    if (!Array.isArray(group?.pays) || group.pays.length === 0) return 1;
    return group.pays.reduce((sum, pay) => sum + (Number(pay.pay) || 1), 0);
  }

  // Obtener DTO de grupo
  private getGroupDto(groups: GroupBillDto[], groupId: string): GroupBillDto {
    const groupDto = groups.find((g) => g.id === groupId);
    if (!groupDto) {
      throw new ConflictException(`No se encontró el grupo con ID: ${groupId}`);
    }
    return groupDto;
  }

  // Preparar datos de facturación para grupos JORNAL
  private prepareBillData(
    result: any,
    operationId: number,
    userId: number,
    groupDto: GroupBillDto,
  ) {
    // ✅ OBTENER FECHAS CORRECTAS DE LA OPERACIÓN
    const operation = result.operation || result.operationData;

    // ✅ USAR FECHAS REALES DE LA OPERACIÓN (no calcular)
    const realDateStart = operation?.dateStart || result.dateStart;
    const realTimeStart = operation?.timeStrat || result.timeStart; // Nota: timeStrat (con typo) es el nombre real en BD
    const realDateEnd = operation?.dateEnd || result.dateEnd;
    const realTimeEnd = operation?.timeEnd || result.timeEnd;

    // ✅ CALCULAR DURACIÓN REAL BASADA EN FECHAS DE OPERACIÓN
    let realDuration = 0;
    if (realDateStart && realTimeStart && realDateEnd && realTimeEnd) {
      const start = new Date(realDateStart);
      const [sh, sm] = realTimeStart.split(':').map(Number);
      start.setHours(sh, sm, 0, 0);

      const end = new Date(realDateEnd);
      const [eh, em] = realTimeEnd.split(':').map(Number);
      end.setHours(eh, em, 0, 0);

      realDuration =
        Math.round(
          ((end.getTime() - start.getTime()) / (1000 * 60 * 60)) * 100,
        ) / 100;
    }
    const additionalHours = [
      groupDto.paysheetHoursDistribution.HED || 0,
      0,
      0,
      groupDto.paysheetHoursDistribution.HEN || 0,
      groupDto.paysheetHoursDistribution.HFED || 0,
      groupDto.paysheetHoursDistribution.HFEN || 0,
      0,
      0,
    ];

    return {
      week_number: result.week_number,
      id_operation: operationId,
      id_user: userId,
      amount: 0,
      number_of_workers: result.workerCount,
      total_bill: result.billing.totalAmount,
      total_paysheet: result.payroll.totalAmount,
      number_of_hours: additionalHours.reduce((sum, h) => sum + h, 0),
      createdAt: new Date(),
      HED: additionalHours[0],
      HON: additionalHours[1],
      HOD: additionalHours[2],
      HEN: additionalHours[3],
      HFED: additionalHours[4],
      HFEN: additionalHours[5],
      HFOD: additionalHours[6],
      HFON: additionalHours[7],
      FAC_HED: groupDto.billHoursDistribution.HED || 0,
      FAC_HON: 0,
      FAC_HOD: 0,
      FAC_HEN: groupDto.billHoursDistribution.HEN || 0,
      FAC_HFED: groupDto.billHoursDistribution.HFED || 0,
      FAC_HFEN: groupDto.billHoursDistribution.HFEN || 0,
      FAC_HFOD: 0,
      FAC_HFON: 0,
      observation: result?.observation || '',
      id_group: result.groupId,
    };
  }

  // Preparar datos para grupos HORAS
  private prepareHoursBillData(
    result: any,
    operationId: number,
    userId: number,
    groupDto: GroupBillDto,
    matchingGroupSummary?: any, 
  ) {
    return {
      week_number: result.week_number,
      id_operation: operationId,
      id_user: userId,
      amount: 0,
      number_of_workers: result.workerCount,
      total_bill: result.totalFinalFacturation,
      total_paysheet: result.totalFinalPayroll,
      number_of_hours: result.details.factHoursDistribution.totalHours,
      createdAt: new Date(),
      HED:
        result.details.paysheetHoursDistribution.details.hoursDetail['HED']
          ?.hours || 0,
      HON:
        result.details.paysheetHoursDistribution.details.hoursDetail['HON']
          ?.hours || 0,
      HOD:
        result.details.paysheetHoursDistribution.details.hoursDetail['HOD']
          ?.hours || 0,
      HEN:
        result.details.paysheetHoursDistribution.details.hoursDetail['HEN']
          ?.hours || 0,
      HFED:
        result.details.paysheetHoursDistribution.details.hoursDetail['HFED']
          ?.hours || 0,
      HFEN:
        result.details.paysheetHoursDistribution.details.hoursDetail['HFEN']
          ?.hours || 0,
      HFOD:
        result.details.paysheetHoursDistribution.details.hoursDetail['HFOD']
          ?.hours || 0,
      HFON:
        result.details.paysheetHoursDistribution.details.hoursDetail['HFON']
          ?.hours || 0,
      FAC_HED:
        result.details.factHoursDistribution.details.hoursDetail['HED']
          ?.hours || 0,
      FAC_HON:
        result.details.factHoursDistribution.details.hoursDetail['HON']
          ?.hours || 0,
      FAC_HOD:
        result.details.factHoursDistribution.details.hoursDetail['HOD']
          ?.hours || 0,
      FAC_HEN:
        result.details.factHoursDistribution.details.hoursDetail['HEN']
          ?.hours || 0,
      FAC_HFED:
        result.details.factHoursDistribution.details.hoursDetail['HFED']
          ?.hours || 0,
      FAC_HFEN:
        result.details.factHoursDistribution.details.hoursDetail['HFEN']
          ?.hours || 0,
      FAC_HFOD:
        result.details.factHoursDistribution.details.hoursDetail['HFOD']
          ?.hours || 0,
      FAC_HFON:
        result.details.factHoursDistribution.details.hoursDetail['HFON']
          ?.hours || 0,
      observation: groupDto.observation || '', // Agregar esta línea
      id_group: result.groupId,
    };
  }

  /**
   * Calcula el valor del compensatorio para una factura
   */
  private async calculateCompensatoryForBill(
    billDB: any,
    sundayHoursConfig?: any,
    weekHoursConfig?: any
  ): Promise<any> {
    try {
      // ✅ USAR group_hours EN LUGAR DE op_duration PARA EL COMPENSATORIO
      const groupDuration = Number(billDB.group_hours) || 0;
      // console.log('🔍 [calculateCompensatoryForBill] Usando group_hours:', {
      //   billId: billDB.id,
      //   groupHours: groupDuration,
      //   opDurationTotal: billDB.group_hours,
      //   diferencia: `El compensatorio usa ${groupDuration}h del grupo`
      // });

      if (groupDuration === 0) {
        return {
          hours: 0,
          amount: 0,
          percentage: 0,
          includeInTotal: false,
          error: 'No se encontró la duración del grupo (group_hours) o es 0',
        };
      }

      // Normalizar fechas usando operationWorker real
      const operationWorker = billDB.billDetails?.[0]?.operationWorker;

      if (!operationWorker) {
        return {
          hours: 0,
          amount: 0,
          percentage: 0,
          includeInTotal: false,
          error:
            'No se encontró operationWorker para calcular compensatorio',
        };
      }

      // ✅ Normalizar fechas
      const startDate = operationWorker?.dateStart
        ? toLocalDate(operationWorker.dateStart)
        : undefined;

      const endDate = operationWorker?.dateEnd
        ? toLocalDate(operationWorker.dateEnd)
        : undefined;
      // VERIFICAR SI HAY DOMINGO REAL
      // let hasSundayReal = false;

      const hasSundayReal =
        startDate && endDate
          ? hasSundayInRange(startDate, endDate)
          : false;

      // ✅ DOMINGO PARCIAL: si el grupo cruza un domingo (ej. sábado 18:30 →
      // domingo 00:30), el compensatorio se calcula solo sobre las horas que NO caen en domingo.
      let compensableDuration = groupDuration;
      let partialSundayInfo = '';
      if (hasSundayReal) {
        const nonSundayHours =
          startDate && endDate
            ? getNonSundayHoursInRange(
                startDate,
                operationWorker.timeStart,
                endDate,
                operationWorker.timeEnd,
              )
            : null;

        if (!nonSundayHours || nonSundayHours <= 0) {
          return {
            hours: 0,
            amount: 0,
            percentage: 0,
            includeInTotal: false,
            info: 'No se calcula compensatorio porque hay domingo en el rango',
          };
        }

        compensableDuration = Math.min(groupDuration, nonSundayHours);
        partialSundayInfo = ` — solo ${Number(compensableDuration.toFixed(2))}h fuera de domingo (el tramo en domingo no genera compensatorio)`;
      }

      // ✅ SIN HORAS ORDINARIAS NO HAY COMPENSATORIO: si el grupo solo
      // registra horas extra (HED/HEN/HFED/HFEN) y las ordinarias
      // (HOD/HFOD/HON/HFON) vienen en 0, no aplica — igual que en domingo.
      const paysheetOrdinaryHours =
        (Number(billDB.HOD) || 0) +
        (Number(billDB.HFOD) || 0) +
        (Number(billDB.HON) || 0) +
        (Number(billDB.HFON) || 0);

      if (paysheetOrdinaryHours === 0) {
        return {
          hours: 0,
          amount: 0,
          percentage: 0,
          includeInTotal: false,
          info: 'No se calcula compensatorio porque no hay horas ordinarias (HOD/HFOD/HON/HFON) en el grupo',
        };
      }
      // ✅ CÁLCULO DEL COMPENSATORIO
      // =========================================================
      const sundayHoursConfig = await this.configurationService.findOneByName('HORAS_SEMANALES_DOMINGO');
      const weekHoursConfig = await this.configurationService.findOneByName('HORAS_SEMANALES');


      // ✅ OBTENER FLAG DE COMPENSATORIO DE LA TARIFA
      const compensatoryFlag = billDB.billDetails?.[0]?.operationWorker?.tariff?.compensatory ?? 'NO';

      // ✅ USAR CONFIGURACIONES PASADAS COMO PARÁMETRO (optimización)
      // Las horas compensables nunca son de domingo, así que siempre se usa
      // HORAS_SEMANALES (también en el caso de domingo parcial).
      let weekHours = weekHoursConfig; // valor por defecto
      if (weekHoursConfig?.value) {
        weekHours = parseInt(weekHoursConfig.value, 10);
      }

      // ✅ CÁLCULO CORRECTO DEL COMPENSATORIO
      const dayHours = weekHours / 6; // 7 para #NumeroHoras establecidas en Configuration HORAS_SEMANALES
      const compensatoryDay = dayHours / 6; // 1.166666 para #NumeroHoras establecidas en Configuration HORAS_SEMANALES
      const compensatoryPerHour = compensatoryDay / dayHours; // compensatorio por hora


      // // 🔍 Imprimir valores en consola
      // console.log('========== CÁLCULO COMPENSATORIO ==========');
      // console.log('weekHours:', weekHours);
      // console.log('dayHours:', dayHours);
      // console.log('compensatoryDay:', compensatoryDay);
      // console.log('compensatoryPerHour:', compensatoryPerHour);
      // console.log('===========================================');

      // ✅ USAR DURACIÓN REAL DEL GRUPO, LIMITADA AL MÁXIMO DIARIO
      const effectiveHours = Math.min(compensableDuration, dayHours);
      const compensatoryHours = effectiveHours * compensatoryPerHour;

      // console.log('📊 [Cálculo Compensatorio Detallado]:', {
      //   weekHours,
      //   dayHours,
      //   compensatoryDay,
      //   compensatoryPerHour,
      //   groupDuration: `${groupDuration}h (duración del GRUPO)`,
      //   effectiveHours,
      //   compensatoryHours: `${compensatoryHours}h (resultado final)`,
      //   nota: 'Ahora usa group_hours en lugar de op_duration'
      // });

      const workerCount = billDB.number_of_workers ?? 0;
      const tariff = billDB.billDetails?.[0]?.operationWorker?.tariff?.paysheet_tariff ?? 0;

      const compensatoryAmount = compensatoryHours * workerCount * tariff;

      // ✅ DETERMINAR SI EL COMPENSATORIO SE INCLUYE EN EL TOTAL BASÁNDOSE EN LA TARIFA
      const includeInTotal = compensatoryFlag === 'YES';

      return {
        hours: compensatoryHours,
        amount: compensatoryAmount,
        percentage: compensatoryHours > 0
          ? (compensatoryAmount / billDB.total_paysheet) * 100
          : 0,
        includeInTotal: includeInTotal,
        compensatoryFlag: compensatoryFlag,
        info: (includeInTotal
          ? 'Compensatorio incluido en total de facturación (tarifa compensatory: YES)'
          : 'Compensatorio mostrado pero NO incluido en total facturación (tarifa compensatory: NO)') + partialSundayInfo,
      };
    } catch (error) {
      console.error('Error en calculateCompensatoryForBill:', error);
      return {
        hours: 0,
        amount: 0,
        percentage: 0,
        includeInTotal: false,
        error: 'Error al calcular compensatorio',
      };
    }
  }

  // Preparar datos para servicio alternativo
  private prepareAlternativeServiceBillData(
    matchingGroupSummary: any,
    group: GroupBillDto,
    totalFacturation: number,
    totalPaysheet: number,
    operationId: number,
    userId: number,
  ) {
    const facturationUnit =
      matchingGroupSummary.facturation_unit ||
      matchingGroupSummary.unit_of_measure;
    const paysheetUnit = matchingGroupSummary.unit_of_measure;
    const week_number = matchingGroupSummary.dateRange.start
      ? getWeekNumber(new Date(matchingGroupSummary.dateRange.start))
      : 0;

    const paysheetTotalHours = group.paysheetHoursDistribution
      ? Object.values(group.paysheetHoursDistribution).reduce(
        (acc: number, hours: number) => acc + hours,
        0,
      )
      : 0;
    const billTotalHours = group.billHoursDistribution
      ? Object.values(group.billHoursDistribution).reduce(
        (acc: number, hours: number) => acc + hours,
        0,
      )
      : 0;

    const numberHours = paysheetTotalHours || billTotalHours || 0;

    return {
      week_number: week_number || 0,
      id_operation: operationId,
      id_user: userId,
      amount: group.amount || 0,
      amount_bill:
        group.amount_bill !== undefined && group.amount_bill !== null
          ? group.amount_bill
          : null,
      number_of_workers: matchingGroupSummary.workers?.length || 0,
      total_bill: totalFacturation,
      total_paysheet: totalPaysheet,
      number_of_hours: numberHours,
      group_hours: group.group_hours || numberHours || 0,
      createdAt: new Date(),
      HED: group.paysheetHoursDistribution?.HED || 0,
      HON: group.paysheetHoursDistribution?.HON || 0,
      HOD: group.paysheetHoursDistribution?.HOD || 0,
      HEN: group.paysheetHoursDistribution?.HEN || 0,
      HFED: group.paysheetHoursDistribution?.HFED || 0,
      HFEN: group.paysheetHoursDistribution?.HFEN || 0,
      HFOD: group.paysheetHoursDistribution?.HFOD || 0,
      HFON: group.paysheetHoursDistribution?.HFON || 0,
      FAC_HED: group.billHoursDistribution?.HED || 0,
      FAC_HON: group.billHoursDistribution?.HON || 0,
      FAC_HOD: group.billHoursDistribution?.HOD || 0,
      FAC_HEN: group.billHoursDistribution?.HEN || 0,
      FAC_HFED: group.billHoursDistribution?.HFED || 0,
      FAC_HFEN: group.billHoursDistribution?.HFEN || 0,
      FAC_HFOD: group.billHoursDistribution?.HFOD || 0,
      FAC_HFON: group.billHoursDistribution?.HFON || 0,
      observation: group.observation || '',
      id_group: matchingGroupSummary.groupId,
    };
  }

  // Preparar datos para grupos por cantidad
  private prepareQuantityBillData(
    matchingGroupSummary: any,
    group: GroupBillDto,
    totalPaysheet: number,
    totalFacturation: number,
    operationId: number,
    userId: number,
  ) {
    const week_number = getWeekNumber(matchingGroupSummary.schedule?.dateStart);

    return {
      week_number: week_number || 0,
      id_operation: operationId,
      id_user: userId,
      amount: group.amount || 0,
      number_of_workers: matchingGroupSummary.workers?.length || 0,
      total_bill: totalFacturation,
      total_paysheet: totalPaysheet,
      number_of_hours: group.number_of_hours || group.group_hours || 0,
      createdAt: new Date(),
      observation: group.observation || '',
      id_group: matchingGroupSummary.groupId,
      group_hours: group.group_hours || group.number_of_hours || 0,
    };
  }

  // Procesar detalles de facturación genérico
  private async processBillDetails(
    workers: any[],
    billId: number,
    operationId: number,
    groupDto: GroupBillDto,
    result: any,
  ) {
    // ✅ FILTRAR WORKERS ÚNICOS POR ID PARA EVITAR DUPLICACIÓN
    const uniqueWorkers = workers?.filter((worker, index, self) =>
      index === self.findIndex(w => w.id === worker.id)
    ) || [];

    if (workers?.length !== uniqueWorkers.length) {
      console.warn(
        `⚠️ [processBillDetails] Se encontraron ${workers.length - uniqueWorkers.length} workers duplicados. ` +
        `Total original: ${workers.length}, Únicos: ${uniqueWorkers.length}`
      );
    }

    let billDetailsCreated = 0;


    const operationWorkers = await this.prisma.operation_Worker.findMany({
      where: {
        id_operation: operationId,
        id_group: String(groupDto.id),
        id_worker: {
          in: uniqueWorkers.map((w) => w.id),
        },
      },
      select: {
        id: true,
        id_worker: true,
        id_group: true,
      },
    });

    const operationWorkerMap = new Map(
      operationWorkers.map((ow) => [ow.id_worker, ow]),
    );

    const workerRecords = await this.prisma.worker.findMany({
      where: { id: { in: uniqueWorkers.map((w) => w.id) } },
      select: { id: true, name: true, dni: true },
    });
    const workerRecordMap = new Map(workerRecords.map((w) => [w.id, w]));

    for (const worker of uniqueWorkers) {
      const operationWorker = operationWorkerMap.get(worker.id);

      if (!operationWorker) {
        throw new ConflictException(
          `No se encontró operation_worker para worker ${worker.id} en operación ${operationId} y grupo ${groupDto.id}`,
        );
      }

      const totalPaysheetWorker = this.calculateTotalWorker(
        result.payroll.totalAmount,
        groupDto,
        worker,
        uniqueWorkers,
      );

      const totalFacturactionWorker = this.calculateTotalWorker(
        result.billing.totalAmount,
        groupDto,
        worker,
        uniqueWorkers,
      );

      const payWorker = groupDto.pays.find((p) => p.id_worker === worker.id);

      await this.createBillDetail(
        {
          id_bill: billId,
          id_operation_worker: operationWorker.id,
          pay_rate: payWorker?.pay || 1,
          pay_unit: payWorker?.pay || 1,
          total_bill: totalFacturactionWorker,
          total_paysheet: totalPaysheetWorker,
        },
        workerRecordMap.get(worker.id),
      );

      billDetailsCreated++;
    }


  }

  // Procesar detalles para grupos HORAS
  private async processHoursBillDetails(
    workers: any[],
    billId: number,
    operationId: number,
    group: GroupBillDto,
    result: any,
  ) {
    // ✅ FILTRAR WORKERS ÚNICOS POR ID PARA EVITAR DUPLICACIÓN
    const uniqueWorkers = workers?.filter((worker, index, self) =>
      index === self.findIndex(w => w.id === worker.id)
    ) || [];

    if (workers?.length !== uniqueWorkers.length) {
      console.warn(
        `⚠️ [processHoursBillDetails] Se encontraron ${workers.length - uniqueWorkers.length} workers duplicados. ` +
        `Total original: ${workers.length}, Únicos: ${uniqueWorkers.length}`
      );
    }
    const operationWorkers = await this.prisma.operation_Worker.findMany({
      where: {
        id_operation: operationId,
        id_group: String(group.id),
        id_worker: {
          in: uniqueWorkers.map((w) => w.id),
        },
      },
      select: {
        id: true,
        id_worker: true,
        id_group: true,
      },
    });

    const operationWorkerMap = new Map(
      operationWorkers.map((ow) => [ow.id_worker, ow]),
    );

    const workerRecords = await this.prisma.worker.findMany({
      where: { id: { in: uniqueWorkers.map((w) => w.id) } },
      select: { id: true, name: true, dni: true },
    });
    const workerRecordMap = new Map(workerRecords.map((w) => [w.id, w]));

    const groupDto = this.getGroupDto([group], result.groupId);

    // console.log("=========== PROCESS HOURS BILL DETAILS ===========");
    // console.log({
    //   totalFinalPayroll: result.totalFinalPayroll,
    //   totalFinalFacturation: result.totalFinalFacturation,
    //   workerCount: uniqueWorkers.length,
    //   totalEsperadoPorWorker:
    //     result.totalFinalPayroll / uniqueWorkers.length,
    // });

    for (const worker of uniqueWorkers) {
      const operationWorker = operationWorkerMap.get(worker.id);

      if (!operationWorker) {
        throw new ConflictException(
          `No se encontró operation_worker para worker ${worker.id} en operación ${operationId} y grupo ${group.id}`,
        );
      }

      const totalPaysheetWorker = this.calculateTotalWorker(
        result.totalFinalPayroll,
        groupDto,
        worker,
        uniqueWorkers,
      );

      const totalFacturactionWorker = this.calculateTotalWorker(
        result.totalFinalFacturation,
        groupDto,
        worker,
        uniqueWorkers,
      );

      const payWorker = groupDto.pays.find((p) => p.id_worker === worker.id);

      await this.createBillDetail(
        {
          id_bill: billId,
          id_operation_worker: operationWorker.id,
          pay_rate: payWorker?.pay || 1,
          pay_unit: payWorker?.pay || 1,
          total_bill: totalFacturactionWorker,
          total_paysheet: totalPaysheetWorker,
        },
        workerRecordMap.get(worker.id),
      );
    }
  }

  // Procesar detalles para servicio alternativo
  private async processAlternativeServiceBillDetails(
    workers: any[],
    billId: number,
    operationId: number,
    group: GroupBillDto,
    totalFacturation: number,
    totalPaysheet: number,
    matchingGroupSummary: any,
  ) {
    // ✅ FILTRAR WORKERS ÚNICOS POR ID PARA EVITAR DUPLICACIÓN
    const uniqueWorkers = workers?.filter((worker, index, self) =>
      index === self.findIndex(w => w.id === worker.id)
    ) || [];

    if (workers?.length !== uniqueWorkers.length) {
      console.warn(
        `⚠️ [processAlternativeServiceBillDetails] Se encontraron ${workers.length - uniqueWorkers.length} workers duplicados. ` +
        `Total original: ${workers.length}, Únicos: ${uniqueWorkers.length}`
      );
    }

    const facturationUnit =
      matchingGroupSummary.facturation_unit ||
      matchingGroupSummary.unit_of_measure;

    const workerRecords = await this.prisma.worker.findMany({
      where: { id: { in: uniqueWorkers.map((w) => w.id) } },
      select: { id: true, name: true, dni: true },
    });
    const workerRecordMap = new Map(workerRecords.map((w) => [w.id, w]));

    for (const worker of uniqueWorkers) {
      const operationWorker = await this.findOperationWorker(
        worker.id,
        operationId,
        group.id,
      );

      const totalPaysheetWorker = this.calculateTotalWorker(
        totalPaysheet,
        group,
        worker,
        uniqueWorkers,
      );

      const totalFacturactionWorker = this.calculateTotalWorker(
        totalFacturation,
        group,
        worker,
        uniqueWorkers,
      );

      const payWorker = group.pays?.find((p) => p.id_worker === worker.id);

      let payRate;
      if (facturationUnit !== 'HORAS' && facturationUnit !== 'JORNAL') {
        const totalUnitPays =
          group.pays?.reduce((sum, p) => sum + (Number(p.pay) || 0), 0) || 1;
        const payRateAmount = this.resolveAlternativePayRateAmount(
          matchingGroupSummary.unit_of_measure,
          group,
        );
        payRate = (payRateAmount / totalUnitPays) * (Number(payWorker?.pay) || 1);
      } else {
        payRate = payWorker?.pay || 1;
      }

      await this.createBillDetail(
        {
          id_bill: billId,
          id_operation_worker: operationWorker.id,
          pay_rate: payRate,
          pay_unit: payWorker?.pay || 1,
          total_bill: totalFacturactionWorker,
          total_paysheet: totalPaysheetWorker,
        },
        workerRecordMap.get(worker.id),
      );
    }
  }

  // Procesar detalles para grupos por cantidad
  private async processQuantityBillDetails(
    workers: any[],
    billId: number,
    operationId: number,
    group: GroupBillDto,
    totalPaysheet: number,
    totalFacturation: number,
    matchingGroupSummary: any,
  ) {
    // ✅ FILTRAR WORKERS ÚNICOS POR ID PARA EVITAR DUPLICACIÓN
    const uniqueWorkers = workers?.filter((worker, index, self) =>
      index === self.findIndex(w => w.id === worker.id)
    ) || [];

    if (workers?.length !== uniqueWorkers.length) {
      console.warn(
        `⚠️ [processQuantityBillDetails] Se encontraron ${workers.length - uniqueWorkers.length} workers duplicados. ` +
        `Total original: ${workers.length}, Únicos: ${uniqueWorkers.length}`
      );
    }

    const workerRecords = await this.prisma.worker.findMany({
      where: { id: { in: uniqueWorkers.map((w) => w.id) } },
      select: { id: true, name: true, dni: true },
    });
    const workerRecordMap = new Map(workerRecords.map((w) => [w.id, w]));

    for (const worker of uniqueWorkers) {
      const operationWorker = await this.findOperationWorker(
        worker.id,
        operationId,
        group.id,
      );

      const totalUnitPays = group.pays.reduce(
        (sum, p) => sum + (Number(p.pay) || 0),
        0,
      );
      const payWorker = group.pays.find((p) => p.id_worker === worker.id);

      if (!payWorker) {
        throw new ConflictException(
          `No se encontró el pago para el trabajador con ID: ${worker.id}`,
        );
      }

      const payRate = (group.amount / totalUnitPays) * payWorker.pay;

      const totalWorkerPaysheet = this.calculateTotalWorker(
        totalPaysheet,
        group,
        worker,
        uniqueWorkers,
      );

      const totalWorkerFacturation = this.calculateTotalWorker(
        totalFacturation,
        group,
        worker,
        uniqueWorkers,
      );

      await this.createBillDetail(
        {
          id_bill: billId,
          id_operation_worker: operationWorker.id,
          pay_rate: payRate,
          pay_unit: payWorker.pay || 1,
          total_bill: totalWorkerFacturation,
          total_paysheet: totalWorkerPaysheet,
        },
        workerRecordMap.get(worker.id),
      );
    }
  }

  // Funciones utilitarias reutilizables
  // Funciones utilitarias reutilizables
  private async findOperationWorker(workerId: number, operationId: number, groupId?: string) {
    const whereClause: any = {
      id_worker: workerId,
      id_operation: operationId,
    };

    // ✅ CRÍTICO: Si se proporciona groupId, úsalo para diferenciar al mismo worker en diferentes grupos
    if (groupId) {
      whereClause.id_group = groupId;
      // console.log(`🔍 [findOperationWorker] Buscando worker ${workerId} en grupo ${groupId}`);
    }
    // else {
    //   // console.warn(`⚠️ [findOperationWorker] ADVERTENCIA: Buscando worker ${workerId} SIN especificar grupo - puede devolver el worker incorrecto`);
    // }

    // ✅ Verificar si hay múltiples operation_workers para este worker
    // const allMatches = await this.prisma.operation_Worker.findMany({
    //   where: {
    //     id_worker: workerId,
    //     id_operation: operationId,
    //   },
    //   select: {
    //     id: true,
    //     id_group: true,
    //   },
    // });

    // if (allMatches.length > 1) {
    //   // console.log(`📊 [findOperationWorker] Worker ${workerId} existe en ${allMatches.length} grupos:`);
    //   // allMatches.forEach(match => {
    //   //   console.log(`   - operation_worker ${match.id} en grupo ${match.id_group}${match.id_group === groupId ? ' ← SELECCIONADO' : ''}`);
    //   // });
    // }

    const operationWorker = await this.prisma.operation_Worker.findFirst({
      where: whereClause,
      include: {
        tariff: {
          include: {
            subTask: {
              select: {
                id: true,
                name: true,
                code: true,
              },
            },
            unitOfMeasure: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
      },
    });

    if (!operationWorker) {
      console.error(`❌ [findOperationWorker] No se encontró operation_worker para worker ${workerId} en operación ${operationId}${groupId ? ` y grupo ${groupId}` : ''}`);
      throw new ConflictException(
        `No se encontró el trabajador con ID: ${workerId} en operación ${operationId}${groupId ? ` y grupo ${groupId}` : ''}`,
      );
    }

    // console.log(`✅ [findOperationWorker] Encontrado operation_worker ${operationWorker.id} para worker ${workerId} en grupo ${operationWorker.id_group}`);

    return operationWorker;
  }

  private async createBillDetail(
    data: any,
    workerInfo?: { name?: string | null; dni?: string | null },
  ) {
    const billDetail = await this.prisma.billDetail.create({ data });

    // ✅ Congelar, junto con el BillDetail recién creado (Bill nueva), el pago
    // y el nombre/documento del trabajador en ese momento — createBillDetail
    // solo se usa desde los 4 flujos de creación de Bill, nunca desde edición
    // o recálculo, así que esta foto queda fija para siempre.
    await this.billDetailSnapshotService.create({
      id_bill_detail: billDetail.id,
      id_bill: billDetail.id_bill,
      id_operation_worker: billDetail.id_operation_worker,
      workerName: workerInfo?.name ?? null,
      workerDni: workerInfo?.dni ?? null,
      pay_unit: billDetail.pay_unit != null ? Number(billDetail.pay_unit) : null,
      pay_rate: billDetail.pay_rate != null ? Number(billDetail.pay_rate) : null,
      total_bill: billDetail.total_bill != null ? Number(billDetail.total_bill) : null,
      total_paysheet:
        billDetail.total_paysheet != null ? Number(billDetail.total_paysheet) : null,
    });

    return billDetail;
  }

  // Función auxiliar para calcular el total_paysheet de cada trabajador
  private calculateTotalWorker(
    totalGroup: number,
    group: GroupBillDto,
    worker: any,
    workers: any[],
  ) {
    let payUnits = 1;
    if (Array.isArray(group.pays) && group.pays.length > 0) {
      payUnits = group.pays.reduce((sum, p) => sum + (Number(p.pay) || 0), 0);
    } else if (workers?.length) {
      payUnits = workers.length;
    }


    const payObj = Array.isArray(group.pays)
      ? group.pays.find((p) => p.id_worker === worker.id)
      : null;
    const individualPayment = payObj?.pay != null ? Number(payObj.pay) : 1;

    // ✅ payUnits puede quedar en 0 cuando todos los "pay" enviados son 0 (p. ej.
    // grupos JORNAL sin horas de recargo, donde el peso por trabajador se calcula
    // a partir de esas horas). Sin este guard, totalGroup/0 produce Infinity/NaN,
    // que Prisma serializa silenciosamente como NULL en total_bill/total_paysheet.
    if (!payUnits || !Number.isFinite(payUnits)) {
      const workerCount = workers?.length || 1;
      return (Number(totalGroup) || 0) / workerCount;
    }

    const totalWorker = (totalGroup / payUnits) * individualPayment;

    return Number.isFinite(totalWorker) ? totalWorker : 0;
  }
  async findAll(id_site?: number, id_subsite?: number | null) {
    const whereClause: any = {};

    // Si viene id_site, filtrar por sitio
    if (id_site) {
      whereClause.operation = {
        id_site: id_site,
      };
    }

    // Solo filtrar por subsede si es un número válido (no null ni undefined)
    if (typeof id_subsite === 'number' && !isNaN(id_subsite)) {
      whereClause.operation = {
        ...(whereClause.operation || {}),
        id_subsite: id_subsite,
      };
    }
    const bills = await this.prisma.bill.findMany({
      where: whereClause,

      include: {
        user: {
          select: {
            id: true,
            name: true,
          },
        },
        operation: {
          select: {
            id: true,
            dateStart: true,
            dateEnd: true,
            timeStrat: true,
            timeEnd: true,
            op_duration: true,
            motorShip: true,
            clientProgramming: {
              select: {
                id: true,
                service_request: true
              },
            },
            client: {
              select: {
                id: true,
                name: true,
              },
            },
            jobArea: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
        billDetails: {
          include: {
            operationWorker: {
              select: {
                id: true,
                id_operation: true,
                id_worker: true,
                id_group: true,
                dateStart: true,
                dateEnd: true,
                timeStart: true,
                timeEnd: true,
                id_task: true,
                id_subtask: true,
                id_tariff: true,
                worker: {
                  select: {
                    id: true,
                    name: true,
                    dni: true,
                  },
                },
                tariff: {
                  include: {
                    subTask: {
                      select: {
                        id: true,
                        name: true,
                        code: true,
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    await this.billTariffSnapshotService.applyFrozenTariffs(bills);

    // ✅ OPTIMIZACIÓN: Obtener configuraciones UNA SOLA VEZ
    const sundayHoursConfig = await this.configurationService.findOneByName('HORAS_SEMANALES_DOMINGO');
    const weekHoursConfig = await this.configurationService.findOneByName('HORAS_SEMANALES');

    // // Calcular compensatorio para cada factura
    // const billsWithCompensatory = await Promise.all(
    //   bills.map(async (bill) => {
    //     const compensatory = await this.calculateCompensatoryForBill(
    //       bill,
    //       sundayHoursConfig,
    //       weekHoursConfig
    //     );

    //      const operationWorker =
    //     bill.billDetails?.[0]?.operationWorker;

    //       return {
    //         ...bill,
    //         op_duration: bill.operation?.op_duration,
    //         compensatory,

    //         dateStart_group:
    //           operationWorker?.dateStart,

    //         timeStart_group:
    //           operationWorker?.timeStart,

    //         dateEnd_group:
    //           operationWorker?.dateEnd,

    //         timeEnd_group:
    //           operationWorker?.timeEnd,
    //       };
    //   }),
    // );

    // return billsWithCompensatory;
  }

  /**
   * Encuentra todas las bills filtradas por site y subsite
   * @param id_site - ID del site (opcional)
   * @param id_subsite - ID del subsite (opcional)
   * @returns Lista de bills filtradas con todas las relaciones
   */
  async findAllBySiteAndSubsite(id_site?: number, id_subsite?: number) {
    // Construir filtro dinámico basado en los parámetros
    const whereCondition: any = {};

    if (id_site !== undefined) {
      whereCondition.operation = {
        id_site: id_site,
      };
    }

    if (id_subsite !== undefined) {
      if (whereCondition.operation) {
        whereCondition.operation.id_subsite = id_subsite;
      } else {
        whereCondition.operation = {
          id_subsite: id_subsite,
        };
      }
    }

    const bills = await this.prisma.bill.findMany({
      where: whereCondition,
      include: {
        user: {
          select: {
            id: true,
            name: true,
          },
        },
        operation: {
          select: {
            id: true,
            dateStart: true,
            dateEnd: true,
            timeStrat: true,
            timeEnd: true,
            op_duration: true,
            motorShip: true,
            clientProgramming: {
              select: {
                id: true,
                service_request: true
              },
            },
            id_site: true,
            id_subsite: true,
            client: {
              select: {
                id: true,
                name: true,
              },
            },
            jobArea: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
        billDetails: {
          include: {
            operationWorker: {
              select: {
                id: true,
                id_operation: true,
                id_worker: true,
                id_group: true,
                dateStart: true,
                dateEnd: true,
                timeStart: true,
                timeEnd: true,
                id_task: true,
                id_subtask: true,
                id_tariff: true,
                worker: {
                  select: {
                    id: true,
                    name: true,
                    dni: true,
                  },
                },
                tariff: {
                  include: {
                    subTask: {
                      select: {
                        id: true,
                        code: true,
                        name: true,
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    await this.billTariffSnapshotService.applyFrozenTariffs(bills);

    // Calcular compensatorio para cada factura
    const billsWithCompensatory = await Promise.all(
      bills.map(async (bill) => {
        const compensatory = await this.calculateCompensatoryForBill(bill);

        // ✅ OBTENER FECHAS DEL GRUPO
        // const groupDates = await this.getGroupDatesFromOperationWorkers(
        //   bill.id_operation,
        //   bill.id_group,
        // );

        // return {
        //   ...bill,
        //   op_duration: bill.operation?.op_duration,
        //   compensatory,
        //   dateStart_group: groupDates.dateStart,
        //   timeStart_group: groupDates.timeStart,
        //   dateEnd_group: groupDates.dateEnd,
        //   timeEnd_group: groupDates.timeEnd,
        // };
        const operationWorker =
          bill.billDetails?.[0]?.operationWorker;

        return {
          ...bill,
          op_duration: bill.operation?.op_duration,
          compensatory,

          dateStart_group:
            operationWorker?.dateStart,

          timeStart_group:
            operationWorker?.timeStart,

          dateEnd_group:
            operationWorker?.dateEnd,

          timeEnd_group:
            operationWorker?.timeEnd,
        };
      }),
    );

    return billsWithCompensatory;
  }

  async findOne(id: number, id_site?: number, id_subsite?: number | null) {
    const whereClause: any = { id };

    // Si viene id_site, filtrar por sitio
    if (id_site) {
      whereClause.operation = {
        id_site: id_site,
      };
    }

    // Solo filtrar por subsede si es un número válido (no null ni undefined)
    if (typeof id_subsite === 'number' && !isNaN(id_subsite)) {
      whereClause.operation = {
        ...(whereClause.operation || {}),
        id_subsite: id_subsite,
      };
    }
    const billDB = await this.prisma.bill.findUnique({
      where: whereClause,
      include: {
        user: {
          select: {
            id: true,
            name: true,
          },
        },
        operation: {
          select: {
            id: true,
            dateStart: true,
            dateEnd: true,
            timeStrat: true,
            timeEnd: true,
            op_duration: true,
            motorShip: true,
            clientProgramming: {
              select: {
                id: true,
                service_request: true
              },
            },
            subSite: true,
            client: {
              select: {
                id: true,
                name: true,
              },
            },
            jobArea: {
              select: {
                id: true,
                name: true,
              },
            },
            operationGroups: {
              select: { id_group: true, code: true },
            },
          },
        },
        billDetails: {
          include: {
            snapshot: true,
            operationWorker: {
              select: {
                id: true,
                id_operation: true,
                id_worker: true,
                id_group: true,
                dateStart: true,
                dateEnd: true,
                timeStart: true,
                timeEnd: true,
                id_task: true,
                id_subtask: true,
                id_tariff: true,
                worker: {
                  select: {
                    id: true,
                    name: true,
                    dni: true,
                  },
                },
                tariff: {
                  include: {
                    subTask: {
                      select: {
                        id: true,
                        name: true,
                        code: true,
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!billDB) return null;

    // ✅ Sustituir la tarifa "en vivo" por la congelada de la Bill, tanto para
    // mostrar el detalle como para el compensatorio.
    await this.billTariffSnapshotService.applyFrozenTariffs([billDB]);

    const compensatory = await this.calculateCompensatoryForBill(billDB);

    // ✅ Solo la TARIFA queda amarrada a la de cuando se creó la Bill. El pago de cada
    // trabajador (pay_unit, pay_rate, total_bill, total_paysheet) y las horas se
    // muestran con sus valores VIVOS: la factura debe reflejar trabajadores
    // agregados/quitados, horas, tipo de tarifa, etc. El snapshot de detalle viaja
    // anidado en `detail.snapshot` y solo congela nombre/DNI del trabajador para
    // que un cambio de nombre no reescriba la Bill ya generada.
    billDB.billDetails?.forEach((detail: any) => {
      const snapshot = detail.snapshot;
      if (!snapshot) return;

      if (detail.operationWorker?.worker) {
        if (snapshot.workerName != null) {
          detail.operationWorker.worker.name = snapshot.workerName;
        }
        if (snapshot.workerDni != null) {
          detail.operationWorker.worker.dni = snapshot.workerDni;
        }
      }
    });

    // ✅ OBTENER FECHAS DEL GRUPO desde operation_worker
    // const groupDates = await this.getGroupDatesFromOperationWorkers(
    //   billDB.id_operation, 
    //   billDB.id_group,
    // );


    const operationWorker = billDB.billDetails?.[0]?.operationWorker;

    // Mapeo para que la respuesta tenga la misma estructura que el DTO
    return {
      ...billDB,
      op_duration: billDB.operation?.op_duration,
      compensatory,
      groupCode: this.resolveGroupCode(billDB.operation, operationWorker?.id_group || billDB.id_group),
      // ✅ AGREGAR FECHAS DEL GRUPO (billDetails puede estar vacío si el grupo quedó sin trabajadores)
      dateStart_group: operationWorker?.dateStart ?? null,
      timeStart_group: operationWorker?.timeStart ?? null,
      dateEnd_group: operationWorker?.dateEnd ?? null,
      timeEnd_group: operationWorker?.timeEnd ?? null,
      billHoursDistribution: {
        HOD: billDB.FAC_HOD,
        HON: billDB.FAC_HON,
        HED: billDB.FAC_HED,
        HEN: billDB.FAC_HEN,
        HFOD: billDB.FAC_HFOD,
        HFON: billDB.FAC_HFON,
        HFED: billDB.FAC_HFED,
        HFEN: billDB.FAC_HFEN,
      },
      paysheetHoursDistribution: {
        HOD: billDB.HOD,
        HON: billDB.HON,
        HED: billDB.HED,
        HEN: billDB.HEN,
        HFOD: billDB.HFOD,
        HFON: billDB.HFON,
        HFED: billDB.HFED,
        HFEN: billDB.HFEN,
      },
      pays: billDB.billDetails.map((detail) => ({
        id_worker: detail.operationWorker.worker.id,
        pay: detail.pay_unit,
        pay_rate: detail.pay_rate,
      })),
    };
  }

  /** Diferencias entre la tarifa de la factura y la tarifa actual (solo lectura). */
  async getTariffComparison(id: number) {
    const bill = await this.prisma.bill.findUnique({
      where: { id },
      select: { id_operation: true, id_group: true },
    });
    if (!bill) {
      throw new NotFoundException(`Bill with ID ${id} not found`);
    }

    const operation = await this.validateOperation(bill.id_operation);
    const tariff = this.currentTariffOf(
      operation.workerGroups?.find((group) => group.groupId === bill.id_group),
    );

    if (!tariff?.id) {
      return {
        hasCurrentTariff: false,
        isBackfilled: false,
        original: null,
        current: null,
        changes: [],
      };
    }

    return {
      hasCurrentTariff: true,
      ...(await this.billTariffSnapshotService.compareWithCurrent(id, tariff)),
    };
  }

  async update(id: number, updateBillDto: UpdateBillDto, userId: number) {
    // console.log('[BillService] 🔧 Update Bill - Parámetros recibidos:');
    // console.log('- ID Bill:', id);
    // console.log('- Update DTO:', JSON.stringify(updateBillDto, null, 2));
    // console.log('- User ID:', userId);

    const existingBill = await this.prisma.bill.findUnique({ where: { id } });
    if (!existingBill) {
      throw new ConflictException(`No se encontró la factura con ID: ${id}`);
    }

    const billDb = await this.prisma.bill.findUnique({
      where: { id },
    });

    if (!billDb) {
      throw new ConflictException(`No se encontró la factura con ID: ${id}`);
    }

    // Tarifa con la que se recalcula: la congelada (por defecto) o la actual.
    const useCurrentTariff = updateBillDto.tariffSource === TariffSource.CURRENT;

    // ✅ MANEJAR ACTUALIZACIÓN DE FECHAS DEL GRUPO
    const shouldUpdateGroupDates = !!(
      updateBillDto.dateStart_group ||
      updateBillDto.timeStart_group ||
      updateBillDto.dateEnd_group ||
      updateBillDto.timeEnd_group
    );

    // ✅ USAR EL id_group DE LA BILL EXISTENTE SI NO SE PROPORCIONA EN EL DTO
    const groupId = updateBillDto.id || billDb.id_group;

    if (!groupId) {
      throw new ConflictException('No se pudo determinar el ID del grupo para actualizar');
    }

    // Se valida antes de escribir nada: la tarifa actual puede pedir datos
    // (horas o cantidad) que esta factura nunca tuvo y el total saldría en 0.
    if (useCurrentTariff) {
      await this.assertCanUseCurrentTariff(billDb, groupId, updateBillDto, shouldUpdateGroupDates);
    }

    if (shouldUpdateGroupDates) {
      // console.log(`[BillService] 📅 Actualizando fechas del grupo ${groupId} para Bill ${id}`);

      // Actualizar las fechas de todos los operation_worker de este grupo
      await this.updateOperationWorkerDates(
        billDb.id_operation,
        groupId,
        updateBillDto.dateStart_group,
        updateBillDto.timeStart_group,
        updateBillDto.dateEnd_group,
        updateBillDto.timeEnd_group,
      );

      // Actualizar los campos de fecha del grupo en la Bill (cuando estén en el schema)
      // await this.updateBillGroupDates(id, updateBillDto, userId);
    }

    // ✅ Recalcular group_hours ANTES de recalcular los totales: si esto se hiciera
    // después (como antes), recalculateBillTotals usaría el group_hours viejo (stale)
    // guardado en BD, calculando total_bill/total_paysheet con la duración anterior
    // del grupo en vez de la fecha/hora recién editada.
    await this.recalculateGroupHoursFromWorkerDates(
      billDb.id_operation,
      groupId,
    );

    // ✅ Mantener sincronizados dateStart/timeStrat/dateEnd/timeEnd y op_duration
    // de la Operation con el mínimo inicio y máximo fin de TODOS sus grupos
    // (Operation_Worker). Sin esto, al editar la fecha/hora de un grupo desde el
    // reporte de facturación, la Operation queda con fechas desactualizadas
    // (ver recalculateGroupHoursFromWorkerDates, que solo toca group_hours/op_duration
    // como suma de horas, pero no las fechas límite de la Operation).
    if (shouldUpdateGroupDates) {
      await this.recalculateOperationDatesFromWorkers(billDb.id_operation);
    }

    const validateOperationID = await this.validateOperation(
      billDb.id_operation,
    );

    if (validateOperationID['status'] === 404) {
      throw new ConflictException(
        `No se encontró la operación con ID: ${billDb.id_operation}`,
      );
    }

    // ✅ Asegurar que el DTO tenga un id para las funciones internas
    const completeUpdateBillDto = {
      ...updateBillDto,
      id: groupId // Usar el groupId determinado arriba
    };

    // ✅ CAMBIO SOLO DE FECHAS/HORAS DEL GRUPO: los recargos (Nómina y
    // Facturación) NO se tocan. Se recalculan totales con las distribuciones
    // que ya están guardadas en BD, ignorando las que mande el front (que
    // pueden venir vacías o desactualizadas y dejaban Facturación en 0).
    if (shouldUpdateGroupDates) {
      completeUpdateBillDto.billHoursDistribution = {
        HOD: Number(billDb.FAC_HOD) || 0,
        HON: Number(billDb.FAC_HON) || 0,
        HED: Number(billDb.FAC_HED) || 0,
        HEN: Number(billDb.FAC_HEN) || 0,
        HFOD: Number(billDb.FAC_HFOD) || 0,
        HFON: Number(billDb.FAC_HFON) || 0,
        HFED: Number(billDb.FAC_HFED) || 0,
        HFEN: Number(billDb.FAC_HFEN) || 0,
      };
      completeUpdateBillDto.paysheetHoursDistribution = {
        HOD: Number(billDb.HOD) || 0,
        HON: Number(billDb.HON) || 0,
        HED: Number(billDb.HED) || 0,
        HEN: Number(billDb.HEN) || 0,
        HFOD: Number(billDb.HFOD) || 0,
        HFON: Number(billDb.HFON) || 0,
        HFED: Number(billDb.HFED) || 0,
        HFEN: Number(billDb.HFEN) || 0,
      };
    }

    this.validateUpdateGroups([completeUpdateBillDto]);

    const recalcularTotales =
      useCurrentTariff ||
      this.shouldRecalculateTotals([completeUpdateBillDto]) ||
      shouldUpdateGroupDates;

    await this.updateBillFields(id, [completeUpdateBillDto], existingBill, userId);

    if (recalcularTotales) {
      await this.recalculateBillTotals(
        id,
        completeUpdateBillDto,
        validateOperationID,
        userId,
        billDb.id_operation,
        Number(billDb.amount),
        billDb,
        useCurrentTariff,
      );
    } else {
      await this.updateBillDetailsOnly(
        id,
        completeUpdateBillDto,
        validateOperationID,
        existingBill,
        billDb.id_operation,
      );
    }

    const billDB = await this.findOne(id);
    return billDB;
  }

  /**
   * Recalcula la factura completa después de cambiar op_duration
   * Se usa cuando se actualizan fechas de una operación COMPLETED
   */
  async recalculateBillAfterOpDurationChange(billId: number, operationId: number) {
    // console.log(`[BillService] 🔄 Recalculando factura ${billId} por cambio en op_duration de operación ${operationId}`);

    try {
      // Obtener la factura actual con sus detalles
      const bill = await this.prisma.bill.findUnique({
        where: { id: billId },
        include: {
          billDetails: {
            include: {
              operationWorker: {
                include: {
                  worker: true,
                },
              },
            },
          },
        },
      });

      if (!bill) {
        throw new ConflictException(`No se encontró la factura con ID: ${billId}`);
      }
      // console.log(`[BillService] 📊 Factura actual tiene ${bill.billDetails.length} detalles`);

      // ✅ OBTENER TRABAJADORES ACTUALES DE LA OPERACIÓN (puede incluir nuevos trabajadores)
      const currentOperationWorkers = await this.prisma.operation_Worker.findMany({
        where: {
          id_operation: operationId,
          id_group: bill.id_group, // Solo trabajadores del grupo de esta factura
        },
        include: {
          worker: true,
        },
      });

      // console.log(`[BillService] 👥 Operación tiene ${currentOperationWorkers.length} trabajadores en el grupo ${bill.id_group}`);

      // Identificar trabajadores a eliminar de la factura
      const currentWorkerIds = currentOperationWorkers.map(ow => ow.id_worker);
      const billWorkerIds = bill.billDetails.map(bd => bd.operationWorker.id_worker);

      const workersToRemove = billWorkerIds.filter(id => !currentWorkerIds.includes(id));
      const workersToAdd = currentWorkerIds.filter(id => !billWorkerIds.includes(id));



      // Eliminar detalles de trabajadores que ya no están en la operación
      if (workersToRemove.length > 0) {
        const operationWorkerIdsToRemove = bill.billDetails
          .filter(bd => workersToRemove.includes(bd.operationWorker.id_worker))
          .map(bd => bd.id_operation_worker);

        await this.prisma.billDetail.deleteMany({
          where: {
            id_bill: billId,
            id_operation_worker: { in: operationWorkerIdsToRemove },
          },
        });

        // console.log(`[BillService] 🗑️ Eliminados ${operationWorkerIdsToRemove.length} detalles de factura`);
      }

      // Agregar detalles para trabajadores nuevos
      if (workersToAdd.length > 0) {
        const newOperationWorkers = currentOperationWorkers.filter(ow =>
          workersToAdd.includes(ow.id_worker)
        );

        const newBillDetails = newOperationWorkers.map(ow => ({
          id_bill: billId,
          id_operation_worker: ow.id,
          pay_unit: 1,
          pay_rate: 0,
          total_bill: 0,
          total_paysheet: 0,
        }));

        await this.prisma.billDetail.createMany({
          data: newBillDetails,
        });

        // console.log(`[BillService] ➕ Agregados ${newBillDetails.length} nuevos detalles de factura`);
      }

      // Obtener información actualizada de la operación con nuevo op_duration
      const validateOperationID = await this.validateOperation(operationId);

      if (validateOperationID['status'] === 404) {
        throw new ConflictException(`No se encontró la operación con ID: ${operationId}`);
      }

      // console.log(`[BillService] ✅ op_duration actualizado: ${validateOperationID.op_duration} horas`);



      // console.log(`[BillService] 🔄 Recalculando con op_duration=${validateOperationID.op_duration} (distribuciones en cero para recálculo completo)`);

      // Preparar DTO para recálculo completo
      const updatedBillDetails = await this.prisma.billDetail.findMany({
        where: { id_bill: billId },
        include: {
          operationWorker: {
            include: {
              worker: true,
            },
          },
        },
      });

      // ✅ MANTENER LAS DISTRIBUCIONES ORIGINALES DE LA BASE DE DATOS
      // Las distribuciones fueron calculadas correctamente en el frontend y guardadas en la BD
      // NO debemos recalcularlas, solo recalcular los totales con el nuevo número de trabajadores
      const updateBillDto: UpdateBillDto = {
        id: String(bill.id_group || ''),
        amount: Number(bill.amount),
        amount_bill:
          bill.amount_bill !== null ? Number(bill.amount_bill) : undefined,
        group_hours: bill.group_hours ? new Decimal(bill.group_hours.toString()) : new Decimal(0),
        billHoursDistribution: {
          HOD: Number(bill.FAC_HOD) || 0,
          HON: Number(bill.FAC_HON) || 0,
          HED: Number(bill.FAC_HED) || 0,
          HEN: Number(bill.FAC_HEN) || 0,
          HFOD: Number(bill.FAC_HFOD) || 0,
          HFON: Number(bill.FAC_HFON) || 0,
          HFED: Number(bill.FAC_HFED) || 0,
          HFEN: Number(bill.FAC_HFEN) || 0,
        },
        paysheetHoursDistribution: {
          HOD: Number(bill.HOD) || 0,
          HON: Number(bill.HON) || 0,
          HED: Number(bill.HED) || 0,
          HEN: Number(bill.HEN) || 0,
          HFOD: Number(bill.HFOD) || 0,
          HFON: Number(bill.HFON) || 0,
          HFED: Number(bill.HFED) || 0,
          HFEN: Number(bill.HFEN) || 0,
        },
        pays: updatedBillDetails.map((detail) => ({
          id_worker: detail.operationWorker.worker.id,
          pay: Number(detail.pay_unit) || 1,
        })),
      };

      // console.log(`[BillService] 🔄 Recalculando factura con ${updatedBillDetails.length} trabajadores`);




      // Recalcular totales con el nuevo op_duration propagado en validateOperationID
      await this.recalculateBillTotals(
        billId,
        updateBillDto,
        validateOperationID,
        bill.id_user,
        operationId,
        Number(bill.amount),
        bill,
      );
      return {
        success: true,
        message: 'Factura recalculada con los nuevos trabajadores',
        workersRemoved: workersToRemove.length,
        workersAdded: workersToAdd.length,
      };
    } catch (error) {
      console.error(`[BillService] ❌ Error recalculando factura ${billId}:`, error);
      throw error;
    }
  }

  async updateStatus(id: number, status: BillStatus, userId: number) {
    const existingBill = await this.prisma.bill.findUnique({ where: { id } });
    if (!existingBill) {
      throw new ConflictException(`No se encontró la factura con ID: ${id}`);
    }

    const updatedBill = await this.prisma.bill.update({
      where: { id },
      data: {
        status,
        updatedAt: new Date(),
        id_user: userId,
      },
    });

    return {
      id: updatedBill.id,
      status: updatedBill.status,
      message: `Estado de la factura actualizado a ${status}`,
    };
  }

  /**
   * Actualiza únicamente la observación de un Bill (factura de grupo), sin
   * recalcular horas, distribuciones ni totales. Pensado para edición rápida
   * de la observación desde la pantalla de detalle de la Bill una vez que la
   * operación ya finalizó.
   */
  async updateObservation(id: number, observation: string, userId: number) {
    const existingBill = await this.prisma.bill.findUnique({ where: { id } });
    if (!existingBill) {
      throw new NotFoundException(`No se encontró la factura con ID: ${id}`);
    }

    const updatedBill = await this.prisma.bill.update({
      where: { id },
      data: {
        observation,
        updatedAt: new Date(),
        id_user: userId,
      },
    });

    return {
      id: updatedBill.id,
      observation: updatedBill.observation,
      message: 'Observación de la factura actualizada exitosamente',
    };
  }

  /**
   * `tariffDetails` es la tarifa de la fecha de inicio del grupo; la de hoy queda
   * en `currentTariffDetails` cuando son distintas.
   */
  private currentTariffOf(group: any) {
    return group?.currentTariffDetails ?? group?.tariffDetails;
  }

  /**
   * Los cálculos leen la unidad de medida de `schedule` y los
   * valores de `tariffDetails`. Se alinean con la tarifa que realmente se va a
   * usar (congelada o actual), igual que al crear la factura.
   */
  private applyTariffToGroup(summary: any) {
    const tariff = summary?.tariffDetails;
    if (!tariff?.unitOfMeasure?.name) return;

    summary.schedule = {
      ...summary.schedule,
      unit_of_measure: tariff.unitOfMeasure.name,
      facturation_unit: tariff.facturationUnit?.name ?? null,
    };
    summary.paysheet_tariff = tariff.paysheet_tariff;
    summary.facturation_tariff = tariff.facturation_tariff;
    summary.agreed_hours = tariff.agreed_hours;
    summary.hours = tariff.hours;
    summary.group_tariff = tariff.group_tariff;
  }

  /** Verifica que la factura tenga los datos que exige la tarifa actual. */
  private async assertCanUseCurrentTariff(
    billDb: any,
    groupId: string,
    dto: UpdateBillDto,
    datesChanged: boolean,
  ) {
    const operation = await this.validateOperation(billDb.id_operation);
    const tariff = this.currentTariffOf(
      operation.workerGroups?.find((group) => group.groupId === groupId),
    );

    if (!tariff?.id) {
      throw new BadRequestException(
        'This group has no current tariff to recalculate with.',
      );
    }

    const isAlternative = tariff.alternative_paid_service === 'YES';
    const paysheetUnit = tariff.unitOfMeasure?.name;
    const billingUnit = isAlternative
      ? (tariff.facturationUnit?.name ?? paysheetUnit)
      : paysheetUnit;
    const isQuantity = (unit?: string | null) => unit !== 'HORAS' && unit !== 'JORNAL';
    const unitKind = (unit?: string | null) => (isQuantity(unit) ? 'QUANTITY' : unit);

    // Solo se exigen datos cuando cambia el tipo de tarifa frente a la de la factura.
    const snapshot = await this.billTariffSnapshotService.findByBillId(billDb.id);
    const originalPaysheetUnit = snapshot?.unitOfMeasureName ?? paysheetUnit;
    const originalBillingUnit = !snapshot
      ? billingUnit
      : snapshot.alternative_paid_service === 'YES'
        ? (snapshot.facturationUnitName ?? originalPaysheetUnit)
        : originalPaysheetUnit;
    const paysheetChanged = unitKind(originalPaysheetUnit) !== unitKind(paysheetUnit);
    const billingChanged = unitKind(originalBillingUnit) !== unitKind(billingUnit);

    // Con cambio de fechas se recalcula con las distribuciones ya guardadas.
    const sumHours = (prefix: '' | 'FAC_', sent: any) =>
      ['HOD', 'HON', 'HED', 'HEN', 'HFOD', 'HFON', 'HFED', 'HFEN'].reduce(
        (total, key) =>
          total + (Number(datesChanged ? billDb[`${prefix}${key}`] : sent?.[key]) || 0),
        0,
      );

    const quantity = isAlternative
      ? Number(dto.amount) || Number(billDb.amount) || 0
      : Number(dto.amount ?? billDb.amount) || 0;
    const billingQuantity =
      Number(dto.amount_bill) || Number(billDb.amount_bill) || quantity;

    const missing: string[] = [];
    if (paysheetChanged && paysheetUnit === 'HORAS' && sumHours('', dto.paysheetHoursDistribution) <= 0) {
      missing.push('paysheet hours');
    }
    if (paysheetChanged && isQuantity(paysheetUnit) && quantity <= 0) {
      missing.push('quantity');
    }
    if (billingChanged && tariff.group_tariff !== 'YES') {
      if (billingUnit === 'HORAS' && sumHours('FAC_', dto.billHoursDistribution) <= 0) {
        missing.push('billing hours');
      }
      if (isAlternative && isQuantity(billingUnit) && billingQuantity <= 0) {
        missing.push('billing quantity');
      }
    }

    if (missing.length > 0) {
      throw new BadRequestException(
        `The current tariff requires data this bill does not have: ${missing.join(', ')}.`,
      );
    }
  }

  private validateUpdateGroups(groups: GroupBillDto[]) {
    if (!groups || groups.length === 0) {
      throw new ConflictException(
        'La operación no tiene grupos de trabajadores asignados.',
      );
    }
    for (const group of groups) {
      if (!group.pays || group.pays.length === 0) {
        throw new ConflictException(
          `El grupo con ID ${group.id || 'desconocido'} no tiene asignados pagos para los trabajadores.`,
        );
      }
    }
  }

  private shouldRecalculateTotals(groups: GroupBillDto[]): boolean {
    return groups.some(
      (group) =>
        group.billHoursDistribution ||
        group.paysheetHoursDistribution ||
        typeof group.amount !== 'undefined' ||
        typeof group.amount_bill !== 'undefined',
    );
  }

  private async updateBillFields(
    id: number,
    groups: GroupBillDto[],
    existingBill: any,
    userId: number,
  ) {
    for (const group of groups) {
      const updateData: any = {
        updatedAt: new Date(),
        id_user: userId,
      };

      // Manejar observaciones
      if (group.observation !== undefined) {
        updateData.observation = group.observation;
      }

      // === ACTUALIZAR AMOUNT SI SE PROPORCIONA ===
      if (group.amount) {
        updateData.amount = group.amount;
      }

      // Cantidad de facturación (servicio alternativo)
      if (group.amount_bill) {
        updateData.amount_bill = group.amount_bill;
      }

      // NOTA: group_hours NO se actualiza aquí porque se calcula automáticamente
      // desde las fechas de Operation_Worker mediante recalculateGroupHoursFromWorkerDates()

      let finalNumberOfHours: number | undefined = undefined;

      // Procesar billHoursDistribution (TOTAL FACTURACIÓN)
      if (group.billHoursDistribution) {
        // Calcular el total de horas de facturación
        const billTotalHours = Object.values(
          group.billHoursDistribution,
        ).reduce((acc: number, hours: number) => acc + (hours || 0), 0);

        Object.assign(updateData, {
          // billHoursDistribution va a las columnas CON prefijo FAC_ (FACTURACIÓN)
          FAC_HOD: group.billHoursDistribution.HOD ?? existingBill.FAC_HOD,
          FAC_HON: group.billHoursDistribution.HON ?? existingBill.FAC_HON,
          FAC_HED: group.billHoursDistribution.HED ?? existingBill.FAC_HED,
          FAC_HEN: group.billHoursDistribution.HEN ?? existingBill.FAC_HEN,
          FAC_HFOD: group.billHoursDistribution.HFOD ?? existingBill.FAC_HFOD,
          FAC_HFON: group.billHoursDistribution.HFON ?? existingBill.FAC_HFON,
          FAC_HFED: group.billHoursDistribution.HFED ?? existingBill.FAC_HFED,
          FAC_HFEN: group.billHoursDistribution.HFEN ?? existingBill.FAC_HFEN,
        });

        // Establecer las horas de facturación como prioritarias
        finalNumberOfHours = billTotalHours;
      }

      // Procesar paysheetHoursDistribution (NÓMINA)
      if (group.paysheetHoursDistribution) {
        Object.assign(updateData, {
          // paysheetHoursDistribution va a las columnas SIN prefijo FAC_ (NÓMINA)
          HOD: group.paysheetHoursDistribution.HOD ?? existingBill.HOD,
          HON: group.paysheetHoursDistribution.HON ?? existingBill.HON,
          HED: group.paysheetHoursDistribution.HED ?? existingBill.HED,
          HEN: group.paysheetHoursDistribution.HEN ?? existingBill.HEN,
          HFOD: group.paysheetHoursDistribution.HFOD ?? existingBill.HFOD,
          HFON: group.paysheetHoursDistribution.HFON ?? existingBill.HFON,
          HFED: group.paysheetHoursDistribution.HFED ?? existingBill.HFED,
          HFEN: group.paysheetHoursDistribution.HFEN ?? existingBill.HFEN,
        });

        // Solo usar las horas de paysheet si NO hay horas de facturación
        if (finalNumberOfHours === undefined) {
          const paysheetTotalHours = Object.values(
            group.paysheetHoursDistribution,
          ).reduce((acc: number, hours: number) => acc + (hours || 0), 0);
          finalNumberOfHours = paysheetTotalHours || finalNumberOfHours;
        }
      }

      // Aplicar el número de horas final.
      // "Cantidad" (number_of_hours) de una Bill queda, al crearla, igual a las horas
      // del grupo (group_hours, calculado desde las fechas de Operation_Worker por
      // recalculateGroupHoursFromWorkerDates) y así lo consumen los reportes
      // (Cantidad = number_of_hours × trabajadores). Al recalcular con una
      // distribución de horas NO debe pasar a ser la suma de esa distribución
      // (p. ej. 7 + 4.5 = 11.5 en vez de 13 horas del grupo). Solo si la Bill no
      // tiene group_hours se mantiene el comportamiento anterior (suma de la
      // distribución). Se lee de la BD porque existingBill puede estar desactualizado
      // si en esta misma edición se recalcularon las horas del grupo.
      if (finalNumberOfHours !== undefined) {
        const currentBill = await this.prisma.bill.findUnique({
          where: { id },
          select: { group_hours: true },
        });
        const currentGroupHours = Number(currentBill?.group_hours) || 0;
        updateData.number_of_hours =
          currentGroupHours > 0 ? currentGroupHours : finalNumberOfHours;
      }

      // console.log('Final number of hours:', finalNumberOfHours);
      // console.log('Update data for bill:', updateData);

      await this.prisma.bill.update({
        where: { id },
        data: updateData,
      });
    }
  }


  private async recalculateBillTotals(
    id: number,
    group: UpdateBillDto,
    validateOperationID: any,
    userId: number,
    id_operation: number,
    amountDb: number,
    billDb?: any,
    useCurrentTariff = false,
  ) {
    // console.log('=== NUEVO RECALCULO ===');

    let totalAmount = 0;
    let totalPaysheet = 0;
    let numberOfWorkers = 0;

    if (!group) {
      throw new ConflictException(
        'No se proporcionaron grupos para actualizar la factura.',
      );
    }

    const matchingGroupSummary = validateOperationID.workerGroups.find(
      (summary) => summary.groupId === group.id,
    );
    if (!matchingGroupSummary) {
      throw new ConflictException(
        `No se encontró el grupo con ID: ${group.id} en la operación.`,
      );
    }

    // La tarifa ya no queda amarrada a la factura: se recalcula con la que rige en la fecha de
    // inicio del grupo (su rango de vigencia), que ya viene en `tariffDetails`. Si el usuario
    // pidió la tarifa actual (solo por API) se usa la de hoy.
    if (useCurrentTariff) {
      matchingGroupSummary.tariffDetails = this.currentTariffOf(matchingGroupSummary);
    }
    this.applyTariffToGroup(matchingGroupSummary);

    // ✅ OBTENER LA DURACIÓN ACTUALIZADA DEL GRUPO DESDE LA BD
    const currentBill = await this.prisma.bill.findUnique({
      where: { id },
      select: { group_hours: true, id_group: true }
    });

    if (currentBill) {
      // console.log(`🔄 [recalculateBillTotals] Actualizando group_hours en matchingGroupSummary:`, {
      //   grupoId: currentBill.id_group,
      //   groupHoursActual: currentBill.group_hours,
      //   groupHoursAnterior: matchingGroupSummary.group_hours || 'no definido'
      // });

      // Asegurar que el matchingGroupSummary tenga la duración actualizada
      matchingGroupSummary.group_hours = Number(currentBill.group_hours) || matchingGroupSummary.group_hours || 0;
    }

    //     console.log('MATCHING GROUP SUMMARY', {
    //   groupId: matchingGroupSummary.groupId,
    //   full_tariff: matchingGroupSummary.full_tariff,
    //   tariffDetails: matchingGroupSummary.tariffDetails,
    // });

    const { totalPaysheetGroup, totalFacturationGroup } =

      await this.calculateGroupTotalsForUpdate(
        matchingGroupSummary,
        group,
        amountDb,
        billDb,
      );

    totalAmount += totalFacturationGroup;
    totalPaysheet += totalPaysheetGroup;
    numberOfWorkers +=
      matchingGroupSummary.workers?.length || group.pays.length;

    await this.updateWorkerDetails(
      id,
      group,
      matchingGroupSummary,
      totalPaysheetGroup,
      totalFacturationGroup,
      id_operation,
      amountDb,
      billDb?.amount_bill,
    );

    // ✅ CALCULAR EL week_number BASADO EN LA FECHA DEL GRUPO
    let newWeekNumber = 0;
    if (matchingGroupSummary.dateRange?.start) {
      newWeekNumber = getWeekNumber(new Date(matchingGroupSummary.dateRange.start));
    } else if (matchingGroupSummary.schedule?.dateStart) {
      newWeekNumber = getWeekNumber(new Date(matchingGroupSummary.schedule.dateStart));
    }

    // ✅ total_bill/total_paysheet son Decimal(15,3): máximo 12 dígitos enteros.
    const MAX_DECIMAL_15_3 = 999_999_999_999.999;
    const roundedTotalAmount = Math.round(totalAmount * 1000) / 1000;
    const roundedTotalPaysheet = Math.round(totalPaysheet * 1000) / 1000;

    if (
      !Number.isFinite(roundedTotalAmount) ||
      Math.abs(roundedTotalAmount) > MAX_DECIMAL_15_3 ||
      !Number.isFinite(roundedTotalPaysheet) ||
      Math.abs(roundedTotalPaysheet) > MAX_DECIMAL_15_3
    ) {
      console.error('❌ [recalculateBillTotals] Total fuera de rango, no se guarda en BD:', {
        billId: id,
        groupId: group.id,
        totalAmount,
        totalPaysheet,
        numberOfWorkers,
        group_hours: matchingGroupSummary.group_hours,
        facturation_tariff: matchingGroupSummary.facturation_tariff,
        paysheet_tariff: matchingGroupSummary.paysheet_tariff,
        workerCount: matchingGroupSummary.workerCount,
        full_tariff: matchingGroupSummary.full_tariff,
        billHoursDistribution: group.billHoursDistribution,
        paysheetHoursDistribution: group.paysheetHoursDistribution,
      });
      throw new ConflictException(
        `El total calculado para la factura ${id} es inválido (facturación: ${totalAmount}, nómina: ${totalPaysheet}). Revise las horas, tarifas y fechas del grupo antes de guardar.`,
      );
    }

    await this.prisma.bill.update({
      where: { id },
      data: {
        total_bill: roundedTotalAmount,
        total_paysheet: roundedTotalPaysheet,
        number_of_workers: numberOfWorkers,
        week_number: newWeekNumber, // ✅ ACTUALIZAR week_number
        updatedAt: new Date(),
        id_user: userId,
      },
    });

    // Solo después de un recálculo válido: la tarifa usada pasa a ser la que se muestra y
    // se guarda para esa factura (la anterior se descarta).
    await this.billTariffSnapshotService.replaceWithCurrent(
      id,
      matchingGroupSummary.tariffDetails,
    );

    await this.syncSnapshotsAfterRecalculation(id);
  }

  private async calculateGroupTotalsForUpdate(
    matchingGroupSummary: any,
    group: GroupBillDto,
    amountDb: number,
    billDb?: any,
  ) {
    let totalPaysheetGroup = 0;
    let totalFacturationGroup = 0;

    // Agrega logs para depuración
    // console.log('matchingGroupSummary:', matchingGroupSummary);
    // console.log(
    //   'matchingGroupSummary.dateRange:',
    //   matchingGroupSummary?.dateRange,
    // );
    //movio
    if (matchingGroupSummary.schedule.unit_of_measure === 'JORNAL') {
      matchingGroupSummary.paysheet_tariff =
        matchingGroupSummary.tariffDetails?.paysheet_tariff ?? 0;
      matchingGroupSummary.facturation_tariff =
        matchingGroupSummary.tariffDetails?.facturation_tariff ?? 0;
      matchingGroupSummary.agreed_hours =
        matchingGroupSummary.tariffDetails?.agreed_hours ?? 0;
      matchingGroupSummary.hours = matchingGroupSummary.tariffDetails?.hours ?? 0;
      matchingGroupSummary.workerCount =
        matchingGroupSummary.workers?.length || 0; // <-- Agrega esto

      const dateStart = matchingGroupSummary.schedule?.dateStart || new Date();

      const result = this.payrollCalculationService.processJornalGroups(
        [matchingGroupSummary],
        [group],
        dateStart,
      ).groupResults[0];

      totalPaysheetGroup = result?.payroll?.totalAmount || 0;
      totalFacturationGroup = result?.billing?.totalAmount || 0;
    } else if (
      matchingGroupSummary.schedule.unit_of_measure === 'HORAS' &&
      matchingGroupSummary.tariffDetails?.alternative_paid_service !== 'YES'
    ) {
      // AGREGAR workerCount para grupos de HORAS
      matchingGroupSummary.workerCount =
        matchingGroupSummary.workers?.length || 0;

      // console.log(`🔧 [calculateGroupTotalsForUpdate] HORAS - workerCount: ${matchingGroupSummary.workerCount}`);

      //INPORTANTE: PARA RECALCULAR LAS FECHAS SÍ ES DOMINGO O FESTIVO
      //reconstruye el dateRange para que traiga de nuevo las fechas de inicio y fin del grupo, si no las carga por defecto
      if (!matchingGroupSummary.dateRange) {
        matchingGroupSummary.dateRange = {
          start: matchingGroupSummary.schedule?.dateStart,
          end: matchingGroupSummary.schedule?.dateEnd,
        };
      }

      const result = await this.hoursCalculationService.processHoursGroups(
        matchingGroupSummary,
        group,
        billDb?.status,
      );

      // console.log('método calculateGroupTotalsForUpdate:', result);

      totalPaysheetGroup = result.totalFinalPayroll;
      totalFacturationGroup = result.totalFinalFacturation;
    } else if (
      matchingGroupSummary.tariffDetails?.alternative_paid_service === 'YES'
    ) {
      // ✅ RECONSTRUIR dateRange: matchingGroupSummary aquí viene directo de
      // validateOperationID.workerGroups (sin pasar por summarizeWorkerGroups),
      if (!matchingGroupSummary.dateRange) {
        matchingGroupSummary.dateRange = {
          start: matchingGroupSummary.schedule?.dateStart,
          end: matchingGroupSummary.schedule?.dateEnd,
        };
      }
      matchingGroupSummary.workerCount =
        matchingGroupSummary.workers?.length || 0;

      const { totalFacturation, totalPaysheet } =
        await this.calculateAlternativeServiceTotals(
          matchingGroupSummary,
          group,
          amountDb,
          billDb?.amount_bill,
        );
      totalPaysheetGroup = totalPaysheet;
      totalFacturationGroup = totalFacturation;
    } else {
      const { totalPaysheet, totalFacturation } = this.calculateQuantityTotals(
        matchingGroupSummary,
        group,
        amountDb,
      );
      totalPaysheetGroup = totalPaysheet;
      totalFacturationGroup = totalFacturation;
    }

    return { totalPaysheetGroup, totalFacturationGroup };
  }

  private async updateWorkerDetails(
    billId: number,
    group: GroupBillDto | UpdateBillDto,
    matchingGroupSummary: any,
    totalPaysheetGroup: number,
    totalFacturationGroup: number,
    operationId?: number,
    amountDb?: number,
    amountBillDb?: unknown,
  ) {
    // ✅ CORRECCIÓN: Obtener los trabajadores del grupo desde la BD si pays está vacío o mal formado
    const operationWorkers = await this.prisma.operation_Worker.findMany({
      where: {
        id_operation: operationId,
        id_group: group.id,
      },
      include: {
        worker: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });



    // ✅ Construir el array de pays correcto desde la BD y el DTO
    const validPays = operationWorkers.map(ow => {
      // Buscar si hay un pay específico en el DTO para este trabajador
      const payDto = Array.isArray(group.pays)
        ? group.pays.find((p: any) => p?.id_worker === ow.id_worker)
        : null;

      return {
        id_worker: ow.id_worker,
        pay: payDto?.pay ?? 1, // Por defecto 1 si no viene en el DTO
      };
    });


    // ✅ Iterar sobre los trabajadores reales de la BD
    for (const operationWorker of operationWorkers) {
      let billDetail = await this.prisma.billDetail.findFirst({
        where: {
          id_bill: billId,
          id_operation_worker: operationWorker.id,
        },
      });

      // Obtener el pay de este trabajador desde el array procesado
      const workerPay = validPays.find(p => p.id_worker === operationWorker.id_worker);
      const payValue = workerPay?.pay ?? 1;

      const totalWorkerPaysheet = this.calculateTotalWorker(
        totalPaysheetGroup,
        { ...group, pays: validPays }, // ✅ Usar pays procesados
        { id: operationWorker.id_worker },
        matchingGroupSummary.workers,
      );
      const totalWorkerFacturation = this.calculateTotalWorker(
        totalFacturationGroup,
        { ...group, pays: validPays }, // ✅ Usar pays procesados
        { id: operationWorker.id_worker },
        matchingGroupSummary.workers,
      );

      // USAR la función calculatePayRateForWorker en lugar de lógica manual
      const payRate = this.calculatePayRateForWorker(
        matchingGroupSummary,
        { ...group, pays: validPays }, // ✅ Usar pays procesados
        validPays,
        Number(payValue),
        // ✅ Fallback a amountDb (bill.amount real en BD): el payload de
        // "Recalcular Horas" no trae cantidad para grupos de servicio
        // alternativo y siempre manda group.amount en 0, así que simular el
        // existingBill con ese mismo 0 anulaba el fallback dentro de
        // calculatePayRateForWorker y dejaba pay_rate en 0 para todos.
        { amount: group.amount || amountDb || 0, amount_bill: amountBillDb },
      );

      // ✅ Si no existe el billDetail, crearlo
      if (!billDetail) {
        // console.log(`✅ Creando billDetail para nuevo operation_worker ${operationWorker.id}`);
        billDetail = await this.prisma.billDetail.create({
          data: {
            id_bill: billId,
            id_operation_worker: operationWorker.id,
            pay_rate: payRate,
            pay_unit: payValue,
            total_bill: totalWorkerFacturation,
            total_paysheet: totalWorkerPaysheet,
          },
        });
      } else {
        // Actualizar el billDetail existente
        await this.prisma.billDetail.update({
          where: { id: billDetail.id },
          data: {
            pay_rate: payRate,
            pay_unit: payValue,
            total_bill: totalWorkerFacturation,
            total_paysheet: totalWorkerPaysheet,
          },
        });
      }

    }
  }

  /**
   * Los snapshots acompañan a la factura: después de cada recálculo se sincronizan
   * el detalle por trabajador (BillDetailSnapshot) y las horas trabajadas
   * (BillTariffSnapshot.worked_*) con el estado actual. La tarifa congelada no se toca.
   * Nunca debe romper el recálculo: un error aquí solo se registra.
   */
  private async syncSnapshotsAfterRecalculation(billId: number) {
    try {
      await this.billDetailSnapshotService.syncForBill(billId);
      await this.billTariffSnapshotService.syncWorkedHoursFromBill(billId);
    } catch (error) {
      console.error(
        `[BillService] No se pudieron sincronizar los snapshots de la Bill ${billId}:`,
        error,
      );
    }
  }


  private async updateBillDetailsOnly(
    id: number,
    updateBillDto: UpdateBillDto,
    validateOperationID: any,
    existingBill: any,
    id_operation: number,
  ) {
    if (!updateBillDto) {
      throw new ConflictException(
        'No se proporcionaron grupos para actualizar la factura.',
      );
    }
    for (const group of [updateBillDto]) {
      const matchingGroupSummary = validateOperationID.workerGroups.find(
        (summary) => summary.groupId === group.id,
      );
      if (!matchingGroupSummary) continue;

      // ✅ Usar la tarifa congelada al momento de crear la Bill (si existe y el servicio del
      // grupo no cambió) en vez de la tarifa en vivo.
      matchingGroupSummary.tariffDetails =
        await this.billTariffSnapshotService.resolveTariffDetailsForRecalculation(
          id,
          matchingGroupSummary.tariffDetails,
        );
      this.applyTariffToGroup(matchingGroupSummary);

      const operationWorkers = await this.prisma.operation_Worker.findMany({
        where: {
          id_operation: id_operation ?? existingBill.id_operation,
          id_group: group.id,
        },
      });

      const billDetails = await this.prisma.billDetail.findMany({
        where: {
          id_bill: id,
          id_operation_worker: {
            in: operationWorkers.map((ow) => ow.id),
          },
        },
        include: {
          operationWorker: {
            include: {
              worker: {
                select: {
                  id: true,
                },
              },
            },
          },
        },
      });

      // Determinar el tipo de grupo y calcular totales
      const { totalPaysheetGroup, totalFacturationGroup } =
        await this.getExistingOrCalculateGroupTotals(
          matchingGroupSummary,
          group,
          existingBill,
          existingBill.amount,
        );

      // Construir pays actualizado para todos los trabajadores del grupo
      const groupPay = this.buildGroupPayArray(billDetails, group);

      // Actualizar detalles de cada trabajador
      await this.updateWorkersInGroup(
        id,
        operationWorkers,
        group,
        groupPay,
        matchingGroupSummary,
        totalPaysheetGroup,
        totalFacturationGroup,
        existingBill,
      );
    }

    await this.syncSnapshotsAfterRecalculation(id);
  }

  private async getExistingOrCalculateGroupTotals(
    matchingGroupSummary: any,
    group: GroupBillDto,
    existingBill: any,
    amountDb: number,
  ) {
    let totalPaysheetGroup = 0;
    let totalFacturationGroup = 0;

    const isHoursOrJornal =
      matchingGroupSummary.schedule?.unit_of_measure === 'JORNAL' ||
      matchingGroupSummary.schedule?.unit_of_measure === 'HORAS' ||
      matchingGroupSummary.schedule?.facturation_unit === 'JORNAL' ||
      matchingGroupSummary.schedule?.facturation_unit === 'HORAS';

    if (isHoursOrJornal) {
      // Usar totales existentes para grupos de horas/jornal sin recalcular
      totalPaysheetGroup = Number(existingBill.total_paysheet) || 0;
      totalFacturationGroup = Number(existingBill.total_bill) || 0;
    } else if (matchingGroupSummary.alternative_paid_service === 'YES') {
      // Recalcular para servicios alternativos
      const { totalFacturation, totalPaysheet } =
        await this.calculateAlternativeServiceTotals(
          matchingGroupSummary,
          group,
          amountDb,
          existingBill?.amount_bill,
        );
      totalPaysheetGroup = totalPaysheet;
      totalFacturationGroup = totalFacturation;
    } else {
      // Recalcular para grupos por cantidad
      const { totalPaysheet, totalFacturation } = this.calculateQuantityTotals(
        matchingGroupSummary,
        group,
        amountDb,
      );
      totalPaysheetGroup = totalPaysheet;
      totalFacturationGroup = totalFacturation;
    }

    return { totalPaysheetGroup, totalFacturationGroup };
  }

  private buildGroupPayArray(billDetails: any[], group: GroupBillDto) {
    return billDetails.map((bd) => {
      const payDto = group.pays.find(
        (x) => x.id_worker === bd.operationWorker.worker.id,
      );
      let payValueWorker = payDto?.pay ?? (bd.pay_unit || 1); // Valor por defecto si no se encuentra el pago
      if (payValueWorker === null || payValueWorker === undefined) {
        payValueWorker = 1;
      }
      return {
        id_worker: bd.operationWorker.worker.id,
        pay: Number(payValueWorker),
      };
    });
  }

  private async updateWorkersInGroup(
    billId: number,
    operationWorkers: any[],
    group: GroupBillDto,
    groupPay: any[],
    matchingGroupSummary: any,
    totalPaysheetGroup: number,
    totalFacturationGroup: number,
    existingBill: any,
  ) {
    for (const operationWorker of operationWorkers) {
      const billDetail = await this.prisma.billDetail.findFirst({
        where: {
          id_bill: billId,
          id_operation_worker: operationWorker.id,
        },
      });
      if (!billDetail) continue;

      // Buscar el pago actualizado en el DTO
      const pay = group.pays.find(
        (p) => p.id_worker === operationWorker.id_worker,
      );
      const payValue = pay?.pay ?? billDetail.pay_unit;

      // Calcular subtotales por trabajador
      const totalWorkerPaysheet = this.calculateTotalWorker(
        totalPaysheetGroup,
        { ...group, pays: groupPay },
        { id: operationWorker.id_worker },
        matchingGroupSummary.workers,
      );
      const totalWorkerFacturation = this.calculateTotalWorker(
        totalFacturationGroup,
        { ...group, pays: groupPay },
        { id: operationWorker.id_worker },
        matchingGroupSummary.workers,
      );

      if (!payValue) {
        throw new ConflictException(
          `No se encontró el pago para el trabajador con ID: ${operationWorker.id_worker}`,
        );
      }

      // Calcular pay_rate según el tipo de grupo
      let payRate = this.calculatePayRateForWorker(
        matchingGroupSummary,
        group,
        groupPay,
        Number(payValue),
        existingBill,
      );

      await this.prisma.billDetail.update({
        where: { id: billDetail.id },
        data: {
          pay_rate: payRate,
          pay_unit: payValue,
          total_bill: totalWorkerFacturation,
          total_paysheet: totalWorkerPaysheet,
        },
      });
    }
  }

  private calculatePayRateForWorker(
    matchingGroupSummary: any,
    group: GroupBillDto | UpdateBillDto,
    groupPay: any[],
    payValue: number,
    existingBill: any,
  ): number {
    // Obtener datos del tariff
    const tariffDetails = matchingGroupSummary.tariffDetails;
    const scheduleUnitOfMeasure =
      matchingGroupSummary.schedule?.unit_of_measure;

    // Detectar servicio alternativo
    const isAlternativeService =
      tariffDetails?.alternative_paid_service === 'YES';

    // Detectar grupo de cantidad (no HORAS, no JORNAL, sin servicio alternativo)
    const isQuantityGroup =
      scheduleUnitOfMeasure !== 'HORAS' &&
      scheduleUnitOfMeasure !== 'JORNAL' &&
      !isAlternativeService &&
      !tariffDetails?.facturationUnit;

    // Detectar grupo de horas simples (HORAS sin servicio alternativo)
    const isSimpleHoursGroup =
      scheduleUnitOfMeasure === 'HORAS' && !isAlternativeService;

    // Detectar grupo jornal (JORNAL sin servicio alternativo)
    const isJornalGroup =
      scheduleUnitOfMeasure === 'JORNAL' && !isAlternativeService;

    if (isAlternativeService) {
      const facturationUnit =
        tariffDetails?.facturationUnit?.name ||
        matchingGroupSummary.facturation_unit ||
        scheduleUnitOfMeasure;

      if (facturationUnit !== 'HORAS' && facturationUnit !== 'JORNAL') {
        const totalUnitPays = groupPay.reduce(
          (sum, p) => sum + (Number(p.pay) || 0),
          0,
        );
        const safeAmount = this.resolveAlternativePayRateAmount(
          scheduleUnitOfMeasure,
          group,
          existingBill?.amount,
          existingBill?.amount_bill,
        );
        const safeTotalUnidades = Number(totalUnitPays) || 1;
        const safePayValue =
          payValue !== null && payValue !== undefined ? Number(payValue) : 1;
        const result = (safeAmount / safeTotalUnidades) * safePayValue;

        return result;
      } else {
        // Para servicios alternativos con HORAS/JORNAL, usar payValue directamente

        return payValue;
      }
    } else if (isQuantityGroup) {
      const totalUnidades = groupPay.reduce((sum, p) => sum + (Number(p.pay) || 0), 0);
      const safeAmount =
        Number(group.amount) || Number(existingBill?.amount) || 0;
      const safeTotalUnidades = Number(totalUnidades) || 1;
      const safePayValue =
        payValue !== null && payValue !== undefined ? Number(payValue) : 1;
      const result = (safeAmount / safeTotalUnidades) * safePayValue;
      return result;
    } else if (isSimpleHoursGroup || isJornalGroup) {
      // Para grupos de HORAS y JORNAL simples, pay_rate = payValue
      return payValue;
    }

    // Fallback: retornar payValue
    return payValue;
  }

  /**
   * Recalcula el op_duration de una operación sumando todos los group_hours de sus bills
   * @param id_operation ID de la operación
   * @param id_group ID del grupo que se modificó (opcional, solo para logs)
   */
  private async recalculateOpDuration(id_operation: number, id_group?: string) {
    // console.log(`[BillService] 🔄 Recalculando op_duration para operación ${id_operation}`);

    try {
      // Obtener todas las bills de la operación con sus group_hours
      const bills = await this.prisma.bill.findMany({
        where: {
          id_operation: id_operation,
        },
        select: {
          id_group: true,
          group_hours: true,
        },
      });

      // console.log(`[BillService] 📊 Se encontraron ${bills.length} bills para la operación`);

      // Sumar todos los group_hours de los grupos
      const totalOpDuration = bills.reduce((sum, bill) => {
        const groupHours = Number(bill.group_hours) || 0;
        // console.log(`[BillService]   - Grupo ${bill.id_group}: ${groupHours} horas`);
        return sum + groupHours;
      }, 0);

      // console.log(`[BillService] ✅ Nuevo op_duration calculado: ${totalOpDuration} horas`);

      // Actualizar el op_duration en la tabla Operation
      await this.prisma.operation.update({
        where: { id: id_operation },
        data: {
          op_duration: totalOpDuration,
        },
      });

      // console.log(`[BillService] ✅ op_duration actualizado en la operación ${id_operation}`);

    } catch (error) {
      console.error(`[BillService] ❌ Error recalculando op_duration:`, error);
      throw new ConflictException(`Error al recalcular la duración de la operación: ${(error as Error).message}`);
    }
  }

  /**
   * Recalcula el group_hours de un grupo específico basándose en las fechas de los Operation_Worker
   * Esta función debe ser llamada cuando se actualizan las fechas de los trabajadores de un grupo
   * @param id_operation ID de la operación
   * @param id_group ID del grupo
   * @returns El group_hours calculado
   */
  async recalculateGroupHoursFromWorkerDates(
    id_operation: number,
    id_group: string
  ): Promise<number> {
    // console.log(`[BillService] 🔄 Recalculando group_hours para grupo ${id_group} de operación ${id_operation}`);

    try {
      // Obtener todos los trabajadores del grupo
      const workers = await this.prisma.operation_Worker.findMany({
        where: {
          id_operation,
          id_group: String(id_group),
        },
        select: {
          id: true,
          dateStart: true,
          timeStart: true,
          dateEnd: true,
          timeEnd: true,
        },
      });

      if (workers.length === 0) {
        console.warn(`[BillService] ⚠️ No se encontraron trabajadores para el grupo ${id_group}`);
        return 0;
      }

      // console.log(`[BillService] 📊 Calculando duración promedio de ${workers.length} trabajadores`);

      // Calcular la duración promedio de los trabajadores del grupo
      let totalHoras = 0;
      let count = 0;

      for (const worker of workers) {
        if (worker.dateStart && worker.timeStart && worker.dateEnd && worker.timeEnd) {
          let startDate = new Date(worker.dateStart);
          const [sh, sm] = worker.timeStart.split(':').map(Number);
          startDate.setHours(sh, sm, 0, 0);

          let endDate = new Date(worker.dateEnd);
          const [eh, em] = worker.timeEnd.split(':').map(Number);
          endDate.setHours(eh, em, 0, 0);

          // ✅ Detectar y corregir fechas invertidas
          if (startDate > endDate) {
            console.warn(`[BillService] ⚠️ Fechas invertidas detectadas para worker ${worker.id}, intercambiando...`);
            [startDate, endDate] = [endDate, startDate];
          }

          const diff = (endDate.getTime() - startDate.getTime()) / 3_600_000; // Convertir a horas

          if (diff > 0) {
            totalHoras += diff;
            count++;
            // console.log(`[BillService]   - Worker ${worker.id}: ${diff.toFixed(2)} horas`);
          }
        }
      }

      const groupHours = count > 0 ? Math.round((totalHoras / count) * 100) / 100 : 0;
      // console.log(`[BillService] ✅ group_hours calculado: ${groupHours} horas (promedio de ${count} trabajadores)`);

      // Actualizar el bill del grupo con el nuevo group_hours
      const bill = await this.prisma.bill.findFirst({
        where: {
          id_operation,
          id_group: String(id_group),
        },
      });

      if (bill) {
        // console.log(`[BillService] 📝 Actualizando Bill ${bill.id} con group_hours: ${groupHours}`);

        // ✅ CALCULAR EL week_number BASADO EN LA FECHA DEL GRUPO
        let newWeekNumber = bill.week_number; // Mantener el valor actual por defecto
        if (workers.length > 0 && workers[0].dateStart) {
          newWeekNumber = getWeekNumber(new Date(workers[0].dateStart));
          // console.log(`[BillService] 📅 Nuevo week_number calculado: ${newWeekNumber}`);
        }

        const updatedBill = await this.prisma.bill.update({
          where: { id: bill.id },
          data: {
            group_hours: groupHours,
            number_of_hours: groupHours, // ✅ TAMBIÉN ACTUALIZAR number_of_hours
            week_number: newWeekNumber, // ✅ TAMBIÉN ACTUALIZAR week_number
          },
        });

        // console.log(`[BillService] ✅ Bill ${bill.id} actualizado. Nuevo valor: ${updatedBill.group_hours}, number_of_hours: ${updatedBill.number_of_hours}, week_number: ${updatedBill.week_number}`);

        // Recalcular op_duration de toda la operación
        await this.recalculateOpDuration(id_operation, id_group);

        // ✅ FORZAR RECÁLCULO COMPLETO cuando cambian las horas del grupo
        // Esto asegura que se recalculen compensatorio, totales de facturación y nómina
        try {
          // console.log(`[BillService] 🔄 Forzando recálculo completo para Bill ${bill.id} tras cambio de horas`);

          // Obtener la información actualizada de la operación
          const validateOperationID = await this.validateOperation(id_operation);

          if (validateOperationID['status'] !== 404) {
            // Obtener los detalles actuales de la factura para los pays
            const billDetails = await this.prisma.billDetail.findMany({
              where: { id_bill: bill.id },
              include: {
                operationWorker: {
                  include: { worker: true },
                },
              },
            });

            // Preparar UpdateBillDto para forzar recálculo
            const updateBillDto: UpdateBillDto = {
              id: String(id_group),
              amount: Number(bill.amount) || 0, // ✅ USAR AMOUNT DE LA BD
              amount_bill:
                bill.amount_bill !== null && bill.amount_bill !== undefined
                  ? Number(bill.amount_bill)
                  : undefined,
              group_hours: new Decimal(groupHours.toString()),
              billHoursDistribution: {
                HOD: Number(bill.HOD) || 0,
                HON: Number(bill.HON) || 0,
                HED: Number(bill.HED) || 0,
                HEN: Number(bill.HEN) || 0,  
                HFOD: Number(bill.HFOD) || 0,
                HFON: Number(bill.HFON) || 0,
                HFED: Number(bill.HFED) || 0,
                HFEN: Number(bill.HFEN) || 0,
              },
              paysheetHoursDistribution: {
                HOD: Number(bill.HOD) || 0,
                HON: Number(bill.HON) || 0,
                HED: Number(bill.HED) || 0,
                HEN: Number(bill.HEN) || 0,
                HFOD: Number(bill.HFOD) || 0,
                HFON: Number(bill.HFON) || 0,
                HFED: Number(bill.HFED) || 0,
                HFEN: Number(bill.HFEN) || 0,
              },
              pays: billDetails.map(detail => ({
                id_worker: detail.operationWorker.worker.id,
                pay: Number(detail.pay_unit) || 1,
              })),
            };

            // // Llamar directamente a recalculateBillTotals
            // await this.recalculateBillTotals(
            //   bill.id,
            //   updateBillDto,
            //   validateOperationID,
            //   bill.id_user,
            //   id_operation,
            //   Number(bill.amount),
            //   bill,
            // );

            // console.log(`[BillService] ✅ Recálculo completo finalizado para Bill ${bill.id}`);
          }
        } catch (error) {
          console.error(`[BillService] ❌ Error en recálculo completo:`, error);
          // No lanzar error para no bloquear la actualización básica
        }
      } else {
        console.warn(`[BillService] ⚠️ No se encontró bill para el grupo ${id_group}`);
      }

      return groupHours;
    } catch (error) {
      console.error(`[BillService] ❌ Error recalculando group_hours:`, error);
      throw new ConflictException(`Error al recalcular las horas del grupo: ${(error as Error).message}`);
    }
  }

  /**
   * Recalcula dateStart/timeStrat/dateEnd/timeEnd y op_duration de la Operation
   * a partir del mínimo inicio y el máximo fin entre TODOS los grupos
   * (Operation_Worker) de la operación. Debe llamarse cada vez que se editen
   * las fechas/horas de un grupo (p. ej. desde el reporte de facturación),
   * para que la Operation nunca quede con fechas desactualizadas frente a
   * sus grupos.
   */
  private async recalculateOperationDatesFromWorkers(
    id_operation: number,
  ): Promise<void> {
    try {
      const workers = await this.prisma.operation_Worker.findMany({
        where: {
          id_operation,
          id_worker: { not: -1 },
          dateStart: { not: null },
          timeStart: { not: null },
          dateEnd: { not: null },
          timeEnd: { not: null },
        },
        select: {
          dateStart: true,
          timeStart: true,
          dateEnd: true,
          timeEnd: true,
        },
      });

      if (workers.length === 0) return;

      let earliestStartMs: number | null = null;
      let earliestStart: { date: Date; time: string } | null = null;
      let latestEndMs: number | null = null;
      let latestEnd: { date: Date; time: string } | null = null;

      for (const worker of workers) {
        if (!worker.dateStart || !worker.timeStart || !worker.dateEnd || !worker.timeEnd) continue;

        const [sh, sm] = worker.timeStart.split(':').map(Number);
        const startDateTime = new Date(worker.dateStart);
        startDateTime.setHours(sh, sm, 0, 0);

        const [eh, em] = worker.timeEnd.split(':').map(Number);
        const endDateTime = new Date(worker.dateEnd);
        endDateTime.setHours(eh, em, 0, 0);

        if (earliestStartMs === null || startDateTime.getTime() < earliestStartMs) {
          earliestStartMs = startDateTime.getTime();
          earliestStart = { date: worker.dateStart, time: worker.timeStart };
        }

        if (latestEndMs === null || endDateTime.getTime() > latestEndMs) {
          latestEndMs = endDateTime.getTime();
          latestEnd = { date: worker.dateEnd, time: worker.timeEnd };
        }
      }

      if (!earliestStart || !latestEnd || earliestStartMs === null || latestEndMs === null) return;

      const durationHours = Math.max(
        0,
        Math.round(((latestEndMs - earliestStartMs) / 3_600_000) * 100) / 100,
      );

      await this.prisma.operation.update({
        where: { id: id_operation },
        data: {
          dateStart: earliestStart.date,
          timeStrat: earliestStart.time,
          dateEnd: latestEnd.date,
          timeEnd: latestEnd.time,
          op_duration: durationHours,
        },
      });
    } catch (error) {
      console.error(`[BillService] ❌ Error recalculando fechas de la operación ${id_operation}:`, error);
      // No lanzar error para no bloquear la actualización de la Bill
    }
  }

  /**
   * Obtiene las fechas del grupo desde los operation_worker
   */
  private async getGroupDatesFromOperationWorkers(
    operationId: number,
    groupId: string | null,
  ): Promise<{
    dateStart?: Date;
    timeStart?: string;
    dateEnd?: Date;
    timeEnd?: string;
  }> {
    if (!groupId) return {};

    try {
      // Obtener el primer operation_worker del grupo para obtener las fechas representativas
      const operationWorker = await this.prisma.operation_Worker.findFirst({
        where: {
          id_operation: operationId,
          id_group: String(groupId),
        },
        select: {
          dateStart: true,
          timeStart: true,
          dateEnd: true,
          timeEnd: true,
        },
      });

      if (!operationWorker) return {};

      return {
        dateStart: operationWorker.dateStart || undefined,
        timeStart: operationWorker.timeStart || undefined,
        dateEnd: operationWorker.dateEnd || undefined,
        timeEnd: operationWorker.timeEnd || undefined,
      };
    } catch (error) {
      console.error('[BillService] Error obteniendo fechas del grupo:', error);
      return {};
    }
  }

  /**
   * Actualiza las fechas de todos los operation_worker de un grupo específico
   */
  private async updateOperationWorkerDates(
    operationId: number,
    groupId: string,
    dateStart?: Date,
    timeStart?: string,
    dateEnd?: Date,
    timeEnd?: string,
  ): Promise<void> {
    try {
      // console.log(`[BillService] 🔧 Actualizando fechas de operation_worker para grupo ${groupId}`);
      // console.log('Fechas proporcionadas:', { dateStart, timeStart, dateEnd, timeEnd });

      // Obtener todos los operation_worker del grupo
      const operationWorkers = await this.prisma.operation_Worker.findMany({
        where: {
          id_operation: operationId,
          id_group: String(groupId),
        },
      });

      // console.log(`[BillService] 👥 Encontrados ${operationWorkers.length} trabajadores en el grupo`);

      if (operationWorkers.length === 0) {
        // console.warn(`[BillService] ⚠️ No se encontraron trabajadores para el grupo ${groupId}`);
        return;
      }

      // Preparar los datos a actualizar
      const updateData: any = {};

      if (dateStart) {
        updateData.dateStart = dateStart;
        // console.log(`[BillService] 📅 Actualizando dateStart a: ${dateStart.toISOString()}`);
      }

      if (timeStart) {
        updateData.timeStart = timeStart;
        // console.log(`[BillService] ⏰ Actualizando timeStart a: ${timeStart}`);
      }

      if (dateEnd) {
        updateData.dateEnd = dateEnd;
        // console.log(`[BillService] 📅 Actualizando dateEnd a: ${dateEnd.toISOString()}`);
      }

      if (timeEnd) {
        updateData.timeEnd = timeEnd;
        // console.log(`[BillService] ⏰ Actualizando timeEnd a: ${timeEnd}`);
      }

      if (Object.keys(updateData).length === 0) {
        // console.log(`[BillService] ℹ️ No hay campos de fecha para actualizar`);
        return;
      }

      // Actualizar todos los operation_worker del grupo
      const result = await this.prisma.operation_Worker.updateMany({
        where: {
          id_operation: operationId,
          id_group: String(groupId),
        },
        data: updateData,
      });

      // console.log(`[BillService] ✅ Actualizados ${result.count} trabajadores del grupo ${groupId}`);

      // Calcular nueva duración basada en las fechas actualizadas
      if (dateStart && timeStart && dateEnd && timeEnd) {
        const startDateTime = new Date(dateStart);
        const [startHour, startMinute] = timeStart.split(':').map(Number);
        startDateTime.setHours(startHour, startMinute, 0, 0);

        const endDateTime = new Date(dateEnd);
        const [endHour, endMinute] = timeEnd.split(':').map(Number);
        endDateTime.setHours(endHour, endMinute, 0, 0);

        // Corregir fechas invertidas si es necesario
        if (startDateTime > endDateTime) {
          console.warn(`[BillService] ⚠️ Fechas invertidas detectadas, intercambiando...`);
          [startDateTime.setTime(endDateTime.getTime()), endDateTime.setTime(startDateTime.getTime())];
        }

        const durationHours = (endDateTime.getTime() - startDateTime.getTime()) / 3_600_000;
        // console.log(`[BillService] 📊 Nueva duración calculada: ${durationHours.toFixed(2)} horas`);
      }

    } catch (error) {
      console.error(`[BillService] ❌ Error actualizando fechas del grupo ${groupId}:`, error);
      throw new ConflictException(`Error al actualizar las fechas del grupo: ${(error as Error).message}`);
    }
  }

  async remove(id: number) {
    return await this.prisma.bill.delete({
      where: { id },
    });
  }

  /**
   * Completa automáticamente una operación después de generar facturas
   * Encuentra la fecha de finalización más reciente de todos los grupos
   */
  private async completeOperationAfterBillCreation(operationId: number) {
    try {
      // console.log(`[BillService] 🎯 Completando operación ${operationId} después de generar facturas...`);

      // 1. Verificar si todos los grupos tienen fecha de finalización
      const allGroupsCompleted = await this.areAllGroupsCompleted(operationId);

      if (!allGroupsCompleted) {
        // console.log(`[BillService] ⏳ Operación ${operationId}: No todos los grupos están completados aún`);
        return;
      }

      // 1.5. Verificar que todas las bills estén ACTIVAS
      // const pendingBills = await this.prisma.bill.count({
      //   where: {
      //     id_operation: operationId,
      //     status: {
      //       not: BillStatus.ACTIVE,
      //     },
      //   },
      // });

      // if (pendingBills > 0) {
      //   return;
      // }
      // 1.5. Determinar si la operación es especial (TODOS los grupos deben usar
      // un servicio especial; ver comentario en create()).
      const isSpecialOperation = await this.isOperationFullySpecial(operationId);

      const operationStatus =
        isSpecialOperation
          ? StatusOperation.TO_APPROVED
          : StatusOperation.COMPLETED;

      // console.log(`[BillService] ✅ Operación ${operationId}: Todos los grupos completados, procediendo a completar operación...`);

      // 2. Encontrar la fecha más reciente de finalización
      const latestEndDateTime = await this.getLatestGroupEndDateTime(operationId);

      if (!latestEndDateTime) {
        // console.log(`[BillService] ❌ No se pudo determinar fecha de finalización para operación ${operationId}`);
        return;
      }

      // console.log(`[BillService] 📅 Fecha de finalización más reciente: ${latestEndDateTime.date.toISOString()} ${latestEndDateTime.time}`);

      // 3. Calcular op_duration total
      const opDuration = await this.calculateOperationDuration(operationId, latestEndDateTime);

      // 4. Actualizar operación a COMPLETED con fechas y duración
      await this.prisma.operation.update({
        where: { id: operationId },
        data: {
          // status: 'COMPLETED',
          status: operationStatus,
          dateEnd: latestEndDateTime.date,
          timeEnd: latestEndDateTime.time,
          op_duration: opDuration
        }
      });
      // Si la operación es especial, generar el token y el link
      if (operationStatus === StatusOperation.TO_APPROVED) {
        await this.operationService.createConfirmation(operationId);
      }

      // 5. Liberar trabajadores
      await this.releaseOperationWorkers(operationId);

      // console.log(`[BillService] 🎉 Operación ${operationId} completada exitosamente con duración ${opDuration} horas`);

    } catch (error) {
      console.error(`[BillService] ❌ Error completando operación ${operationId}:`, error);
      // No lanzar error para no interrumpir la creación de facturas
    }
  }

  private async areAllGroupsCompleted(
    operationId: number,
  ): Promise<boolean> {

    const operationGroups =
      await this.prisma.operation_Worker.findMany({
        where: {
          id_operation: operationId,
          id_worker: { not: -1 },
          id_group: { not: null },
        },
        select: {
          id_group: true,
        },
        distinct: ['id_group'],
      });

    const billGroups =
      await this.prisma.bill.findMany({
        where: {
          id_operation: operationId,
          id_group: { not: null },
        },
        select: {
          id_group: true,
        },
        distinct: ['id_group'],
      });

    const billGroupIds = new Set(
      billGroups.map(g => String(g.id_group))
    );

    const missingGroups = operationGroups
      .map(g => String(g.id_group))
      .filter(groupId => !billGroupIds.has(groupId));

    return missingGroups.length === 0;
  }
  /**
   * Encuentra la fecha y hora más reciente de finalización de todos los grupos
   */
  private async getLatestGroupEndDateTime(operationId: number): Promise<{ date: Date, time: string } | null> {
    const workers = await this.prisma.operation_Worker.findMany({
      where: {
        id_operation: operationId,
        dateEnd: { not: null },
        timeEnd: { not: null }
      },
      select: {
        dateEnd: true,
        timeEnd: true
      }
    });

    if (workers.length === 0) return null;

    let latestDateTime: Date | null = null;
    let latestResult: { date: Date, time: string } | null = null;

    for (const worker of workers) {
      if (!worker.dateEnd || !worker.timeEnd) continue;

      const [hours, minutes] = worker.timeEnd.split(':').map(Number);
      const dateTime = new Date(worker.dateEnd);
      dateTime.setHours(hours, minutes, 0, 0);

      if (!latestDateTime || dateTime > latestDateTime) {
        latestDateTime = dateTime;
        latestResult = {
          date: worker.dateEnd,
          time: worker.timeEnd
        };
      }
    }

    return latestResult;
  }

  /**
   * Calcula la duración total de la operación
   */
  private async calculateOperationDuration(operationId: number, latestEndDateTime: { date: Date, time: string }): Promise<number> {
    const operation = await this.prisma.operation.findUnique({
      where: { id: operationId },
      select: {
        dateStart: true,
        timeStrat: true
      }
    });

    if (!operation || !operation.dateStart || !operation.timeStrat) {
      return 0;
    }

    // Crear fecha de inicio
    const [startHours, startMinutes] = operation.timeStrat.split(':').map(Number);
    const startDateTime = new Date(operation.dateStart);
    startDateTime.setHours(startHours, startMinutes, 0, 0);

    // Crear fecha de fin
    const [endHours, endMinutes] = latestEndDateTime.time.split(':').map(Number);
    const endDateTime = new Date(latestEndDateTime.date);
    endDateTime.setHours(endHours, endMinutes, 0, 0);

    // Calcular duración en horas
    const durationMs = endDateTime.getTime() - startDateTime.getTime();
    const durationHours = durationMs / (1000 * 60 * 60);

    return Math.max(0, Math.round(durationHours * 100) / 100); // 2 decimales, mínimo 0
  }

  /**
   * Libera todos los trabajadores de una operación
   */
  private async releaseOperationWorkers(operationId: number) {
    const workers = await this.prisma.operation_Worker.findMany({
      where: { id_operation: operationId },
      select: { id_worker: true }
    });

    const workerIds = workers.map(w => w.id_worker);

    if (workerIds.length > 0) {
      await this.prisma.worker.updateMany({
        where: {
          id: { in: workerIds }
        },
        data: {
          status: 'AVALIABLE'
        }
      });

      // console.log(`[BillService] 🔓 ${workerIds.length} trabajadores liberados de la operación ${operationId}`);
    }
  }

  // ========================================
  // MÉTODOS DE PAGINACIÓN SIN POOL
  // ========================================

  /**
   * Encuentra todas las bills con límite para evitar sobrecarga
   * @param limit - Número máximo de registros a retornar (máximo 50)
   * @param id_site - ID del sitio (opcional)
   * @param id_subsite - ID del subsitio (opcional)
   */
  async findAllLimited(limit: number = 20, id_site?: number, id_subsite?: number | null) {
    // Limitar el máximo a 50 para evitar sobrecarga
    const safeLimit = Math.min(limit, 50);

    const whereClause: any = {};

    if (id_site) {
      whereClause.operation = {
        id_site: id_site,
      };
    }

    if (typeof id_subsite === 'number' && !isNaN(id_subsite)) {
      whereClause.operation = {
        ...(whereClause.operation || {}),
        id_subsite: id_subsite,
      };
    }

    const bills = await this.prisma.bill.findMany({
      where: whereClause,
      include: {
        user: {
          select: {
            id: true,
            name: true,
          },
        },
        operation: {
          select: {
            id: true,
            dateStart: true,
            dateEnd: true,
            timeStrat: true,
            timeEnd: true,
            op_duration: true,
            motorShip: true,
            clientProgramming: {
              select: {
                id: true,
                service_request: true
              },
            },
            client: {
              select: {
                id: true,
                name: true,
              },
            },
            jobArea: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
        billDetails: {
          include: {
            operationWorker: {
              select: {
                id: true,
                id_operation: true,
                id_worker: true,
                id_group: true,
                dateStart: true,
                dateEnd: true,
                timeStart: true,
                timeEnd: true,
                id_task: true,
                id_subtask: true,
                id_tariff: true,
                worker: {
                  select: {
                    id: true,
                    name: true,
                    dni: true,
                  },
                },
                tariff: {
                  include: {
                    subTask: {
                      select: {
                        id: true,
                        name: true,
                        code: true,
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: safeLimit, // Limitar número de resultados
    });
    await this.billTariffSnapshotService.applyFrozenTariffs(bills);

    // Procesar solo las bills obtenidas (máximo 50)
    const sundayHoursConfig = await this.configurationService.findOneByName('HORAS_SEMANALES_DOMINGO');
    const weekHoursConfig = await this.configurationService.findOneByName('HORAS_SEMANALES');

    const billsWithCompensatory = await Promise.all(
      bills.map(async (bill) => {
        const compensatory = await this.calculateCompensatoryForBill(
          bill,
          sundayHoursConfig,
          weekHoursConfig
        );

        // const groupDates = await this.getGroupDatesFromOperationWorkers(
        //   bill.id_operation,
        //   bill.id_group,
        // );
        const operationWorker =
          bill.billDetails?.[0]?.operationWorker;

        return {
          ...bill,
          op_duration: bill.operation?.op_duration,
          compensatory,

          dateStart_group:
            operationWorker?.dateStart,

          timeStart_group:
            operationWorker?.timeStart,

          dateEnd_group:
            operationWorker?.dateEnd,

          timeEnd_group:
            operationWorker?.timeEnd,
        };



        // return {
        //   ...bill,
        //   op_duration: bill.operation?.op_duration,
        //   compensatory,
        //   dateStart_group: groupDates.dateStart,
        //   timeStart_group: groupDates.timeStart,
        //   dateEnd_group: groupDates.dateEnd,
        //   timeEnd_group: groupDates.timeEnd,
        // };
      }),
    );

    return billsWithCompensatory;
  }

  /**
   * Encuentra bills con paginación basada en cursor para mejor rendimiento
   * @param cursor - Cursor para paginación (ID de la última bill)
   * @param limit - Número de registros por página
   * @param id_site - ID del sitio (opcional)
   * @param id_subsite - ID del subsitio (opcional)
   */
  async findAllPaginated(cursor?: string, limit: number = 20, id_site?: number, id_subsite?: number | null) {
    const safeLimit = Math.min(limit, 50);

    const whereClause: any = {};

    // Aplicar filtros de sitio y subsitio
    if (id_site) {
      whereClause.operation = {
        id_site: id_site,
      };
    }

    if (typeof id_subsite === 'number' && !isNaN(id_subsite)) {
      whereClause.operation = {
        ...(whereClause.operation || {}),
        id_subsite: id_subsite,
      };
    }

    // Aplicar cursor para paginación
    if (cursor) {
      const decodedCursor = parseInt(cursor);
      if (!isNaN(decodedCursor)) {
        whereClause.id = {
          lt: decodedCursor
        };
      }
    }

    const bills = await this.prisma.bill.findMany({
      where: whereClause,
      include: {
        user: {
          select: {
            id: true,
            name: true,
          },
        },
        operation: {
          select: {
            id: true,
            dateStart: true,
            dateEnd: true,
            timeStrat: true,
            timeEnd: true,
            op_duration: true,
            motorShip: true,
            clientProgramming: {
              select: {
                id: true,
                service_request: true
              },
            },
            client: {
              select: {
                id: true,
                name: true,
              },
            },
            jobArea: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
        billDetails: {
          include: {
            operationWorker: {
              select: {
                id: true,
                id_operation: true,
                id_worker: true,
                id_group: true,
                dateStart: true,
                dateEnd: true,
                timeStart: true,
                timeEnd: true,
                id_task: true,
                id_subtask: true,
                id_tariff: true,
                worker: {
                  select: {
                    id: true,
                    name: true,
                    dni: true,
                  },
                },
                tariff: {
                  include: {
                    subTask: {
                      select: {
                        id: true,
                        name: true,
                        code: true,
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      orderBy: { id: 'desc' }, // Ordenar por ID para cursor consistente
      take: safeLimit + 1, // Tomar uno extra para saber si hay más páginas
    });
    await this.billTariffSnapshotService.applyFrozenTariffs(bills);

    // Determinar si hay más páginas
    const hasNextPage = bills.length > safeLimit;
    const resultBills = hasNextPage ? bills.slice(0, -1) : bills;

    // Calcular cursor para siguiente página
    const nextCursor = hasNextPage ? resultBills[resultBills.length - 1]?.id.toString() : null;

    // Procesar bills con compensatory
    const sundayHoursConfig = await this.configurationService.findOneByName('HORAS_SEMANALES_DOMINGO');
    const weekHoursConfig = await this.configurationService.findOneByName('HORAS_SEMANALES');

    const billsWithCompensatory = await Promise.all(
      resultBills.map(async (bill) => {
        const compensatory = await this.calculateCompensatoryForBill(
          bill,
          sundayHoursConfig,
          weekHoursConfig
        );

        const operationWorker =
          bill.billDetails?.[0]?.operationWorker;

        return {
          ...bill,
          op_duration: bill.operation?.op_duration,
          compensatory,

          dateStart_group:
            operationWorker?.dateStart,

          timeStart_group:
            operationWorker?.timeStart,

          dateEnd_group:
            operationWorker?.dateEnd,

          timeEnd_group:
            operationWorker?.timeEnd,
        };

        // const groupDates = await this.getGroupDatesFromOperationWorkers(
        //   bill.id_operation,
        //   bill.id_group,
        // );

        // return {
        //   ...bill,
        //   op_duration: bill.operation?.op_duration,
        //   compensatory,
        //   dateStart_group: groupDates.dateStart,
        //   timeStart_group: groupDates.timeStart,
        //   dateEnd_group: groupDates.dateEnd,
        //   timeEnd_group: groupDates.timeEnd,
        // };
      }),
    );

    return {
      data: billsWithCompensatory,
      hasNextPage,
      nextCursor,
      count: resultBills.length
    };
  }

  /**
   * Cuenta el total de bills sin cargar toda la data
   */
  async countAll(id_site?: number, id_subsite?: number | null): Promise<number> {
    const whereClause: any = {};

    if (id_site) {
      whereClause.operation = {
        id_site: id_site,
      };
    }

    if (typeof id_subsite === 'number' && !isNaN(id_subsite)) {
      whereClause.operation = {
        ...(whereClause.operation || {}),
        id_subsite: id_subsite,
      };
    }

    return await this.prisma.bill.count({
      where: whereClause
    });
  }

  /**
   * Obtiene Bills paginadas con filtros específicos del frontend
   * @param filters Filtros de búsqueda, área, estado, fechas y paginación
   */
  async findAllPaginatedWithFilters(filters: FilterBillDto & { siteId?: number, subsiteId?: number }) {
    try {
      const {
        search,
        jobAreaId,
        status,
        dateStart,
        dateEnd,
        page = 1,
        limit = 20,
        siteId,
        subsiteId
      } = filters;

      // Construir cláusula WHERE
      const whereClause: any = {};

      // Filtros de sitio y subsitio (desde token)
      if (siteId) {
        whereClause.operation = {
          id_site: siteId,
        };
      }

      if (typeof subsiteId === 'number' && !isNaN(subsiteId)) {
        whereClause.operation = {
          ...(whereClause.operation || {}),
          id_subsite: subsiteId,
        };
      }

      // Filtro por área
      if (jobAreaId) {
        whereClause.operation = {
          ...(whereClause.operation || {}),
          jobArea: {
            id: jobAreaId
          }
        };
      }

      // Filtro por estado
      if (status) {
        whereClause.status = status;
      }

      // Filtro por rango de fechas
      if (dateStart && dateEnd) {
        whereClause.operation = {
          ...(whereClause.operation || {}),
          dateStart: {
            gte: new Date(dateStart),
            lte: new Date(dateEnd)
          }
        };
      } else if (dateStart) {
        whereClause.operation = {
          ...(whereClause.operation || {}),
          dateStart: {
            gte: new Date(dateStart)
          }
        };
      } else if (dateEnd) {
        whereClause.operation = {
          ...(whereClause.operation || {}),
          dateStart: {
            lte: new Date(dateEnd)
          }
        };
      }

      // Filtro por búsqueda de texto - OPTIMIZADO PARA BUSCAR EN TODOS LOS REGISTROS
      if (search) {
        // console.log(`[Bill Search] Iniciando búsqueda en todos los registros por: "${search}"`);

        const searchAsNumber = parseInt(search);
        const isNumericSearch = !isNaN(searchAsNumber);

        const searchConditions: any[] = [];

        if (isNumericSearch) {
          // Buscar por ID de operación
          searchConditions.push({
            operation: {
              id: searchAsNumber
            }
          });
        }

        // Siempre buscar en texto (código, subservicio, cliente)
        searchConditions.push({
          operation: {
            OR: [
              {
                client: {
                  name: { contains: search, mode: 'insensitive' }
                }
              },
              {
                jobArea: {
                  name: { contains: search, mode: 'insensitive' }
                }
              }
            ]
          }
        });

        // Buscar en billDetails -> operationWorker -> tariff (código y subservicio)
        searchConditions.push({
          billDetails: {
            some: {
              operationWorker: {
                tariff: {
                  OR: [
                    { code: { contains: search, mode: 'insensitive' } },
                    { subTask: { name: { contains: search, mode: 'insensitive' } } }
                  ]
                }
              }
            }
          }
        });

        // Buscar por código de grupo (columna "Grupo")
        const groupCondition = await this.buildGroupCodeCondition(search);
        if (groupCondition) searchConditions.push(groupCondition);

        // Combinar condiciones de búsqueda con OR
        if (Object.keys(whereClause).length > 0) {
          // Si ya hay otros filtros, agregar la búsqueda como condición adicional
          whereClause.AND = whereClause.AND || [];
          whereClause.AND.push({
            OR: searchConditions
          });
        } else {
          // Si no hay otros filtros, usar solo la búsqueda
          whereClause.OR = searchConditions;
        }

        // console.log(`[Bill Search] Configuración de búsqueda establecida para todos los registros`);
      }

      // Configuración de paginación
      const pageNumber = Math.max(1, page);
      const itemsPerPage = Math.min(100, Math.max(1, limit));
      const skip = (pageNumber - 1) * itemsPerPage;

      // PRIMERO: Aplicar todos los filtros para obtener el total correcto
      // Esto busca en TODOS los registros disponibles que coincidan con los filtros
      // console.log(`[Bill Pagination] 🔍 BÚSQUEDA EN TODOS LOS REGISTROS DISPONIBLES`);
      // console.log(`[Bill Pagination] Aplicando filtros. Búsqueda: "${search || 'sin búsqueda'}"`);

      // Consultar total de items QUE COINCIDEN con los filtros (no limitado por paginación)
      const totalItems = await this.prisma.bill.count({ where: whereClause });

      // console.log(`[Bill Pagination] ✅ ${totalItems} registros coinciden con los filtros aplicados`);
      // console.log(`[Bill Pagination] 📄 Ahora paginar: mostrar ${limit} por página, página ${pageNumber}`);

      if (totalItems === 0) {
        // console.log(`[Bill Pagination] ⚠️ No se encontraron registros con los filtros aplicados`);
        return {
          items: [],
          pagination: {
            totalItems: 0,
            currentPage: pageNumber,
            totalPages: 0,
            itemsPerPage,
            hasNextPage: false,
            hasPreviousPage: false,
            searchApplied: Boolean(search),
            filtersApplied: Boolean(search || jobAreaId || status || dateStart || dateEnd),
            searchTerm: search || null,
            totalRecordsInDatabase: 'no-matches'
          },
        };
      }
      const bills = await this.prisma.bill.findMany({
        where: whereClause,
        include: {
          user: {
            select: {
              id: true,
              name: true,
            },
          },
          operation: {
            select: {
              id: true,
              dateStart: true,
              dateEnd: true,
              timeStrat: true,
              timeEnd: true,
              op_duration: true,
              motorShip: true,
              clientProgramming: {
                select: {
                  id: true,
                  service_request: true
                },
              },
              client: {
                select: {
                  id: true,
                  name: true,
                },
              },
              jobArea: {
                select: {
                  id: true,
                  name: true,
                },
              },
              operationGroups: {
                select: { id_group: true, code: true },
              },
            },
          },
          billDetails: {
            include: {
              operationWorker: {
                select: {
                  id: true,
                  id_operation: true,
                  id_worker: true,
                  id_group: true,
                  dateStart: true,
                  dateEnd: true,
                  timeStart: true,
                  timeEnd: true,
                  worker: {
                    select: {
                      id: true,
                      name: true,
                      dni: true,
                    },
                  },
                  tariff: {
                    include: {
                      subTask: {
                        select: {
                          id: true,
                          name: true,
                          code: true,
                        },
                      },
                      unitOfMeasure: {
                        select: {
                          id: true,
                          name: true,
                        },
                      },
                      facturationUnit: {
                        select: {
                          id: true,
                          name: true,
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        skip,
        take: itemsPerPage,
        orderBy: { createdAt: 'desc' },
      });
      await this.billTariffSnapshotService.applyFrozenTariffs(bills);

      // Calcular metadatos de paginación
      const totalPages = Math.ceil(totalItems / itemsPerPage);

      // console.log(`[Bill Pagination] Resultados finales:`, {
      //   totalEncontrados: totalItems,
      //   paginaActual: pageNumber,
      //   totalPaginas: totalPages,
      //   elementosPorPagina: itemsPerPage,
      //   busqueda: search || 'sin filtro',
      //   area: jobAreaId || 'todas',
      //   estado: status || 'todos'
      // });

      return {
        items: bills.map((b) => ({
          ...b,
          // Código legible del grupo (ej. 1437901), resuelto desde operation.operationGroups
          // Prioriza el id_group de operationWorker (misma fuente que usa el export a Excel) sobre bill.id_group,
          // que puede quedar desactualizado si el grupo se reasignó después de crear la factura.
          groupCode: this.resolveGroupCode(
            b.operation,
            b.billDetails?.[0]?.operationWorker?.id_group || b.id_group,
          ),
        })),
        pagination: {
          totalItems,
          currentPage: pageNumber,
          totalPages,
          itemsPerPage,
          hasNextPage: pageNumber < totalPages,
          hasPreviousPage: pageNumber > 1,
          // Metadatos adicionales para el frontend
          searchApplied: Boolean(search),
          filtersApplied: Boolean(search || jobAreaId || status || dateStart || dateEnd),
          searchTerm: search || null,
          totalRecordsInDatabase: totalItems > 1000 ? 'large-dataset' : 'normal-dataset'
        }
      };

    } catch (error) {
      console.error('Error en findAllPaginatedWithFilters:', error);
      throw new Error(`Error obteniendo bills paginadas: ${(error as Error).message}`);
    }
  }

  /** CONSULTAR BILLS QUE TIENEN COMPENSATORIO  */

  // consulta optimizada para obtener bills por IDs de operación con cálculo de compensatorio, filtrando por sitio y subsitio
  async findByOperationIdsWithCompensatory(
    operationIds: number[],
    scope?: { siteId?: number; subsiteId?: number },
  ) {
    if (!operationIds?.length) return [];

    const whereClause: any = {
      id_operation: { in: operationIds },
    };

    if (scope?.siteId || typeof scope?.subsiteId === 'number') {
      whereClause.operation = {};

      if (scope.siteId) {
        whereClause.operation.id_site = scope.siteId;
      }

      if (typeof scope.subsiteId === 'number' && !Number.isNaN(scope.subsiteId)) {
        whereClause.operation.id_subsite = scope.subsiteId;
      }
    }

    const bills = await this.prisma.bill.findMany({
      where: whereClause,
      select: {
        id: true,
        id_operation: true,
        id_group: true,
        number_of_workers: true,
        week_number: true,
        amount: true,
        total_paysheet: true,
        group_hours: true,
        number_of_hours: true,
        HOD: true,
        HON: true,
        HED: true,
        HEN: true,
        HFOD: true,
        HFON: true,
        HFED: true,
        HFEN: true,
        observation: true,
        operation: {
          select: {
            id: true,
            dateStart: true,
            dateEnd: true,
          },
        },
        billDetails: {
          select: {
            id_operation_worker: true,
            pay_unit: true,
            pay_rate: true,
            total_paysheet: true,
            operationWorker: {
              select: {
                id_worker: true,
                tariff: {
                  select: {
                    paysheet_tariff: true,
                    compensatory: true,
                  },
                },
              },
            },
          },
        },
      },
      orderBy: { id: 'desc' },
    });
    await this.billTariffSnapshotService.applyFrozenTariffs(bills);

    const sundayHoursConfig =
      await this.configurationService.findOneByName('HORAS_SEMANALES_DOMINGO');
    const weekHoursConfig = await this.configurationService.findOneByName('HORAS_SEMANALES');

    return Promise.all(
      bills.map(async (bill) => {
        const compensatory = await this.calculateCompensatoryForBill(
          bill,
          sundayHoursConfig,
          weekHoursConfig,
        );

        return {
          ...bill,
          compensatory,
        };
      }),
    );
  }



  /**
   * Obtiene estadísticas rápidas de búsqueda sin cargar todos los datos
   * Útil para mostrar contadores en el frontend antes de cargar la página específica
   */
  async getSearchStats(
    search?: string,
    jobAreaId?: number,
    status?: Status,
    dateStart?: Date,
    dateEnd?: Date,
    userId?: number
  ) {
    const startTime = Date.now();

    // Construir filtros base
    const baseWhere: any = {};

    // Aplicar filtro de usuario si está presente
    if (userId) {
      baseWhere.operation = {
        operationWorkers: {
          some: {
            id_worker: userId
          }
        }
      };
    }

    // Aplicar filtros adicionales
    if (jobAreaId) {
      baseWhere.operation = {
        ...baseWhere.operation,
        id_area: jobAreaId
      };
    }

    if (status) {
      baseWhere.operation = {
        ...baseWhere.operation,
        status: status
      };
    }

    if (dateStart && dateEnd) {
      baseWhere.operation = {
        ...baseWhere.operation,
        date: {
          gte: dateStart,
          lte: dateEnd
        }
      };
    }

    // Aplicar búsqueda si existe
    if (search && search.trim()) {
      const searchTerm = search.trim();
      const searchConditions: any[] = [];

      // Buscar por ID de operación
      const operationId = parseInt(searchTerm);
      if (!isNaN(operationId)) {
        searchConditions.push({
          operation: {
            id: operationId
          }
        });
      }

      // Buscar en nombres de clientes, áreas
      searchConditions.push(
        {
          operation: {
            client: {
              name: {
                contains: searchTerm,
                mode: 'insensitive'
              }
            }
          }
        },
        {
          operation: {
            area: {
              name: {
                contains: searchTerm,
                mode: 'insensitive'
              }
            }
          }
        }
      );

      // Buscar en billDetails -> operationWorker -> tariff codes y subtasks
      searchConditions.push(
        {
          billDetails: {
            some: {
              operationWorker: {
                tariff: {
                  code: {
                    contains: searchTerm,
                    mode: 'insensitive'
                  }
                }
              }
            }
          }
        },
        {
          billDetails: {
            some: {
              operationWorker: {
                SubTask: {
                  name: {
                    contains: searchTerm,
                    mode: 'insensitive'
                  }
                }
              }
            }
          }
        }
      );

      // Buscar por código de grupo (columna "Grupo")
      const groupCondition = await this.buildGroupCodeCondition(searchTerm);
      if (groupCondition) searchConditions.push(groupCondition);

      baseWhere.OR = searchConditions;
    }

    // Obtener solo el conteo total
    const totalCount = await this.prisma.bill.count({
      where: baseWhere
    });

    const queryTime = Date.now() - startTime;

    // console.log(`[Bill Search Stats] Consulta completada:`, {
    //   totalEncontrados: totalCount,
    //   tiempoMs: queryTime,
    //   busqueda: search || 'sin filtro',
    //   filtrosAplicados: Boolean(search || jobAreaId || status || dateStart || dateEnd)
    // });

    return {
      totalCount,
      queryTime,
      hasLargeDataset: totalCount > 1000,
      recommendedPageSize: totalCount > 10000 ? 50 : totalCount > 1000 ? 25 : 10
    };
  }
  // =========EXPORTACIÓN DEL EXCEL ===============================-----------------------------------------------------------------------
  /**
   * Exporta las Bills filtradas a un archivo Excel completo
   * Replica la estructura de useBillExport.ts del frontend
   * DOS HOJAS: "Datos" (resumen) y "RTD" (detalle por trabajador)
   * 
   * SIN PAGINACIÓN: Descarga TODOS los registros que coincidan con los filtros
   */
  async exportBillsToExcelStream(
    filters: any & { siteId?: number; subsiteId?: number },
    res: Response
  ): Promise<void> {
    // console.log('📊 [EXPORT STREAM] Filtros recibidos:', filters);
    const workbook = new ExcelJS.Workbook();

    const worksheetData = workbook.addWorksheet('Datos');
    const worksheetRTD = workbook.addWorksheet('RTD');

    // Encabezados para HOJA Datos (Registro de Factura por operación)
    const headersDatos = [ //46 columnas
      'Código', //1 - Código de operación
      'Grupo', //2 - Código de grupo (OperationGroup.code)
      'Fecha Inicio', //3 - Fecha y hora de inicio de la operación
      'Fecha Final', //4 - Fecha y hora de finalización de la operación
      'Sem', //5 - Semana
      'Código Subservicio', //6 - Código Subservicio
      'Servicio', //7 - Nombre de Servicio
      'Unidad Nómina', //8 - Unidad de medida de nómina
      'Unidad Facturación', //8b - Unidad de facturación (Pago Alternativo; si no, la misma)
      'Horas Servicio', //9 - Horas de servicio
      'Q Hombres', //10 - Cantidad de hombres
      'Total pago', //11 - Total de pago
      'Cantidad Nómina', //12 - Cantidad de nómina
      'Cantidad Facturación', //12b - Cantidad de facturación (amount_bill en Pago Alternativo)
      'Tarifa Nómina', //13 - Tarifa de nómina
      'Total Nómina', //14 - Total de nómina
      'Tarifa Facturación', //15 - Tarifa de facturación
      'Total Facturación', //16 - Total de facturación
      'Utilidad Servicio', //17 - Utilidad del servicio
      'Margen Servicio', //18 - Margen del servicio
      'COMP', //19 - COMP
      'N_OD', //20 - N_OD
      'N_ON', //21 - N_ON
      'N_ED', //22 - N_ED
      'N_EN', //23 - N_EN
      'N_FOD', //24 - N_FOD
      'N_FON', //25 - N_FON
      'N_FED', //26 - N_FED
      'N_FEN', //27 - N_FEN
      'F_OD', //28 - F_OD
      'F_ON', //29 - F_ON
      'F_ED', //30 - F_ED
      'F_EN', //31 - F_EN
      'F_FOD', //32 - F_FOD
      'F_FON', //33 - F_FON
      'F_FED', //34 - F_FED
      'F_FEN', //35 - F_FEN
      'Buque', //36 - Buque
      'Total Alimentación', //37 - Total de alimentación
      'Total Auxilio Transporte', //37b - Auxilio de transporte asumido por este servicio (suma de sus trabajadores)
      'Solicitud SC', //38 - solicitud del servicio del cliente (service_request)
      'Subsede', //39 - Subsede
      'Usuario', //40 - Usuario
      'Creado por', //41 - Creado por (usuario de la operación)
      'Observaciones', //42 - Observaciones
      'Zona', //43 - Zona (jobArea)
      'Estado', //44 - Estado
      'Cliente', //45 - Cliente
      'Radicado', //46 - Radicado (Ingresado por el Cliente en Facturador)
    ];
    //Encabezados para hoja "RTD" (Registro de Detalle de Factura para cada trabajador)
    const headersRTD = [ // 45 columnas
      'Código',
      'Grupo',
      'Fecha Inicio',
      'Fecha Final',
      'Sem',
      'Código Subservicio',
      'Subservicio',
      'Código Trabajador',
      'Nombre Trabajador',
      'Unidad Nómina',
      'Unidad Facturación',
      'Q Horas',
      'Unidad de pago',
      'Cantidad Nómina',
      'Cantidad Facturación',
      'Tarifa Nómina',
      'Total Nómina',
      'COMP',
      'N_OD',
      'N_ON',
      'N_ED',
      'N_EN',
      'N_FOD',
      'N_FON',
      'N_FED',
      'N_FEN',
      'F_OD',
      'F_ON',
      'F_ED',
      'F_EN',
      'F_FOD',
      'F_FON',
      'F_FED',
      'F_FEN',
      'Tarifa Facturación',
      'Total Facturación',
      'Buque',
      'Alimentación',
      'Auxilio Transporte',
      'Solicitud SC',
      'Subsede',
      'Usuario',
      'Creado por',
      'Observaciones',
      'Zona',
      'Estado',
      'Cliente',
      'Radicado',
    ];

    this.configureWorksheetHeader(worksheetData, headersDatos); // Configurar encabezados y estilos para hoja "Datos"
    this.configureWorksheetHeader(worksheetRTD, headersRTD); // Configurar encabezados y estilos para hoja "RTD"

    this.applyDynamicWidths(worksheetData, headersDatos);
    this.applyDynamicWidths(worksheetRTD, headersRTD);



    const where = await this.buildWhere(filters);
    // console.log('📌 WHERE FINAL:', JSON.stringify(where, null, 2));
    const bills = await this.prisma.bill.findMany({
      where,
      select: {
        id: true,
        id_operation: true,
        week_number: true,
        number_of_hours: true,
        number_of_workers: true,
        group_hours: true,
        amount: true,
        amount_bill: true,
        total_bill: true,
        total_paysheet: true,
        observation: true,
        status: true,
        fileCode: true,

        // 🔥 distribuciones (las usas)
        HOD: true,
        HON: true,
        HED: true,
        HEN: true,
        HFOD: true,
        HFON: true,
        HFED: true,
        HFEN: true,

        FAC_HOD: true,
        FAC_HON: true,
        FAC_HED: true,
        FAC_HEN: true,
        FAC_HFOD: true,
        FAC_HFON: true,
        FAC_HFED: true,
        FAC_HFEN: true,

        // 👤 USER
        user: {
          select: {
            name: true,
          },
        },

        // 🚢 OPERATION
        operation: {
          select: {
            dateStart: true,
            dateEnd: true,
            timeStrat: true,
            timeEnd: true,
            op_duration: true,
            motorShip: true,
            clientProgramming: {
              select: {
                id: true,
                service_request: true
              },
            },
            subSite: {
              select: { name: true },
            },
            user: {
              select: { name: true },
            },
            task: {
              select: { name: true },
            },
            zone: {
              select: { id: true, name: true },
            },
            client: {
              select: { name: true },
            },
            operationGroups: {
              select: { id_group: true, code: true },
            },
          }
        },

        // 📦 DETAILS
        billDetails: {
          select: {
            pay_unit: true,
            pay_rate: true, // 🔥 LO NECESITAS
            total_paysheet: true,
            total_bill: true,

            operationWorker: {
              select: {
                id: true,
                id_group: true,
                dateStart: true,
                dateEnd: true,
                timeStart: true,
                timeEnd: true,

                worker: {
                  select: {
                    id: true,
                    name: true,
                    dni: true,
                    payroll_code: true,
                  },
                },

                tariff: {
                  select: {
                    code: true,
                    paysheet_tariff: true,
                    facturation_tariff: true,
                    alternative_paid_service: true,

                    // 🔥 SOLO LOS CAMPOS QUE USAS
                    OD: true,
                    ON: true,
                    ED: true,
                    EN: true,
                    FOD: true,
                    FON: true,
                    FED: true,
                    FEN: true,

                    FAC_OD: true,
                    FAC_ON: true,
                    FAC_ED: true,
                    FAC_EN: true,
                    FAC_FOD: true,
                    FAC_FON: true,
                    FAC_FED: true,
                    FAC_FEN: true,

                    compensatory: true,

                    subTask: {
                      select: {
                        name: true,
                      },
                    },

                    unitOfMeasure: {
                      select: {
                        name: true,
                      },
                    },
                    facturationUnit: {
                      select: {
                        name: true,
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      orderBy: {
        id_operation: 'desc',
      },
    });
    await this.billTariffSnapshotService.applyFrozenTariffs(bills);

    const operationIds = bills.map(b => b.id_operation);

    const sundayHoursConfig = await this.configurationService.findOneByName('HORAS_SEMANALES_DOMINGO');
    const weekHoursConfig = await this.configurationService.findOneByName('HORAS_SEMANALES');

    const feedings = await this.prisma.workerFeeding.findMany({
      where: {
        id_operation: { in: operationIds },
      },
      select: {
        id_operation: true,
        id_worker: true,
        code_group: true,
      },
    });

    // Auxilio de transporte por Operation_Worker: valor diario / servicios con auxilio del trabajador ese día
    const transportShares = await this.transportAllowanceService.getSharesByOperationWorker(
      bills.flatMap((b) =>
        (b.billDetails || [])
          .map((d) => d.operationWorker?.id)
          .filter((v): v is number => !!v),
      ),
    );
    const transportShareOf = (operationWorkerId?: number) =>
      (operationWorkerId && transportShares.get(operationWorkerId)?.amount) || 0;

    // ✅ CREAR MAPS UNA SOLA VEZ
    // Alimentación de trabajador SIN código de grupo (registros antiguos en
    // los que el trabajador estaba en varios grupos): se cuenta por operación
    // + trabajador, como siempre.
    const feedingsByWorkerMap = new Map<string, number>();
    // Alimentación de trabajador CON código de grupo (code_group = grupo en
    // que se le dio): se cuenta solo en ese grupo, por operación + trabajador
    // + código, para no repetirla en los demás grupos del trabajador.
    const feedingsByWorkerGroupMap = new Map<string, number>();
    const workerFeedingCount = (opId: number, workerId?: number, groupCode?: number | '') => {
      if (!workerId) return 0;
      const legacy = feedingsByWorkerMap.get(`${opId}-${workerId}`) || 0;
      const inGroup =
        typeof groupCode === 'number'
          ? feedingsByWorkerGroupMap.get(`${opId}-${workerId}-${groupCode}`) || 0
          : 0;
      return legacy + inGroup;
    };
    // Alimentaciones EXTRA adheridas al grupo (sin trabajador, ver
    // FeedingService.feedingAddedToService), contadas por operación + código
    // de grupo (OperationGroup.code) para no mezclarlas entre grupos de una
    // misma operación.
    const feedingsByGroupMap = new Map<string, number>();

    feedings.forEach((f) => {
      const opId = f.id_operation;
      const workerId = f.id_worker;

      if (workerId == null) {
        // alimentación extra del grupo (sin trabajador)
        if (f.code_group == null) return;
        const groupKey = `${opId}-${f.code_group}`;
        feedingsByGroupMap.set(groupKey, (feedingsByGroupMap.get(groupKey) || 0) + 1);
      } else if (f.code_group != null) {
        // por worker, en el grupo donde se le dio
        const key = `${opId}-${workerId}-${f.code_group}`;
        feedingsByWorkerGroupMap.set(key, (feedingsByWorkerGroupMap.get(key) || 0) + 1);
      } else {
        // por worker (registro sin código de grupo)
        const key = `${opId}-${workerId}`;
        feedingsByWorkerMap.set(key, (feedingsByWorkerMap.get(key) || 0) + 1);
      }
    });

    // console.log('📦 Bills encontradas:', bills.length);
    // Si no hay datos, agregar una fila indicando que no se encontraron registros para los filtros seleccionados
    if (!bills.length) {
      const emptyRow1 = worksheetData.addRow(['SIN DATOS PARA LOS FILTROS SELECCIONADOS']);

      this.applyDynamicColors(emptyRow1, headersDatos);
      emptyRow1.commit();

      const emptyRow2 = worksheetRTD.addRow(['SIN DATOS PARA LOS FILTROS SELECCIONADOS']);
      this.applyDynamicColors(emptyRow2, headersRTD);
      emptyRow2.commit();

      await workbook.xlsx.write(res);
      res.end();
      return;
    }

    const safeNumber = (value: any): number => {
      if (value === null || value === undefined || value === '') return 0;
      const num = Number(value);
      return isNaN(num) ? 0 : num;
    };

    const mapHoursDistribution = (bill: any) => {
      return {
        billHoursDistribution: {
          HOD: Number(bill.FAC_HOD ?? bill.HOD ?? 0),
          HON: Number(bill.FAC_HON ?? bill.HON ?? 0),
          HED: Number(bill.FAC_HED ?? bill.HED ?? 0),
          HEN: Number(bill.FAC_HEN ?? bill.HEN ?? 0),
          HFOD: Number(bill.FAC_HFOD ?? bill.HFOD ?? 0),
          HFON: Number(bill.FAC_HFON ?? bill.HFON ?? 0),
          HFED: Number(bill.FAC_HFED ?? bill.HFED ?? 0),
          HFEN: Number(bill.FAC_HFEN ?? bill.HFEN ?? 0),
        },
        paysheetHoursDistribution: {
          HOD: Number(bill.HOD ?? 0),
          HON: Number(bill.HON ?? 0),
          HED: Number(bill.HED ?? 0),
          HEN: Number(bill.HEN ?? 0),
          HFOD: Number(bill.HFOD ?? 0),
          HFON: Number(bill.HFON ?? 0),
          HFED: Number(bill.HFED ?? 0),
          HFEN: Number(bill.HFEN ?? 0),
        },
      };
    };

    const sumHours = (hours: Record<string, number>) =>
      Number(
        Object.values(hours)
          .reduce((sum, value) => sum + (Number(value) || 0), 0)
          .toFixed(3),
      );

    let rowIndexData = 0;
    //HOJA DATOS
    const groupCompensatoryMap = new Map<string, number>();
    for (const bill of bills) {
      const firstDetail = bill.billDetails?.[0];
      if (!firstDetail) continue;

      const tariff = firstDetail.operationWorker?.tariff;
      const unitName = tariff?.unitOfMeasure?.name?.toUpperCase() || ''; //Unidad de medida
      const quantityWorkers = bill.billDetails?.length || 0; // Q Hombres

      const totalPago = Number(
        (bill.billDetails?.reduce((sum, detail) => {
          return sum + Number(detail.pay_unit || 0);
        }, 0) || 0).toFixed(3)
      );

      // 🔥 CALCULAR HORAS SIEMPRE DESDE LAS FECHAS/HORAS DE LA OPERACIÓN
      // let numberOfHours = this.calculateHoursFromOperation(bill.operation);

      let numberOfHours = this.calculateGroupDuration_Datos(firstDetail.operationWorker);

      // let  numberOfHours = safeNumber(bill.number_of_hours);

      const totalFacturacion = safeNumber(bill.total_bill);
      const totalNomina = safeNumber(bill.total_paysheet);
      const utilidadServicio = totalFacturacion - totalNomina;
      const margenServicio = totalFacturacion === 0 ? -1 : utilidadServicio / totalFacturacion;

      const compensatoryHours = (bill as any)?.compensatory?.hours ?? 0;

      const { billHoursDistribution, paysheetHoursDistribution } =
        mapHoursDistribution(bill);

      const totalPaysheetHours = {
        HOD: paysheetHoursDistribution.HOD * quantityWorkers,
        HON: paysheetHoursDistribution.HON * quantityWorkers,
        HED: paysheetHoursDistribution.HED * quantityWorkers,
        HEN: paysheetHoursDistribution.HEN * quantityWorkers,
        HFOD: paysheetHoursDistribution.HFOD * quantityWorkers,
        HFON: paysheetHoursDistribution.HFON * quantityWorkers,
        HFED: paysheetHoursDistribution.HFED * quantityWorkers,
        HFEN: paysheetHoursDistribution.HFEN * quantityWorkers,
      };

      const totalBillHours = {
        HOD: billHoursDistribution.HOD * quantityWorkers,
        HON: billHoursDistribution.HON * quantityWorkers,
        HED: billHoursDistribution.HED * quantityWorkers,
        HEN: billHoursDistribution.HEN * quantityWorkers,
        HFOD: billHoursDistribution.HFOD * quantityWorkers,
        HFON: billHoursDistribution.HFON * quantityWorkers,
        HFED: billHoursDistribution.HFED * quantityWorkers,
        HFEN: billHoursDistribution.HFEN * quantityWorkers,
      };

      // Cantidad Nómina / Cantidad Facturación según la unidad de CADA lado:
      // HORAS → total de horas de ese lado (N_* o F_*), JORNAL → total pago,
      // cantidad → amount (nómina) / amount_bill (facturación alternativa).
      const exportUnits = this.resolveExportUnits(tariff);
      const cantidad = this.resolveExportQuantity(
        exportUnits.paysheetUnit,
        sumHours(totalPaysheetHours),
        totalPago,
        safeNumber(bill.amount),
      );
      const cantidadFacturacion = this.resolveExportQuantity(
        exportUnits.billingUnit,
        sumHours(totalBillHours),
        totalPago,
        this.resolveExportBillingAmount(tariff?.alternative_paid_service, bill),
      );

      const mainServiceName = tariff?.subTask?.name || 'Sin servicio';

      const groupName = bill.operation?.task?.name || 'Sin grupo';

      const estadoTexto =
        bill.status === 'ACTIVE'
          ? 'Activo'
          : bill.status === 'COMPLETED'
            ? 'Completo'
            : bill.status === 'TO_APPROVED'
              ? 'Por aprobar'
              : bill.status
              || '';

      const dateStart = firstDetail.operationWorker.dateStart;
      const startTime = firstDetail.operationWorker?.timeStart;
      const dateEnd = firstDetail.operationWorker.dateEnd;
      const endTime = firstDetail.operationWorker?.timeEnd;

      const comp = await this.calculateCompensatoryForBill(bill, sundayHoursConfig, weekHoursConfig);
      // 🔥 MULTIPLICAR el compensatorio por la cantidad de workers para obtener el total del grupo
      const totalCompensatoryThisBill = comp.hours * quantityWorkers;
      const groupKey = `${bill.id_operation}-${bill.billDetails?.[0]?.operationWorker?.id_group}`;
      groupCompensatoryMap.set(groupKey, (groupCompensatoryMap.get(groupKey) || 0) + totalCompensatoryThisBill);
      const totalCompensatorioGrupo = groupCompensatoryMap.get(groupKey) || 0;
      const grupoCode = this.resolveGroupCode(bill.operation, firstDetail.operationWorker?.id_group);
      // Alimentación individual de los trabajadores de ESTE grupo (bill) +
      // alimentación adherida a ESTE grupo (code_group), sin mezclar con la
      // de otros grupos de la misma operación.
      const individualFeedingCount = (bill.billDetails || []).reduce(
        (sum, detail) =>
          sum +
          workerFeedingCount(
            bill.id_operation,
            detail.operationWorker?.worker?.id,
            this.resolveGroupCode(bill.operation, detail.operationWorker?.id_group),
          ),
        0,
      );
      const groupFeedingCount =
        typeof grupoCode === 'number'
          ? feedingsByGroupMap.get(`${bill.id_operation}-${grupoCode}`) || 0
          : 0;
      const totalFeeding = individualFeedingCount + groupFeedingCount;
      //Columnas de la hoja "Datos" para cada bill
      const row = worksheetData.addRow([
        bill.id_operation ?? '', //1 - Código
        grupoCode, //2 - Grupo
        this.combineDateTime(dateStart, startTime),
        this.combineDateTime(dateEnd, endTime), //4 - Fecha Final
        bill.week_number ?? '',  //5 - Semana
        Number(tariff?.code ?? ''), //6 Código Subservicio
        mainServiceName, //7 servicio
        exportUnits.paysheetUnit, //8 Unidad Nómina
        exportUnits.billingUnit, //8b Unidad Facturación
        numberOfHours,//9 horas servicio
        quantityWorkers, //10 Q Hombres
        Number(totalPago), //11 Total pago
        cantidad, //12 Cantidad Nómina
        cantidadFacturacion, //12b Cantidad Facturación
        safeNumber(tariff?.paysheet_tariff), //13 Tarifa Nómina
        Number(totalNomina), //14 Total Nómina
        safeNumber(tariff?.facturation_tariff), //15 Tarifa Facturación
        Number(totalFacturacion),//16 Total Facturación
        utilidadServicio,//17 Utilidad Servicio
        margenServicio,//18 Margen Servicio
        Number(totalCompensatorioGrupo),//19 COMP
        totalPaysheetHours.HOD,//20 HOD
        totalPaysheetHours.HON,//21 HON
        totalPaysheetHours.HED,//22 HED
        totalPaysheetHours.HEN,//23 HEN
        totalPaysheetHours.HFOD,//24 HFOD
        totalPaysheetHours.HFON,//25 HFON
        totalPaysheetHours.HFED,//26 HFED
        totalPaysheetHours.HFEN,//27 HFEN
        totalBillHours.HOD,//28 HOD
        totalBillHours.HON, //29 HON
        totalBillHours.HED, //30 HED
        totalBillHours.HEN, //31 HEN
        totalBillHours.HFOD,  //32 HFOD
        totalBillHours.HFON,//  33 HFON
        totalBillHours.HFED, //34 HFED
        totalBillHours.HFEN,  //35 HFEN
        bill.operation?.motorShip ?? '', // 36 Buque
        totalFeeding, //37 Total Alimentación
        Number(
          (bill.billDetails || [])
            .reduce((sum, detail) => sum + transportShareOf(detail.operationWorker?.id), 0)
            .toFixed(2),
        ), //37b Total Auxilio Transporte asumido por el servicio
        bill.operation?.clientProgramming?.service_request ?? '', //38 solicitud SC (service_request)
        bill.operation?.subSite?.name ?? 'N/A',//39 Subsede
        bill.user?.name ?? '', //40 Usuario
        bill.operation?.user?.name ?? '', //41 Creado por (usuario de la operación)
        bill.observation ?? '', //42 Observaciones
        bill.operation?.zone?.name ?? '', //43 Zona
        estadoTexto, //44 Estado
        bill.operation?.client?.name ?? '', //45 Cliente
        bill.fileCode ?? '', //46 Radicado (Ingresado por el Cliente en Facturador)
      ]);

      this.styleRow(row, rowIndexData);
      this.applyDynamicFormats(row, headersDatos);
      row.commit();
      rowIndexData++;
    }

    let rowIndexRTD = 0;

    //---------------------HOJA RTD
    for (const bill of bills) {
      const estadoTexto =
        bill.status === 'ACTIVE'
          ? 'Activo'
          : bill.status === 'COMPLETED'
            ? 'Completo'
            : bill.status || '';

      for (const detail of bill.billDetails || []) {
        const worker = detail.operationWorker?.worker;
        const tariff = detail.operationWorker?.tariff;
        const unitName = tariff?.unitOfMeasure?.name?.toUpperCase() || ''; //Unidad de medida
        const quantityWorkers = bill.billDetails?.length || 0; // Q Hombres
        const totalPago = Number(
          (bill.billDetails?.reduce((sum, detail) => {
            return sum + Number(detail.pay_unit || 0);
          }, 0) || 0).toFixed(3)
        );

        const mainServiceName = tariff?.subTask?.name || 'Sin servicio';
        const groupName = bill.operation?.task?.name || 'Sin grupo';

        let cantidad = 0;
        if (unitName.includes('HORA')) {
          cantidad = safeNumber(bill.number_of_hours) * quantityWorkers;
        } else if (unitName.includes('JORNAL')) {
          cantidad = totalPago;
        } else {
          cantidad = safeNumber(bill.amount);
        }

        if (!worker || !tariff) continue;

        const comp = await this.calculateCompensatoryForBill(bill, sundayHoursConfig, weekHoursConfig);

        const feedingCount = workerFeedingCount(
          bill.id_operation,
          detail.operationWorker?.worker?.id,
          this.resolveGroupCode(bill.operation, detail.operationWorker?.id_group),
        );
        const grupoCode = this.resolveGroupCode(bill.operation, detail.operationWorker?.id_group);

        // Cantidad Nómina / Facturación DEL TRABAJADOR según la unidad de cada lado:
        // HORAS → total de horas de ese lado (N_* / F_* de esta fila); cualquier
        // otra unidad → su parte del grupo ("Unidad de pago" en la web = pay_rate).
        // En facturación alternativa la parte sale de amount_bill repartido por
        // pay_unit (ej. 651 contenedores / 11 trabajadores = 59.182 cada uno).
        const rtdUnits = this.resolveExportUnits(tariff);
        const { billHoursDistribution: rtdBillHours, paysheetHoursDistribution: rtdPaysheetHours } =
          mapHoursDistribution(bill);
        const payRate = Number(detail.pay_rate ?? 0);
        const rtdCantidadNomina = rtdUnits.paysheetUnit.toUpperCase().includes('HORA')
          ? sumHours(rtdPaysheetHours)
          : payRate;
        let rtdCantidadFacturacion = payRate;
        if (rtdUnits.billingUnit.toUpperCase().includes('HORA')) {
          rtdCantidadFacturacion = sumHours(rtdBillHours);
        } else if (
          tariff.alternative_paid_service === 'YES' &&
          bill.amount_bill !== null &&
          bill.amount_bill !== undefined &&
          totalPago > 0
        ) {
          rtdCantidadFacturacion = Number(
            (
              (Number(bill.amount_bill) * Number(detail.pay_unit || 0)) /
              totalPago
            ).toFixed(3),
          );
        }

        const rowRTD = worksheetRTD.addRow([
          bill.id_operation ?? '', // 1 - Código
          grupoCode, // 2 - Grupo
          this.combineDateTime(detail.operationWorker?.dateStart ?? null, detail.operationWorker?.timeStart ?? null),// 3- Fecha Inicio
          this.combineDateTime(detail.operationWorker?.dateEnd ?? null, detail.operationWorker?.timeEnd ?? null), //4- Fecha Final
          bill.week_number ?? '',//5- Semana
          tariff.code ?? '', //6- Código Subservicio
          mainServiceName, //7- Subservicio
          worker.payroll_code ?? '', //8- Código Trabajador
          worker.name ?? '', //9- Nombre de Trabajador
          rtdUnits.paysheetUnit, //10- Unidad Nómina
          rtdUnits.billingUnit, //10b- Unidad Facturación
          this.calculateQHoras(detail, bill), // 11- Q Horas
          Number(detail.pay_unit), //12- Unidad de pago
          rtdCantidadNomina, //13- Cantidad Nómina
          rtdCantidadFacturacion, //13b- Cantidad Facturación
          Number(tariff.paysheet_tariff ?? 0),//14- Tarifa Nómina
          Number(detail.total_paysheet ?? 0), //15- Total Nómina

          Number(comp.hours || 0),  //16- COMP
          Number(bill.HOD ?? 0), //17- HOD
          Number(bill.HON ?? 0), //18- HON
          Number(bill.HED ?? 0), //19- HED
          Number(bill.HEN ?? 0), //20- HEN
          Number(bill.HFOD ?? 0), //21- HFOD
          Number(bill.HFON ?? 0), //22- HFON
          Number(bill.HFED ?? 0), //23- HFED
          Number(bill.HFEN ?? 0), //24- HFEN

          Number(bill.FAC_HOD ?? bill.HOD ?? 0), //25- FAC_HOD
          Number(bill.FAC_HON ?? bill.HON ?? 0), //26- FAC_HON
          Number(bill.FAC_HED ?? bill.HED ?? 0), //27- FAC_HED
          Number(bill.FAC_HEN ?? bill.HEN ?? 0), //28- FAC_HEN
          Number(bill.FAC_HFOD ?? bill.HFOD ?? 0), //29- FAC_HFOD
          Number(bill.FAC_HFON ?? bill.HFON ?? 0), //30- FAC_HFON
          Number(bill.FAC_HFED ?? bill.HFED ?? 0), //31- FAC_HFED
          Number(bill.FAC_HFEN ?? bill.HFEN ?? 0), //32- FAC_HFEN
          Number(tariff.facturation_tariff ?? 0),//33- Tarifa Facturación
          Number(detail.total_bill ?? 0), //34- Total Facturación
          bill.operation?.motorShip ?? '', //35- Buque
          feedingCount, //36- Alimentación (número de registros de alimentación para este trabajador en esta operación)
          transportShareOf(detail.operationWorker?.id), //36b- Auxilio Transporte pagado al trabajador por este servicio
          bill.operation?.clientProgramming?.service_request ?? '', //37- solicitud del servicio del cliente (Solicitud SC)
          bill.operation?.subSite?.name ?? 'N/A', //38- Subsitio
          bill.user?.name ?? '', //39- Usuario
          bill.operation.user?.name ?? '', //40- Creado por (usuario de la operación)
          bill.observation ?? '', //41- Observación
          bill.operation?.zone?.name ?? '', //42- Zona
          estadoTexto, //43- Estado
          bill.operation?.client?.name ?? '', //44- Cliente
          bill.fileCode ?? '', //45- Radicado (Ingresado por el Cliente en Facturador)
        ]);

        // ===== FORMATOS RTD ===

        this.styleRow(rowRTD, rowIndexRTD);
        this.applyDynamicFormats(rowRTD, headersRTD);
        rowRTD.commit();
        rowIndexRTD++;
      }
    }


    await workbook.xlsx.write(res);
    res.end();

  }

  // Código legible del grupo (ej. 1437901) a partir del id_group (uuid), buscando en operation.operationGroups
  // Se devuelve como number para que la columna "Grupo" se descargue en Excel con formato Número
  /**
   * Condición de búsqueda por código de grupo (columna "Grupo", ej. 2773901).
   * El código vive en OperationGroup, así que se resuelve primero a pares
   * (operación, grupo) para traer solo la factura de ese grupo y no las de
   * los demás grupos de la misma operación. Solo códigos numéricos exactos.
   */
  private async buildGroupCodeCondition(search: string): Promise<any | null> {
    const code = String(search).trim();
    if (!/^\d+$/.test(code)) return null;

    const groups = await this.prisma.operationGroup.findMany({
      where: { code },
      select: { id_operation: true, id_group: true },
    });
    if (groups.length === 0) return null;

    return {
      OR: groups.map((g) => ({
        id_operation: g.id_operation,
        OR: [
          { id_group: g.id_group },
          {
            billDetails: {
              some: { operationWorker: { id_group: g.id_group } },
            },
          },
        ],
      })),
    };
  }

  private resolveGroupCode(operation: any, id_group?: string | null): number | '' {
    if (!id_group) return '';
    const match = (operation?.operationGroups || []).find((g: any) => g.id_group === id_group);
    if (!match?.code) return '';
    const code = Number(match.code);
    return Number.isFinite(code) ? code : '';
  }



  private calculateHoursFromOperation(operation: any): number {
    if (!operation?.dateStart || !operation?.timeStrat) {
      return 0;
    }

    try {
      // 🔥 Helper para construir DateTime correctamente (maneja Date de Prisma)
      const buildDateTime = (dateField: any, timeField: string | null): Date | null => {
        if (!dateField) return null;

        let dateStr: string | null = null;

        // Si viene como Date (Prisma retorna @db.Date como Date object en UTC)
        if (dateField instanceof Date) {
          // Convertir a ISO y extraer la parte de fecha (YYYY-MM-DD)
          const isoStr = dateField.toISOString(); // "2026-04-17T00:00:00.000Z"
          dateStr = isoStr.split('T')[0]; // "2026-04-17"
        }
        // Si viene como string ISO
        else if (typeof dateField === 'string') {
          dateStr = dateField.split('T')[0]; // "2026-04-17"
        } else {
          return null;
        }

        // Parsear YYYY-MM-DD
        const [y, m, d] = dateStr.split('-').map(Number);
        if (!y || !m || !d) return null;

        // 🔥 Crear Date como local (no UTC) para que respete la zona horaria del servidor
        const date = new Date(y, m - 1, d);

        // Agregar la hora si viene
        if (timeField) {
          const [h, min] = timeField.split(':').map(Number);
          date.setHours(h || 0, min || 0, 0, 0);
        }

        return date;
      };

      const startDateTime = buildDateTime(operation.dateStart, operation.timeStrat);
      const endDateTime = buildDateTime(operation.dateEnd || operation.dateStart, operation.timeEnd);

      if (!startDateTime || !endDateTime) {
        return 0;
      }

      console.log('[🔍 calculateHoursFromOperation]', {
        dateStart: operation.dateStart,
        timeStrat: operation.timeStrat,
        dateEnd: operation.dateEnd,
        timeEnd: operation.timeEnd,
        startDateTime: startDateTime.toLocaleString(),
        endDateTime: endDateTime.toLocaleString(),
        endBeforeStart: endDateTime < startDateTime,
      });

      // Si la hora final es menor que la hora inicial, suma un día
      if (endDateTime < startDateTime) {
        endDateTime.setDate(endDateTime.getDate() + 1);
      }

      // Calcular diferencia en millisegundos y convertir a horas
      const diffMs = endDateTime.getTime() - startDateTime.getTime();
      const diffHours = diffMs / (1000 * 60 * 60);

      console.log('[✅ RESULTADO]', {
        diffMs,
        diffHours: Number(diffHours.toFixed(3)),
      });

      return Number(diffHours.toFixed(3));
    } catch (error) {
      console.error('[calculateHoursFromOperation] Error:', error, 'operation:', operation);
      return 0;
    }
  }

  private calculateGroupDuration_Datos(operationWorker: any): number {
    if (!operationWorker?.dateStart || !operationWorker?.timeStart || !operationWorker?.dateEnd || !operationWorker?.timeEnd) {
      return 0;
    }
    // Construir Date inicio
    const start = new Date(operationWorker.dateStart);
    const [h1, m1] = operationWorker.timeStart.split(':').map(Number);
    start.setHours(h1 || 0, m1 || 0, 0, 0);

    // Construir Date fin
    const end = new Date(operationWorker.dateEnd);
    const [h2, m2] = operationWorker.timeEnd.split(':').map(Number);
    end.setHours(h2 || 0, m2 || 0, 0, 0);

    // Si la hora final es menor que la inicial, suma un día
    if (end < start) end.setDate(end.getDate() + 1);

    const diffMs = end.getTime() - start.getTime();
    return Number((diffMs / (1000 * 60 * 60)).toFixed(3));
  }

  private combineDateTime(date: Date | string | null, time: string | null): number | null {
    if (!date) return null;

    const dateStr =
      typeof date === 'string'
        ? date.split('T')[0]
        : date.toISOString().split('T')[0];

    const [year, month, day] = dateStr.split('-').map(Number);

    if (!year || !month || !day) return null;

    // Excel usa 1899-12-30 como día 0
    const excelEpoch = new Date(Date.UTC(1899, 11, 30));
    const targetDate = new Date(Date.UTC(year, month - 1, day));
    const diffTime = targetDate.getTime() - excelEpoch.getTime();
    const excelDate = Math.floor(diffTime / (1000 * 60 * 60 * 24));

    let excelTime = 0;

    if (time) {
      const parts = time.split(':');
      const hours = parseInt(parts[0] || '0', 10);
      const minutes = parseInt(parts[1] || '0', 10);
      const seconds = parseInt(parts[2] || '0', 10);

      excelTime = (hours + minutes / 60 + seconds / 3600) / 24;
    }

    return excelDate + excelTime;
  }

  private applyDynamicFormats(row: any, headers: string[]) {
    row.eachCell((cell: any, colNumber: number) => {
      const header = headers[colNumber - 1];

      if (!header) return;

      // 📅 FECHAS
      if (header.includes('Fecha')) {
        // cell.numFmt = '[$-es-ES]dd/mm/yyyy h:mm:ss';
        cell.numFmt = 'dd/mm/yyyy h:mm';
      }

      // 🔢 ENTEROS
      else if (
        header.includes('Código') ||
        header === 'Grupo' ||
        header === 'Sem' ||
        header === 'Código Subservicio' ||
        header === 'Código Trabajador' ||
        header === 'Q Hombres' ||
        header === 'Total Alimentación' ||
        header === 'Solicitud SC'
      ) {
        // Convertir realmente a número
        if (
          cell.value !== null &&
          cell.value !== undefined &&
          cell.value !== ''
        ) {
          const numericValue = Number(cell.value);

          if (!Number.isNaN(numericValue)) {
            cell.value = numericValue;
          }
        }

        // Formato entero en Excel
        cell.numFmt = '0';
      }
      //DECENA DE MIL 12331,55 QUEDA 12.331,55
      else if (header === 'Cantidad Nómina' || header === 'Cantidad Facturación') {
        cell.numFmt = '#,##0.00';
      }

      // ⏱ HORAS / DECIMALES
      else if (
        header === 'Horas Servicio' ||
        header === 'Total pago' ||
        header === 'COMP' ||
        header === 'Q Horas' ||
        header === 'Unidad de pago'
      ) {
        cell.numFmt = '0.00';
      }

      // 💰 DINERO
      else if (
        header.includes('Facturación') ||
        header.includes('Nómina') ||
        header.includes('Utilidad') ||
        header.includes('Auxilio Transporte')
      ) {
        cell.numFmt = '"$"#,##0.00';
      }

      // 📊 PORCENTAJE
      else if (header.includes('Margen')) {
        cell.numFmt = '0.00%';
      }

      // 📈 DISTRIBUCIONES (NOMINA / FACTURACIÓN)
      else if (
        header.startsWith('N_') ||
        header.startsWith('F_') ||
        header.startsWith('NOM_') ||
        header.startsWith('FAC_')
      ) {
        cell.numFmt = '0.00';
      }

      // 📝 TEXTO FORZADO
      // else if (
      //   header === 'Unidad de Medida' ||
      //   header === 'Servicio' ||
      //   header === 'Buque' ||
      //   header === 'Subsede' ||
      //   header === 'Usuario' ||
      //   header === 'Observaciones' ||
      //   header === 'Estado'
      // ) {
      //   cell.numFmt = '@';
      // }
    });
  }

  private applyDynamicWidths(worksheet: any, headers: string[]) {
    headers.forEach((header, index) => {
      if (!header) return;

      if (header.includes('Fecha')) {
        worksheet.getColumn(index + 1).width = 20;
      }
    });
  }
  private configureWorksheetHeader(worksheet: any, headers: string[]) {
    worksheet.columns = headers.map((header, index) => ({
      header,
      key: `col_${index + 1}`,
      width: 18,
    }));

    const headerRow = worksheet.getRow(1);

    headerRow.eachCell((cell: any, colNumber: number) => {
      const header = headers[colNumber - 1] || '';

      let bgColor = '4472C4'; // 🔵 azul por defecto

      // 🟢 COMP
      if (header === 'COMP') {
        bgColor = '70AD47';
      }

      // 🟢 NOMINA
      else if (header.startsWith('N_') || header.startsWith('NOM_')) {
        bgColor = '70AD47';
      }

      // 🟠 FACTURACIÓN
      else if (header.startsWith('F_') || header.startsWith('FAC_')) {
        bgColor = 'FF5E08';
      }

      cell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: bgColor },
      };

      cell.font = {
        bold: true,
        size: 10,
        color: { argb: 'FFFFFFFF' },
      };

      cell.alignment = {
        horizontal: 'center',
        vertical: 'middle',
        wrapText: true,
      };

      cell.border = {
        top: { style: 'thin', color: { argb: 'FF000000' } },
        left: { style: 'thin', color: { argb: 'FF000000' } },
        bottom: { style: 'thin', color: { argb: 'FF000000' } },
        right: { style: 'thin', color: { argb: 'FF000000' } },
      };
    });

    headerRow.commit();

    // congelar encabezado
    worksheet.views = [{ state: 'frozen', ySplit: 1 }];
  }

  private styleRow(row: any, index: number) {

    const isEven = (index + 1) % 2 === 0; // 🔥 corregido

    row.eachCell((cell: any) => {

      // 🎨 Zebra
      if (isEven) {
        cell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: 'FFF2F2F2' },
        };
      }

      // 📐 Alineación automática
      if (!isNaN(Number(cell.value))) {
        cell.alignment = { horizontal: 'right', vertical: 'middle' };
      } else {
        cell.alignment = { horizontal: 'left', vertical: 'middle' };
      }

      // 🔲 Bordes suaves
      cell.border = {
        top: { style: 'thin', color: { argb: 'FF000000' } },
        left: { style: 'thin', color: { argb: 'FF000000' } },
        bottom: { style: 'thin', color: { argb: 'FF000000' } },
        right: { style: 'thin', color: { argb: 'FF000000' } },
      };
    });
  }

  private async buildWhere(filters: any) {
    const {
      search,
      jobAreaIds = [],
      status,
      dateStart,
      dateEnd,
      siteId,
      subsiteId,
    } = filters;

    const whereClause: any = {};

    // ===== LIMPIAR jobAreaIds =====
    const rawJobAreaIds = Array.isArray(jobAreaIds) ? jobAreaIds : [jobAreaIds];

    const cleanJobAreaIds = rawJobAreaIds
      .flatMap((item: any) => {
        if (item === null || item === undefined || item === '') {
          return [];
        }

        if (typeof item === 'string') {
          const value = item.trim();

          if (value.startsWith('[') && value.endsWith(']')) {
            try {
              const parsed = JSON.parse(value);
              return Array.isArray(parsed) ? parsed : [];
            } catch {
              return [];
            }
          }

          return [value];
        }

        if (Array.isArray(item)) {
          return item;
        }

        return [item];
      })
      .map((id: any) => Number(id))
      .filter((id: number) => !isNaN(id))
      .filter((id: number, index: number, arr: number[]) => arr.indexOf(id) === index);

    // console.log('🧹 jobAreaIds limpias:', cleanJobAreaIds);

    // ===== FILTROS DE LA RELACIÓN operation =====
    const operationFilters: any = {};

    if (siteId !== null && siteId !== undefined && !isNaN(Number(siteId))) {
      operationFilters.id_site = Number(siteId);
    }

    if (subsiteId !== null && subsiteId !== undefined && !isNaN(Number(subsiteId))) {
      operationFilters.id_subsite = Number(subsiteId);
    }

    if (cleanJobAreaIds.length > 0) {
      operationFilters.id_area = {
        in: cleanJobAreaIds,
      };
    }

    if (dateStart || dateEnd) {
      const dateFilter: any = {};

      if (dateStart) {
        const start = new Date(dateStart);
        if (!isNaN(start.getTime())) {
          start.setHours(0, 0, 0, 0);
          dateFilter.gte = start;
        }
      }

      if (dateEnd) {
        const end = new Date(dateEnd);
        if (!isNaN(end.getTime())) {
          end.setHours(23, 59, 59, 999);
          dateFilter.lte = end;
        }
      }

      if (Object.keys(dateFilter).length > 0) {
        operationFilters.dateStart = dateFilter;
      }
    }

    if (Object.keys(operationFilters).length > 0) {
      whereClause.operation = {
        is: operationFilters,
      };
    }

    // ===== STATUS =====
    if (status) {
      whereClause.status = status;
    }

    // ===== SEARCH =====
    if (search && String(search).trim() !== '') {
      const searchValue = String(search).trim();
      const searchAsNumber = Number(searchValue);
      const isNumericSearch = !isNaN(searchAsNumber);

      const searchConditions: any[] = [];

      // búsqueda por id de operación
      if (isNumericSearch) {
        searchConditions.push({
          id_operation: searchAsNumber,
        });
      }

      // búsqueda por cliente o área
      searchConditions.push({
        operation: {
          is: {
            OR: [
              {
                client: {
                  name: {
                    contains: searchValue,
                    mode: 'insensitive',
                  },
                },
              },
              {
                jobArea: {
                  name: {
                    contains: searchValue,
                    mode: 'insensitive',
                  },
                },
              },
            ],
          },
        },
      });

      // búsqueda por código tarifa
      searchConditions.push({
        billDetails: {
          some: {
            operationWorker: {
              tariff: {
                code: {
                  contains: searchValue,
                  mode: 'insensitive',
                },
              },
            },
          },
        },
      });

      // búsqueda por nombre subtask
      searchConditions.push({
        billDetails: {
          some: {
            operationWorker: {
              tariff: {
                subTask: {
                  name: {
                    contains: searchValue,
                    mode: 'insensitive',
                  },
                },
              },
            },
          },
        },
      });

      // búsqueda por código de grupo (columna "Grupo")
      const groupCondition = await this.buildGroupCodeCondition(searchValue);
      if (groupCondition) searchConditions.push(groupCondition);

      whereClause.OR = searchConditions;
    }

    // console.log('📌 WHERE FINAL:', JSON.stringify(whereClause, null, 2));
    return whereClause;
  }

  private applyDynamicColors(row: any, headers: string[]) {
    row.eachCell((cell: any, colNumber: number) => {
      const header = headers[colNumber - 1] || '';

      let bgColor = 'D9E1F2'; // 🔵 azul por defecto

      // 🟢 COMP
      if (header === 'COMP') {
        bgColor = 'E2EFDA';
      }

      // 🟢 NOMINA
      else if (
        header.startsWith('N_') ||
        header.startsWith('NOM_')
      ) {
        bgColor = 'E2EFDA';
      }

      // 🟠 FACTURACIÓN
      else if (
        header.startsWith('F_') ||
        header.startsWith('FAC_')
      ) {
        bgColor = 'FCE4D6';
      }

      cell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: bgColor },
      };
    });
  }

  private calculateQHoras(detail: any, bill: any): number {
    const safeNumber = (v: any) => {
      const n = Number(v);
      return isNaN(n) ? 0 : n;
    };

    // 1️⃣ si ya existe group_hours → usarlo
    const groupHours = safeNumber(bill.group_hours || 0);
    if (groupHours > 0) return Number(groupHours.toFixed(3));

    // 2️⃣ helper limpio (backend-safe)
    const buildDateTime = (dateField?: Date | string, timeField?: string): Date | null => {
      if (!dateField) return null;

      let date: Date;

      // 🔥 si viene como Date (Prisma)
      if (dateField instanceof Date) {
        date = new Date(
          dateField.getFullYear(),
          dateField.getMonth(),
          dateField.getDate()
        );
      }
      // 🔥 si viene como string
      else {
        const [y, m, d] = dateField.split('-').map(Number);
        if (!y || !m || !d) return null;
        date = new Date(y, m - 1, d);
      }

      // 🔥 agregar hora
      if (timeField) {
        const [h, min] = timeField.split(':').map(Number);
        date.setHours(h || 0);
        date.setMinutes(min || 0);
        date.setSeconds(0);
        date.setMilliseconds(0);
      }

      return date;
    };

    // 3️⃣ construir fechas
    const startDate = buildDateTime(
      detail.operationWorker?.dateStart,
      detail.operationWorker?.timeStart
    );

    const endDate = buildDateTime(
      detail.operationWorker?.dateEnd,
      detail.operationWorker?.timeEnd
    );

    if (startDate && endDate) {
      const diffMs = endDate.getTime() - startDate.getTime();
      const diffHours = diffMs / (1000 * 60 * 60);

      return diffHours > 0 ? Number(diffHours.toFixed(3)) : 0;
    }

    return 0;
  }




}

