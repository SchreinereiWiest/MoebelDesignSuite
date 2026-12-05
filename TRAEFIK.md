# Lokales Traefik-Routing

Traefik läuft als eigenes Compose-Projekt unter `~/Dokumente/Development`.
Beim Start erstellt Compose das gemeinsame Docker-Netzwerk `traefik-proxy`.

```bash
docker compose -f ~/Dokumente/Development/compose.yaml up -d
```

Für die Umstellung einer vorhandenen Suite-Installation in `.env`
`TRAEFIK_NETWORK=traefik-proxy` setzen und die Suite mit `docker compose up -d`
neu einlesen. Falls der frühere Carpenters-Proxy noch Port 80 belegt, ihn in
einer Standardinstallation zuerst mit `docker stop carpentersproduction-traefik-1`
stoppen.

Der Proxy veröffentlicht die folgenden Hostnamen per HTTP.

| Projekt | Hostname |
| --- | --- |
| MoebelDesignSuite | `suite.localhost` |
| Carpenters | `av.localhost` |
| MoebelDesignLicencing | `licence.localhost` |
| Carpenters-Dokumentation | `docs.localhost` |
| Carpenters-Objektspeicher | `storage.localhost` |

Da die anderen Anwendungen in eigenständigen Compose-Projekten liegen, binden
sie das von diesem Stack erzeugte Netzwerk als externes Netzwerk ein:

```yaml
services:
  web:
    networks:
      - traefik-proxy
    labels:
      - "traefik.enable=true"
      - "traefik.docker.network=traefik-proxy"
      - "traefik.http.routers.meine-anwendung.rule=Host(`beispiel.localhost`)"
      - "traefik.http.routers.meine-anwendung.entrypoints=web"
      - "traefik.http.services.meine-anwendung.loadbalancer.server.port=80"

networks:
  traefik-proxy:
    external: true
    name: traefik-proxy
```

Der interne Port muss zum jeweiligen Container passen. Der zentrale Proxy
wird vor den Anwendungen gestartet, damit das gemeinsame Netzwerk existiert.
`.localhost` wird lokal per HTTP verwendet; öffentliche ACME-/Let's-Encrypt-
Zertifikate sind für diese Namen nicht verfügbar.
