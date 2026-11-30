import { Type } from 'class-transformer';
import { IsInt, IsString, Max, MaxLength, Min, MinLength, IsOptional } from 'class-validator';

export class KbSearchDto {
  @IsString()
  @MinLength(2)
  @MaxLength(500)
  query: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10)
  @IsOptional()
  k?: number;
}
