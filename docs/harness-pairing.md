# Harness-Pairing und Compute

Die Browser-API verwaltet Freigaben unter **Einstellungen → Integrationen → Harness-Paarung**. Ein eingehender Harness-Zugang nutzt `/api/service/v1` auf Port 3443 und das Lizenzmerkmal `design-service-api`. Ausgehendes Compute nutzt eine eigene Suite-Clientidentität auf Harness-Port 5444. Das Bootstrap-Leaf braucht ClientAuth und genau den URI-SAN `urn:harness:app-compute-bootstrap:<CP-Mandant-UUID>`. Der Harness-Admin gleicht den SHA-256-Fingerprint des Leaf-Zertifikats sowie Mandant, Actor, Projekt und Scopes ab und ordnet einen lokalen Job-Owner und die vorgesehenen Modelldigests zu. Die Suite bleibt für Bildrechte, Projektzugriff, Tag-Entwürfe und Ergebnisse zuständig. Harness besitzt die M2-Warteschlange und die Reservierungen.

## Bootstrap

1. Die additive Prisma-Migration auf der vorgesehenen Datenbank anwenden. Den privaten 3443-Service und die bestehenden Ingressregeln aus dem [Integrationsvertrag](integration-api.md) verwenden. In der Suite-Egress-Policy ausschließlich den vorgesehenen Compute-Service auf 5444, CP-Resolver, Lizenzdienst und die vorhandene Infrastruktur erlauben. Die Dienstports per TLS-Passthrough routen.
2. Für den eingehenden Dienst feste Audience, eigenes Serverzertifikat und Client-CA-Bundle hinterlegen. Für Pairing zusätzlich den SHA-256-Fingerprint des vertrauenswürdig ausgetauschten Harness-Bootstrap-Clientzertifikats (DER) und einen dedizierten, auf Clientzertifikate beschränkten Issuing Intermediate konfigurieren. Für die externe Ausstellung die `SERVICE_PAIRING_ISSUER_*`-Werte aus `.env.example` setzen. Der Suite-Token darf ausschließlich den Signaturpfad der dedizierten Design-Clientrolle aufrufen. Die Suite prüft die Antwort gegen das vorab konfigurierte Intermediate-Zertifikat, den beantragten Schlüssel, den URI-SAN und die Client-EKU. Root- und Intermediate-Schlüssel verbleiben bei der externen PKI. Ein installationsspezifischer lokaler Client-Intermediate kann für den bestehenden Betriebsweg und Testinstallationen weiter konfiguriert werden. Gateway-Header werden nicht als Identitätsnachweis verarbeitet.
3. CP-Membership per festem HTTPS-Endpunkt konfigurieren. Für den privaten CP-Resolver unter `/api/identity/v1/membership` die drei `SERVICE_IDENTITY_TLS_*`-Dateien, den dafür berechtigten Token und die Suite als verifizierten Client bereitstellen. Der Adapter bestätigt Mandant, Benutzer, aktuelle Rolle und Policyversion 1 je delegiertem Aufruf. Der bestehende HTTPS-Resolver bleibt für kontrollierte Übergänge verwendbar. Bei fehlender Bestätigung wird der Aufruf gesperrt.
4. Für ausgehendes Compute einen fest konfigurierten HTTPS-Ursprung auf `:5444`, feste Ziel-Audience, privaten Server-Trustanchor und ein eigenes mTLS-Bootstrap-Credential bereitstellen. Die Vault-Datei enthält 32 zufällige Bytes hexadezimal, ist nur für die Suite lesbar und wird getrennt von PostgreSQL gesichert. Token und Private Keys liegen in der Datenbank ausschließlich als authentifiziert verschlüsselte Umschläge. Die Bindung umfasst Mandant, Verbindung, Revision, Generation und Verwendungszweck. Die Suite liest Credentialrevisionen aus PostgreSQL und TLS-Dateien vom geschützten Mount.

