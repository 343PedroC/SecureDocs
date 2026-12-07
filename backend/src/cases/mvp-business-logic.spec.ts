jest.mock('uuid', () => ({ v4: () => 'mock-uuid-1' }));

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  AreaJuridica,
  AuditAction,
  EstadoEscrito,
  EstadoExpediente,
  NivelSensibilidad,
  Role,
  TipoActuacion,
} from '@prisma/client';
import { CasesService } from './cases.service';
import { LegalDraftsService } from '../legal-drafts/legal-drafts.service';
import { ProceedingsService } from '../proceedings/proceedings.service';
import { DocumentsService } from '../documents/documents.service';
import { AdmissionsService } from '../admissions/admissions.service';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';
import { CryptoService } from '../crypto/crypto.service';

describe('MVP Business Logic Compliance (SecureDocs)', () => {
  const createPrismaMock = () => {
    const prisma: any = {
      user: { findUnique: jest.fn(), findMany: jest.fn() },
      cliente: { findUnique: jest.fn(), create: jest.fn(), findMany: jest.fn() },
      expediente: {
        findUnique: jest.fn(),
        findMany: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      escritoProcesal: {
        findUnique: jest.fn(),
        findMany: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        count: jest.fn(),
      },
      actuacionProcesal: {
        findUnique: jest.fn(),
        findMany: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        count: jest.fn(),
      },
      solicitudCierre: {
        findUnique: jest.fn(),
        upsert: jest.fn(),
        update: jest.fn(),
      },
      document: {
        findUnique: jest.fn(),
        create: jest.fn(),
      },
      auditLog: {
        create: jest.fn().mockResolvedValue({ id: 'audit-1' }),
      },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    return prisma;
  };

  const directorUser = {
    id: 'dir-1',
    email: 'dir@test.co',
    name: 'Director',
    role: Role.DIRECTOR,
  };
  const docenteCivilUser = {
    id: 'doc-civil',
    email: 'doc@test.co',
    name: 'Docente Civil',
    role: Role.DOCENTE_SUPERVISOR,
  };
  const otroDocenteCivilUser = {
    id: 'doc-civil-2',
    email: 'doc2@test.co',
    name: 'Otro Docente Civil',
    role: Role.DOCENTE_SUPERVISOR,
  };
  const pasanteAUser = {
    id: 'pas-a',
    email: 'pasa@test.co',
    name: 'Pasante A',
    role: Role.PASANTE,
  };
  const pasanteBUser = {
    id: 'pas-b',
    email: 'pasb@test.co',
    name: 'Pasante B',
    role: Role.PASANTE,
  };
  const adminRecepUser = {
    id: 'adm-1',
    email: 'adm@test.co',
    name: 'Recepcion',
    role: Role.ADMINISTRATIVO,
  };
  const adminTiUser = {
    id: 'ti-1',
    email: 'ti@test.co',
    name: 'Admin TI',
    role: Role.ADMIN_TI,
  };

  it('C-1: bloquea acceso cruzado a escritos y actuaciones de otro pasante', async () => {
    const prisma = createPrismaMock();
    const audit = { log: jest.fn() } as any;
    const drafts = new LegalDraftsService(prisma, audit);
    const proceedings = new ProceedingsService(prisma, audit);

    prisma.expediente.findUnique.mockResolvedValue({
      id: 'exp-1',
      areaJuridica: AreaJuridica.CIVIL,
      sensibilidad: NivelSensibilidad.NORMAL,
      estado: EstadoExpediente.ASIGNADO,
      pasanteId: 'pas-a',
      docenteSupervisorId: 'doc-civil',
    });
    prisma.escritoProcesal.findUnique.mockResolvedValue({
      id: 'esc-1',
      autorId: 'pas-a',
      expediente: {
        id: 'exp-1',
        areaJuridica: AreaJuridica.CIVIL,
        sensibilidad: NivelSensibilidad.NORMAL,
        estado: EstadoExpediente.ASIGNADO,
        pasanteId: 'pas-a',
        docenteSupervisorId: 'doc-civil',
      },
    });

    await expect(drafts.findByExpediente('exp-1', pasanteBUser)).rejects.toThrow(
      ForbiddenException,
    );
    await expect(drafts.findOne('esc-1', pasanteBUser)).rejects.toThrow(
      ForbiddenException,
    );
    await expect(
      proceedings.findByExpediente('exp-1', pasanteBUser),
    ).rejects.toThrow(ForbiddenException);
  });

  it('C-2: findAll combina búsqueda y alcance del docente con AND sin sobrescribir where.OR', async () => {
    const prisma = createPrismaMock();
    const cases = new CasesService(prisma, { log: jest.fn() } as any);

    prisma.user.findUnique.mockResolvedValue({ areaAsignada: AreaJuridica.CIVIL });
    prisma.expediente.findMany.mockResolvedValue([]);

    await cases.findAll(docenteCivilUser, { search: 'tutela' });

    const callArg = prisma.expediente.findMany.mock.calls[0][0];
    expect(callArg.where.AND).toHaveLength(2);
    expect(callArg.where.AND[0]).toEqual({
      OR: [
        { docenteSupervisorId: 'doc-civil' },
        {
          areaJuridica: AreaJuridica.CIVIL,
          sensibilidad: { not: NivelSensibilidad.MAXIMA_SENSIBILIDAD },
        },
      ],
    });
    expect(callArg.where.AND[1].OR).toHaveLength(3);
  });

  it('C-3: MAXIMA_SENSIBILIDAD (RN02) bloquea ADMINISTRATIVO, ADMIN_TI y docente de área no asignado en casos y documentos', async () => {
    const prisma = createPrismaMock();
    const audit = { log: jest.fn() } as any;
    const cases = new CasesService(prisma, audit);
    const crypto = new CryptoService({
      get: () => Buffer.alloc(32, 7).toString('base64'),
    } as any);
    crypto.onModuleInit();
    const storage = { getObject: jest.fn() } as any;
    const docs = new DocumentsService(prisma, crypto, storage, audit);

    const expSensible = {
      id: 'exp-sens',
      radicado: 'CJ-2026-0009',
      areaJuridica: AreaJuridica.CIVIL,
      sensibilidad: NivelSensibilidad.MAXIMA_SENSIBILIDAD,
      estado: EstadoExpediente.EN_TRAMITE,
      docenteSupervisorId: 'doc-civil',
      pasanteId: 'pas-a',
      escritos: [],
      actuaciones: [],
    };

    prisma.expediente.findUnique.mockResolvedValue(expSensible);
    prisma.user.findUnique.mockResolvedValue({ areaAsignada: AreaJuridica.CIVIL });

    await expect(cases.findOne('exp-sens', adminRecepUser)).rejects.toThrow(
      ForbiddenException,
    );
    await expect(cases.findOne('exp-sens', adminTiUser)).rejects.toThrow(
      ForbiddenException,
    );
    await expect(cases.findOne('exp-sens', otroDocenteCivilUser)).rejects.toThrow(
      ForbiddenException,
    );
    await expect(cases.findOne('exp-sens', docenteCivilUser)).resolves.toMatchObject({
      id: 'exp-sens',
    });
    await expect(cases.findOne('exp-sens', pasanteAUser)).resolves.toMatchObject({
      id: 'exp-sens',
    });
    await expect(cases.findOne('exp-sens', pasanteBUser)).rejects.toThrow(
      ForbiddenException,
    );

    const drafts = new LegalDraftsService(prisma, audit);
    const proceedings = new ProceedingsService(prisma, audit);
    const expNormal = {
      ...expSensible,
      id: 'exp-norm',
      sensibilidad: NivelSensibilidad.NORMAL,
    };
    prisma.expediente.findUnique.mockResolvedValue(expNormal);
    prisma.escritoProcesal.findMany.mockResolvedValue([]);
    prisma.actuacionProcesal.findMany.mockResolvedValue([]);
    await expect(drafts.findByExpediente('exp-norm', adminRecepUser)).resolves.toEqual([]);
    await expect(drafts.findByExpediente('exp-norm', adminTiUser)).resolves.toEqual([]);
    await expect(proceedings.findByExpediente('exp-norm', adminRecepUser)).resolves.toEqual([]);
    await expect(proceedings.findByExpediente('exp-norm', adminTiUser)).resolves.toEqual([]);

    const plain = Buffer.from('prueba confidencial');
    const sha256 = crypto.sha256(plain);
    const { encrypted, iv, authTag } = crypto.encrypt(plain);
    prisma.document.findUnique.mockResolvedValue({
      id: 'doc-1',
      expedienteId: 'exp-sens',
      originalName: 'prueba.pdf',
      mimeType: 'application/pdf',
      sha256,
      storageKey: 'docs/1',
      encryptionIv: iv,
      encryptionAuthTag: authTag,
      expediente: expSensible,
    });
    storage.getObject.mockResolvedValue(encrypted);

    prisma.user.findUnique.mockResolvedValue({
      id: 'adm-1',
      role: Role.ADMINISTRATIVO,
    });
    await expect(docs.download('doc-1', 'adm-1')).rejects.toThrow(ForbiddenException);
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: AuditAction.DOCUMENT_ACCESS_DENIED }),
    );

    prisma.user.findUnique.mockResolvedValue({
      id: 'doc-civil',
      role: Role.DOCENTE_SUPERVISOR,
      areaAsignada: AreaJuridica.CIVIL,
    });
    const downloaded = await docs.download('doc-1', 'doc-civil');
    expect(downloaded.buffer.toString()).toBe('prueba confidencial');
  });

  it('M-1: expediente ARCHIVADO es inmutable para escritos, términos y cierre', async () => {
    const prisma = createPrismaMock();
    const audit = { log: jest.fn() } as any;
    const cases = new CasesService(prisma, audit);
    const drafts = new LegalDraftsService(prisma, audit);
    const proceedings = new ProceedingsService(prisma, audit);

    const expArchivado = {
      id: 'exp-arch',
      radicado: 'CJ-2026-0010',
      areaJuridica: AreaJuridica.CIVIL,
      sensibilidad: NivelSensibilidad.NORMAL,
      estado: EstadoExpediente.ARCHIVADO,
      pasanteId: 'pas-a',
      docenteSupervisorId: 'doc-civil',
      solicitudCierre: { avalDocente: true },
    };

    prisma.escritoProcesal.findUnique.mockResolvedValue({
      id: 'esc-1',
      autorId: 'pas-a',
      estado: EstadoEscrito.BORRADOR,
      expediente: expArchivado,
    });
    prisma.actuacionProcesal.findUnique.mockResolvedValue({
      id: 'act-1',
      expediente: expArchivado,
    });
    prisma.expediente.findUnique.mockResolvedValue(expArchivado);

    await expect(
      drafts.update('esc-1', { contenido: 'edit' }, pasanteAUser),
    ).rejects.toThrow(BadRequestException);
    await expect(drafts.submitForReview('esc-1', pasanteAUser)).rejects.toThrow(
      BadRequestException,
    );
    await expect(
      proceedings.completeTerm('act-1', directorUser),
    ).rejects.toThrow(BadRequestException);
    await expect(
      cases.endorseClose('exp-arch', { observacionesDocente: 'ok' }, directorUser),
    ).rejects.toThrow(BadRequestException);
    await expect(
      cases.approveClose(
        'exp-arch',
        { devolucionOriginalesUsuario: true },
        directorUser,
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('M-2 y M-3: cierre exige sin términos pendientes, reinicio de aval, aval previo y devolución de originales en transacción', async () => {
    const prisma = createPrismaMock();
    const cases = new CasesService(prisma, { log: jest.fn() } as any);

    prisma.expediente.findUnique.mockResolvedValue({
      id: 'exp-1',
      radicado: 'CJ-2026-0001',
      areaJuridica: AreaJuridica.CIVIL,
      sensibilidad: NivelSensibilidad.NORMAL,
      estado: EstadoExpediente.EN_TRAMITE,
      pasanteId: 'pas-a',
      docenteSupervisorId: 'doc-civil',
    });

    await expect(
      cases.requestClose(
        'exp-1',
        { informeFinalPasante: 'Informe', motivoCierre: 'Sentencia' },
        pasanteBUser,
      ),
    ).rejects.toThrow(ForbiddenException);

    prisma.actuacionProcesal.count.mockResolvedValue(1);
    await expect(
      cases.requestClose(
        'exp-1',
        { informeFinalPasante: 'Informe', motivoCierre: 'Sentencia' },
        pasanteAUser,
      ),
    ).rejects.toThrow(BadRequestException);

    prisma.actuacionProcesal.count.mockResolvedValue(0);
    prisma.expediente.update.mockResolvedValue({
      id: 'exp-1',
      estado: EstadoExpediente.PENDIENTE_CIERRE,
    });
    await cases.requestClose(
      'exp-1',
      { informeFinalPasante: 'Nuevo informe', motivoCierre: 'Sentencia' },
      pasanteAUser,
    );
    expect(prisma.solicitudCierre.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ avalDocente: false }),
      }),
    );

    prisma.expediente.findUnique.mockResolvedValue({
      id: 'exp-1',
      radicado: 'CJ-2026-0001',
      areaJuridica: AreaJuridica.CIVIL,
      sensibilidad: NivelSensibilidad.NORMAL,
      estado: EstadoExpediente.PENDIENTE_CIERRE,
      solicitudCierre: { id: 'sol-1', avalDocente: true },
    });

    await expect(
      cases.approveClose(
        'exp-1',
        { devolucionOriginalesUsuario: false },
        directorUser,
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('M-4 y M-5: no se revisa escrito sin envío previo ni se radica memorial sin escrito APROBADO (RN07)', async () => {
    const prisma = createPrismaMock();
    const audit = { log: jest.fn() } as any;
    const drafts = new LegalDraftsService(prisma, audit);
    const proceedings = new ProceedingsService(prisma, audit);

    prisma.escritoProcesal.findUnique.mockResolvedValue({
      id: 'esc-1',
      autorId: 'pas-a',
      estado: EstadoEscrito.BORRADOR,
      expediente: {
        id: 'exp-1',
        radicado: 'CJ-2026-0001',
        areaJuridica: AreaJuridica.CIVIL,
        sensibilidad: NivelSensibilidad.NORMAL,
        estado: EstadoExpediente.ASIGNADO,
        pasanteId: 'pas-a',
        docenteSupervisorId: 'doc-civil',
      },
    });
    prisma.user.findUnique.mockResolvedValue({ areaAsignada: AreaJuridica.CIVIL });

    await expect(
      drafts.review(
        'esc-1',
        { accion: 'APROBAR', observacionesDocente: 'OK' },
        docenteCivilUser,
      ),
    ).rejects.toThrow(BadRequestException);

    prisma.expediente.findUnique.mockResolvedValue({
      id: 'exp-1',
      radicado: 'CJ-2026-0001',
      areaJuridica: AreaJuridica.CIVIL,
      sensibilidad: NivelSensibilidad.NORMAL,
      estado: EstadoExpediente.ASIGNADO,
      pasanteId: 'pas-a',
      docenteSupervisorId: 'doc-civil',
    });
    prisma.escritoProcesal.count.mockResolvedValue(0);

    await expect(
      proceedings.create(
        {
          expedienteId: 'exp-1',
          tipo: TipoActuacion.RADICACION_MEMORIAL,
          descripcion: 'Radicación sin aval',
        },
        pasanteAUser,
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('M-7: término vencido hace menos de 24 horas reporta VENCIDO en lugar de ALERTA_1_DIA', async () => {
    const prisma = createPrismaMock();
    const proceedings = new ProceedingsService(prisma, { log: jest.fn() } as any);

    const dosHorasAtras = new Date(Date.now() - 2 * 60 * 60 * 1000);
    prisma.actuacionProcesal.findMany.mockResolvedValue([
      {
        id: 'act-1',
        expedienteId: 'exp-1',
        descripcion: 'Término vencido hoy',
        fechaVencimientoTermino: dosHorasAtras,
        expediente: {
          id: 'exp-1',
          radicado: 'CJ-2026-0001',
          tipoCaso: 'Tutela',
          pasante: null,
          docenteSupervisor: null,
        },
      },
    ]);

    const alerts = await proceedings.getAlerts(directorUser);
    expect(alerts[0].nivelAlerta).toBe('VENCIDO');
    expect(Object.is(alerts[0].diasRestantes, -0)).toBe(false);
  });

  it('M-9, M-11, M-12 y RN04: reintento en colisión de radicado, conflicto por documento/tildes, área y admisibilidad', async () => {
    const prisma = createPrismaMock();
    const cases = new CasesService(prisma, { log: jest.fn() } as any);

    prisma.cliente.findUnique.mockResolvedValue({
      id: 'cli-no-apto',
      consentimientoHabeasData: true,
      estrato: 5,
      grupoSisben: 'D1',
      declaracionIndefension: false,
      esVictimaViolencia: false,
      esMenorEdad: false,
    });
    await expect(
      cases.createCase(
        {
          clienteId: 'cli-no-apto',
          areaJuridica: AreaJuridica.CIVIL,
          tipoCaso: 'Consulta privada',
        },
        directorUser,
      ),
    ).rejects.toThrow(BadRequestException);

    prisma.cliente.findUnique.mockResolvedValue({
      id: 'cli-1',
      consentimientoHabeasData: true,
      estrato: 1,
      grupoSisben: 'A1',
      declaracionIndefension: true,
      esVictimaViolencia: false,
      esMenorEdad: false,
    });
    prisma.expediente.findMany.mockResolvedValue([{ radicado: `CJ-${new Date().getFullYear()}-0001` }]);
    let call = 0;
    prisma.expediente.create.mockImplementation(async ({ data }: any) => {
      call++;
      if (call === 1) {
        const err: any = new Error('Unique constraint');
        err.code = 'P2002';
        throw err;
      }
      return { id: 'exp-new', ...data };
    });

    const created = await cases.createCase(
      {
        clienteId: 'cli-1',
        areaJuridica: AreaJuridica.CIVIL,
        tipoCaso: 'Alimentos',
      },
      directorUser,
    );
    expect(created).toBeDefined();
    expect(prisma.expediente.create).toHaveBeenCalledTimes(2);

    prisma.expediente.findUnique.mockResolvedValue({
      id: 'exp-1',
      radicado: 'CJ-2026-0001',
      areaJuridica: AreaJuridica.CIVIL,
      sensibilidad: NivelSensibilidad.NORMAL,
      estado: EstadoExpediente.ADMITIDO,
      contraparteNombre: 'Pérez Juan',
      contraparteDocumento: '1098765432',
    });
    prisma.user.findUnique.mockResolvedValue({
      id: 'pas-a',
      name: 'Juan Perez',
      role: Role.PASANTE,
      isActive: true,
      fechaEgreso: null,
      acuerdoConfidencialidad: true,
      areaAsignada: AreaJuridica.CIVIL,
      documentoIdentidad: '1098765432',
      maxCasosActivos: 5,
      expedientesComoPasante: [],
    });

    await expect(
      cases.assignCase('exp-1', { pasanteId: 'pas-a' }, directorUser),
    ).rejects.toThrow(ConflictException);
  });

  it('RN04 y L-2: Admissions evalúa Sisbén y JwtStrategy bloquea pasante egresado', async () => {
    const prisma = createPrismaMock();
    const admissions = new AdmissionsService(prisma, { log: jest.fn() } as any);
    prisma.cliente.findUnique.mockResolvedValue(null);
    prisma.cliente.create.mockImplementation(async ({ data }: any) => ({
      id: 'cli-sisben',
      ...data,
    }));

    const res = await admissions.createClient({
      tipoDocumento: 'CC',
      numeroDocumento: '999888777',
      nombreCompleto: 'Ciudadano Sisben B',
      estrato: 4,
      grupoSisben: 'B2',
      declaracionIndefension: false,
      consentimientoHabeasData: true,
    });
    expect(res.esAdmisible).toBe(true);

    const strategy = new JwtStrategy(
      { getOrThrow: () => 'jwt-secret' } as any,
      prisma,
    );
    prisma.user.findUnique.mockResolvedValue({
      id: 'pas-egresado',
      email: 'egresado@test.co',
      name: 'Egresado',
      role: Role.PASANTE,
      isActive: true,
      fechaEgreso: new Date(Date.now() - 86_400_000),
    });

    await expect(
      strategy.validate({ sub: 'pas-egresado', email: 'egresado@test.co' }),
    ).rejects.toThrow(UnauthorizedException);
  });
});
