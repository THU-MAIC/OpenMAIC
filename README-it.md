<!-- <p align="center">
  <img src="assets/logo-horizontal.png" alt="OpenMAIC" width="420"/>
</p> -->

<p align="center">
  <a href="https://open.maic.chat/tagi?ref=github"><img src="assets/tagi-season-banner.png" alt="TAGI Learning Season: Towards Artificial General Intelligence, corso aperto del prof. Zhiyuan Liu, 1-31 dicembre" width="680"/></a>
</p>

<p align="center">
  Crea e gestisci aule interattive multi-agente a partire da qualsiasi argomento o materiale didattico
</p>

<p align="center">
  <a href="https://open.maic.chat/tagi?ref=github"><img src="https://img.shields.io/badge/%F0%9F%8E%93%20TAGI%20Learning%20Season-Dec%201%E2%80%9331-1a4ce0?style=for-the-badge&labelColor=0b1a4a" alt="TAGI Learning Season"/></a>
  <br/>
  <sub><i>Towards Artificial General Intelligence</i>: 12 lezioni gratuite del prof. Zhiyuan Liu, dell'Università Tsinghua, nelle aule di OpenMAIC. <a href="https://open.maic.chat/tagi?ref=github">Segui il corso →</a></sub>
</p>

<p align="center">
  <a href="https://lcn6dqn3m0yr.feishu.cn/wiki/CkQSwHFdzibQFvkGzwPcmUOfnXg"><img src="https://img.shields.io/badge/%F0%9F%93%98%20User%20Guide-v1.0.0%20%C2%B7%20English-4F8EF7?style=for-the-badge" alt="Guida utente v1.0.0 (inglese)"/></a>
  &nbsp;&nbsp;
  <a href="https://my.feishu.cn/wiki/UIfKw9Knti0LcKkTxDNcqlUrnzh"><img src="https://img.shields.io/badge/%F0%9F%93%99%20%E4%BD%93%E9%AA%8C%E6%8C%87%E5%8D%97-v1.0.0%20%C2%B7%20%E4%B8%AD%E6%96%87-FF6B35?style=for-the-badge" alt="Guida utente v1.0.0 (cinese)"/></a>
</p>

<p align="center">
  <a href="https://jcst.ict.ac.cn/en/article/doi/10.1007/s11390-025-6000-0"><img src="https://img.shields.io/badge/Paper-JCST'26-blue?style=flat-square" alt="Articolo scientifico"/></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-green.svg?style=flat-square" alt="Licenza: MIT"/></a>
  <a href="https://open.maic.chat/"><img src="https://img.shields.io/badge/Demo-Live-brightgreen?style=flat-square" alt="Demo online"/></a>
  <a href="#-agent-workbench-integration"><img src="https://img.shields.io/badge/OpenClaw-Integration-F4511E?style=flat-square" alt="OpenClaw Integration"/></a>
  <a href="#lemonade-local-ai"><img src="https://img.shields.io/badge/Lemonade-Local_AI-FFD43B?style=flat-square" alt="Lemonade Local AI"/></a>
  <a href="https://github.com/THU-MAIC/OpenMAIC/stargazers"><img src="https://img.shields.io/github/stars/THU-MAIC/OpenMAIC?style=flat-square" alt="Stelle"/></a>
  <br/>
  <a href="https://discord.gg/p8Pf2r3SaG"><img src="https://img.shields.io/badge/Discord-Join_Community-5865F2?style=for-the-badge&logo=discord&logoColor=white" alt="Discord"/></a>
  &nbsp;
  <a href="community/feishu.md"><img src="https://img.shields.io/badge/Feishu-Community-00D6B9?style=for-the-badge&logo=bytedance&logoColor=white" alt="Comunità Feishu"/></a>
  <br/>
  <img src="https://img.shields.io/badge/Next.js-16-black?style=flat-square&logo=next.js" alt="Next.js"/>
  <img src="https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=white" alt="React"/>
  <img src="https://img.shields.io/badge/TypeScript-5-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript"/>
  <img src="https://img.shields.io/badge/Tailwind_CSS-4-06B6D4?style=flat-square&logo=tailwindcss&logoColor=white" alt="Tailwind CSS"/>
</p>

<p align="center">
  <a href="./README.md">English</a> | <a href="./README-zh.md">简体中文</a> | <a href="./README-it.md">Italiano</a>
  <br/>
  <a href="https://open.maic.chat/">Demo online</a> · <a href="#-quick-start">Avvio rapido</a> · <a href="#lemonade-local-ai">Lemonade</a> · <a href="#funasr-local-asr">FunASR</a> · <a href="#-features">Funzionalità</a> · <a href="#-use-cases">Casi d'uso</a> · <a href="#-agent-workbench-integration">OpenClaw</a>
</p>

<a id="-news"></a>

## 🗞️ Novità

- **2027-01-01** — [v1.8.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.8.1): **Creazione diretta delle pagine predefinita e Impostazioni in 3 schede** — creazione diretta attiva per impostazione predefinita, Impostazioni semplificate in tre schede e miglioramenti ad aule, sottotitoli ed esportazione.
- **2026-12-30** — [v1.8.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.8.0): **Runtime autonomo, CLI `openmaic` e PostgreSQL integrato** — Runtime dedicato `/api/v1`, nuova CLI, PostgreSQL 16 senza configurazione, importazione PowerPoint e immagini Docker con Node 24.
- **2026-12-22** — [v1.7.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.7.1): **Correzione di sicurezza per il trasporto dei provider** — impone limiti alle dimensioni delle risposte decompresse in tutte le chiamate ai provider; consigliata per tutte le installazioni.
- **2026-12-18** — [v1.7.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.7.0): **PBL in quattro fasi e generazione di progetti di programmazione** — aula PBL riprogettata in quattro fasi con tre collaboratori IA, progetti verificati in sandbox ed estrazione PPTX locale.

<details>
<summary>Versioni precedenti</summary>

- **2026-12-04** — [v1.6.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.6.1): barra degli allegati nell'area di lavoro, recupero in caso di superamento del limite di contesto, convalida video per modello e correzioni di stabilità del Runtime.
- **2026-12-02** — [v1.6.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.6.0): **tutor PBL**, coda persistente per l'esportazione video in PostgreSQL, dettatura vocale e rendering delle slide basato esclusivamente sui pacchetti.
- **2026-11-24** — [v1.5.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.5.0): **pagina iniziale dell'area di lavoro riprogettata** — corso accanto alla chat, aula unificata a schermo intero e supporto mobile (attivazione facoltativa; aggiornamento irreversibile).