## Pairing-Vertrag v1

JSON per HTTPS/mTLS, Eingangs- und Ziel-Audiences vergleichen. Der Bootstrap-Client wird technisch und durch die Freigabe des jeweiligen Administrators geprüft. Die Adminansicht zeigt die beantragten Rechte, das Ziel und öffentliche Fingerprints. Einmalcodes entstehen auf dem anfragenden Dienst, Zertifikats- und Delegationsschlüssel bleiben lokal.

| Schritt | Vertrag unter `/api/service/v1/pairing` |
| --- | --- |
| Discovery | `GET /discovery` liefert `version: 1`, `audience`, `purpose: "design-service-api"` und `status: "READY"`. |
| Challenge | `POST /begin` mit `version`, `tenantId`, `peer`, `audience`, `purpose`, `codeHash`, `csr`, `scopes`, `projectIds` und optional `delegationKey`. `codeHash` ist der SHA-256-Hexwert eines Base64url-Codes aus 32 Zufallsbytes. Der Ed25519-CSR ist PEM. Antwort enthält `version`, `exchangeId`, `pairingId`, `nonce`, `fingerprint` (SHA-256 des DER-SPKI) und `expiresAt`. |
| Freigabe | Suite-Admin vergleicht Ziel, Fingerprints und Rechte mit dem Harness. Bei Delegation bestätigt er zusätzlich das Harness-Subject und das zugehörige CP-Mitglied. Eine Projektfreigabe setzt Projekt-Verwaltungsrechte voraus. |
| Austausch | `POST /exchange` mit `version`, `exchangeId`, `code`, `proof` und bei Delegation `delegationProof`. Bei ausstehender Freigabe kommt `PENDING`. Nach Freigabe verbraucht eine Transaktion die Challenge. `READY` enthält `pairingId`, `serviceId`, `tokenId`, `generation`, `scopes`, `expiresAt`, Clientzertifikat samt Intermediate, den einmaligen Token und die Versionen für die Delegation. |
| Widerruf | `POST /revoke` mit `{}`, dem neuesten Token und gebundenen Client-Leaf sperrt die eigene Kopplung und ihre Generationen. Antwort `{version:1,status:"REVOKED"}`. |
| Rotation | Dieselben privaten Schritte mit aktuellem Paar aus Bearer-Token und Clientzertifikat. Ein neu erzeugter CSR und bei Delegation der neue Delegationsschlüssel bleiben an denselben Dienst, Scopes und Projektgrant gebunden. Die alte Generation bleibt bis zu 15 Minuten nutzbar. Neue Blätter und Tokens gelten für sieben Tage. Eine ungenutzte Ausgabe kann während der alten Frist durch einen neuen Exchange ersetzt werden. Nach Ablauf oder Widerruf ist eine erneute Adminfreigabe nötig. |

Die Signaturbytes sind UTF-8 der kompakten JSON-Liste `['harness-pairing/v1', purpose, peer, audience, tenantId, pairingId, exchangeId, nonce, fingerprint, expiresAt, codeHash, sort(scopes), sort(projectIds), delegationKeyOrNull]`. Proofs sind rohe Ed25519-Signaturen in Base64url ohne Padding. Der Compute-Adapter hängt `subject` und `previousPairingId` (null bei Erstanmeldung) an. Die Challenge läuft nach höchstens zehn Minuten aus. Wiederholung desselben Begin-Aufrufs liefert bis zum Verbrauch dieselbe Challenge. Minutengrenzen gelten gemeinsam über Suite-Instanzen. Der bestehende `X-MDS-Delegation`-Vertrag gilt je Ausgabe weiter. `operation` bindet den Zweck und `bodyHash` die Ressourcen- und Versionsangaben. Lauf, Schritt und Nonce werden geprüft.

