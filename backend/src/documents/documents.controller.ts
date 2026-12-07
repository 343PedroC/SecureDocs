import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  Req,
  Res,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { ConfigService } from '@nestjs/config';
import { Role, TipoDocumental } from '@prisma/client';
import { DocumentsService } from './documents.service';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';

interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: Role;
}

@ApiTags('Documentos Cifrados del Expediente (RF-05)')
@Controller('documents')
@UseGuards(JwtAuthGuard, RolesGuard)
@ApiBearerAuth()
export class DocumentsController {
  private maxFileSize: number;

  constructor(
    private documents: DocumentsService,
    private config: ConfigService,
  ) {
    this.maxFileSize =
      Number(this.config.get('MAX_FILE_SIZE_MB') ?? 50) * 1024 * 1024;
  }

  @Post()
  @Roles(
    Role.DIRECTOR,
    Role.DOCENTE_SUPERVISOR,
    Role.PASANTE,
    Role.ADMINISTRATIVO,
  )
  @ApiOperation({
    summary: 'Subir documento cifrado AES-256-GCM vinculado a un expediente',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file', 'expedienteId'],
      properties: {
        file: { type: 'string', format: 'binary' },
        expedienteId: { type: 'string' },
        tipoDocumental: { type: 'string' },
      },
    },
  })
  @UseInterceptors(FileInterceptor('file'))
  upload(
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
    @Body('expedienteId') expedienteId?: string,
    @Body('tipoDocumental') tipoDocumental?: TipoDocumental,
  ) {
    if (!file) throw new BadRequestException('Se requiere un archivo');
    if (!expedienteId) {
      throw new BadRequestException(
        'Se requiere expedienteId para vincular el documento al expediente.',
      );
    }
    if (file.size > this.maxFileSize) {
      throw new BadRequestException(
        `El archivo supera el tamaño máximo permitido (${this.maxFileSize / 1024 / 1024} MB)`,
      );
    }
    const allowedMimeTypes = new Set([
      'application/pdf',
      'image/jpeg',
      'image/png',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ]);
    if (!allowedMimeTypes.has(file.mimetype)) {
      throw new BadRequestException(
        'Formato de archivo no permitido. Solo se aceptan PDF, JPG, PNG o DOCX (CUS-04).',
      );
    }
    if (
      tipoDocumental !== undefined &&
      !Object.values(TipoDocumental).includes(tipoDocumental)
    ) {
      throw new BadRequestException(
        `Tipo documental inválido: ${tipoDocumental}.`,
      );
    }
    return this.documents.upload(
      file,
      user.id,
      req.ip,
      expedienteId,
      tipoDocumental,
    );
  }

  @Get(':id/download')
  @Roles(
    Role.DIRECTOR,
    Role.DOCENTE_SUPERVISOR,
    Role.PASANTE,
    Role.ADMINISTRATIVO,
    Role.ADMIN_TI,
  )
  @ApiOperation({
    summary: 'Descargar documento descifrado (valida permisos sobre el expediente)',
  })
  async download(
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const { buffer, originalName, mimeType } = await this.documents.download(
      id,
      user.id,
      req.ip,
    );
    res.set({
      'Content-Type': mimeType,
      'Content-Disposition': `attachment; filename="${encodeURIComponent(originalName)}"`,
      'Content-Length': buffer.length,
    });
    res.end(buffer);
  }
}
