import { Controller, Get, HttpException, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from 'src/auth/guards/jwt-auth.guard';
import { RolesGuard } from 'src/auth/guards/roles.guard';
import { Roles } from 'src/auth/decorators/roles.decorator';
import { PrismaService } from 'src/prisma/prisma.service';
import { CertificateStorageService } from './service/certificate-storage.service';

@ApiTags('Inability storage')
@Controller('inability-storage')
@UseGuards(JwtAuthGuard, RolesGuard)
@ApiBearerAuth('access-token')
@ApiResponse({ status: 401, description: 'Missing, invalid or expired token' })
@ApiResponse({ status: 403, description: 'User role is not allowed' })
export class InabilityStorageController {
  constructor(
    private readonly storage: CertificateStorageService,
    private readonly prisma: PrismaService,
  ) {}

  @Get('status')
  @Roles(Role.SUPERADMIN, Role.ADMIN)
  @ApiOperation({
    summary: 'Where certificates are stored',
    description:
      'driver = sharepoint when SHAREPOINT_SITE is configured (library SHAREPOINT_LIBRARY, default the main site library; base folder SHAREPOINT_FOLDER), otherwise local. ' +
      'Shows the permissions of the Azure app (Sites.Selected is needed), whether the library can be reached and how many certificates are still on the server. Roles: SUPERADMIN, ADMIN.',
  })
  @ApiResponse({
    status: 200,
    description: 'Storage status',
    schema: {
      example: {
        driver: 'sharepoint',
        sharePoint: {
          configured: true,
          site: 'empresa.sharepoint.com:/sites/GestionHumana',
          library: '(biblioteca principal)',
          folder: 'Incapacidades',
          roles: ['Mail.Send', 'Sites.Selected'],
          ok: true,
          error: null,
        },
        onServer: { inabilities: 0, receptions: 0 },
      },
    },
  })
  async status() {
    const [inabilities, receptions] = await Promise.all([
      this.prisma.inability.count({ where: { documentPath: { not: null }, NOT: { documentPath: { startsWith: 'sharepoint:' } } } }),
      this.prisma.inabilityReception.count({ where: { NOT: { documentPath: { startsWith: 'sharepoint:' } } } }),
    ]);
    return { driver: this.storage.driver, sharePoint: await this.storage.sharePointStatus(), onServer: { inabilities, receptions } };
  }

  @Post('migrate')
  @Roles(Role.SUPERADMIN)
  @ApiOperation({
    summary: 'Move the certificates stored on the server to SharePoint',
    description:
      'Uploads every certificate still stored on the server to SharePoint (Site / Document / "date type name"), checks the copy, ' +
      'saves the new path and deletes the server copy. Safe to run again: certificates already in SharePoint are skipped. Roles: SUPERADMIN.',
  })
  @ApiResponse({
    status: 201,
    description: 'Migration result',
    schema: { example: { moved: 7, missing: [], failed: [] } },
  })
  @ApiResponse({ status: 409, description: 'SharePoint is not configured or cannot be reached' })
  async migrate() {
    const status = await this.storage.sharePointStatus();
    if (this.storage.driver !== 'sharepoint' || !status.ok) {
      throw new HttpException(`SharePoint is not ready: ${status.error ?? 'SHAREPOINT_SITE is not configured'}`, 409);
    }
    const result = { moved: 0, missing: [] as string[], failed: [] as string[] };
    const notSharePoint = { NOT: { documentPath: { startsWith: 'sharepoint:' } } };
    const worker = { select: { dni: true, Site: { select: { name: true } } } };

    const inabilities = await this.prisma.inability.findMany({
      where: { documentPath: { not: null }, ...notSharePoint },
      select: { id: true, documentPath: true, documentName: true, dateDisableStart: true, worker },
    });
    for (const row of inabilities) {
      const label = `inability ${row.id}`;
      try {
        const target = await this.storage.moveToSharePoint(row.documentPath!, row.documentName ?? `incapacidad-${row.id}`, {
          site: row.worker?.Site?.name ?? 'Sin sede',
          dni: row.worker?.dni ?? '',
          date: row.dateDisableStart,
          kind: 'Incapacidad',
        });
        if (!target) {
          result.missing.push(label);
          continue;
        }
        await this.prisma.inability.update({ where: { id: row.id }, data: { documentPath: target } });
        await this.storage.removeLocal(row.documentPath!);
        result.moved++;
      } catch (error: any) {
        result.failed.push(`${label}: ${error?.message ?? error}`);
      }
    }

    const receptions = await this.prisma.inabilityReception.findMany({
      where: notSharePoint,
      select: { id: true, documentPath: true, documentName: true, createAt: true, worker },
    });
    for (const row of receptions) {
      const label = `reception ${row.id}`;
      try {
        const target = await this.storage.moveToSharePoint(row.documentPath, row.documentName, {
          site: row.worker?.Site?.name ?? 'Sin sede',
          dni: row.worker?.dni ?? '',
          date: row.createAt,
          kind: 'Recibida',
        });
        if (!target) {
          result.missing.push(label);
          continue;
        }
        await this.prisma.inabilityReception.update({ where: { id: row.id }, data: { documentPath: target } });
        await this.storage.removeLocal(row.documentPath);
        result.moved++;
      } catch (error: any) {
        result.failed.push(`${label}: ${error?.message ?? error}`);
      }
    }
    return result;
  }
}
