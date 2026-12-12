/** 共享的日期解析：严格校验日历日期，调用方决定是否允许无年份日期顺延到下一年。 */
/** 将常见中文和数字日期描述转成 DatePicker 默认可接受的 YYYY-MM-DD。 */
export function normalizeDateOption(option: string, baseDate = new Date(), futureBias = false): string | null {
  const trimmed = option.trim().replace(/\s+/gu, '').replace(/[．。]/gu, '.');
  const relativeDays: Record<string, number> = {
    今天: 0,
    今日: 0,
    明天: 1,
    明日: 1,
    后天: 2,
    大后天: 3,
    昨天: -1,
    昨日: -1,
    前天: -2,
  };
  if (Object.hasOwn(relativeDays, trimmed)) {
    return formatDate(addDays(baseDate, relativeDays[trimmed] ?? 0));
  }
  const offset = /^(\d+)天(后|前)$/u.exec(trimmed);
  if (offset) {
    const date = addDays(baseDate, Number(offset[1]) * (offset[2] === '前' ? -1 : 1));
    return Number.isNaN(date.getTime()) ? null : formatDate(date);
  }

  const explicit = parseExplicitDate(trimmed, baseDate, futureBias);
  return explicit ? formatDate(explicit) : null;
}

/** 严格校验给出的时分秒；原生日期框不接收时间，日期时间框缺少时间时按当天零点填写。 */
export function normalizeDateInputValue(option: string, inputType = 'text', baseDate = new Date()): string | null {
  const match = /^(.*?)(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/u.exec(option.trim().replace(/：/gu, ':'));
  if (!match) return null;
  const date = normalizeDateOption(match[1], baseDate);
  if (!date || (inputType === 'date' && match[2])) return null;
  if (!match[2] && !['datetime-local', 'datetime'].includes(inputType)) return date;
  const hours = Number(match[2] ?? 0), minutes = Number(match[3] ?? 0), seconds = Number(match[4] ?? 0);
  if (hours > 23 || minutes > 59 || seconds > 59) return null;
  const time = [hours, minutes, seconds].map(value => String(value).padStart(2, '0')).join(':');
  return `${date}${inputType === 'datetime-local' ? 'T' : ' '}${time}`;
}

/** 解析数字日期及今年、明年等年份限定；缺少年份时按调用方指定的当年或顺延规则处理。 */
function parseExplicitDate(input: string, baseDate: Date, futureBias: boolean): Date | null {
  const normalized = input
    .replace(/^(今年|明年|后年|去年)/u, year => `${baseDate.getFullYear() + ({ 今年: 0, 明年: 1, 后年: 2, 去年: -1 }[year] ?? 0)}年`)
    .replace(/[号日]/g, '')
    .replace(/年|\/|\.|-/g, '-')
    .replace(/月/g, '-')
    .trim();
  const compact = input.trim();
  const currentYear = baseDate.getFullYear();

  const ymd = normalized.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (ymd) {
    return createValidDate(Number(ymd[1]), Number(ymd[2]), Number(ymd[3]));
  }

  const md = normalized.match(/^(\d{1,2})-(\d{1,2})$/);
  if (md) {
    return createFutureBiasedDate(currentYear, Number(md[1]), Number(md[2]), baseDate, futureBias);
  }

  if (/^\d{8}$/.test(compact)) {
    return createValidDate(Number(compact.slice(0, 4)), Number(compact.slice(4, 6)), Number(compact.slice(6, 8)));
  }

  if (/^\d{4}$/.test(compact)) {
    return createFutureBiasedDate(currentYear, Number(compact.slice(0, 2)), Number(compact.slice(2, 4)), baseDate, futureBias);
  }

  return null;
}

/** 仅在调用方明确启用顺延时，将未写年份且已过去的日期滚到下一年。 */
function createFutureBiasedDate(year: number, month: number, day: number, baseDate: Date, futureBias: boolean): Date | null {
  const date = createValidDate(year, month, day);
  if (!date) {
    return null;
  }

  const baseDay = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate());
  return futureBias && date < baseDay ? createValidDate(year + 1, month, day) : date;
}

/** 严格构造日期，避免 2 月 31 日被 JS 自动进位后误认为合法输入。 */
function createValidDate(year: number, month: number, day: number): Date | null {
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    return null;
  }
  return date;
}

/** 按 AntD DatePicker 默认格式输出日期。 */
function formatDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** 基于本地时区做自然日加减，避免毫秒相加遇到夏令时边界产生偏移。 */
function addDays(date: Date, days: number): Date {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}

