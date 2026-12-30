import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { request } from '@/lib/api'
import { HarnessPairing } from './HarnessPairing'

type Page<T> = { data: T[]; nextCursor: string | null }
type Mode = 'MACHINE' | 'DELEGATED'
type Account = {
  id: string; name: string; purpose: string; mode: Mode; active: boolean; grantVersion: number;
  rateLimit: number; scopes: string[]; issuer: string | null; keyId: string | null; pairings?: { id: string }[]
}
type Token = {
  id: string; label: string; prefix: string; scopes: string[]; rateLimit: number; grantVersion: number;
  expiresAt: string; rotatedAt: string | null; revokedAt: string | null; lastUsedAt: string | null; lastVerifiedAt: string | null
}
type Binding = { id: string; subject: string; userId: string; revokedAt: string | null }
type Audit = {
  id: string; createdAt: string; operation: string; result: string; reason: string | null;
  requestId: string; actorId: string | null; accountId: string | null; tokenId: string | null;
  runId: string | null; jobId: string | null; approverId: string | null; resourceId: string | null; schemaVersion: string; policyVersion: number
}
type JobSettings = { aiEnabled: boolean; pauseNewJobs: boolean; maxBatchImages: number; maxActiveJobs: number }
type Config = {
  available: boolean; identityAvailable: boolean; audience: string | null; tenantRateLimit: number;
  auditDays: number; uploadMaxBytes: number; operations: { id: string; modes: Mode[] }[];
  profiles: { id: string; name: string; scopes: string[]; planned: string[] }[];
  settings: JobSettings; provider: { status: string; capabilities: string[] }
}

const root = '/settings/integrations'
const connection = ['integration.capabilities', 'integration.connection.verify']
const panel = 'space-y-4 rounded-xl border border-border bg-card p-4 sm:p-5'
const formGrid = 'grid min-w-0 gap-4 sm:grid-cols-2'
const localTime = (date: string | null) => date ? new Date(date).toLocaleString('de-DE') : '–'

function save<T>(path: string, method: 'PUT' | 'POST' | 'PATCH', value: unknown) {
  return request<T>(root + path, { method, body: JSON.stringify(value) })
}

