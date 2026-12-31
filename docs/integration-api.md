# Design Suite Integrations-API

Der private Dienstpfad `/api/service/v1` stellt Capability-Discovery, einen Verbindungstest, projektgebundene Bildmetadaten, Bibliothekssuche und Entwürfe sowie den Abbruch eines delegierten Laufs bereit. [Online-Pairing, Rotation und ausgehendes Compute](harness-pairing.md) ergänzen den Dienstvertrag. Der [OpenAPI-Vertrag](integration-api.openapi.json) versioniert Methoden, Scopes, Eingaben, Antworten und Fehler. Weiterführende Bibliotheksoperationen folgen in #12. Batch-Import, lokale Analyse, Tag-Review und Suchindex folgen in #13 bis #17. #18 enthält die Gesamtabnahme.

## Architektur und Fachgrenzen

| Bestand | Verwendete Fachgrenze |
| --- | --- |
| `app.ts`, `auth/*` | Browserzugriffe laufen weiter über Carpenters-Sitzung, Suite-Lizenz, Rollen, Origin und CSRF. Der Dienstlistener prüft Clientzertifikat, Diensttoken und bei Delegation den aktuellen CP-Actor. |
| `routes/images.ts` | Der gemeinsame Prisma-Filter `assetAccess` prüft Zweck, Lizenz, Mandant, Eigentum und Projektmitgliedschaft vor Suche, Liste, Anzahl, Detail und Dateizugriff. |
| `routes/collections.ts` | Sammlung bleibt an CP-Mandant und Nutzer gebunden. Cover, Anzahl, Elemente und Präsentation werden nach aktuellen Bildrechten projiziert. |
| `routes/tags.ts` | Globale Taxonomie und Aliase bleiben kuratiert. Verknüpfungszahlen werden erst nach dem Bildfilter gezählt. |
| `routes/backups.ts`, `routes/settings.ts` | Admin-Backup und Bildstatistik verwenden zweckgebundene Filter. Einstellungen für API, Datenschutz und Auftragslimits verwenden die bestehende Browser-Oberfläche. |
| `lib/s3.ts`, `assets/storage.ts`, Sharp/BullMQ | Garage bleibt privat. Uploads sind an den vorgesehenen Schlüssel, Größe und MIME-Typ gebunden. Beim Abschluss wird das Original aus dem temporären Schlüssel übernommen. Der Worker validiert Größe, Dateiformat, Frames und Pixelzahl und erzeugt normalisierte WebP-Varianten. |
| Prisma/PostgreSQL | Zusammengesetzte Mandantenschlüssel verankern Accounts, Tokens, Bindungen und Projekt-ACL. PostgreSQL speichert Nonces, Sperren, Quoten und Audit serverübergreifend. |

