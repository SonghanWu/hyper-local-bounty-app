/**
 * Where people who haven't taken a gig see it: the middle of a cell of about
 * 220 by 220 metres, so at most 160 metres off. A grid, rather than a random
 * shift, so that several gigs from one home don't give it away together.
 * Everything others can search or measure by uses this spot too.
 */
const CELLS_PER_DEGREE = 500;
/** The cells don't get any wider this close to the poles. */
const NARROWEST = 0.01;
/** More than a gig can be from its public spot. */
export const MAX_SHIFT_METERS = 300;

export function publicSpot(exact: { latitude: number | string; longitude: number | string }) {
  const latitude = Math.min((Math.floor(Number(exact.latitude) * CELLS_PER_DEGREE) + 0.5) / CELLS_PER_DEGREE, 90);
  const perDegree = CELLS_PER_DEGREE * Math.max(Math.cos((latitude * Math.PI) / 180), NARROWEST);
  const longitude = Math.max(Math.min((Math.floor(Number(exact.longitude) * perDegree) + 0.5) / perDegree, 180), -180);
  return { latitude: Number(latitude.toFixed(6)), longitude: Number(longitude.toFixed(6)) };
}

const LATITUDE = `LEAST((floor(CAST(order.latitude AS float8) * ${CELLS_PER_DEGREE}) + 0.5) / ${CELLS_PER_DEGREE}, 90)`;
const PER_DEGREE = `(${CELLS_PER_DEGREE} * GREATEST(cos(radians(${LATITUDE})), ${NARROWEST}))`;
const LONGITUDE = `GREATEST(LEAST((floor(CAST(order.longitude AS float8) * ${PER_DEGREE}) + 0.5) / ${PER_DEGREE}, 180), -180)`;
/** The same for a query on orders, as a geography. */
export const PUBLIC_SPOT_SQL = `ST_MakePoint(
  round((${LONGITUDE})::numeric, 6)::float8,
  round((${LATITUDE})::numeric, 6)::float8
)::geography`;
