import { ref, type Ref } from 'vue'

/**
 * Chapter-mode localization seam supporting English (`en`) and Simplified Chinese (`zh`).
 *
 * Detects the active locale from:
 * 1. An explicit `setChapterLocale()` override or `versatile-locale` localStorage setting
 * 2. The host `<nimi-shell>` element (`locale` property or `locale`/`lang` attribute)
 * 3. `document.documentElement.lang` (when set to a Chinese locale)
 * 4. `navigator.language`
 *
 * Defaults to `en` when none of the above indicate Chinese, preserving deterministic
 * English fallback in headless/test environments.
 */

export type ChapterLocale = 'en' | 'zh'

const LOCALE_STORAGE_KEY = 'versatile-locale'

const STRINGS: Record<ChapterLocale, Record<string, string>> = {
  en: {
    'chapter.generate': 'Generate chapter',
    'chapter.generateWithSpark': 'Generate chapter with Spark context',
    'chapter.generateScene': 'Generate scene',
    'chapter.generateArc': 'Generate arc',
    'chapter.withSparkSuffix': ' with Spark context',
    'chapter.planLabel': 'Chapter',
    'chapter.scenes': 'Scenes',
    'chapter.wordTarget': 'Chapter word target',
    'chapter.approve': 'Approve',
    'chapter.reject': 'Reject',
    'chapter.rerequest': 'Request changes',
    'chapter.pause': 'Pause',
    'chapter.resume': 'Resume',
    'chapter.stop': 'Stop generation',
    'chapter.complete': 'Chapter complete',
    'chapter.failed': 'Chapter generation failed',
    'chapter.gatePassed': 'Chapter gate passed',
    'chapter.gateBlocked': 'Chapter gate found blocking issues',
    'chapter.unfinished': 'Unfinished chapter — {written} of {total} scenes written.',
    'chapter.perScene': '{scenes} {scenes|scene|scenes} · ~{words} words per scene',
    'chapter.gateMetrics':
      '{scenes} {scenes|scene|scenes} · {words} unique words · {percent}% of target',
    'chapter.consistencyHint': 'Comparing character and location depictions across the chapter',
    'chapter.tryAgain': 'Try again',
    'chapter.unknownError': 'An unknown error occurred.'
  },
  zh: {
    'chapter.generate': '生成章节',
    'chapter.generateWithSpark': '结合灵感上下文生成章节',
    'chapter.generateScene': '生成场景',
    'chapter.generateArc': '生成篇幅',
    'chapter.withSparkSuffix': '（结合灵感上下文）',
    'chapter.planLabel': '章节',
    'chapter.scenes': '场景数',
    'chapter.wordTarget': '章节目标字数',
    'chapter.approve': '通过',
    'chapter.reject': '驳回',
    'chapter.rerequest': '要求修改',
    'chapter.pause': '暂停',
    'chapter.resume': '继续',
    'chapter.stop': '停止生成',
    'chapter.complete': '章节生成完成',
    'chapter.failed': '章节生成失败',
    'chapter.gatePassed': '章节质量验收已通过',
    'chapter.gateBlocked': '章节质量验收发现阻塞项',
    'chapter.unfinished': '未完成章节 —— 已写入 {written} / {total} 场。',
    'chapter.perScene': '共 {scenes} 场 · 每场约 {words} 字',
    'chapter.gateMetrics': '共 {scenes} 场 · {words} 不重复词 · 达目标字数 {percent}%',
    'chapter.consistencyHint': '正在比对本章中的人物与场景设定一致性',
    'chapter.tryAgain': '重试',
    'chapter.unknownError': '发生未知错误。'
  }
}

export function normalizeChapterLocale(raw: unknown): ChapterLocale | null {
  if (typeof raw !== 'string') return null
  const normalized = raw.trim().toLowerCase()
  if (!normalized) return null
  if (normalized === 'zh' || normalized.startsWith('zh-') || normalized.startsWith('zh_')) {
    return 'zh'
  }
  if (normalized === 'en' || normalized.startsWith('en-') || normalized.startsWith('en_')) {
    return 'en'
  }
  return null
}

export function detectChapterLocale(): ChapterLocale {
  try {
    if (typeof localStorage !== 'undefined') {
      const saved = normalizeChapterLocale(localStorage.getItem(LOCALE_STORAGE_KEY))
      if (saved) return saved
    }
  } catch {
    // Ignore storage access errors in restricted sandboxes
  }

  try {
    if (typeof document !== 'undefined') {
      const shell = document.querySelector('nimi-shell') as
        (HTMLElement & { locale?: string }) | null
      const shellLocale =
        normalizeChapterLocale(shell?.locale) ||
        normalizeChapterLocale(shell?.getAttribute?.('locale')) ||
        normalizeChapterLocale(shell?.getAttribute?.('lang'))
      if (shellLocale) return shellLocale

      const docLang = normalizeChapterLocale(document.documentElement?.lang)
      if (docLang === 'zh') return 'zh'
    }
  } catch {
    // Ignore DOM access issues
  }

  try {
    if (typeof navigator !== 'undefined') {
      const navLocale = normalizeChapterLocale(navigator.language)
      if (navLocale) return navLocale
    }
  } catch {
    // Ignore navigator issues
  }

  return 'en'
}

export const chapterLocale: Ref<ChapterLocale> = ref(detectChapterLocale())

export function getChapterLocale(): ChapterLocale {
  return chapterLocale.value
}

export function setChapterLocale(
  locale: ChapterLocale | 'auto',
  options?: { persist?: boolean }
): ChapterLocale {
  const persist = options?.persist ?? false
  if (locale === 'auto') {
    if (persist) {
      try {
        localStorage.removeItem(LOCALE_STORAGE_KEY)
      } catch {
        // Ignore storage errors
      }
    }
    chapterLocale.value = detectChapterLocale()
    return chapterLocale.value
  }
  const normalized = normalizeChapterLocale(locale) || 'en'
  chapterLocale.value = normalized
  if (persist) {
    try {
      localStorage.setItem(LOCALE_STORAGE_KEY, normalized)
    } catch {
      // Ignore storage errors
    }
  }
  return normalized
}

export function refreshChapterLocale(): ChapterLocale {
  chapterLocale.value = detectChapterLocale()
  return chapterLocale.value
}

export function t(
  key: string,
  params?: Record<string, string | number>,
  localeOverride?: ChapterLocale
): string {
  const activeLocale = localeOverride ?? chapterLocale.value
  const table = STRINGS[activeLocale] || STRINGS.en
  let text = table[key] ?? STRINGS.en[key] ?? key
  if (params) {
    for (const [name, value] of Object.entries(params)) {
      // `{count|one|many}` picks a plural from the same slot: "2 scenes", not "2 scene(s)".
      text = text.replace(new RegExp(`\\{${name}\\|([^|}]*)\\|([^}]*)\\}`, 'g'), (_m, one, many) =>
        Number(value) === 1 ? one : many
      )
      text = text.split(`{${name}}`).join(String(value))
    }
  }
  return text
}

export function useChapterI18n() {
  return {
    t,
    locale: chapterLocale,
    setLocale: setChapterLocale,
    getLocale: getChapterLocale,
    refreshLocale: refreshChapterLocale
  }
}