Integration, Authentifizierung und Lizenz orientieren sich an [Carpenters](https://github.com/SchreinereiWiest/CarpentersProduction/issues/255). Die Suite verwendet ihre eigene Lizenz und identifiziert einen Maschinenzugang als Dienst. Bei Delegation bleibt CP Quelle für die User-ID, Mandantenzugehörigkeit und aktuelle Rolle. Die Integration benötigt einen CP-gestützten HTTPS-Identitätsresolver. Für den privaten CP-Membership-Endpunkt ist eine gesondert berechtigte Suite-Identität mit mTLS vorgesehen. Ein Produktlizenzfehler in der CP-Browseranmeldung bleibt Teil der bestehenden Browser-Policy. Der Resolver muss aktive Mitgliedschaft und Rolle getrennt von CP-Produktfeatures prüfen.

## Betrieb und Zugang

1. Die Prisma-Migration zuerst auf der vorgesehenen Suite-Datenbank anwenden. Ein Rollback der Anwendung kann die additiven Tabellen und Spalten belassen. Vor einem Datenbank-Rollback die neuen Rechte- und Auditdaten separat sichern und den Dienstzugang abschalten.
2. Das Suite-Lizenzmerkmal `design-service-api` für den konkreten Mandanten bereitstellen. Eine installationsspezifische `SERVICE_API_AUDIENCE` setzen.
3. Der standardmäßig abgeschaltete Dienstlistener verwendet `SERVICE_API_HOST` und `SERVICE_API_PORT` getrennt vom Browser-Port. Für die Aktivierung benötigt er `SERVICE_API_TLS_CERT_FILE`, `SERVICE_API_TLS_KEY_FILE` und `SERVICE_API_CLIENT_CA_FILE`. Das Serverzertifikat muss den internen DNS-Namen enthalten. Der Client prüft die ausstellende CA und den Hostnamen. Die Suite prüft Clientzertifikate gegen die dedizierte Client-CA. TLS terminiert an der Suite.
4. Über einen privaten Service und explizite Netzregeln erreichbar machen. In Compose veröffentlicht Traefik nur den Browser-Port. In Kubernetes den Listener mit `SERVICE_API_HOST=0.0.0.0` auf der Pod-Schnittstelle binden, einen `ClusterIP` auf dem Dienstport anlegen und per NetworkPolicy ausschließlich eröffnen, was der Gateway benötigt. Keinen Browser-Ingress, LoadBalancer oder NodePort mit dem Dienstport verbinden.
5. Als Tenant-Admin unter **Einstellungen → Integrationen** ein zunächst inaktives Dienstkonto anlegen. Scopes und Limits wählen. Bei Delegation zuvor Aussteller, öffentlichen Schlüssel und geprüfte CP-Mitgliedschaft registrieren. Konto gezielt aktivieren und ein Token ausstellen. Den einmalig ausgegebenen Wert im Secret-Store des Clients speichern.

Beispiel für einen privaten Kubernetes-Service. Die Labels sind Platzhalter und müssen zur Installation passen. Die Policy enthält auch die bestehende Browser-Port-Freigabe vom Ingress. Sie ist mit den übrigen Regeln der Installation abzugleichen, weil NetworkPolicies additiv sind.

```yaml
apiVersion: v1
kind: Service
metadata:
  name: design-suite-integrations
  namespace: design-suite
spec:
  type: ClusterIP
  selector:
    app: design-suite-backend
  ports:
    - name: service-mtls
      port: 3443
      targetPort: 3443
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: design-suite-ingress
  namespace: design-suite
spec:
  podSelector:
    matchLabels:
      app: design-suite-backend
  policyTypes: [Ingress]
  ingress:
    - from:
        - namespaceSelector:
            matchLabels: {kubernetes.io/metadata.name: harness}
          podSelector:
            matchLabels: {app: tool-gateway}
      ports:
        - {protocol: TCP, port: 3443}
    - from:
        - namespaceSelector:
            matchLabels: {kubernetes.io/metadata.name: ingress}
          podSelector:
            matchLabels: {app: ingress-controller}
      ports:
        - {protocol: TCP, port: 3000}
```

Der Browser-Port gibt unter `/api/service` auch bei aktiviertem Dienstlistener `404` zurück. Die HTTPS-Schnittstelle akzeptiert keine Browser-Cookies oder Origin-Header und übernimmt keine Weiterleitungsheader zur Authentisierung. Für einen internen Gateway sind pro Client zusätzliche Verbindungsgrenzen möglich. Nach Aktivierung zuerst mit Zertifikaten und synthetischen Konten prüfen. Zur Abschaltung Konto oder Token widerrufen oder den separaten Listener mit `SERVICE_API_ENABLED=false` deaktivieren und den Backend-Prozess neu starten.

### Autorisierung und Limits

| Operation und Scope | Modi und delegierte Rollen | Datenklasse und Ressourcenbindung |
| --- | --- | --- |
| `integration.capabilities` | Maschine, delegiert als aktives CP-Mitglied | Intern, wirksame Operationen des konkreten Zugangs |
| `integration.connection.verify` | Maschine, delegiert als aktives CP-Mitglied | Intern, Verbindungszeitpunkt des konkreten Tokens |
| `integration.run.cancel` | Delegiert als aktives CP-Mitglied | Intern, eigener signierter Run des Dienstes und der konkreten Bindung |
| `library.search` | Registrierte Paarung, delegiert | Projektgebundene Suche über Titel, Tags und Aliase mit aktueller Projekt-ACL |
| `library.read.metadata` | Registrierte Paarung, delegiert | Mandant und optional explizit freigegebenes Projekt mit aktueller ACL |
| `tags.draft`, `import.draft` | Registrierte Paarung, delegiert als Projektverwalter mit Rolle Manager oder Admin | Zeitlich begrenzter Entwurf im ausdrücklich freigegebenen Projekt |
| Dateien, Importübernahme, Analyse, Embeddings und Moodboards | Reservierte weitere Rechte | Lizenz, Rolle, Datenklasse und Objektfreigabe werden für den jeweiligen Fachadapter festgelegt |
| Export, Teilen, Löschen und CP-Designübergabe | Reserviert | Eigene explizite Scopes erforderlich |

Library Reader, Import Assistant und Library Manager sind Auswahlhilfen. Neue Dienstkonten erhalten nur die ausdrücklich ausgewählten Rechte. Fachrechte setzen zusätzlich eine registrierte Paarung voraus. Grants sind die Schnittmenge aus Account, Token, Modus, aktiver Suite-Lizenz und gegebenenfalls frischer CP-Mitgliedschaft. Die Adminansicht prüft dieselbe Schnittmenge. Scope-Erweiterungen auf einem Konto erweitern vorhandene Tokens nicht. Entfernte Rechte werden aus bestehenden Tokens entfernt.

Tokens sind für 1 bis 90 Tage gültig. Rotation erstellt einen neuen Token und kürzt die Gültigkeit des bisherigen auf höchstens 15 Minuten Überlappung. Account-Sperre und Widerruf wirken ab der nächsten Autorisierung. Der Tokenwert ist nach Ausgabe nicht abrufbar. Ein neuer Bearer beginnt mit `mds1` und enthält eine Mandanten- und Token-ID für den Lookup. Das Geheimnis hat 256 Bit Zufall; gespeichert wird nur sein SHA-256-Prüfwert. Keine Integration nimmt CP-JWTs, Browser-Cookies oder ausgehende Provider-Credentials als Diensttoken an.

Das Protokoll akzeptiert leere GET-Anfragen und POST mit strikt validiertem JSON nach dem Schema der jeweiligen Operation. Queryparameter, zusätzliche Felder und komprimierte Bodies werden abgewiesen. Das API-Budget beträgt 4 KiB Eingabe, 16 KiB Antwort und fünf Sekunden Serverdeadline. Maximal 32 Anfragen werden gleichzeitig pro Prozess bearbeitet. Minutengrenzen gelten gemeinsam über Backend-Instanzen. Es gelten jeweils maximal 300 Aufrufe je Mandant, das konfigurierte Konto- und Tokenlimit und das Operationslimit aus OpenAPI. `429` trägt `Retry-After`. `X-Request-ID` korreliert Antworten mit dem Audit. Bei `503` oder `504` Wiederholungen mit Backoff vornehmen. Ein neuer Verbindungstest aktualisiert den Zeitstempel.

### Verifizierte Delegation

Der Resolver nimmt `POST { "tenantId": "<uuid>", "userId": "<uuid>" }` an der fest konfigurierten `SERVICE_IDENTITY_URL` an. Das Bearer-Geheimnis aus `SERVICE_IDENTITY_TOKEN_FILE` gilt ausschließlich für diesen ausgehenden Aufruf. Der Resolver antwortet bei aktiver Mitgliedschaft mit identischen IDs, `role` (`user`, `manager` oder `admin`) und `active: true`. `404` oder `410` bedeutet keine aktive Bindung. Fehler oder Offlinezustand sperren den Aufruf. Weiterleitungen werden abgelehnt. Die Suite prüft die Mitgliedschaft bei Erstellung der Bindung und bei jedem delegierten Aufruf. Der Admin bestätigt den stabilen Subject-Bezeichner beim Aussteller.

Zusätzlich zum Diensttoken sendet der Gateway pro Aufruf `X-MDS-Delegation` als kompakte Ed25519-JWS. Der Header enthält genau `alg: "EdDSA"`, `typ: "mds-delegation+jwt"` und `kid`. `kid` ist der hexadezimale SHA-256-Prüfwert des öffentlichen DER-SPKI. Die Nutzlast enthält genau die folgenden Felder.

| Felder | Bindung |
| --- | --- |
| `iss`, `aud`, `sub` | Registrierter Aussteller, feste Installations-Audience und geprüfter Subject-Bezeichner |
| `tenant`, `service`, `token` | UUIDs aus der Provisionierung der Suite |
| `run`, `step` | UUIDs des Gateway-Laufs und des konkreten Aufrufs |
| `operation`, `bodyHash` | OpenAPI-`operationId` und SHA-256-Hex über die exakten übertragenen Bytes. Bei GET die leere Bytefolge, bei POST beispielsweise die zwei Bytes `{}`. |
| `serviceGrantVersion`, `tokenGrantVersion`, `policyVersion` | Aktuelle Werte der Provisionierung, Policyversion dieses Vertrags ist 1 |
| `iat`, `nbf`, `exp`, `jti` | UTC-Unixsekunden mit `iat ≤ nbf ≤ jetzt < exp` für höchstens 60 Sekunden. JTI aus mindestens 128 Bit CSPRNG, Base64url ohne Padding. |

Die Suite verbraucht eine Nonce atomar. Wiederholungen benötigen neue Signaturen mit neuer JTI. Schlüsselrotation und Bindungsänderungen invalidieren bisherige Rechteversionen. Der Abbruch sperrt einen Run für dieselbe Bindung kontoweit für 90 Tage. Wiederholung des Abbruchs ist idempotent. Der Gateway beendet seine eigene Ausführung und verwendet Run-IDs nur einmal. Die Suite überprüft Berechtigungen bei künftigen Jobs und Fachmutationen erneut vor Ausführung. Registrierte Paarungen können zusätzlich explizit freigegebene Bildmetadaten und projektgebundene Entwürfe nutzen.

### Synthetischer Verbindungstest

Das Beispiel erwartet ein Maschinenkonto und ein an die Testinstallation ausgestelltes Clientzertifikat. `MDS_SERVICE_TOKEN` stammt aus dem lokalen Secret-Store.

```sh
printf 'header = "Authorization: Bearer %s"\n' "$MDS_SERVICE_TOKEN" |
  curl --config - --fail-with-body --cacert fixture-ca.pem --cert fixture-client.pem --key fixture-client.key \
    https://mds.example.test:3443/api/service/v1/capabilities

printf 'header = "Authorization: Bearer %s"\n' "$MDS_SERVICE_TOKEN" |
  curl --config - --fail-with-body --cacert fixture-ca.pem --cert fixture-client.pem --key fixture-client.key \
    -H 'Content-Type: application/json' --data '{}' https://mds.example.test:3443/api/service/v1/connection/verify
```

## Bildrichtlinie und Datenschutz

`PRIVATE`, `RESTRICTED` und `PUBLIC` bleiben die Browser-Sichtbarkeitsstufen. Davon getrennt verwaltet die Bildrichtlinie den Bereich (Mandant, persönlich, Projekt, gemeinsame Bibliothek, Staging), die Datenklasse, Herkunft und Zweck. Altbestand bleibt in seiner bisherigen Mandantenbibliothek. Bereits nachweislich geteilte Altbilder bleiben zur Anzeige freigegeben und werden als ungeklärter Altbestand geführt. Die allgemeine Bibliothek listet ausschließlich Mandanten- und gemeinsam freigegebene Bilder. Persönliche Bilder und berechtigte Projekte lassen sich beim Upload, in der Bibliothek und bei der Moodboard-Auswahl ausdrücklich auswählen. Analyse und neuer Beratungsexport erfordern eine menschliche Prüfung. Vertrauliche, personenbezogene, projektgebundene und persönliche Inhalte bleiben auf ihren vorgesehenen Bereich begrenzt. Ein Mandantenadmin braucht ebenfalls einen Projektgrant für den Bildinhalt.

Für Analyse und Beratung/Export wird eine explizite Prüfung von Quelle und Nutzungsrechten erfasst. Ungeklärte und geheime Daten sind für Analyse gesperrt. Die technische Verarbeitung bleibt lokal, einschließlich Originalen, Vorschauen und abgeleiteter Metadaten. Hersteller- und Kundendaten gelangen in dieser Version zu keinem externen Anbieter. Beratung und Druck/PDF laden ausschließlich aktuell zum Export freigegebene, normalisierte Vorschauen. Das vorhandene Administrator-Backup bleibt ein Katalog-Recovery-Format für berechtigte Mandantenbestände. Projekt-, persönliche, Staging- und vertrauliche Assets werden dort ausgefiltert. Das Recovery-Archiv enthält berechtigte Originale und kann deren eingebettete Metadaten enthalten.

Für gewöhnliche, bisher nicht umklassifizierte Mandantenbilder gelten Garage-Download-URLs maximal 60 Sekunden. Bereits vor dem Rollout ausgegebene URLs behalten ihre ursprüngliche Frist. Andere Bilder und die Präsentationsvorschau werden über Browser-Routen mit laufender Autorisierung ausgeliefert. Widerruf sperrt neue Abrufe. Bereits begonnene Downloads, vollständig ausgelieferte Bytes und gespeicherte PDFs können dadurch nicht zurückgenommen werden. Upload-URLs haben ihre eigene konfigurierte Frist. Für abgebrochene Browser-Uploads ist eine Garage-Lifecycle-Regel für den Prefix `incoming/images/` mit mindestens einem Tag Aufbewahrung vorgesehen. Der Speicherschlüssel der freigegebenen Originale liegt außerhalb dieses Prefixes.

## Verwaltung, Audit und Tests

Die Browser-Administration liegt unter `/api/settings/integrations`. Konto-, Token- und Bindungslisten verwenden `after` und `nextCursor`. Effektive Rechte stehen beim Token unter `/effective`, bei Delegation mit `bindingId`. `/audit` und `/audit/export` unterstützen Mandanten-interne Filter nach Konto, Actor, Lauf, Operation, Ergebnis und UTC-Zeitraum. Audit enthält feste Operationsnamen, IDs, Versionen und Ergebnis. Die API hat weder einen Änderungs- noch einen Löschpfad für Auditzeilen. Export erfasst höchstens 1.000 Einträge je Seite und wird selbst protokolliert. Ein Retention-Lauf entfernt Einträge nach 90 Tagen. Das Tageslimit je Mandant begrenzt Dienst- und Admin-Audit auf 5.000 beziehungsweise 1.000 protokollierte Aktionen. Vor Authentifizierung abgelehnte Anfragen werden am privaten Netz-/TLS-Eingang beobachtet.

Ausgehendes Compute ist bis zur genehmigten und erfolgreich geprüften Harness-Paarung deaktiviert. Grenzwerte und Auftragsfreigabe verwaltet ein Tenant-Admin. Die Integration verwendet weder einen Cloud-Fallback noch eine direkte GPU-Schnittstelle. Der Testresolver ist eine synthetische Fixture für Vertrag und Aktivierungsgrenzen.

```sh
cd backend
npm run integration:contract
npm test
MDS_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/mds_test \
  MDS_TEST_VALKEY_URL=redis://127.0.0.1:6379 npm test
```

Für den letzten Befehl eine dedizierte Testdatenbank mit angewandten Migrationen, Node mit `tls.setDefaultCACertificates` und OpenSSL verwenden. Für den vollständigen Upload- und Backup-Rundlauf einen isolierten Valkey angeben. Die Tests erzeugen temporäre Zertifikate und verwenden synthetische CP-, Lizenz- und Garage-HTTP-Endpunkte. Betrieb mit echten Zertifikaten, CP/Harness und produktiver Garage ist separat abzunehmen.
