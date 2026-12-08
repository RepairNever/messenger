import { defineStore } from 'pinia'
import { ref } from 'vue'
import { AnalyticsApiError, apiGetFeatures } from '@/services/http/analyticsApi'

export const useFeaturesStore = defineStore('features', () => {
  const dayoffsEnabled = ref<boolean | null>(null)
  const userCalendarsEnabled = ref<boolean | null>(null)
  const analyticsEnabled = ref<boolean | null>(null)
  let revision = 0
  let pending: Promise<void> | undefined

  function refresh() {
    const request = ++revision
    pending = apiGetFeatures().then(flags => {
      if (request !== revision) return
      userCalendarsEnabled.value = flags.user_calendars ?? null
      dayoffsEnabled.value = flags.dayoffs === true
      analyticsEnabled.value = flags.openspec_analytics === true && flags.analytics_api_version === 1
    }).catch(error => {
      if (request !== revision) return
      userCalendarsEnabled.value = null
      dayoffsEnabled.value = false
      if (!(error instanceof AnalyticsApiError && error.code === 'network_error')) {
        analyticsEnabled.value = null
      }
    }).finally(() => {
      if (request === revision) pending = undefined
    })
    return pending
  }

  async function load(recheck = false) {
    if (!pending && (recheck || dayoffsEnabled.value === null)) refresh()
    // An explicit refresh can supersede an older response while navigation waits.
    while (pending) await pending
  }

  function reset() {
    revision++
    pending = undefined
    userCalendarsEnabled.value = false
    dayoffsEnabled.value = null
    analyticsEnabled.value = null
  }

  return { userCalendarsEnabled, dayoffsEnabled, analyticsEnabled, refresh, load, reset }
})
