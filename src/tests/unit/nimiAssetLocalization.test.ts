import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import * as pdfjsLib from 'pdfjs-dist'
import '../../services/pdfExtractorService'

const repoRoot = path.resolve(import.meta.dirname, '../../..')

describe('localized static fonts and PDF worker (zero CDN requests on load / PDF import)', () => {
  it('loads zero Google Fonts or external stylesheets from index.html', () => {
    const html = readFileSync(path.join(repoRoot, 'index.html'), 'utf8')
    expect(html).not.toContain('fonts.googleapis.com')
    expect(html).not.toContain('fonts.gstatic.com')

    for (const outDir of ['dist/renderer', 'dist-web']) {
      const builtHtmlPath = path.join(repoRoot, outDir, 'index.html')
      if (!existsSync(builtHtmlPath)) continue
      const builtHtml = readFileSync(builtHtmlPath, 'utf8')
      expect(builtHtml).not.toContain('fonts.googleapis.com')
      expect(builtHtml).not.toContain('fonts.gstatic.com')
    }
  })

  it('uses locally bundled pdfjs-dist worker instead of cdnjs.cloudflare.com', () => {
    const source = readFileSync(path.join(repoRoot, 'src/services/pdfExtractorService.ts'), 'utf8')
    expect(source).not.toContain('cdnjs.cloudflare.com')
    expect(pdfjsLib.GlobalWorkerOptions.workerSrc).toBeTruthy()
    expect(pdfjsLib.GlobalWorkerOptions.workerSrc).not.toMatch(/^https?:\/\//i)
  })
})
