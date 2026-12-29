// Durations and clock times as the panel writes them, kept apart so tests run them in Node.
import { language, translate } from './locale'

const englishClock = new Intl.DateTimeFormat('en', { hour: 'numeric', minute: '2-digit' })
const dates = {
  en: new Intl.DateTimeFormat('en', { day: '2-digit', month: '2-digit' }),
  pt: new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit' })
}

const pad = (n: number) => String(n).padStart(2, '0')

/** 45 s · 3 min 12 s · 14 min · 1 h 05 min */
export function duration(ms: number): string {
  const seconds = Math.max(Math.round(ms / 1000), 0)
  if (seconds < 60) return `${seconds} s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 10) return `${minutes} min ${pad(seconds % 60)} s`
  if (minutes < 60) return `${minutes} min`
  return `${Math.floor(minutes / 60)} h ${pad(minutes % 60)} min`
}

/** An estimate never reads more precise than it is: ~40 s, ~2 min 30 s, ~8 min. */
export function about(ms: number): string {
  if (ms < 60_000) return `~${Math.max(Math.ceil(ms / 10_000) * 10, 10)} s`
  if (ms < 5 * 60_000) {
    const half = Math.ceil(ms / 30_000) * 30
    return `~${Math.floor(half / 60)} min${half % 60 ? ' 30 s' : ''}`
  }
  const minutes = Math.ceil(ms / 60_000)
  return minutes < 60 ? `~${minutes} min` : `~${duration(minutes * 60_000)}`
}

export function clock(at: number, locale = 'pt-BR'): string {
  if (language(locale) === 'en') return englishClock.format(at)
  const date = new Date(at)
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function when(at: number, now: number, locale = 'pt-BR'): string {
  const date = new Date(at)
  const today = new Date(now)
  const days = Math.round(
    (Date.UTC(today.getFullYear(), today.getMonth(), today.getDate()) -
      Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())) /
      (24 * 60 * 60_000)
  )
  const day = days === 0 ? translate(locale, 'hoje') : days === 1 ? translate(locale, 'ontem')
    : dates[language(locale)].format(at)
  return `${day} ${clock(at, locale)}`
}

/** há 3 min · há 2 h · ontem 14:05: how long ago something ended, in the space of a line. */
export function ago(at: number, now: number, locale = 'pt-BR'): string {
  const minutes = Math.floor(Math.max(now - at, 0) / 60_000)
  if (minutes < 1) return translate(locale, 'agora')
  if (minutes < 60) return translate(locale, 'há {time}', { time: `${minutes} min` })
  if (minutes < 6 * 60) return translate(locale, 'há {time}', { time: `${Math.floor(minutes / 60)} h` })
  return when(at, now, locale)
}

const SOON_MS = 20 * 60 * 60_000
/** From here a weekday could be read as the one that comes first. */
const FAR_MS = 6.5 * 24 * 60 * 60_000

/** 16:50 · dom 03:00 · 12/01: when a limit resets, in the space of a table cell. */
export function resetTime(at: number, now: number, locale = 'pt-BR'): string {
  if (at <= now) return ''
  if (at - now > FAR_MS) return dates[language(locale)].format(at)
  const time = clock(at, locale).replace(/:00(?= [AP]M)/, '')
  if (at - now < SOON_MS) return time
  const day = new Date(at).toLocaleDateString(language(locale) === 'en' ? 'en' : 'pt-BR', { weekday: 'short' }).replace('.', '')
  return `${day} ${time}`
}
