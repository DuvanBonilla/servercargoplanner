import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from 'src/prisma/prisma.service';
import { applyDueVersions } from './tariff-history.recorder';

/** Activa los cambios de tarifa programados cuando llega su fecha de vigencia */
@Injectable()
export class TariffSchedulerService implements OnApplicationBootstrap {
  private readonly logger = new Logger(TariffSchedulerService.name);

  constructor(private prisma: PrismaService) {}

  /** Recupera lo que haya quedado pendiente mientras el servidor estuvo apagado */
  async onApplicationBootstrap() {
    await this.applyScheduledTariffs();
  }

  @Cron('*/15 * * * *', { timeZone: 'America/Bogota' })
  async applyScheduledTariffs() {
    try {
      const due = await this.prisma.tariffHistory.findMany({
        where: { pending: true, valid_from: { lte: new Date() } },
        select: { id_tariff: true },
        distinct: ['id_tariff'],
      });
      for (const { id_tariff } of due) {
        await this.prisma.$transaction((tx) => applyDueVersions(tx, id_tariff));
      }
      if (due.length) this.logger.log(`Scheduled tariff changes applied: ${due.length}`);
    } catch (error) {
      this.logger.error('Could not apply scheduled tariff changes', error as Error);
    }
  }
}
