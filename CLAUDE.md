# Vask – notater for Claude

Windows-app (Electron) som sier fra når vaskemaskinen er ferdig. Laget som julegave. Den som jobber i prosjektet er ikke nødvendigvis utvikler: forklar enkelt, på norsk, og si hvorfor, ikke bare hva.

## Slik henger det sammen
- `src/main.js` – Electron: vindu, ikon ved klokka, Windows-varsler, IPC, selvinstallering til `%LOCALAPPDATA%\Programs\Vask`, oppdatering
- `src/core.js` – hjernen (ingen Electron): leser pluggen hvert 5. sekund, innstillinger, historikk, statistikk, installerer programmet på pluggen
- `src/monitor.js` – tilstandsmaskin idle → running → done (+ mas). Ren logikk, testes i `test/run.js`
- `src/devices.js` – Shelly (HTTP RPC), Hue (v1 over http for rask blinking, v2/https som reserve), ntfy
- `src/plugscript.js` – lager programmet som kjører PÅ Shelly-pluggen. Det sender varsel til telefon (ntfy) og blinker Hue selv om PC-en er av. PC-appen legger det inn automatisk når innstillinger endres
- `src/programs.js` – Miele-programmene, startanslag for tid og gjetting av program ut fra strømkurven (testes i `test/estimate.js`)
- `src/prices.js` – priser for Vennesla (Norgespris, Glitre Nett dag/natt, vann og avløp). Legg til en ny linje i `TARIFFS` når prisene endres
- `src/updater.js` – sjekker `update/latest.json` på GitHub, laster ned ny `app.asar`, bytter den ut usynlig og starter appen igjen
- `src/link.js` – PC-ens kobling til Raspberry Pi-en. Svarer Pi-en, er PC-en bare et vindu (`core.follower`). Er den borte i 45 sekunder, tar PC-en over
- `src/server.js` – kjernen på Raspberry Pi: tjeneste uten skjerm, dashbordet i nettleseren (port 8787), API for PC-en, og førstegangsoppsett som henter innstillingene fra pluggen
- `src/pi/run.js` og `src/pi/update.js` – starter Pi-tjenesten, henter nye versjoner og går tilbake hvis en ny ikke starter. `pi/install.sh` installerer alt
- `src/pi/name.js` – kunngjør navnet `vaskemaskin.local` på hjemmenettet med `avahi-publish`
- `src/pi/web.js` – lar skjermbildet fra PC-appen virke i nettleseren mot Pi-en (samme oppgave som `preload.js`)
- `src/renderer/` – skjermbildet, felles for PC-appen og dashbordet. Ting som bare gjelder ett av stedene merkes `data-app-only` eller `data-web-only` (HTML/CSS/JS, mørk og lys modus)
- `docs/` – telefonsiden (GitHub Pages: sslettene.github.io/vask/#<ntfy-emne>). Leser stille statusmeldinger fra `<emne>-status` på ntfy: pluggen sender «plug running / plug done N / plug idle», Pi-en (eller PC-en når Pi-en er borte) JSON med tid igjen og program. «Klærne er tatt ut» sendes som ACK-VASK, og både pluggen og PC-en lytter etter den

## Viktige regler
- Programmet på pluggen (`plugscript.js`) må være **gammeldags JavaScript** (var, function, ingen pilfunksjoner, ingen template literals inne i skriptet) og **bare ASCII**. Norske tegn i varsler skrives via `asc()`. Testen `test/plug.js` sjekker dette
- Hue: alle lampene skal få beskjed samtidig, maks ca. 10 kommandoer i sekundet totalt, blinking maks 3 sekunder, sett lysene tilbake etterpå
- Ingen passord, nøkler eller koder i koden. Alt slikt ligger i `settings.json` på PC-en
- Bare én maskin gjør jobben om gangen: Pi-en når den svarer, ellers PC-en. Reservevarsler går alltid via `phoneOnce()`, som sjekker ntfy først, så det aldri blir to
- Pluggprogrammet byttes aldri midt i en vask, for da glemmer pluggen at den gikk. Øk `SCRIPT_VERSION` når koden i `plugscript.js` endres
- Innstillinger er felles for Pi og PC, unntatt `LOCAL_KEYS` i `core.js`
- Dashbordet har ingen innlogging, og svarer derfor bare på hjemmenettet (`fromHome` og `homeHost` i `server.js`). Ikke åpne det for internett eller Tailscale. Det skal derfor aldri vise eller sende ut Hue-nøkkelen, og ntfy-emnet kan ikke endres der
- `src/` må ikke trenge npm-pakker, for Pi-en har ingen `node_modules`
- Kjør `npm test` før en ny versjon sendes ut

## Ny versjon ut til PC-en
1. Endre `"version"` i `package.json` (for eksempel 1.6.3 → 1.6.4)
2. `npm run release -- "Hva som er nytt"`
3. Appen henter den selv (eller tannhjulet → Se etter oppdatering)

Raspberry Pi-en henter samme versjon selv når ingen vask går.

Bare `app.asar` byttes. Endres Electron-versjonen i `package.json`, må hele appen installeres på nytt fra en zip (`npx electron-builder --win dir --x64`, pakk `dist/win-unpacked`).

## Utstyr
Shelly Plug PM Gen3 (192.168.87.200), Philips Hue Bridge (192.168.87.89, rom «Stue», 3 lamper), Miele W 3241 (2,1–2,4 kW). Ferdig = under 5 W i 3 min. Varseltekster: «Husk tøy i maskin» og etter 15 min «Ta tøyet din tulling».
