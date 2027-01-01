# Contribuire a OpenMAIC

[English — documento originale](CONTRIBUTING.md) | Italiano

Grazie per il tuo interesse nel contribuire a OpenMAIC! Questa guida ti aiuterà a iniziare e a collaborare in modo efficace.

## Come contribuire

| Tipo di contributo | Cosa fare |
| --- | --- |
| **Segnalazione di bug** | Apri una issue utilizzando il modello [Bug Report](https://github.com/THU-MAIC/OpenMAIC/issues/new?template=bug_report.yml) |
| **Correzione di bug o piccola modifica** | Apri direttamente una PR (collega la issue, se esiste) |
| **Estensione di funzionalità esistenti** (ad esempio, aggiunta di un nuovo provider di modelli o motore TTS) | Apri direttamente una PR; consulta [Integrazioni di provider e fornitori](#integrazioni-di-provider-e-fornitori) |
| **Nuova funzionalità o modifica architetturale** | È necessaria una issue accettata o una [Discussion](https://github.com/THU-MAIC/OpenMAIC/discussions/categories/ideas) **prima** di aprire una PR |
| **Idea per una funzionalità** | Avvia una discussione in [Discussions → Ideas](https://github.com/THU-MAIC/OpenMAIC/discussions/new?category=ideas) |
| **Modifica al design o all'interfaccia utente** | Discutine prima in una GitHub Discussion, allegando bozze grafiche o schermate |
| **PR esclusivamente di refactoring** | Non accettata, a meno che un maintainer non la richieda esplicitamente |
| **Documentazione** | Apri direttamente una PR |
| **Domanda** | Chiedi in [Discussions → Q&A](https://github.com/THU-MAIC/OpenMAIC/discussions/new?category=q-a), così che la risposta resti ricercabile; [Discord](https://discord.gg/p8Pf2r3SaG) è disponibile per chattare |

Le issue sono destinate ai bug. Le idee per funzionalità e le domande vanno nelle Discussions; un'idea accettata dai maintainer diventa una issue.

## Ciclo di vita delle issue

Ogni issue aperta è in attesa di classificazione finché un maintainer non la esamina, quindi riceve uno dei seguenti esiti:

| Cosa vedi | Cosa significa |
| --- | --- |
| Una persona assegnata | La issue è accettata e qualcuno ci sta lavorando o intende farlo |
| `help wanted` | Accettata e aperta a collaboratori esterni: lascia un commento per prenderla in carico |
| `status:needs-info` | Un maintainer ha posto una domanda. Una risposta rimuove l'etichetta; se chi ha segnalato non risponde entro **14 giorni**, la issue viene chiusa come non pianificata e può essere riaperta una volta aggiunte le informazioni |
| `status:blocked` | In attesa dei maintainer, solitamente di una decisione progettuale o di una RFC |
| Chiusa come duplicata o non pianificata | Non è una issue su cui lavorare qui; le idee vanno in Discussions → Ideas, le domande in Discussions → Q&A |

Una issue con una PR aperta collegata è considerata in corso. Una issue assegnata che non riceve attività per 14 giorni riceve un promemoria (e può essere chiusa 7 giorni dopo se ancora inattiva, fatte salve le eccezioni in [MAINTAINING-it.md](MAINTAINING-it.md)); una issue con `help wanted` senza attività per 90 giorni viene chiusa. Il processo completo è descritto dai maintainer in [MAINTAINING-it.md](MAINTAINING-it.md).

## Prendere in carico una issue

Per evitare duplicazioni del lavoro, **lascia un commento sulla issue** per prenderla in carico prima di iniziare. Un maintainer te la assegnerà.

- Se non viene presentata **alcuna PR o aggiornamento significativo** (commit di lavoro in corso, commento sui progressi) entro **7 giorni**, la issue può essere riassegnata a un'altra persona.
- Se una issue è già assegnata, contatta prima la persona incaricata per coordinarti: potreste collaborare o dividervi il lavoro.
- Se non puoi più lavorare su una issue presa in carico, lascia un commento affinché altre persone possano occuparsene.

## Prerequisiti

- [Node.js](https://nodejs.org/) >= 24
- [pnpm](https://pnpm.io/) (ultima versione)
- Su Alpine Linux e Windows su ARM: [Docker](https://docs.docker.com/get-docker/) per un database PostgreSQL locale (`pnpm db:up`), oppure un qualsiasi PostgreSQL 16 a cui puntare `DATABASE_URL`. Su macOS, altri sistemi Linux e Windows (x64), `pnpm install` fornisce un database
- Una copia di `.env.local`: consulta [`.env.example`](.env.example) come riferimento

## Per iniziare

```bash
# Clone the repository
git clone https://github.com/THU-MAIC/OpenMAIC.git
cd OpenMAIC

# Install dependencies
pnpm install

# Set up environment variables
cp .env.example .env.local
# Edit .env.local with your API keys

# Start the development server. Without DATABASE_URL it uses a database of its own
# for this checkout, and prints where that is.
pnpm dev
```

La suite E2E (`pnpm test:e2e`) richiede un `DATABASE_URL`. `pnpm db:up` avvia
un PostgreSQL separato in Docker su `127.0.0.1:5432`, condiviso da tutte le copie
di lavoro su questa macchina (imposta `OPENMAIC_DB_PORT` per usare un'altra porta).
Decommenta la riga del `DATABASE_URL` locale in `.env.local` e usa la stessa
porta. `pnpm db:down` lo arresta e conserva i dati.

`pnpm install` e `pnpm dev` compilano inoltre una volta il lettore HTML autonomo
(`lib/standalone-player`, utilizzato da «Esporta come HTML»). Non viene ricompilato
a ogni modifica: dopo aver modificato il lettore, esegui
`pnpm build:standalone-player` prima di esportare nuovamente.

`pnpm dev` avvia il Runtime accanto al server di sviluppo. Le pagine e le rotte
del server web si ricaricano dopo una modifica; il Runtime (`runtime/` e le parti
di `lib/` che esegue: worker in background, generazione dei corsi e agente)
mantiene il codice con cui si è avviato. Riavvia `pnpm dev` dopo avere modificato
quel codice: ricompila il Runtime quando le sorgenti sono cambiate, così come
fanno `pnpm runtime` e `pnpm openmaic serve`.

## Flusso di lavoro di sviluppo

1. Esegui il **fork** del repository e crea un branch da `main`:
   ```bash
   git checkout -b feat/your-feature main
   ```
2. **Convenzione per i nomi dei branch:**
   - `feat/` - nuove funzionalità o miglioramenti
   - `fix/` - correzioni di bug
   - `docs/` - modifiche alla documentazione
3. Apporta le modifiche e **provale in locale**.
4. Esegui **tutti i controlli CI** prima di creare il commit (vedi sotto).
5. Apri una **Pull Request** verso `main`.

### Modifiche alle variabili d'ambiente

Quando aggiungi o rinomini una variabile d'ambiente destinata a chi gestisce
l'installazione, aggiorna [`.env.example`](.env.example) nella stessa PR.
Documenta se è facoltativa, il suo valore predefinito sicuro o di esempio e
se viene letta durante la compilazione o durante l'esecuzione. Le variabili
utilizzate solo da test, CI o script di sviluppo interni non devono essere
aggiunte al modello, ma il file o la documentazione di riferimento deve
indicarne chiaramente l'ambito limitato.

## Prima di presentare una PR

Esegui i seguenti controlli in locale: anche la CI li eseguirà, ma individuare
i problemi in anticipo fa risparmiare tempo a tutti:

```bash
# 1. Format code
pnpm format

# 2. Lint (with auto-fix)
pnpm lint --fix

# 3. TypeScript type checking
npx tsc --noEmit
```

Se la formattazione o le correzioni automatiche del linter producono modifiche,
includile nel commit.

### Test locali

Prima di contrassegnare una PR come **Ready for Review** (pronta per la revisione),
**devi**:

1. **Verificare il tuo obiettivo**: conferma che la PR raggiunga lo scopo previsto (il bug è corretto, la funzionalità opera come previsto ecc.).
2. **Eseguire test di regressione**: verifica manualmente che le modifiche non compromettano le funzionalità esistenti (ad esempio, percorri i flussi principali e controlla che le funzionalità correlate continuino a funzionare).
3. **Eseguire i controlli CI in locale** (vedi sopra).
4. **Verificare i cambiamenti di comportamento con un modello reale o con l'app in esecuzione**: per modifiche ai prompt, all'orchestrazione o a funzionalità di ampia portata, i soli test unitari o con mock non bastano; allega prove ottenute con l'app in esecuzione o con un modello reale (con un riferimento comparabile se affermi di aver migliorato la generazione).

Se non hai completato le verifiche locali, mantieni la PR in stato **Draft**
(bozza). Passa a Ready for Review soltanto quando sei sicuro che funzioni e
non introduca regressioni in altre funzionalità.

### Linee guida per le PR

- **Collega la issue, se esiste**: usa `Closes #123` o `Fixes #456` nella descrizione della PR. Le correzioni di bug e le piccole modifiche non richiedono prima una issue; le nuove funzionalità e le modifiche architetturali richiedono una issue accettata o una Discussion.
- **Mantieni le PR circoscritte**: un solo argomento per PR; non mescolare modifiche non correlate.
- **Descrivi cosa e perché**: compila il [modello di PR](.github/pull_request_template.md).
- **Allega prove visive complete**: per le modifiche all'interfaccia, allega schermate prima/dopo dell'intera pagina o con il contesto del layout circostante (non ritagli isolati), che coprano gli stati, i temi e le dimensioni dello schermo interessati, oltre a brevi registrazioni per i cambiamenti nelle interazioni. Carica i contenuti multimediali nella descrizione della PR anziché inserire le immagini di revisione nel repository; indica anche i controlli su dispositivi reali per le modifiche mobile.
- **Assicurati che la CI abbia esito positivo** prima di richiedere la revisione.
- **Tutti i testi dell'interfaccia devono essere internazionalizzati (i18n)**: non inserire direttamente nel codice le stringhe visibili agli utenti.

### Thread di revisione

Ogni PR non in bozza riceve una revisione automatizzata di Codex a ogni push;
una bozza non viene esaminata fino a quando non viene contrassegnata come pronta.
La revisione segue le regole in [AGENTS.md](AGENTS.md). Le segnalazioni sono di
carattere consultivo e un maintainer decide in ultima istanza sulla revisione
e sul merge.

`main` accetta una PR soltanto quando tutti i thread di revisione sono risolti,
pertanto la loro gestione fa parte del processo di merge:

- **Gli autori delle PR risolvono i thread affrontati.** Dopo avere corretto una segnalazione o spiegato perché resta invariata, l'autore della PR fa clic su Resolve; non lasciare aperti i thread già affrontati in attesa di un maintainer e non richiedere una revisione da parte dei maintainer finché rimangono thread Codex irrisolti.
- **Rispondi a ogni thread prima di risolverlo.** Correggi la segnalazione e rispondi indicando il commit, oppure spiega perché resta così (gestita in un'altra issue o PR, oppure frutto di un compromesso deliberato). Non risolvere un thread senza rispondere.
- **Anche i thread obsoleti.** Quando una modifica successiva elimina o riscrive il codice a cui si riferisce un thread, rispondi brevemente per segnalarlo e risolvi il thread.
- **Mantieni la PR in bozza mentre è ancora in corso di modifica.** Ogni push a una PR pronta avvia una nuova revisione e annulla le approvazioni precedenti; contrassegnala come pronta una volta completate le modifiche.
- **Una revisione bloccata non impedisce di procedere.** Se la revisione Codex fallisce o continua a essere in esecuzione per circa 20 minuti sullo stesso commit, decide il maintainer in base alla CI e alla propria revisione.

## Convenzione per i messaggi di commit

Seguiamo [Conventional Commits](https://www.conventionalcommits.org/):

```
<type>(<scope>): <short description>

[optional body]

[optional footer]
```

**Tipi:** `feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `ci`, `perf`, `style`

Esempi:

```
feat(tts): add Azure TTS provider
fix(whiteboard): prevent canvas from resetting on window resize
docs: add CONTRIBUTING.md
```

## Modificare un pacchetto pubblicato

I pacchetti `@openmaic` elencati in [`scripts/openmaic-packages.mjs`](scripts/openmaic-packages.mjs)
sono pubblicati su npm. Tutto ciò che viene distribuito in uno di quei file
tarball è soggetto al controllo di versione in senso letterale: il numero
di versione su npm deve continuare a identificare «esattamente queste sorgenti».

**Se la tua PR modifica un file pubblicabile in uno di quei pacchetti, incrementa
la `version` del pacchetto nel suo `package.json` nella stessa PR.** La CI
applica questa regola e, senza incremento, visualizzerai:

```
<package>: publishable package inputs changed but version did not increase
```

Cosa è considerato pubblicabile: tutto ciò che si trova nella directory del
pacchetto tranne i file che non vengono mai inclusi nel tarball, come
`docs/`, `test/` e `vitest.config.ts`. Modificare soltanto questi file non
richiede un incremento. L'insieme preciso è definito in
`scripts/check-package-version-bumps.mjs`.

La scelta del numero è una valutazione [semver](https://semver.org/) e spetta
a te, anziché essere qualcosa che la CI possa dedurre:

- **patch**: una correzione che non modifica alcun comportamento documentato.
- **minor**: un nuovo comportamento che i consumatori esistenti possono ignorare.
- **major**: qualsiasi cambiamento a cui un consumatore esistente debba adeguarsi.

Per i pacchetti precedenti a `1.0.0`, un incremento **minor** indica una
modifica incompatibile e un incremento **patch** indica una modifica compatibile,
secondo la pratica comune del semver 0.x; la regola **major** si applica da
`1.0.0`.

Procedi con attenzione per `@openmaic/dsl`. È il contratto rispetto al quale
gli altri pacchetti e le distribuzioni a valle effettuano le proprie convalide,
pertanto una modifica che restringe ciò che un documento esistente può
contenere è incompatibile, anche se la differenza di codice sembra piccola.

Non pubblicare mai nulla in prima persona. Una volta effettuato il merge della
PR, una versione non ancora presente nel registro viene pubblicata automaticamente
e viene poi creato un tag `@openmaic/<name>@<version>` per registrarlo.
Quel tag è un indicatore, non un meccanismo di attivazione: il push di un tag
non pubblica nulla.

## Versioni dell'applicazione

Le versioni dell'app (i tag `vX.Y.Z` e le GitHub Releases) indicano il tema
di un rilascio. Sono separate dalle regole per i pacchetti npm descritte sopra.

- **Minor (`x.Y.0`)**: una versione tematica, intitolata in base al tema (1.0.0 *Build courses with an agent* [Crea corsi con un agente], 1.1.0 *Classroom chat on an agent loop* [Chat in aula su un ciclo dell'agente], 1.2.0 *Server-first* [Priorità al server]). Le migrazioni importanti passano prima attraverso versioni preliminari `-rc.N`.
- **Patch (`x.y.Z`)**: creata da `main` con tutto ciò che è stato integrato dopo il rilascio precedente: correzioni, sicurezza e funzionalità, in genere ogni una-tre settimane. Una patch può includere una modifica incompatibile quando necessaria (rendere più restrittiva un'impostazione predefinita, dismettere una modalità superata); viene elencata all'inizio sotto **Breaking Changes**, con i passaggi per l'aggiornamento.
- Mentre `main` attraversa il ciclo di release candidate di una minor, le correzioni di sicurezza per la versione corrente vengono distribuite come patch da un branch `release/x.y.x`.

Ogni rilascio ha una sezione in `CHANGELOG.md` e il titolo della GitHub Release
ne indica il tema principale.

## Integrazioni di provider e fornitori

Le PR che aggiungono o estendono un provider terzo di modelli, contenuti
multimediali, ricerca o altro (`area:providers`) ricevono da un maintainer una
decisione di accettazione o rifiuto entro **7 giorni**, prima di qualsiasi
revisione del codice. Per facilitare la decisione, la PR dovrebbe:

- **Mostrare una chiamata reale** al provider (output anonimizzato, log o una schermata), non soltanto test con mock.
- **Indicare chi manterrà l'integrazione** quando l'API del provider cambierà.

## PR assistite dall'IA 🤖

Le PR realizzate con strumenti di IA (Codex, Claude, Cursor ecc.) sono benvenute!
Chiediamo soltanto trasparenza e autorevisione:

- **Dichiaralo**: indica nel titolo o nella descrizione che la PR è assistita dall'IA.
- **Fai prima esaminare il tuo codice da un'IA**: prima di richiedere la revisione dei maintainer, esegui una revisione del codice tramite IA (ad esempio con Claude, Codex o Copilot) sulle tue modifiche e affronta le segnalazioni. Questo passaggio è **obbligatorio** per le PR assistite dall'IA, per evitare di sottoporre ai maintainer grandi quantità di codice generato e non esaminato.
- **Sei responsabile di ciò che presenti**: comprendi il codice, non soltanto il prompt.

Anche ogni PR non in bozza riceve una revisione automatizzata di Codex a ogni
push; consulta [Thread di revisione](#thread-di-revisione) per sapere come
gestirne le segnalazioni.

Le PR assistite dall'IA sono soggette agli stessi standard qualitativi di
qualsiasi altra PR. I membri della comunità sono inoltre incoraggiati a
lasciare commenti costruttivi su qualsiasi PR: la revisione tra pari aiuta
tutti a migliorare.

## Struttura del progetto

```
OpenMAIC/
├── app/              # Next.js app router pages and API routes
├── components/       # React components
├── lib/              # Shared utilities and core logic (i18n in lib/i18n/locales/)
├── packages/         # Workspace packages and vendored libraries
├── public/           # Static assets
└── .github/          # Issue templates, PR template, CI workflows
```

## Segnalare i bug

Usa il modello di issue [Bug Report](https://github.com/THU-MAIC/OpenMAIC/issues/new?template=bug_report.yml). Includi:

- Passaggi per riprodurre il problema.
- Comportamento atteso rispetto a quello effettivo.
- Versione del browser, del sistema operativo e di Node.
- Schermate o log degli errori, se pertinenti.

## Richiedere funzionalità

Avvia una discussione in [Discussions → Ideas](https://github.com/THU-MAIC/OpenMAIC/discussions/new?category=ideas)
descrivendo il problema che desideri risolvere e quale sarebbe un buon
risultato. Le issue sono riservate ai bug e alle idee accettate dai maintainer.

## Vulnerabilità di sicurezza

Segnala le vulnerabilità di sicurezza tramite [GitHub Security Advisories](https://github.com/THU-MAIC/OpenMAIC/security/advisories/new).
**Non** aprire issue pubbliche per vulnerabilità di sicurezza.

## Licenza

Contribuendo a OpenMAIC, accetti che i tuoi contributi siano distribuiti con la
[licenza MIT](LICENSE).
