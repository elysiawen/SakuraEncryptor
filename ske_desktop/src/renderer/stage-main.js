// Separate entry for the player window.
//
// It intentionally mounts no router and no shell: a video window should be a
// video window, and the app's global shortcuts must not fire while the user is
// typing in the main window.
import { createApp } from 'vue'
import StageView from './components/StageView.vue'
import i18n, { initLocale, listenLocaleChanges } from './i18n.js'
import { initTheme, listenThemeChanges } from './state/theme.js'
import './styles.css'

// Same theme and language as the shell; also fills session.settings for the
// volume defaults.
initTheme()
listenThemeChanges()
listenLocaleChanges()

/**
 * A window that fails before mounting would otherwise be a black rectangle with
 * no explanation — a blank stage reads as a hang and gives the user nothing to
 * report. Show the failure instead.
 */
function showFatal(reason) {
  const root = document.getElementById('app')
  if (!root || root.dataset.fatal) return
  root.dataset.fatal = '1'
  const box = document.createElement('pre')
  box.style.cssText =
    'box-sizing:border-box;margin:0;padding:24px;height:100%;overflow:auto;' +
    'color:#f8a5a5;font:12px/1.7 ui-monospace,Menlo,monospace;' +
    'white-space:pre-wrap;background:#0a0a0a'
  box.textContent = String(reason?.stack || reason || 'Unknown error')
  root.replaceChildren(box)
}

window.addEventListener('error', (event) => showFatal(event.error || event.message))
window.addEventListener('unhandledrejection', (event) => showFatal(event.reason))

initLocale().finally(() => {
  const app = createApp(StageView)
  // Vue swallows render errors after logging them, which would leave the very
  // same blank window; route them to the same visible report.
  app.config.errorHandler = (err) => showFatal(err)
  app.use(i18n).mount('#app')
})
