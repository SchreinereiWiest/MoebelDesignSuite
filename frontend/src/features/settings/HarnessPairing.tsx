import { useCallback, useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { request } from '@/lib/api'

const base = '/settings/integrations'
const panel = 'space-y-4 rounded-xl border border-border bg-card p-4 sm:p-5'
const uuid = '[0-9a-fA-F-]{36}'
const labels: Record<string, string> = {
  UNAVAILABLE: 'Nicht konfiguriert', UNPAIRED: 'Noch nicht gekoppelt', PENDING: 'Freigabe ausstehend',
  APPROVED: 'Freigegeben, Austausch ausstehend', READY: 'Verbindung bereit', LIMITED: 'Eingeschränkt',
  EXPIRED: 'Abgelaufen', REVOKED: 'Widerrufen', OFFLINE: 'Provider offline',
}
const operationLabels = {
  'design-library-tagging': 'Bildanalyse und Tag-Vorschläge',
  'design-library-embedding': 'Bild-Embeddings',
}
type Incoming = { id: string; peer: string; audience: string; accountId: string | null; scopes: string[]; projectIds: string[];
  fingerprint: string | null; bootstrapFingerprint: string | null; delegationFingerprint: string | null; expiresAt: string | null;
  credential?: { fingerprint: string; generation: number }; status: string }
type Outgoing = { id: string | null; status: string; audience: string | null; scopes: string[]; projectId: string | null;
  actorId: string | null; fingerprint: string | null; generation: number; expiresAt: string | null }
type Draft = { id: string; operation: string; projectId: string; createdAt: string;
  input: { imageId?: string; tagIds?: string[]; items?: { name: string; byteSize: number }[] } }
const post = <T,>(path: string, value: unknown) => request<T>(base + path, { method: 'POST', body: JSON.stringify(value) })
const time = (value: string) => new Date(value).toLocaleString('de-DE')

export function HarnessPairing({ onChange }: { onChange: () => Promise<void> }) {
  const [incoming, setIncoming] = useState<{ available: boolean; data: Incoming[] }>()
  const [outgoing, setOutgoing] = useState<Outgoing>()
  const [drafts, setDrafts] = useState<Draft[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const refresh = useCallback(async () => {
    const [pairings, compute, proposals] = await Promise.all([
      request<{ available: boolean; data: Incoming[] }>(base + '/pairings'), request<Outgoing>(base + '/compute'),
      request<{ data: Draft[] }>(base + '/pairings/drafts'),
    ])
    setIncoming(pairings)
    setOutgoing(compute)
    setDrafts(proposals.data)
  }, [])
  useEffect(() => {
    let mounted = true
    void Promise.resolve().then(refresh).catch((caught: Error) => { if (mounted) setError(caught.message) })
    return () => { mounted = false }
  }, [refresh])
  async function perform(action: () => Promise<unknown>) {
    setBusy(true)
    setError('')
    try { await action(); await refresh(); await onChange() }
    catch (caught) { setError(caught instanceof Error ? caught.message : 'Änderung fehlgeschlagen.') }
    finally { setBusy(false) }
  }
  return <div className="space-y-4">
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    <Button type="button" variant="outline" disabled={busy} onClick={() => void perform(refresh)}>Status aktualisieren</Button>
    <section className={panel}>
      <h3 className="font-semibold">Eingehender Harness-Zugang</h3>
      {incoming && !incoming.available && <p className="text-sm text-muted-foreground">Online-Pairing ist nicht konfiguriert.</p>}
      {incoming?.available && incoming.data.length === 0 && <p className="text-sm text-muted-foreground">Es liegt keine Kopplungsanfrage vor.</p>}
      {incoming?.data.map((row) => <article key={row.id} className="space-y-3 rounded-lg border border-border p-3 text-sm">
        <p className="flex flex-wrap justify-between gap-2"><strong className="break-all">{row.peer}</strong><span>{labels[row.status] ?? row.status}</span></p>
        <dl className="space-y-1 break-all text-muted-foreground">
          <div><dt className="inline font-medium">Ziel-Audience </dt><dd className="inline">{row.audience}</dd></div>
          {row.fingerprint && <div><dt className="inline font-medium">CSR-Fingerprint </dt><dd className="inline font-mono">{row.fingerprint}</dd></div>}
          {row.bootstrapFingerprint && <div><dt className="inline font-medium">Bootstrap-Fingerprint </dt><dd className="inline font-mono">{row.bootstrapFingerprint}</dd></div>}
          {row.delegationFingerprint && <div><dt className="inline font-medium">Delegationsschlüssel </dt><dd className="inline font-mono">{row.delegationFingerprint}</dd></div>}
          {row.credential && <div><dt className="inline font-medium">Zertifikat, Generation {row.credential.generation} </dt><dd className="inline font-mono">{row.credential.fingerprint}</dd></div>}
          <div><dt className="inline font-medium">Scopes </dt><dd className="inline">{row.scopes.join(', ')}</dd></div>
          <div><dt className="inline font-medium">Projekte </dt><dd className="inline">{row.projectIds.join(', ') || 'Keine Projektfreigabe'}</dd></div>
          {row.expiresAt && <div><dt className="inline font-medium">Gültig bis </dt><dd className="inline">{time(row.expiresAt)}</dd></div>}
        </dl>
        {row.status === 'PENDING' && <form className="space-y-3" onSubmit={(event) => {
          event.preventDefault()
          const fields = new FormData(event.currentTarget)
          void perform(() => post(`/pairings/${row.id}/approve`, { fingerprint: row.fingerprint, confirmed: true,
            subject: fields.get('subject') || undefined, userId: fields.get('userId') || undefined,
            existingAccountId: fields.get('existingAccountId') || undefined }))
        }}>
          {row.delegationFingerprint && <div className="grid gap-3 sm:grid-cols-2">
            <label>Bestätigtes Harness-Subject<input className="field" name="subject" maxLength={160} required /></label>
            <label>CP-Benutzer-ID<input className="field" name="userId" pattern={uuid} required /></label>
          </div>}
          <label className="block">Dienstkonto-ID für die Übernahme eines bestehenden Zugangs<input className="field" name="existingAccountId" pattern={uuid} /></label>
          <label className="flex gap-2"><input type="checkbox" required />Ich habe Ziel, Fingerprints und beantragte Rechte im Harness geprüft.</label>
          <Button disabled={busy || !incoming?.available}>Harness freigeben</Button>
        </form>}
        {row.status !== 'REVOKED' && row.status !== 'EXPIRED' && <Button type="button" variant="outline" disabled={busy} onClick={() => {
          if (window.confirm('Diese Paarung widerrufen?')) void perform(() => post(`/pairings/${row.id}/revoke`, {}))
        }}>Widerrufen</Button>}
      </article>)}
    </section>
    <section className={panel}>
      <h3 className="font-semibold">Ausgehende Harness-Verbindung</h3>
      <p className="text-sm" role="status">{outgoing ? labels[outgoing.status] : 'Status wird geladen …'}</p>
      {outgoing?.audience && <p className="break-all text-sm text-muted-foreground">Ziel-Audience {outgoing.audience}</p>}
      {outgoing?.id && <div className="space-y-1 break-all text-sm text-muted-foreground">
        <p>Projekt {outgoing.projectId} · CP-Benutzer {outgoing.actorId}</p>
        <p>{outgoing.scopes.map((scope) => operationLabels[scope as keyof typeof operationLabels] ?? scope).join(', ')}</p>
        {outgoing.fingerprint && <p>Clientzertifikat, Generation {outgoing.generation} · <code>{outgoing.fingerprint}</code></p>}
        {outgoing.expiresAt && <p>Gültig bis {time(outgoing.expiresAt)}</p>}
      </div>}
      {outgoing && ['UNPAIRED', 'REVOKED', 'EXPIRED'].includes(outgoing.status) && <form className="space-y-3" onSubmit={(event) => {
        event.preventDefault()
        const fields = new FormData(event.currentTarget)
        void perform(() => post('/compute/approve', { projectId: fields.get('project'), actorId: fields.get('actor'),
          scopes: fields.getAll('scope'), confirmed: true }))
      }}>
        <div className="grid gap-3 sm:grid-cols-2">
          <label>Projekt-ID<input className="field" name="project" pattern={uuid} required /></label>
          <label>CP-Benutzer-ID<input className="field" name="actor" pattern={uuid} required /></label>
        </div>
        <fieldset className="space-y-2 text-sm"><legend className="font-medium">Compute-Rechte</legend>
          {Object.entries(operationLabels).map(([id, label]) => <label key={id} className="flex gap-2"><input type="checkbox" name="scope" value={id} />{label}</label>)}
        </fieldset>
        <label className="flex gap-2 text-sm"><input type="checkbox" required />Ich genehmige diese lokale Verarbeitung für das angegebene Projekt und den Benutzer.</label>
        <Button disabled={busy}>Compute-Paarung starten</Button>
      </form>}
      {outgoing?.id && <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" disabled={busy} onClick={() => void perform(() => post('/compute/check', {}))}>Verbindung prüfen</Button>
        {outgoing.status !== 'REVOKED' && <Button type="button" variant="outline" disabled={busy} onClick={() => {
          if (window.confirm('Compute-Zugang und seine laufenden Aufträge widerrufen?')) {
            void perform(() => post('/compute/revoke', { id: outgoing.id }))
          }
        }}>Widerrufen</Button>}
      </div>}
    </section>
    {drafts.length > 0 && <section className={panel}>
      <h3 className="font-semibold">Harness-Entwürfe</h3>
      {drafts.map((draft) => <details key={draft.id} className="space-y-2 break-all rounded-lg border border-border p-3 text-sm">
        <summary>{draft.operation === 'tags.draft' ? 'Tag-Entwurf' : 'Importentwurf'} · {time(draft.createdAt)}</summary>
        <p>Projekt {draft.projectId}</p>
        {draft.input.imageId && <p>Bild {draft.input.imageId} · Tags {draft.input.tagIds?.join(', ')}</p>}
        {draft.input.items?.map((item, index) => <p key={index}>{item.name} · {Math.ceil(item.byteSize / 1024)} KiB</p>)}
      </details>)}
    </section>}
  </div>
}
