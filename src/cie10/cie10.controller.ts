import {
  BadRequestException,
  Controller,
  Get,
  HttpException,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from 'src/auth/guards/jwt-auth.guard';
import { RolesGuard } from 'src/auth/guards/roles.guard';
import { Roles } from 'src/auth/decorators/roles.decorator';
import { Cie10Service } from './cie10.service';

const EXAMPLE = [{ code: 'M545', description: 'Lumbago no especificado' }];

@ApiTags('CIE-10')
@Controller('cie10')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard, RolesGuard)
@ApiResponse({ status: 401, description: 'Missing, invalid or expired token' })
@ApiResponse({ status: 403, description: 'User role is not allowed' })
export class Cie10Controller {
  constructor(private readonly cie10Service: Cie10Service) {}

  private handle<T>(response: T) {
    const error = response as { status?: number; message?: string };
    if (typeof error?.status === 'number' && error.message) throw new HttpException(error.message, error.status);
    return response;
  }

  @Get()
  @Roles(Role.SUPERADMIN, Role.ADMIN, Role.GH, Role.NOMINA)
  @ApiOperation({
    summary: 'Search CIE-10 diagnoses',
    description: 'Searches by code (prefix, e.g. M54) or by name (contains, without accents). Codes first. Roles: SUPERADMIN, ADMIN, GH, NOMINA.',
  })
  @ApiQuery({ name: 'search', required: true, example: 'lumbago', description: 'Code or name, at least 2 characters' })
  @ApiQuery({ name: 'limit', required: false, example: 20, description: 'Maximum results (up to 50)' })
  @ApiResponse({ status: 200, description: 'Matching diagnoses', schema: { example: EXAMPLE } })
  search(@Query('search') search = '', @Query('limit') limit?: string) {
    return this.cie10Service.search(search, limit ? Number(limit) || 20 : 20);
  }

  @Get('codes')
  @Roles(Role.SUPERADMIN, Role.ADMIN, Role.GH, Role.NOMINA)
  @ApiOperation({
    summary: 'Get CIE-10 names by code',
    description: 'Names of the given codes. Codes that are not in the catalog are left out. Roles: SUPERADMIN, ADMIN, GH, NOMINA.',
  })
  @ApiQuery({ name: 'codes', required: true, example: 'M545,S400', description: 'Comma-separated codes (up to 100)' })
  @ApiResponse({ status: 200, description: 'Diagnoses found', schema: { example: EXAMPLE } })
  byCodes(@Query('codes') codes = '') {
    return this.cie10Service.byCodes(codes.split(','));
  }

  @Get('summary')
  @Roles(Role.SUPERADMIN, Role.ADMIN, Role.GH, Role.NOMINA)
  @ApiOperation({ summary: 'CIE-10 catalog size', description: 'Number of codes loaded, by source. Roles: SUPERADMIN, ADMIN, GH, NOMINA.' })
  @ApiResponse({ status: 200, description: 'Catalog size', schema: { example: { total: 12000, sources: [{ source: 'TablaReferencia_CIE10.xlsx', codes: 12000 }] } } })
  summary() {
    return this.cie10Service.count();
  }

  @Post('import')
  @Roles(Role.SUPERADMIN, Role.ADMIN)
  @ApiOperation({
    summary: 'Import CIE-10 file',
    description:
      'Loads or updates codes from a file: Excel/CSV with a "Codigo" column and a "Nombre" or "Descripcion" column ' +
      '(SISPRO reference table), or a FHIR CodeSystem/ValueSet JSON. Existing codes are updated. Roles: SUPERADMIN, ADMIN.',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({ schema: { type: 'object', required: ['file'], properties: { file: { type: 'string', format: 'binary' } } } })
  @ApiResponse({ status: 201, description: 'Import result', schema: { example: { source: 'cie10.xlsx', received: 12010, imported: 12000, created: 11605, skipped: 10, total: 12000 } } })
  @ApiResponse({ status: 400, description: 'Missing file' })
  @ApiResponse({ status: 413, description: 'File exceeds 20 MB' })
  @ApiResponse({ status: 415, description: 'Unsupported file type' })
  @ApiResponse({ status: 422, description: 'The file has no CIE-10 codes or could not be read' })
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 20 * 1024 * 1024 } }))
  async importFile(@UploadedFile() file?: { buffer: Buffer; originalname: string }) {
    if (!file) throw new BadRequestException('file is required');
    return this.handle(await this.cie10Service.importFile(file));
  }

  @Post('import/remote')
  @Roles(Role.SUPERADMIN, Role.ADMIN)
  @ApiOperation({
    summary: 'Import CIE-10 from a public source',
    description:
      'source=sispro (default): complete reference table of SISPRO (Ministerio de Salud, about 12,600 codes, read page by page). ' +
      'source=ihce: FHIR CodeSystem of the IHCE, only a fragment (about 400 codes). Existing codes are updated. ' +
      'When the catalog is empty the server loads SISPRO by itself on start (CIE10_AUTO_IMPORT=false disables it). Roles: SUPERADMIN, ADMIN.',
  })
  @ApiQuery({ name: 'source', required: false, enum: ['sispro', 'ihce'], example: 'sispro' })
  @ApiResponse({ status: 201, description: 'Import result', schema: { example: { source: 'SISPRO', received: 12634, imported: 12634, created: 12239, skipped: 0, total: 12634 } } })
  @ApiResponse({ status: 400, description: 'Invalid source' })
  @ApiResponse({ status: 502, description: 'The public source is unavailable or returned an incomplete table' })
  async importRemote(@Query('source') source = 'sispro') {
    if (source !== 'sispro' && source !== 'ihce') throw new BadRequestException('source must be sispro or ihce');
    return this.handle(await this.cie10Service.importRemote(source));
  }
}
