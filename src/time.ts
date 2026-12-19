export interface ParisTimeContext {
  current_datetime_paris: string;
  current_date_iso_paris: string;
  current_day_paris: string;
}

export function formatParisContext(now: Date = new Date()): ParisTimeContext {
  const parts = new Intl.DateTimeFormat('fr-FR', {
    timeZone: 'Europe/Paris',
    weekday: 'long',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);

  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? '';

  const monthName = new Intl.DateTimeFormat('fr-FR', {
    timeZone: 'Europe/Paris',
    month: 'long',
  }).format(now);

  const weekday = get('weekday');
  const year = get('year');
  const month = get('month');
  const day = get('day');
  const hour = get('hour') === '24' ? '00' : get('hour');
  const minute = get('minute');

  const dayNum = String(Number(day));

  return {
    current_datetime_paris: `${weekday} ${dayNum} ${monthName} ${year}, ${hour}h${minute}`,
    current_date_iso_paris: `${year}-${month}-${day}`,
    current_day_paris: weekday,
  };
}
