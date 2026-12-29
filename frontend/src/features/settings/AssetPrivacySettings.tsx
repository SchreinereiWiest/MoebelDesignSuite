import { useEffect, useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { request } from '@/lib/api'
import type { ImageVisibility } from '@/types'

type Scope = 'TENANT' | 'PERSONAL' | 'PROJECT' | 'SHARED'
type DataClass = 'UNKNOWN' | 'PUBLIC' | 'INTERNAL' | 'PERSONAL' | 'CONFIDENTIAL' | 'RESTRICTED' | 'SECRET'
type Policy = {
  id: string; assetScope: Scope; projectId: string | null; visibility: ImageVisibility; dataClass: DataClass;
  displayAllowed: boolean; analysisAllowed: boolean; exportAllowed: boolean; rightsConfirmedAt: string | null;
  sourceRef: string | null; rightsEvidence: string | null; policyRevision: number; source: 'LEGACY' | 'UPLOAD' | 'BACKUP';
  processing: 'LOCAL_ONLY'; createdAt: string
}
type Project = { id: string; name: string; archived: boolean }
type Grant = { userId: string; canManage: boolean }
type Page<T> = { data: T[]; nextCursor: string | null }
const projectsPath = '/settings/asset-projects'
const panel = 'space-y-4 rounded-xl border border-border bg-card p-4 sm:p-5'
const grid = 'grid min-w-0 gap-4 sm:grid-cols-2'
const classes: Record<DataClass, string> = {
  UNKNOWN: 'Ungeklärt', PUBLIC: 'Öffentlich', INTERNAL: 'Intern', PERSONAL: 'Personenbezogen',
  CONFIDENTIAL: 'Vertraulich', RESTRICTED: 'Streng vertraulich', SECRET: 'Geheim',
}

function send<T>(path: string, method: 'PUT' | 'PATCH' | 'POST', payload: unknown) {
  return request<T>(path, { method, body: JSON.stringify(payload) })
}

export function AssetPrivacySettings({ initialId, admin }: { initialId: string; admin: boolean }) {
  const [id, setId] = useState(initialId)
  const [policy, setPolicy] = useState<Policy | null>(null)
  const [projects, setProjects] = useState<Page<Project>>({ data: [], nextCursor: null })
  const [projectId, setProjectId] = useState('')
  const [grants, setGrants] = useState<Page<Grant>>({ data: [], nextCursor: null })
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const selectedProject = projects.data.find((entry) => entry.id === projectId)

  useEffect(() => {
    let current = true
    void request<Page<Project>>(projectsPath).then((value) => { if (current) setProjects(value) })
      .catch((e: Error) => { if (current) setError(e.message) })
    if (initialId) {
      void request<Policy>(`/images/${encodeURIComponent(initialId)}/policy`).then((value) => { if (current) setPolicy(value) })
        .catch((e: Error) => { if (current) setError(e.message) })
    }
    return () => { current = false }
  }, [initialId])

  async function perform(action: () => Promise<unknown>) {
    setBusy(true); setError(''); setStatus('')
    try { await action() } catch (e) { setError(e instanceof Error ? e.message : 'Die Änderung ist fehlgeschlagen.') }
    finally { setBusy(false) }
  }
  async function openGrants(project: string) {
    const next = await request<Page<Grant>>(`${projectsPath}/${project}/grants`)
    setProjectId(project)
    setGrants(next)
  }
  async function changeGrant(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const values = new FormData(form)
    await perform(async () => {
      await send(`${projectsPath}/${projectId}/grants/${encodeURIComponent(String(values.get('userId')))}`, 'PUT', {
        access: values.get('access'),
      })
      await openGrants(projectId)
      form.reset()
      setStatus('Projektberechtigung gespeichert')
    })
  }
  return <div className="space-y-4">
    {error && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</p>}
    {status && <p role="status" className="text-sm">{status}</p>}
    <section className={panel}>
      <h3 className="font-semibold">Bildrichtlinie</h3>
      <form className="flex flex-wrap items-end gap-3" onSubmit={(event) => {
        event.preventDefault()
        setPolicy(null)
        void perform(async () => setPolicy(await request<Policy>(`/images/${encodeURIComponent(id.trim())}/policy`)))
      }}>
        <label className="min-w-0 flex-1">Bild-ID<input value={id} onChange={(e) => setId(e.target.value)} className="field" required /></label>
        <Button type="submit" variant="outline" disabled={busy}>Bild laden</Button>
      </form>
      {policy && <PolicyForm key={`${policy.id}:${policy.policyRevision}`} policy={policy} projects={projects.data} busy={busy} save={(payload) => {
        void perform(async () => {
          const path = `/images/${policy.id}/policy`
          await send(path, 'PUT', payload)
          setPolicy(await request<Policy>(path).catch((e: Error) => {
            if ('status' in e && e.status === 404) return null
            throw e
          }))
          setStatus('Bildrichtlinie gespeichert')
          window.dispatchEvent(new CustomEvent('images-changed'))
          window.dispatchEvent(new CustomEvent('collections-changed'))
        })
      }} />}
    </section>
    <section className={panel}>
      <h3 className="font-semibold">Projektbereiche</h3>
      {admin && <form className="flex flex-wrap items-end gap-3" onSubmit={(event) => {
        event.preventDefault()
        const form = event.currentTarget
        const data = new FormData(form)
        void perform(async () => {
          const project = await send<Project>(projectsPath, 'POST', { name: data.get('name') })
          setProjects((current) => ({ ...current, data: [project, ...current.data] }))
          await openGrants(project.id)
          form.reset()
        })
      }}>
        <label className="min-w-0 flex-1">Projektname<input name="name" required maxLength={160} className="field" /></label>
        <Button disabled={busy}>Projektbereich anlegen</Button>
      </form>}
      {projects.data.length === 0 && <p className="text-sm text-muted-foreground">Keine Projektbereiche vorhanden.</p>}
      {projects.data.map((project) => <div key={project.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-3 text-sm">
        <span className="min-w-0 break-all"><strong>{project.name}</strong> · {project.id} {project.archived && '· Archiviert'}</span>
        {admin && <Button variant="outline" type="button" disabled={busy} aria-pressed={projectId === project.id}
          onClick={() => void perform(() => openGrants(project.id))}>Zugriff verwalten</Button>}
      </div>)}
      {projects.nextCursor && <Button variant="outline" disabled={busy} onClick={() => void perform(async () => {
        const more = await request<Page<Project>>(`${projectsPath}?after=${projects.nextCursor}`)
        setProjects({ data: [...projects.data, ...more.data.filter((item) => !projects.data.some(({ id }) => id === item.id))], nextCursor: more.nextCursor })
      })}>Weitere Projekte</Button>}
      {admin && selectedProject && <div className="space-y-3 border-t border-border pt-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="font-semibold">{selectedProject.name}</h4>
          <Button type="button" variant="outline" disabled={busy} onClick={() => {
            if (!selectedProject.archived && !window.confirm('Den Zugriff auf alle Bilder dieses Projektbereichs sperren?')) return
            void perform(async () => {
              const archived = !selectedProject.archived
              await send(`${projectsPath}/${projectId}`, 'PATCH', { archived })
              setProjects((current) => ({ ...current, data: current.data.map((entry) => entry.id === projectId ? { ...entry, archived } : entry) }))
              setStatus(archived ? 'Projektbereich archiviert' : 'Projektbereich reaktiviert')
            })
          }}>{selectedProject.archived ? 'Reaktivieren' : 'Archivieren'}</Button>
        </div>
        <form className="flex flex-wrap items-end gap-3" onSubmit={(event) => void changeGrant(event)}>
          <label className="min-w-0 flex-1">Carpenters-Benutzer-ID<input name="userId" required className="field" /></label>
          <label>Zugriff<select name="access" className="field"><option value="view">Anzeigen</option><option value="manage">Verwalten</option></select></label>
          <Button disabled={busy}>Zuweisen</Button>
        </form>
        {grants.data.map((grant) => <div key={grant.userId} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-3 text-sm">
          <span className="break-all">{grant.userId} · {grant.canManage ? 'Verwalten' : 'Anzeigen'}</span>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => void perform(async () => {
            await send(`${projectsPath}/${projectId}/grants/${grant.userId}`, 'PUT', { access: 'revoke' })
            await openGrants(projectId)
            setStatus('Projektberechtigung entzogen')
          })}>Entziehen</Button>
        </div>)}
        {grants.nextCursor && <Button type="button" variant="outline" disabled={busy} onClick={() => void perform(async () => {
          const more = await request<Page<Grant>>(`${projectsPath}/${projectId}/grants?after=${grants.nextCursor}`)
          setGrants({ data: [...grants.data, ...more.data], nextCursor: more.nextCursor })
        })}>Weitere Berechtigungen</Button>}
      </div>}
    </section>
  </div>
}

function PolicyForm({ policy, projects, busy, save }: {
  policy: Policy; projects: Project[]; busy: boolean; save: (payload: unknown) => void
}) {
  const [scope, setScope] = useState(policy.assetScope)
  const [dataClass, setDataClass] = useState(policy.dataClass)
  const sharing = scope === 'SHARED'
  const fixedScope = policy.assetScope === 'PROJECT' || policy.assetScope === 'PERSONAL'
  const classified = dataClass === 'PUBLIC' || dataClass === 'INTERNAL'
  const protectedClass = dataClass !== 'UNKNOWN' && !classified
  const canExport = classified && (scope === 'TENANT' || sharing)
  const canAnalyze = dataClass !== 'UNKNOWN' && dataClass !== 'SECRET'
  return <form className="space-y-4" onSubmit={(event) => {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    save({
      expectedRevision: policy.policyRevision, scope, dataClass, visibility: sharing ? data.get('visibility') : 'PRIVATE',
      projectId: scope === 'PROJECT' ? (fixedScope ? policy.projectId : data.get('projectId')) : null,
      displayAllowed: data.has('display'), analysisAllowed: canAnalyze && data.has('analysis'),
      exportAllowed: canExport && data.has('export'), confirmed: data.has('confirmed'),
      sourceRef: data.get('source') || null, rightsEvidence: data.get('evidence') || null,
    })
  }}>
    <p className="text-sm text-muted-foreground">
      {policy.source === 'LEGACY' ? 'Altbestand' : policy.source === 'UPLOAD' ? 'Browser-Upload' : 'Katalog-Backup'} · {new Date(policy.createdAt).toLocaleDateString('de-DE')} · Verarbeitung nur lokal
    </p>
    <div className={grid}>
      <label>Bildbereich<select className="field" value={scope} disabled={fixedScope} onChange={(event) => setScope(event.target.value as Scope)}>
        <option value="TENANT" disabled={protectedClass}>Mandantenbibliothek</option><option value="PERSONAL">Persönlich</option>
        <option value="PROJECT">Projekt</option><option value="SHARED" disabled={protectedClass || dataClass === 'UNKNOWN'}>Gemeinsame Bibliothek</option>
      </select></label>
      <label>Datenklasse<select className="field" value={dataClass} onChange={(event) => setDataClass(event.target.value as DataClass)}>
        {Object.entries(classes).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      {scope === 'PROJECT' && <label>Projektbereich<select name="projectId" required disabled={fixedScope} className="field" defaultValue={policy.projectId ?? ''}>
        <option value="">Auswählen</option>{projects.filter((project) => !project.archived).map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
        {policy.projectId && !projects.some((project) => project.id === policy.projectId) && <option value={policy.projectId}>{policy.projectId}</option>}
      </select></label>}
      {sharing && <label>Sichtbarkeit<select name="visibility" className="field" defaultValue={policy.visibility === 'PUBLIC' ? 'PUBLIC' : 'RESTRICTED'}>
        <option value="RESTRICTED">Beratung</option><option value="PUBLIC" disabled={dataClass !== 'PUBLIC'}>Freigegeben</option>
      </select></label>}
      <label>Quellenreferenz<input name="source" maxLength={240} className="field" defaultValue={policy.sourceRef ?? ''} required={sharing} /></label>
      <label>Rechtenachweis<input name="evidence" maxLength={500} className="field" defaultValue={policy.rightsEvidence ?? ''} required={sharing} /></label>
    </div>
    <div className="grid gap-2 text-sm">
      <label className="flex gap-2"><input name="display" type="checkbox" defaultChecked={policy.displayAllowed} />Anzeigen</label>
      <label className="flex gap-2"><input name="analysis" type="checkbox" disabled={!canAnalyze} defaultChecked={policy.analysisAllowed} />Interne Bildanalyse zulassen</label>
      <label className="flex gap-2"><input name="export" type="checkbox" disabled={!canExport} defaultChecked={policy.exportAllowed} />Beratung und Export freigeben</label>
      <label className="flex gap-2"><input name="confirmed" type="checkbox" defaultChecked={Boolean(policy.rightsConfirmedAt)} required={sharing} />Die Herkunft und die gewählten Nutzungsrechte sind geprüft.</label>
    </div>
    <Button disabled={busy}>Bildrichtlinie speichern</Button>
  </form>
}
