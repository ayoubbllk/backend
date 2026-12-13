export const BUSINESS_TIMEZONE = 'Africa/Algiers';

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = {
  now: () => new Date(),
};

const dateFormatters = new Map<string, Intl.DateTimeFormat>();

/** Date de la « journée métier » (AAAA-MM-JJ) dans le fuseau donné. */
export function businessDate(at: Date, timeZone: string = BUSINESS_TIMEZONE): string {
  let formatter = dateFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    dateFormatters.set(timeZone, formatter);
  }
  return formatter.format(at);
}
