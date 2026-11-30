import { IsBoolean } from 'class-validator';

export class ResolveActionDto {
  @IsBoolean()
  approve: boolean;
}
