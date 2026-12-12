// Separate entry for the window a `.ske` from the OS opens in.
//
// It mounts neither the router nor the shell: one container, one window. The
// page starts as a password gate and turns into the player once it unlocks.
import { createApp } from 'vue'
import OpenView from './components/OpenView.vue'
import i18n, { initLocale, listenLocaleChanges } from './i18n.js'
import { initTheme, listenThemeChanges } from './state/theme.js'
import './styles.css'

initTheme()
listenThemeChanges()
listenLocaleChanges()

/** A window that fails before mounting would be a black rectangle with no clue. */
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
  const app = createApp(OpenView)
  app.config.errorHandler = (err) => showFatal(err)
  app.use(i18n).mount('#app')
})
