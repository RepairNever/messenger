// PostgreSQL formats persisted values before paging. Derive the numeric date layout
// from the browser so day/month order, punctuation and hour cycle match the task card.
const sample = new Date(Date.UTC(2006, 0, 2, 3, 4, 5))
const afternoon = new Date(Date.UTC(2006, 0, 2, 15, 4, 5))
const dateParts: Intl.DateTimeFormatOptions = { year: 'numeric', month: 'numeric', day: 'numeric' }

function normalizeSpacing(value: string): string {
  return value.replace(/[\u061c\u200e\u200f]/g, '').replace(/\s+/g, ' ')
}

function dateLayout(formatter: Intl.DateTimeFormat): string {
  const hour12 = formatter.resolvedOptions().hour12
  return formatter.formatToParts(sample).map(({ type, value }) => {
    const padding = value.length === 1 ? 'FM' : ''
    switch (type) {
      case 'year': return 'YYYY'
      case 'month': return padding + 'MM'
      case 'day': return padding + 'DD'
      case 'hour': return padding + (hour12 ? 'HH12' : 'HH24')
      case 'minute': return 'MI'
      case 'second': return 'SS'
      case 'dayPeriod': return 'AM'
      default: return '"' + normalizeSpacing(value).replace(/["\\]/g, '\\$&') + '"'
    }
  }).join('')
}

function dateShape(value: string): string {
  return normalizeSpacing(value).toLowerCase().replace(/\p{Number}+/gu, '#')
}

// Native date inputs may pad single digits and omit seconds, while read-only
// fields use Intl's default widths and precision.
function fieldLayouts(query: string, ...formatters: Intl.DateTimeFormat[]): string[] {
  const result = new Set<string>()
  const shape = dateShape(query)
  for (const formatter of formatters) {
    // Ordinary words cannot match a numeric date. Skip per-row DB formatting
    // unless the query could occur in this layout, including its AM/PM text.
    const matchesSample = [sample, afternoon].some(date => dateShape(formatter.format(date)).includes(shape))
    if (!matchesSample && !/[%_\\]/.test(query)) continue
    const layout = dateLayout(formatter)
    result.add(layout)
    result.add(layout.replace(/FM(?=MM|DD|HH)/g, ''))
  }
  return [...result]
}

export function taskSearchDisplay(query: string, locale?: string, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  const number = new Intl.NumberFormat(locale)
  let ascii = normalizeSpacing(query)
  for (let digit = 0; digit <= 9; digit++) {
    ascii = ascii.split(number.format(digit)).join(String(digit))
  }
  const numberParts = number.formatToParts(-12345.6)
  const decimal = numberParts.find(part => part.type === 'decimal')?.value ?? '.'
  const minus = numberParts.find(part => part.type === 'minusSign')?.value ?? '-'
  const group = numberParts.find(part => part.type === 'group')?.value
  const ungrouped = group ? ascii.split(normalizeSpacing(group)).join('') : ascii
  const numberQuery = ungrouped.replace(decimal, '.').replace(minus, '-')

  const options: Intl.DateTimeFormatOptions = { ...dateParts, calendar: 'gregory', numberingSystem: 'latn', timeZone: 'UTC' }
  const date = new Intl.DateTimeFormat(locale, options)
  const dateTime = new Intl.DateTimeFormat(locale, {
    ...options, hour: 'numeric', minute: 'numeric', second: 'numeric',
  })
  const dateTimeMinutes = new Intl.DateTimeFormat(locale, { ...options, hour: 'numeric', minute: 'numeric' })
  let temporalQuery = ascii
  if (dateTime.resolvedOptions().hour12) {
    for (const [hour, marker] of [[3, 'AM'], [15, 'PM']] as const) {
      const parts = dateTime.formatToParts(Date.UTC(2006, 0, 2, hour))
      const period = parts.find(part => part.type === 'dayPeriod')?.value
      if (period) temporalQuery = temporalQuery.split(period).join(marker)
    }
  }

  return {
    time_zone: timeZone,
    date_formats: fieldLayouts(ascii, date),
    datetime_formats: fieldLayouts(ascii, dateTime, dateTimeMinutes),
    temporal_query: temporalQuery === query ? undefined : temporalQuery,
    number_query: numberQuery === query ? undefined : numberQuery,
  }
}
