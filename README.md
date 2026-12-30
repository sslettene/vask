# Vask

Liten Windows-app som sier fra når vaskemaskinen er ferdig.

- Leser strømforbruket fra en Shelly Plug PM Gen3
- Legger et lite program på pluggen som sender varsel til telefon og Apple Watch (ntfy) og blinker Hue-lysene, også når PC-en er av
- Viser hvordan vasken går, siste vasker og hva en vask koster (strøm, nettleie, vann og vaskemiddel)
- Oppdaterer seg selv fra Releases her

Ingen passord, koder eller innstillinger ligger i koden. De lagres bare lokalt på PC-en.

Laget av Synne Slettene.

## Raspberry Pi (valgfritt)

En Raspberry Pi kan passe på vaskemaskinen hele døgnet, så tid igjen, læring og statistikk virker uten PC-en. Den må stå på samme nett som pluggen.

1. Oppdater Vask på PC-en til 1.9.0 eller nyere først
2. På Pi-en:
   ```
   git clone https://github.com/sslettene/vask
   cd vask
   sudo bash pi/install.sh
   ```
3. I Vask på PC-en: tannhjulet → Raspberry Pi → Koble til. Innstillinger og historikk flyttes over
4. Under en vask viser telefonsiden knappen «Velg program». Den virker når telefonen er på wifi hjemme

Pi-en oppdaterer seg selv. Se hva den gjør: `journalctl -u vask -f`. Fjerne den: trykk Koble fra på PC-en, og så `sudo systemctl disable --now vask` på Pi-en.

## For deg som vil bygge videre

Du trenger [Node.js](https://nodejs.org) (LTS) og [Git](https://git-scm.com). Så i en terminal:

```
git clone https://github.com/sslettene/vask
cd vask
npm install
npm start          # kjører appen fra koden, for å prøve endringer
npm test           # sjekker at alt fortsatt virker
```

Ny versjon ut til PC-en: øk `"version"` i `package.json`, og kjør

```
npm run release -- "Hva som er nytt"
```

Appen oppdaterer seg selv. Tips: Åpne mappen i Claude Code og be om det du vil ha. `CLAUDE.md` forklarer prosjektet for Claude.

`test/key.pem` og `test/cert.pem` er en nøkkel som bare brukes av testene til en falsk Hue-bro. Den gir ikke tilgang til noe.
