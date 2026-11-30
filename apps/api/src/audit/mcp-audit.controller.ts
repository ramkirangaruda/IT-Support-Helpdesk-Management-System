import { Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { IsBoolean, IsIn, IsObject, IsOptional, IsString, MaxLength } from 'class-validator';
import { AuthenticatedUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AuditService } from './audit.service';

export const MCP_TOOLS = [
  'search_kb', 'get_ticket', 'list_my_tickets', 'create_ticket', 'add_comment',
] as const;

function truncateArgs(args: Record<string, unknown> | undefined): Record<string, unknown> {
  const json = JSON.stringify(args ?? {});
  return json.length <= 2000 ? (args ?? {}) : { truncated: json.slice(0, 2000) };
}

export class McpCallDto {
  @IsIn(MCP_TOOLS as unknown as string[])
  tool: string;

  @IsIn(['stdio', 'http'])
  transport: string;

  /** read = executed; preview = confirmation requested; confirmed = write executed */
  @IsIn(['read', 'preview', 'confirmed'])
  phase: string;

  @IsBoolean()
  ok: boolean;

  @IsObject()
  @IsOptional()
  args?: Record<string, unknown>;

  @IsString()
  @MaxLength(300)
  @IsOptional()
  error?: string;
}

/**
 * The MCP server reports each tool call here, using the CALLER'S OWN token, so the audit row
 * is attributed to the real user (never to the MCP server). The calls it makes against the
 * normal API (e.g. creating a ticket) are audited by the API itself as before; this adds the
 * record that the call came in through MCP, including reads and previews.
 */
@Controller('audit/mcp-calls')
export class McpAuditController {
  constructor(private readonly audit: AuditService) {}

  @Post()
  @HttpCode(204)
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  async record(@Body() dto: McpCallDto, @CurrentUser() user: AuthenticatedUser): Promise<void> {
    const args = truncateArgs(dto.args);
    await this.audit.log({
      actorId: user.id,
      entity: 'McpTool',
      entityId: dto.tool,
      action: dto.phase === 'confirmed' ? 'TOOL_CALL_CONFIRMED' : dto.phase === 'preview' ? 'TOOL_CALL_PREVIEW' : 'TOOL_CALL',
      after: { transport: dto.transport, ok: dto.ok, args, ...(dto.error ? { error: dto.error } : {}) },
    });
  }
}
