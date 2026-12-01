import {
  Injectable,
  ForbiddenException,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { v4 as uuidv4 } from 'uuid';
import {
  AuditAction,
  EstadoExpediente,
  Role,
  TipoDocumental,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CryptoService } from '../crypto/crypto.service';
import { StorageService } from '../storage/storage.service';
import { AuditService } from '../audit/audit.service';

@Injectable()
export class DocumentsService {
  constructor(
    private prisma: PrismaService,
    private crypto: CryptoService,
    private storage: StorageService,
    private audit: AuditService,
  ) {}

  async upload(
    file: Express.Multer.File,
    userId: string,
    ip: string | undefined,
    expedienteId: string,
    tipoDocumental?: TipoDocumental,
  ) {
    const exp = await this.prisma.expediente.findUnique({
      where: { id: expedienteId },
    });
    if (!exp) throw new NotFoundException('Expediente no encontrado');

    if (exp.estado === EstadoExpediente.ARCHIVADO) {
      throw new BadRequestException(
        'No se pueden cargar documentos en un expediente archivado.',
      );
    }

    const actor = await this.prisma.user.findUnique({ where: { id: userId } });
    if (actor?.role === Role.PASANTE && exp.pasanteId !== userId) {
      throw new ForbiddenException(
        'Solo el pasante asignado puede cargar documentos en este expediente.',
      );
    }

    const fileBuffer = file.buffer;
    const sha256 = this.crypto.sha256(fileBuffer);
    const { encrypted, iv, authTag } = this.crypto.encrypt(fileBuffer);
    const storageKey = `docs/${uuidv4()}`;

    await this.storage.putObject(storageKey, encrypted);

    const document = await this.prisma.document.create({
      data: {
        ownerId: userId,
        originalName: file.originalname,
        mimeType: file.mimetype,
        size: file.size,
        sha256,
        storageKey,
        encryptionIv: iv,
        encryptionAuthTag: authTag,
        expedienteId,
        tipoDocumental: tipoDocumental ?? TipoDocumental.OTRO,
      },
    });

    await this.audit.log({
      actorId: userId,
      action: AuditAction.DOCUMENT_UPLOADED,
      entityType: 'Document',
      entityId: document.id,
      ipAddress: ip,
      metadata: {
        originalName: file.originalname,
        size: file.size,
        sha256,
        expedienteId,
      },
    });

    return {
      id: document.id,
      originalName: document.originalName,
      mimeType: document.mimeType,
      size: document.size,
      sha256: document.sha256,
      tipoDocumental: document.tipoDocumental,
      createdAt: document.createdAt,
    };
  }

  async download(documentId: string, userId: string, ip?: string) {
    const document = await this.prisma.document.findUnique({
      where: { id: documentId },
      include: { expediente: true },
    });

    if (!document) {
      throw new NotFoundException('Documento no encontrado');
    }

    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    const hasAccess = Boolean(
      user?.role === Role.DIRECTOR ||
        user?.role === Role.ADMIN_TI ||
        user?.role === Role.ADMINISTRATIVO ||
        document.expediente.pasanteId === userId ||
        document.expediente.docenteSupervisorId === userId ||
        (user?.role === Role.DOCENTE_SUPERVISOR &&
          user.areaAsignada === document.expediente.areaJuridica),
    );

    if (!hasAccess) {
      await this.audit.log({
        actorId: userId,
        action: AuditAction.DOCUMENT_ACCESS_DENIED,
        entityType: 'Document',
        entityId: documentId,
        ipAddress: ip,
      });
      throw new ForbiddenException(
        'No tienes permiso para acceder a este documento',
      );
    }

    const encryptedBuffer = await this.storage.getObject(document.storageKey);
    const decrypted = this.crypto.decrypt(
      encryptedBuffer,
      document.encryptionIv,
      document.encryptionAuthTag,
    );

    await this.audit.log({
      actorId: userId,
      action: AuditAction.DOCUMENT_DOWNLOADED,
      entityType: 'Document',
      entityId: document.id,
      ipAddress: ip,
    });

    return {
      buffer: decrypted,
      originalName: document.originalName,
      mimeType: document.mimeType,
    };
  }
}
