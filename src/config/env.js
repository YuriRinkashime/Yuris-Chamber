import { z } from 'zod';

export const VALO_REGIONS = ['ap', 'na', 'eu', 'kr', 'br', 'latam'];

export function valorantEnv() {
  return {
    key: process.env.HENRIK_API_KEY?.trim(),
    region: z.enum(VALO_REGIONS).catch('ap').parse(process.env.VALO_DEFAULT_REGION?.trim().toLowerCase()),
  };
}

export const booleanFlag = z.union([
  z.boolean(),
  z.literal([0, 1]).transform(Boolean),
  z.string().trim().pipe(z.stringbool({ truthy: ['true', '1'], falsy: ['false', '0'] })),
]);

export function envFlag(value) {
  return booleanFlag.safeParse(value).data === true;
}

export const dynamicApiUrl = z.string()
  .regex(/^https:\/\/[^/\s@\\?#]+(?:[/?#]|$)/i)
  .pipe(z.url({ protocol: /^https$/ }));
