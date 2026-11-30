import { ApiProperty } from '@nestjs/swagger';
import { IsEmail, IsIn, IsOptional, MaxLength } from 'class-validator';

export class RequestEmailVerificationDto {
  @ApiProperty({ example: 'user@example.com', maxLength: 320 })
  @IsEmail()
  @MaxLength(320)
  email!: string;

  @ApiProperty({ enum: ['ru', 'uk', 'en'], required: false })
  @IsOptional()
  @IsIn(['ru', 'uk', 'en'])
  locale?: 'ru' | 'uk' | 'en';
}
