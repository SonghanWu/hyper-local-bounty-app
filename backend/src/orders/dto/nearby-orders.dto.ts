import { IsNumber, IsOptional, Min, Max } from 'class-validator';
import { Transform, Type } from 'class-transformer';

/** Number('') is 0, which would be a place in the ocean. */
const Coordinate = () =>
  Transform(({ value }) => (typeof value === 'string' && !value.trim() ? NaN : Number(value)));

export class NearbyOrdersDto {
  @Coordinate()
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude: number;

  @Coordinate()
  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude: number;

  @Type(() => Number)
  @IsNumber()
  @IsOptional()
  @Min(100)
  @Max(50000)
  radius?: number; // in meters, default 1000m (1km)
}