export function IntegrationSettings() {
  const [config, setConfig] = useState<Config | null>(null)
  const [accounts, setAccounts] = useState<Page<Account>>({ data: [], nextCursor: null })
  const [selectedId, setSelectedId] = useState('')
  const [mode, setMode] = useState<Mode>('MACHINE')
  const [scopes, setScopes] = useState(connection)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [issued, setIssued] = useState<{ secret: string; prefix: string } | null>(null)
  const [copied, setCopied] = useState(false)

  const load = useCallback(async () => {
    const [configuration, accountPage] = await Promise.all([
      request<Config>(root + '/configuration'), request<Page<Account>>(root + '/accounts'),
    ])
    setConfig(configuration)
    setAccounts((previous) => ({
      data: [...accountPage.data, ...previous.data.filter((account) => !accountPage.data.some(({ id }) => id === account.id))],
      nextCursor: accountPage.nextCursor,
    }))
  }, [])
  useEffect(() => { void Promise.resolve().then(() => load()).catch((e: Error) => setError(e.message)) }, [load])

  async function perform(action: () => Promise<unknown>) {
    setBusy(true)
    setError('')
    try { await action() } catch (e) { setError(e instanceof Error ? e.message : 'Die Änderung ist fehlgeschlagen.') }
    finally { setBusy(false) }
  }
  async function addAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const values = new FormData(form)
    await perform(async () => {
      const account = await save<Account>('/accounts', 'POST', {
        name: values.get('name'), purpose: values.get('purpose'), mode, scopes, rateLimit: Number(values.get('rateLimit')),
      })
      setAccounts((current) => ({ ...current, data: [account, ...current.data] }))
      setSelectedId(account.id)
      form.reset()
      setMode('MACHINE')
      setScopes(connection)
    })
  }
  const account = accounts.data.find(({ id }) => id === selectedId)
  const onAccount = (next: Account) =>
    setAccounts((previous) => ({ ...previous, data: previous.data.map((item) => item.id === next.id ? next : item) }))

  return (
    <div className="space-y-4">
      {error && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</p>}
      {issued && <section className={panel} aria-label="Neues Token">
        <h3 className="font-semibold">Token {issued.prefix} einmalig kopieren</h3>
        <input readOnly aria-label="Geheimer Tokenwert" className="field font-mono" value={issued.secret} onFocus={(event) => event.target.select()} />
        <div className="flex flex-wrap gap-2">
          <Button type="button" onClick={() => void perform(async () => {
            await navigator.clipboard.writeText(issued.secret)
            setCopied(true)
          })}>{copied ? 'Kopiert' : 'Token kopieren'}</Button>
          <Button variant="outline" type="button" onClick={() => setIssued(null)}>Schließen</Button>
        </div>
      </section>}
      {!config && !error && <p role="status" className="text-sm text-muted-foreground">Integrationen werden geladen …</p>}
      {config && <Tabs defaultValue="accounts" onValueChange={() => setIssued(null)}>
        <TabsList className="mb-4 max-w-full overflow-x-auto">
          <TabsTrigger value="accounts">Zugänge</TabsTrigger>
          <TabsTrigger value="pairing">Harness-Paarung</TabsTrigger>
          <TabsTrigger value="provider">KI & Limits</TabsTrigger>
          <TabsTrigger value="audit">Audit</TabsTrigger>
        </TabsList>
        <TabsContent value="accounts" className="space-y-4">
          <section className={panel}>
            <h3 className="font-semibold">Dienstkonto anlegen</h3>
            <p className="break-all text-sm text-muted-foreground">
              {config.available ? 'Privater Dienstzugang aktiviert.' : 'Privater Dienstzugang deaktiviert.'}
              {config.audience && <> Audience <code>{config.audience}</code></>}
            </p>
            <form onSubmit={(event) => void addAccount(event)} className="space-y-4">
              <div className={formGrid}>
                <label>Name<input name="name" className="field" maxLength={80} required /></label>
                <label>Zweck<input name="purpose" className="field" maxLength={240} required /></label>
                <label>Betriebsmodus<select className="field" value={mode} onChange={(e) => {
                  setMode(e.target.value as Mode); setScopes(connection)
                }}><option value="MACHINE">Maschine</option><option value="DELEGATED">Delegiert</option></select></label>
                <label>Anfragen pro Minute<input name="rateLimit" type="number" className="field" defaultValue={30} min={1} max={120} required /></label>
              </div>
              <label className="block max-w-sm">Berechtigungsprofil<select className="field" defaultValue="" onChange={(event) => {
                const profile = config.profiles.find(({ id }) => id === event.target.value)
                if (profile) setScopes(profile.scopes)
              }}><option value="">Rechte einzeln wählen</option>{config.profiles.map((profile) =>
                <option key={profile.id} value={profile.id}>{profile.name}</option>)}</select></label>
              <ScopeFields options={config.operations.filter((op) => op.modes.includes(mode)).map(({ id }) => id)} value={scopes} change={setScopes} />
              <details className="text-sm text-muted-foreground"><summary>Geplante Fachrechte der Profile</summary>
                {config.profiles.map((profile) => <p key={profile.id} className="mt-1 break-words">{profile.name} · {profile.planned.join(', ')}</p>)}
              </details>
              <Button disabled={busy || !config.audience}>Inaktives Konto anlegen</Button>
            </form>
          </section>
          <section className={panel}>
            <h3 className="font-semibold">Dienstkonten</h3>
            {accounts.data.length === 0 && <p className="text-sm text-muted-foreground">Keine Dienstkonten vorhanden.</p>}
            {accounts.data.map((item) => <button type="button" key={item.id} onClick={() => { setSelectedId(item.id); setIssued(null) }}
              aria-pressed={selectedId === item.id} className="flex w-full flex-wrap justify-between gap-2 rounded-lg border border-border p-3 text-left text-sm aria-pressed:border-primary">
              <span className="min-w-0 break-words font-medium">{item.name}</span>
              <span className="text-muted-foreground">{item.mode === 'MACHINE' ? 'Maschine' : 'Delegiert'} · {item.active ? 'Aktiv' : 'Inaktiv'}</span>
            </button>)}
            {accounts.nextCursor && <Button variant="outline" disabled={busy} onClick={() => void perform(async () => {
              const more = await request<Page<Account>>(`${root}/accounts?after=${accounts.nextCursor}`)
              setAccounts((current) => ({ data: [...current.data, ...more.data.filter((item) => !current.data.some(({ id }) => id === item.id))], nextCursor: more.nextCursor }))
            })}>Weitere Konten</Button>}
          </section>
          {account && <AccountSettings key={account.id} account={account} config={config} busy={busy} perform={perform}
            onAccount={onAccount} onSecret={(value) => { setCopied(false); setIssued({ secret: value.secret, prefix: value.token.prefix }); window.scrollTo({ top: 0, behavior: 'smooth' }) }} />}
        </TabsContent>
        <TabsContent value="pairing"><HarnessPairing onChange={load} /></TabsContent>
        <TabsContent value="provider"><Limits config={config} busy={busy} perform={perform}
          onSaved={(settings) => setConfig({ ...config, settings })} /></TabsContent>
        <TabsContent value="audit"><AuditLog days={config.auditDays} /></TabsContent>
      </Tabs>}
    </div>
  )
}

