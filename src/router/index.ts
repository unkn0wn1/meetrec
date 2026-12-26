import { createRouter, createWebHashHistory } from 'vue-router'
import { useSettingsStore } from '@/stores/settings'
import CalendarPromptView from '@/views/CalendarPromptView.vue'
import CalendarView from '@/views/CalendarView.vue'
import LibraryView from '@/views/LibraryView.vue'
import OnboardingView from '@/views/OnboardingView.vue'
import RecorderView from '@/views/RecorderView.vue'
import RecordingDetailView from '@/views/RecordingDetailView.vue'
import SettingsView from '@/views/SettingsView.vue'

export const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: '/', name: 'library', component: LibraryView },
    { path: '/onboarding', name: 'onboarding', component: OnboardingView },
    { path: '/record', name: 'record', component: RecorderView },
    { path: '/calendar', name: 'calendar', component: CalendarView },
    { path: '/recordings/:id', name: 'recording', component: RecordingDetailView },
    { path: '/settings', name: 'settings', component: SettingsView },
    { path: '/calendar-prompt', name: 'calendar-prompt', component: CalendarPromptView },
    { path: '/:pathMatch(.*)*', redirect: '/' }
  ]
})

let checkedFirstRun = false

export function resetFirstRunCheck(): void {
  checkedFirstRun = false
}

router.beforeEach(async (to) => {
  if (checkedFirstRun || to.name === 'calendar-prompt') return true
  if (typeof window === 'undefined' || !window.meetrec) {
    checkedFirstRun = true
    return true
  }
  const settings = useSettingsStore()
  await settings.ensureLoaded()
  checkedFirstRun = true
  if (to.name !== 'onboarding' && settings.needsOnboarding) {
    return { name: 'onboarding' }
  }
  return true
})
