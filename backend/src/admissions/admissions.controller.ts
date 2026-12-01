import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { AdmissionsService } from './admissions.service';
import { CreateClienteDto } from './dto/create-cliente.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { Role } from '@prisma/client';

@ApiTags('Admisiones y Recepción (CUN-01)')
@Controller('admissions')
@UseGuards(JwtAuthGuard, RolesGuard)
@ApiBearerAuth()
export class AdmissionsController {
  constructor(private admissions: AdmissionsService) {}

  @Post('clients')
  @Roles(Role.DIRECTOR, Role.DOCENTE_SUPERVISOR, Role.PASANTE, Role.ADMINISTRATIVO)
  @ApiOperation({ summary: 'Registrar nuevo usuario/cliente con validación de Hábeas Data (RF-01, RF-02)' })
  createClient(@Body() dto: CreateClienteDto) {
    return this.admissions.createClient(dto);
  }

  @Get('clients')
  @Roles(Role.DIRECTOR, Role.DOCENTE_SUPERVISOR, Role.PASANTE, Role.ADMINISTRATIVO)
  @ApiOperation({ summary: 'Buscar clientes por documento o nombre' })
  @ApiQuery({ name: 'q', required: false, description: 'Cédula o nombre' })
  searchClients(@Query('q') q?: string) {
    return this.admissions.searchClients(q ?? '');
  }

  @Get('clients/:id')
  @Roles(Role.DIRECTOR, Role.DOCENTE_SUPERVISOR, Role.PASANTE, Role.ADMINISTRATIVO)
  @ApiOperation({ summary: 'Obtener detalle del cliente y sus antecedentes en el consultorio' })
  getClientById(@Param('id') id: string) {
    return this.admissions.getClientById(id);
  }
}