type Perform = (action: () => Promise<unknown>) => Promise<void>
type Issued = { token: Token; secret: string }
function AccountSettings({ account, config, busy, perform, onAccount, onSecret }: {
  account: Account; config: Config; busy: boolean; perform: Perform; onAccount: (account: Account) => void;
  onSecret: (issued: Issued) => void
}) {
  const base = `/accounts/${account.id}`
  const [tokens, setTokens] = useState<Page<Token>>({ data: [], nextCursor: null })
  const [bindings, setBindings] = useState<Page<Binding>>({ data: [], nextCursor: null })
  const [scopes, setScopes] = useState(account.scopes)
  const [tokenScopes, setTokenScopes] = useState(account.scopes)
  const [bindingId, setBindingId] = useState('')
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15_000)
    return () => window.clearInterval(timer)
  }, [])
  const [effective, setEffective] = useState<{ tokenId: string; ids: string[]; role: string | null } | null>(null)
  const [error, setError] = useState('')
  const load = useCallback(async (issuedToken?: Token) => {
    const [tokenList, bindingList] = await Promise.all([
      request<Page<Token>>(root + base + '/tokens'), request<Page<Binding>>(root + base + '/bindings'),
    ])
    setTokens(issuedToken && !tokenList.data.some(({ id }) => id === issuedToken.id)
      ? { ...tokenList, data: [issuedToken, ...tokenList.data] }
      : tokenList)
    setBindings(bindingList)
    setEffective(null)
  }, [base])
  useEffect(() => { void Promise.resolve().then(() => load()).catch((e: Error) => setError(e.message)) }, [load])

  const patch = (data: object) => save<Account>(base, 'PATCH', { grantVersion: account.grantVersion, ...data })
  async function refreshAccount() {
    onAccount(await request<Account>(root + base))
    await load()
  }

  return <div className="space-y-4">
    {error && <p role="alert" className="text-sm text-red-800">{error}</p>}
    <section className={panel}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="break-all font-semibold">{account.name}</h3>
        <Button type="button" variant="outline" disabled={busy} onClick={() => {
          if (account.active && !window.confirm('Das Konto und alle zugehörigen Tokens für neue Aufrufe sperren?')) return
          void perform(async () => { onAccount(await patch({ active: !account.active })); await load() })
        }}>{account.active ? 'Konto sperren' : 'Konto aktivieren'}</Button>
      </div>
      <p className="break-all text-xs text-muted-foreground">ID {account.id} · Rechteversion {account.grantVersion}</p>
      <form className="space-y-4" onSubmit={(event) => {
        event.preventDefault()
        const values = new FormData(event.currentTarget)
        void perform(async () => {
          const updated = await patch({ name: values.get('name'), purpose: values.get('purpose'), scopes, rateLimit: Number(values.get('rateLimit')) })
          onAccount(updated)
          setTokenScopes((previous) => previous.filter((scope) => updated.scopes.includes(scope)))
          await load()
        })
      }}>
        <div className={formGrid}>
          <label>Name<input className="field" name="name" defaultValue={account.name} maxLength={80} required /></label>
          <label>Zweck<input className="field" name="purpose" defaultValue={account.purpose} maxLength={240} required /></label>
          <label>Anfragen pro Minute<input className="field" name="rateLimit" type="number" min={1} max={120} defaultValue={account.rateLimit} required /></label>
        </div>
        <ScopeFields options={config.operations.filter((op) => op.modes.includes(account.mode)).map(({ id }) => id)} value={scopes} change={setScopes} />
        <Button type="submit" disabled={busy}>Kontorechte speichern</Button>
      </form>
    </section>
    {account.mode === 'DELEGATED' && <section className={panel}>
      <h3 className="font-semibold">Delegationen</h3>
      {!config.identityAvailable && <p className="text-sm text-muted-foreground">Der CP-Identitätsdienst ist nicht konfiguriert.</p>}
      {account.pairings?.length ? <p className="text-sm text-muted-foreground">Zertifikate und Delegationsschlüssel werden über die Harness-Paarung verwaltet.</p> :
        account.keyId && <p className="break-all text-xs text-muted-foreground">Schlüssel-ID {account.keyId}</p>}
      {!account.pairings?.length && <form className="space-y-3" onSubmit={(event) => {
        event.preventDefault()
        const form = event.currentTarget
        const data = new FormData(form)
        void perform(async () => { onAccount(await patch({ trust: { issuer: data.get('issuer'), publicKey: data.get('key') } })); form.reset(); await load() })
      }}>
        <label className="block">Aussteller<input name="issuer" defaultValue={account.issuer ?? ''} required className="field" /></label>
        <label className="block">Öffentlicher Ed25519-Schlüssel<textarea name="key" className="field min-h-24 font-mono" maxLength={240} required /></label>
        <Button variant="outline" disabled={busy}>Vertrauensdaten speichern</Button>
      </form>}
      <form className="space-y-3 border-t border-border pt-4" onSubmit={(event) => {
        event.preventDefault()
        const form = event.currentTarget
        const values = new FormData(form)
        void perform(async () => {
          await save(base + '/bindings', 'POST', { subject: values.get('subject'), userId: values.get('userId'), confirmed: true })
          await refreshAccount(); form.reset()
        })
      }}>
        <div className={formGrid}>
          <label>Geprüfter Bezeichner beim Aussteller<input name="subject" required className="field" /></label>
          <label>Carpenters-Benutzer-ID<input name="userId" required className="field" /></label>
        </div>
        <label className="flex gap-2 text-sm"><input type="checkbox" required />Ich habe die Zuordnung beim Aussteller geprüft.</label>
        <Button disabled={busy || !config.identityAvailable || !account.keyId}>Identität binden</Button>
      </form>
      {bindings.data.map((binding) => <div key={binding.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-3 text-sm">
        <span className="min-w-0 break-all">{binding.subject} · {binding.userId}</span>
        {binding.revokedAt ? 'Widerrufen' : <Button type="button" variant="ghost" disabled={busy} onClick={() => {
          if (!window.confirm('Identitätsbindung widerrufen und offene Aufrufe dieser Bindung sperren?')) return
          void perform(async () => {
            await save(`${base}/bindings/${binding.id}/revoke`, 'POST', {})
            await refreshAccount()
          })
        }}>Widerrufen</Button>}
      </div>)}
      {bindings.nextCursor && <Button variant="outline" disabled={busy} onClick={() => void perform(async () => {
        const more = await request<Page<Binding>>(`${root}${base}/bindings?after=${bindings.nextCursor}`)
        setBindings({ data: [...bindings.data, ...more.data], nextCursor: more.nextCursor })
      })}>Weitere Bindungen</Button>}
    </section>}
    <section className={panel}>
      <h3 className="font-semibold">Tokens</h3>
      {!account.pairings?.length && <form className="space-y-3" onSubmit={(event) => {
        event.preventDefault()
        const form = event.currentTarget
        const values = new FormData(form)
        void perform(async () => {
          const result = await save<Issued>(base + '/tokens', 'POST', {
            label: values.get('label'), scopes: tokenScopes, rateLimit: Number(values.get('rateLimit')), days: Number(values.get('days')),
          })
          onSecret(result); form.reset(); await load(result.token)
        })
      }}>
        <div className={formGrid}>
          <label>Bezeichnung<input name="label" required maxLength={80} className="field" /></label>
          <label>Laufzeit in Tagen<input name="days" type="number" defaultValue={30} min={1} max={90} required className="field" /></label>
          <label>Anfragen pro Minute<input name="rateLimit" type="number" defaultValue={account.rateLimit} min={1} max={account.rateLimit} required className="field" /></label>
        </div>
        <ScopeFields options={account.scopes} value={tokenScopes} change={setTokenScopes} />
        <Button disabled={busy}>Token ausstellen</Button>
      </form>}
      {account.mode === 'DELEGATED' && <label className="block">Identitätsbindung für Rechteprüfung
        <select className="field" value={bindingId} onChange={(e) => { setBindingId(e.target.value); setEffective(null) }}>
          <option value="">Bindung auswählen</option>{bindings.data.filter((binding) => !binding.revokedAt).map((binding) =>
            <option key={binding.id} value={binding.id}>{binding.subject}</option>)}
        </select>
      </label>}
      {tokens.data.map((token) => <div key={token.id} className="space-y-2 rounded-lg border border-border p-3 text-sm">
        <div className="flex flex-wrap justify-between gap-2">
          <span className="min-w-0 break-words font-medium">{token.label} · {token.prefix}</span>
          <span>{token.revokedAt ? 'Widerrufen' : Date.parse(token.expiresAt) <= now ? 'Abgelaufen' : token.rotatedAt ? 'Übergangszeit' : 'Gültig'}</span>
        </div>
        <p className="break-all text-xs text-muted-foreground">{token.id} · Rechteversion {token.grantVersion}</p>
        <p className="break-words text-muted-foreground">Zugewiesen {token.scopes.join(', ') || 'keine Rechte'}</p>
        <p>Ablauf {localTime(token.expiresAt)} · {token.rateLimit}/min · zuletzt verwendet {localTime(token.lastUsedAt)} · geprüft {localTime(token.lastVerifiedAt)}</p>
        <Button type="button" variant="outline" disabled={busy || (account.mode === 'DELEGATED' && !bindingId)} onClick={() => void perform(async () => {
          const result = await request<{ operations: string[]; role: string | null }>(
            `${root}${base}/tokens/${token.id}/effective${bindingId ? `?bindingId=${bindingId}` : ''}`)
          setEffective({ tokenId: token.id, ids: result.operations, role: result.role })
        })}>Wirksame Rechte prüfen</Button>
        {effective?.tokenId === token.id && <p className="break-words text-muted-foreground">
          {effective.role && <>Rolle {effective.role} · </>}{effective.ids.length ? effective.ids.join(', ') : 'Keine wirksamen Operationen'}
        </p>}
        {!token.revokedAt && Date.parse(token.expiresAt) > now && <div className="flex flex-wrap items-end gap-3">
          {!account.pairings?.length && !token.rotatedAt && <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
            event.preventDefault()
            const values = new FormData(event.currentTarget)
            const overlapMinutes = Number(values.get('overlap'))
            if (!window.confirm(overlapMinutes ? `Das alte Token läuft spätestens in ${overlapMinutes} Minuten ab. Neues Token ausstellen?` : 'Das alte Token sofort widerrufen und ein neues ausstellen?')) return
            void perform(async () => {
              const result = await save<Issued>(`${base}/tokens/${token.id}/rotate`, 'POST', { days: Number(values.get('days')), overlapMinutes })
              onSecret(result); await load(result.token)
            })
          }}>
            <label className="w-24">Tage<input name="days" type="number" min={1} max={90} defaultValue={30} className="field" /></label>
            <label className="w-32">Übergang (Min.)<input name="overlap" type="number" min={0} max={15} defaultValue={0} className="field" /></label>
            <Button variant="outline" disabled={busy}>Rotieren</Button>
          </form>}
          <Button type="button" variant="ghost" disabled={busy} onClick={() => {
            if (!window.confirm('Dieses Token sofort für neue Aufrufe widerrufen?')) return
            void perform(async () => { await save(`${base}/tokens/${token.id}/revoke`, 'POST', {}); await load() })
          }}>Widerrufen</Button>
        </div>}
      </div>)}
      {tokens.nextCursor && <Button variant="outline" disabled={busy} onClick={() => void perform(async () => {
        const more = await request<Page<Token>>(`${root}${base}/tokens?after=${tokens.nextCursor}`)
        setTokens({ data: [...tokens.data, ...more.data], nextCursor: more.nextCursor })
      })}>Weitere Tokens</Button>}
    </section>
  </div>
}

