import { z } from 'zod';

export const geoLatitude = 85.05112878;
export const coordinates = z.strictObject({
  lat: z.number().min(-geoLatitude).max(geoLatitude),
  lng: z.number().min(-180).max(180),
});
export const riderId = z.uuid().toLowerCase();
export const metadata = coordinates.extend({
  rider_id: z.uuid(), timestamp: z.int().nonnegative(), sequence: z.int().nonnegative(),
  type: z.literal('RIDER_LOCATION_UPDATED'),
});
