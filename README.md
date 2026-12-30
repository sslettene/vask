# Vask

Liten Windows-app som sier fra når vaskemaskinen er ferdig.

- Leser strømforbruket fra en Shelly Plug PM Gen3
- Legger et lite program på pluggen som sender varsel til telefon og Apple Watch (ntfy) og blinker Hue-lysene, også når PC-en er av
- Viser hvordan vasken går, siste vasker og hva en vask koster (strøm, nettleie, vann og vaskemiddel)
- Oppdaterer seg selv fra Releases her

Ingen passord, koder eller innstillinger ligger i koden. De lagres bare lokalt på PC-en.

Laget av Synne Slettene.

## Raspberry Pi

En Raspberry Pi kan gjøre hele jobben alene, døgnet rundt, med dashbord i nettleseren. Da trengs ingen PC. Den må stå på samme nett som pluggen.

1. På Pi-en:
   ```
   git clone https://github.com/sslettene/vask
   cd vask
   sudo VASK_INSTALL_NODE=1 bash pi/install.sh
   ```
2. Åpne adressen som vises til slutt, for eksempel `http://192.168.87.179:8787/`, på mobil eller PC
3. Trykk «Bruk dette», så henter Pi-en oppsettet fra pluggen
4. Vil dere ha med gamle vasker, velg `history.json` fra PC-en under tannhjulet

Etter oppsettet virker også `http://vaskemaskin.local:8787/`.

Alle på hjemmenettet kan åpne dashbordet, for det har ingen innlogging. Ikke gjør porten tilgjengelig fra internett.

PC-appen kan fortsatt brukes ved siden av: tannhjulet → Raspberry Pi → Koble til. Da viser den det samme som Pi-en, og tar over hvis Pi-en blir borte.

Pi-en oppdaterer seg selv. Se hva den gjør: `journalctl -u vask -f`. Fjerne den: `sudo systemctl disable --now vask`.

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