function ScopeFields({ options, value, change }: { options: string[]; value: string[]; change: (value: string[]) => void }) {
  return <fieldset className="space-y-2 text-sm">
    <legend className="mb-2 font-medium">Einzelrechte</legend>
    {options.map((scope) => <label key={scope} className="flex items-start gap-2 break-all">
      <input type="checkbox" className="mt-1" checked={value.includes(scope)}
        onChange={(event) => change(event.target.checked ? [...value, scope] : value.filter((id) => id !== scope))} />{scope}
    </label>)}
    {options.length === 0 && <p className="text-muted-foreground">Keine Rechte zuweisbar.</p>}
  </fieldset>
}

function Limits({ config, busy, perform, onSaved }: {
  config: Config; busy: boolean; perform: Perform; onSaved: (settings: JobSettings) => void
}) {
  const [saved, setSaved] = useState(false)
  return <section className={panel}>
    <h3 className="font-semibold">Ausgehende KI und Auftragslimits</h3>
    <p className="text-sm text-muted-foreground">{config.provider.status === 'UNAVAILABLE' && 'Provider nicht verfügbar.'} {config.settings.aiEnabled ? 'KI ist aktiviert.' : 'KI ist abgeschaltet.'} {config.settings.pauseNewJobs && 'Neue KI-Aufträge sind pausiert.'}</p>
    <p className="text-sm">Mandantenlimit {config.tenantRateLimit} API-Aufrufe pro Minute · Upload bis {Math.round(config.uploadMaxBytes / 1024 / 1024)} MiB</p>
    <form className="space-y-3" onSubmit={(event) => {
      event.preventDefault()
      const data = new FormData(event.currentTarget)
      setSaved(false)
      void perform(async () => {
        const settings = await save<JobSettings>('/configuration', 'PUT', {
          aiEnabled: data.has('aiEnabled'), pauseNewJobs: data.has('pauseNewJobs'), maxBatchImages: Number(data.get('images')), maxActiveJobs: Number(data.get('jobs')),
        })
        onSaved(settings)
        setSaved(true)
      })
    }}>
      <div className="space-y-2 text-sm">
        <label className="flex gap-2"><input name="aiEnabled" type="checkbox" defaultChecked={config.settings.aiEnabled}
          disabled={config.provider.status !== 'READY'} />Lokale Compute-Aufträge zulassen</label>
        <label className="flex gap-2"><input name="pauseNewJobs" type="checkbox" defaultChecked={config.settings.pauseNewJobs} />Neue Aufträge pausieren</label>
      </div>
      <div className={formGrid}>
        <label>Bilder je Import<input name="images" className="field" type="number" min={1} max={500} defaultValue={config.settings.maxBatchImages} /></label>
        <label>Gleichzeitige Aufträge<input name="jobs" className="field" type="number" min={1} max={4} defaultValue={config.settings.maxActiveJobs} /></label>
      </div>
      <Button disabled={busy}>Limits speichern</Button>{saved && <span role="status" className="ml-2 text-sm">Gespeichert</span>}
    </form>
  </section>
}

