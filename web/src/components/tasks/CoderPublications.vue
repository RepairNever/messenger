<template>
  <section v-if="publications.length" aria-label="Coder publications" class="space-y-2">
    <h3 class="text-sm font-semibold">Published branches</h3>
    <details v-for="(publication, index) in ordered" :key="publication.id" :open="index === 0"
      class="rounded border border-chat-border p-3">
      <summary class="cursor-pointer break-words text-sm font-medium">
        {{ publication.change_name }}
        <time class="ml-2 text-xs font-normal text-app-muted" :datetime="publication.verified_at">{{ new Date(publication.verified_at).toLocaleString() }}</time>
      </summary>
      <ul class="mt-2 divide-y divide-chat-border" :aria-label="'Repositories for ' + publication.change_name">
        <li v-for="repo in publication.repositories" :key="repo.name" class="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-2 text-xs">
          <span class="font-medium">{{ repo.name }}</span>
          <a v-if="gitlabLink(repo, 'tree')" :href="gitlabLink(repo, 'tree')" target="_blank" rel="noopener noreferrer" class="break-all text-accent-text underline">{{ repo.branch }}</a>
          <span v-else class="break-all">{{ repo.branch }}</span>
          <a v-if="gitlabLink(repo, 'commit')" :href="gitlabLink(repo, 'commit')" target="_blank" rel="noopener noreferrer" :title="repo.commit_sha" class="font-mono text-accent-text underline">{{ repo.commit_sha.slice(0, 12) }}</a>
          <span v-else class="font-mono">{{ repo.commit_sha.slice(0, 12) }}</span>
        </li>
      </ul>
    </details>
  </section>
</template>
<script setup lang="ts">
import { computed } from 'vue'
import type { CoderPublication, PublishedRepository } from '@/services/http/coderApi'
const props = defineProps<{ publications: CoderPublication[] }>()
const ordered = computed(() => [...props.publications].sort((a, b) => Date.parse(b.verified_at) - Date.parse(a.verified_at)))
function gitlabLink(repo: PublishedRepository, kind: 'tree' | 'commit') {
  try {
    const url = new URL(repo.project_url)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return
    let ref: string
    if (kind === 'commit') {
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(repo.commit_sha)) return
      ref = repo.commit_sha
    } else {
      const parts = repo.branch.split('/')
      if (parts.some(p => !p || p === '.' || p === '..')) return
      ref = parts.map(encodeURIComponent).join('/')
    }
    return url.origin + url.pathname.replace(/\/+$/, '') + '/-/' + kind + '/' + ref
  } catch { return undefined }
}
</script>
