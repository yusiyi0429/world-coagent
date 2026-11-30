export const CALENDAR_DISCOVERY_WINDOW_MS = 20_000;

export function calendarDiscoveryPending(status: string | null | undefined) {
  return !status || status === 'not_linked' || status === 'calendar_unavailable';
}
