import { createRoot } from 'react-dom/client'
import ReaderView from '../../src/views/ReaderView'
import { PrefsProvider } from '../../src/prefs'
import '../../src/styles.css'
import type { Book } from '../../src/api'

const book: Book = {
  id: 1,
  path: 'design/probe/sample.epub',
  format: 'epub',
  title: '探针样书',
  author: null,
  size: 5324,
  hasCover: false,
  percent: 0,
  locator: null,
  addedAt: 0,
  lastOpenedAt: null,
}

createRoot(document.getElementById('root')!).render(
  <PrefsProvider>
    <ReaderView book={book} onClose={() => {}} onNotify={() => {}} />
  </PrefsProvider>,
)
