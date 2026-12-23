import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import router from './router'
import { ready } from './services/db-core'
import { bootstrapGuardrails } from './guardrails/bootstrap'
import '@fontsource-variable/geist'
import '@fontsource/ibm-plex-mono/latin-400.css'
import '@fontsource/ibm-plex-mono/latin-500.css'
import '@fontsource/crimson-pro/latin-400.css'
import '@fontsource/crimson-pro/latin-400-italic.css'
import '@fontsource/crimson-pro/latin-600.css'
import './style.css'

const app = createApp(App)
const pinia = createPinia()

app.use(pinia)
app.use(router)

// Guardrails need an active Pinia to read the story bible for their ontology.
// `detective` reports findings to the guardrail feed without changing any call's
// failure mode; switch to `blocking` to have failures abort generation.
bootstrapGuardrails({ enforcement: 'detective' })
ready().then(() => {
  app.mount('#app')
})

// Dev only: drive the real generation pipeline from the console against local
// Ollama (`await VersatileGenerate.demo({...})`). Loaded lazily so production
// bundles carry nothing extra.
if (import.meta.env.DEV) {
  import('./services/generateDemoStory').then(({ VersatileGenerate }) => {
    ;(window as any).VersatileGenerate = VersatileGenerate
  })
}