Ein gebundenes Projekt bleibt zusätzlich an den aktuellen CP-Actor, dessen Projekt-ACL und die Bildfreigaben gebunden. `library.read.metadata` liefert begrenzte Metadaten ohne S3-Schlüssel oder externe Bibliotheksbestände. `tags.draft` und `import.draft` sind getrennte Scopes für Projektverwalter. Sie speichern einen zeitlich begrenzten Entwurf zur Sichtung. Die tatsächliche Übernahme in die Bibliothek erfolgt im fachlichen Import- und Tag-Review.

### Migration statischer Credentials

Der Harness beginnt das Pairing mit dem vorgesehenen Peer, Modus und den freigegebenen Scopes. Bei der Freigabe im Feld für ein vorhandenes Dienstkonto dessen ID angeben. Mandant, Audience, Modus und Scope-Menge werden geprüft. Bei Delegation bleiben Aussteller und bestätigte Subject-Zuordnung erhalten. Beim abgeschlossenen Austausch wechselt das Konto atomar auf zertifikatsgebundene Tokens und widerruft seine alten Bearer-Tokens. Danach die alten Secret-Referenzen am Client entfernen. Ein Datenbank-Restore muss gegen die aktuelle Widerrufsliste abgeglichen werden, bevor der Dienstlistener nach einem Restore wieder freigegeben wird.

## Ausgehender Design-Library-Compute-Vertrag

Der Suite-Adapter verwendet die vorhandenen Harness-Routen `GET /capabilities`, `PUT /assets/:id`, `POST /jobs`, `GET /jobs/:id` und `POST /jobs/:id/cancel` unter `/api/app-compute/v1`. Die Suite verlangt `LOCAL_ONLY` und die bestätigte konkrete Vision- oder Embedding-Capability. Der DS-Adapter benötigt zusätzlich diese Erweiterungen auf der Harness-Seite:

| Erweiterung | Verhalten |
| --- | --- |
| `/pairing/discovery`, `/pairing/begin`, `/pairing/exchange` | Gemeinsames Pairing v1 mit `purpose: "design-library-compute"`, `artifactGrants: 1` und verfügbaren Compute-Scopes im Discovery. Begin enthält zusätzlich den bestätigten CP-Actor als `subject` und `previousPairingId`. Harness prüft und genehmigt die Verbindung. Das Clientzertifikat trägt `URI:urn:harness:app-compute:<serviceId>`. Bei Erneuerung bleiben Service-ID, Job-Owner und fachliche Grantversion stabil. |
| `POST /pairing/revoke` | Bindet die angefragte Pairing-ID an den Client und bestätigt `REVOKED`. Schließt offene Grants, sperrt neue Requests und behandelt laufende Jobs nach der M2-Abbruchlogik. |
| `PUT /artifact-grants/:id` | Bindet eine Freigabe mit `version`, `id` (Run-ID), `audience`, `clientId`, `tenant`, `subject`, `project`, `assetId`, `assetRevision`, `assetHash`, `purpose`, `sha256`, `mimeType`, `bytes`, `dataPolicy` und `expiresAt`. Antwort spiegelt ID, Ablauf und `bindingHash`, den SHA-256-Hexwert über die kompakte JSON-Struktur in dieser Feldreihenfolge ohne `expiresAt`. Gleiche Wiederholung liefert dieselbe Freigabe; eine abweichende Bindung wird abgelehnt. Das Audit erfasst technische Metadaten. |
| `GET /artifact-grants/:id` | Liefert dieselben Referenzdaten mit `jobId` (null vor Submit). So lässt sich ein abgesendeter Auftrag nach Antwortverlust dem bestehenden M2-Job zuordnen. |
| `POST /artifact-grants/:id/close` | Schließt die Freigabe idempotent und bestätigt `{version: 1, id, cleaned: true}`. Bei abgelaufenem oder abgebrochenem Run macht die Gegenstelle zugehörige Daten und Jobs unzugänglich und räumt eigene Artefakte auf. |