- **2026-11-09** — [v1.4.2](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.4.2): **annullamento a livello di corso** per modifiche manuali ed esecuzioni degli agenti; sandbox accessibili a tutti i proprietari autorizzati.
- **2026-11-05** — [v1.4.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.4.1): modifiche e progressi preservati durante le sincronizzazioni in background; caricamento più rapido con connessioni lente.
- **2026-11-04** — [v1.4.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.4.0): **PBL v3** — realizza un progetto funzionante con un tutor IA, tappa dopo tappa. Aggiornamento irreversibile.
- **2026-11-02** — [v1.3.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.3.1): DeepSeek Token Plan (una sola chiave per chat, ricerca e recupero di pagine web) e correzioni di affidabilità.
- **2026-10-29** — [v1.3.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.3.0): **base di conoscenza** — materiali caricati conservati, organizzabili in cartelle e richiamabili con `@`; aggiornamento irreversibile.
- **2026-10-18** — [v1.2.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.2.1): ricerca web — ricerca con Kimi, DeepSeek e Firecrawl e lettore ospitato `webFetch`.
- **2026-10-16** — [v1.2.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.2.0): **architettura server-first stabile** — generazione anche a scheda chiusa, modelli in `openmaic.yml`, esportazione delle aule in PPTX e HTML.
- **2026-10-05** — [v1.1.3](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.1.3): sicurezza — i documenti dei corsi forniti da `/api/persistence` contengono solo HTML delle slide sanitizzato ([GHSA-6c52-8h4v-5xvg](https://github.com/THU-MAIC/OpenMAIC/security/advisories/GHSA-6c52-8h4v-5xvg)).
- **2026-09-28** — [v1.1.2](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.1.2): sicurezza — le richieste ai provider si collegano solo a indirizzi convalidati e rifiutano i reindirizzamenti ([GHSA-g87c-cm4q-cw5x](https://github.com/THU-MAIC/OpenMAIC/security/advisories/GHSA-g87c-cm4q-cw5x)).
- **2026-09-27** — [v1.1.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.1.1): sicurezza — protezione rafforzata dell'analisi dei documenti MinerU Cloud ([GHSA-cpjc-vgjh-c5jp](https://github.com/THU-MAIC/OpenMAIC/security/advisories/GHSA-cpjc-vgjh-c5jp)).
- **2026-09-24** — [v1.1.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.1.0): chat con agenti nelle aule (domande su elementi delle slide, scene interattive o disegni della lavagna); impostazioni riprogettate intorno al flusso di lavoro dei corsi; connessione ai Token Plan.
- **2026-09-15** — [v1.0.3](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.0.3): sicurezza — scadenza dei token del codice di accesso, criteri di rete del servizio di rendering, connessioni audio vincolate all'indirizzo convalidato, correzione RCE di Next.js.
- **2026-09-14** — [v1.0.2](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.0.2): sicurezza — correzioni SSRF e DNS rebinding, correzione della sovrascrittura delle aule.
- **2026-09-06** — [v1.0.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.0.1): sicurezza e stabilità; due impostazioni predefinite rese più restrittive.
- **2026-08-27** — [v1.0.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.0.0): area di lavoro degli agenti, sessioni persistenti, skill riutilizzabili, materiali delle sessioni e funzionalità indipendenti dai provider.
- **2026-08-14** — [v0.3.2](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v0.3.2): protezione rafforzata dell'esportazione video, persistenza lato server e registro delle risorse, `@openmaic/generation`, quattro nuove impostazioni locali, FunASR.
- **2026-07-21** — [v0.3.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v0.3.1): esportazione MP4 con un clic, modifica diretta delle slide, funzione «Modifica con IA» migliorata ed estensione dell'analisi dei documenti.
- **2026-06-28** — [v0.3.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v0.3.0): PBL v2, agente di modifica «Modifica con IA», SDK `@openmaic/*` su npm, passaggio alla licenza MIT.
- **2026-06-02** — [v0.2.2](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v0.2.2): modalità Pro dell'editor MAIC, scalette modificabili, esportazione offline delle aule.
- **2026-04-26** — [v0.2.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v0.2.1): sintesi vocale VoxCPM2 con clonazione della voce, configurazione del ragionamento per modello, pagina di completamento del corso.
- **2026-04-20** — [v0.2.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v0.2.0): modalità interattiva avanzata — 3D, simulazioni, giochi, mappe mentali, programmazione online.
- **2026-04-14** — [v0.1.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v0.1.1): rilevamento della lingua, ACCESS_CODE, esportazione/importazione ZIP delle aule, Ollama.
- **2026-03-26** — [v0.1.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v0.1.0): sintesi vocale delle discussioni, modalità immersiva, scorciatoie da tastiera.

</details>

Cronologia completa nel [registro delle modifiche](CHANGELOG.md).

<a id="-overview"></a>

## 📖 Panoramica

**OpenMAIC** (Open Multi-Agent Interactive Classroom, aula interattiva multi-agente aperta) è una piattaforma open source per creare e svolgere corsi interattivi multi-agente da una richiesta o da materiali didattici caricati. Grazie a un Runtime autonomo, a un'area di lavoro conversazionale degli agenti (Agent Workbench) e a un motore estensibile per le aule multi-agente, OpenMAIC produce presentazioni con narrazione, quiz con valutazione, simulazioni HTML interattive e spazi di apprendimento basato su progetti (PBL) in quattro fasi, con insegnanti e compagni IA in diretta, spiegazioni su lavagna condivisa e domande e risposte testuali o vocali in tempo reale. Tramite la CLI `openmaic` inclusa e la skill standard OpenMAIC (`skills/openmaic/`), puoi anche automatizzare la creazione dei corsi da terminali, IDE (come Codex, DeepSeek o WorkBuddy) o assistenti di chat come [OpenClaw](https://github.com/openclaw/openclaw).

https://github.com/user-attachments/assets/8f3f1e5f-1468-4e93-8054-afeeea683a61

### Caratteristiche principali

- **Runtime autonomo e avvio locale senza configurazione** — un processo Runtime dedicato serve `/api/v1` con specifica OpenAPI generata, SDK TypeScript, CLI `openmaic` e PostgreSQL 16 integrato su macOS, Linux (glibc) e Windows (x64)
- **Area di lavoro conversazionale degli agenti** — pianifica percorsi didattici, crea e modifica slide in modo incrementale, individua problemi dei corsi con **Correggi con l'IA**, importa presentazioni `.pptx` e verifica progetti di programmazione eseguibili in una sandbox offline
- **Aule interattive multi-agente** — insegnanti e compagni IA spiegano con sintesi vocale (TTS), evidenziazioni e puntatore laser, disegni su lavagna condivisa e discussioni in diretta
- **Quattro tipi di scene didattiche** — slide narrate, quiz valutati dall'IA, simulazioni HTML interattive e adattabili allo schermo, spazi PBL in quattro fasi (programmazione, progetti guidati e giochi di ruolo)
- **[Esportazioni flessibili](packages/docs/content/docs/getting-started.it.mdx#export-a-classroom)** — esporta presentazioni `.pptx` modificabili, aule offline in un unico file `.html`, testi e sottotitoli delle lezioni, video MP4 persistenti o pacchetti portatili `.maic.zip`
- **[Integrazione della skill con aree di lavoro degli agenti](#-agent-workbench-integration)** — carica `skills/openmaic/` in OpenClaw, Codex, DeepSeek o WorkBuddy per generare e gestire aule dalle app di messaggistica o dall'IDE

<a id="-quick-start"></a>

## 🚀 Avvio rapido

### Prerequisiti

- **Node.js** >= 24
- **pnpm** >= 10

Non è necessario configurare un database esterno per le copie locali del repository su macOS, Linux (glibc) o Windows (x64): `pnpm install` predispone automaticamente un binario PostgreSQL 16 integrato. Su Alpine Linux o Windows ARM, collega [una tua istanza PostgreSQL 16](#your-data) o esegui lo [stack Docker](#docker-deployment).

### 1. Clonazione e installazione

```bash
git clone https://github.com/THU-MAIC/OpenMAIC.git
cd OpenMAIC
pnpm install
```

### 2. Configurazione

```bash
cp .env.example .env.local            # API keys, secrets, and runtime options
cp openmaic.example.yml openmaic.yml  # Server-side provider and slot routing
```

L'esempio copiato richiede soltanto `OPENAI_API_KEY` in `.env.local` (in alternativa cambia provider scegliendone uno per cui hai una chiave); tutto il resto è commentato finché non decidi di utilizzarlo. `openmaic.yml` dichiara i **provider** (account che il server può utilizzare) e assegna a ogni **slot** (un impiego dell'IA: scaletta, contenuto delle slide, sintesi vocale, ricerca web, …) un modello. Le chiavi rimangono in `.env.local` e sono richiamate mediante `${VAR}`:

```yaml
providers:
  openai:
    preset: openai
    apiKey: ${OPENAI_API_KEY}      # OPENAI_API_KEY=sk-... in .env.local
  anthropic:
    preset: anthropic
    apiKey: ${ANTHROPIC_API_KEY}

slots:
  llm: openai:gpt-5.5              # the default chat model
  course.outline: anthropic:claude-sonnet-4-6
  video: null                      # turn a capability off
```

Gli slot che definisci sono i valori predefiniti del server; gli utenti possono modificarli o collegare propri servizi nelle impostazioni dei modelli dell'app, a meno che tu non li blocchi con `lock` o imposti `allowUserKeys: false`. All'avvio il server convalida il file e indica ogni errore tramite il relativo campo (o la riga, se lo YAML non è valido).

| Per approfondire | Consulta |
| --- | --- |
| Slot, preset, fallback, `lock`, `allowUserKeys`, `OPENMAIC_SECRET_KEY` | [Configurazione](packages/docs/content/docs/configuration.it.mdx) |
| Tutti i preset dei provider e gli ID dei modelli | [Modelli supportati](packages/docs/content/docs/supported-models.it.mdx) |
| Aggiornamento: migrare le variabili dei provider, `server-providers.yml`, `DEFAULT_MODEL`, `MODEL_FALLBACK` e `MODEL_ROUTES` verso `openmaic.yml` o le impostazioni dei modelli | [Migrazione dalla configurazione precedente](packages/docs/content/docs/configuration.it.mdx#migrating-from-the-legacy-configuration) |
| Quali modelli possono scegliere gli utenti: un provider la cui chiave è detenuta dal server e che seleziona un modello a monte offre solo i modelli nell'elenco `models`, oltre a quelli dello slot, predefiniti e di fallback | [Autorizzazione dei modelli](packages/docs/content/docs/configuration.it.mdx#model-authorization-for-server-managed-providers) |

**Provider e Token Plan:** OpenAI, Azure OpenAI, Anthropic, Amazon Bedrock, Google Gemini, DeepSeek, Qwen, Kimi, MiniMax, Grok (xAI), OpenRouter, TokenDance, Doubao / Volcengine Ark, Tencent Hunyuan / TokenHub, Xiaomi MiMo, GLM (Zhipu), Jina AI (ricerca e recupero di pagine web), Ollama, [Lemonade](#lemonade-local-ai) e [FunASR](#funasr-local-asr) (locali), e qualsiasi API di chat o immagini compatibile con OpenAI. In **Impostazioni → Servizi di modelli**, puoi configurare singoli provider con le tue chiavi API (BYOK) o collegare Token Plan con chiave unica (MiniMax, Kimi, Xiaomi MiMo, DeepSeek, TokenDance, Volcengine Ark Agent Plan). È disponibile anche **Olive**, servizio ospitato esterno facoltativo e indipendente da THU-MAIC, tramite accesso con account (senza chiave API); le installazioni self-hosted possono nascondere i piani integrati basati su account con `allowAccountPlans: false` in `openmaic.yml`.

> [!TIP]
> **Configurazione consigliata:** OpenMAIC offre il meglio con tutte le modalità attive: illustrazioni generate, narrazione, video, ricerca e recupero di pagine web. Configura le tue chiavi API in **Impostazioni → Servizi di modelli** o collega un Token Plan con chiave unica (come MiniMax, Kimi, Xiaomi MiMo o DeepSeek; vedi gli esempi sotto) con un modello predefinito veloce e a contesto lungo. In alternativa puoi accedere a **Olive** (servizio ospitato esterno facoltativo, indipendente da THU-MAIC).

<details>
<summary><b>Altri esempi</b>: Token Plan, Xiaomi MiMo e GLM, Amazon Bedrock</summary>

Esempio rapido del Token Plan MiniMax (una sola chiave per chat, immagini, video, sintesi vocale e ricerca web; `tokendance` funziona allo stesso modo):

```yaml
providers:
  minimax:
    preset: minimax
    apiKey: ${MINIMAX_API_KEY}

slots:
  llm: minimax:MiniMax-M3
  image: minimax                   # a provider id alone: the plan's default model
  video: minimax
  tts: minimax
  webSearch: minimax
```

Esempio rapido TokenDance con un modello predefinito veloce e a contesto lungo:

```yaml
providers:
  tokendance:
    preset: tokendance
    apiKey: ${TOKENDANCE_API_KEY}

slots:
  llm: tokendance:deepseek-v4.1-flash
  image: tokendance
  video: tokendance
  tts: tokendance
  webSearch: tokendance
```

Esempio rapido di Xiaomi MiMo Token Plan e GLM (Zhipu):

```yaml
providers:
  mimo:
    preset: xiaomi
    apiKey: ${MIMO_API_KEY}
    baseUrl: https://token-plan-cn.xiaomimimo.com/v1
  glm:
    preset: glm
    apiKey: ${GLM_API_KEY}
    baseUrl: https://open.bigmodel.cn/api/paas/v4   # or https://api.z.ai/api/paas/v4

slots:
  llm: mimo:mimo-v2.5-pro
  course.content: glm:glm-5.1
```

Usa `https://token-plan-sgp.xiaomimimo.com/v1` o `https://token-plan-ams.xiaomimimo.com/v1` per i cluster del Token Plan di Singapore o Europa.

Esempio rapido Amazon Bedrock:

```yaml
providers:
  bedrock:
    preset: bedrock
    models: [us.anthropic.claude-sonnet-5, us.anthropic.claude-opus-4-8]

slots:
  llm: bedrock:us.anthropic.claude-sonnet-5
```

Bedrock usa le credenziali AWS d'ambiente o la catena di provider delle credenziali dell'SDK AWS, con la regione indicata da `BEDROCK_REGION` (ad esempio `BEDROCK_REGION=us-east-1` in `.env.local`). Per credenziali temporanee, imposta `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` e `AWS_SESSION_TOKEN`, o usa un profilo o ruolo AWS disponibile al Runtime.

</details>

### 3. Avvio

```bash
pnpm dev
```

Visita **http://127.0.0.1:3000** (o l'indirizzo visualizzato nel terminale) per avviare OpenMAIC. Il launcher avvia sia il server web Next.js sia il processo Runtime autonomo, inizializzando al primo avvio un database PostgreSQL integrato, dedicato alla copia locale del repository, quando `DATABASE_URL` non è impostato.

<a id="your-data"></a>

#### I tuoi dati

A ogni avvio viene indicata la posizione del database, per esempio `~/.openmaic/local/<id>/instance`. È associato a questa copia del repository: mantieni quindi la copia nella stessa posizione.

- **Backup.** Arresta OpenMAIC con Ctrl-C, quindi copia il database e la cartella `data` della copia del repository:

  ```bash
  mkdir ~/openmaic-backup
  cp -Rp ~/.openmaic/local/<id> data ~/openmaic-backup/
  ```

- **Ripristino.** Arresta OpenMAIC e rimetti entrambe le cartelle al loro posto, sullo stesso computer.
- **Usare un database proprio.** Imposta `DATABASE_URL` in `.env.local` indicando un database PostgreSQL 16. OpenMAIC non toccherà quello integrato; rimuovi l'impostazione per tornare a utilizzarlo. I corsi non si spostano automaticamente: prima esporta ciascuno come ZIP dell'aula, poi importalo.

  ```env
  DATABASE_URL=postgres://user:password@127.0.0.1:5432/openmaic
  ```

`pnpm db:up` avvia un database di questo tipo in Docker per lo sviluppo, su `127.0.0.1:5432` (imposta `OPENMAIC_DB_PORT` per un'altra porta). Decommenta la riga locale `DATABASE_URL` in `.env.local` per usarlo. È un progetto Compose indipendente, `openmaic-dev-db`, condiviso da tutte le copie del repository sul computer, con un container e un volume propri: non tocca mai il database di uno stack avviato con `docker compose up`. `pnpm db:down` lo arresta e conserva i dati.

### 4. Compilazione per la produzione

```bash
pnpm build && pnpm start
```

Senza `DATABASE_URL`, viene utilizzato lo stesso database di `pnpm dev`, riservato a te su questo computer. Un server destinato ad altri utenti necessita di `DATABASE_URL`.

Vengono avviati due processi: il server web e il Runtime, che esegue i worker in background e serve l'API HTTP usata dalla stessa app web (vedi [`runtime/README.md`](runtime/README.md)). Si arrestano insieme, anche quando uno dei due non funziona. L'API è in ascolto su `127.0.0.1` e scrive l'indirizzo e un token locale in `data/runtime/connection.json`, o accanto al database integrato, leggibile solo dal proprietario.

Per avviare e riavviare i processi separatamente, imposta `DATABASE_URL`, inserisci quanto segue in `.env.local` e avvia `pnpm runtime` in un secondo terminale, dalla stessa cartella:

```bash
OPENMAIC_RUNTIME_PORT=4000
OPENMAIC_RUNTIME_URL=http://127.0.0.1:4000
OPENMAIC_RUNTIME_SERVICE_KEY=   # the output of: openssl rand -base64 48
```

Fornisci a entrambi i processi lo stesso database, la cartella persistente `data/`, il segreto dell'istanza, la configurazione dei modelli, le impostazioni di archiviazione e i flag delle funzionalità. Mantieni il Runtime in esecuzione: in sua assenza, la creazione e la fruizione dei corsi restituiscono 503 e tornano a funzionare quando il Runtime riparte. Rimuovi `OPENMAIC_RUNTIME_URL` per avviare di nuovo entrambi con un unico comando. Altri dettagli nella [guida alla distribuzione](packages/docs/content/docs/deployment.it.mdx#the-runtime).

Il comando `openmaic` usa la stessa API per creare corsi senza l'app web:

```bash
pnpm openmaic serve                                     # runs the runtime, unless one is running
pnpm openmaic generate "Teach photosynthesis" --follow  # in a second terminal
pnpm openmaic runs confirm <id>                         # confirms the outline
```

La generazione continua nel Runtime anche quando il comando viene chiuso; `pnpm openmaic runs follow <id>` la mostra di nuovo. La CLI comprende anche corsi, cartelle, materiali, sessioni dell'area di lavoro, studi di progetto, esportazioni, impostazioni dei modelli, skill e profili dei discenti. Vedi [`cli/README.md`](cli/README.md).

Usa un gestore dei processi o un container per mantenere il server in esecuzione, così la generazione può continuare anche quando il browser lascia la pagina. Consulta la [guida alla distribuzione](packages/docs/content/docs/deployment.it.mdx) per la configurazione richiesta e per aggiornare da 1.1.x.

### Windows

I passaggi precedenti funzionano anche su Windows (testati su Windows 11, x64), con le seguenti differenze. I comandi sono per PowerShell, compreso Windows PowerShell 5.1 fornito con Windows.

- **Copia degli esempi:** `cp` funziona in PowerShell. Nel Prompt dei comandi usa `copy`.
- **Database:** viene creato al primo avvio, che può richiedere uno o due minuti. I programmi del database non sono firmati. Se Windows li blocca, usa [un database proprio](#your-data).
- **Backup:** arresta OpenMAIC, quindi copia le stesse due cartelle:

  ```powershell
  mkdir ~\openmaic-backup
  cp -Recurse ~\.openmaic\local\<id>, data ~\openmaic-backup
  ```

  Conserva il backup nella tua cartella utente. Se OpenMAIC non si avvia dopo un ripristino perché altri account hanno accesso, esegui i due comandi `icacls` che vengono visualizzati.

- **Compilazione per la produzione:** esegui i due comandi uno dopo l'altro:

  ```powershell
  pnpm build
  pnpm start
  ```

- **Una chiave casuale,** quando un passaggio indica `openssl rand -base64 48`:

  ```powershell
  node -e "console.log(require('crypto').randomBytes(48).toString('base64'))"
  ```

- **Impossibile caricare `pnpm` perché l'esecuzione di script è disabilitata:** digita `pnpm.cmd` anziché `pnpm`.
- **Caratteri cinesi illeggibili quando salvi l'output di un comando o lo passi a un altro comando:** esegui prima `[Console]::OutputEncoding = [Text.Encoding]::UTF8` in quella finestra.

<a id="docker-deployment"></a>

### Distribuzione con Docker

```bash
cp .env.example .env.local
# Add your provider keys or Olive / Token Plan credentials to .env.local, then launch:
docker compose up --build
```

Apri **http://localhost:3000**. Lo stack Compose esegue due container: l'app OpenMAIC (Debian slim con Node.js 24, che supervisiona sia il web sia il Runtime) e PostgreSQL 16. Dati dei corsi, risorse e sessioni del Runtime persistono nei volumi denominati `openmaic-postgres` e `openmaic-data` anche dopo riavvii e ricompilazioni (`docker compose down -v` li elimina). Per fornire l'instradamento dei modelli lato server tramite `openmaic.yml`, copia `openmaic.example.yml` in `openmaic.yml` e decommenta il relativo montaggio del volume in `docker-compose.yml`; altrimenti configura i provider direttamente in **Impostazioni → Servizi di modelli** dopo l'avvio.

Il file Compose è destinato a un'**installazione personale**: funziona in [modalità utente singolo](#server-backed-persistence-postgresql) (ogni browser vede un'unica libreria condivisa) ed è in ascolto solo su `127.0.0.1:3000`. Per servire altri computer, proteggi prima l'installazione:

1. Imposta un `ACCESS_CODE` lungo e casuale in `.env.local` ([dettagli](#optional-access_code-shared-deployments)). Senza di esso, chiunque possa raggiungere la porta possiede, può modificare e può eliminare l'intera libreria.
2. Prima del primo avvio, imposta `PERSISTENCE_POSTGRES_PASSWORD` a un valore casuale composto da lettere e cifre.
3. Pubblica il servizio sull'indirizzo di rete:

   ```bash
   OPENMAIC_PUBLISH_ADDRESS=0.0.0.0 docker compose up -d --build
   ```

`OPENMAIC_PUBLISH_ADDRESS`, `OPENMAIC_PORT` e `PERSISTENCE_POSTGRES_PASSWORD` provengono dalla shell o da un file `.env` accanto a `docker-compose.yml`, non da `.env.local`. Se apri un'installazione personale per un solo utente senza `ACCESS_CODE` tramite un dominio personalizzato (diverso da `localhost`, indirizzi IP o nomi di rete locale come `.local`, `.localhost`, `.internal`, `.lan` e `.home.arpa`), imposta `OPENMAIC_APP_ORIGIN` in `.env.local` all'URL pubblico del tuo sito. La modifica dei valori predefiniti di Compose, la rotazione della password del database e le note complete di aggiornamento sono in [Hosting e identità](packages/docs/content/docs/hosting.it.mdx#docker-compose-as-a-personal-installation).

> [!IMPORTANT]
> **Stai aggiornando una distribuzione Compose?** Ora PostgreSQL si avvia sempre, l'app viene pubblicata solo su `127.0.0.1` e ogni visitatore corrisponde allo stesso singolo proprietario. Se `.env.local` imposta `PERSISTENCE_SHARED_OWNER_ID`, imposta anche `OWNER_SINGLE_USER=false`, altrimenti l'app non si avvia. Leggi prima [Aggiornare una distribuzione Compose](packages/docs/content/docs/hosting.it.mdx#upgrading-a-compose-deployment).

<details>
<summary><b>Accelerazione della compilazione con rete lenta o dalla Cina</b></summary>

Le compilazioni Docker supportano due argomenti facoltativi. Entrambi sono vuoti per impostazione predefinita, quindi il comando standard precedente continua a usare i registri Debian e npm originali.

- `DEBIAN_MIRROR` è il nome host di un mirror Debian senza `http://`.
- `NPM_REGISTRY` è l'URL completo di un registro npm.

Usa solo endpoint pubblici dei mirror. Non incorporare nomi utente, password o token di accesso negli argomenti di compilazione, perché Docker potrebbe registrarli nei metadati dell'immagine o nei dati di provenienza della compilazione.

Con Docker Compose:

```bash
DEBIAN_MIRROR=mirrors.tuna.tsinghua.edu.cn \
NPM_REGISTRY=https://registry.npmmirror.com \
docker compose up --build
```

Per una compilazione diretta dell'immagine:

```bash
docker build \
  --build-arg DEBIAN_MIRROR=mirrors.tuna.tsinghua.edu.cn \
  --build-arg NPM_REGISTRY=https://registry.npmmirror.com \
  -t openmaic:local .
```

Questi argomenti non accelerano i download da Docker Hub, compresi il frontend del Dockerfile e l'immagine di base `node:24-trixie-slim`. Configura separatamente un mirror del registro nel daemon Docker se questi download sono lenti. La cache dello store pnpm viene riutilizzata dallo stesso builder BuildKit fra le compilazioni, secondo la normale eliminazione degli elementi non più utilizzati; la cache migliora soltanto le prestazioni e non è necessaria alla correttezza della compilazione.

</details>

### Distribuzione su Vercel (fino alla versione 1.1.x)

La distribuzione serverless è supportata fino a OpenMAIC 1.1.x. A partire dalla 1.2.0, la generazione dei corsi avviene sul server in un processo che continua a esistere dopo le richieste, quindi OpenMAIC necessita di un processo Node.js persistente con PostgreSQL (la [distribuzione Docker](#docker-deployment) o `pnpm start`); Vercel e altri hosting serverless non sono supportati, e il repository non include più `vercel.json`. Per distribuire la versione 1.1.x su Vercel:

1. Crea un fork di questo repository su GitHub, deselezionando **Copy the `main` branch only**.
2. Nel fork, imposta il ramo predefinito a `release/1.1.x` (**Settings → General → Default branch**).
3. In Vercel, seleziona **Add New → Project** e importa il fork. Vercel compila il ramo predefinito; configura almeno una chiave per un provider LLM come descritto nel file [`.env.example`](https://github.com/THU-MAIC/OpenMAIC/blob/release/1.1.x/.env.example) di quel ramo.

Un'installazione di questo tipo può essere trasferita in seguito a un host con processo persistente senza perdere i dati: punta il `DATABASE_URL` del nuovo host al database utilizzato in precedenza, se presente, e rendilo disponibile allo stesso indirizzo, dato che i browser conservano i dati per sito; i corsi conservati dai visitatori nei browser vengono importati la prima volta che ciascun browser apre l'app aggiornata. Consulta [Aggiornamento dalla versione 1.1.x](packages/docs/content/docs/deployment.it.mdx#upgrading-from-11x) per tutti i tipi di distribuzione.

<a id="server-backed-persistence-postgresql"></a>

### Persistenza lato server (PostgreSQL)

OpenMAIC conserva i corsi sul server. Documenti dei corsi, cartelle, cronologia delle chat, progressi dei discenti, quiz, profili dei discenti, sessioni del Runtime, materiali e contenuti multimediali generati risiedono in PostgreSQL (i contenuti multimediali facoltativamente in S3), accessibili tramite il Runtime (`/api/v1`) e gli endpoint di persistenza. Il browser conserva soltanto lo stato locale del dispositivo, come volume, disposizione dell'interfaccia e cache locali; **Impostazioni → Svuota cache locale** non interviene mai sul server.

- **`DATABASE_URL`** indica il database. Compose lo imposta per te. Senza di esso, `pnpm dev`, `pnpm start` e `openmaic serve` usano il [database integrato](#your-data); una distribuzione, come l'immagine Docker o un server con `ACCESS_CODE`, indica come correggere il problema e termina con codice `1`.
- **I corsi conservati nel browser da una versione precedente** vengono importati automaticamente una sola volta per browser, alla prima apertura dell'app aggiornata. La copia nel browser viene lasciata intatta.
- **Impostazioni non valide arrestano il server** all'avvio, con una motivazione di una riga `[boot]`, anziché lasciare un server che risponde `500` a ogni richiesta.

**Chi è proprietario di un corso.** Ogni richiesta viene associata a un proprietario e ciascun proprietario dispone della propria libreria. Scegli una modalità di identità:

| Modalità | Impostazione | Libreria |
| --- | --- | --- |
| Utente singolo (predefinita con Compose e database integrato) | `OWNER_SINGLE_USER=true` | Una libreria per chiunque possa raggiungere il server; proteggila con `ACCESS_CODE` o limita l'accesso al loopback |
| Team condiviso | `PERSISTENCE_SHARED_OWNER_ID=<id>` insieme a `ACCESS_CODE` | Una libreria per il team protetta dal codice di accesso |
| Anonima (predefinita con `DATABASE_URL` proprio) | nessuna | Una libreria per cookie del browser; un secondo browser ne vede una vuota |
| Account propri | metodi di autenticazione del proprietario registrati in `host/server.ts` (`registerHost`) | Una libreria per account autenticato |

Imposta la modalità prima del primo avvio della 1.2.0: le aule che la 1.1.x salvava come file vengono importate per il proprietario configurato in quel momento. Consulta [Aggiornamento dalla versione 1.1.x](packages/docs/content/docs/deployment.it.mdx#upgrading-from-11x) per tutti i tipi di distribuzione.

Stai gestendo OpenMAIC per altre persone o integrandolo nel tuo prodotto? [Hosting e identità](packages/docs/content/docs/hosting.it.mdx) descrive:

- [la cartella `host/`](packages/docs/content/docs/hosting.it.mdx#the-host-directory), per mantenere hook di distribuzione, provider UI, regole proxy e configurazione Next.js fuori dai file principali;
- [chi può leggere e scrivere i dati archiviati](packages/docs/content/docs/hosting.it.mdx#who-can-read-and-write-stored-data);
- [raccolta delle risorse, quote e traffico in uscita S3](packages/docs/content/docs/hosting.it.mdx#asset-storage) (`ASSET_*`);
- [tutti i controlli all'avvio](packages/docs/content/docs/hosting.it.mdx#startup-checks);
- [identità del proprietario](packages/docs/content/docs/hosting.it.mdx#owner-identity): [modalità utente singolo](packages/docs/content/docs/hosting.it.mdx#single-user-mode), [registrazione dei metodi di autenticazione](packages/docs/content/docs/hosting.it.mdx#registering-owner-auth-methods), una [procedura di integrazione con gateway JWT firmato](packages/docs/content/docs/hosting.it.mdx#recipe-accounts-through-an-identity-gateway-signed-jwt) e [associazione del lavoro anonimo a un account](packages/docs/content/docs/hosting.it.mdx#claiming-anonymous-work);
- [hook di estensione dell'host](packages/docs/content/docs/hosting.it.mdx#host-extension-hooks) per accesso ai corsi, chiamate ai servizi, caricamenti, messaggi di errore e archivi dei dati binari delle risorse.

<a id="optional-access_code-shared-deployments"></a>

### Facoltativo: ACCESS_CODE (distribuzioni condivise)

Proteggi una distribuzione con una password a livello di sito in `.env.local`:

```env
ACCESS_CODE=your-secret-code
```

Usa un valore casuale lungo, di almeno 16 caratteri ottenuti da un generatore casuale: è l'unico segreto che protegge l'installazione. I visitatori vedranno una richiesta di password e anche ogni rotta API sarà protetta. Se non è impostato (valore predefinito in `.env.example`), `proxy.ts` non verifica alcuna credenziale e tutte le rotte, comprese le API, sono raggiungibili: un'installazione non configurata non è protetta e non esiste un secondo punto di controllo. Il codice viene memorizzato per 7 giorni in un cookie firmato e HTTP-only; i tentativi sono soggetti a limiti di frequenza solo dietro un proxy fidato con `TRUST_PROXY_HEADERS=true`. Vedi [Configurazione → ACCESS_CODE](packages/docs/content/docs/configuration.it.mdx#access_code--site-wide-password).

### Facoltativo: area di lavoro degli agenti e Runtime

L'area di lavoro, un'interfaccia per creare corsi accessibile dalla pagina iniziale, è disattivata per impostazione predefinita. Attiva il relativo punto di accesso in fase di compilazione e il Runtime del server; usa lo stesso PostgreSQL del resto dell'app:

```env
NEXT_PUBLIC_WORKBENCH_ENABLED=true
OPENMAIC_AGENT_RUNTIME_ENABLED=true
```

L'agente viene eseguito nello slot `agent`, che segue il modello di chat predefinito se non ne viene assegnato uno e richiede un modello in grado di chiamare strumenti:

```yaml
slots:
  llm: openai:gpt-5.5
  agent:
    model: openai:gpt-5.5
    api: openai-completions        # or openai-responses
```

Nello slot `agent` non va impostato `thinking.effort`. Le relative rotte e le impostazioni del runner sono descritte in [Hosting e identità](packages/docs/content/docs/hosting.it.mdx#agent-workbench-and-runtime).

<a id="lemonade-local-ai"></a>

### Facoltativo: Lemonade (provider IA locale)

OpenMAIC supporta Lemonade come provider locale compatibile con OpenAI per LLM, generazione di immagini, sintesi vocale (TTS) e riconoscimento vocale (ASR). Non è richiesta una chiave API.

Esegui Lemonade in locale, quindi configura OpenMAIC per collegarsi al servizio:

```yaml
providers:
  lemonade:
    preset: lemonade
    baseUrl: http://localhost:13305/v1
  lemonade-tts:
    preset: lemonade-tts
    baseUrl: http://localhost:13305/v1
  lemonade-asr:
    preset: lemonade-asr
    baseUrl: http://localhost:13305/v1
  lemonade-image:
    preset: lemonade-image
    baseUrl: http://localhost:13305/v1

slots:
  llm: lemonade:Gemma-4-26B-A4B-it-GGUF
  tts: lemonade-tts
  asr: lemonade-asr
  image: lemonade-image
```

<a id="funasr-local-asr"></a>

### Facoltativo: FunASR (riconoscimento vocale locale)

OpenMAIC può trascrivere in locale tramite il server FunASR compatibile con OpenAI. Il provider integrato supporta SenseVoiceSmall, Paraformer e Fun-ASR-Nano e non richiede una chiave API.

```bash
python -m pip install torch torchaudio
python -m pip install "funasr==1.4.0" fastapi uvicorn python-multipart
# Add vLLM for Fun-ASR-Nano on NVIDIA GPUs
python -m pip install vllm
funasr-server --device cuda --model fun-asr-nano
```

Configura OpenMAIC per collegarsi al server:

```yaml
providers:
  funasr:
    preset: funasr-asr
    baseUrl: http://localhost:8000/v1

slots:
  asr: funasr
```

Usa `funasr-server --device cpu --model sensevoice` per una configurazione solo CPU. Consulta la [guida alla distribuzione di FunASR](https://github.com/modelscope/FunASR#deploy) per le opzioni di produzione.

### Facoltativo: estrazione locale di audio e video

OpenMAIC può estrarre localmente trascrizioni con marcatori temporali e fotogrammi chiave video predisposti. Installa il pacchetto di sistema `ffmpeg` affinché entrambi gli eseguibili `ffmpeg` e `ffprobe` siano disponibili in `PATH`, quindi assegna lo slot `asr` (ad esempio FunASR, Lemonade o OpenAI) come sopra. L'applicazione individua gli eseguibili al momento dell'estrazione; ffmpeg non è una dipendenza npm e non è necessario per avviare o usare OpenMAIC.

Se gli eseguibili non sono disponibili, l'estrattore locale viene ignorato. Un provider AliDocMind configurato rimane disponibile come percorso di estrazione cloud. Se non sono disponibili né l'estrazione ffmpeg locale né AliDocMind, i materiali audio/video vengono contrassegnati come non elaborati, con messaggio che indica come configurare il servizio, anziché rimanere bloccati o terminare con una trascrizione vuota.

### Facoltativo: esportazione video MP4 (servizio di rendering)

Per esportare un'aula in MP4 o come progetto [Hyperframes](https://www.npmjs.com/package/@hyperframes/producer) da renderizzare autonomamente servono Chromium e FFmpeg su Node 24, pertanto l'operazione avviene in un container isolato `render-service` anziché nell'app.

L'attivazione è facoltativa. Avvia il servizio con il profilo Compose `video-export`:

```bash
docker compose --profile video-export up --build
```

L'app rileva automaticamente il servizio tramite `RENDER_SERVICE_URL` (preimpostato in `docker-compose.yml`) e offre entrambe le opzioni nel menu di esportazione. Senza il servizio il menu offre solo i sottotitoli. Vedi [`render-service/README.md`](render-service/README.md) per configurazione autonoma e regolazione dei parametri (`RENDER_MAX_CONCURRENCY`, ecc.). Durante un aggiornamento, aggiorna il servizio di rendering insieme all'app o prima di essa: i processi di rendering sono vincolati al loro proprietario e il menu non offre video finché il servizio è meno recente dell'app.

### Facoltativo: MinerU (analisi avanzata dei documenti)

[MinerU](https://github.com/opendatalab/MinerU) offre un'analisi più avanzata di tabelle complesse, formule e OCR. Puoi utilizzare l'[API ufficiale di MinerU](https://mineru.net/) o [ospitare una tua istanza](https://opendatalab.github.io/MinerU/quick_start/docker_deployment/).

Dichiaralo in `openmaic.yml` e assegna ad esso lo slot `document`: `mineru-cloud` per l'API ufficiale o `mineru` con il `baseUrl` della tua istanza.

```yaml
providers:
  mineru:
    preset: mineru-cloud
    apiKey: ${PDF_MINERU_CLOUD_API_KEY}

slots:
  document: mineru
```

### Facoltativo: MiniCPM-OCR (analisi dei documenti)

[MiniCPM-OCR](https://github.com/OpenBMB/MiniCPM-OCR) è un modello OCR open source compatto di OpenBMB per testo, tabelle, formule e impaginazione. Usa l'API ospitata con una chiave API oppure imposta `baseUrl` alla demo web MiniCPM-OCR dell'SDK ufficiale (le relative rotte si trovano sotto `/api`).

```yaml
providers:
  minicpm-ocr:
    preset: minicpm-ocr
    apiKey: ${PDF_MINICPM_OCR_API_KEY}

slots:
  document: minicpm-ocr
```

### Facoltativo: VoxCPM2 (sintesi vocale self-hosted con clonazione della voce)

[VoxCPM2](https://github.com/OpenBMB/VoxCPM) è un modello di sintesi vocale open source di OpenBMB con clonazione della voce. OpenMAIC include un adattatore: esegui VoxCPM sul tuo hardware e OpenMAIC comunicherà con esso.

**1. Avvia un backend VoxCPM.** Tre modalità di distribuzione, tutte tramite lo stesso adattatore OpenMAIC. Scegli quale usare con `options.backend` in `openmaic.yml` (passaggio 2).

| Backend | Endpoint | Quando usarlo |
| --- | --- | --- |
| **vLLM-Omni** | `/v1/audio/speech` | Endpoint di sintesi vocale compatibile con OpenAI, ideale per server GPU |
| **Python API** | `/tts/upload` | Runtime VoxCPM Python ufficiale tramite FastAPI |
| **Nano-vLLM** | `/generate` | Distribuzione FastAPI leggera di Nano-vLLM |

Vedi il [repository VoxCPM](https://github.com/OpenBMB/VoxCPM) per la configurazione del backend.

**2. Collega OpenMAIC al backend.** VoxCPM2 viene eseguito sulla tua rete, quindi la distribuzione lo configura in `openmaic.yml` (non occorre una chiave API); le aree di lavoro non possono aggiungerlo in **Impostazioni → Servizi di modelli**:

```yaml
providers:
  voxcpm:
    preset: voxcpm-tts
    baseUrl: http://localhost:8000/v1
    options:
      backend: vllm-omni          # vllm-omni (default) | python-api | nano-vllm

slots:
  tts: voxcpm
```

La registrazione delle voci funziona solo con il backend `vllm-omni`; `python-api` e `nano-vllm` inviano la descrizione della voce a ogni richiesta.

**3. Gestisci le voci.** Con VoxCPM2 assegnato allo slot `tts`, apri **Impostazioni → Servizi di modelli → Sintesi vocale → VoxCPM2** (il gestore delle voci compare solo quando `tts` è associato a un provider `voxcpm-tts`). Tre modalità vocali:

<img src="assets/voxcpm/voxcpm-voice-manager.png" width="85%" alt="Sezione voci VoxCPM2 con modalità automatica, da descrizione e clonazione" />

- **Voce automatica** (predefinita): OpenMAIC genera una descrizione vocale a partire dalla personalità di ciascun agente in fase di sintesi. Non richiede configurazione.
- **Voce da descrizione**: descrivi la voce in linguaggio naturale, ad esempio *«voce femminile da insegnante, calda, calma e incoraggiante, di tonalità media»*.
- **Clonazione della voce**: carica una breve registrazione audio di riferimento o registrala nel browser. La registrazione è conservata nel browser (IndexedDB) e inviata al tuo backend VoxCPM a ogni sintesi.

---

<a id="-features"></a>

## ✨ Funzionalità

### Area di lavoro degli agenti (Agent Workbench)

L'area di lavoro aggiunge a OpenMAIC un agente conversazionale per la creazione dei corsi. Le sue sessioni persistenti vengono eseguite nel Runtime, sopravvivono ai riavvii dei worker, accettano ulteriori istruzioni durante l'esecuzione e trasmettono in streaming alla chat una cronologia degli eventi riproducibile.

Quando è attiva, l'area di lavoro è la pagina iniziale (`/`, anche in `/workspace`). La barra laterale contiene ricerca, I miei corsi, base di conoscenza, elenchi delle conversazioni e dei corsi e un menu account per lingua, tema, impostazioni dei modelli e link al progetto; accanto si trovano un pannello chat e un pannello aula, con i corsi aperti in schede (sui telefoni le schede inferiori **Home** e **I miei contenuti** mantengono accessibile la navigazione). Un'aula si apre a schermo intero con Impara | Modifica, un elenco dei problemi nell'intestazione dell'editor con **Correggi con l'IA** a livello di corso e salvataggio incrementale del corso che preserva le modifiche simultanee. Ogni punto di accesso rimane subordinato al flag pubblico del Workbench e al Runtime server configurato; se la funzione è disattivata, la pagina iniziale classica resta invariata.

L'agente utilizza strumenti espliciti e convalidati anziché modificare blocchi di dati opachi:

| Ambito | Funzionalità |
| --- | --- |
| **Pianificazione e organizzazione** | Pianifica percorsi con più lezioni; crea corsi e cartelle; rinomina e sposta i corsi |
| **Creazione e modifica** | Legge e cerca nel DSL delle scene didattiche; modifica le scene con operazioni atomiche; genera, duplica, inserisce, elimina e riordina pagine; modifica la narrazione; individua e corregge problemi dei corsi |
| **Realizzazione di progetti** | Crea progetti di programmazione eseguibili in Python/Java, li verifica in una sandbox offline e pubblica nell'aula PBL in quattro fasi le versioni che superano le verifiche |
| **Uso dei materiali** | Carica file; estrae documenti, audio e video; cerca nel testo estratto; legge immagini per ID (modelli visivi); recupera URL web; riutilizza i contenuti multimediali dei materiali |
| **Creazione di contenuti multimediali** | Genera immagini e video tramite i provider configurati sul server; genera l'audio della narrazione |
| **Importazione e verifica** | Importa slide `.pptx` conservandone l'impaginazione; genera anteprime delle scene per la verifica visiva quando disponibili |
| **Configurazione dell'aula** | Elenca le voci disponibili, definisce il gruppo di agenti e clona/registra le voci se supportato dal provider vocale |

Le skill integrate (vedi [skills/README.md](skills/README.md)) comprendono la pianificazione dei percorsi didattici, la ricerca approfondita, gli stili interattivo, lezione, laboratorio, Journal Style, Papercraft GenUI e altri stili didattici, la realizzazione di slide e scene, l'importazione PPTX, la modifica e il riutilizzo degli stili. Le skill create dagli utenti sono archiviate per proprietario e possono essere create, lette e modificate tramite il Runtime.

### Archiviazione modulare

OpenMAIC conserva sul server, in PostgreSQL, i documenti dei corsi, i dati di esecuzione dei discenti, i progressi, i quiz, i materiali, le skill e le risorse. Il pacchetto `@openmaic/storage` definisce archivi intercambiabili per questi elementi: documenti, esecuzione dei discenti, risorse, sessioni persistenti degli agenti, materiali delle sessioni e skill degli utenti basati su PostgreSQL, più implementazioni browser per chi integra OpenMAIC in altre applicazioni; il livello di gestione delle risorse lato server può conservare i dati binari in PostgreSQL o S3. Lo stato locale del dispositivo (volume, disposizione dell'interfaccia e cache locali) rimane nel browser.

### Modalità interattiva avanzata

Mentre la **modalità standard** genera rapidamente lezioni strutturate in slide, la **modalità interattiva avanzata** produce moduli didattici HTML interattivi in sandbox, nei quali i discenti possono modificare parametri, verificare ipotesi e osservare i riscontri in tempo reale direttamente nell'aula.

#### Cinque formati interattivi

<table>
<tr>
<td width="50%" valign="top">

**🌐 Visualizzazione 3D**

Modelli tridimensionali interattivi e scene spaziali che chiariscono strutture complesse e geometrie.

<img src="assets/interactive_mode/3D_interactive.gif" width="100%"/>

</td>
<td width="50%" valign="top">

**⚙️ Simulazione**

Ambienti con parametri configurabili e modelli di processi per esplorare in tempo reale le relazioni di causa ed effetto.

<img src="assets/interactive_mode/simulation_interactive.gif" width="100%"/>

</td>
</tr>
<tr>
<td width="50%" valign="top">

**🎮 Gioco**

Sfide mirate sui concetti e minigiochi progettati per consolidare la memorizzazione e la capacità di risolvere problemi.

<img src="assets/interactive_mode/game_interactive.gif" width="100%"/>

</td>
<td width="50%" valign="top">

**🧭 Mappa mentale**

Grafi concettuali esplorabili che organizzano le relazioni tra prerequisiti e le mappe generali degli argomenti.

<img src="assets/interactive_mode/mindmap_interactive.gif" width="100%"/>

</td>
</tr>
<tr>
<td width="50%" valign="top">

**💻 Programmazione online**

Esecuzione del codice nel browser e iterazione guidata per apprendere algoritmi e concetti di programmazione attraverso la pratica.

<img src="assets/interactive_mode/code_interactive.gif" width="100%"/>

</td>
<td width="50%" valign="top">

</td>
</tr>
</table>

#### Azioni guidate dall'insegnante

Durante la riproduzione, l'insegnante IA può controllare direttamente le scene interattive, evidenziando specifici controlli, regolando i parametri delle simulazioni e abbinando le azioni visive alle spiegazioni orali.

<img src="assets/interactive_mode/teacher_action_interative.gif" width="100%"/>

#### Adattamento ai diversi schermi

I moduli interattivi generati si adattano ai browser desktop, ai tablet e agli schermi dei dispositivi mobili.

<table>
<tr>
<td width="50%" align="center">

**Desktop**

<img src="assets/interactive_mode/desktop_interactive.png" width="90%"/>

</td>
<td width="50%" align="center" rowspan="2">

**Dispositivi mobili**

<img src="assets/interactive_mode/phone_interactive.png" width="45%"/>

</td>
</tr>
<tr>
<td width="50%" align="center">

**iPad**

<img src="assets/interactive_mode/ipad_interactive.png" width="90%"/>

</td>
</tr>
</table>

#### Cerchi un generatore dedicato di interfacce didattiche?
Per la creazione specializzata di interfacce didattiche, con modelli interattivi più numerosi e ottimizzazione dedicata, scopri [MAIC-UI](https://github.com/THU-MAIC/MAIC-UI).

### Generazione delle lezioni

Indica l'argomento con una richiesta o allega materiali di riferimento: PDF, Word, PowerPoint, fogli di calcolo, testo semplice, immagini, audio e video possono tutti entrare nel processo unificato di estrazione dei materiali. Il Runtime esegue in background il flusso di generazione in due fasi di OpenMAIC, così la generazione continua anche se chiudi la scheda:

| Fase | Cosa avviene |
|-------|-------------|
| **Scaletta** | Analizza la richiesta e i materiali estratti per proporre un piano della lezione modificabile |
| **Scene** | Trasforma ciascun elemento della scaletta in slide, quiz, simulazioni interattive o tappe PBL con contenuti multimediali e narrazione |

### Componenti dell'aula

<table>
<tr>
<td width="50%" valign="top">

**🎓 Slide**

Presentazioni con narrazione, sintesi vocale sincronizzata, evidenziazioni, azioni del puntatore laser, video incorporati e modifica diretta.

<img src="assets/slides.gif" width="100%"/>

</td>
<td width="50%" valign="top">

**🧪 Quiz**

Verifiche a scelta singola, multipla e a risposta breve supportate dal Runtime, con valutazione istantanea dell'IA e monitoraggio dei progressi tra dispositivi.

<img src="assets/quiz.gif" width="100%"/>

</td>
</tr>
<tr>
<td width="50%" valign="top">

**🔬 Simulazione interattiva**

Esperimenti HTML in sandbox, dai modelli fisici ai diagrammi interattivi, esplorabili in diretta o esportabili offline.

<img src="assets/interactive.gif" width="100%"/>

</td>
<td width="50%" valign="top">

**🏗️ Apprendimento basato su progetti (PBL)**

Spazi di lavoro per progetti in quattro fasi, al ritmo del discente (programmazione, progetti guidati e giochi di ruolo), con il supporto di tre compagni IA: mentore, pianificatore e programmatore.

<img src="assets/pbl.gif" width="100%"/>

</td>
</tr>
</table>

### Interazione multi-agente

<table>
<tr>
<td valign="top">

- **Discussione in aula** — dialogo multi-agente guidato dal ciclo di coordinamento lato server, che permette ai discenti di ascoltare, mettere in pausa o intervenire in qualsiasi momento
- **Dibattito a tavola rotonda** — agenti con personalità distinte esaminano i compromessi da più prospettive e illustrano i punti chiave sulla lavagna
- **Domande e risposte contestuali agli elementi** — fai riferimento a qualsiasi elemento di una slide, widget interattivo o elemento della lavagna per porre domande mirate in tempo reale
- **Lavagna condivisa** — gli agenti disegnano diagrammi, scrivono equazioni LaTeX, visualizzano blocchi di codice e salvano istantanee ripristinabili su una lavagna navigabile e ingrandibile

</td>
<td width="360" valign="top">

<img src="assets/discussion.gif" width="340"/>

</td>
</tr>
</table>

<a id="-agent-workbench-integration"></a>

### <img src="https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/png/openclaw.png" height="22" align="top"/> Integrazione con le aree di lavoro degli agenti

<table>
<tr>
<td valign="top">

OpenMAIC include un pacchetto di skill portatile (`skills/openmaic/`) nel formato standard `SKILL.md` per aree di lavoro di agenti esterne, tra cui [OpenClaw](https://github.com/openclaw/openclaw), **Codex**, **DeepSeek** e **WorkBuddy**. Guida gli assistenti passo dopo passo nell'uso del servizio ospitato, nell'installazione locale, nella generazione asincrona dei corsi e nella creazione di app personalizzate con i pacchetti `@openmaic/*`.

Con la connessione tramite [OpenClaw](https://github.com/openclaw/openclaw), puoi **richiedere, monitorare e aprire le aule OpenMAIC direttamente nelle app di messaggistica** (Feishu, Slack, Discord, Telegram, WhatsApp e altre), senza passare al terminale.

</td>
<td width="360" valign="top">

<img src="assets/openclaw-feishu-demo.gif" width="340"/>

</td>
</tr>
</table>

Descrivi ciò che vuoi insegnare o imparare e la skill coordina il flusso di lavoro, chiedendo conferma esplicita prima di ogni azione:

- **Modalità ospitata** — connettiti a [open.maic.chat](https://open.maic.chat/) con un codice di accesso e genera corsi senza infrastruttura locale
- **Modalità self-hosted** — segui i passaggi per ottenere una copia del repository, installare le dipendenze, configurare e avviare il server
- **Monitoraggio delle attività asincrone** — invia attività di generazione all'API del Runtime, monitora i progressi e ottieni l'URL dell'aula completata
- **Guide all'estensione tramite SDK** — consulta la documentazione integrata sull'integrazione di `@openmaic/dsl`, `@openmaic/renderer`, `@openmaic/editor`, `@openmaic/exporter` e `@openmaic/storage`

<table><tr><td>

**Installa da ClawHub** con un unico comando:

```bash
clawhub install openmaic
```

Oppure importa la cartella `skills/openmaic/` (o il relativo archivio) direttamente in Codex, DeepSeek, WorkBuddy o in qualsiasi altra area di lavoro compatibile con `SKILL.md`:

</td></tr></table>

<details>
<summary>Configurazione e dettagli</summary>

| Fase | Cosa gestisce la skill |
|------|-------------|
| **Copia locale** | Rileva un clone locale esistente oppure chiede conferma prima di clonare e installare le dipendenze |
| **Avvio** | Aiuta a scegliere fra `pnpm dev`, `pnpm build && pnpm start` o Docker Compose |
| **Configurazione** | Consiglia l'instradamento dei provider, lasciando la possibilità di modificare direttamente `.env.local` e `openmaic.yml` |
| **Generazione** | Invia un'attività asincrona per la creazione dell'aula e ne verifica periodicamente lo stato fino al completamento |

Configurazione facoltativa di OpenClaw in `~/.openclaw/openclaw.json`:

```jsonc
{
  "skills": {
    "entries": {
      "openmaic": {
        "config": {
          // Hosted mode: access code from open.maic.chat
          "accessCode": "sk-xxx",
          // Self-hosted mode: local checkout path and running URL
          "repoDir": "/path/to/OpenMAIC",
          "url": "http://localhost:3000"
        }
      }
    }
  }
}
```

</details>

### Esportazione

| Formato | Descrizione |
|--------|-------------|
| **PowerPoint (.pptx)** | Slide modificabili che conservano immagini, grafici e formule Office Math; quiz, scene interattive e PBL possono essere resi come slide segnaposto con un link **Apri online** e un codice QR |
| **Pacchetto risorse** | Il `.pptx` generato, insieme a pagine web autonome per ogni scena interattiva |
| **HTML offline** | Un lettore HTML autonomo che funziona senza Internet, con narrazione, sottotitoli, evidenziazioni ed effetti del puntatore laser, video nelle slide, quiz e scene interattive (con o senza audio) |
| **Testi e sottotitoli** | Testi delle lezioni esportati in Markdown o Word (`.docx`), oltre a tracce di sottotitoli autonome `.srt` e `.vtt` |
| **Video MP4 / Hyperframes** | Video MP4 persistente renderizzato sul server o archivio del progetto Hyperframes (richiede il `render-service` facoltativo) |
| **ZIP dell'aula** | Archivio portatile completo (struttura del corso e contenuti multimediali) per backup, condivisione o migrazione tra installazioni |

Consulta [Esportare un'aula](packages/docs/content/docs/getting-started.it.mdx#export-a-classroom) per le opzioni di esportazione, il confezionamento automatico in ZIP dei corsi di grandi dimensioni oltre 400 MB e le indicazioni per la riproduzione su dispositivi mobili.

Le esportazioni e le importazioni di aule in ZIP vengono eseguite in background all'interno del Runtime (puoi chiudere il browser dopo il completamento del caricamento), con supporto per pacchetti fino a 1 GB e singoli file multimediali fino a 200 MB. Puoi avviare le esportazioni anche dal terminale con `openmaic export <course-id>` e `--format`.

**Aule offline o su intranet:** esportando un'aula (`.maic.zip`) o un pacchetto risorse, le risorse esterne usate dalle scene interattive (KaTeX, Three.js incluso `three/addons`, Tailwind CDN, Google Fonts e immagini) vengono incorporate nell'HTML esportato sotto forma di URI `data:`, così che i corsi funzionino correttamente in installazioni isolate da Internet o su intranet senza accedere a CDN pubbliche. Le risorse bloccate al momento dell'esportazione (ad esempio da criteri CORS remoti) vengono segnalate e lasciate come URL esterni. Gli archivi creati prima dell'incorporazione delle risorse devono essere esportati di nuovo per ottenere la riproduzione offline.

### E molto altro

- **Sintesi vocale e clonazione della voce** — provider di sintesi vocale configurati sul server, con voci per singolo agente e clonazione facoltativa
- **Riconoscimento vocale** — input dal microfono in tempo reale durante le discussioni in aula e dettatura nell'area di lavoro
- **Ricerca e recupero di pagine web** — gli agenti cercano sul web e leggono le pagine di riferimento durante la creazione dei corsi e le domande e risposte in aula
- **Gestione esplicita dei provider** — rilevamento delle funzionalità lato server, risoluzione degli slot, opzioni di disattivazione forzata e convalida all'avvio con segnalazione esplicita degli errori
- **Aggiornamento dei corsi in tempo reale** — monitoraggio delle revisioni per scena, notifiche SSE e salvataggio incrementale mantengono sincronizzate le viste simultanee dell'area di lavoro e dell'aula
- **Internazionalizzazione (i18n)** — localizzazione completa dell'interfaccia in 12 impostazioni locali e 11 lingue: cinese semplificato, cinese tradizionale, inglese, giapponese, coreano, russo, arabo, portoghese (Brasile), spagnolo (Messico), francese, vietnamita e tedesco
- **Temi chiaro e scuro** — stile dell'interfaccia adattivo, per ambienti di studio sia luminosi sia poco illuminati

---

<a id="-use-cases"></a>

## 💡 Casi d'uso

<table>
<tr>
<td width="50%" valign="top">

> *«Insegnami Python da zero in 30 minuti»*

<img src="assets/python.gif" width="100%"/>

</td>
<td width="50%" valign="top">

> *«Come si gioca al gioco da tavolo Avalon»*

<img src="assets/avalon.gif" width="100%"/>

</td>
</tr>
<tr>
<td width="50%" valign="top">

> *«Analizza le quotazioni azionarie di Zhipu e MiniMax»*

<img src="assets/zhipu-minimax.gif" width="100%"/>

</td>
<td width="50%" valign="top">

> *«Spiegami nel dettaglio l'ultimo articolo scientifico di DeepSeek»*

<img src="assets/deepseek.gif" width="100%"/>

</td>
</tr>
</table>

---

<a id="-contributing"></a>

## 🤝 Contribuire

I contributi sono benvenuti: dalle segnalazioni di bug e dai miglioramenti della documentazione ai nuovi adattatori per provider e alle pull request per nuove funzionalità. Consulta [la guida ai contributi](CONTRIBUTING-it.md) per la configurazione locale, i controlli CI e le regole di versionamento dei pacchetti. Sono disponibili in italiano anche [la guida alla manutenzione](MAINTAINING-it.md) e [la politica di sicurezza](SECURITY-it.md).

### Struttura del progetto

```
OpenMAIC/
├── runtime/                    # Kernel Runtime autonomo e contratto pubblico /api/v1
│   ├── contract/               #   Schemi TypeBox, specifica OpenAPI generata e SDK TypeScript
│   ├── handlers/               #   Generazioni, corsi, cartelle, sessioni, materiali, studi, esportazioni, impostazioni, piani …
│   └── server/                 #   Trasporto HTTP/SSE, autenticazione con token locale e chiave di servizio
│
├── cli/                        # CLI `openmaic` (client dell'SDK del Runtime)
├── launcher/                   # Supervisore dei processi dev/start e gestore di PostgreSQL 16 integrato
├── host/                       # Punti di personalizzazione della distribuzione (server, web, proxy, next)
│
├── app/                        # App Router di Next.js
│   ├── api/                    #   Rotte API per il web
│   │   ├── v1/                 #     Inoltro autenticato al Runtime autonomo
│   │   ├── generate-classroom/ #     Invio e monitoraggio asincrono delle attività di generazione senza interfaccia
│   │   ├── chat/               #     Discussione multi-agente in aula (streaming SSE)
│   │   ├── pbl/                #     Endpoint dell'apprendimento basato su progetti
│   │   ├── stages/[id]/        #     Rotte per copia del corso, problemi, pubblicazione/ritiro e gruppo di agenti
│   │   ├── persistence/        #     Servizio di persistenza integrato (contratti HTTP di Runtime/Document Store)
│   │   └── ...                 #     access-code, identity, stage-meta, proxy-media, sandbox, parse-pdf, ecc.
│   ├── classroom/[id]/         #   Pagina di riproduzione ed editor dell'aula
│   ├── workspace/              #   Pagina dell'area di lavoro degli agenti
│   └── page.tsx                #   Pagina iniziale (area di lavoro o input classico di generazione)
│
├── lib/                        # Logica applicativa principale
│   ├── generation/             #   Processo di generazione delle lezioni in due fasi
│   ├── orchestration/          #   Registro degli agenti, riepilogatori condivisi e tipi
│   ├── playback/               #   Macchina a stati della riproduzione (idle → playing → live)
│   ├── action/                 #   Motore di esecuzione delle azioni (voce, lavagna, effetti)
│   ├── ai/                     #   Astrazione dei provider LLM
│   ├── api/                    #   Facciata API delle scene (manipolazione di slide, canvas e scene)
│   ├── store/                  #   Archivi di stato Zustand
│   ├── types/                  #   Definizioni centralizzate dei tipi TypeScript
│   ├── audio/                  #   Provider TTS e ASR
│   ├── media/                  #   Provider di generazione di immagini e video
│   ├── persistence/            #   Integrazione della persistenza browser/server e provider PostgreSQL
│   ├── server/agent-runtime/   #   Runner persistente, skill, materiali e strumenti per la creazione dei corsi
│   ├── export/                 #   Coordinamento delle esportazioni PPTX, HTML, testi e video
│   ├── hooks/                  #   Hook personalizzati React
│   ├── i18n/                   #   Internazionalizzazione (zh-CN, zh-TW, en-US, ja-JP, ko-KR, ru-RU, ar-SA, pt-BR, es-MX, fr-FR, vi-VN, de-DE)
│   └── ...                     #   prosemirror, storage, pdf, web-search, utils
│
├── components/                 # Componenti UI React
│   ├── slide-renderer/         #   Editor e renderer di slide basati su canvas
│   │   ├── Editor/Canvas/      #     Canvas di modifica interattivo
│   │   └── components/element/ #     Renderer degli elementi (testo, immagine, forma, tabella, grafico …)
│   ├── scene-renderers/        #   Renderer delle scene quiz, interattive e PBL
│   ├── generation/             #   Barra degli strumenti e avanzamento della generazione delle lezioni
│   ├── workbench/              #   Interfaccia delle conversazioni e dei riferimenti ai corsi nell'area di lavoro
│   ├── chat/                   #   Area chat e gestione delle sessioni
│   ├── settings/               #   Pannello Impostazioni (provider, Token Plan, TTS, ASR, contenuti multimediali …)
│   ├── whiteboard/             #   Disegno della lavagna basato su SVG
│   ├── agent/                  #   Avatar dell'agente, configurazione, barra delle informazioni
│   ├── ui/                     #   Componenti UI di base (shadcn/ui + Radix)
│   └── ...                     #   audio, roundtable, stage, ai-elements
│
├── packages/                   # Pacchetti dell'area di lavoro
│   ├── @openmaic/dsl/          #   Contratto dati versionato di corsi/slide e validatori
│   ├── @openmaic/geometry/     #   Primitive condivise per impaginazione e geometria delle slide
│   ├── @openmaic/renderer/     #   Renderer React per il DSL delle slide
│   ├── @openmaic/editor/       #   Nucleo componibile per la modifica delle slide e interfaccia React
│   ├── @openmaic/importer/     #   Importatore di slide PPTX → OpenMAIC
│   ├── @openmaic/exporter/     #   Slide e aule OpenMAIC → PPTX, HTML, testi e ZIP
│   ├── @openmaic/generation/   #   Contratti di generazione, processo e risorse dei prompt
│   ├── @openmaic/storage/      #   Primitive di persistenza browser, HTTP, PostgreSQL e S3
│   └── pptxgenjs/              #   Generazione PowerPoint personalizzata
│
├── render-service/             # Servizio di rendering per esportazione video MP4 (Chromium + FFmpeg, container autonomo)
│
├── skills/                     # Skill integrate del Runtime e skill per agenti esterni (vedi skills/README.md)
│   ├── agent-runtime/          #   Skill integrate dell'Agent Workbench (pianificazione, stili didattici, modifica, DSL)
│   ├── classroom/              #   Skill di spiegazione per domande e risposte in aula
│   ├── pbl/                    #   Skill delle fasi del sistema didattico PBL v3
│   └── openmaic/               #   Skill SOP guidata per OpenClaw / ClawHub / IDE esterni
│       ├── SKILL.md            #     Router leggero con regole di conferma
│       └── references/         #     Sezioni SOP su richiesta (generazione, distribuzione, estensione, …)
│
├── configs/                    # Costanti condivise (forme, font, scorciatoie, temi …)
└── public/                     # Risorse statiche (loghi, avatar)
```

### Architettura principale

- **Runtime autonomo e contratto** (`runtime/`, `cli/`) — processo Node dedicato che serve `/api/v1/*` con un documento OpenAPI generato e un SDK TypeScript condiviso dall'app web e dalla CLI `openmaic`
- **Launcher e PostgreSQL integrato** (`launcher/`) — supervisiona insieme server web e Runtime e gestisce un'istanza PostgreSQL 16 locale senza configurazione quando `DATABASE_URL` non è impostato
- **Processo di generazione** (`@openmaic/generation`) — due fasi: generazione della scaletta → generazione del contenuto delle scene
- **Runtime degli agenti** (`lib/server/agent-runtime/`) — sessioni basate su PostgreSQL con esecuzione su lease, possibilità di ripresa e indirizzamento, skill, materiali e strumenti convalidati per i corsi
- **Orchestrazione multi-agente** (`lib/chat/pi/`) — ciclo di coordinamento Pi lato server che assegna ogni turno dell'aula agli agenti tramite `call_agent`
- **Motori di riproduzione e azione** (`lib/playback/`, `lib/action/`) — macchina a stati per la riproduzione ed esecutore di azioni (parlato, disegno/testo/forme/grafici su lavagna, evidenziazione, laser …)
- **Livello di archiviazione** (`@openmaic/storage`) — archivi intercambiabili per documenti, esecuzione dei discenti, progressi, risorse, sessioni agenti, materiali e skill utente, supportati da PostgreSQL (e S3 facoltativo)
- **Estensioni dell'host** (`host/`) — punti di personalizzazione dedicati per autenticazione, hook, provider UI, regole proxy e configurazione Next.js senza modificare i file principali

### Come contribuire

1. Crea un fork del repository e clona il tuo fork
2. Crea un ramo dedicato a partire da `main` (ad esempio `git checkout -b feat/your-feature`)
3. Esegui in locale la formattazione, il lint, i controlli dei tipi e i test pertinenti (`pnpm format`, `pnpm lint`, `npx tsc --noEmit`)
4. Registra le modifiche con un commit secondo il formato Conventional Commits ed esegui il push sul tuo fork
5. Apri una pull request verso `main`

---

<a id="-partnerships"></a>

## 💼 Collaborazioni

OpenMAIC è rilasciato con licenza MIT e può essere utilizzato in prodotti commerciali senza costi. Per collaborazioni istituzionali o richieste di partenariato, contatta **thu_maic@mail.tsinghua.edu.cn**.

---

<a id="-citation"></a>

## 📝 Citazione

Se OpenMAIC supporta la tua ricerca o il tuo lavoro accademico, ti invitiamo a citare:

```bibtex
@Article{JCST-2509-16000,
  title = {From MOOC to MAIC: Reimagine Online Teaching and Learning through LLM-driven Agents},
  journal = {Journal of Computer Science and Technology},
  volume = {},
  number = {},
  pages = {},
  year = {2026},
  issn = {1000-9000(Print) /1860-4749(Online)},
  doi = {10.1007/s11390-025-6000-0},
  url = {https://jcst.ict.ac.cn/en/article/doi/10.1007/s11390-025-6000-0},
  author = {Ji-Fan Yu and Daniel Zhang-Li and Zhe-Yuan Zhang and Yu-Cheng Wang and Hao-Xuan Li and Joy Jia Yin Lim and Zhan-Xin Hao and Shang-Qing Tu and Lu Zhang and Xu-Sheng Dai and Jian-Xiao Jiang and Shen Yang and Fei Qin and Ze-Kun Li and Xin Cong and Bin Xu and Lei Hou and Man-Li Li and Juan-Zi Li and Hui-Qin Liu and Yu Zhang and Zhi-Yuan Liu and Mao-Song Sun}
}
```

---

<a id="-star-history"></a>

## ⭐ Cronologia delle stelle

[![Grafico della cronologia delle stelle](https://api.star-history.com/svg?repos=THU-MAIC/OpenMAIC&type=Date)](https://star-history.com/#THU-MAIC/OpenMAIC&Date)

---

<a id="-license"></a>

## 📄 Licenza

OpenMAIC è distribuito con [licenza MIT](LICENSE).

### Componenti di terze parti

I seguenti pacchetti inclusi nell'area di lavoro mantengono le proprie licenze al posto della licenza MIT della radice del repository:

- `packages/pptxgenjs` — [MIT](packages/pptxgenjs/package.json) (terze parti)

Qualsiasi ridistribuzione integrale del repository deve rispettare le condizioni di licenza di ciascun pacchetto incluso sopra.
