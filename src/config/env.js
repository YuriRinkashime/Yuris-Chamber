import { z } from 'zod';

export const booleanFlag = z.union([
  z.boolean(),
  z.stringbool({ truthy: ['true', '1'], falsy: ['false', '0'] }),
]);

export function envFlag(value) {
  return booleanFlag.safeParse(value?.trim()).data === true;
}

export const dynamicApiUrl = z.string()
  .regex(/^https:\/\/[^/\s@\\?#]+(?:[/?#]|$)/i)
  .pipe(z.url({ protocol: /^https$/ }));
