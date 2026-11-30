import { Global, Module } from '@nestjs/common';
import { AuditService } from './audit.service';
import { McpAuditController } from './mcp-audit.controller';

@Global()
@Module({
  controllers: [McpAuditController],
  providers: [AuditService],
  exports: [AuditService],
})
export class AuditModule {}