Suite-seitig existiert das Bild-Auftrags-API unter `/api/compute/library/jobs` für aktive Browser-Sitzungen. POST erwartet `runId`, `projectId`, `imageId`, `contentHash`, `assetRevision` und `operation` (`design-library-tagging` oder `design-library-embedding`). Der Actor stammt aus der CP-Sitzung und muss dem bestätigten Site-to-Site-Grant entsprechen. Rechte und Revision werden bei Anlage, Transfer, Dispatch und Ergebnisübernahme geprüft. Die Suite überträgt ausschließlich begrenzte, normalisierte PNG-Vorschauen ohne EXIF oder Hostpfade. Abruf über `GET /jobs/:id` am selben Browser-Präfix liefert Status, validiertes Ergebnis und Provenienz. `POST /jobs/:id/cancel` fordert den Abbruch an. Ein stabiler Run wird nach unterbrochenem Transfer abgeglichen. Die lokale Auftragsreferenz und die M2-ID werden beim Neustart aus PostgreSQL geladen. Native Batch-Import- und pgvector-Indexierung sind weiterhin Gegenstand der Bibliotheks-Issues #13 bis #18.

## Harness als Fachdienst-Client

Im Harness-Panel eine Design-Integration mit mTLS erstellen und die Server-CA der Suite als `CA_TRUST` hinterlegen. Die Dienst-ID des Harness erscheint in der Suite als Peer. Das für den Verbindungstest gewählte Subject in der Suite mit einem tatsächlich berechtigten CP-Mitglied verbinden. Für neu eingerichtete Integrationen in der Suite einen eigenen Account genehmigen. Der Wechsel eines vorhandenen Accounts in den gekoppelten Betrieb widerruft dort dessen frühere Token.

Der Harness erkennt die tatsächlich freigegebenen Metadaten-, Such- und Entwurfsoperationen über `GET /api/service/v1/capabilities`. Für Fachaufrufe verwendet er ausschließlich das Subject des konkreten Run-Grants. Dadurch bleiben aktuelle CP-Mitgliedschaft und Projekt-ACL auch nach erfolgreicher Kopplung verbindlich.

## Synthetische Abnahme

```sh
cd backend
npm run integration:contract
MDS_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/mds_test MDS_TEST_HARNESS=1 npm test
```

Die Testdatenbank braucht die Suite-Migrationen. `MDS_TEST_HARNESS=1` öffnet die synthetische TLS-Gegenstelle auf `127.0.0.1:5444`. Der Test verwendet lokale CP-, Lizenz-, Garage- und Harness-Fixtures, kurzlebige Testzertifikate und synthetische Bilder. Optional läuft mit `MDS_TEST_VALKEY_URL` der vorhandene Queue- und Backup-Rundlauf. Für echten Betrieb müssen vor Freigabe die Harness-Erweiterungen aus [Harness #41](https://github.com/SchreinereiWiest/AI-Harness/issues/41) und [Harness #47](https://github.com/SchreinereiWiest/AI-Harness/issues/47), der [CP-Resolver](https://github.com/SchreinereiWiest/CarpentersProduction/issues/271) und die Betreiberabnahme für Netzwerk, TLS und lokale Provider zusammen geprüft werden.

Ein vorhandenes Egress-Setup kann den Compute-Port mit einer separaten additiven NetworkPolicy freigeben. Die Selektoren müssen der Installation entsprechen. DNS, Datenbank, Storage und CP bleiben durch die vorhandenen Regeln erreichbar.

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: design-suite-harness-compute-egress
  namespace: design-suite
spec:
  podSelector:
    matchLabels: {app: design-suite-backend}
  policyTypes: [Egress]
  egress:
    - to:
        - namespaceSelector:
            matchLabels: {kubernetes.io/metadata.name: harness}
          podSelector:
            matchLabels: {app: harness-backend}
      ports:
        - {protocol: TCP, port: 5444}
```