function AuditLog({ days }: { days: number }) {
  const [result, setResult] = useState<Page<Audit>>({ data: [], nextCursor: null })
  const [filter, setFilter] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  async function exportAudit() {
    setLoading(true); setError('')
    try {
      const result = await request<Page<Audit>>(`${root}/audit/export?${filter}`)
      const url = URL.createObjectURL(new Blob([JSON.stringify(result, null, 2)], { type: 'application/json' }))
      const link = document.createElement('a')
      link.href = url
      link.download = 'design-suite-audit.json'
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (e) { setError(e instanceof Error ? e.message : 'Export fehlgeschlagen.') }
    finally { setLoading(false) }
  }
  const load = useCallback(async (query: string, after?: string) => {
    const params = new URLSearchParams(query)
    if (after) params.set('after', after)
    setLoading(true); setError('')
    try {
      const next = await request<Page<Audit>>(`${root}/audit?${params}`)
      setResult((previous) => ({ data: after ? [...previous.data, ...next.data] : next.data, nextCursor: next.nextCursor }))
    } catch (e) { setError(e instanceof Error ? e.message : 'Audit konnte nicht geladen werden.') }
    finally { setLoading(false) }
  }, [])
  useEffect(() => { void Promise.resolve().then(() => load('')) }, [load])
  return <section className={panel}>
    <h3 className="font-semibold">Audit</h3>
    <p className="text-sm text-muted-foreground">Aufbewahrung {days} Tage</p>
    <form className="space-y-3" onSubmit={(event) => {
      event.preventDefault()
      const form = new FormData(event.currentTarget)
      const query = new URLSearchParams()
      for (const [key, value] of form) {
        if (typeof value !== 'string' || !value.trim()) continue
        query.set(key, key === 'from' || key === 'to' ? new Date(value).toISOString() : value.trim())
      }
      setFilter(query.toString())
      void load(query.toString())
    }}>
      <div className={formGrid}>
        <label>Dienstkonto-ID<input name="accountId" className="field" /></label>
        <label>Actor-ID<input name="actorId" className="field" /></label>
        <label>Operation<input name="operation" className="field" /></label>
        <label>Lauf-ID<input name="runId" className="field" /></label>
        <label>Zeitraum ab<input name="from" type="datetime-local" className="field" /></label>
        <label>Zeitraum bis<input name="to" type="datetime-local" className="field" /></label>
        <label>Ergebnis<select name="result" className="field"><option value="">Alle</option><option value="OK">Erfolgreich</option><option value="DENIED">Abgewiesen</option></select></label>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button disabled={loading} variant="outline">Filtern / aktualisieren</Button>
        <Button disabled={loading} type="button" variant="outline" onClick={() => void exportAudit()}>Audit als JSON herunterladen</Button>
      </div>
    </form>
    {error && <p role="alert" className="text-sm text-red-800">{error}</p>}
    {!result.data.length && !loading && <p className="text-sm text-muted-foreground">Keine Einträge gefunden.</p>}
    {result.data.map((entry) => <details key={entry.id} className="rounded-lg border border-border p-3 text-sm">
      <summary className="break-words">{localTime(entry.createdAt)} · {entry.operation} · {entry.reason ?? entry.result}</summary>
      <dl className="mt-2 grid gap-1 break-all text-xs">
        {Object.entries({ Anfrage: entry.requestId, Konto: entry.accountId, Token: entry.tokenId, Actor: entry.actorId,
          Lauf: entry.runId, Auftrag: entry.jobId, Freigabe: entry.approverId, Ressource: entry.resourceId, Schema: entry.schemaVersion, Richtlinie: entry.policyVersion }).map(([label, value]) =>
          value && <div key={label} className="flex gap-2"><dt className="font-medium">{label}</dt><dd>{value}</dd></div>)}
      </dl>
    </details>)}
    {result.nextCursor && <Button disabled={loading} variant="outline" onClick={() => void load(filter, result.nextCursor!)}>Weitere Einträge</Button>}
  </section>
}
