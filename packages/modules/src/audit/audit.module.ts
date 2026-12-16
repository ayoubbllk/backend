import { Module } from '@nestjs/common';
import { AuditQueries } from './application/audit-queries';
import { AuditController } from './interface/audit.controller';

/** Journal d'audit, connexions et événements de sécurité (lecture). */
@Module({ controllers: [AuditController], providers: [AuditQueries] })
export class AuditModule {}
