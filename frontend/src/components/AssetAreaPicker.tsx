import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { request } from '@/lib/api'
import type { AssetArea } from '@/types'

type Project = { id: string; name: string }
type Projects = { data: Project[]; nextCursor: string | null }

export function AssetAreaPicker({ area, onChange, access = 'view' }: {
  area: AssetArea; onChange: (area: AssetArea) => void; access?: 'view' | 'manage'
}) {
  const [projects, setProjects] = useState<Projects | null>(null)
  const [error, setError] = useState('')
  const path = `/settings/asset-projects?access=${access}`
  const showingProjects = area.scope === 'PROJECT'

  useEffect(() => {
    if (!showingProjects) return
    let current = true
    void request<Projects>(path).then((value) => {
      if (current) { setProjects(value); setError('') }
    }).catch((e: Error) => { if (current) setError(e.message) })
    return () => { current = false }
  }, [path, showingProjects])

  async function nextPage() {
    try {
      const more = await request<Projects>(`${path}&after=${projects?.nextCursor}`)
      setProjects((current) => ({ data: [...(current?.data ?? []), ...more.data], nextCursor: more.nextCursor }))
      setError('')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Projektbereiche konnten nicht geladen werden.')
    }
  }

  return <div className="space-y-2">
    <label className="block"><span className="field-label">Bildbereich</span>
      <select className="field" value={area.scope} onChange={(event) => onChange({ scope: event.target.value as AssetArea['scope'] })}>
        <option value="LIBRARY">Bibliothek</option>
        <option value="PERSONAL">Persönlich</option>
        <option value="PROJECT">Projekt</option>
      </select>
    </label>
    {showingProjects && <>
      <label className="block"><span className="field-label">Projektbereich</span>
        <select className="field" value={area.projectId ?? ''} disabled={!projects?.data.length}
          onChange={(event) => onChange({ scope: 'PROJECT', projectId: event.target.value || undefined })}>
          <option value="">{projects ? (projects.data.length ? 'Projekt auswählen' : 'Keine Projektbereiche verfügbar') : 'Projektbereiche werden geladen …'}</option>
          {projects?.data.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select>
      </label>
      {error && <p role="alert" className="text-sm text-red-800">{error}</p>}
      {projects?.nextCursor && <Button type="button" variant="outline" onClick={() => void nextPage()}>Weitere Projekte</Button>}
    </>}
  </div>
}
