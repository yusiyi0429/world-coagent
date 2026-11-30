const valid = (p) => /^\d{4}-(?:0[1-9]|1[0-2])$/u.test(p || '');
export const beijingPeriod = (at) => new Date(new Date(at).getTime() + 8 * 3600000).toISOString().slice(0, 7);
const month = (s) =>
  /^\d+$/u.test(s)
    ? Number(s)
    : s === '十'
      ? 10
      : s === '十一'
        ? 11
        : s === '十二'
          ? 12
          : '一二三四五六七八九'.indexOf(s) + 1;
export function requestedPeriod(text, { at = Date.now(), previous = null } = {}) {
  const current = beijingPeriod(at),
    year = Number(current.slice(0, 4)),
    m = Number(current.slice(5));
  let match;
  if (
    (match = String(text).match(
      /(?<![0-9一二三四五六七八九十])(?:(20\d{2})\s*年\s*)?(1[0-2]|0?[1-9]|十二|十一|十|[一二三四五六七八九])\s*月(?:份)?/u,
    ))
  ) {
    const n = month(match[2]);
    return (
      String(match[1] || (/去年/u.test(text) ? year - 1 : /明年/u.test(text) ? year + 1 : year)) +
      '-' +
      String(n).padStart(2, '0')
    );
  }
  if ((match = String(text).match(/(20\d{2})-(0[1-9]|1[0-2])(?:\b|月)/u))) return match[1] + '-' + match[2];
  if (/上个?月/u.test(text)) {
    const d = new Date(Date.UTC(year, m - 2, 1));
    return d.toISOString().slice(0, 7);
  }
  if (/下个?月/u.test(text)) {
    const d = new Date(Date.UTC(year, m, 1));
    return d.toISOString().slice(0, 7);
  }
  if (/本月|这个月|当月/u.test(text)) return current;
  return valid(previous) ? previous : current;
}
